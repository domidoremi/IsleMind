//! A single title-only proposal, bound to the document the run already read.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use super::{APPROVAL_INTERRUPTED, finish};
use crate::{
    api::{
        agent::AgentState,
        agent_workspace::{WorkspaceAgentStepState, WorkspaceDocumentRename},
    },
    library_store::{self, require_scope},
};

pub(super) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE workspace_agent_renames (
           run_id TEXT PRIMARY KEY NOT NULL,
           source_number INTEGER NOT NULL,
           previous_title TEXT NOT NULL,
           proposed_title TEXT NOT NULL CHECK(length(proposed_title) BETWEEN 1 AND 180),
           deadline INTEGER NOT NULL,
           state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
             ('pending','completed','rejected','cancelled','stale','interrupted')),
           committed_revision INTEGER CHECK(committed_revision BETWEEN 2 AND 2147483647),
           CHECK((state='completed')=(committed_revision IS NOT NULL)),
           CHECK(previous_title<>proposed_title),
           FOREIGN KEY(run_id,source_number) REFERENCES workspace_agent_sources(run_id,number) ON DELETE CASCADE
         ) STRICT, WITHOUT ROWID;",
    )?;
    Ok(())
}

pub(super) fn recover(tx: &Transaction<'_>) -> Result<()> {
    tx.execute(
        "UPDATE workspace_agent_runs SET
           state=CASE WHEN rename.deadline<=unixepoch() THEN 'stale' ELSE 'interrupted' END,
           issue=CASE WHEN rename.deadline<=unixepoch() THEN 'agent_stale' ELSE ?1 END
         FROM workspace_agent_renames AS rename
         WHERE workspace_agent_runs.id=rename.run_id AND workspace_agent_runs.state='answering'
           AND rename.state='pending'",
        [APPROVAL_INTERRUPTED],
    )?;
    tx.execute(
        "UPDATE workspace_agent_renames SET state=CASE
           WHEN (SELECT state FROM workspace_agent_runs WHERE id=run_id)='stale' THEN 'stale'
           ELSE 'interrupted' END WHERE state='pending'",
        [],
    )?;
    Ok(())
}

pub(super) fn read(db: &Connection, run: &str) -> Result<Option<WorkspaceDocumentRename>> {
    Ok(db
        .query_row(
            "SELECT source_number,previous_title,proposed_title,state,committed_revision
         FROM workspace_agent_renames WHERE run_id=?1",
            [run],
            |r| {
                use WorkspaceAgentStepState as State;
                let state = match r.get_ref(3)?.as_str()? {
                    "pending" => State::Pending,
                    "completed" => State::Completed,
                    "rejected" => State::Rejected,
                    "cancelled" => State::Cancelled,
                    "stale" => State::Stale,
                    "interrupted" => State::Interrupted,
                    _ => return Err(rusqlite::Error::InvalidQuery),
                };
                Ok(WorkspaceDocumentRename {
                    source_number: r.get(0)?,
                    previous_title: r.get(1)?,
                    proposed_title: r.get(2)?,
                    state,
                    committed_revision: r.get(4)?,
                })
            },
        )
        .optional()?)
}

pub(crate) fn propose(
    db: &mut Connection,
    ws: &str,
    run: &str,
    source_number: i32,
    title: &str,
) -> Result<()> {
    let title = title.trim();
    ensure!(library_store::valid_title(title), "invalid_title");
    let tx = db.transaction()?;
    require_scope(&tx, ws)?;
    ensure!(
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM workspace_agent_runs AS run
         WHERE run.id=?1 AND run.workspace_id=?2 AND run.state='answering'
           AND run.output_mode='answer' AND run.task_id IS NULL
           AND NOT EXISTS(SELECT 1 FROM workspace_agent_renames WHERE run_id=run.id))",
            params![run, ws],
            |r| r.get::<_, bool>(0),
        )?,
        "agent_stale"
    );
    let previous_title: String = tx
        .query_row(
            "SELECT source.title FROM workspace_agent_sources AS source
         JOIN library_items AS document ON document.id=source.item_id
           AND document.workspace_id=?2 AND document.revision=source.revision
           AND document.title=source.title AND document.kind='document'
         WHERE source.run_id=?1 AND source.number=?3",
            params![run, ws, source_number],
            |r| r.get(0),
        )
        .optional()?
        .context("source_changed")?;
    ensure!(title != previous_title, "invalid_title");
    tx.execute(
        "INSERT INTO workspace_agent_renames(run_id,source_number,previous_title,proposed_title,deadline)
         VALUES(?1,?2,?3,?4,unixepoch()+600)",
        params![run, source_number, previous_title, title],
    )?;
    tx.commit()?;
    Ok(())
}

