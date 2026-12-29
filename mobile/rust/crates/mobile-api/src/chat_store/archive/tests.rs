use super::*;
use crate::api::gateway::GatewayConnection;
use islemind_core::portable_chat::{self, PortableCitation};
use tempfile::tempdir;

fn sample(id: &str, n: usize) -> PortableChat {
    PortableChat {
        id: id.into(),
        title: "有序的旧对话".into(),
        created_at: 5,
        updated_at: 100,
        routing_snapshot: None,
        messages: (0..n)
            .map(|i| PortableMessage {
                id: format!("{id}-{i}"),
                role: if i % 3 == 0 { "user" } else { "assistant" }.into(),
                status: match i % 4 {
                    0 => "done",
                    1 => "cancelled",
                    2 => "error",
                    _ => "streaming",
                }
                .into(),
                timestamp: 10 + i as u64,
                content: format!("正文{i}"),
                response_text: Some(if i == 2 {
                    "  ".into()
                } else {
                    format!("选中{i}")
                }),
                provider_id: Some("original-provider".into()),
                model: Some("original-model".into()),
                citations: vec![PortableCitation {
                    id: "source".into(),
                    kind: "knowledge".into(),
                    title: "资料".into(),
                    excerpt: Some("片段".into()),
                }],
            })
            .collect(),
    }
}

#[test]
fn reviewed_archive_uses_only_recent_complete_adjacent_pairs() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("history.sqlite"))?;
    let active = db.current_conversation()?;
    let mut fixture = sample("archive", 22);
    for (i, msg) in fixture.messages.iter_mut().enumerate() {
        msg.role = if i % 2 == 0 { "user" } else { "assistant" }.into();
        msg.status = "done".into();
    }
    fixture.messages[15].status = "streaming".into();
    fixture.messages[17].response_text = Some(" ".into());
    fixture.messages[19].response_text = Some("中".repeat(2_731));
    fixture.messages[20].status = "error".into();
    let title = fixture.title.clone();
    db.import_chats(&[fixture])?;
    let copy = db
        .conversations()?
        .into_iter()
        .find(|c| c.title == title)
        .unwrap();
    assert!(!db.has_archived_history(&active)?);
    assert!(db.archive_exchanges(&copy.id)?.is_empty());
    db.select_conversation(&copy.id)?;
    assert!(db.has_archived_history(&copy.id)?);
    assert_eq!(
        db.archive_exchanges(&copy.id)?,
        [9, 11, 13].map(|i| ArchiveExchange {
            question: format!("正文{}", i - 1),
            answer: format!("选中{i}"),
        })
    );
    Ok(())
}

#[test]
fn export_choices_distinguish_same_name_histories_without_reading_bodies() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("choices.sqlite"))?;
    db.import_chats(&[sample("a", 1), sample("b", 3)])?;
    let rows = db.conversations()?;
    let (b, a) = (&rows[0].id, &rows[1].id);
    db.0.execute(
        "INSERT INTO turns(question,answer,phase,conversation_id,asked_ms,reply_ms)
         VALUES('local question','local reply','completed',?1,150,160)",
        [a],
    )?;
    db.0.execute(
        "UPDATE archived_messages SET safe_message='not decoded'",
        [],
    )?;
    let rows = db.backup_export_choices()?;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].title, rows[1].title);
    assert_eq!(
        (&rows[0].id, rows[0].message_count, rows[0].updated_at_ms),
        (b, 3, 100)
    );
    assert_eq!(
        (&rows[1].id, rows[1].message_count, rows[1].updated_at_ms),
        (a, 3, 160)
    );
    crate::library_store::create_workspace(db.sql(), "Other")?;
    let rows = db.backup_export_choices()?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].message_count, 0);
    Ok(())
}

