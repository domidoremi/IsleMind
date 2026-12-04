//! Current Host gap acceptance using a local synthetic stdio peer. No model runs.
//! A successful exit reproduces disabled native questions and bounded read
//! observation. It does not prove real Codex or original UNKNOWN acceptance.
use anyhow::{ensure, Context, Result};
use desktop_link_adapter::{
    driver::Upstream,
    host::Host,
    profile::{AgentIntegrationProfile, Driver},
};
use desktop_link_protocol::*;
use prost::Message;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::BufRead, io::Write, path::Path};

const SESSION: &str = "gap-session";
const EPOCH: &str = "gap-epoch";
const THREAD: &str = "gap-native-thread";
const TURN: &str = "gap-native-turn";
const QUESTION: &str = "gap-native-question";

fn callback() -> Value {
    json!({"id":QUESTION,"method":"item/tool/requestUserInput","params":{
        "threadId":THREAD,"turnId":TURN,"itemId":"gap-native-item","isBlocking":true,
        "questions":[{"id":"choice","header":"Choice","question":"Choose a value",
            "isOther":false,"isSecret":false,"options":[
                {"label":"A","description":"First choice"},
                {"label":"B","description":"Second choice"}]}]}})
}

fn peer() -> Result<()> {
    for line in std::io::stdin().lock().lines() {
        let value: Value = serde_json::from_str(&line?)?;
        let id = value.get("id").cloned().unwrap_or(Value::Null);
        let replies = match value["method"].as_str() {
            Some("initialize") => vec![json!({"id":id,"result":{}})],
            Some("thread/start") => vec![json!({"id":id,"result":{
                "thread":{"id":THREAD},"model":"gap/model","reasoningEffort":null}})],
            Some("model/list") => vec![json!({"id":id,"result":{"data":[{
                "model":"gap/model","displayName":"Synthetic peer",
                "supportedReasoningEfforts":[]}],"nextCursor":null}})],
            Some("turn/start") => vec![
                json!({"id":id,"result":{"turn":{"id":TURN,"items":[],"status":"inProgress"}}}),
                callback(),
            ],
            Some("thread/read") => {
                ensure!(
                    value["params"] == json!({"threadId":THREAD,"includeTurns":false}),
                    "metadata read only"
                );
                vec![
                    json!({"id":id,"result":{"thread":{"id":THREAD,"status":{"type":"notLoaded"},"turns":[]}}}),
                ]
            }
            Some("thread/turns/list") => {
                ensure!(
                    value["params"]
                        == json!({"threadId":THREAD,"cursor":null,"limit":20,"sortDirection":"desc","itemsView":"notLoaded"}),
                    "bounded target-turn read only"
                );
                vec![json!({"id":id,"result":{"data":[{
                    "id":TURN,"status":"inProgress","items":[],"itemsView":"notLoaded"
                }],"nextCursor":null}})]
            }
            _ => vec![],
        };
        for reply in replies {
            println!("{reply}");
        }
        std::io::stdout().flush()?;
    }
    Ok(())
}

fn binding(host: &Host) -> AdapterModelBinding {
    let catalog = &host.upstream.catalogs[SESSION];
    let selections = catalog
        .selectors
        .iter()
        .filter_map(|value| value.selector.as_ref().and_then(|s| s.current.clone()))
        .collect::<Vec<_>>();
    let mut entries = catalog
        .selectors
        .iter()
        .filter_map(|value| {
            let selector = value.selector.as_ref()?;
            Some(ModelSelectionDigestEntry {
                value: selector.current.clone(),
                apply_mode: selector.apply_mode,
            })
        })
        .collect::<Vec<_>>();
    entries.sort_by_key(|entry| entry.value.as_ref().unwrap().kind);
    let digest = hash(
        b"IsleMind/desktop-link/model-selection/v1",
        &ModelSelectionDigestInput {
            agent_profile_id: host.upstream.profile.id.clone(),
            session_id: SESSION.into(),
            runtime_epoch: EPOCH.into(),
            selections: entries,
            unobservable_agent_default: false,
        }
        .encode_to_vec(),
    );
    AdapterModelBinding {
        model_revision: 1,
        selection_digest: digest,
        source_view_id: hex::encode(hash(
            b"IsleMind/desktop-link/model-catalog/v1",
            &catalog.encode_to_vec(),
        )),
        selections,
        unobservable_agent_default: false,
    }
}

