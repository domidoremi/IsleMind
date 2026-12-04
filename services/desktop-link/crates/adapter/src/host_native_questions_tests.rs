use super::super::question_tests::{answer, dispatch, request, resolved, Rig};
use super::*;
use crate::profile::{CodexProtocol, CODEX_QUESTIONS_SCHEMA_SHA256};

async fn experimental_rig() -> Rig {
    let mut rig = Rig::new(Driver::CodexStdio).await;
    // The executable is still the isolated fixture with an empty environment.
    rig.host.upstream.profile.codex_protocol = Some(CodexProtocol {
        schema_path: "unused-fixture-schema.json".into(),
        schema_sha256: CODEX_QUESTIONS_SCHEMA_SHA256.into(),
        experimental_api: true,
        experimental_questions: true,
    });
    rig
}

fn expected() -> Value {
    json!({"answers":{"choice":{"answers":["A"]},"text":{"answers":["detail"]}}})
}

fn proof(result: Value) -> Value {
    json!({"method":"rawResponseItem/completed","params":{
    "threadId":"thread","turnId":"turn","item":{
        "type":"function_call_output","call_id":"question-item",
        "output":serde_json::to_string(&result).unwrap()
    }}})
}

async fn incoming(host: &mut Host, message: Value) -> Result<Vec<AdapterEnvelope>> {
    host.upstream.observe_test_message(&message);
    host.upstream_message(message).await
}

