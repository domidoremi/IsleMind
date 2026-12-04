//! A real blocking question followed by a scoped engineering task.
use super::*;
use desktop_link_protocol::{answer_value, question_field, FieldAnswer, QuestionRequestedEvent};
use sha2::{Digest, Sha256};
use std::io::Write;
#[path = "question_proof.rs"]
mod proof;

const FIELD: &str = "interval_policy";
const POLICY: &str = "Treat empty or reversed intervals as non-overlapping: return False, without raising an exception.";

async fn create(
    phone: &Phone,
    service: &Arc<Service>,
    output: &Path,
    reviewed_patch: bool,
) -> Result<(String, String)> {
    let offer = service
        .offers
        .lock()
        .unwrap()
        .create(&format!("ws://{}", super::service_endpoint(output)?))?;
    let sas = phone.scan_pairing(&serde_json::to_string(&offer)?).await?;
    service
        .offers
        .lock()
        .unwrap()
        .confirm(&offer.offer_id, &sas)?;
    action(phone, json!({"type":"confirmPairing","sas":sas})).await?;
    let peer = admin::execute(service, admin::LocalAction::Status)?["devices"][0].clone();
    let permissions = if reviewed_patch {
        vec![1, 2, 3]
    } else {
        vec![1, 2, 3, 4]
    };
    admin::execute(
        service,
        serde_json::from_value(json!({"type":"setGrants",
        "clientDeviceId":peer["clientDeviceId"],"pairingEpoch":peer["pairingEpoch"],
        "grants":[{"projectIndex":0,"profileIndex":0,"permissions":permissions}]}))?,
    )?;
    let device = phone.view()?.devices[0].device_id.clone();
    action(phone, json!({"type":"connect","deviceId":device})).await?;
    action(phone, json!({"type":"acquireCreate","catalogIndex":0})).await?;
    save(
        output,
        "create-attempt.json",
        &json!({"maximumSessions":1,"automaticRetry":false}),
    )?;
    let id = submit(phone, json!({"type":"create","catalogIndex":0})).await?;
    let receipt = terminal(phone, &id, 40).await?;
    save(output, "create-receipt.json", &receipt)?;
    ensure!(receipt.status == 5, "real session creation failed");
    let session = receipt.session_id.context("new session")?;
    save(
        output,
        "session.json",
        &json!({"sessionId":session,"realSessionsCreated":1,
        "maximumSessions":1,"runnerPid":std::process::id()}),
    )?;
    lease(phone, &session).await?;
    Ok((session, device))
}

