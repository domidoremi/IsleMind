//! Explicit changed-model/changed-reasoning acceptance using the real Codex chain.
//! A requested setting or binding is never treated as an actual model report.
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
    bridge_message, pending_control, BridgeMessage, CommandReceipt, ModelConfiguration,
    ModelConfigurationStatus, ModelOption, SessionSnapshot,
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

fn configuration(s: &SessionSnapshot) -> Result<&ModelConfiguration> {
    s.model_configuration
        .as_ref()
        .context("model configuration")
}

fn current(s: &SessionSnapshot, kind: i32) -> Result<&ModelOption> {
    configuration(s)?
        .selectors
        .iter()
        .find(|selector| selector.kind == kind)
        .and_then(|selector| selector.current.as_ref())
        .context("upstream setting readback required")
}

fn same_owner(initial: &SessionSnapshot, later: &SessionSnapshot) -> Result<()> {
    ensure!(
        initial.session_id == later.session_id
            && initial.agent_instance_id.is_some()
            && initial.agent_instance_id == later.agent_instance_id
            && initial.runtime_epoch.is_some()
            && initial.runtime_epoch == later.runtime_epoch,
        "model changes replaced the owned session or runtime"
    );
    Ok(())
}

async fn submit(phone: &Phone, value: Value) -> Result<String> {
    let before = phone.view()?;
    let old: HashSet<_> = before
        .receipts
        .iter()
        .map(|receipt| receipt.command_id.clone())
        .chain(before.pending_commands)
        .collect();
    action(phone, value).await?;
    let after = phone.view()?;
    after
        .pending_commands
        .into_iter()
        .chain(after.receipts.into_iter().map(|receipt| receipt.command_id))
        .find(|id| !old.contains(id))
        .context("new command ID")
}

async fn terminal(phone: &Phone, id: &str, seconds: u64) -> Result<CommandReceipt> {
    let started = Instant::now();
    loop {
        action(phone, json!({"type":"status","commandId":id})).await?;
        if let Some(receipt) = phone
            .view()?
            .receipts
            .into_iter()
            .find(|receipt| receipt.command_id == id && receipt.status >= 5)
        {
            return Ok(receipt);
        }
        ensure!(started.elapsed().as_secs() < seconds, "terminal deadline");
        sleep(Duration::from_millis(100)).await;
    }
}

async fn lease(phone: &Phone, id: &str) -> Result<()> {
    let started = Instant::now();
    loop {
        let s = snapshot(phone, id)?;
        if action(phone, json!({"type":"acquireSession","sessionId":id,"sessionRevision":s.session_revision.to_string()})).await.is_ok() {
            return Ok(());
        }
        ensure!(started.elapsed().as_secs() < 24, "lease deadline");
        sleep(Duration::from_millis(250)).await;
    }
}

async fn catalog(
    phone: &Phone,
    session: &str,
    kind: i32,
    output: &Path,
    label: &str,
) -> Result<Vec<ModelOption>> {
    let original = snapshot(phone, session)?;
    let expected = configuration(&original)?;
    let mut cursor = String::new();
    let mut cursors = HashSet::new();
    let mut option_ids = HashSet::new();
    let mut options = Vec::new();
    for index in 0..128 {
        let raw = action(
            phone,
            json!({"type":"models","sessionId":session,"kind":kind,"cursor":cursor}),
        )
        .await?;
        save(output, &format!("{label}-page-{index}.json"), &raw)?;
        let message: BridgeMessage = serde_json::from_value(raw)?;
        let Some(bridge_message::Message::ModelOptionsPage(page)) = message.message else {
            anyhow::bail!("expected native model-options page");
        };
        ensure!(
            page.session_id == session
                && Some(&page.runtime_epoch) == original.runtime_epoch.as_ref()
                && page.kind == kind
                && page.model_revision == expected.model_revision
                && page.model_catalog_revision == expected.model_catalog_revision,
            "model directory changed scope or revision while paging"
        );
        for option in page.options {
            ensure!(
                option_ids.insert(option.option_id.clone()),
                "duplicate model option"
            );
            options.push(option);
        }
        if page.next_page_cursor.is_empty() {
            save(output, &format!("{label}.json"), &options)?;
            return Ok(options);
        }
        ensure!(
            cursors.insert(page.next_page_cursor.clone()),
            "repeated model cursor"
        );
        cursor = page.next_page_cursor;
    }
    anyhow::bail!("model directory page limit")
}