#[test]
fn archive_and_live_share_pages_not_context_and_keep_source_on_export() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("archive.sqlite");
    let mut db = ChatStore::open(&path)?;
    let original = db.current_conversation()?;
    let route = GatewayConnection {
        base_url: "https://never-export.invalid/private".into(),
        model_id: "workbuddy/test".into(),
    };
    db.bind(&route)?;
    let src = sample("source-chat", 45);
    db.import_chats(std::slice::from_ref(&src))?;
    assert_eq!(db.current_conversation()?, original);
    assert_eq!(db.connection()?, Some(route.clone()));
    let copy = db.conversations()?[0].id.clone();
    assert_ne!(copy, src.id);
    assert_eq!(db.import_conflicts(std::slice::from_ref(&src))?, [true]);
    db.select_conversation(&copy)?;
    assert_eq!(
        db.messages(&copy, "继续", &route, 0)?,
        [serde_json::json!({"role":"user","content":"继续"})]
    );
    let live = db.insert(&copy, "继续", &route)?;
    db.save(live.id, "真回复", ChatPhase::Completed, None)?;
    db.0.execute("INSERT INTO chat_sources(turn_id,item_id,revision,start_at,title,excerpt) VALUES(?1,'local-source',2,7,'已删除的资料','已保存摘录')",[live.id])?;
    db.save_draft(&copy, "不导出私有草稿")?;
    let recent = db.latest(&copy)?;
    assert_eq!(recent.len(), 40);
    assert_eq!(
        (recent[0].id, recent[38].id, recent[39].id),
        (-39, -1, live.id)
    );
    assert!(recent[39].archived.is_none());
    let earlier = db.older(&copy, -39)?;
    assert_eq!(
        earlier.iter().map(|r| r.id).collect::<Vec<_>>(),
        (-45..-39).collect::<Vec<_>>()
    );
    assert!(!earlier[0].archived.as_ref().unwrap().is_assistant);
    assert_eq!(
        (&earlier[0].question, earlier[0].answer.as_str()),
        (&src.messages[0].content, "")
    );
    assert!(earlier[1].question.is_empty() && earlier[2].question.is_empty());
    assert_eq!(earlier[1].answer, "选中1");
    assert_eq!(earlier[2].answer, "  ");
    assert_eq!(earlier[1].phase, ChatPhase::Stopped);
    assert_eq!(earlier[2].issue.as_deref(), Some("archive_error"));
    assert_eq!(earlier[3].issue.as_deref(), Some("archive_unfinished"));
    assert_eq!(earlier[1].model_id.as_deref(), Some("original-model"));
    assert_eq!(
        earlier[1].archived.as_ref().unwrap().citations[0]
            .excerpt
            .as_deref(),
        Some("片段")
    );
    assert_eq!(db.conversation_title(&copy)?, src.title);
    drop(db);
    let db = ChatStore::open(&path)?;
    let (export, warnings) = db.export_chats(None)?;
    assert!(warnings.iter().any(|s| s == "drafts_not_exported"));
    let output = export.iter().find(|c| c.id == src.id).unwrap();
    let (selected, _) = db.export_chats(Some(std::slice::from_ref(&copy)))?;
    assert_eq!(selected.as_slice(), std::slice::from_ref(output));
    assert_eq!(output.created_at, 5);
    assert_eq!(&output.messages[..45], &src.messages);
    assert_eq!(output.messages[45].content, "继续");
    assert_eq!(output.messages[46].content, "真回复");
    assert_eq!(output.messages[46].citations[0].title, "已删除的资料");
    assert_eq!(
        output.messages[46].citations[0].excerpt.as_deref(),
        Some("已保存摘录")
    );
    assert!(output.messages[45].citations.is_empty());
    assert_ne!(output.messages[46].timestamp, 0);
    assert!(output.messages[46].timestamp >= output.messages[45].timestamp);
    assert!(output.updated_at >= output.messages[46].timestamp);
    let wire = portable_chat::encode_copies(&export, 100, "0123456789abcdef0123456789abcdef")?;
    let text = std::str::from_utf8(&wire)?;
    assert!(
        !text.contains("never-export")
            && !text.contains("不导出私有草稿")
            && !text.contains("local-source")
    );
    assert_eq!(
        portable_chat::decode(&wire)?
            .chats
            .iter()
            .map(|c| c.messages.len())
            .sum::<usize>(),
        47
    );
    Ok(())
}

