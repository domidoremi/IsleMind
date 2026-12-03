//! Only an explicit permit can create a note. New notes commit with their
//! receipts; a legacy unverified task can only look up its original note.
use super::{Selection, require_scope, selection_title, valid_title};
use crate::api::library::{NoteState, NoteTask};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

const FIELDS: &str = "id,title,excerpt,CASE WHEN state='proposed' AND deadline<=unixepoch() THEN 'expired' ELSE state END,result_id";
fn row(r: &Row<'_>) -> rusqlite::Result<NoteTask> {
    let state = match r.get_ref(3)?.as_str()? {
        "proposed" => NoteState::Proposed,
        "cancelled" => NoteState::Cancelled,
        "expired" => NoteState::Expired,
        "unverified" => NoteState::Unverified,
        "completed" => NoteState::Completed,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(NoteTask {
        id: r.get(0)?,
        title: r.get(1)?,
        excerpt: r.get(2)?,
        state,
        result_id: r.get(4)?,
    })
}
pub(crate) fn get(db: &Connection, ws: &str, id: &str) -> Result<NoteTask> {
    Ok(db.query_row(
        &format!("SELECT {FIELDS} FROM note_tasks WHERE workspace_id=?1 AND id=?2"),
        params![ws, id],
        row,
    )?)
}
pub(crate) fn list(db: &Connection, ws: &str) -> Result<Vec<NoteTask>> {
    require_scope(db, ws)?;
    Ok(db
        .prepare(&format!(
            "SELECT {FIELDS} FROM note_tasks WHERE workspace_id=?1 AND NOT EXISTS (
               SELECT 1 FROM agent_runs WHERE task_id=note_tasks.id
             ) AND NOT EXISTS (SELECT 1 FROM workspace_agent_runs
                WHERE task_id=note_tasks.id OR first_task_id=note_tasks.id)
             ORDER BY rowid DESC LIMIT 100"
        ))?
        .query_map([ws], row)?
        .collect::<rusqlite::Result<_>>()?)
}
pub(crate) fn propose(
    db: &Connection,
    ws: &str,
    sel: Selection<'_>,
    title: &str,
) -> Result<NoteTask> {
    require_scope(db, ws)?;
    let title = title.trim();
    ensure!(valid_title(title), "invalid_title");
    selection_title(db, ws, sel)?.context("source_changed")?;
    let id: String = db.query_row(
        "INSERT INTO note_tasks(workspace_id,source_id,revision,start_at,excerpt,title,deadline)
       VALUES(?1,?2,?3,?4,?5,?6,unixepoch()+600) RETURNING id",
        params![ws, sel.id, sel.revision, sel.offset, sel.excerpt, title],
        |r| r.get(0),
    )?;
    get(db, ws, &id)
}
pub(crate) fn cancel(db: &Connection, ws: &str, id: &str) -> Result<NoteTask> {
    require_scope(db, ws)?;
    db.execute("UPDATE note_tasks SET state='cancelled' WHERE workspace_id=?1 AND id=?2 AND state='proposed' AND deadline>unixepoch()",params![ws,id])?;
    get(db, ws, id)
}
// Only compatibility fixtures can commit the old intermediate state.
#[cfg(test)]
pub(crate) fn dispatch(db: &mut Connection, ws: &str, id: &str) -> Result<NoteTask> {
    let tx = db.transaction()?;
    let result = dispatch_in(&tx, ws, id)?;
    tx.commit()?;
    Ok(result)
}

