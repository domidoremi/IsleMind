//! Workspace selection, offline text and source snapshots in the chat database.
//! A document and its search index are published by the same SQLite statement.
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::api::{
    chat::ChatTurn,
    library::{ChatSource, LibraryItem, LibraryKind, LibraryRow, LibraryScope},
};
pub(crate) mod tasks;
#[cfg(test)]
mod tests;

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(include_str!("library_store/schema.sql"))?;
    tx.pragma_update(None, "user_version", 5)?;
    Ok(())
}

fn scope_row(r: &Row<'_>) -> rusqlite::Result<LibraryScope> {
    Ok(LibraryScope {
        id: r.get(0)?,
        name: r.get(1)?,
    })
}
pub(crate) fn current_scope(db: &Connection) -> Result<LibraryScope> {
    Ok(db.query_row(
        "SELECT w.id,w.name FROM chat_view v JOIN workspaces w ON w.id=v.workspace_id WHERE v.id=1",
        [],
        scope_row,
    )?)
}
pub(crate) fn workspaces(db: &Connection) -> Result<Vec<LibraryScope>> {
    Ok(db
        .prepare("SELECT id,name FROM workspaces ORDER BY rowid")?
        .query_map([], scope_row)?
        .collect::<rusqlite::Result<_>>()?)
}
pub(super) fn require_scope(db: &Connection, ws: &str) -> Result<()> {
    ensure!(current_scope(db)?.id == ws, "workspace_changed");
    Ok(())
}
fn remember(db: &Connection) -> Result<()> {
    db.execute("INSERT OR REPLACE INTO workspace_last_view SELECT workspace_id,conversation_id FROM chat_view WHERE id=1", [])?;
    Ok(())
}
pub(crate) fn create_workspace(db: &mut Connection, name: &str) -> Result<LibraryScope> {
    let name = name.trim();
    ensure!(
        !name.is_empty() && name.chars().count() <= 80 && !name.chars().any(char::is_control),
        "workspace_name"
    );
    let tx = db.transaction()?;
    remember(&tx)?;
    let scope = tx.query_row(
        "INSERT INTO workspaces(name) VALUES(?1) RETURNING id,name",
        [name],
        scope_row,
    )?;
    let conversation: String = tx.query_row(
        "INSERT INTO conversations(workspace_id) VALUES(?1) RETURNING id",
        [&scope.id],
        |r| r.get(0),
    )?;
    tx.execute(
        "UPDATE chat_view SET workspace_id=?1,conversation_id=?2 WHERE id=1",
        params![scope.id, conversation],
    )?;
    tx.commit()?;
    Ok(scope)
}
pub(crate) fn select_workspace(db: &mut Connection, ws: &str) -> Result<LibraryScope> {
    let tx = db.transaction()?;
    remember(&tx)?;
    tx.query_row("UPDATE chat_view SET workspace_id=?1,conversation_id=(SELECT conversation_id FROM workspace_last_view WHERE workspace_id=?1) WHERE id=1 AND EXISTS(SELECT 1 FROM workspace_last_view WHERE workspace_id=?1) RETURNING id",[ws],|_|Ok(()))?;
    let scope = current_scope(&tx)?;
    tx.commit()?;
    Ok(scope)
}

