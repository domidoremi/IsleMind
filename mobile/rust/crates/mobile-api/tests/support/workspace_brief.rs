use super::*;

pub(super) fn exercise(listener: &TcpListener, home: &str) -> Result<()> {
    const PATH: &str = "/agent/v1/chat/completions";
    const RESULT: &str = r#"{"items":[{"text":"Low tide is at 16:20.","sources":[1]}]}"#;
    let read = save(home, "BriefFixture selected", "BriefFixture Low tide 16:20")?;
    save(home, "BriefFixture unselected", "BriefFixture NOT_APPROVED")?;
    let preview = || {
        let p = preview_workspace_agent(
            home.into(),
            "Prepare a short verified field brief.".into(),
            "BriefFixture".into(),
            None,
            None,
            Some(WorkspaceAgentMode::Brief),
            None,
        )?;
        let index = p.sources.iter().position(|s| s.item_id == read.id).unwrap() as i32;
        Ok::<_, anyhow::Error>((p.ticket, vec![index]))
    };
    let (ticket, indexes) = preview()?;
    assert_idle_listener(listener);
    let blocked = start_workspace_agent(ticket, indexes, KEY.into(), Some(true)).unwrap_err();
    assert_eq!(blocked.to_string(), "assistant_scope");
    assert_idle_listener(listener);

    let start = || {
        let (ticket, indexes) = preview()?;
        let run = start_workspace_agent(ticket, indexes, KEY.into(), None)?;
        assert_eq!(run.mode, WorkspaceAgentMode::Brief);
        let (socket, first) = request(listener, PATH)?;
        assert_eq!(first["tools"][0]["function"]["name"], TOOL);
        assert!(
            first["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("single JSON object")
        );
        let body = first["messages"].to_string();
        assert!(!body.contains("16:20") && !body.contains("unselected"));
        tool(socket, "brief-excerpt", 1, true)?;
        let (socket, second) = request(listener, PATH)?;
        let [search] = second["tools"].as_array().unwrap().as_slice() else {
            anyhow::bail!("brief has more than the one terminal read-only tool");
        };
        assert_eq!(search["function"]["name"], SEARCH_TOOL);
        assert!(
            second["messages"][3]["content"]
                .as_str()
                .unwrap()
                .contains("16:20")
        );
        Ok::<_, anyhow::Error>((run, socket))
    };

    let (run, socket) = start()?;
    stream(socket, json!({"content":RESULT}), "stop", true)?;
    let done = wait(home, &run)?;
    assert_eq!(done.state, AgentState::Finished);
    assert_eq!(
        done.brief.as_deref(),
        Some(
            [WorkspaceBriefItem {
                text: "Low tide is at 16:20.".into(),
                sources: vec![1],
            }]
            .as_slice()
        )
    );
    assert_eq!(done.sources[0].source.item_id, read.id);
    assert!(done.answer.is_none() && done.note.is_none() && done.saved_answer_id.is_none());
    assert!(done.saved_brief_document_id.is_none());
    assert!(
        workspace_agent_runs(home.into())?
            .iter()
            .any(|r| r.id == done.id && r.mode == WorkspaceAgentMode::Brief)
    );
    let notes = || search_library(home.into(), String::new(), Some(LibraryKind::Note));
    assert!(notes()?.is_empty());
    let documents = || {
        search_library(
            home.into(),
            "BriefFixture result".into(),
            Some(LibraryKind::Document),
        )
    };
    assert!(documents()?.is_empty());
    let saved = save_workspace_agent_brief_document(
        home.into(),
        done.id.clone(),
        "BriefFixture result".into(),
    )?;
    let id = saved.saved_brief_document_id.unwrap();
    let item = read_library_item(home.into(), id.clone())?;
    assert_eq!(item.kind, LibraryKind::Document);
    assert!(item.body.starts_with("1. Low tide is at 16:20. [1]\n"));
    assert!(item.body.contains("来源（简报时的历史摘录）"));
    assert!(item.body.contains("[1] BriefFixture selected"));
    assert!(!item.body.contains("NOT_APPROVED"));
    assert_eq!(
        save_workspace_agent_brief_document(home.into(), done.id, "Duplicate".into())?
            .saved_brief_document_id
            .as_ref(),
        Some(&id)
    );
    assert_eq!(documents()?.len(), 1);
    assert!(notes()?.is_empty());
    assert_idle_listener(listener);
    delete_library_item(home.into(), id, item.revision)?;

    for body in [
        r#"{"items":[{"text":"Invented","sources":[2]}]}"#,
        "Low tide [1].",
    ] {
        let (run, socket) = start()?;
        stream(socket, json!({"content":body}), "stop", true)?;
        let failed = wait(home, &run)?;
        assert_eq!(failed.state, AgentState::Failed);
        assert_eq!(failed.issue.as_deref(), Some("agent_brief"));
        assert!(failed.brief.is_none() && failed.answer.is_none());
        assert!(
            save_workspace_agent_brief_document(home.into(), run.id, "No result".into()).is_err()
        );
    }
    let (run, socket) = start()?;
    assert_eq!(
        stop_workspace_agent(home.into(), run.id.clone())?.state,
        AgentState::Cancelled
    );
    let _ = stream(socket, json!({"content":RESULT}), "stop", true);
    let stopped = wait(home, &run)?;
    assert_eq!(stopped.state, AgentState::Cancelled);
    assert!(stopped.brief.is_none());
    assert!(
        save_workspace_agent_brief_document(home.into(), stopped.id, "No result".into()).is_err()
    );
    assert!(documents()?.is_empty());
    assert!(notes()?.is_empty());
    assert_idle_listener(listener);
    Ok(())
}