#[test]
fn failed_batch_is_atomic_and_confirmed_conflicts_make_exportable_copies() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("rollback.sqlite"))?;
    let active = db.current_conversation()?;
    let c = sample("shared", 2);
    let mut fail = sample("other", 2);
    fail.messages[1].id = c.messages[1].id.clone();
    assert!(db.import_chats(&[c.clone(), fail]).is_err());
    assert_eq!(db.conversations()?.len(), 1);
    assert_eq!(db.import_conflicts(std::slice::from_ref(&c))?, [false]);
    for _ in 0..2 {
        db.import_chats(std::slice::from_ref(&c))?;
    }
    assert_eq!(db.current_conversation()?, active);
    assert_eq!(db.import_conflicts(std::slice::from_ref(&c))?, [true]);
    let (out, _) = db.export_chats(None)?;
    assert_eq!(out.len(), 3);
    let bytes = portable_chat::encode_copies(&out, 100, "abcdef0123456789abcdef0123456789")?;
    let copied = portable_chat::decode(&bytes)?;
    assert_eq!(
        copied
            .chats
            .iter()
            .filter(|c| c.messages.len() == 2)
            .count(),
        2
    );
    Ok(())
}

#[test]
fn exports_and_conflicts_stay_inside_workspace_and_legacy_time_is_not_invented() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("scope.sqlite"))?;
    let main = db.current_conversation()?;
    let c = sample("same-source", 1);
    db.import_chats(std::slice::from_ref(&c))?;
    let hidden = db.conversations()?[0].id.clone();
    let ws: String = db.0.query_row(
        "INSERT INTO workspaces(name) VALUES('第二空间') RETURNING id",
        [],
        |r| r.get(0),
    )?;
    let other: String = db.0.query_row(
        "INSERT INTO conversations(workspace_id) VALUES(?1) RETURNING id",
        [&ws],
        |r| r.get(0),
    )?;
    db.0.execute(
        "UPDATE chat_view SET workspace_id=?1,conversation_id=?2 WHERE id=1",
        params![ws, other],
    )?;
    assert_eq!(db.current_workspace()?, ws);
    assert_ne!(main, other);
    assert!(db.latest(&hidden)?.is_empty());
    assert_eq!(db.import_conflicts(std::slice::from_ref(&c))?, [false]);
    db.0.execute("INSERT INTO turns(question,answer,phase,conversation_id) VALUES('没有时间的问题','仍可本地读','completed',?1)",[&other])?;
    assert_eq!(db.latest(&other)?[0].question, "没有时间的问题");
    let (out, w) = db.export_chats(None)?;
    assert_eq!(out.len(), 1);
    assert_eq!((out[0].created_at, out[0].updated_at), (0, 0));
    assert_eq!(
        out[0]
            .messages
            .iter()
            .map(|m| (m.content.as_str(), m.timestamp))
            .collect::<Vec<_>>(),
        [("没有时间的问题", 0), ("仍可本地读", 0)]
    );
    assert!(w.iter().any(|s| s == "unknown_timestamps_as_zero"));
    for ids in [
        vec![],
        vec![String::new()],
        vec![other.clone(), other.clone()],
        vec![other.clone(), hidden],
        vec![other, "missing".into()],
    ] {
        assert_eq!(
            db.export_chats(Some(&ids)).unwrap_err().to_string(),
            "invalid_selection"
        );
    }
    Ok(())
}

#[test]
fn current_workspace_over_budget_is_refused_without_returning_a_partial_backup() -> Result<()> {
    let dir = tempdir()?;
    let db = ChatStore::open(&dir.path().join("limit.sqlite"))?;
    db.0.execute(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<33)
        INSERT INTO turns(question,answer,phase,conversation_id,asked_ms,reply_ms)
        SELECT 'q',replace(hex(zeroblob(262144)),'0','a'),'completed',conversation_id,1,2
        FROM n JOIN chat_view WHERE id=1",
        [],
    )?;
    assert_eq!(db.export_chats(None).unwrap_err().to_string(), "limit");
    assert_eq!(
        db.export_chats(Some(&[db.current_conversation()?]))
            .unwrap_err()
            .to_string(),
        "limit"
    );
    Ok(())
}

