//! Correctly distinguish native write/ACK facts from Phone receipt states.
//! Historical window fields are retained verbatim; no trace is reordered.
use anyhow::{ensure, Context, Result};
use desktop_link_protocol::{
    adapter_command, adapter_envelope, adapter_reply, remote_command, AdapterEnvelope,
    AdapterReply, CommandReceipt, RemoteCommand,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

pub fn windows(historical: &Value, observations: &Value) -> Result<Value> {
    let phone = observations["phone"]
        .as_array()
        .context("Phone observations")?;
    let events = observations["adapterEvents"]
        .as_array()
        .context("Adapter observations")?;
    let mut pre_ack = 0;
    let mut requested_without_terminal = 0;
    for sample in phone {
        let receipt: CommandReceipt = serde_json::from_value(sample["receipt"].clone())?;
        let facts = &sample["nativeFacts"];
        // REQUESTED is application evidence for an interrupt ACK, not evidence
        // that a write merely happened. Never relabel DISPATCHING as REQUESTED.
        ensure!(
            receipt.interrupt_outcome != 1 || facts["ackInCheckpoint"] == true,
            "Phone REQUESTED precedes native ACK"
        );
        if receipt.status == 2
            && receipt.interrupt_outcome == 0
            && facts["requestWrittenBeforeAck"] == "observed"
        {
            pre_ack += 1;
        }
        if receipt.status < 5
            && receipt.interrupt_outcome == 1
            && facts["ackWithoutTerminal"] == "observed"
        {
            requested_without_terminal += 1;
        }
    }
    let ipc_ack_only = events
        .iter()
        .filter(|event| {
            event["requestedEventObserved"] == true
                && event["nativeFacts"]["ackWithoutTerminal"] == "observed"
        })
        .count();
    let observed = |count: usize| {
        if count > 0 {
            "observed"
        } else {
            "not_observed"
        }
    };
    Ok(json!({
        "schema":"islemind.stop-window-contract.v2",
        "historicalFieldsUnchanged":historical,
        "preAckPhoneDispatchWithNativeWrite":observed(pre_ack),
        "preAckPhoneSamples":pre_ack,
        "postAckPhoneRequestedWithoutTerminal":observed(requested_without_terminal),
        "postAckPhoneSamples":requested_without_terminal,
        "postAckAdapterEventWithoutTerminal":observed(ipc_ack_only),
        "postAckAdapterEvents":ipc_ack_only,
        "completeBeforeAck":historical["completeBeforeAck"],
        "completeAfterAck":historical["completeAfterAck"],
        "legacyPreAckRequestedRequirement":"inconsistent-with-ACK-backed-REQUESTED",
        "completeBeforeAckRequiredByPinnedRuntime":false,
        "completeBeforeAckContract":"Codex 0.172.0 emits a registered interrupt ACK before its terminal notification; the legacy window is retained as history, not a required normal success path.",
        "fullStopMatrixAcceptancePassed":false,
        "note":"Pre-ACK dispatch and post-ACK requested are separate states. Adapter events never count as Phone samples. Natural completion order still needs genuine captured evidence."
    }))
}

pub fn audit(capture: &Path, output: &Path) -> Result<()> {
    ensure!(
        capture.is_absolute() && output.is_absolute(),
        "absolute audit paths"
    );
    ensure!(!output.exists(), "new audit result required");
    let evidence: Value = serde_json::from_slice(&std::fs::read(
        capture.join("stop-evidence-before-reconnect.json"),
    )?)?;
    let recovered: Value = serde_json::from_slice(&std::fs::read(
        capture.join("stop-evidence-after-reconnect.json"),
    )?)?;
    ensure!(evidence == recovered, "reconnect evidence changed");
    let command: RemoteCommand = serde_json::from_value(evidence["command"].clone())?;
    let receipt: CommandReceipt = serde_json::from_value(evidence["receipt"].clone())?;
    let binding: AdapterReply = serde_json::from_value(evidence["ipcNativeRefs"].clone())?;
    ensure!(
        desktop_link_protocol::command_digest(&command) == command.command_digest
            && desktop_link_protocol::target_digest(&command)? == receipt.target_digest
            && command.command_id == receipt.command_id
            && command.command_digest == receipt.command_digest
            && command.client_device_id == receipt.client_device_id
            && command.pairing_epoch == receipt.pairing_epoch
            && binding.command_id == receipt.command_id
            && receipt.session_id.as_deref() == Some(binding.session_id.as_str()),
        "captured stop command/receipt binding"
    );
    let trace = complete_rows(&capture.join("native.jsonl"))?;
    let ipc = complete_rows(&capture.join("adapter-ipc.jsonl"))?;
    let phone: Vec<Value> = serde_json::from_slice(&std::fs::read(
        capture.join("stop-receipt-observations.json"),
    )?)?;
    validate_capture(&evidence, &trace, &ipc, &phone)?;
    let observations = super::check::stop_observations(
        &trace,
        &phone,
        &ipc,
        &complete_rows(&capture.join("stop-ipc-observations.jsonl"))?,
        &binding,
        &receipt.command_digest,
    )?;
    let original: Value = serde_json::from_slice(&std::fs::read(capture.join("result.json"))?)?;
    let recomputed = super::check::windows(&trace, &trace, &binding, &receipt)?;
    for field in ["completeBeforeAck", "completeAfterAck"] {
        ensure!(
            original["windows"][field] == recomputed[field],
            "historical natural-completion declaration differs from native trace: {field}"
        );
    }
    let contract = windows(&original["windows"], &observations)?;
    let files = [
        "native.jsonl",
        "adapter-ipc.jsonl",
        "stop-ipc-observations.jsonl",
        "stop-receipt-observations.json",
        "stop-evidence-before-reconnect.json",
        "stop-evidence-after-reconnect.json",
        "result.json",
    ]
    .into_iter()
    .map(|name| {
        let bytes = std::fs::read(capture.join(name))?;
        Ok(json!({"path":capture.join(name),"bytes":bytes.len(),
            "sha256":hex::encode(Sha256::digest(&bytes))}))
    })
    .collect::<Result<Vec<_>>>()?;
    let result = json!({"schema":"islemind.stop-contract-audit.v1",
        "readOnlyHistoricalCaptureAudit":true,"realModelCalls":0,
        "historicalFilesModified":false,"sourceFiles":files,
        "contractWindows":contract,"acceptedL2AndM1":false,
        "compatibilityPassed":0,"corePassed":0});
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output)?;
    file.write_all(&serde_json::to_vec_pretty(&result)?)?;
    println!("Historical stop capture audited without starting a model or changing its receipt");
    Ok(())
}

