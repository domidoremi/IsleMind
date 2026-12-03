//! Per-workspace instructions and a ceiling on permitted suggestions, never grants.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::{
    api::{agent_workspace::WorkspaceAssistant, gateway::GatewayConnection},
    library_store::require_scope,
    model_library, model_routes,
};

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE workspace_assistants (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('asst_'||lower(hex(randomblob(16)))),
           workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
           name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 60),
           instructions TEXT NOT NULL CHECK(length(instructions) BETWEEN 1 AND 1200),
           can_suggest_note INTEGER NOT NULL CHECK(can_suggest_note IN (0,1)),
           revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 2147483647)
         ) STRICT;
         CREATE INDEX workspace_assistant_scope ON workspace_assistants(workspace_id,name,id);
         ALTER TABLE workspace_agent_runs ADD COLUMN assistant_name TEXT
           CHECK(length(assistant_name) BETWEEN 1 AND 60);",
    )?;
    Ok(())
}

pub(crate) fn migrate_target(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE workspace_assistants ADD COLUMN target_base TEXT;
         ALTER TABLE workspace_assistants ADD COLUMN target_model TEXT
           CHECK((target_base IS NULL) = (target_model IS NULL));",
    )?;
    Ok(())
}

pub(crate) fn target_available(db: &Connection, target: &GatewayConnection) -> Result<bool> {
    Ok(model_routes::profile_epoch(db, &target.base_url)?.is_some()
        && model_library::contains(db, &target.base_url, &target.model_id)?
        && model_library::enabled(db, &target.base_url, &target.model_id)?)
}

fn row(r: &Row<'_>) -> rusqlite::Result<WorkspaceAssistant> {
    Ok(WorkspaceAssistant {
        id: r.get(0)?,
        name: r.get(1)?,
        instructions: r.get(2)?,
        can_suggest_note: r.get(3)?,
        revision: r.get(4)?,
        connection: match r.get(5)? {
            Some(base_url) => Some(GatewayConnection {
                base_url,
                model_id: r.get(6)?,
            }),
            None => None,
        },
    })
}

