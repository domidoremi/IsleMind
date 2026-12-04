//! Bounded fixed read views; changing text cannot alter an already issued content cursor.
use anyhow::{ensure, Context, Result};
use desktop_link_core::{
    authority::{Authority, Peer},
    new_id, unix_ms,
};
use desktop_link_protocol::*;
use prost::Message;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

const HISTORY_VIEW_TTL: Duration = Duration::from_secs(120);

struct View {
    reader: String,
    session: String,
    grant: u64,
    deadline: Instant,
    expires_at: u64,
    items: Vec<MaterializedItem>,
}
#[derive(Default)]
pub struct Views {
    views: HashMap<String, View>,
}
fn reader(p: &Peer) -> String {
    format!("{}:{}", p.device, p.epoch)
}
impl Views {
    pub fn history(
        &mut self,
        a: &Authority,
        p: &Peer,
        q: &ReadSessionHistory,
    ) -> Result<SessionHistoryPage> {
        ensure!((1..=32).contains(&q.page_size), "history page size");
        a.readable_snapshot(p, &q.session_id)?;
        self.views.retain(|_, v| v.deadline > Instant::now());
        let owner = reader(p);
        let grant = a.grant_revision(p)?;
        if !q.replaces_history_view_id.is_empty() {
            ensure!(
                q.before_page_cursor.is_empty(),
                "read view replacement requires first page"
            );
            if let Some(v) = self.views.get(&q.replaces_history_view_id) {
                ensure!(
                    v.reader == owner && v.session == q.session_id,
                    "foreign read view"
                );
                self.views.remove(&q.replaces_history_view_id);
            }
        }
        let (id, offset) = if q.before_page_cursor.is_empty() {
            ensure!(
                self.views.len() < 16
                    && self.views.values().filter(|v| v.reader == owner).count() < 4,
                "read view quota"
            );
            let items = a.store.history_metadata(&q.session_id)?;
            ensure!(
                self.views
                    .values()
                    .map(|v| v.items.iter().map(Message::encoded_len).sum::<usize>())
                    .sum::<usize>()
                    + items.iter().map(Message::encoded_len).sum::<usize>()
                    <= 16 * 1024 * 1024,
                "read view memory quota"
            );
            let id = new_id();
            let expires_at = unix_ms() + HISTORY_VIEW_TTL.as_millis() as u64;
            self.views.insert(
                id.clone(),
                View {
                    reader: owner.clone(),
                    session: q.session_id.clone(),
                    grant,
                    deadline: Instant::now() + HISTORY_VIEW_TTL,
                    expires_at,
                    items,
                },
            );
            (id, 0)
        } else {
            let (id, token) = q
                .before_page_cursor
                .split_once(':')
                .context("history cursor")?;
            ensure!(!token.is_empty(), "history cursor token");
            let offset = a.cursors.offset(
                token,
                &owner,
                &format!("history:{}:{id}", q.session_id),
                &grant.to_string(),
            )?;
            (id.to_owned(), offset)
        };
        let v = self.views.get_mut(&id).context("history view expired")?;
        ensure!(
            v.reader == owner
                && v.session == q.session_id
                && v.grant == grant
                && offset <= v.items.len(),
            "history view binding"
        );
        let mut page = SessionHistoryPage {
            session_id: q.session_id.clone(),
            request_nonce: q.request_nonce.clone(),
            history_view_id: id.clone(),
            ..Default::default()
        };
        for index in offset..(offset + q.page_size as usize).min(v.items.len()) {
            let mut item = a.store.hydrate_item(&v.session, &v.items[index])?;
            if let (
                Some(materialized_item::Content::Message(hydrated)),
                Some(materialized_item::Content::Message(metadata)),
            ) = (&item.content, &mut v.items[index].content)
            {
                metadata.content_digest = hydrated.content_digest.clone();
            }
            if let Some(materialized_item::Content::Message(m)) = item.content.as_mut() {
                if (m.utf8_prefix.len() as u64) < m.total_utf8_bytes {
                    m.next_content_cursor = format!(
                        "{id}:{index}:{}",
                        a.cursors.issue(
                            &owner,
                            &format!("content:{}:{id}:{index}", v.session),
                            &grant.to_string(),
                            m.utf8_prefix.len()
                        )?
                    );
                }
            }
            page.items.push(item);
            if page.encoded_len() > PAGE_LIMIT - 2048 {
                page.items.pop();
                break;
            }
        }
        let end = offset + page.items.len();
        ensure!(
            end > offset || end == v.items.len(),
            "history item too large"
        );
        page.history_complete = end == v.items.len();
        if !page.history_complete {
            page.next_before_page_cursor = format!(
                "{id}:{}",
                a.cursors.issue_expiring_at(
                    &owner,
                    &format!("history:{}:{id}", v.session),
                    &grant.to_string(),
                    end,
                    v.expires_at,
                )?
            );
        }
        Ok(page)
    }
    pub fn content(&self, a: &Authority, p: &Peer, q: &ReadItemContent) -> Result<ItemContentPage> {
        ensure!((4..=16384).contains(&q.max_bytes), "content page size");
        a.readable_snapshot(p, &q.session_id)?;
        let mut parts = q.content_cursor.splitn(3, ':');
        let id = parts.next().context("view")?;
        let index: usize = parts.next().context("item")?.parse()?;
        let token = parts.next().context("cursor")?;
        let v = self.views.get(id).context("content view expired")?;
        let owner = reader(p);
        let grant = a.grant_revision(p)?;
        ensure!(
            v.deadline > Instant::now()
                && v.reader == owner
                && v.session == q.session_id
                && v.grant == grant,
            "content view binding"
        );
        let offset = a.cursors.offset(
            token,
            &owner,
            &format!("content:{}:{id}:{index}", v.session),
            &grant.to_string(),
        )?;
        let item = a
            .store
            .hydrate_item(&v.session, v.items.get(index).context("content item")?)?;
        let mut page =
            a.store
                .item_content(&v.session, &item, offset as u64, q.max_bytes as usize)?;
        page.request_nonce = q.request_nonce.clone();
        let end = offset + page.utf8_content.len();
        ensure!(
            end > offset || end as u64 == page.total_utf8_bytes,
            "empty content page"
        );
        if (end as u64) < page.total_utf8_bytes {
            page.next_content_cursor = format!(
                "{id}:{index}:{}",
                a.cursors.issue(
                    &owner,
                    &format!("content:{}:{id}:{index}", v.session),
                    &grant.to_string(),
                    end
                )?
            );
        }
        Ok(page)
    }
}