async fn close(rig: &mut Rig) {
    assert!(incoming(&mut rig.host, resolved(json!(71), "thread"))
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn native_other_retains_choices_and_accepts_exact_text() {
    let mut rig = experimental_rig().await;
    let mut value = request();
    value["params"]["questions"][0]["isOther"] = json!(true);
    rig.host.upstream_message(value).await.unwrap();
    let event = rig.host.questions.values().next().unwrap().event.clone();
    let field = &event.fields[0];
    assert!(matches!(
        field.input,
        Some(question_field::Input::TextInput(TextInputSpec {
            max_text_bytes: 8192
        }))
    ));
    for retained in ["Choose one", "A: First option", "B: Second option"] {
        assert!(field.label.contains(retained), "{retained}");
    }
    let mut command = answer(&event);
    let Some(adapter_command::Operation::AnswerQuestion(payload)) = command.operation.as_mut()
    else {
        unreachable!()
    };
    payload.answers[0].value.as_mut().unwrap().value =
        Some(answer_value::Value::Text("new value after callback".into()));
    dispatch(&mut rig.host, command.clone()).await.unwrap();
    assert_eq!(
        rig.outbound().last().unwrap(),
        &json!({"id":71,"result":{"answers":{
        "choice":{"answers":["new value after callback"]},"text":{"answers":["detail"]}}}})
    );
    close(&mut rig).await;
    let output = incoming(
        &mut rig.host,
        proof(json!({"answers":{
        "choice":{"answers":["new value after callback"]},"text":{"answers":["detail"]}}})),
    )
    .await
    .unwrap();
    assert_eq!(output.len(), 1);
}

#[tokio::test]
async fn exact_output_emits_once_with_original_refs_and_source_digest() {
    let mut rig = experimental_rig().await;
    let event = rig.request().await;
    let command = answer(&event);
    assert!(dispatch(&mut rig.host, command.clone())
        .await
        .unwrap()
        .is_empty());
    close(&mut rig).await;
    assert_eq!(
        rig.host
            .pending
            .get(&format!("question:{}", event.question_id)),
        Some(&command)
    );
    let source = proof(expected());
    let output = incoming(&mut rig.host, source.clone()).await.unwrap();
    let [AdapterEnvelope {
        body: Some(adapter_envelope::Body::Reply(reply)),
    }] = output.as_slice()
    else {
        panic!("one applied reply")
    };
    assert!(matches!(
        reply.evidence,
        Some(adapter_reply::Evidence::ControlApplied(_))
    ));
    assert_eq!(reply.outcome, adapter_reply::Outcome::UpstreamState as i32);
    assert_eq!(reply.session_id, command.session_id);
    assert_eq!(reply.command_id, command.command_id);
    assert_eq!(reply.dispatch_attempt_id, command.dispatch_attempt_id);
    assert_eq!(reply.runtime_epoch, command.runtime_epoch);
    assert_eq!(reply.upstream_session_id, "thread");
    assert_eq!(reply.upstream_turn_id.as_deref(), Some("turn"));
    let locator: Value = serde_json::from_str(&reply.upstream_operation_id).unwrap();
    assert_eq!(locator["kind"], "codex_question_output_v1");
    assert_eq!(locator["requestId"], 71);
    assert_eq!(
        locator["sourceDigest"],
        hex::encode(hash(
            b"IsleMind/desktop-link/codex-question-output/v1",
            &serde_json::to_vec(&source).unwrap()
        ))
    );
    assert!(reply.upstream_operation_id.len() <= 512);
    assert!(
        rig.host.questions[&event.question_id]
            .native
            .as_ref()
            .unwrap()
            .applied
    );
    assert!(!rig
        .host
        .pending
        .contains_key(&format!("question:{}", event.question_id)));
    assert!(incoming(&mut rig.host, source).await.unwrap().is_empty());
    assert!(dispatch(&mut rig.host, command).await.is_err());
    assert!(rig.host.upstream_message(request()).await.is_err());
}

#[tokio::test]
async fn unrelated_or_unidentified_outputs_never_apply() {
    let mut rig = experimental_rig().await;
    let event = rig.request().await;
    let command = answer(&event);
    dispatch(&mut rig.host, command.clone()).await.unwrap();
    close(&mut rig).await;
    for case in 0..7 {
        let mut value = proof(expected());
        match case {
            0 => value["params"]["threadId"] = json!("foreign-thread"),
            1 => value["params"]["turnId"] = json!("foreign-turn"),
            2 => value["params"]["item"]["call_id"] = json!("foreign-call"),
            3 => value["params"]["item"]["call_id"] = Value::Null,
            4 => {
                value["params"]["item"]
                    .as_object_mut()
                    .unwrap()
                    .remove("call_id");
            }
            5 => value["params"]["item"]["type"] = json!("message"),
            6 => value["params"]["turnId"] = Value::Null,
            _ => unreachable!(),
        }
        assert!(
            incoming(&mut rig.host, value).await.unwrap().is_empty(),
            "case {case}"
        );
        assert_eq!(
            rig.host
                .pending
                .get(&format!("question:{}", event.question_id)),
            Some(&command)
        );
    }
    assert_eq!(
        incoming(&mut rig.host, proof(expected()))
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn wrong_exact_call_output_cannot_be_repaired_by_replay() {
    for case in 0..5 {
        let mut rig = experimental_rig().await;
        let event = rig.request().await;
        let command = answer(&event);
        dispatch(&mut rig.host, command.clone()).await.unwrap();
        close(&mut rig).await;
        let mut value = proof(expected());
        value["params"]["item"]["output"] = match case {
            0 => json!(serde_json::to_string(&json!({"answers":{"choice":{"answers":["B"]},"text":{"answers":["detail"]}}})).unwrap()),
            1 => json!(serde_json::to_string(&json!({"answers":{"choice":{"answers":["A"]}}})).unwrap()),
            2 => json!(serde_json::to_string(&json!({"answers":{"choice":{"answers":["A"]},"text":{"answers":["detail"]}},"extra":true})).unwrap()),
            3 => json!("not-json"),
            4 => expected(),
            _ => unreachable!(),
        };
        assert!(
            incoming(&mut rig.host, value).await.unwrap().is_empty(),
            "case {case}"
        );
        assert!(
            incoming(&mut rig.host, proof(expected()))
                .await
                .unwrap()
                .is_empty(),
            "case {case}"
        );
        assert!(
            rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .invalid_proof
        );
        assert_eq!(
            rig.host
                .pending
                .get(&format!("question:{}", event.question_id)),
            Some(&command)
        );
    }
}

#[tokio::test]
async fn premature_and_unstamped_proofs_never_apply() {
    for case in 0..5 {
        let mut rig = experimental_rig().await;
        let event = rig.request().await;
        let command = answer(&event);
        let source = proof(expected());
        match case {
            0 => {
                assert!(incoming(&mut rig.host, source.clone())
                    .await
                    .unwrap()
                    .is_empty());
                assert!(dispatch(&mut rig.host, command).await.is_err());
            }
            1 => {
                dispatch(&mut rig.host, command).await.unwrap();
                assert!(incoming(&mut rig.host, source.clone())
                    .await
                    .unwrap()
                    .is_empty());
                close(&mut rig).await;
            }
            2 => {
                dispatch(&mut rig.host, command).await.unwrap();
                rig.host
                    .upstream_message(resolved(json!(71), "thread"))
                    .await
                    .unwrap();
                assert!(incoming(&mut rig.host, source.clone())
                    .await
                    .unwrap()
                    .is_empty());
            }
            3 => {
                dispatch(&mut rig.host, command).await.unwrap();
                close(&mut rig).await;
                assert!(rig
                    .host
                    .upstream_message(source.clone())
                    .await
                    .unwrap()
                    .is_empty());
            }
            4 => {
                // The reader saw this output before the answer. Processing it
                // after both writes must retain the original receipt sequence.
                let queued = rig.host.upstream.observe_test_message(&source);
                dispatch(&mut rig.host, command).await.unwrap();
                close(&mut rig).await;
                rig.host.upstream.dequeue_test_message(queued, &source);
                assert!(rig
                    .host
                    .upstream_message(source.clone())
                    .await
                    .unwrap()
                    .is_empty());
            }
            _ => unreachable!(),
        }
        assert!(
            incoming(&mut rig.host, source).await.unwrap().is_empty(),
            "case {case}"
        );
        assert!(
            !rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .applied
        );
    }
}

#[tokio::test]
async fn output_before_callback_prevents_item_reuse() {
    let mut rig = experimental_rig().await;
    assert!(incoming(&mut rig.host, proof(expected()))
        .await
        .unwrap()
        .is_empty());
    assert!(rig.host.upstream_message(request()).await.is_err());
    assert!(rig.host.questions.is_empty());
}

#[tokio::test]
async fn proof_requires_same_root_and_unmodified_answer_attempt() {
    for case in 0..9 {
        let mut rig = experimental_rig().await;
        let event = rig.request().await;
        dispatch(&mut rig.host, answer(&event)).await.unwrap();
        close(&mut rig).await;
        match case {
            0 => {
                rig.host.epochs.insert("s".into(), "other-epoch".into());
            }
            1 => {
                rig.host
                    .turns
                    .insert("s".into(), "other-internal-turn".into());
            }
            2 => {
                rig.host
                    .native_turns
                    .insert("s".into(), "other-native-turn".into());
            }
            3 => rig.host.pending.get_mut("turn:s").unwrap().command_id = "other-root".into(),
            4 => {
                rig.host
                    .pending
                    .get_mut("turn:s")
                    .unwrap()
                    .dispatch_attempt_id = "other-attempt".into()
            }
            5 => {
                rig.host
                    .pending
                    .remove(&format!("question:{}", event.question_id));
            }
            6 => {
                rig.host
                    .pending
                    .get_mut(&format!("question:{}", event.question_id))
                    .unwrap()
                    .dispatch_attempt_id = "other-answer".into()
            }
            7 => {
                rig.host.retired_turns.insert(("s".into(), "turn".into()));
            }
            8 => {
                rig.host
                    .upstream
                    .sessions
                    .insert("other-session".into(), "thread".into());
            }
            _ => unreachable!(),
        }
        assert!(
            incoming(&mut rig.host, proof(expected()))
                .await
                .unwrap()
                .is_empty(),
            "case {case}"
        );
        assert!(
            !rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .applied
        );
    }
}

#[tokio::test]
async fn different_answer_command_id_cannot_consume_original_proof() {
    let mut rig = experimental_rig().await;
    let event = rig.request().await;
    let original = answer(&event);
    dispatch(&mut rig.host, original.clone()).await.unwrap();
    close(&mut rig).await;
    let key = format!("question:{}", event.question_id);
    rig.host.pending.get_mut(&key).unwrap().command_id = "different-answer-command".into();
    assert!(incoming(&mut rig.host, proof(expected()))
        .await
        .unwrap()
        .is_empty());
    let callback = &rig.host.questions[&event.question_id];
    assert_eq!(callback.answer.as_ref(), Some(&original));
    assert!(!callback.native.as_ref().unwrap().applied);
    assert!(callback.native.as_ref().unwrap().invalid_proof);
    assert_eq!(
        rig.host.pending[&key].command_id,
        "different-answer-command"
    );
    // Restoring the original command cannot repair a consumed output identity.
    rig.host.pending.insert(key, original);
    assert!(incoming(&mut rig.host, proof(expected()))
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn default_fixture_cannot_attest_native_answer_application() {
    let mut rig = Rig::new(Driver::CodexStdio).await;
    let event = rig.request().await;
    dispatch(&mut rig.host, answer(&event)).await.unwrap();
    close(&mut rig).await;
    assert!(incoming(&mut rig.host, proof(expected()))
        .await
        .unwrap()
        .is_empty());
    assert!(
        !rig.host.questions[&event.question_id]
            .native
            .as_ref()
            .unwrap()
            .applied
    );
}

#[tokio::test]
async fn plan_mode_only_appears_on_the_experimental_profile() {
    for enabled in [false, true] {
        let mut rig = if enabled {
            experimental_rig().await
        } else {
            Rig::new(Driver::CodexStdio).await
        };
        let project = tempfile::tempdir().unwrap();
        let (_, catalog) = rig
            .host
            .upstream
            .open("s", project.path().to_str().unwrap())
            .await
            .unwrap();
        let selections: Vec<AdapterModelValue> = catalog
            .selectors
            .iter()
            .map(|selector| selector.selector.as_ref().unwrap().current.clone().unwrap())
            .collect();
        let input = ModelSelectionDigestInput {
            agent_profile_id: rig.host.upstream.profile.id.clone(),
            session_id: "s".into(),
            runtime_epoch: "epoch".into(),
            unobservable_agent_default: false,
            selections: selections
                .iter()
                .zip(&catalog.selectors)
                .map(|(value, selector)| ModelSelectionDigestEntry {
                    value: Some(value.clone()),
                    apply_mode: selector.selector.as_ref().unwrap().apply_mode,
                })
                .collect(),
        };
        let command = AdapterCommand {
            session_id: "s".into(),
            command_id: "plan-gate".into(),
            dispatch_attempt_id: "plan-attempt".into(),
            runtime_epoch: "epoch".into(),
            assigned_turn_id: Some("plan-internal-turn".into()),
            model_binding: Some(AdapterModelBinding {
                source_view_id: hex::encode(hash(
                    b"IsleMind/desktop-link/model-catalog/v1",
                    &catalog.encode_to_vec(),
                )),
                model_revision: 1,
                selection_digest: hash(
                    b"IsleMind/desktop-link/model-selection/v1",
                    &input.encode_to_vec(),
                ),
                selections,
                unobservable_agent_default: false,
            }),
            operation: Some(adapter_command::Operation::SendMessage(SendMessage {
                text: "fixture:hold".into(),
                ..Default::default()
            })),
        };
        dispatch(&mut rig.host, command).await.unwrap();
        let messages = rig.outbound();
        let start = messages
            .iter()
            .find(|message| message["method"] == "turn/start")
            .unwrap();
        if enabled {
            assert_eq!(
                start["params"]["collaborationMode"],
                json!({"mode":"plan","settings":{
                    "model":"fixture/model-a","reasoning_effort":"medium","developer_instructions":null
                }})
            );
        } else {
            assert!(start["params"].get("collaborationMode").is_none());
        }
    }
}
