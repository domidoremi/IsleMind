//! Native stop ordering through the production Host and the offline RPC fixture.
use super::*;
use crate::profile::AgentIntegrationProfile;

async fn acp_prompt_response(result: Value) -> Vec<AdapterEnvelope> {
    let mut rig = super::question_tests::Rig::new(Driver::AcpV1).await;
    let host = &mut rig.host;
    host.native_turns.remove("s");
    let send = host.pending.remove("turn:s").unwrap();
    host.pending.insert("42".into(), send.clone());
    host.pending.insert(
        "stop:s".into(),
        AdapterCommand {
            command_id: "stop".into(),
            dispatch_attempt_id: "stop-attempt".into(),
            operation: Some(adapter_command::Operation::InterruptTurn(InterruptTurn {
                turn_id: "internal-turn".into(),
            })),
            ..send
        },
    );
    host.upstream_message(json!({"jsonrpc":"2.0","id":42,"result":result}))
        .await
        .unwrap()
}

#[tokio::test]
async fn acp_only_end_turn_reports_success_and_only_cancellation_reports_stopped() {
    use turn_state_event::State;

    for (reason, state, stop) in [
        (
            "max_tokens",
            State::Failed,
            InterruptOutcome::AlreadyTerminal,
        ),
        (
            "max_turn_requests",
            State::Failed,
            InterruptOutcome::AlreadyTerminal,
        ),
        ("refusal", State::Failed, InterruptOutcome::AlreadyTerminal),
        (
            "end_turn",
            State::Completed,
            InterruptOutcome::AlreadyTerminal,
        ),
        ("cancelled", State::Interrupted, InterruptOutcome::Stopped),
    ] {
        let output = acp_prompt_response(json!({"stopReason": reason})).await;
        let [send, published, stop_reply] = output.as_slice() else {
            panic!("unexpected ACP output for {reason}: {output:?}");
        };
        assert!(
            matches!(&send.body, Some(adapter_envelope::Body::Reply(reply))
            if reply.command_id == "root-send" && reply.dispatch_attempt_id == "root-attempt"
                && reply.upstream_operation_id == "42" && reply.upstream_session_id == "thread"
                && matches!(&reply.evidence, Some(adapter_reply::Evidence::TurnState(event))
                    if event.state == state as i32 && event.turn_id == "internal-turn")),
            "send receipt for {reason}: {send:?}"
        );
        assert!(
            matches!(&published.body, Some(adapter_envelope::Body::RuntimeOutput(output))
            if matches!(output.event.as_ref().and_then(|event| event.event.as_ref()),
                Some(runtime_event::Event::TurnState(event))
                    if event.state == state as i32 && event.turn_id == "internal-turn"))
        );
        assert!(
            matches!(&stop_reply.body, Some(adapter_envelope::Body::Reply(reply))
            if reply.command_id == "stop" && reply.interrupt_outcome == stop as i32)
        );
    }
}

#[tokio::test]
async fn acp_invalid_stop_reason_preserves_unknown_without_a_terminal_event() {
    for result in [
        json!({}),
        json!({"stopReason":7}),
        json!({"stopReason":"unexpected"}),
    ] {
        let output = acp_prompt_response(result).await;
        let [send] = output.as_slice() else {
            panic!("invalid response must not publish a terminal or stop receipt: {output:?}");
        };
        assert!(
            matches!(&send.body, Some(adapter_envelope::Body::Reply(reply))
            if reply.command_id == "root-send" && reply.dispatch_attempt_id == "root-attempt"
                && reply.upstream_operation_id == "42" && reply.upstream_session_id == "thread"
                && reply.outcome == adapter_reply::Outcome::ResultUnknown as i32
                && reply.evidence.is_none())
        );
    }
}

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
        id: "native-stop-test".into(),
        product: "Offline native stop ordering".into(),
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
    upstream
        .sessions
        .insert("s".into(), "fixture-thread".into());
    let mut host = Host::new(upstream);
    host.epochs.insert("s".into(), "epoch".into());
    host.turns.insert("s".into(), "internal-turn".into());
    host.native_turns.insert("s".into(), "fixture-turn".into());
    host.pending.insert(
        "turn:s".into(),
        AdapterCommand {
            session_id: "s".into(),
            command_id: "send".into(),
            dispatch_attempt_id: "send-attempt".into(),
            runtime_epoch: "epoch".into(),
            assigned_turn_id: Some("internal-turn".into()),
            operation: Some(adapter_command::Operation::SendMessage(
                SendMessage::default(),
            )),
            ..Default::default()
        },
    );
    host
}

