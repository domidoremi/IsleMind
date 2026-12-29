use anyhow::{Result, ensure};
use rusqlite::{Connection, Transaction, params};

use crate::{
    api::agent_workspace::{
        WorkspaceAgentStep, WorkspaceAgentStepKind as Kind, WorkspaceAgentStepState as State,
    },
    library_store::require_scope,
};

pub(crate) fn migrate(tx: &Transaction<'_>, from_v25: bool) -> Result<()> {
    if from_v25 {
        tx.execute_batch(DROP_TRIGGERS)?;
        tx.execute_batch("ALTER TABLE workspace_agent_steps RENAME TO workspace_agent_steps_v25;")?;
    }
    tx.execute_batch(include_str!("steps.sql"))?;
    if from_v25 {
        tx.execute_batch(
            "INSERT INTO workspace_agent_steps(run_id,sequence,kind,state,source_number)
             SELECT run_id,sequence,kind,state,source_number FROM workspace_agent_steps_v25;
             DROP TABLE workspace_agent_steps_v25;",
        )?;
    }
    Ok(())
}

const DROP_TRIGGERS: &str = "DROP TRIGGER workspace_agent_step_start;
         DROP TRIGGER workspace_agent_step_source;
         DROP TRIGGER workspace_agent_step_transition;
         DROP TRIGGER workspace_agent_step_note_verified;";

#[cfg(test)]
pub(crate) fn remove_schema_fixture(db: &Connection) -> Result<()> {
    db.execute_batch(DROP_TRIGGERS)?;
    db.execute_batch("DROP TABLE workspace_agent_steps;")?;
    Ok(())
}

