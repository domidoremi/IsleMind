//! Durable projection of a bounded note run. The existing note executor is
//! the only writer of a note; a provider response never grants that permission.
use anyhow::{Result, ensure};
use rusqlite::{Connection, Row, Transaction, params};

use crate::{
    agent_history::{self, Kind},
    api::{
        agent::{AgentPreview, AgentRun, AgentRunSummary, AgentState},
        gateway::GatewayConnection,
        library::{ChatSource, NoteState},
    },
    library_store::{self, Selection, tasks},
};

const FIELDS: &str = "id,workspace_id,conversation_id,base_url,model,source_title,state,task_id,answer,issue,guard,deadline>unixepoch()";

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE agent_runs (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('ar_'||lower(hex(randomblob(16)))),
           workspace_id TEXT NOT NULL REFERENCES workspaces(id), conversation_id TEXT NOT NULL,
           base_url TEXT NOT NULL, model TEXT NOT NULL, source_title TEXT NOT NULL,
           guard TEXT NOT NULL, deadline INTEGER NOT NULL,
           state TEXT NOT NULL DEFAULT 'proposing' CHECK(state IN
             ('proposing','approval','receipt','answering','finished','failed','cancelled','stale','interrupted')),
           task_id TEXT UNIQUE REFERENCES note_tasks(id), answer TEXT, issue TEXT,
           FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,id)
         ) STRICT;
         CREATE INDEX agent_runs_scope ON agent_runs(workspace_id);",
    )?;
    Ok(())
}

/// A new process can resolve committed writes using their unique origin. It
/// never executes a proposed write, loads a key or restarts a network phase.
pub(crate) fn recover(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "UPDATE note_tasks SET state='completed', result_id=(
           SELECT li.id FROM library_items li
           WHERE li.workspace_id=note_tasks.workspace_id AND li.origin_task=note_tasks.id
         ) WHERE state='unverified' AND id IN (SELECT task_id FROM agent_runs)
           AND EXISTS (SELECT 1 FROM library_items li WHERE li.workspace_id=note_tasks.workspace_id
                       AND li.origin_task=note_tasks.id);
         UPDATE note_tasks SET state='cancelled' WHERE state='proposed'
           AND id IN (SELECT task_id FROM agent_runs WHERE state='approval');
         UPDATE agent_runs SET state='receipt' WHERE state='approval'
           AND task_id IN (SELECT id FROM note_tasks WHERE state IN ('completed','unverified'));
         UPDATE agent_runs SET state='interrupted'
           WHERE state IN ('proposing','approval','answering');",
    )?;
    Ok(())
}

pub(super) struct Record {
    pub view: AgentRun,
    pub guard: String,
    pub live: bool,
}

pub(super) fn state_at(row: &Row<'_>, index: usize) -> rusqlite::Result<AgentState> {
    Ok(match row.get_ref(index)?.as_str()? {
        "proposing" => AgentState::Proposing,
        "approval" => AgentState::AwaitingApproval,
        "receipt" => AgentState::ReceiptReady,
        "answering" => AgentState::Answering,
        "finished" => AgentState::Finished,
        "failed" => AgentState::Failed,
        "cancelled" => AgentState::Cancelled,
        "stale" => AgentState::Stale,
        "interrupted" => AgentState::Interrupted,
        _ => return Err(rusqlite::Error::InvalidQuery),
    })
}

pub(super) fn require_manual_task(db: &Connection, id: &str) -> Result<()> {
    let owned: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_runs WHERE task_id=?1)
             OR EXISTS(SELECT 1 FROM workspace_agent_runs WHERE task_id=?1 OR first_task_id=?1)",
        [id],
        |r| r.get(0),
    )?;
    ensure!(!owned, "agent_task");
    Ok(())
}

pub(super) fn read(db: &Connection, ws: &str, id: &str) -> Result<Record> {
    library_store::require_scope(db, ws)?;
    let (mut r, task) = db.query_row(
        &format!("SELECT {FIELDS} FROM agent_runs WHERE workspace_id=?1 AND id=?2"),
        params![ws, id],
        |r| {
            Ok((
                Record {
                    view: AgentRun {
                        id: r.get(0)?,
                        workspace_id: r.get(1)?,
                        conversation_id: r.get(2)?,
                        connection: GatewayConnection {
                            base_url: r.get(3)?,
                            model_id: r.get(4)?,
                        },
                        source_title: r.get(5)?,
                        state: state_at(r, 6)?,
                        note: None,
                        answer: r.get(8)?,
                        issue: r.get(9)?,
                        can_continue: false,
                    },
                    guard: r.get(10)?,
                    live: r.get(11)?,
                },
                r.get::<_, Option<String>>(7)?,
            ))
        },
    )?;
    if let Some(task) = task {
        r.view.note = Some(tasks::get(db, ws, &task)?);
    }
    Ok(r)
}

