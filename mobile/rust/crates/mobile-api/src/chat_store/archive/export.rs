use std::collections::{BTreeSet, HashSet};

use anyhow::{Result, bail, ensure};
use islemind_core::portable_chat::{
    MAX_CHATS, MAX_CITATIONS_PER_MESSAGE, MAX_FILE_BYTES, MAX_MESSAGES, PortableChat,
    PortableCitation, PortableMessage,
};
use rusqlite::{Connection, params};

use super::{ChatStore, charge, message_cost};
use crate::api::backup::ChatBackupExportChoice;

struct Budget {
    bytes: usize,
    messages: usize,
    warnings: BTreeSet<&'static str>,
}

impl Budget {
    fn message(&mut self, m: &PortableMessage) -> Result<()> {
        ensure!(self.messages < MAX_MESSAGES, "limit");
        self.messages += 1;
        message_cost(&mut self.bytes, m)
    }
}

impl ChatStore {
    pub(crate) fn backup_export_choices(&self) -> Result<Vec<ChatBackupExportChoice>> {
        let mut query = self.0.prepare_cached(
            "WITH scoped AS (
                 SELECT c.id,c.title,c.created_ms,c.rowid AS sort_order FROM conversations c
                 JOIN chat_view v ON v.id=1 AND v.workspace_id=c.workspace_id
             ), live AS (
                 SELECT c.id,count(*) AS turns,
                        max(max(coalesce(t.asked_ms,0),coalesce(t.reply_ms,0))) AS updated_ms
                 FROM scoped c JOIN turns t ON t.conversation_id=c.id GROUP BY c.id
             )
             SELECT c.id,c.title,
                    2*coalesce(live.turns,0) + (SELECT count(*) FROM archived_messages m WHERE m.conversation_id=c.id),
                    max(0,coalesce(a.updated_ms,c.created_ms,0),coalesce(live.updated_ms,0))
             FROM scoped c LEFT JOIN live ON live.id=c.id
             LEFT JOIN archived_chats a ON a.conversation_id=c.id ORDER BY c.sort_order DESC",
        )?;
        let choices = query.query_map([], |r| {
            Ok(ChatBackupExportChoice {
                id: r.get(0)?,
                title: r.get(1)?,
                message_count: r.get(2)?,
                updated_at_ms: r.get(3)?,
            })
        })?;
        Ok(choices.collect::<rusqlite::Result<_>>()?)
    }

    /// A workspace snapshot. Read only whitelisted fields, one SQLite row
    /// at a time; never hydrate unrelated workspaces or a gateway/draft.
    pub(crate) fn export_chats(
        &self,
        selected: Option<&[String]>,
    ) -> Result<(Vec<PortableChat>, Vec<String>)> {
        let tx = self.0.unchecked_transaction()?;
        let selection = if let Some(ids) = selected {
            ensure!(ids.len() <= MAX_CHATS, "limit");
            let mut unique = HashSet::new();
            ensure!(
                !ids.is_empty()
                    && ids
                        .iter()
                        .all(|id| !id.is_empty() && id.len() <= 512 && unique.insert(id)),
                "invalid_selection"
            );
            let json = serde_json::to_string(ids)?;
            // Resolve every local ID in this snapshot before reading any conversation body.
            let matched: i64 = tx.query_row(
                "SELECT count(*) FROM conversations WHERE workspace_id=(SELECT workspace_id FROM chat_view WHERE id=1)
                 AND id IN (SELECT value FROM json_each(?1))",
                [&json],
                |r| r.get(0),
            )?;
            ensure!(matched == ids.len() as i64, "invalid_selection");
            Some(json)
        } else {
            None
        };
        let mut budget = Budget {
            bytes: MAX_FILE_BYTES,
            messages: 0,
            warnings: BTreeSet::new(),
        };
        let mut chats = Vec::new();
        {
            let mut query = tx.prepare(
                "SELECT c.id,c.title,c.created_ms,c.draft<>'',a.source_id,a.created_ms,a.updated_ms
                 FROM conversations c JOIN chat_view v ON v.id=1 AND v.workspace_id=c.workspace_id
                 LEFT JOIN archived_chats a ON a.conversation_id=c.id
                 WHERE ?1 IS NULL OR c.id IN (SELECT value FROM json_each(?1))
                 ORDER BY c.rowid LIMIT ?2",
            )?;
            let mut rows = query.query(params![selection, (MAX_CHATS + 1) as i64])?;
            let mut read = 0;
            while let Some(r) = rows.next()? {
                read += 1;
                ensure!(read <= MAX_CHATS, "limit");
                let local = r.get_ref(0)?.as_str()?;
                let title = r.get_ref(1)?.as_str()?;
                let mut created = read_ms(r, 2)?;
                if r.get::<_, bool>(3)? {
                    budget.warnings.insert("drafts_not_exported");
                }
                let source: Option<String> = r.get(4)?;
                let mut updated = read_ms(r, 6)?;
                if source.is_some() {
                    created = read_ms(r, 5)?;
                }
                let id = source.as_deref().unwrap_or(local);
                charge(&mut budget.bytes, id.len())?;
                charge(&mut budget.bytes, title.len())?;
                let mut messages = Vec::new();
                if source.is_some() {
                    read_archive(&tx, local, &mut messages, &mut budget)?;
                }
                read_native(&tx, local, &mut messages, &mut budget, &mut updated)?;
                if created.is_none() {
                    budget.warnings.insert("unknown_timestamps_as_zero");
                }
                let created_at = created.unwrap_or(0);
                let routing_snapshot = crate::model_routes::portable::capture(&tx, local)?;
                if let Some(route) = &routing_snapshot {
                    let route_bytes = serde_json::to_string(route)?.len();
                    charge(&mut budget.bytes, route_bytes)?;
                    if route.group_alternates.is_some() {
                        charge(&mut budget.bytes, route_bytes)?;
                    }
                    budget.warnings.insert("rsfl_route_inactive");
                }
                chats.push(PortableChat {
                    id: id.into(),
                    title: title.into(),
                    created_at,
                    updated_at: updated.unwrap_or(created_at),
                    messages,
                    routing_snapshot,
                });
            }
        }
        tx.commit()?;
        unique_copy_owners(&mut chats);
        Ok((
            chats,
            budget.warnings.into_iter().map(str::to_owned).collect(),
        ))
    }
}

