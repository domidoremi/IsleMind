use std::fmt::Write;

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, Row, Transaction, params};

use crate::{
    agent_history::{self, Kind},
    agent_store::{selection, state_at},
    api::{
        agent::AgentState,
        agent_workspace::{
            AgentWorkspaceRun, AgentWorkspaceSource, AgentWorkspaceSummary, WorkspaceAgentMode,
            WorkspaceAgentStepState, WorkspaceBriefItem, WorkspaceNoteApproval,
        },
        gateway::GatewayConnection,
        library::{ChatSource, LibraryKind, NoteState},
    },
    library_store::{self, require_scope, tasks},
    workspace_brief,
};

pub(crate) mod rename;
pub(crate) mod steps;

const APPROVAL_INTERRUPTED: &str = "agent_approval_interrupted";

pub(crate) fn migrate_document_rename(tx: &Transaction<'_>) -> Result<()> {
    rename::migrate(tx)
}

#[cfg(test)]
pub(crate) fn remove_document_rename_schema_fixture(db: &Connection) -> Result<()> {
    db.execute_batch("DROP TABLE workspace_agent_renames;")?;
    Ok(())
}

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE workspace_agent_runs (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('aw_'||lower(hex(randomblob(16)))),
           workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
           base_url TEXT NOT NULL, model TEXT NOT NULL,
           question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 600),
           state TEXT NOT NULL DEFAULT 'answering' CHECK(state IN
             ('answering','finished','failed','cancelled','stale','interrupted')),
           answer TEXT, issue TEXT,
           FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,id)
         ) STRICT;
         CREATE INDEX workspace_agent_run_scope ON workspace_agent_runs(workspace_id);
         CREATE TABLE workspace_agent_sources (
           run_id TEXT NOT NULL REFERENCES workspace_agent_runs(id) ON DELETE CASCADE,
           number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 4),
           item_id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
           start_at INTEGER NOT NULL CHECK(start_at>=0),
           excerpt TEXT NOT NULL CHECK(length(excerpt) BETWEEN 1 AND 160),
           PRIMARY KEY(run_id,number)
         ) STRICT, WITHOUT ROWID;",
    )?;
    Ok(())
}

pub(crate) fn recover(tx: &Transaction<'_>) -> Result<()> {
    rename::recover(tx)?;
    // Expiry takes precedence over offering a fresh manual save after restart.
    tx.execute(
        "UPDATE note_tasks SET state='expired'
         WHERE state='proposed' AND deadline<=unixepoch()
           AND id IN (SELECT task_id FROM workspace_agent_runs WHERE state='approval')",
        [],
    )?;
    tx.execute(
        "UPDATE workspace_agent_runs SET issue=?1 WHERE state='approval'
           AND task_id IN (SELECT id FROM note_tasks WHERE state='proposed')",
        [APPROVAL_INTERRUPTED],
    )?;
    tx.execute_batch(
        "UPDATE note_tasks SET state='completed', result_id=(
           SELECT id FROM library_items WHERE workspace_id=note_tasks.workspace_id AND origin_task=note_tasks.id
         ) WHERE state='unverified' AND id IN (SELECT task_id FROM workspace_agent_runs)
           AND EXISTS (SELECT 1 FROM library_items WHERE workspace_id=note_tasks.workspace_id AND origin_task=note_tasks.id);
         UPDATE note_tasks SET state='cancelled' WHERE state='proposed'
           AND id IN (SELECT task_id FROM workspace_agent_runs WHERE state='approval');
         UPDATE workspace_agent_runs SET state='receipt' WHERE state='approval'
           AND task_id IN (SELECT id FROM note_tasks WHERE state IN ('completed','unverified'));
         UPDATE workspace_agent_runs SET state='stale', issue='agent_stale' WHERE state='approval'
           AND task_id IN (SELECT id FROM note_tasks WHERE state='expired');
         UPDATE workspace_agent_runs SET state='interrupted' WHERE state IN ('approval','answering');",
    )?;
    Ok(())
}

pub(crate) fn migrate_notes(tx: &Transaction<'_>) -> Result<()> {
    // Replace the v10 CHECK constraint while preserving run IDs, history order,
    // and foreign keys. Both tables move in the surrounding open transaction.
    tx.execute_batch(
        "ALTER TABLE workspace_agent_sources RENAME TO workspace_agent_sources_v10;
         ALTER TABLE workspace_agent_runs RENAME TO workspace_agent_runs_v10;
         DROP INDEX workspace_agent_run_scope;
         CREATE TABLE workspace_agent_runs (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('aw_'||lower(hex(randomblob(16)))),
           workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
           base_url TEXT NOT NULL, model TEXT NOT NULL,
           question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 600),
           state TEXT NOT NULL DEFAULT 'answering' CHECK(state IN
             ('answering','approval','receipt','finished','failed','cancelled','stale','interrupted')),
           answer TEXT, issue TEXT, task_id TEXT UNIQUE REFERENCES note_tasks(id),
           CHECK(state NOT IN ('approval','receipt') OR task_id IS NOT NULL),
           FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,id)
         ) STRICT;
         CREATE INDEX workspace_agent_run_scope ON workspace_agent_runs(workspace_id);
         CREATE TABLE workspace_agent_sources (
           run_id TEXT NOT NULL REFERENCES workspace_agent_runs(id) ON DELETE CASCADE,
           number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 4),
           item_id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
           start_at INTEGER NOT NULL CHECK(start_at>=0),
           excerpt TEXT NOT NULL CHECK(length(excerpt) BETWEEN 1 AND 160),
           PRIMARY KEY(run_id,number)
         ) STRICT, WITHOUT ROWID;
         INSERT INTO workspace_agent_runs(rowid,id,workspace_id,conversation_id,base_url,model,question,state,answer,issue)
           SELECT rowid,id,workspace_id,conversation_id,base_url,model,question,state,answer,issue FROM workspace_agent_runs_v10;
         INSERT INTO workspace_agent_sources SELECT * FROM workspace_agent_sources_v10;
         DROP TABLE workspace_agent_sources_v10;
         DROP TABLE workspace_agent_runs_v10;",
    )?;
    Ok(())
}

pub(crate) fn migrate_answer_note(tx: &Transaction<'_>) -> Result<()> {
    // Keep the receipt even if the user deletes the note. Replaying an old
    // confirmation must never bring deleted content back.
    tx.execute_batch("ALTER TABLE workspace_agent_runs ADD COLUMN saved_answer_id TEXT;")?;
    Ok(())
}

pub(crate) fn migrate_search_suggestion(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE workspace_agent_runs ADD COLUMN suggested_query TEXT
         CHECK(suggested_query IS NULL OR (state='failed' AND issue IS 'agent_more_sources'
               AND answer IS NULL AND task_id IS NULL
               AND length(suggested_query) BETWEEN 1 AND 120));",
    )?;
    Ok(())
}

