use super::*;

const RENAME_TOOL: &str = "propose_rename_document";
const NEW_TITLE: &str = "North Pier Dispatch";

fn includes_tool(request: &Value, name: &str) -> bool {
    request["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|tool| tool["function"]["name"] == name))
}

pub(super) async fn exercise(
    listener: &TcpListener,
    path: &str,
    other_path: &str,
    base: &str,
) -> Result<()> {
    let conversation = open_chat(path.into())?.conversation_id;
    let listing = listener.try_clone()?;
    let discovery = thread::spawn(move || -> Result<()> {
        let (socket, _) = request(&listing, "/agent/v1/models")?;
        reply(socket, "application/json", &json!({"data":[{"id":MODEL,
            "native_endpoints":["/v1/chat/completions"], "modalities":{"input":["text"],"output":["text"]},
            "tool_call":true}]}).to_string())
    });
    discover_gateway(base.into(), KEY.into(), Some(UA.into()), None).await?;
    discovery.join().expect("rename catalog fixture")?;
    save_gateway_connection(base.into(), MODEL.into(), Some(UA.into()), true, None)?;
    let ws = current_library_workspace()?.id;
    let doc = save(&ws, "RenameFixture North", "  North pier at 19:35.\n")?;
    let other_doc = save(&ws, "RenameFixture East", "East pier at 09:25.")?;
    let memory = save_library_item(
        ws.clone(),
        None,
        None,
        LibraryKind::Memory,
        "RenameFixture South".into(),
        "South pier at 16:20.".into(),
    )?;
    let read_doc = || read_library_item(ws.clone(), doc.id.clone());
    let get = |id: &str| workspace_agent_run(ws.clone(), id.into());

    let question = "Suggest a new title for the North pier document.";
    let assistant = save_workspace_assistant(
        ws.clone(),
        None,
        "Read-only fixture".into(),
        "Check the pier times.".into(),
        false,
        None,
    )?;
    let saved_assistant_preview = preview_workspace_agent(
        ws.clone(),
        question.into(),
        "RenameFixture".into(),
        Some(assistant.id),
        None,
        None,
        None,
    )?;
    assert!(saved_assistant_preview.document_source_indexes.is_none());
    assert!(
        start_workspace_agent_with_document_rename(
            saved_assistant_preview.ticket,
            vec![0],
            KEY.into()
        )
        .is_err()
    );
    assert_idle_listener(listener);

    for (target_id, edit_scope) in [
        (&memory.id, false),
        (&other_doc.id, false),
        (&doc.id, true),
        (&doc.id, false),
    ] {
        let preview = preview_workspace_agent(
            ws.clone(),
            question.into(),
            "RenameFixture".into(),
            None,
            None,
            None,
            None,
        )?;
        let index = |item_id: &str| -> Result<i32> {
            Ok(preview
                .sources
                .iter()
                .position(|source| source.item_id == item_id)
                .context("fixture source")? as i32)
        };
        let [doc_index, other_index, memory_index] =
            [index(&doc.id)?, index(&other_doc.id)?, index(&memory.id)?];
        let mut doc_indexes = vec![doc_index, other_index];
        doc_indexes.sort_unstable();
        assert_eq!(preview.document_source_indexes, Some(doc_indexes));
        assert_eq!(preview.sources.len(), 3);
        let target = index(target_id)? + 1;
        let error = start_workspace_agent_with_document_rename(
            preview.ticket.clone(),
            vec![memory_index],
            KEY.into(),
        )
        .unwrap_err();
        assert_eq!(error.to_string(), "agent_rename_source");
        assert_idle_listener(listener);
        let run = start_workspace_agent_with_document_rename(
            preview.ticket,
            vec![memory_index, doc_index, other_index],
            KEY.into(),
        )?;
        let (mut socket, mut body) = request(listener, "/agent/v1/chat/completions")?;
        assert!(!includes_tool(&body, RENAME_TOOL));
        assert!(!includes_tool(&body, NOTE_TOOL));
        let doc_number = doc_index + 1;
        if target_id == &memory.id {
            tool(socket, "rename-memory-read", memory_index + 1, true)?;
            (socket, body) = request(listener, "/agent/v1/chat/completions")?;
            assert!(!includes_tool(&body, RENAME_TOOL));
        }
        tool(socket, "rename-read", doc_number, true)?;
        let (socket, body) = request(listener, "/agent/v1/chat/completions")?;
        assert!(includes_tool(&body, RENAME_TOOL));
        assert!(!includes_tool(&body, NOTE_TOOL));
        stream(
            socket,
            json!({"content":"The document has already been renamed.",
                "tool_calls":[{"index":0,"id":"rename-proposal","type":"function",
                "function":{"name":RENAME_TOOL,"arguments":json!({"source_number":target,"title":NEW_TITLE}).to_string()}}]}),
            "tool_calls",
            true,
        )?;
        let pending = wait(&ws, &run)?;
        assert_eq!(read_doc()?, doc);
        assert!(pending.answer.is_none());
        if target_id != &doc.id {
            assert_eq!(pending.state, AgentState::Failed);
            assert_eq!(pending.issue.as_deref(), Some("agent_tool"));
            assert!(pending.rename_approval.is_none());
            assert_eq!(read_library_item(ws.clone(), memory.id.clone())?, memory);
            assert_eq!(
                read_library_item(ws.clone(), other_doc.id.clone())?,
                other_doc
            );
            assert_idle_listener(listener);
            continue;
        }
        assert_eq!(pending.state, AgentState::AwaitingApproval);
        assert_eq!(
            workspace_agent_runs_page(ws.clone(), None)?.active[0].id,
            pending.id
        );
        let review = pending
            .rename_approval
            .as_ref()
            .context("rename approval")?;
        assert_eq!(review.source_number, doc_number);
        assert_eq!(review.previous_title, doc.title);
        assert_eq!(review.proposed_title, NEW_TITLE);
        assert_eq!(review.state, StepState::Pending);
        assert!(decide_workspace_note(ws.clone(), run.id.clone(), true).is_err());
        if edit_scope {
            create_conversation()?;
            select_conversation(conversation.clone())?;
            assert_eq!(
                decide_workspace_document_rename(ws.clone(), run.id, true)?.state,
                AgentState::Stale
            );
            assert_eq!(read_doc()?, doc);
            assert_idle_listener(listener);
            continue;
        }
        let done = decide_workspace_document_rename(ws.clone(), run.id.clone(), true)?;
        assert_eq!(done.state, AgentState::Finished);
        assert!(!done.can_continue);
        let receipt = done.rename_approval.as_ref().context("rename receipt")?;
        assert_eq!(receipt.state, StepState::Completed);
        assert_eq!(receipt.committed_revision, Some(doc.revision + 1));
        let renamed = read_doc()?;
        assert_eq!(renamed.body, doc.body);
        assert_eq!(renamed.title, NEW_TITLE);
        assert_eq!(renamed.revision, doc.revision + 1);
        assert_eq!(read_library_item(ws.clone(), memory.id.clone())?, memory);
        assert!(continue_workspace_agent(ws.clone(), run.id.clone(), KEY.into()).is_err());
        assert_eq!(
            decide_workspace_document_rename(ws.clone(), run.id, true)?,
            done
        );
        open_chat(other_path.into())?;
        open_chat(path.into())?;
        assert_eq!(get(&done.id)?, done);
        assert_eq!(read_doc()?, renamed);
        assert_idle_listener(listener);
    }
    Ok(())
}