pub async fn run(
    phone: &Phone,
    service: &Arc<Service>,
    project: &Path,
    output: &Path,
    reviewed_patch: bool,
) -> Result<Value> {
    let prompt = if reviewed_patch {
        let source = std::fs::read_to_string(project.join("intervals.py"))?;
        let tests = std::fs::read_to_string(project.join("test_intervals.py"))?;
        ensure!(
            source.len() + tests.len() <= 8192,
            "isolated fixture too large"
        );
        format!(
            "Fix the half-open interval overlap logic and add regression tests for this small Python project. \
             FIRST call request_user_input exactly once with one non-secret question, id {FIELD}, isOther=true. \
             Ask how to handle empty or reversed intervals, with exactly these two choices: Treat as empty and Reject with ValueError. \
             After the answer, supply complete replacements for both files, preserving the existing unittest cases. \
             Add discriminating tests for adjacency in either order, identical nonempty intervals, and empty/reversed intervals in either position. \
             Do not call any tool other than the required question; do not access files, run commands, or claim you ran tests. \
             An independent reviewer will apply the proposed replacements in the isolated project and execute the tests. \
             Return one JSON object with precisely three string keys: intervals.py, test_intervals.py, explanation. \
             The first two strings must contain complete Python file contents with escaped newlines in the JSON. \
             No prose outside the JSON. Here are the input files:\nintervals.py:\n{source}\ntest_intervals.py:\n{tests}"
        )
    } else {
        let python = PathBuf::from(
            std::env::var_os("ISLEMIND_CONFORMANCE_PYTHON")
                .context("set absolute ISLEMIND_CONFORMANCE_PYTHON")?,
        );
        ensure!(
            python.is_absolute() && python.is_file(),
            "absolute Python executable required"
        );
        format!(
        "Fix the half-open interval overlap logic in this isolated Python project. \
         Before reading or changing files or running any shell command, call request_user_input \
         exactly once with one non-secret question, id {FIELD}, isOther=true. Ask how to handle \
         empty or reversed intervals; offer two choices, Treat as empty and Reject with ValueError. \
         Use the answer to implement the selected policy. Reproduce the existing adjacent-interval \
         failure by running \"{}\" -B -m unittest -v before editing. Then use apply_patch to update only \
         intervals.py and test_intervals.py. Keep existing tests, add boundary cases for adjacency, \
         true overlap, empty and reversed inputs in both argument positions; run the same unittest \
         command again and explain the change. Work only in the assigned project. Use only local \
         shell and apply_patch in addition to the question. No network, MCP, subagents, credentials, \
         other repositories, or changes to the sandbox or approval policy.",
        python.display()
        )
    };
    let (session, device) = create(phone, service, output, reviewed_patch).await?;
    save(
        output,
        "question-engineering-intent.json",
        &json!({"maximumModelTurns":1,"maximumAnswers":1,"automaticApproval":false,"reviewedPatch":reviewed_patch}),
    )?;
    let send_id = send(phone, &session, &prompt).await?;
    save(
        output,
        "send-command-id.json",
        &json!({"commandId":send_id}),
    )?;
    let mut last_lease = Instant::now();
    let mut answer_id = None;
    let mut observed_question = None;
    let mut review = ApprovalReview::default();
    loop {
        let snapshot = refresh(phone, &session).await?;
        let send_receipt = receipt(phone, &send_id).await?;
        let mut questions =
            snapshot
                .pending_controls
                .iter()
                .filter_map(|pending| match &pending.control {
                    Some(pending_control::Control::Question(question)) => Some(question),
                    _ => None,
                });
        if let Some(question) = questions.next() {
            ensure!(
                questions.next().is_none(),
                "unexpected second active question"
            );
            if let Some(previous) = observed_question.as_ref() {
                ensure!(previous == question, "unexpected follow-up question");
            } else {
                ensure!(question.fields.len() == 1, "one question field required");
                let field = &question.fields[0];
                ensure!(
                    field.field_id == FIELD
                        && matches!(field.input, Some(question_field::Input::TextInput(_)))
                        && field.label.contains("Treat as empty")
                        && field.label.contains("Reject with ValueError"),
                    "native Other text question required"
                );
                let answers = vec![FieldAnswer {
                    field_id: field.field_id.clone(),
                    value: Some(desktop_link_protocol::AnswerValue {
                        value: Some(answer_value::Value::Text(POLICY.into())),
                    }),
                }];
                save(output, "question-snapshot.json", &snapshot)?;
                observed_question = Some(question.clone());
                let id = submit(
                    phone,
                    json!({"type":"answer","sessionId":session,
                    "sessionRevision":snapshot.session_revision.to_string(),
                    "questionId":question.question_id,"answers":answers}),
                )
                .await?;
                save(
                    output,
                    "answer-command-id.json",
                    &json!({"commandId":id,
                    "answersSubmitted":1,"retryPermitted":false}),
                )?;
                answer_id = Some(id);
            }
        }
        let answer = match &answer_id {
            Some(id) => Some(receipt(phone, id).await?),
            None => None,
        };
        let answer_applied = answer.as_ref().is_some_and(|r| r.status == 5);
        ensure!(
            answer.as_ref().is_none_or(|r| r.status <= 5),
            "answer did not apply"
        );
        if answer_applied && !reviewed_patch {
            review.update(phone, &session, &snapshot, output).await?;
        } else {
            ensure!(
                !snapshot.pending_controls.iter().any(|pending| matches!(
                    pending.control,
                    Some(pending_control::Control::Approval(_))
                )),
                "tool approval is not permitted at this stage"
            );
        }
        if send_receipt.status >= 5 {
            ensure!(
                send_receipt.status == 5 && answer_applied,
                "engineering turn did not complete with an applied answer"
            );
            review.verify_applied(phone, output).await?;
            break;
        }
        if last_lease.elapsed().as_secs() >= 6 {
            lease(phone, &session).await?;
            last_lease = Instant::now();
        }
        sleep(Duration::from_millis(200)).await;
    }
    let send_evidence = command_evidence(service, output, &send_id)?;
    save(output, "send-evidence.json", &send_evidence)?;
    if !reviewed_patch {
        for name in ["intervals.py", "test_intervals.py"] {
            std::fs::copy(project.join(name), output.join(format!("after-{name}")))?;
        }
    }
    let final_snapshot = refresh(phone, &session).await?;
    save(output, "final-snapshot.json", &final_snapshot)?;
    let answer_id = answer_id.context("answer ID")?;
    let answer_evidence = command_evidence(service, output, &answer_id)?;
    save(
        output,
        "answer-evidence-before-reconnect.json",
        &answer_evidence,
    )?;
    let persisted: CommandReceipt = serde_json::from_value(answer_evidence["receipt"].clone())?;
    save(
        output,
        "answer-phone-receipt-before-reconnect.json",
        &receipt(phone, &answer_id).await?,
    )?;
    let counts_before = trace_counts(output)?;
    action(phone, json!({"type":"disconnect"})).await?;
    action(phone, json!({"type":"connect","deviceId":device})).await?;
    let recovered = receipt(phone, &answer_id).await?;
    ensure!(
        recovered == persisted,
        "reconnected Phone answer receipt differs"
    );
    save(
        output,
        "answer-evidence-after-reconnect.json",
        &command_evidence(service, output, &answer_id)?,
    )?;
    save(
        output,
        "answer-phone-receipt-after-reconnect.json",
        &recovered,
    )?;
    ensure!(
        trace_counts(output)? == counts_before,
        "reconnect repeated a native operation"
    );
    let (summary, proposal) = capture(
        output,
        &session,
        &send_id,
        &answer_id,
        &observed_question.context("observed question")?,
        reviewed_patch,
    )?;
    if let Some(proposal) = proposal {
        save(output, "agent-proposal.json", &proposal)?;
    }
    Ok(summary)
}