pub(crate) fn migrate_brief(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE workspace_agent_runs ADD COLUMN output_mode TEXT NOT NULL DEFAULT 'answer'
         CHECK(output_mode IN ('answer','brief'));
         ALTER TABLE workspace_agent_runs ADD COLUMN brief_json TEXT
         CHECK(brief_json IS NULL OR (output_mode='brief' AND state='finished'
               AND answer IS NULL AND task_id IS NULL AND json_valid(brief_json)));",
    )?;
    Ok(())
}

pub(crate) fn migrate_brief_document(tx: &Transaction<'_>) -> Result<()> {
    // Retain the ID after deletion; a repeated save must not recreate the document.
    tx.execute_batch(
        "ALTER TABLE workspace_agent_runs ADD COLUMN saved_brief_document_id TEXT
         CHECK(saved_brief_document_id IS NULL OR (brief_json IS NOT NULL AND saved_answer_id IS NULL));",
    )?;
    Ok(())
}

pub(crate) fn migrate_follow_up(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE workspace_agent_runs ADD COLUMN follow_up_to TEXT
           REFERENCES workspace_agent_runs(id) ON DELETE SET NULL;
         CREATE INDEX workspace_agent_follow_up ON workspace_agent_runs(workspace_id,follow_up_to)
           WHERE follow_up_to IS NOT NULL;",
    )?;
    Ok(())
}

pub(crate) fn migrate_two_notes(tx: &Transaction<'_>, from_v25: bool) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE workspace_agent_runs ADD COLUMN first_task_id TEXT REFERENCES note_tasks(id)
           CHECK(first_task_id IS NULL OR (task_id IS NOT NULL AND first_task_id<>task_id));
         CREATE UNIQUE INDEX workspace_agent_first_task ON workspace_agent_runs(first_task_id)
           WHERE first_task_id IS NOT NULL;",
    )?;
    steps::migrate(tx, from_v25)
}

#[cfg(test)]
pub(crate) fn remove_two_note_schema_fixture(db: &Connection) -> Result<()> {
    steps::remove_schema_fixture(db)?;
    db.execute_batch(
        "DROP INDEX workspace_agent_first_task;
         ALTER TABLE workspace_agent_runs DROP COLUMN first_task_id;",
    )?;
    Ok(())
}

#[derive(Default)]
pub(crate) struct RunLabel<'a> {
    pub assistant: Option<&'a str>,
    pub skill: Option<&'a str>,
    pub mode: WorkspaceAgentMode,
    pub follow_up_to: Option<&'a str>,
}

fn read_mode(row: &Row<'_>, column: usize) -> rusqlite::Result<WorkspaceAgentMode> {
    Ok(if row.get::<_, String>(column)? == "brief" {
        WorkspaceAgentMode::Brief
    } else {
        WorkspaceAgentMode::Answer
    })
}

fn mode_key(mode: WorkspaceAgentMode) -> &'static str {
    match mode {
        WorkspaceAgentMode::Answer => "answer",
        WorkspaceAgentMode::Brief => "brief",
    }
}

pub(crate) fn require_follow_up(
    db: &Connection,
    ws: &str,
    parent: &str,
    question: &str,
    mode: WorkspaceAgentMode,
) -> Result<()> {
    ensure!(
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM workspace_agent_runs
             WHERE workspace_id=?1 AND id=?2 AND state='failed' AND issue='agent_more_sources'
               AND suggested_query IS NOT NULL AND question=?3 AND output_mode=?4)",
            params![ws, parent, question, mode_key(mode)],
            |r| r.get::<_, bool>(0),
        )?,
        "agent_follow_up"
    );
    Ok(())
}

pub(crate) fn start(
    db: &Connection,
    ws: &str,
    conversation: &str,
    connection: &GatewayConnection,
    question: String,
    label: RunLabel<'_>,
) -> Result<AgentWorkspaceRun> {
    if let Some(parent) = label.follow_up_to {
        require_follow_up(db, ws, parent, &question, label.mode)?;
    }
    let id = db.query_row(
        "INSERT INTO workspace_agent_runs(workspace_id,conversation_id,base_url,model,question,assistant_name,skill_name,output_mode,follow_up_to)
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9 FROM chat_view WHERE id=1 AND workspace_id=?1 AND conversation_id=?2
         RETURNING id",
        params![
            ws,
            conversation,
            connection.base_url,
            connection.model_id,
            question,
            label.assistant,
            label.skill,
            mode_key(label.mode),
            label.follow_up_to,
        ],
        |r| r.get(0),
    )?;
    Ok(AgentWorkspaceRun {
        id,
        question,
        assistant_name: label.assistant.map(str::to_owned),
        skill_name: label.skill.map(str::to_owned),
        connection: connection.clone(),
        state: AgentState::Answering,
        mode: label.mode,
        answer: None,
        brief: None,
        issue: None,
        suggested_query: None,
        follow_up_to: label.follow_up_to.map(str::to_owned),
        latest_follow_up_id: None,
        sources: Vec::new(),
        note_approvals: Vec::new(),
        rename_approval: None,
        note: None,
        note_source_number: None,
        saved_answer_id: None,
        saved_brief_document_id: None,
        can_continue: false,
    })
}

pub(crate) fn list(db: &Connection, ws: &str) -> Result<Vec<AgentWorkspaceSummary>> {
    require_scope(db, ws)?;
    Ok(db
        .prepare(
            "SELECT run.id,run.question,CASE WHEN run.state='answering' AND rename.state='pending'
               THEN 'approval' ELSE run.state END,run.output_mode FROM workspace_agent_runs AS run
             LEFT JOIN workspace_agent_renames AS rename ON rename.run_id=run.id
             WHERE run.workspace_id=?1 ORDER BY run.rowid DESC LIMIT 100",
        )?
        .query_map([ws], list_row)?
        .collect::<rusqlite::Result<_>>()?)
}

fn list_row(row: &Row<'_>) -> rusqlite::Result<AgentWorkspaceSummary> {
    Ok(AgentWorkspaceSummary {
        id: row.get(0)?,
        question: row.get(1)?,
        state: state_at(row, 2)?,
        mode: read_mode(row, 3)?,
    })
}

