//! Saved native child lifecycle replay through Host; only the offline fixture is spawned.
use super::*;
use crate::profile::AgentIntegrationProfile;

const PARENT_THREAD: &str = "01a21d7c-d455-7721-906e-bedf448cdca3";
const PARENT_TURN: &str = "01a21d7c-d657-7fe3-a26c-c9e0c9829683";
const CHILD_THREAD: &str = "01a21d7f-7a58-7f03-99d1-85f9de325a4f";
const CHILD_TURN: &str = "01a21d7f-7b5f-74f2-afc7-74df17efe39f";

async fn host() -> Host {
    host_with_trace(None).await
}

async fn host_with_trace(trace: Option<&std::path::Path>) -> Host {
    let fixture = std::env::var_os("DESKTOP_LINK_FIXTURE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap()).join(
                if cfg!(windows) {
                    "debug/desktop-link-fixture-agent.exe"
                } else {
                    "debug/desktop-link-fixture-agent"
                },
            )
        });
    let profile = AgentIntegrationProfile {
        id: "native-children-test".into(),
        product: "Offline native child attribution".into(),
        runtime_version: "fixture-1".into(),
        driver: Driver::CodexStdio,
        executable_sha256: hex::encode(Sha256::digest(std::fs::read(&fixture).unwrap())),
        executable: fixture,
        arguments: vec![],
        allowed_environment: vec![],
        model_selector: "model".into(),
        reasoning_selector: None,
        supports_questions: false,
        test_only: true,
        codex_protocol: None,
    };
    let mut upstream = if let Some(trace) = trace {
        Upstream::spawn_traced(profile, trace).await.unwrap()
    } else {
        Upstream::spawn(profile).await.unwrap()
    };
    upstream.sessions.insert("s".into(), PARENT_THREAD.into());
    let mut host = Host::new(upstream);
    host.epochs.insert("s".into(), "epoch".into());
    host.turns.insert("s".into(), "internal-turn".into());
    host.native_turns.insert("s".into(), PARENT_TURN.into());
    host.pending.insert(
        "turn:s".into(),
        AdapterCommand {
            session_id: "s".into(),
            runtime_epoch: "epoch".into(),
            command_id: "send".into(),
            dispatch_attempt_id: "attempt".into(),
            assigned_turn_id: Some("internal-turn".into()),
            operation: Some(adapter_command::Operation::SendMessage(SendMessage {
                text: "offline engineering task".into(),
                ..Default::default()
            })),
            ..Default::default()
        },
    );
    host
}

