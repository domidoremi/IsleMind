//! Native phone owner. JS submits a closed intent; keys, SQL, receipts and wire commands stay here.
use crate::{
    client::Client, crypto::Identity, new_id, pairing::PendingPairing, protocol::*, store::Store,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{timeout, Duration};
use zeroize::Zeroizing;

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PairedDesktop {
    pub device_id: String,
    pub endpoint: String,
    pub bridge_key: Vec<u8>,
    pub client_device_id: String,
    pub pairing_epoch: String,
    pub identity_epoch: String,
}
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    Diagnostics,
    State,
    Disconnect,
    Connect {
        device_id: String,
        route_id: Option<String>,
    },
    ConfirmPairing {
        sas: String,
    },
    RecoverPairing,
    Catalog {
        cursor: String,
    },
    Sessions {
        cursor: String,
    },
    Session {
        session_id: String,
    },
    SyncEvents {
        session_id: String,
    },
    History {
        session_id: String,
        cursor: String,
        view_id: Option<String>,
    },
    Content {
        session_id: String,
        cursor: String,
    },
    Pending {
        session_id: String,
        control_revision: String,
        cursor: String,
    },
    SaveDraft {
        session_id: String,
        session_revision: String,
        text: String,
        previous_revision: Option<String>,
    },
    CreateDraft {
        catalog_index: usize,
        text: String,
    },
    SendDraft {
        draft_id: String,
        draft_revision: String,
        session_id: String,
        session_revision: String,
        model_revision: String,
    },
    RenewSession {
        session_id: String,
        session_revision: String,
    },
    AcquireCreate {
        catalog_index: usize,
    },
    Create {
        catalog_index: usize,
    },
    AcquireSession {
        session_id: String,
        session_revision: String,
    },
    Send {
        session_id: String,
        session_revision: String,
        model_revision: String,
        text: String,
    },
    Steer {
        session_id: String,
        session_revision: String,
        turn_id: String,
        text: String,
    },
    Stop {
        session_id: String,
        session_revision: String,
        turn_id: String,
    },
    Approve {
        session_id: String,
        session_revision: String,
        approval_id: String,
        decision: i32,
    },
    Answer {
        session_id: String,
        session_revision: String,
        question_id: String,
        answers: Vec<FieldAnswer>,
    },
    Models {
        session_id: String,
        kind: i32,
        cursor: String,
    },
    SetModel {
        session_id: String,
        session_revision: String,
        model_revision: String,
        catalog_revision: String,
        kind: i32,
        option_id: String,
    },
    Retry {
        command_id: String,
    },
    Status {
        command_id: String,
    },
    Unknowns {
        cursor: String,
        control_revision: String,
    },
    ResolveUnknown {
        resolution_id: String,
        command_id: String,
        command_digest: Vec<u8>,
        target_digest: Vec<u8>,
        blocker_id: String,
        resolution: i32,
    },
    ResolveBlocker {
        blocker_id: String,
        resolution: i32,
    },
    ObserveBlocker {
        blocker_id: String,
    },
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub connected: bool,
    pub devices: Vec<DeviceSummary>,
    pub relay_routes: Vec<RelayRouteSummary>,
    pub bootstrap: Option<BridgeSessionBootstrap>,
    pub sessions: Vec<SessionSnapshot>,
    pub receipts: Vec<CommandReceipt>,
    pub pending_commands: Vec<String>,
    pub stop_targets: Vec<StopTarget>,
    pub updates: Vec<BridgeMessage>,
    pub sas: Option<String>,
    pub pairing_recovery: bool,
    pub event_gaps: Vec<String>,
    pub drafts: Vec<crate::drafts::Draft>,
    pub leased_sessions: Vec<String>,
    pub session_summaries: Vec<SessionSummary>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopTarget {
    pub command_id: String,
    pub session_id: String,
    pub runtime_epoch: String,
    pub turn_id: String,
    pub not_found: bool,
}
impl StopTarget {
    fn from_command(command: &RemoteCommand, not_found: bool) -> Option<Self> {
        let remote_command::Body::InterruptTurn(stop) = command.body.as_ref()? else {
            return None;
        };
        let target = stop.target.as_ref()?;
        Some(Self {
            command_id: command.command_id.clone(),
            session_id: target.session_id.clone(),
            runtime_epoch: target.runtime_epoch.clone(),
            turn_id: stop.payload.as_ref()?.turn_id.clone(),
            not_found,
        })
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSummary {
    pub device_id: String,
    pub endpoint: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayRouteSummary {
    pub route_id: String,
    pub device_id: String,
}
struct NativeRoute {
    device: String,
    endpoint: String,
    ticket: Zeroizing<String>,
}
struct State {
    store: Store,
    devices: Vec<PairedDesktop>,
    bootstrap: Option<BridgeSessionBootstrap>,
    current: Option<PairedDesktop>,
    leases: HashMap<String, ControlLeaseProof>,
    lease_sequences: HashMap<String, u64>,
    session_summaries: Vec<SessionSummary>,
    verified_snapshots: VecDeque<String>,
    synced_runtime_epochs: HashMap<String, String>,
    unknowns: Vec<UnknownCommandSummary>,
    updates: VecDeque<BridgeMessage>,
    stop_lookups_not_found: HashSet<String>,
    connected: bool,
    sas: Option<(String, Instant)>,
    generation: u64,
    connection_intent: u64,
}
struct Rpc {
    request: ClientRequest,
    nonce: Vec<u8>,
    reply: oneshot::Sender<Result<BridgeMessage>>,
}
#[derive(Clone)]
struct Connection {
    normal: mpsc::Sender<Rpc>,
    stop: mpsc::Sender<Rpc>,
    shutdown: tokio::sync::watch::Sender<bool>,
}
pub struct Phone {
    identity: Identity,
    state: Arc<Mutex<State>>,
    connection: Mutex<Option<Connection>>,
    pairing: tokio::sync::Mutex<Option<PendingPairing>>,
    routes: Mutex<HashMap<String, NativeRoute>>,
}
impl Phone {
    pub fn generate_record() -> Result<Zeroizing<Vec<u8>>> {
        let identity = Identity::generate()?;
        let mut bytes = Zeroizing::new(identity.private_bytes().to_vec());
        bytes.extend(&identity.public);
        bytes.extend(rand::random::<[u8; 32]>());
        bytes.extend(rand::random::<[u8; 32]>());
        Ok(bytes)
    }
    pub fn open(directory: &Path, record: &[u8]) -> Result<Arc<Self>> {
        ensure!(record.len() == 128, "native key record required");
        let identity = Identity::from_private(record[..32].to_vec(), record[32..64].to_vec())?;
        let store = Store::open(directory, &record[64..96], &record[96..])?;
        let devices = store
            .metadata("paired-desktops")?
            .map(|v| serde_json::from_slice(&v))
            .transpose()?
            .unwrap_or_default();
        Ok(Arc::new(Self {
            identity,
            state: Arc::new(Mutex::new(State {
                store,
                devices,
                bootstrap: None,
                current: None,
                leases: HashMap::new(),
                lease_sequences: HashMap::new(),
                session_summaries: vec![],
                verified_snapshots: VecDeque::new(),
                synced_runtime_epochs: HashMap::new(),
                unknowns: vec![],
                updates: VecDeque::new(),
                stop_lookups_not_found: HashSet::new(),
                connected: false,
                sas: None,
                generation: 0,
                connection_intent: 0,
            })),
            connection: Mutex::new(None),
            pairing: tokio::sync::Mutex::new(None),
            routes: Mutex::new(HashMap::new()),
        }))
    }
    /// Called by a native ticket issuer port, never by a JavaScript intent.
    /// Tickets are memory-only, single-use, and scoped to an existing pinned pairing.
    pub fn stage_relay_route(
        &self,
        device: &str,
        endpoint: &str,
        ticket: String,
    ) -> Result<String> {
        ensure!(
            self.state
                .lock()
                .unwrap()
                .devices
                .iter()
                .any(|d| d.device_id == device),
            "paired device required"
        );
        ensure!(
            endpoint.len() <= 2048
                && (endpoint.starts_with("ws://") || endpoint.starts_with("wss://"))
                && !ticket.is_empty()
                && ticket.len() <= 2048,
            "route input bound"
        );
        let mut routes = self.routes.lock().unwrap();
        ensure!(routes.len() < 4, "native route capacity");
        let id = new_id();
        routes.insert(
            id.clone(),
            NativeRoute {
                device: device.into(),
                endpoint: endpoint.into(),
                ticket: Zeroizing::new(ticket),
            },
        );
        Ok(id)
    }
    pub async fn scan_pairing(&self, qr: &str) -> Result<String> {
        let mut pairing = self.pairing.lock().await;
        if pairing
            .as_ref()
            .is_some_and(|p| p.deadline() <= Instant::now())
        {
            pairing.take();
            self.state.lock().unwrap().sas = None;
        }
        ensure!(pairing.is_none(), "pairing already pending");
        let pending = PendingPairing::begin(qr, &self.identity, new_id(), new_id()).await?;
        let sas = pending.sas.clone();
        self.state.lock().unwrap().sas = Some((sas.clone(), pending.deadline()));
        *pairing = Some(pending);
        Ok(sas)
    }
    fn attach(
        &self,
        mut client: Client,
        device: PairedDesktop,
        intent: u64,
        finish_pairing: bool,
    ) -> Result<()> {
        ensure!(
            client.bootstrap.device_id == device.device_id
                && client.bootstrap.bridge_identity_epoch == device.identity_epoch,
            "pinned bridge identity epoch changed"
        );
        let grant = client
            .bootstrap
            .grant_snapshot
            .as_ref()
            .context("grant bootstrap")?;
        ensure!(
            grant.client_device_id == device.client_device_id
                && grant.pairing_epoch == device.pairing_epoch,
            "pairing bootstrap binding"
        );
        let (normal, mut normal_rx) = mpsc::channel::<Rpc>(32);
        let (stop, mut stop_rx) = mpsc::channel::<Rpc>(4);
        let (shutdown, mut shutdown_rx) = tokio::sync::watch::channel(false);
        let generation = {
            let mut connection = self.connection.lock().unwrap();
            let mut s = self.state.lock().unwrap();
            ensure!(s.connection_intent == intent, "connection superseded");
            if finish_pairing {
                s.devices.retain(|old| old.device_id != device.device_id);
                s.devices.push(device.clone());
                s.store
                    .set_metadata("paired-desktops", &serde_json::to_vec(&s.devices)?)?;
                s.store.set_metadata("provisional-pairing", b"null")?;
                s.sas = None;
            }
            if let Some(previous) = connection.take() {
                let _ = previous.shutdown.send(true);
            }
            s.bootstrap = Some(client.bootstrap.clone());
            s.current = Some(device);
            s.leases.clear();
            s.lease_sequences.clear();
            s.session_summaries.clear();
            s.verified_snapshots.clear();
            s.synced_runtime_epochs.clear();
            s.unknowns.clear();
            s.connected = true;
            s.updates.clear();
            s.stop_lookups_not_found.clear();
            s.generation += 1;
            *connection = Some(Connection {
                normal,
                stop,
                shutdown,
            });
            s.generation
        };
        let state = self.state.clone();
        tokio::spawn(async move {
            let mut pending: HashMap<Vec<u8>, oneshot::Sender<Result<BridgeMessage>>> =
                HashMap::new();
            let mut reap = tokio::time::interval(Duration::from_secs(1));
            let result:Result<()>=async{loop{tokio::select!{biased;
                _=shutdown_rx.changed()=>break,
                _=reap.tick()=>{pending.retain(|_,reply|!reply.is_closed());}
                command=stop_rx.recv()=>{let Some(command)=command else{break;};ensure!(pending.len()<16,"native request capacity");client.send(command.request).await?;pending.insert(command.nonce,command.reply);}
                message=client.receive()=>{let message=message?;let nonce=message_nonce(&message);{let mut s=state.lock().unwrap();ensure!(s.generation==generation,"connection superseded");apply_message(&mut s,&message)?;}
                    if let Some(reply)=nonce.and_then(|n|pending.remove(n)){let _=reply.send(Ok(message));}
                }
                command=normal_rx.recv()=>{let Some(command)=command else{break;};ensure!(pending.len()<16,"native request capacity");client.send(command.request).await?;pending.insert(command.nonce,command.reply);}
            }}Ok(())}.await;
            {
                let mut s = state.lock().unwrap();
                if s.generation == generation {
                    s.connected = false;
                    s.leases.clear();
                    s.synced_runtime_epochs.clear();
                }
            }
            let _ = client.close().await;
            for (_, reply) in pending {
                let _ = reply.send(Err(anyhow::anyhow!(
                    "connection closed; durable command retained"
                )));
            }
            #[cfg(debug_assertions)]
            if let Err(error) = &result {
                eprintln!("desktop-link native connection: {error}");
            }
            let _ = result;
        });
        Ok(())
    }
    pub fn disconnect(&self) {
        self.begin_connection(true);
    }
    fn begin_connection(&self, disconnect_current: bool) -> u64 {
        let mut connection = self.connection.lock().unwrap();
        let mut s = self.state.lock().unwrap();
        Self::begin_connection_locked(&mut connection, &mut s, disconnect_current)
    }
    fn begin_connection_locked(
        connection: &mut Option<Connection>,
        s: &mut State,
        disconnect_current: bool,
    ) -> u64 {
        s.connection_intent += 1;
        if disconnect_current {
            if let Some(previous) = connection.take() {
                let _ = previous.shutdown.send(true);
            }
            s.connected = false;
            s.leases.clear();
            s.synced_runtime_epochs.clear();
            s.stop_lookups_not_found.clear();
            s.generation += 1;
        }
        s.connection_intent
    }
    async fn rpc(
        &self,
        request: client_request::Request,
        nonce: Vec<u8>,
        stop: bool,
    ) -> Result<BridgeMessage> {
        let continuing_history = matches!(
            &request,
            client_request::Request::ReadSessionHistory(page) if !page.before_page_cursor.is_empty()
        );
        let connection = self
            .connection
            .lock()
            .unwrap()
            .clone()
            .context("not connected")?;
        let (reply, rx) = oneshot::channel();
        let rpc = Rpc {
            request: ClientRequest {
                request: Some(request),
            },
            nonce,
            reply,
        };
        if stop {
            connection.stop.try_send(rpc)?;
        } else {
            connection.normal.try_send(rpc)?;
        }
        let message = timeout(Duration::from_secs(20), rx)
            .await?
            .context("connection closed")??;
        if let Some(bridge_message::Message::Error(error)) = &message.message {
            ensure!(
                continuing_history
                    && error.code == bridge_error::Code::BridgeErrorStaleCursor as i32,
                "operation not confirmed; refresh target and permissions"
            );
        }
        Ok(message)
    }
    pub async fn execute(&self, action: Action) -> Result<serde_json::Value> {
        use client_request::Request;
        use Action::*;
        let nonce = rand::random::<[u8; 16]>().to_vec();
        let message = match action {
            Diagnostics => {
                return Ok(
                    serde_json::json!({"schemaFingerprint":hex::encode(schema_fingerprint()),"fixedVectorDigest":crate::crypto::offline_conformance_digest()?}),
                )
            }
            State => return Ok(serde_json::to_value(self.view()?)?),
            Disconnect => {
                self.disconnect();
                return Ok(serde_json::json!({"disconnected":true}));
            }
            Connect {
                device_id,
                route_id,
            } => {
                let (d, intent) = {
                    let mut connection = self.connection.lock().unwrap();
                    let mut s = self.state.lock().unwrap();
                    let d = s
                        .devices
                        .iter()
                        .find(|d| d.device_id == device_id)
                        .cloned()
                        .context("unpaired desktop")?;
                    // Select the pin and register its intent together. Path changes always
                    // close the old channel and perform fresh Noise IK.
                    let intent = Self::begin_connection_locked(&mut connection, &mut s, true);
                    (d, intent)
                };
                let client = if let Some(route_id) = route_id {
                    let route = self
                        .routes
                        .lock()
                        .unwrap()
                        .remove(&route_id)
                        .context("native route unavailable")?;
                    ensure!(route.device == device_id, "route device binding");
                    Client::connect_via(
                        &route.endpoint,
                        &self.identity,
                        &d.bridge_key,
                        Some(&route.ticket),
                    )
                    .await?
                } else {
                    Client::connect(&d.endpoint, &self.identity, &d.bridge_key).await?
                };
                self.attach(client, d, intent, false)?;
                return Ok(serde_json::json!({"connected":true}));
            }
            ConfirmPairing { sas } => {
                // Record the intent before waiting so an obsolete confirmation cannot consume
                // a pairing that finishes scanning after a newer connect or disconnect.
                let intent = self.begin_connection(false);
                let mut pairing = self.pairing.lock().await;
                let (p, d) = {
                    let mut s = self.state.lock().unwrap();
                    ensure!(s.connection_intent == intent, "connection superseded");
                    let p = pairing.take().context("no pending pairing")?;
                    s.sas = None;
                    ensure!(p.deadline() > Instant::now(), "pairing expired; scan again");
                    ensure!(sas == p.sas, "SAS mismatch");
                    let d = PairedDesktop {
                        device_id: String::new(),
                        endpoint: p.endpoint.clone(),
                        bridge_key: p.bridge_key.clone(),
                        client_device_id: p.device.clone(),
                        pairing_epoch: p.epoch.clone(),
                        identity_epoch: String::new(),
                    };
                    s.store
                        .set_metadata("provisional-pairing", &serde_json::to_vec(&Some(&d))?)?;
                    (p, d)
                };
                let client = p.confirm(&self.identity, &sas).await?;
                self.finish_pairing(client, d, intent)?;
                return Ok(serde_json::json!({"paired":true}));
            }
            RecoverPairing => {
                let (d, intent) = {
                    let mut connection = self.connection.lock().unwrap();
                    let mut s = self.state.lock().unwrap();
                    let d = s
                        .store
                        .metadata("provisional-pairing")?
                        .map(|v| serde_json::from_slice::<Option<PairedDesktop>>(&v))
                        .transpose()?
                        .flatten()
                        .context("no provisional pairing")?;
                    // A recovery cannot claim a newer intent with an older pairing snapshot.
                    let intent = Self::begin_connection_locked(&mut connection, &mut s, false);
                    (d, intent)
                };
                let client = Client::connect(&d.endpoint, &self.identity, &d.bridge_key).await?;
                self.finish_pairing(client, d, intent)?;
                return Ok(serde_json::json!({"paired":true}));
            }
            Catalog { cursor } => {
                let b = self.bootstrap()?;
                self.rpc(
                    Request::ReadAgentCatalog(ReadAgentCatalog {
                        expected_grant_revision: b.grant_snapshot.context("grants")?.grant_revision,
                        expected_capability_catalog_revision: b.capability_catalog_revision,
                        page_cursor: cursor,
                        page_size: 32,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            Sessions { cursor } => {
                self.rpc(
                    Request::ListSessions(ListSessions {
                        page_cursor: cursor,
                        page_size: 32,
                        request_nonce: nonce.clone(),
                        ..Default::default()
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            Session { session_id } => {
                self.rpc(
                    Request::FetchSessionSnapshot(FetchSessionSnapshot {
                        session_id,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            SyncEvents { session_id } => {
                self.sync_events(&session_id).await?;
                return Ok(serde_json::json!({"synchronized":true}));
            }
            History {
                session_id,
                cursor,
                view_id,
            } => {
                if cursor.is_empty() {
                    let needs_sync = {
                        let s = self.state.lock().unwrap();
                        match s.store.snapshot(&session_id) {
                            Ok(snapshot) => snapshot.runtime_epoch.is_some_and(|epoch| {
                                s.synced_runtime_epochs.get(&session_id) != Some(&epoch)
                            }),
                            Err(error)
                                if matches!(
                                    error.downcast_ref::<rusqlite::Error>(),
                                    Some(rusqlite::Error::QueryReturnedNoRows)
                                ) =>
                            {
                                false
                            }
                            Err(error) => return Err(error),
                        }
                    };
                    if needs_sync {
                        // Retained runtime events and materialized history are independent reads.
                        // Only a confirmed replay can update its synchronization evidence.
                        let _ = self.sync_events(&session_id).await;
                    }
                }
                self.rpc(
                    Request::ReadSessionHistory(ReadSessionHistory {
                        session_id,
                        before_page_cursor: cursor,
                        page_size: 16,
                        request_nonce: nonce.clone(),
                        replaces_history_view_id: view_id.unwrap_or_default(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            Content { session_id, cursor } => {
                self.rpc(
                    Request::ReadItemContent(ReadItemContent {
                        session_id,
                        content_cursor: cursor,
                        max_bytes: 16384,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            Pending {
                session_id,
                control_revision,
                cursor,
            } => {
                self.rpc(
                    Request::ReadPendingControls(ReadPendingControls {
                        session_id,
                        expected_control_revision: decimal(&control_revision)?,
                        page_cursor: cursor,
                        page_size: 16,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            SaveDraft {
                session_id,
                session_revision,
                text,
                previous_revision,
            } => {
                let target = self.target(&session_id, &session_revision)?;
                let mut s = self.state.lock().unwrap();
                let d = s.current.clone().context("current pairing")?;
                let binding = crate::drafts::Binding {
                    client_device_id: d.client_device_id.clone(),
                    pairing_epoch: d.pairing_epoch.clone(),
                    destination: crate::drafts::Destination::Existing { target },
                };
                let id = draft_id(&d, &session_id);
                let revision = s.store.save_draft(
                    &id,
                    previous_revision.as_deref().map(decimal).transpose()?,
                    &binding,
                    &text,
                )?;
                return Ok(serde_json::json!({"draftId":id,"revision":revision.to_string()}));
            }
            CreateDraft {
                catalog_index,
                text,
            } => {
                ensure!(!text.trim().is_empty(), "draft text required");
                let target = self.create_target(catalog_index)?;
                let (command, lease) = {
                    let mut s = self.state.lock().unwrap();
                    let d = s.current.clone().context("current pairing")?;
                    let lease = s
                        .leases
                        .get(&format!("create:{catalog_index}"))
                        .cloned()
                        .context("create lease required")?;
                    let binding = crate::drafts::Binding {
                        client_device_id: d.client_device_id.clone(),
                        pairing_epoch: d.pairing_epoch.clone(),
                        destination: crate::drafts::Destination::New {
                            target: target.clone(),
                        },
                    };
                    let id = new_id();
                    let revision = s.store.save_draft(&id, None, &binding, &text)?;
                    let command = seal_command(RemoteCommand {
                        command_id: new_id(),
                        client_device_id: d.client_device_id,
                        pairing_epoch: d.pairing_epoch,
                        body: Some(remote_command::Body::CreateSession(CreateSessionCommand {
                            target: Some(target),
                            payload: Some(CreateSession {}),
                        })),
                        ..Default::default()
                    });
                    s.store.promote_draft(&id, revision, &command)?;
                    (command, lease)
                };
                self.rpc(
                    Request::SubmitCommand(SubmitRemoteCommand {
                        command: Some(command),
                        lease_proof: Some(lease),
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            SendDraft {
                draft_id,
                draft_revision,
                session_id,
                session_revision,
                model_revision,
            } => {
                let snapshot = self.snapshot(&session_id)?;
                let target = self.target(&session_id, &session_revision)?;
                let model_revision = decimal(&model_revision)?;
                ensure!(
                    snapshot
                        .model_configuration
                        .as_ref()
                        .is_some_and(|m| m.status == ModelConfigurationStatus::Ready as i32
                            && m.model_revision == model_revision),
                    "model confirmation is stale"
                );
                let (command, lease) = {
                    let mut s = self.state.lock().unwrap();
                    let d = s.current.clone().context("current pairing")?;
                    let draft = s
                        .store
                        .drafts()?
                        .into_iter()
                        .find(|v| v.id == draft_id)
                        .context("draft")?;
                    let lease = s
                        .leases
                        .get(&session_id)
                        .cloned()
                        .context("session lease required")?;
                    let position = Some(if let Some(turn_id) = snapshot.active_turn_id {
                        send_message::Position::AfterTurn(PreviousTurn { turn_id })
                    } else {
                        send_message::Position::FirstTurn(InitialTurn {})
                    });
                    let command = seal_command(RemoteCommand {
                        command_id: new_id(),
                        client_device_id: d.client_device_id,
                        pairing_epoch: d.pairing_epoch,
                        body: Some(remote_command::Body::SendMessage(SendMessageCommand {
                            target: Some(target),
                            payload: Some(SendMessage {
                                text: draft.text,
                                position,
                                expected_model_revision: model_revision,
                            }),
                        })),
                        ..Default::default()
                    });
                    s.store
                        .promote_draft(&draft_id, decimal(&draft_revision)?, &command)?;
                    (command, lease)
                };
                self.rpc(
                    Request::SubmitCommand(SubmitRemoteCommand {
                        command: Some(command),
                        lease_proof: Some(lease),
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            RenewSession {
                session_id,
                session_revision,
            } => {
                let target = self.target(&session_id, &session_revision)?;
                let (proof, sequence, generation) = {
                    let s = self.state.lock().unwrap();
                    (
                        s.leases
                            .get(&session_id)
                            .cloned()
                            .context("no active lease")?,
                        *s.lease_sequences
                            .get(&session_id)
                            .context("lease sequence")?,
                        s.generation,
                    )
                };
                let result = self
                    .rpc(
                        Request::RenewLease(RenewControlLease {
                            request_id: new_id(),
                            target: Some(ControlLeaseTarget {
                                resource: Some(control_lease_target::Resource::Session(
                                    SessionLeaseTarget {
                                        target: Some(target),
                                    },
                                )),
                            }),
                            lease_proof: Some(proof),
                            expected_renew_sequence: sequence,
                            request_nonce: nonce.clone(),
                        }),
                        nonce,
                        false,
                    )
                    .await?;
                if let Some(bridge_message::Message::LeaseResponse(ControlLeaseResponse {
                    result: Some(control_lease_response::Result::Granted(g)),
                    ..
                })) = &result.message
                {
                    let mut s = self.state.lock().unwrap();
                    ensure!(
                        s.connected && s.generation == generation,
                        "connection superseded"
                    );
                    s.lease_sequences.insert(session_id, g.renew_sequence);
                }
                result
            }
            AcquireCreate { catalog_index } => {
                let t = self.create_target(catalog_index)?;
                self.acquire(
                    ControlLeaseTarget {
                        resource: Some(control_lease_target::Resource::CreateScope(t)),
                    },
                    format!("create:{catalog_index}"),
                    nonce,
                )
                .await?
            }
            AcquireSession {
                session_id,
                session_revision,
            } => {
                let t = self.target(&session_id, &session_revision)?;
                self.acquire(
                    ControlLeaseTarget {
                        resource: Some(control_lease_target::Resource::Session(
                            SessionLeaseTarget { target: Some(t) },
                        )),
                    },
                    session_id,
                    nonce,
                )
                .await?
            }
            Create { catalog_index } => {
                let t = self.create_target(catalog_index)?;
                self.submit(
                    remote_command::Body::CreateSession(CreateSessionCommand {
                        target: Some(t),
                        payload: Some(CreateSession {}),
                    }),
                    &format!("create:{catalog_index}"),
                    false,
                    nonce,
                )
                .await?
            }
            Send {
                session_id,
                session_revision,
                model_revision,
                text,
            } => {
                let s = self.snapshot(&session_id)?;
                let target = self.target(&session_id, &session_revision)?;
                let revision = decimal(&model_revision)?;
                ensure!(
                    s.model_configuration
                        .as_ref()
                        .is_some_and(|m| m.status == ModelConfigurationStatus::Ready as i32
                            && m.model_revision == revision),
                    "model must be confirmed"
                );
                ensure!(
                    !text.trim().is_empty() && text.len() <= 48 * 1024,
                    "message bounds"
                );
                let position = Some(if let Some(turn_id) = s.active_turn_id {
                    send_message::Position::AfterTurn(PreviousTurn { turn_id })
                } else {
                    send_message::Position::FirstTurn(InitialTurn {})
                });
                self.submit(
                    remote_command::Body::SendMessage(SendMessageCommand {
                        target: Some(target),
                        payload: Some(SendMessage {
                            text,
                            position,
                            expected_model_revision: revision,
                        }),
                    }),
                    &session_id,
                    false,
                    nonce,
                )
                .await?
            }
            Steer {
                session_id,
                session_revision,
                turn_id,
                text,
            } => {
                let target = self.target(&session_id, &session_revision)?;
                self.submit(
                    remote_command::Body::SteerTurn(SteerTurnCommand {
                        target: Some(target),
                        payload: Some(SteerTurn {
                            text,
                            expected_turn_id: turn_id,
                        }),
                    }),
                    &session_id,
                    false,
                    nonce,
                )
                .await?
            }
            Stop {
                session_id,
                session_revision,
                turn_id,
            } => {
                let target = self.target(&session_id, &session_revision)?;
                self.submit(
                    remote_command::Body::InterruptTurn(InterruptTurnCommand {
                        target: Some(target),
                        payload: Some(InterruptTurn { turn_id }),
                    }),
                    &session_id,
                    true,
                    nonce,
                )
                .await?
            }
            Approve {
                session_id,
                session_revision,
                approval_id,
                decision,
            } => {
                let s = self.snapshot(&session_id)?;
                let target = self.target(&session_id, &session_revision)?;
                let a = s
                    .pending_controls
                    .iter()
                    .find_map(|p| match &p.control {
                        Some(pending_control::Control::Approval(a))
                            if a.approval_id == approval_id =>
                        {
                            Some(a)
                        }
                        _ => None,
                    })
                    .context("stale approval")?;
                self.submit(
                    remote_command::Body::ResolveApproval(ResolveApprovalCommand {
                        target: Some(target),
                        payload: Some(ResolveApproval {
                            approval_id,
                            upstream_request_id: a.upstream_request_id.clone(),
                            request_revision: a.request_revision,
                            content_digest: a.content_digest.clone(),
                            decision,
                        }),
                    }),
                    &session_id,
                    false,
                    nonce,
                )
                .await?
            }
            Answer {
                session_id,
                session_revision,
                question_id,
                answers,
            } => {
                let s = self.snapshot(&session_id)?;
                let target = self.target(&session_id, &session_revision)?;
                let q = s
                    .pending_controls
                    .iter()
                    .find_map(|p| match &p.control {
                        Some(pending_control::Control::Question(q))
                            if q.question_id == question_id =>
                        {
                            Some(q)
                        }
                        _ => None,
                    })
                    .context("stale question")?;
                self.submit(
                    remote_command::Body::AnswerQuestion(AnswerQuestionCommand {
                        target: Some(target),
                        payload: Some(AnswerQuestion {
                            question_id,
                            schema_revision: q.schema_revision,
                            answers,
                        }),
                    }),
                    &session_id,
                    false,
                    nonce,
                )
                .await?
            }
            Models {
                session_id,
                kind,
                cursor,
            } => {
                let s = self.snapshot(&session_id)?;
                let m = s.model_configuration.context("model configuration")?;
                self.rpc(
                    Request::ReadModelOptions(ReadModelOptions {
                        session_id,
                        runtime_epoch: s.runtime_epoch.context("epoch")?,
                        expected_model_revision: m.model_revision,
                        expected_model_catalog_revision: m.model_catalog_revision,
                        kind,
                        page_cursor: cursor,
                        page_size: 32,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            SetModel {
                session_id,
                session_revision,
                model_revision,
                catalog_revision,
                kind,
                option_id,
            } => {
                let target = self.target(&session_id, &session_revision)?;
                self.submit(
                    remote_command::Body::SetModelOption(SetModelOptionCommand {
                        target: Some(target),
                        payload: Some(SetModelOption {
                            expected_model_revision: decimal(&model_revision)?,
                            expected_model_catalog_revision: catalog_revision,
                            kind,
                            option_id,
                        }),
                    }),
                    &session_id,
                    false,
                    nonce,
                )
                .await?
            }
            Retry { command_id } => {
                let (command, receipt) = {
                    let s = self.state.lock().unwrap();
                    let d = s.current.as_ref().context("current desktop")?;
                    s.store
                        .outbox_command(&d.client_device_id, &d.pairing_epoch, &command_id)?
                        .context("outbox command for current pairing")?
                };
                if receipt.as_ref().is_some_and(|r| r.status >= 5) {
                    return Ok(serde_json::to_value(receipt)?);
                }
                let stop = matches!(command.body, Some(remote_command::Body::InterruptTurn(_)));
                let lease = if stop {
                    None
                } else {
                    let key = command_target_key(&command)?;
                    Some(
                        self.state
                            .lock()
                            .unwrap()
                            .leases
                            .get(&key)
                            .cloned()
                            .context("lease required for retry")?,
                    )
                };
                self.rpc(
                    Request::SubmitCommand(SubmitRemoteCommand {
                        command: Some(command),
                        lease_proof: lease,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    stop,
                )
                .await?
            }
            Status { command_id } => {
                let (c, generation) = {
                    let s = self.state.lock().unwrap();
                    let d = s.current.as_ref().context("current desktop")?;
                    let (c, _) = s
                        .store
                        .outbox_command(&d.client_device_id, &d.pairing_epoch, &command_id)?
                        .context("outbox command for current pairing")?;
                    (c, s.generation)
                };
                let response = self
                    .rpc(
                        Request::CommandStatus(CommandStatusRequest {
                            client_device_id: c.client_device_id.clone(),
                            pairing_epoch: c.pairing_epoch.clone(),
                            command_id: c.command_id.clone(),
                            command_digest: c.command_digest.clone(),
                            request_nonce: nonce.clone(),
                        }),
                        nonce,
                        false,
                    )
                    .await?;
                if let Some(bridge_message::Message::CommandStatus(CommandStatusResponse {
                    bridge_identity_epoch,
                    result: Some(command_status_response::Result::NotFound(absent)),
                    ..
                })) = response.message.as_ref()
                {
                    let mut s = self.state.lock().unwrap();
                    ensure!(
                        s.connected
                            && s.generation == generation
                            && s.current
                                .as_ref()
                                .is_some_and(|d| d.identity_epoch == *bridge_identity_epoch)
                            && absent.client_device_id == c.client_device_id
                            && absent.pairing_epoch == c.pairing_epoch
                            && absent.command_id == c.command_id
                            && absent.command_digest == c.command_digest,
                        "status binding mismatch"
                    );
                    if matches!(c.body, Some(remote_command::Body::InterruptTurn(_))) {
                        // Absence is a lookup observation, not a receipt or permission to resubmit.
                        s.stop_lookups_not_found.insert(c.command_id);
                    }
                }
                response
            }
            Unknowns {
                cursor,
                control_revision,
            } => {
                self.rpc(
                    Request::ListUnknownCommands(ListUnknownCommands {
                        page_cursor: cursor,
                        page_size: 32,
                        request_nonce: nonce.clone(),
                        expected_control_revision: decimal(&control_revision)?,
                        ..Default::default()
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            ResolveUnknown {
                resolution_id,
                command_id,
                command_digest,
                target_digest,
                blocker_id,
                resolution,
            } => {
                self.rpc(
                    Request::ResolveUnknown(ResolveUnknownRequest {
                        resolution_id,
                        command_id,
                        command_digest,
                        target_digest,
                        blocker_id,
                        resolution,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?
            }
            ObserveBlocker { blocker_id } => {
                let request = {
                    let s = self.state.lock().unwrap();
                    let blocker = s
                        .unknowns
                        .iter()
                        .find(|b| b.blocker_id == blocker_id)
                        .context("refresh the unknown command list before observing")?;
                    ReadUnknownObservation {
                        command_id: blocker.command_id.clone(),
                        command_digest: blocker.command_digest.clone(),
                        target_digest: blocker.target_digest.clone(),
                        blocker_id,
                        request_nonce: nonce.clone(),
                    }
                };
                self.rpc(Request::ReadUnknownObservation(request), nonce, false)
                    .await?
            }
            ResolveBlocker {
                blocker_id,
                resolution,
            } => {
                let mut request = {
                    let s = self.state.lock().unwrap();
                    let key = format!("unknown-resolution:{blocker_id}");
                    if let Some(bytes) = s.store.metadata(&key)? {
                        let old: ResolveUnknownRequest = serde_json::from_slice(&bytes)?;
                        ensure!(old.resolution == resolution, "resolution already pending");
                        old
                    } else {
                        let b = s
                            .unknowns
                            .iter()
                            .find(|b| b.blocker_id == blocker_id)
                            .context("refresh the unknown command list before confirming")?;
                        let r = ResolveUnknownRequest {
                            resolution_id: new_id(),
                            command_id: b.command_id.clone(),
                            command_digest: b.command_digest.clone(),
                            target_digest: b.target_digest.clone(),
                            blocker_id,
                            resolution,
                            request_nonce: vec![],
                        };
                        s.store.set_metadata(&key, &serde_json::to_vec(&r)?)?;
                        r
                    }
                };
                request.request_nonce = nonce.clone();
                self.rpc(Request::ResolveUnknown(request), nonce, false)
                    .await?
            }
        };
        Ok(serde_json::to_value(message)?)
    }
    fn bootstrap(&self) -> Result<BridgeSessionBootstrap> {
        let s = self.state.lock().unwrap();
        ensure!(s.connected, "offline");
        s.bootstrap.clone().context("bootstrap")
    }
    fn create_target(&self, index: usize) -> Result<CreateSessionTarget> {
        let b = self.bootstrap()?;
        let entry = b
            .agent_catalog
            .context("catalog")?
            .entries
            .get(index)
            .cloned()
            .context("catalog entry not loaded")?;
        let p = entry.project.context("project")?;
        let profile = entry.agent_profile.context("profile")?;
        Ok(CreateSessionTarget {
            device_id: b.device_id,
            environment_id: p.environment_id,
            project_id: p.project_id,
            agent_profile_id: profile.agent_profile_id,
            scope_revision: p.scope_revision,
            capability_revision: profile.capability_revision,
        })
    }
    fn snapshot(&self, id: &str) -> Result<SessionSnapshot> {
        self.state.lock().unwrap().store.snapshot(id)
    }
    fn target(&self, id: &str, revision: &str) -> Result<ExistingSessionTarget> {
        let b = self.bootstrap()?;
        let s = self.snapshot(id)?;
        {
            let state = self.state.lock().unwrap();
            ensure!(
                owned(&state, id)?,
                "session belongs to a different desktop pairing"
            );
        }
        ensure!(
            s.session_revision == decimal(revision)?,
            "session changed; refresh before confirming"
        );
        Ok(ExistingSessionTarget {
            device_id: b.device_id,
            environment_id: s.environment_id,
            project_id: s.project_id,
            agent_instance_id: s.agent_instance_id.context("instance")?,
            session_id: s.session_id,
            runtime_epoch: s.runtime_epoch.context("epoch")?,
            expected_session_revision: s.session_revision,
            scope_revision: s.scope_revision,
            capability_revision: s.capability_revision.context("capabilities")?,
        })
    }
    async fn acquire(
        &self,
        target: ControlLeaseTarget,
        key: String,
        nonce: Vec<u8>,
    ) -> Result<BridgeMessage> {
        let generation = self.state.lock().unwrap().generation;
        let message = self
            .rpc(
                client_request::Request::AcquireLease(AcquireControlLease {
                    request_id: new_id(),
                    target: Some(target),
                    request_nonce: nonce.clone(),
                }),
                nonce,
                false,
            )
            .await?;
        if let Some(bridge_message::Message::LeaseResponse(ControlLeaseResponse {
            result: Some(control_lease_response::Result::Granted(g)),
            ..
        })) = &message.message
        {
            let mut s = self.state.lock().unwrap();
            // A queued reply can resume after disconnect clears the old connection's leases.
            ensure!(
                s.connected && s.generation == generation,
                "connection superseded"
            );
            s.lease_sequences.insert(key.clone(), g.renew_sequence);
            s.leases.insert(
                key,
                ControlLeaseProof {
                    lease_id: g.lease_id.clone(),
                    lease_generation: g.lease_generation,
                },
            );
        }
        Ok(message)
    }
    async fn submit(
        &self,
        body: remote_command::Body,
        key: &str,
        stop: bool,
        nonce: Vec<u8>,
    ) -> Result<BridgeMessage> {
        let (command, lease) = {
            let mut s = self.state.lock().unwrap();
            let d = s.current.clone().context("unpaired")?;
            let lease = if stop {
                None
            } else {
                Some(s.leases.get(key).cloned().context("lease required")?)
            };
            let c = seal_command(RemoteCommand {
                command_id: new_id(),
                client_device_id: d.client_device_id.clone(),
                pairing_epoch: d.pairing_epoch.clone(),
                body: Some(body),
                ..Default::default()
            });
            if let Some(remote_command::Body::SendMessage(v)) = c.body.as_ref() {
                let target = v.target.as_ref().context("send target")?;
                let id = draft_id(&d, &target.session_id);
                let old = s.store.drafts()?.into_iter().find(|v| v.id == id);
                let previous = old.as_ref().map(|v| decimal(&v.revision)).transpose()?;
                let binding = crate::drafts::Binding {
                    client_device_id: c.client_device_id.clone(),
                    pairing_epoch: c.pairing_epoch.clone(),
                    destination: crate::drafts::Destination::Existing {
                        target: target.clone(),
                    },
                };
                let revision = s.store.save_draft(
                    &id,
                    previous,
                    &binding,
                    &v.payload.as_ref().context("payload")?.text,
                )?;
                s.store.promote_draft(&id, revision, &c)?;
            } else {
                s.store.enqueue(&c)?;
            }
            (c, lease)
        };
        self.rpc(
            client_request::Request::SubmitCommand(SubmitRemoteCommand {
                command: Some(command),
                lease_proof: lease,
                request_nonce: nonce.clone(),
            }),
            nonce,
            stop,
        )
        .await
    }
    pub fn view(&self) -> Result<View> {
        let relay_routes = self
            .routes
            .lock()
            .unwrap()
            .iter()
            .map(|(id, route)| RelayRouteSummary {
                route_id: id.clone(),
                device_id: route.device.clone(),
            })
            .collect();
        let mut s = self.state.lock().unwrap();
        if s.sas
            .as_ref()
            .is_some_and(|(_, deadline)| *deadline <= Instant::now())
        {
            s.sas = None;
        }
        let outbox = match &s.current {
            Some(d) => s
                .store
                .outbox_for_pairing(&d.client_device_id, &d.pairing_epoch)?,
            None => Vec::new(),
        };
        let verified_summaries: HashMap<&str, &SessionSummary> = s
            .session_summaries
            .iter()
            .map(|summary| (summary.session_id.as_str(), summary))
            .collect();
        let verified_snapshots: HashSet<&str> =
            s.verified_snapshots.iter().map(String::as_str).collect();
        let mut sessions = s
            .store
            .snapshots()?
            .into_iter()
            .filter(|v| {
                owned(&s, &v.session_id).unwrap_or(false)
                    && (verified_snapshots.contains(v.session_id.as_str())
                        || verified_summaries
                            .get(v.session_id.as_str())
                            .is_some_and(|summary| {
                                summary.environment_id == v.environment_id
                                    && summary.project_id == v.project_id
                                    && summary.agent_profile_id == v.agent_profile_id
                                    && summary.scope_revision == v.scope_revision
                                    && summary.capability_revision == v.capability_revision
                            })
                        || catalog_allows_snapshot(&s, v))
            })
            .collect::<Vec<_>>();
        sessions.sort_by_key(|v| std::cmp::Reverse(v.control_revision));
        sessions.truncate(32);
        let event_gaps = sessions
            .iter()
            .filter_map(
                |v| match s.store.metadata(&format!("event-gap:{}", v.session_id)) {
                    Ok(Some(value)) if value == b"true" => Some(Ok(v.session_id.clone())),
                    Err(e) => Some(Err(e)),
                    _ => None,
                },
            )
            .collect::<Result<Vec<_>>>()?;
        Ok(View {
            connected: s.connected,
            devices: s
                .devices
                .iter()
                .map(|d| DeviceSummary {
                    device_id: d.device_id.clone(),
                    endpoint: d.endpoint.clone(),
                })
                .collect(),
            relay_routes,
            bootstrap: s.bootstrap.clone(),
            sessions,
            receipts: outbox.iter().filter_map(|(_, r)| r.clone()).collect(),
            pending_commands: outbox
                .iter()
                .filter(|(_, r)| r.as_ref().is_none_or(|r| r.status < 5))
                .map(|(c, _)| c.command_id.clone())
                .collect(),
            stop_targets: outbox
                .iter()
                .filter_map(|(c, r)| {
                    StopTarget::from_command(
                        c,
                        r.is_none() && s.stop_lookups_not_found.contains(&c.command_id),
                    )
                })
                .collect(),
            updates: s.updates.drain(..).collect(),
            sas: s.sas.as_ref().map(|(sas, _)| sas.clone()),
            pairing_recovery: s
                .store
                .metadata("provisional-pairing")?
                .map(|v| serde_json::from_slice::<Option<PairedDesktop>>(&v))
                .transpose()?
                .flatten()
                .is_some(),
            event_gaps,
            drafts: s
                .store
                .drafts()?
                .into_iter()
                .filter(|v| {
                    s.current.as_ref().is_some_and(|d| {
                        v.binding.client_device_id == d.client_device_id
                            && v.binding.pairing_epoch == d.pairing_epoch
                    })
                })
                .collect(),
            leased_sessions: if s.connected {
                s.leases
                    .keys()
                    .filter(|v| !v.starts_with("create:"))
                    .cloned()
                    .collect()
            } else {
                vec![]
            },
            session_summaries: s.session_summaries.clone(),
        })
    }
    async fn sync_events(&self, session: &str) -> Result<()> {
        for _ in 0..128 {
            let (epoch, after) = {
                let s = self.state.lock().unwrap();
                let snapshot = s.store.snapshot(session)?;
                let epoch = snapshot.runtime_epoch.context("runtime epoch")?;
                let after = s.store.event_cursor(session, &epoch)?;
                (epoch, after)
            };
            let nonce = rand::random::<[u8; 16]>().to_vec();
            let response = self
                .rpc(
                    client_request::Request::SubscribeRuntime(SubscribeRuntime {
                        subscription_id: new_id(),
                        session_id: session.into(),
                        runtime_epoch: epoch,
                        after_runtime_seq: after,
                        request_nonce: nonce.clone(),
                    }),
                    nonce,
                    false,
                )
                .await?;
            match response.message {
                Some(bridge_message::Message::RuntimeEvents(batch)) if batch.events.is_empty() => {
                    return Ok(())
                }
                Some(bridge_message::Message::RuntimeEvents(_)) => {}
                Some(bridge_message::Message::RuntimeGap(_)) => return Ok(()),
                _ => anyhow::bail!("event synchronization response"),
            }
        }
        anyhow::bail!("event synchronization budget exhausted; retry from durable cursor")
    }
    fn finish_pairing(&self, client: Client, mut d: PairedDesktop, intent: u64) -> Result<()> {
        let grant = client
            .bootstrap
            .grant_snapshot
            .as_ref()
            .context("pairing grant")?;
        ensure!(
            grant.client_device_id == d.client_device_id && grant.pairing_epoch == d.pairing_epoch,
            "provisional pairing identity changed"
        );
        d.device_id = client.bootstrap.device_id.clone();
        d.identity_epoch = client.bootstrap.bridge_identity_epoch.clone();
        self.attach(client, d, intent, true)
    }
}
fn draft_id(d: &PairedDesktop, session: &str) -> String {
    hex::encode(hash(
        b"IsleMind/desktop-link/draft/v1",
        format!("{}:{}:{session}", d.client_device_id, d.pairing_epoch).as_bytes(),
    ))[..32]
        .to_owned()
}
fn decimal(s: &str) -> Result<u64> {
    let n: u64 = s.parse()?;
    ensure!(s == n.to_string(), "canonical revision required");
    Ok(n)
}
fn command_target_key(c: &RemoteCommand) -> Result<String> {
    use remote_command::Body;
    Ok(match c.body.as_ref().context("operation")? {
        Body::CreateSession(_) => {
            anyhow::bail!("query original create status before restoring lease")
        }
        Body::SendMessage(v) => &v.target,
        Body::SteerTurn(v) => &v.target,
        Body::InterruptTurn(v) => &v.target,
        Body::ResolveApproval(v) => &v.target,
        Body::AnswerQuestion(v) => &v.target,
        Body::SetModelOption(v) => &v.target,
    }
    .as_ref()
    .context("target")?
    .session_id
    .clone())
}
fn apply_message(s: &mut State, m: &BridgeMessage) -> Result<()> {
    let receipt = match m.message.as_ref() {
        Some(bridge_message::Message::SubmitResponse(SubmitRemoteCommandResponse {
            result: Some(submit_remote_command_response::Result::DurableReceipt(r)),
            ..
        })) => Some(r),
        Some(bridge_message::Message::CommandStatus(CommandStatusResponse {
            result: Some(command_status_response::Result::Found(r)),
            ..
        })) => Some(r),
        _ => None,
    };
    if let Some(r) = receipt {
        ensure!(
            s.current
                .as_ref()
                .is_some_and(|d| d.identity_epoch == r.bridge_identity_epoch),
            "receipt identity"
        );
        s.store.apply_receipt(r)?;
        s.stop_lookups_not_found.remove(&r.command_id);
    }
    match m.message.as_ref() {
        Some(bridge_message::Message::SessionSnapshot(v)) => {
            let d = s.current.as_ref().context("current desktop")?;
            let tx = s.store.control.transaction()?;
            tx.execute("INSERT INTO phone_session_owners VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET device=excluded.device,epoch=excluded.epoch",rusqlite::params![v.session_id,d.device_id,d.pairing_epoch])?;
            Store::save_snapshot_tx(&tx, v)?;
            tx.commit()?;
            s.verified_snapshots.retain(|id| id != &v.session_id);
            if s.verified_snapshots.len() == 1024 {
                s.verified_snapshots.pop_front();
            }
            s.verified_snapshots.push_back(v.session_id.clone());
        }
        Some(bridge_message::Message::AgentCatalogPage(v)) => {
            let b = s.bootstrap.as_mut().context("bootstrap")?;
            let catalog = b.agent_catalog.as_mut().context("catalog")?;
            ensure!(
                catalog.grant_revision == v.grant_revision
                    && catalog.capability_catalog_revision == v.capability_catalog_revision,
                "catalog changed; reconnect"
            );
            for entry in &v.entries {
                if !catalog.entries.contains(entry) {
                    ensure!(catalog.entries.len() < 1024, "catalog quota");
                    catalog.entries.push(entry.clone());
                }
            }
            catalog.next_page_cursor = v.next_page_cursor.clone();
        }
        Some(bridge_message::Message::SessionsPage(v)) => {
            for summary in &v.sessions {
                s.session_summaries
                    .retain(|old| old.session_id != summary.session_id);
                s.session_summaries.push(summary.clone());
            }
            ensure!(s.session_summaries.len() <= 1024, "session cache quota");
        }
        Some(bridge_message::Message::UnknownCommandsPage(v)) => {
            for b in &v.blockers {
                s.unknowns.retain(|old| old.blocker_id != b.blocker_id);
                s.unknowns.push(b.clone());
            }
            ensure!(s.unknowns.len() <= 256, "unknown cache quota");
        }
        Some(bridge_message::Message::ResolveUnknown(v)) => {
            ensure!(
                s.current
                    .as_ref()
                    .is_some_and(|d| d.identity_epoch == v.bridge_identity_epoch),
                "resolution identity"
            );
            if let Some(resolve_unknown_response::Result::Recorded(receipt)) = &v.result {
                s.unknowns.retain(|b| b.blocker_id != receipt.blocker_id);
            }
        }
        Some(bridge_message::Message::UnknownCommandObservation(v)) => {
            ensure!(
                s.current
                    .as_ref()
                    .is_some_and(|d| d.identity_epoch == v.bridge_identity_epoch),
                "observation bridge identity"
            );
            let request = v
                .observation
                .as_ref()
                .and_then(|o| o.request.as_ref())
                .context("observation binding")?;
            ensure!(
                s.unknowns.iter().any(|b| b.blocker_id == request.blocker_id
                    && b.command_id == request.command_id
                    && b.command_digest == request.command_digest
                    && b.target_digest == request.target_digest
                    && b.session_id == request.session_id),
                "observation blocker binding"
            );
        }
        Some(bridge_message::Message::PendingControlsPage(v)) => {
            let mut snapshot = s.store.snapshot(&v.session_id)?;
            ensure!(
                snapshot.control_revision == v.control_revision,
                "control view changed"
            );
            for control in &v.controls {
                if !snapshot.pending_controls.contains(control) {
                    snapshot.pending_controls.push(control.clone());
                }
            }
            snapshot.pending_controls_complete = v.complete;
            snapshot.next_pending_controls_cursor = v.next_page_cursor.clone();
            let tx = s.store.control.transaction()?;
            Store::save_snapshot_tx(&tx, &snapshot)?;
            tx.commit()?;
        }
        Some(bridge_message::Message::RuntimeEvents(v)) => {
            let previous = s.store.event_cursor(&v.session_id, &v.runtime_epoch)?;
            let first = v.events.iter().find(|e| e.runtime_seq > previous);
            if first.is_some_and(|e| e.runtime_seq != previous + 1) {
                s.synced_runtime_epochs.remove(&v.session_id);
                s.store
                    .set_metadata(&format!("event-gap:{}", v.session_id), b"true")?;
            } else if v.events.is_empty() {
                if !v.request_nonce.is_empty()
                    && s.store.snapshot(&v.session_id)?.runtime_epoch.as_ref()
                        == Some(&v.runtime_epoch)
                {
                    s.store
                        .set_metadata(&format!("event-gap:{}", v.session_id), b"false")?;
                    s.synced_runtime_epochs
                        .insert(v.session_id.clone(), v.runtime_epoch.clone());
                }
            } else {
                s.store.append_events(
                    &v.session_id,
                    &v.runtime_epoch,
                    &v.events,
                    64 * 1024 * 1024,
                )?;
            }
        }
        Some(bridge_message::Message::RuntimeGap(v)) => {
            s.synced_runtime_epochs.remove(&v.session_id);
            s.store
                .set_metadata(&format!("event-gap:{}", v.session_id), b"true")?;
        }
        Some(bridge_message::Message::GrantChanged(_)) => {
            s.leases.clear();
            s.bootstrap = None;
            s.session_summaries.clear();
            s.verified_snapshots.clear();
            s.synced_runtime_epochs.clear();
            s.updates.clear();
        }
        _ => {}
    }
    // RPC responses are delivered directly; keep only coalesced notifications for the UI.
    if matches!(
        m.message,
        Some(
            bridge_message::Message::RuntimeEvents(_) | bridge_message::Message::SessionSnapshot(_)
        )
    ) {
        let kind = std::mem::discriminant(m.message.as_ref().unwrap());
        if matches!(m.message, Some(bridge_message::Message::SessionSnapshot(_))) {
            s.updates
                .retain(|old| std::mem::discriminant(old.message.as_ref().unwrap()) != kind);
        }
    }
    if s.updates.len() == 128 {
        s.updates.pop_front();
    }
    s.updates.push_back(m.clone());
    Ok(())
}
fn message_nonce(message: &BridgeMessage) -> Option<&Vec<u8>> {
    use bridge_message::Message;
    match message.message.as_ref()? {
        Message::LeaseResponse(v) => Some(&v.request_nonce),
        Message::SubmitResponse(v) => Some(&v.request_nonce),
        Message::CommandStatus(v) => Some(&v.request_nonce),
        Message::SessionSnapshot(v) => Some(&v.request_nonce),
        Message::AgentCatalogPage(v) => Some(&v.request_nonce),
        Message::SessionsPage(v) => Some(&v.request_nonce),
        Message::ModelOptionsPage(v) => Some(&v.request_nonce),
        Message::UnknownCommandsPage(v) => Some(&v.request_nonce),
        Message::ResolveUnknown(v) => Some(&v.request_nonce),
        Message::UnknownCommandObservation(v) => Some(&v.request_nonce),
        Message::SessionHistory(v) => Some(&v.request_nonce),
        Message::ItemContentPage(v) => Some(&v.request_nonce),
        Message::PendingControlsPage(v) => Some(&v.request_nonce),
        Message::RuntimeEvents(v) => Some(&v.request_nonce),
        Message::RuntimeGap(v) => Some(&v.request_nonce),
        Message::Error(v) => Some(&v.request_nonce),
        _ => None,
    }
}
fn catalog_allows_snapshot(s: &State, snapshot: &SessionSnapshot) -> bool {
    // This is positive evidence only: the bootstrap catalog can be just one page.
    s.bootstrap
        .as_ref()
        .and_then(|b| b.agent_catalog.as_ref())
        .is_some_and(|catalog| {
            catalog.entries.iter().any(|entry| {
                entry
                    .permissions
                    .contains(&(PairingPermission::Read as i32))
                    && entry.project.as_ref().is_some_and(|project| {
                        project.environment_id == snapshot.environment_id
                            && project.project_id == snapshot.project_id
                            && project.scope_revision == snapshot.scope_revision
                    })
                    && entry.agent_profile.as_ref().is_some_and(|profile| {
                        profile.agent_profile_id == snapshot.agent_profile_id
                            && snapshot.capability_revision.as_ref()
                                == Some(&profile.capability_revision)
                    })
            })
        })
}

fn owned(s: &State, id: &str) -> Result<bool> {
    let Some(d) = &s.current else {
        return Ok(false);
    };
    Ok(s.store.control.query_row(
        "SELECT EXISTS(SELECT 1 FROM phone_session_owners WHERE id=? AND device=? AND epoch=?)",
        rusqlite::params![id, d.device_id, d.pairing_epoch],
        |r| r.get(0),
    )?)
}

#[cfg(all(test, feature = "offline-tests"))]
mod pairing_lifetime_tests {
    use super::*;
    use crate::{
        crypto::Cipher,
        pairing::Offers,
        transport::{read_binary, write_binary, Channel},
        unix_ms,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::{net::TcpListener, task::JoinHandle};

    struct PairingPeer {
        qr: String,
        expires_at_ms: u64,
        accepted: Arc<AtomicUsize>,
        hello: oneshot::Receiver<()>,
        release: Option<oneshot::Sender<()>>,
        task: JoinHandle<Result<()>>,
    }
    impl PairingPeer {
        async fn new(lifetime_ms: u64, paused: bool) -> Result<Self> {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let mut offer =
                Offers::default().create(&format!("ws://{}", listener.local_addr()?))?;
            offer.expires_at_ms = unix_ms() + lifetime_ms;
            let psk: [u8; 32] = hex::decode(&offer.psk)?.try_into().unwrap();
            let accepted = Arc::new(AtomicUsize::new(0));
            let accepted_peer = accepted.clone();
            let (hello_tx, hello) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel();
            let task = tokio::spawn(async move {
                let (socket, _) = listener.accept().await?;
                accepted_peer.fetch_add(1, Ordering::SeqCst);
                let mut ws = tokio_tungstenite::accept_async(socket).await?;
                let identity = Identity::generate()?;
                let mut hs = identity.pairing(&psk, false)?;
                let mut buffer = vec![0; 65535];
                hs.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
                let n = hs.write_message(&[], &mut buffer)?;
                write_binary(&mut ws, buffer[..n].to_vec()).await?;
                hs.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
                let mut channel = Channel::new(ws, Cipher::new(hs)?, false);
                channel.receive_hello().await?;
                let _ = hello_tx.send(());
                release_rx.await?;
                channel
                    .send_hello(ProtocolHelloFrame {
                        hello: Some(protocol_hello_frame::Hello::ServerHello(ServerHello {
                            selected_version: Some(SupportedProtocolVersion {
                                major: 1,
                                minor: 0,
                                schema_fingerprint: schema_fingerprint(),
                            }),
                            bridge_build: "offline-pairing-lifetime".into(),
                        })),
                    })
                    .await?;
                // Keep the real Noise channel alive until the phone drops the pending pairing.
                let _ = channel.receive().await;
                Ok(())
            });
            let mut peer = Self {
                qr: serde_json::to_string(&offer)?,
                expires_at_ms: offer.expires_at_ms,
                accepted,
                hello,
                release: Some(release_tx),
                task,
            };
            if !paused {
                peer.release();
            }
            Ok(peer)
        }
        fn release(&mut self) {
            if let Some(release) = self.release.take() {
                let _ = release.send(());
            }
        }
        async fn expire(&self) {
            tokio::time::sleep(Duration::from_millis(
                self.expires_at_ms.saturating_sub(unix_ms()) + 5,
            ))
            .await;
        }
    }
    impl Drop for PairingPeer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }
    fn phone() -> Result<(tempfile::TempDir, Arc<Phone>)> {
        let directory = tempfile::tempdir()?;
        let phone = Phone::open(directory.path(), &Phone::generate_record()?)?;
        Ok((directory, phone))
    }

    struct ConnectionPeer {
        device: PairedDesktop,
        qr: String,
        hello: oneshot::Receiver<()>,
        release: Option<oneshot::Sender<()>>,
        task: JoinHandle<Result<()>>,
    }
    impl ConnectionPeer {
        async fn new(phone: &Phone, device_id: &str, pairing: bool) -> Result<Self> {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let endpoint = format!("ws://{}", listener.local_addr()?);
            let identity = Identity::generate()?;
            let device = PairedDesktop {
                device_id: device_id.into(),
                endpoint: endpoint.clone(),
                bridge_key: identity.public.clone(),
                client_device_id: "fixture-phone".into(),
                pairing_epoch: "fixture-pairing".into(),
                identity_epoch: "fixture-bridge".into(),
            };
            let offer = Offers::default().create(&endpoint)?;
            let qr = serde_json::to_string(&offer)?;
            let psk: [u8; 32] = hex::decode(&offer.psk)?.try_into().unwrap();
            let peer_device = device.clone();
            let phone_key = phone.identity.public.clone();
            let (hello_tx, hello) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel();
            let task = tokio::spawn(async move {
                let mut bootstrap = BridgeSessionBootstrap {
                    device_id: peer_device.device_id,
                    bridge_identity_epoch: peer_device.identity_epoch,
                    grant_snapshot: Some(PairingGrantSnapshot {
                        client_device_id: peer_device.client_device_id,
                        pairing_epoch: peer_device.pairing_epoch,
                        ..Default::default()
                    }),
                    ..Default::default()
                };
                let hello = || ProtocolHelloFrame {
                    hello: Some(protocol_hello_frame::Hello::ServerHello(ServerHello {
                        selected_version: Some(SupportedProtocolVersion {
                            major: 1,
                            minor: 0,
                            schema_fingerprint: schema_fingerprint(),
                        }),
                        bridge_build: "offline-connection-intent".into(),
                    })),
                };
                // Confirmation reconnects with the same identity after the pairing receipt.
                let pairing_channel = if pairing {
                    let (socket, _) = listener.accept().await?;
                    let mut ws = tokio_tungstenite::accept_async(socket).await?;
                    let mut hs = identity.pairing(&psk, false)?;
                    let mut buffer = vec![0; 65535];
                    hs.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
                    let n = hs.write_message(&[], &mut buffer)?;
                    write_binary(&mut ws, buffer[..n].to_vec()).await?;
                    hs.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
                    let mut channel = Channel::new(ws, Cipher::new(hs)?, false);
                    channel.receive_hello().await?;
                    channel.send_hello(hello()).await?;
                    let protocol_envelope::Body::ClientRequest(ClientRequest {
                        request: Some(client_request::Request::FinalizePairing(finalize)),
                    }) = channel.receive().await?
                    else {
                        anyhow::bail!("pairing finalization required");
                    };
                    bootstrap.grant_snapshot = Some(PairingGrantSnapshot {
                        client_device_id: finalize.client_device_id.clone(),
                        pairing_epoch: finalize.pairing_epoch.clone(),
                        ..Default::default()
                    });
                    channel
                        .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                            message: Some(bridge_message::Message::PairingFinalized(
                                PairingFinalized {
                                    request_nonce: finalize.request_nonce,
                                    client_device_id: finalize.client_device_id,
                                    pairing_epoch: finalize.pairing_epoch,
                                    ..Default::default()
                                },
                            )),
                        }))
                        .await?;
                    Some(channel)
                } else {
                    None
                };
                let (socket, _) = listener.accept().await?;
                let mut ws = tokio_tungstenite::accept_async(socket).await?;
                let mut hs = identity.paired(&phone_key, false)?;
                let mut buffer = vec![0; 65535];
                hs.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
                let n = hs.write_message(&[], &mut buffer)?;
                write_binary(&mut ws, buffer[..n].to_vec()).await?;
                let mut channel = Channel::new(ws, Cipher::new(hs)?, false);
                channel.receive_hello().await?;
                let _ = hello_tx.send(());
                release_rx.await?;
                channel.send_hello(hello()).await?;
                channel
                    .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                        message: Some(bridge_message::Message::Bootstrap(bootstrap)),
                    }))
                    .await?;
                drop(pairing_channel);
                let _ = channel.receive().await;
                Ok(())
            });
            Ok(Self {
                device,
                qr,
                hello,
                release: Some(release_tx),
                task,
            })
        }
        async fn action(&self, phone: &Phone, entry: &str) -> Result<Action> {
            match entry {
                "connect" => {
                    phone
                        .state
                        .lock()
                        .unwrap()
                        .devices
                        .push(self.device.clone());
                    Ok(Action::Connect {
                        device_id: self.device.device_id.clone(),
                        route_id: None,
                    })
                }
                "recover" => {
                    phone.state.lock().unwrap().store.set_metadata(
                        "provisional-pairing",
                        &serde_json::to_vec(&Some(&self.device))?,
                    )?;
                    Ok(Action::RecoverPairing)
                }
                "pair" => Ok(Action::ConfirmPairing {
                    sas: phone.scan_pairing(&self.qr).await?,
                }),
                _ => unreachable!(),
            }
        }
        fn release(&mut self) {
            if let Some(release) = self.release.take() {
                let _ = release.send(());
            }
        }
    }
    impl Drop for ConnectionPeer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    #[tokio::test]
    async fn connection_intent_keeps_newer_target_when_handshakes_finish_out_of_order() -> Result<()>
    {
        for entry in ["connect", "recover", "pair"] {
            for newer_finishes_first in [false, true] {
                let (_directory, phone) = phone()?;
                let mut old = ConnectionPeer::new(&phone, "old", entry == "pair").await?;
                let action = old.action(&phone, entry).await?;
                let old_phone = phone.clone();
                let old_connect = tokio::spawn(async move { old_phone.execute(action).await });
                timeout(Duration::from_secs(2), &mut old.hello).await??;
                let mut newer = ConnectionPeer::new(&phone, "new", false).await?;
                let action = newer.action(&phone, "connect").await?;
                let new_phone = phone.clone();
                let new_connect = tokio::spawn(async move { new_phone.execute(action).await });
                timeout(Duration::from_secs(2), &mut newer.hello).await??;
                let provisional = phone
                    .state
                    .lock()
                    .unwrap()
                    .store
                    .metadata("provisional-pairing")?;
                let result = if newer_finishes_first {
                    newer.release();
                    timeout(Duration::from_secs(2), new_connect).await???;
                    old.release();
                    timeout(Duration::from_secs(2), old_connect).await??
                } else {
                    old.release();
                    let result = timeout(Duration::from_secs(2), old_connect).await??;
                    assert!(!phone.view()?.connected, "{entry}");
                    newer.release();
                    timeout(Duration::from_secs(2), new_connect).await???;
                    result
                };
                assert_eq!(result.unwrap_err().to_string(), "connection superseded");
                timeout(Duration::from_secs(2), &mut old.task).await???;
                let view = phone.view()?;
                assert!(view.connected, "{entry}");
                assert_eq!(
                    view.bootstrap.context("current bootstrap")?.device_id,
                    "new"
                );
                assert_eq!(
                    phone
                        .state
                        .lock()
                        .unwrap()
                        .store
                        .metadata("provisional-pairing")?,
                    provisional,
                    "{entry}"
                );
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn disconnect_intent_prevents_late_handshakes_from_reconnecting() -> Result<()> {
        for entry in ["connect", "recover", "pair"] {
            let (_directory, phone) = phone()?;
            let mut peer = ConnectionPeer::new(&phone, "desktop", entry == "pair").await?;
            let action = peer.action(&phone, entry).await?;
            let connecting_phone = phone.clone();
            let connecting = tokio::spawn(async move { connecting_phone.execute(action).await });
            timeout(Duration::from_secs(2), &mut peer.hello).await??;
            phone.execute(Action::Disconnect).await?;
            peer.release();
            let result = timeout(Duration::from_secs(2), connecting).await??;
            timeout(Duration::from_secs(2), &mut peer.task).await???;
            assert!(!phone.view()?.connected, "{entry}");
            assert!(phone.connection.lock().unwrap().is_none(), "{entry}");
            assert_eq!(result.unwrap_err().to_string(), "connection superseded");
        }
        Ok(())
    }

    #[tokio::test]
    async fn connection_intent_waiting_confirmation_preserves_new_pending_pairing() -> Result<()> {
        let (_directory, phone) = phone()?;
        let mut peer = PairingPeer::new(120000, true).await?;
        let scanning_phone = phone.clone();
        let qr = peer.qr.clone();
        let scan = tokio::spawn(async move { scanning_phone.scan_pairing(&qr).await });
        timeout(Duration::from_secs(2), &mut peer.hello).await??;
        let mut confirm = Box::pin(phone.execute(Action::ConfirmPairing {
            sas: "obsolete confirmation".into(),
        }));
        assert!(futures_util::poll!(confirm.as_mut()).is_pending());
        phone.execute(Action::Disconnect).await?;
        peer.release();
        let sas = timeout(Duration::from_secs(2), scan).await???;
        let result = timeout(Duration::from_secs(2), confirm).await?;
        assert_eq!(result.unwrap_err().to_string(), "connection superseded");
        assert!(phone.pairing.lock().await.is_some());
        let view = phone.view()?;
        assert_eq!(view.sas.as_deref(), Some(sas.as_str()));
        assert!(!view.connected);
        assert!(!view.pairing_recovery);
        Ok(())
    }

    #[tokio::test]
    async fn connection_intent_pairing_keeps_current_connection_until_ready() -> Result<()> {
        for entry in ["recover", "pair"] {
            let (_directory, phone) = phone()?;
            let mut previous = ConnectionPeer::new(&phone, "previous", false).await?;
            let action = previous.action(&phone, "connect").await?;
            previous.release();
            timeout(Duration::from_secs(2), phone.execute(action)).await??;
            // A queued RPC can retain senders after replacement; shutdown must still close
            // the previous transport instead of relying on the last sender being dropped.
            let _previous_connection = phone.connection.lock().unwrap().clone().unwrap();
            let mut peer = ConnectionPeer::new(&phone, "desktop", entry == "pair").await?;
            let action = peer.action(&phone, entry).await?;
            let pairing_phone = phone.clone();
            let pairing = tokio::spawn(async move { pairing_phone.execute(action).await });
            timeout(Duration::from_secs(2), &mut peer.hello).await??;
            let view = phone.view()?;
            assert!(view.connected, "{entry}");
            assert_eq!(
                view.bootstrap.context("previous bootstrap")?.device_id,
                "previous"
            );
            peer.release();
            timeout(Duration::from_secs(2), pairing).await???;
            timeout(Duration::from_secs(2), &mut previous.task).await???;
            let view = phone.view()?;
            assert!(view.connected, "{entry}");
            assert_eq!(
                view.bootstrap.context("current bootstrap")?.device_id,
                "desktop"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn connection_intent_entry_points_still_connect() -> Result<()> {
        for entry in ["connect", "recover", "pair"] {
            let (_directory, phone) = phone()?;
            let mut peer = ConnectionPeer::new(&phone, "desktop", entry == "pair").await?;
            let action = peer.action(&phone, entry).await?;
            peer.release();
            timeout(Duration::from_secs(2), phone.execute(action)).await??;
            let view = phone.view()?;
            assert!(view.connected, "{entry}");
            assert_eq!(
                view.bootstrap.context("current bootstrap")?.device_id,
                "desktop"
            );
            assert!(phone.connection.lock().unwrap().is_some(), "{entry}");
            assert!(view
                .devices
                .iter()
                .any(|device| device.device_id == "desktop"));
            assert!(!view.pairing_recovery, "{entry}");
        }
        Ok(())
    }

    fn rpc_queue(phone: &Phone) -> mpsc::Receiver<Rpc> {
        let (normal, pending) = mpsc::channel(1);
        let (stop, _) = mpsc::channel(1);
        let (shutdown, _) = tokio::sync::watch::channel(false);
        *phone.connection.lock().unwrap() = Some(Connection {
            normal,
            stop,
            shutdown,
        });
        pending
    }

    fn answer(phone: &Phone, sent: Rpc, reply: bridge_message::Message) -> Result<()> {
        let reply = BridgeMessage {
            message: Some(reply),
        };
        apply_message(&mut phone.state.lock().unwrap(), &reply)?;
        sent.reply.send(Ok(reply)).ok().context("RPC caller")
    }

    #[tokio::test]
    async fn lost_stop_reply_keeps_turn_binding_and_queries_the_original_command() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let record = Phone::generate_record()?;
        let phone = Phone::open(directory.path(), &record)?;
        let desktop = PairedDesktop {
            device_id: "desktop".into(),
            endpoint: String::new(),
            bridge_key: vec![],
            client_device_id: "phone".into(),
            pairing_epoch: "pairing".into(),
            identity_epoch: "bridge".into(),
        };
        phone.state.lock().unwrap().current = Some(desktop.clone());
        let (normal, _normal_rx) = mpsc::channel(1);
        let (stop, mut stop_rx) = mpsc::channel(1);
        let (shutdown, _) = tokio::sync::watch::channel(false);
        *phone.connection.lock().unwrap() = Some(Connection {
            normal,
            stop,
            shutdown,
        });
        let body = remote_command::Body::InterruptTurn(InterruptTurnCommand {
            target: Some(ExistingSessionTarget {
                session_id: "fixture-session".into(),
                runtime_epoch: "fixture-epoch".into(),
                ..Default::default()
            }),
            payload: Some(InterruptTurn {
                turn_id: "fixture-turn".into(),
            }),
        });
        let (submit, command) = tokio::join!(
            phone.submit(body, "fixture-session", true, vec![1]),
            async {
                let sent = timeout(Duration::from_secs(2), stop_rx.recv())
                    .await?
                    .context("original stop")?;
                // Drop the reply sender without sending an acknowledgement.
                match sent.request.request {
                    Some(client_request::Request::SubmitCommand(submit)) => {
                        submit.command.context("submitted stop")
                    }
                    _ => anyhow::bail!("expected one stop on the priority queue"),
                }
            }
        );
        assert!(submit.is_err());
        let command = command?;
        drop(phone);

        let reopened = Phone::open(directory.path(), &record)?;
        {
            let mut state = reopened.state.lock().unwrap();
            state.current = Some(desktop);
            state.connected = true;
        }
        let initial = serde_json::to_value(reopened.view()?)?;
        assert_eq!(
            initial["pendingCommands"],
            serde_json::json!([command.command_id])
        );
        assert_eq!(
            initial["stopTargets"],
            serde_json::json!([{
                "commandId": command.command_id,
                "sessionId": "fixture-session",
                "runtimeEpoch": "fixture-epoch",
                "turnId": "fixture-turn",
                "notFound": false,
            }])
        );
        assert_eq!(initial["receipts"], serde_json::json!([]));

        let mut status_rx = rpc_queue(&reopened);
        for case in [
            "bridge",
            "pairing",
            "client",
            "digest",
            "command",
            "generation",
            "valid",
        ] {
            let mut missing = CommandNotFound {
                client_device_id: command.client_device_id.clone(),
                pairing_epoch: command.pairing_epoch.clone(),
                command_id: command.command_id.clone(),
                command_digest: command.command_digest.clone(),
            };
            match case {
                "pairing" => missing.pairing_epoch = "other-pairing".into(),
                "client" => missing.client_device_id = "other-client".into(),
                "digest" => missing.command_digest = vec![0; 32],
                "command" => missing.command_id = "other-command".into(),
                _ => {}
            }
            let (lookup, peer) = tokio::join!(
                reopened.execute(Action::Status {
                    command_id: command.command_id.clone()
                }),
                async {
                    let sent = timeout(Duration::from_secs(2), status_rx.recv())
                        .await?
                        .context("status query")?;
                    assert!(matches!(&sent.request.request,
                        Some(client_request::Request::CommandStatus(status)) if status.command_id == command.command_id
                            && status.command_digest == command.command_digest && status.pairing_epoch == command.pairing_epoch));
                    if case == "generation" {
                        reopened.state.lock().unwrap().generation += 1;
                    }
                    let request_nonce = sent.nonce.clone();
                    answer(
                        &reopened,
                        sent,
                        bridge_message::Message::CommandStatus(CommandStatusResponse {
                            request_nonce,
                            bridge_identity_epoch: if case == "bridge" {
                                "other-bridge"
                            } else {
                                "bridge"
                            }
                            .into(),
                            result: Some(command_status_response::Result::NotFound(missing)),
                        }),
                    )
                }
            );
            peer?;
            assert_eq!(lookup.is_ok(), case == "valid", "status binding: {case}");
            let view = serde_json::to_value(reopened.view()?)?;
            assert_eq!(view["pendingCommands"], initial["pendingCommands"]);
            assert_eq!(view["receipts"], initial["receipts"]);
            assert_eq!(view["stopTargets"][0]["notFound"], case == "valid");
        }

        let (lookup, peer) = tokio::join!(
            reopened.execute(Action::Status {
                command_id: command.command_id.clone()
            }),
            async {
                let sent = timeout(Duration::from_secs(2), status_rx.recv())
                    .await?
                    .context("status query")?;
                assert!(matches!(&sent.request.request,
                    Some(client_request::Request::CommandStatus(status)) if status.command_id == command.command_id
                        && status.command_digest == command.command_digest && status.pairing_epoch == command.pairing_epoch));
                let request_nonce = sent.nonce.clone();
                answer(
                    &reopened,
                    sent,
                    bridge_message::Message::CommandStatus(CommandStatusResponse {
                        request_nonce,
                        result: Some(command_status_response::Result::Found(CommandReceipt {
                            bridge_identity_epoch: "bridge".into(),
                            client_device_id: command.client_device_id.clone(),
                            pairing_epoch: command.pairing_epoch.clone(),
                            command_id: command.command_id.clone(),
                            operation: RemoteOperation::InterruptTurn as i32,
                            command_digest: command.command_digest.clone(),
                            target_digest: target_digest(&command)?,
                            ledger_revision: 1,
                            status: CommandStatus::Succeeded as i32,
                            session_id: Some("fixture-session".into()),
                            interrupt_outcome: InterruptOutcome::Stopped as i32,
                            ..Default::default()
                        })),
                        ..Default::default()
                    }),
                )
            }
        );
        lookup?;
        peer?;
        let recovered = reopened.view()?;
        assert!(recovered.pending_commands.is_empty());
        assert_eq!(recovered.receipts.len(), 1);
        assert_eq!(
            recovered.receipts[0].interrupt_outcome,
            InterruptOutcome::Stopped as i32
        );
        assert_eq!(
            serde_json::to_value(recovered)?["stopTargets"],
            initial["stopTargets"]
        );
        assert!(matches!(
            status_rx.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
        Ok(())
    }

    #[tokio::test]
    async fn delivered_lease_reply_cannot_repopulate_disconnected_control() -> Result<()> {
        let (_directory, phone) = phone()?;
        let session = "fixture-session";
        phone.state.lock().unwrap().connected = true;
        let mut pending = rpc_queue(&phone);
        let (result, peer) = tokio::join!(
            phone.acquire(ControlLeaseTarget::default(), session.into(), vec![1]),
            async {
                let sent = pending.recv().await.context("lease request")?;
                assert!(matches!(
                    &sent.request.request,
                    Some(client_request::Request::AcquireLease(_))
                ));
                let request_nonce = sent.nonce.clone();
                answer(
                    &phone,
                    sent,
                    bridge_message::Message::LeaseResponse(ControlLeaseResponse {
                        request_nonce,
                        result: Some(control_lease_response::Result::Granted(ControlLeaseGrant {
                            lease_id: vec![7],
                            lease_generation: 1,
                            renew_sequence: 3,
                            ..Default::default()
                        })),
                    }),
                )?;
                // The old connection delivered the reply, but its caller has not resumed yet.
                phone.disconnect();
                Ok::<_, anyhow::Error>(())
            }
        );
        peer?;
        let state = phone.state.lock().unwrap();
        assert!(!state.leases.contains_key(session));
        assert!(!state.lease_sequences.contains_key(session));
        assert_eq!(result.unwrap_err().to_string(), "connection superseded");
        Ok(())
    }

    #[tokio::test]
    async fn delivered_renewal_cannot_overwrite_reconnected_control() -> Result<()> {
        let (_directory, phone) = phone()?;
        let session = "fixture-session";
        let old_lease = ControlLeaseProof {
            lease_id: vec![7],
            lease_generation: 1,
        };
        let new_lease = ControlLeaseProof {
            lease_id: vec![8],
            lease_generation: 2,
        };
        {
            let mut s = phone.state.lock().unwrap();
            s.connected = true;
            s.bootstrap = Some(BridgeSessionBootstrap {
                device_id: "desktop".into(),
                ..Default::default()
            });
            s.current = Some(PairedDesktop {
                device_id: "desktop".into(),
                endpoint: String::new(),
                bridge_key: vec![],
                client_device_id: "phone".into(),
                pairing_epoch: "pairing".into(),
                identity_epoch: "bridge".into(),
            });
            s.leases.insert(session.into(), old_lease.clone());
            s.lease_sequences.insert(session.into(), 2);
            let tx = s.store.control.transaction()?;
            tx.execute(
                "INSERT INTO phone_session_owners VALUES(?, 'desktop', 'pairing')",
                [session],
            )?;
            Store::save_snapshot_tx(
                &tx,
                &SessionSnapshot {
                    session_id: session.into(),
                    session_revision: 1,
                    runtime_epoch: Some("runtime".into()),
                    agent_instance_id: Some("agent".into()),
                    capability_revision: Some("capability".into()),
                    ..Default::default()
                },
            )?;
            tx.commit()?;
        }
        let mut pending = rpc_queue(&phone);
        let (result, replacement) = tokio::join!(
            phone.execute(Action::RenewSession {
                session_id: session.into(),
                session_revision: "1".into(),
            }),
            async {
                let sent = pending.recv().await.context("renewal request")?;
                assert!(matches!(
                    &sent.request.request,
                    Some(client_request::Request::RenewLease(request))
                        if request.lease_proof.as_ref() == Some(&old_lease)
                            && request.expected_renew_sequence == 2
                ));
                let request_nonce = sent.nonce.clone();
                answer(
                    &phone,
                    sent,
                    bridge_message::Message::LeaseResponse(ControlLeaseResponse {
                        request_nonce,
                        result: Some(control_lease_response::Result::Granted(ControlLeaseGrant {
                            lease_id: old_lease.lease_id.clone(),
                            lease_generation: old_lease.lease_generation,
                            renew_sequence: 3,
                            ..Default::default()
                        })),
                    }),
                )?;
                phone.disconnect();
                let replacement = rpc_queue(&phone);
                let mut s = phone.state.lock().unwrap();
                s.connected = true;
                s.leases.insert(session.into(), new_lease.clone());
                s.lease_sequences.insert(session.into(), 0);
                Ok::<_, anyhow::Error>(replacement)
            }
        );
        let _replacement = replacement?;
        let s = phone.state.lock().unwrap();
        assert_eq!(s.leases.get(session), Some(&new_lease));
        assert_eq!(s.lease_sequences.get(session), Some(&0));
        assert_eq!(result.unwrap_err().to_string(), "connection superseded");
        Ok(())
    }

    #[tokio::test]
    async fn failed_runtime_replay_does_not_hide_readable_history() -> Result<()> {
        use bridge_message::Message;
        use client_request::Request;
        let (_directory, phone) = phone()?;
        let session = "fixture-session";
        let epoch = "fixture-epoch";
        let gap_key = format!("event-gap:{session}");
        {
            let mut s = phone.state.lock().unwrap();
            let tx = s.store.control.transaction()?;
            Store::save_snapshot_tx(
                &tx,
                &SessionSnapshot {
                    session_id: session.into(),
                    runtime_epoch: Some(epoch.into()),
                    ..Default::default()
                },
            )?;
            tx.commit()?;
            s.store.set_metadata(&gap_key, b"true")?;
        }
        let mut pending = rpc_queue(&phone);
        let history = || Action::History {
            session_id: session.into(),
            cursor: String::new(),
            view_id: None,
        };
        let reject_replay = |sent: Rpc| {
            assert!(
                matches!(&sent.request.request, Some(Request::SubscribeRuntime(request))
                if request.session_id == session && request.runtime_epoch == epoch)
            );
            let request_nonce = sent.nonce.clone();
            answer(
                &phone,
                sent,
                Message::Error(BridgeError {
                    request_nonce,
                    code: bridge_error::Code::BridgeErrorBusy as i32,
                }),
            )
        };
        let item = MaterializedItem {
            item_id: "fixture-message".into(),
            content: Some(materialized_item::Content::Message(
                MessageContentSnapshot {
                    utf8_prefix: b"persisted transcript".to_vec(),
                    ..Default::default()
                },
            )),
            ..Default::default()
        };
        let answer_history = |sent: Rpc| {
            assert!(
                matches!(&sent.request.request, Some(Request::ReadSessionHistory(request))
                if request.session_id == session && request.before_page_cursor.is_empty())
            );
            let request_nonce = sent.nonce.clone();
            answer(
                &phone,
                sent,
                Message::SessionHistory(SessionHistoryPage {
                    session_id: session.into(),
                    request_nonce,
                    items: vec![item.clone()],
                    ..Default::default()
                }),
            )
        };

        let (page, peer) = tokio::join!(phone.execute(history()), async {
            reject_replay(pending.recv().await.context("first replay")?)?;
            let sent = timeout(Duration::from_secs(2), pending.recv())
                .await
                .context("history RPC not sent after replay error")?
                .context("first history page")?;
            answer_history(sent)
        });
        peer?;
        let page = page.context("read materialized history after failed replay")?;
        assert_eq!(
            page["message"]["sessionHistory"]["items"][0],
            serde_json::to_value(&item)?
        );
        assert_eq!(
            phone.state.lock().unwrap().store.metadata(&gap_key)?,
            Some(b"true".to_vec()),
            "materialized history must not clear the replay gap"
        );

        let (sync, peer) = tokio::join!(
            phone.execute(Action::SyncEvents {
                session_id: session.into()
            }),
            async { reject_replay(pending.recv().await.context("explicit replay")?) }
        );
        peer?;
        assert!(
            sync.is_err(),
            "explicit replay must still surface its failure"
        );

        let (page, peer) = tokio::join!(phone.execute(history()), async {
            reject_replay(pending.recv().await.context("replay retried")?)?;
            answer_history(
                timeout(Duration::from_secs(2), pending.recv())
                    .await?
                    .context("retried history page")?,
            )
        });
        page?;
        peer?;
        Ok(())
    }

    #[tokio::test]
    async fn history_distinguishes_missing_runtime_epoch_from_corrupt_snapshot() -> Result<()> {
        let (_directory, phone) = phone()?;
        {
            let mut s = phone.state.lock().unwrap();
            let tx = s.store.control.transaction()?;
            Store::save_snapshot_tx(
                &tx,
                &SessionSnapshot {
                    session_id: "no-runtime-epoch".into(),
                    ..Default::default()
                },
            )?;
            tx.execute(
                "INSERT INTO sessions(id,snapshot) VALUES('corrupt',X'FF')",
                [],
            )?;
            tx.commit()?;
        }
        let mut pending = rpc_queue(&phone);
        let history = |session: &str| Action::History {
            session_id: session.into(),
            cursor: String::new(),
            view_id: None,
        };
        for session in ["no-runtime-epoch", "no-local-snapshot"] {
            let (page, peer) = tokio::join!(phone.execute(history(session)), async {
                let sent = timeout(Duration::from_secs(2), pending.recv())
                    .await?
                    .context("independent history request")?;
                assert!(matches!(&sent.request.request,
                    Some(client_request::Request::ReadSessionHistory(request))
                    if request.session_id == session));
                let request_nonce = sent.nonce.clone();
                answer(
                    &phone,
                    sent,
                    bridge_message::Message::SessionHistory(SessionHistoryPage {
                        session_id: session.into(),
                        request_nonce,
                        ..Default::default()
                    }),
                )
            });
            peer?;
            assert_eq!(page?["message"]["sessionHistory"]["sessionId"], session);
        }
        let error = phone.execute(history("corrupt")).await.unwrap_err();
        assert!(error.is::<prost::DecodeError>());
        assert!(phone.state.lock().unwrap().synced_runtime_epochs.is_empty());
        assert!(matches!(
            pending.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
        Ok(())
    }

    #[tokio::test]
    async fn reopening_history_after_disconnect_replays_missed_turn_evidence() -> Result<()> {
        let (_directory, phone) = phone()?;
        let session = "fixture-session";
        let epoch = "fixture-epoch";
        {
            let mut s = phone.state.lock().unwrap();
            let tx = s.store.control.transaction()?;
            Store::save_snapshot_tx(
                &tx,
                &SessionSnapshot {
                    session_id: session.into(),
                    runtime_epoch: Some(epoch.into()),
                    ..Default::default()
                },
            )?;
            tx.commit()?;
        }
        let history = || Action::History {
            session_id: session.into(),
            cursor: String::new(),
            view_id: None,
        };
        let empty_batch = |nonce| RuntimeEventBatch {
            session_id: session.into(),
            runtime_epoch: epoch.into(),
            request_nonce: nonce,
            ..Default::default()
        };
        let answer_history = |sent: Rpc| {
            assert!(matches!(
                &sent.request.request,
                Some(client_request::Request::ReadSessionHistory(_))
            ));
            let reply = SessionHistoryPage {
                session_id: session.into(),
                request_nonce: sent.nonce.clone(),
                ..Default::default()
            };
            answer(&phone, sent, bridge_message::Message::SessionHistory(reply))
        };
        let mut pending = rpc_queue(&phone);
        let (initial, replies) = tokio::join!(phone.execute(history()), async {
            let sent: Rpc = pending.recv().await.context("initial subscribe")?;
            assert!(matches!(&sent.request.request,
                Some(client_request::Request::SubscribeRuntime(v)) if v.after_runtime_seq == 0));
            let batch = empty_batch(sent.nonce.clone());
            answer(&phone, sent, bridge_message::Message::RuntimeEvents(batch))?;
            answer_history(pending.recv().await.context("initial page")?)
        });
        replies?;
        initial?;
        phone.disconnect();

        let model_event = RuntimeEvent {
            runtime_seq: 1,
            first_runtime_seq: 1,
            event: Some(runtime_event::Event::TurnModelReported(
                TurnModelReportedEvent {
                    turn_id: "fixture-turn".into(),
                    source_evidence_digest: vec![7; 32],
                    report: Some(TurnModelReport {
                        kind: turn_model_report::Kind::TurnModelReportModel as i32,
                        model_display_id: "fixture/model".into(),
                        ..Default::default()
                    }),
                },
            )),
            ..Default::default()
        };
        let mut pending = rpc_queue(&phone);
        let (reopened, replies) = tokio::join!(phone.execute(history()), async {
            let sent = pending.recv().await.context("reconnect subscribe")?;
            assert!(
                matches!(&sent.request.request,
                Some(client_request::Request::SubscribeRuntime(v)) if v.after_runtime_seq == 0),
                "opening history on a new connection must replay from the durable cursor"
            );
            let mut batch = empty_batch(sent.nonce.clone());
            batch.first_runtime_seq = 1;
            batch.last_runtime_seq = 1;
            batch.events = vec![model_event.clone()];
            answer(&phone, sent, bridge_message::Message::RuntimeEvents(batch))?;
            let sent = pending.recv().await.context("reconnect caught up")?;
            assert!(matches!(&sent.request.request,
                Some(client_request::Request::SubscribeRuntime(v)) if v.after_runtime_seq == 1));
            let batch = empty_batch(sent.nonce.clone());
            answer(&phone, sent, bridge_message::Message::RuntimeEvents(batch))?;
            answer_history(pending.recv().await.context("reconnect page")?)
        });
        replies?;
        reopened?;
        assert_eq!(
            phone
                .state
                .lock()
                .unwrap()
                .store
                .history(session, epoch, 0, 10)?,
            vec![model_event]
        );
        let (same_connection, reply) = tokio::join!(phone.execute(history()), async {
            answer_history(pending.recv().await.context("same-connection page")?)
        });
        reply?;
        same_connection?;
        Ok(())
    }

    #[tokio::test]
    async fn stale_reply_is_visible_only_for_history_continuations() -> Result<()> {
        let (_directory, phone) = phone()?;
        let (normal, mut pending) = mpsc::channel(1);
        let (stop, _) = mpsc::channel(1);
        let (shutdown, _) = tokio::sync::watch::channel(false);
        *phone.connection.lock().unwrap() = Some(Connection {
            normal,
            stop,
            shutdown,
        });
        use bridge_error::Code::{BridgeErrorNotAuthorized, BridgeErrorStaleCursor};
        use client_request::Request;
        for (request, code, forwarded) in [
            (
                Request::ReadSessionHistory(ReadSessionHistory {
                    before_page_cursor: "cursor".into(),
                    ..Default::default()
                }),
                BridgeErrorStaleCursor,
                true,
            ),
            (
                Request::ReadSessionHistory(ReadSessionHistory::default()),
                BridgeErrorStaleCursor,
                false,
            ),
            (
                Request::FetchSessionSnapshot(FetchSessionSnapshot::default()),
                BridgeErrorStaleCursor,
                false,
            ),
            (
                Request::ReadSessionHistory(ReadSessionHistory {
                    before_page_cursor: "cursor".into(),
                    ..Default::default()
                }),
                BridgeErrorNotAuthorized,
                false,
            ),
        ] {
            let (response, ()) = tokio::join!(phone.rpc(request, vec![1; 16], false), async {
                let sent: Rpc = pending.recv().await.unwrap();
                sent.reply
                    .send(Ok(BridgeMessage {
                        message: Some(bridge_message::Message::Error(BridgeError {
                            request_nonce: sent.nonce,
                            code: code as i32,
                        })),
                    }))
                    .unwrap();
            });
            assert_eq!(response.is_ok(), forwarded);
        }
        Ok(())
    }

    #[tokio::test]
    async fn expired_pending_allows_fresh_scan_and_hides_sas() -> Result<()> {
        let (_directory, phone) = phone()?;
        let old = PairingPeer::new(2000, false).await?;
        let sas = phone.scan_pairing(&old.qr).await?;
        assert_eq!(phone.view()?.sas.as_deref(), Some(sas.as_str()));
        let fresh = PairingPeer::new(120000, false).await?;
        assert_eq!(
            phone.scan_pairing(&fresh.qr).await.unwrap_err().to_string(),
            "pairing already pending"
        );
        assert_eq!(fresh.accepted.load(Ordering::SeqCst), 0);
        old.expire().await;
        assert!(phone.view()?.sas.is_none());
        assert!(phone
            .scan_pairing("not-json")
            .await
            .unwrap_err()
            .is::<serde_json::Error>());
        assert!(phone.view()?.sas.is_none());
        let fresh_sas = phone.scan_pairing(&fresh.qr).await?;
        assert_eq!(phone.view()?.sas.as_deref(), Some(fresh_sas.as_str()));
        assert_eq!(fresh.accepted.load(Ordering::SeqCst), 1);
        Ok(())
    }

    #[tokio::test]
    async fn expired_confirmation_does_not_create_provisional_recovery() -> Result<()> {
        let (_directory, phone) = phone()?;
        let old = PairingPeer::new(2000, false).await?;
        let sas = phone.scan_pairing(&old.qr).await?;
        old.expire().await;
        assert_eq!(
            phone
                .execute(Action::ConfirmPairing { sas })
                .await
                .unwrap_err()
                .to_string(),
            "pairing expired; scan again"
        );
        let state = phone.view()?;
        assert!(state.sas.is_none());
        assert!(!state.pairing_recovery);
        let fresh = PairingPeer::new(120000, false).await?;
        phone.scan_pairing(&fresh.qr).await?;
        Ok(())
    }

    #[tokio::test]
    async fn mismatched_confirmation_consumes_sas_without_recovery() -> Result<()> {
        let (_directory, phone) = phone()?;
        let pending = PairingPeer::new(120000, false).await?;
        phone.scan_pairing(&pending.qr).await?;
        let error = phone
            .execute(Action::ConfirmPairing {
                sas: "invalid".into(),
            })
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "SAS mismatch");
        let state = phone.view()?;
        assert!(state.sas.is_none());
        assert!(!state.pairing_recovery);
        let fresh = PairingPeer::new(120000, false).await?;
        phone.scan_pairing(&fresh.qr).await?;
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_scans_preserve_first_pending_pairing() -> Result<()> {
        let (_directory, phone) = phone()?;
        let mut first = PairingPeer::new(120000, true).await?;
        let scan_phone = phone.clone();
        let first_qr = first.qr.clone();
        let first_scan = tokio::spawn(async move { scan_phone.scan_pairing(&first_qr).await });
        timeout(Duration::from_secs(2), &mut first.hello).await??;
        let second = PairingPeer::new(120000, false).await?;
        let second_scan = phone.scan_pairing(&second.qr);
        tokio::pin!(second_scan);
        assert!(timeout(Duration::from_millis(50), &mut second_scan)
            .await
            .is_err());
        assert_eq!(second.accepted.load(Ordering::SeqCst), 0);
        first.release();
        let first_sas = timeout(Duration::from_secs(2), first_scan).await???;
        assert_eq!(
            second_scan.await.unwrap_err().to_string(),
            "pairing already pending"
        );
        assert_eq!(phone.view()?.sas.as_deref(), Some(first_sas.as_str()));
        assert_eq!(second.accepted.load(Ordering::SeqCst), 0);
        Ok(())
    }

    #[tokio::test]
    async fn offer_expiry_bounds_stalled_handshake_and_releases_scan() -> Result<()> {
        let (_directory, phone) = phone()?;
        let mut stalled = PairingPeer::new(1000, true).await?;
        let scan_phone = phone.clone();
        let stalled_qr = stalled.qr.clone();
        let scan = tokio::spawn(async move { scan_phone.scan_pairing(&stalled_qr).await });
        timeout(Duration::from_secs(2), &mut stalled.hello).await??;
        let error = timeout(Duration::from_secs(2), scan).await??.unwrap_err();
        assert!(error.is::<tokio::time::error::Elapsed>());
        assert!(phone.view()?.sas.is_none());
        let fresh = PairingPeer::new(120000, false).await?;
        phone.scan_pairing(&fresh.qr).await?;
        assert_eq!(fresh.accepted.load(Ordering::SeqCst), 1);
        Ok(())
    }
}
