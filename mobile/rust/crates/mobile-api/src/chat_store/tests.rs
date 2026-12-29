use super::*;
use serde_json::{Value, json};
use tempfile::tempdir;

fn binding(base: &str, model: &str) -> GatewayConnection {
    GatewayConnection {
        base_url: base.into(),
        model_id: model.into(),
    }
}

fn first_binding() -> GatewayConnection {
    binding("https://first.invalid/v1", "workbuddy/chat-one")
}

fn user(text: &str) -> Value {
    json!({"role":"user","content":text})
}
fn answer(text: &str) -> Value {
    json!({"role":"assistant","content":text})
}

fn exchange(
    db: &mut ChatStore,
    conversation: &str,
    route: &GatewayConnection,
    q: &str,
    a: &str,
) -> Result<()> {
    let row = db.insert(conversation, q, route)?;
    db.save(row.id, a, ChatPhase::Completed, None)?;
    Ok(())
}

#[test]
fn migrates_v1_in_place_without_attributing_or_forwarding_demo_history() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("legacy.sqlite3");
    // Construct the original shipped schema, not a current store relabelled v1.
    let legacy = Connection::open(&path)?;
    legacy.execute_batch(
        "CREATE TABLE turns (
        id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 2147483647),
        question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 4000),
        answer TEXT NOT NULL DEFAULT '',
        phase TEXT NOT NULL CHECK(phase IN ('running','completed','stopped','interrupted'))
      ) STRICT;
      CREATE UNIQUE INDEX single_running_turn ON turns(phase) WHERE phase='running';
      INSERT INTO turns VALUES(41,'旧本地问题','旧本地答案','completed'),
                              (42,'旧中断','已落盘🌊','running');
      PRAGMA user_version=1;",
    )?;
    legacy.pragma_update(None, "application_id", 0x49535253_i32)?;
    drop(legacy);

    let mut db = ChatStore::open(&path)?;
    let conversation = db.current_conversation()?;
    assert!(db.connection()?.is_none());
    let saved = db.latest(&conversation)?;
    assert_eq!(saved.len(), 2);
    assert_eq!(
        (
            saved[0].id,
            saved[0].question.as_str(),
            saved[0].answer.as_str(),
            saved[0].phase
        ),
        (41, "旧本地问题", "旧本地答案", ChatPhase::Completed)
    );
    assert_eq!(
        (saved[1].id, saved[1].answer.as_str(), saved[1].phase),
        (42, "已落盘🌊", ChatPhase::Interrupted)
    );
    assert!(
        saved
            .iter()
            .all(|r| r.model_id.is_none() && r.issue.is_none())
    );
    let route = first_binding();
    db.bind(&route)?;
    assert_eq!(
        db.messages(&conversation, "第一条联网消息", &route, 0)?,
        [user("第一条联网消息")]
    );
    exchange(&mut db, &conversation, &route, "联网问题", "联网答案")?;
    drop(db);

    let reopened = ChatStore::open(&path)?;
    assert_eq!(reopened.connection()?, Some(route.clone()));
    assert_eq!(
        reopened.messages(&conversation, "下一条", &route, 0)?,
        [user("联网问题"), answer("联网答案"), user("下一条")]
    );
    assert_eq!(reopened.get(41)?, saved[0]);
    assert_eq!(reopened.get(42)?, saved[1]);
    Ok(())
}

#[test]
fn each_explicit_rebind_starts_a_clean_context_even_when_returning_to_a_previous_route()
-> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("bindings.sqlite3"))?;
    let conversation = db.current_conversation()?;
    let first = first_binding();
    let same_endpoint_other_model = binding(&first.base_url, "workbuddy-ai/chat-two");
    let other_endpoint_same_model = binding("https://second.invalid/v1", &first.model_id);
    for (i, route) in [
        &first,
        &first,
        &same_endpoint_other_model,
        &first,
        &other_endpoint_same_model,
        &first,
    ]
    .into_iter()
    .enumerate()
    {
        db.bind(route)?;
        let q = format!("question-{i}");
        let a = format!("answer-{i}");
        assert_eq!(db.messages(&conversation, &q, route, 0)?, [user(&q)]);
        exchange(&mut db, &conversation, route, &q, &a)?;
        assert_eq!(
            db.messages(&conversation, "continue", route, 0)?,
            [user(&q), answer(&a), user("continue")]
        );
    }
    db.unbind()?;
    assert!(db.connection()?.is_none());
    assert_eq!(db.latest(&conversation)?.len(), 6);
    db.bind(&first)?;
    assert_eq!(
        db.messages(&conversation, "fresh", &first, 0)?,
        [user("fresh")]
    );
    Ok(())
}