async fn set_option(
    phone: &Phone,
    session: &str,
    kind: i32,
    option: &ModelOption,
    output: &Path,
    label: &str,
) -> Result<SessionSnapshot> {
    lease(phone, session).await?;
    let before = snapshot(phone, session)?;
    let m = configuration(&before)?;
    let command = submit(phone, json!({"type":"setModel","sessionId":session,"sessionRevision":before.session_revision.to_string(),"modelRevision":m.model_revision.to_string(),"catalogRevision":m.model_catalog_revision,"kind":kind,"optionId":option.option_id})).await?;
    let receipt = terminal(phone, &command, 25).await?;
    save(output, &format!("{label}-receipt.json"), &receipt)?;
    ensure!(
        receipt.status == 5,
        "{label} setting was not confirmed applied"
    );
    action(phone, json!({"type":"session","sessionId":session})).await?;
    let after = snapshot(phone, session)?;
    save(output, &format!("after-{label}-snapshot.json"), &after)?;
    same_owner(&before, &after)?;
    ensure!(
        configuration(&after)?.model_revision > m.model_revision
            && current(&after, kind)?.option_id == option.option_id
            && current(&after, kind)?.display_name == option.display_name,
        "{label} readback did not confirm the requested different setting"
    );
    Ok(after)
}

fn reasoning_choice<'a>(
    options: &'a [ModelOption],
    original: &ModelOption,
) -> Result<&'a ModelOption> {
    let distinct: Vec<_> = options
        .iter()
        .filter(|option| {
            option.display_name != original.display_name && option.option_id != original.option_id
        })
        .collect();
    for preferred in ["high", "medium", "low", "minimal", "none", "xhigh", "max"] {
        if let Some(option) = distinct
            .iter()
            .find(|option| option.display_name.eq_ignore_ascii_case(preferred))
        {
            return Ok(option);
        }
    }
    distinct
        .first()
        .copied()
        .context("no supported reasoning setting different from original")
}

fn check_engineering(project: &Path, output: &Path, label: &str) -> Result<Value> {
    let python = PathBuf::from(
        std::env::var_os("ISLEMIND_CONFORMANCE_PYTHON")
            .context("set ISLEMIND_CONFORMANCE_PYTHON to an absolute Python executable")?,
    );
    ensure!(
        python.is_absolute() && python.is_file(),
        "absolute Python executable required"
    );
    let tested = std::process::Command::new(&python)
        .args(["-m", "unittest", "-v"])
        .current_dir(project)
        .output()?;
    let mut log = tested.stdout;
    log.extend_from_slice(&tested.stderr);
    std::fs::write(output.join(format!("{label}-tests.log")), &log)?;
    let text = String::from_utf8_lossy(&log);
    let count = text
        .lines()
        .find_map(|line| {
            let mut words = line.split_whitespace();
            (words.next() == Some("Ran"))
                .then(|| words.next()?.parse::<u64>().ok())
                .flatten()
        })
        .context("independent unittest count missing")?;
    let oracle = std::process::Command::new(&python)
        .args([
            "-c",
            r#"
import itertools, json, pathlib
namespace = {}
exec(compile(pathlib.Path('intervals.py').read_bytes(), 'intervals.py', 'exec'), namespace)
cases = 0
mismatches = []
for a, b, c, d in itertools.product(range(-4, 5), repeat=4):
    if a >= b or c >= d:
        continue
    cases += 1
    if bool(namespace['overlaps']((a, b), (c, d))) != (max(a, c) < min(b, d)):
        mismatches.append([a, b, c, d])
print(json.dumps({'cases': cases, 'mismatchCount': len(mismatches), 'mismatches': mismatches}))
"#,
        ])
        .current_dir(project)
        .output()?;
    std::fs::write(
        output.join(format!("{label}-oracle-stderr.log")),
        &oracle.stderr,
    )?;
    ensure!(
        oracle.status.success(),
        "independent oracle failed to execute"
    );
    let oracle: Value = serde_json::from_slice(&oracle.stdout)?;
    save(output, &format!("{label}-oracle.json"), &oracle)?;
    for name in ["intervals.py", "test_intervals.py"] {
        std::fs::copy(project.join(name), output.join(format!("{label}-{name}")))?;
    }
    let result = json!({"testExitCode":tested.status.code(),"unitTests":count,"oracleCases":oracle["cases"],"oracleMismatches":oracle["mismatchCount"]});
    save(output, &format!("{label}-engineering.json"), &result)?;
    Ok(result)
}