pub(crate) fn list(db: &Connection, ws: &str) -> Result<Vec<WorkspaceAssistant>> {
    require_scope(db, ws)?;
    let mut query = db.prepare(
        "SELECT id,name,instructions,can_suggest_note,revision,target_base,target_model FROM workspace_assistants
         WHERE workspace_id=?1 ORDER BY name,id",
    )?;
    Ok(query
        .query_map([ws], row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn read(db: &Connection, ws: &str, id: &str) -> Result<WorkspaceAssistant> {
    require_scope(db, ws)?;
    db.query_row(
        "SELECT id,name,instructions,can_suggest_note,revision,target_base,target_model FROM workspace_assistants
         WHERE workspace_id=?1 AND id=?2",
        params![ws, id],
        row,
    )
    .optional()?
    .context("assistant_changed")
}

pub(crate) fn save(
    db: &Connection,
    ws: &str,
    original: Option<&WorkspaceAssistant>,
    name: &str,
    instructions: &str,
    can_suggest_note: bool,
    connection: Option<&GatewayConnection>,
) -> Result<WorkspaceAssistant> {
    require_scope(db, ws)?;
    let name = name.trim();
    let instructions = instructions.trim();
    ensure!(
        !name.is_empty()
            && name.chars().take(61).count() <= 60
            && !name.chars().any(char::is_control),
        "assistant_name"
    );
    ensure!(
        !instructions.is_empty()
            && instructions.chars().take(1201).count() <= 1200
            && !instructions
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\t')),
        "assistant_instructions"
    );
    if let Some(target) = connection {
        ensure!(target_available(db, target)?, "assistant_model");
    }
    let (base, model) = connection.map_or((None, None), |c| {
        (Some(c.base_url.as_str()), Some(c.model_id.as_str()))
    });
    if let Some(old) = original {
        return db
            .query_row(
                "UPDATE workspace_assistants SET name=?4,instructions=?5,can_suggest_note=?6,
               target_base=?7,target_model=?8,revision=revision+1
             WHERE workspace_id=?1 AND id=?2 AND revision=?3
             RETURNING id,name,instructions,can_suggest_note,revision,target_base,target_model",
                params![
                    ws,
                    old.id,
                    old.revision,
                    name,
                    instructions,
                    can_suggest_note,
                    base,
                    model
                ],
                row,
            )
            .optional()?
            .context("assistant_changed");
    }
    db.query_row(
        "INSERT INTO workspace_assistants(workspace_id,name,instructions,can_suggest_note,target_base,target_model)
         SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT count(*) FROM workspace_assistants WHERE workspace_id=?1)<30
         RETURNING id,name,instructions,can_suggest_note,revision,target_base,target_model",
        params![ws, name, instructions, can_suggest_note, base, model], row,
    ).optional()?.context("assistant_limit")
}

pub(crate) fn delete(db: &Connection, ws: &str, original: &WorkspaceAssistant) -> Result<()> {
    require_scope(db, ws)?;
    ensure!(
        db.execute(
            "DELETE FROM workspace_assistants WHERE workspace_id=?1 AND id=?2 AND revision=?3",
            params![ws, original.id, original.revision],
        )? == 1,
        "assistant_changed"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        chat_store::ChatStore,
        library_store::{create_workspace, current_scope, select_workspace},
    };

    #[test]
    fn assistants_are_versioned_and_isolated_across_workspaces_and_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("assistants.sqlite");
        let mut store = ChatStore::open(&path)?;
        let db = store.sql();
        let a = current_scope(db)?;
        let name = "潮".repeat(60);
        let instructions = "湾".repeat(1200);
        let old = save(db, &a.id, None, &name, &instructions, false, None)?;
        assert!(save(db, &a.id, None, &name.repeat(2), &instructions, false, None).is_err());
        assert!(save(db, &a.id, None, &name, &instructions.repeat(2), false, None).is_err());
        let edited = save(
            db,
            &a.id,
            Some(&old),
            "新的资料助理",
            "先说结论",
            true,
            None,
        )?;
        assert_ne!(old.revision, edited.revision);
        assert!(delete(db, &a.id, &old).is_err());
        assert!(save(db, &a.id, Some(&old), "旧表单", "不应覆盖", false, None).is_err());
        let b = create_workspace(db, "隔离工作区")?;
        assert!(list(db, &b.id)?.is_empty());
        assert!(read(db, &a.id, &old.id).is_err());
        assert!(read(db, &b.id, &old.id).is_err());
        select_workspace(db, &a.id)?;
        drop(store);
        let mut store = ChatStore::open(&path)?;
        assert_eq!(list(store.sql(), &a.id)?, std::slice::from_ref(&edited));
        delete(store.sql(), &a.id, &edited)?;
        assert!(list(store.sql(), &a.id)?.is_empty());
        Ok(())
    }

    #[test]
    fn v14_upgrade_preserves_follow_mode_and_can_pin_an_enabled_local_model() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("assistants-v14.sqlite");
        let mut store = ChatStore::open(&path)?;
        let ws = current_scope(store.sql())?.id;
        let original = save(
            store.sql(),
            &ws,
            None,
            "Tides",
            "Cite the evidence",
            true,
            None,
        )?;
        store.downgrade_v14_fixture()?;
        store.sql().pragma_update(None, "user_version", 14)?;
        drop(store);

        let mut store = ChatStore::open(&path)?;
        assert_eq!(read(store.sql(), &ws, &original.id)?, original);
        let target = GatewayConnection {
            base_url: "https://fixture.invalid/agent/v1".into(),
            model_id: "workbuddy/curated".into(),
        };
        let pin = |store: &mut ChatStore| {
            save(
                store.sql(),
                &ws,
                Some(&original),
                &original.name,
                &original.instructions,
                original.can_suggest_note,
                Some(&target),
            )
        };
        let prefer_elsewhere = GatewayConnection {
            base_url: "https://fixture.invalid/chat/v1".into(),
            model_id: target.model_id.clone(),
        };
        store.bind(&prefer_elsewhere)?;
        model_library::save_manual(
            store.sql(),
            &prefer_elsewhere.base_url,
            &target.model_id,
            "Same ID",
        )?;
        assert_eq!(pin(&mut store).unwrap_err().to_string(), "assistant_model");
        store.bind(&target)?;
        assert_eq!(pin(&mut store).unwrap_err().to_string(), "assistant_model");
        model_library::save_manual(store.sql(), &target.base_url, &target.model_id, "Pinned")?;
        model_library::set_enabled(store.sql(), &target.base_url, &target.model_id, false)?;
        assert_eq!(pin(&mut store).unwrap_err().to_string(), "assistant_model");
        model_library::set_enabled(store.sql(), &target.base_url, &target.model_id, true)?;
        let pinned = pin(&mut store)?;
        assert_eq!(pinned.connection.as_ref(), Some(&target));
        drop(store);
        let mut store = ChatStore::open(&path)?;
        assert_eq!(read(store.sql(), &ws, &original.id)?, pinned);
        Ok(())
    }
}
