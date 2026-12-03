//! Workspace-local answer instructions, without any capabilities or grants.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::{api::agent_workspace::WorkspaceSkill, library_store::require_scope};

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE workspace_skills (
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('skill_'||lower(hex(randomblob(16)))),
           workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
           name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 60),
           instructions TEXT NOT NULL CHECK(length(instructions) BETWEEN 1 AND 1200),
           revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 2147483647)
         ) STRICT;
         CREATE INDEX workspace_skill_scope ON workspace_skills(workspace_id,name,id);
         ALTER TABLE workspace_agent_runs ADD COLUMN skill_name TEXT
           CHECK(length(skill_name) BETWEEN 1 AND 60);",
    )?;
    Ok(())
}

fn row(r: &Row<'_>) -> rusqlite::Result<WorkspaceSkill> {
    Ok(WorkspaceSkill {
        id: r.get(0)?,
        revision: r.get(1)?,
        name: r.get(2)?,
        instructions: r.get(3)?,
    })
}

pub(crate) fn list(db: &Connection, ws: &str) -> Result<Vec<WorkspaceSkill>> {
    require_scope(db, ws)?;
    let mut query = db.prepare(
        "SELECT id,revision,name,instructions FROM workspace_skills
         WHERE workspace_id=?1 ORDER BY name,id",
    )?;
    Ok(query
        .query_map([ws], row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn read(db: &Connection, ws: &str, id: &str) -> Result<WorkspaceSkill> {
    require_scope(db, ws)?;
    db.query_row(
        "SELECT id,revision,name,instructions FROM workspace_skills WHERE workspace_id=?1 AND id=?2",
        params![ws, id],
        row,
    )
    .optional()?
    .context("skill_changed")
}

pub(crate) fn save(
    db: &Connection,
    ws: &str,
    original: Option<&WorkspaceSkill>,
    name: &str,
    instructions: &str,
) -> Result<WorkspaceSkill> {
    require_scope(db, ws)?;
    let name = name.trim();
    let instructions = instructions.trim();
    ensure!(
        !name.is_empty()
            && name.chars().take(61).count() <= 60
            && !name.chars().any(char::is_control),
        "skill_name"
    );
    ensure!(
        !instructions.is_empty()
            && instructions.chars().take(1201).count() <= 1200
            && !instructions
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\t')),
        "skill_instructions"
    );
    if let Some(old) = original {
        return db
            .query_row(
                "UPDATE workspace_skills SET name=?4,instructions=?5,revision=revision+1
                 WHERE workspace_id=?1 AND id=?2 AND revision=?3
                 RETURNING id,revision,name,instructions",
                params![ws, old.id, old.revision, name, instructions],
                row,
            )
            .optional()?
            .context("skill_changed");
    }
    db.query_row(
        "INSERT INTO workspace_skills(workspace_id,name,instructions)
         SELECT ?1,?2,?3 WHERE (SELECT count(*) FROM workspace_skills WHERE workspace_id=?1)<30
         RETURNING id,revision,name,instructions",
        params![ws, name, instructions],
        row,
    )
    .optional()?
    .context("skill_limit")
}

pub(crate) fn delete(db: &Connection, ws: &str, original: &WorkspaceSkill) -> Result<()> {
    require_scope(db, ws)?;
    ensure!(
        db.execute(
            "DELETE FROM workspace_skills WHERE workspace_id=?1 AND id=?2 AND revision=?3",
            params![ws, original.id, original.revision],
        )? == 1,
        "skill_changed"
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
    fn workspace_skills_are_bounded_versioned_and_isolated() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("skills.sqlite");
        let mut store = ChatStore::open(&path)?;
        let db = store.sql();
        let home = current_scope(db)?.id;
        let name = "潮".repeat(60);
        let instructions = "湾".repeat(1200);
        let old = save(db, &home, None, &name, &instructions)?;
        let err =
            |name: &str, text: &str| save(db, &home, None, name, text).unwrap_err().to_string();
        assert_eq!(err(&format!("{name}!"), &instructions), "skill_name");
        assert_eq!(err("line\nbreak", &instructions), "skill_name");
        assert_eq!(
            err(&name, &format!("{instructions}!")),
            "skill_instructions"
        );
        assert_eq!(err(&name, "\t\n"), "skill_instructions");
        assert_eq!(err(&name, "a\0b"), "skill_instructions");
        for i in 1..30 {
            save(db, &home, None, &format!("Skill {i}"), "Summarize")?;
        }
        assert_eq!(err("One too many", "Summarize"), "skill_limit");
        let edited = save(db, &home, Some(&old), " Revised ", " Focus \n On dates ")?;
        assert_eq!(edited.revision, old.revision + 1);
        assert_eq!(edited.name, "Revised");
        assert_eq!(edited.instructions, "Focus \n On dates");
        assert_eq!(
            save(db, &home, Some(&old), "Stale", "Stale")
                .unwrap_err()
                .to_string(),
            "skill_changed"
        );
        assert_eq!(
            delete(db, &home, &old).unwrap_err().to_string(),
            "skill_changed"
        );

        let other = create_workspace(db, "Other workspace")?.id;
        assert!(list(db, &other)?.is_empty());
        assert!(list(db, &home).is_err());
        assert_eq!(
            read(db, &other, &edited.id).unwrap_err().to_string(),
            "skill_changed"
        );
        assert!(delete(db, &other, &edited).is_err());
        assert!(save(db, &other, Some(&edited), "Foreign", "Foreign").is_err());
        select_workspace(db, &home)?;
        drop(store);

        let mut store = ChatStore::open(&path)?;
        let db = store.sql();
        assert_eq!(read(db, &home, &edited.id)?, edited);
        delete(db, &home, &edited)?;
        assert_eq!(
            read(db, &home, &edited.id).unwrap_err().to_string(),
            "skill_changed"
        );
        save(db, &home, None, "Replacement", "Summarize")?;
        assert_eq!(list(db, &home)?.len(), 30);
        Ok(())
    }
}