fn read(output: &Path, name: &str) -> Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(output.join(name))?)?)
}

fn capture(
    output: &Path,
    session: &str,
    send_id: &str,
    answer_id: &str,
    question: &QuestionRequestedEvent,
    reviewed_patch: bool,
) -> Result<(Value, Option<Value>)> {
    let send_evidence = read(output, "send-evidence.json")?;
    let answer_evidence = read(output, "answer-evidence-before-reconnect.json")?;
    ensure!(
        answer_evidence == read(output, "answer-evidence-after-reconnect.json")?
            && answer_evidence["receipt"]
                == read(output, "answer-phone-receipt-before-reconnect.json")?
            && answer_evidence["receipt"]
                == read(output, "answer-phone-receipt-after-reconnect.json")?,
        "Phone answer receipt or persisted native evidence changed across reconnect"
    );
    let trace = rows(&output.join("native.jsonl"))?;
    let ipc = rows(&output.join("adapter-ipc.jsonl"))?;
    let binding = proof::bind(proof::Capture {
        trace: &trace,
        ipc: &ipc,
        session,
        send_id,
        answer_id,
        field_id: FIELD,
        answer_text: POLICY,
        question,
        expected: &json!({"answers":{(FIELD):{"answers":[POLICY]}}}),
        send_evidence: &send_evidence,
        answer_evidence: &answer_evidence,
    })?;
    let methods: Vec<_> = trace
        .iter()
        .filter(|row| row["direction"] == "to_upstream")
        .filter_map(|row| row["message"]["method"].as_str())
        .collect();
    ensure!(
        methods
            .iter()
            .filter(|method| **method == "thread/start")
            .count()
            == 1
            && methods
                .iter()
                .filter(|method| **method == "turn/start")
                .count()
                == 1
            && !methods.contains(&"thread/resume"),
        "unexpected native session or send count"
    );
    let mut adjacent_failure = None;
    let mut patches = Vec::new();
    let mut passing_test = None;
    let mut reroutes = 0;
    let mut final_message = None;
    for (index, row) in trace.iter().enumerate() {
        let message = &row["message"];
        let p = &message["params"];
        if row["direction"] != "from_upstream"
            || p["threadId"] != binding["nativeQuestionThreadId"]
            || p["turnId"] != binding["nativeQuestionTurnId"]
        {
            continue;
        }
        if message["method"] == "model/rerouted" {
            reroutes += 1;
        }
        if reviewed_patch {
            ensure!(
                !matches!(
                    message["method"].as_str(),
                    Some(
                        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
                    )
                ),
                "unexpected native tool approval in patch-only mode"
            );
            if message["method"] == "item/started" || message["method"] == "item/completed" {
                let item = &p["item"];
                ensure!(
                    !matches!(
                        item["type"].as_str(),
                        Some(
                            "commandExecution"
                                | "fileChange"
                                | "mcpToolCall"
                                | "dynamicToolCall"
                                | "collabAgentToolCall"
                                | "webSearch"
                        )
                    ),
                    "unexpected native tool item in patch-only mode"
                );
                if message["method"] == "item/completed"
                    && item["type"] == "agentMessage"
                    && binding["exactFunctionCallOutputIndex"]
                        .as_u64()
                        .is_some_and(|start| start < index as u64)
                    && binding["terminalIndex"]
                        .as_u64()
                        .is_some_and(|end| (index as u64) < end)
                {
                    final_message = Some((index + 1, item));
                }
            }
            continue;
        }
        if message["method"] != "item/completed" {
            continue;
        }
        let item = &p["item"];
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        let entry = json!({"sequence":index+1,"itemId":id,"status":item["status"],"exitCode":item["exitCode"]});
        match item["type"].as_str() {
            Some("commandExecution")
                if item["command"]
                    .as_str()
                    .is_some_and(|s| s.contains("-m unittest")) =>
            {
                let text = item["aggregatedOutput"].as_str().unwrap_or_default();
                if item["exitCode"] == 1
                    && text.contains("FAIL: test_adjacent")
                    && patches.is_empty()
                {
                    adjacent_failure = Some(entry);
                } else if item["exitCode"] == 0
                    && text.contains("Ran ")
                    && text.contains("OK")
                    && !patches.is_empty()
                {
                    passing_test = Some(entry);
                }
            }
            Some("fileChange") if item["status"] == "completed" => patches.push(entry),
            _ => {}
        }
    }
    if reviewed_patch {
        let (seq, item) = final_message.context("completed engineering proposal missing")?;
        let text = item["text"].as_str().context("proposal text")?;
        ensure!(text.len() <= 32 * 1024, "unbounded proposal text");
        let proposal = parse_proposal(text)?;
        let digest = hex::encode(Sha256::digest(serde_json::to_vec(&proposal)?));
        return Ok((
            json!({"schema":"islemind.codex-question-patch.v1","binding":binding,
            "proposal":{"itemId":item["id"],"sequence":seq,"sha256":digest},
            "nativeRecords":trace.len(),"ipcRecords":ipc.len(),"reconnectUnchanged":true,
            "reroutesObserved":reroutes,"agentToolExecutionVerified":false,
            "independentEngineeringVerified":false,"acceptedL2AndM1":false}),
            Some(proposal),
        ));
    }
    let failed =
        adjacent_failure.context("native reproduction of test_adjacent failed or missing")?;
    let passed = passing_test.context("native post-edit unittest success missing")?;
    let seq = |entry: &Value| entry["sequence"].as_u64().unwrap_or(0);
    ensure!(
        binding["exactFunctionCallOutputIndex"]
            .as_u64()
            .is_some_and(|i| i + 1 < seq(&failed))
            && !patches.is_empty()
            && patches
                .iter()
                .all(|patch| seq(&failed) < seq(patch) && seq(patch) < seq(&passed))
            && binding["terminalIndex"]
                .as_u64()
                .is_some_and(|i| seq(&passed) < i + 1),
        "native answer/reproduction/edit/test/terminal order not established"
    );
    Ok((
        json!({"schema":"islemind.codex-question-engineering.v1","binding":binding,
        "nativeReproduction":failed,"nativePatches":patches,"nativeUnittest":passed,
        "nativeRecords":trace.len(),"ipcRecords":ipc.len(),"configuredSessionCount":1,
        "reconnectUnchanged":true,"reroutesObserved":reroutes,
        "independentEngineeringVerified":false,"acceptedL2AndM1":false}),
        None,
    ))
}

