//! Explicit, single-session real Codex stop acceptance. Private raw traces stay
//! in the new runtime directory; no result grants product compatibility.
#[path = "codex_stop_real_conformance/adapter.rs"]
mod adapter;
#[path = "codex_stop_real_conformance/check.rs"]
mod check;
#[path = "codex_stop_real_conformance/contract.rs"]
mod contract;
#[path = "codex_stop_real_conformance/question.rs"]
mod question;
use anyhow::{ensure, Context, Result};
use desktop_link_adapter::profile::SignedProfile;
use desktop_link_bridge::{
    admin,
    keys::HostKeys,
    service::{Config, Service},
};
use desktop_link_core::{
    authority::Authority,
    new_id,
    phone::{Action, Phone},
};
use desktop_link_protocol::{pending_control, AdapterReply, CommandReceipt, SessionSnapshot};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};
use tokio::time::{sleep, timeout, Duration};

// A real engineering turn includes separately reviewed command and file-change
// requests. Keep that review time inside a finite stage budget, with time left
// for independent verification, stop collection and shutdown.
const ENGINEERING_LIMIT_SECONDS: u64 = 1800;
const TOTAL_LIMIT_SECONDS: u64 = ENGINEERING_LIMIT_SECONDS + 240;
const ADAPTER_LIMIT_SECONDS: u64 = TOTAL_LIMIT_SECONDS + 15;