#[test]
fn context_keeps_six_most_recent_complete_pairs_in_order_and_never_partial_turns() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("count.sqlite3"))?;
    let conversation = db.current_conversation()?;
    let route = first_binding();
    db.bind(&route)?;
    for i in 0..8 {
        exchange(
            &mut db,
            &conversation,
            &route,
            &format!("q{i}"),
            &format!("a{i}"),
        )?;
        let partial = db.insert(&conversation, "not for the wire", &route)?;
        let phase = if i % 2 == 0 {
            ChatPhase::Stopped
        } else {
            ChatPhase::Interrupted
        };
        db.save(partial.id, "partial", phase, None)?;
    }
    let running = db.insert(&conversation, "current in progress", &route)?;
    assert_eq!(running.phase, ChatPhase::Running);
    let expected: Vec<_> = (2..8)
        .flat_map(|i| [user(&format!("q{i}")), answer(&format!("a{i}"))])
        .chain([user("now")])
        .collect();
    assert_eq!(db.messages(&conversation, "now", &route, 0)?, expected);
    Ok(())
}

#[test]
fn context_byte_limit_counts_utf8_includes_the_new_question_and_never_splits_a_pair() -> Result<()>
{
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("bytes.sqlite3"))?;
    let conversation = db.current_conversation()?;
    let route = first_binding();
    db.bind(&route)?;
    exchange(&mut db, &conversation, &route, "older", "older-answer")?;
    let long = "岛".repeat(10_922); // 32,766 bytes; q and x add one byte each.
    exchange(&mut db, &conversation, &route, "q", &long)?;
    assert_eq!(
        db.messages(&conversation, "x", &route, 0)?,
        [user("q"), answer(&long), user("x")]
    );
    assert_eq!(db.messages(&conversation, "xx", &route, 0)?, [user("xx")]);
    Ok(())
}

#[test]
fn reopening_preserves_stopped_and_interrupted_prefixes_without_resending() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("chat.sqlite3");
    let mut db = ChatStore::open(&path)?;
    let conversation = db.current_conversation()?;
    let route = first_binding();
    db.bind(&route)?;
    let a = db.insert(&conversation, "  岛🌊\n第一句。", &route)?;
    assert!(db.insert(&conversation, "parallel", &route).is_err());
    db.save(a.id, "答🌊", ChatPhase::Stopped, None)?;
    db.save(a.id, "迟到", ChatPhase::Interrupted, Some("timeout"))?;
    let b = db.insert(&conversation, "第二句", &route)?;
    db.save(b.id, "已保存", ChatPhase::Running, None)?;
    drop(db);
    let mut db = ChatStore::open(&path)?;
    let conversation = db.current_conversation()?;
    let rows = db.latest(&conversation)?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].phase, ChatPhase::Stopped);
    assert_eq!(rows[0].question, "  岛🌊\n第一句。");
    assert_eq!(rows[0].answer, "答🌊");
    assert!(rows[0].issue.is_none());
    assert_eq!(rows[1].phase, ChatPhase::Interrupted);
    assert_eq!(rows[1].answer, "已保存");
    assert!(db.insert(&conversation, "可继续", &route)?.id > b.id);
    Ok(())
}

