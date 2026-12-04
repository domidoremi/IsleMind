//! Conformance-only real Codex Host read probe. The default empty-thread mode
//! never starts model work. Explicit --materialized-turn permits one no-tool
//! OK turn, then reads that same completed turn through the same Host.
//! Neither mode exercises a ledger UNKNOWN or the Phone observation entrypoint.
use anyhow::{ensure, Context, Result};
use desktop_link_adapter::{
    driver::Upstream,
    host::Host,
    profile::{AgentIntegrationProfile, SignedProfile, CODEX_VERSION},
    supervision::ManagedJob,
};
use desktop_link_protocol::*;
use prost::Message;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Deserialize)]
struct ProbeConfig {
    trusted_profile_key: String,
    offline_test: bool,
    conformance_test: bool,
    profiles: Vec<ProfileEntry>,
}

#[derive(Deserialize)]
struct ProfileEntry {
    id: String,
    signed_profile: PathBuf,
    runtime_version: String,
}

struct VerifiedProfile {
    profile: AgentIntegrationProfile,
    sources: Vec<Value>,
}

const MATERIALIZE_PROMPT: &str =
    "Reply with exactly OK. Do not call tools, run commands, or edit files.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Empty,
    Materialized,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::Empty => "empty-thread",
            Self::Materialized => "materialized-turn",
        }
    }

    fn worker_flag(self) -> &'static str {
        match self {
            Self::Empty => "--host-worker",
            Self::Materialized => "--materialized-host-worker",
        }
    }

    fn worker_seconds(self) -> u64 {
        match self {
            Self::Empty => 30,
            Self::Materialized => 145,
        }
    }
}

fn fingerprint(path: &Path) -> Result<Value> {
    let bytes = std::fs::read(path)?;
    Ok(json!({"path":path,"bytes":bytes.len(),"sha256":hex::encode(Sha256::digest(bytes))}))
}

fn verified_profile(config_path: &Path) -> Result<VerifiedProfile> {
    ensure!(config_path.is_absolute(), "absolute config path required");
    let config: ProbeConfig = serde_json::from_slice(&std::fs::read(config_path)?)?;
    ensure!(
        !config.offline_test && config.conformance_test && config.profiles.len() == 1,
        "one real conformance profile required"
    );
    let entry = &config.profiles[0];
    ensure!(
        entry.signed_profile.is_absolute(),
        "absolute signed profile required"
    );
    let key: [u8; 32] = hex::decode(config.trusted_profile_key)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("public profile key length"))?;
    let signed: SignedProfile = serde_json::from_slice(&std::fs::read(&entry.signed_profile)?)?;
    let profile = signed.verify(&key, false)?;
    profile.validate_conformance()?;
    let protocol = profile.codex_protocol.as_ref().context("pinned schema")?;
    ensure!(
        profile.id == entry.id
            && entry.runtime_version == CODEX_VERSION
            && !profile.supports_questions
            && !protocol.experimental_api
            && !protocol.experimental_questions,
        "default pinned profile required; experimental mode is out of scope"
    );
    let sources = vec![
        fingerprint(config_path)?,
        fingerprint(&entry.signed_profile)?,
        fingerprint(&profile.executable)?,
        fingerprint(&protocol.schema_path)?,
        fingerprint(&std::env::current_exe()?)?,
    ];
    Ok(VerifiedProfile { profile, sources })
}

fn save(output: &Path, name: &str, value: &Value) -> Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output.join(name))?;
    file.write_all(&serde_json::to_vec_pretty(value)?)?;
    file.write_all(b"\n")?;
    file.flush()?;
    Ok(())
}

fn host_event(log: &mut std::fs::File, direction: &str, envelope: &AdapterEnvelope) -> Result<()> {
    serde_json::to_writer(
        &mut *log,
        &json!({"direction":direction,"envelope":envelope}),
    )?;
    log.write_all(b"\n")?;
    log.flush()?;
    Ok(())
}

fn model_binding(host: &Host, session: &str, epoch: &str) -> Result<AdapterModelBinding> {
    let catalog = host
        .upstream
        .catalogs
        .get(session)
        .context("model catalog")?;
    let unobservable_agent_default = catalog.selectors.iter().any(|value| {
        value
            .selector
            .as_ref()
            .is_some_and(|selector| selector.current.is_none())
    });
    let selections = catalog
        .selectors
        .iter()
        .filter_map(|value| {
            value
                .selector
                .as_ref()
                .and_then(|selector| selector.current.clone())
        })
        .collect::<Vec<_>>();
    ensure!(
        selections.len() + usize::from(unobservable_agent_default) == catalog.selectors.len(),
        "model catalog contains unrepresented selector"
    );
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
    Ok(AdapterModelBinding {
        model_revision: 1,
        selection_digest: hash(
            b"IsleMind/desktop-link/model-selection/v1",
            &ModelSelectionDigestInput {
                agent_profile_id: host.upstream.profile.id.clone(),
                session_id: session.into(),
                runtime_epoch: epoch.into(),
                selections: entries,
                unobservable_agent_default,
            }
            .encode_to_vec(),
        ),
        source_view_id: hex::encode(hash(
            b"IsleMind/desktop-link/model-catalog/v1",
            &catalog.encode_to_vec(),
        )),
        selections,
        unobservable_agent_default,
    })
}

fn no_tool_native(message: &Value) -> Result<()> {
    let method = message["method"].as_str().unwrap_or("");
    ensure!(
        method.is_empty() || message.get("id").is_none(),
        "native callback is outside no-tool materialization scope"
    );
    let ordinary_item = |item: &Value| {
        matches!(
            item["type"].as_str(),
            Some("userMessage" | "agentMessage" | "reasoning" | "plan")
        )
    };
    if method == "item/started" || method == "item/completed" {
        ensure!(
            ordinary_item(&message["params"]["item"]),
            "tool item in no-tool probe"
        );
    } else if method.starts_with("item/") {
        ensure!(
            method.starts_with("item/agentMessage/")
                || method.starts_with("item/reasoning/")
                || method == "item/plan/delta",
            "tool notification in no-tool probe"
        );
    }
    if let Some(items) = message["params"]["turn"]["items"].as_array() {
        ensure!(items.iter().all(ordinary_item), "tool in native turn items");
    }
    Ok(())
}

fn same_send(reply: &AdapterReply, command: &AdapterCommand, thread: &str) -> Result<()> {
    ensure!(
        reply.session_id == command.session_id
            && reply.runtime_epoch == command.runtime_epoch
            && reply.command_id == command.command_id
            && reply.dispatch_attempt_id == command.dispatch_attempt_id
            && reply.upstream_session_id == thread
            && reply
                .upstream_turn_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
            && reply.outcome == adapter_reply::Outcome::UpstreamState as i32,
        "actual send/native reply identity"
    );
    Ok(())
}