#[tokio::test]
async fn overlapping_stop_is_not_dispatched_and_preserves_the_first_stop() {
    let directory = tempfile::tempdir().unwrap();
    let trace = directory.path().join("native.jsonl");
    let mut host = host_with_trace(Some(&trace)).await;
    let first = AdapterCommand {
        session_id: "s".into(),
        command_id: "first-stop".into(),
        dispatch_attempt_id: "first-stop-attempt".into(),
        runtime_epoch: "epoch".into(),
        operation: Some(adapter_command::Operation::InterruptTurn(InterruptTurn {
            turn_id: "internal-turn".into(),
        })),
        ..Default::default()
    };
    let mut second = first.clone();
    second.command_id = "second-stop".into();
    second.dispatch_attempt_id = "second-stop-attempt".into();
    assert!(host
        .command(AdapterEnvelope {
            body: Some(adapter_envelope::Body::Command(first.clone())),
        })
        .await
        .unwrap()
        .is_empty());
    // Neither ACK has passed through Host when the second command arrives.
    let rejected = host
        .command(AdapterEnvelope {
            body: Some(adapter_envelope::Body::Command(second.clone())),
        })
        .await
        .unwrap();
    let writes = std::fs::read_to_string(&trace)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|row| {
            row["direction"] == "to_upstream" && row["message"]["method"] == "turn/interrupt"
        })
        .count();
    assert_eq!(
        writes, 1,
        "overlapping stop wrote another native interrupt; second result: {rejected:?}"
    );
    assert_eq!(host.pending["stop:s"], first);
    assert_eq!(rejected.len(), 1);
    let Some(adapter_envelope::Body::Reply(reply)) = rejected[0].body.as_ref() else {
        panic!("second stop requires an explicit not-dispatched reply")
    };
    assert_eq!(reply.command_id, second.command_id);
    assert_eq!(reply.dispatch_attempt_id, second.dispatch_attempt_id);
    assert_eq!(reply.session_id, second.session_id);
    assert_eq!(reply.runtime_epoch, second.runtime_epoch);
    assert_eq!(
        reply.outcome,
        adapter_reply::Outcome::AdapterOutcomeRejectedNotDispatched as i32
    );
    assert_eq!(reply.bounded_error_code, "STOP_ALREADY_PENDING");
    assert!(reply.upstream_operation_id.is_empty());
    assert!(host.pending.values().all(|command| command != &second));

    let ack = tokio::time::timeout(std::time::Duration::from_secs(5), host.upstream.receive())
        .await
        .unwrap()
        .unwrap();
    let applied = host.upstream_message(ack).await.unwrap();
    assert!(matches!(
        applied[0].body.as_ref(),
        Some(adapter_envelope::Body::Reply(reply))
            if reply.command_id == first.command_id
                && reply.dispatch_attempt_id == first.dispatch_attempt_id
                && reply.interrupt_outcome == InterruptOutcome::Requested as i32
    ));
    let terminal = host
        .upstream_message(json!({"method":"turn/completed","params":{
            "threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"interrupted"}
        }}))
        .await
        .unwrap();
    let reply = terminal
        .iter()
        .find_map(|envelope| match envelope.body.as_ref() {
            Some(adapter_envelope::Body::Reply(reply)) if reply.command_id == first.command_id => {
                Some(reply)
            }
            _ => None,
        })
        .unwrap();
    assert_eq!(reply.dispatch_attempt_id, first.dispatch_attempt_id);
    assert_eq!(reply.runtime_epoch, first.runtime_epoch);
    assert_eq!(reply.upstream_session_id, "fixture-thread");
    assert_eq!(reply.upstream_turn_id.as_deref(), Some("fixture-turn"));
    assert_eq!(reply.interrupt_outcome, InterruptOutcome::Stopped as i32);
    assert!(matches!(
        reply.evidence.as_ref(),
        Some(adapter_reply::Evidence::TurnState(event))
            if event.turn_id == "internal-turn"
                && event.state == turn_state_event::State::Interrupted as i32
    ));
    assert!(!host.pending.contains_key("stop:s"));
    assert!(!host.pending.contains_key("turn:s"));
}

