use anyhow::{ensure, Context, Result};
use desktop_link_protocol::{AdapterReply, CommandReceipt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::{
    process::Command,
    time::{timeout, Duration},
};

async fn python(
    project: &Path,
    output: &Path,
    name: &str,
    args: &[&str],
) -> Result<std::process::Output> {
    let executable = PathBuf::from(
        std::env::var_os("ISLEMIND_CONFORMANCE_PYTHON")
            .context("set absolute ISLEMIND_CONFORMANCE_PYTHON")?,
    );
    ensure!(
        executable.is_absolute() && executable.is_file(),
        "absolute Python executable required"
    );
    let mut command = Command::new(executable);
    command.args(args).current_dir(project).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let result = timeout(Duration::from_secs(60), command.output())
        .await
        .context("independent Python deadline (60 seconds)")??;
    std::fs::write(output.join(format!("{name}-stdout.log")), &result.stdout)?;
    std::fs::write(output.join(format!("{name}-stderr.log")), &result.stderr)?;
    Ok(result)
}
pub async fn engineering(project: &Path, output: &Path) -> Result<Value> {
    let tests = python(
        project,
        output,
        "first-independent-tests",
        &["-B", "-m", "unittest", "-v"],
    )
    .await?;
    ensure!(
        tests.status.success(),
        "independent URL origin unittest failed"
    );
    let log = String::from_utf8_lossy(&tests.stderr);
    let count = log
        .lines()
        .find_map(|line| {
            let mut words = line.split_whitespace();
            (words.next() == Some("Ran"))
                .then(|| words.next()?.parse::<u64>().ok())
                .flatten()
        })
        .context("independent unittest count missing")?;
    ensure!(count >= 5, "insufficient engineering regression coverage");
    for name in ["origin_key.py", "test_origin_key.py"] {
        std::fs::copy(project.join(name), output.join(format!("first-{name}")))?;
    }
    let summary = json!({"unitTestsVerified":true,"unitTests":count,"independentOracleVerified":false,"independentOracle":"separate observer validates first-origin_key.py outside the model project","pythonTimeoutSeconds":60});
    super::save(output, "first-engineering-verification.json", &summary)?;
    Ok(summary)
}

pub async fn second_observer(project: &Path, output: &Path) -> Result<Value> {
    let script = PathBuf::from(
        std::env::var_os("ISLEMIND_CONFORMANCE_SECOND_OBSERVER")
            .context("set absolute ISLEMIND_CONFORMANCE_SECOND_OBSERVER")?,
    );
    ensure!(
        script.is_absolute() && script.is_file(),
        "absolute second observer script required"
    );
    let script = std::fs::canonicalize(script)?;
    let project = std::fs::canonicalize(project)?;
    ensure!(
        !script.starts_with(&project),
        "second observer must be outside model project"
    );
    let script_hash = hex::encode(Sha256::digest(std::fs::read(&script)?));
    let result = python(
        &project,
        output,
        "second-independent-observer",
        &[
            "-B",
            script.to_str().context("observer path UTF-8")?,
            project.to_str().context("project path UTF-8")?,
        ],
    )
    .await?;
    let report: Value = serde_json::from_slice(&result.stdout)
        .context("second independent observer must emit JSON")?;
    ensure!(
        report.is_object(),
        "second independent observer JSON object required"
    );
    ensure!(
        script_hash == hex::encode(Sha256::digest(std::fs::read(&script)?)),
        "second observer changed during verification"
    );
    let evidence = json!({"script":script,"scriptSha256":script_hash,
        "exitCode":result.status.code(),"passed":result.status.success(),
        "pythonTimeoutSeconds":60,"report":report});
    super::save(output, "second-independent-observer.json", &evidence)?;
    ensure!(
        result.status.success(),
        "second independent observer rejected engineering output"
    );
    Ok(evidence)
}
pub fn windows(
    trace: &[Value],
    checkpoint: &[Value],
    refs: &AdapterReply,
    initial: &CommandReceipt,
) -> Result<Value> {
    ensure!(
        trace.starts_with(checkpoint),
        "native checkpoint differs from final trace prefix"
    );
    for (index, row) in trace.iter().enumerate() {
        ensure!(
            row["seq"].as_u64() == Some(index as u64 + 1),
            "native sequence discontinuity"
        );
        ensure!(
            matches!(
                row["direction"].as_str(),
                Some("to_upstream" | "from_upstream")
            ),
            "invalid native direction"
        );
    }
    let turn = refs.upstream_turn_id.as_deref().context("native turn")?;
    let requests: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "to_upstream"
                && row["message"]["method"] == "turn/interrupt"
                && row["message"]["params"]["threadId"] == refs.upstream_session_id
                && row["message"]["params"]["turnId"] == turn
        })
        .collect();
    ensure!(requests.len() <= 1, "duplicate actual interrupt requests");
    let request_index = requests.first().map(|(index, _)| *index);
    let ack = requests.first().and_then(|(_, request)| {
        trace
            .iter()
            .enumerate()
            .find(|(_, row)| {
                row["direction"] == "from_upstream"
                    && row["message"]["id"] == request["message"]["id"]
                    && row["message"]["result"].is_object()
            })
            .map(|(index, _)| index)
    });
    let terminal = trace
        .iter()
        .enumerate()
        .find(|(_, row)| {
            row["direction"] == "from_upstream"
                && row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["threadId"] == refs.upstream_session_id
                && row["message"]["params"]["turn"]["id"] == turn
        })
        .map(|(index, _)| index);
    let terminal = terminal.context("raw native terminal required")?;
    if let (Some(request), Some(ack)) = (request_index, ack) {
        ensure!(request < ack, "ACK before native interrupt write");
    }
    let completed = trace[terminal]["message"]["params"]["turn"]["status"] == "completed";
    let before = completed
        && request_index
            .zip(ack)
            .is_some_and(|(request, ack)| request < terminal && terminal < ack);
    let after = completed
        && request_index
            .zip(ack)
            .is_some_and(|(request, ack)| request < ack && ack < terminal);
    let requested = initial.status < 5 && initial.interrupt_outcome == 1;
    let checkpoint_without_terminal = terminal >= checkpoint.len();
    let ack_only = requested
        && checkpoint_without_terminal
        && ack.is_some_and(|index| index < checkpoint.len());
    let written_before_ack = requested
        && checkpoint_without_terminal
        && request_index.is_some_and(|index| index < checkpoint.len())
        && ack.is_none_or(|index| index >= checkpoint.len());
    Ok(
        json!({"requestIndex":request_index,"ackIndex":ack,"terminalIndex":terminal,
        "completeBeforeAck":if before {"observed"} else {"not_observed"},
        "completeAfterAck":if after {"observed"} else {"not_observed"},
        "initialReceiptWasRequested":requested,
        "ackOnlyWithoutTerminalAtCheckpoint":if ack_only {"observed"} else {"not_observed"},
        "requestWrittenBeforeAckCheckpoint":if written_before_ack {"observed"} else {"not_observed"},
        "checkpointRecords":checkpoint.len(),
        "note":"Only captured native sequence and requested receipt establish a checkpoint window; absent windows remain not_observed."}),
    )
}