#[test]
fn selected_five_hundred_imported_chats_round_trip_in_snapshot_order() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("selection.sqlite"))?;
    let blank = db.current_conversation()?;
    let input: Vec<_> = (0..MAX_CHATS)
        .map(|i| sample(&format!("source-{i}"), 1))
        .collect();
    db.import_chats(&input)?;
    assert_eq!(db.export_chats(None).unwrap_err().to_string(), "limit");
    let all: Vec<_> = db.conversations()?.into_iter().map(|c| c.id).collect();
    assert_eq!(all.len(), MAX_CHATS + 1);
    assert_eq!(
        db.export_chats(Some(&all)).unwrap_err().to_string(),
        "limit"
    );
    let newest_first: Vec<_> = all.into_iter().filter(|id| id != &blank).collect();
    let (selected, _) = db.export_chats(Some(&newest_first))?;
    assert_eq!(selected, input);
    let wire = portable_chat::encode_copies(&selected, 100, "0123456789abcdef0123456789abcdef")?;
    let copies = portable_chat::decode(&wire)?.chats;
    assert_eq!(copies.len(), MAX_CHATS);
    for (original, copy) in input.iter().zip(copies) {
        assert_ne!(copy.id, original.id);
        assert_eq!(copy.messages.len(), 1);
        assert_eq!(copy.messages[0].content, original.messages[0].content);
    }
    Ok(())
}

#[test]
fn unselected_archive_bodies_and_warnings_are_not_read() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("bodies.sqlite"))?;
    let blank = db.current_conversation()?;
    db.import_chats(&[sample("archive", 1)])?;
    let archived = db.conversations()?[0].id.clone();
    db.save_draft(&archived, "private draft")?;
    db.0.execute(
        "UPDATE archived_messages SET safe_message='not JSON' WHERE conversation_id=?1",
        [&archived],
    )?;
    assert!(db.export_chats(None).is_err());
    let (one, warnings) = db.export_chats(Some(std::slice::from_ref(&blank)))?;
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].id, blank);
    assert!(one[0].messages.is_empty());
    assert!(!warnings.iter().any(|w| w == "drafts_not_exported"));
    assert_eq!(
        db.export_chats(Some(&[archived, "not a local ID".into()]))
            .unwrap_err()
            .to_string(),
        "invalid_selection"
    );
    Ok(())
}

#[test]
fn one_chat_over_message_limit_is_never_split_or_partially_returned() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("message-limit.sqlite"))?;
    let blank = db.current_conversation()?;
    let large = db.create_conversation()?;
    db.0.execute(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?2)
         INSERT INTO turns(question,answer,phase,conversation_id,asked_ms,reply_ms)
         SELECT 'q','a','completed',?1,1,2 FROM n",
        params![large, (MAX_MESSAGES / 2 + 1) as i64],
    )?;
    assert_eq!(
        db.export_chats(Some(std::slice::from_ref(&blank)))?.0.len(),
        1
    );
    for ids in [vec![large.clone()], vec![blank, large]] {
        assert_eq!(
            db.export_chats(Some(&ids)).unwrap_err().to_string(),
            "limit"
        );
    }
    Ok(())
}

