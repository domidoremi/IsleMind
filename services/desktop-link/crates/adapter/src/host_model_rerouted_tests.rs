//! Exercises Host attribution with the existing offline child; no model runs.
use super::*;
use crate::profile::AgentIntegrationProfile;

async fn host() -> Host {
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
        id: "reroute-test".into(),
        product: "Offline reroute validation".into(),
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
    let mut upstream = Upstream::spawn(profile).await.unwrap();
    upstream.sessions.insert("s".into(), "thread".into());
    let mut host = Host::new(upstream);
    host.epochs.insert("s".into(), "epoch".into());
    host.turns.insert("s".into(), "internal-turn".into());
    host.native_turns.insert("s".into(), "native-turn".into());
    host.pending.insert("turn:s".into(), command());
    host
}

fn command() -> AdapterCommand {
    AdapterCommand {
        session_id: "s".into(),
        runtime_epoch: "epoch".into(),
        command_id: "send".into(),
        dispatch_attempt_id: "attempt".into(),
        assigned_turn_id: Some("internal-turn".into()),
        model_binding: Some(AdapterModelBinding {
            model_revision: 17,
            source_view_id: "requested-setting".into(),
            selection_digest: vec![17; 32],
            ..Default::default()
        }),
        operation: Some(adapter_command::Operation::SendMessage(SendMessage {
            text: "offline task".into(),
            ..Default::default()
        })),
    }
}

fn notification() -> Value {
    json!({"method":"model/rerouted","params":{"threadId":"thread","turnId":"native-turn","fromModel":"requested-setting","toModel":"routing-target","reason":"highRiskCyberActivity"}})
}

fn reports(output: &[AdapterEnvelope]) -> Vec<(&AdapterRuntimeOutput, &TurnModelReportedEvent)> {
    output
        .iter()
        .filter_map(|envelope| {
            let adapter_envelope::Body::RuntimeOutput(runtime) = envelope.body.as_ref()? else {
                return None;
            };
            let runtime_event::Event::TurnModelReported(report) =
                runtime.event.as_ref()?.event.as_ref()?
            else {
                return None;
            };
            Some((runtime, report))
        })
        .collect()
}

#[tokio::test]
async fn reroute_binds_native_and_internal_turn_without_changing_requested_settings() {
    let mut host = host().await;
    let before = host.pending["turn:s"].clone();
    let notice = notification();
    let output = host.upstream_message(notice.clone()).await.unwrap();
    let found = reports(&output);
    assert_eq!(found.len(), 1);
    let (runtime, event) = found[0];
    assert_eq!(runtime.session_id, "s");
    assert_eq!(runtime.runtime_epoch, "epoch");
    assert_eq!(runtime.event.as_ref().unwrap().runtime_seq, 1);
    assert_eq!(event.turn_id, "internal-turn");
    assert_eq!(
        event.source_evidence_digest,
        crate::codex_model_rerouted::source_digest(&notice).unwrap()
    );
    let report = event.report.as_ref().unwrap();
    assert_eq!(
        report.kind,
        turn_model_report::Kind::TurnModelReportAutoRoute as i32
    );
    assert_eq!(report.model_display_id, "routing-target");
    assert!(report.provider_display_name.is_empty());
    assert!(!report.fallback_reported);
    assert_eq!(host.pending["turn:s"], before);
    assert_eq!(host.turns["s"], "internal-turn");
}

#[tokio::test]
async fn reroute_rejects_wrong_scope_epoch_and_internal_mapping_without_emitting() {
    let mut host = host().await;
    for (field, value) in [("threadId", "other-thread"), ("turnId", "other-turn")] {
        let mut notice = notification();
        notice["params"][field] = json!(value);
        assert!(host.upstream_message(notice).await.unwrap().is_empty());
    }
    host.pending.get_mut("turn:s").unwrap().runtime_epoch = "old-epoch".into();
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    host.pending.insert("turn:s".into(), command());
    host.turns.insert("s".into(), "other-internal-turn".into());
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    host.turns.insert("s".into(), "internal-turn".into());
    host.upstream
        .sessions
        .insert("alias".into(), "thread".into());
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    assert!(host.seq.is_empty());
    assert!(host.last_native_reroute.is_empty());
}