// Minimal method/params from native.jsonl seq163,165,167,171,172. The completed
// item still has kind=started: the spawn call completed, not the child turn.
fn saved_lifecycle() -> Vec<Value> {
    vec![
        json!({"method":"item/started","params":{"threadId":PARENT_THREAD,"turnId":PARENT_TURN,"item":{"type":"subAgentActivity","id":"call_PTTpKlYcnyvfLKY7VOqnkEYr","kind":"started","agentThreadId":CHILD_THREAD,"agentPath":"/root/review_url_cases","model":"xingchiapi/gpt-6.1-sol","reasoningEffort":"xhigh"}}}),
        json!({"method":"item/completed","params":{"threadId":PARENT_THREAD,"turnId":PARENT_TURN,"item":{"type":"subAgentActivity","id":"call_PTTpKlYcnyvfLKY7VOqnkEYr","kind":"started","agentThreadId":CHILD_THREAD,"agentPath":"/root/review_url_cases","model":"xingchiapi/gpt-6.1-sol","reasoningEffort":"xhigh"}}}),
        json!({"method":"turn/started","params":{"threadId":CHILD_THREAD,"turn":{"id":CHILD_TURN,"rootTurnId":PARENT_TURN,"items":[],"itemsView":"notLoaded","status":"inProgress"}}}),
        json!({"method":"item/started","params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"item":{"id":"msg_18ebee9bcd71869c0000421a","type":"agentMessage","text":""}}}),
        json!({"method":"item/agentMessage/delta","params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"itemId":"msg_18ebee9bcd71869c0000421a","delta":" "}}),
    ]
}

#[tokio::test]
async fn saved_child_lifecycle_does_not_terminate_or_complete_parent() {
    let mut host = host().await;
    let command = host.pending["turn:s"].clone();
    for message in saved_lifecycle() {
        let method = message["method"].as_str().unwrap().to_owned();
        let result = host.upstream_message(message).await;
        assert!(
            result.is_ok(),
            "saved native {method} must not terminate Host: {result:?}"
        );
        assert!(
            result.unwrap().is_empty(),
            "child evidence must stay isolated"
        );
    }
    assert_eq!(host.pending["turn:s"], command);
    assert_eq!(host.native_turns["s"], PARENT_TURN);
    assert_eq!(host.upstream.sessions["s"], PARENT_THREAD);
    assert_eq!(host.epochs["s"], "epoch");
    assert_eq!(host.turns["s"], "internal-turn");
    assert!(host.seq.is_empty());
    assert!(host.content.is_empty());
    assert!(host.callbacks.is_empty());
    assert!(host.last_native_reroute.is_empty());
}

fn declaration() -> Value {
    saved_lifecycle().remove(0)
}

fn child_start() -> Value {
    saved_lifecycle().remove(2)
}

fn child_delta() -> Value {
    saved_lifecycle().remove(4)
}

fn child_terminal() -> Value {
    json!({"method":"turn/completed","params":{"threadId":CHILD_THREAD,"turn":{"id":CHILD_TURN,"rootTurnId":PARENT_TURN,"items":[],"status":"completed"}}})
}

fn parent_terminal() -> Value {
    json!({"method":"turn/completed","params":{"threadId":PARENT_THREAD,"turn":{"id":PARENT_TURN,"items":[],"status":"completed"}}})
}

async fn establish(host: &mut Host) {
    assert!(host
        .upstream_message(declaration())
        .await
        .unwrap()
        .is_empty());
    assert!(host
        .upstream_message(child_start())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn child_output_patch_model_and_terminal_never_become_parent_evidence() {
    let mut host = host().await;
    establish(&mut host).await;
    let parent = host.pending["turn:s"].clone();
    for message in [
        child_delta(),
        json!({"method":"item/fileChange/patchUpdated","params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"itemId":"file","changes":[{"path":"outside.py","diff":"+child","kind":{"type":"add"}}]}}),
        json!({"method":"item/started","params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"item":{"id":"file","type":"fileChange","changes":[]}}}),
        json!({"method":"model/rerouted","params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"fromModel":"parent-model","toModel":"child-model","reason":"highRiskCyberActivity"}}),
        child_terminal(),
        child_delta(),
        child_terminal(),
    ] {
        assert!(host.upstream_message(message).await.unwrap().is_empty());
    }
    assert_eq!(host.pending["turn:s"], parent);
    assert!(host.native_patches.is_empty());
    assert!(host.seq.is_empty());
    assert!(host.content.is_empty());
    assert!(host.last_native_reroute.is_empty());
    let parent_output = host.upstream_message(parent_terminal()).await.unwrap();
    assert_eq!(parent_output.len(), 2);
    assert!(!host.pending.contains_key("turn:s"));
}

#[tokio::test]
async fn child_requires_matching_root_start_and_exact_child_turn() {
    let mut host = host().await;
    assert!(host.upstream_message(child_delta()).await.is_err());
    host.upstream_message(declaration()).await.unwrap();
    assert!(host.upstream_message(child_delta()).await.is_err());
    let mut wrong = child_start();
    wrong["params"]["turn"]["rootTurnId"] = json!("unrelated-parent-turn");
    assert!(host.upstream_message(wrong).await.is_err());
    let mut missing = child_start();
    missing["params"]["turn"]
        .as_object_mut()
        .unwrap()
        .remove("rootTurnId");
    assert!(host.upstream_message(missing).await.is_err());
    host.upstream_message(child_start()).await.unwrap();
    let mut wrong = child_delta();
    wrong["params"]["turnId"] = json!("different-child-turn");
    assert!(host.upstream_message(wrong).await.is_err());
    let mut wrong = child_start();
    wrong["params"]["turn"]["id"] = json!("different-child-turn");
    assert!(host.upstream_message(wrong).await.is_err());
    assert!(host.seq.is_empty());
}

fn change_root(host: &mut Host, field: &str) {
    match field {
        "epoch" => {
            host.epochs.insert("s".into(), "different-epoch".into());
        }
        "internal-turn" => {
            host.turns
                .insert("s".into(), "different-internal-turn".into());
        }
        "native-turn" => {
            host.native_turns
                .insert("s".into(), "different-native-turn".into());
        }
        "thread" => {
            host.upstream
                .sessions
                .insert("s".into(), "different-thread".into());
        }
        "command" => {
            host.pending.get_mut("turn:s").unwrap().command_id = "different-command".into()
        }
        "attempt" => {
            host.pending.get_mut("turn:s").unwrap().dispatch_attempt_id = "different-attempt".into()
        }
        _ => unreachable!(),
    }
}

#[tokio::test]
async fn changed_root_binding_cannot_start_or_adopt_a_child() {
    for field in [
        "epoch",
        "internal-turn",
        "native-turn",
        "thread",
        "command",
        "attempt",
    ] {
        let mut host = host().await;
        host.upstream_message(declaration()).await.unwrap();
        change_root(&mut host, field);
        assert!(host
            .upstream_message(child_start())
            .await
            .unwrap()
            .is_empty());
        assert!(
            host.upstream_message(child_delta()).await.is_err(),
            "stale {field} must not establish child turn"
        );
        assert!(host.seq.is_empty());
    }
}

#[tokio::test]
async fn child_thread_cannot_collide_with_roots_cross_sessions_or_nested_children() {
    let mut host = host().await;
    let mut collision = declaration();
    collision["params"]["item"]["agentThreadId"] = json!(PARENT_THREAD);
    assert!(host.upstream_message(collision).await.is_err());
    establish(&mut host).await;
    let mut nested = declaration();
    nested["params"]["threadId"] = json!(CHILD_THREAD);
    nested["params"]["turnId"] = json!(CHILD_TURN);
    nested["params"]["item"]["agentThreadId"] = json!("grandchild");
    host.upstream_message(nested).await.unwrap();
    assert!(!host.native_children.contains_key("grandchild"));
    let mut grandchild = child_delta();
    grandchild["params"]["threadId"] = json!("grandchild");
    assert!(host.upstream_message(grandchild).await.is_err());
    let mut other = host.pending["turn:s"].clone();
    other.session_id = "other".into();
    other.command_id = "other-command".into();
    host.upstream
        .sessions
        .insert("other".into(), "other-thread".into());
    host.epochs.insert("other".into(), "epoch".into());
    host.turns.insert("other".into(), "internal-turn".into());
    host.native_turns.insert("other".into(), PARENT_TURN.into());
    host.pending.insert("turn:other".into(), other);
    let mut hijack = declaration();
    hijack["params"]["threadId"] = json!("other-thread");
    assert!(host.upstream_message(hijack).await.is_err());
    assert_eq!(host.native_children.len(), 1);
}

#[tokio::test]
async fn retired_parent_child_messages_stay_isolated_and_do_not_reopen_state() {
    let mut host = host().await;
    establish(&mut host).await;
    host.upstream_message(parent_terminal()).await.unwrap();
    let seq = host.seq.clone();
    for message in [
        declaration(),
        child_delta(),
        child_terminal(),
        child_start(),
    ] {
        assert!(host.upstream_message(message).await.unwrap().is_empty());
    }
    assert_eq!(host.seq, seq);
    assert!(!host.pending.contains_key("turn:s"));
    assert!(host.native_children[CHILD_THREAD].retired);
}

#[tokio::test]
async fn child_callbacks_are_explicitly_unsupported_without_parent_approval_or_patch_state() {
    let temp = tempfile::tempdir().unwrap();
    let trace = temp.path().join("child-callbacks.jsonl");
    let mut host = host_with_trace(Some(&trace)).await;
    establish(&mut host).await;
    for (index, method) in [
        "item/commandExecution/requestApproval",
        "item/fileChange/requestApproval",
        "item/tool/requestUserInput",
        "item/tool/call",
        "item/permissions/requestApproval",
        "turn/started",
    ]
    .iter()
    .enumerate()
    {
        let callback = json!({"id":index as u64 + 100,"method":method,"params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"itemId":"child-item","turn":{"id":"forged-turn","rootTurnId":PARENT_TURN,"items":[],"status":"inProgress"}}});
        assert!(host.upstream_message(callback).await.unwrap().is_empty());
    }
    host.upstream_message(parent_terminal()).await.unwrap();
    assert!(host.upstream_message(json!({"id":200,"method":"item/commandExecution/requestApproval","params":{"threadId":CHILD_THREAD,"turnId":CHILD_TURN,"itemId":"late"}})).await.unwrap().is_empty());
    let records = std::fs::read_to_string(trace)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    let outbound = records
        .iter()
        .filter(|row| row["direction"] == "to_upstream")
        .collect::<Vec<_>>();
    let expected_ids = [100, 101, 102, 103, 104, 105, 200];
    let replies = outbound
        .iter()
        .filter(|row| {
            row["message"].get("method").is_none()
                && row["message"]["id"]
                    .as_i64()
                    .is_some_and(|id| expected_ids.contains(&id))
        })
        .collect::<Vec<_>>();
    assert_eq!(replies.len(), 7);
    for id in expected_ids {
        assert_eq!(
            replies
                .iter()
                .filter(|row| row["message"]["id"] == id)
                .count(),
            1,
            "callback {id} must receive exactly one reply"
        );
    }
    assert!(replies.iter().all(|row| row["message"]["jsonrpc"] == "2.0"
        && row["message"]["error"]["code"] == -32601
        && row["message"].get("result").is_none()));
    let methods = outbound
        .iter()
        .filter_map(|row| row["message"]["method"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(methods, ["initialize", "initialized"]);
    assert_eq!(outbound.len(), replies.len() + methods.len());
    assert!(host.callbacks.is_empty());
    assert!(host.questions.is_empty());
    assert!(host.native_patches.is_empty());
}

#[tokio::test]
async fn top_level_id_including_null_or_invalid_type_is_never_a_child_notification() {
    let mut host = host().await;
    for id in [Value::Null, json!(true), json!({"forged":"id"})] {
        let mut message = declaration();
        message["id"] = id;
        assert!(host.upstream_message(message).await.is_err());
        assert!(host.native_children.is_empty());
    }
    establish(&mut host).await;
    for id in [Value::Null, json!([]), json!(false)] {
        let mut message = child_delta();
        message["id"] = id;
        assert!(host.upstream_message(message).await.is_err());
    }
    assert!(host.seq.is_empty());
}

fn start_response(id: &str, native_turn: &str) -> Value {
    json!({"id":id,"result":{"turn":{"id":native_turn,"items":[],"status":"inProgress"}}})
}

fn make_start_pending(host: &mut Host) {
    host.native_turns.remove("s");
    let command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"root-start\"".into(), command);
}

#[tokio::test]
async fn early_child_lifecycle_waits_for_its_exact_start_response() {
    let mut host = host().await;
    make_start_pending(&mut host);
    for message in saved_lifecycle() {
        assert!(host.upstream_message(message).await.unwrap().is_empty());
    }
    assert!(host.native_children.is_empty());
    assert!(host.early_native.is_empty());
    assert!(host
        .upstream_message(json!({"id":"unrelated-rpc","result":{}}))
        .await
        .unwrap()
        .is_empty());
    assert!(host.native_children.is_empty());
    let output = host
        .upstream_message(start_response("root-start", PARENT_TURN))
        .await
        .unwrap();
    assert_eq!(output.len(), 2);
    assert!(host.early_native_children.is_empty());
    assert_eq!(host.native_children.len(), 1);
    assert!(host
        .upstream_message(child_delta())
        .await
        .unwrap()
        .is_empty());
    assert!(host.content.is_empty());
}

#[tokio::test]
async fn early_children_cannot_survive_failed_mismatched_or_rebound_start() {
    for mode in [
        "failed",
        "native-turn",
        "epoch",
        "internal-turn",
        "command",
        "attempt",
    ] {
        let mut host = host().await;
        make_start_pending(&mut host);
        host.upstream_message(declaration()).await.unwrap();
        host.upstream_message(child_start()).await.unwrap();
        match mode {
            "epoch" => {
                host.epochs.insert("s".into(), "new-epoch".into());
            }
            "internal-turn" => {
                host.turns.insert("s".into(), "new-turn".into());
            }
            "command" => {
                host.pending.get_mut("\"root-start\"").unwrap().command_id = "new-command".into()
            }
            "attempt" => {
                host.pending
                    .get_mut("\"root-start\"")
                    .unwrap()
                    .dispatch_attempt_id = "new-attempt".into()
            }
            _ => {}
        }
        let response = if mode == "failed" {
            json!({"id":"root-start","error":{"code":-32602,"message":"rejected"}})
        } else {
            start_response(
                "root-start",
                if mode == "native-turn" {
                    "wrong-native-turn"
                } else {
                    PARENT_TURN
                },
            )
        };
        host.upstream_message(response).await.unwrap();
        assert!(
            host.native_children.is_empty(),
            "early {mode} must not acquire root ownership"
        );
        assert!(host.early_native_children.is_empty());
    }
}

fn parent_approval_request(id: i64, item: &str) -> Value {
    json!({"id":id,"method":"item/commandExecution/requestApproval","params":{"threadId":PARENT_THREAD,"turnId":PARENT_TURN,"itemId":item,"command":"python -m unittest -v","cwd":"/isolated/project"}})
}

async fn approve_parent(host: &mut Host) {
    host.upstream_message(parent_approval_request(7, "approved-item"))
        .await
        .unwrap();
    let event = host.callbacks["7"].event.clone();
    let answer = AdapterCommand {
        session_id: "s".into(),
        command_id: "approval-answer".into(),
        dispatch_attempt_id: "approval-attempt".into(),
        runtime_epoch: "epoch".into(),
        operation: Some(adapter_command::Operation::ResolveApproval(
            ResolveApproval {
                approval_id: event.approval_id,
                upstream_request_id: event.upstream_request_id,
                request_revision: event.request_revision,
                content_digest: event.content_digest,
                decision: 1,
            },
        )),
        ..Default::default()
    };
    host.command(AdapterEnvelope {
        body: Some(adapter_envelope::Body::Command(answer)),
    })
    .await
    .unwrap();
}

fn parent_approval_resolution() -> Value {
    json!({"method":"serverRequest/resolved","params":{"threadId":PARENT_THREAD,"requestId":7}})
}

fn parent_approval_item() -> Value {
    json!({"method":"item/completed","params":{"threadId":PARENT_THREAD,"turnId":PARENT_TURN,"item":{"id":"approved-item","type":"commandExecution","status":"completed"}}})
}

fn parent_approval_output() -> Value {
    json!({"method":"item/commandExecution/outputDelta","params":{"threadId":PARENT_THREAD,"turnId":PARENT_TURN,"itemId":"approved-item","delta":"running"}})
}

#[tokio::test]
async fn codex_acp_tool_updates_cannot_apply_native_approvals() {
    for phase in ["current", "retired", "answer-rebound"] {
        let mut host = host().await;
        approve_parent(&mut host).await;
        if phase == "retired" {
            host.upstream_message(parent_terminal()).await.unwrap();
        } else if phase == "answer-rebound" {
            host.pending
                .get_mut("approval:7")
                .unwrap()
                .dispatch_attempt_id = "replacement-attempt".into();
        }
        let answer = host.pending["approval:7"].clone();
        let output = host
            .upstream_message(json!({"method":"session/update","params":{"sessionId":PARENT_THREAD,"update":{"sessionUpdate":"tool_call_update","toolCallId":"approved-item","status":"completed"}}}))
            .await
            .unwrap();
        assert!(
            output.is_empty(),
            "ACP update applied a {phase} native approval"
        );
        assert_eq!(host.pending["approval:7"], answer);
        let scope = host.callbacks["7"].native.as_ref().unwrap();
        assert!(!scope.resolved && !scope.execution_observed && scope.terminal_status.is_none());
        if phase == "current" {
            assert!(host
                .upstream_message(parent_approval_resolution())
                .await
                .unwrap()
                .is_empty());
            assert_eq!(
                host.upstream_message(parent_approval_item())
                    .await
                    .unwrap()
                    .len(),
                2
            );
        }
    }
}

#[tokio::test]
async fn completed_native_approval_request_and_item_identities_cannot_be_reused() {
    for (request, item) in [(7, "new-item"), (8, "approved-item"), (7, "approved-item")] {
        let mut host = host().await;
        approve_parent(&mut host).await;
        assert!(host
            .upstream_message(parent_approval_resolution())
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            host.upstream_message(parent_approval_item())
                .await
                .unwrap()
                .len(),
            2
        );
        assert!(host.callbacks.is_empty());
        assert!(!host.pending.contains_key("approval:7"));
        let root = host.pending["turn:s"].clone();
        let result = host
            .upstream_message(parent_approval_request(request, item))
            .await;
        assert!(
            result.is_err(),
            "consumed native request {request} or item {item} was reused"
        );
        assert!(host.callbacks.is_empty());
        assert_eq!(host.pending["turn:s"], root);
        assert!(host
            .upstream_message(parent_approval_resolution())
            .await
            .unwrap()
            .is_empty());
        assert!(host
            .upstream_message(parent_approval_item())
            .await
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn native_approval_requests_remain_consumed_but_items_are_scoped_to_the_root() {
    let mut host = host().await;
    let mut next = host.pending["turn:s"].clone();
    approve_parent(&mut host).await;
    host.upstream_message(parent_approval_resolution())
        .await
        .unwrap();
    assert_eq!(
        host.upstream_message(parent_approval_item())
            .await
            .unwrap()
            .len(),
        2
    );
    host.upstream_message(parent_terminal()).await.unwrap();
    next.command_id = "next-send".into();
    next.dispatch_attempt_id = "next-attempt".into();
    next.assigned_turn_id = Some("next-internal-turn".into());
    host.turns.insert("s".into(), "next-internal-turn".into());
    host.native_turns
        .insert("s".into(), "next-native-turn".into());
    host.pending.insert("turn:s".into(), next);

    let mut reused_request = parent_approval_request(7, "next-item");
    reused_request["params"]["turnId"] = json!("next-native-turn");
    assert!(host.upstream_message(reused_request).await.is_err());
    assert!(host.callbacks.is_empty());
    let mut fresh_request = parent_approval_request(8, "approved-item");
    fresh_request["params"]["turnId"] = json!("next-native-turn");
    assert_eq!(host.upstream_message(fresh_request).await.unwrap().len(), 1);
    assert_eq!(host.callbacks.len(), 1);
    assert_eq!(
        host.callbacks["8"].native.as_ref().unwrap().turn,
        "next-native-turn"
    );
}

#[tokio::test]
async fn native_approval_identity_quota_rejects_without_eviction_or_partial_reservation() {
    let host = host().await;
    let root = host.current_native_root("s").unwrap();
    let mut registry = NativeApprovalRegistry::default();
    registry.register("0", &root, "item-0").unwrap();
    assert!(registry.register("1", &root, "item-0").is_err());
    assert!(registry.register("0", &root, "item-1").is_err());
    registry.register("1", &root, "item-1").unwrap();
    for index in 2..4096 {
        registry
            .register(&index.to_string(), &root, &format!("item-{index}"))
            .unwrap();
    }
    assert!(registry
        .register("overflow", &root, "overflow-item")
        .is_err());
    assert!(registry.register("0", &root, "new-item").is_err());
    assert!(registry.register("new-request", &root, "item-0").is_err());
}

#[tokio::test]
async fn late_resolution_after_root_retirement_cannot_apply_a_previously_completed_item() {
    let mut host = host().await;
    approve_parent(&mut host).await;
    assert!(host
        .upstream_message(parent_approval_item())
        .await
        .unwrap()
        .is_empty());
    host.upstream_message(parent_terminal()).await.unwrap();
    assert!(host
        .upstream_message(parent_approval_resolution())
        .await
        .unwrap()
        .is_empty());
    assert!(host.pending.contains_key("approval:7"));
    assert!(!host.callbacks["7"].native.as_ref().unwrap().resolved);
}

#[tokio::test]
async fn root_and_answer_rebinding_blocks_both_execution_acceptance_and_final_application() {
    for phase in ["execution-first", "terminal-first", "resolved-first"] {
        for field in [
            "epoch",
            "internal-turn",
            "native-turn",
            "thread",
            "command",
            "attempt",
            "answer-attempt",
        ] {
            let mut host = host().await;
            approve_parent(&mut host).await;
            let first = match phase {
                "terminal-first" => parent_approval_item(),
                "resolved-first" => parent_approval_resolution(),
                _ => parent_approval_output(),
            };
            assert!(host.upstream_message(first).await.unwrap().is_empty());
            if field == "answer-attempt" {
                host.pending
                    .get_mut("approval:7")
                    .unwrap()
                    .dispatch_attempt_id = "different-answer-attempt".into();
            } else {
                change_root(&mut host, field);
            }
            assert!(host
                .upstream_message(parent_approval_resolution())
                .await
                .unwrap()
                .is_empty());
            assert!(host
                .upstream_message(parent_approval_output())
                .await
                .unwrap()
                .is_empty());
            assert!(host
                .upstream_message(parent_approval_item())
                .await
                .unwrap()
                .is_empty());
            assert!(host.pending.contains_key("approval:7"));
            assert_eq!(
                host.callbacks["7"].native.as_ref().unwrap().resolved,
                phase == "resolved-first"
            );
        }
    }
}

#[tokio::test]
async fn child_cannot_resolve_or_execute_the_parent_approval_even_with_the_same_request_and_item_ids(
) {
    let mut host = host().await;
    approve_parent(&mut host).await;
    establish(&mut host).await;
    for mut message in [
        parent_approval_resolution(),
        parent_approval_output(),
        parent_approval_item(),
    ] {
        message["params"]["threadId"] = json!(CHILD_THREAD);
        if message["params"].get("turnId").is_some() {
            message["params"]["turnId"] = json!(CHILD_TURN);
        }
        assert!(host.upstream_message(message).await.unwrap().is_empty());
    }
    let scope = host.callbacks["7"].native.as_ref().unwrap();
    assert!(!scope.resolved && !scope.execution_observed && scope.terminal_status.is_none());
    assert!(host
        .upstream_message(parent_approval_resolution())
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        host.upstream_message(parent_approval_output())
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        host.upstream_message(parent_approval_item())
            .await
            .unwrap()
            .len(),
        2
    );
    assert!(!host.callbacks.contains_key("7"));
}

#[tokio::test]
async fn child_registry_and_early_notification_buffers_are_bounded_without_eviction_or_rebinding() {
    let mut host = host().await;
    for index in 0..256 {
        let mut message = declaration();
        message["params"]["item"]["agentThreadId"] = json!(format!("child-{index}"));
        host.upstream_message(message).await.unwrap();
    }
    let mut overflow = declaration();
    overflow["params"]["item"]["agentThreadId"] = json!("child-overflow");
    assert!(host.upstream_message(overflow).await.is_err());
    assert_eq!(host.native_children.len(), 256);
    let mut early_host = self::host().await;
    make_start_pending(&mut early_host);
    early_host.upstream_message(declaration()).await.unwrap();
    let notice = json!({"method":"thread/status/changed","params":{"threadId":CHILD_THREAD,"status":{"type":"idle"}}});
    for _ in 0..127 {
        early_host.upstream_message(notice.clone()).await.unwrap();
    }
    assert!(early_host.upstream_message(notice).await.is_err());
    assert!(early_host.native_children.is_empty());
}
