use std::{io, path::Path};

use anyhow::{Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};

use crate::api::chat::{ChatPhase, ChatTurn, ConversationSummary};
use crate::api::gateway::{GatewayConnection, GatewayCredentialSlot, GatewayModel};

mod archive;
mod credentials;
mod schema;

const APPLICATION_ID: i32 = 0x49535253; // ISRS
pub(crate) const SCHEMA_VERSION: i32 = 28;
const PAGE: i32 = 40;

pub(crate) struct ChatStore(Connection);

pub(crate) const CONTEXT_BYTES: usize = 32 * 1024;

impl ChatStore {
    /// Called when attaching the process to its private database, not on each
    /// view subscription. No worker from an earlier process can still produce.
    pub(crate) fn open(path: &Path) -> Result<Self> {
        ensure!(path.is_absolute(), "expected a private absolute path");
        let mut db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        // A single serialized writer needs no concurrent-reader WAL machinery.
        db.pragma_update(None, "synchronous", "FULL")?;
        db.pragma_update(None, "foreign_keys", "ON")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owner: i32 = tx.pragma_query_value(None, "application_id", |r| r.get(0))?;
        let version: i32 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        match (owner, version) {
            (0, 0) => {
                let empty: bool = tx.query_row(
                    "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)",
                    [],
                    |row| row.get(0),
                )?;
                ensure!(empty, "unrecognized database");
                tx.execute_batch(
                    "CREATE TABLE turns (
                        id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 2147483647),
                        question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 4000),
                        answer TEXT NOT NULL DEFAULT '',
                        phase TEXT NOT NULL CHECK(phase IN ('running','completed','stopped','interrupted'))
                     ) STRICT;
                     CREATE UNIQUE INDEX single_running_turn ON turns(phase) WHERE phase='running';",
                )?;
                tx.pragma_update(None, "application_id", APPLICATION_ID)?;
                tx.pragma_update(None, "user_version", 1)?;
            }
            (APPLICATION_ID, 1..=SCHEMA_VERSION) => {}
            _ => bail!("unsupported chat database"),
        }
        if version < 2 {
            // Existing rows intentionally have no destination. They remain
            // readable, but can never form part of a request to a gateway.
            tx.execute_batch(
                "ALTER TABLE turns ADD COLUMN gateway TEXT;
                 ALTER TABLE turns ADD COLUMN model TEXT;
                 ALTER TABLE turns ADD COLUMN issue TEXT;
                 CREATE TABLE connection (
                    id INTEGER PRIMARY KEY CHECK (id=1), base_url TEXT NOT NULL,
                    model TEXT NOT NULL, context_after INTEGER NOT NULL
                 ) STRICT;
                 CREATE INDEX turns_context ON turns(gateway,model,id) WHERE phase='completed';",
            )?;
            tx.pragma_update(None, "user_version", 2)?;
        }
        if version < 3 {
            schema::migrate_v3(&tx)?;
        }
        if version < 4 {
            schema::migrate_v4(&tx, version == 0)?;
        }
        if version < 5 {
            crate::library_store::migrate(&tx)?;
        }
        if version < 6 {
            schema::migrate_v6(&tx)?;
        }
        if version < 7 {
            schema::migrate_v7(&tx)?;
        }
        if version < 8 {
            crate::agent_store::migrate(&tx)?;
            tx.pragma_update(None, "user_version", 8)?;
        }
        if version < 9 {
            schema::migrate_v9(&tx)?;
        }
        if version < 10 {
            crate::workspace_agent_store::migrate(&tx)?;
            crate::model_library::migrate_native_tools(&tx)?;
            tx.pragma_update(None, "user_version", 10)?;
        }
        if version < 11 {
            crate::workspace_agent_store::migrate_notes(&tx)?;
            tx.pragma_update(None, "user_version", 11)?;
        }
        if version < 12 {
            crate::model_routes::portable::migrate(&tx)?;
            tx.pragma_update(None, "user_version", 12)?;
        }
        if version < 13 {
            crate::workspace_assistants::migrate(&tx)?;
            tx.pragma_update(None, "user_version", 13)?;
        }
        if version < 14 {
            crate::model_routes::group::migrate(&tx)?;
            tx.pragma_update(None, "user_version", 14)?;
        }
        if version < 15 {
            crate::workspace_assistants::migrate_target(&tx)?;
            tx.pragma_update(None, "user_version", 15)?;
        }
        if version < 16 {
            credentials::migrate(&tx)?;
            tx.pragma_update(None, "user_version", 16)?;
        }
        if version < 17 {
            crate::workspace_skills::migrate(&tx)?;
            tx.pragma_update(None, "user_version", 17)?;
        }
        if version < 18 {
            crate::model_library::migrate_selection(&tx)?;
            tx.pragma_update(None, "user_version", 18)?;
        }
        if version < 19 {
            crate::workspace_agent_store::migrate_answer_note(&tx)?;
            tx.pragma_update(None, "user_version", 19)?;
        }
        if version < 20 {
            crate::workspace_agent_store::migrate_search_suggestion(&tx)?;
            tx.pragma_update(None, "user_version", 20)?;
        }
        if version < 21 {
            crate::workspace_agent_store::migrate_brief(&tx)?;
            tx.pragma_update(None, "user_version", 21)?;
        }
        if version < 22 {
            crate::model_library::migrate_favorites(&tx)?;
            tx.pragma_update(None, "user_version", 22)?;
        }
        if version < 23 {
            crate::workspace_agent_store::migrate_brief_document(&tx)?;
            tx.pragma_update(None, "user_version", 23)?;
        }
        if version < 24 {
            crate::workspace_agent_store::migrate_follow_up(&tx)?;
            tx.pragma_update(None, "user_version", 24)?;
        }
        if version < 26 {
            crate::workspace_agent_store::migrate_two_notes(&tx, version == 25)?;
            tx.pragma_update(None, "user_version", 26)?;
        }
        if version < 27 {
            crate::model_library::migrate_aliases(&tx)?;
            tx.pragma_update(None, "user_version", 27)?;
        }
        if version < 28 {
            crate::workspace_agent_store::migrate_document_rename(&tx)?;
            tx.pragma_update(None, "user_version", 28)?;
        }
        crate::agent_store::recover(&tx)?;
        crate::workspace_agent_store::recover(&tx)?;
        tx.execute(
            "UPDATE turns SET phase='interrupted' WHERE phase='running'",
            [],
        )?;
        tx.commit()?;
        Ok(Self(db))
    }

    pub(crate) fn sql(&mut self) -> &mut Connection {
        &mut self.0
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v23_fixture(&mut self) -> Result<()> {
        crate::workspace_agent_store::remove_document_rename_schema_fixture(&self.0)?;
        crate::model_library::remove_alias_schema_fixture(&self.0)?;
        crate::workspace_agent_store::remove_two_note_schema_fixture(&self.0)?;
        self.0.execute_batch(
            "DROP INDEX workspace_agent_follow_up;
             ALTER TABLE workspace_agent_runs DROP COLUMN follow_up_to;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v22_fixture(&mut self) -> Result<()> {
        self.downgrade_v23_fixture()?;
        self.0.execute_batch(
            "ALTER TABLE workspace_agent_runs DROP COLUMN saved_brief_document_id;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v21_fixture(&mut self) -> Result<()> {
        self.downgrade_v22_fixture()?;
        self.0
            .execute_batch("DROP TABLE gateway_model_favorites;")?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v20_fixture(&mut self) -> Result<()> {
        self.downgrade_v21_fixture()?;
        self.0.execute_batch(
            "ALTER TABLE workspace_agent_runs DROP COLUMN brief_json;
             ALTER TABLE workspace_agent_runs DROP COLUMN output_mode;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v19_fixture(&mut self) -> Result<()> {
        self.downgrade_v20_fixture()?;
        self.0
            .execute_batch("ALTER TABLE workspace_agent_runs DROP COLUMN suggested_query;")?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v18_fixture(&mut self) -> Result<()> {
        self.downgrade_v19_fixture()?;
        self.0
            .execute_batch("ALTER TABLE workspace_agent_runs DROP COLUMN saved_answer_id;")?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v17_fixture(&mut self) -> Result<()> {
        self.downgrade_v18_fixture()?;
        self.0.execute_batch(
            "ALTER TABLE gateway_connections DROP COLUMN explicit_model_selection;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v16_fixture(&mut self) -> Result<()> {
        self.downgrade_v17_fixture()?;
        self.0.execute_batch(
            "DROP TABLE workspace_skills;
             ALTER TABLE workspace_agent_runs DROP COLUMN skill_name;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v15_fixture(&mut self) -> Result<()> {
        self.downgrade_v16_fixture()?;
        self.0.execute_batch(
            "DROP TABLE gateway_credential_removals; DROP TABLE gateway_credential_slots;
             ALTER TABLE gateway_connections DROP COLUMN credential_slot;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v14_fixture(&mut self) -> Result<()> {
        self.downgrade_v15_fixture()?;
        self.0.execute_batch(
            "ALTER TABLE workspace_assistants DROP COLUMN target_model;
             ALTER TABLE workspace_assistants DROP COLUMN target_base;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v13_fixture(&mut self) -> Result<()> {
        self.downgrade_v14_fixture()?;
        self.0.execute_batch(
            "ALTER TABLE gateway_routes DROP COLUMN group_targets;
             ALTER TABLE conversation_routes DROP COLUMN group_targets;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v10_fixture(&mut self) -> Result<()> {
        self.downgrade_v13_fixture()?;
        self.0.execute_batch(
            "DROP TABLE workspace_assistants; DROP TABLE archived_routes;
             DROP TABLE workspace_agent_sources; DROP TABLE workspace_agent_runs;
             ALTER TABLE gateway_models DROP COLUMN native_tools_advertised;
             ALTER TABLE gateway_model_settings DROP COLUMN native_tools_checked_epoch;",
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn downgrade_v9_fixture(&mut self) -> Result<()> {
        self.downgrade_v10_fixture()?;
        self.0.execute_batch(
            "CREATE TABLE connection(id INTEGER PRIMARY KEY CHECK(id=1),base_url TEXT NOT NULL,
               model TEXT NOT NULL,context_after INTEGER NOT NULL) STRICT;
             INSERT INTO connection SELECT d.id,g.base_url,g.model,d.context_after
               FROM gateway_default d JOIN gateway_connections g USING(base_url);
             DROP TABLE gateway_default; DROP TABLE gateway_connections; DROP TABLE turn_dispatch;
             DROP TABLE gateway_model_settings;",
        )?;
        for table in ["gateway_routes", "conversation_routes"] {
            self.0.execute_batch(&format!(
                "ALTER TABLE {table} DROP COLUMN standby_epoch;
                 ALTER TABLE {table} DROP COLUMN standby_allow;
                 ALTER TABLE {table} DROP COLUMN standby_model;
                 ALTER TABLE {table} DROP COLUMN standby_base;"
            ))?;
        }
        Ok(())
    }

    pub(crate) fn random_token(&self) -> Result<String> {
        Ok(self
            .0
            .query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?)
    }

    pub(crate) fn current_conversation(&self) -> Result<String> {
        Ok(self.0.query_row(
            "SELECT conversation_id FROM chat_view WHERE id=1",
            [],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn conversations(&self) -> Result<Vec<ConversationSummary>> {
        let mut stmt = self.0.prepare(
            "SELECT c.id,c.title FROM conversations c
             JOIN chat_view v ON c.workspace_id=v.workspace_id
             WHERE v.id=1 ORDER BY c.rowid DESC",
        )?;
        Ok(stmt
            .query_map([], |r| {
                Ok(ConversationSummary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn create_conversation(&mut self) -> Result<String> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id: String = tx.query_row(
            "INSERT INTO conversations(workspace_id,created_ms)
             SELECT workspace_id,CAST(unixepoch('subsec')*1000 AS INTEGER) FROM chat_view WHERE id=1 RETURNING id",
            [],
            |r| r.get(0),
        )?;
        tx.execute("UPDATE chat_view SET conversation_id=?1 WHERE id=1", [&id])?;
        tx.commit()?;
        Ok(id)
    }

    pub(crate) fn rename_conversation(
        &mut self,
        id: &str,
        expected: &str,
        proposed: &str,
    ) -> Result<ConversationSummary> {
        let title = proposed.trim();
        ensure!(
            !title.is_empty()
                && !proposed.chars().any(char::is_control)
                && title.chars().count() <= 120,
            "invalid_title"
        );
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let summary = tx.query_row(
            "UPDATE conversations SET title=?3,title_user_set=1
             WHERE id=?1 AND title=?2 AND workspace_id=(SELECT workspace_id FROM chat_view WHERE id=1)
             RETURNING id,title",
            params![id, expected, title],
            |r| Ok(ConversationSummary { id: r.get(0)?, title: r.get(1)? }),
        ).optional()?.ok_or_else(|| anyhow::anyhow!("title_changed"))?;
        tx.commit()?;
        Ok(summary)
    }

    pub(crate) fn select_conversation(&self, id: &str) -> Result<()> {
        let selected = self.0.execute(
            "UPDATE chat_view SET conversation_id=?1 WHERE id=1 AND EXISTS (
                SELECT 1 FROM conversations c WHERE c.id=?1 AND c.workspace_id=chat_view.workspace_id)",
            [id],
        )?;
        ensure!(selected == 1, "unknown conversation");
        Ok(())
    }

    pub(crate) fn conversation_title(&self, id: &str) -> Result<String> {
        Ok(self.0.query_row(
            "SELECT c.title FROM conversations c JOIN chat_view v ON c.workspace_id=v.workspace_id
             WHERE v.id=1 AND c.id=?1",
            [id],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn draft(&self, id: &str) -> Result<String> {
        Ok(self.0.query_row(
            "SELECT c.draft FROM conversations c JOIN chat_view v ON c.workspace_id=v.workspace_id
             WHERE v.id=1 AND c.id=?1",
            [id],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn save_draft(&self, id: &str, text: &str) -> Result<()> {
        ensure!(text.len() <= 256 * 1024, "draft_limit");
        let changed = self.0.execute(
            "UPDATE conversations SET draft=?2
             WHERE id=?1 AND workspace_id=(SELECT workspace_id FROM chat_view WHERE id=1)",
            params![id, text],
        )?;
        ensure!(changed == 1, "unknown conversation");
        Ok(())
    }

    pub(crate) fn latest(&self, conversation: &str) -> Result<Vec<ChatTurn>> {
        self.page(conversation, i64::from(i32::MAX) + 1)
    }

    pub(crate) fn older(&self, conversation: &str, before: i32) -> Result<Vec<ChatTurn>> {
        self.page(conversation, i64::from(before))
    }

    fn page(&self, conversation: &str, before: i64) -> Result<Vec<ChatTurn>> {
        let mut rows = if before > 0 {
            self.0.prepare_cached(
                "SELECT t.id,question,answer,phase,model,issue,conversation_id FROM turns t
                 JOIN conversations c ON c.id=t.conversation_id WHERE c.id=?1 AND c.workspace_id=
                 (SELECT workspace_id FROM chat_view WHERE id=1) AND t.id<?2 ORDER BY t.id DESC LIMIT ?3"
            )?.query_map(params![conversation,before,PAGE],turn)?.collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            Vec::new()
        };
        if rows.len() < PAGE as usize {
            let remaining = PAGE as usize - rows.len();
            self.append_archived_page(conversation, before, remaining, &mut rows)?;
        }
        rows.reverse();
        Ok(rows)
    }

    pub(crate) fn get(&self, id: i32) -> Result<ChatTurn> {
        Ok(self.0.query_row(
            "SELECT id,question,answer,phase,model,issue,conversation_id FROM turns WHERE id=?1",
            [id],
            turn,
        )?)
    }

    pub(crate) fn connection(&self) -> Result<Option<GatewayConnection>> {
        Ok(self
            .0
            .query_row(
                "SELECT g.base_url,g.model FROM gateway_default d
                 JOIN gateway_connections g USING(base_url) WHERE d.id=1",
                [],
                |r| {
                    Ok(GatewayConnection {
                        base_url: r.get(0)?,
                        model_id: r.get(1)?,
                    })
                },
            )
            .optional()?)
    }

    pub(crate) fn gateway_connections(&self) -> Result<Vec<GatewayConnection>> {
        let mut stmt = self.0.prepare(
            "SELECT g.base_url,g.model FROM gateway_connections g
             LEFT JOIN gateway_default d USING(base_url) ORDER BY d.id DESC,g.base_url",
        )?;
        Ok(stmt
            .query_map([], |r| {
                Ok(GatewayConnection {
                    base_url: r.get(0)?,
                    model_id: r.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn gateway_profile(&self, base: &str) -> Result<Option<GatewayConnection>> {
        Ok(self
            .0
            .query_row(
                "SELECT model FROM gateway_connections WHERE base_url=?1",
                [base],
                |r| {
                    Ok(GatewayConnection {
                        base_url: base.into(),
                        model_id: r.get(0)?,
                    })
                },
            )
            .optional()?)
    }

    fn save_profile(db: &Connection, binding: &GatewayConnection) -> Result<()> {
        let changed = db.execute(
            "INSERT INTO gateway_connections(base_url,model,context_after)
             SELECT ?1,?2,(SELECT coalesce(max(id),0) FROM turns)
             WHERE (SELECT count(*) FROM gateway_connections)<32
                OR EXISTS(SELECT 1 FROM gateway_connections WHERE base_url=?1)
             ON CONFLICT(base_url) DO UPDATE SET model=excluded.model,context_after=excluded.context_after,
               incarnation=excluded.incarnation",
            params![binding.base_url, binding.model_id],
        )?;
        ensure!(changed == 1, "connection_limit");
        Ok(())
    }

    fn set_default(db: &Connection, base: &str) -> Result<()> {
        db.execute(
            "INSERT OR REPLACE INTO gateway_default VALUES(1,?1,(SELECT coalesce(max(id),0) FROM turns))",
            [base],
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn bind(&self, binding: &GatewayConnection) -> Result<()> {
        Self::save_profile(&self.0, binding)?;
        Self::set_default(&self.0, &binding.base_url)
    }

    pub(crate) fn bind_configuration(
        &mut self,
        binding: &GatewayConnection,
        user_agent: &str,
        rows: &[GatewayModel],
        make_default: bool,
        new_credential: Option<&GatewayCredentialSlot>,
    ) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM gateway_connections WHERE base_url=?1)",
            [&binding.base_url],
            |row| row.get(0),
        )?;
        if !exists {
            // An older build may have removed the profile without clearing route consent.
            credentials::revoke_standby_consent(&tx, &binding.base_url)?;
        }
        Self::save_profile(&tx, binding)?;
        if let Some(slot) = new_credential {
            credentials::insert(&tx, &binding.base_url, slot)?;
            credentials::set_active(&tx, &binding.base_url, &slot.id)?;
        }
        if make_default {
            Self::set_default(&tx, &binding.base_url)?;
        }
        crate::model_library::refresh(&tx, &binding.base_url, rows)?;
        Self::write_user_agent(&tx, &binding.base_url, user_agent)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn update_user_agent(
        &mut self,
        base: &str,
        user_agent: &str,
        rows: &[GatewayModel],
    ) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure!(
            tx.execute(
                "UPDATE gateway_connections SET incarnation=lower(hex(randomblob(16))),
                   context_after=(SELECT coalesce(max(id),0) FROM turns) WHERE base_url=?1",
                [base],
            )? == 1,
            "binding"
        );
        crate::model_library::refresh(&tx, base, rows)?;
        Self::write_user_agent(&tx, base, user_agent)?;
        credentials::revoke_standby_consent(&tx, base)?;
        tx.commit()?;
        Ok(())
    }

    fn write_user_agent(db: &Connection, base: &str, user_agent: &str) -> Result<()> {
        if user_agent.is_empty() {
            db.execute("DELETE FROM gateway_user_agents WHERE base_url=?1", [base])?;
        } else {
            db.execute(
                "INSERT INTO gateway_user_agents VALUES(?1,?2) ON CONFLICT(base_url) DO UPDATE SET value=excluded.value",
                params![base, user_agent],
            )?;
        }
        Ok(())
    }

    pub(crate) fn activate_profile(&self, base: &str) -> Result<GatewayConnection> {
        let profile = self
            .gateway_profile(base)?
            .ok_or_else(|| anyhow::anyhow!("binding"))?;
        Self::set_default(&self.0, base)?;
        Ok(profile)
    }

    pub(crate) fn user_agent(&self, base: &str) -> Result<String> {
        Ok(self
            .0
            .query_row(
                "SELECT value FROM gateway_user_agents WHERE base_url=?1",
                [base],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or_default())
    }

    pub(crate) fn unbind(&mut self) -> Result<()> {
        if let Some(profile) = self.connection()? {
            self.remove_profile(&profile.base_url)?;
        }
        Ok(())
    }

    /// Six recent *complete* exchanges at most. Keep question/answer pairs
    /// intact and bound the bytes as well as the row count.
    pub(crate) fn messages(
        &self,
        conversation: &str,
        text: &str,
        binding: &GatewayConnection,
        reserved_bytes: usize,
    ) -> Result<Vec<serde_json::Value>> {
        use serde_json::json;
        let mut stmt = self.0.prepare(
            "SELECT t.question,t.answer FROM turns t
             JOIN conversations c ON t.conversation_id=c.id
             JOIN chat_view v ON v.id=1 AND v.workspace_id=c.workspace_id
             JOIN gateway_connections g ON g.base_url=t.gateway
             LEFT JOIN gateway_default d ON d.id=1
             LEFT JOIN gateway_connections dg ON dg.base_url=d.base_url
             LEFT JOIN conversation_routes r ON r.conversation_id=c.id
             WHERE c.id=?1 AND t.gateway=?2 AND t.model=?3 AND t.phase='completed'
               AND t.model=coalesce(r.model,dg.model) AND t.gateway=coalesce(r.base_url,d.base_url)
               AND t.id>max(g.context_after,coalesce(r.context_after,0),
                 CASE WHEN r.route_id IS NULL THEN coalesce(d.context_after,0) ELSE 0 END)
             ORDER BY t.id DESC LIMIT 6",
        )?;
        let mut rows = stmt.query(params![conversation, binding.base_url, binding.model_id])?;
        let mut remaining = CONTEXT_BYTES.saturating_sub(text.len() + reserved_bytes);
        let mut messages = vec![json!({"role":"user","content":text})];
        while let Some(row) = rows.next()? {
            let q: String = row.get(0)?;
            let a: String = row.get(1)?;
            if q.len() + a.len() > remaining {
                break;
            }
            remaining -= q.len() + a.len();
            messages.push(json!({"role":"assistant","content":a}));
            messages.push(json!({"role":"user","content":q}));
        }
        messages.reverse();
        Ok(messages)
    }

    #[cfg(test)]
    pub(crate) fn insert(
        &mut self,
        conversation: &str,
        text: &str,
        binding: &GatewayConnection,
    ) -> Result<ChatTurn> {
        self.insert_for_dispatch(conversation, text, binding, None, None)
    }

    pub(crate) fn insert_for_dispatch(
        &mut self,
        conversation: &str,
        text: &str,
        binding: &GatewayConnection,
        source: Option<&crate::api::library::ChatSource>,
        route_name: Option<&str>,
    ) -> Result<ChatTurn> {
        ensure!(
            !text.trim().is_empty()
                && !text.contains('\0')
                && text.chars().take(4001).count() <= 4000,
            "invalid message"
        );
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut saved = tx.query_row(
            "INSERT INTO turns(question,phase,gateway,model,conversation_id,asked_ms,reply_ms)
             SELECT ?1,'running',?2,?3,c.id,CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER) FROM conversations c JOIN chat_view v ON v.workspace_id=c.workspace_id
             WHERE v.id=1 AND c.id=?4
             RETURNING id,question,answer,phase,model,issue,conversation_id",
            params![text, binding.base_url, binding.model_id,conversation],
            turn,
        )?;
        tx.execute("UPDATE conversations SET
            title=CASE WHEN title_user_set=0 AND title='新对话'
            AND NOT EXISTS(SELECT 1 FROM turns WHERE conversation_id=?1 AND id<>?2)
            AND NOT EXISTS(SELECT 1 FROM archived_chats WHERE conversation_id=?1) THEN ?3 ELSE title END,
            draft=CASE WHEN draft=?4 THEN '' ELSE draft END
            WHERE id=?1",params![conversation,saved.id,title_from(text),text])?;
        if let Some(source) = source {
            crate::library_store::attach_for_send(&tx, conversation, saved.id, source)?;
            saved.sources = Some(vec![source.clone()]);
        }
        crate::model_routes::record_primary(&tx, saved.id, binding, route_name)?;
        tx.commit()?;
        Ok(saved)
    }

    pub(crate) fn save(
        &self,
        id: i32,
        answer: &str,
        phase: ChatPhase,
        issue: Option<&str>,
    ) -> Result<ChatTurn> {
        let phase = match phase {
            ChatPhase::Running => "running",
            ChatPhase::Completed => "completed",
            ChatPhase::Stopped => "stopped",
            ChatPhase::Interrupted => "interrupted",
        };
        // A late callback cannot mutate a terminal reply, including its text.
        let changed = self
            .0
            .query_row(
                "UPDATE turns SET answer=?1, phase=?2, issue=?4,reply_ms=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=?3 AND phase='running'
             RETURNING id,question,answer,phase,model,issue,conversation_id",
                params![answer, phase, id, issue],
                turn,
            )
            .optional()?;
        match changed {
            Some(current) => Ok(current),
            None => self.get(id),
        }
    }
}

fn title_from(text: &str) -> String {
    let title: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(40)
        .collect();
    if title.is_empty() {
        "新对话".to_owned()
    } else {
        title
    }
}

fn turn(row: &Row<'_>) -> rusqlite::Result<ChatTurn> {
    let phase: String = row.get(3)?;
    let phase = match phase.as_str() {
        "running" => ChatPhase::Running,
        "completed" => ChatPhase::Completed,
        "stopped" => ChatPhase::Stopped,
        "interrupted" => ChatPhase::Interrupted,
        _ => {
            return Err(rusqlite::Error::FromSqlConversionFailure(
                3,
                rusqlite::types::Type::Text,
                io::Error::new(io::ErrorKind::InvalidData, "unknown turn state").into(),
            ));
        }
    };
    Ok(ChatTurn {
        id: row.get(0)?,
        question: row.get(1)?,
        answer: row.get(2)?,
        phase,
        model_id: row.get(4)?,
        issue: row.get(5)?,
        conversation_id: row.get(6)?,
        archived: None,
        sources: None,
        standby_confirmation: None,
    })
}

#[cfg(test)]
mod tests;
