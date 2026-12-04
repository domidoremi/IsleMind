use crate::session::{spawn_actor, ActorCommand, ActorHandle, ActorObservation};
use anyhow::{ensure, Context, Result};
use desktop_link_adapter::profile::{AgentIntegrationProfile, SignedProfile};
use desktop_link_core::{
    authority::{Admission, Authority, Peer},
    crypto::{Cipher, Identity},
    transport::{read_binary, websocket_config, write_binary, Channel},
    unix_ms,
};
use desktop_link_protocol::*;
use prost::Message;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{
    net::TcpListener,
    sync::broadcast,
    time::{timeout, timeout_at, Duration, Instant},
};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

struct CapturePath<'a>(&'a mut String);
fn question_capability(
    profile: &desktop_link_adapter::profile::AgentIntegrationProfile,
    conformance_test: bool,
) -> bool {
    profile.supports_questions
        && (profile.driver != desktop_link_adapter::profile::Driver::CodexStdio
            || (conformance_test && !profile.test_only && profile.experimental_questions()))
}

pub(crate) fn host_environment(
    command: &mut tokio::process::Command,
    profile: &desktop_link_adapter::profile::AgentIntegrationProfile,
) {
    for name in ["SYSTEMROOT", "WINDIR", "TEMP", "TMP"]
        .into_iter()
        .chain(profile.allowed_environment.iter().map(String::as_str))
    {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
}
impl tokio_tungstenite::tungstenite::handshake::server::Callback for CapturePath<'_> {
    fn on_request(
        self,
        request: &tokio_tungstenite::tungstenite::handshake::server::Request,
        response: tokio_tungstenite::tungstenite::handshake::server::Response,
    ) -> std::result::Result<
        tokio_tungstenite::tungstenite::handshake::server::Response,
        tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
    > {
        *self.0 = request.uri().path().to_owned();
        Ok(response)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    pub environment: String,
    pub id: String,
    pub display_name: String,
    pub directory: PathBuf,
    pub scope_revision: u64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileEntry {
    pub id: String,
    pub display_name: String,
    pub signed_profile: PathBuf,
    pub runtime_version: String,
    pub capability_revision: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub adapter_executable: PathBuf,
    pub trusted_profile_key: String,
    pub offline_test: bool,
    #[serde(default)]
    pub conformance_test: bool,
    pub projects: Vec<Project>,
    pub profiles: Vec<ProfileEntry>,
}
impl Config {
    pub fn preflight_conformance(&self) -> Result<()> {
        ensure!(
            self.conformance_test && !self.offline_test,
            "preflight requires real conformance configuration"
        );
        ensure!(
            !self.projects.is_empty() && !self.profiles.is_empty(),
            "conformance preflight requires a configured project and signed profile"
        );
        self.verify_profiles()?;
        Ok(())
    }

    fn verify_profiles(&self) -> Result<HashMap<String, AgentIntegrationProfile>> {
        ensure!(
            !self.offline_test || !self.conformance_test,
            "mutually exclusive runtime modes"
        );
        ensure!(
            self.projects.len() <= 64 && self.profiles.len() <= 64,
            "catalog configuration limit"
        );
        ensure!(
            self.adapter_executable.is_absolute() && self.adapter_executable.is_file(),
            "adapter executable must be an existing absolute file"
        );
        for project in &self.projects {
            ensure!(
                project.directory.is_absolute() && project.directory.is_dir(),
                "configured project must be an existing absolute directory"
            );
        }
        let trusted: [u8; 32] = hex::decode(&self.trusted_profile_key)
            .context("invalid trusted profile key")?
            .try_into()
            .map_err(|_| anyhow::anyhow!("trusted profile key length"))?;
        let mut profiles = HashMap::new();
        for entry in &self.profiles {
            let bytes =
                std::fs::read(&entry.signed_profile).context("cannot read signed profile")?;
            let signed: SignedProfile =
                serde_json::from_slice(&bytes).context("invalid signed profile JSON")?;
            let profile = signed
                .verify(&trusted, self.offline_test)
                .context("signed profile signature or executable check failed")?;
            if profile.test_only {
                ensure!(self.offline_test, "fixture mode required");
            } else {
                ensure!(
                    self.conformance_test,
                    "real products require explicit conformance mode"
                );
                profile
                    .validate_conformance()
                    .context("fixed Codex executable, schema or mode does not match")?;
                ensure!(
                    profile
                        .allowed_environment
                        .iter()
                        .any(|name| name == "CODEX_HOME"),
                    "signed profile must forward CODEX_HOME"
                );
            }
            ensure!(
                profile.id == entry.id && profile.runtime_version == entry.runtime_version,
                "profile identity mismatch"
            );
            ensure!(
                profiles.insert(entry.id.clone(), profile).is_none(),
                "duplicate profile"
            );
        }
        Ok(profiles)
    }
}
pub struct Service {
    pub authority: Arc<Mutex<Authority>>,
    pub config: Config,
    pub updates: broadcast::Sender<BridgeMessage>,
    pub actors: tokio::sync::Mutex<HashMap<String, ActorHandle>>,
    pub shutdown: tokio::sync::watch::Sender<bool>,
    pub offers: Mutex<desktop_link_core::pairing::Offers>,
    views: Mutex<crate::views::Views>,
    connections: Arc<tokio::sync::Semaphore>,
    profile_capabilities: HashMap<String, Vec<CapabilityEntry>>,
    pub(crate) verified_profiles: HashMap<String, AgentIntegrationProfile>,
    #[cfg(all(windows, feature = "conformance-trace"))]
    pub(crate) startup_evidence: Option<crate::adapter_image::EvidenceSink>,
    #[cfg(all(windows, feature = "conformance-trace"))]
    pub(crate) engineering_ipc_dir: Option<std::path::PathBuf>,
}
impl Service {
    pub fn new(authority: Authority, config: Config) -> Result<Arc<Self>> {
        let verified_profiles = config.verify_profiles()?;
        let mut profile_capabilities = HashMap::new();
        for (id, profile) in &verified_profiles {
            let native = profile.driver == desktop_link_adapter::profile::Driver::CodexStdio;
            let capabilities = [1, 2, 3, 4, 5, 6, 7, 8, 11, 12]
                .into_iter()
                .map(|operation| {
                    let supported = match operation {
                        3 => native,
                        5 => !native || (config.conformance_test && !profile.test_only),
                        6 => question_capability(profile, config.conformance_test),
                        _ => true,
                    };
                    CapabilityEntry {
                        operation,
                        state: if !supported {
                            2
                        } else if config.conformance_test {
                            3
                        } else {
                            1
                        },
                        mode: 2,
                        reason_code: if supported && config.conformance_test {
                            "CONFORMANCE_PENDING"
                        } else if supported {
                            if profile.test_only {
                                "OFFLINE_FIXTURE_ONLY"
                            } else {
                                "CONFORMANCE_PENDING"
                            }
                        } else {
                            "UNSUPPORTED_BY_DRIVER"
                        }
                        .into(),
                    }
                })
                .collect();
            profile_capabilities.insert(id.clone(), capabilities);
        }
        let (updates, _) = broadcast::channel(128);
        let (shutdown, _) = tokio::sync::watch::channel(false);
        Ok(Arc::new(Self {
            authority: Arc::new(Mutex::new(authority)),
            config,
            updates,
            actors: tokio::sync::Mutex::new(HashMap::new()),
            shutdown,
            offers: Mutex::new(Default::default()),
            views: Mutex::new(Default::default()),
            connections: Arc::new(tokio::sync::Semaphore::new(16)),
            profile_capabilities,
            verified_profiles,
            #[cfg(all(windows, feature = "conformance-trace"))]
            startup_evidence: None,
            #[cfg(all(windows, feature = "conformance-trace"))]
            engineering_ipc_dir: None,
        }))
    }

    #[cfg(all(windows, feature = "conformance-trace"))]
    pub fn new_with_startup_evidence(
        authority: Authority,
        config: Config,
        private_output: &std::path::Path,
    ) -> Result<Arc<Self>> {
        Self::new_with_acceptance_evidence(authority, config, Some(private_output), None)
    }

    #[cfg(all(windows, feature = "conformance-trace"))]
    pub fn new_with_acceptance_evidence(
        authority: Authority,
        config: Config,
        startup_output: Option<&std::path::Path>,
        engineering_output: Option<std::path::PathBuf>,
    ) -> Result<Arc<Self>> {
        ensure!(
            config.conformance_test || config.offline_test,
            "explicit acceptance mode required"
        );
        ensure!(
            startup_output.is_none_or(|path| path.is_absolute() && path.is_dir()),
            "absolute acceptance output directory required"
        );
        let engineering_ipc_dir = engineering_output
            .as_deref()
            .map(crate::engineering_ipc::output_directory)
            .transpose()?;
        let mut service = Self::new(authority, config)?;
        let fields = Arc::get_mut(&mut service).unwrap();
        fields.startup_evidence = startup_output.map(crate::adapter_image::EvidenceSink::new);
        fields.engineering_ipc_dir = engineering_ipc_dir;
        Ok(service)
    }
    pub fn bootstrap(&self, peer: &Peer) -> Result<BridgeSessionBootstrap> {
        let page = self.catalog_page(peer, None)?;
        let a = self.authority.lock().unwrap();
        Ok(BridgeSessionBootstrap {
            bridge_identity_epoch: a.identity_epoch.clone(),
            device_id: a.device.clone(),
            control_revision: a.store.revision()?,
            grant_snapshot: Some(PairingGrantSnapshot {
                client_device_id: peer.device.clone(),
                pairing_epoch: peer.epoch.clone(),
                grant_revision: page.grant_revision,
            }),
            capability_catalog_revision: page.capability_catalog_revision.clone(),
            agent_catalog: Some(page),
        })
    }
    fn catalog_page(
        &self,
        peer: &Peer,
        request: Option<&ReadAgentCatalog>,
    ) -> Result<AgentCatalogPage> {
        let a = self.authority.lock().unwrap();
        let grants = a.grants(peer)?;
        let mut entries = vec![];
        let grant_revision = a.grant_revision(peer)?;
        for g in grants
            .iter()
            .filter(|g| g.permissions.contains(&(PairingPermission::Read as i32)))
        {
            let Some(p) = self.config.projects.iter().find(|p| {
                p.environment == g.environment
                    && p.id == g.project
                    && p.scope_revision == g.scope_revision
            }) else {
                continue;
            };
            let Some(profile) = self
                .config
                .profiles
                .iter()
                .find(|p| p.id == g.profile && p.capability_revision == g.capability_revision)
            else {
                continue;
            };
            entries.push(AgentCatalogEntry {
                project: Some(ProjectSummary {
                    environment_id: p.environment.clone(),
                    project_id: p.id.clone(),
                    display_name: p.display_name.clone(),
                    scope_revision: p.scope_revision,
                }),
                agent_profile: Some(AgentProfileSummary {
                    agent_profile_id: profile.id.clone(),
                    display_name: profile.display_name.clone(),
                    runtime_name: profile.id.clone(),
                    runtime_version: profile.runtime_version.clone(),
                    adapter_version: "0.1.0".into(),
                    capability_revision: profile.capability_revision.clone(),
                    capabilities: self
                        .profile_capabilities
                        .get(&profile.id)
                        .cloned()
                        .unwrap_or_default(),
                }),
                permissions: g.permissions.clone(),
            });
        }
        let catalog_revision = hex::encode(hash(
            b"IsleMind/desktop-link/catalog/v1",
            &serde_json::to_vec(&grants)?,
        ));
        entries.sort_by(|a, b| {
            let a = a.project.as_ref().unwrap();
            let b = b.project.as_ref().unwrap();
            (&a.environment_id, &a.project_id).cmp(&(&b.environment_id, &b.project_id))
        });
        let reader = format!("{}:{}", peer.device, peer.epoch);
        let revision = format!("{grant_revision}:{catalog_revision}");
        let (offset, size, nonce) = if let Some(q) = request {
            ensure!(
                (1..=32).contains(&q.page_size)
                    && q.expected_grant_revision == grant_revision
                    && q.expected_capability_catalog_revision == catalog_revision,
                "catalog revision"
            );
            (
                a.cursors
                    .offset(&q.page_cursor, &reader, "catalog", &revision)?,
                q.page_size as usize,
                q.request_nonce.clone(),
            )
        } else {
            (0, 32, vec![])
        };
        ensure!(offset <= entries.len(), "catalog cursor");
        let mut page = AgentCatalogPage {
            grant_revision,
            capability_catalog_revision: catalog_revision.clone(),
            request_nonce: nonce,
            ..Default::default()
        };
        for e in entries.iter().skip(offset).take(size) {
            page.entries.push(e.clone());
            if page.encoded_len() > PAGE_LIMIT - 2048 {
                page.entries.pop();
                break;
            }
        }
        if offset + page.entries.len() < entries.len() {
            page.next_page_cursor = a.cursors.issue(
                &format!("{}:{}", peer.device, peer.epoch),
                "catalog",
                &format!("{grant_revision}:{catalog_revision}"),
                offset + page.entries.len(),
            )?;
        }
        Ok(page)
    }
    pub async fn handle(
        self: &Arc<Self>,
        peer: &Peer,
        req: ClientRequest,
    ) -> Result<BridgeMessage> {
        use bridge_message::Message as B;
        use client_request::Request;
        let reply = match req.request.context("client request")? {
            Request::AcquireLease(v) => {
                let nonce = v.request_nonce.clone();
                let result = self
                    .authority
                    .lock()
                    .unwrap()
                    .acquire(peer, &v, unix_ms())?;
                B::LeaseResponse(ControlLeaseResponse {
                    request_nonce: nonce,
                    result: Some(control_lease_response::Result::Granted(result)),
                })
            }
            Request::RenewLease(v) => {
                let result = self.authority.lock().unwrap().renew(peer, &v, unix_ms())?;
                B::LeaseResponse(ControlLeaseResponse {
                    request_nonce: v.request_nonce,
                    result: Some(control_lease_response::Result::Granted(result)),
                })
            }
            Request::ReleaseLease(v) => {
                let r = self.authority.lock().unwrap().release(peer, &v)?;
                B::LeaseResponse(ControlLeaseResponse {
                    request_nonce: v.request_nonce,
                    result: Some(control_lease_response::Result::Released(r)),
                })
            }
            Request::SubmitCommand(v) => {
                let cmd = v.command.as_ref().context("command")?;
                if let Some(old) = self.authority.lock().unwrap().lookup_command(peer, cmd)? {
                    let result = match old {
                        Admission::Existing(r) => {
                            submit_remote_command_response::Result::DurableReceipt(r)
                        }
                        Admission::Conflict => {
                            submit_remote_command_response::Result::DigestConflict(
                                CommandDigestConflict {
                                    command_id: cmd.command_id.clone(),
                                },
                            )
                        }
                        Admission::New(_) => unreachable!(),
                    };
                    return Ok(BridgeMessage {
                        message: Some(B::SubmitResponse(SubmitRemoteCommandResponse {
                            request_nonce: v.request_nonce,
                            result: Some(result),
                        })),
                    });
                }
                let body = cmd.body.as_ref().context("operation")?;
                let profile = if let remote_command::Body::CreateSession(v) = body {
                    v.target
                        .as_ref()
                        .context("create target")?
                        .agent_profile_id
                        .clone()
                } else {
                    self.authority
                        .lock()
                        .unwrap()
                        .readable_snapshot(peer, command_session(cmd)?)?
                        .agent_profile_id
                };
                let operation = desktop_link_core::authority::operation(body);
                let capability = if operation == RemoteOperation::SetModelOption {
                    12
                } else {
                    operation as i32
                };
                ensure!(
                    self.profile_capabilities
                        .get(&profile)
                        .is_some_and(|values| values.iter().any(|v| v.operation == capability
                            && (v.state == 1
                                || (self.config.conformance_test
                                    && v.state == 3
                                    && v.reason_code == "CONFORMANCE_PENDING")))),
                    "unsupported profile capability"
                );
                let is_create = matches!(cmd.body, Some(remote_command::Body::CreateSession(_)));
                let actor_id = if is_create {
                    format!("create:{}", cmd.command_id)
                } else {
                    command_session(cmd)?.to_owned()
                };
                let stop = matches!(cmd.body, Some(remote_command::Body::InterruptTurn(_)));
                // Reserve actual actor capacity before committing an accepted command.
                let existing = self.actors.lock().await.get(&actor_id).cloned();
                if !is_create {
                    ensure!(existing.is_some(), "managed session is not attached");
                }
                let permit = existing
                    .as_ref()
                    .map(|a| {
                        if stop {
                            a.stop.clone()
                        } else {
                            a.normal.clone()
                        }
                    })
                    .map(|tx| tx.try_reserve_owned())
                    .transpose()
                    .context("session queue busy")?;
                let admission = self.authority.lock().unwrap().admit(peer, &v, unix_ms())?;
                let response = match admission {
                    Admission::Conflict => submit_remote_command_response::Result::DigestConflict(
                        CommandDigestConflict {
                            command_id: cmd.command_id.clone(),
                        },
                    ),
                    Admission::Existing(r) => {
                        submit_remote_command_response::Result::DurableReceipt(r)
                    }
                    Admission::New(mut r) => {
                        if r.status == CommandStatus::Accepted as i32 {
                            let dispatch = self
                                .authority
                                .lock()
                                .unwrap()
                                .dispatch(peer, &cmd.command_id);
                            match dispatch {
                                Ok(dispatch) => {
                                    if is_create {
                                        match spawn_actor(
                                            self.clone(),
                                            peer.clone(),
                                            dispatch.clone(),
                                        )
                                        .await
                                        {
                                            Ok(handle) => {
                                                self.actors
                                                    .lock()
                                                    .await
                                                    .insert(dispatch.session.clone(), handle);
                                            }
                                            Err(_) => {
                                                r = self.authority.lock().unwrap().complete(
                                                    peer,
                                                    &cmd.command_id,
                                                    &dispatch.attempt,
                                                    CommandStatus::UnknownOutcome,
                                                    None,
                                                )?;
                                            }
                                        }
                                    } else if let Some(permit) = permit {
                                        permit.send(ActorCommand {
                                            peer: peer.clone(),
                                            dispatch,
                                        });
                                    }
                                }
                                Err(_) => {
                                    r = self
                                        .authority
                                        .lock()
                                        .unwrap()
                                        .reject_accepted(peer, &cmd.command_id)?;
                                }
                            }
                        } else if r.status == CommandStatus::Succeeded as i32
                            && matches!(body, remote_command::Body::SetModelOption(_))
                        {
                            // Turn overrides are committed by admission and never enter the
                            // session Actor. Publish the committed revision just as the Actor
                            // does after an upstream setter, including dependent confirmations.
                            let snapshot = self.authority.lock().unwrap().store.snapshot(
                                r.session_id.as_deref().context("local model session")?,
                            )?;
                            let _ = self.updates.send(BridgeMessage {
                                message: Some(B::SessionSnapshot(Box::new(snapshot))),
                            });
                        }
                        submit_remote_command_response::Result::DurableReceipt(r)
                    }
                };
                B::SubmitResponse(SubmitRemoteCommandResponse {
                    request_nonce: v.request_nonce,
                    result: Some(response),
                })
            }
            Request::CommandStatus(v) => {
                ensure!(
                    v.client_device_id == peer.device && v.pairing_epoch == peer.epoch,
                    "status identity"
                );
                let a = self.authority.lock().unwrap();
                a.grants(peer)?;
                let result =
                    if let Some(r) = a.store.receipt(&peer.device, &peer.epoch, &v.command_id)? {
                        if let Some(id) = &r.session_id {
                            a.readable_snapshot(peer, id)?;
                        }
                        if r.command_digest == v.command_digest {
                            command_status_response::Result::Found(r)
                        } else {
                            command_status_response::Result::DigestConflict(CommandDigestConflict {
                                command_id: v.command_id,
                            })
                        }
                    } else {
                        command_status_response::Result::NotFound(CommandNotFound {
                            client_device_id: peer.device.clone(),
                            pairing_epoch: peer.epoch.clone(),
                            command_id: v.command_id,
                            command_digest: v.command_digest,
                        })
                    };
                B::CommandStatus(CommandStatusResponse {
                    bridge_identity_epoch: a.identity_epoch.clone(),
                    request_nonce: v.request_nonce,
                    result: Some(result),
                })
            }
            Request::FetchSessionSnapshot(v) => {
                let mut s =
                    crate::views::snapshot(&self.authority.lock().unwrap(), peer, &v.session_id)?;
                s.request_nonce = v.request_nonce;
                B::SessionSnapshot(Box::new(s))
            }
            Request::ReadSessionHistory(v) => {
                let result =
                    self.views
                        .lock()
                        .unwrap()
                        .history(&self.authority.lock().unwrap(), peer, &v);
                match result {
                    Ok(page) => B::SessionHistory(page),
                    Err(error) if error.is::<desktop_link_core::cursor::ExpiredCursor>() => {
                        B::Error(BridgeError {
                            request_nonce: v.request_nonce,
                            code: bridge_error::Code::BridgeErrorStaleCursor as i32,
                        })
                    }
                    Err(error) => return Err(error),
                }
            }
            Request::ReadItemContent(v) => B::ItemContentPage(self.views.lock().unwrap().content(
                &self.authority.lock().unwrap(),
                peer,
                &v,
            )?),
            Request::ReadPendingControls(v) => B::PendingControlsPage(crate::views::pending(
                &self.authority.lock().unwrap(),
                peer,
                &v,
            )?),
            Request::ReadModelOptions(v) => {
                B::ModelOptionsPage(self.authority.lock().unwrap().model_options(peer, &v)?)
            }
            Request::ListUnknownCommands(v) => {
                B::UnknownCommandsPage(self.authority.lock().unwrap().unknowns(peer, &v)?)
            }
            Request::ReadUnknownObservation(v) => {
                let expected = self.authority.lock().unwrap().prepare_unknown_observation(
                    peer,
                    &v,
                    &desktop_link_core::new_id(),
                )?;
                let mut observation = AdapterReconcileObservation {
                    request: Some(expected.clone()),
                    result: adapter_reconcile_observation::Result::Unavailable as i32,
                    turn_result: if expected.upstream_turn_id.is_some() {
                        adapter_reconcile_observation::TurnResult::Unavailable as i32
                    } else {
                        adapter_reconcile_observation::TurnResult::NotRequested as i32
                    },
                    ..Default::default()
                };
                // Only an existing actor can read its own upstream. Never spawn,
                // resume, or acquire a write lease to service an observation.
                if expected.upstream_session_id.is_some()
                    && expected.runtime_epoch == expected.original_runtime_epoch
                {
                    let actor = self.actors.lock().await.get(&expected.session_id).cloned();
                    if let Some(actor) = actor {
                        let (reply, response) = tokio::sync::oneshot::channel();
                        if actor
                            .observations
                            .try_send(ActorObservation {
                                peer: peer.clone(),
                                source: v.clone(),
                                expected: expected.clone(),
                                reply,
                            })
                            .is_ok()
                        {
                            if let Ok(Ok(result)) =
                                tokio::time::timeout(std::time::Duration::from_secs(8), response)
                                    .await
                            {
                                observation = result?;
                            }
                        }
                    }
                }
                let authority = self.authority.lock().unwrap();
                authority.validate_unknown_observation(peer, &v, &expected, &observation)?;
                B::UnknownCommandObservation(Box::new(UnknownCommandObservation {
                    bridge_identity_epoch: authority.identity_epoch.clone(),
                    request_nonce: v.request_nonce,
                    observation: Some(observation),
                }))
            }
            Request::ResolveUnknown(v) => {
                let mut a = self.authority.lock().unwrap();
                let (r, snapshot) = a.resolve_unknown(peer, &v)?;
                let _ = self.updates.send(BridgeMessage {
                    message: Some(B::SessionSnapshot(Box::new(snapshot))),
                });
                B::ResolveUnknown(ResolveUnknownResponse {
                    bridge_identity_epoch: a.identity_epoch.clone(),
                    request_nonce: v.request_nonce,
                    result: Some(resolve_unknown_response::Result::Recorded(r)),
                })
            }
            Request::ReadAgentCatalog(v) => B::AgentCatalogPage(self.catalog_page(peer, Some(&v))?),
            Request::ListSessions(v) => {
                ensure!(v.page_size > 0 && v.page_size <= 32, "session page");
                let a = self.authority.lock().unwrap();
                let mut sessions = vec![];
                for s in a.store.snapshots()? {
                    if a.readable_snapshot(peer, &s.session_id).is_ok()
                        && v.environment_id
                            .as_ref()
                            .is_none_or(|id| id == &s.environment_id)
                        && v.project_id.as_ref().is_none_or(|id| id == &s.project_id)
                    {
                        sessions.push(SessionSummary {
                            session_id: s.session_id,
                            environment_id: s.environment_id,
                            project_id: s.project_id,
                            agent_profile_id: s.agent_profile_id,
                            agent_instance_id: s.agent_instance_id,
                            runtime_epoch: s.runtime_epoch,
                            capability_revision: s.capability_revision,
                            scope_revision: s.scope_revision,
                            session_revision: s.session_revision,
                            control_revision: s.control_revision,
                            state: s.state,
                            active_turn_id: s.active_turn_id,
                            model_revision: s
                                .model_configuration
                                .as_ref()
                                .map(|m| m.model_revision)
                                .unwrap_or(0),
                            model_status: s.model_configuration.map(|m| m.status).unwrap_or(0),
                            ..Default::default()
                        });
                    }
                }
                let reader = format!("{}:{}", peer.device, peer.epoch);
                let query = format!("sessions:{:?}:{:?}", v.environment_id, v.project_id);
                let revision = format!("{}:{}", a.grant_revision(peer)?, a.store.revision()?);
                let offset = a
                    .cursors
                    .offset(&v.page_cursor, &reader, &query, &revision)?;
                ensure!(offset <= sessions.len(), "session cursor");
                let mut page = SessionsPage {
                    request_nonce: v.request_nonce,
                    ..Default::default()
                };
                for s in sessions.iter().skip(offset).take(v.page_size as usize) {
                    page.sessions.push(s.clone());
                    if page.encoded_len() > PAGE_LIMIT - 2048 {
                        page.sessions.pop();
                        break;
                    }
                }
                let end = offset + page.sessions.len();
                if end < sessions.len() {
                    page.next_page_cursor = a.cursors.issue(&reader, &query, &revision, end)?;
                }
                B::SessionsPage(page)
            }
            Request::SubscribeRuntime(v) => {
                let a = self.authority.lock().unwrap();
                let s = a.readable_snapshot(peer, &v.session_id)?;
                ensure!(
                    s.runtime_epoch.as_deref() == Some(&v.runtime_epoch),
                    "stream epoch"
                );
                let (oldest, latest) = a
                    .store
                    .runtime_replay_window(&v.session_id, &v.runtime_epoch)?;
                let expired = v.after_runtime_seq < latest
                    && (oldest == 0 || v.after_runtime_seq.saturating_add(1) < oldest);
                let watermark = s.runtime_watermark.max(latest);
                let missing_tail = v.after_runtime_seq >= latest && v.after_runtime_seq < watermark;
                if expired || missing_tail || v.after_runtime_seq > watermark {
                    B::RuntimeGap(RuntimeStreamGap {
                        subscription_id: v.subscription_id,
                        session_id: v.session_id,
                        current_runtime_epoch: v.runtime_epoch,
                        oldest_available_runtime_seq: oldest,
                        current_runtime_watermark: watermark,
                        reason: runtime_stream_gap::Reason::StreamGapRetentionExpired as i32,
                        request_nonce: v.request_nonce,
                    })
                } else {
                    let events = a.store.history(
                        &v.session_id,
                        &v.runtime_epoch,
                        v.after_runtime_seq,
                        100,
                    )?;
                    B::RuntimeEvents(RuntimeEventBatch {
                        subscription_id: v.subscription_id,
                        session_id: v.session_id,
                        runtime_epoch: v.runtime_epoch,
                        first_runtime_seq: events.first().map(|v| v.first_runtime_seq).unwrap_or(0),
                        last_runtime_seq: events.last().map(|v| v.runtime_seq).unwrap_or(0),
                        events,
                        request_nonce: v.request_nonce,
                    })
                }
            }
            Request::RevokePairing(v) => {
                let mut a = self.authority.lock().unwrap();
                a.revoke(peer)?;
                B::RevokePairing(RevokePairingResponse {
                    request_nonce: v.request_nonce,
                    pairing_epoch: peer.epoch.clone(),
                    control_revision: a.store.revision()?,
                    revoked: true,
                })
            }
            _ => anyhow::bail!("operation is not enabled"),
        };
        Ok(BridgeMessage {
            message: Some(reply),
        })
    }
    pub async fn serve(
        self: Arc<Self>,
        listener: TcpListener,
        identity: Arc<Identity>,
    ) -> Result<()> {
        let mut shutdown = self.shutdown.subscribe();
        loop {
            let (socket, _) = tokio::select! {socket=listener.accept()=>socket?,_=shutdown.changed()=>return Ok(())};
            let Ok(permit) = self.connections.clone().try_acquire_owned() else {
                drop(socket);
                continue;
            };
            let service = self.clone();
            let identity = identity.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let offline_test = service.config.offline_test;
                let conformance_test = service.config.conformance_test;
                let result: Result<()> = async {
                    let mut path = String::new();
                    let ws = tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        tokio_tungstenite::accept_hdr_async_with_config(
                            socket,
                            CapturePath(&mut path),
                            Some(websocket_config()),
                        ),
                    )
                    .await??;
                    if let Some(id) = path.strip_prefix("/pair/") {
                        service.serve_pairing(ws, identity, id).await
                    } else {
                        service.serve_authenticated(ws, identity).await
                    }
                }
                .await;
                if let Err(error) = result {
                    if offline_test || conformance_test {
                        eprintln!("desktop-link test connection: {error}");
                    } else {
                        eprintln!("desktop-link: connection closed");
                    }
                }
            });
        }
    }
    pub async fn serve_authenticated<
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    >(
        self: Arc<Self>,
        mut ws: tokio_tungstenite::WebSocketStream<S>,
        identity: Arc<Identity>,
    ) -> Result<()> {
        let service = self.clone();
        // One deadline covers Noise, protocol negotiation and bootstrap. A peer
        // cannot renew its admission budget by sending WebSocket control frames
        // or by finishing each individual handshake step just before timeout.
        let (mut channel, peer) = timeout(HANDSHAKE_TIMEOUT, async {
            let mut hs = identity.accept_paired()?;
            let first = read_binary(&mut ws).await?;
            let mut buf = vec![0; 65535];
            hs.read_message(&first, &mut buf)?;
            let peer = service
                .authority
                .lock()
                .unwrap()
                .peer_by_key(hs.get_remote_static().context("authenticated peer")?)?;
            let n = hs.write_message(&[], &mut buf)?;
            write_binary(&mut ws, buf[..n].to_vec()).await?;
            let mut channel = Channel::new(ws, Cipher::new(hs)?, false);
            channel.receive_hello().await?;
            channel
                .send_hello(ProtocolHelloFrame {
                    hello: Some(protocol_hello_frame::Hello::ServerHello(ServerHello {
                        selected_version: Some(SupportedProtocolVersion {
                            major: 1,
                            minor: 0,
                            schema_fingerprint: schema_fingerprint(),
                        }),
                        bridge_build: "0.1.0".into(),
                    })),
                })
                .await?;
            channel
                .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                    message: Some(bridge_message::Message::Bootstrap(
                        service.bootstrap(&peer)?,
                    )),
                }))
                .await?;
            Ok::<_, anyhow::Error>((channel.into_connected()?, peer))
        })
        .await
        .context("authenticated handshake deadline")??;
        let mut updates = service.updates.subscribe();
        loop {
            tokio::select! {
                            request=channel.receive()=>{
                    let protocol_envelope::Body::ClientRequest(req)=request? else{anyhow::bail!("direction");};
                                let nonce=request_nonce(&req);
                    match service.handle(&peer,req).await{
                                    Ok(message)=>channel.send(protocol_envelope::Body::BridgeMessage(message))?,
                                    Err(_)=>channel.send(protocol_envelope::Body::BridgeMessage(BridgeMessage{message:Some(bridge_message::Message::Error(BridgeError{request_nonce:nonce,code:bridge_error::Code::BridgeErrorNotAuthorized as i32}))}))?,
                    }
                }
                update=updates.recv()=>{
                                let mut message=update.context("slow consumer; reconnect for authoritative snapshot")?;
                                if service.can_observe(&peer,&message){
                                    if let Some(bridge_message::Message::SessionSnapshot(s))=message.message.as_mut(){**s=crate::views::snapshot(&service.authority.lock().unwrap(),&peer,&s.session_id)?;}
                                    channel.send(protocol_envelope::Body::BridgeMessage(message))?;
                                    // A ready broadcast backlog must not fill the bounded
                                    // output queue before its socket writer gets a turn.
                                    // Slow sockets still fail closed at the existing limits.
                                    tokio::task::yield_now().await;
                                }
                }
            }
        }
    }
    async fn serve_pairing<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
        self: Arc<Self>,
        mut ws: tokio_tungstenite::WebSocketStream<S>,
        identity: Arc<Identity>,
        id: &str,
    ) -> Result<()> {
        let (psk, offer_deadline) = {
            let mut offers = self.offers.lock().unwrap();
            let psk = offers.begin(id)?;
            (
                psk,
                Instant::from_std(offers.0.get(id).context("offer")?.deadline),
            )
        };
        let (mut channel, key, hash) = timeout_at(
            (Instant::now() + HANDSHAKE_TIMEOUT).min(offer_deadline),
            async {
                let mut hs = identity.pairing(&psk, false)?;
                let mut buffer = vec![0; 65535];
                let first = read_binary(&mut ws).await?;
                hs.read_message(&first, &mut buffer)?;
                let n = hs.write_message(&[], &mut buffer)?;
                write_binary(&mut ws, buffer[..n].to_vec()).await?;
                let final_message = read_binary(&mut ws).await?;
                hs.read_message(&final_message, &mut buffer)?;
                let key = hs.get_remote_static().context("phone identity")?.to_vec();
                let hash = hs.get_handshake_hash().to_vec();
                self.offers
                    .lock()
                    .unwrap()
                    .observe(id, key.clone(), hash.clone())?;
                let mut channel = Channel::new(ws, Cipher::new(hs)?, false);
                channel.receive_hello().await?;
                channel
                    .send_hello(ProtocolHelloFrame {
                        hello: Some(protocol_hello_frame::Hello::ServerHello(ServerHello {
                            selected_version: Some(SupportedProtocolVersion {
                                major: 1,
                                minor: 0,
                                schema_fingerprint: schema_fingerprint(),
                            }),
                            bridge_build: "0.1.0".into(),
                        })),
                    })
                    .await?;
                Ok::<_, anyhow::Error>((channel, key, hash))
            },
        )
        .await
        .context("pairing handshake deadline")??;
        // SAS confirmation is human paced and retains the offer's full lifetime;
        // it is outside the short network handshake deadline.
        timeout_at(offer_deadline, async {
            let protocol_envelope::Body::ClientRequest(ClientRequest {
                request: Some(client_request::Request::FinalizePairing(v)),
            }) = channel.receive_until(offer_deadline).await?
            else {
                anyhow::bail!("pairing confirmation required");
            };
            ensure!(
                v.offer_id == id
                    && v.client_static_public_key == key
                    && v.handshake_hash == hash
                    && v.request_nonce.len() == 16,
                "pairing finalize binding"
            );
            loop {
                let confirmed = {
                    let offers = self.offers.lock().unwrap();
                    let offer = offers.0.get(id).context("offer removed")?;
                    ensure!(offer.deadline > std::time::Instant::now(), "offer expired");
                    offer.confirmed
                };
                if confirmed {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let finalized = {
                let mut a = self.authority.lock().unwrap();
                a.pair(
                    &Peer {
                        device: v.client_device_id.clone(),
                        epoch: v.pairing_epoch.clone(),
                        public_key: key,
                    },
                    &[],
                )?;
                PairingFinalized {
                    request_nonce: v.request_nonce,
                    device_id: a.device.clone(),
                    client_device_id: v.client_device_id,
                    pairing_epoch: v.pairing_epoch,
                    control_revision: a.store.revision()?,
                }
            };
            self.offers.lock().unwrap().0.remove(id);
            channel
                .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                    message: Some(bridge_message::Message::PairingFinalized(finalized)),
                }))
                .await
        })
        .await
        .context("pairing offer deadline")?
    }
    fn can_observe(&self, peer: &Peer, message: &BridgeMessage) -> bool {
        if let Some(bridge_message::Message::GrantChanged(v)) = &message.message {
            return v.grant_snapshot.as_ref().is_some_and(|g| {
                g.client_device_id == peer.device && g.pairing_epoch == peer.epoch
            });
        }
        let id = match message.message.as_ref() {
            Some(bridge_message::Message::RuntimeEvents(v)) => Some(v.session_id.as_str()),
            Some(bridge_message::Message::SessionSnapshot(v)) => Some(v.session_id.as_str()),
            _ => None,
        };
        id.is_some_and(|id| {
            self.authority
                .lock()
                .unwrap()
                .readable_snapshot(peer, id)
                .is_ok()
        })
    }
}
fn request_nonce(request: &ClientRequest) -> Vec<u8> {
    use client_request::Request::*;
    match request.request.as_ref() {
        Some(AcquireLease(v)) => &v.request_nonce,
        Some(RenewLease(v)) => &v.request_nonce,
        Some(ReleaseLease(v)) => &v.request_nonce,
        Some(SubmitCommand(v)) => &v.request_nonce,
        Some(CommandStatus(v)) => &v.request_nonce,
        Some(ResolveUnknown(v)) => &v.request_nonce,
        Some(RevokePairing(v)) => &v.request_nonce,
        Some(FetchSessionSnapshot(v)) => &v.request_nonce,
        Some(SubscribeRuntime(v)) => &v.request_nonce,
        Some(ListSessions(v)) => &v.request_nonce,
        Some(ReadSessionHistory(v)) => &v.request_nonce,
        Some(ReadPendingControls(v)) => &v.request_nonce,
        Some(ReadItemContent(v)) => &v.request_nonce,
        Some(ListUnknownCommands(v)) => &v.request_nonce,
        Some(ReadUnknownObservation(v)) => &v.request_nonce,
        Some(ReadAgentCatalog(v)) => &v.request_nonce,
        Some(ReadModelOptions(v)) => &v.request_nonce,
        _ => return vec![],
    }
    .clone()
}
fn command_session(cmd: &RemoteCommand) -> Result<&str> {
    use remote_command::Body;
    let target = match cmd.body.as_ref().context("operation")? {
        Body::SendMessage(v) => &v.target,
        Body::SteerTurn(v) => &v.target,
        Body::InterruptTurn(v) => &v.target,
        Body::ResolveApproval(v) => &v.target,
        Body::AnswerQuestion(v) => &v.target,
        Body::SetModelOption(v) => &v.target,
        _ => anyhow::bail!("session operation"),
    };
    Ok(&target.as_ref().context("target")?.session_id)
}