fn read_archive(
    db: &Connection,
    id: &str,
    out: &mut Vec<PortableMessage>,
    budget: &mut Budget,
) -> Result<()> {
    let mut qry = db.prepare_cached(
        "SELECT safe_message FROM archived_messages WHERE conversation_id=?1 ORDER BY display_id",
    )?;
    let mut rows = qry.query([id])?;
    while let Some(r) = rows.next()? {
        let data = r.get_ref(0)?.as_str()?;
        ensure!(
            data.len() <= MAX_FILE_BYTES && budget.messages < MAX_MESSAGES,
            "limit"
        );
        let m: PortableMessage = serde_json::from_str(data)?;
        budget.message(&m)?;
        out.push(m);
    }
    Ok(())
}

fn read_native(
    db: &Connection,
    id: &str,
    out: &mut Vec<PortableMessage>,
    budget: &mut Budget,
    updated: &mut Option<u64>,
) -> Result<()> {
    // Stream references in the same order as turns; do not run one query
    // per reply or open the source body. Deleted originals retain snapshots.
    let mut refs = db.prepare_cached(
        "SELECT s.turn_id,s.item_id,s.revision,s.start_at,s.title,s.excerpt,i.kind
         FROM turns t JOIN conversations c ON c.id=t.conversation_id
         JOIN chat_sources s ON s.turn_id=t.id
         LEFT JOIN library_items i ON i.id=s.item_id AND i.workspace_id=c.workspace_id
         WHERE c.id=?1 AND c.workspace_id=(SELECT workspace_id FROM chat_view WHERE id=1)
         ORDER BY s.turn_id,s.item_id,s.revision,s.start_at",
    )?;
    let mut refs = refs.query_map([id], |s| {
        let item: String = s.get(1)?;
        let revision: i64 = s.get(2)?;
        let start: i64 = s.get(3)?;
        let kind: Option<String> = s.get(6)?;
        Ok((
            s.get::<_, i32>(0)?,
            PortableCitation {
                id: format!("rsfl-source-{item}-{revision}-{start}"),
                kind: if kind.as_deref() == Some("memory") {
                    "memory"
                } else {
                    "knowledge"
                }
                .into(),
                title: s.get(4)?,
                excerpt: Some(s.get(5)?),
            },
        ))
    })?;
    let mut next_ref = refs.next().transpose()?;
    let mut query = db.prepare_cached(
        "SELECT id,question,answer,phase,model,asked_ms,reply_ms,issue IS NOT NULL
         FROM turns WHERE conversation_id=?1 ORDER BY id",
    )?;
    let mut rows = query.query([id])?;
    while let Some(r) = rows.next()? {
        ensure!(budget.messages <= MAX_MESSAGES - 2, "limit");
        let turn_id: i32 = r.get(0)?;
        let q = r.get_ref(1)?.as_str()?;
        let a = r.get_ref(2)?.as_str()?;
        ensure!(
            q.len() <= budget.bytes && a.len() <= budget.bytes - q.len(),
            "limit"
        );
        let phase = r.get_ref(3)?.as_str()?;
        let status = match phase {
            "completed" => "done",
            "stopped" => "cancelled",
            "interrupted" => "error",
            "running" => {
                budget.warnings.insert("unfinished_history_only");
                "streaming"
            }
            _ => bail!("unknown turn state"),
        };
        if r.get::<_, bool>(7)? {
            budget.warnings.insert("reply_issue_details_omitted");
        }
        let model: Option<String> = r.get(4)?;
        if model.is_none() {
            budget.warnings.insert("local_demo_source_not_exported");
        }
        let asked = read_ms(r, 5)?;
        let reply = read_ms(r, 6)?;
        if asked.is_none() || reply.is_none() {
            budget.warnings.insert("unknown_timestamps_as_zero");
        }
        let (asked, reply) = (asked.unwrap_or(0), reply.unwrap_or(0));
        let mut citations = Vec::new();
        while next_ref.as_ref().is_some_and(|(n, _)| *n == turn_id) {
            ensure!(citations.len() < MAX_CITATIONS_PER_MESSAGE, "limit");
            if let Some((_, c)) = next_ref.take() {
                citations.push(c);
            }
            next_ref = refs.next().transpose()?;
        }
        if !citations.is_empty() {
            budget.warnings.insert("citation_links_not_restored");
        }
        for (suffix, role, status, time, body, model, citations) in [
            ("q", "user", "done", asked, q, None, Vec::new()),
            ("a", "assistant", status, reply, a, model, citations),
        ] {
            let message = PortableMessage {
                id: format!("rsfl-{id}-{turn_id}-{suffix}"),
                role: role.into(),
                status: status.into(),
                timestamp: time,
                content: body.into(),
                response_text: None,
                provider_id: None,
                model,
                citations,
            };
            budget.message(&message)?;
            out.push(message);
        }
        *updated = Some(updated.unwrap_or(0).max(asked).max(reply));
    }
    Ok(())
}

// Multiple confirmed imports of the same file legitimately have identical
// source IDs. The codec requires unique message/chat owners before producing
// its fresh external copy IDs. Keep a unique original ID wherever possible.
fn unique_copy_owners(chats: &mut [PortableChat]) {
    let mut reserved = HashSet::new();
    for c in chats.iter() {
        reserved.insert(c.id.clone());
        for m in &c.messages {
            reserved.insert(m.id.clone());
            reserved.extend(m.citations.iter().map(|r| r.id.clone()));
        }
    }
    let mut seen = HashSet::new();
    let mut n = 0;
    for c in chats {
        for id in std::iter::once(&mut c.id).chain(c.messages.iter_mut().map(|m| &mut m.id)) {
            if seen.insert(id.clone()) {
                continue;
            }
            loop {
                n += 1;
                let candidate = format!("rsfl-local-copy-{n}");
                if reserved.insert(candidate.clone()) {
                    *id = candidate;
                    break;
                }
            }
        }
    }
}

fn read_ms(row: &rusqlite::Row<'_>, index: usize) -> Result<Option<u64>> {
    Ok(row
        .get::<_, Option<i64>>(index)?
        .map(u64::try_from)
        .transpose()?)
}