#[test]
fn pages_do_not_overlap_or_discard_history_and_invalid_sends_do_not_add_rows() -> Result<()> {
    let dir = tempdir()?;
    let mut db = ChatStore::open(&dir.path().join("chat.sqlite3"))?;
    let conversation = db.current_conversation()?;
    let route = first_binding();
    db.bind(&route)?;
    for input in [" \n", &"🌊".repeat(4001)] {
        assert!(db.insert(&conversation, input, &route).is_err());
    }
    let exact = "🌊".repeat(4000);
    let first = db.insert(&conversation, &exact, &route)?;
    db.save(first.id, "OK", ChatPhase::Completed, None)?;
    for _ in 1..45 {
        let row = db.insert(&conversation, "本机", &route)?;
        db.save(row.id, "OK", ChatPhase::Completed, None)?;
    }
    let tail = db.latest(&conversation)?;
    assert_eq!((tail.len(), tail[0].id), (40, 6));
    let head = db.older(&conversation, tail[0].id)?;
    assert_eq!(
        (head.len(), head[0].question.as_str(), head[4].id),
        (5, exact.as_str(), 5)
    );
    assert!(db.older(&conversation, first.id)?.is_empty());
    Ok(())
}

#[test]
fn foreign_or_future_database_is_rejected_without_reset() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("foreign.sqlite3");
    let db = Connection::open(&path)?;
    db.execute_batch("CREATE TABLE keep(value TEXT); INSERT INTO keep VALUES('original')")?;
    drop(db);
    assert!(ChatStore::open(&path).is_err());
    let db = Connection::open(&path)?;
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", 99)?;
    drop(db);
    assert!(ChatStore::open(&path).is_err());
    let db = Connection::open(path)?;
    assert_eq!(
        db.query_row("SELECT value FROM keep", [], |r| r.get::<_, String>(0))?,
        "original"
    );
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))?,
        99
    );
    Ok(())
}

#[test]
fn v2_migration_keeps_global_ids_binding_watermark_and_terminal_evidence() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("v2.sqlite3");
    let old = Connection::open(&path)?;
    old.execute_batch("CREATE TABLE turns (
        id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 2147483647),
        question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 4000),
        answer TEXT NOT NULL DEFAULT '',phase TEXT NOT NULL CHECK(phase IN ('running','completed','stopped','interrupted')),
        gateway TEXT,model TEXT,issue TEXT) STRICT;
        CREATE UNIQUE INDEX single_running_turn ON turns(phase) WHERE phase='running';
        CREATE INDEX turns_context ON turns(gateway,model,id) WHERE phase='completed';
        CREATE TABLE connection(id INTEGER PRIMARY KEY CHECK(id=1),base_url TEXT NOT NULL,
             model TEXT NOT NULL,context_after INTEGER NOT NULL) STRICT;
        INSERT INTO connection VALUES(1,'https://first.invalid/v1','workbuddy/chat-one',6);
        INSERT INTO turns VALUES
        (1,'  旧库\n第一问  ','演示答复','completed',NULL,NULL,NULL),
        (4,'旧绑定','旧内容','completed','https://first.invalid/v1','workbuddy/chat-one',NULL),
        (9,'新绑定','可进上下文','completed','https://first.invalid/v1','workbuddy/chat-one',NULL),
        (11,'停止','部分回复','stopped','https://first.invalid/v1','workbuddy/chat-one',NULL),
        (13,'失败','已读','interrupted','https://first.invalid/v1','workbuddy/chat-one','timeout'),
        (15,'回收','已提交','running','https://first.invalid/v1','workbuddy/chat-one',NULL);
        PRAGMA user_version=2;")?;
    old.pragma_update(None, "application_id", 0x49535253_i32)?;
    drop(old);
    let store = ChatStore::open(&path)?;
    let conversation = store.current_conversation()?;
    assert_eq!(store.conversation_title(&conversation)?, "旧库 第一问");
    assert_eq!(store.conversations()?.len(), 1);
    assert_eq!(store.connection()?, Some(first_binding()));
    assert_eq!(
        store.messages(&conversation, "下一句", &first_binding(), 0)?,
        [user("新绑定"), answer("可进上下文"), user("下一句")]
    );
    let rows = store.latest(&conversation)?;
    assert_eq!(
        rows.iter().map(|r| r.id).collect::<Vec<_>>(),
        [1, 4, 9, 11, 13, 15]
    );
    assert!(rows.iter().all(|r| r.conversation_id == conversation));
    assert!(rows[0].model_id.is_none());
    assert_eq!(rows[3].phase, ChatPhase::Stopped);
    assert_eq!(
        (rows[4].phase, rows[4].issue.as_deref()),
        (ChatPhase::Interrupted, Some("timeout"))
    );
    assert_eq!(
        (rows[5].phase, rows[5].answer.as_str()),
        (ChatPhase::Interrupted, "已提交")
    );
    drop(store);
    let store = ChatStore::open(&path)?;
    assert_eq!(store.current_conversation()?, conversation);
    assert_eq!(store.latest(&conversation)?, rows);
    Ok(())
}