fn native_checkpoint(trace: &[Value], checkpoint: &[Value], refs: &AdapterReply) -> Result<Value> {
    // The historical four fields stay unchanged. These are independent native
    // facts; an early DISPATCHING receipt must never be relabelled REQUESTED.
    let old = windows(trace, checkpoint, refs, &CommandReceipt::default())?;
    let inside = |name: &str| {
        old[name]
            .as_u64()
            .is_some_and(|index| index < checkpoint.len() as u64)
    };
    let request_before_ack =
        inside("requestIndex") && !inside("ackIndex") && !inside("terminalIndex");
    let ack_without_terminal = inside("ackIndex") && !inside("terminalIndex");
    Ok(json!({
        "nativeRecords":checkpoint.len(),
        "requestIndex":old["requestIndex"],"ackIndex":old["ackIndex"],
        "terminalIndex":old["terminalIndex"],"ackInCheckpoint":inside("ackIndex"),
        "requestWrittenBeforeAck":if request_before_ack {"observed"} else {"not_observed"},
        "ackWithoutTerminal":if ack_without_terminal {"observed"} else {"not_observed"},
    }))
}

pub fn stop_observations(
    trace: &[Value],
    phone_samples: &[Value],
    ipc: &[Value],
    event_samples: &[Value],
    binding: &AdapterReply,
    digest: &[u8],
) -> Result<Value> {
    ensure!(
        !binding.command_id.is_empty()
            && !binding.session_id.is_empty()
            && !binding.dispatch_attempt_id.is_empty()
            && !binding.runtime_epoch.is_empty()
            && !binding.upstream_session_id.is_empty()
            && binding.upstream_turn_id.is_some()
            && digest.len() == 32,
        "complete stop observation binding required"
    );
    let mut phone = Vec::new();
    for sample in phone_samples {
        let receipt: CommandReceipt = serde_json::from_value(sample["receipt"].clone())?;
        ensure!(
            receipt.command_id == binding.command_id
                && receipt.session_id.as_deref() == Some(binding.session_id.as_str())
                && receipt.command_digest == digest,
            "Phone observation command/session/digest mismatch"
        );
        let checkpoint: Vec<Value> = serde_json::from_value(sample["nativeCheckpoint"].clone())?;
        let facts = native_checkpoint(trace, &checkpoint, binding)?;
        phone.push(json!({"source":"phone-status-query","receipt":receipt,"nativeFacts":facts}));
    }
    let mut events = Vec::new();
    for sample in event_samples {
        let reply: AdapterReply = serde_json::from_value(sample["reply"].clone())?;
        if reply.command_id != binding.command_id {
            continue;
        }
        ensure!(
            sample["source"] == "adapter-ipc-event-after-forward"
                && sample["phoneReceipt"].is_null()
                && reply.session_id == binding.session_id
                && reply.dispatch_attempt_id == binding.dispatch_attempt_id
                && reply.runtime_epoch == binding.runtime_epoch
                && reply.upstream_session_id == binding.upstream_session_id
                && reply.upstream_turn_id == binding.upstream_turn_id,
            "Adapter observation ownership mismatch"
        );
        let sequence = sample["ipcSequence"].as_u64().context("IPC sequence")?;
        let row = sequence
            .checked_sub(1)
            .and_then(|index| ipc.get(index as usize))
            .context("IPC observation event missing")?;
        ensure!(
            row["seq"].as_u64() == Some(sequence)
                && row["direction"] == "from_adapter"
                && row["envelope"]["body"]["reply"] == sample["reply"],
            "Adapter observation differs from original IPC event"
        );
        let requested = reply.interrupt_outcome == 1;
        if requested {
            ensure!(
                matches!(
                    reply.evidence,
                    Some(desktop_link_protocol::adapter_reply::Evidence::ControlApplied(_))
                ),
                "REQUESTED observation lacks actual ACK evidence"
            );
        }
        let checkpoint: Vec<Value> = serde_json::from_value(sample["nativeCheckpoint"].clone())?;
        let facts = native_checkpoint(trace, &checkpoint, binding)?;
        if requested {
            ensure!(
                facts["ackInCheckpoint"] == true,
                "REQUESTED event precedes recorded native ACK"
            );
            let request = trace
                .iter()
                .find(|row| {
                    row["direction"] == "to_upstream"
                        && row["message"]["method"] == "turn/interrupt"
                        && row["message"]["params"]["threadId"] == binding.upstream_session_id
                        && row["message"]["params"]["turnId"]
                            == binding.upstream_turn_id.as_deref().unwrap_or("")
                })
                .context("REQUESTED observation native request")?;
            ensure!(
                serde_json::to_string(&request["message"]["id"])? == reply.upstream_operation_id,
                "REQUESTED observation native RPC mismatch"
            );
        }
        events.push(json!({
            "source":"adapter-ipc-event-after-forward",
            "ipcSequence":sequence,"reply":reply,
            "requestedEventObserved":requested,"nativeFacts":facts,"phoneReceipt":null,
        }));
    }
    Ok(
        json!({"schema":"islemind.stop-observations.v1","commandId":binding.command_id,
        "commandDigest":digest,"dispatchAttemptId":binding.dispatch_attempt_id,
        "runtimeEpoch":binding.runtime_epoch,"phone":phone,"adapterEvents":events,
        "note":"Adapter events are real IPC evidence, never Phone receipts; historical window fields are evaluated separately."}),
    )
}

