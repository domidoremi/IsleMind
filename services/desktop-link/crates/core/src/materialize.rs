//! Append-only message chunks keep streaming writes linear in the incoming text size.
use crate::{protocol::*, store::Store};
use anyhow::{ensure, Context, Result};
use prost::Message;
use rusqlite::{params, Transaction};
use sha2::{Digest, Sha256};

pub(crate) fn apply(
    tx: &Transaction<'_>,
    session: &str,
    epoch: &str,
    event: &RuntimeEvent,
) -> Result<()> {
    match event.event.as_ref().context("event")? {
        runtime_event::Event::MessageItemCreated(v) => {
            ensure!(
                v.utf8_content.len() <= 16 * 1024
                    && std::str::from_utf8(&v.utf8_content).is_ok()
                    && matches!(v.role, 1 | 2),
                "created message bounds"
            );
            let ordinal: u64 = tx.query_row(
                "SELECT coalesce(max(ordinal),0)+1 FROM items WHERE session=?",
                [session],
                |r| r.get(0),
            )?;
            let item = MaterializedItem {
                item_id: v.item_id.clone(),
                runtime_epoch: epoch.into(),
                item_revision: 1,
                history_ordinal: ordinal,
                turn_id: v.turn_id.clone(),
                content: Some(materialized_item::Content::Message(
                    MessageContentSnapshot {
                        role: v.role,
                        command_id: if v.command_id.is_empty() {
                            None
                        } else {
                            Some(v.command_id.clone())
                        },
                        total_utf8_bytes: v.utf8_content.len() as u64,
                        content_available: true,
                        ..Default::default()
                    },
                )),
            };
            tx.execute(
                "INSERT INTO items(session,id,epoch,ordinal,body) VALUES(?,?,?,?,?)",
                params![session, v.item_id, epoch, ordinal, item.encode_to_vec()],
            )?;
            if !v.utf8_content.is_empty() {
                tx.execute(
                    "INSERT INTO chunks VALUES(?,?,?,?)",
                    params![session, v.item_id, 0, v.utf8_content],
                )?;
            }
        }
        runtime_event::Event::MessageDelta(v) => {
            ensure!(
                v.utf8_delta.len() <= 16 * 1024 && std::str::from_utf8(&v.utf8_delta).is_ok(),
                "delta bounds"
            );
            let mut item = load(tx, session, &v.item_id)?;
            ensure!(item.runtime_epoch == epoch, "message epoch");
            let Some(materialized_item::Content::Message(ref mut m)) = item.content else {
                anyhow::bail!("message required");
            };
            ensure!(
                !m.terminal
                    && m.total_utf8_bytes == v.byte_offset
                    && v.byte_offset + v.utf8_delta.len() as u64 <= 16 * 1024 * 1024,
                "message offset or size"
            );
            tx.execute(
                "INSERT INTO chunks VALUES(?,?,?,?)",
                params![session, v.item_id, v.byte_offset, v.utf8_delta],
            )?;
            m.total_utf8_bytes += v.utf8_delta.len() as u64;
            item.item_revision += 1;
            tx.execute(
                "UPDATE items SET body=? WHERE session=? AND id=?",
                params![item.encode_to_vec(), session, v.item_id],
            )?;
        }
        runtime_event::Event::ItemCompleted(v) => {
            let mut item = load(tx, session, &v.item_id)?;
            let Some(materialized_item::Content::Message(ref mut m)) = item.content else {
                anyhow::bail!("message required");
            };
            ensure!(
                item.runtime_epoch == epoch
                    && m.total_utf8_bytes == v.total_utf8_bytes
                    && v.final_content_digest.len() == 32,
                "completed message binding"
            );
            let (_, digest) = read(tx, session, &v.item_id, v.total_utf8_bytes, 0, 0)?;
            ensure!(digest == v.final_content_digest, "message digest mismatch");
            m.terminal = true;
            m.content_digest = digest;
            item.item_revision += 1;
            tx.execute(
                "UPDATE items SET body=? WHERE session=? AND id=?",
                params![item.encode_to_vec(), session, v.item_id],
            )?;
        }
        _ => {}
    }
    Ok(())
}
fn load(db: &rusqlite::Connection, session: &str, item: &str) -> Result<MaterializedItem> {
    let bytes: Vec<u8> = db.query_row(
        "SELECT body FROM items WHERE session=? AND id=?",
        params![session, item],
        |r| r.get(0),
    )?;
    Ok(MaterializedItem::decode(bytes.as_slice())?)
}
fn read(
    db: &rusqlite::Connection,
    session: &str,
    item: &str,
    total: u64,
    offset: u64,
    max: usize,
) -> Result<(Vec<u8>, Vec<u8>)> {
    ensure!(offset <= total && max <= 16 * 1024, "content range");
    let mut stmt = db.prepare(
        "SELECT offset,body FROM chunks WHERE session=? AND item=? AND offset<? ORDER BY offset",
    )?;
    let mut rows = stmt.query(params![session, item, total])?;
    let mut hasher = Sha256::new();
    let mut position = 0;
    let mut output = vec![];
    while let Some(row) = rows.next()? {
        let start: u64 = row.get(0)?;
        let bytes: Vec<u8> = row.get(1)?;
        ensure!(start == position, "content gap");
        let size = (total - position).min(bytes.len() as u64) as usize;
        hasher.update(&bytes[..size]);
        if max > 0 && position + size as u64 > offset && output.len() < max {
            let begin = offset.saturating_sub(position) as usize;
            let n = (size - begin).min(max - output.len());
            output.extend_from_slice(&bytes[begin..begin + n]);
        }
        position += size as u64;
    }
    ensure!(position == total, "content unavailable");
    while std::str::from_utf8(&output).is_err() {
        ensure!(!output.is_empty(), "invalid content offset");
        output.pop();
    }
    Ok((output, hasher.finalize().to_vec()))
}
fn slice(
    db: &rusqlite::Connection,
    session: &str,
    item: &str,
    total: u64,
    offset: u64,
    max: usize,
) -> Result<Vec<u8>> {
    ensure!(
        offset <= total && (4..=16384).contains(&max),
        "content range"
    );
    let end = total.min(offset + max as u64);
    let mut stmt=db.prepare("SELECT offset,body FROM chunks WHERE session=?1 AND item=?2 AND offset>=coalesce((SELECT max(offset) FROM chunks WHERE session=?1 AND item=?2 AND offset<=?3),0) AND offset<?4 ORDER BY offset")?;
    let mut rows = stmt.query(params![session, item, offset, end])?;
    let mut output = vec![];
    let mut position = offset;
    while let Some(row) = rows.next()? {
        let start: u64 = row.get(0)?;
        let bytes: Vec<u8> = row.get(1)?;
        ensure!(
            start <= position && start + bytes.len() as u64 > position,
            "content gap"
        );
        let begin = (position - start) as usize;
        let n = ((end - position) as usize).min(bytes.len() - begin);
        output.extend_from_slice(&bytes[begin..begin + n]);
        position += n as u64;
    }
    ensure!(position == end, "content unavailable");
    while std::str::from_utf8(&output).is_err() {
        ensure!(!output.is_empty(), "invalid UTF8 content boundary");
        output.pop();
    }
    Ok(output)
}
impl Store {
    /// Immutable metadata for a bounded read view. Content remains append-only in chunks.
    pub fn history_metadata(&self, session: &str) -> Result<Vec<MaterializedItem>> {
        let mut stmt = self
            .events
            .prepare("SELECT body FROM items WHERE session=? ORDER BY ordinal DESC LIMIT 10001")?;
        let bytes = stmt
            .query_map([session], |r| r.get::<_, Vec<u8>>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        ensure!(
            bytes.len() <= 10000 && bytes.iter().map(Vec::len).sum::<usize>() <= 4 * 1024 * 1024,
            "history view limit"
        );
        bytes
            .into_iter()
            .map(|b| Ok(MaterializedItem::decode(b.as_slice())?))
            .collect()
    }
    pub fn hydrate_item(&self, session: &str, item: &MaterializedItem) -> Result<MaterializedItem> {
        let mut item = item.clone();
        if let Some(materialized_item::Content::Message(m)) = item.content.as_mut() {
            if !m.content_available {
                return Ok(item);
            }
            if m.content_digest.len() == 32 {
                m.utf8_prefix = slice(
                    &self.events,
                    session,
                    &item.item_id,
                    m.total_utf8_bytes,
                    0,
                    4096,
                )?;
                return Ok(item);
            }
            let (prefix, digest) = read(
                &self.events,
                session,
                &item.item_id,
                m.total_utf8_bytes,
                0,
                4096,
            )?;
            m.utf8_prefix = prefix;
            m.content_digest = digest;
        }
        Ok(item)
    }
    pub fn materialized(
        &self,
        session: &str,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Vec<MaterializedItem>> {
        ensure!((1..=32).contains(&limit), "history page size");
        let mut stmt = self.events.prepare(
            "SELECT body FROM items WHERE session=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?",
        )?;
        let bytes = stmt
            .query_map(
                params![session, before.unwrap_or(i64::MAX as u64), limit],
                |r| r.get::<_, Vec<u8>>(0),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let mut items = vec![];
        let mut budget = 0;
        for bytes in bytes {
            let mut item = MaterializedItem::decode(bytes.as_slice())?;
            if let Some(materialized_item::Content::Message(m)) = item.content.as_mut() {
                let (prefix, digest) = read(
                    &self.events,
                    session,
                    &item.item_id,
                    m.total_utf8_bytes,
                    0,
                    4096,
                )?;
                m.utf8_prefix = prefix;
                m.content_digest = digest;
            }
            budget += item.encoded_len();
            if budget > PAGE_LIMIT - 2048 {
                break;
            }
            items.push(item);
        }
        Ok(items)
    }
    pub fn item_content(
        &self,
        session: &str,
        item: &MaterializedItem,
        offset: u64,
        max: usize,
    ) -> Result<ItemContentPage> {
        let Some(materialized_item::Content::Message(m)) = item.content.as_ref() else {
            anyhow::bail!("message required");
        };
        ensure!(m.content_digest.len() == 32, "content view digest");
        ensure!(
            m.content_available,
            "message content no longer retained; refresh history"
        );
        let content = slice(
            &self.events,
            session,
            &item.item_id,
            m.total_utf8_bytes,
            offset,
            max,
        )?;
        Ok(ItemContentPage {
            session_id: session.into(),
            item_id: item.item_id.clone(),
            runtime_epoch: item.runtime_epoch.clone(),
            item_revision: item.item_revision,
            byte_offset: offset,
            utf8_content: content,
            total_utf8_bytes: m.total_utf8_bytes,
            content_digest: m.content_digest.clone(),
            ..Default::default()
        })
    }
}