async fn materialize(
    host: &mut Host,
    log: &mut std::fs::File,
    output: &Path,
    session: &str,
    epoch: &str,
    token: &str,
    thread: &str,
) -> Result<Value> {
    let command = AdapterCommand {
        session_id: session.into(),
        runtime_epoch: epoch.into(),
        command_id: format!("probe-materialize-{token}"),
        dispatch_attempt_id: format!("probe-materialize-attempt-{token}"),
        assigned_turn_id: Some(format!("probe-internal-turn-{token}")),
        model_binding: Some(model_binding(host, session, epoch)?),
        operation: Some(adapter_command::Operation::SendMessage(SendMessage {
            text: MATERIALIZE_PROMPT.into(),
            position: Some(send_message::Position::FirstTurn(InitialTurn {})),
            expected_model_revision: 1,
        })),
    };
    save(
        output,
        "materialized-send-command.json",
        &serde_json::to_value(&command)?,
    )?;
    let envelope = AdapterEnvelope {
        body: Some(adapter_envelope::Body::Command(command.clone())),
    };
    host_event(log, "to_host", &envelope)?;
    let started = std::time::Instant::now();
    let mut outputs = host.command(envelope).await?;
    let mut started_reply = None;
    let mut terminal_reply = None;
    let mut messages = 0;
    loop {
        for output in outputs {
            host_event(log, "from_host", &output)?;
            if let Some(adapter_envelope::Body::Reply(reply)) = output.body {
                same_send(&reply, &command, thread)?;
                if let Some(adapter_reply::Evidence::TurnState(state)) = &reply.evidence {
                    ensure!(
                        Some(&state.turn_id) == command.assigned_turn_id.as_ref(),
                        "materialized internal turn identity"
                    );
                    match turn_state_event::State::try_from(state.state)? {
                        turn_state_event::State::Started => {
                            ensure!(started_reply.is_none(), "unique send start reply");
                            started_reply = Some(reply);
                        }
                        turn_state_event::State::Completed => {
                            ensure!(terminal_reply.is_none(), "unique send terminal reply");
                            terminal_reply = Some(reply);
                        }
                        _ => anyhow::bail!("materializing turn did not complete successfully"),
                    }
                }
            }
        }
        if let Some(terminal) = terminal_reply.take() {
            let started_reply = started_reply.context("real send start reply")?;
            ensure!(
                terminal.upstream_turn_id == started_reply.upstream_turn_id,
                "native turn changed between start and completion"
            );
            let value = json!({"command":command,"startedReply":started_reply,
                "terminalReply":terminal,"elapsedMillis":started.elapsed().as_millis(),
                "maximumModelTurns":1,"actualModelTurns":1,"maximumAnswers":0,
                "deadlineSeconds":110,"ledgerCommand":false,
                "commandDigestScheme":"SHA256(serialized AdapterCommand); synthetic non-ledger identity"});
            save(output, "materialized-send-terminal.json", &value)?;
            return Ok(value);
        }
        ensure!(messages < 4096, "materialization native notification bound");
        let remaining = Duration::from_secs(110).saturating_sub(started.elapsed());
        let value = tokio::time::timeout(remaining, host.upstream.receive())
            .await
            .context("110-second materialization deadline")??;
        no_tool_native(&value)?;
        messages += 1;
        outputs = host.upstream_message(value).await?;
    }
}

fn synthetic_target_digest(command: &AdapterCommand, refs: &AdapterReply) -> Result<Vec<u8>> {
    Ok(Sha256::digest(serde_json::to_vec(&json!({
        "sessionId":command.session_id,"runtimeEpoch":command.runtime_epoch,
        "upstreamSessionId":refs.upstream_session_id,"upstreamTurnId":refs.upstream_turn_id
    }))?)
    .to_vec())
}

async fn worker(config: &Path, output: &Path, mode: Mode) -> Result<Value> {
    let verified = verified_profile(config)?;
    let project = std::fs::canonicalize(output.join("empty-project"))?;
    ensure!(
        std::fs::read_dir(&project)?.next().is_none(),
        "probe project must start empty"
    );
    let token = hex::encode(
        &Sha256::digest(format!(
            "islemind-empty-read-probe:{}:{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
        ))[..16],
    );
    let session = format!("probe-session-{token}");
    let epoch = format!("probe-epoch-{token}");
    let mut log = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output.join("host-events.jsonl"))?;
    let mut host =
        Host::new(Upstream::spawn_traced(verified.profile, &output.join("native.jsonl")).await?);
    let open = AdapterEnvelope {
        body: Some(adapter_envelope::Body::OpenSession(AdapterOpenSession {
            session_id: session.clone(),
            runtime_epoch: epoch.clone(),
            canonical_working_directory: project.to_str().context("project UTF-8")?.into(),
            command_id: format!("probe-create-{token}"),
            dispatch_attempt_id: format!("probe-create-attempt-{token}"),
            ..Default::default()
        })),
    };
    host_event(&mut log, "to_host", &open)?;
    let created = host.command(open).await?;
    for value in &created {
        host_event(&mut log, "from_host", value)?;
    }
    let thread = host
        .upstream
        .sessions
        .get(&session)
        .context("new native thread")?
        .clone();
    ensure!(
        created.iter().any(|value| matches!(&value.body,
            Some(adapter_envelope::Body::Reply(reply))
            if reply.session_id == session && reply.runtime_epoch == epoch
                && reply.upstream_session_id == thread
                && matches!(reply.evidence, Some(adapter_reply::Evidence::SessionReady(_))))),
        "new Host session readiness required"
    );
    let materialization = if mode == Mode::Materialized {
        Some(
            materialize(
                &mut host, &mut log, output, &session, &epoch, &token, &thread,
            )
            .await?,
        )
    } else {
        None
    };
    let mut request = AdapterReconcile {
        session_id: session,
        runtime_epoch: epoch.clone(),
        original_runtime_epoch: epoch,
        upstream_session_id: Some(thread.clone()),
        upstream_turn_id: Some(format!("probe-missing-turn-{token}")),
        command_id: format!("probe-synthetic-unknown-{token}"),
        dispatch_attempt_id: format!("probe-synthetic-attempt-{token}"),
        request_id: token,
        command_digest: Sha256::digest(b"synthetic read probe; no original command dispatched")
            .to_vec(),
        target_digest: Sha256::digest(thread.as_bytes()).to_vec(),
        blocker_id: "probe-synthetic-blocker-no-ledger".into(),
        operation: RemoteOperation::SendMessage as i32,
        ..Default::default()
    };
    if let Some(materialization) = &materialization {
        let command: AdapterCommand = serde_json::from_value(materialization["command"].clone())?;
        let refs: AdapterReply = serde_json::from_value(materialization["startedReply"].clone())?;
        request.command_id = command.command_id.clone();
        request.dispatch_attempt_id = command.dispatch_attempt_id.clone();
        request.upstream_operation_id = Some(refs.upstream_operation_id.clone());
        request.upstream_turn_id = refs.upstream_turn_id.clone();
        request.command_digest = Sha256::digest(serde_json::to_vec(&command)?).to_vec();
        request.target_digest = synthetic_target_digest(&command, &refs)?;
    }
    let reconcile = AdapterEnvelope {
        body: Some(adapter_envelope::Body::Reconcile(request.clone())),
    };
    host_event(&mut log, "to_host", &reconcile)?;
    let started = std::time::Instant::now();
    let mut outputs = host.command(reconcile).await?;
    let mut messages = 0;
    let observation = loop {
        let mut observed = None;
        for value in outputs {
            host_event(&mut log, "from_host", &value)?;
            match value.body {
                Some(adapter_envelope::Body::ReconcileObservation(value)) => {
                    ensure!(observed.is_none(), "single read observation required");
                    observed = Some(value);
                }
                Some(adapter_envelope::Body::Reply(_)) => {
                    anyhow::bail!("read became a command reply")
                }
                _ => {}
            }
        }
        if let Some(observation) = observed {
            break observation;
        }
        ensure!(messages < 64, "bounded native notification count");
        let remaining = Duration::from_secs(7).saturating_sub(started.elapsed());
        let response = tokio::time::timeout(remaining, host.upstream.receive())
            .await
            .context("read observation deadline")??;
        if mode == Mode::Materialized {
            no_tool_native(&response)?;
        }
        messages += 1;
        outputs = host.upstream_message(response).await?;
    };
    // The supervising process audits the complete trace only after this worker
    // exits. Closing this worker's Windows Job also terminates its Codex child.
    drop(host);
    ensure!(
        std::fs::read_dir(&project)?.next().is_none(),
        "empty project changed during read probe"
    );
    Ok(json!({
        "schema":"islemind.codex-empty-read-worker.v1", "request":request,"mode":mode.name(),
        "materialization":materialization,
        "observation":observation,"project":project,"newThreadId":thread,
        "readElapsedMillis":started.elapsed().as_millis(),"receivedMessages":messages,
        "windowsJobEstablishedBeforeUpstream":true,"hostDroppedBeforeWorkerExit":true,
        "syntheticUnknownReferences":true,"originalUnknownCommandsTouched":false,
        "ledgerOrPhoneAcceptanceTested":false,"fullUnknownAcceptancePassed":false
    }))
}