fn parse_proposal(text: &str) -> Result<Value> {
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct Proposal {
        #[serde(rename = "intervals.py")]
        source: String,
        #[serde(rename = "test_intervals.py")]
        tests: String,
        explanation: String,
    }
    let text = text.trim();
    let json = text
        .strip_prefix("```json")
        .and_then(|inner| inner.strip_suffix("```"))
        .unwrap_or(text);
    let proposal: Proposal = serde_json::from_str(json)?;
    ensure!(
        !proposal.source.trim().is_empty()
            && !proposal.tests.trim().is_empty()
            && !proposal.explanation.trim().is_empty(),
        "empty proposal field"
    );
    Ok(serde_json::to_value(proposal)?)
}

pub fn audit(output: &Path, report: &Path) -> Result<()> {
    let snapshot: SessionSnapshot =
        serde_json::from_value(read(output, "question-snapshot.json")?)?;
    let question = snapshot
        .pending_controls
        .iter()
        .find_map(|pending| match &pending.control {
            Some(pending_control::Control::Question(question)) => Some(question),
            _ => None,
        })
        .context("question snapshot")?;
    let send = read(output, "send-command-id.json")?;
    let answer = read(output, "answer-command-id.json")?;
    let intent = read(output, "question-engineering-intent.json")?;
    let reviewed_patch = intent["reviewedPatch"].as_bool().context("patch mode")?;
    let (verified, proposal) = capture(
        output,
        &snapshot.session_id,
        send["commandId"].as_str().context("send ID")?,
        answer["commandId"].as_str().context("answer ID")?,
        question,
        reviewed_patch,
    )?;
    if let Some(proposal) = proposal {
        ensure!(
            read(output, "agent-proposal.json")? == proposal,
            "saved proposal differs from native text"
        );
    }
    ensure!(
        read(output, "result.json")? == verified,
        "recomputed native evidence differs from original result"
    );
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(report)?;
    serde_json::to_writer_pretty(&mut out, &verified)?;
    out.write_all(b"\n")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposal_requires_only_the_two_named_files_and_explanation() {
        let good =
            r#"{"intervals.py":"source\n","test_intervals.py":"tests\n","explanation":"fix"}"#;
        assert_eq!(
            parse_proposal(&format!("```json\n{good}\n```")).unwrap()["intervals.py"],
            "source\n"
        );
        for bad in [
            r#"{"intervals.py":"source","intervals.py":"other","test_intervals.py":"tests","explanation":"fix"}"#,
            r#"{"../intervals.py":"source","test_intervals.py":"tests","explanation":"fix"}"#,
            r#"{"intervals.py":"","test_intervals.py":"tests","explanation":"fix"}"#,
        ] {
            assert!(parse_proposal(bad).is_err());
        }
    }
}