fn kind_name(k: LibraryKind) -> &'static str {
    match k {
        LibraryKind::Document => "document",
        LibraryKind::Note => "note",
        LibraryKind::Memory => "memory",
    }
}
fn kind_at(r: &Row<'_>, i: usize) -> rusqlite::Result<LibraryKind> {
    match r.get_ref(i)?.as_str()? {
        "document" => Ok(LibraryKind::Document),
        "note" => Ok(LibraryKind::Note),
        "memory" => Ok(LibraryKind::Memory),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
fn item(r: &Row<'_>) -> rusqlite::Result<LibraryItem> {
    Ok(LibraryItem {
        id: r.get(0)?,
        title: r.get(1)?,
        body: r.get(2)?,
        kind: kind_at(r, 3)?,
        revision: r.get(4)?,
    })
}
pub(crate) fn read(db: &Connection, ws: &str, id: &str) -> Result<LibraryItem> {
    require_scope(db, ws)?;
    Ok(db.query_row(
        "SELECT id,title,body,kind,revision FROM library_items WHERE workspace_id=?1 AND id=?2",
        params![ws, id],
        item,
    )?)
}
pub(super) fn valid_title(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 180 && !s.chars().any(char::is_control)
}

pub(super) fn validate_text(title: &str, body: &str) -> Result<()> {
    ensure!(
        valid_title(title)
            && !body.trim().is_empty()
            && !body.contains('\0')
            && body.len() <= 512 * 1024,
        "invalid_text"
    );
    Ok(())
}

pub(super) fn import_documents<'a>(
    db: &mut Connection,
    ws: &str,
    documents: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Result<()> {
    let tx = db.transaction()?;
    require_scope(&tx, ws)?;
    {
        let mut insert = tx.prepare(
            "INSERT INTO library_items(workspace_id,kind,title,body) VALUES(?1,'document',?2,?3)",
        )?;
        for (title, body) in documents {
            validate_text(title, body)?;
            insert.execute(params![ws, title, body])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn save(
    db: &Connection,
    ws: &str,
    id: Option<&str>,
    rev: Option<i32>,
    kind: LibraryKind,
    title: &str,
    body: &str,
) -> Result<LibraryItem> {
    require_scope(db, ws)?;
    let title = title.trim();
    validate_text(title, body)?;
    let row=match (id,rev) {
        (Some(id),Some(rev))=>db.query_row("UPDATE library_items SET title=?1,body=?2,revision=revision+1 WHERE id=?3 AND workspace_id=?4 AND revision=?5 AND kind=?6 RETURNING id,title,body,kind,revision", params![title,body,id,ws,rev,kind_name(kind)],item).optional()?,
        (None,None)=>Some(db.query_row("INSERT INTO library_items(workspace_id,kind,title,body) VALUES(?1,?2,?3,?4) RETURNING id,title,body,kind,revision",params![ws,kind_name(kind),title,body],item)?),
        _=>None,
    };
    row.ok_or_else(|| anyhow::anyhow!("revision_conflict"))
}
pub(crate) fn delete(db: &Connection, ws: &str, id: &str, rev: i32) -> Result<()> {
    require_scope(db, ws)?;
    ensure!(
        db.execute(
            "DELETE FROM library_items WHERE id=?1 AND workspace_id=?2 AND revision=?3",
            params![id, ws, rev]
        )? == 1,
        "revision_conflict"
    );
    Ok(())
}

pub(super) fn rename_document(
    tx: &Transaction<'_>,
    ws: &str,
    id: &str,
    revision: i32,
    previous_title: &str,
    proposed_title: &str,
) -> Result<Option<i32>> {
    require_scope(tx, ws)?;
    if !valid_title(proposed_title) || proposed_title == previous_title {
        return Ok(None);
    }
    Ok(tx
        .query_row(
            "UPDATE library_items SET title=?5,revision=revision+1
         WHERE workspace_id=?1 AND id=?2 AND revision=?3 AND title=?4 AND kind='document'
           AND revision<2147483647 RETURNING revision",
            params![ws, id, revision, previous_title, proposed_title],
            |r| r.get(0),
        )
        .optional()?)
}

const EXCERPT_LEN: i32 = 160;
const EXCERPT_LEAD_IN: i32 = 24;
const EXCERPT_LOOKBACK: i32 = 16;

fn excerpt_bounds(window: &str, offset: i32, hit: i32, query_len: usize) -> (String, i32) {
    let chars: Vec<char> = window.chars().collect();
    let cuts_token = |edge: usize| {
        // Keep runs like 16:20, -12.3 and names intact. Do not treat all
        // adjacent CJK characters as one unbreakable word.
        edge > 0
            && edge < chars.len()
            && chars[edge - 1].is_ascii_graphic()
            && chars[edge].is_ascii_graphic()
    };
    let nominal = ((hit - EXCERPT_LEAD_IN).max(0) - offset) as usize;
    let match_at = (hit - offset).max(0) as usize;
    let start = (nominal.saturating_sub(EXCERPT_LOOKBACK as usize)..=nominal)
        .rev()
        .find(|&at| !cuts_token(at))
        .or_else(|| (nominal..=match_at).find(|&at| !cuts_token(at)))
        .unwrap_or(nominal);
    let end = (start + EXCERPT_LEN as usize).min(chars.len());
    let matched_end = if hit >= 0 {
        match_at + query_len
    } else {
        0 // Title-only match: the excerpt starts at the beginning of the body.
    };
    let end = (matched_end.max(start + 1)..=end)
        .rev()
        .find(|&at| !cuts_token(at))
        .unwrap_or(end);
    (chars[start..end].iter().collect(), offset + start as i32)
}

pub(crate) fn search(
    db: &Connection,
    ws: &str,
    q: &str,
    kind: Option<LibraryKind>,
) -> Result<Vec<LibraryRow>> {
    require_scope(db, ws)?;
    let q = q.trim();
    let query_len = q.chars().count();
    ensure!(query_len <= 120 && !q.contains('\0'), "query_limit");
    // Bound pages; use an indexed literal phrase (no caller-supplied FTS
    // grammar). SQLite's trigram index cannot represent one/two-scalar queries.
    let predicate = match query_len {
        0 => "1",
        1 | 2 => "(instr(lower(i.title),lower(?3))>0 OR instr(lower(i.body),lower(?3))>0)",
        _ => "i.rowid IN (SELECT rowid FROM library_search WHERE library_search MATCH ?4)",
    };
    let phrase = format!("\"{}\"", q.replace('"', "\"\""));
    // Transfer a bounded window per result to Rust, with one boundary-probe
    // character on either side. SQLite and the returned offset count scalars.
    let lookbehind = EXCERPT_LEAD_IN + EXCERPT_LOOKBACK + 1;
    let window_len = EXCERPT_LEN + EXCERPT_LOOKBACK + 2;
    let sql = format!(
        "WITH hits AS (
            SELECT i.rowid,i.id,i.title,i.kind,i.revision,i.body,instr(lower(i.body),lower(?3))-1 AS hit
            FROM library_items i
            WHERE i.workspace_id=?1 AND (?2 IS NULL OR i.kind=?2) AND {predicate}
            ORDER BY i.rowid DESC LIMIT 100
         ), windows AS (
            SELECT hits.*,max(0,hit-{lookbehind}) AS origin FROM hits
         )
         SELECT id,title,kind,revision,substr(body,origin+1,{window_len}),origin,hit
         FROM windows ORDER BY rowid DESC"
    );
    let mut stmt = db.prepare(&sql)?;
    let mut args: Vec<&dyn rusqlite::ToSql> = vec![&ws];
    let kind = kind.map(kind_name);
    args.extend([&kind as &dyn rusqlite::ToSql, &q]);
    if stmt.parameter_count() == 4 {
        args.push(&phrase);
    }
    Ok(stmt
        .query_map(args.as_slice(), |r| {
            let (excerpt, offset) =
                excerpt_bounds(r.get_ref(4)?.as_str()?, r.get(5)?, r.get(6)?, query_len);
            Ok(LibraryRow {
                id: r.get(0)?,
                title: r.get(1)?,
                kind: kind_at(r, 2)?,
                revision: r.get(3)?,
                excerpt,
                offset,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

#[derive(Clone, Copy)]
pub(crate) struct Selection<'a> {
    pub id: &'a str,
    pub revision: i32,
    pub offset: i32,
    pub excerpt: &'a str,
}
pub(crate) fn selection_title(
    db: &Connection,
    ws: &str,
    sel: Selection<'_>,
) -> Result<Option<String>> {
    ensure!(
        sel.offset >= 0 && !sel.excerpt.trim().is_empty() && sel.excerpt.chars().count() <= 4000,
        "selection_limit"
    );
    Ok(db.query_row("SELECT title FROM library_items WHERE id=?1 AND workspace_id=?2 AND revision=?3 AND substr(body,?4+1,length(?5))=?5",
       params![sel.id,ws,sel.revision,sel.offset,sel.excerpt],|r|r.get(0)).optional()?)
}
pub(crate) fn cite(
    db: &mut Connection,
    ws: &str,
    conversation: &str,
    turn: i32,
    sel: Selection<'_>,
) -> Result<ChatSource> {
    require_scope(db, ws)?;
    let tx = db.transaction()?;
    let title = selection_title(&tx, ws, sel)?.ok_or_else(|| anyhow::anyhow!("source_changed"))?;
    tx.query_row("SELECT 1 FROM turns t JOIN chat_view v ON v.conversation_id=t.conversation_id WHERE t.id=?1 AND t.conversation_id=?2 AND v.workspace_id=?3 AND t.phase!='running'",params![turn,conversation,ws],|_|Ok(()))?;
    let count: i32 = tx.query_row(
        "SELECT count(*) FROM chat_sources WHERE turn_id=?1",
        [turn],
        |r| r.get(0),
    )?;
    ensure!(count < 16, "citation_limit");
    tx.execute("INSERT OR IGNORE INTO chat_sources(turn_id,item_id,revision,start_at,title,excerpt) VALUES(?1,?2,?3,?4,?5,?6)",params![turn,sel.id,sel.revision,sel.offset,title,sel.excerpt])?;
    tx.commit()?;
    Ok(ChatSource {
        workspace_id: ws.into(),
        item_id: sel.id.into(),
        title,
        revision: sel.revision,
        offset: sel.offset,
        excerpt: sel.excerpt.into(),
    })
}
/// Validate ownership/selection again *at send*, in the transaction that also
/// creates the question. A changed or deleted document leaves no accepted turn.
pub(crate) fn attach_for_send(
    db: &Connection,
    conversation: &str,
    turn: i32,
    src: &ChatSource,
) -> Result<()> {
    require_scope(db, &src.workspace_id)?;
    db.query_row(
        "SELECT 1 FROM chat_view WHERE id=1 AND conversation_id=?1",
        [conversation],
        |_| Ok(()),
    )?;
    let sel = Selection {
        id: &src.item_id,
        revision: src.revision,
        offset: src.offset,
        excerpt: &src.excerpt,
    };
    ensure!(
        selection_title(db, &src.workspace_id, sel)?.as_deref() == Some(&src.title),
        "source_changed"
    );
    db.execute("INSERT INTO chat_sources(turn_id,item_id,revision,start_at,title,excerpt) VALUES(?1,?2,?3,?4,?5,?6)",
        params![turn,src.item_id,src.revision,src.offset,src.title,src.excerpt])?;
    Ok(())
}
/// Two indexed bounds cover one visible page; no extra query per chat row or
/// per streamed token. Only local source snapshots for this conversation qualify.
pub(crate) fn load_sources(
    db: &Connection,
    conversation: &str,
    turns: &mut [ChatTurn],
) -> Result<()> {
    let (Some(first), Some(last)) = (turns.first(), turns.last()) else {
        return Ok(());
    };
    if last.id <= 0 {
        return Ok(());
    }
    let mut stmt=db.prepare("SELECT s.turn_id,w.workspace_id,s.item_id,s.title,s.revision,s.start_at,s.excerpt
       FROM chat_sources s JOIN turns t ON s.turn_id=t.id JOIN conversations c ON c.id=t.conversation_id
       JOIN chat_view w ON w.workspace_id=c.workspace_id
       WHERE t.conversation_id=?1 AND s.turn_id BETWEEN ?2 AND ?3 ORDER BY s.turn_id,s.rowid")?;
    let mut rows = stmt.query(params![conversation, first.id, last.id])?;
    while let Some(r) = rows.next()? {
        let id: i32 = r.get(0)?;
        if let Ok(index) = turns.binary_search_by_key(&id, |t| t.id) {
            turns[index]
                .sources
                .get_or_insert_with(Vec::new)
                .push(ChatSource {
                    workspace_id: r.get(1)?,
                    item_id: r.get(2)?,
                    title: r.get(3)?,
                    revision: r.get(4)?,
                    offset: r.get(5)?,
                    excerpt: r.get(6)?,
                });
        }
    }
    Ok(())
}
