use anyhow::Result;
use rusqlite::{OptionalExtension, Transaction, params};

use super::title_from;

pub(super) fn migrate_v9(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE gateway_connections (
           base_url TEXT PRIMARY KEY NOT NULL, model TEXT NOT NULL,
           context_after INTEGER NOT NULL CHECK(context_after >= 0),
           incarnation TEXT NOT NULL DEFAULT (lower(hex(randomblob(16))))
         ) STRICT;
         CREATE TABLE gateway_default (
           id INTEGER PRIMARY KEY CHECK(id=1),
           base_url TEXT NOT NULL REFERENCES gateway_connections(base_url) ON DELETE CASCADE,
           context_after INTEGER NOT NULL CHECK(context_after >= 0)
         ) STRICT;
         INSERT INTO gateway_connections(base_url,model,context_after)
           SELECT base_url,model,context_after FROM connection;
         INSERT INTO gateway_default SELECT id,base_url,context_after FROM connection;
         DROP TABLE connection;",
    )?;
    crate::model_routes::migrate_standby(tx)?;
    crate::model_library::migrate_settings(tx)?;
    tx.pragma_update(None, "user_version", 9)?;
    Ok(())
}

pub(super) fn migrate_v7(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE gateway_user_agents (
           base_url TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL CHECK(length(value) BETWEEN 1 AND 256)
         ) STRICT;",
    )?;
    crate::model_library::migrate(tx)?;
    crate::model_routes::migrate(tx)?;
    tx.pragma_update(None, "user_version", 7)?;
    Ok(())
}

pub(super) fn migrate_v6(tx: &Transaction<'_>) -> Result<()> {
    // Even choosing the literal default title is an explicit user decision.
    tx.execute_batch(
        "ALTER TABLE conversations ADD COLUMN title_user_set INTEGER NOT NULL DEFAULT 0
         CHECK(title_user_set IN (0,1));",
    )?;
    tx.pragma_update(None, "user_version", 6)?;
    Ok(())
}

pub(super) fn migrate_v4(tx: &Transaction<'_>, fresh: bool) -> Result<()> {
    // Deliberately nullable: v1–v3 did not record these instants. Do not
    // substitute the migration time as the creation time of old messages.
    tx.execute_batch(
        "ALTER TABLE conversations ADD COLUMN created_ms INTEGER;
         ALTER TABLE turns ADD COLUMN asked_ms INTEGER;
         ALTER TABLE turns ADD COLUMN reply_ms INTEGER;
         CREATE TABLE archived_chats (
           conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
           source_id TEXT NOT NULL, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
         ) STRICT;
         CREATE INDEX archived_origin ON archived_chats(source_id);
         CREATE TABLE archived_messages (
           conversation_id TEXT NOT NULL REFERENCES archived_chats(conversation_id) ON DELETE CASCADE,
           display_id INTEGER NOT NULL CHECK(display_id BETWEEN -25000 AND -1),
           safe_message TEXT NOT NULL,
           PRIMARY KEY(conversation_id,display_id)
         ) STRICT, WITHOUT ROWID;",
    )?;
    if fresh {
        tx.execute(
            "UPDATE conversations SET created_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)",
            [],
        )?;
    }
    tx.pragma_update(None, "user_version", 4)?;
    Ok(())
}

/// All identity creation, legacy reassignment, indexes and the version stamp
/// share the original open transaction. A failure leaves the prior schema intact.
pub(super) fn migrate_v3(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE workspaces (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('ws_'||lower(hex(randomblob(16)))),
           name TEXT NOT NULL
         ) STRICT;
         CREATE TABLE conversations (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('cv_'||lower(hex(randomblob(16)))),
           workspace_id TEXT NOT NULL REFERENCES workspaces(id),
           title TEXT NOT NULL DEFAULT '新对话', draft TEXT NOT NULL DEFAULT '',
           UNIQUE(workspace_id,id)
         ) STRICT;
         CREATE TABLE chat_view (
           id INTEGER PRIMARY KEY CHECK(id=1), workspace_id TEXT NOT NULL,
           conversation_id TEXT NOT NULL,
           FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,id)
         ) STRICT;",
    )?;
    let title = tx
        .query_row("SELECT question FROM turns ORDER BY id LIMIT 1", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
        .as_deref()
        .map(title_from)
        .unwrap_or_else(|| "新对话".into());
    let workspace: String = tx.query_row(
        "INSERT INTO workspaces(name) VALUES('默认工作区') RETURNING id",
        [],
        |r| r.get(0),
    )?;
    let conversation: String = tx.query_row(
        "INSERT INTO conversations(workspace_id,title) VALUES(?1,?2) RETURNING id",
        params![workspace, title],
        |r| r.get(0),
    )?;
    tx.execute(
        "INSERT INTO chat_view VALUES(1,?1,?2)",
        params![workspace, conversation],
    )?;
    // SQLite cannot add a NOT NULL foreign key to populated rows. Rebuild the
    // owned v2 table with exact original ids; connection.context_after stays valid.
    tx.execute_batch(
        "CREATE TABLE turns_v3 (
          id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 2147483647),
          question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND 4000),
          answer TEXT NOT NULL DEFAULT '',
          phase TEXT NOT NULL CHECK(phase IN ('running','completed','stopped','interrupted')),
          gateway TEXT, model TEXT, issue TEXT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id)
        ) STRICT;",
    )?;
    tx.execute(
        "INSERT INTO turns_v3(id,question,answer,phase,gateway,model,issue,conversation_id)
        SELECT id,question,answer,phase,gateway,model,issue,?1 FROM turns",
        [&conversation],
    )?;
    tx.execute_batch("DROP TABLE turns;
        ALTER TABLE turns_v3 RENAME TO turns;
        CREATE UNIQUE INDEX single_running_turn ON turns(phase) WHERE phase='running';
        CREATE INDEX turns_conversation_page ON turns(conversation_id,id);
        CREATE INDEX turns_context ON turns(conversation_id,gateway,model,id) WHERE phase='completed';")?;
    tx.pragma_update(None, "user_version", 3)?;
    Ok(())
}
