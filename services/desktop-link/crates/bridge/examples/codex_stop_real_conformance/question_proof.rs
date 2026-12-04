//! Local evidence binding only; this module never starts a model or writes an answer.
use anyhow::{ensure, Context, Result};
use desktop_link_protocol::{
    adapter_command, adapter_envelope, adapter_reply, answer_value, command_digest, hash,
    question_field, remote_command, AdapterEnvelope, AdapterReply, CommandReceipt,
    QuestionRequestedEvent, RemoteCommand,
};
use serde_json::{json, Value};

pub(super) struct Capture<'a> {
    pub trace: &'a [Value],
    pub ipc: &'a [Value],
    pub session: &'a str,
    pub send_id: &'a str,
    pub answer_id: &'a str,
    pub field_id: &'a str,
    pub answer_text: &'a str,
    pub question: &'a QuestionRequestedEvent,
    pub expected: &'a Value,
    pub send_evidence: &'a Value,
    pub answer_evidence: &'a Value,
}

fn evidence(
    value: &Value,
    id: &str,
    session: &str,
    operation: i32,
) -> Result<(RemoteCommand, AdapterReply)> {
    let command: RemoteCommand = serde_json::from_value(value["command"].clone())?;
    let receipt: CommandReceipt = serde_json::from_value(value["receipt"].clone())?;
    let ipc: AdapterReply = serde_json::from_value(value["ipcNativeRefs"].clone())?;
    let saved: AdapterReply = serde_json::from_value(value["nativeRefs"].clone())?;
    ensure!(
        !id.is_empty()
            && command.command_id == id
            && receipt.command_id == id
            && ipc.command_id == id
            && receipt.command_digest == command.command_digest
            && command.command_digest == command_digest(&command)
            && receipt.client_device_id == command.client_device_id
            && receipt.pairing_epoch == command.pairing_epoch
            && receipt.session_id.as_deref() == Some(session)
            && receipt.operation == operation
            && receipt.status == 5
            && ipc.session_id == session
            && !ipc.runtime_epoch.is_empty()
            && !ipc.dispatch_attempt_id.is_empty()
            && !ipc.upstream_session_id.is_empty()
            && ipc
                .upstream_turn_id
                .as_ref()
                .is_some_and(|id| !id.is_empty())
            && ipc.outcome == adapter_reply::Outcome::UpstreamState as i32,
        "successful command, receipt, and native ownership must agree"
    );
    let mut expected_saved = ipc.clone();
    expected_saved.evidence = None;
    ensure!(
        saved == expected_saved,
        "persisted native refs differ from successful IPC"
    );
    Ok((command, ipc))
}