pub fn snapshot(a: &Authority, p: &Peer, id: &str) -> Result<SessionSnapshot> {
    let mut s = a.readable_snapshot(p, id)?;
    let controls = std::mem::take(&mut s.pending_controls);
    s.pending_controls_complete = true;
    s.next_pending_controls_cursor.clear();
    for c in &controls {
        s.pending_controls.push(c.clone());
        if s.encoded_len() > PAGE_LIMIT - 2048 {
            s.pending_controls.pop();
            break;
        }
    }
    if s.pending_controls.len() < controls.len() {
        s.pending_controls_complete = false;
        s.next_pending_controls_cursor = a.cursors.issue(
            &reader(p),
            &format!("controls:{id}"),
            &s.control_revision.to_string(),
            s.pending_controls.len(),
        )?;
    }
    Ok(s)
}
pub fn pending(a: &Authority, p: &Peer, q: &ReadPendingControls) -> Result<PendingControlsPage> {
    let s = a.readable_snapshot(p, &q.session_id)?;
    ensure!(
        (1..=32).contains(&q.page_size) && q.expected_control_revision == s.control_revision,
        "stale control view"
    );
    let owner = reader(p);
    let query = format!("controls:{}", q.session_id);
    let rev = s.control_revision.to_string();
    let offset = a.cursors.offset(&q.page_cursor, &owner, &query, &rev)?;
    ensure!(offset <= s.pending_controls.len(), "control cursor");
    let mut page = PendingControlsPage {
        session_id: q.session_id.clone(),
        control_revision: s.control_revision,
        request_nonce: q.request_nonce.clone(),
        ..Default::default()
    };
    for c in s
        .pending_controls
        .iter()
        .skip(offset)
        .take(q.page_size as usize)
    {
        page.controls.push(c.clone());
        if page.encoded_len() > PAGE_LIMIT - 2048 {
            page.controls.pop();
            break;
        }
    }
    let end = offset + page.controls.len();
    page.complete = end == s.pending_controls.len();
    if !page.complete {
        page.next_page_cursor = a.cursors.issue(&owner, &query, &rev, end)?;
    }
    Ok(page)
}
