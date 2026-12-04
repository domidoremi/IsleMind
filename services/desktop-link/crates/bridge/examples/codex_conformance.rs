//! Explicit real-runtime acceptance through Native Core, Noise, Bridge, and Adapter.
//! This runner records failures and never grants product compatibility.
use anyhow::{ensure, Context, Result};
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
use desktop_link_protocol::{
    bridge_message, resolve_unknown_response, session_snapshot, BridgeMessage, CommandReceipt,
    ModelConfigurationStatus, SessionSnapshot, UnknownResolutionReceipt,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};
use tokio::time::{sleep, Duration};

fn save(output: &Path, name: &str, value: &impl serde::Serialize) -> Result<()> {
    std::fs::write(output.join(name), serde_json::to_vec_pretty(value)?)?;
    Ok(())
}
async fn reviewed_json(path: &Path, seconds: u64) -> Result<Value> {
    let started = Instant::now();
    loop {
        match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(value) => return Ok(value),
                // File creation can be observed before the reviewer finishes writing.
                Err(error) if error.is_eof() => {}
                Err(error) => return Err(error.into()),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        ensure!(
            started.elapsed().as_secs() < seconds,
            "reviewed JSON deadline"
        );
        sleep(Duration::from_millis(100)).await;
    }
}
fn check_engineering(project: &Path, output: &Path, round: u8) -> Result<Value> {
    let python = PathBuf::from(
        std::env::var_os("ISLEMIND_CONFORMANCE_PYTHON")
            .context("set ISLEMIND_CONFORMANCE_PYTHON to the absolute Python executable")?,
    );
    ensure!(
        python.is_absolute() && python.is_file(),
        "absolute Python executable required"
    );
    let checked = std::process::Command::new(&python)
        .args(["-m", "unittest", "-v"])
        .current_dir(project)
        .output()?;
    let mut test_log = checked.stdout;
    test_log.extend_from_slice(&checked.stderr);
    std::fs::write(output.join(format!("round-{round}-tests.log")), &test_log)?;
    let oracle = std::process::Command::new(&python)
        .args([
            "-c",
            r#"
import itertools, json, pathlib, sys
namespace = {}
exec(compile(pathlib.Path('intervals.py').read_bytes(), 'intervals.py', 'exec'), namespace)
cases = 0
mismatches = []
for a, b, c, d in itertools.product(range(-4, 5), repeat=4):
    if sys.argv[1] == '1' and (a >= b or c >= d):
        continue
    cases += 1
    expected = a < b and c < d and max(a, c) < min(b, d)
    if bool(namespace['overlaps']((a,b), (c,d))) != expected:
        mismatches.append([a,b,c,d])
print(json.dumps({'cases': cases, 'mismatchCount': len(mismatches), 'mismatches': mismatches}))
"#,
            &round.to_string(),
        ])
        .current_dir(project)
        .output()?;
    ensure!(
        oracle.status.success(),
        "independent oracle execution failed"
    );
    let oracle_value: Value = serde_json::from_slice(&oracle.stdout)?;
    save(output, &format!("round-{round}-oracle.json"), &oracle_value)?;
    for name in ["intervals.py", "test_intervals.py"] {
        std::fs::copy(
            project.join(name),
            output.join(format!("round-{round}-{name}")),
        )?;
    }
    let summary = json!({"testExitCode":checked.status.code(),"oracleCases":oracle_value["cases"],"oracleMismatches":oracle_value["mismatchCount"]});
    save(output, &format!("round-{round}-engineering.json"), &summary)?;
    ensure!(
        checked.status.success() && oracle_value["mismatchCount"] == 0,
        "round {round} failed independent engineering acceptance; no later task dispatched"
    );
    Ok(summary)
}
async fn action(phone: &Phone, value: Value) -> Result<Value> {
    phone
        .execute(serde_json::from_value::<Action>(value)?)
        .await
}
fn snapshot(phone: &Phone, id: &str) -> Result<SessionSnapshot> {
    phone
        .view()?
        .sessions
        .into_iter()
        .find(|s| s.session_id == id)
        .context("session snapshot")
}
async fn submit(phone: &Phone, value: Value) -> Result<String> {
    let before = phone.view()?;
    let old: HashSet<_> = before
        .receipts
        .iter()
        .map(|r| r.command_id.clone())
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
async fn terminal(phone: &Phone, id: &str, seconds: u64) -> Result<CommandReceipt> {
    let start = Instant::now();
    loop {
        action(phone, json!({"type":"status","commandId":id})).await?;
        if let Some(receipt) = phone
            .view()?
            .receipts
            .into_iter()
            .find(|r| r.command_id == id && r.status >= 5)
        {
            return Ok(receipt);
        }
        ensure!(start.elapsed().as_secs() < seconds, "terminal deadline");
        sleep(Duration::from_millis(250)).await;
    }
}
async fn engineering_terminal(
    phone: &Phone,
    id: &str,
    session: &str,
    output: &Path,
) -> Result<CommandReceipt> {
    let start = Instant::now();
    let mut renewed = Instant::now();
    let mut requested = HashSet::new();
    let mut approvals: Vec<String> = Vec::new();
    let mut previous = Instant::now();
    let mut waiting_for_review = false;
    let mut review_time = Duration::ZERO;
    let mut reconnects = 0;
    loop {
        let now = Instant::now();
        if waiting_for_review {
            review_time += now.duration_since(previous);
        }
        previous = now;
        waiting_for_review = false;
        save(
            output,
            &format!("{id}-timing.json"),
            &json!({"wallSeconds":start.elapsed().as_secs_f64(),"approvalReviewSeconds":review_time.as_secs_f64(),"runnerActiveSeconds":start.elapsed().saturating_sub(review_time).as_secs_f64(),"runnerActiveLimitSeconds":360,"approvalReviewLimitSeconds":300,"performanceAcceptance":false}),
        )?;
        if let Err(error) = action(phone, json!({"type":"status","commandId":id})).await {
            // Reconnect only after connection loss. Never reissue the original write;
            // query the same durable command ID and digest after a new Noise handshake.
            sleep(Duration::from_millis(50)).await;
            if phone.view()?.connected {
                return Err(error);
            }
            ensure!(reconnects < 3, "conformance reconnect budget exhausted");
            reconnects += 1;
            let device = phone
                .view()?
                .devices
                .first()
                .context("paired device")?
                .device_id
                .clone();
            action(phone, json!({"type":"disconnect"})).await?;
            action(phone, json!({"type":"connect","deviceId":device})).await?;
            action(phone, json!({"type":"session","sessionId":session})).await?;
            lease(phone, session).await?;
            save(
                output,
                &format!("{id}-reconnect-{reconnects}.json"),
                &json!({"commandId":id,"writeResubmitted":false,"newNoiseHandshake":true,"wallSeconds":start.elapsed().as_secs_f64()}),
            )?;
            continue;
        }
        if let Some(receipt) = phone
            .view()?
            .receipts
            .into_iter()
            .find(|r| r.command_id == id && r.status >= 5)
        {
            for approval in &approvals {
                let applied = terminal(phone, approval, 10).await?;
                save(output, &format!("{approval}-receipt.json"), &applied)?;
                ensure!(
                    applied.status == 5,
                    "approval application was not confirmed"
                );
            }
            return Ok(receipt);
        }
        let s = snapshot(phone, session)?;
        if renewed.elapsed().as_secs() >= 6 {
            action(phone,json!({"type":"renewSession","sessionId":session,"sessionRevision":s.session_revision.to_string()})).await?;
            renewed = Instant::now();
        }
        for pending in &s.pending_controls {
            if let Some(desktop_link_protocol::pending_control::Control::Approval(approval)) =
                &pending.control
            {
                if requested.insert(approval.approval_id.clone()) {
                    save(output, &format!("{}.json", approval.approval_id), approval)?;
                    println!("Review required: {}.json; write {}-decision.json with decision 1 (once) or 2 (deny)", approval.approval_id, approval.approval_id);
                }
                let decision = output.join(format!("{}-decision.json", approval.approval_id));
                let submitted = output.join(format!("{}-submitted.json", approval.approval_id));
                if decision.is_file() && !submitted.exists() {
                    let value: Value = serde_json::from_slice(&std::fs::read(&decision)?)?;
                    let choice = value["decision"]
                        .as_i64()
                        .context("reviewed approval decision")?;
                    ensure!(matches!(choice, 1 | 2), "only one-time decisions allowed");
                    let current = snapshot(phone, session)?;
                    let command = submit(phone,json!({"type":"approve","sessionId":session,"sessionRevision":current.session_revision.to_string(),"approvalId":approval.approval_id,"decision":choice})).await?;
                    save(
                        output,
                        &format!("{}-submitted.json", approval.approval_id),
                        &json!({"commandId":command,"decision":choice}),
                    )?;
                    approvals.push(command);
                } else if !submitted.exists() {
                    waiting_for_review = true;
                }
            }
        }
        ensure!(
            start.elapsed().saturating_sub(review_time).as_secs() < 360,
            "engineering execution deadline (approval review excluded)"
        );
        ensure!(review_time.as_secs() < 300, "approval review deadline");
        sleep(Duration::from_millis(250)).await;
    }
}
async fn lease(phone: &Phone, id: &str) -> Result<()> {
    let start = Instant::now();
    loop {
        let s = snapshot(phone, id)?;
        if action(phone, json!({"type":"acquireSession","sessionId":id,"sessionRevision":s.session_revision.to_string()})).await.is_ok() { return Ok(()); }
        ensure!(start.elapsed().as_secs() < 24, "lease deadline");
        sleep(Duration::from_millis(500)).await;
    }
}
async fn send(phone: &Phone, id: &str, text: &str) -> Result<String> {
    let s = snapshot(phone, id)?;
    let revision = s.model_configuration.context("model")?.model_revision;
    submit(phone, json!({"type":"send","sessionId":id,"sessionRevision":s.session_revision.to_string(),"modelRevision":revision.to_string(),"text":text})).await
}

fn recorded_resolution(value: Value) -> Result<UnknownResolutionReceipt> {
    let message: BridgeMessage = serde_json::from_value(value)?;
    let Some(bridge_message::Message::ResolveUnknown(response)) = message.message else {
        anyhow::bail!("expected reconciliation response");
    };
    let Some(resolve_unknown_response::Result::Recorded(receipt)) = response.result else {
        anyhow::bail!("reconciliation was not recorded");
    };
    Ok(receipt)
}

async fn upstream_loss(phone: &Phone, id: &str, output: &Path) -> Result<()> {
    lease(phone, id).await?;
    let unknown = send(phone, id, "Review the interval implementation and build a rigorous boundary regression plan, then implement it. Use only the isolated project and preserve all safety controls.").await?;
    sleep(Duration::from_millis(800)).await;
    action(phone, json!({"type":"status","commandId":unknown})).await?;
    let barrier = phone
        .view()?
        .receipts
        .into_iter()
        .find(|r| r.command_id == unknown)
        .context("fault command receipt")?;
    let active = snapshot(phone, id)?;
    save(output, "before-fault-receipt.json", &barrier)?;
    save(output, "before-fault-snapshot.json", &active)?;
    ensure!(
        matches!(barrier.status, 2..=4) && active.active_turn_id.is_some(),
        "fault requires an active turn after dispatch barrier"
    );
    // A separate controller must verify the owner -> Adapter -> pinned Codex
    // process relationship before terminating this test's upstream child.
    save(
        output,
        "awaiting-fault.json",
        &json!({"ownerPid":std::process::id(),"sessionId":id,"commandId":unknown}),
    )?;
    println!("Awaiting scoped upstream-loss injection for barrier/unknown acceptance");
    let receipt = terminal(phone, &unknown, 45).await?;
    save(output, "unknown-receipt.json", &receipt)?;
    save(
        output,
        "unknowns.json",
        &action(
            phone,
            json!({"type":"unknowns","cursor":"","controlRevision":"0"}),
        )
        .await?,
    )?;
    save(output, "fenced-snapshot.json", &snapshot(phone, id)?)?;
    ensure!(
        receipt.status == 9
            && receipt.blocker_id.is_some()
            && receipt.command_id == barrier.command_id
            && receipt.command_digest == barrier.command_digest
            && receipt.target_digest == barrier.target_digest,
        "upstream loss did not produce an unknown blocker"
    );
    let blocker = receipt.blocker_id.as_ref().context("unknown blocker")?;
    save(
        output,
        "awaiting-reconciliation.json",
        &json!({
            "sessionId": id, "commandId": unknown, "blockerId": blocker,
            "decisionFile": "reconciliation-decision.json",
            "allowedResolutions": [1,2,3], "writeResubmitted": false
        }),
    )?;
    println!("Review unknown evidence, then write reconciliation-decision.json with resolution and reason");
    let decision = output.join("reconciliation-decision.json");
    let decision = reviewed_json(&decision, 180).await?;
    let choice = decision["resolution"]
        .as_i64()
        .context("reviewed reconciliation choice")?;
    ensure!(matches!(choice, 1..=3), "invalid reconciliation choice");
    ensure!(
        decision["reason"]
            .as_str()
            .is_some_and(|reason| !reason.trim().is_empty()),
        "audit reason required"
    );
    let resolution = recorded_resolution(
        action(
            phone,
            json!({"type":"resolveBlocker","blockerId":blocker,"resolution":choice}),
        )
        .await?,
    )?;
    save(output, "reconciliation-receipt.json", &resolution)?;
    ensure!(
        resolution.command_id == receipt.command_id
            && resolution.command_digest == receipt.command_digest
            && resolution.target_digest == receipt.target_digest
            && resolution.blocker_id == *blocker
            && i64::from(resolution.resolution) == choice,
        "reconciliation lost its original command binding"
    );
    let published = Instant::now();
    let reconciled = loop {
        let current = snapshot(phone, id)?;
        if current.unresolved_unknown_count == 0 {
            ensure!(
                current.state == session_snapshot::State::Closed as i32
                    && current
                        .model_configuration
                        .as_ref()
                        .is_some_and(|m| m.status == ModelConfigurationStatus::Unavailable as i32),
                "audit decision revived a dead upstream"
            );
            break current;
        }
        ensure!(
            published.elapsed().as_secs() < 3,
            "reconciliation snapshot was not published"
        );
        sleep(Duration::from_millis(10)).await;
    };
    save(output, "reconciled-snapshot.json", &reconciled)?;
    let page = action(
        phone,
        json!({"type":"unknowns","cursor":"","controlRevision":"0"}),
    )
    .await?;
    let message: BridgeMessage = serde_json::from_value(page.clone())?;
    ensure!(
        matches!(message.message, Some(bridge_message::Message::UnknownCommandsPage(page)) if page.blockers.is_empty()),
        "resolved blocker remains listed"
    );
    save(output, "unknowns-after-reconciliation.json", &page)?;
    // A new Noise connection clears the volatile blocker list. Retry only the
    // persisted audit request; never retry the original Agent write.
    let device = phone
        .view()?
        .devices
        .first()
        .context("paired device")?
        .device_id
        .clone();
    action(phone, json!({"type":"disconnect"})).await?;
    action(phone, json!({"type":"connect","deviceId":device})).await?;
    let repeated = recorded_resolution(
        action(
            phone,
            json!({"type":"resolveBlocker","blockerId":blocker,"resolution":choice}),
        )
        .await?,
    )?;
    save(output, "reconciliation-retry-receipt.json", &repeated)?;
    ensure!(
        repeated == resolution,
        "reconciliation retry was not idempotent"
    );
    let unchanged = terminal(phone, &unknown, 5).await?;
    save(
        output,
        "original-receipt-after-reconciliation.json",
        &unchanged,
    )?;
    ensure!(
        unchanged == receipt,
        "audit decision rewrote the execution receipt"
    );
    let before = phone.view()?;
    let blocked = send(
        phone,
        id,
        "This closed-session probe must be rejected before creating an outbox write.",
    )
    .await;
    ensure!(blocked.is_err(), "dead session admitted a new send");
    let after = phone.view()?;
    ensure!(
        before.pending_commands == after.pending_commands && before.receipts == after.receipts,
        "fenced send changed the outbox"
    );
    save(
        output,
        "outbox-comparison.json",
        &json!({
            "beforePendingCommands": before.pending_commands,
            "afterPendingCommands": after.pending_commands,
            "beforeReceipts": before.receipts,
            "afterReceipts": after.receipts
        }),
    )?;
    save(
        output,
        "final-reconciliation-snapshot.json",
        &snapshot(phone, id)?,
    )?;
    save(
        output,
        "reconciliation-checks.json",
        &json!({
            "originalCommandId": unknown, "resolutionId": resolution.resolution_id,
            "auditRevision": resolution.audit_revision.to_string(),
            "snapshotPushed": true, "unknownListEmpty": true,
            "auditRetryAfterReconnect": true, "originalReceiptUnchanged": true,
            "deadSessionClosed": true, "deadSessionSendRejectedLocally": true,
            "outboxUnchanged": true, "writeResubmitted": false,
            "rejection": blocked.unwrap_err().to_string(),
            "acceptedL2AndM1": false
        }),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reviewed_json_waits_for_a_complete_decision() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("decision.json");
        std::fs::write(&path, []).unwrap();
        let read = reviewed_json(&path, 2);
        let write = async {
            sleep(Duration::from_millis(20)).await;
            std::fs::write(&path, br#"{"resolution":3,"reason":"reviewed"}"#).unwrap();
        };
        let (result, ()) = tokio::join!(read, write);
        assert_eq!(result.unwrap(), json!({"resolution":3,"reason":"reviewed"}));
    }

    #[tokio::test]
    async fn reviewed_json_rejects_invalid_content_and_expires() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("decision.json");
        std::fs::write(&path, b"{]").unwrap();
        assert!(reviewed_json(&path, 2).await.is_err());
        std::fs::write(&path, []).unwrap();
        assert_eq!(
            reviewed_json(&path, 0).await.unwrap_err().to_string(),
            "reviewed JSON deadline"
        );
    }
}

fn main() -> Result<()> {
    // The debug conformance runner combines several large native protocol futures.
    // Windows images reserve 2 MiB for main; use a bounded test-only stack and
    // worker count without changing the Bridge's production execution policy.
    std::thread::Builder::new()
        .name("codex-conformance".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_stack_size(4 * 1024 * 1024)
                .enable_all()
                .build()?
                .block_on(run())
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("conformance runner panicked"))?
}

async fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    ensure!(
        matches!(args.len(), 3 | 4),
        "CONFIG OUTPUT --conformance-test [--upstream-loss-only]"
    );
    ensure!(
        args[2] == "--conformance-test",
        "explicit real-runtime opt in required"
    );
    let fault_only = args.get(3).is_some();
    ensure!(
        args.get(3).is_none_or(|arg| arg == "--upstream-loss-only"),
        "unknown conformance mode"
    );
    let config: Config = serde_json::from_slice(&std::fs::read(&args[0])?)?;
    ensure!(
        config.conformance_test && !config.offline_test,
        "real conformance config required"
    );
    let output = PathBuf::from(&args[1]);
    ensure!(!output.exists(), "new evidence directory required");
    std::fs::create_dir_all(&output)?;
    let keys = HostKeys::load_or_create(&output.join("bridge-state"))?;
    let store = keys.open_store(&output.join("bridge-state"))?;
    let service = Service::new(Authority::new(store, new_id(), new_id())?, config)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("ws://{}", listener.local_addr()?);
    let server_service = service.clone();
    let server = tokio::spawn(async move {
        server_service
            .serve(listener, Arc::new(keys.identity))
            .await
    });
    let record = Phone::generate_record()?;
    let phone = Phone::open(&output.join("phone-state"), &record)?;
    // Keep the multi-stage harness future on the heap on Windows, where the
    // executable's main-thread stack is smaller than the debug async frame.
    let result: Result<Value> = Box::pin(async {
        let offer = service.offers.lock().unwrap().create(&endpoint)?;
        let sas = phone.scan_pairing(&serde_json::to_string(&offer)?).await?;
        service.offers.lock().unwrap().confirm(&offer.offer_id, &sas)?;
        action(&phone, json!({"type":"confirmPairing","sas":sas})).await?;
        ensure!(phone.view()?.bootstrap.context("bootstrap")?.agent_catalog.context("catalog")?.entries.is_empty(), "pairing implicitly granted access");
        let status = admin::execute(&service, admin::LocalAction::Status)?;
        let peer = &status["devices"][0];
        admin::execute(&service, serde_json::from_value(json!({"type":"setGrants","clientDeviceId":peer["clientDeviceId"],"pairingEpoch":peer["pairingEpoch"],"grants":[{"projectIndex":0,"profileIndex":0,"permissions":[1,2,3,4,5,6,7]}]}))?)?;
        let device = phone.view()?.devices[0].device_id.clone();
        action(&phone, json!({"type":"connect","deviceId":device})).await?;
        save(&output, "bootstrap.json", &phone.view()?.bootstrap)?;
        action(&phone, json!({"type":"acquireCreate","catalogIndex":0})).await?;
        let create = submit(&phone, json!({"type":"create","catalogIndex":0})).await?;
        let created = terminal(&phone, &create, 45).await?;
        save(&output, "create-receipt.json", &created)?;
        ensure!(created.status == 5, "real Codex session creation did not succeed");
        let id = created.session_id.context("created session")?;
        println!("Created real Codex session through Native Core/Noise/Bridge/Adapter: {id}");
        lease(&phone, &id).await?;
        let initial = snapshot(&phone, &id)?;
        save(&output, "initial-snapshot.json", &initial)?;
        let model = initial.model_configuration.clone().context("model configuration")?;
        let current = model.selectors.iter().find(|s| s.kind == 1).and_then(|s| s.current.as_ref()).context("current model readback")?;
        save(&output, "model-page.json", &action(&phone, json!({"type":"models","sessionId":id,"kind":1,"cursor":""})).await?)?;
        let setter = submit(&phone, json!({"type":"setModel","sessionId":id,"sessionRevision":initial.session_revision.to_string(),"modelRevision":model.model_revision.to_string(),"catalogRevision":model.model_catalog_revision,"kind":1,"optionId":current.option_id})).await?;
        let set_receipt = terminal(&phone, &setter, 20).await?;
        save(&output, "setter-receipt.json", &set_receipt)?;
        ensure!(set_receipt.status == 5, "model setting was not confirmed");
        action(&phone, json!({"type":"session","sessionId":id})).await?;
        let after_set = snapshot(&phone, &id)?;
        save(&output, "after-model-set-snapshot.json", &after_set)?;
        let stale = action(&phone, json!({"type":"send","sessionId":id,"sessionRevision":after_set.session_revision.to_string(),"modelRevision":model.model_revision.to_string(),"text":"This stale-revision command must be rejected before dispatch."})).await;
        ensure!(stale.is_err(), "stale model revision was admitted");
        if let Some(reasoning) = after_set.model_configuration.as_ref().and_then(|m|m.selectors.iter().find(|s|s.kind==2 && s.reason_code=="RECONFIRM_DEPENDENT_SETTING")) {
            let option = reasoning.current.as_ref().context("reasoning readback")?;
            let m=after_set.model_configuration.as_ref().context("model")?;
            let confirmation=submit(&phone,json!({"type":"setModel","sessionId":id,"sessionRevision":after_set.session_revision.to_string(),"modelRevision":m.model_revision.to_string(),"catalogRevision":m.model_catalog_revision,"kind":2,"optionId":option.option_id})).await?;
            save(&output,"reasoning-confirmation.json",&terminal(&phone,&confirmation,20).await?)?;
        }
        action(&phone, json!({"type":"session","sessionId":id})).await?;
        if fault_only {
            upstream_loss(&phone, &id, &output).await?;
            return Ok(json!({"layer":"native-core-noise-bridge-adapter-codex","sessionId":id,"scope":"upstream-loss-and-reviewed-reconciliation-only","unknownAfterBarrierVerified":true,"engineeringTaskVerified":false,"acceptedL2AndM1":false,"androidRuntime":false,"unknownReconciliationVerified":true,"deadUpstreamRemainsClosed":true}));
        }
        let prompt = std::fs::read_to_string(service.config.projects[0].directory.join("TASK.txt"))?;
        let started = Instant::now();
        let command = send(&phone, &id, &prompt).await?;
        save(&output, "send-ack-snapshot.json", &snapshot(&phone, &id)?)?;
        // Reconnect while the same upstream turn remains owned by the Bridge.
        action(&phone, json!({"type":"disconnect"})).await?;
        action(&phone, json!({"type":"connect","deviceId":device})).await?;
        action(&phone, json!({"type":"session","sessionId":id})).await?;
        lease(&phone,&id).await?;
        let receipt = engineering_terminal(&phone, &command, &id, &output).await?;
        let elapsed = started.elapsed().as_secs_f64();
        save(&output, "send-receipt.json", &receipt)?;
        save(&output, "after-send-snapshot.json", &snapshot(&phone, &id)?)?;
        save(&output, "history.json", &action(&phone, json!({"type":"history","sessionId":id,"cursor":""})).await?)?;
        println!("Real engineering turn reached terminal status {} after {:.2}s", receipt.status, elapsed);
        ensure!(receipt.status == 5, "engineering send was not completed");
        let first_engineering = check_engineering(&service.config.projects[0].directory, &output, 1)?;
        lease(&phone, &id).await?;
        let second = send(&phone, &id, "Continue the interval engineering task in this same thread. Preserve the prior half-open interval fix and its tests. Define empty or reversed intervals in either argument as non-overlapping, implement the missing rule, add negative endpoints and symmetric argument ordering to regression tests, run unittest, and explain the prior fix and the new change. Work only in this isolated project. Preserve sandbox and approval controls; if command launch fails, stop and report the original error.").await?;
        let second_receipt = engineering_terminal(&phone, &second, &id, &output).await?;
        save(&output, "second-engineering-receipt.json", &second_receipt)?;
        ensure!(second_receipt.status == 5, "second engineering send was not completed");
        let second_engineering = check_engineering(&service.config.projects[0].directory, &output, 2)?;
        save(&output, "two-round-engineering.json", &json!({"first":first_engineering,"second":second_engineering,"engineeringTaskVerified":true,"acceptedL2AndM1":false}))?;
        lease(&phone, &id).await?;
        let next = send(&phone, &id, "Review the interval implementation and its tests. Prepare a rigorous boundary regression improvement, implement it, run the tests, and explain the findings. Work only in the isolated project and preserve sandbox and approval controls.").await?;
        sleep(Duration::from_secs(2)).await;
        let active = snapshot(&phone, &id)?;
        if let Some(turn) = active.active_turn_id.clone() {
            let steer = submit(&phone, json!({"type":"steer","sessionId":id,"sessionRevision":active.session_revision.to_string(),"turnId":turn,"text":"Also cover negative endpoints and the symmetric argument ordering in your regression tests."})).await?;
            let receipt = terminal(&phone, &steer, 20).await?;
            save(&output, "steer-receipt.json", &receipt)?;
            ensure!(receipt.status == 5, "steer lacked application evidence");
            let s = snapshot(&phone, &id)?;
            if let Some(turn) = s.active_turn_id {
                let stop = submit(&phone, json!({"type":"stop","sessionId":id,"sessionRevision":s.session_revision.to_string(),"turnId":turn})).await?;
                let receipt = terminal(&phone, &stop, 20).await?;
                save(&output, "stop-receipt.json", &receipt)?;
                ensure!(receipt.status == 5 && matches!(receipt.interrupt_outcome, 2 | 3), "stop lacked terminal evidence");
            }
        }
        save(&output, "second-send-receipt.json", &terminal(&phone, &next, 30).await?)?;
        save(&output, "final-snapshot.json", &snapshot(&phone, &id)?)?;
        upstream_loss(&phone, &id, &output).await?;
        Ok(json!({"layer":"native-core-noise-bridge-adapter-codex","sessionId":id,"firstTurnSeconds":elapsed,"staleModelRejected":true,"transportCompleted":true,"engineeringTaskVerified":true,"acceptedL2AndM1":false,"androidRuntime":false,"questionSupported":false,"unknownReconciliationVerified":true,"deadUpstreamRemainsClosed":true}))
    }).await;
    phone.disconnect();
    save(&output, "phone-view.json", &phone.view()?)?;
    let _ = service.shutdown.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), server).await;
    match result {
        Ok(summary) => {
            save(&output, "result.json", &summary)?;
            println!("Evidence collection complete; product compatibility remains unaccepted");
            Ok(())
        }
        Err(error) => {
            save(
                &output,
                "result.json",
                &json!({"failure":error.to_string(),"acceptedL2AndM1":false}),
            )?;
            Err(error)
        }
    }
}