fn save(output: &Path, name: &str, value: &impl serde::Serialize) -> Result<()> {
    std::fs::write(output.join(name), serde_json::to_vec_pretty(value)?)?;
    Ok(())
}
fn rows(path: &Path) -> Result<Vec<Value>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(error) => return Err(error.into()),
    };
    // The producer flushes each JSONL record; readers may see its final write in
    // progress, so only complete lines participate in a checkpoint.
    bytes
        .split_inclusive(|byte| *byte == b'\n')
        .filter(|line| line.ends_with(b"\n"))
        .map(|line| Ok(serde_json::from_slice(line)?))
        .collect()
}
async fn action(phone: &Phone, value: Value) -> Result<Value> {
    timeout(
        Duration::from_secs(20),
        phone.execute(serde_json::from_value::<Action>(value)?),
    )
    .await?
}
fn snapshot(phone: &Phone, session: &str) -> Result<SessionSnapshot> {
    phone
        .view()?
        .sessions
        .into_iter()
        .find(|s| s.session_id == session)
        .context("session snapshot")
}
async fn refresh(phone: &Phone, session: &str) -> Result<SessionSnapshot> {
    action(phone, json!({"type":"session","sessionId":session})).await?;
    snapshot(phone, session)
}
async fn submit(phone: &Phone, value: Value) -> Result<String> {
    let before = phone.view()?;
    let old: HashSet<_> = before
        .receipts
        .into_iter()
        .map(|r| r.command_id)
        .chain(before.pending_commands)
        .collect();
    action(phone, value).await?;
    let after = phone.view()?;
    after
        .pending_commands
        .into_iter()
        .chain(after.receipts.into_iter().map(|r| r.command_id))
        .find(|id| !old.contains(id))
        .context("new command ID")
}
async fn receipt(phone: &Phone, id: &str) -> Result<CommandReceipt> {
    action(phone, json!({"type":"status","commandId":id})).await?;
    phone
        .view()?
        .receipts
        .into_iter()
        .find(|r| r.command_id == id)
        .context("command receipt")
}
async fn terminal(phone: &Phone, id: &str, seconds: u64) -> Result<CommandReceipt> {
    let started = Instant::now();
    loop {
        let r = receipt(phone, id).await?;
        if r.status >= 5 {
            return Ok(r);
        }
        ensure!(started.elapsed().as_secs() < seconds, "terminal deadline");
        sleep(Duration::from_millis(50)).await;
    }
}
async fn lease(phone: &Phone, session: &str) -> Result<()> {
    let s = refresh(phone, session).await?;
    let kind = if phone.view()?.leased_sessions.iter().any(|id| id == session) {
        "renewSession"
    } else {
        "acquireSession"
    };
    let reply:desktop_link_protocol::BridgeMessage=serde_json::from_value(action(phone,json!({"type":kind,"sessionId":session,"sessionRevision":s.session_revision.to_string()})).await?)?;
    ensure!(
        matches!(
            reply.message,
            Some(
                desktop_link_protocol::bridge_message::Message::LeaseResponse(
                    desktop_link_protocol::ControlLeaseResponse {
                        result: Some(
                            desktop_link_protocol::control_lease_response::Result::Granted(_)
                        ),
                        ..
                    }
                )
            )
        ),
        "session lease was not granted or renewed"
    );
    Ok(())
}
async fn verify_engineering(
    phone: &Phone,
    session: &str,
    project: &Path,
    output: &Path,
) -> Result<Value> {
    lease(phone, session).await?;
    let check = check::engineering(project, output);
    tokio::pin!(check);
    loop {
        tokio::select! {
            result=&mut check=>return result,
            _=sleep(Duration::from_secs(6))=>lease(phone,session).await?,
        }
    }
}
async fn send(phone: &Phone, session: &str, text: &str) -> Result<String> {
    let s = refresh(phone, session).await?;
    let revision = s
        .model_configuration
        .context("confirmed model")?
        .model_revision;
    submit(phone,json!({"type":"send","sessionId":session,"sessionRevision":s.session_revision.to_string(),"modelRevision":revision.to_string(),"text":text})).await
}
async fn stop(phone: &Phone, session: &str, turn: &str) -> Result<String> {
    let s = refresh(phone, session).await?;
    submit(phone,json!({"type":"stop","sessionId":session,"sessionRevision":s.session_revision.to_string(),"turnId":turn})).await
}
fn native_turn_observation(output: &Path, command: &str) -> Result<Option<AdapterReply>> {
    Ok(rows(&output.join("adapter-ipc.jsonl"))?
        .into_iter()
        .rev()
        .find_map(|row| {
            let envelope: desktop_link_protocol::AdapterEnvelope =
                serde_json::from_value(row["envelope"].clone()).ok()?;
            match envelope.body? {
                desktop_link_protocol::adapter_envelope::Body::Reply(r)
                    if r.command_id == command && r.upstream_turn_id.is_some() =>
                {
                    Some(r)
                }
                _ => None,
            }
        }))
}
fn native_turn(output: &Path, command: &str) -> Result<AdapterReply> {
    native_turn_observation(output, command)?.context("native turn refs missing")
}
fn native_refs_persisted(service: &Arc<Service>, ipc: &AdapterReply) -> Result<bool> {
    let authority = service.authority.lock().unwrap();
    let peer = authority
        .local_peers()?
        .into_iter()
        .next()
        .context("paired peer")?;
    let Some(saved) = authority.store.native_refs(
        &peer.device,
        &peer.epoch,
        &ipc.command_id,
        &ipc.dispatch_attempt_id,
    )?
    else {
        return Ok(false);
    };
    ensure!(
        saved.command_id == ipc.command_id
            && saved.session_id == ipc.session_id
            && saved.dispatch_attempt_id == ipc.dispatch_attempt_id
            && saved.runtime_epoch == ipc.runtime_epoch
            && saved.upstream_session_id == ipc.upstream_session_id
            && saved.upstream_turn_id == ipc.upstream_turn_id,
        "persisted native ownership differs from IPC"
    );
    Ok(true)
}
fn command_evidence(service: &Arc<Service>, output: &Path, id: &str) -> Result<Value> {
    let a = service.authority.lock().unwrap();
    let peer = a.local_peers()?.into_iter().next().context("paired peer")?;
    let command = a.store.command(&peer.device, &peer.epoch, id)?;
    let receipt = a
        .store
        .receipt(&peer.device, &peer.epoch, id)?
        .context("persisted receipt")?;
    ensure!(
        command.command_id == receipt.command_id
            && command.command_digest == receipt.command_digest
            && command.client_device_id == receipt.client_device_id
            && command.pairing_epoch == receipt.pairing_epoch,
        "persisted command/receipt binding"
    );
    let ipc_refs = native_turn(output, id).ok();
    let refs = ipc_refs
        .as_ref()
        .map(|r| {
            a.store
                .native_refs(&peer.device, &peer.epoch, id, &r.dispatch_attempt_id)
        })
        .transpose()?
        .flatten();
    if let Some(ipc) = &ipc_refs {
        let saved = refs.as_ref().context("persisted native refs missing")?;
        ensure!(
            saved.command_id == command.command_id
                && saved.session_id == ipc.session_id
                && saved.dispatch_attempt_id == ipc.dispatch_attempt_id
                && saved.runtime_epoch == ipc.runtime_epoch
                && saved.upstream_session_id == ipc.upstream_session_id
                && saved.upstream_turn_id == ipc.upstream_turn_id,
            "persisted native ownership differs from IPC"
        );
    }
    Ok(json!({"command":command,"receipt":receipt,"nativeRefs":refs,"ipcNativeRefs":ipc_refs}))
}

#[derive(Default)]
struct ApprovalReview {
    seen: HashSet<String>,
    commands: Vec<String>,
}
impl ApprovalReview {
    async fn update(
        &mut self,
        phone: &Phone,
        session: &str,
        snapshot: &SessionSnapshot,
        output: &Path,
    ) -> Result<()> {
        for pending in &snapshot.pending_controls {
            let Some(pending_control::Control::Approval(approval)) = &pending.control else {
                continue;
            };
            if self.seen.insert(approval.approval_id.clone()) {
                save(output, &format!("{}.json", approval.approval_id), approval)?;
                println!("Review required: {}.json; atomic decision file {}-decision.json (1 once, 2 deny)",approval.approval_id,approval.approval_id);
            }
            let decision = output.join(format!("{}-decision.json", approval.approval_id));
            let submitted = output.join(format!("{}-submitted.json", approval.approval_id));
            ensure!(
                submitted.exists()
                    || approval.display_expires_at_unix_ms > desktop_link_core::unix_ms(),
                "approval presentation expired: {}",
                approval.approval_id
            );
            if decision.is_file() && !submitted.exists() {
                let bytes = std::fs::read(&decision)?;
                let value: Value = match serde_json::from_slice(&bytes) {
                    Ok(value) => value,
                    Err(error) if error.is_eof() => continue,
                    Err(error) => return Err(error.into()),
                };
                let choice = value["decision"]
                    .as_i64()
                    .context("reviewed one-time decision")?;
                ensure!(
                    matches!(choice, 1 | 2),
                    "only explicit one-time approval decisions"
                );
                let now = refresh(phone, session).await?;
                ensure!(
                    now.pending_controls.iter().any(|pending| {
                        matches!(&pending.control,Some(pending_control::Control::Approval(current))
                            if current == approval
                                && current.display_expires_at_unix_ms > desktop_link_core::unix_ms())
                    }),
                    "reviewed approval is no longer current: {}",
                    approval.approval_id
                );
                let id=submit(phone,json!({"type":"approve","sessionId":session,"sessionRevision":now.session_revision.to_string(),"approvalId":approval.approval_id,"decision":choice})).await?;
                save(
                    output,
                    &format!("{}-submitted.json", approval.approval_id),
                    &json!({"commandId":id,"decision":choice,"automaticApproval":false}),
                )?;
                self.commands.push(id);
            }
        }
        Ok(())
    }

