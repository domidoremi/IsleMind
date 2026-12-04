//! Independent, read-only stop-matrix acceptance over captured encrypted-chain
//! evidence. The fixture capture runner is the targeted `offline_chain` tests;
//! this verifier never starts an Agent or accepts an approval.
#[path = "codex_stop_conformance/evidence.rs"]
mod evidence;
use anyhow::{ensure, Context, Result};
use evidence::{classify, overlap_observed, Binding, StopFacts};
use serde_json::{json, Value};
use std::path::Path;

fn read(directory: &Path, name: &str) -> Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(
        directory.join(name),
    )?)?)
}
fn text(value: &Value, key: &str) -> Result<String> {
    Ok(value[key]
        .as_str()
        .with_context(|| format!("missing {key}"))?
        .into())
}
fn binding(command: &Value, refs: &Value) -> Result<Binding> {
    ensure!(
        refs["commandId"] == command["commandId"],
        "reference command mismatch"
    );
    Ok(Binding {
        command_id: text(command, "commandId")?,
        digest: serde_json::from_value(command["commandDigest"].clone())?,
        attempt: text(refs, "dispatchAttemptId")?,
        epoch: text(refs, "runtimeEpoch")?,
        thread: text(refs, "upstreamSessionId")?,
        turn: text(refs, "upstreamTurnId")?,
    })
}
fn verify_interrupt_target(command: &Value, bridge_turn: &Value, refs: &Value) -> Result<()> {
    let command_id = text(command, "commandId")?;
    let command_digest: Vec<u8> = serde_json::from_value(command["commandDigest"].clone())?;
    let command_turn = text(&command["body"]["interruptTurn"]["payload"], "turnId")?;
    let bridge_turn = bridge_turn.as_str().context("missing bridge turn")?;
    ensure!(
        !command_id.is_empty()
            && command_digest.len() == 32
            && !command_turn.is_empty()
            && !bridge_turn.is_empty()
            && command_turn == bridge_turn,
        "stop command bridge turn mismatch"
    );
    let target_epoch = text(&command["body"]["interruptTurn"]["target"], "runtimeEpoch")?;
    let refs_epoch = text(refs, "runtimeEpoch")?;
    let target_session = text(&command["body"]["interruptTurn"]["target"], "sessionId")?;
    let refs_session = text(refs, "sessionId")?;
    ensure!(
        !target_epoch.is_empty()
            && target_epoch == refs_epoch
            && !target_session.is_empty()
            && target_session == refs_session,
        "stop command runtime target mismatch"
    );
    Ok(())
}
fn verify_send_target(command: &Value, refs: &Value, attempt: &Value) -> Result<()> {
    let command_id = text(command, "commandId")?;
    let command_digest: Vec<u8> = serde_json::from_value(command["commandDigest"].clone())?;
    let refs_command_id = text(refs, "commandId")?;
    let dispatch_attempt = text(refs, "dispatchAttemptId")?;
    let attempt = attempt.as_str().context("missing send attempt")?;
    ensure!(
        !command_id.is_empty()
            && command_digest.len() == 32
            && command_id == refs_command_id
            && !attempt.is_empty()
            && attempt == dispatch_attempt,
        "send command reference mismatch"
    );
    let target_epoch = text(&command["body"]["sendMessage"]["target"], "runtimeEpoch")?;
    let refs_epoch = text(refs, "runtimeEpoch")?;
    let target_session = text(&command["body"]["sendMessage"]["target"], "sessionId")?;
    let refs_session = text(refs, "sessionId")?;
    let native_thread = text(refs, "upstreamSessionId")?;
    let native_turn = text(refs, "upstreamTurnId")?;
    ensure!(
        !target_epoch.is_empty()
            && target_epoch == refs_epoch
            && !target_session.is_empty()
            && target_session == refs_session
            && !native_thread.is_empty()
            && !native_turn.is_empty(),
        "send command runtime target mismatch"
    );
    Ok(())
}
fn require_case_window(
    name: &str,
    verdict: evidence::Verdict,
    request: usize,
    ack: Option<usize>,
    terminal: Option<usize>,
    terminal_status: Option<&str>,
) -> Result<()> {
    match name {
        "active-interrupt" => ensure!(
            verdict == evidence::Verdict::Stopped
                && ack
                    .zip(terminal)
                    .is_some_and(|(ack, terminal)| request < ack && ack < terminal)
                && terminal_status == Some("interrupted"),
            "active interrupt scenario requires request, ACK, and matching interrupted terminal"
        ),
        "complete-before-ack" => ensure!(
            verdict == evidence::Verdict::AlreadyTerminal
                && terminal.is_some_and(|terminal| request < terminal)
                && terminal
                    .zip(ack)
                    .is_some_and(|(terminal, ack)| terminal < ack)
                && terminal_status == Some("completed"),
            "complete-before-ACK scenario requires the matching completion before its ACK"
        ),
        "complete-after-ack" => ensure!(
            verdict == evidence::Verdict::AlreadyTerminal
                && ack.is_some_and(|ack| request < ack)
                && ack
                    .zip(terminal)
                    .is_some_and(|(ack, terminal)| ack < terminal)
                && terminal_status == Some("completed"),
            "complete-after-ACK scenario requires ACK before the matching completion"
        ),
        "ack-only" => ensure!(
            verdict == evidence::Verdict::Requested && ack.is_some() && terminal.is_none(),
            "ACK-only scenario requires an ACK and no terminal event"
        ),
        _ => anyhow::bail!("unknown stop scenario {name}"),
    }
    Ok(())
}
fn index(value: &Value, length: usize) -> Result<Option<usize>> {
    if value.is_null() {
        return Ok(None);
    }
    let index = usize::try_from(value.as_u64().context("trace index integer")?)?;
    ensure!(index < length, "trace index out of bounds");
    Ok(Some(index))
}
fn verify_case(directory: &Path, name: &str) -> Result<Value> {
    let capture = read(directory, &format!("{name}.json"))?;
    let trace = read(directory, &format!("{name}-native.json"))?;
    verify_case_capture(
        &capture,
        trace.as_array().context("native trace array")?,
        name,
    )
}
fn verify_case_capture(capture: &Value, trace: &[Value], name: &str) -> Result<Value> {
    ensure!(
        capture["scope"] == "offline-fixture-only" && capture["acceptedL2AndM1"] == false,
        "fixture provenance and compatibility boundary required"
    );
    verify_interrupt_target(
        &capture["stopCommand"],
        &capture["bridgeTurn"],
        &capture["stopRefs"],
    )?;
    verify_send_target(
        &capture["sendCommand"],
        &capture["sendRefs"],
        &capture["sendAttempt"],
    )?;
    ensure!(
        binding(&capture["sendCommand"], &capture["sendRefs"])?
            == binding_from_receipt(&capture["originalReceipt"], &capture["sendRefs"])?,
        "original send receipt command binding mismatch"
    );
    ensure!(
        capture["sendRefs"]["runtimeEpoch"] == capture["stopRefs"]["runtimeEpoch"]
            && capture["sendRefs"]["sessionId"] == capture["stopRefs"]["sessionId"]
            && capture["sendRefs"]["upstreamSessionId"] == capture["stopRefs"]["upstreamSessionId"]
            && capture["sendRefs"]["upstreamTurnId"] == capture["stopRefs"]["upstreamTurnId"],
        "stop target is not bound to the original send turn"
    );
    let start_requests: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "to_fixture" && row["message"]["method"] == "turn/start"
        })
        .collect();
    ensure!(
        start_requests.len() == 1,
        "expected one native start for send"
    );
    let (start_request_index, start_request) = start_requests[0];
    ensure!(
        !start_request["message"]["id"].is_null(),
        "native turn/start request ID missing"
    );
    let start_responses: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_fixture"
                && row["message"]["id"] == start_request["message"]["id"]
                && row["message"]["method"].is_null()
        })
        .collect();
    ensure!(
        start_responses.len() == 1,
        "expected exactly one native turn/start response"
    );
    let (start_response_index, start_response) = start_responses[0];
    ensure!(
        start_request["message"]["params"]["threadId"] == capture["stopRefs"]["upstreamSessionId"]
            && start_response["message"]["result"]["turn"]["id"]
                == capture["stopRefs"]["upstreamTurnId"],
        "send refs do not match the native turn/start"
    );
    let binding = binding(&capture["stopCommand"], &capture["stopRefs"])?;
    let observed = binding_from_receipt(&capture["stopReceipt"], &capture["recoveredRefs"])?;
    ensure!(
        capture["stopAttempt"] == binding.attempt
            && capture["stopRefs"] == capture["recoveredRefs"],
        "dispatch attempt changed after recovery"
    );
    ensure!(
        capture["stopReceipt"] == capture["recoveredReceipt"]
            && capture["originalReceipt"] == capture["originalReceiptAfterRecovery"]
            && capture["newNoiseHandshake"] == true
            && capture["originalWriteResubmitted"] == false,
        "query/reconnect invariants"
    );
    let request_index =
        index(&capture["nativeRequestIndex"], trace.len())?.context("native interrupt request")?;
    ensure!(
        start_request_index < start_response_index && start_response_index < request_index,
        "native turn/start must resolve before interrupt"
    );
    let request = &trace[request_index];
    ensure!(
        request["direction"] == "to_fixture"
            && request["message"]["method"] == "turn/interrupt"
            && request["message"]["params"]["threadId"] == binding.thread
            && request["message"]["params"]["turnId"] == binding.turn,
        "native interrupt target mismatch"
    );
    let ack_index = index(&capture["nativeAckIndex"], trace.len())?;
    if let Some(ack) = ack_index {
        ensure!(
            ack > request_index
                && trace[ack]["direction"] == "from_fixture"
                && trace[ack]["message"]["id"] == request["message"]["id"]
                && trace[ack]["message"]["result"].is_object(),
            "native ACK correlation"
        );
    }
    let terminal_index = index(&capture["nativeTerminalIndex"], trace.len())?;
    let terminal_status =
        terminal_index.map(|index| &trace[index]["message"]["params"]["turn"]["status"]);
    if let Some(terminal) = terminal_index {
        ensure!(
            trace[terminal]["direction"] == "from_fixture"
                && trace[terminal]["message"]["method"] == "turn/completed"
                && trace[terminal]["message"]["params"]["threadId"] == binding.thread
                && trace[terminal]["message"]["params"]["turn"]["id"] == binding.turn,
            "native terminal target mismatch"
        );
    }
    let matching_terminal_indices: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_fixture"
                && row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["threadId"] == binding.thread
                && row["message"]["params"]["turn"]["id"] == binding.turn
        })
        .map(|(index, _)| index)
        .collect();
    ensure!(
        matching_terminal_indices.as_slice() == terminal_index.as_slice(),
        "native terminal index must identify the only completion for the stop target"
    );
    let facts = StopFacts {
        binding: &binding,
        observed_binding: Some(&observed),
        receipt_status: serde_json::from_value(capture["stopReceipt"]["status"].clone())?,
        interrupt_outcome: serde_json::from_value(
            capture["stopReceipt"]["interruptOutcome"].clone(),
        )?,
        terminal_status: terminal_status.and_then(Value::as_str),
        native_interrupt_index: Some(request_index),
        native_terminal_index: terminal_index,
        native_ack_index: ack_index,
    };
    let verdict = classify(&facts);
    ensure!(
        capture["verdict"] == verdict.label() && verdict != evidence::Verdict::Invalid,
        "recorded verdict conflicts with native terminal evidence"
    );
    ensure!(
        capture["overlapObserved"] == overlap_observed(&facts),
        "unobserved overlap claimed"
    );
    require_case_window(
        name,
        verdict,
        request_index,
        ack_index,
        terminal_index,
        terminal_status.and_then(Value::as_str),
    )?;
    if name == "ack-only" {
        ensure!(
            !trace
                .iter()
                .any(|row| row["message"]["method"] == "turn/completed"),
            "hidden ACK-only terminal"
        );
    }
    ensure!(
        trace
            .iter()
            .filter(|row| row["message"]["method"] == "turn/start")
            .count()
            == 1
            && trace
                .iter()
                .filter(|row| row["message"]["method"] == "turn/interrupt")
                .count()
                == 1,
        "recovery must not duplicate upstream writes"
    );
    Ok(
        json!({"case":name,"verdict":verdict.label(),"completionStopOverlapObserved":overlap_observed(&facts),"source":"offline-fixture-only"}),
    )
}
fn binding_from_receipt(receipt: &Value, refs: &Value) -> Result<Binding> {
    ensure!(
        text(receipt, "sessionId")? == text(refs, "sessionId")?,
        "receipt session mismatch"
    );
    binding(receipt, refs)
}
fn verify_old_turn_capture(capture: &Value, trace: &[Value]) -> Result<Value> {
    ensure!(
        capture["scope"] == "offline-fixture-only" && capture["acceptedL2AndM1"] == false,
        "fixture scope required"
    );
    verify_send_target(
        &capture["firstCommand"],
        &capture["firstRefs"],
        &capture["firstAttempt"],
    )?;
    verify_send_target(
        &capture["secondCommand"],
        &capture["secondRefs"],
        &capture["secondAttempt"],
    )?;
    verify_interrupt_target(
        &capture["naturalStopCommand"],
        &capture["firstBridgeTurn"],
        &capture["firstRefs"],
    )?;
    verify_interrupt_target(
        &capture["oldStopCommand"],
        &capture["firstBridgeTurn"],
        &capture["firstRefs"],
    )?;
    ensure!(
        text(&capture["naturalStopCommand"], "commandId")?
            == text(&capture["naturalStopReceipt"], "commandId")?
            && serde_json::from_value::<Vec<u8>>(
                capture["naturalStopCommand"]["commandDigest"].clone(),
            )?
            .len()
                == 32
            && capture["naturalStopCommand"]["commandDigest"]
                == capture["naturalStopReceipt"]["commandDigest"]
            && capture["naturalStopReceipt"]["sessionId"] == capture["firstRefs"]["sessionId"],
        "natural stop receipt command binding mismatch"
    );
    ensure!(
        capture["naturalStopReceipt"]["status"] == 5
            && capture["naturalStopReceipt"]["interruptOutcome"] == 3
            && capture["naturalStopDispatched"] == false,
        "natural completion must produce local ALREADY_TERMINAL"
    );
    ensure!(
        capture["oldStopCommand"]["body"]["interruptTurn"]["payload"]["turnId"]
            == capture["naturalStopCommand"]["body"]["interruptTurn"]["payload"]["turnId"]
            && capture["oldStopCommand"]["body"]["interruptTurn"]["payload"]["turnId"]
                != capture["secondBridgeTurn"]
            && capture["secondAttempt"].as_str().is_some_and(|attempt| {
                !attempt.is_empty() && capture["firstAttempt"] != attempt
            }),
        "old and new bridge turn separation"
    );
    ensure!(
        capture["newTurnUnchangedAfterOldStop"] == true
            && capture["oldStopError"]
                .as_str()
                .is_some_and(|error| error.contains("stop turn mismatch"))
            && capture["originalWriteResubmitted"] == false,
        "old turn fence evidence"
    );
    let starts: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "to_fixture" && row["message"]["method"] == "turn/start"
        })
        .collect();
    let interrupts: Vec<_> = trace
        .iter()
        .filter(|row| {
            row["direction"] == "to_fixture" && row["message"]["method"] == "turn/interrupt"
        })
        .collect();
    ensure!(starts.len() == 2, "expected exactly two native turn starts");
    let native_start = |start: &(usize, &Value)| -> Result<(String, String, usize)> {
        let (request_index, request) = *start;
        let id = &request["message"]["id"];
        let response_index = trace
            .iter()
            .position(|row| {
                row["direction"] == "from_fixture"
                    && row["message"]["id"] == *id
                    && row["message"]["result"]["turn"]["id"].is_string()
            })
            .context("turn/start response missing")?;
        ensure!(request_index < response_index, "turn/start response order");
        Ok((
            text(&trace[response_index]["message"]["result"]["turn"], "id")?,
            text(&request["message"]["params"], "threadId")?,
            response_index,
        ))
    };
    let (first_native_turn, first_native_thread, first_start_response) = native_start(&starts[0])?;
    let (second_native_turn, second_native_thread, second_start_response) =
        native_start(&starts[1])?;
    ensure!(
        first_native_thread == text(&capture["firstRefs"], "upstreamSessionId")?
            && first_native_turn == text(&capture["firstRefs"], "upstreamTurnId")?,
        "first send refs do not match its native turn/start"
    );
    let first_terminal: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_fixture"
                && row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["threadId"] == first_native_thread
                && row["message"]["params"]["turn"]["id"] == first_native_turn
        })
        .collect();
    ensure!(
        first_terminal.len() == 1
            && first_terminal[0].1["message"]["params"]["turn"]["status"] == "completed"
            && first_start_response < first_terminal[0].0
            && first_terminal[0].0 < starts[1].0,
        "natural ALREADY_TERMINAL requires matching completed native turn before the next turn"
    );
    ensure!(
        second_native_thread == first_native_thread
            && second_native_turn != first_native_turn
            && second_native_thread == text(&capture["secondRefs"], "upstreamSessionId")?
            && second_native_turn == text(&capture["secondRefs"], "upstreamTurnId")?
            && capture["firstRefs"]["runtimeEpoch"] == capture["secondRefs"]["runtimeEpoch"]
            && capture["firstRefs"]["sessionId"] == capture["secondRefs"]["sessionId"],
        "new stop command must target the second bridge turn in the same runtime session"
    );
    verify_interrupt_target(
        &capture["newTurnStopCommand"],
        &capture["secondBridgeTurn"],
        &capture["secondRefs"],
    )?;
    ensure!(
        interrupts.len() == 1
            && interrupts[0]["message"]["params"]["threadId"] == second_native_thread
            && interrupts[0]["message"]["params"]["turnId"] == second_native_turn
            && second_start_response
                < trace
                    .iter()
                    .position(|row| {
                        row["direction"] == "to_fixture"
                            && row["message"]["method"] == "turn/interrupt"
                    })
                    .context("second turn interrupt missing")?,
        "only the new native turn may be interrupted"
    );
    Ok(
        json!({"case":"natural-before-stop-and-old-turn","naturalVerdict":"ALREADY_TERMINAL","oldTurnRejected":true,"newTurnUnaffected":true,"source":"offline-fixture-only"}),
    )
}
fn verify_old_turn(directory: &Path) -> Result<Value> {
    let name = "natural-before-stop-and-old-turn";
    let capture = read(directory, &format!("{name}.json"))?;
    let trace = read(directory, &format!("{name}-native.json"))?;
    verify_old_turn_capture(&capture, trace.as_array().context("native trace array")?)
}
fn main() -> Result<()> {
    let arguments: Vec<_> = std::env::args().skip(1).collect();
    ensure!(arguments.len() == 3 && arguments[2] == "--offline-fixture",
        "usage: codex_stop_conformance CAPTURE_DIRECTORY NEW_RESULT.json --offline-fixture; no real Agent is started");
    let input = Path::new(&arguments[0]);
    let output = Path::new(&arguments[1]);
    ensure!(
        input.is_dir() && !output.exists(),
        "existing capture directory and new result path required"
    );
    let mut cases = Vec::new();
    for name in [
        "active-interrupt",
        "complete-after-ack",
        "complete-before-ack",
        "ack-only",
    ] {
        cases.push(verify_case(input, name).with_context(|| format!("case {name}"))?);
    }
    cases.push(verify_old_turn(input)?);
    let result = json!({"schema":"islemind.stop-matrix.fixture-verification.v1","cases":cases,
        "agentOrModelStarted":false,"realMatrixCoverage":"not_run","realAgentSessionsCreated":0,
        "acceptedL2AndM1":false,"compatibilityPassed":0,"corePassed":0});
    std::fs::write(output, serde_json::to_vec_pretty(&result)?)?;
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stop_command(id: &str, bridge_turn: &str, epoch: &str, session: &str) -> Value {
        let digest = vec![7_u8; 32];
        json!({"commandId":id,"commandDigest":digest,"body":{"interruptTurn":{"payload":{"turnId":bridge_turn},
            "target":{"runtimeEpoch":epoch,"sessionId":session}}}})
    }

    fn send_command(id: &str, epoch: &str, session: &str) -> Value {
        let digest = vec![8_u8; 32];
        json!({"commandId":id,"commandDigest":digest,"body":{"sendMessage":{"target":{"runtimeEpoch":epoch,"sessionId":session}}}})
    }

    fn active_interrupt_case() -> (Value, Vec<Value>) {
        let send = send_command("send-command", "epoch", "session");
        let stop = stop_command("stop-command", "bridge-turn", "epoch", "session");
        let send_receipt = json!({"commandId":"send-command","commandDigest":send["commandDigest"],
            "sessionId":"session","status":10,"interruptOutcome":0});
        let stop_receipt = json!({"commandId":"stop-command","commandDigest":stop["commandDigest"],
            "sessionId":"session","status":5,"interruptOutcome":2});
        let send_refs = json!({"commandId":"send-command","dispatchAttemptId":"send-attempt",
            "runtimeEpoch":"epoch","sessionId":"session","upstreamSessionId":"native-thread",
            "upstreamTurnId":"native-turn"});
        let stop_refs = json!({"commandId":"stop-command","dispatchAttemptId":"stop-attempt",
            "runtimeEpoch":"epoch","sessionId":"session","upstreamSessionId":"native-thread",
            "upstreamTurnId":"native-turn"});
        let capture = json!({
            "scope":"offline-fixture-only","acceptedL2AndM1":false,"bridgeTurn":"bridge-turn",
            "sendCommand":send,"sendRefs":send_refs,"sendAttempt":"send-attempt",
            "stopCommand":stop,"stopRefs":stop_refs,"stopAttempt":"stop-attempt",
            "stopReceipt":stop_receipt,"recoveredReceipt":stop_receipt,"recoveredRefs":stop_refs,
            "originalReceipt":send_receipt,"originalReceiptAfterRecovery":send_receipt,
            "newNoiseHandshake":true,"originalWriteResubmitted":false,
            "nativeRequestIndex":2,"nativeAckIndex":3,"nativeTerminalIndex":4,
            "verdict":"STOPPED","overlapObserved":false
        });
        let trace = vec![
            json!({"direction":"to_fixture","message":{"id":"start","method":"turn/start",
                "params":{"threadId":"native-thread"}}}),
            json!({"direction":"from_fixture","message":{"id":"start","result":{"turn":{"id":"native-turn"}}}}),
            json!({"direction":"to_fixture","message":{"id":"interrupt","method":"turn/interrupt",
                "params":{"threadId":"native-thread","turnId":"native-turn"}}}),
            json!({"direction":"from_fixture","message":{"id":"interrupt","result":{}}}),
            json!({"direction":"from_fixture","message":{"method":"turn/completed","params":{"threadId":"native-thread",
                "turn":{"id":"native-turn","status":"interrupted"}}}}),
        ];
        (capture, trace)
    }

    fn old_turn_case() -> (Value, Vec<Value>) {
        let first_refs = json!({"commandId":"send-command-1","dispatchAttemptId":"attempt-1",
            "runtimeEpoch":"epoch-1","sessionId":"session-1","upstreamSessionId":"native-thread",
            "upstreamTurnId":"native-turn-1"});
        let natural_stop = stop_command("natural-stop", "bridge-turn-1", "epoch-1", "session-1");
        let natural_stop_digest = natural_stop["commandDigest"].clone();
        let old_stop = stop_command("old-stop", "bridge-turn-1", "epoch-1", "session-1");
        let capture = json!({
            "scope":"offline-fixture-only","acceptedL2AndM1":false,
            "firstCommand":send_command("send-command-1", "epoch-1", "session-1"),
            "firstAttempt":"attempt-1","firstBridgeTurn":"bridge-turn-1","firstRefs":first_refs,
            "naturalStopCommand":natural_stop,
            "naturalStopReceipt":{"commandId":"natural-stop","commandDigest":natural_stop_digest,"sessionId":"session-1",
                "status":5,"interruptOutcome":3},
            "naturalStopDispatched":false,
            "secondCommand":send_command("send-command-2", "epoch-1", "session-1"),
            "secondRefs":{"commandId":"send-command-2","dispatchAttemptId":"attempt-2",
                "runtimeEpoch":"epoch-1","sessionId":"session-1","upstreamSessionId":"native-thread",
                "upstreamTurnId":"native-turn-2"},
            "secondAttempt":"attempt-2","secondBridgeTurn":"bridge-turn-2",
            "oldStopCommand":old_stop,"oldStopError":"stop turn mismatch",
            "newTurnUnchangedAfterOldStop":true,"originalWriteResubmitted":false,
            "newTurnStopCommand":stop_command("new-stop", "bridge-turn-2", "epoch-1", "session-1")
        });
        let trace = vec![
            json!({"direction":"to_fixture","message":{"id":"start-1","method":"turn/start",
                "params":{"threadId":"native-thread"}}}),
            json!({"direction":"from_fixture","message":{"id":"start-1","result":{"turn":{"id":"native-turn-1"}}}}),
            json!({"direction":"from_fixture","message":{"method":"turn/completed","params":{"threadId":"native-thread",
                "turn":{"id":"native-turn-1","status":"completed"}}}}),
            json!({"direction":"to_fixture","message":{"id":"start-2","method":"turn/start",
                "params":{"threadId":"native-thread"}}}),
            json!({"direction":"from_fixture","message":{"id":"start-2","result":{"turn":{"id":"native-turn-2"}}}}),
            json!({"direction":"to_fixture","message":{"id":"interrupt-2","method":"turn/interrupt",
                "params":{"threadId":"native-thread","turnId":"native-turn-2"}}}),
        ];
        (capture, trace)
    }

    #[test]
    fn scenario_names_require_their_exact_terminal_window() {
        assert!(require_case_window(
            "active-interrupt",
            evidence::Verdict::Requested,
            1,
            Some(2),
            None,
            None
        )
        .is_err());
        assert!(require_case_window(
            "complete-after-ack",
            evidence::Verdict::AlreadyTerminal,
            1,
            None,
            Some(2),
            Some("completed")
        )
        .is_err());
        assert!(require_case_window(
            "complete-before-ack",
            evidence::Verdict::AlreadyTerminal,
            1,
            Some(2),
            Some(3),
            Some("completed")
        )
        .is_err());
        assert!(require_case_window(
            "complete-after-ack",
            evidence::Verdict::AlreadyTerminal,
            1,
            Some(2),
            Some(3),
            Some("interrupted")
        )
        .is_err());
    }

    #[test]
    fn interrupt_command_must_match_bridge_turn_and_runtime_target() {
        let command = stop_command("stop", "bridge-turn", "epoch", "session");
        let refs = json!({"runtimeEpoch":"epoch","sessionId":"session"});
        assert!(verify_interrupt_target(&command, &json!("bridge-turn"), &refs).is_ok());
        assert!(verify_interrupt_target(&command, &json!("other-turn"), &refs).is_err());
        assert!(verify_interrupt_target(&command, &Value::Null, &refs).is_err());
        let wrong_epoch = json!({"runtimeEpoch":"other-epoch","sessionId":"session"});
        assert!(verify_interrupt_target(&command, &json!("bridge-turn"), &wrong_epoch).is_err());
        let missing_turn = stop_command("stop", "", "epoch", "session");
        assert!(verify_interrupt_target(&missing_turn, &json!(""), &refs).is_err());
    }

    #[test]
    fn natural_terminal_requires_the_exact_native_turn_and_completed_status() {
        let (capture, trace) = old_turn_case();
        assert!(verify_old_turn_capture(&capture, &trace).is_ok());

        let missing_terminal: Vec<_> = trace
            .iter()
            .filter(|row| row["message"]["method"] != "turn/completed")
            .cloned()
            .collect();
        assert!(verify_old_turn_capture(&capture, &missing_terminal).is_err());

        let mut wrong_turn = trace.clone();
        wrong_turn[2]["message"]["params"]["turn"]["id"] = json!("another-turn");
        assert!(verify_old_turn_capture(&capture, &wrong_turn).is_err());

        let mut nonterminal = trace;
        nonterminal[2]["message"]["params"]["turn"]["status"] = json!("inProgress");
        assert!(verify_old_turn_capture(&capture, &nonterminal).is_err());
    }

    #[test]
    fn old_stop_must_stay_bound_to_the_first_turn() {
        let (mut capture, trace) = old_turn_case();
        capture["oldStopCommand"]["body"]["interruptTurn"]["payload"]["turnId"] =
            json!("bridge-turn-2");
        assert!(verify_old_turn_capture(&capture, &trace).is_err());

        let (mut capture, trace) = old_turn_case();
        capture["naturalStopCommand"]["body"]["interruptTurn"]["target"]["runtimeEpoch"] =
            json!("other-epoch");
        assert!(verify_old_turn_capture(&capture, &trace).is_err());

        let (mut capture, trace) = old_turn_case();
        capture["firstCommand"]["commandDigest"] = Value::Null;
        assert!(verify_old_turn_capture(&capture, &trace).is_err());
    }

    #[test]
    fn recovery_requires_the_original_send_receipt_binding() {
        let (capture, trace) = active_interrupt_case();
        assert!(verify_case_capture(&capture, &trace, "active-interrupt").is_ok());

        let mut missing = capture.clone();
        missing["originalReceipt"] = Value::Null;
        missing["originalReceiptAfterRecovery"] = Value::Null;
        assert!(verify_case_capture(&missing, &trace, "active-interrupt").is_err());

        for (field, value) in [
            ("commandId", json!("another-command")),
            ("commandDigest", json!(vec![9_u8; 32])),
            ("sessionId", json!("another-session")),
        ] {
            let mut mismatched = capture.clone();
            mismatched["originalReceipt"][field] = value.clone();
            mismatched["originalReceiptAfterRecovery"][field] = value;
            assert!(
                verify_case_capture(&mismatched, &trace, "active-interrupt").is_err(),
                "accepted an original send receipt with a mismatched {field}"
            );
        }
    }

    #[test]
    fn stop_receipt_requires_the_native_reference_session() {
        let (capture, trace) = active_interrupt_case();
        assert!(verify_case_capture(&capture, &trace, "active-interrupt").is_ok());
        for session in [Value::Null, json!("another-session")] {
            let mut mismatched = capture.clone();
            mismatched["stopReceipt"]["sessionId"] = session.clone();
            mismatched["recoveredReceipt"]["sessionId"] = session;
            assert!(verify_case_capture(&mismatched, &trace, "active-interrupt").is_err());
        }
    }

    #[test]
    fn native_start_requires_one_response_between_start_and_interrupt() {
        let (capture, trace) = active_interrupt_case();
        assert!(verify_case_capture(&capture, &trace, "active-interrupt").is_ok());

        let mut response_before_request = trace.clone();
        response_before_request.swap(0, 1);
        assert!(
            verify_case_capture(&capture, &response_before_request, "active-interrupt").is_err()
        );

        let mut response_after_interrupt = trace.clone();
        response_after_interrupt.swap(1, 2);
        let mut reordered = capture.clone();
        reordered["nativeRequestIndex"] = json!(1);
        assert!(
            verify_case_capture(&reordered, &response_after_interrupt, "active-interrupt").is_err()
        );

        let mut duplicate_response = trace.clone();
        duplicate_response.push(trace[1].clone());
        assert!(verify_case_capture(&capture, &duplicate_response, "active-interrupt").is_err());
    }
}