fn complete_rows(path: &Path) -> Result<Vec<Value>> {
    let bytes = std::fs::read(path)?;
    ensure!(
        bytes.is_empty() || bytes.ends_with(b"\n"),
        "offline trace contains an incomplete final record: {}",
        path.display()
    );
    bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| Ok(serde_json::from_slice(line)?))
        .collect()
}

fn validate_capture(
    evidence: &Value,
    trace: &[Value],
    ipc: &[Value],
    samples: &[Value],
) -> Result<()> {
    let command: RemoteCommand = serde_json::from_value(evidence["command"].clone())?;
    let receipt: CommandReceipt = serde_json::from_value(evidence["receipt"].clone())?;
    let binding: AdapterReply = serde_json::from_value(evidence["ipcNativeRefs"].clone())?;
    let saved: AdapterReply = serde_json::from_value(evidence["nativeRefs"].clone())?;
    let mut expected_saved = binding.clone();
    expected_saved.evidence = None;
    ensure!(
        saved == expected_saved,
        "persisted native refs differ from final IPC reply"
    );
    let Some(remote_command::Body::InterruptTurn(stop)) = command.body else {
        anyhow::bail!("captured command must be InterruptTurn");
    };
    let target = stop.target.context("stop target")?;
    let payload = stop.payload.context("stop payload")?;
    ensure!(
        receipt.operation == 4
            && receipt.status == 5
            && binding.outcome == 3
            && saved.outcome == 3
            && receipt.session_id.as_deref() == Some(target.session_id.as_str())
            && target.runtime_epoch == binding.runtime_epoch
            && saved.command_id == binding.command_id
            && saved.session_id == binding.session_id
            && saved.dispatch_attempt_id == binding.dispatch_attempt_id
            && saved.runtime_epoch == binding.runtime_epoch
            && saved.upstream_session_id == binding.upstream_session_id
            && saved.upstream_turn_id == binding.upstream_turn_id
            && saved.interrupt_outcome == binding.interrupt_outcome
            && receipt.interrupt_outcome == binding.interrupt_outcome,
        "persisted final stop identity or result differs"
    );
    let mut commands = 0;
    let mut final_replies = 0;
    let mut command_index = None;
    let mut final_reply_index = None;
    for (index, row) in ipc.iter().enumerate() {
        ensure!(
            row["seq"].as_u64() == Some(index as u64 + 1),
            "IPC sequence"
        );
        let envelope: AdapterEnvelope = serde_json::from_value(row["envelope"].clone())?;
        match envelope.body {
            Some(adapter_envelope::Body::Command(value))
                if value.command_id == binding.command_id =>
            {
                ensure!(
                    row["direction"] == "to_adapter"
                        && value.session_id == binding.session_id
                        && value.dispatch_attempt_id == binding.dispatch_attempt_id
                        && value.runtime_epoch == binding.runtime_epoch
                        && matches!(value.operation, Some(adapter_command::Operation::InterruptTurn(ref value)) if *value == payload),
                    "actual interrupt IPC command differs"
                );
                commands += 1;
                command_index = Some(index);
            }
            Some(adapter_envelope::Body::Reply(value))
                if value.command_id == binding.command_id =>
            {
                ensure!(
                    row["direction"] == "from_adapter"
                        && value.session_id == binding.session_id
                        && value.dispatch_attempt_id == binding.dispatch_attempt_id
                        && value.runtime_epoch == binding.runtime_epoch,
                    "stop IPC reply direction or identity differs"
                );
                if value == binding {
                    final_replies += 1;
                    final_reply_index = Some(index);
                } else {
                    ensure!(
                        value.outcome == 1
                            || (value.outcome == 3
                                && value.interrupt_outcome == 1
                                && matches!(
                                    value.evidence,
                                    Some(adapter_reply::Evidence::ControlApplied(_))
                                )),
                        "conflicting terminal stop IPC reply"
                    );
                }
            }
            _ => {}
        }
    }
    ensure!(
        commands == 1 && final_replies == 1 && command_index < final_reply_index,
        "unique actual stop IPC required"
    );
    let windows = super::check::windows(trace, trace, &binding, &receipt)?;
    let request = windows["requestIndex"]
        .as_u64()
        .context("native interrupt request")? as usize;
    let ack = windows["ackIndex"]
        .as_u64()
        .context("native interrupt ACK")? as usize;
    let terminal = windows["terminalIndex"]
        .as_u64()
        .context("native terminal")? as usize;
    let request_id = &trace[request]["message"]["id"];
    let responses: Vec<_> = trace
        .iter()
        .filter(|row| {
            row["direction"] == "from_upstream"
                && row["message"].get("id") == Some(request_id)
                && (row["message"].get("method").is_none()
                    || row["message"].get("result").is_some()
                    || row["message"].get("error").is_some())
        })
        .collect();
    ensure!(
        (request_id.is_string() || request_id.is_i64())
            && responses.len() == 1
            && trace[ack]["message"].get("method").is_none()
            && trace[ack]["message"].get("error").is_none()
            && trace[ack]["message"]["result"].is_object(),
        "unique unambiguous interrupt ACK required"
    );
    let native_status = trace[terminal]["message"]["params"]["turn"]["status"].as_str();
    ensure!(
        trace
            .iter()
            .filter(|row| row["direction"] == "from_upstream"
                && row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["threadId"] == binding.upstream_session_id
                && row["message"]["params"]["turn"]["id"].as_str()
                    == binding.upstream_turn_id.as_deref())
            .count()
            == 1,
        "unique native turn terminal required"
    );
    let state = match (native_status, receipt.interrupt_outcome) {
        (Some("interrupted"), 2) => 4,
        (Some("completed"), 3) => 2,
        (Some("failed"), 3) => 3,
        _ => anyhow::bail!("final receipt does not match native terminal"),
    };
    ensure!(
        request < ack
            && request < terminal
            && matches!(&binding.evidence, Some(adapter_reply::Evidence::TurnState(turn)) if turn.turn_id == payload.turn_id && turn.state == state),
        "stop application evidence differs from original turn"
    );
    let mut revision = 0;
    for sample in samples {
        let current: CommandReceipt = serde_json::from_value(sample["receipt"].clone())?;
        ensure!(
            current.command_id == receipt.command_id
                && current.command_digest == receipt.command_digest
                && current.target_digest == receipt.target_digest
                && current.client_device_id == receipt.client_device_id
                && current.pairing_epoch == receipt.pairing_epoch
                && current.bridge_identity_epoch == receipt.bridge_identity_epoch
                && current.session_id == receipt.session_id
                && current.operation == receipt.operation
                && current.ledger_revision >= revision
                && current.ledger_revision <= receipt.ledger_revision,
            "Phone sample identity or ledger order differs"
        );
        revision = current.ledger_revision;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history() -> Value {
        json!({"completeBeforeAck":"not_observed","completeAfterAck":"not_observed",
            "requestWrittenBeforeAckCheckpoint":"not_observed"})
    }

    #[test]
    fn pre_ack_dispatch_is_observed_without_inventing_requested() {
        let sample = json!({"receipt":CommandReceipt{status:2,..Default::default()},
            "nativeFacts":{"requestWrittenBeforeAck":"observed","ackInCheckpoint":false}});
        let observations = json!({"phone":[sample],"adapterEvents":[]});
        let result = windows(&history(), &observations).unwrap();
        assert_eq!(result["preAckPhoneDispatchWithNativeWrite"], "observed");
        assert_eq!(result["historicalFieldsUnchanged"], history());
        assert_eq!(
            result["postAckPhoneRequestedWithoutTerminal"],
            "not_observed"
        );
    }

    #[test]
    fn requested_before_native_ack_is_rejected() {
        let sample = json!({"receipt":CommandReceipt{status:3,interrupt_outcome:1,..Default::default()},
            "nativeFacts":{"requestWrittenBeforeAck":"observed","ackInCheckpoint":false}});
        assert!(windows(&history(), &json!({"phone":[sample],"adapterEvents":[]})).is_err());
    }

    #[test]
    fn adapter_ack_only_is_never_counted_as_a_phone_observation() {
        let event = json!({"requestedEventObserved":true,
            "nativeFacts":{"ackWithoutTerminal":"observed"}});
        let result = windows(&history(), &json!({"phone":[],"adapterEvents":[event]})).unwrap();
        assert_eq!(result["postAckAdapterEventWithoutTerminal"], "observed");
        assert_eq!(
            result["postAckPhoneRequestedWithoutTerminal"],
            "not_observed"
        );
    }

    #[test]
    fn offline_audit_rejects_partial_or_malformed_jsonl_records() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("capture.jsonl");
        std::fs::write(&path, b"{\"seq\":1}\n{\"seq\":").unwrap();
        assert!(complete_rows(&path).is_err());
        std::fs::write(&path, b"{\"seq\":1}\ninvalid\n").unwrap();
        assert!(complete_rows(&path).is_err());
        std::fs::write(&path, b"{\"seq\":1}\n").unwrap();
        assert_eq!(complete_rows(&path).unwrap(), [json!({"seq":1})]);
    }
}