pub(super) fn list(db: &Connection, ws: &str) -> Result<Vec<AgentRunSummary>> {
    library_store::require_scope(db, ws)?;
    Ok(db
        .prepare(
            "SELECT id,source_title,state FROM agent_runs
         WHERE workspace_id=?1 ORDER BY rowid DESC LIMIT 100",
        )?
        .query_map([ws], list_row)?
        .collect::<rusqlite::Result<_>>()?)
}

fn list_row(row: &Row<'_>) -> rusqlite::Result<AgentRunSummary> {
    Ok(AgentRunSummary {
        id: row.get(0)?,
        source_title: row.get(1)?,
        state: state_at(row, 2)?,
    })
}

pub(super) fn list_page(
    db: &Connection,
    ws: &str,
    before: Option<&str>,
) -> Result<(Vec<AgentRunSummary>, Option<String>)> {
    let cutoff = Kind::Excerpt.cutoff(db, ws, before)?;
    let mut rows = db
        .prepare_cached(
            "SELECT id,source_title,state FROM agent_runs
             WHERE workspace_id=?1 AND rowid<=?2 ORDER BY rowid DESC LIMIT ?3",
        )?
        .query_map(params![ws, cutoff, agent_history::FETCH_SIZE], list_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next = agent_history::next_cursor(&mut rows, |row| &row.id);
    Ok((rows, next))
}

pub(super) fn active(
    db: &Connection,
    ws: &str,
    conversation: &str,
    guard: &str,
    active_id: Option<&str>,
) -> Result<Vec<AgentRunSummary>> {
    library_store::require_scope(db, ws)?;
    Ok(db
        .prepare_cached(
            "SELECT run.id,run.source_title,run.state FROM agent_runs AS run
             LEFT JOIN note_tasks AS task ON task.id=run.task_id
             WHERE run.workspace_id=?1 AND (
                (run.id=?4 AND run.state IN ('proposing','answering')) OR (
                   run.conversation_id=?2 AND run.guard=?3 AND run.deadline>unixepoch() AND (
                       (run.state='approval' AND task.state='proposed' AND task.deadline>unixepoch()) OR
                       (run.state='receipt' AND task.state IN ('completed','cancelled'))
                   )
                )
             ) ORDER BY CASE run.state WHEN 'approval' THEN 0 WHEN 'receipt' THEN 2 ELSE 1 END,
             run.rowid DESC LIMIT ?5",
        )?
        .query_map(params![ws, conversation, guard, active_id, agent_history::PAGE_SIZE as i64], list_row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn selection(src: &ChatSource) -> Selection<'_> {
    Selection {
        id: &src.item_id,
        revision: src.revision,
        offset: src.offset,
        excerpt: &src.excerpt,
    }
}

pub(super) fn start(db: &Connection, p: &AgentPreview, guard: &str) -> Result<String> {
    Ok(db.query_row(
        "INSERT INTO agent_runs(workspace_id,conversation_id,base_url,model,source_title,guard,deadline)
         VALUES(?1,?2,?3,?4,?5,?6,unixepoch()+600) RETURNING id",
        params![p.source.workspace_id, p.conversation_id, p.connection.base_url,
                p.connection.model_id, p.source.title, guard],
        |r| r.get(0),
    )?)
}

pub(super) fn propose(db: &mut Connection, id: &str, src: &ChatSource, title: &str) -> Result<()> {
    let tx = db.transaction()?;
    let task = tasks::propose(&tx, &src.workspace_id, selection(src), title)?;
    let changed = tx.execute(
        "UPDATE agent_runs SET task_id=?2,state='approval' WHERE id=?1 AND state='proposing' AND deadline>unixepoch()",
        params![id, task.id],
    )?;
    ensure!(changed == 1, "agent_stale");
    tx.commit()?;
    Ok(())
}

pub(super) fn begin_answer(db: &Connection, id: &str) -> Result<()> {
    let changed = db.execute(
        "UPDATE agent_runs SET state='answering' WHERE id=?1 AND state='receipt' AND deadline>unixepoch()",
        [id],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

/// Only known, small codes reach user-facing state; never store an upstream error body.
pub(super) fn update(
    db: &Connection,
    id: &str,
    next: AgentState,
    answer: Option<&str>,
    issue: Option<&str>,
) -> Result<()> {
    let name = match next {
        AgentState::ReceiptReady => "receipt",
        AgentState::Finished => "finished",
        AgentState::Failed => "failed",
        AgentState::Cancelled => "cancelled",
        AgentState::Stale => "stale",
        _ => anyhow::bail!("invalid agent transition"),
    };
    db.execute(
        "UPDATE agent_runs SET state=?2,answer=?3,issue=?4 WHERE id=?1",
        params![id, name, answer, issue],
    )?;
    Ok(())
}

pub(super) fn receipt_status(state: NoteState) -> Option<&'static str> {
    match state {
        NoteState::Completed => Some("saved"),
        NoteState::Cancelled => Some("declined"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{api::library::LibraryKind, chat_store::ChatStore};

    #[test]
    fn reopening_v7_preserves_data_and_a_commit_without_receipt_is_never_replayed() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("agent.sqlite3");
        let mut store = ChatStore::open(&path)?;
        let conversation = store.current_conversation()?;
        let scope = library_store::current_scope(store.sql())?;
        store.save_draft(&conversation, "unsent message")?;
        let note = library_store::save(
            store.sql(),
            &scope.id,
            None,
            None,
            LibraryKind::Document,
            "Source",
            "Sea 🌊 level",
        )?;
        let binding = GatewayConnection {
            base_url: "http://127.0.0.1:1/v1".into(),
            model_id: "workbuddy/test".into(),
        };
        store.bind(&binding)?;
        store.downgrade_v9_fixture()?;
        store
            .sql()
            .execute_batch("DROP TABLE agent_runs; PRAGMA user_version=7;")?;
        drop(store);
        let mut store = ChatStore::open(&path)?;
        assert_eq!(store.connection()?, Some(binding.clone()));
        assert_eq!(store.draft(&conversation)?, "unsent message");
        let preview = AgentPreview {
            ticket: "preview".into(),
            conversation_id: conversation,
            workspace_name: scope.name,
            connection: binding,
            source: ChatSource {
                workspace_id: scope.id.clone(),
                item_id: note.id,
                title: note.title,
                revision: 1,
                offset: 4,
                excerpt: "🌊 level".into(),
            },
        };
        let started = start(store.sql(), &preview, "previous process")?;
        let abandoned = start(store.sql(), &preview, "previous process")?;
        propose(store.sql(), &started, &preview.source, "Sea level")?;
        propose(store.sql(), &abandoned, &preview.source, "Not yet approved")?;
        let task = read(store.sql(), &scope.id, &started)?.view.note.unwrap();
        assert!(require_manual_task(store.sql(), &task.id).is_err());
        assert!(tasks::list(store.sql(), &scope.id)?.is_empty());
        assert_eq!(
            tasks::dispatch(store.sql(), &scope.id, &task.id)?.state,
            NoteState::Unverified
        );
        drop(store);

        let mut store = ChatStore::open(&path)?;
        let receipt = read(store.sql(), &scope.id, &started)?.view;
        assert_eq!(receipt.state, AgentState::ReceiptReady);
        let result = receipt.note.unwrap();
        assert_eq!(result.state, NoteState::Completed);
        assert!(!receipt.can_continue);
        let saved = library_store::read(store.sql(), &scope.id, &result.result_id.unwrap())?;
        assert_eq!(
            (saved.title.as_str(), saved.body.as_str()),
            ("Sea level", "🌊 level")
        );
        let abandoned = read(store.sql(), &scope.id, &abandoned)?.view;
        assert_eq!(abandoned.state, AgentState::Interrupted);
        assert_eq!(abandoned.note.unwrap().state, NoteState::Cancelled);
        assert_eq!(
            library_store::search(store.sql(), &scope.id, "", Some(LibraryKind::Note))?.len(),
            1
        );
        Ok(())
    }
}