#[cfg(test)]
mod handshake_deadline_tests {
    use super::*;
    use desktop_link_core::{pairing::client_hello, store::Store};
    use futures_util::SinkExt;
    use tokio::io::{duplex, DuplexStream};
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message as WsMessage},
        WebSocketStream,
    };

    fn service(directory: &std::path::Path) -> Arc<Service> {
        let store = Store::open(directory, &[51; 32], &[52; 32]).unwrap();
        Service::new(
            Authority::new(store, "pc".into(), "identity".into()).unwrap(),
            Config {
                adapter_executable: std::env::current_exe().unwrap(),
                trusted_profile_key: hex::encode([0; 32]),
                offline_test: false,
                conformance_test: false,
                projects: vec![],
                profiles: vec![],
            },
        )
        .unwrap()
    }

    async fn sockets() -> (WebSocketStream<DuplexStream>, WebSocketStream<DuplexStream>) {
        let (a, b) = duplex(256 * 1024);
        (
            WebSocketStream::from_raw_socket(a, Role::Client, Some(websocket_config())).await,
            WebSocketStream::from_raw_socket(b, Role::Server, Some(websocket_config())).await,
        )
    }

    #[tokio::test(start_paused = true)]
    async fn authenticated_noise_and_hello_share_one_admission_budget() {
        let directory = tempfile::tempdir().unwrap();
        let service = service(directory.path());
        let identity = Arc::new(Identity::generate().unwrap());
        let phone = Identity::generate().unwrap();
        service
            .authority
            .lock()
            .unwrap()
            .pair(
                &Peer {
                    device: "phone".into(),
                    epoch: "epoch".into(),
                    public_key: phone.public.clone(),
                },
                &[],
            )
            .unwrap();
        let mut handshake = phone.paired(&identity.public, true).unwrap();
        let (mut client, server) = sockets().await;
        let permit = service.connections.clone().try_acquire_owned().unwrap();
        let serving = {
            let service = service.clone();
            tokio::spawn(async move {
                let _permit = permit;
                service.serve_authenticated(server, identity).await
            })
        };
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(29)).await;
        let mut buffer = [0; 1024];
        let n = handshake.write_message(&[], &mut buffer).unwrap();
        write_binary(&mut client, buffer[..n].to_vec())
            .await
            .unwrap();
        let response = read_binary(&mut client).await.unwrap();
        handshake.read_message(&response, &mut buffer).unwrap();
        // Noise succeeded near its deadline. Withholding Hello cannot start a
        // fresh 30-second admission interval.
        tokio::time::advance(Duration::from_secs(2)).await;
        let error = timeout(Duration::from_secs(1), serving)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("authenticated handshake deadline"));
        assert_eq!(service.connections.available_permits(), 16);
    }

    #[tokio::test(start_paused = true)]
    async fn pairing_control_frames_do_not_extend_admission_or_hold_a_connection_slot() {
        let directory = tempfile::tempdir().unwrap();
        let service = service(directory.path());
        let identity = Arc::new(Identity::generate().unwrap());
        let offer = service
            .offers
            .lock()
            .unwrap()
            .create("ws://127.0.0.1")
            .unwrap();
        let (mut client, server) = sockets().await;
        let permit = service.connections.clone().try_acquire_owned().unwrap();
        let serving = {
            let service = service.clone();
            tokio::spawn(async move {
                let _permit = permit;
                service
                    .serve_pairing(server, identity, &offer.offer_id)
                    .await
            })
        };
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(29)).await;
        client.send(WsMessage::Pong(vec![1].into())).await.unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(timeout(Duration::from_secs(1), serving)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        assert_eq!(service.connections.available_permits(), 16);
    }

    #[tokio::test(start_paused = true)]
    async fn human_pairing_confirmation_retains_the_offer_lifetime() {
        let directory = tempfile::tempdir().unwrap();
        let service = service(directory.path());
        let identity = Arc::new(Identity::generate().unwrap());
        let phone = Identity::generate().unwrap();
        let offer = service
            .offers
            .lock()
            .unwrap()
            .create("ws://127.0.0.1")
            .unwrap();
        let psk: [u8; 32] = hex::decode(&offer.psk).unwrap().try_into().unwrap();
        let mut handshake = phone.pairing(&psk, true).unwrap();
        let (mut client, server) = sockets().await;
        let serving = {
            let service = service.clone();
            let id = offer.offer_id.clone();
            tokio::spawn(async move { service.serve_pairing(server, identity, &id).await })
        };
        let mut buffer = [0; 1024];
        let n = handshake.write_message(&[], &mut buffer).unwrap();
        write_binary(&mut client, buffer[..n].to_vec())
            .await
            .unwrap();
        let response = read_binary(&mut client).await.unwrap();
        handshake.read_message(&response, &mut buffer).unwrap();
        let n = handshake.write_message(&[], &mut buffer).unwrap();
        write_binary(&mut client, buffer[..n].to_vec())
            .await
            .unwrap();
        let hash = handshake.get_handshake_hash().to_vec();
        let mut channel = Channel::new(client, Cipher::new(handshake).unwrap(), true);
        channel.send_hello(client_hello()).await.unwrap();
        channel.receive_hello().await.unwrap();
        tokio::time::advance(Duration::from_secs(31)).await;
        assert!(
            !serving.is_finished(),
            "human confirmation was given the network handshake budget"
        );
        let sas = service
            .offers
            .lock()
            .unwrap()
            .0
            .get(&offer.offer_id)
            .unwrap()
            .sas
            .clone()
            .unwrap();
        service
            .offers
            .lock()
            .unwrap()
            .confirm(&offer.offer_id, &sas)
            .unwrap();
        channel
            .send(protocol_envelope::Body::ClientRequest(ClientRequest {
                request: Some(client_request::Request::FinalizePairing(FinalizePairing {
                    offer_id: offer.offer_id,
                    client_device_id: "phone".into(),
                    pairing_epoch: "epoch".into(),
                    client_static_public_key: phone.public,
                    handshake_hash: hash,
                    request_nonce: vec![1; 16],
                })),
            }))
            .await
            .unwrap();
        assert!(matches!(
            channel.receive().await.unwrap(),
            protocol_envelope::Body::BridgeMessage(BridgeMessage {
                message: Some(bridge_message::Message::PairingFinalized(_))
            })
        ));
        serving.await.unwrap().unwrap();
    }
}