struct Pending {
    source_id: String,
    source_revision: i32,
    previous_title: String,
    proposed_title: String,
    expired: bool,
}

fn pending(tx: &Transaction<'_>, ws: &str, run: &str) -> Result<Pending> {
    require_scope(tx, ws)?;
    tx.query_row(
        "SELECT source.item_id,source.revision,rename.previous_title,rename.proposed_title,
                rename.deadline<=unixepoch()
         FROM workspace_agent_renames AS rename
         JOIN workspace_agent_runs AS run ON run.id=rename.run_id
         JOIN workspace_agent_sources AS source ON source.run_id=run.id
           AND source.number=rename.source_number AND source.title=rename.previous_title
         WHERE run.id=?1 AND run.workspace_id=?2 AND run.state='answering' AND rename.state='pending'",
        params![run, ws],
        |r: &Row<'_>| Ok(Pending {
            source_id: r.get(0)?,
            source_revision: r.get(1)?,
            previous_title: r.get(2)?,
            proposed_title: r.get(3)?,
            expired: r.get(4)?,
        }),
    ).optional()?.context("agent_stale")
}

fn resolve(
    tx: &Transaction<'_>,
    run: &str,
    next: AgentState,
    state: &str,
    revision: Option<i32>,
    issue: Option<&str>,
) -> Result<()> {
    let changed = tx.execute(
        "UPDATE workspace_agent_renames SET state=?2,committed_revision=?3
         WHERE run_id=?1 AND state='pending'",
        params![run, state, revision],
    )?;
    ensure!(changed == 1, "agent_stale");
    finish(tx, run, next, None, issue)
}

