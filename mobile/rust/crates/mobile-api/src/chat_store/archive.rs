//! Imported messages are inert records, not executable provider turns. Keep
//! the codec's typed projection, never the source envelope or provider data.
use std::collections::HashSet;

use anyhow::{Result, bail, ensure};
use islemind_core::portable_chat::{
    MAX_CHATS, MAX_FILE_BYTES, MAX_MESSAGES, PortableChat, PortableMessage,
};
use rusqlite::{TransactionBehavior, params};

use super::{ChatPhase, ChatStore, ChatTurn};
use crate::api::chat::{ArchiveExchange, ArchivedCitation, ArchivedLine};

mod export;
#[cfg(test)]
mod tests;

impl ChatStore {
    pub(crate) fn current_workspace(&self) -> Result<String> {
        Ok(self
            .0
            .query_row("SELECT workspace_id FROM chat_view WHERE id=1", [], |r| {
                r.get(0)
            })?)
    }

    pub(crate) fn has_archived_history(&self, conversation: &str) -> Result<bool> {
        Ok(self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM archived_messages WHERE conversation_id=?1)",
            [conversation],
            |r| r.get(0),
        )?)
    }

    // Only adjacent user/assistant pairs can be carried over. Bound the scan,
    // and do not bring across citations, alternate replies or unfinished turns.
    pub(crate) fn archive_exchanges(&self, conversation: &str) -> Result<Vec<ArchiveExchange>> {
        let mut stmt = self.0.prepare_cached(
            "SELECT m.safe_message FROM archived_messages m
             JOIN conversations c ON c.id=m.conversation_id
             JOIN chat_view v ON v.id=1 AND c.workspace_id=v.workspace_id AND c.id=v.conversation_id
             WHERE c.id=?1 ORDER BY m.display_id DESC LIMIT 24",
        )?;
        let mut rows = stmt.query([conversation])?;
        let mut exchanges = Vec::new();
        let mut remaining = 8 * 1024;
        let mut previous_answer: Option<String> = None;
        while exchanges.len() < 3 {
            let Some(row) = rows.next()? else { break };
            let json = row.get_ref(0)?.as_str()?;
            ensure!(json.len() <= MAX_FILE_BYTES, "limit");
            let line: PortableMessage = serde_json::from_str(json)?;
            let newer = previous_answer.take();
            if line.status != "done" {
                continue;
            }
            if line.role == "assistant" {
                let text = line.response_text.unwrap_or(line.content);
                if reviewable(&text, remaining) {
                    previous_answer = Some(text);
                }
            } else if line.role == "user"
                && let Some(answer) = newer
                && reviewable(&line.content, remaining - answer.len())
            {
                remaining -= line.content.len() + answer.len();
                exchanges.push(ArchiveExchange {
                    question: line.content,
                    answer,
                });
            }
        }
        exchanges.reverse();
        Ok(exchanges)
    }

    /// A flag per incoming chat, in backup order. Identity, not body equality.
    pub(crate) fn import_conflicts(&self, chats: &[PortableChat]) -> Result<Vec<bool>> {
        ensure!(chats.len() <= MAX_CHATS, "limit");
        let workspace = self.current_workspace()?;
        let mut query = self.0.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1 AND workspace_id=?2)
             OR EXISTS(SELECT 1 FROM archived_chats a JOIN conversations c ON c.id=a.conversation_id
                       WHERE a.source_id=?1 AND c.workspace_id=?2)",
        )?;
        chats
            .iter()
            .map(|c| Ok(query.query_row(params![c.id, workspace], |r| r.get(0))?))
            .collect()
    }

    pub(crate) fn import_chats(&mut self, chats: &[PortableChat]) -> Result<()> {
        ensure!(chats.len() <= MAX_CHATS, "limit");
        let workspace = self.current_workspace()?;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut ids = HashSet::new();
        let mut messages = 0usize;
        let mut bytes = MAX_FILE_BYTES;
        {
            let mut insert = tx.prepare(
                "INSERT INTO archived_messages(conversation_id,display_id,safe_message) VALUES(?1,?2,?3)"
            )?;
            for chat in chats {
                ensure!(ids.insert(&chat.id), "duplicate_id");
                charge(&mut bytes, chat.id.len())?;
                charge(&mut bytes, chat.title.len())?;
                ensure!(chat.messages.len() <= MAX_MESSAGES - messages, "limit");
                messages += chat.messages.len();
                let created = i64::try_from(chat.created_at)?;
                let updated = i64::try_from(chat.updated_at)?;
                let id: String = tx.query_row(
                    "INSERT INTO conversations(workspace_id,title,created_ms) VALUES(?1,?2,?3) RETURNING id",
                    params![workspace,chat.title,created], |r| r.get(0),
                )?;
                tx.execute(
                    "INSERT INTO archived_chats(conversation_id,source_id,created_ms,updated_ms) VALUES(?1,?2,?3,?4)",
                    params![id,chat.id,created,updated]
                )?;
                if let Some(route) = &chat.routing_snapshot {
                    let json = serde_json::to_string(route)?;
                    charge(&mut bytes, json.len())?;
                    crate::model_routes::portable::park(&tx, &id, &json)?;
                }
                for (index, msg) in chat.messages.iter().enumerate() {
                    ensure!(ids.insert(&msg.id), "duplicate_id");
                    message_cost(&mut bytes, msg)?;
                    let display_id = index as i32 - chat.messages.len() as i32;
                    insert.execute(params![id, display_id, serde_json::to_string(msg)?])?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub(super) fn append_archived_page(
        &self,
        conversation: &str,
        before: i64,
        limit: usize,
        out: &mut Vec<ChatTurn>,
    ) -> Result<()> {
        let mut stmt = self.0.prepare_cached(
            "SELECT m.display_id,m.safe_message FROM archived_messages m JOIN conversations c ON c.id=m.conversation_id
             WHERE c.id=?1 AND c.workspace_id=(SELECT workspace_id FROM chat_view WHERE id=1)
             AND m.display_id<?2 ORDER BY m.display_id DESC LIMIT ?3",
        )?;
        let mut rows = stmt.query(params![conversation, before, limit as i64])?;
        while let Some(row) = rows.next()? {
            let json = row.get_ref(1)?.as_str()?;
            ensure!(json.len() <= MAX_FILE_BYTES, "limit");
            let m: PortableMessage = serde_json::from_str(json)?;
            let assistant = match m.role.as_str() {
                "assistant" => true,
                "user" => false,
                _ => bail!("unsupported archive role"),
            };
            let (phase, issue) = match m.status.as_str() {
                "done" => (ChatPhase::Completed, None),
                "cancelled" => (ChatPhase::Stopped, None),
                "error" => (ChatPhase::Interrupted, Some("archive_error".into())),
                "sending" | "streaming" => {
                    (ChatPhase::Interrupted, Some("archive_unfinished".into()))
                }
                _ => bail!("unsupported archive status"),
            };
            let (question, answer) = if assistant {
                // The legacy reader uses `responseText ?? content`. Even an
                // explicitly blank selection must not expose a hidden alternative.
                (String::new(), m.response_text.unwrap_or(m.content))
            } else {
                (m.content, String::new())
            };
            out.push(ChatTurn {
                id: row.get(0)?,
                conversation_id: conversation.into(),
                question,
                answer,
                model_id: m.model,
                phase,
                issue,
                sources: None,
                standby_confirmation: None,
                archived: Some(ArchivedLine {
                    is_assistant: assistant,
                    citations: m
                        .citations
                        .into_iter()
                        .map(|c| ArchivedCitation {
                            title: c.title,
                            excerpt: c.excerpt,
                        })
                        .collect(),
                }),
            });
        }
        Ok(())
    }
}

fn reviewable(text: &str, remaining: usize) -> bool {
    text.len() <= remaining && !text.trim().is_empty() && !text.contains('\0')
}

fn charge(left: &mut usize, n: usize) -> Result<()> {
    ensure!(n <= *left, "limit");
    *left -= n;
    Ok(())
}

fn message_cost(left: &mut usize, m: &PortableMessage) -> Result<()> {
    for s in [&m.id, &m.role, &m.status, &m.content]
        .into_iter()
        .chain(m.response_text.iter())
        .chain(m.provider_id.iter())
        .chain(m.model.iter())
    {
        charge(left, s.len())?;
    }
    for c in &m.citations {
        for s in [&c.id, &c.kind, &c.title]
            .into_iter()
            .chain(c.excerpt.iter())
        {
            charge(left, s.len())?;
        }
    }
    Ok(())
}