pub(crate) fn list_page(
    db: &Connection,
    ws: &str,
    before: Option<&str>,
) -> Result<(Vec<AgentWorkspaceSummary>, Option<String>)> {
    let cutoff = Kind::Workspace.cutoff(db, ws, before)?;
    let mut rows = db
        .prepare_cached(
            "SELECT run.id,run.question,CASE WHEN run.state='answering' AND rename.state='pending'
               THEN 'approval' ELSE run.state END,run.output_mode FROM workspace_agent_runs AS run
             LEFT JOIN workspace_agent_renames AS rename ON rename.run_id=run.id
             WHERE run.workspace_id=?1 AND run.rowid<=?2 ORDER BY run.rowid DESC LIMIT ?3",
        )?
        .query_map(params![ws, cutoff, agent_history::FETCH_SIZE], list_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next = agent_history::next_cursor(&mut rows, |row| &row.id);
    Ok((rows, next))
}

pub(crate) fn read(db: &Connection, ws: &str, id: &str) -> Result<AgentWorkspaceRun> {
    require_scope(db, ws)?;
    let (mut run, task_id, first_task_id, brief_json) = db.query_row(
        "SELECT run.question,run.base_url,run.model,CASE WHEN run.state='answering' AND rename.state='pending'
                  THEN 'approval' ELSE run.state END,run.answer,run.issue,run.task_id,
                run.assistant_name,run.skill_name,run.saved_answer_id,run.suggested_query,
                run.output_mode,run.brief_json,run.saved_brief_document_id,run.follow_up_to,
                (SELECT next.id FROM workspace_agent_runs AS next
                 WHERE next.workspace_id=?1 AND next.follow_up_to=?2 ORDER BY next.rowid DESC LIMIT 1),
                run.first_task_id
         FROM workspace_agent_runs AS run
         LEFT JOIN workspace_agent_renames AS rename ON rename.run_id=run.id
         WHERE run.workspace_id=?1 AND run.id=?2",
        params![ws, id],
        |r| {
            Ok((
                AgentWorkspaceRun {
                    id: id.into(),
                    question: r.get(0)?,
                    assistant_name: r.get(7)?,
                    skill_name: r.get(8)?,
                    connection: GatewayConnection {
                        base_url: r.get(1)?,
                        model_id: r.get(2)?,
                    },
                    state: state_at(r, 3)?,
                    mode: read_mode(r, 11)?,
                    answer: r.get(4)?,
                    brief: None,
                    issue: r.get(5)?,
                    suggested_query: r.get(10)?,
                    follow_up_to: r.get(14)?,
                    latest_follow_up_id: r.get(15)?,
                    sources: Vec::new(),
                    note_approvals: Vec::new(),
                    rename_approval: None,
                    note: None,
                    note_source_number: None,
                    saved_answer_id: r.get(9)?,
                    saved_brief_document_id: r.get(13)?,
                    can_continue: false,
                },
                r.get::<_, Option<String>>(6)?,
                r.get::<_, Option<String>>(16)?,
                r.get::<_, Option<String>>(12)?,
            ))
        },
    )?;
    run.rename_approval = rename::read(db, id)?;
    if let Some(brief) = brief_json {
        run.brief = Some(serde_json::from_str(&brief)?);
    }
    for (index, task_id) in first_task_id.iter().chain(&task_id).enumerate() {
        let note = tasks::get(db, ws, task_id)?;
        let source_number = db.query_row(
            "SELECT min(source.number) FROM workspace_agent_sources AS source
             JOIN note_tasks AS task ON task.id=?2 AND task.workspace_id=?3
                AND task.source_id=source.item_id AND task.revision=source.revision
                AND task.start_at=source.start_at AND task.excerpt=source.excerpt
             WHERE source.run_id=?1",
            params![id, task_id, ws],
            |row| row.get(0),
        )?;
        if run.state == AgentState::Interrupted
            && run.issue.as_deref() == Some(APPROVAL_INTERRUPTED)
            && note.state == NoteState::Cancelled
        {
            run.note_source_number = source_number;
        }
        let state = match note.state {
            NoteState::Proposed => WorkspaceAgentStepState::Pending,
            NoteState::Completed => WorkspaceAgentStepState::Completed,
            NoteState::Unverified => WorkspaceAgentStepState::Unverified,
            NoteState::Expired => WorkspaceAgentStepState::Stale,
            NoteState::Cancelled => {
                steps::approval_state(db, id, index as i32)?.unwrap_or(match run.state {
                    AgentState::Interrupted => WorkspaceAgentStepState::Interrupted,
                    AgentState::Stale => WorkspaceAgentStepState::Stale,
                    AgentState::ReceiptReady | AgentState::Finished => {
                        WorkspaceAgentStepState::Rejected
                    }
                    _ => WorkspaceAgentStepState::Cancelled,
                })
            }
        };
        run.note_approvals.push(WorkspaceNoteApproval {
            ordinal: index as i32 + 1,
            source_number,
            note: note.clone(),
            state,
        });
        run.note = Some(note);
    }
    run.sources = db
        .prepare(
            "SELECT number,item_id,title,revision,start_at,excerpt FROM workspace_agent_sources
             WHERE run_id=?1 ORDER BY number",
        )?
        .query_map([id], |r| {
            Ok(AgentWorkspaceSource {
                number: r.get(0)?,
                source: ChatSource {
                    workspace_id: ws.into(),
                    item_id: r.get(1)?,
                    title: r.get(2)?,
                    revision: r.get(3)?,
                    offset: r.get(4)?,
                    excerpt: r.get(5)?,
                },
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(run)
}

pub(crate) fn save_answer(
    db: &mut Connection,
    ws: &str,
    id: &str,
    title: &str,
) -> Result<AgentWorkspaceRun> {
    let tx = db.transaction()?;
    let mut run = read(&tx, ws, id)?;
    ensure!(
        run.state == AgentState::Finished,
        "agent_answer_unavailable"
    );
    if run.saved_answer_id.is_some() {
        return Ok(run);
    }
    ensure!(
        run.mode == WorkspaceAgentMode::Answer,
        "agent_answer_unavailable"
    );
    let mut body = run
        .answer
        .as_ref()
        .filter(|answer| !answer.trim().is_empty())
        .context("agent_answer_unavailable")?
        .clone();
    if !run.sources.is_empty() {
        body.push_str("\n\n查阅的来源（回答时的摘录）\n");
        for entry in &run.sources {
            append_excerpt(&mut body, entry)?;
        }
    }
    let note = library_store::save(&tx, ws, None, None, LibraryKind::Note, title, &body)?;
    let changed = tx.execute(
        "UPDATE workspace_agent_runs SET saved_answer_id=?3
         WHERE workspace_id=?1 AND id=?2 AND state='finished' AND saved_answer_id IS NULL",
        params![ws, id, note.id],
    )?;
    ensure!(changed == 1, "agent_stale");
    tx.commit()?;
    run.saved_answer_id = Some(note.id);
    Ok(run)
}

pub(crate) fn save_brief_document(
    db: &mut Connection,
    ws: &str,
    id: &str,
    title: &str,
) -> Result<AgentWorkspaceRun> {
    let tx = db.transaction()?;
    let mut run = read(&tx, ws, id)?;
    ensure!(
        run.state == AgentState::Finished
            && run.mode == WorkspaceAgentMode::Brief
            && run.saved_answer_id.is_none(),
        "agent_brief_unavailable"
    );
    if run.saved_brief_document_id.is_some() {
        return Ok(run);
    }
    let brief = run
        .brief
        .as_ref()
        .filter(|brief| !brief.is_empty())
        .context("agent_brief_unavailable")?;
    let mut body = workspace_brief::plain_text(brief);
    body.push_str("\n\n来源（简报时的历史摘录）\n");
    for entry in &run.sources {
        if brief
            .iter()
            .any(|item| item.sources.contains(&entry.number))
        {
            append_excerpt(&mut body, entry)?;
        }
    }
    let document = library_store::save(&tx, ws, None, None, LibraryKind::Document, title, &body)?;
    let changed = tx.execute(
        "UPDATE workspace_agent_runs SET saved_brief_document_id=?3
         WHERE workspace_id=?1 AND id=?2 AND state='finished' AND output_mode='brief'
           AND saved_brief_document_id IS NULL AND saved_answer_id IS NULL",
        params![ws, id, document.id],
    )?;
    ensure!(changed == 1, "agent_stale");
    tx.commit()?;
    run.saved_brief_document_id = Some(document.id);
    Ok(run)
}

fn append_excerpt(body: &mut String, entry: &AgentWorkspaceSource) -> Result<()> {
    write!(
        body,
        "\n[{}] {}\n{}\n",
        entry.number, entry.source.title, entry.source.excerpt
    )?;
    Ok(())
}

pub(crate) fn propose(
    db: &mut Connection,
    id: &str,
    source: &ChatSource,
    title: &str,
    previous_note_id: Option<&str>,
) -> Result<()> {
    let tx = db.transaction()?;
    let task = tasks::propose(&tx, &source.workspace_id, selection(source), title)?;
    let changed = if let Some(previous) = previous_note_id {
        tx.execute(
            "UPDATE workspace_agent_runs SET first_task_id=task_id,task_id=?2,state='approval'
             WHERE id=?1 AND workspace_id=?4 AND state='answering' AND task_id=?3 AND first_task_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM workspace_agent_renames WHERE run_id=?1)
               AND EXISTS (SELECT 1 FROM note_tasks previous
                 WHERE previous.id=?3 AND previous.state='completed' AND previous.result_id IS NOT NULL
                   AND previous.workspace_id=?4
                   AND (previous.source_id,previous.revision,previous.start_at,previous.excerpt)
                     <> (?5,?6,?7,?8))
               AND EXISTS (SELECT 1 FROM workspace_agent_sources
                 WHERE run_id=?1 AND (item_id,revision,start_at,excerpt)=(?5,?6,?7,?8))",
            params![id, task.id, previous, source.workspace_id, source.item_id, source.revision, source.offset, source.excerpt],
        )?
    } else {
        tx.execute(
            "UPDATE workspace_agent_runs SET task_id=?2,state='approval'
             WHERE id=?1 AND workspace_id=?3 AND state='answering' AND task_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM workspace_agent_renames WHERE run_id=?1)",
            params![id, task.id, source.workspace_id],
        )?
    };
    ensure!(changed == 1, "agent_stale");
    tx.commit()?;
    Ok(())
}

pub(crate) fn close_approval(
    db: &Connection,
    id: &str,
    next: AgentState,
    issue: Option<&str>,
) -> Result<()> {
    let next = match next {
        AgentState::ReceiptReady => "receipt",
        AgentState::Stale => "stale",
        AgentState::Cancelled => "cancelled",
        _ => anyhow::bail!("invalid note approval transition"),
    };
    let changed = db.execute(
        "UPDATE workspace_agent_runs SET state=?2,issue=?3 WHERE id=?1 AND state='approval'",
        params![id, next, issue],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

pub(crate) fn begin_answer(db: &Connection, id: &str) -> Result<()> {
    let changed = db.execute(
        "UPDATE workspace_agent_runs SET state='answering' WHERE id=?1 AND state='receipt'",
        [id],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

/// A local checkpoint before dispatch; it cannot establish remote receipt.
pub(crate) fn record_source(
    db: &Connection,
    id: &str,
    number: i32,
    source: &ChatSource,
) -> Result<()> {
    let changed = db.execute(
        "INSERT INTO workspace_agent_sources(run_id,number,item_id,title,revision,start_at,excerpt)
         SELECT id,?3,?4,?5,?6,?7,?8 FROM workspace_agent_runs
         WHERE id=?1 AND workspace_id=?2 AND state='answering'
           AND NOT EXISTS (SELECT 1 FROM workspace_agent_renames WHERE run_id=?1 AND state='pending')",
        params![
            id,
            source.workspace_id,
            number,
            source.item_id,
            source.title,
            source.revision,
            source.offset,
            source.excerpt
        ],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

pub(crate) fn finish(
    db: &Connection,
    id: &str,
    state: AgentState,
    answer: Option<&str>,
    issue: Option<&str>,
) -> Result<()> {
    let state = match state {
        AgentState::Finished => "finished",
        AgentState::Failed => "failed",
        AgentState::Cancelled => "cancelled",
        AgentState::Stale => "stale",
        _ => anyhow::bail!("invalid workspace agent transition"),
    };
    let changed = db.execute(
        "UPDATE workspace_agent_runs SET state=?2,answer=?3,issue=?4
         WHERE id=?1 AND state='answering'
           AND NOT EXISTS (SELECT 1 FROM workspace_agent_renames WHERE run_id=?1 AND state='pending')",
        params![id, state, answer, issue],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

pub(crate) fn finish_brief(db: &Connection, id: &str, items: &[WorkspaceBriefItem]) -> Result<()> {
    let changed = db.execute(
        "UPDATE workspace_agent_runs SET state='finished',brief_json=?2
         WHERE id=?1 AND state='answering' AND output_mode='brief' AND task_id IS NULL",
        params![id, serde_json::to_string(items)?],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

pub(crate) fn suggest_search(db: &Connection, id: &str, query: &str) -> Result<()> {
    let changed = db.execute(
        "UPDATE workspace_agent_runs SET state='failed',issue='agent_more_sources',suggested_query=?2
         WHERE id=?1 AND state='answering' AND task_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM workspace_agent_renames WHERE run_id=?1 AND state='pending')
           AND EXISTS (SELECT 1 FROM workspace_agent_sources WHERE run_id=?1)",
        params![id, query],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

#[cfg(test)]
mod tests {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    use std::process::Command;
    #[cfg(not(target_os = "ios"))]
    use std::{env, path::Path};

    use super::*;
    #[cfg(not(target_os = "ios"))]
    use crate::api::{
        agent_workspace::{workspace_agent_run, workspace_agent_runs},
        chat::open_chat,
        library::{current_library_workspace, read_library_item, search_library},
    };
    use crate::chat_store::ChatStore;

    #[test]
    fn only_interrupted_approval_points_to_its_exact_recorded_source() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("interrupted-note.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let cv = db.current_conversation()?;
        let document = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "Tide",
            "Tide 16:20",
        )?;
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: document.id,
            title: document.title,
            revision: document.revision,
            offset: 5,
            excerpt: "16:20".into(),
        };
        let connection = GatewayConnection {
            base_url: "https://fixture.invalid/v1".into(),
            model_id: "workbuddy/fixture".into(),
        };
        let declined = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "Save the tide earlier?".into(),
            RunLabel::default(),
        )?;
        record_source(db.sql(), &declined.id, 1, &source)?;
        propose(db.sql(), &declined.id, &source, "Declined dock time", None)?;
        let declined_note = read(db.sql(), &ws, &declined.id)?
            .note
            .context("expected a proposed note")?;
        let tx = db.sql().transaction()?;
        assert_eq!(
            tasks::cancel(&tx, &ws, &declined_note.id)?.state,
            NoteState::Cancelled
        );
        close_approval(&tx, &declined.id, AgentState::ReceiptReady, None)?;
        tx.commit()?;
        begin_answer(db.sql(), &declined.id)?;
        let expired = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "Save the tide before expiry?".into(),
            RunLabel::default(),
        )?;
        record_source(db.sql(), &expired.id, 1, &source)?;
        propose(db.sql(), &expired.id, &source, "Expired dock time", None)?;
        let expired_note = read(db.sql(), &ws, &expired.id)?
            .note
            .context("expected a proposed note")?;
        db.sql().execute(
            "UPDATE note_tasks SET deadline=unixepoch() WHERE id=?1",
            [&expired_note.id],
        )?;
        let run = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "Save tide?".into(),
            RunLabel::default(),
        )?;
        for (number, candidate) in [
            (
                1,
                ChatSource {
                    item_id: "another-document".into(),
                    ..source.clone()
                },
            ),
            (
                2,
                ChatSource {
                    revision: source.revision + 1,
                    ..source.clone()
                },
            ),
            (
                3,
                ChatSource {
                    offset: source.offset + 1,
                    ..source.clone()
                },
            ),
            (4, source.clone()),
        ] {
            record_source(db.sql(), &run.id, number, &candidate)?;
        }
        propose(db.sql(), &run.id, &source, "Dock time", None)?;
        assert_eq!(read(db.sql(), &ws, &run.id)?.note_source_number, None);
        drop(db);

        let mut db = ChatStore::open(&path)?;
        let declined = read(db.sql(), &ws, &declined.id)?;
        assert_eq!(declined.state, AgentState::Interrupted);
        assert_eq!(declined.issue, None);
        assert_eq!(declined.note_source_number, None);
        assert!(!declined.can_continue);
        let note = declined.note.context("expected the declined note")?;
        assert_eq!(note.id, declined_note.id);
        assert_eq!(note.state, NoteState::Cancelled);
        assert_eq!(note.result_id, None);

        let expired = read(db.sql(), &ws, &expired.id)?;
        assert_eq!(expired.state, AgentState::Stale);
        assert_eq!(expired.issue.as_deref(), Some("agent_stale"));
        assert_eq!(expired.note_source_number, None);
        assert!(!expired.can_continue);
        let note = expired.note.context("expected the expired note")?;
        assert_eq!(note.id, expired_note.id);
        assert_eq!(note.state, NoteState::Expired);
        assert_eq!(note.result_id, None);

        let recovered = read(db.sql(), &ws, &run.id)?;
        assert_eq!(recovered.state, AgentState::Interrupted);
        assert_eq!(recovered.issue.as_deref(), Some(APPROVAL_INTERRUPTED));
        assert!(!recovered.can_continue);
        let note = recovered.note.unwrap();
        assert_eq!(note.state, NoteState::Cancelled);
        assert_eq!(
            (note.title.as_str(), note.excerpt.as_str()),
            ("Dock time", "16:20")
        );
        assert_eq!(recovered.note_source_number, Some(4));
        assert_eq!(recovered.sources[3].source, source);
        assert_eq!(
            tasks::permit(db.sql(), &ws, &note.id)?.state,
            NoteState::Cancelled
        );
        let existing: i32 = db.sql().query_row(
            "SELECT count(*) FROM library_items WHERE workspace_id=?1 AND kind='note'",
            [&ws],
            |row| row.get(0),
        )?;
        assert_eq!(existing, 0);
        db.sql().execute(
            "UPDATE workspace_agent_sources SET excerpt='other' WHERE run_id=?1 AND number=4",
            [&run.id],
        )?;
        assert_eq!(read(db.sql(), &ws, &run.id)?.note_source_number, None);
        let other = library_store::create_workspace(db.sql(), "Other")?;
        assert!(read(db.sql(), &other.id, &run.id).is_err());
        Ok(())
    }

    #[test]
    fn v19_upgrade_preserves_history_and_search_suggestion_requires_a_read() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("v19.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = library_store::current_scope(db.sql())?.id;
        let cv = db.current_conversation()?;
        let route = GatewayConnection {
            base_url: "https://fixture.invalid/v1".into(),
            model_id: "workbuddy/fixture".into(),
        };
        let old = start(
            db.sql(),
            &ws,
            &cv,
            &route,
            "Tide?".into(),
            RunLabel::default(),
        )?;
        finish(
            db.sql(),
            &old.id,
            AgentState::Finished,
            Some("At noon."),
            None,
        )?;
        db.downgrade_v19_fixture()?;
        db.sql().pragma_update(None, "user_version", 19)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        let version: i32 = db
            .sql()
            .pragma_query_value(None, "user_version", |r| r.get(0))?;
        assert_eq!(version, crate::chat_store::SCHEMA_VERSION);
        let old = read(db.sql(), &ws, &old.id)?;
        assert_eq!(old.answer.as_deref(), Some("At noon."));
        assert_eq!(old.mode, WorkspaceAgentMode::Answer);
        assert!(old.brief.is_none());
        assert!(old.suggested_query.is_none());
        let run = start(
            db.sql(),
            &ws,
            &cv,
            &route,
            "Tide details?".into(),
            RunLabel::default(),
        )?;
        assert!(suggest_search(db.sql(), &run.id, "tide").is_err());
        assert_eq!(read(db.sql(), &ws, &run.id)?, run);
        Ok(())
    }

    #[test]
    fn v20_upgrade_preserves_answers_and_reopen_preserves_briefs_without_resuming() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("brief-v20.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let cv = db.current_conversation()?;
        let route = GatewayConnection {
            base_url: "https://fixture.invalid/v1".into(),
            model_id: "workbuddy/fixture".into(),
        };
        db.save_draft(&cv, "unsent draft")?;
        let old = start(
            db.sql(),
            &ws,
            &cv,
            &route,
            "Tide?".into(),
            RunLabel::default(),
        )?;
        finish(
            db.sql(),
            &old.id,
            AgentState::Finished,
            Some("At noon."),
            None,
        )?;
        db.downgrade_v20_fixture()?;
        db.sql().pragma_update(None, "user_version", 20)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(db.draft(&cv)?, "unsent draft");
        let old = read(db.sql(), &ws, &old.id)?;
        assert_eq!(old.mode, WorkspaceAgentMode::Answer);
        assert_eq!(old.answer.as_deref(), Some("At noon."));
        let label = || RunLabel {
            mode: WorkspaceAgentMode::Brief,
            ..RunLabel::default()
        };
        let brief = start(db.sql(), &ws, &cv, &route, "Summarize".into(), label())?;
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: "fixture".into(),
            title: "Tide notice".into(),
            revision: 1,
            offset: 0,
            excerpt: "At noon".into(),
        };
        record_source(db.sql(), &brief.id, 1, &source)?;
        let items = [WorkspaceBriefItem {
            text: "Tide is at noon.".into(),
            sources: vec![1],
        }];
        finish_brief(db.sql(), &brief.id, &items)?;
        let pending = start(db.sql(), &ws, &cv, &route, "Another brief".into(), label())?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        let brief = read(db.sql(), &ws, &brief.id)?;
        assert_eq!(brief.state, AgentState::Finished);
        assert_eq!(brief.brief.as_deref(), Some(items.as_slice()));
        assert_eq!(brief.sources, [AgentWorkspaceSource { number: 1, source }]);
        assert!(!brief.can_continue && brief.note.is_none() && brief.saved_answer_id.is_none());
        let pending = read(db.sql(), &ws, &pending.id)?;
        assert_eq!(pending.state, AgentState::Interrupted);
        assert!(pending.brief.is_none() && !pending.can_continue);
        assert!(finish_brief(db.sql(), &pending.id, &items).is_err());
        Ok(())
    }

    #[test]
    fn save_final_answer_is_atomic_scoped_and_survives_a_v18_upgrade() -> Result<()> {
        const ANSWER: &str = "Low tide: 16:20 [2].";
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("answer-v18.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let conversation = db.current_conversation()?;
        let connection = GatewayConnection {
            base_url: "https://fixture.invalid/v1".into(),
            model_id: "workbuddy/fixture".into(),
        };
        let origin = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "潮汐资料",
            "Tide 16:20",
        )?;
        let unrelated = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Note,
            "潮汐结论",
            "Keep this note",
        )?;
        let run = start(
            db.sql(),
            &ws,
            &conversation,
            &connection,
            "What time?".into(),
            RunLabel::default(),
        )?;
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: origin.id.clone(),
            title: origin.title.clone(),
            revision: origin.revision,
            offset: 0,
            excerpt: origin.body.clone(),
        };
        record_source(db.sql(), &run.id, 2, &source)?;
        assert_eq!(
            save_answer(db.sql(), &ws, &run.id, "潮汐结论")
                .unwrap_err()
                .to_string(),
            "agent_answer_unavailable"
        );
        finish(db.sql(), &run.id, AgentState::Finished, Some(ANSWER), None)?;
        db.downgrade_v18_fixture()?;
        db.sql().pragma_update(None, "user_version", 18)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert!(read(db.sql(), &ws, &run.id)?.saved_answer_id.is_none());
        let other = library_store::create_workspace(db.sql(), "Other")?;
        assert_eq!(
            save_answer(db.sql(), &ws, &run.id, "潮汐结论")
                .unwrap_err()
                .to_string(),
            "workspace_changed"
        );
        assert!(save_answer(db.sql(), &other.id, &run.id, "潮汐结论").is_err());
        library_store::select_workspace(db.sql(), &ws)?;
        library_store::delete(db.sql(), &ws, &origin.id, origin.revision)?;
        assert_eq!(
            save_answer(db.sql(), &ws, &run.id, " ")
                .unwrap_err()
                .to_string(),
            "invalid_text"
        );

        db.sql().execute_batch(
            "CREATE TRIGGER fixture_reject_receipt BEFORE UPDATE OF saved_answer_id ON workspace_agent_runs
             BEGIN SELECT RAISE(ABORT, 'fixture fail'); END;",
        )?;
        assert!(save_answer(db.sql(), &ws, &run.id, "潮汐结论").is_err());
        assert!(
            library_store::search(db.sql(), &ws, "Low tide", Some(LibraryKind::Note))?.is_empty()
        );
        assert!(read(db.sql(), &ws, &run.id)?.saved_answer_id.is_none());
        db.sql()
            .execute_batch("DROP TRIGGER fixture_reject_receipt;")?;

        let saved = save_answer(db.sql(), &ws, &run.id, "潮汐结论")?;
        let id = saved.saved_answer_id.context("expected note receipt")?;
        let note = library_store::read(db.sql(), &ws, &id)?;
        assert_eq!(note.title, unrelated.title);
        assert_eq!(note.kind, LibraryKind::Note);
        assert_eq!(
            note.body,
            format!("{ANSWER}\n\n查阅的来源（回答时的摘录）\n\n[2] 潮汐资料\nTide 16:20\n")
        );
        assert_eq!(
            library_store::read(db.sql(), &ws, &unrelated.id)?,
            unrelated
        );
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(
            read(db.sql(), &ws, &run.id)?.saved_answer_id.as_ref(),
            Some(&id)
        );
        assert_eq!(
            save_answer(db.sql(), &ws, &run.id, "另一个标题")?
                .saved_answer_id
                .as_ref(),
            Some(&id)
        );
        assert_eq!(
            library_store::search(db.sql(), &ws, "Low tide", Some(LibraryKind::Note))?.len(),
            1
        );
        library_store::delete(db.sql(), &ws, &id, note.revision)?;
        assert_eq!(
            save_answer(db.sql(), &ws, &run.id, "潮汐结论")?
                .saved_answer_id
                .as_ref(),
            Some(&id)
        );
        assert!(
            library_store::search(db.sql(), &ws, "Low tide", Some(LibraryKind::Note))?.is_empty()
        );
        Ok(())
    }

    #[test]
    fn brief_document_write_is_scoped_atomic_and_uses_only_cited_history() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("brief-document.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let cv = db.current_conversation()?;
        let connection = GatewayConnection {
            base_url: "https://fixture.invalid/v1".into(),
            model_id: "workbuddy/fixture".into(),
        };
        let title = "Tide brief";
        let original = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            title,
            "Tide 16:20",
        )?;
        let run = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "Summarize".into(),
            RunLabel {
                mode: WorkspaceAgentMode::Brief,
                ..RunLabel::default()
            },
        )?;
        assert!(save_brief_document(db.sql(), &ws, &run.id, title).is_err());
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: original.id.clone(),
            title: original.title.clone(),
            revision: original.revision,
            offset: 0,
            excerpt: original.body.clone(),
        };
        record_source(db.sql(), &run.id, 2, &source)?;
        record_source(
            db.sql(),
            &run.id,
            1,
            &ChatSource {
                item_id: "uncited".into(),
                title: "Uncited source".into(),
                excerpt: "Uncited private detail".into(),
                ..source
            },
        )?;
        finish_brief(
            db.sql(),
            &run.id,
            &[WorkspaceBriefItem {
                text: "Tide at 16:20.".into(),
                sources: vec![2],
            }],
        )?;
        assert!(save_answer(db.sql(), &ws, &run.id, title).is_err());
        let other = library_store::create_workspace(db.sql(), "Other workspace")?;
        assert_eq!(
            save_brief_document(db.sql(), &ws, &run.id, title)
                .unwrap_err()
                .to_string(),
            "workspace_changed"
        );
        assert!(save_brief_document(db.sql(), &other.id, &run.id, title).is_err());
        library_store::select_workspace(db.sql(), &ws)?;

        let updated = library_store::save(
            db.sql(),
            &ws,
            Some(&original.id),
            Some(original.revision),
            LibraryKind::Document,
            title,
            "Tide moved to 18:00",
        )?;
        db.sql().execute_batch(
            "CREATE TRIGGER reject_brief_receipt BEFORE UPDATE OF saved_brief_document_id ON workspace_agent_runs
             BEGIN SELECT RAISE(ABORT, 'fixture fail'); END;",
        )?;
        assert!(save_brief_document(db.sql(), &ws, &run.id, title).is_err());
        assert!(
            read(db.sql(), &ws, &run.id)?
                .saved_brief_document_id
                .is_none()
        );
        assert_eq!(
            library_store::search(db.sql(), &ws, title, Some(LibraryKind::Document))?.len(),
            1
        );
        db.sql()
            .execute_batch("DROP TRIGGER reject_brief_receipt;")?;

        let saved = save_brief_document(db.sql(), &ws, &run.id, title)?;
        assert!(!saved.can_continue && saved.note.is_none() && saved.saved_answer_id.is_none());
        let id = saved
            .saved_brief_document_id
            .context("missing brief document receipt")?;
        let document = library_store::read(db.sql(), &ws, &id)?;
        assert_ne!(id, original.id);
        assert_eq!(document.kind, LibraryKind::Document);
        assert_eq!(document.title, title);
        assert_eq!(
            document.body,
            "1. Tide at 16:20. [2]\n\n来源（简报时的历史摘录）\n\n[2] Tide brief\nTide 16:20\n"
        );
        assert_eq!(library_store::read(db.sql(), &ws, &original.id)?, updated);
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(
            read(db.sql(), &ws, &run.id)?
                .saved_brief_document_id
                .as_ref(),
            Some(&id)
        );
        assert_eq!(
            save_brief_document(db.sql(), &ws, &run.id, "Another title")?
                .saved_brief_document_id
                .as_ref(),
            Some(&id)
        );
        library_store::delete(db.sql(), &ws, &id, document.revision)?;
        assert_eq!(
            save_brief_document(db.sql(), &ws, &run.id, title)?
                .saved_brief_document_id
                .as_ref(),
            Some(&id)
        );
        assert!(library_store::read(db.sql(), &ws, &id).is_err());
        assert_eq!(
            library_store::search(db.sql(), &ws, title, Some(LibraryKind::Document))?.len(),
            1
        );
        Ok(())
    }

    #[test]
    fn v22_brief_note_survives_with_no_second_save_option() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("brief-note-v22.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let cv = db.current_conversation()?;
        let run = start(
            db.sql(),
            &ws,
            &cv,
            &GatewayConnection {
                base_url: "https://fixture.invalid/v1".into(),
                model_id: "workbuddy/fixture".into(),
            },
            "Summarize".into(),
            RunLabel {
                mode: WorkspaceAgentMode::Brief,
                ..RunLabel::default()
            },
        )?;
        let note = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Note,
            "Existing result",
            "1. Tide at 16:20. [1]",
        )?;
        finish_brief(
            db.sql(),
            &run.id,
            &[WorkspaceBriefItem {
                text: "Tide at 16:20.".into(),
                sources: vec![1],
            }],
        )?;
        db.sql().execute(
            "UPDATE workspace_agent_runs SET saved_answer_id=?1 WHERE id=?2",
            params![note.id, run.id],
        )?;
        db.downgrade_v22_fixture()?;
        db.sql().pragma_update(None, "user_version", 22)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        let reopened = read(db.sql(), &ws, &run.id)?;
        assert_eq!(reopened.saved_answer_id.as_ref(), Some(&note.id));
        assert_eq!(reopened.saved_brief_document_id, None);
        assert_eq!(library_store::read(db.sql(), &ws, &note.id)?, note);
        assert!(save_brief_document(db.sql(), &ws, &run.id, "Duplicate result").is_err());
        assert!(library_store::search(db.sql(), &ws, "", Some(LibraryKind::Document))?.is_empty());
        Ok(())
    }

    #[test]
    fn v16_upgrade_preserves_run_history_and_skill_names_are_snapshots() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("workspace-v16.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = library_store::current_scope(db.sql())?.id;
        let cv = db.current_conversation()?;
        let connection = GatewayConnection {
            base_url: "https://fixture.invalid/v1".into(),
            model_id: "fixture/model".into(),
        };
        let original = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "Old question".into(),
            RunLabel {
                assistant: Some("Old assistant"),
                ..RunLabel::default()
            },
        )?;
        finish(
            db.sql(),
            &original.id,
            AgentState::Finished,
            Some("Old answer"),
            None,
        )?;
        db.downgrade_v16_fixture()?;
        db.sql().pragma_update(None, "user_version", 16)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        let old = read(db.sql(), &ws, &original.id)?;
        assert_eq!(old.state, AgentState::Finished);
        assert_eq!(old.answer.as_deref(), Some("Old answer"));
        assert_eq!(old.assistant_name, original.assistant_name);
        assert_eq!(old.skill_name, None);
        assert!(crate::workspace_skills::list(db.sql(), &ws)?.is_empty());
        let skill = crate::workspace_skills::save(db.sql(), &ws, None, "Format", "Use bullets")?;
        let new = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "New question".into(),
            RunLabel {
                skill: Some(&skill.name),
                ..RunLabel::default()
            },
        )?;
        crate::workspace_skills::delete(db.sql(), &ws, &skill)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(
            read(db.sql(), &ws, &new.id)?.skill_name.as_deref(),
            Some("Format")
        );
        Ok(())
    }

    #[test]
    fn upgrade_preserves_existing_draft_and_reopen_records_interruption() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("workspace.sqlite");
        let mut db = ChatStore::open(&path)?;
        let scope = library_store::current_scope(db.sql())?;
        let cv = db.current_conversation()?;
        db.save_draft(&cv, "draft before upgrade")?;
        db.downgrade_v10_fixture()?;
        db.sql().pragma_update(None, "user_version", 9)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(db.draft(&cv)?, "draft before upgrade");
        let item = library_store::save(
            db.sql(),
            &scope.id,
            None,
            None,
            LibraryKind::Document,
            "Tide",
            "Tide 12:40",
        )?;
        let source = ChatSource {
            workspace_id: scope.id.clone(),
            item_id: item.id,
            title: item.title,
            revision: item.revision,
            offset: 0,
            excerpt: item.body,
        };
        let run = start(
            db.sql(),
            &scope.id,
            &cv,
            &GatewayConnection {
                base_url: "http://127.0.0.1:1/v1".into(),
                model_id: "workbuddy/fixture".into(),
            },
            "What time?".into(),
            RunLabel {
                assistant: Some("潮汐助理"),
                ..RunLabel::default()
            },
        )?;
        record_source(db.sql(), &run.id, 2, &source)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        let restored = read(db.sql(), &scope.id, &run.id)?;
        assert_eq!(restored.state, AgentState::Interrupted);
        assert_eq!(restored.assistant_name.as_deref(), Some("潮汐助理"));
        assert_eq!(
            restored.sources,
            [AgentWorkspaceSource { number: 2, source }]
        );
        assert!(restored.answer.is_none());
        assert!(
            finish(
                db.sql(),
                &run.id,
                AgentState::Finished,
                Some("late answer"),
                None
            )
            .is_err()
        );
        Ok(())
    }

    // Android: build the release `mobile-api` lib test for aarch64-linux-android.
    // In an isolated QA directory, point ISLEMIND_TEST_WORKSPACE_DISPATCH_DB
    // to a new absolute path. Run this exact test with --ignored --exact in
    // two separate processes, each setting ISLEMIND_TEST_WORKSPACE_DISPATCH_PHASE:
    // first `dispatch` (exit 42), then `recover` on the same DB (exit 0).
    #[test]
    #[cfg(not(target_os = "ios"))]
    #[cfg_attr(target_os = "android", ignore = "requires two separate test processes")]
    fn v10_history_survives_and_a_committed_note_is_only_reconciled() -> Result<()> {
        const DB: &str = "ISLEMIND_TEST_WORKSPACE_DISPATCH_DB";
        const PHASE: &str = "ISLEMIND_TEST_WORKSPACE_DISPATCH_PHASE";
        const COMMITTED: i32 = 42;
        if let Some(path) = env::var_os(DB) {
            let path = Path::new(&path);
            ensure!(path.is_absolute(), "test database path must be absolute");
            return match env::var(PHASE)?.as_str() {
                "dispatch" => dispatch_before_receipt(path, COMMITTED),
                "recover" => read_after_dispatch(path.to_str().context("test path is UTF-8")?),
                _ => anyhow::bail!("unexpected subprocess phase"),
            };
        }

        #[cfg(target_os = "android")]
        anyhow::bail!("set {DB} and {PHASE} to run one test phase");

        #[cfg(not(target_os = "android"))]
        {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("upgrade.sqlite");
            let exe = env::current_exe()?;
            for (phase, code) in [("dispatch", COMMITTED), ("recover", 0)] {
                let output = Command::new(&exe)
                    .args([
                        "--exact",
                        "workspace_agent_store::tests::v10_history_survives_and_a_committed_note_is_only_reconciled",
                    ])
                    .env(DB, &path)
                    .env(PHASE, phase)
                    .output()?;
                assert_eq!(
                    output.status.code(),
                    Some(code),
                    "{phase}: {}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr),
                );
            }
            Ok(())
        }
    }

    #[cfg(not(target_os = "ios"))]
    fn dispatch_before_receipt(path: &Path, committed: i32) -> Result<()> {
        // Never run the migration fixture against an existing database.
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .context("test database must not exist before dispatch")?;
        let mut db = ChatStore::open(path)?;
        let ws = library_store::current_scope(db.sql())?.id;
        let cv = db.current_conversation()?;
        let item = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "Tide",
            "Tide 16:20",
        )?;
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: item.id,
            title: item.title,
            revision: item.revision,
            offset: 0,
            excerpt: item.body,
        };
        let connection = GatewayConnection {
            base_url: "http://127.0.0.1:1/v1".into(),
            model_id: "workbuddy-ai/fixture".into(),
        };
        db.downgrade_v13_fixture()?;
        let old_history = {
            let tx = db.sql().transaction()?;
            tx.execute_batch(
                "DROP TABLE workspace_assistants; DROP TABLE archived_routes;
                 DROP TABLE workspace_agent_sources; DROP TABLE workspace_agent_runs;",
            )?;
            migrate(&tx)?;
            tx.pragma_update(None, "user_version", 10)?;
            let old: String = tx.query_row(
                "INSERT INTO workspace_agent_runs(workspace_id,conversation_id,base_url,model,question)
                 VALUES(?1,?2,?3,?4,'When?') RETURNING id",
                params![ws, cv, connection.base_url, connection.model_id], |r| r.get(0),
            )?;
            // Seed the old schema directly; the current queries require the v28 approval table.
            tx.execute(
                "INSERT INTO workspace_agent_sources(run_id,number,item_id,title,revision,start_at,excerpt)
                 VALUES(?1,1,?2,?3,?4,?5,?6)",
                params![old, source.item_id, source.title, source.revision, source.offset, source.excerpt],
            )?;
            tx.execute(
                "UPDATE workspace_agent_runs SET state='finished',answer='16:20 [1]' WHERE id=?1",
                [&old],
            )?;
            tx.commit()?;
            old
        };
        drop(db);

        let mut db = ChatStore::open(path)?;
        let restored = read(db.sql(), &ws, &old_history)?;
        assert_eq!(restored.answer.as_deref(), Some("16:20 [1]"));
        assert!(restored.assistant_name.is_none());
        assert_eq!(restored.sources[0].source, source);
        let run = start(
            db.sql(),
            &ws,
            &cv,
            &connection,
            "Save the time?".into(),
            RunLabel::default(),
        )?;
        propose(db.sql(), &run.id, &source, "Dock time", None)?;
        let task = read(db.sql(), &ws, &run.id)?.note.unwrap();
        assert_eq!(
            tasks::dispatch(db.sql(), &ws, &task.id)?.state,
            NoteState::Unverified
        );
        // Skip SQLite's normal connection-drop path, before recording the receipt.
        std::process::exit(committed);
    }

    #[cfg(not(target_os = "ios"))]
    fn read_after_dispatch(path: &str) -> Result<()> {
        let dispatched_note: String = {
            let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            db.query_row(
                "SELECT item.id FROM workspace_agent_runs AS run
                 JOIN note_tasks AS task ON task.id=run.task_id
                 JOIN library_items AS item ON item.workspace_id=run.workspace_id
                                            AND item.origin_task=task.id
                 WHERE run.question='Save the time?' AND run.state='approval'
                   AND task.state='unverified' AND task.result_id IS NULL",
                [],
                |row| row.get(0),
            )?
        };
        open_chat(path.into())?;
        let ws = current_library_workspace()?.id;
        let runs = workspace_agent_runs(ws.clone())?;
        let run = runs
            .iter()
            .find(|run| run.question == "Save the time?")
            .context("workspace note run was lost")?;
        assert_eq!(run.state, AgentState::ReceiptReady);
        let recovered = workspace_agent_run(ws.clone(), run.id.clone())?;
        assert_eq!(recovered.state, AgentState::ReceiptReady);
        assert!(!recovered.can_continue);
        let note = recovered.note.as_ref().unwrap();
        assert_eq!(note.state, NoteState::Completed);
        assert_eq!(note.result_id.as_deref(), Some(dispatched_note.as_str()));
        assert_eq!(recovered, workspace_agent_run(ws.clone(), run.id.clone())?);
        let notes = search_library(ws.clone(), String::new(), Some(LibraryKind::Note))?;
        assert_eq!(notes.len(), 1);
        assert_eq!(note.result_id.as_deref(), Some(notes[0].id.as_str()));
        let saved = read_library_item(ws, notes[0].id.clone())?;
        assert_eq!(
            (saved.title.as_str(), saved.body.as_str()),
            ("Dock time", "Tide 16:20")
        );
        Ok(())
    }
}