pub(crate) fn decide(db: &mut Connection, ws: &str, run: &str, allow: bool) -> Result<()> {
    let tx = db.transaction()?;
    let pending = pending(&tx, ws, run)?;
    if pending.expired {
        resolve(
            &tx,
            run,
            AgentState::Stale,
            "stale",
            None,
            Some("agent_stale"),
        )?;
    } else if !allow {
        resolve(&tx, run, AgentState::Cancelled, "rejected", None, None)?;
    } else if let Some(revision) = library_store::rename_document(
        &tx,
        ws,
        &pending.source_id,
        pending.source_revision,
        &pending.previous_title,
        &pending.proposed_title,
    )? {
        resolve(
            &tx,
            run,
            AgentState::Finished,
            "completed",
            Some(revision),
            None,
        )?;
    } else {
        resolve(
            &tx,
            run,
            AgentState::Stale,
            "stale",
            None,
            Some("source_changed"),
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn close(
    db: &mut Connection,
    ws: &str,
    run: &str,
    next: AgentState,
    issue: Option<&str>,
) -> Result<()> {
    let tx = db.transaction()?;
    let pending = pending(&tx, ws, run)?;
    let (next, state, issue) = match next {
        AgentState::Cancelled if pending.expired => {
            (AgentState::Stale, "stale", Some("agent_stale"))
        }
        AgentState::Cancelled => (next, "cancelled", issue),
        AgentState::Stale => (next, "stale", issue),
        _ => anyhow::bail!("invalid document rename transition"),
    };
    resolve(&tx, run, next, state, None, issue)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{super as runs, *};
    use crate::{
        api::{
            gateway::GatewayConnection,
            library::{ChatSource, LibraryItem, LibraryKind},
        },
        chat_store::ChatStore,
    };

    const OLD: &str = "Original Tide Ledger";
    const NEW: &str = "Revised Harbor Notice";
    const BODY: &str = "Start\nTide 16:20\nEnd\n";

    fn fixture(
        db: &mut ChatStore,
        kind: LibraryKind,
    ) -> Result<(String, LibraryItem, String, ChatSource)> {
        let ws = db.current_workspace()?;
        let conversation = db.current_conversation()?;
        let document = library_store::save(db.sql(), &ws, None, None, kind, OLD, BODY)?;
        let run = runs::start(
            db.sql(),
            &ws,
            &conversation,
            &GatewayConnection {
                base_url: "https://gateway.invalid/v1".into(),
                model_id: "workbuddy/test".into(),
            },
            "Rename the tide document".into(),
            runs::RunLabel::default(),
        )?;
        let source = ChatSource {
            workspace_id: ws.clone(),
            item_id: document.id.clone(),
            title: document.title.clone(),
            revision: document.revision,
            offset: 6,
            excerpt: "Tide 16:20".into(),
        };
        runs::record_source(db.sql(), &run.id, 2, &source)?;
        Ok((ws, document, run.id, source))
    }

    #[test]
    fn approval_changes_only_title_and_revision_and_keeps_a_historical_receipt() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("rename.sqlite");
        let mut db = ChatStore::open(&path)?;
        let (ws, document, run, source) = fixture(&mut db, LibraryKind::Document)?;
        assert_eq!(
            propose(db.sql(), &ws, &run, 2, OLD)
                .unwrap_err()
                .to_string(),
            "invalid_title"
        );
        assert_eq!(
            propose(db.sql(), &ws, &run, 1, NEW)
                .unwrap_err()
                .to_string(),
            "source_changed"
        );
        propose(db.sql(), &ws, &run, 2, NEW)?;
        assert!(propose(db.sql(), &ws, &run, 2, "Different title").is_err());
        assert!(runs::finish(db.sql(), &run, AgentState::Failed, None, None).is_err());
        let pending_run = runs::read(db.sql(), &ws, &run)?;
        assert_eq!(pending_run.state, AgentState::AwaitingApproval);
        assert_eq!(
            pending_run.rename_approval.context("proposal")?.state,
            WorkspaceAgentStepState::Pending
        );
        assert_eq!(
            runs::list(db.sql(), &ws)?[0].state,
            AgentState::AwaitingApproval
        );
        assert_eq!(
            runs::list_page(db.sql(), &ws, None)?.0[0].state,
            AgentState::AwaitingApproval
        );
        assert_eq!(library_store::read(db.sql(), &ws, &document.id)?, document);

        decide(db.sql(), &ws, &run, true)?;
        assert!(decide(db.sql(), &ws, &run, true).is_err());
        let saved = library_store::read(db.sql(), &ws, &document.id)?;
        assert_eq!(
            (&*saved.title, &*saved.body, saved.kind, saved.revision),
            (NEW, BODY, document.kind, document.revision + 1)
        );
        assert!(library_store::search(db.sql(), &ws, OLD, None)?.is_empty());
        assert_eq!(library_store::search(db.sql(), &ws, NEW, None)?.len(), 1);
        let finished = runs::read(db.sql(), &ws, &run)?;
        assert_eq!(finished.state, AgentState::Finished);
        assert_eq!(finished.sources[0].source, source);
        let receipt = finished.rename_approval.context("receipt")?;
        assert_eq!(receipt.state, WorkspaceAgentStepState::Completed);
        assert_eq!(receipt.committed_revision, Some(saved.revision));
        library_store::delete(db.sql(), &ws, &saved.id, saved.revision)?;
        drop(db);
        let mut reopened = ChatStore::open(&path)?;
        assert_eq!(
            runs::read(reopened.sql(), &ws, &run)?.rename_approval,
            Some(receipt)
        );
        assert!(library_store::read(reopened.sql(), &ws, &document.id).is_err());
        Ok(())
    }

    #[test]
    fn rejected_cancelled_expired_or_stale_approval_does_not_rename() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = ChatStore::open(&dir.path().join("rename-paths.sqlite"))?;
        for (case, outer, step) in [
            (
                "rejected",
                AgentState::Cancelled,
                WorkspaceAgentStepState::Rejected,
            ),
            (
                "cancelled",
                AgentState::Cancelled,
                WorkspaceAgentStepState::Cancelled,
            ),
            ("expired", AgentState::Stale, WorkspaceAgentStepState::Stale),
            ("edited", AgentState::Stale, WorkspaceAgentStepState::Stale),
        ] {
            let (ws, original, run, _) = fixture(&mut db, LibraryKind::Document)?;
            propose(db.sql(), &ws, &run, 2, NEW)?;
            let expected = match case {
                "rejected" => {
                    decide(db.sql(), &ws, &run, false)?;
                    original
                }
                "cancelled" => {
                    close(db.sql(), &ws, &run, AgentState::Cancelled, None)?;
                    original
                }
                "expired" => {
                    db.sql().execute(
                        "UPDATE workspace_agent_renames SET deadline=0 WHERE run_id=?1",
                        [&run],
                    )?;
                    decide(db.sql(), &ws, &run, true)?;
                    original
                }
                _ => {
                    let edited = library_store::save(
                        db.sql(),
                        &ws,
                        Some(&original.id),
                        Some(original.revision),
                        original.kind,
                        OLD,
                        "Later body",
                    )?;
                    decide(db.sql(), &ws, &run, true)?;
                    edited
                }
            };
            assert_eq!(library_store::read(db.sql(), &ws, &expected.id)?, expected);
            let view = runs::read(db.sql(), &ws, &run)?;
            assert_eq!(view.state, outer);
            let rename = view.rename_approval.context("proposal")?;
            assert_eq!(rename.state, step);
            assert_eq!(rename.committed_revision, None);
        }
        let (ws, _, run, _) = fixture(&mut db, LibraryKind::Note)?;
        assert_eq!(
            propose(db.sql(), &ws, &run, 2, NEW)
                .unwrap_err()
                .to_string(),
            "source_changed"
        );
        assert!(runs::read(db.sql(), &ws, &run)?.rename_approval.is_none());
        Ok(())
    }

    #[test]
    fn failure_to_finish_rolls_back_document_fts_and_receipt() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = ChatStore::open(&dir.path().join("fault.sqlite"))?;
        let (ws, document, run, _) = fixture(&mut db, LibraryKind::Document)?;
        propose(db.sql(), &ws, &run, 2, NEW)?;
        db.sql().execute_batch(
            "CREATE TEMP TRIGGER reject_finish BEFORE UPDATE OF state ON workspace_agent_runs
            WHEN NEW.state='finished' BEGIN SELECT raise(ABORT,'end write fault'); END;",
        )?;
        assert!(
            decide(db.sql(), &ws, &run, true)
                .unwrap_err()
                .to_string()
                .contains("end write fault")
        );
        assert_eq!(library_store::read(db.sql(), &ws, &document.id)?, document);
        assert!(library_store::search(db.sql(), &ws, NEW, None)?.is_empty());
        assert_eq!(library_store::search(db.sql(), &ws, OLD, None)?.len(), 1);
        assert_eq!(
            runs::read(db.sql(), &ws, &run)?
                .rename_approval
                .context("proposal")?
                .state,
            WorkspaceAgentStepState::Pending
        );
        Ok(())
    }

    #[test]
    fn v27_history_is_preserved_and_cold_open_never_replays_pending_renames() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("upgrade.sqlite");
        let mut db = ChatStore::open(&path)?;
        let (ws, _, old, _) = fixture(&mut db, LibraryKind::Document)?;
        runs::finish(
            db.sql(),
            &old,
            AgentState::Finished,
            Some("Legacy answer"),
            None,
        )?;
        let legacy = runs::read(db.sql(), &ws, &old)?;
        runs::remove_document_rename_schema_fixture(db.sql())?;
        db.sql().pragma_update(None, "user_version", 27)?;
        drop(db);
        let mut db = ChatStore::open(&path)?;
        assert_eq!(runs::read(db.sql(), &ws, &old)?, legacy);
        let (_, document, pending, _) = fixture(&mut db, LibraryKind::Document)?;
        let (_, expired_doc, expired, _) = fixture(&mut db, LibraryKind::Document)?;
        for run in [&pending, &expired] {
            propose(db.sql(), &ws, run, 2, NEW)?;
        }
        db.sql().execute(
            "UPDATE workspace_agent_renames SET deadline=0 WHERE run_id=?1",
            [&expired],
        )?;
        drop(db);

        let mut db = ChatStore::open(&path)?;
        for (run, item, outer, step) in [
            (
                pending,
                document,
                AgentState::Interrupted,
                WorkspaceAgentStepState::Interrupted,
            ),
            (
                expired,
                expired_doc,
                AgentState::Stale,
                WorkspaceAgentStepState::Stale,
            ),
        ] {
            let view = runs::read(db.sql(), &ws, &run)?;
            assert_eq!(view.state, outer);
            let rename = view.rename_approval.context("proposal")?;
            assert_eq!(rename.state, step);
            assert_eq!(rename.committed_revision, None);
            assert!(decide(db.sql(), &ws, &run, true).is_err());
            assert_eq!(library_store::read(db.sql(), &ws, &item.id)?, item);
        }
        Ok(())
    }
}