pub(super) fn bind(capture: Capture<'_>) -> Result<Value> {
    let (send, root) = evidence(capture.send_evidence, capture.send_id, capture.session, 2)?;
    let (answer, applied) = evidence(
        capture.answer_evidence,
        capture.answer_id,
        capture.session,
        6,
    )?;
    let Some(remote_command::Body::SendMessage(send)) = send.body else {
        anyhow::bail!("root command is not SendMessage");
    };
    let root_target = send.target.context("root target")?;
    let Some(remote_command::Body::AnswerQuestion(answer)) = answer.body else {
        anyhow::bail!("answer command is not AnswerQuestion");
    };
    let target = answer.target.context("answer target")?;
    let payload = answer.payload.context("answer payload")?;
    ensure!(
        root_target.session_id == capture.session
            && root_target.runtime_epoch == root.runtime_epoch
            && target.session_id == capture.session
            && target.runtime_epoch == applied.runtime_epoch
            && applied.runtime_epoch == root.runtime_epoch
            && applied.upstream_session_id == root.upstream_session_id
            && applied.upstream_turn_id == root.upstream_turn_id
            && matches!(
                applied.evidence,
                Some(adapter_reply::Evidence::ControlApplied(_))
            ),
        "answer is not applied to the original native root"
    );
    ensure!(
        capture.question.fields.len() == 1
            && capture.question.fields[0].field_id == capture.field_id
            && matches!(
                capture.question.fields[0].input,
                Some(question_field::Input::TextInput(_))
            )
            && payload.question_id == capture.question.question_id
            && payload.schema_revision == capture.question.schema_revision
            && payload.answers.len() == 1
            && payload.answers[0].field_id == capture.field_id
            && matches!(payload.answers[0].value.as_ref().and_then(|value| value.value.as_ref()),
                Some(answer_value::Value::Text(text)) if text == capture.answer_text)
            && !capture.answer_text.trim().is_empty()
            && *capture.expected
                == json!({"answers":{(capture.field_id):{"answers":[capture.answer_text]}}}),
        "submitted answer, observed question, and full expected response differ"
    );
    let locator: Value = serde_json::from_str(&applied.upstream_operation_id)?;
    ensure!(
        locator.as_object().is_some_and(|value| value.len() == 3)
            && locator["kind"] == "codex_question_output_v1"
            && (locator["requestId"].is_string() || locator["requestId"].is_i64()),
        "native question output locator"
    );
    let request_id = &locator["requestId"];
    let rpc_bytes = serde_json::to_vec(request_id)?;
    ensure!(
        capture.question.question_id
            == format!(
                "question-{}",
                hex::encode(hash(b"IsleMind/desktop-link/question-id/v1", &rpc_bytes))
            ),
        "observed question does not identify the original callback RPC"
    );
    let thread = &root.upstream_session_id;
    let turn = root
        .upstream_turn_id
        .as_deref()
        .context("root native turn")?;
    for (index, row) in capture.trace.iter().enumerate() {
        ensure!(
            row["seq"].as_u64() == Some(index as u64 + 1),
            "native trace sequence"
        );
    }
    let callbacks: Vec<_> = capture
        .trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_upstream"
                && row["message"]["method"] == "item/tool/requestUserInput"
                && row["message"]["params"]["threadId"] == *thread
                && row["message"]["params"]["turnId"] == turn
        })
        .collect();
    ensure!(
        callbacks.len() == 1,
        "one original native callback is required"
    );
    let (callback_index, callback) = callbacks[0];
    let request = &callback["message"];
    let questions = request["params"]["questions"]
        .as_array()
        .context("native question fields")?;
    let item = request["params"]["itemId"]
        .as_str()
        .context("native question item")?;
    ensure!(
        request["id"] == *request_id
            && request["params"]["isBlocking"] == true
            && !item.is_empty()
            && item.len() <= 512
            && questions.len() == 1
            && questions[0]["id"] == capture.field_id
            && questions[0]["isOther"] == true
            && questions[0]["isSecret"] != true,
        "native callback identity or Other text contract differs"
    );
    let writes: Vec<_> = capture
        .trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "to_upstream"
                && row["message"].get("id") == Some(request_id)
                && row["message"].get("method").is_none()
        })
        .collect();
    ensure!(
        writes.len() == 1,
        "exactly one original answer write is required"
    );
    let (write_index, write) = writes[0];
    ensure!(
        callback_index < write_index
            && write["message"] == json!({"id":request_id,"result":capture.expected}),
        "answer write is early, lossy, or differs from the submitted response"
    );
    let resolutions: Vec<_> = capture
        .trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_upstream"
                && row["message"]["method"] == "serverRequest/resolved"
                && row["message"]["params"].get("requestId") == Some(request_id)
        })
        .collect();
    let outputs: Vec<_> = capture
        .trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_upstream"
                && row["message"]["method"] == "rawResponseItem/completed"
                && row["message"]["params"]["threadId"] == *thread
                && row["message"]["params"]["turnId"] == turn
                && row["message"]["params"]["item"]["type"] == "function_call_output"
                && row["message"]["params"]["item"]["call_id"] == item
        })
        .collect();
    let terminals: Vec<_> = capture
        .trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_upstream"
                && row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["threadId"] == *thread
                && row["message"]["params"]["turn"]["id"] == turn
        })
        .collect();
    ensure!(
        resolutions.len() == 1 && outputs.len() == 1 && terminals.len() == 1,
        "unique resolution, original call output, and native terminal required"
    );
    let (resolved_index, resolution) = resolutions[0];
    let (output_index, output) = outputs[0];
    let (terminal_index, terminal) = terminals[0];
    let accepted: Value = serde_json::from_str(
        output["message"]["params"]["item"]["output"]
            .as_str()
            .context("exact textual native output")?,
    )?;
    let source_digest = hex::encode(hash(
        b"IsleMind/desktop-link/codex-question-output/v1",
        &serde_json::to_vec(&output["message"])?,
    ));
    ensure!(
        write_index < resolved_index
            && resolved_index < output_index
            && output_index < terminal_index
            && resolution["message"]["params"]["threadId"] == *thread
            && terminal["message"]["params"]["turn"]["status"] == "completed"
            && accepted == *capture.expected
            && locator["sourceDigest"] == source_digest,
        "native order, exact full output, or source digest differs"
    );
    let mut commands = vec![];
    let mut replies = vec![];
    for (index, row) in capture.ipc.iter().enumerate() {
        ensure!(
            row["seq"].as_u64() == Some(index as u64 + 1),
            "IPC trace sequence"
        );
        let envelope: AdapterEnvelope = serde_json::from_value(row["envelope"].clone())?;
        match envelope.body {
            Some(adapter_envelope::Body::Command(command))
                if command.command_id == capture.answer_id =>
            {
                ensure!(
                    row["direction"] == "to_adapter"
                        && command.session_id == capture.session
                        && command.runtime_epoch == applied.runtime_epoch
                        && command.dispatch_attempt_id == applied.dispatch_attempt_id
                        && matches!(command.operation, Some(adapter_command::Operation::AnswerQuestion(ref answer)) if *answer == payload),
                    "actual answer IPC command differs"
                );
                commands.push(index);
            }
            Some(adapter_envelope::Body::Reply(reply)) if reply.command_id == capture.answer_id => {
                ensure!(
                    row["direction"] == "from_adapter" && reply == applied,
                    "actual applied IPC reply differs"
                );
                replies.push(index);
            }
            _ => {}
        }
    }
    ensure!(
        commands.len() == 1 && replies.len() == 1 && commands[0] < replies[0],
        "unique ordered answer IPC command and success required"
    );
    Ok(json!({
        "schema":"islemind.native-question-proof-binding.v1",
        "sessionId":capture.session,"sendCommandId":capture.send_id,"answerCommandId":capture.answer_id,
        "runtimeEpoch":applied.runtime_epoch,"answerDispatchAttemptId":applied.dispatch_attempt_id,
        "nativeQuestionThreadId":thread,"nativeQuestionTurnId":turn,"nativeQuestionItemId":item,
        "nativeQuestionRequestId":request_id,"questionId":capture.question.question_id,
        "sourceDigest":source_digest,"sourceDigestDomain":"IsleMind/desktop-link/codex-question-output/v1",
        "questionIndex":callback_index,"answerWriteIndex":write_index,"resolvedIndex":resolved_index,
        "exactFunctionCallOutputIndex":output_index,"terminalIndex":terminal_index,
        "answerIpcCommandIndex":commands[0],"answerIpcAppliedIndex":replies[0],
        "exactFullResponseMatched":true,"nativeRefsPersistedAndMatched":true,
        "answerReceiptSucceeded":true,"ipcOutcome":applied.outcome,"ipcControlApplied":true,
        "bridgePhoneAcceptanceBound":true,"requiresIndependentTraceAudit":true,
        "compatibilityPassed":0,"corePassed":0,"acceptedL2AndM1":false
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use desktop_link_protocol::{
        AdapterCommand, AdapterControlApplied, AnswerQuestion, AnswerQuestionCommand, AnswerValue,
        ExistingSessionTarget, FieldAnswer, QuestionField, SendMessage, SendMessageCommand,
        TextInputSpec,
    };

    struct Fixture {
        trace: Vec<Value>,
        ipc: Vec<Value>,
        question: QuestionRequestedEvent,
        expected: Value,
        send: Value,
        answer: Value,
    }

    fn captured(command: &RemoteCommand, reply: &AdapterReply, operation: i32) -> Value {
        let mut saved = reply.clone();
        saved.evidence = None;
        json!({"command":command,"receipt":CommandReceipt {
            command_id:command.command_id.clone(), command_digest:command.command_digest.clone(),
            client_device_id:command.client_device_id.clone(), pairing_epoch:command.pairing_epoch.clone(),
            session_id:Some("s".into()),operation,status:5,..Default::default()
        },"ipcNativeRefs":reply,"nativeRefs":saved})
    }

    impl Fixture {
        fn new() -> Self {
            let question = QuestionRequestedEvent {
                question_id: format!(
                    "question-{}",
                    hex::encode(hash(b"IsleMind/desktop-link/question-id/v1", b"7"))
                ),
                schema_revision: 1,
                fields: vec![QuestionField {
                    field_id: "proof_nonce".into(),
                    required: true,
                    input: Some(question_field::Input::TextInput(TextInputSpec {
                        max_text_bytes: 8192,
                    })),
                    ..Default::default()
                }],
                ..Default::default()
            };
            let expected = json!({"answers":{"proof_nonce":{"answers":["test-nonce"]}}});
            let raw = json!({"method":"rawResponseItem/completed","params":{
                "threadId":"thread","turnId":"turn","item":{"type":"function_call_output",
                "call_id":"call","output":serde_json::to_string(&expected).unwrap()}}});
            let messages = vec![
                (
                    "from_upstream",
                    json!({"id":7,"method":"item/tool/requestUserInput","params":{
                    "threadId":"thread","turnId":"turn","itemId":"call","isBlocking":true,
                    "questions":[{"id":"proof_nonce","isOther":true,"isSecret":false}]}}),
                ),
                ("to_upstream", json!({"id":7,"result":expected})),
                (
                    "from_upstream",
                    json!({"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":7}}),
                ),
                ("from_upstream", raw.clone()),
                (
                    "from_upstream",
                    json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}),
                ),
            ];
            let trace = messages.into_iter().enumerate().map(|(index,(direction,message))|
                json!({"seq":index+1,"direction":direction,"message":message})).collect();
            let target = ExistingSessionTarget {
                session_id: "s".into(),
                runtime_epoch: "epoch".into(),
                ..Default::default()
            };
            let mut send = RemoteCommand {
                command_id: "send".into(),
                client_device_id: "peer".into(),
                pairing_epoch: "pair".into(),
                body: Some(remote_command::Body::SendMessage(SendMessageCommand {
                    target: Some(target.clone()),
                    payload: Some(SendMessage {
                        text: "Ask once".into(),
                        ..Default::default()
                    }),
                })),
                ..Default::default()
            };
            send.command_digest = command_digest(&send);
            let payload = AnswerQuestion {
                question_id: question.question_id.clone(),
                schema_revision: 1,
                answers: vec![FieldAnswer {
                    field_id: "proof_nonce".into(),
                    value: Some(AnswerValue {
                        value: Some(answer_value::Value::Text("test-nonce".into())),
                    }),
                }],
            };
            let mut answer = RemoteCommand {
                command_id: "answer".into(),
                client_device_id: "peer".into(),
                pairing_epoch: "pair".into(),
                body: Some(remote_command::Body::AnswerQuestion(
                    AnswerQuestionCommand {
                        target: Some(target),
                        payload: Some(payload.clone()),
                    },
                )),
                ..Default::default()
            };
            answer.command_digest = command_digest(&answer);
            let root = AdapterReply {
                session_id: "s".into(),
                command_id: "send".into(),
                dispatch_attempt_id: "send-attempt".into(),
                runtime_epoch: "epoch".into(),
                outcome: 3,
                upstream_session_id: "thread".into(),
                upstream_turn_id: Some("turn".into()),
                ..Default::default()
            };
            let reply = AdapterReply {command_id:"answer".into(),dispatch_attempt_id:"answer-attempt".into(),
                upstream_operation_id:serde_json::to_string(&json!({"kind":"codex_question_output_v1","requestId":7,
                    "sourceDigest":hex::encode(hash(b"IsleMind/desktop-link/codex-question-output/v1",&serde_json::to_vec(&raw).unwrap()))})).unwrap(),
                evidence:Some(adapter_reply::Evidence::ControlApplied(AdapterControlApplied {})),..root.clone()};
            let command = AdapterCommand {
                session_id: "s".into(),
                command_id: "answer".into(),
                dispatch_attempt_id: "answer-attempt".into(),
                runtime_epoch: "epoch".into(),
                operation: Some(adapter_command::Operation::AnswerQuestion(payload)),
                ..Default::default()
            };
            let ipc = vec![
                json!({"seq":1,"direction":"to_adapter","envelope":AdapterEnvelope {body:Some(adapter_envelope::Body::Command(command))}}),
                json!({"seq":2,"direction":"from_adapter","envelope":AdapterEnvelope {body:Some(adapter_envelope::Body::Reply(reply.clone()))}}),
            ];
            Self {
                trace,
                ipc,
                question,
                expected,
                send: captured(&send, &root, 2),
                answer: captured(&answer, &reply, 6),
            }
        }

        fn verify(&self) -> Result<Value> {
            bind(Capture {
                trace: &self.trace,
                ipc: &self.ipc,
                session: "s",
                send_id: "send",
                answer_id: "answer",
                field_id: "proof_nonce",
                answer_text: "test-nonce",
                question: &self.question,
                expected: &self.expected,
                send_evidence: &self.send,
                answer_evidence: &self.answer,
            })
        }

        fn resequence(&mut self) {
            for (index, row) in self.trace.iter_mut().enumerate() {
                row["seq"] = json!(index + 1);
            }
        }
    }

    #[test]
    fn complete_question_capture_binds_exact_native_item_and_success() {
        let value = Fixture::new().verify().unwrap();
        assert_eq!(value["nativeQuestionItemId"], "call");
        assert_eq!(value["nativeQuestionRequestId"], 7);
        assert_eq!(value["ipcOutcome"], 3);
        assert_eq!(value["exactFullResponseMatched"], true);
    }

    #[test]
    fn successful_status_alone_never_satisfies_question_binding() {
        for case in 0..12 {
            let mut fixture = Fixture::new();
            match case {
                0 => fixture.answer["nativeRefs"] = Value::Null,
                1 => fixture.answer["ipcNativeRefs"] = Value::Null,
                2 => fixture.answer["ipcNativeRefs"]["outcome"] = json!(1),
                3 => fixture.answer["ipcNativeRefs"]["evidence"] = Value::Null,
                4 => fixture.answer["nativeRefs"]["upstreamOperationId"] = json!("wrong-locator"),
                5 => fixture.answer["receipt"]["commandId"] = json!("wrong-answer"),
                6 => {
                    fixture.ipc[0]["envelope"]["body"]["command"]["commandId"] =
                        json!("wrong-answer")
                }
                7 => fixture.question.question_id = "wrong-question".into(),
                8 => fixture.send["receipt"]["status"] = json!(7),
                9 => {
                    fixture.answer["ipcNativeRefs"]["upstreamTurnId"] = json!("wrong-turn");
                    fixture.answer["nativeRefs"]["upstreamTurnId"] = json!("wrong-turn");
                }
                10 => {
                    let mut locator: Value = serde_json::from_str(
                        fixture.answer["ipcNativeRefs"]["upstreamOperationId"]
                            .as_str()
                            .unwrap(),
                    )
                    .unwrap();
                    locator["requestId"] = json!("7");
                    let encoded = json!(serde_json::to_string(&locator).unwrap());
                    fixture.answer["ipcNativeRefs"]["upstreamOperationId"] = encoded.clone();
                    fixture.answer["nativeRefs"]["upstreamOperationId"] = encoded;
                }
                11 => {
                    fixture.answer["ipcNativeRefs"]["dispatchAttemptId"] = json!("wrong-attempt");
                    fixture.answer["nativeRefs"]["dispatchAttemptId"] = json!("wrong-attempt");
                }
                _ => unreachable!(),
            }
            assert!(fixture.verify().is_err(), "case {case}");
        }
    }

    #[test]
    fn early_duplicate_wrong_output_and_wrong_digest_are_rejected() {
        for case in 0..7 {
            let mut fixture = Fixture::new();
            match case {
                0 => {
                    fixture.trace.swap(1, 3);
                    fixture.resequence();
                }
                1 => {
                    fixture.trace.insert(1, fixture.trace[3].clone());
                    fixture.resequence();
                }
                2 => {
                    fixture.trace[3]["message"]["params"]["item"]["output"] =
                        json!("{\"answers\":{}}")
                }
                3 => {
                    fixture.expected =
                        json!({"answers":{"proof_nonce":{"answers":["wrong-nonce"]}}})
                }
                4 => {
                    fixture.trace.swap(3, 4);
                    fixture.resequence();
                }
                5 => fixture.trace[0]["message"]["id"] = json!("7"),
                6 => {
                    let mut locator: Value = serde_json::from_str(
                        fixture.answer["ipcNativeRefs"]["upstreamOperationId"]
                            .as_str()
                            .unwrap(),
                    )
                    .unwrap();
                    locator["sourceDigest"] = json!("0".repeat(64));
                    let encoded = json!(serde_json::to_string(&locator).unwrap());
                    fixture.answer["ipcNativeRefs"]["upstreamOperationId"] = encoded.clone();
                    fixture.answer["nativeRefs"]["upstreamOperationId"] = encoded;
                }
                _ => unreachable!(),
            }
            assert!(fixture.verify().is_err(), "case {case}");
        }
    }
}