#[tokio::test]
async fn early_reroute_waits_for_matching_start_and_preserves_source() {
    let mut host = host().await;
    host.native_turns.clear();
    let command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"start-id\"".into(), command);
    let notice = notification();
    assert!(host
        .upstream_message(notice.clone())
        .await
        .unwrap()
        .is_empty());
    assert!(host
        .upstream_message(notice.clone())
        .await
        .unwrap()
        .is_empty());
    assert!(host.seq.is_empty());
    assert_eq!(host.early_native.len(), 0);
    assert_eq!(host.early_model_reroutes["\"start-id\""].len(), 1);
    let output = host.upstream_message(json!({"id":"start-id","result":{"turn":{"id":"native-turn","items":[],"status":"inProgress"}}})).await.unwrap();
    let found = reports(&output);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].1.turn_id, "internal-turn");
    let started_position = output
        .iter()
        .position(|envelope| {
            matches!(
                envelope.body.as_ref(),
                Some(adapter_envelope::Body::RuntimeOutput(runtime))
                    if matches!(
                        runtime.event.as_ref().and_then(|event| event.event.as_ref()),
                        Some(runtime_event::Event::TurnState(state))
                            if state.state == turn_state_event::State::Started as i32
                    )
            )
        })
        .unwrap();
    let report_position = output
        .iter()
        .position(|envelope| {
            matches!(
                envelope.body.as_ref(),
                Some(adapter_envelope::Body::RuntimeOutput(runtime))
                    if matches!(
                        runtime.event.as_ref().and_then(|event| event.event.as_ref()),
                        Some(runtime_event::Event::TurnModelReported(_))
                    )
            )
        })
        .unwrap();
    assert!(started_position < report_position);
    assert_eq!(
        found[0].1.source_evidence_digest,
        crate::codex_model_rerouted::source_digest(&notice).unwrap()
    );
    assert!(!host.early_model_reroutes.contains_key("\"start-id\""));
    assert!(host.early_native.is_empty());
}

#[tokio::test]
async fn early_reroute_mismatch_preserves_start_receipt_and_is_discarded() {
    let mut host = host().await;
    host.native_turns.clear();
    let start_command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"start-id\"".into(), start_command);
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    let output = host.upstream_message(json!({"id":"start-id","result":{"turn":{"id":"different-turn","items":[],"status":"inProgress"}}})).await.unwrap();
    let replies = output
        .iter()
        .filter_map(|envelope| match envelope.body.as_ref()? {
            adapter_envelope::Body::Reply(reply) => Some(reply),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(replies.len(), 1);
    assert!(matches!(
        replies[0].evidence.as_ref(),
        Some(adapter_reply::Evidence::TurnState(state))
            if state.state == turn_state_event::State::Started as i32
    ));
    assert!(output.iter().any(|envelope| matches!(
        envelope.body.as_ref(),
        Some(adapter_envelope::Body::RuntimeOutput(runtime))
            if matches!(
                runtime.event.as_ref().and_then(|event| event.event.as_ref()),
                Some(runtime_event::Event::TurnState(state))
                    if state.state == turn_state_event::State::Started as i32
            )
    )));
    assert!(reports(&output).is_empty());
    assert!(!host.early_model_reroutes.contains_key("\"start-id\""));
    assert!(host.last_native_reroute.is_empty());

    let mut matching_notice = notification();
    matching_notice["params"]["turnId"] = json!("different-turn");
    assert_eq!(
        reports(&host.upstream_message(matching_notice).await.unwrap()).len(),
        1
    );
}

#[tokio::test]
async fn failed_start_discards_its_early_reroutes() {
    let mut host = host().await;
    host.native_turns.clear();
    let command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"start-id\"".into(), command);
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    assert!(host.early_model_reroutes.contains_key("\"start-id\""));

    let output = host
        .upstream_message(
            json!({"id":"start-id","error":{"code":-32600,"message":"invalid request"}}),
        )
        .await
        .unwrap();
    assert!(reports(&output).is_empty());
    assert!(!host.early_model_reroutes.contains_key("\"start-id\""));
    assert!(host.last_native_reroute.is_empty());
}

#[tokio::test]
async fn unrelated_rpc_response_does_not_consume_early_reroutes() {
    let mut host = host().await;
    host.native_turns.clear();
    let start_command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"start-id\"".into(), start_command);
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());

    let mut unrelated = command();
    unrelated.command_id = "interrupt".into();
    unrelated.operation = Some(adapter_command::Operation::InterruptTurn(
        InterruptTurn::default(),
    ));
    host.pending.insert("\"unrelated-id\"".into(), unrelated);
    let unrelated_output = host
        .upstream_message(json!({"id":"unrelated-id","result":{}}))
        .await
        .unwrap();
    assert!(reports(&unrelated_output).is_empty());
    assert!(host.early_model_reroutes.contains_key("\"start-id\""));

    let start_output = host.upstream_message(json!({"id":"start-id","result":{"turn":{"id":"native-turn","items":[],"status":"inProgress"}}})).await.unwrap();
    assert_eq!(reports(&start_output).len(), 1);
    assert!(!host.early_model_reroutes.contains_key("\"start-id\""));
}

