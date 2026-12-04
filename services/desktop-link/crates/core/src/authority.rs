//! Bridge-owned admissions and durable transitions. All public calls are serialized by the authority owner.
use crate::{new_id, protocol::*, store::Store};
use anyhow::{bail, ensure, Context, Result};
use prost::Message;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
mod observation;

#[derive(Clone, Serialize, Deserialize)]
pub struct Grant {
    pub environment: String,
    pub project: String,
    pub profile: String,
    pub scope_revision: u64,
    pub capability_revision: String,
    pub permissions: Vec<i32>,
}
#[derive(Clone)]
pub struct Peer {
    pub device: String,
    pub epoch: String,
    pub public_key: Vec<u8>,
}
#[derive(Clone)]
struct Lease {
    peer: String,
    epoch: String,
    proof: ControlLeaseProof,
    expires: Instant,
    sequence: u64,
}
#[derive(Clone)]
pub struct ModelCatalog {
    pub selectors: Vec<AdapterModelSelectorCatalog>,
    pub apply_mode: ModelApplyMode,
}
#[derive(Clone)]
pub struct Dispatch {
    pub command: RemoteCommand,
    pub attempt: String,
    pub session: String,
    pub turn: Option<String>,
    pub binding: Option<AdapterModelBinding>,
}
pub enum Admission {
    New(CommandReceipt),
    Existing(CommandReceipt),
    Conflict,
}
pub struct Authority {
    pub store: Store,
    pub device: String,
    pub identity_epoch: String,
    leases: HashMap<Vec<u8>, Lease>,
    lease_generation: u64,
    catalogs: HashMap<String, ModelCatalog>,
    reserved: HashMap<String, String>,
    pub cursors: crate::cursor::Cursors,
}
fn body_target(body: &remote_command::Body) -> Option<&ExistingSessionTarget> {
    use remote_command::Body::*;
    match body {
        SendMessage(v) => v.target.as_ref(),
        SteerTurn(v) => v.target.as_ref(),
        InterruptTurn(v) => v.target.as_ref(),
        ResolveApproval(v) => v.target.as_ref(),
        AnswerQuestion(v) => v.target.as_ref(),
        SetModelOption(v) => v.target.as_ref(),
        CreateSession(_) => None,
    }
}
pub fn operation(body: &remote_command::Body) -> RemoteOperation {
    use remote_command::Body::*;
    match body {
        CreateSession(_) => RemoteOperation::CreateSession,
        SendMessage(_) => RemoteOperation::SendMessage,
        SteerTurn(_) => RemoteOperation::SteerTurn,
        InterruptTurn(_) => RemoteOperation::InterruptTurn,
        ResolveApproval(_) => RemoteOperation::ResolveApproval,
        AnswerQuestion(_) => RemoteOperation::AnswerQuestion,
        SetModelOption(_) => RemoteOperation::SetModelOption,
    }
}
fn permission(body: &remote_command::Body) -> PairingPermission {
    use remote_command::Body::*;
    match body {
        CreateSession(_) => PairingPermission::Create,
        SendMessage(_) | SteerTurn(_) | AnswerQuestion(_) => PairingPermission::Write,
        InterruptTurn(_) => PairingPermission::Stop,
        ResolveApproval(_) => PairingPermission::Approve,
        SetModelOption(_) => PairingPermission::SetModel,
    }
}
fn resource_for_command(cmd: &RemoteCommand) -> Result<Vec<u8>> {
    let body = cmd.body.as_ref().context("operation")?;
    if let Some(target) = body_target(body) {
        return Ok(hash(
            b"IsleMind/desktop-link/session-lease/v1",
            target.session_id.as_bytes(),
        ));
    }
    target_digest(cmd)
}
fn resource_for_lease(target: &ControlLeaseTarget) -> Result<Vec<u8>> {
    match target.resource.as_ref().context("lease resource")? {
        control_lease_target::Resource::CreateScope(t) => {
            let mut b = vec![1];
            b.extend(t.encode_to_vec());
            Ok(hash(b"IsleMind/desktop-link/target/v1", &b))
        }
        control_lease_target::Resource::Session(t) => Ok(hash(
            b"IsleMind/desktop-link/session-lease/v1",
            t.target
                .as_ref()
                .context("session target")?
                .session_id
                .as_bytes(),
        )),
    }
}
impl Authority {
    pub fn local_peers(&self) -> Result<Vec<Peer>> {
        let mut stmt=self.store.control.prepare("SELECT peer,epoch,public_key FROM pairings WHERE revoked=0 ORDER BY peer,epoch LIMIT 64")?;
        let peers = stmt
            .query_map([], |r| {
                Ok(Peer {
                    device: r.get(0)?,
                    epoch: r.get(1)?,
                    public_key: r.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(peers)
    }
    pub fn peer_by_key(&self, key: &[u8]) -> Result<Peer> {
        let mut stmt = self
            .store
            .control
            .prepare("SELECT peer,epoch FROM pairings WHERE public_key=? AND revoked=0 LIMIT 2")?;
        let rows = stmt
            .query_map([key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        ensure!(rows.len() == 1, "unpaired or ambiguous identity");
        Ok(Peer {
            device: rows[0].0.clone(),
            epoch: rows[0].1.clone(),
            public_key: key.to_vec(),
        })
    }
    pub fn readable_snapshot(&self, peer: &Peer, id: &str) -> Result<SessionSnapshot> {
        let mut s = self.store.snapshot(id)?;
        ensure!(
            self.grants(peer)?
                .iter()
                .any(|g| g.environment == s.environment_id
                    && g.project == s.project_id
                    && g.profile == s.agent_profile_id
                    && g.scope_revision == s.scope_revision
                    && s.capability_revision.as_ref() == Some(&g.capability_revision)
                    && g.permissions.contains(&(PairingPermission::Read as i32))),
            "session read permission"
        );
        if let Some(epoch) = s.runtime_epoch.as_deref() {
            let cursor = self.store.event_cursor(id, epoch)?;
            if cursor < s.runtime_watermark {
                s.runtime_history_complete = false;
                s.materialized_items_complete = false;
            } else {
                s.runtime_watermark = cursor;
            }
        }
        Ok(s)
    }
    pub fn new(store: Store, device: String, identity_epoch: String) -> Result<Self> {
        let mut this = Self {
            store,
            device,
            identity_epoch,
            leases: HashMap::new(),
            lease_generation: 0,
            catalogs: HashMap::new(),
            reserved: HashMap::new(),
            cursors: Default::default(),
        };
        this.recover()?;
        Ok(this)
    }
    fn recover(&mut self) -> Result<()> {
        self.store.recover_runtime_events()?;
        // Old leases never survive restart. Crossing the barrier cannot cause another dispatch.
        let mut stmt = self
            .store
            .control
            .prepare("SELECT receipt,barrier FROM ledger")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, bool>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        for (bytes, barrier) in rows {
            let mut r = CommandReceipt::decode(bytes.as_slice())?;
            if matches!(
                CommandStatus::try_from(r.status)?,
                CommandStatus::Accepted
                    | CommandStatus::Dispatching
                    | CommandStatus::Running
                    | CommandStatus::AwaitingApproval
            ) {
                r.status = if barrier {
                    CommandStatus::UnknownOutcome
                } else {
                    CommandStatus::Rejected
                } as i32;
                if barrier {
                    r.blocker_id = Some(new_id());
                }
                let tx = self.store.control.transaction()?;
                Store::record_tx(&tx, &mut r)?;
                if let Some(id) = &r.session_id {
                    let raw: Option<Vec<u8>> = tx
                        .query_row("SELECT snapshot FROM sessions WHERE id=?", [id], |r| {
                            r.get(0)
                        })
                        .optional()?;
                    if let Some(raw) = raw {
                        let mut s = SessionSnapshot::decode(raw.as_slice())?;
                        s.session_revision += 1;
                        s.control_revision = r.ledger_revision;
                        if barrier {
                            s.state = session_snapshot::State::UnknownOutcome as i32;
                            s.unresolved_unknown_count += 1;
                            if let Some(m) = s.model_configuration.as_mut() {
                                m.status = ModelConfigurationStatus::Unknown as i32;
                                m.model_revision += 1;
                            }
                        } else if let Some(m) = s.model_configuration.as_mut() {
                            if m.pending_command_id.as_deref() == Some(&r.command_id) {
                                m.pending_command_id = None;
                                m.status = ModelConfigurationStatus::Unavailable as i32;
                                m.model_revision += 1;
                            }
                        }
                        Store::save_snapshot_tx(&tx, &s)?;
                    }
                }
                tx.commit()?;
            }
        }
        // This release owns its children with a Job Object. A restarted Bridge has no
        // attached upstream process, even when its last persisted state was idle.
        for mut s in self.store.snapshots()? {
            let state = if s.unresolved_unknown_count > 0 {
                session_snapshot::State::UnknownOutcome
            } else {
                session_snapshot::State::Closed
            } as i32;
            let model_stale = s.model_configuration.as_ref().is_some_and(|m| {
                m.status != ModelConfigurationStatus::Unavailable as i32
                    || m.pending_command_id.is_some()
            });
            if s.state == state && !model_stale && s.pending_controls.is_empty() {
                continue;
            }
            s.state = state;
            s.session_revision += 1;
            s.pending_controls.clear();
            s.pending_approval_count = 0;
            s.pending_question_count = 0;
            if let Some(m) = s.model_configuration.as_mut() {
                m.status = ModelConfigurationStatus::Unavailable as i32;
                m.pending_command_id = None;
                m.model_revision += 1;
            }
            let tx = self.store.control.transaction()?;
            tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
            s.control_revision =
                tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
                    r.get(0)
                })?;
            Store::save_snapshot_tx(&tx, &s)?;
            tx.commit()?;
        }
        Ok(())
    }
    pub fn pair(&mut self, peer: &Peer, grants: &[Grant]) -> Result<()> {
        ensure!(
            peer.public_key.len() == 32
                && !peer.device.is_empty()
                && !peer.epoch.is_empty()
                && grants.len() <= 1024,
            "pairing bounds"
        );
        let existing: Option<Vec<u8>> = self
            .store
            .control
            .query_row(
                "SELECT public_key FROM pairings WHERE peer=? AND epoch=?",
                params![peer.device, peer.epoch],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(key) = existing {
            ensure!(key == peer.public_key, "pairing key conflict");
            return Ok(());
        }
        let tx = self.store.control.transaction()?;
        tx.execute(
            "UPDATE pairings SET revoked=1 WHERE public_key=?",
            [&peer.public_key],
        )?;
        tx.execute(
            "INSERT INTO pairings(peer,epoch,public_key,grants) VALUES(?,?,?,?)",
            params![
                peer.device,
                peer.epoch,
                peer.public_key,
                serde_json::to_vec(grants)?
            ],
        )?;
        tx.commit()?;
        // Re-pairing the same phone cannot inherit grants or leave an ambiguous key.
        self.leases.clear();
        Ok(())
    }
    pub fn grants(&self, peer: &Peer) -> Result<Vec<Grant>> {
        let (key, revoked, grants): (Vec<u8>, bool, Vec<u8>) = self.store.control.query_row(
            "SELECT public_key,revoked,grants FROM pairings WHERE peer=? AND epoch=?",
            params![peer.device, peer.epoch],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        ensure!(
            !revoked && key == peer.public_key,
            "pairing revoked or identity mismatch"
        );
        Ok(serde_json::from_slice(&grants)?)
    }
    pub fn grant_revision(&self, peer: &Peer) -> Result<u64> {
        self.grants(peer)?;
        Ok(self.store.control.query_row(
            "SELECT grant_revision FROM pairings WHERE peer=? AND epoch=?",
            params![peer.device, peer.epoch],
            |r| r.get(0),
        )?)
    }
    /// Desktop-local administration only. This is intentionally absent from the remote protocol.
    pub fn set_grants_local(&mut self, peer: &Peer, grants: &[Grant]) -> Result<()> {
        self.grants(peer)?;
        ensure!(grants.len() <= 1024, "grant quota");
        let mut unique = HashSet::new();
        for g in grants {
            ensure!(
                unique.insert((&g.environment, &g.project, &g.profile))
                    && !g.permissions.is_empty()
                    && g.permissions.len() <= 7
                    && g.permissions.iter().all(|p| (1..=7).contains(p))
                    && g.permissions.iter().collect::<HashSet<_>>().len() == g.permissions.len()
                    && g.permissions.contains(&(PairingPermission::Read as i32)),
                "invalid scope grant"
            );
        }
        let tx = self.store.control.transaction()?;
        tx.execute(
            "UPDATE pairings SET grants=?,grant_revision=grant_revision+1 WHERE peer=? AND epoch=?",
            params![serde_json::to_vec(grants)?, peer.device, peer.epoch],
        )?;
        tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
        tx.commit()?;
        self.leases
            .retain(|_, l| l.peer != peer.device || l.epoch != peer.epoch);
        Ok(())
    }
    pub fn revoke(&mut self, peer: &Peer) -> Result<()> {
        self.grants(peer)?;
        self.store.control.execute(
            "UPDATE pairings SET revoked=1 WHERE peer=? AND epoch=?",
            params![peer.device, peer.epoch],
        )?;
        self.leases
            .retain(|_, l| l.peer != peer.device || l.epoch != peer.epoch);
        Ok(())
    }
    fn grant_for(&self, peer: &Peer, body: &remote_command::Body) -> Result<Grant> {
        let (environment, project, profile, scope, cap) = match body {
            remote_command::Body::CreateSession(v) => {
                let t = v.target.as_ref().context("target")?;
                ensure!(t.device_id == self.device, "device mismatch");
                (
                    t.environment_id.clone(),
                    t.project_id.clone(),
                    t.agent_profile_id.clone(),
                    t.scope_revision,
                    t.capability_revision.clone(),
                )
            }
            _ => {
                let t = body_target(body).context("target")?;
                ensure!(t.device_id == self.device, "device mismatch");
                let s = self.store.snapshot(&t.session_id)?;
                ensure!(
                    s.environment_id == t.environment_id
                        && s.project_id == t.project_id
                        && s.agent_instance_id.as_deref() == Some(&t.agent_instance_id)
                        && s.runtime_epoch.as_deref() == Some(&t.runtime_epoch)
                        && s.session_revision == t.expected_session_revision,
                    "stale session target"
                );
                (
                    t.environment_id.clone(),
                    t.project_id.clone(),
                    s.agent_profile_id,
                    t.scope_revision,
                    t.capability_revision.clone(),
                )
            }
        };
        self.grants(peer)?
            .into_iter()
            .find(|g| {
                g.environment == environment
                    && g.project == project
                    && g.profile == profile
                    && g.scope_revision == scope
                    && g.capability_revision == cap
                    && g.permissions.contains(&(PairingPermission::Read as i32))
                    && g.permissions.contains(&(permission(body) as i32))
            })
            .context("scope or operation permission required")
    }
    fn authorize_lease(&self, peer: &Peer, target: &ControlLeaseTarget) -> Result<()> {
        match target.resource.as_ref().context("resource")? {
            control_lease_target::Resource::CreateScope(t) => {
                self.grant_for(
                    peer,
                    &remote_command::Body::CreateSession(CreateSessionCommand {
                        target: Some(t.clone()),
                        payload: Some(CreateSession {}),
                    }),
                )?;
            }
            control_lease_target::Resource::Session(t) => {
                let t = t.target.as_ref().context("session target")?;
                let s = self.readable_snapshot(peer, &t.session_id)?;
                ensure!(
                    t.device_id == self.device
                        && s.environment_id == t.environment_id
                        && s.project_id == t.project_id
                        && s.agent_instance_id.as_deref() == Some(&t.agent_instance_id)
                        && s.runtime_epoch.as_deref() == Some(&t.runtime_epoch)
                        && s.session_revision == t.expected_session_revision
                        && s.scope_revision == t.scope_revision
                        && s.capability_revision.as_ref() == Some(&t.capability_revision)
                        && s.unresolved_unknown_count == 0,
                    "stale or fenced session lease"
                );
                ensure!(
                    self.grants(peer)?
                        .iter()
                        .any(|g| g.environment == s.environment_id
                            && g.project == s.project_id
                            && g.profile == s.agent_profile_id
                            && g.permissions.iter().any(|p| matches!(p, 3 | 4 | 7))),
                    "writer permission required"
                );
            }
        }
        Ok(())
    }
    fn lease_old(
        &self,
        peer: &Peer,
        id: &str,
        digest: &[u8],
    ) -> Result<Option<ControlLeaseResponse>> {
        ensure!(id.len() == 32 && hex::decode(id)?.len() == 16, "lease id");
        let old: Option<(Vec<u8>, Vec<u8>)> = self
            .store
            .control
            .query_row(
                "SELECT digest,result FROM lease_requests WHERE peer=? AND id=?",
                params![format!("{}:{}", peer.device, peer.epoch), id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        old.map(|(d, b)| {
            ensure!(d == digest, "lease request id conflict");
            Ok(ControlLeaseResponse::decode(b.as_slice())?)
        })
        .transpose()
    }
    fn save_lease_request(
        &self,
        peer: &Peer,
        id: &str,
        digest: &[u8],
        result: control_lease_response::Result,
    ) -> Result<()> {
        let (count,bytes):(u64,u64)=self.store.control.query_row("SELECT (SELECT count(*) FROM lease_requests WHERE peer=?1)+(SELECT count(*) FROM ledger WHERE peer=?2 AND epoch=?3),(SELECT coalesce(sum(length(id)+length(digest)+length(result)),0) FROM lease_requests WHERE peer=?1)+(SELECT coalesce(sum(length(command)+length(receipt)+length(digest)+length(id)),0) FROM ledger WHERE peer=?2 AND epoch=?3)",params![format!("{}:{}",peer.device,peer.epoch),peer.device,peer.epoch],|r|Ok((r.get(0)?,r.get(1)?)))?;
        ensure!(
            count < 100000 && bytes < 60 * 1024 * 1024,
            "lease tombstone limit"
        );
        self.store.control.execute(
            "INSERT INTO lease_requests VALUES(?,?,?,?)",
            params![
                format!("{}:{}", peer.device, peer.epoch),
                id,
                digest,
                ControlLeaseResponse {
                    request_nonce: vec![],
                    result: Some(result)
                }
                .encode_to_vec()
            ],
        )?;
        Ok(())
    }
    fn live_grant(
        &self,
        resource: &[u8],
        mut grant: ControlLeaseGrant,
    ) -> Result<ControlLeaseGrant> {
        let l = self.leases.get(resource).context("lease request expired")?;
        ensure!(
            l.proof.lease_id == grant.lease_id
                && l.proof.lease_generation == grant.lease_generation
                && l.sequence >= grant.renew_sequence
                && l.expires > Instant::now(),
            "lease request expired"
        );
        grant.remaining_ttl_ms = l
            .expires
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(15000) as u32;
        Ok(grant)
    }
    pub fn acquire(
        &mut self,
        peer: &Peer,
        req: &AcquireControlLease,
        _now: u64,
    ) -> Result<ControlLeaseGrant> {
        self.grants(peer)?;
        ensure!(
            req.request_id.len() == 32 && req.request_nonce.len() == 16,
            "lease request identity"
        );
        let t = req.target.as_ref().context("target")?;
        self.authorize_lease(peer, t)?;
        let mut semantic = req.clone();
        semantic.request_nonce.clear();
        let digest = hash(
            b"IsleMind/desktop-link/acquire/v1",
            &semantic.encode_to_vec(),
        );
        let old = self.lease_old(peer, &req.request_id, &digest)?;
        let resource = resource_for_lease(t)?;
        if let Some(old) = old {
            let Some(control_lease_response::Result::Granted(r)) = old.result else {
                bail!("lease request kind mismatch");
            };
            return self.live_grant(&resource, r);
        }
        if let Some(l) = self.leases.get(&resource) {
            ensure!(l.expires <= Instant::now(), "lease busy");
        }
        self.lease_generation += 1;
        let proof = ControlLeaseProof {
            lease_id: rand::random::<[u8; 16]>().to_vec(),
            lease_generation: self.lease_generation,
        };
        let grant = ControlLeaseGrant {
            lease_id: proof.lease_id.clone(),
            lease_generation: proof.lease_generation,
            remaining_ttl_ms: 15000,
            resource_digest: resource.clone(),
            bridge_identity_epoch: self.identity_epoch.clone(),
            renew_sequence: 0,
        };
        self.save_lease_request(
            peer,
            &req.request_id,
            &digest,
            control_lease_response::Result::Granted(grant.clone()),
        )?;
        self.leases.insert(
            resource,
            Lease {
                peer: peer.device.clone(),
                epoch: peer.epoch.clone(),
                proof,
                expires: Instant::now() + Duration::from_secs(15),
                sequence: 0,
            },
        );
        Ok(grant)
    }
    pub fn renew(
        &mut self,
        peer: &Peer,
        req: &RenewControlLease,
        _now: u64,
    ) -> Result<ControlLeaseGrant> {
        self.grants(peer)?;
        let target = req.target.as_ref().context("target")?;
        self.authorize_lease(peer, target)?;
        ensure!(req.request_nonce.len() == 16, "renew nonce");
        let resource = resource_for_lease(target)?;
        let mut semantic = req.clone();
        semantic.request_nonce.clear();
        let digest = hash(b"IsleMind/desktop-link/renew/v1", &semantic.encode_to_vec());
        if let Some(old) = self.lease_old(peer, &req.request_id, &digest)? {
            let Some(control_lease_response::Result::Granted(g)) = old.result else {
                bail!("request kind");
            };
            return self.live_grant(&resource, g);
        }
        let l = self.leases.get(&resource).context("lease missing")?;
        ensure!(
            l.peer == peer.device
                && l.epoch == peer.epoch
                && l.expires > Instant::now()
                && req.lease_proof.as_ref() == Some(&l.proof),
            "lease invalid"
        );
        ensure!(
            req.expected_renew_sequence == l.sequence,
            "stale renew sequence"
        );
        let g = ControlLeaseGrant {
            lease_id: l.proof.lease_id.clone(),
            lease_generation: l.proof.lease_generation,
            remaining_ttl_ms: 15000,
            resource_digest: resource.clone(),
            bridge_identity_epoch: self.identity_epoch.clone(),
            renew_sequence: l.sequence + 1,
        };
        self.save_lease_request(
            peer,
            &req.request_id,
            &digest,
            control_lease_response::Result::Granted(g.clone()),
        )?;
        let l = self.leases.get_mut(&resource).unwrap();
        l.sequence += 1;
        l.expires = Instant::now() + Duration::from_secs(15);
        Ok(g)
    }
    pub fn release(
        &mut self,
        peer: &Peer,
        req: &ReleaseControlLease,
    ) -> Result<ControlLeaseReleased> {
        self.grants(peer)?;
        ensure!(req.request_nonce.len() == 16, "release nonce");
        let resource = resource_for_lease(req.target.as_ref().context("target")?)?;
        let mut semantic = req.clone();
        semantic.request_nonce.clear();
        let digest = hash(
            b"IsleMind/desktop-link/release/v1",
            &semantic.encode_to_vec(),
        );
        if let Some(old) = self.lease_old(peer, &req.request_id, &digest)? {
            let Some(control_lease_response::Result::Released(r)) = old.result else {
                bail!("request kind");
            };
            return Ok(r);
        }
        let l = self.leases.get(&resource).context("lease missing")?;
        ensure!(
            l.peer == peer.device
                && l.epoch == peer.epoch
                && l.expires > Instant::now()
                && req.lease_proof.as_ref() == Some(&l.proof)
                && req.expected_renew_sequence == l.sequence,
            "release lease"
        );
        let r = ControlLeaseReleased {
            resource_digest: resource.clone(),
            control_revision: self.store.revision()?,
        };
        self.save_lease_request(
            peer,
            &req.request_id,
            &digest,
            control_lease_response::Result::Released(r.clone()),
        )?;
        self.leases.remove(&resource);
        Ok(r)
    }
    pub fn admit(&mut self, peer: &Peer, req: &SubmitRemoteCommand, now: u64) -> Result<Admission> {
        self.grants(peer)?;
        let cmd = req.command.as_ref().context("command")?;
        ensure!(
            cmd.client_device_id == peer.device
                && cmd.pairing_epoch == peer.epoch
                && cmd.command_id.len() == 32
                && req.request_nonce.len() == 16,
            "command identity"
        );
        ensure!(
            cmd.command_digest.len() == 32 && cmd.command_digest == command_digest(cmd),
            "command digest mismatch"
        );
        let body = cmd.body.as_ref().context("operation")?;
        if let Some(result) = self.lookup_command(peer, cmd)? {
            return Ok(result);
        }
        self.grant_for(peer, body)?;
        let stop = matches!(body, remote_command::Body::InterruptTurn(_));
        if stop {
            ensure!(req.lease_proof.is_none(), "stop must omit writer lease");
        } else {
            let resource = resource_for_command(cmd)?;
            let lease = self
                .leases
                .get(&resource)
                .context("control lease required")?;
            ensure!(
                lease.peer == peer.device
                    && lease.epoch == peer.epoch
                    && lease.expires > Instant::now()
                    && req.lease_proof.as_ref() == Some(&lease.proof),
                "invalid or expired lease"
            );
        }
        let mut session = body_target(body)
            .map(|t| self.store.snapshot(&t.session_id))
            .transpose()?;
        if let Some(s) = &session {
            ensure!(
                stop || s.unresolved_unknown_count == 0,
                "unknown blocks writes"
            );
            ensure!(
                stop || !self.reserved.contains_key(&s.session_id),
                "dispatch slot busy"
            );
            let model = s
                .model_configuration
                .as_ref()
                .context("model unconfirmed")?;
            match body {
                remote_command::Body::SendMessage(v) => {
                    let p = v.payload.as_ref().context("payload")?;
                    ensure!(
                        !p.text.trim().is_empty()
                            && p.text.len() <= 48 * 1024
                            && s.state == session_snapshot::State::Ready as i32,
                        "send requires idle and bounded text"
                    );
                    ensure!(
                        model.status == ModelConfigurationStatus::Ready as i32
                            && p.expected_model_revision == model.model_revision,
                        "stale or unconfirmed model"
                    );
                    match p.position.as_ref().context("turn position")? {
                        send_message::Position::FirstTurn(_) => {
                            ensure!(s.active_turn_id.is_none(), "not initial turn")
                        }
                        send_message::Position::AfterTurn(v) => ensure!(
                            s.active_turn_id.as_ref() == Some(&v.turn_id),
                            "previous turn mismatch"
                        ),
                    }
                }
                remote_command::Body::SetModelOption(v) => {
                    let p = v.payload.as_ref().context("payload")?;
                    ensure!(
                        s.state == session_snapshot::State::Ready as i32
                            && model.status == ModelConfigurationStatus::Ready as i32,
                        "model change requires confirmed idle"
                    );
                    ensure!(
                        p.expected_model_revision == model.model_revision
                            && p.expected_model_catalog_revision == model.model_catalog_revision,
                        "stale model directory"
                    );
                    let _ = self.model_choice(&s.session_id, p)?;
                }
                remote_command::Body::InterruptTurn(v) => ensure!(
                    s.active_turn_id.as_deref()
                        == Some(&v.payload.as_ref().context("payload")?.turn_id),
                    "stop turn mismatch"
                ),
                remote_command::Body::SteerTurn(v) => {
                    let p = v.payload.as_ref().context("payload")?;
                    ensure!(
                        s.state == session_snapshot::State::Running as i32
                            && s.active_turn_id.as_deref() == Some(&p.expected_turn_id)
                            && p.text.len() <= 48 * 1024
                            && !p.text.trim().is_empty(),
                        "steer target"
                    );
                }
                remote_command::Body::ResolveApproval(v) => {
                    let p = v.payload.as_ref().context("payload")?;
                    ensure!(
                        p.decision == resolve_approval::Decision::AllowOnce as i32
                            || p.decision == resolve_approval::Decision::Deny as i32,
                        "approval decision"
                    );
                    ensure!(s.pending_controls.iter().any(|c| matches!(&c.control,Some(pending_control::Control::Approval(a)) if a.approval_id==p.approval_id && a.upstream_request_id==p.upstream_request_id && a.request_revision==p.request_revision && a.content_digest==p.content_digest && a.display_expires_at_unix_ms>now)), "stale approval");
                }
                remote_command::Body::AnswerQuestion(v) => {
                    let p = v.payload.as_ref().context("payload")?;
                    let q = s
                        .pending_controls
                        .iter()
                        .find_map(|c| match &c.control {
                            Some(pending_control::Control::Question(q))
                                if q.question_id == p.question_id
                                    && q.schema_revision == p.schema_revision =>
                            {
                                Some(q)
                            }
                            _ => None,
                        })
                        .context("stale question")?;
                    ensure!(p.answers.len() <= 16, "question fields");
                    let mut fields = HashSet::new();
                    for answer in &p.answers {
                        ensure!(fields.insert(&answer.field_id), "duplicate answer");
                        let field = q
                            .fields
                            .iter()
                            .find(|f| f.field_id == answer.field_id)
                            .context("unknown question field")?;
                        validate_answer(field, answer)?;
                    }
                    ensure!(
                        q.fields
                            .iter()
                            .filter(|f| f.required)
                            .all(|f| fields.contains(&f.field_id)),
                        "required question field missing"
                    );
                }
                _ => {}
            }
        }
        // Accepted commands already own recovery capacity, before they cross the barrier.
        let active:u64=self.store.control.query_row("SELECT count(*) FROM ledger WHERE peer=? AND epoch=? AND status IN(1,2,3,4,9) AND resolution IS NULL",params![peer.device,peer.epoch],|r|r.get(0))?;
        ensure!(
            active < if stop { 256 } else { 255 },
            "recovery capacity exhausted"
        );
        let (count,bytes):(u64,u64)=self.store.control.query_row("SELECT count(*),coalesce(sum(length(command)+length(receipt)+length(digest)+length(id)),0) FROM ledger WHERE peer=? AND epoch=?",params![peer.device,peer.epoch],|r|Ok((r.get(0)?,r.get(1)?)))?;
        ensure!(
            count < 100000 && bytes < 60 * 1024 * 1024,
            "ledger high water mark"
        );
        ensure!(self.reserved.len() < 64 || stop, "command queue busy");
        if let remote_command::Body::CreateSession(v) = body {
            let t = v.target.as_ref().context("create target")?;
            session = Some(SessionSnapshot {
                session_id: new_id(),
                environment_id: t.environment_id.clone(),
                project_id: t.project_id.clone(),
                agent_profile_id: t.agent_profile_id.clone(),
                agent_instance_id: Some(new_id()),
                runtime_epoch: Some(new_id()),
                capability_revision: Some(t.capability_revision.clone()),
                scope_revision: t.scope_revision,
                session_revision: 1,
                state: session_snapshot::State::Provisioning as i32,
                pending_controls_complete: true,
                materialized_items_complete: true,
                runtime_history_complete: true,
                ..Default::default()
            });
        }
        let mut r = CommandReceipt {
            bridge_identity_epoch: self.identity_epoch.clone(),
            client_device_id: peer.device.clone(),
            pairing_epoch: peer.epoch.clone(),
            command_id: cmd.command_id.clone(),
            operation: operation(body) as i32,
            command_digest: cmd.command_digest.clone(),
            status: CommandStatus::Accepted as i32,
            target_digest: target_digest(cmd)?,
            session_id: session.as_ref().map(|s| s.session_id.clone()),
            ..Default::default()
        };
        let mut s = session;
        if stop
            && s.as_ref()
                .is_some_and(|s| s.state == session_snapshot::State::Ready as i32)
        {
            r.status = CommandStatus::Succeeded as i32;
            r.interrupt_outcome = InterruptOutcome::AlreadyTerminal as i32;
        }
        let mut local_catalog = None;
        if let (Some(snapshot), remote_command::Body::SetModelOption(v)) = (&mut s, body) {
            let catalog = self.catalogs.get(&snapshot.session_id).context("catalog")?;
            if catalog.apply_mode == ModelApplyMode::BridgeTurnOverride {
                let choice = self
                    .model_choice(&snapshot.session_id, v.payload.as_ref().context("payload")?)?;
                let mut catalog = catalog.clone();
                for selector in &mut catalog.selectors {
                    if selector.selector.as_ref().unwrap().setting_kind() == choice.kind {
                        selector.selector.as_mut().unwrap().current = Some(choice.clone());
                        selector.selector.as_mut().unwrap().reason_code.clear();
                    }
                }
                let digest = self.selection_digest(snapshot, &catalog)?;
                let m = snapshot.model_configuration.as_mut().context("model")?;
                m.model_revision += 1;
                m.selection_digest = digest;
                for selector in &mut m.selectors {
                    if selector.kind == choice.kind {
                        selector.reason_code.clear();
                        let option = catalog
                            .selectors
                            .iter()
                            .find(|s| s.selector.as_ref().unwrap().setting_kind() == choice.kind)
                            .unwrap()
                            .options
                            .iter()
                            .find(|v| v.source_value_id == choice.source_value_id)
                            .unwrap();
                        selector.current =
                            Some(Self::option(&snapshot.session_id, choice.kind, option));
                    } else if choice.kind == ModelSettingKind::Model as i32
                        && selector.kind == ModelSettingKind::ReasoningLevel as i32
                    {
                        selector.reason_code = "RECONFIRM_DEPENDENT_SETTING".into();
                    }
                }
                snapshot.session_revision += 1;
                r.status = CommandStatus::Succeeded as i32;
                local_catalog = Some(catalog);
            }
        }
        let tx = self.store.control.transaction()?;
        tx.execute(
            "INSERT INTO ledger(peer,epoch,id,digest,command,receipt,lease) VALUES(?,?,?,?,?,?,?)",
            params![
                peer.device,
                peer.epoch,
                cmd.command_id,
                cmd.command_digest,
                cmd.encode_to_vec(),
                r.encode_to_vec(),
                req.lease_proof.as_ref().map(|p| p.encode_to_vec())
            ],
        )?;
        if let Some(s) = s.as_mut() {
            if matches!(body, remote_command::Body::SetModelOption(_)) && local_catalog.is_none() {
                let model = s.model_configuration.as_mut().context("model")?;
                model.status = ModelConfigurationStatus::Changing as i32;
                model.model_revision += 1;
                model.pending_command_id = Some(cmd.command_id.clone());
                s.session_revision += 1;
            }
        }
        Store::record_tx(&tx, &mut r)?;
        if let Some(s) = s.as_mut() {
            s.control_revision = r.ledger_revision;
            Store::save_snapshot_tx(&tx, s)?;
        }
        tx.commit()?;
        if let Some(catalog) = local_catalog {
            self.catalogs.insert(r.session_id.clone().unwrap(), catalog);
        }
        if !stop && r.status == CommandStatus::Accepted as i32 {
            self.reserved.insert(
                r.session_id.clone().context("reserved session")?,
                cmd.command_id.clone(),
            );
        }
        Ok(Admission::New(r))
    }
    pub fn lookup_command(&self, peer: &Peer, cmd: &RemoteCommand) -> Result<Option<Admission>> {
        self.grants(peer)?;
        ensure!(
            cmd.client_device_id == peer.device
                && cmd.pairing_epoch == peer.epoch
                && cmd.command_digest == command_digest(cmd),
            "command binding"
        );
        if let Some(r) = self
            .store
            .receipt(&peer.device, &peer.epoch, &cmd.command_id)?
        {
            if let Some(id) = &r.session_id {
                self.readable_snapshot(peer, id)?;
            }
            return Ok(Some(if r.command_digest == cmd.command_digest {
                Admission::Existing(r)
            } else {
                Admission::Conflict
            }));
        }
        Ok(None)
    }
    pub fn reject_accepted(&mut self, peer: &Peer, id: &str) -> Result<CommandReceipt> {
        let mut r = self
            .store
            .receipt(&peer.device, &peer.epoch, id)?
            .context("accepted receipt")?;
        ensure!(
            r.status == CommandStatus::Accepted as i32,
            "already dispatched"
        );
        let mut s = r
            .session_id
            .as_ref()
            .map(|id| self.store.snapshot(id))
            .transpose()?;
        if let Some(s) = s.as_mut() {
            s.session_revision += 1;
            if s.state == session_snapshot::State::Provisioning as i32 {
                s.state = session_snapshot::State::Closed as i32;
            }
            if let Some(m) = s.model_configuration.as_mut() {
                if m.pending_command_id.as_deref() == Some(id) {
                    m.pending_command_id = None;
                    m.status = ModelConfigurationStatus::Ready as i32;
                    m.model_revision += 1;
                }
            }
        }
        r.status = CommandStatus::Rejected as i32;
        let tx = self.store.control.transaction()?;
        Store::record_tx(&tx, &mut r)?;
        if let Some(s) = s.as_mut() {
            s.control_revision = r.ledger_revision;
            Store::save_snapshot_tx(&tx, s)?;
        }
        tx.commit()?;
        self.release_slot(r.session_id.as_deref().unwrap_or(""), id);
        Ok(r)
    }
    pub fn fence_session(&mut self, session: &str) -> Result<()> {
        let mut stmt = self
            .store
            .control
            .prepare("SELECT peer,epoch,id,attempt,receipt FROM ledger WHERE status IN(2,3,4)")?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Vec<u8>>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        for (device, epoch, id, attempt, bytes) in rows {
            let r = CommandReceipt::decode(bytes.as_slice())?;
            if r.session_id.as_deref() == Some(session) {
                self.complete(
                    &Peer {
                        device,
                        epoch,
                        public_key: vec![],
                    },
                    &id,
                    &attempt,
                    CommandStatus::UnknownOutcome,
                    None,
                )?;
            }
        }
        let mut s = self.store.snapshot(session)?;
        s.session_revision += 1;
        if s.unresolved_unknown_count == 0 {
            s.state = session_snapshot::State::Closed as i32;
        }
        if let Some(m) = s.model_configuration.as_mut() {
            m.status = ModelConfigurationStatus::Unavailable as i32;
            m.model_revision += 1;
        }
        let tx = self.store.control.transaction()?;
        tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
        s.control_revision =
            tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
                r.get(0)
            })?;
        Store::save_snapshot_tx(&tx, &s)?;
        tx.commit()?;
        Ok(())
    }
    pub fn resolve_unknown(
        &mut self,
        peer: &Peer,
        req: &ResolveUnknownRequest,
    ) -> Result<(UnknownResolutionReceipt, SessionSnapshot)> {
        ensure!(
            req.resolution_id.len() == 32
                && hex::decode(&req.resolution_id)?.len() == 16
                && req.request_nonce.len() == 16
                && matches!(req.resolution, 1..=3),
            "resolution identity"
        );
        let mut stmt = self.store.control.prepare(
            "SELECT peer,epoch,receipt,resolution FROM ledger WHERE id=? AND digest=? AND status=9",
        )?;
        let rows = stmt
            .query_map(params![req.command_id, req.command_digest], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                    r.get::<_, Option<Vec<u8>>>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        ensure!(rows.len() == 1, "unknown command not found or ambiguous");
        let (owner, epoch, bytes, old) = &rows[0];
        let r = CommandReceipt::decode(bytes.as_slice())?;
        ensure!(
            r.target_digest == req.target_digest && r.blocker_id.as_ref() == Some(&req.blocker_id),
            "resolution binding"
        );
        let mut s =
            self.readable_snapshot(peer, r.session_id.as_deref().context("unknown session")?)?;
        ensure!(
            self.grants(peer)?
                .iter()
                .any(|g| g.environment == s.environment_id
                    && g.project == s.project_id
                    && g.profile == s.agent_profile_id
                    && g.scope_revision == s.scope_revision
                    && g.permissions
                        .contains(&(PairingPermission::ReconcileUnknown as i32))),
            "reconciliation permission"
        );
        if let Some(bytes) = old {
            let old = UnknownResolutionReceipt::decode(bytes.as_slice())?;
            ensure!(
                old.resolution_id == req.resolution_id && old.resolution == req.resolution,
                "resolution conflict"
            );
            return Ok((old, s));
        }
        ensure!(s.unresolved_unknown_count > 0, "blocker already resolved");
        let tx = self.store.control.transaction()?;
        tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
        let revision = tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
            r.get(0)
        })?;
        let receipt = UnknownResolutionReceipt {
            resolution_id: req.resolution_id.clone(),
            command_id: req.command_id.clone(),
            command_digest: req.command_digest.clone(),
            target_digest: req.target_digest.clone(),
            resolution: req.resolution,
            audit_revision: revision,
            blocker_id: req.blocker_id.clone(),
        };
        tx.execute(
            "UPDATE ledger SET resolution=?,barrier=0 WHERE peer=? AND epoch=? AND id=?",
            params![receipt.encode_to_vec(), owner, epoch, req.command_id],
        )?;
        s.unresolved_unknown_count -= 1;
        s.session_revision += 1;
        s.control_revision = revision;
        // A dead upstream cannot be resumed by a human audit decision. Its session remains visible.
        if s.unresolved_unknown_count == 0
            && s.model_configuration
                .as_ref()
                .is_some_and(|m| m.status == ModelConfigurationStatus::Unavailable as i32)
        {
            s.state = session_snapshot::State::Closed as i32;
        }
        Store::save_snapshot_tx(&tx, &s)?;
        tx.commit()?;
        Ok((receipt, s))
    }
    pub fn unknowns(&self, peer: &Peer, req: &ListUnknownCommands) -> Result<UnknownCommandsPage> {
        self.grants(peer)?;
        let current_revision = self.store.revision()?;
        ensure!(
            (1..=32).contains(&req.page_size)
                && (req.expected_control_revision == current_revision
                    || (req.expected_control_revision == 0 && req.page_cursor.is_empty())),
            "unknown view revision"
        );
        let reader = format!("{}:{}", peer.device, peer.epoch);
        let query = format!("unknown:{}", req.session_id.as_deref().unwrap_or("*"));
        let revision = current_revision.to_string();
        let offset = self
            .cursors
            .offset(&req.page_cursor, &reader, &query, &revision)?;
        let mut stmt=self.store.control.prepare("SELECT receipt FROM ledger WHERE status=9 AND resolution IS NULL ORDER BY peer,epoch,id LIMIT 16384")?;
        let receipts = stmt
            .query_map([], |r| r.get::<_, Vec<u8>>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut entries = vec![];
        for bytes in receipts {
            let r = CommandReceipt::decode(bytes.as_slice())?;
            let Some(id) = &r.session_id else {
                continue;
            };
            if req.session_id.as_ref().is_some_and(|filter| filter != id) {
                continue;
            }
            let Ok(s) = self.readable_snapshot(peer, id) else {
                continue;
            };
            if !self.grants(peer)?.iter().any(|g| {
                g.environment == s.environment_id
                    && g.project == s.project_id
                    && g.profile == s.agent_profile_id
                    && g.permissions
                        .contains(&(PairingPermission::ReconcileUnknown as i32))
            }) {
                continue;
            }
            entries.push(UnknownCommandSummary {
                blocker_id: r.blocker_id.context("blocker")?,
                command_id: r.command_id,
                operation: r.operation,
                command_digest: r.command_digest,
                target_digest: r.target_digest,
                session_id: id.clone(),
                environment_id: s.environment_id,
                project_id: s.project_id,
                agent_profile_id: s.agent_profile_id,
            });
        }
        ensure!(offset <= entries.len(), "unknown cursor");
        let end = (offset + req.page_size as usize).min(entries.len());
        Ok(UnknownCommandsPage {
            blockers: entries[offset..end].to_vec(),
            next_page_cursor: if end < entries.len() {
                self.cursors.issue(&reader, &query, &revision, end)?
            } else {
                String::new()
            },
            request_nonce: req.request_nonce.clone(),
            control_revision: current_revision,
        })
    }
    pub fn dispatch(&mut self, peer: &Peer, id: &str) -> Result<Dispatch> {
        self.grants(peer)?;
        let cmd = self.store.command(&peer.device, &peer.epoch, id)?;
        let mut r = self
            .store
            .receipt(&peer.device, &peer.epoch, id)?
            .context("ledger")?;
        ensure!(
            r.status == CommandStatus::Accepted as i32,
            "dispatch already attempted"
        );
        let body = cmd.body.as_ref().context("body")?;
        if !matches!(body, remote_command::Body::InterruptTurn(_)) {
            let lease = self
                .leases
                .get(&resource_for_command(&cmd)?)
                .context("lease lost before barrier")?;
            let proof: Vec<u8> = self.store.control.query_row(
                "SELECT lease FROM ledger WHERE peer=? AND epoch=? AND id=?",
                params![peer.device, peer.epoch, id],
                |r| r.get(0),
            )?;
            ensure!(
                lease.peer == peer.device
                    && lease.epoch == peer.epoch
                    && lease.expires > Instant::now()
                    && lease.proof.encode_to_vec() == proof,
                "lease changed before barrier"
            );
        }
        let attempt = new_id();
        let mut session = r.session_id.clone().unwrap_or_else(new_id);
        let mut turn = None;
        let mut binding = None;
        let mut snapshot = r
            .session_id
            .as_ref()
            .map(|id| self.store.snapshot(id))
            .transpose()?;
        if let remote_command::Body::SetModelOption(v) = body {
            let s = snapshot.as_ref().context("session")?;
            let m = s.model_configuration.as_ref().context("model")?;
            let p = v.payload.as_ref().context("payload")?;
            // Compare to our own reservation revision, not the original payload's revision.
            ensure!(
                m.model_revision == p.expected_model_revision + 1
                    && m.pending_command_id.as_deref() == Some(id)
                    && m.status == ModelConfigurationStatus::Changing as i32,
                "model reservation changed"
            );
            let mut adjusted = body.clone();
            if let remote_command::Body::SetModelOption(v) = &mut adjusted {
                v.target
                    .as_mut()
                    .context("target")?
                    .expected_session_revision += 1;
            }
            self.grant_for(peer, &adjusted)?;
        } else {
            self.grant_for(peer, body)?;
        }
        if let remote_command::Body::SendMessage(v) = body {
            let s = snapshot.as_mut().context("session")?;
            let m = s.model_configuration.as_ref().context("model")?;
            ensure!(
                m.model_revision
                    == v.payload
                        .as_ref()
                        .context("payload")?
                        .expected_model_revision
                    && m.status == ModelConfigurationStatus::Ready as i32,
                "model changed before barrier"
            );
            let tid = new_id();
            s.active_turn_id = Some(tid.clone());
            s.state = session_snapshot::State::Running as i32;
            s.session_revision += 1;
            turn = Some(tid);
            let selected = self.model_binding(s)?;
            s.active_turn_model_binding = Some(TurnModelBinding {
                model_revision: selected.model_revision,
                selection_digest: selected.selection_digest.clone(),
                requested: s
                    .model_configuration
                    .as_ref()
                    .context("model")?
                    .selectors
                    .clone(),
            });
            s.active_turn_model_report = Some(TurnModelReport {
                kind: turn_model_report::Kind::TurnModelReportNotReported as i32,
                ..Default::default()
            });
            binding = Some(selected);
        }
        if matches!(body, remote_command::Body::CreateSession(_)) {
            r.session_id = Some(session.clone());
        }
        let tx = self.store.control.transaction()?;
        let changed = tx.execute(
            "UPDATE ledger SET barrier=1,attempt=? WHERE peer=? AND epoch=? AND id=? AND barrier=0",
            params![attempt, peer.device, peer.epoch, id],
        )?;
        ensure!(changed == 1, "barrier crossed already");
        r.status = CommandStatus::Dispatching as i32;
        Store::record_tx(&tx, &mut r)?;
        if let Some(s) = &mut snapshot {
            s.control_revision = r.ledger_revision;
            Store::save_snapshot_tx(&tx, s)?;
        }
        tx.commit()?;
        if let Some(t) = body_target(body) {
            session = t.session_id.clone();
        }
        Ok(Dispatch {
            command: cmd,
            attempt,
            session,
            turn,
            binding,
        })
    }
    pub fn set_catalog(
        &mut self,
        session: &str,
        catalog: ModelCatalog,
    ) -> Result<ModelConfiguration> {
        self.install_catalog(session, catalog, None)
    }
    pub fn install_catalog(
        &mut self,
        session: &str,
        catalog: ModelCatalog,
        finished: Option<(&Peer, &str, &str)>,
    ) -> Result<ModelConfiguration> {
        ensure!(
            catalog.selectors.len() <= 4
                && catalog
                    .selectors
                    .iter()
                    .map(|s| s.options.len())
                    .sum::<usize>()
                    <= 4096,
            "model catalog bounds"
        );
        let mut kinds = HashSet::new();
        for s in &catalog.selectors {
            let selector = s.selector.as_ref().context("selector")?;
            let kind = selector.setting_kind();
            ensure!(
                kinds.insert(kind) && (1..=4).contains(&kind),
                "selector mapping"
            );
            if let Some(current) = &selector.current {
                ensure!(
                    s.options
                        .iter()
                        .any(|v| v.source_value_id == current.source_value_id)
                        && current.kind == kind
                        && current.source_selector_id == selector.selector_id(),
                    "current model not in directory"
                );
            } else {
                ensure!(
                    kind == ModelSettingKind::ReasoningLevel as i32
                        && catalog.apply_mode == ModelApplyMode::BridgeTurnOverride
                        && selector.reason_code == "UNOBSERVABLE_AGENT_DEFAULT"
                        && !selector.selector_id().is_empty(),
                    "unconfirmed selector"
                );
            }
            let unique = s
                .options
                .iter()
                .map(|v| &v.source_value_id)
                .collect::<HashSet<_>>();
            ensure!(
                s.options.len() == unique.len()
                    && s.options.len() == s.selector.as_ref().unwrap().total_options as usize
                    && !s.options.is_empty(),
                "incomplete or duplicate catalog"
            );
            ensure!(
                s.options.iter().all(|v| !v.source_value_id.is_empty()
                    && v.source_value_id.len() <= 128
                    && v.display_name.len() <= 256),
                "model value bounds"
            );
        }
        let mut snapshot = self.store.snapshot(session)?;
        if let Some((peer, id, _)) = finished {
            let command = self.store.command(&peer.device, &peer.epoch, id)?;
            if let Some(remote_command::Body::SetModelOption(v)) = command.body.as_ref() {
                ensure!(
                    snapshot
                        .model_configuration
                        .as_ref()
                        .and_then(|m| m.pending_command_id.as_deref())
                        == Some(id),
                    "setter no longer owns model reservation"
                );
                let expected =
                    self.model_choice(session, v.payload.as_ref().context("setter payload")?)?;
                ensure!(
                    catalog
                        .selectors
                        .iter()
                        .filter_map(|s| s.selector.as_ref()?.current.as_ref())
                        .any(|v| v == &expected),
                    "setter readback did not apply requested selection"
                );
            }
        } else {
            ensure!(
                snapshot
                    .model_configuration
                    .as_ref()
                    .is_none_or(|m| m.pending_command_id.is_none()),
                "external catalog update during setter requires reconciliation"
            );
        }
        let revision = snapshot
            .model_configuration
            .as_ref()
            .map(|m| m.model_revision + 1)
            .unwrap_or(1);
        let catalog_body = AdapterModelCatalogContent {
            selectors: catalog.selectors.clone(),
        };
        ensure!(
            catalog_body.encoded_len() <= 1024 * 1024,
            "catalog byte limit"
        );
        let directory = hex::encode(hash(
            b"IsleMind/desktop-link/model-catalog/v1",
            &catalog_body.encode_to_vec(),
        ));
        let selectors = catalog
            .selectors
            .iter()
            .map(|s| {
                let sel = s.selector.as_ref().unwrap();
                let kind = sel.setting_kind();
                ModelSelectorState {
                    kind,
                    current: sel.current.as_ref().map(|current| {
                        Self::option(
                            session,
                            kind,
                            s.options
                                .iter()
                                .find(|v| v.source_value_id == current.source_value_id)
                                .unwrap(),
                        )
                    }),
                    apply_mode: catalog.apply_mode as i32,
                    reason_code: sel.reason_code.clone(),
                }
            })
            .collect();
        let config = ModelConfiguration {
            model_revision: revision,
            model_catalog_revision: directory,
            status: ModelConfigurationStatus::Ready as i32,
            selectors,
            pending_command_id: None,
            selection_digest: self.selection_digest(&snapshot, &catalog)?,
        };
        snapshot.model_configuration = Some(config.clone());
        snapshot.session_revision += 1;
        if snapshot.state == session_snapshot::State::Provisioning as i32 {
            snapshot.state = session_snapshot::State::Ready as i32;
        }
        let mut receipt = if let Some((peer, id, attempt)) = finished {
            Some(self.evidence_receipt(peer, id, attempt)?)
        } else {
            None
        };
        let tx = self.store.control.transaction()?;
        if let Some(r) = receipt.as_mut() {
            r.status = CommandStatus::Succeeded as i32;
            tx.execute(
                "UPDATE ledger SET barrier=0 WHERE peer=? AND epoch=? AND id=?",
                params![r.client_device_id, r.pairing_epoch, r.command_id],
            )?;
            Store::record_tx(&tx, r)?;
            snapshot.control_revision = r.ledger_revision;
        } else {
            tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
            snapshot.control_revision =
                tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
                    r.get(0)
                })?;
        }
        Store::save_snapshot_tx(&tx, &snapshot)?;
        tx.execute(
            "UPDATE sessions SET model_catalog=? WHERE id=?",
            params![catalog_body.encode_to_vec(), session],
        )?;
        tx.commit()?;
        if let Some(r) = receipt {
            self.release_slot(session, &r.command_id);
        }
        self.catalogs.insert(session.to_owned(), catalog);
        Ok(config)
    }
    fn selection_digest(&self, s: &SessionSnapshot, catalog: &ModelCatalog) -> Result<Vec<u8>> {
        let mut entries: Vec<_> = catalog
            .selectors
            .iter()
            .filter_map(|v| {
                let c = v.selector.as_ref()?.current.as_ref()?;
                Some(ModelSelectionDigestEntry {
                    value: Some(c.clone()),
                    apply_mode: catalog.apply_mode as i32,
                })
            })
            .collect();
        entries.sort_by_key(|e| e.value.as_ref().unwrap().kind);
        let input = ModelSelectionDigestInput {
            agent_profile_id: s.agent_profile_id.clone(),
            session_id: s.session_id.clone(),
            runtime_epoch: s.runtime_epoch.clone().context("epoch")?,
            selections: entries,
            unobservable_agent_default: catalog
                .selectors
                .iter()
                .any(|v| v.selector.as_ref().is_some_and(|s| s.current.is_none())),
        };
        Ok(hash(
            b"IsleMind/desktop-link/model-selection/v1",
            &input.encode_to_vec(),
        ))
    }
    fn option(session: &str, kind: i32, v: &AdapterModelOption) -> ModelOption {
        ModelOption {
            option_id: hex::encode(hash(
                b"IsleMind/desktop-link/opaque-model/v1",
                format!("{}:{}:{}", session, kind, v.source_value_id).as_bytes(),
            )),
            display_name: v.display_name.clone(),
            provider_display_name: v.provider_display_name.clone(),
            model_display_id: v.model_display_id.clone(),
        }
    }
    pub fn model_options(&self, peer: &Peer, req: &ReadModelOptions) -> Result<ModelOptionsPage> {
        let s = self.readable_snapshot(peer, &req.session_id)?;
        let m = s.model_configuration.as_ref().context("model")?;
        ensure!(
            s.runtime_epoch.as_deref() == Some(&req.runtime_epoch)
                && m.model_revision == req.expected_model_revision
                && m.model_catalog_revision == req.expected_model_catalog_revision,
            "stale catalog"
        );
        ensure!((1..=32).contains(&req.page_size), "model page size");
        let c = self
            .catalogs
            .get(&s.session_id)
            .context("catalog not observed after restart")?;
        let selector = c
            .selectors
            .iter()
            .find(|v| v.selector.as_ref().unwrap().setting_kind() == req.kind)
            .context("selector")?;
        let reader = format!("{}:{}", peer.device, peer.epoch);
        let query = format!("model:{}:{}", s.session_id, req.kind);
        let revision = format!(
            "{}:{}:{}",
            req.runtime_epoch, m.model_revision, m.model_catalog_revision
        );
        let options = selector
            .options
            .iter()
            .filter(|v| Self::compatible(&c.selectors, req.kind, &v.source_value_id))
            .collect::<Vec<_>>();
        let offset = self
            .cursors
            .offset(&req.page_cursor, &reader, &query, &revision)?;
        ensure!(offset <= options.len(), "model cursor offset");
        let mut page = ModelOptionsPage {
            session_id: s.session_id.clone(),
            runtime_epoch: req.runtime_epoch.clone(),
            model_revision: m.model_revision,
            model_catalog_revision: m.model_catalog_revision.clone(),
            kind: req.kind,
            request_nonce: req.request_nonce.clone(),
            ..Default::default()
        };
        let mut end = offset;
        for value in options.iter().skip(offset).take(req.page_size as usize) {
            page.options
                .push(Self::option(&s.session_id, req.kind, value));
            if page.encoded_len() > PAGE_LIMIT - 2048 {
                page.options.pop();
                break;
            }
            end += 1;
        }
        ensure!(
            end > offset || offset == options.len(),
            "model option exceeds page"
        );
        if end < options.len() {
            page.next_page_cursor = self.cursors.issue(&reader, &query, &revision, end)?;
        }
        Ok(page)
    }
    pub fn model_choice(&self, session: &str, p: &SetModelOption) -> Result<AdapterModelValue> {
        let c = self
            .catalogs
            .get(session)
            .context("model directory not observed")?;
        ensure!(
            matches!(
                c.apply_mode,
                ModelApplyMode::UpstreamSession | ModelApplyMode::BridgeTurnOverride
            ),
            "read only model"
        );
        let s = c
            .selectors
            .iter()
            .find(|v| v.selector.as_ref().unwrap().setting_kind() == p.kind)
            .context("selector")?;
        let value = s
            .options
            .iter()
            .find(|v| Self::option(session, p.kind, v).option_id == p.option_id)
            .context("invalid model option")?;
        ensure!(
            Self::compatible(&c.selectors, p.kind, &value.source_value_id),
            "model dependency changed"
        );
        Ok(AdapterModelValue {
            kind: p.kind,
            source_selector_id: s.selector.as_ref().unwrap().selector_id().into(),
            source_value_id: value.source_value_id.clone(),
        })
    }
    pub fn model_binding(&self, s: &SessionSnapshot) -> Result<AdapterModelBinding> {
        let c = self
            .catalogs
            .get(&s.session_id)
            .context("model directory")?;
        let m = s.model_configuration.as_ref().context("model")?;
        ensure!(
            m.selectors
                .iter()
                .all(|v| v.reason_code.is_empty() || v.reason_code == "UNOBSERVABLE_AGENT_DEFAULT")
                && c.selectors.iter().all(|v| {
                    v.selector
                        .as_ref()
                        .unwrap()
                        .current
                        .as_ref()
                        .is_none_or(|current| {
                            Self::compatible(&c.selectors, current.kind, &current.source_value_id)
                        })
                }),
            "dependent model setting requires confirmation"
        );
        Ok(AdapterModelBinding {
            model_revision: m.model_revision,
            selection_digest: m.selection_digest.clone(),
            source_view_id: m.model_catalog_revision.clone(),
            selections: c
                .selectors
                .iter()
                .filter_map(|s| s.selector.as_ref().unwrap().current.as_ref().cloned())
                .collect(),
            unobservable_agent_default: c
                .selectors
                .iter()
                .any(|v| v.selector.as_ref().unwrap().current.is_none()),
        })
    }
    fn compatible(selectors: &[AdapterModelSelectorCatalog], kind: i32, value: &str) -> bool {
        if kind != ModelSettingKind::ReasoningLevel as i32 {
            return true;
        }
        let model = selectors.iter().find(|v| {
            v.selector
                .as_ref()
                .and_then(|v| v.current.as_ref())
                .is_some_and(|v| v.kind == ModelSettingKind::Model as i32)
        });
        let Some(model) = model else {
            return false;
        };
        let current = model.selector.as_ref().unwrap().current.as_ref().unwrap();
        model
            .options
            .iter()
            .find(|v| v.source_value_id == current.source_value_id)
            .is_some_and(|v| {
                v.allowed_reasoning_efforts.is_empty()
                    || v.allowed_reasoning_efforts.iter().any(|v| v == value)
            })
    }
    pub fn complete(
        &mut self,
        peer: &Peer,
        id: &str,
        attempt: &str,
        status: CommandStatus,
        snapshot: Option<SessionSnapshot>,
    ) -> Result<CommandReceipt> {
        self.complete_with_evidence(peer, id, attempt, status, snapshot, None)
    }
    pub fn complete_with_evidence(
        &mut self,
        peer: &Peer,
        id: &str,
        attempt: &str,
        status: CommandStatus,
        snapshot: Option<SessionSnapshot>,
        evidence: Option<&AdapterReply>,
    ) -> Result<CommandReceipt> {
        let mut r = self.evidence_receipt(peer, id, attempt)?;
        r.status = status as i32;
        if r.operation == RemoteOperation::InterruptTurn as i32 {
            r.interrupt_outcome = evidence
                .map(|v| v.interrupt_outcome)
                .unwrap_or(InterruptOutcome::Requested as i32);
        }
        let mut snapshot = snapshot.or_else(|| {
            r.session_id
                .as_ref()
                .and_then(|id| self.store.snapshot(id).ok())
        });
        if status == CommandStatus::Succeeded {
            if let Some(s) = snapshot.as_mut() {
                let command = self.store.command(&peer.device, &peer.epoch, id)?;
                if let Some(remote_command::Body::AnswerQuestion(v)) = command.body {
                    let question = v.payload.context("payload")?.question_id;
                    s.pending_controls.retain(|p|!matches!(&p.control,Some(pending_control::Control::Question(q)) if q.question_id==question));
                    s.pending_question_count = s
                        .pending_controls
                        .iter()
                        .filter(|p| {
                            matches!(p.control, Some(pending_control::Control::Question(_)))
                        })
                        .count() as u32;
                }
            }
        }
        if status == CommandStatus::UnknownOutcome {
            r.blocker_id = Some(new_id());
            if let Some(s) = snapshot.as_mut() {
                s.unresolved_unknown_count += 1;
                s.state = session_snapshot::State::UnknownOutcome as i32;
                if let Some(m) = s.model_configuration.as_mut() {
                    m.status = ModelConfigurationStatus::Unknown as i32;
                    m.model_revision += 1;
                }
            }
        }
        let tx = self.store.control.transaction()?;
        if let Some(evidence) = evidence {
            Store::save_native_refs_tx(&tx, &peer.device, &peer.epoch, evidence)?;
        }
        tx.execute(
            "UPDATE ledger SET barrier=? WHERE peer=? AND epoch=? AND id=?",
            params![
                matches!(
                    status,
                    CommandStatus::UnknownOutcome
                        | CommandStatus::Dispatching
                        | CommandStatus::Running
                        | CommandStatus::AwaitingApproval
                ),
                peer.device,
                peer.epoch,
                id
            ],
        )?;
        Store::record_tx(&tx, &mut r)?;
        if let Some(mut s) = snapshot {
            s.session_revision += 1;
            s.control_revision = r.ledger_revision;
            Store::save_snapshot_tx(&tx, &s)?;
        }
        tx.commit()?;
        self.release_slot(r.session_id.as_deref().unwrap_or(""), id);
        Ok(r)
    }
    fn release_slot(&mut self, session: &str, id: &str) {
        if self.reserved.get(session).is_some_and(|v| v == id) {
            self.reserved.remove(session);
        }
    }
    pub fn record_adapter_refs(&mut self, peer: &Peer, reply: &AdapterReply) -> Result<()> {
        self.evidence_receipt(peer, &reply.command_id, &reply.dispatch_attempt_id)?;
        let snapshot = self.store.snapshot(&reply.session_id)?;
        ensure!(
            snapshot.runtime_epoch.as_deref() == Some(&reply.runtime_epoch),
            "native reference epoch"
        );
        let tx = self.store.control.transaction()?;
        Store::save_native_refs_tx(&tx, &peer.device, &peer.epoch, reply)?;
        tx.commit()?;
        Ok(())
    }
    fn evidence_receipt(&self, peer: &Peer, id: &str, attempt: &str) -> Result<CommandReceipt> {
        let r = self
            .store
            .receipt(&peer.device, &peer.epoch, id)?
            .context("ledger")?;
        let current: Option<String> = self.store.control.query_row(
            "SELECT attempt FROM ledger WHERE peer=? AND epoch=? AND id=?",
            params![peer.device, peer.epoch, id],
            |r| r.get(0),
        )?;
        ensure!(
            current.as_deref() == Some(attempt)
                && matches!(
                    CommandStatus::try_from(r.status)?,
                    CommandStatus::Dispatching
                        | CommandStatus::Running
                        | CommandStatus::AwaitingApproval
                ),
            "stale attempt evidence"
        );
        Ok(r)
    }
    pub fn save_new_session(&mut self, s: &SessionSnapshot) -> Result<()> {
        let tx = self.store.control.transaction()?;
        Store::save_snapshot_tx(&tx, s)?;
        tx.commit()?;
        Ok(())
    }
    pub fn observe_runtime(
        &mut self,
        session: &str,
        epoch: &str,
        event: &mut RuntimeEvent,
    ) -> Result<()> {
        let mut s = self.store.snapshot(session)?;
        ensure!(
            s.runtime_epoch.as_deref() == Some(epoch)
                && event.runtime_seq > 0
                && event.first_runtime_seq == event.runtime_seq,
            "runtime binding"
        );
        // The event cache tolerates history replay; live adapter output must advance
        // the stream before it can change the durable control snapshot.
        let mut cursor = self.store.event_cursor(session, epoch)?;
        if cursor < s.runtime_watermark {
            self.store.flush_runtime_event(session, epoch)?;
            cursor = self.store.event_cursor(session, epoch)?;
        }
        ensure!(
            cursor >= s.runtime_watermark && cursor.checked_add(1) == Some(event.runtime_seq),
            "runtime stream sequence"
        );
        let mut control = false;
        match event.event.as_ref().context("runtime payload")? {
            runtime_event::Event::ApprovalRequested(v) => {
                ensure!(
                    s.pending_controls.len() < 64
                        && v.presentation_complete
                        && !v.contains_redacted_secret
                        && v.content_digest.len() == 32
                        && v.display_expires_at_unix_ms > crate::unix_ms(),
                    "approval presentation or bounds"
                );
                ensure!(!s.pending_controls.iter().any(|p|matches!(&p.control,Some(pending_control::Control::Approval(a)) if a.approval_id==v.approval_id)),"duplicate approval");
                s.pending_controls.push(PendingControl {
                    control: Some(pending_control::Control::Approval(Box::new(v.clone()))),
                });
                s.state = session_snapshot::State::WaitingForUser as i32;
                control = true;
            }
            runtime_event::Event::QuestionRequested(v) => {
                ensure!(
                    s.pending_controls.len() < 64
                        && !v.fields.is_empty()
                        && v.fields.len() <= 16
                        && v.encoded_len() <= 16 * 1024,
                    "question bounds"
                );
                s.pending_controls.push(PendingControl {
                    control: Some(pending_control::Control::Question(v.clone())),
                });
                s.state = session_snapshot::State::WaitingForUser as i32;
                control = true;
            }
            runtime_event::Event::ApprovalResolved(v) => {
                s.pending_controls.retain(|p|!matches!(&p.control,Some(pending_control::Control::Approval(a)) if a.approval_id==v.approval_id && a.content_digest==v.content_digest));
                control = true;
            }
            runtime_event::Event::TurnState(v) => {
                ensure!(
                    s.active_turn_id.as_ref() == Some(&v.turn_id),
                    "event turn mismatch"
                );
                if matches!(v.state, 2..=4) && s.unresolved_unknown_count == 0 {
                    s.state = session_snapshot::State::Ready as i32;
                    s.pending_controls.clear();
                    control = true;
                }
            }
            runtime_event::Event::TurnModelReported(v) => {
                let report = v.report.as_ref().context("model report")?;
                ensure!(
                    s.active_turn_id.as_ref() == Some(&v.turn_id)
                        && v.source_evidence_digest.len() == 32
                        && matches!(report.kind, 1..=3)
                        && report.provider_display_name.len() <= 128
                        && report.model_display_id.len() <= 256,
                    "model report binding or bounds"
                );
                s.active_turn_model_report = Some(report.clone());
                control = true;
            }
            runtime_event::Event::MessageDelta(v) => {
                ensure!(
                    v.utf8_delta.len() <= 48 * 1024 && std::str::from_utf8(&v.utf8_delta).is_ok(),
                    "text delta"
                );
            }
            _ => {}
        }
        if let Some(runtime_event::Event::TurnState(v)) = event.event.as_mut() {
            // Requested settings come from the barrier, independently of an
            // upstream's optional report of the model it actually used.
            v.requested_model = s.active_turn_model_binding.clone();
            v.reported_model = s.active_turn_model_report.clone();
        }
        if control {
            s.pending_approval_count = s
                .pending_controls
                .iter()
                .filter(|c| matches!(c.control, Some(pending_control::Control::Approval(_))))
                .count() as u32;
            s.pending_question_count = s
                .pending_controls
                .iter()
                .filter(|c| matches!(c.control, Some(pending_control::Control::Question(_))))
                .count() as u32;
            if s.pending_controls.is_empty()
                && s.state == session_snapshot::State::WaitingForUser as i32
            {
                s.state = session_snapshot::State::Running as i32;
            }
            s.session_revision += 1;
            let tx = self.store.control.transaction()?;
            tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
            s.control_revision =
                tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
                    r.get(0)
                })?;
            s.runtime_watermark = event.runtime_seq;
            event.control_revision = s.control_revision;
            Store::save_snapshot_tx(&tx, &s)?;
            Store::stage_runtime_event(&tx, session, epoch, event)?;
            tx.commit()?;
            ensure!(
                self.store.flush_runtime_event(session, epoch)?,
                "runtime event recovery gap"
            );
            return Ok(());
        }
        event.control_revision = s.control_revision;
        self.store.append_events(
            session,
            epoch,
            std::slice::from_ref(event),
            64 * 1024 * 1024,
        )
    }
}
fn validate_answer(field: &QuestionField, answer: &FieldAnswer) -> Result<()> {
    use answer_value::Value;
    let value = answer
        .value
        .as_ref()
        .and_then(|v| v.value.as_ref())
        .context("answer value")?;
    match (field.input.as_ref().context("question type")?, value) {
        (question_field::Input::TextInput(spec), Value::Text(s)) => {
            ensure!(s.len() <= spec.max_text_bytes as usize, "text answer bound")
        }
        (question_field::Input::BooleanInput(_), Value::Boolean(_)) => {}
        (question_field::Input::IntegerInput(s), Value::Integer(v)) => ensure!(
            s.minimum.is_none_or(|min| *v >= min) && s.maximum.is_none_or(|max| *v <= max),
            "integer range"
        ),
        (question_field::Input::DecimalInput(s), Value::Decimal(v)) => ensure!(
            v.is_finite()
                && s.minimum.is_none_or(|min| *v >= min)
                && s.maximum.is_none_or(|max| *v <= max),
            "decimal range"
        ),
        (question_field::Input::SingleSelect(s), Value::OptionId(v)) => ensure!(
            s.options.iter().any(|o| o.option_id == *v),
            "unknown choice"
        ),
        (question_field::Input::MultiSelect(s), Value::OptionIds(v)) => ensure!(
            v.values.len() <= s.max_selections as usize
                && v.values.iter().collect::<HashSet<_>>().len() == v.values.len()
                && v.values
                    .iter()
                    .all(|v| s.options.iter().any(|o| o.option_id == *v)),
            "invalid choices"
        ),
        _ => bail!("answer type mismatch"),
    }
    Ok(())
}
#[cfg(test)]
mod tests;