fn binding_evidence(s: &SessionSnapshot, expected: &ModelConfiguration) -> Result<Value> {
    let binding = s
        .active_turn_model_binding
        .as_ref()
        .context("turn setting binding missing")?;
    ensure!(
        binding.model_revision == expected.model_revision
            && binding.selection_digest == expected.selection_digest
            && binding.requested == expected.selectors,
        "turn binding does not match confirmed changed settings"
    );
    Ok(json!({
        "sessionId":s.session_id,"turnId":s.active_turn_id,
        "requestedBinding":binding,"actualModelReport":s.active_turn_model_report,
        "settingsAreNotActualModelReport":true
    }))
}

async fn engineering_terminal(
    phone: &Phone,
    command: &str,
    session: &str,
    selected: &ModelConfiguration,
    output: &Path,
) -> Result<CommandReceipt> {
    let started = Instant::now();
    let mut renewed = Instant::now();
    let mut seen = HashSet::new();
    let mut approvals: Vec<String> = Vec::new();
    let mut previous = Instant::now();
    let mut waiting = false;
    let mut review_time = Duration::ZERO;
    let mut reconnects = 0;
    loop {
        let now = Instant::now();
        if waiting {
            review_time += now.duration_since(previous);
        }
        previous = now;
        waiting = false;
        save(
            output,
            "engineering-timing.json",
            &json!({
                "wallSeconds":started.elapsed().as_secs_f64(),
                "reviewSeconds":review_time.as_secs_f64(),
                "activeSeconds":started.elapsed().saturating_sub(review_time).as_secs_f64(),
                "activeLimitSeconds":600,"reviewLimitSeconds":600,"performanceAcceptance":false
            }),
        )?;
        if let Err(error) = action(phone, json!({"type":"status","commandId":command})).await {
            sleep(Duration::from_millis(50)).await;
            if phone.view()?.connected {
                return Err(error);
            }
            ensure!(reconnects < 3, "reconnect budget exhausted");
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
                &format!("reconnect-{reconnects}.json"),
                &json!({"originalCommandId":command,"writeResubmitted":false,"newNoiseHandshake":true}),
            )?;
            continue;
        }
        let s = snapshot(phone, session)?;
        if s.active_turn_model_binding.is_some() {
            save(
                output,
                "active-model-evidence.json",
                &binding_evidence(&s, selected)?,
            )?;
        }
        if let Some(receipt) = phone
            .view()?
            .receipts
            .into_iter()
            .find(|r| r.command_id == command && r.status >= 5)
        {
            for approval in &approvals {
                let applied = terminal(phone, approval, 15).await?;
                save(output, &format!("{approval}-receipt.json"), &applied)?;
                ensure!(
                    applied.status == 5,
                    "approval application was not confirmed"
                );
            }
            return Ok(receipt);
        }
        if renewed.elapsed().as_secs() >= 6 {
            action(phone, json!({"type":"renewSession","sessionId":session,"sessionRevision":s.session_revision.to_string()})).await?;
            renewed = Instant::now();
        }
        ensure!(
            s.pending_controls_complete,
            "refresh complete approval controls before reviewing"
        );
        for pending in &s.pending_controls {
            match &pending.control {
                Some(pending_control::Control::Approval(approval)) => {
                    ensure!(
                        approval.approval_id.len() <= 160
                            && approval
                                .approval_id
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
                        "unsafe approval evidence filename"
                    );
                    let raw = format!("{}.json", approval.approval_id);
                    if seen.insert(approval.approval_id.clone()) {
                        save(output, &raw, approval)?;
                        println!("Review {raw}; write {}-decision.json with decision 1 (once) or 2 (deny)",approval.approval_id);
                    } else {
                        let saved: Value =
                            serde_json::from_slice(&std::fs::read(output.join(&raw))?)?;
                        ensure!(
                            saved == serde_json::to_value(approval)?,
                            "approval content changed during review"
                        );
                    }
                    let decision = output.join(format!("{}-decision.json", approval.approval_id));
                    let submitted = format!("{}-submitted.json", approval.approval_id);
                    if decision.is_file() && !output.join(&submitted).exists() {
                        let reviewed: Value = serde_json::from_slice(&std::fs::read(decision)?)?;
                        let choice = reviewed["decision"]
                            .as_i64()
                            .context("reviewed approval decision required")?;
                        ensure!(
                            matches!(choice, 1 | 2),
                            "only one-time accept or deny allowed"
                        );
                        ensure!(
                            choice != 1
                                || (approval.presentation_complete
                                    && !approval.contains_redacted_secret),
                            "incomplete approval cannot be accepted"
                        );
                        let fresh = snapshot(phone, session)?;
                        let id = submit(phone,json!({"type":"approve","sessionId":session,"sessionRevision":fresh.session_revision.to_string(),"approvalId":approval.approval_id,"decision":choice})).await?;
                        save(
                            output,
                            &submitted,
                            &json!({"commandId":id,"decision":choice,"approvalId":approval.approval_id,"requestRevision":approval.request_revision,"contentDigest":approval.content_digest}),
                        )?;
                        approvals.push(id);
                    } else if !output.join(&submitted).exists() {
                        waiting = true;
                    }
                }
                Some(pending_control::Control::Question(_)) => {
                    anyhow::bail!("typed question requires separate supported-profile acceptance")
                }
                None => anyhow::bail!("empty pending control"),
            }
        }
        ensure!(
            started.elapsed().saturating_sub(review_time).as_secs() < 600,
            "engineering execution deadline (review excluded)"
        );
        ensure!(
            review_time.as_secs() < 600,
            "approval review deadline; no automatic grant"
        );
        sleep(Duration::from_millis(250)).await;
    }
}