    async fn verify_applied(&self, phone: &Phone, output: &Path) -> Result<()> {
        for approval in &self.commands {
            let applied = terminal(phone, approval, 15).await?;
            save(output, &format!("{approval}-receipt.json"), &applied)?;
            ensure!(applied.status == 5, "reviewed approval not applied");
        }
        Ok(())
    }
}

async fn engineering(
    phone: &Phone,
    session: &str,
    command: &str,
    project: &Path,
    output: &Path,
    near_completion: Option<&AdapterReply>,
) -> Result<(CommandReceipt, Option<Value>)> {
    let started = Instant::now();
    let mut renewed = Instant::now();
    let mut review = ApprovalReview::default();
    let mut observer_attempted = false;
    loop {
        let r = receipt(phone, command).await?;
        if r.status >= 5 {
            review.verify_applied(phone, output).await?;
            return Ok((r, None));
        }
        let s = refresh(phone, session).await?;
        if renewed.elapsed().as_secs() >= 6 {
            lease(phone, session).await?;
            renewed = Instant::now();
        }
        let now = desktop_link_core::unix_ms();
        let pending_approvals: Vec<_> = s
            .pending_controls
            .iter()
            .filter_map(|pending| match &pending.control {
                Some(pending_control::Control::Approval(approval)) => Some(json!({
                    "approvalId":approval.approval_id,
                    "displayExpiresAtUnixMs":approval.display_expires_at_unix_ms,
                    "remainingMilliseconds":approval.display_expires_at_unix_ms.saturating_sub(now),
                    "decisionSubmitted":output.join(format!("{}-submitted.json",approval.approval_id)).exists()
                })),
                _ => None,
            })
            .collect();
        save(
            output,
            "engineering-progress.json",
            &json!({"commandId":command,"wallSeconds":started.elapsed().as_secs(),"limitSeconds":ENGINEERING_LIMIT_SECONDS,"remainingSeconds":ENGINEERING_LIMIT_SECONDS.saturating_sub(started.elapsed().as_secs()),"pendingApprovals":pending_approvals.len(),"approvals":pending_approvals,"reviewRequestsObserved":review.seen.len(),"reviewDecisionsSubmitted":review.commands.len()}),
        )?;
        review.update(phone, session, &s, output).await?;
        if let Some(refs) = near_completion {
            if !observer_attempted && s.pending_controls.is_empty() {
                let trace = rows(&output.join("native.jsonl"))?;
                if let Some(trigger) = check::near_completion_trigger(&trace, refs) {
                    let observation = json!({"trigger":trigger,"phoneReceipt":r,
                        "snapshot":s,"nativeRecords":trace.len(),
                        "stopNotYetSubmitted":true});
                    save(output, "near-completion-trigger.json", &observation)?;
                    observer_attempted = true;
                    let verified = check::second_observer(project, output).await?;
                    let current = receipt(phone, command).await?;
                    let current_trace = rows(&output.join("native.jsonl"))?;
                    let current_trigger = check::near_completion_trigger(&current_trace, refs);
                    let still_current =
                        current.status < 5 && current_trigger.as_ref() == Some(&trigger);
                    let recheck = json!({"observer":verified,"phoneReceipt":current,
                        "nativeRecords":current_trace.len(),"currentTrigger":current_trigger,
                        "candidateStillCurrent":still_current,"stopNotYetSubmitted":true});
                    save(output, "near-completion-recheck.json", &recheck)?;
                    if still_current {
                        return Ok((current, Some(recheck)));
                    }
                    // A real completion or further work invalidates the timing
                    // candidate. Observe the rest of the engineering normally;
                    // do not reuse the old tests or rerun this observer.
                }
            }
        }
        ensure!(
            started.elapsed().as_secs() < ENGINEERING_LIMIT_SECONDS,
            "engineering/review deadline ({ENGINEERING_LIMIT_SECONDS} seconds); pending controls: {}",
            s.pending_controls.len()
        );
        sleep(Duration::from_millis(200)).await;
    }
}
fn trace_counts(output: &Path) -> Result<(usize, usize, usize)> {
    let trace = rows(&output.join("native.jsonl"))?;
    let count = |method: &str| {
        trace
            .iter()
            .filter(|row| row["direction"] == "to_upstream" && row["message"]["method"] == method)
            .count()
    };
    Ok((
        count("turn/start"),
        count("turn/interrupt"),
        trace
            .iter()
            .filter(|row| row["direction"] == "to_upstream")
            .count(),
    ))
}
fn terminal_event(output: &Path, refs: &AdapterReply) -> Result<Value> {
    rows(&output.join("native.jsonl"))?
        .into_iter()
        .rev()
        .find(|row| {
            row["direction"] == "from_upstream"
                && row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["threadId"] == refs.upstream_session_id
                && row["message"]["params"]["turn"]["id"]
                    == refs.upstream_turn_id.as_deref().unwrap_or("")
        })
        .context("matching raw native terminal missing")
}
async fn matrix(
    phone: &Phone,
    service: &Arc<Service>,
    output: &Path,
    phone_record: &[u8],
) -> Result<Value> {
    let project = &service.config.projects[0].directory;
    let offer = service
        .offers
        .lock()
        .unwrap()
        .create(&format!("ws://{}", service_endpoint(output)?))?;
    let sas = phone.scan_pairing(&serde_json::to_string(&offer)?).await?;
    service
        .offers
        .lock()
        .unwrap()
        .confirm(&offer.offer_id, &sas)?;
    action(phone, json!({"type":"confirmPairing","sas":sas})).await?;
    ensure!(
        phone
            .view()?
            .bootstrap
            .context("bootstrap")?
            .agent_catalog
            .context("catalog")?
            .entries
            .is_empty(),
        "pairing granted implicit project access"
    );
    let peer = admin::execute(service, admin::LocalAction::Status)?["devices"][0].clone();
    admin::execute(
        service,
        serde_json::from_value(
            json!({"type":"setGrants","clientDeviceId":peer["clientDeviceId"],"pairingEpoch":peer["pairingEpoch"],"grants":[{"projectIndex":0,"profileIndex":0,"permissions":[1,2,3,4,5,6,7]}]}),
        )?,
    )?;
    let device = phone.view()?.devices[0].device_id.clone();
    action(phone, json!({"type":"connect","deviceId":device})).await?;
    action(phone, json!({"type":"acquireCreate","catalogIndex":0})).await?;
    save(
        output,
        "create-attempt.json",
        &json!({"maximumSessions":1,"automaticRetry":false}),
    )?;
    let create = submit(phone, json!({"type":"create","catalogIndex":0})).await?;
    save(
        output,
        "create-command-id.json",
        &json!({"commandId":create}),
    )?;
    let created = terminal(phone, &create, 45).await?;
    save(output, "create-receipt.json", &created)?;
    ensure!(created.status == 5, "real session creation failed");
    let session = created.session_id.context("created session")?;
    save(
        output,
        "session.json",
        &json!({"sessionId":session,"realSessionsCreated":1,"maximumSessions":1,"runnerPid":std::process::id()}),
    )?;
    lease(phone, &session).await?;
    let first = send(
        phone,
        &session,
        &std::fs::read_to_string(project.join("TASK.txt"))?,
    )
    .await?;
    save(output, "first-command-id.json", &json!({"commandId":first}))?;
    let completed = engineering(phone, &session, &first, project, output, None)
        .await?
        .0;
    save(output, "first-receipt.json", &completed)?;
    ensure!(
        completed.status == 5,
        "first engineering task did not complete"
    );
    let first_refs = native_turn(output, &first)?;
    let first_terminal = terminal_event(output, &first_refs)?;
    ensure!(
        first_terminal["message"]["params"]["turn"]["status"] == "completed",
        "first native turn not completed"
    );
    save(
        output,
        "first-evidence.json",
        &command_evidence(service, output, &first)?,
    )?;
    save(output, "first-native-terminal.json", &first_terminal)?;
    let verified = verify_engineering(phone, &session, project, output).await?;
    let idle = refresh(phone, &session).await?;
    save(output, "first-completed-snapshot.json", &idle)?;
    let old_turn = idle.active_turn_id.context("completed bridge turn")?;
    let before = trace_counts(output)?;
    let natural = stop(phone, &session, &old_turn).await?;
    let natural_receipt = terminal(phone, &natural, 15).await?;
    save(
        output,
        "natural-stop-evidence.json",
        &command_evidence(service, output, &natural)?,
    )?;
    ensure!(
        natural_receipt.status == 5 && natural_receipt.interrupt_outcome == 3,
        "natural stop not ALREADY_TERMINAL"
    );
    ensure!(
        trace_counts(output)? == before,
        "natural stop dispatched a native write"
    );
    lease(phone, &session).await?;
    let second = send(
        phone,
        &session,
        &std::fs::read_to_string(project.join("SECOND_TASK.txt"))?,
    )
    .await?;
    save(
        output,
        "second-command-id.json",
        &json!({"commandId":second}),
    )?;
    let wait = Instant::now();
    let (active, second_refs) = loop {
        let s = refresh(phone, &session).await?;
        let refs = native_turn_observation(output, &second)?;
        if s.state == desktop_link_protocol::session_snapshot::State::Running as i32
            && s.active_turn_id.as_ref() != Some(&old_turn)
        {
            if let Some(refs) = refs {
                // The adapter trace is flushed before Bridge receives the reply.
                // Running plus IPC alone does not establish durable ownership.
                if native_refs_persisted(service, &refs)? {
                    break (s, refs);
                }
            }
        }
        let r = receipt(phone, &second).await?;
        ensure!(
            r.status < 5,
            "second task completed before an active window was observed"
        );
        ensure!(
            wait.elapsed().as_secs() < 30,
            "active second turn not observed"
        );
        sleep(Duration::from_millis(25)).await;
    };
    let second_turn = active
        .active_turn_id
        .clone()
        .context("second bridge turn")?;
    ensure!(
        second_refs.upstream_session_id == first_refs.upstream_session_id
            && second_refs.upstream_turn_id != first_refs.upstream_turn_id
            && second_refs.runtime_epoch == first_refs.runtime_epoch,
        "new turn ownership changed"
    );
    save(output, "before-old-stop-snapshot.json", &active)?;
    save(
        output,
        "second-evidence-before-stop.json",
        &command_evidence(service, output, &second)?,
    )?;
    let before_old = trace_counts(output)?;
    let old_stop_snapshot = refresh(phone, &session).await?;
    let old_commands: HashSet<_> = phone.view()?.pending_commands.into_iter().collect();
    let old_errors: HashSet<_> = phone
        .view()?
        .updates
        .into_iter()
        .filter_map(|message| match message.message {
            Some(desktop_link_protocol::bridge_message::Message::Error(error)) => {
                Some(error.request_nonce)
            }
            _ => None,
        })
        .collect();
    let rejected = submit(phone,json!({"type":"stop","sessionId":session,"sessionRevision":old_stop_snapshot.session_revision.to_string(),"turnId":old_turn})).await;
    ensure!(rejected.is_err(), "old turn stop was accepted");
    let wire_error = phone
        .view()?
        .updates
        .into_iter()
        .rev()
        .find_map(|message| match message.message {
            Some(desktop_link_protocol::bridge_message::Message::Error(error))
                if !old_errors.contains(&error.request_nonce) =>
            {
                Some(error)
            }
            _ => None,
        })
        .context("old stop had no new Bridge rejection response")?;
    ensure!(
        wire_error.code
            == desktop_link_protocol::bridge_error::Code::BridgeErrorNotAuthorized as i32,
        "unexpected old stop wire rejection"
    );
    let phone_store = desktop_link_core::store::Store::open(
        &output.join("phone-state"),
        &phone_record[64..96],
        &phone_record[96..],
    )?;
    let rejected_command=phone_store.outbox()?.into_iter().find_map(|(command,_)|(!old_commands.contains(&command.command_id) && matches!(&command.body,Some(desktop_link_protocol::remote_command::Body::InterruptTurn(value)) if value.payload.as_ref().is_some_and(|payload|payload.turn_id==old_turn))).then_some(command)).context("actual rejected old stop command missing from outbox")?;
    drop(phone_store);
    // The wire hides server error details. This later read-only check describes
    // the fence at audit time; intervening control events may change revision.
    // It cannot establish the original rejection's private reason.
    let admission_audit = {
        let mut authority = service.authority.lock().unwrap();
        let peer = authority
            .local_peers()?
            .into_iter()
            .next()
            .context("paired peer")?;
        let audit_snapshot = authority.store.snapshot(&session)?;
        ensure!(
            audit_snapshot.active_turn_id == Some(second_turn.clone()),
            "new turn changed before rejection audit"
        );
        let Some(desktop_link_protocol::remote_command::Body::InterruptTurn(interrupt)) =
            rejected_command.body.as_ref()
        else {
            anyhow::bail!("captured old command is not an interrupt")
        };
        let target = interrupt.target.as_ref().context("old stop target")?;
        ensure!(
            interrupt
                .payload
                .as_ref()
                .context("old stop payload")?
                .turn_id
                == old_turn
                && old_turn != second_turn,
            "captured old stop is not fenced by the active turn"
        );
        ensure!(
            authority
                .store
                .receipt(&peer.device, &peer.epoch, &rejected_command.command_id)?
                .is_none(),
            "old stop unexpectedly admitted"
        );
        let revision = authority.store.revision()?;
        let request = desktop_link_protocol::SubmitRemoteCommand {
            command: Some(rejected_command.clone()),
            lease_proof: None,
            request_nonce: wire_error.request_nonce.clone(),
        };
        let error = authority
            .admit(&peer, &request, desktop_link_core::unix_ms())
            .err()
            .context("old stop local admission unexpectedly accepted")?;
        let reason = error.to_string();
        ensure!(
            reason == "stop turn mismatch"
                || (reason == "stale session target"
                    && target.expected_session_revision != audit_snapshot.session_revision),
            "unexpected old stop fence at audit time: {error:#}"
        );
        ensure!(
            authority.store.revision()? == revision
                && authority
                    .store
                    .receipt(&peer.device, &peer.epoch, &rejected_command.command_id)?
                    .is_none(),
            "rejection audit modified durable admission state"
        );
        json!({"errorAtAudit":reason,"expectedSessionRevision":target.expected_session_revision,
            "sessionRevisionAtAudit":audit_snapshot.session_revision,
            "activeTurnAtAudit":audit_snapshot.active_turn_id,
            "originalBridgeRejectionReasonReported":false})
    };
    save(
        output,
        "old-stop-rejection.json",
        &json!({"command":rejected_command,"wireError":wire_error,"admissionAudit":admission_audit,"independentAdmissionRevalidation":true,"durableAdmission":false,"note":"The actual old-turn command was rejected without durable admission. Revalidation records the current turn/revision fence; the original Bridge rejection reason is not exposed. Native write counts are recorded and checked separately in old-stop-result.json."}),
    )?;
    let after_old = refresh(phone, &session).await?;
    let refs_after_old = native_turn(output, &second)?;
    save(
        output,
        "old-stop-result.json",
        &json!({"error":rejected.unwrap_err().to_string(),"oldTurn":old_turn,"expectedActiveTurn":second_turn,"snapshot":after_old,"nativeCountsBefore":before_old,"nativeCountsAfter":trace_counts(output)?}),
    )?;
    ensure!(
        after_old.state == desktop_link_protocol::session_snapshot::State::Running as i32
            && after_old.active_turn_id == Some(second_turn.clone())
            && trace_counts(output)? == before_old,
        "old stop did not preserve the active new turn"
    );
    ensure!(
        refs_after_old.upstream_session_id == second_refs.upstream_session_id
            && refs_after_old.upstream_turn_id == second_refs.upstream_turn_id
            && refs_after_old.runtime_epoch == second_refs.runtime_epoch
            && refs_after_old.dispatch_attempt_id == second_refs.dispatch_attempt_id,
        "old stop changed native turn ownership"
    );
    let trigger_mode =
        std::env::var("ISLEMIND_CONFORMANCE_STOP_TRIGGER").unwrap_or_else(|_| "active".into());
    ensure!(
        matches!(trigger_mode.as_str(), "active" | "near-completion"),
        "unsupported conformance stop trigger"
    );
    let near_completion = if trigger_mode == "near-completion" {
        let (receipt, trigger) = engineering(
            phone,
            &session,
            &second,
            project,
            output,
            Some(&second_refs),
        )
        .await?;
        save(
            output,
            "second-engineering-at-stop.json",
            &json!({"receipt":receipt,
            "trigger":trigger,"mode":trigger_mode,
            "note":"A completed turn before the trigger remains a local terminal stop, not a completion/ACK race."}),
        )?;
        trigger
    } else {
        None
    };
    let interrupt = stop(phone, &session, &second_turn).await?;
    let (requested, checkpoint, final_receipt) = timeout(Duration::from_secs(30), async {
        let mut observations = Vec::new();
        let (requested, checkpoint) = loop {
            let observed = receipt(phone, &interrupt).await?;
            // Capture immediately after the read, before evidence-file writes.
            // DISPATCHING is an early sample, not a reason to stop observing.
            let checkpoint = rows(&output.join("native.jsonl"))?;
            observations.push(json!({"receipt":observed,"nativeRecords":checkpoint.len(),
                "nativeCheckpoint":checkpoint}));
            save(output, "stop-receipt-observations.json", &observations)?;
            if observed.interrupt_outcome == 1 || observed.status >= 5 {
                break (observed, checkpoint);
            }
        };
        save(output, "stop-initial-receipt.json", &requested)?;
        save(output, "stop-initial-native.json", &checkpoint)?;
        let final_receipt = if requested.status >= 5 {
            requested.clone()
        } else {
            terminal(phone, &interrupt, 30).await?
        };
        Ok::<_, anyhow::Error>((requested, checkpoint, final_receipt))
    })
    .await
    .context("stop observation deadline (30 seconds)")??;
    let second_terminal = terminal_event(output, &second_refs)?;
    let status = second_terminal["message"]["params"]["turn"]["status"]
        .as_str()
        .context("native terminal status")?;
    ensure!(
        final_receipt.status == 5
            && ((status == "interrupted" && final_receipt.interrupt_outcome == 2)
                || (matches!(status, "completed" | "failed")
                    && final_receipt.interrupt_outcome == 3)),
        "stop receipt conflicts with native terminal"
    );
    save(
        output,
        "stop-evidence-before-reconnect.json",
        &command_evidence(service, output, &interrupt)?,
    )?;
    let before_reconnect = trace_counts(output)?;
    let evidence_before = command_evidence(service, output, &interrupt)?;
    action(phone, json!({"type":"disconnect"})).await?;
    action(phone, json!({"type":"connect","deviceId":device})).await?;
    let recovered = receipt(phone, &interrupt).await?;
    let evidence_after = command_evidence(service, output, &interrupt)?;
    save(
        output,
        "stop-evidence-after-reconnect.json",
        &evidence_after,
    )?;
    ensure!(
        recovered == final_receipt
            && evidence_before == evidence_after
            && trace_counts(output)? == before_reconnect,
        "reconnect changed stop binding/result or repeated native writes"
    );
    save(
        output,
        "reconnect.json",
        &json!({"newNoiseHandshake":true,"commandId":interrupt,"writeResubmitted":false,"nativeCountsBefore":before_reconnect,"nativeCountsAfter":trace_counts(output)?}),
    )?;
    save(
        output,
        "second-evidence-final.json",
        &command_evidence(service, output, &second)?,
    )?;
    save(output, "second-native-terminal.json", &second_terminal)?;
    let phone_samples: Vec<Value> = serde_json::from_slice(&std::fs::read(
        output.join("stop-receipt-observations.json"),
    )?)?;
    let observations = if let Some(binding) = native_turn_observation(output, &interrupt)? {
        // The event is observed after it is forwarded; give its evidence writer
        // a bounded chance to finish after the Phone sees the final receipt.
        let event_samples = timeout(Duration::from_secs(2), async {
            loop {
                let events = rows(&output.join("stop-ipc-observations.jsonl"))?;
                if events.iter().any(|event| {
                    event["reply"]["commandId"] == interrupt
                        && event["reply"]["interruptOutcome"]
                            .as_i64()
                            .is_some_and(|v| v >= 2)
                }) {
                    return Ok::<_, anyhow::Error>(events);
                }
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .context("stop IPC observation flush deadline")??;
        let evidence = command_evidence(service, output, &interrupt)?;
        let stop_receipt: CommandReceipt = serde_json::from_value(evidence["receipt"].clone())?;
        check::stop_observations(
            &rows(&output.join("native.jsonl"))?,
            &phone_samples,
            &rows(&output.join("adapter-ipc.jsonl"))?,
            &event_samples,
            &binding,
            &stop_receipt.command_digest,
        )?
    } else {
        json!({"nativeInterruptDispatched":false,"phone":phone_samples,
            "adapterEvents":[],"reason":"Stop completed locally without an Adapter event; no REQUESTED event is inferred."})
    };
    save(output, "stop-observations-verified.json", &observations)?;
    let windows = check::windows(
        &rows(&output.join("native.jsonl"))?,
        &checkpoint,
        &second_refs,
        &requested,
    )?;
    let contract_windows = contract::windows(&windows, &observations)?;
    save(
        output,
        "sampling-limitations.json",
        &json!({
            "requestWrittenBeforeAckCheckpointSamplingSupported":false,
            "reason":"The collector queries the initial receipt after stop submission. REQUESTED is applied after the ACK has already been flushed to the native trace, so this collector cannot establish a REQUESTED checkpoint before ACK.",
            "unobservedWindowsRemainUnverified":true
        }),
    )?;
    Ok(
        json!({"schema":"islemind.stop-matrix.real-conformance.v1","source":"real-codex-native-core-noise-bridge-adapter","sessionId":session,"realSessionsCreated":1,"maximumSessions":1,"firstEngineering":verified,"secondEngineeringVerified":false,"stopTriggerMode":trigger_mode,"nearCompletionTriggerObserved":near_completion.is_some(),"stopObservations":observations,"naturalBeforeStop":"ALREADY_TERMINAL","oldTurnRejected":true,"newTurnUnaffectedByOldStop":true,"activeStopVerdict":if status=="interrupted" {"STOPPED"} else {"ALREADY_TERMINAL"},"windows":windows,"contractWindows":contract_windows,"reconnectVerified":true,"acceptedL2AndM1":false,"compatibilityPassed":0,"corePassed":0}),
    )
}
fn service_endpoint(output: &Path) -> Result<String> {
    Ok(
        serde_json::from_slice::<Value>(&std::fs::read(output.join("endpoint.json"))?)?["address"]
            .as_str()
            .context("listener address")?
            .into(),
    )
}

fn verify_profile(config: &Config, require_questions: bool) -> Result<()> {
    let key = hex::decode(&config.trusted_profile_key)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("profile verification key length"))?;
    let signed: SignedProfile =
        serde_json::from_slice(&std::fs::read(&config.profiles[0].signed_profile)?)?;
    let profile = signed.verify(&key, false)?;
    profile.validate_conformance()?;
    ensure!(
        profile
            .allowed_environment
            .iter()
            .any(|name| name == "CODEX_HOME"),
        "signed profile must forward CODEX_HOME"
    );
    ensure!(
        !require_questions || profile.experimental_questions(),
        "explicit experimental question profile required"
    );
    Ok(())
}

async fn run(args: Vec<String>) -> Result<()> {
    let question_mode = args.get(5).map(String::as_str);
    let reviewed_patch = question_mode == Some("--question-patch");
    ensure!(
        matches!(args.len(), 5 | 6)
            && args[2] == "--conformance-test"
            && args[3] == "--codex-home"
            && question_mode.is_none_or(|mode| matches!(mode, "--question-engineering" | "--question-patch")),
        "usage: codex_stop_real_conformance CONFIG NEW_OUTPUT --conformance-test --codex-home AUTHORIZED_DIRECTORY [--question-engineering|--question-patch]"
    );
    let mut config: Config = serde_json::from_slice(&std::fs::read(&args[0])?)?;
    ensure!(
        config.conformance_test
            && !config.offline_test
            && config.projects.len() == 1
            && config.profiles.len() == 1,
        "single fixed real conformance project/profile required"
    );
    let project = std::fs::canonicalize(&config.projects[0].directory)?;
    let cwd = std::fs::canonicalize(std::env::current_dir()?)?;
    ensure!(
        !project.starts_with(&cwd) && !cwd.starts_with(&project),
        "isolated project outside IsleMind required"
    );
    let configured_home = std::env::var_os("CODEX_HOME");
    desktop_link_bridge::conformance_home::check(
        Path::new(&args[4]),
        configured_home.as_deref(),
        &[&project, &cwd],
    )?;
    verify_profile(&config, question_mode.is_some())?;
    let task_files: &[&str] = if question_mode.is_some() {
        &["intervals.py", "test_intervals.py"]
    } else {
        &[
            "TASK.txt",
            "SECOND_TASK.txt",
            "origin_key.py",
            "test_origin_key.py",
        ]
    };
    for name in task_files {
        ensure!(
            project.join(name).is_file(),
            "missing isolated project file {name}"
        );
    }
    let output = PathBuf::from(&args[1]);
    ensure!(
        output.is_absolute() && !output.exists(),
        "new absolute evidence directory required"
    );
    std::fs::create_dir_all(&output)?;
    // A dedicated copy supplies its own trace directory to the adapter child;
    // the signed upstream Codex profile and its environment remain unchanged.
    let child_path = output.join(if cfg!(windows) {
        "codex-stop-adapter.exe"
    } else {
        "codex-stop-adapter"
    });
    std::fs::copy(std::env::current_exe()?, &child_path)?;
    config.adapter_executable = child_path;
    let keys = HostKeys::load_or_create(&output.join("bridge-state"))?;
    let authority = Authority::new(
        keys.open_store(&output.join("bridge-state"))?,
        new_id(),
        new_id(),
    )?;
    #[cfg(windows)]
    let service = Service::new_with_startup_evidence(authority, config, &output)?;
    #[cfg(not(windows))]
    let service = Service::new(authority, config)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    save(
        &output,
        "endpoint.json",
        &json!({"address":listener.local_addr()?.to_string()}),
    )?;
    let serving = service.clone();
    let server =
        tokio::spawn(async move { serving.serve(listener, Arc::new(keys.identity)).await });
    let record = Phone::generate_record()?;
    let phone = Phone::open(&output.join("phone-state"), &record)?;
    let total_seconds = if reviewed_patch {
        240
    } else if question_mode.is_some() {
        540
    } else {
        TOTAL_LIMIT_SECONDS
    };
    save(
        &output,
        "limits.json",
        &json!({"totalSeconds":total_seconds,"mode":question_mode.unwrap_or("engineering-stop"),"adapterSeconds":ADAPTER_LIMIT_SECONDS,"maximumRealSessions":1,"automaticApproval":false,"rawTracePrivate":true}),
    )?;
    let collection = async {
        if question_mode.is_some() {
            question::run(&phone, &service, &project, &output, reviewed_patch).await
        } else {
            matrix(&phone, &service, &output, &record).await
        }
    };
    let result = match timeout(Duration::from_secs(total_seconds), collection).await {
        Ok(result) => result,
        Err(_) => Err(anyhow::anyhow!(
            "real conformance total deadline ({total_seconds} seconds)"
        )),
    };
    phone.disconnect();
    let _ = service.shutdown.send(true);
    let _ = timeout(Duration::from_secs(5), server).await;
    match result {
        Ok(summary) => {
            save(&output, "result.json", &summary)?;
            println!("Real conformance collection complete; inspect the scoped result; compatibility remains unaccepted");
            Ok(())
        }
        Err(error) => {
            save(
                &output,
                "result.json",
                &json!({"failure":format!("{error:#}"),"acceptedL2AndM1":false,"compatibilityPassed":0,"corePassed":0,"maximumSessions":1,"realSessionsCreated":if output.join("session.json").is_file() {Some(1)} else {None},"creationAttempted":output.join("create-attempt.json").is_file()}),
            )?;
            Err(error)
        }
    }
}
fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--audit-question") {
        ensure!(args.len() == 3, "--audit-question CAPTURE NEW_RESULT");
        return question::audit(Path::new(&args[1]), Path::new(&args[2]));
    }
    if args.first().is_some_and(|arg| arg == "--audit-existing") {
        ensure!(args.len() == 3, "--audit-existing CAPTURE NEW_RESULT");
        return contract::audit(Path::new(&args[1]), Path::new(&args[2]));
    }
    let child = args.len() == 3
        && args[2] == "--conformance-test"
        && std::env::current_exe()?
            .file_stem()
            .is_some_and(|name| name == "codex-stop-adapter");
    std::thread::Builder::new()
        .name("codex-stop-real-conformance".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_stack_size(4 * 1024 * 1024)
                .enable_all()
                .build()?
                .block_on(async move {
                    if child {
                        adapter::run(&args).await
                    } else {
                        run(args).await
                    }
                })
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("stop conformance runner panicked"))?
}