#[tokio::test]
async fn early_reroute_cache_remains_bounded() {
    let mut host = host().await;
    host.native_turns.clear();
    let command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"start-id\"".into(), command);
    for index in 0..128 {
        let mut notice = notification();
        notice["params"]["toModel"] = json!(format!("routing-target-{index}"));
        assert!(host.upstream_message(notice).await.unwrap().is_empty());
    }
    assert_eq!(host.early_model_reroutes["\"start-id\""].len(), 128);
    let mut over_limit = notification();
    over_limit["params"]["toModel"] = json!("over-limit");
    assert!(host.upstream_message(over_limit).await.is_err());
    assert_eq!(host.early_model_reroutes["\"start-id\""].len(), 128);
}

#[tokio::test]
async fn consecutive_duplicates_are_suppressed_but_distinct_routing_declarations_are_retained() {
    let mut host = host().await;
    assert_eq!(
        reports(&host.upstream_message(notification()).await.unwrap()).len(),
        1
    );
    let mut duplicate = notification();
    duplicate["params"]["futureField"] = json!("same declaration");
    assert!(host.upstream_message(duplicate).await.unwrap().is_empty());
    assert_eq!(host.seq["s"], 1);
    let mut next = notification();
    next["params"]["fromModel"] = json!("routing-target");
    next["params"]["toModel"] = json!("second-target");
    let output = host.upstream_message(next).await.unwrap();
    assert_eq!(
        reports(&output)[0]
            .1
            .report
            .as_ref()
            .unwrap()
            .model_display_id,
        "second-target"
    );
    assert_eq!(host.seq["s"], 2);
    // There is no notification ID or monotonic source revision. A nonconsecutive
    // repeated declaration is still only a new received routing statement.
    assert_eq!(
        reports(&host.upstream_message(notification()).await.unwrap()).len(),
        1
    );
}

#[tokio::test]
async fn completed_turn_ignores_late_reroutes_and_next_turn_does_not_inherit_dedup_state() {
    let mut host = host().await;
    host.upstream_message(notification()).await.unwrap();
    host.upstream_message(json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"native-turn","status":"completed"}}})).await.unwrap();
    assert!(host.last_native_reroute.is_empty());
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    assert_eq!(host.seq["s"], 2);
    let mut next_command = command();
    next_command.assigned_turn_id = Some("second-internal-turn".into());
    host.turns.insert("s".into(), "second-internal-turn".into());
    host.native_turns
        .insert("s".into(), "second-native-turn".into());
    host.pending.insert("turn:s".into(), next_command);
    assert!(host
        .upstream_message(notification())
        .await
        .unwrap()
        .is_empty());
    let mut next_notice = notification();
    next_notice["params"]["turnId"] = json!("second-native-turn");
    let output = host.upstream_message(next_notice).await.unwrap();
    assert_eq!(reports(&output)[0].1.turn_id, "second-internal-turn");
}

#[tokio::test]
async fn start_and_output_without_notice_never_synthesize_model_report() {
    let mut host = host().await;
    host.native_turns.clear();
    let command = host.pending.remove("turn:s").unwrap();
    host.pending.insert("\"start-id\"".into(), command);
    let output = host.upstream_message(json!({"id":"start-id","result":{"turn":{"id":"native-turn","items":[],"status":"inProgress"}}})).await.unwrap();
    assert!(reports(&output).is_empty());
    let output = host.upstream_message(json!({"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"native-turn","itemId":"item","delta":"ordinary content"}})).await.unwrap();
    assert!(reports(&output).is_empty());
    assert!(host.last_native_reroute.is_empty());
}

#[tokio::test]
async fn malformed_notification_cannot_mutate_report_or_attribution_state() {
    let mut host = host().await;
    let before = host.pending["turn:s"].clone();
    let mut invalid = notification();
    invalid["params"]
        .as_object_mut()
        .unwrap()
        .remove("fromModel");
    assert!(host.upstream_message(invalid).await.is_err());
    let mut oversized = notification();
    oversized["extra"] = json!("x".repeat(64 * 1024));
    assert!(host.upstream_message(oversized).await.is_err());
    assert!(host.seq.is_empty());
    assert!(host.last_native_reroute.is_empty());
    assert_eq!(host.pending["turn:s"], before);
}