async fn history(phone: &Phone, session: &str, output: &Path, label: &str) -> Result<usize> {
    let mut cursor = String::new();
    let mut seen = HashSet::new();
    let mut count = 0;
    for index in 0..128 {
        let raw = action(
            phone,
            json!({"type":"history","sessionId":session,"cursor":cursor}),
        )
        .await?;
        save(output, &format!("{label}-page-{index}.json"), &raw)?;
        let message: BridgeMessage = serde_json::from_value(raw)?;
        let Some(bridge_message::Message::SessionHistory(page)) = message.message else {
            anyhow::bail!("expected session history");
        };
        ensure!(page.session_id == session, "history changed session");
        count += page.items.len();
        if page.next_before_page_cursor.is_empty() {
            return Ok(count);
        }
        ensure!(
            seen.insert(page.next_before_page_cursor.clone()),
            "repeated history cursor"
        );
        cursor = page.next_before_page_cursor;
    }
    anyhow::bail!("history page limit")
}

fn main() -> Result<()> {
    std::thread::Builder::new()
        .name("model-control-conformance".into())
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
        .map_err(|_| anyhow::anyhow!("model-control runner panicked"))?
}

async fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    ensure!(
        args.len() == 4,
        "CONFIG OUTPUT --conformance-test TARGET_MODEL_DISPLAY"
    );
    ensure!(
        args[2] == "--conformance-test",
        "explicit real-runtime opt in required"
    );
    let config: Config = serde_json::from_slice(&std::fs::read(&args[0])?)?;
    ensure!(
        config.conformance_test && !config.offline_test,
        "real conformance configuration required"
    );
    ensure!(
        config.projects.len() == 1 && config.profiles.len() == 1,
        "one isolated project and fixed product profile required"
    );
    let project = config.projects[0].directory.clone();
    let prompt = std::fs::read_to_string(project.join("TASK.txt"))?;
    ensure!(!prompt.trim().is_empty(), "substantive TASK.txt required");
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
    let result:Result<Value> = Box::pin(async {
        std::fs::write(output.join("TASK.txt"),&prompt)?;
        let before_engineering = check_engineering(&project,&output,"before")?;
        ensure!(before_engineering["testExitCode"] != 0 && before_engineering["oracleMismatches"].as_u64().is_some_and(|n|n>0),"isolated task does not reproduce an interval defect");
        let offer = service.offers.lock().unwrap().create(&endpoint)?;
        let sas = phone.scan_pairing(&serde_json::to_string(&offer)?).await?;
        service.offers.lock().unwrap().confirm(&offer.offer_id,&sas)?;
        action(&phone,json!({"type":"confirmPairing","sas":sas})).await?;
        ensure!(phone.view()?.bootstrap.context("bootstrap")?.agent_catalog.context("catalog")?.entries.is_empty(),"pairing implicitly granted access");
        let status = admin::execute(&service,admin::LocalAction::Status)?;
        let peer = &status["devices"][0];
        admin::execute(&service,serde_json::from_value(json!({"type":"setGrants","clientDeviceId":peer["clientDeviceId"],"pairingEpoch":peer["pairingEpoch"],"grants":[{"projectIndex":0,"profileIndex":0,"permissions":[1,2,3,4,7]}]}))?)?;
        let device = phone.view()?.devices[0].device_id.clone();
        action(&phone,json!({"type":"connect","deviceId":device})).await?;
        save(&output,"bootstrap.json",&phone.view()?.bootstrap)?;
        action(&phone,json!({"type":"acquireCreate","catalogIndex":0})).await?;
        let create = submit(&phone,json!({"type":"create","catalogIndex":0})).await?;
        let created = terminal(&phone,&create,45).await?;
        save(&output,"create-receipt.json",&created)?;
        ensure!(created.status==5,"fixed Codex session was not created");
        let id = created.session_id.context("created session")?;
        let initial = snapshot(&phone,&id)?;
        save(&output,"initial-snapshot.json",&initial)?;
        let original_model = current(&initial,1)?.clone();
        let original_reasoning = current(&initial,2)?.clone();
        let initial_history = history(&phone,&id,&output,"initial-history").await?;
        let models = catalog(&phone,&id,1,&output,"model-catalog").await?;
        catalog(&phone,&id,2,&output,"initial-reasoning-catalog").await?;
        let matches:Vec<_> = models.iter().filter(|option|option.display_name==args[3]).collect();
        ensure!(matches.len()==1,"target model display must identify exactly one real directory option");
        let target = matches[0];
        ensure!(target.option_id!=original_model.option_id && target.display_name!=original_model.display_name,"target model must differ from current model");
        save(&output,"selected-model.json",&json!({"original":original_model,"target":target,"source":"real paginated model directory","actualExecutionModelClaimed":false}))?;
        let after_model = set_option(&phone,&id,1,target,&output,"model-setter").await?;
        same_owner(&initial,&after_model)?;
        let dependent = configuration(&after_model)?.selectors.iter().find(|s|s.kind==2).context("reasoning selector after model change")?;
        save(&output,"dependent-reasoning-state.json",dependent)?;
        let reasoning = catalog(&phone,&id,2,&output,"target-reasoning-catalog").await?;
        let selected_reasoning = reasoning_choice(&reasoning,&original_reasoning)?;
        save(&output,"selected-reasoning.json",&json!({"original":original_reasoning,"target":selected_reasoning,"dependencyReasonCode":dependent.reason_code,"actualExecutionModelClaimed":false}))?;
        let selected = set_option(&phone,&id,2,selected_reasoning,&output,"reasoning-setter").await?;
        same_owner(&initial,&selected)?;
        let settings = configuration(&selected)?.clone();
        ensure!(settings.status==ModelConfigurationStatus::Ready as i32 && settings.pending_command_id.is_none() && settings.selectors.iter().all(|s|s.reason_code!="RECONFIRM_DEPENDENT_SETTING"),"dependent setting remains unconfirmed");
        ensure!(current(&selected,1)?.option_id==target.option_id && current(&selected,2)?.display_name!=original_reasoning.display_name,"changed settings were not retained");
        let before_stale = phone.view()?;
        let stale = action(&phone,json!({"type":"send","sessionId":id,"sessionRevision":selected.session_revision.to_string(),"modelRevision":configuration(&initial)?.model_revision.to_string(),"text":"This stale model revision probe must be rejected before creating any outbox write."})).await;
        let after_stale = phone.view()?;
        ensure!(stale.is_err(),"stale model revision was admitted");
        ensure!(before_stale.receipts==after_stale.receipts && before_stale.pending_commands==after_stale.pending_commands,"stale revision changed the outbox");
        save(&output,"stale-model-revision-rejection.json",&json!({"error":stale.unwrap_err().to_string(),"staleModelRevision":configuration(&initial)?.model_revision.to_string(),"confirmedModelRevision":settings.model_revision.to_string(),"outboxUnchanged":true,"agentWriteDispatched":false}))?;
        lease(&phone,&id).await?;
        let ready = snapshot(&phone,&id)?;
        let command = submit(&phone,json!({"type":"send","sessionId":id,"sessionRevision":ready.session_revision.to_string(),"modelRevision":settings.model_revision.to_string(),"text":prompt})).await?;
        save(&output,"send-submitted.json",&json!({"commandId":command,"sessionId":id,"confirmedSettings":settings,"actualModelInferredFromSettings":false}))?;
        let receipt = engineering_terminal(&phone,&command,&id,&settings,&output).await?;
        save(&output,"send-receipt.json",&receipt)?;
        action(&phone,json!({"type":"session","sessionId":id})).await?;
        let final_snapshot = snapshot(&phone,&id)?;
        save(&output,"final-snapshot.json",&final_snapshot)?;
        same_owner(&initial,&final_snapshot)?;
        ensure!(receipt.status==5,"engineering task did not complete");
        let model_evidence = binding_evidence(&final_snapshot,&settings)?;
        save(&output,"final-model-evidence.json",&model_evidence)?;
        ensure!(configuration(&final_snapshot)?.selectors==settings.selectors,"task changed the confirmed session settings");
        let after_engineering = check_engineering(&project,&output,"after")?;
        ensure!(after_engineering["testExitCode"]==0 && after_engineering["oracleCases"]==1296 && after_engineering["oracleMismatches"]==0,"changed-settings task failed independent acceptance");
        ensure!(after_engineering["unitTests"].as_u64()>before_engineering["unitTests"].as_u64(),"task did not add unittest regression coverage");
        let history_count = history(&phone,&id,&output,"final-history").await?;
        ensure!(history_count>initial_history,"same-session engineering history missing");
        Ok(json!({
            "layer":"windows-native-core-noise-bridge-adapter-codex",
            "sessionId":id,"agentInstanceId":initial.agent_instance_id,"runtimeEpoch":initial.runtime_epoch,
            "differentModelSettingVerified":true,"differentReasoningSettingVerified":true,
            "dependentReasoningReconfirmed":true,"staleModelRevisionRejected":true,
            "sameSessionAndRuntimeRetained":true,"engineeringTaskVerified":true,
            "originalModel":original_model,"selectedModel":target,
            "originalReasoning":original_reasoning,"selectedReasoning":selected_reasoning,
            "confirmedModelRevision":settings.model_revision.to_string(),
            "modelEvidence":model_evidence,"settingsAreNotActualModelReport":true,
            "independentEngineering":after_engineering,"historyItems":history_count,
            "androidRuntime":false,"acceptedL2AndM1":false
        }))
    }).await;
    phone.disconnect();
    save(&output, "phone-view.json", &phone.view()?)?;
    let _ = service.shutdown.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), server).await;
    match result {
        Ok(summary) => {
            save(&output, "result.json", &summary)?;
            println!("Changed-setting evidence complete; compatibility remains unaccepted");
            Ok(())
        }
        Err(error) => {
            save(
                &output,
                "result.json",
                &json!({"failure":error.to_string(),"acceptedL2AndM1":false,"settingsAreNotActualModelReport":true}),
            )?;
            Err(error)
        }
    }
}