fn complete_trace(path: &Path) -> Result<Vec<Value>> {
    let bytes = std::fs::read(path)?;
    ensure!(
        bytes.len() <= 64 * 1024 * 1024 && bytes.ends_with(b"\n"),
        "complete bounded native trace required"
    );
    bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| Ok(serde_json::from_slice(line)?))
        .collect()
}

fn response(trace: &[Value], request_index: usize) -> Result<&Value> {
    let id = &trace[request_index]["message"]["id"];
    let matches: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_upstream"
                && row["message"].get("id") == Some(id)
                && row["message"].get("method").is_none()
        })
        .collect();
    ensure!(
        matches.len() == 1 && matches[0].0 > request_index,
        "unique ordered native response required"
    );
    let message = &matches[0].1["message"];
    ensure!(
        message.get("error").is_none() && message["result"].is_object(),
        "successful native read response required"
    );
    Ok(message)
}

fn audit(trace: &[Value], worker: &Value) -> Result<Value> {
    let materialized = worker["mode"] == "materialized-turn";
    let request: AdapterReconcile = serde_json::from_value(worker["request"].clone())?;
    let observation: AdapterReconcileObservation =
        serde_json::from_value(worker["observation"].clone())?;
    ensure!(
        request.upstream_turn_id.as_deref().is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 512
                && (materialized || id.starts_with("probe-missing-turn-"))
        }),
        "bounded probe target required"
    );
    let mut ids = HashSet::new();
    let mut calls = Vec::new();
    for (index, row) in trace.iter().enumerate() {
        ensure!(
            row["seq"].as_u64() == Some(index as u64 + 1),
            "native trace sequence"
        );
        match row["direction"].as_str() {
            Some("to_upstream") => {
                let method = row["message"]["method"]
                    .as_str()
                    .context("no outbound callback answers allowed")?;
                ensure!(
                    matches!(
                        method,
                        "initialize"
                            | "initialized"
                            | "thread/start"
                            | "model/list"
                            | "thread/read"
                            | "thread/turns/list"
                    ) || (materialized && method == "turn/start"),
                    "outbound method outside read probe allowlist"
                );
                if method != "initialized" {
                    let id = row["message"]["id"].as_str().context("native request ID")?;
                    ensure!(ids.insert(id), "duplicate native request ID");
                }
                calls.push((index, method));
            }
            Some("from_upstream") => {
                let method = row["message"]["method"].as_str().unwrap_or("");
                if materialized {
                    no_tool_native(&row["message"])?;
                } else {
                    ensure!(
                        !method.starts_with("turn/")
                            && !method.starts_with("item/")
                            && method != "model/rerouted",
                        "model-work notification in empty-thread probe"
                    );
                }
            }
            _ => anyhow::bail!("native trace direction"),
        }
    }
    let count = |method: &str| calls.iter().filter(|(_, value)| *value == method).count();
    for method in [
        "initialize",
        "initialized",
        "thread/start",
        "thread/read",
        "thread/turns/list",
    ] {
        ensure!(
            count(method) == 1,
            "exactly one {method} required for a new empty thread"
        );
    }
    ensure!(
        count("model/list") >= 1,
        "Host model directory metadata read required"
    );
    ensure!(
        count("turn/start") == usize::from(materialized),
        "materialized mode permits exactly one model turn; empty mode permits none"
    );
    let index = |method: &str| {
        calls
            .iter()
            .find(|(_, value)| *value == method)
            .map(|(index, _)| *index)
            .unwrap()
    };
    ensure!(
        index("initialize") < index("initialized")
            && index("initialized") < index("thread/start")
            && index("thread/start") < index("thread/read")
            && index("thread/read") < index("thread/turns/list"),
        "probe request order"
    );
    let start = index("thread/start");
    let thread = response(trace, start)?["result"]["thread"]["id"]
        .as_str()
        .context("new thread ID")?;
    ensure!(
        Some(thread) == request.upstream_session_id.as_deref()
            && worker["newThreadId"] == thread
            && trace[start]["message"]["params"]["cwd"] == worker["project"]
            && trace[start]["message"]["params"]["config"]["mcp_servers"] == json!({}),
        "new isolated thread binding"
    );
    let metadata = index("thread/read");
    ensure!(
        trace[metadata]["message"]["params"] == json!({"threadId":thread,"includeTurns":false}),
        "metadata read params"
    );
    let metadata_response = response(trace, metadata)?;
    ensure!(
        metadata_response["result"]["thread"]["id"] == thread,
        "metadata thread binding"
    );
    let turns = index("thread/turns/list");
    ensure!(
        trace[turns]["message"]["params"]
            == json!({"threadId":thread,"cursor":null,"limit":20,"sortDirection":"desc","itemsView":"notLoaded"}),
        "bounded unloaded list params"
    );
    let turns_response = response(trace, turns)?;
    let materialization = if materialized {
        Some(audit_materialization(
            trace,
            worker,
            &request,
            index("turn/start"),
            metadata,
        )?)
    } else {
        None
    };
    let data = turns_response["result"]["data"]
        .as_array()
        .context("turn list data")?;
    if materialized {
        ensure!(
            data.len() == 1
                && data[0]["id"].as_str() == request.upstream_turn_id.as_deref()
                && data[0]["status"] == "completed"
                && data[0]["itemsView"] == "notLoaded"
                && data[0]["items"].as_array().is_some_and(Vec::is_empty)
                && data[0].get("threadId").is_none_or(|id| id == thread)
                && turns_response["result"]
                    .get("threadId")
                    .is_none_or(|id| id == thread)
                && worker["readElapsedMillis"]
                    .as_u64()
                    .is_some_and(|ms| ms <= 5000),
            "single completed materialized turn must be read unloaded within five seconds"
        );
    } else {
        ensure!(data.is_empty(), "new thread must have empty history");
    }
    ensure!(
        turns_response["result"]["nextCursor"].is_null(),
        "single new-thread history page"
    );
    let bytes = serde_json::to_vec(turns_response)?;
    let mut digest = Sha256::new();
    digest.update((bytes.len() as u64).to_be_bytes());
    digest.update(bytes);
    ensure!(
        observation.request.as_ref() == Some(&request)
            && observation.result == adapter_reconcile_observation::Result::MetadataObserved as i32
            && observation.thread_status
                == metadata_response["result"]["thread"]["status"]["type"]
                    .as_str()
                    .unwrap_or("")
            && observation.evidence_digest
                == Sha256::digest(serde_json::to_vec(metadata_response)?).to_vec()
            && observation.turn_result
                == if materialized {
                    adapter_reconcile_observation::TurnResult::Observed as i32
                } else {
                    adapter_reconcile_observation::TurnResult::NotObserved as i32
                }
            && if materialized {
                observation.turn_id == request.upstream_turn_id
                    && observation.turn_status == "completed"
            } else {
                observation.turn_id.is_none() && observation.turn_status.is_empty()
            }
            && observation.scanned_pages == 1
            && observation.scanned_turns == u32::from(materialized)
            && observation.scanned_pages <= 3
            && observation.scanned_turns <= observation.scanned_pages * 20
            && !observation.page_limit_reached
            && observation.turn_evidence_digest == digest.finalize().to_vec(),
        "Host observation differs from native empty-history evidence"
    );
    Ok(
        json!({"schema":"islemind.codex-empty-read-trace-audit.v1","passed":true,
        "mode":if materialized {"materialized-turn"} else {"empty-thread"},
        "outboundMethods":calls.iter().map(|(_,method)|*method).collect::<Vec<_>>(),
        "nativeRecords":trace.len(),"newThreadOnly":true,"unloadedBoundedListVerified":true,
        "modelInferenceRequestsObserved":usize::from(materialized),"noResumeOrCommandReplay":true,
        "missingTargetResult":if materialized {Value::Null} else {json!("not_observed")},
        "emptyHistoryObserved":!materialized,"materialization":materialization,
        "completedTargetObserved":materialized,"scannedPages":observation.scanned_pages,
        "turnEvidenceDigest":hex::encode(&observation.turn_evidence_digest),
        "fullUnknownAcceptancePassed":false,"ledgerOrPhoneAcceptanceTested":false}),
    )
}