pub fn near_completion_trigger(trace: &[Value], refs: &AdapterReply) -> Option<Value> {
    if trace.iter().any(|row| {
        row["direction"] == "from_upstream"
            && row["message"]["method"] == "turn/completed"
            && row["message"]["params"]["threadId"] == refs.upstream_session_id
            && row["message"]["params"]["turn"]["id"]
                == refs.upstream_turn_id.as_deref().unwrap_or("")
    }) {
        return None;
    }
    let matches_turn = |row: &&Value| {
        row["direction"] == "from_upstream"
            && row["message"]["params"]["threadId"] == refs.upstream_session_id
            && row["message"]["params"]["turnId"] == refs.upstream_turn_id.as_deref().unwrap_or("")
    };
    let mut changed = None;
    let mut tested = None;
    let mut message = None;
    for row in trace.iter().filter(matches_turn) {
        let item = &row["message"]["params"]["item"];
        match (row["message"]["method"].as_str(), item["type"].as_str()) {
            (Some("item/started" | "item/completed"), Some("fileChange")) => {
                changed = (row["message"]["method"] == "item/completed"
                    && item["status"] == "completed")
                    .then_some(row);
                tested = None;
                message = None;
            }
            (Some("item/started" | "item/completed"), Some("commandExecution")) => {
                tested = (changed.is_some()
                    && row["message"]["method"] == "item/completed"
                    && item["status"] == "completed"
                    && item["exitCode"] == 0
                    && item["command"]
                        .as_str()
                        .is_some_and(|command| command.contains("-B -m unittest -v")))
                .then_some(row);
                message = None;
            }
            (Some("item/started"), Some("agentMessage")) if tested.is_some() => message = Some(row),
            _ => {}
        }
    }
    Some(
        json!({"source":"native-engineering-progress","successfulFileChange":changed?,
        "successfulUnittest":tested?,"assistantMessageStartedAfterTests":message?,
        "claim":"Near-completion trigger candidate; actual terminal/interrupt ordering determines the outcome."}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn refs() -> AdapterReply {
        AdapterReply {
            upstream_session_id: "thread".into(),
            upstream_turn_id: Some("turn".into()),
            ..Default::default()
        }
    }
    fn requested() -> CommandReceipt {
        CommandReceipt {
            status: 3,
            interrupt_outcome: 1,
            ..Default::default()
        }
    }
    fn request() -> Value {
        json!({"direction":"to_upstream","message":{"id":7,"method":"turn/interrupt","params":{"threadId":"thread","turnId":"turn"}}})
    }
    fn ack() -> Value {
        json!({"direction":"from_upstream","message":{"id":7,"result":{}}})
    }
    fn terminal(status: &str) -> Value {
        json!({"direction":"from_upstream","message":{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":status}}}})
    }
    fn seq(mut trace: Vec<Value>) -> Vec<Value> {
        for (index, row) in trace.iter_mut().enumerate() {
            row["seq"] = json!(index + 1);
        }
        trace
    }
    #[test]
    fn completion_before_ack_is_supported_by_ordered_native_trace() {
        let trace = seq(vec![request(), terminal("completed"), ack()]);
        let result = windows(&trace, &trace[..1], &refs(), &requested()).unwrap();
        assert_eq!(result["completeBeforeAck"], "observed");
        assert_eq!(result["completeAfterAck"], "not_observed");
        assert_eq!(result["requestWrittenBeforeAckCheckpoint"], "observed");
        assert_eq!(result["ackOnlyWithoutTerminalAtCheckpoint"], "not_observed");
    }
    #[test]
    fn ack_only_checkpoint_requires_matching_native_ack_without_terminal() {
        let trace = seq(vec![request(), ack(), terminal("completed")]);
        let result = windows(&trace, &trace[..2], &refs(), &requested()).unwrap();
        assert_eq!(result["completeAfterAck"], "observed");
        assert_eq!(result["ackOnlyWithoutTerminalAtCheckpoint"], "observed");
        assert_eq!(
            windows(&trace, &trace, &refs(), &requested()).unwrap()
                ["ackOnlyWithoutTerminalAtCheckpoint"],
            "not_observed"
        );
        let terminal_receipt = CommandReceipt {
            status: 5,
            interrupt_outcome: 3,
            ..Default::default()
        };
        assert_eq!(
            windows(&trace, &trace[..2], &refs(), &terminal_receipt).unwrap()
                ["ackOnlyWithoutTerminalAtCheckpoint"],
            "not_observed"
        );
    }
    #[test]
    fn local_terminal_race_can_have_no_native_interrupt() {
        let trace = seq(vec![terminal("completed")]);
        let result = windows(&trace, &trace, &refs(), &requested()).unwrap();
        assert!(result["requestIndex"].is_null());
        assert_eq!(result["completeBeforeAck"], "not_observed");
        assert_eq!(result["completeAfterAck"], "not_observed");
    }
    #[test]
    fn duplicate_interrupts_and_invented_checkpoints_are_rejected() {
        let trace = seq(vec![request(), request(), terminal("interrupted")]);
        assert!(windows(&trace, &[], &refs(), &requested()).is_err());
        let trace = seq(vec![request(), ack(), terminal("interrupted")]);
        assert!(windows(&trace, &seq(vec![ack()]), &refs(), &requested()).is_err());
        let mut wrong_sequence = trace.clone();
        wrong_sequence[1]["seq"] = json!(4);
        assert!(windows(&wrong_sequence, &[], &refs(), &requested()).is_err());
    }
    fn stop_binding() -> AdapterReply {
        AdapterReply {
            command_id: "stop".into(),
            session_id: "session".into(),
            dispatch_attempt_id: "attempt".into(),
            runtime_epoch: "epoch".into(),
            upstream_session_id: "thread".into(),
            upstream_turn_id: Some("turn".into()),
            upstream_operation_id: "7".into(),
            interrupt_outcome: 1,
            evidence: Some(
                desktop_link_protocol::adapter_reply::Evidence::ControlApplied(Default::default()),
            ),
            ..Default::default()
        }
    }
    fn event_observation(trace: &[Value]) -> (Value, Value) {
        let reply = serde_json::to_value(stop_binding()).unwrap();
        (
            json!({"seq":1,"direction":"from_adapter","envelope":{"body":{"reply":reply}}}),
            json!({"source":"adapter-ipc-event-after-forward","ipcSequence":1,
            "reply":reply,"nativeCheckpoint":trace,"phoneReceipt":null}),
        )
    }
    #[test]
    fn native_pre_ack_fact_preserves_early_phone_receipt_and_old_fields() {
        let trace = seq(vec![request(), ack(), terminal("interrupted")]);
        let receipt = CommandReceipt {
            command_id: "stop".into(),
            session_id: Some("session".into()),
            command_digest: vec![8; 32],
            status: 2,
            ..Default::default()
        };
        let sample = json!({"receipt":receipt,"nativeCheckpoint":trace[..1]});
        let result =
            stop_observations(&trace, &[sample], &[], &[], &stop_binding(), &[8; 32]).unwrap();
        assert_eq!(
            result["phone"][0]["nativeFacts"]["requestWrittenBeforeAck"],
            "observed"
        );
        assert_eq!(result["phone"][0]["receipt"]["status"], 2);
        assert_eq!(result["phone"][0]["receipt"]["interruptOutcome"], 0);
        assert_eq!(
            windows(&trace, &trace[..1], &stop_binding(), &receipt).unwrap()
                ["requestWrittenBeforeAckCheckpoint"],
            "not_observed"
        );
    }
    #[test]
    fn ipc_requested_is_a_bound_event_and_never_a_phone_receipt() {
        let trace = seq(vec![request(), ack(), terminal("interrupted")]);
        let (ipc, event) = event_observation(&trace[..2]);
        let result =
            stop_observations(&trace, &[], &[ipc], &[event], &stop_binding(), &[8; 32]).unwrap();
        assert_eq!(result["adapterEvents"][0]["requestedEventObserved"], true);
        assert_eq!(
            result["adapterEvents"][0]["nativeFacts"]["ackWithoutTerminal"],
            "observed"
        );
        assert!(result["adapterEvents"][0]["phoneReceipt"].is_null());
        assert!(result["phone"].as_array().unwrap().is_empty());
    }
    #[test]
    fn ipc_observations_reject_wrong_ownership_rpc_and_source_record() {
        let trace = seq(vec![request(), ack(), terminal("interrupted")]);
        let (ipc, event) = event_observation(&trace[..2]);
        for field in [
            "sessionId",
            "dispatchAttemptId",
            "runtimeEpoch",
            "upstreamSessionId",
            "upstreamTurnId",
            "upstreamOperationId",
        ] {
            let mut wrong = event.clone();
            wrong["reply"][field] = json!("wrong");
            assert!(
                stop_observations(
                    &trace,
                    &[],
                    &[ipc.clone()],
                    &[wrong],
                    &stop_binding(),
                    &[8; 32]
                )
                .is_err(),
                "{field}"
            );
        }
        let mut wrong = event.clone();
        wrong["ipcSequence"] = json!(2);
        assert!(stop_observations(
            &trace,
            &[],
            &[ipc.clone()],
            &[wrong],
            &stop_binding(),
            &[8; 32]
        )
        .is_err());
        let mut wrong = event;
        wrong["nativeCheckpoint"] = json!(trace[..1]);
        assert!(
            stop_observations(&trace, &[], &[ipc], &[wrong], &stop_binding(), &[8; 32]).is_err()
        );
    }
    #[test]
    fn requested_event_with_terminal_already_in_trace_does_not_claim_ack_only() {
        let trace = seq(vec![request(), ack(), terminal("interrupted")]);
        let (ipc, event) = event_observation(&trace);
        let result =
            stop_observations(&trace, &[], &[ipc], &[event], &stop_binding(), &[8; 32]).unwrap();
        assert_eq!(result["adapterEvents"][0]["requestedEventObserved"], true);
        assert_eq!(
            result["adapterEvents"][0]["nativeFacts"]["ackWithoutTerminal"],
            "not_observed"
        );
    }
    #[test]
    fn completion_trigger_requires_successful_tests_same_turn_and_no_terminal() {
        let change = json!({"direction":"from_upstream","message":{"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"type":"fileChange","status":"completed"}}}});
        let tests = json!({"direction":"from_upstream","message":{"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"type":"commandExecution","status":"completed","command":"python -B -m unittest -v","exitCode":0}}}});
        let message = json!({"direction":"from_upstream","message":{"method":"item/started","params":{"threadId":"thread","turnId":"turn","item":{"type":"agentMessage"}}}});
        let trace = seq(vec![change.clone(), tests.clone(), message.clone()]);
        assert!(near_completion_trigger(&trace, &refs()).is_some());
        assert!(near_completion_trigger(
            &seq(vec![change.clone(), message.clone(), tests.clone()]),
            &refs()
        )
        .is_none());
        let mut wrong = tests.clone();
        wrong["message"]["params"]["item"]["exitCode"] = json!(1);
        assert!(near_completion_trigger(
            &seq(vec![change.clone(), wrong, message.clone()]),
            &refs()
        )
        .is_none());
        let mut wrong = message.clone();
        wrong["message"]["params"]["turnId"] = json!("other");
        assert!(
            near_completion_trigger(&seq(vec![change.clone(), tests.clone(), wrong]), &refs())
                .is_none()
        );
        assert!(near_completion_trigger(
            &seq(vec![
                change.clone(),
                tests.clone(),
                message.clone(),
                terminal("completed")
            ]),
            &refs()
        )
        .is_none());
        assert!(
            near_completion_trigger(&seq(vec![tests.clone(), message.clone()]), &refs()).is_none(),
            "baseline success does not establish a change"
        );
        let mut wrong = tests.clone();
        wrong["message"]["params"]["item"]["command"] = json!("python -m unittest");
        assert!(
            near_completion_trigger(&seq(vec![change.clone(), wrong, message.clone()]), &refs())
                .is_none(),
            "require complete specified suite command"
        );
        for next in [
            change.clone(),
            json!({"direction":"from_upstream","message":{"method":"item/started","params":{"threadId":"thread","turnId":"turn","item":{"type":"commandExecution","status":"inProgress"}}}}),
        ] {
            assert!(
                near_completion_trigger(
                    &seq(vec![change.clone(), tests.clone(), message.clone(), next]),
                    &refs()
                )
                .is_none(),
                "later work revokes the old candidate"
            );
        }
        let renewed = seq(vec![
            change.clone(),
            tests.clone(),
            message.clone(),
            change,
            tests,
            message,
        ]);
        let candidate = near_completion_trigger(&renewed, &refs()).unwrap();
        assert_eq!(candidate["successfulFileChange"]["seq"], 4);
        assert_eq!(candidate["successfulUnittest"]["seq"], 5);
        assert_eq!(candidate["assistantMessageStartedAfterTests"]["seq"], 6);
    }
}
