use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};

use crate::library_store::require_scope;

pub(crate) const PAGE_SIZE: usize = 40;
pub(crate) const FETCH_SIZE: i64 = PAGE_SIZE as i64 + 1;

pub(crate) enum Kind {
    Excerpt,
    Workspace,
}

impl Kind {
    pub(crate) fn cutoff(self, db: &Connection, ws: &str, before: Option<&str>) -> Result<i64> {
        require_scope(db, ws)?;
        let Some(cursor) = before else {
            return Ok(i64::MAX);
        };
        let (prefix, lookup) = match self {
            Self::Excerpt => (
                "ar_",
                "SELECT rowid FROM agent_runs WHERE workspace_id=?1 AND id=?2",
            ),
            Self::Workspace => (
                "aw_",
                "SELECT rowid FROM workspace_agent_runs WHERE workspace_id=?1 AND id=?2",
            ),
        };
        ensure!(
            cursor.len() == 35
                && cursor.strip_prefix(prefix).is_some_and(|tail| {
                    tail.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                }),
            "agent_history_cursor"
        );
        let rowid: i64 = db
            .query_row(lookup, params![ws, cursor], |row| row.get(0))
            .optional()?
            .context("agent_history_cursor")?;
        rowid.checked_sub(1).context("agent_history_cursor")
    }
}

pub(crate) fn next_cursor<T>(rows: &mut Vec<T>, id: impl Fn(&T) -> &str) -> Option<String> {
    if rows.len() <= PAGE_SIZE {
        return None;
    }
    rows.truncate(PAGE_SIZE);
    rows.last().map(|row| id(row).to_owned())
}