fn audit_materialization(
    trace: &[Value],
    worker: &Value,
    request: &AdapterReconcile,
    start: usize,
    metadata: usize,
) -> Result<Value> {
    let materialization = &worker["materialization"];
    let command: AdapterCommand = serde_json::from_value(materialization["command"].clone())?;
    let started: AdapterReply = serde_json::from_value(materialization["startedReply"].clone())?;
    let terminal: AdapterReply = serde_json::from_value(materialization["terminalReply"].clone())?;
    let thread = request
        .upstream_session_id
        .as_deref()
        .context("materialized thread")?;
    let turn = request
        .upstream_turn_id
        .as_deref()
        .context("materialized turn")?;
    same_send(&started, &command, thread)?;
    same_send(&terminal, &command, thread)?;
    let turn_state = |reply: &AdapterReply, state| {
        matches!(
            &reply.evidence, Some(adapter_reply::Evidence::TurnState(value))
                if value.state == state && Some(&value.turn_id) == command.assigned_turn_id.as_ref()
        )
    };
    ensure!(
        request.session_id == command.session_id
            && request.runtime_epoch == command.runtime_epoch
            && request.original_runtime_epoch == command.runtime_epoch
            && request.command_id == command.command_id
            && request.dispatch_attempt_id == command.dispatch_attempt_id
            && request.command_digest == Sha256::digest(serde_json::to_vec(&command)?).to_vec()
            && request.target_digest == synthetic_target_digest(&command, &started)?
            && request.upstream_operation_id.as_deref()
                == Some(started.upstream_operation_id.as_str())
            && request.operation == RemoteOperation::SendMessage as i32
            && request.blocker_id == "probe-synthetic-blocker-no-ledger"
            && started.upstream_turn_id.as_deref() == Some(turn)
            && terminal.upstream_turn_id.as_deref() == Some(turn)
            && turn_state(&started, turn_state_event::State::Started as i32)
            && turn_state(&terminal, turn_state_event::State::Completed as i32)
            && materialization["elapsedMillis"]
                .as_u64()
                .is_some_and(|ms| ms <= 110_000),
        "synthetic non-ledger reconcile must bind the full actual send identity and native refs"
    );
    let Some(adapter_command::Operation::SendMessage(payload)) = &command.operation else {
        anyhow::bail!("single materialization send required")
    };
    ensure!(
        payload.text == MATERIALIZE_PROMPT
            && matches!(payload.position, Some(send_message::Position::FirstTurn(_)))
            && payload.expected_model_revision == 1,
        "fixed no-tool first-turn prompt"
    );
    let binding = command
        .model_binding
        .as_ref()
        .context("actual model binding")?;
    let model = binding
        .selections
        .iter()
        .find(|value| value.kind == ModelSettingKind::Model as i32)
        .context("selected actual model")?;
    let mut params = json!({"threadId":thread,"input":[{"type":"text","text":MATERIALIZE_PROMPT}],"model":model.source_value_id});
    if let Some(effort) = binding
        .selections
        .iter()
        .find(|value| value.kind == ModelSettingKind::ReasoningLevel as i32)
    {
        params["effort"] = json!(effort.source_value_id);
    }
    ensure!(
        trace[start]["message"]["params"] == params
            && started.upstream_operation_id
                == serde_json::to_string(&trace[start]["message"]["id"])?
            && response(trace, start)?["result"]["turn"]["id"] == turn
            && response(trace, start)?["result"]["turn"]["status"] == "inProgress"
            && start < metadata,
        "native model request and original turn start binding"
    );
    let completed: Vec<_> = trace
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            row["direction"] == "from_upstream" && row["message"]["method"] == "turn/completed"
        })
        .collect();
    ensure!(
        completed.len() == 1
            && completed[0].0 > start
            && completed[0].0 < metadata
            && completed[0].1["message"]["params"]["threadId"] == thread
            && completed[0].1["message"]["params"]["turn"]["id"] == turn
            && completed[0].1["message"]["params"]["turn"]["status"] == "completed",
        "native completed turn must precede observation"
    );
    let mut text = String::new();
    let mut item_ids = HashSet::new();
    let mut routes = vec![];
    for (index, row) in trace
        .iter()
        .enumerate()
        .filter(|(_, row)| row["direction"] == "from_upstream")
    {
        let message = &row["message"];
        let method = message["method"].as_str().unwrap_or("");
        if method.starts_with("turn/") || method.starts_with("item/") || method == "model/rerouted"
        {
            let params = &message["params"];
            ensure!(
                index > start
                    && index < metadata
                    && params["threadId"] == thread
                    && params.get("turnId").is_none_or(|id| id == turn)
                    && params.get("turn").is_none_or(|value| value["id"] == turn),
                "materialized notification scope and order"
            );
            if method == "item/agentMessage/delta" {
                item_ids.insert(params["itemId"].as_str().context("assistant item")?);
                text.push_str(params["delta"].as_str().context("assistant text delta")?);
            } else if method == "model/rerouted" {
                ensure!(
                    index < completed[0].0
                        && params["reason"] == "highRiskCyberActivity"
                        && ["fromModel", "toModel"].iter().all(|field| params[*field]
                            .as_str()
                            .is_some_and(|model| {
                                !model.trim().is_empty()
                                    && model.len() <= 256
                                    && !model.chars().any(char::is_control)
                            })),
                    "pinned active-turn native routing declaration"
                );
                routes.push(row.clone());
            }
        }
    }
    ensure!(
        text.trim() == "OK" && item_ids.len() == 1,
        "one actual OK assistant reply"
    );
    Ok(
        json!({"actualSendIdentityVerified":true,"actualNativeTurnCompleted":true,
        "nativeThreadId":thread,"nativeTurnId":turn,"nativeStartSeq":trace[start]["seq"],
        "nativeCompletedSeq":completed[0].1["seq"],"assistantReply":"OK",
        "realModelTurns":1,"toolCallsObserved":0,"answersSubmitted":0,
        "realRerouteEvents":routes,"realRerouteObserved":!routes.is_empty(),
        "routingScope":"Native declaration only; no Phone/UI routing acceptance",
        "fullUnknownAcceptancePassed":false,"ledgerOrPhoneAcceptanceTested":false}),
    )
}

