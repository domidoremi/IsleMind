use crate::protocol::*;
use anyhow::{ensure, Context, Result};
use prost::Message;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::{path::Path, time::Duration};

pub struct Store {
    pub(crate) control: Connection,
    pub(crate) events: Connection,
}

fn open_cipher(path: &Path, key: &[u8], control: bool) -> Result<Connection> {
    ensure!(key.len() == 32, "database key length");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let db = Connection::open(path)?;
    let hex_key = zeroize::Zeroizing::new(format!("x'{}'", hex::encode(key)));
    db.pragma_update(None, "key", &*hex_key)?;
    let cipher: String = db
        .query_row("PRAGMA cipher_version", [], |r| r.get(0))
        .context("SQLCipher required")?;
    ensure!(!cipher.is_empty(), "SQLCipher unavailable");
    // This fails on a wrong/lost key before a CREATE or schema mutation is allowed.
    let _: i64 = db.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get(0))?;
    let mut check = db.prepare("PRAGMA cipher_integrity_check")?;
    ensure!(
        check.query([])?.next()?.is_none(),
        "cipher integrity failed"
    );
    drop(check);
    db.busy_timeout(Duration::from_secs(2))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", if control { "FULL" } else { "NORMAL" })?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "trusted_schema", false)?;
    db.pragma_update(None, "wal_autocheckpoint", 256)?;
    Ok(db)
}
impl Store {
    /// Explicit local maintenance. Control commands, grants, drafts and receipts stay in control.db.
    pub fn rebuild_event_cache(&mut self) -> Result<()> {
        // Invalidate completeness durably before deleting the separate cache.
        // A crash between databases may retain old cache rows, never claim a
        // deleted cache is complete.
        let snapshots = self.snapshots()?;
        let tx = self.control.transaction()?;
        for mut snapshot in snapshots {
            snapshot.runtime_history_complete = false;
            snapshot.materialized_items_complete = false;
            snapshot.session_revision += 1;
            tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
            snapshot.control_revision =
                tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
                    r.get(0)
                })?;
            Self::save_snapshot_tx(&tx, &snapshot)?;
        }
        tx.execute("DELETE FROM runtime_event_recovery", [])?;
        tx.commit()?;
        let tx = self.events.transaction()?;
        tx.execute_batch(
            "DELETE FROM events; DELETE FROM cursors; DELETE FROM chunks; DELETE FROM items;",
        )?;
        tx.commit()?;
        Ok(())
    }
    pub fn open(directory: &Path, control_key: &[u8], event_key: &[u8]) -> Result<Self> {
        let mut control = open_cipher(&directory.join("control.db"), control_key, true)?;
        let events = open_cipher(&directory.join("events.db"), event_key, false)?;
        let tx = control.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        ensure!(
            matches!(version, 0 | 2 | 3 | 4),
            "unsupported pre-release database schema; explicit reset required"
        );
        tx.execute_batch("
            CREATE TABLE IF NOT EXISTS authority(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
            INSERT OR IGNORE INTO authority VALUES(1,0);
            CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS pairings(peer TEXT NOT NULL,epoch TEXT NOT NULL,public_key BLOB NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,grants BLOB NOT NULL,grant_revision INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(peer,epoch));
            CREATE TABLE IF NOT EXISTS ledger(peer TEXT NOT NULL,epoch TEXT NOT NULL,id TEXT NOT NULL,digest BLOB NOT NULL,command BLOB NOT NULL,receipt BLOB NOT NULL,status INTEGER NOT NULL DEFAULT 0,barrier INTEGER NOT NULL DEFAULT 0,attempt TEXT,lease BLOB,resolution BLOB,PRIMARY KEY(peer,epoch,id));
            CREATE INDEX IF NOT EXISTS ledger_status ON ledger(peer,epoch,status);
            CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,snapshot BLOB NOT NULL,model_catalog BLOB NOT NULL DEFAULT X'');
            CREATE TABLE IF NOT EXISTS journal(revision INTEGER PRIMARY KEY,receipt BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS state_journal(revision INTEGER NOT NULL,session TEXT NOT NULL,snapshot BLOB NOT NULL,PRIMARY KEY(revision,session));
            CREATE TABLE IF NOT EXISTS runtime_event_recovery(session TEXT PRIMARY KEY,epoch TEXT NOT NULL,body BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,target BLOB NOT NULL,text TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS submission_workflows(draft TEXT PRIMARY KEY,create_id TEXT NOT NULL UNIQUE,session TEXT,send_id TEXT);
            CREATE TABLE IF NOT EXISTS phone_session_owners(id TEXT PRIMARY KEY,device TEXT NOT NULL,epoch TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,command BLOB NOT NULL,digest BLOB NOT NULL,receipt BLOB);
            CREATE TABLE IF NOT EXISTS lease_requests(peer TEXT NOT NULL,id TEXT NOT NULL,digest BLOB NOT NULL,result BLOB NOT NULL,PRIMARY KEY(peer,id));
            CREATE TABLE IF NOT EXISTS native_refs(peer TEXT NOT NULL,epoch TEXT NOT NULL,id TEXT NOT NULL,attempt TEXT NOT NULL,session TEXT NOT NULL,runtime_epoch TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(peer,epoch,id,attempt));
            ")?;
        if version < 4 {
            tx.execute_batch(
                "ALTER TABLE outbox ADD COLUMN client_device_id TEXT NOT NULL DEFAULT '';
                ALTER TABLE outbox ADD COLUMN pairing_epoch TEXT NOT NULL DEFAULT '';
                ALTER TABLE outbox ADD COLUMN receipt_status INTEGER NOT NULL DEFAULT 0;",
            )?;
            // Decode once during migration, retaining only small index metadata.
            // The original command/receipt bytes and IDs are never rewritten or dispatched.
            let metadata = {
                let mut stmt = tx.prepare("SELECT id,command,receipt FROM outbox")?;
                let mut rows = stmt.query([])?;
                let mut metadata = Vec::new();
                while let Some(row) = rows.next()? {
                    let command = RemoteCommand::decode(row.get::<_, Vec<u8>>(1)?.as_slice())?;
                    let receipt = row
                        .get::<_, Option<Vec<u8>>>(2)?
                        .map(|bytes| CommandReceipt::decode(bytes.as_slice()))
                        .transpose()?;
                    metadata.push((
                        row.get::<_, String>(0)?,
                        command.client_device_id,
                        command.pairing_epoch,
                        receipt.map_or(0, |r| r.status),
                    ));
                }
                metadata
            };
            for (id, peer, epoch, status) in metadata {
                tx.execute("UPDATE outbox SET client_device_id=?,pairing_epoch=?,receipt_status=? WHERE id=?",
                    params![peer, epoch, status, id])?;
            }
        }
        tx.execute_batch("CREATE INDEX IF NOT EXISTS outbox_pairing_status ON outbox(client_device_id,pairing_epoch,receipt_status);
            PRAGMA user_version=4;")?;
        tx.commit()?;
        let event_version: i64 = events.pragma_query_value(None, "user_version", |r| r.get(0))?;
        ensure!(
            event_version == 0 || event_version == 2,
            "unsupported pre-release event schema; explicit rebuild required"
        );
        events.execute_batch("BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS events(session TEXT NOT NULL,epoch TEXT NOT NULL,seq INTEGER NOT NULL,body BLOB NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(session,epoch,seq));
            CREATE TABLE IF NOT EXISTS cursors(session TEXT PRIMARY KEY,epoch TEXT NOT NULL,seq INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS items(session TEXT NOT NULL,id TEXT NOT NULL,epoch TEXT NOT NULL,ordinal INTEGER NOT NULL,body BLOB NOT NULL,PRIMARY KEY(session,id));
            CREATE INDEX IF NOT EXISTS item_order ON items(session,ordinal);
            CREATE TABLE IF NOT EXISTS chunks(session TEXT NOT NULL,item TEXT NOT NULL,offset INTEGER NOT NULL,body BLOB NOT NULL,PRIMARY KEY(session,item,offset));
            CREATE TABLE IF NOT EXISTS sizes(id INTEGER PRIMARY KEY CHECK(id=1),event_bytes INTEGER NOT NULL,content_bytes INTEGER NOT NULL);
            INSERT OR IGNORE INTO sizes VALUES(1,0,0);
            CREATE TRIGGER IF NOT EXISTS size_event_insert AFTER INSERT ON events BEGIN UPDATE sizes SET event_bytes=event_bytes+length(NEW.body) WHERE id=1; END;
            CREATE TRIGGER IF NOT EXISTS size_event_delete AFTER DELETE ON events BEGIN UPDATE sizes SET event_bytes=event_bytes-length(OLD.body) WHERE id=1; END;
            CREATE TRIGGER IF NOT EXISTS size_chunk_insert AFTER INSERT ON chunks BEGIN UPDATE sizes SET content_bytes=content_bytes+length(NEW.body) WHERE id=1; END;
            CREATE TRIGGER IF NOT EXISTS size_chunk_delete AFTER DELETE ON chunks BEGIN UPDATE sizes SET content_bytes=content_bytes-length(OLD.body) WHERE id=1; END;
            PRAGMA user_version=2; COMMIT;")?;
        Ok(Self { control, events })
    }
    pub fn metadata(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self
            .control
            .query_row("SELECT value FROM metadata WHERE key=?", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }
    pub(crate) fn save_native_refs_tx(
        tx: &Transaction<'_>,
        peer: &str,
        epoch: &str,
        reply: &AdapterReply,
    ) -> Result<()> {
        if reply.upstream_session_id.is_empty() {
            return Ok(());
        }
        ensure!(
            reply.upstream_session_id.len() <= 512
                && reply.upstream_operation_id.len() <= 512
                && reply
                    .upstream_turn_id
                    .as_ref()
                    .is_none_or(|v| !v.is_empty() && v.len() <= 512),
            "native reference bounds"
        );
        let previous: Option<Vec<u8>> = tx
            .query_row(
                "SELECT body FROM native_refs WHERE session=? AND runtime_epoch=? LIMIT 1",
                params![reply.session_id, reply.runtime_epoch],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(bytes) = previous {
            ensure!(
                AdapterReply::decode(bytes.as_slice())?.upstream_session_id
                    == reply.upstream_session_id,
                "native thread changed within epoch"
            );
        }
        let mut refs = reply.clone();
        refs.evidence = None;
        tx.execute("INSERT INTO native_refs VALUES(?,?,?,?,?,?,?) ON CONFLICT(peer,epoch,id,attempt) DO UPDATE SET body=excluded.body",
            params![peer, epoch, reply.command_id, reply.dispatch_attempt_id, reply.session_id, reply.runtime_epoch, refs.encode_to_vec()])?;
        Ok(())
    }
    pub fn native_refs(
        &self,
        peer: &str,
        epoch: &str,
        id: &str,
        attempt: &str,
    ) -> Result<Option<AdapterReply>> {
        let bytes: Option<Vec<u8>> = self
            .control
            .query_row(
                "SELECT body FROM native_refs WHERE peer=? AND epoch=? AND id=? AND attempt=?",
                params![peer, epoch, id, attempt],
                |r| r.get(0),
            )
            .optional()?;
        bytes
            .map(|b| Ok(AdapterReply::decode(b.as_slice())?))
            .transpose()
    }
    pub fn set_metadata(&self, key: &str, value: &[u8]) -> Result<()> {
        self.control.execute(
            "INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
    pub fn revision(&self) -> Result<u64> {
        Ok(self
            .control
            .query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
                r.get(0)
            })?)
    }
    pub fn receipt(&self, peer: &str, epoch: &str, id: &str) -> Result<Option<CommandReceipt>> {
        let bytes: Option<Vec<u8>> = self
            .control
            .query_row(
                "SELECT receipt FROM ledger WHERE peer=? AND epoch=? AND id=?",
                params![peer, epoch, id],
                |r| r.get(0),
            )
            .optional()?;
        bytes
            .map(|b| Ok(CommandReceipt::decode(b.as_slice())?))
            .transpose()
    }
    pub fn command(&self, peer: &str, epoch: &str, id: &str) -> Result<RemoteCommand> {
        let bytes: Vec<u8> = self.control.query_row(
            "SELECT command FROM ledger WHERE peer=? AND epoch=? AND id=?",
            params![peer, epoch, id],
            |r| r.get(0),
        )?;
        Ok(RemoteCommand::decode(bytes.as_slice())?)
    }
    pub fn snapshot(&self, id: &str) -> Result<SessionSnapshot> {
        let bytes: Vec<u8> =
            self.control
                .query_row("SELECT snapshot FROM sessions WHERE id=?", [id], |r| {
                    r.get(0)
                })?;
        Ok(SessionSnapshot::decode(bytes.as_slice())?)
    }
    pub fn snapshots(&self) -> Result<Vec<SessionSnapshot>> {
        let mut stmt = self
            .control
            .prepare("SELECT snapshot FROM sessions ORDER BY id LIMIT 1024")?;
        let bytes = stmt
            .query_map([], |r| r.get::<_, Vec<u8>>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        bytes
            .into_iter()
            .map(|b| Ok(SessionSnapshot::decode(b.as_slice())?))
            .collect()
    }
    pub fn save_snapshot_tx(tx: &Transaction<'_>, s: &SessionSnapshot) -> Result<()> {
        let bytes = s.encode_to_vec();
        tx.execute("INSERT INTO sessions(id,snapshot) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot", params![s.session_id,bytes])?;
        tx.execute("INSERT INTO state_journal VALUES(?,?,?) ON CONFLICT(revision,session) DO UPDATE SET snapshot=excluded.snapshot",params![s.control_revision,s.session_id,bytes])?;
        Ok(())
    }
    pub(crate) fn stage_runtime_event(
        tx: &Transaction<'_>,
        session: &str,
        epoch: &str,
        event: &RuntimeEvent,
    ) -> Result<()> {
        ensure!(event.encoded_len() <= FRAME_LIMIT, "event size");
        tx.execute(
            "INSERT INTO runtime_event_recovery VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET epoch=excluded.epoch,body=excluded.body",
            params![session, epoch, event.encode_to_vec()],
        )?;
        Ok(())
    }
    pub(crate) fn recover_runtime_events(&mut self) -> Result<()> {
        let pending = {
            let mut stmt = self
                .control
                .prepare("SELECT session,epoch FROM runtime_event_recovery")?;
            let entries = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            entries
        };
        for (session, epoch) in pending {
            self.flush_runtime_event(&session, &epoch)?;
        }
        Ok(())
    }
    /// Finish publishing accepted control evidence without applying its state changes again.
    /// Returns false if earlier event bodies are also missing and cannot be reconstructed.
    pub(crate) fn flush_runtime_event(&mut self, session: &str, epoch: &str) -> Result<bool> {
        let body: Option<Vec<u8>> = self
            .control
            .query_row(
                "SELECT body FROM runtime_event_recovery WHERE session=? AND epoch=?",
                params![session, epoch],
                |r| r.get(0),
            )
            .optional()?;
        let Some(body) = body else { return Ok(true) };
        let event = RuntimeEvent::decode(body.as_slice())?;
        let cursor = self.event_cursor(session, epoch)?;
        if cursor < event.runtime_seq {
            if cursor.checked_add(1) != Some(event.runtime_seq) {
                return Ok(false);
            }
            // The cache normally uses NORMAL. This commit must be durable before
            // dropping its recovery copy from the FULL control database.
            self.events.pragma_update(None, "synchronous", "FULL")?;
            let append = self.append_events(session, epoch, &[event], 64 * 1024 * 1024);
            let restore = self.events.pragma_update(None, "synchronous", "NORMAL");
            append?;
            restore?;
        }
        self.control.execute(
            "DELETE FROM runtime_event_recovery WHERE session=? AND epoch=?",
            params![session, epoch],
        )?;
        Ok(true)
    }
    pub fn record_tx(tx: &Transaction<'_>, r: &mut CommandReceipt) -> Result<()> {
        tx.execute("UPDATE authority SET revision=revision+1 WHERE id=1", [])?;
        r.ledger_revision = tx.query_row("SELECT revision FROM authority WHERE id=1", [], |r| {
            r.get(0)
        })?;
        tx.execute(
            "UPDATE ledger SET receipt=?,status=? WHERE peer=? AND epoch=? AND id=?",
            params![
                r.encode_to_vec(),
                r.status,
                r.client_device_id,
                r.pairing_epoch,
                r.command_id
            ],
        )?;
        tx.execute(
            "INSERT INTO journal VALUES(?,?)",
            params![r.ledger_revision, r.encode_to_vec()],
        )?;
        Ok(())
    }
    /// Called only after authenticated transport decoding and matching all receipt bindings.
    pub fn apply_receipt(&mut self, r: &CommandReceipt) -> Result<()> {
        let tx = self.control.transaction()?;
        let bytes: Vec<u8> = tx.query_row(
            "SELECT command FROM outbox WHERE id=?",
            [&r.command_id],
            |row| row.get(0),
        )?;
        let cmd = RemoteCommand::decode(bytes.as_slice())?;
        ensure!(
            cmd.client_device_id == r.client_device_id
                && cmd.pairing_epoch == r.pairing_epoch
                && cmd.command_digest == r.command_digest
                && target_digest(&cmd)? == r.target_digest
                && crate::authority::operation(cmd.body.as_ref().context("operation")?) as i32
                    == r.operation
                && r.ledger_revision > 0
                && (1..=10).contains(&r.status),
            "receipt binding mismatch"
        );
        let old: Option<Vec<u8>> = tx.query_row(
            "SELECT receipt FROM outbox WHERE id=?",
            [&r.command_id],
            |row| row.get(0),
        )?;
        if let Some(old) = old {
            let old = CommandReceipt::decode(old.as_slice())?;
            ensure!(
                old.bridge_identity_epoch == r.bridge_identity_epoch,
                "bridge identity changed"
            );
            if r.ledger_revision <= old.ledger_revision {
                ensure!(
                    r == &old || r.ledger_revision < old.ledger_revision,
                    "receipt revision conflict"
                );
                return Ok(());
            }
        }
        tx.execute(
            "UPDATE outbox SET receipt=?,receipt_status=? WHERE id=?",
            params![r.encode_to_vec(), r.status, r.command_id],
        )?;
        if r.operation == RemoteOperation::CreateSession as i32
            && r.status == CommandStatus::Succeeded as i32
        {
            let session = r
                .session_id
                .as_ref()
                .context("successful create requires session identity")?;
            tx.execute("UPDATE submission_workflows SET session=? WHERE create_id=? AND (session IS NULL OR session=?)",params![session,r.command_id,session])?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn enqueue(&mut self, command: &RemoteCommand) -> Result<()> {
        ensure!(
            command.command_digest == command_digest(command)
                && command.encoded_len() <= FRAME_LIMIT,
            "outbox command"
        );
        let tx = self.control.transaction()?;
        let old: Option<Vec<u8>> = tx
            .query_row(
                "SELECT command FROM outbox WHERE id=?",
                [&command.command_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(old) = old {
            ensure!(old == command.encode_to_vec(), "outbox identity conflict");
            return Ok(());
        }
        let count: u64 = tx.query_row("SELECT count(*) FROM outbox", [], |r| r.get(0))?;
        ensure!(count < 10000, "outbox capacity");
        tx.execute(
            "INSERT INTO outbox(id,command,digest,client_device_id,pairing_epoch) VALUES(?,?,?,?,?)",
            params![
                command.command_id,
                command.encode_to_vec(),
                command.command_digest,
                command.client_device_id,
                command.pairing_epoch
            ],
        )?;
        tx.commit()?;
        Ok(())
    }
    /// Recovery addresses the immutable command directly, within the current pairing.
    pub fn outbox_command(
        &self,
        peer: &str,
        epoch: &str,
        id: &str,
    ) -> Result<Option<(RemoteCommand, Option<CommandReceipt>)>> {
        let row = self.control.query_row(
            "SELECT command,receipt FROM outbox WHERE id=? AND client_device_id=? AND pairing_epoch=?",
            params![id, peer, epoch],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Option<Vec<u8>>>(1)?)),
        ).optional()?;
        row.map(|(c, r)| decode_outbox(c, r)).transpose()
    }
    /// Keep every unfinished command visible; only terminal display history is windowed.
    pub fn outbox_for_pairing(
        &self,
        peer: &str,
        epoch: &str,
    ) -> Result<Vec<(RemoteCommand, Option<CommandReceipt>)>> {
        let mut stmt = self.control.prepare(
            "SELECT command,receipt FROM outbox WHERE client_device_id=?1 AND pairing_epoch=?2
             AND (receipt_status<5 OR rowid IN (
                SELECT rowid FROM outbox WHERE client_device_id=?1 AND pairing_epoch=?2
                AND receipt_status>=5 ORDER BY rowid DESC LIMIT 100)) ORDER BY rowid DESC",
        )?;
        let rows = stmt
            .query_map(params![peer, epoch], |r| {
                Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().map(|(c, r)| decode_outbox(c, r)).collect()
    }
    /// Recent global history for diagnostics; never use this window for command recovery.
    pub fn outbox(&self) -> Result<Vec<(RemoteCommand, Option<CommandReceipt>)>> {
        let mut stmt = self
            .control
            .prepare("SELECT command,receipt FROM outbox ORDER BY rowid DESC LIMIT 100")?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter().map(|(c, r)| decode_outbox(c, r)).collect()
    }
    pub fn append_events(
        &mut self,
        session: &str,
        epoch: &str,
        events: &[RuntimeEvent],
        limit_bytes: u64,
    ) -> Result<()> {
        ensure!(
            events.len() <= 256 && limit_bytes >= 1024 * 1024,
            "event batch bound"
        );
        let tx = self.events.transaction()?;
        let mut previous: Option<u64> = tx
            .query_row(
                "SELECT seq FROM cursors WHERE session=? AND epoch=?",
                params![session, epoch],
                |r| r.get(0),
            )
            .optional()?;
        for event in events {
            ensure!(event.encoded_len() <= FRAME_LIMIT, "event size");
            if previous.is_some_and(|seq| event.runtime_seq <= seq) {
                continue;
            }
            ensure!(event.runtime_seq == previous.unwrap_or(0) + 1, "stream gap");
            crate::materialize::apply(&tx, session, epoch, event)?;
            tx.execute(
                "INSERT INTO events VALUES(?,?,?,?,?)",
                params![
                    session,
                    epoch,
                    event.runtime_seq,
                    event.encode_to_vec(),
                    crate::unix_ms()
                ],
            )?;
            previous = Some(event.runtime_seq);
        }
        if let Some(seq) = previous {
            tx.execute("INSERT INTO cursors VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET epoch=excluded.epoch,seq=excluded.seq", params![session,epoch,seq])?;
        }
        tx.execute(
            "DELETE FROM events WHERE created < ?",
            [crate::unix_ms().saturating_sub(7 * 86400000)],
        )?;
        // Delete a bounded oldest batch until the body budget fits; authority is in the other DB.
        loop {
            let size: u64 =
                tx.query_row("SELECT event_bytes FROM sizes WHERE id=1", [], |r| r.get(0))?;
            if size <= limit_bytes {
                break;
            }
            tx.execute("DELETE FROM events WHERE rowid IN(SELECT rowid FROM events ORDER BY created,rowid LIMIT 256)", [])?;
        }
        let mut scanned_item = 0i64;
        while tx.query_row("SELECT content_bytes FROM sizes WHERE id=1", [], |r| {
            r.get::<_, u64>(0)
        })? > limit_bytes
        {
            let mut stmt=tx.prepare("SELECT rowid,session,id,body FROM items WHERE rowid>? AND EXISTS(SELECT 1 FROM chunks c WHERE c.session=items.session AND c.item=items.id) ORDER BY rowid LIMIT 256")?;
            let rows = stmt
                .query_map([scanned_item], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Vec<u8>>(3)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            ensure!(
                !rows.is_empty(),
                "active message capacity reached; reduce parallel sessions"
            );
            for (row_id, owner, id, bytes) in rows {
                scanned_item = row_id;
                let mut item = MaterializedItem::decode(bytes.as_slice())?;
                if let Some(materialized_item::Content::Message(m)) = item.content.as_mut() {
                    if m.terminal {
                        m.content_available = false;
                        m.utf8_prefix.clear();
                        m.next_content_cursor.clear();
                        item.item_revision += 1;
                        tx.execute(
                            "DELETE FROM chunks WHERE session=? AND item=?",
                            params![owner, id],
                        )?;
                        tx.execute(
                            "UPDATE items SET body=? WHERE session=? AND id=?",
                            params![item.encode_to_vec(), owner, id],
                        )?;
                        if tx.query_row("SELECT content_bytes FROM sizes WHERE id=1", [], |r| {
                            r.get::<_, u64>(0)
                        })? <= limit_bytes
                        {
                            break;
                        }
                    }
                }
            }
        }
        tx.commit()?;
        Ok(())
    }
    pub fn event_cursor(&self, session: &str, epoch: &str) -> Result<u64> {
        Ok(self
            .events
            .query_row(
                "SELECT seq FROM cursors WHERE session=? AND epoch=?",
                params![session, epoch],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }
    /// The oldest retained row and the last accepted sequence, even after eviction.
    pub fn runtime_replay_window(&self, session: &str, epoch: &str) -> Result<(u64, u64)> {
        Ok(self.events.query_row(
            "SELECT
                coalesce((SELECT seq FROM events WHERE session=?1 AND epoch=?2 ORDER BY seq LIMIT 1), 0),
                coalesce((SELECT seq FROM cursors WHERE session=?1 AND epoch=?2), 0)",
            params![session, epoch],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }
    pub fn history(
        &self,
        session: &str,
        epoch: &str,
        after: u64,
        page: usize,
    ) -> Result<Vec<RuntimeEvent>> {
        ensure!((1..=100).contains(&page), "page bound");
        let mut stmt = self.events.prepare(
            "SELECT body FROM events WHERE session=? AND epoch=? AND seq>? ORDER BY seq LIMIT ?",
        )?;
        let bytes = stmt
            .query_map(params![session, epoch, after, page], |r| {
                r.get::<_, Vec<u8>>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut output = vec![];
        let mut size = 0;
        for b in bytes {
            size += b.len();
            if size > PAGE_LIMIT - 1024 {
                break;
            }
            output.push(RuntimeEvent::decode(b.as_slice())?);
        }
        Ok(output)
    }
}

fn decode_outbox(
    command: Vec<u8>,
    receipt: Option<Vec<u8>>,
) -> Result<(RemoteCommand, Option<CommandReceipt>)> {
    Ok((
        RemoteCommand::decode(command.as_slice())?,
        receipt
            .map(|bytes| CommandReceipt::decode(bytes.as_slice()))
            .transpose()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outbox_command(id: &str, peer: &str, epoch: &str) -> RemoteCommand {
        seal_command(RemoteCommand {
            command_id: id.into(),
            client_device_id: peer.into(),
            pairing_epoch: epoch.into(),
            body: Some(remote_command::Body::InterruptTurn(InterruptTurnCommand {
                target: Some(ExistingSessionTarget {
                    device_id: "pc".into(),
                    session_id: "session".into(),
                    ..Default::default()
                }),
                payload: Some(InterruptTurn {
                    turn_id: "turn".into(),
                }),
            })),
            ..Default::default()
        })
    }

    fn outbox_receipt(
        command: &RemoteCommand,
        status: CommandStatus,
        revision: u64,
    ) -> CommandReceipt {
        CommandReceipt {
            bridge_identity_epoch: "identity".into(),
            client_device_id: command.client_device_id.clone(),
            pairing_epoch: command.pairing_epoch.clone(),
            command_id: command.command_id.clone(),
            command_digest: command.command_digest.clone(),
            target_digest: target_digest(command).unwrap(),
            operation: RemoteOperation::InterruptTurn as i32,
            status: status as i32,
            ledger_revision: revision,
            ..Default::default()
        }
    }

    #[test]
    fn old_commands_remain_addressable_and_all_pending_precede_the_terminal_window() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(directory.path(), &[41; 32], &[42; 32]).unwrap();
        let pending = outbox_command("old-pending", "phone", "epoch");
        let running = outbox_command("old-running", "phone", "epoch");
        store.enqueue(&pending).unwrap();
        store.enqueue(&running).unwrap();
        store
            .apply_receipt(&outbox_receipt(&running, CommandStatus::Running, 1))
            .unwrap();
        for (peer, epoch) in [
            ("phone", "epoch"),
            ("other-phone", "epoch"),
            ("phone", "old-epoch"),
        ] {
            for index in 0..110 {
                let command = outbox_command(&format!("{peer}-{epoch}-{index}"), peer, epoch);
                store.enqueue(&command).unwrap();
                store
                    .apply_receipt(&outbox_receipt(&command, CommandStatus::Succeeded, 2))
                    .unwrap();
            }
        }
        assert_eq!(store.outbox().unwrap().len(), 100);
        assert_eq!(
            store
                .outbox_command("phone", "epoch", &pending.command_id)
                .unwrap(),
            Some((pending.clone(), None))
        );
        assert!(store
            .outbox_command("other-phone", "epoch", &pending.command_id)
            .unwrap()
            .is_none());
        assert!(store
            .outbox_command("phone", "old-epoch", &pending.command_id)
            .unwrap()
            .is_none());
        let visible = store.outbox_for_pairing("phone", "epoch").unwrap();
        assert_eq!(visible.len(), 102);
        assert_eq!(
            visible
                .iter()
                .filter(|(_, r)| r.as_ref().is_none_or(|r| r.status < 5))
                .count(),
            2
        );
        assert!(visible
            .iter()
            .all(|(c, _)| c.client_device_id == "phone" && c.pairing_epoch == "epoch"));
        assert!(visible.iter().any(|(c, _)| c == &pending));
        assert!(visible.iter().any(|(c, _)| c == &running));

        // A terminal receipt removes the old command from pending even when its
        // insertion position is outside the terminal display window.
        let terminal = outbox_receipt(&pending, CommandStatus::Rejected, 3);
        store.apply_receipt(&terminal).unwrap();
        let visible = store.outbox_for_pairing("phone", "epoch").unwrap();
        assert_eq!(visible.len(), 101);
        assert!(!visible.iter().any(|(c, _)| c == &pending));
        assert_eq!(
            store
                .outbox_command("phone", "epoch", &pending.command_id)
                .unwrap(),
            Some((pending, Some(terminal)))
        );
    }

    fn restore_legacy_outbox(store: &Store, version: i64) {
        store.control.execute_batch("CREATE TABLE legacy_outbox(id TEXT PRIMARY KEY,command BLOB NOT NULL,digest BLOB NOT NULL,receipt BLOB);
            INSERT INTO legacy_outbox SELECT id,command,digest,receipt FROM outbox;
            DROP TABLE outbox;
            ALTER TABLE legacy_outbox RENAME TO outbox;").unwrap();
        store
            .control
            .pragma_update(None, "user_version", version)
            .unwrap();
    }

    #[test]
    fn legacy_outbox_migration_preserves_bytes_pending_receipts_and_reopen() {
        for version in [2, 3] {
            let directory = tempfile::tempdir().unwrap();
            let mut store = Store::open(directory.path(), &[43; 32], &[44; 32]).unwrap();
            let pending = outbox_command("pending", "phone", "epoch");
            let completed = outbox_command("completed", "phone", "epoch");
            let receipt = outbox_receipt(&completed, CommandStatus::Succeeded, 7);
            store.enqueue(&pending).unwrap();
            store.enqueue(&completed).unwrap();
            store.apply_receipt(&receipt).unwrap();
            restore_legacy_outbox(&store, version);
            drop(store);

            let store = Store::open(directory.path(), &[43; 32], &[44; 32]).unwrap();
            assert_eq!(
                store
                    .control
                    .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                    .unwrap(),
                4
            );
            let bytes: (Vec<u8>, Vec<u8>, Vec<u8>) = store
                .control
                .query_row(
                    "SELECT command,digest,receipt FROM outbox WHERE id='completed'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(
                bytes,
                (
                    completed.encode_to_vec(),
                    completed.command_digest.clone(),
                    receipt.encode_to_vec()
                )
            );
            assert_eq!(store.outbox_for_pairing("phone", "epoch").unwrap().len(), 2);
            assert_eq!(
                store.outbox_command("phone", "epoch", "pending").unwrap(),
                Some((pending, None))
            );
            assert_eq!(
                store.outbox_command("phone", "epoch", "completed").unwrap(),
                Some((completed, Some(receipt)))
            );
            assert_eq!(
                store.revision().unwrap(),
                0,
                "migration must not replay commands"
            );
            drop(store);
            assert_eq!(
                Store::open(directory.path(), &[43; 32], &[44; 32])
                    .unwrap()
                    .outbox_for_pairing("phone", "epoch")
                    .unwrap()
                    .len(),
                2
            );
        }
    }

    #[test]
    fn failed_outbox_backfill_rolls_back_schema_and_keeps_original_record() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path(), &[45; 32], &[46; 32]).unwrap();
        restore_legacy_outbox(&store, 3);
        store
            .control
            .execute("INSERT INTO outbox VALUES('broken',X'FF',X'01',NULL)", [])
            .unwrap();
        drop(store);
        assert!(Store::open(directory.path(), &[45; 32], &[46; 32]).is_err());
        let control = open_cipher(&directory.path().join("control.db"), &[45; 32], true).unwrap();
        assert_eq!(
            control
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            3
        );
        assert_eq!(
            control
                .query_row("SELECT command FROM outbox WHERE id='broken'", [], |r| r
                    .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0xff]
        );
        assert_eq!(
            control
                .prepare("PRAGMA table_info(outbox)")
                .unwrap()
                .query_map([], |_| Ok(()))
                .unwrap()
                .count(),
            4
        );
    }
    #[test]
    fn retention_skips_active_messages_and_preserves_evicted_terminal_metadata() {
        use sha2::{Digest, Sha256};
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(directory.path(), &[17; 32], &[18; 32]).unwrap();
        let mut seq = 0;
        for batch in 0..3 {
            let mut events = vec![];
            for index in batch * 128..((batch + 1) * 128).min(257) {
                seq += 1;
                events.push(RuntimeEvent {
                    runtime_seq: seq,
                    first_runtime_seq: seq,
                    event: Some(runtime_event::Event::MessageItemCreated(
                        MessageItemCreatedEvent {
                            item_id: format!("active-{index}"),
                            role: 2,
                            utf8_content: vec![b'x'],
                            ..Default::default()
                        },
                    )),
                    ..Default::default()
                });
            }
            store
                .append_events("session", "epoch", &events, 1024 * 1024)
                .unwrap();
        }
        seq += 1;
        let mut events = vec![RuntimeEvent {
            runtime_seq: seq,
            first_runtime_seq: seq,
            event: Some(runtime_event::Event::MessageItemCreated(
                MessageItemCreatedEvent {
                    item_id: "terminal".into(),
                    role: 2,
                    ..Default::default()
                },
            )),
            ..Default::default()
        }];
        let chunk = vec![b'y'; 16384];
        let mut digest = Sha256::new();
        for index in 0..64 {
            seq += 1;
            digest.update(&chunk);
            events.push(RuntimeEvent {
                runtime_seq: seq,
                first_runtime_seq: seq,
                event: Some(runtime_event::Event::MessageDelta(MessageDeltaEvent {
                    item_id: "terminal".into(),
                    byte_offset: index * 16384,
                    utf8_delta: chunk.clone(),
                })),
                ..Default::default()
            });
        }
        seq += 1;
        let digest = digest.finalize().to_vec();
        events.push(RuntimeEvent {
            runtime_seq: seq,
            first_runtime_seq: seq,
            event: Some(runtime_event::Event::ItemCompleted(ItemCompletedEvent {
                item_id: "terminal".into(),
                total_utf8_bytes: 1024 * 1024,
                final_content_digest: digest.clone(),
            })),
            ..Default::default()
        });
        store
            .append_events("session", "epoch", &events, 1024 * 1024)
            .unwrap();
        let items = store.history_metadata("session").unwrap();
        assert_eq!(items.len(), 258);
        let terminal = items
            .iter()
            .find(|item| item.item_id == "terminal")
            .unwrap();
        let Some(materialized_item::Content::Message(message)) = &terminal.content else {
            panic!()
        };
        assert!(message.terminal && !message.content_available);
        assert_eq!(message.total_utf8_bytes, 1024 * 1024);
        assert_eq!(message.content_digest, digest);
        assert!(store.item_content("session", terminal, 0, 4096).is_err());
        let active = store
            .hydrate_item(
                "session",
                items
                    .iter()
                    .find(|item| item.item_id == "active-0")
                    .unwrap(),
            )
            .unwrap();
        let Some(materialized_item::Content::Message(message)) = active.content else {
            panic!()
        };
        assert_eq!(message.utf8_prefix, b"x");
        assert_eq!(store.event_cursor("session", "epoch").unwrap(), seq);
    }
    #[test]
    fn cipher_reopen_wrong_key_and_no_plaintext_sidecar() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path(), &[11; 32], &[12; 32]).unwrap();
        db.set_metadata("secret", b"private prompt marker 918273645")
            .unwrap();
        for path in std::fs::read_dir(dir.path()).unwrap() {
            let data = std::fs::read(path.unwrap().path()).unwrap();
            assert!(!data
                .windows(30)
                .any(|w| w == b"private prompt marker 918273645"));
        }
        drop(db);
        assert!(Store::open(dir.path(), &[13; 32], &[12; 32]).is_err());
        let db = Store::open(dir.path(), &[11; 32], &[12; 32]).unwrap();
        assert_eq!(
            db.metadata("secret").unwrap().unwrap(),
            b"private prompt marker 918273645"
        );
    }
}