fn state(key: &str) -> rusqlite::Result<State> {
    match key {
        "pending" => Ok(State::Pending),
        "running" => Ok(State::Running),
        "completed" => Ok(State::Completed),
        "rejected" => Ok(State::Rejected),
        "cancelled" => Ok(State::Cancelled),
        "failed" => Ok(State::Failed),
        "stale" => Ok(State::Stale),
        "interrupted" => Ok(State::Interrupted),
        "unverified" => Ok(State::Unverified),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

pub(super) fn approval_state(db: &Connection, id: &str, index: i32) -> Result<Option<State>> {
    use rusqlite::OptionalExtension;
    Ok(db
        .query_row(
            "SELECT state FROM workspace_agent_steps WHERE run_id=?1 AND kind='note_approval'
         ORDER BY sequence LIMIT 1 OFFSET ?2",
            params![id, index],
            |row| state(row.get_ref(0)?.as_str()?),
        )
        .optional()?)
}

pub(crate) fn list(db: &Connection, ws: &str, id: &str) -> Result<Vec<WorkspaceAgentStep>> {
    require_scope(db, ws)?;
    ensure!(
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM workspace_agent_runs WHERE workspace_id=?1 AND id=?2)",
            params![ws, id],
            |row| row.get::<_, bool>(0),
        )?,
        "agent_task"
    );
    Ok(db.prepare(
        "SELECT sequence,kind,state,source_number FROM workspace_agent_steps WHERE run_id=?1 ORDER BY sequence",
    )?.query_map([id], |row| {
        Ok(WorkspaceAgentStep {
            sequence: row.get(0)?,
            kind: match row.get_ref(1)?.as_str()? {
                "review" => Kind::Review,
                "model_request" => Kind::ModelRequest,
                "source_read" => Kind::SourceRead,
                "note_approval" => Kind::NoteApproval,
                "note_write" => Kind::NoteWrite,
                "continuation" => Kind::Continuation,
                "result" => Kind::Result,
                _ => return Err(rusqlite::Error::InvalidQuery),
            },
            state: state(row.get_ref(2)?.as_str()?)?,
            source_number: row.get(3)?,
        })
    })?.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn request_started(db: &Connection, run: &str) -> Result<i32> {
    let sequence = db.query_row(
        "INSERT INTO workspace_agent_steps(run_id,sequence,kind,state)
         SELECT r.id,(SELECT max(sequence)+1 FROM workspace_agent_steps WHERE run_id=r.id),'model_request','running'
         FROM workspace_agent_runs r WHERE r.id=?1 AND r.state='answering'
         RETURNING sequence",
        [run],
        |row| row.get(0),
    )?;
    Ok(sequence)
}

pub(crate) fn request_resolved(
    db: &Connection,
    run: &str,
    sequence: i32,
    received: bool,
) -> Result<()> {
    let changed = db.execute(
        "UPDATE workspace_agent_steps SET state=?3
         WHERE run_id=?1 AND sequence=?2 AND kind='model_request' AND state='running'",
        params![run, sequence, if received { "completed" } else { "failed" }],
    )?;
    ensure!(changed == 1, "agent_stale");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::{agent::AgentState, gateway::GatewayConnection},
        chat_store::ChatStore,
        workspace_agent_store as runs,
    };

    fn start(db: &mut ChatStore, ws: &str) -> Result<String> {
        let cv = db.current_conversation()?;
        Ok(runs::start(
            db.sql(),
            ws,
            &cv,
            &GatewayConnection {
                base_url: "https://fixture.invalid/v1".into(),
                model_id: "workbuddy/fixture".into(),
            },
            "When is low tide?".into(),
            runs::RunLabel::default(),
        )?
        .id)
    }

    #[test]
    fn process_loss_keeps_completed_request_and_interrupts_unanswered_attempt() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("interrupted.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let id = start(&mut db, &ws)?;
        let sequence = request_started(db.sql(), &id)?;
        request_resolved(db.sql(), &id, sequence, true)?;
        let pending = request_started(db.sql(), &id)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(
            runs::read(db.sql(), &ws, &id)?.state,
            AgentState::Interrupted
        );
        assert_eq!(
            list(db.sql(), &ws, &id)?
                .into_iter()
                .map(|s| (s.kind, s.state))
                .collect::<Vec<_>>(),
            [
                (Kind::Review, State::Completed),
                (Kind::ModelRequest, State::Completed),
                (Kind::ModelRequest, State::Interrupted),
                (Kind::Result, State::Interrupted),
            ]
        );
        assert!(request_resolved(db.sql(), &id, pending, true).is_err());
        Ok(())
    }

    #[test]
    fn v24_upgrade_keeps_old_history_without_inventing_steps() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("v24.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let finished = start(&mut db, &ws)?;
        runs::finish(
            db.sql(),
            &finished,
            AgentState::Finished,
            Some("16:20 [1]"),
            None,
        )?;
        let running = start(&mut db, &ws)?;
        runs::remove_document_rename_schema_fixture(db.sql())?;
        runs::remove_two_note_schema_fixture(db.sql())?;
        crate::model_library::remove_alias_schema_fixture(db.sql())?;
        db.sql().pragma_update(None, "user_version", 24)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(
            runs::read(db.sql(), &ws, &finished)?.answer.as_deref(),
            Some("16:20 [1]")
        );
        assert_eq!(
            runs::read(db.sql(), &ws, &running)?.state,
            AgentState::Interrupted
        );
        assert!(list(db.sql(), &ws, &finished)?.is_empty());
        assert!(list(db.sql(), &ws, &running)?.is_empty());
        let fresh = start(&mut db, &ws)?;
        assert_eq!(list(db.sql(), &ws, &fresh)?.len(), 1);
        Ok(())
    }

    #[test]
    fn v25_upgrade_preserves_receipt_and_existing_step_order() -> Result<()> {
        use crate::{
            api::library::{ChatSource, LibraryKind, NoteState},
            library_store,
        };

        let dir = tempfile::tempdir()?;
        let path = dir.path().join("v25.sqlite");
        let mut db = ChatStore::open(&path)?;
        let ws = db.current_workspace()?;
        let id = start(&mut db, &ws)?;
        let source = library_store::save(
            db.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "Tide",
            "16:20",
        )?;
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: source.id,
            title: source.title,
            revision: source.revision,
            offset: 0,
            excerpt: source.body,
        };
        runs::record_source(db.sql(), &id, 1, &source)?;
        runs::propose(db.sql(), &id, &source, "Saved v25 draft", None)?;
        let task = runs::read(db.sql(), &ws, &id)?.note.unwrap();
        let tx = db.sql().transaction()?;
        let receipt = library_store::tasks::permit_in(&tx, &ws, &task.id)?;
        assert_eq!(receipt.state, NoteState::Completed);
        runs::close_approval(&tx, &id, AgentState::ReceiptReady, None)?;
        tx.commit()?;
        let ledger = list(db.sql(), &ws, &id)?;
        assert_eq!(ledger.len(), 4);
        let conn = db.sql();
        conn.execute_batch(DROP_TRIGGERS)?;
        conn.execute_batch(
            "DROP INDEX workspace_agent_first_task;
             ALTER TABLE workspace_agent_runs DROP COLUMN first_task_id;
             ALTER TABLE workspace_agent_steps RENAME TO steps_fixture;",
        )?;
        // Only the 16-step table bound matters to the v26 migration. It replaces all triggers.
        conn.execute_batch(
            &include_str!("steps.sql")
                .replace("sequence BETWEEN 1 AND 19", "sequence BETWEEN 1 AND 16"),
        )?;
        conn.execute_batch(
            "INSERT INTO workspace_agent_steps SELECT * FROM steps_fixture;
             DROP TABLE steps_fixture;",
        )?;
        runs::remove_document_rename_schema_fixture(conn)?;
        crate::model_library::remove_alias_schema_fixture(conn)?;
        conn.pragma_update(None, "user_version", 25)?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        assert_eq!(list(db.sql(), &ws, &id)?, ledger);
        let run = runs::read(db.sql(), &ws, &id)?;
        assert!(!run.can_continue);
        assert_eq!(run.note_approvals.len(), 1);
        assert_eq!(run.note_approvals[0].source_number, Some(1));
        assert_eq!(run.note_approvals[0].state, State::Completed);
        assert_eq!(run.note_approvals[0].note, receipt);
        Ok(())
    }
}