fn audit_host_materialization(events: &[Value], worker: &Value, native: &[Value]) -> Result<()> {
    let materialization = &worker["materialization"];
    let command: AdapterCommand = serde_json::from_value(materialization["command"].clone())?;
    let request: AdapterReconcile = serde_json::from_value(worker["request"].clone())?;
    let started: AdapterReply = serde_json::from_value(materialization["startedReply"].clone())?;
    let terminal: AdapterReply = serde_json::from_value(materialization["terminalReply"].clone())?;
    let calls: Vec<_> = events
        .iter()
        .enumerate()
        .filter(|(_, row)| row["direction"] == "to_host")
        .collect();
    ensure!(
        calls.len() == 3,
        "one open, one send, one reconcile Host call required"
    );
    let open: AdapterEnvelope = serde_json::from_value(calls[0].1["envelope"].clone())?;
    ensure!(
        matches!(open.body, Some(adapter_envelope::Body::OpenSession(value))
        if value.session_id == command.session_id && value.runtime_epoch == command.runtime_epoch
            && value.canonical_working_directory == worker["project"]),
        "Host open identity"
    );
    let send: AdapterEnvelope = serde_json::from_value(calls[1].1["envelope"].clone())?;
    let read: AdapterEnvelope = serde_json::from_value(calls[2].1["envelope"].clone())?;
    ensure!(
        send.body == Some(adapter_envelope::Body::Command(command.clone()))
            && read.body == Some(adapter_envelope::Body::Reconcile(request)),
        "actual Host send/reconcile envelopes"
    );
    let mut starts = 0;
    let mut terminals = 0;
    let mut observations = 0;
    let mut reports = 0;
    for (index, row) in events
        .iter()
        .enumerate()
        .filter(|(_, row)| row["direction"] == "from_host")
    {
        let envelope: AdapterEnvelope = serde_json::from_value(row["envelope"].clone())?;
        match envelope.body {
            Some(adapter_envelope::Body::Reply(reply))
                if reply.command_id == command.command_id =>
            {
                same_send(&reply, &command, &started.upstream_session_id)?;
                ensure!(index > calls[1].0 && index < calls[2].0, "send reply order");
                if let Some(adapter_reply::Evidence::TurnState(state)) = &reply.evidence {
                    match turn_state_event::State::try_from(state.state)? {
                        turn_state_event::State::Started => {
                            ensure!(
                                reply == started && terminals == 0,
                                "exact started Host reply"
                            );
                            starts += 1;
                        }
                        turn_state_event::State::Completed => {
                            ensure!(
                                reply == terminal && starts == 1,
                                "exact completed Host reply"
                            );
                            terminals += 1;
                        }
                        _ => anyhow::bail!("conflicting Host send terminal"),
                    }
                }
            }
            Some(adapter_envelope::Body::ReconcileObservation(observation)) => {
                ensure!(
                    index > calls[2].0
                        && serde_json::to_value(observation)? == worker["observation"],
                    "exact Host read observation"
                );
                observations += 1;
            }
            Some(adapter_envelope::Body::RuntimeOutput(runtime)) => {
                if let Some(runtime_event::Event::TurnModelReported(event)) =
                    runtime.event.and_then(|value| value.event)
                {
                    ensure!(
                        runtime.session_id == command.session_id
                            && runtime.runtime_epoch == command.runtime_epoch
                            && Some(&event.turn_id) == command.assigned_turn_id.as_ref(),
                        "Host routing report identity"
                    );
                    let report = event.report.context("native Host model report")?;
                    let bound = native.iter().any(|row| {
                        let message = &row["message"];
                        row["direction"] == "from_upstream"
                            && message["method"] == "model/rerouted"
                            && message["params"]["threadId"] == started.upstream_session_id
                            && message["params"]["turnId"].as_str()
                                == started.upstream_turn_id.as_deref()
                            && message["params"]["toModel"] == report.model_display_id
                            && serde_json::to_vec(message).is_ok_and(|bytes| {
                                event.source_evidence_digest
                                    == hash(
                                        b"IsleMind/desktop-link/codex-model-rerouted/v1",
                                        &bytes,
                                    )
                            })
                    });
                    ensure!(
                        bound
                            && report.kind
                                == turn_model_report::Kind::TurnModelReportAutoRoute as i32
                            && report.provider_display_name.is_empty()
                            && !report.fallback_reported,
                        "Host routing source digest and report semantics"
                    );
                    reports += 1;
                }
            }
            _ => {}
        }
    }
    ensure!(
        starts == 1 && terminals == 1 && observations == 1,
        "unique actual Host evidence"
    );
    let native_routes = native
        .iter()
        .filter(|row| {
            row["direction"] == "from_upstream" && row["message"]["method"] == "model/rerouted"
        })
        .count();
    ensure!(
        (native_routes == 0 && reports == 0) || (native_routes > 0 && reports > 0),
        "native routing declaration and Host report observation agree"
    );
    Ok(())
}