#[tokio::test]
async fn stop_terminal_before_ack_preserves_terminal_and_suppresses_late_control_applied() {
    for (status, state, outcome) in [
        (
            "completed",
            turn_state_event::State::Completed,
            InterruptOutcome::AlreadyTerminal,
        ),
        (
            "interrupted",
            turn_state_event::State::Interrupted,
            InterruptOutcome::Stopped,
        ),
        (
            "failed",
            turn_state_event::State::Failed,
            InterruptOutcome::AlreadyTerminal,
        ),
    ] {
        let mut host = host().await;
        let stop = AdapterCommand {
            session_id: "s".into(),
            command_id: "stop".into(),
            dispatch_attempt_id: "stop-attempt".into(),
            runtime_epoch: "epoch".into(),
            operation: Some(adapter_command::Operation::InterruptTurn(InterruptTurn {
                turn_id: "internal-turn".into(),
            })),
            ..Default::default()
        };
        assert!(host
            .command(AdapterEnvelope {
                body: Some(adapter_envelope::Body::Command(stop.clone())),
            })
            .await
            .unwrap()
            .is_empty());
        let ack = tokio::time::timeout(std::time::Duration::from_secs(5), host.upstream.receive())
            .await
            .unwrap()
            .unwrap();
        assert!(ack["result"].is_object());
        let rpc = serde_json::to_string(&ack["id"]).unwrap();
        assert_eq!(host.pending[&rpc], stop);

        // Hold the actual interrupt ACK until after the native terminal has
        // passed through Host, reproducing terminal-before-ACK delivery.
        let terminal = host
            .upstream_message(json!({"method":"turn/completed","params":{
                "threadId":"fixture-thread","turn":{"id":"fixture-turn","status":status}
            }}))
            .await
            .unwrap();
        let reply = terminal
            .iter()
            .find_map(|envelope| match envelope.body.as_ref() {
                Some(adapter_envelope::Body::Reply(reply)) if reply.command_id == "stop" => {
                    Some(reply)
                }
                _ => None,
            })
            .unwrap();
        assert_eq!(reply.session_id, stop.session_id);
        assert_eq!(reply.dispatch_attempt_id, stop.dispatch_attempt_id);
        assert_eq!(reply.runtime_epoch, stop.runtime_epoch);
        assert_eq!(reply.upstream_session_id, "fixture-thread");
        assert_eq!(reply.upstream_turn_id.as_deref(), Some("fixture-turn"));
        assert_eq!(reply.interrupt_outcome, outcome as i32);
        assert!(matches!(
            reply.evidence.as_ref(),
            Some(adapter_reply::Evidence::TurnState(event))
                if event.turn_id == "internal-turn" && event.state == state as i32
        ));
        assert!(!host.pending.contains_key("stop:s"));
        assert!(!host.pending.contains_key("turn:s"));
        let sequence = host.seq.clone();

        let late = host.upstream_message(ack).await.unwrap();
        assert!(
            late.is_empty(),
            "late interrupt ACK after {status} must not emit another reply: {late:?}"
        );
        assert_eq!(host.seq, sequence);
        assert!(!host.pending.contains_key(&rpc));
        assert_eq!(host.upstream.sessions["s"], "fixture-thread");
        assert_eq!(host.epochs["s"], "epoch");
    }
}