#[cfg(test)]
mod question_capability_tests {
    use super::*;
    use desktop_link_adapter::profile::{AgentIntegrationProfile, CodexProtocol, Driver};

    #[test]
    fn native_question_capability_is_limited_to_explicit_real_conformance() {
        let baseline = AgentIntegrationProfile {
            id: "capability-test".into(),
            product: "Isolated capability test".into(),
            runtime_version: "fixture-1".into(),
            driver: Driver::CodexStdio,
            executable: PathBuf::from("unused"),
            executable_sha256: String::new(),
            arguments: vec![],
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: None,
            supports_questions: false,
            test_only: false,
            codex_protocol: Some(CodexProtocol {
                schema_path: PathBuf::from("unused"),
                schema_sha256: String::new(),
                experimental_api: false,
                experimental_questions: false,
            }),
        };
        for bits in 0..32 {
            let mut profile = baseline.clone();
            profile.supports_questions = bits & 1 != 0;
            profile.test_only = bits & 2 != 0;
            profile.codex_protocol.as_mut().unwrap().experimental_api = bits & 4 != 0;
            profile
                .codex_protocol
                .as_mut()
                .unwrap()
                .experimental_questions = bits & 8 != 0;
            let conformance = bits & 16 != 0;
            assert_eq!(
                question_capability(&profile, conformance),
                bits == 29,
                "case {bits}"
            );
        }
        let mut acp = baseline;
        acp.driver = Driver::AcpV1;
        acp.supports_questions = true;
        acp.test_only = true;
        acp.codex_protocol = None;
        assert!(question_capability(&acp, false));
        assert!(question_capability(&acp, true));
    }
}