#[test]
fn rename_migrates_v5_and_survives_reopen_and_portable_round_trip() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("rename.sqlite");
    let mut db = ChatStore::open(&path)?;
    let active = db.current_conversation()?;
    let scope = db.current_workspace()?;
    let route = GatewayConnection {
        base_url: "https://rename-test.invalid".into(),
        model_id: "workbuddy/test".into(),
    };
    db.bind(&route)?;
    let mut source = sample("original", 3);
    source.title = "旧".repeat(121); // An existing imported title needs no normalization.
    db.import_chats(std::slice::from_ref(&source))?;
    let id = db.conversations()?[0].id.clone();
    db.save_draft(&id, "unsent")?;
    let before = db.export_chats(None)?.0;
    db.downgrade_v9_fixture()?;
    db.0.execute_batch(
        "DROP TABLE agent_runs; DROP TABLE gateway_user_agents; DROP TABLE gateway_models;
         DROP TABLE conversation_routes; DROP TABLE gateway_routes;
         ALTER TABLE conversations DROP COLUMN title_user_set; PRAGMA user_version=5;",
    )?;
    drop(db);

    let mut db = ChatStore::open(&path)?;
    assert_eq!(
        db.0.pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))?,
        crate::chat_store::SCHEMA_VERSION
    );
    assert_eq!(db.export_chats(None)?.0, before);
    let title = "🌊".repeat(120);
    let saved = db.rename_conversation(&id, &source.title, &format!("\u{3000}{title}  "))?;
    assert_eq!((&saved.id, &saved.title), (&id, &title));
    assert_eq!(
        db.rename_conversation(&id, &source.title, "stale")
            .unwrap_err()
            .to_string(),
        "title_changed"
    );
    let ws: String = db.0.query_row(
        "INSERT INTO workspaces(name) VALUES('other') RETURNING id",
        [],
        |r| r.get(0),
    )?;
    let other: String = db.0.query_row(
        "INSERT INTO conversations(workspace_id) VALUES(?1) RETURNING id",
        [&ws],
        |r| r.get(0),
    )?;
    db.0.execute(
        "UPDATE chat_view SET workspace_id=?1,conversation_id=?2 WHERE id=1",
        params![ws, other],
    )?;
    for target in [&id[..], "unknown"] {
        assert_eq!(
            db.rename_conversation(target, &title, "cross workspace")
                .unwrap_err()
                .to_string(),
            "title_changed"
        );
    }
    assert_eq!(db.current_conversation()?, other);
    db.0.execute(
        "UPDATE chat_view SET workspace_id=?1,conversation_id=?2 WHERE id=1",
        params![scope, active],
    )?;
    drop(db);

    let db = ChatStore::open(&path)?;
    assert_eq!(db.current_conversation()?, active);
    assert_eq!(db.connection()?, Some(route));
    assert_eq!(db.draft(&id)?, "unsent");
    assert_eq!(db.conversation_title(&id)?, title);
    let mut expected = before;
    expected
        .iter_mut()
        .find(|c| c.id == source.id)
        .unwrap()
        .title = title.clone();
    assert_eq!(db.export_chats(None)?.0, expected);
    let (selected, _) = db.export_chats(Some(&[id]))?;
    let bytes = portable_chat::encode_copies(&selected, 100, "0123456789abcdef0123456789abcdef")?;
    let restored = portable_chat::decode(&bytes)?.chats;
    assert_eq!(restored.len(), 1);
    assert_ne!(restored[0].id, source.id);
    assert_eq!(restored[0].title, title);
    assert_eq!(restored[0].messages.len(), 3);
    assert_eq!(
        restored[0].messages[0].citations[0].excerpt,
        source.messages[0].citations[0].excerpt
    );
    Ok(())
}

#[test]
fn rename_validation_and_first_send_distinguish_automatic_and_explicit_default_titles() -> Result<()>
{
    let dir = tempdir()?;
    let path = dir.path().join("first-send-title.sqlite");
    let mut db = ChatStore::open(&path)?;
    let automatic = db.current_conversation()?;
    let old = db.conversation_title(&automatic)?;
    let long = "🌊".repeat(121);
    for input in ["", "  \u{3000}", "\nvalid", "valid\t", "a\u{7f}b", &long] {
        assert_eq!(
            db.rename_conversation(&automatic, &old, input)
                .unwrap_err()
                .to_string(),
            "invalid_title"
        );
    }
    let route = GatewayConnection {
        base_url: "https://rename-test.invalid".into(),
        model_id: "workbuddy/test".into(),
    };
    db.bind(&route)?;
    let first = db.insert(&automatic, "第一条", &route)?;
    db.save(first.id, "完成", ChatPhase::Completed, None)?;
    assert_eq!(db.conversation_title(&automatic)?, "第一条");

    let manual = db.create_conversation()?;
    db.rename_conversation(&manual, "新对话", "手动标题")?;
    db.rename_conversation(&manual, "手动标题", "新对话")?;
    drop(db);
    let mut db = ChatStore::open(&path)?;
    db.insert(&manual, "不应拿来覆盖标题", &route)?;
    assert_eq!(db.conversation_title(&manual)?, "新对话");
    Ok(())
}