async fn probe(output: &Path) -> Result<Value> {
    ensure!(!output.exists(), "probe output must be new");
    std::fs::create_dir_all(output)?;
    let executable = std::fs::canonicalize(std::env::current_exe()?)?;
    let executable_hash = hex::encode(Sha256::digest(std::fs::read(&executable)?));
    let profile = AgentIntegrationProfile {
        id: "native-gap-local-peer".into(),
        product: "Synthetic stdio peer; not Codex".into(),
        runtime_version: "synthetic-gap-1".into(),
        driver: Driver::CodexStdio,
        executable,
        executable_sha256: executable_hash.clone(),
        arguments: vec!["--synthetic-peer".into()],
        allowed_environment: vec![],
        model_selector: "model".into(),
        reasoning_selector: None,
        supports_questions: false,
        test_only: true,
        codex_protocol: None,
    };
    let trace = output.join("native-host-trace.jsonl");
    let mut host = Host::new(Upstream::spawn_traced(profile, &trace).await?);
    host.command(AdapterEnvelope {
        body: Some(adapter_envelope::Body::OpenSession(AdapterOpenSession {
            session_id: SESSION.into(),
            runtime_epoch: EPOCH.into(),
            canonical_working_directory: std::fs::canonicalize(output)?.to_string_lossy().into(),
            command_id: "gap-create".into(),
            dispatch_attempt_id: "gap-create-attempt".into(),
            ..Default::default()
        })),
    })
    .await?;
    host.command(AdapterEnvelope {
        body: Some(adapter_envelope::Body::Command(AdapterCommand {
            session_id: SESSION.into(),
            runtime_epoch: EPOCH.into(),
            command_id: "gap-send".into(),
            dispatch_attempt_id: "gap-send-attempt".into(),
            assigned_turn_id: Some("gap-bridge-turn".into()),
            model_binding: Some(binding(&host)),
            operation: Some(adapter_command::Operation::SendMessage(SendMessage {
                text: "Local Host acceptance only".into(),
                ..Default::default()
            })),
        })),
    })
    .await?;
    let start = host.upstream.receive().await?;
    host.upstream_message(start).await?;
    let request = host.upstream.receive().await?;
    ensure!(
        request == callback(),
        "peer must send the intended typed request"
    );
    let emitted = host.upstream_message(request.clone()).await?;
    let question_events = emitted
        .iter()
        .filter(|envelope| {
            matches!(&envelope.body, Some(adapter_envelope::Body::RuntimeOutput(runtime))
            if runtime.event.as_ref().is_some_and(|event| matches!(event.event,
                Some(runtime_event::Event::QuestionRequested(_)))))
        })
        .count();
    let after_callback = std::fs::read(&trace)?;
    let question_id = format!(
        "question-{}",
        hex::encode(hash(
            b"IsleMind/desktop-link/question-id/v1",
            &serde_json::to_vec(&json!(QUESTION))?
        ))
    );
    let answer_error = host
        .command(AdapterEnvelope {
            body: Some(adapter_envelope::Body::Command(AdapterCommand {
                session_id: SESSION.into(),
                runtime_epoch: EPOCH.into(),
                command_id: "gap-answer".into(),
                dispatch_attempt_id: "gap-answer-attempt".into(),
                operation: Some(adapter_command::Operation::AnswerQuestion(AnswerQuestion {
                    question_id,
                    schema_revision: 1,
                    answers: vec![FieldAnswer {
                        field_id: "choice".into(),
                        value: Some(AnswerValue {
                            value: Some(answer_value::Value::OptionId("A".into())),
                        }),
                    }],
                })),
                ..Default::default()
            })),
        })
        .await
        .expect_err("disabled callback must not become an answerable question")
        .to_string();
    let after_answer = std::fs::read(&trace)?;
    let reconcile_dispatch = host
        .command(AdapterEnvelope {
            body: Some(adapter_envelope::Body::Reconcile(AdapterReconcile {
                session_id: SESSION.into(),
                command_id: "gap-send".into(),
                dispatch_attempt_id: "gap-send-attempt".into(),
                runtime_epoch: EPOCH.into(),
                original_runtime_epoch: EPOCH.into(),
                upstream_session_id: Some(THREAD.into()),
                upstream_turn_id: Some(TURN.into()),
                upstream_operation_id: Some("\"islemind-4\"".into()),
                operation: RemoteOperation::SendMessage as i32,
                request_id: "0123456789abcdef0123456789abcdef".into(),
                command_digest: vec![1; 32],
                target_digest: vec![2; 32],
                blocker_id: "synthetic-blocker".into(),
            })),
        })
        .await?;
    ensure!(
        reconcile_dispatch.is_empty(),
        "read must wait for its independent RPC response"
    );
    let mut reconcile_output = vec![];
    for _ in 0..2 {
        let response = host.upstream.receive().await?;
        reconcile_output.extend(host.upstream_message(response).await?);
        if !reconcile_output.is_empty() {
            break;
        }
    }
    ensure!(reconcile_output.len() == 1, "one read observation required");
    let Some(adapter_envelope::Body::ReconcileObservation(observation)) = &reconcile_output[0].body
    else {
        anyhow::bail!("read cannot become a command reply");
    };
    ensure!(
        observation.result == adapter_reconcile_observation::Result::MetadataObserved as i32
            && observation.thread_status == "notLoaded"
            && observation.evidence_digest.len() == 32
            && observation.turn_result
                == adapter_reconcile_observation::TurnResult::Observed as i32
            && observation.turn_id.as_deref() == Some(TURN)
            && observation.turn_status == "inProgress"
            && observation.scanned_pages == 1
            && observation.scanned_turns == 1
            && observation.turn_evidence_digest.len() == 32,
        "bounded target-turn observation"
    );
    let after_reconcile = std::fs::read(&trace)?;
    let records = std::str::from_utf8(&after_reconcile)?
        .lines()
        .map(serde_json::from_str::<Value>)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let rejection = records
        .iter()
        .find(|row| {
            row["direction"] == "to_upstream"
                && row["message"]["id"] == QUESTION
                && row["message"].get("error").is_some()
        })
        .context("native callback rejection trace")?;
    let methods = records
        .iter()
        .filter(|row| row["direction"] == "to_upstream")
        .filter_map(|row| row["message"]["method"].as_str().map(String::from))
        .collect::<Vec<_>>();
    ensure!(
        question_events == 0 && rejection["message"]["error"]["code"] == -32601,
        "native typed request must reproduce the current unsupported result"
    );
    ensure!(
        answer_error == "question callback",
        "unexpected rejection reason"
    );
    ensure!(
        after_callback == after_answer,
        "rejected answer must not write upstream"
    );
    ensure!(
        methods
            .iter()
            .filter(|method| method.as_str() == "thread/read")
            .count()
            == 1
            && methods
                .iter()
                .filter(|method| method.as_str() == "thread/turns/list")
                .count()
                == 1
            && !methods.iter().any(|method| method == "thread/resume")
            && methods
                .iter()
                .filter(|method| method.as_str() == "turn/start")
                .count()
                == 1,
        "read must not resume or replay the original operation"
    );
    Ok(json!({
        "schema":"islemind.native-gaps.host-probe.v3","expectedGapReproduced":true,
        "realCodexProcessStarted":false,"modelCalls":0,"syntheticPeer":true,
        "driver":"codex_stdio","supportsQuestions":false,"experimentalApi":false,
        "localProbeExecutableSha256":executable_hash,"traceRecords":records.len(),
        "nativeQuestion":{"request":request,"questionRequestedEvents":question_events,
            "upstreamRejection":rejection,"answerError":answer_error,
            "rejectedAnswerWroteUpstream":after_callback != after_answer,
            "typedNativeQuestionAcceptancePassed":false},
        "unknownReadOnly":{"suppliedRefs":{"session":SESSION,"epoch":EPOCH,"thread":THREAD,"turn":TURN,
                "command":"gap-send","attempt":"gap-send-attempt"},
            "observation":observation,"nativeTraceUnchanged":after_answer == after_reconcile,
            "metadataReadObserved":true,"boundedTargetTurnObserved":true,"upstreamReadAttempted":true,"upstreamWriteResubmitted":false,
            "originalUnknownSessionsTouched":false,"originalReceiptMutationTested":false,
            "readOnlyUpstreamAcceptancePassed":false},"outboundMethods":methods,
        "nativeQuestionClosureObserved":false,"fullNativeAcceptancePassed":false
    }))
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.first().is_some_and(|arg| arg == "--synthetic-peer") {
        return peer();
    }
    let output = std::path::PathBuf::from(
        args.first()
            .context("usage: native_gap_acceptance <new-output-directory>")?,
    );
    ensure!(output.is_absolute(), "absolute output path required");
    let result = probe(&output).await?;
    std::fs::write(
        output.join("probe-result.json"),
        serde_json::to_vec_pretty(&result)?,
    )?;
    println!("{result}");
    Ok(())
}