#[test]
fn conversations_isolate_pages_context_drafts_and_switch_without_rebinding_or_replaying()
-> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("mix.sqlite3");
    let mut store = ChatStore::open(&path)?;
    let route = first_binding();
    store.bind(&route)?;
    let a = store.current_conversation()?;
    assert_eq!(store.conversation_title(&a)?, "新对话");
    store.save_draft(&a, "甲 原文")?;
    let question = store.insert(&a, "甲 原文", &route)?;
    assert_eq!(question.conversation_id, a);
    assert_eq!(store.draft(&a)?, "");
    let b = store.create_conversation()?;
    assert_ne!(a, b);
    assert_eq!(store.current_conversation()?, b);
    store.save_draft(&b, "  下一条乙草稿🌊  ")?;
    assert!(store.insert(&b, "忙碌时不能发送", &route).is_err());
    assert!(store.latest(&b)?.is_empty());
    assert_eq!(store.conversation_title(&b)?, "新对话");
    assert_eq!(
        store
            .save(question.id, "甲答", ChatPhase::Completed, None)?
            .conversation_id,
        a
    );
    assert_eq!(store.messages(&b, "乙问", &route, 0)?, [user("乙问")]);
    exchange(&mut store, &b, &route, "乙问", "乙答")?;
    assert_eq!(store.draft(&b)?, "  下一条乙草稿🌊  ");
    store.select_conversation(&a)?;
    assert_eq!(
        store.messages(&a, "甲续", &route, 0)?,
        [user("甲 原文"), answer("甲答"), user("甲续")]
    );
    exchange(&mut store, &a, &route, "甲续", "甲续答")?;
    assert_eq!(store.conversation_title(&a)?, "甲 原文");
    let last = store.latest(&a)?;
    assert_eq!(last.len(), 2);
    assert_eq!(store.older(&a, last[1].id)?, [last[0].clone()]);
    assert_eq!(store.latest(&b)?.len(), 1);
    assert_eq!(
        store.messages(&b, "乙续", &route, 0)?,
        [user("乙问"), answer("乙答"), user("乙续")]
    );
    store.save_draft(&a, "甲草稿")?;
    store.select_conversation(&b)?;
    assert!(store.select_conversation("not-an-id").is_err());
    drop(store);
    let store = ChatStore::open(&path)?;
    assert_eq!(store.current_conversation()?, b);
    assert_eq!(
        store
            .conversations()?
            .iter()
            .map(|c| (c.id.as_str(), c.title.as_str()))
            .collect::<Vec<_>>(),
        [(b.as_str(), "乙问"), (a.as_str(), "甲 原文")]
    );
    assert_eq!(store.draft(&a)?, "甲草稿");
    assert_eq!(store.draft(&b)?, "  下一条乙草稿🌊  ");
    Ok(())
}

#[test]
fn if_draft_or_title_commit_fails_the_accepted_turn_is_rolled_back() -> Result<()> {
    let dir = tempdir()?;
    let mut store = ChatStore::open(&dir.path().join("atomic.sqlite3"))?;
    let c = store.current_conversation()?;
    let route = first_binding();
    store.bind(&route)?;
    store.save_draft(&c, "要保留的原文")?;
    store.0.execute_batch(
        "CREATE TEMP TRIGGER fail_title BEFORE UPDATE OF title ON conversations
        BEGIN SELECT RAISE(ABORT,'fixture'); END;",
    )?;
    assert!(store.insert(&c, "要保留的原文", &route).is_err());
    assert!(store.latest(&c)?.is_empty());
    assert_eq!(store.draft(&c)?, "要保留的原文");
    assert_eq!(store.conversation_title(&c)?, "新对话");
    Ok(())
}