fn dispatch_in(tx: &Transaction<'_>, ws: &str, id: &str) -> Result<NoteTask> {
    require_scope(tx, ws)?;
    let task = get(tx, ws, id)?;
    if task.state != NoteState::Proposed {
        return Ok(task);
    }
    let (source, rev, start): (String, i32, i32) = tx.query_row(
        "SELECT source_id,revision,start_at FROM note_tasks WHERE workspace_id=?1 AND id=?2",
        params![ws, id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let sel = Selection {
        id: &source,
        revision: rev,
        offset: start,
        excerpt: &task.excerpt,
    };
    if selection_title(tx, ws, sel)?.is_none() {
        tx.execute("UPDATE note_tasks SET state='expired' WHERE id=?1", [id])?;
    } else {
        // A fresh row ID leaves even a note with exactly this title untouched.
        let changed = tx.execute(
            "INSERT INTO library_items(workspace_id,kind,title,body,origin_task)
            SELECT workspace_id,'note',title,excerpt,id FROM note_tasks
            WHERE workspace_id=?1 AND id=?2 AND state='proposed' AND deadline>unixepoch()",
            params![ws, id],
        )?;
        if changed == 1 {
            tx.execute("UPDATE note_tasks SET state='unverified' WHERE id=?1", [id])?;
        }
    }
    get(tx, ws, id)
}
pub(crate) fn permit(db: &mut Connection, ws: &str, id: &str) -> Result<NoteTask> {
    let tx = db.transaction()?;
    let result = permit_in(&tx, ws, id)?;
    tx.commit()?;
    Ok(result)
}

/// Let Agent approval commit the note, task receipt and run receipt together.
pub(crate) fn permit_in(tx: &Transaction<'_>, ws: &str, id: &str) -> Result<NoteTask> {
    let result = dispatch_in(tx, ws, id)?;
    if result.state == NoteState::Unverified {
        reconcile(tx, ws, id)
    } else {
        Ok(result)
    }
}
pub(crate) fn check(db: &mut Connection, ws: &str, id: &str) -> Result<NoteTask> {
    require_scope(db, ws)?;
    let tx = db.transaction()?;
    let result = reconcile(&tx, ws, id)?;
    tx.commit()?;
    Ok(result)
}

fn reconcile(tx: &Transaction<'_>, ws: &str, id: &str) -> Result<NoteTask> {
    let task = get(tx, ws, id)?;
    if task.state != NoteState::Unverified {
        return Ok(task);
    }
    let observed: Option<String> = tx
        .query_row(
            "SELECT id FROM library_items WHERE workspace_id=?1 AND origin_task=?2",
            params![ws, id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(note) = observed {
        tx.execute("UPDATE note_tasks SET state='completed',result_id=?2 WHERE id=?1 AND state='unverified'",params![id,note])?;
    }
    get(tx, ws, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{api::library::LibraryKind, chat_store::ChatStore, library_store as lib};

    #[test]
    fn failed_task_receipt_rolls_back_the_note() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("tasks.db");
        let mut s = ChatStore::open(&path)?;
        let ws = s.current_workspace()?;
        let src = lib::save(
            s.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "Tide table",
            "Tide 16:20",
        )?;
        let task = propose(
            s.sql(),
            &ws,
            Selection {
                id: &src.id,
                revision: src.revision,
                offset: 0,
                excerpt: &src.body,
            },
            "Dock time",
        )?;
        s.sql().execute_batch(
            "CREATE TRIGGER reject_task_receipt BEFORE UPDATE OF result_id ON note_tasks
             BEGIN SELECT RAISE(ABORT, 'fixture task receipt fault'); END;",
        )?;
        let error = permit(s.sql(), &ws, &task.id).unwrap_err();
        assert!(error.to_string().contains("fixture task receipt fault"));
        drop(s);

        let mut s = ChatStore::open(&path)?;
        assert_eq!(get(s.sql(), &ws, &task.id)?, task);
        assert!(lib::search(s.sql(), &ws, "", Some(LibraryKind::Note))?.is_empty());
        s.sql().execute_batch("DROP TRIGGER reject_task_receipt")?;
        let receipt = permit(s.sql(), &ws, &task.id)?;
        assert_eq!(receipt.state, NoteState::Completed);
        let notes = lib::search(s.sql(), &ws, "", Some(LibraryKind::Note))?;
        assert_eq!(notes.len(), 1);
        assert_eq!(receipt.result_id.as_deref(), Some(notes[0].id.as_str()));
        Ok(())
    }

    #[test]
    fn permission_bound_to_exact_revision_and_receipt_survives_process_loss() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("tasks.db");
        let mut s = ChatStore::open(&path)?;
        let ws = s.current_workspace()?;
        let src = lib::save(
            s.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "来源",
            "海🌊摘录。",
        )?;
        let sel = Selection {
            id: &src.id,
            revision: 1,
            offset: 2,
            excerpt: "摘录",
        };
        let rejected = propose(s.sql(), &ws, sel, "同名")?;
        assert_eq!(
            cancel(s.sql(), &ws, &rejected.id)?.state,
            NoteState::Cancelled
        );
        assert_eq!(
            permit(s.sql(), &ws, &rejected.id)?.state,
            NoteState::Cancelled
        );
        let timed = propose(s.sql(), &ws, sel, "已过期")?;
        s.sql().execute(
            "UPDATE note_tasks SET deadline=unixepoch()-1 WHERE id=?1",
            [&timed.id],
        )?;
        assert_eq!(permit(s.sql(), &ws, &timed.id)?.state, NoteState::Expired);
        let stale = propose(s.sql(), &ws, sel, "来源会变")?;
        let task = propose(s.sql(), &ws, sel, "同名")?;
        let old = lib::save(
            s.sql(),
            &ws,
            None,
            None,
            LibraryKind::Note,
            "同名",
            "原笔记",
        )?;
        let other = lib::create_workspace(s.sql(), "另一个")?;
        assert!(permit(s.sql(), &ws, &task.id).is_err());
        assert!(check(s.sql(), &other.id, &task.id).is_err());
        lib::select_workspace(s.sql(), &ws)?;
        assert_eq!(
            dispatch(s.sql(), &ws, &task.id)?.state,
            NoteState::Unverified
        );
        drop(s);
        let mut s = ChatStore::open(&path)?;
        assert_eq!(get(s.sql(), &ws, &task.id)?.state, NoteState::Unverified);
        let receipt = check(s.sql(), &ws, &task.id)?;
        assert_eq!(receipt.state, NoteState::Completed);
        let note = lib::read(s.sql(), &ws, receipt.result_id.as_ref().unwrap())?;
        assert_eq!(note.body, "摘录");
        assert_ne!(note.id, old.id);
        assert_eq!(permit(s.sql(), &ws, &task.id)?, receipt);
        lib::save(
            s.sql(),
            &ws,
            Some(&src.id),
            Some(1),
            src.kind,
            &src.title,
            "修改",
        )?;
        assert_eq!(permit(s.sql(), &ws, &stale.id)?.state, NoteState::Expired);
        let notes = lib::search(s.sql(), &ws, "", Some(LibraryKind::Note))?;
        assert_eq!(notes.len(), 2);
        assert_eq!(lib::read(s.sql(), &ws, &old.id)?.body, "原笔记");
        Ok(())
    }
}