async fn supervise(config: &Path, output: &Path, mode: Mode) -> Result<()> {
    ensure!(
        cfg!(windows),
        "real pinned Windows runtime probe must run on Windows"
    );
    ensure!(
        output.is_absolute() && !output.exists(),
        "new absolute output directory required"
    );
    let verified = verified_profile(config)?;
    std::fs::create_dir(output)?;
    let output = std::fs::canonicalize(output)?;
    std::fs::create_dir(output.join("empty-project"))?;
    save(
        &output,
        "preflight.json",
        &json!({"schema":"islemind.codex-empty-read-preflight.v1",
        "sources":verified.sources,"mode":mode.name(),
        "totalHostDeadlineSeconds":mode.worker_seconds(),"readDeadlineSeconds":5,
        "pageLimit":3,"pageSize":20,"newEmptyProject":output.join("empty-project"),
        "profileSignatureVerified":true,"pinnedDefaultConformanceProfileVerified":true,
        "noModelWorkAuthorized":mode == Mode::Empty,
        "maximumModelTurns":usize::from(mode == Mode::Materialized),
        "modelTurnDeadlineSeconds":if mode == Mode::Materialized {110} else {0},
        "recommendedOuterDeadlineSeconds":if mode == Mode::Materialized {165} else {45},
        "modelPrompt":if mode == Mode::Materialized {Some(MATERIALIZE_PROMPT)} else {None},
        "originalUnknownCommandsTouched":false,"ledgerOrPhoneAcceptanceTested":false}),
    )?;
    let mut command = tokio::process::Command::new(std::env::current_exe()?);
    command
        .arg(mode.worker_flag())
        .arg(config)
        .arg(&output)
        .current_dir(&output)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::from(std::fs::File::create_new(
            output.join("worker-stdout.log"),
        )?))
        .stderr(Stdio::from(std::fs::File::create_new(
            output.join("worker-stderr.log"),
        )?));
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn()?;
    let worker_pid = child.id();
    let status = match tokio::time::timeout(
        Duration::from_secs(mode.worker_seconds()),
        child.wait(),
    )
    .await
    {
        Ok(status) => status?,
        Err(_) => {
            child.kill().await?;
            let status = child.wait().await?;
            save(
                &output,
                "result.json",
                &json!({"schema":"islemind.codex-empty-read-probe.v1",
                "passed":false,"timedOut":true,"workerPid":worker_pid,"workerExitObserved":true,
                "workerExitCode":status.code(),"fullUnknownAcceptancePassed":false,
                "mode":mode.name(),"ledgerOrPhoneAcceptanceTested":false,
                "originalUnknownCommandsTouched":false}),
            )?;
            anyhow::bail!(
                "{}-second Host worker deadline; capture retained",
                mode.worker_seconds()
            );
        }
    };
    let worker_result = std::fs::read(output.join("worker-result.json")).unwrap_or_default();
    let worker: Value = serde_json::from_slice(&worker_result).unwrap_or_else(|_| {
        json!({
            "passed":false,"reason":"Host worker result missing or malformed after process exit"
        })
    });
    let audit_result = if status.success() {
        complete_trace(&output.join("native.jsonl")).and_then(|trace| {
            ensure!(worker["mode"] == mode.name(), "worker mode identity");
            let mut result = audit(&trace, &worker)?;
            if mode == Mode::Materialized {
                audit_host_materialization(
                    &complete_trace(&output.join("host-events.jsonl"))?,
                    &worker,
                    &trace,
                )?;
                result["actualHostCommandsAndRepliesVerified"] = json!(true);
            }
            Ok(result)
        })
    } else {
        Err(anyhow::anyhow!(
            "Host worker failed; inspect worker-result.json"
        ))
    };
    let unchanged = verified.sources.iter().all(|source| {
        source["path"]
            .as_str()
            .and_then(|path| fingerprint(Path::new(path)).ok())
            .as_ref()
            == Some(source)
    });
    let passed = audit_result.is_ok() && unchanged;
    let audit_value = match audit_result {
        Ok(value) => value,
        Err(error) => json!({"passed":false,"reason":error.to_string()}),
    };
    save(&output, "trace-audit.json", &audit_value)?;
    save(
        &output,
        "result.json",
        &json!({"schema":"islemind.codex-empty-read-probe.v1",
        "passed":passed,"timedOut":false,"workerPid":worker_pid,"workerExitObserved":true,
        "mode":mode.name(),
        "workerExitCode":status.code(),"windowsJobEstablishedBeforeUpstream":worker["windowsJobEstablishedBeforeUpstream"],
        "workerJobHandlesClosedOnProcessExit":worker["windowsJobEstablishedBeforeUpstream"] == true,"pinnedSourceFilesUnchanged":unchanged,
        "traceAudit":audit_value,"workerResultSha256":hex::encode(Sha256::digest(worker_result)),
        "nativeTrace":fingerprint(&output.join("native.jsonl")).ok(),
        "originalUnknownCommandsTouched":false,"syntheticUnknownReferences":true,
        "fullUnknownAcceptancePassed":false,"ledgerOrPhoneAcceptanceTested":false,
        "realTerminalOrRunningTargetEvidenceProduced":passed && mode == Mode::Materialized,
        "maximumModelTurns":usize::from(mode == Mode::Materialized),
        "scope":if mode == Mode::Materialized {
            "Same real Host/schema/materialized-turn read only. Actual send identity uses explicitly synthetic non-ledger digests; no Phone UNKNOWN entrypoint, ledger barrier or original UNKNOWN tested. Native routing declarations do not establish Phone/UI routing acceptance."
        } else {
            "Real Host/schema/empty-history path only; missing synthetic target does not prove an original command was unexecuted."
        }}),
    )?;
    ensure!(
        passed,
        "real {} Host probe did not pass; evidence retained",
        mode.name()
    );
    println!(
        "Real Codex {} read probe passed; ledger/Phone UNKNOWN remains untested.",
        mode.name()
    );
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args
        .first()
        .is_some_and(|arg| arg == "--host-worker" || arg == "--materialized-host-worker")
    {
        ensure!(
            args.len() == 3 && cfg!(windows),
            "internal Windows Host worker arguments"
        );
        let output = PathBuf::from(&args[2]);
        let job = ManagedJob::join_current_process()?;
        let mode = if args[0] == "--materialized-host-worker" {
            Mode::Materialized
        } else {
            Mode::Empty
        };
        let result = worker(Path::new(&args[1]), &output, mode).await;
        let passed = result.is_ok();
        let value = match result {
            Ok(value) => value,
            Err(error) => {
                json!({"passed":false,"reason":format!("{error:#}"),"windowsJobEstablishedBeforeUpstream":true})
            }
        };
        let saved = save(&output, "worker-result.json", &value);
        // Exit releases the Job handle after worker-result is flushed. Do not
        // drop it normally: this process itself belongs to that kill-on-close Job.
        std::mem::forget(job);
        std::process::exit(if passed && saved.is_ok() { 0 } else { 1 });
    }
    let materialized = args.first().is_some_and(|arg| arg == "--materialized-turn");
    ensure!(
        args.len() == if materialized { 3 } else { 2 },
        "usage: codex_read_only_probe [--materialized-turn] CONFIG NEW_ABSOLUTE_OUTPUT"
    );
    let offset = usize::from(materialized);
    let mode = if materialized {
        Mode::Materialized
    } else {
        Mode::Empty
    };
    supervise(Path::new(&args[offset]), Path::new(&args[offset + 1]), mode).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capture() -> (Vec<Value>, Value) {
        let metadata = json!({"id":"read-meta","result":{"thread":{"id":"new-thread","status":{"type":"idle"},"turns":[]}}});
        let turns = json!({"id":"read-page","result":{"data":[],"nextCursor":null}});
        let messages = [
            (
                "to_upstream",
                json!({"id":"init","method":"initialize","params":{}}),
            ),
            ("from_upstream", json!({"id":"init","result":{}})),
            ("to_upstream", json!({"method":"initialized"})),
            (
                "to_upstream",
                json!({"id":"start","method":"thread/start","params":{"cwd":"C:\\probe\\empty-project","config":{"mcp_servers":{}}}}),
            ),
            (
                "from_upstream",
                json!({"id":"start","result":{"thread":{"id":"new-thread"}}}),
            ),
            (
                "to_upstream",
                json!({"id":"models","method":"model/list","params":{}}),
            ),
            ("from_upstream", json!({"id":"models","result":{"data":[]}})),
            (
                "to_upstream",
                json!({"id":"read-meta","method":"thread/read","params":{"threadId":"new-thread","includeTurns":false}}),
            ),
            ("from_upstream", metadata.clone()),
            (
                "to_upstream",
                json!({"id":"read-page","method":"thread/turns/list","params":{"threadId":"new-thread","cursor":null,"limit":20,"sortDirection":"desc","itemsView":"notLoaded"}}),
            ),
            ("from_upstream", turns.clone()),
        ];
        let trace = messages.into_iter().enumerate().map(|(index,(direction,message))|json!({"seq":index+1,"direction":direction,"message":message})).collect();
        let request = AdapterReconcile {
            upstream_session_id: Some("new-thread".into()),
            upstream_turn_id: Some("probe-missing-turn-unique".into()),
            ..Default::default()
        };
        let bytes = serde_json::to_vec(&turns).unwrap();
        let mut digest = Sha256::new();
        digest.update((bytes.len() as u64).to_be_bytes());
        digest.update(bytes);
        let observation = AdapterReconcileObservation {
            request: Some(request.clone()),
            result: adapter_reconcile_observation::Result::MetadataObserved as i32,
            thread_status: "idle".into(),
            evidence_digest: Sha256::digest(serde_json::to_vec(&metadata).unwrap()).to_vec(),
            turn_result: adapter_reconcile_observation::TurnResult::NotObserved as i32,
            scanned_pages: 1,
            turn_evidence_digest: digest.finalize().to_vec(),
            ..Default::default()
        };
        (
            trace,
            json!({"request":request,"observation":observation,"project":"C:\\probe\\empty-project","newThreadId":"new-thread"}),
        )
    }

    #[test]
    fn independent_native_audit_accepts_only_empty_bound_read_evidence() {
        let (trace, worker) = capture();
        assert!(audit(&trace, &worker).is_ok());
        for field in 0..5 {
            let (mut trace, mut worker) = capture();
            match field {
                0 => trace[9]["message"]["params"]["itemsView"] = json!("full"),
                1 => trace[10]["message"]["result"]["data"] = json!([{"id":"unexpected-turn"}]),
                2 => trace[8]["message"]["result"]["thread"]["id"] = json!("foreign-thread"),
                3 => worker["observation"]["scannedPages"] = json!(2),
                _ => worker["observation"]["turnResult"] = json!(2),
            }
            assert!(
                audit(&trace, &worker).is_err(),
                "independent audit mutation {field}"
            );
        }
    }

    #[test]
    fn incomplete_native_trace_is_rejected() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("trace.jsonl");
        std::fs::write(&path, b"{\"seq\":1}").unwrap();
        assert!(complete_trace(&path).is_err());
    }

    #[test]
    fn model_work_and_callback_answers_fail_the_allowlist() {
        for message in [
            json!({"method":"turn/start","id":"x"}),
            json!({"method":"thread/resume","id":"x"}),
            json!({"method":"turn/steer","id":"x"}),
            json!({"method":"turn/interrupt","id":"x"}),
            json!({"id":"callback","result":{"answers":{}}}),
        ] {
            let (mut trace, worker) = capture();
            let seq = trace.len() + 1;
            trace.push(json!({"seq":seq,"direction":"to_upstream","message":message}));
            assert!(audit(&trace, &worker).is_err());
        }
    }

    fn materialized_capture() -> (Vec<Value>, Value, Vec<Value>) {
        let (mut trace, mut worker) = capture();
        let command = AdapterCommand {
            session_id: "probe-session".into(),
            runtime_epoch: "probe-epoch".into(),
            command_id: "probe-send".into(),
            dispatch_attempt_id: "probe-attempt".into(),
            assigned_turn_id: Some("probe-internal-turn".into()),
            model_binding: Some(AdapterModelBinding {
                model_revision: 1,
                selections: vec![AdapterModelValue {
                    kind: ModelSettingKind::Model as i32,
                    source_selector_id: "model".into(),
                    source_value_id: "selected-model".into(),
                }],
                ..Default::default()
            }),
            operation: Some(adapter_command::Operation::SendMessage(SendMessage {
                text: MATERIALIZE_PROMPT.into(),
                position: Some(send_message::Position::FirstTurn(InitialTurn {})),
                expected_model_revision: 1,
            })),
        };
        let started = AdapterReply {
            session_id: command.session_id.clone(),
            runtime_epoch: command.runtime_epoch.clone(),
            command_id: command.command_id.clone(),
            dispatch_attempt_id: command.dispatch_attempt_id.clone(),
            upstream_session_id: "new-thread".into(),
            upstream_turn_id: Some("actual-native-turn".into()),
            upstream_operation_id: "\"model-turn\"".into(),
            outcome: adapter_reply::Outcome::UpstreamState as i32,
            evidence: Some(adapter_reply::Evidence::TurnState(TurnStateEvent {
                turn_id: command.assigned_turn_id.clone().unwrap(),
                state: turn_state_event::State::Started as i32,
                ..Default::default()
            })),
            ..Default::default()
        };
        let mut terminal = started.clone();
        terminal.upstream_operation_id.clear();
        terminal.evidence = Some(adapter_reply::Evidence::TurnState(TurnStateEvent {
            turn_id: command.assigned_turn_id.clone().unwrap(),
            state: turn_state_event::State::Completed as i32,
            ..Default::default()
        }));
        let request = AdapterReconcile {
            session_id: command.session_id.clone(),
            runtime_epoch: command.runtime_epoch.clone(),
            original_runtime_epoch: command.runtime_epoch.clone(),
            command_id: command.command_id.clone(),
            dispatch_attempt_id: command.dispatch_attempt_id.clone(),
            upstream_session_id: Some(started.upstream_session_id.clone()),
            upstream_operation_id: Some(started.upstream_operation_id.clone()),
            upstream_turn_id: started.upstream_turn_id.clone(),
            operation: RemoteOperation::SendMessage as i32,
            request_id: "00112233445566778899aabbccddeeff".into(),
            command_digest: Sha256::digest(serde_json::to_vec(&command).unwrap()).to_vec(),
            target_digest: synthetic_target_digest(&command, &started).unwrap(),
            blocker_id: "probe-synthetic-blocker-no-ledger".into(),
        };
        trace.splice(7..7, [
            json!({"direction":"to_upstream","message":{"id":"model-turn","method":"turn/start","params":{"threadId":"new-thread","input":[{"type":"text","text":MATERIALIZE_PROMPT}],"model":"selected-model"}}}),
            json!({"direction":"from_upstream","message":{"id":"model-turn","result":{"turn":{"id":"actual-native-turn","status":"inProgress","items":[]}}}}),
            json!({"direction":"from_upstream","message":{"method":"item/agentMessage/delta","params":{"threadId":"new-thread","turnId":"actual-native-turn","itemId":"assistant-item","delta":"OK"}}}),
            json!({"direction":"from_upstream","message":{"method":"turn/completed","params":{"threadId":"new-thread","turn":{"id":"actual-native-turn","status":"completed","items":[]}}}}),
        ]);
        for (index, row) in trace.iter_mut().enumerate() {
            row["seq"] = json!(index + 1);
        }
        let page = trace.last_mut().unwrap();
        page["message"]["result"]["data"] = json!([{"id":"actual-native-turn","status":"completed","items":[],"itemsView":"notLoaded"}]);
        let bytes = serde_json::to_vec(&page["message"]).unwrap();
        let mut digest = Sha256::new();
        digest.update((bytes.len() as u64).to_be_bytes());
        digest.update(bytes);
        let mut observation: AdapterReconcileObservation =
            serde_json::from_value(worker["observation"].clone()).unwrap();
        observation.request = Some(request.clone());
        observation.turn_result = adapter_reconcile_observation::TurnResult::Observed as i32;
        observation.turn_id = started.upstream_turn_id.clone();
        observation.turn_status = "completed".into();
        observation.scanned_turns = 1;
        observation.turn_evidence_digest = digest.finalize().to_vec();
        worker["mode"] = json!("materialized-turn");
        worker["request"] = json!(request);
        worker["observation"] = json!(observation);
        worker["readElapsedMillis"] = json!(50);
        worker["materialization"] = json!({"command":command,"startedReply":started,"terminalReply":terminal,"elapsedMillis":1000});
        let events = vec![
            json!({"direction":"to_host","envelope":AdapterEnvelope { body:Some(adapter_envelope::Body::OpenSession(AdapterOpenSession {
                session_id:command.session_id.clone(),runtime_epoch:command.runtime_epoch.clone(),
                canonical_working_directory:"C:\\probe\\empty-project".into(),..Default::default()
            }))}}),
            json!({"direction":"to_host","envelope":AdapterEnvelope { body:Some(adapter_envelope::Body::Command(command))}}),
            json!({"direction":"from_host","envelope":AdapterEnvelope { body:Some(adapter_envelope::Body::Reply(started))}}),
            json!({"direction":"from_host","envelope":AdapterEnvelope { body:Some(adapter_envelope::Body::Reply(terminal))}}),
            json!({"direction":"to_host","envelope":AdapterEnvelope { body:Some(adapter_envelope::Body::Reconcile(request))}}),
            json!({"direction":"from_host","envelope":AdapterEnvelope { body:Some(adapter_envelope::Body::ReconcileObservation(observation))}}),
        ];
        (trace, worker, events)
    }

    #[test]
    fn completed_materialized_turn_requires_real_native_and_host_bindings() {
        let (trace, worker, events) = materialized_capture();
        let result = audit(&trace, &worker).unwrap();
        assert_eq!(result["modelInferenceRequestsObserved"], 1);
        assert_eq!(result["completedTargetObserved"], true);
        assert_eq!(result["fullUnknownAcceptancePassed"], false);
        assert!(audit_host_materialization(&events, &worker, &trace).is_ok());
    }

    #[test]
    fn materialized_audit_rejects_extra_inference_wrong_identity_and_tool_evidence() {
        for mutation in 0..10 {
            let (mut trace, mut worker, _) = materialized_capture();
            match mutation {
                0 => { let extra = trace[7].clone(); trace.push(extra); }
                1 => worker["materialization"]["startedReply"]["dispatchAttemptId"] = json!("foreign-attempt"),
                2 => worker["request"]["upstreamTurnId"] = json!("foreign-turn"),
                3 => worker["observation"]["turnStatus"] = json!("inProgress"),
                4 => trace[10]["message"]["params"]["turn"]["status"] = json!("failed"),
                5 => worker["materialization"]["command"]["operation"]["sendMessage"]["text"] = json!("do something else"),
                6 => trace.push(json!({"direction":"from_upstream","message":{"method":"item/started","params":{"item":{"type":"commandExecution"}}}})),
                7 => trace.push(json!({"direction":"from_upstream","message":{"id":71,"method":"item/tool/requestUserInput","params":{}}})),
                8 => trace.last_mut().unwrap()["message"]["result"]["data"][0]["itemsView"] = json!("full"),
                _ => worker["readElapsedMillis"] = json!(5001),
            }
            for (index, row) in trace.iter_mut().enumerate() {
                row["seq"] = json!(index + 1);
            }
            assert!(
                audit(&trace, &worker).is_err(),
                "materialized mutation {mutation}"
            );
        }
    }

    #[test]
    fn host_audit_rejects_missing_reordered_or_conflicting_actual_replies() {
        for mutation in 0..4 {
            let (trace, worker, mut events) = materialized_capture();
            match mutation {
                0 => {
                    events.remove(1);
                }
                1 => events.swap(1, 3),
                2 => {
                    let duplicate = events[3].clone();
                    events.insert(4, duplicate);
                }
                _ => {
                    events[3]["envelope"]["body"]["reply"]["upstreamTurnId"] = json!("foreign-turn")
                }
            }
            assert!(
                audit_host_materialization(&events, &worker, &trace).is_err(),
                "Host mutation {mutation}"
            );
        }
    }
}
