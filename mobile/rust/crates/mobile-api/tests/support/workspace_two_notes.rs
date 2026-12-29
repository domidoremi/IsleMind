use super::*;

fn read_pair(socket: TcpStream, second_source: i32) -> Result<()> {
    let delta = |calls: Value| json!({"choices":[{"index":0,"delta":{"tool_calls":calls},"finish_reason":null}]});
    let start = delta(json!([
        {"index":0,"id":"read-a","type":"function","function":{"name":TOOL,"arguments":"{\"source_number\":"}},
        {"index":1,"id":"read-b","type":"function","function":{"name":TOOL,"arguments":"{\"source_number\":"}}
    ]));
    let second = delta(json!([
        {"index":1,"function":{"arguments":format!("{second_source}}}")}}
    ]));
    let first = delta(json!([{"index":0,"function":{"arguments":"1}"}}]));
    let end = json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]});
    reply(
        socket,
        "text/event-stream",
        &format!(
            "data: {start}\r\n\r\ndata: {second}\r\n\r\ndata: {first}\r\n\r\ndata: {end}\r\n\r\ndata: [DONE]\r\n\r\n"
        ),
    )
}

pub(super) async fn exercise(
    listener: &TcpListener,
    path: &str,
    other_path: &str,
    base: &str,
) -> Result<()> {
    open_chat(path.into())?;
    let listing = listener.try_clone()?;
    let discovery = thread::spawn(move || -> Result<()> {
        let (socket, _) = request(&listing, "/agent/v1/models")?;
        reply(socket, "application/json", &json!({"data":[{"id":MODEL,
            "native_endpoints":["/v1/chat/completions"], "modalities":{"input":["text"],"output":["text"]},
            "tool_call":true}]}).to_string())
    });
    discover_gateway(base.into(), KEY.into(), Some(UA.into()), None).await?;
    discovery.join().expect("two-note catalog fixture")?;
    save_gateway_connection(base.into(), MODEL.into(), Some(UA.into()), true, None)?;
    let ws = current_library_workspace()?.id;
    for (title, body) in [
        ("TideFixture A", "Tide 16:20"),
        ("TideFixture B", "Tide 17:10"),
        ("TideFixture C", "Tide 18:40"),
        ("TideFixture D", "Tide 19:50"),
    ] {
        save(&ws, title, body)?;
    }
    let chat = || request(listener, "/agent/v1/chat/completions");
    let notes = || search_library(ws.clone(), String::new(), Some(LibraryKind::Note));
    let read = |run: &AgentWorkspaceRun| workspace_agent_run(ws.clone(), run.id.clone());
    let decide = |run: &AgentWorkspaceRun, approval: &WorkspaceNoteApproval, allow| {
        decide_workspace_note_for_task(ws.clone(), run.id.clone(), approval.note.id.clone(), allow)
    };
    let resume = |run: &AgentWorkspaceRun, approval: &WorkspaceNoteApproval| {
        continue_workspace_agent_for_task(
            ws.clone(),
            run.id.clone(),
            approval.note.id.clone(),
            KEY.into(),
        )
    };
    let propose = |socket, id: &str, source, title| {
        stream(
            socket,
            json!({"tool_calls":[{"index":0,"id":id,"type":"function",
        "function":{"name":NOTE_TOOL,"arguments":json!({"source_number":source,"title":title}).to_string()}}]}),
            "tool_calls",
            true,
        )
    };
    let start = |question: &str, limit, selected: usize| {
        let preview = preview_workspace_agent(
            ws.clone(),
            question.into(),
            "TideFixture".into(),
            None,
            None,
            None,
            None,
        )?;
        let indexes = preview
            .sources
            .iter()
            .enumerate()
            .filter(|(_, source)| {
                source.title.starts_with("TideFixture ") && source.excerpt.starts_with("Tide ")
            })
            .map(|(index, _)| index as i32)
            .collect::<Vec<_>>();
        assert_eq!(indexes.len(), 4);
        assert!(
            start_workspace_agent_with_note_limit(
                preview.ticket.clone(),
                vec![indexes[0]],
                KEY.into(),
                2
            )
            .is_err()
        );
        assert!(
            start_workspace_agent_with_note_limit(
                preview.ticket.clone(),
                indexes.clone(),
                KEY.into(),
                3
            )
            .is_err()
        );
        assert_idle_listener(listener);
        let expected = indexes[..selected]
            .iter()
            .map(|&index| preview.sources[index as usize].clone())
            .collect::<Vec<_>>();
        let run = start_workspace_agent_with_note_limit(
            preview.ticket,
            indexes[..selected].to_vec(),
            KEY.into(),
            limit,
        )?;
        Ok::<_, anyhow::Error>((run, expected))
    };
    let begin = |question: &str, limit, batch| -> Result<AgentWorkspaceRun> {
        let (run, expected) = start(question, limit, 4)?;
        let remaining = [(1, "read-a"), (2, "read-b"), (3, "read-c"), (4, "read-d")];
        let mut next = chat()?;
        let pending_reads = if batch {
            assert_eq!(next.1["parallel_tool_calls"], false);
            read_pair(next.0, 2)?;
            next = chat()?;
            let messages = next.1["messages"]
                .as_array()
                .context("read batch messages")?;
            assert_eq!(messages.len(), 5);
            assert_eq!(messages[2]["role"], "assistant");
            let calls = messages[2]["tool_calls"].as_array().context("read batch")?;
            assert_eq!(calls.len(), 2);
            for (index, id) in ["read-a", "read-b"].into_iter().enumerate() {
                let number = index + 1;
                assert_eq!(calls[index]["id"], id);
                assert_eq!(calls[index]["function"]["name"], TOOL);
                let args: Value = serde_json::from_str(
                    calls[index]["function"]["arguments"]
                        .as_str()
                        .context("read args")?,
                )?;
                assert_eq!(args, json!({"source_number": number}));
                let tool = &messages[3 + index];
                assert_eq!(tool["role"], "tool");
                assert_eq!(tool["tool_call_id"], id);
                let result: Value =
                    serde_json::from_str(tool["content"].as_str().context("read result")?)?;
                assert_eq!(
                    result,
                    json!({"source_number": number, "excerpt": expected[index].excerpt})
                );
            }
            &remaining[2..]
        } else {
            &remaining[..]
        };
        for &(number, call_id) in pending_reads {
            let (socket, _) = next;
            tool(socket, call_id, number, true)?;
            next = chat()?;
        }
        let (socket, _) = next;
        propose(socket, "save-first", 1, "First draft")?;
        let run = wait(&ws, &run)?;
        assert_eq!(run.state, AgentState::AwaitingApproval);
        assert_eq!(run.note_approvals[0].source_number, Some(1));
        assert_eq!(run.note_approvals[0].state, StepState::Pending);
        assert_idle_listener(listener);
        Ok(run)
    };
    let verify_first = |approval: &WorkspaceNoteApproval| -> Result<()> {
        assert_eq!(approval.ordinal, 1);
        assert_eq!(approval.source_number, Some(1));
        assert_eq!(approval.state, StepState::Completed);
        assert_eq!(approval.note.title, "First draft");
        let saved = read_library_item(
            ws.clone(),
            approval.note.result_id.clone().context("first result")?,
        )?;
        assert_eq!(saved.title, approval.note.title);
        assert_eq!(saved.body, approval.note.excerpt);
        assert!(permit_note(ws.clone(), approval.note.id.clone()).is_err());
        Ok(())
    };

    let (invalid_run, _) = start("Reject a read batch outside the approved excerpts", 2, 2)?;
    let (socket, _) = chat()?;
    read_pair(socket, 3)?;
    let invalid_run = wait(&ws, &invalid_run)?;
    assert_eq!(invalid_run.state, AgentState::Failed);
    assert_eq!(invalid_run.issue.as_deref(), Some("agent_tool"));
    assert!(invalid_run.sources.is_empty());
    assert!(invalid_run.note_approvals.is_empty());
    assert!(
        steps(&ws, &invalid_run)?
            .iter()
            .all(|(kind, _, _)| *kind != Kind::SourceRead)
    );
    assert!(notes()?.is_empty());
    assert_idle_listener(listener);

    let refused_first = begin("Decline the first note", 2, false)?;
    let declined = decide(&refused_first, &refused_first.note_approvals[0], false)?;
    assert_eq!(declined.note_approvals[0].state, StepState::Rejected);
    resume(&declined, &declined.note_approvals[0])?;
    let (socket, body) = chat()?;
    assert!(body.get("tools").is_none());
    propose(socket, "not-open", 2, "Forbidden second")?;
    assert_eq!(wait(&ws, &declined)?.state, AgentState::Failed);
    assert!(notes()?.is_empty());
    assert_idle_listener(listener);

    let mut retained = Vec::new();
    for (index, scenario) in ["both", "decline", "cancel", "fault", "duplicate", "restart"]
        .into_iter()
        .enumerate()
    {
        let batch = matches!(scenario, "both" | "decline");
        let first_receipt_index = if batch { 10 } else { 11 };
        let initial = begin(scenario, 2, batch)?;
        let before = notes()?.len();
        let first = decide(&initial, &initial.note_approvals[0], true)?;
        assert_eq!(notes()?.len(), before + 1);
        let receipt = first.note_approvals[0].clone();
        verify_first(&receipt)?;
        assert_idle_listener(listener);
        resume(&first, &receipt)?;
        let (socket, body) = chat()?;
        let tools = body["tools"].as_array().context("second note tool")?;
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["function"]["name"], NOTE_TOOL);
        assert_eq!(
            body["messages"][first_receipt_index]["content"],
            r#"{"status":"saved"}"#
        );
        let source = if scenario == "duplicate" { 1 } else { 2 };
        propose(socket, "save-second", source, "Second draft")?;
        let second = wait(&ws, &first)?;
        assert_eq!(second.id, initial.id);
        assert_eq!(second.note_approvals[0], receipt);
        if scenario == "duplicate" {
            assert_eq!(second.state, AgentState::Failed);
            assert_eq!(second.note_approvals.len(), 1);
            assert_eq!(notes()?.len(), before + 1);
            retained.push((second, receipt));
            continue;
        }
        assert_eq!(second.state, AgentState::AwaitingApproval);
        let proposal = &second.note_approvals[1];
        assert_eq!(proposal.ordinal, 2);
        assert_eq!(proposal.source_number, Some(2));
        assert_eq!(proposal.note.title, "Second draft");
        assert_eq!(proposal.state, StepState::Pending);
        assert!(decide(&second, &receipt, true).is_err());
        assert!(resume(&second, &receipt).is_err());
        assert!(decide_workspace_note(ws.clone(), second.id.clone(), true).is_err());
        assert_eq!(read(&second)?, second);
        assert_eq!(notes()?.len(), before + 1);
        assert_idle_listener(listener);

        let settled = match scenario {
            "restart" => {
                open_chat(other_path.into())?;
                open_chat(path.into())?;
                let interrupted = read(&second)?;
                assert_eq!(interrupted.state, AgentState::Interrupted);
                assert_eq!(interrupted.note_approvals[1].state, StepState::Interrupted);
                assert!(!interrupted.can_continue);
                assert!(resume(&interrupted, proposal).is_err());
                assert_eq!(decide(&interrupted, proposal, true)?, interrupted);
                interrupted
            }
            "cancel" => {
                let stopped = stop_workspace_agent(ws.clone(), second.id.clone())?;
                assert_eq!(stopped.state, AgentState::Cancelled);
                assert_eq!(stopped.note_approvals[1].state, StepState::Cancelled);
                stopped
            }
            "both" | "decline" | "fault" => {
                let save = scenario != "decline";
                if scenario == "fault" {
                    let injection = rusqlite::Connection::open(path)?;
                    injection.execute_batch("CREATE TRIGGER fail_second_note BEFORE INSERT ON workspace_agent_steps
                       WHEN NEW.kind='note_write' BEGIN SELECT RAISE(ABORT,'fixture second note'); END;")?;
                    assert!(
                        decide(&second, proposal, true)
                            .unwrap_err()
                            .to_string()
                            .contains("fixture second note")
                    );
                    assert_eq!(read(&second)?, second);
                    assert_eq!(notes()?.len(), before + 1);
                    injection.execute_batch("DROP TRIGGER fail_second_note")?;
                }
                let decided = decide(&second, proposal, save)?;
                assert_eq!(
                    decided.note_approvals[1].state,
                    if save {
                        StepState::Completed
                    } else {
                        StepState::Rejected
                    }
                );
                if save {
                    let actual = read_library_item(
                        ws.clone(),
                        decided.note_approvals[1]
                            .note
                            .result_id
                            .clone()
                            .context("second result")?,
                    )?;
                    assert_eq!(actual.title, "Second draft");
                    assert_eq!(actual.body, proposal.note.excerpt);
                    assert_ne!(actual.body, receipt.note.excerpt);
                }
                resume(&decided, proposal)?;
                let (socket, body) = chat()?;
                assert!(body.get("tools").is_none());
                assert_eq!(
                    body["messages"][first_receipt_index]["content"],
                    r#"{"status":"saved"}"#
                );
                assert_eq!(
                    body["messages"][first_receipt_index + 2]["content"],
                    if save {
                        r#"{"status":"saved"}"#
                    } else {
                        r#"{"status":"declined"}"#
                    }
                );
                if scenario == "fault" {
                    propose(socket, "third", 3, "Forbidden third")?;
                } else {
                    stream(
                        socket,
                        json!({"content":"First [1], second [2]."}),
                        "stop",
                        true,
                    )?;
                }
                let finished = wait(&ws, &second)?;
                assert_eq!(
                    finished.state,
                    if scenario == "fault" {
                        AgentState::Failed
                    } else {
                        AgentState::Finished
                    }
                );
                assert_eq!(notes()?.len(), before + if save { 2 } else { 1 });
                if index == 0 {
                    let ledger = steps(&ws, &finished)?;
                    assert_eq!(ledger.len(), 18);
                    assert_eq!(
                        ledger[..5],
                        [
                            (Kind::Review, StepState::Completed, None),
                            (Kind::ModelRequest, StepState::Completed, None),
                            (Kind::SourceRead, StepState::Completed, Some(1)),
                            (Kind::SourceRead, StepState::Completed, Some(2)),
                            (Kind::ModelRequest, StepState::Completed, None),
                        ]
                    );
                    assert_eq!(
                        ledger
                            .iter()
                            .filter(|(kind, state, _)| *kind == Kind::Continuation
                                && *state == StepState::Completed)
                            .count(),
                        2
                    );
                }
                finished
            }
            _ => unreachable!(),
        };
        assert_eq!(settled.note_approvals[0], receipt);
        assert!(note_tasks(ws.clone())?.is_empty());
        assert_idle_listener(listener);
        retained.push((settled, receipt));
    }
    open_chat(other_path.into())?;
    open_chat(path.into())?;
    for (run, receipt) in retained {
        assert_eq!(read(&run)?, run);
        verify_first(&receipt)?;
    }

    let (run, approved) = start("Reject a read batch after a source edit", 0, 2)?;
    let (socket, _) = chat()?;
    let title = &approved[1].title;
    let edited = search_library(ws.clone(), title.clone(), Some(LibraryKind::Document))?
        .into_iter()
        .find(|item| item.title == *title)
        .context("second reviewed document")?;
    save_library_item(
        ws.clone(),
        Some(edited.id),
        Some(edited.revision),
        LibraryKind::Document,
        edited.title,
        "Tide revised while the first request was pending".into(),
    )?;
    read_pair(socket, 2)?;
    let stale = wait(&ws, &run)?;
    assert_eq!(
        (stale.state, stale.issue.as_deref()),
        (AgentState::Stale, Some("source_changed"))
    );
    assert!(stale.sources.is_empty());
    let ledger = steps(&ws, &stale)?;
    assert!(ledger.iter().all(|(kind, _, _)| *kind != Kind::SourceRead));
    assert_eq!(
        ledger
            .iter()
            .filter(|(kind, _, _)| *kind == Kind::ModelRequest)
            .count(),
        1
    );
    assert_idle_listener(listener);
    Ok(())
}
