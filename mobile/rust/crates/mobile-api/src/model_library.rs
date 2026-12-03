//! Connection discovery and user entries have independent lifetimes.
use std::collections::HashSet;

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::{
    api::gateway::{GatewayLibraryEntry, GatewayModel},
    gateway,
};

const MAX_MANUAL_MODELS: usize = 100;

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE gateway_models (
           base_url TEXT NOT NULL, id TEXT NOT NULL, listed_name TEXT, manual_name TEXT,
           CHECK (listed_name IS NOT NULL OR manual_name IS NOT NULL),
           PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;",
    )?;
    Ok(())
}

pub(crate) fn migrate_settings(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE gateway_model_settings (
           base_url TEXT NOT NULL, id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
           checked_epoch TEXT, check_passed INTEGER CHECK(check_passed IN (0,1)),
           CHECK((checked_epoch IS NULL)=(check_passed IS NULL)),
           PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;",
    )?;
    Ok(())
}

pub(crate) fn migrate_native_tools(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE gateway_models ADD COLUMN native_tools_advertised INTEGER
           CHECK(native_tools_advertised IN (0,1));
         ALTER TABLE gateway_model_settings ADD COLUMN native_tools_checked_epoch TEXT;",
    )?;
    Ok(())
}

pub(crate) fn migrate_selection(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE gateway_connections ADD COLUMN explicit_model_selection INTEGER
         NOT NULL DEFAULT 0 CHECK(explicit_model_selection IN (0,1));",
    )?;
    Ok(())
}

pub(crate) fn migrate_favorites(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE gateway_model_favorites (
           base_url TEXT NOT NULL REFERENCES gateway_connections(base_url) ON DELETE CASCADE,
           id TEXT NOT NULL,
           PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;",
    )?;
    Ok(())
}

pub(crate) fn migrate_aliases(tx: &Transaction<'_>) -> Result<()> {
    // v26 used manual_name for both an alias and authority to send when unlisted.
    // Manual states: 0 = directory only, 1 = explicit supplement, 2 = legacy entry pending review.
    tx.execute_batch(
        "CREATE TABLE gateway_model_aliases (
           base_url TEXT NOT NULL REFERENCES gateway_connections(base_url) ON DELETE CASCADE,
           id TEXT NOT NULL, name TEXT NOT NULL,
           PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;
         INSERT INTO gateway_model_aliases(base_url,id,name)
           SELECT m.base_url,m.id,m.manual_name FROM gateway_models m
           JOIN gateway_connections g USING(base_url) WHERE m.manual_name IS NOT NULL;
         DELETE FROM gateway_model_settings AS s
           WHERE NOT EXISTS (SELECT 1 FROM gateway_connections g WHERE g.base_url=s.base_url);
         DELETE FROM gateway_user_agents AS u
           WHERE NOT EXISTS (SELECT 1 FROM gateway_connections g WHERE g.base_url=u.base_url);
         INSERT INTO gateway_model_settings(base_url,id,enabled)
           SELECT m.base_url,m.id,0 FROM gateway_models m
           JOIN gateway_connections g USING(base_url) WHERE m.listed_name IS NULL
           ON CONFLICT(base_url,id) DO UPDATE SET enabled=0;
         ALTER TABLE gateway_models RENAME TO gateway_models_v26;
         CREATE TABLE gateway_models (
           base_url TEXT NOT NULL REFERENCES gateway_connections(base_url) ON DELETE CASCADE,
           id TEXT NOT NULL, listed_name TEXT,
           manual INTEGER NOT NULL DEFAULT 0 CHECK(manual IN (0,1,2)),
           native_tools_advertised INTEGER CHECK(native_tools_advertised IN (0,1)),
           CHECK (listed_name IS NOT NULL OR manual<>0),
           PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;
         INSERT INTO gateway_models(base_url,id,listed_name,manual,native_tools_advertised)
           SELECT m.base_url,m.id,m.listed_name,CASE WHEN m.listed_name IS NULL THEN 2 ELSE 0 END,
                  m.native_tools_advertised
           FROM gateway_models_v26 m JOIN gateway_connections g USING(base_url);
         DROP TABLE gateway_models_v26;",
    )?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn remove_alias_schema_fixture(db: &Connection) -> Result<()> {
    db.execute_batch(
        "ALTER TABLE gateway_models RENAME TO gateway_models_v27;
         CREATE TABLE gateway_models (
           base_url TEXT NOT NULL, id TEXT NOT NULL, listed_name TEXT, manual_name TEXT,
           native_tools_advertised INTEGER CHECK(native_tools_advertised IN (0,1)),
           CHECK (listed_name IS NOT NULL OR manual_name IS NOT NULL),
           PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;
         INSERT INTO gateway_models(base_url,id,listed_name,manual_name,native_tools_advertised)
           SELECT m.base_url,m.id,m.listed_name,coalesce(a.name,CASE WHEN m.manual<>0 THEN m.id END),
                  m.native_tools_advertised FROM gateway_models_v27 m
           LEFT JOIN gateway_model_aliases a USING(base_url,id);
         DROP TABLE gateway_models_v27;
         DROP TABLE gateway_model_aliases;",
    )?;
    Ok(())
}

pub(crate) fn refresh(tx: &Transaction<'_>, base: &str, rows: &[GatewayModel]) -> Result<()> {
    tx.execute(
        "DELETE FROM gateway_models WHERE base_url=?1 AND manual=0",
        [base],
    )?;
    tx.execute(
        "UPDATE gateway_models SET listed_name=NULL,native_tools_advertised=NULL
           WHERE base_url=?1 AND listed_name IS NOT NULL",
        [base],
    )?;
    let mut save = tx.prepare(
        "INSERT INTO gateway_models(base_url,id,listed_name,native_tools_advertised) VALUES(?1,?2,?3,?4)
         ON CONFLICT(base_url,id) DO UPDATE SET listed_name=excluded.listed_name,
             native_tools_advertised=excluded.native_tools_advertised,
             manual=CASE WHEN gateway_models.manual=2 THEN 0 ELSE gateway_models.manual END",
    )?;
    for row in rows {
        save.execute(params![base, row.id, row.name, row.native_tools_advertised])?;
    }
    Ok(())
}

pub(crate) fn list(db: &Connection, base: &str) -> Result<Vec<GatewayLibraryEntry>> {
    let mut query = db.prepare(
        "SELECT m.id,coalesce(a.name,m.listed_name,m.id),m.listed_name IS NOT NULL,m.manual<>0,
           coalesce(s.enabled,1-g.explicit_model_selection,1),CASE WHEN s.checked_epoch=g.incarnation THEN s.check_passed END,
           m.native_tools_advertised,CASE WHEN s.native_tools_checked_epoch=g.incarnation THEN 1 END,
           f.id IS NOT NULL
         FROM gateway_models m LEFT JOIN gateway_model_settings s USING(base_url,id)
         LEFT JOIN gateway_model_favorites f ON f.base_url=m.base_url AND f.id=m.id
         LEFT JOIN gateway_model_aliases a ON a.base_url=m.base_url AND a.id=m.id
         LEFT JOIN gateway_connections g ON g.base_url=m.base_url WHERE m.base_url=?1 ORDER BY m.id",
    )?;
    Ok(query
        .query_map([base], |r| {
            Ok(GatewayLibraryEntry {
                id: r.get(0)?,
                name: r.get(1)?,
                listed: r.get(2)?,
                manual: r.get(3)?,
                enabled: r.get(4)?,
                check_passed: r.get(5)?,
                native_tools_advertised: r.get(6)?,
                native_tools_checked: r.get(7)?,
                favorite: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn contains(db: &Connection, base: &str, id: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM gateway_models WHERE base_url=?1 AND id=?2)",
        params![base, id],
        |r| r.get(0),
    )?)
}

pub(crate) fn listed(db: &Connection, base: &str, id: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM gateway_models WHERE base_url=?1 AND id=?2 AND listed_name IS NOT NULL)",
        params![base, id],
        |r| r.get(0),
    )?)
}

pub(crate) fn enabled(db: &Connection, base: &str, id: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT coalesce(
           (SELECT enabled FROM gateway_model_settings WHERE base_url=?1 AND id=?2),
           (SELECT 1-explicit_model_selection FROM gateway_connections WHERE base_url=?1),1)",
        params![base, id],
        |r| r.get(0),
    )?)
}

pub(crate) fn explicit_selection(db: &Connection, base: &str) -> Result<bool> {
    db.query_row(
        "SELECT explicit_model_selection FROM gateway_connections WHERE base_url=?1",
        [base],
        |r| r.get(0),
    )
    .optional()?
    .context("binding")
}

pub(crate) fn replace_selection(tx: &Transaction<'_>, base: &str, ids: &[String]) -> Result<bool> {
    ensure!(
        ids.len() <= gateway::MAX_LISTED_MODELS + MAX_MANUAL_MODELS,
        "model_library_limit"
    );
    let explicit = explicit_selection(tx, base)?;
    let mut wanted = HashSet::with_capacity(ids.len());
    for id in ids {
        ensure!(gateway::valid_model(id) && contains(tx, base, id)?, "model");
        ensure!(wanted.insert(id.as_str()), "model_selection_duplicate");
    }

    // Include settings retained for models that disappeared from the directory.
    // A replacement must not enable them unexpectedly if they return later.
    let previous = tx
        .prepare("SELECT id FROM gateway_model_settings WHERE base_url=?1 AND enabled=1")?
        .query_map([base], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut changed = !explicit;
    for id in previous {
        if !wanted.remove(id.as_str()) {
            write_enabled(tx, base, &id, false)?;
            changed = true;
        }
    }
    for id in wanted {
        set_enabled(tx, base, id, true)?;
        changed = true;
    }
    if !explicit {
        tx.execute(
            "UPDATE gateway_connections SET explicit_model_selection=1 WHERE base_url=?1",
            [base],
        )?;
    }
    Ok(changed)
}

pub(crate) fn set_enabled(db: &Connection, base: &str, id: &str, enabled: bool) -> Result<()> {
    write_enabled(db, base, id, enabled)?;
    if enabled {
        confirm_legacy_supplement(db, base, id)?;
    }
    Ok(())
}

fn write_enabled(db: &Connection, base: &str, id: &str, enabled: bool) -> Result<()> {
    db.execute(
        "INSERT INTO gateway_model_settings(base_url,id,enabled) VALUES(?1,?2,?3)
         ON CONFLICT(base_url,id) DO UPDATE SET enabled=excluded.enabled",
        params![base, id, enabled],
    )?;
    Ok(())
}

fn confirm_legacy_supplement(db: &Connection, base: &str, id: &str) -> Result<()> {
    db.execute(
        "UPDATE gateway_models SET manual=1 WHERE base_url=?1 AND id=?2 AND manual=2",
        params![base, id],
    )?;
    Ok(())
}

pub(crate) fn set_favorite(db: &Connection, base: &str, id: &str, favorite: bool) -> Result<()> {
    ensure!(contains(db, base, id)?, "model");
    explicit_selection(db, base)?;
    if favorite {
        db.execute(
            "INSERT INTO gateway_model_favorites(base_url,id) VALUES(?1,?2) ON CONFLICT DO NOTHING",
            params![base, id],
        )?;
    } else {
        db.execute(
            "DELETE FROM gateway_model_favorites WHERE base_url=?1 AND id=?2",
            params![base, id],
        )?;
    }
    Ok(())
}

pub(crate) fn record_check(
    db: &Connection,
    base: &str,
    id: &str,
    epoch: &str,
    passed: bool,
) -> Result<()> {
    db.execute(
        "INSERT INTO gateway_model_settings(base_url,id,enabled,checked_epoch,check_passed)
         VALUES(?1,?2,coalesce((SELECT 1-explicit_model_selection FROM gateway_connections WHERE base_url=?1),1),?3,?4)
         ON CONFLICT(base_url,id) DO UPDATE SET checked_epoch=excluded.checked_epoch,check_passed=excluded.check_passed",
        params![base, id, epoch, passed],
    )?;
    Ok(())
}

pub(crate) fn record_native_tools_success(db: &Connection, base: &str, id: &str) -> Result<()> {
    db.execute(
        "INSERT INTO gateway_model_settings(base_url,id,enabled,native_tools_checked_epoch)
         SELECT base_url,?2,1-explicit_model_selection,incarnation FROM gateway_connections WHERE base_url=?1
         ON CONFLICT(base_url,id) DO UPDATE SET native_tools_checked_epoch=excluded.native_tools_checked_epoch",
        params![base, id],
    )?;
    Ok(())
}

fn checked_name(name: &str) -> Result<&str> {
    let title = name.trim();
    ensure!(
        title.chars().take(81).count() <= 80 && !name.chars().any(char::is_control),
        "model_name"
    );
    Ok(title)
}

fn write_alias(db: &Connection, base: &str, id: &str, title: &str) -> Result<()> {
    if title.is_empty() {
        db.execute(
            "DELETE FROM gateway_model_aliases WHERE base_url=?1 AND id=?2",
            params![base, id],
        )?;
    } else {
        db.execute(
            "INSERT INTO gateway_model_aliases(base_url,id,name) VALUES(?1,?2,?3)
             ON CONFLICT(base_url,id) DO UPDATE SET name=excluded.name",
            params![base, id, title],
        )?;
    }
    Ok(())
}

pub(crate) fn rename(db: &Connection, base: &str, id: &str, name: &str) -> Result<()> {
    explicit_selection(db, base)?;
    ensure!(contains(db, base, id)?, "model");
    write_alias(db, base, id, checked_name(name)?)
}

pub(crate) fn save_manual(db: &mut Connection, base: &str, id: &str, name: &str) -> Result<()> {
    ensure!(gateway::valid_model(id), "model");
    let title = checked_name(name)?;
    let tx = db.transaction()?;
    explicit_selection(&tx, base)?;
    ensure!(!listed(&tx, base, id)?, "model_already_listed");
    if !contains(&tx, base, id)? {
        let changed = tx.execute(
            "INSERT INTO gateway_models(base_url,id,manual)
             SELECT ?1,?2,1 WHERE
               (SELECT count(*) FROM gateway_models WHERE base_url=?1 AND manual<>0)<?3",
            params![base, id, MAX_MANUAL_MODELS as i64],
        )?;
        ensure!(changed == 1, "model_library_limit");
        // A past catalog entry may still have its old enabled flag.
        write_enabled(&tx, base, id, false)?;
    } else {
        confirm_legacy_supplement(&tx, base, id)?;
    }
    if !title.is_empty() {
        write_alias(&tx, base, id, title)?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn delete_manual(db: &mut Connection, base: &str, id: &str) -> Result<()> {
    let tx = db.transaction()?;
    let removed = tx.execute(
        "DELETE FROM gateway_models WHERE base_url=?1 AND id=?2 AND manual<>0 AND listed_name IS NULL",
        params![base, id],
    )?;
    if removed != 0 {
        write_enabled(&tx, base, id, false)?;
        write_alias(&tx, base, id, "")?;
        tx.execute(
            "DELETE FROM gateway_model_favorites WHERE base_url=?1 AND id=?2",
            params![base, id],
        )?;
    }
    tx.execute(
        "UPDATE gateway_models SET manual=0 WHERE base_url=?1 AND id=?2 AND manual=1 AND listed_name IS NOT NULL",
        params![base, id],
    )?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{api::gateway::GatewayConnection, chat_store::ChatStore};

    #[test]
    fn favorite_survives_v21_upgrade_refresh_and_reopen_without_enabling_model() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("chat.sqlite");
        let base = "https://relay.invalid/first/v1";
        let other = "https://relay.invalid/second/v1";
        let id = "workbuddy/test";
        let model = GatewayModel {
            id: id.into(),
            name: "Original name".into(),
            native_tools_advertised: None,
        };
        let mut store = ChatStore::open(&path)?;
        for site in [base, other] {
            store.bind_configuration(
                &GatewayConnection {
                    base_url: site.into(),
                    model_id: id.into(),
                },
                "",
                std::slice::from_ref(&model),
                site == other,
                None,
            )?;
        }
        set_enabled(store.sql(), base, id, false)?;
        store.downgrade_v21_fixture()?;
        store.sql().pragma_update(None, "user_version", 21)?;
        drop(store);

        let mut store = ChatStore::open(&path)?;
        let before = store.connection()?;
        assert!(!list(store.sql(), base)?[0].favorite);
        set_favorite(store.sql(), base, id, true)?;
        assert!(set_favorite(store.sql(), base, "workbuddy/missing", true).is_err());
        let tx = store.sql().transaction()?;
        refresh(&tx, base, &[])?;
        tx.commit()?;
        assert!(list(store.sql(), base)?.is_empty());
        let tx = store.sql().transaction()?;
        refresh(
            &tx,
            base,
            &[GatewayModel {
                name: "Refreshed name".into(),
                ..model
            }],
        )?;
        tx.commit()?;
        drop(store);

        let mut store = ChatStore::open(&path)?;
        let entry = &list(store.sql(), base)?[0];
        assert_eq!(entry.name, "Refreshed name");
        assert!(entry.favorite && !entry.enabled);
        assert!(!list(store.sql(), other)?[0].favorite);
        assert_eq!(store.connection()?, before);
        set_favorite(store.sql(), base, id, false)?;
        assert!(!list(store.sql(), base)?[0].favorite);
        assert!(!enabled(store.sql(), base, id)?);
        Ok(())
    }

    #[test]
    fn aliases_survive_delisting_but_cannot_authorize_a_target() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let id = "workbuddy/test";
        let base = "https://one.invalid/v1";
        let other = "https://one.invalid/other/v1";
        let model = GatewayModel {
            id: id.into(),
            name: "网关名称".into(),
            native_tools_advertised: Some(true),
        };
        let mut store = ChatStore::open(&folder.path().join("aliases.sqlite"))?;
        let binding = |site: &str| GatewayConnection {
            base_url: site.into(),
            model_id: id.into(),
        };
        for site in [base, other] {
            store.bind_configuration(
                &binding(site),
                "",
                std::slice::from_ref(&model),
                site == base,
                None,
            )?;
        }
        let db = store.sql();
        rename(db, base, id, "常用模型")?;
        let row = &list(db, base)?[0];
        assert_eq!(row.name, "常用模型");
        assert!(row.listed && row.enabled && !row.manual);
        assert_eq!(
            save_manual(db, base, id, "Ignored")
                .unwrap_err()
                .to_string(),
            "model_already_listed"
        );
        record_native_tools_success(db, base, id)?;
        assert_eq!(list(db, base)?[0].native_tools_checked, Some(true));

        let tx = db.transaction()?;
        refresh(&tx, base, &[])?;
        tx.commit()?;
        assert!(!contains(db, base, id)?);
        assert!(list(db, base)?.is_empty());
        assert_eq!(
            rename(db, base, id, "Missing").unwrap_err().to_string(),
            "model"
        );
        assert_eq!(list(db, other)?[0].name, model.name);
        assert_eq!(list(db, other)?[0].native_tools_checked, None);

        let tx = db.transaction()?;
        refresh(&tx, base, std::slice::from_ref(&model))?;
        tx.commit()?;
        assert_eq!(list(db, base)?[0].name, "常用模型");
        rename(db, base, id, " ")?;
        assert_eq!(list(db, base)?[0].name, model.name);
        db.execute(
            "UPDATE gateway_connections SET incarnation='reconnected' WHERE base_url=?1",
            [base],
        )?;
        assert_eq!(list(db, base)?[0].native_tools_checked, None);
        rename(db, base, id, "Discarded with endpoint")?;
        save_manual(db, base, "workbuddy/supplement", "Supplement")?;
        store.remove_profile(base)?;
        assert!(list(store.sql(), base)?.is_empty());
        store.bind_configuration(&binding(base), "", std::slice::from_ref(&model), true, None)?;
        assert_eq!(list(store.sql(), base)?[0].name, model.name);
        assert!(!contains(store.sql(), base, "workbuddy/supplement")?);
        Ok(())
    }

    #[test]
    fn migrated_unlisted_entry_needs_review_even_if_rediscovered_then_unlisted() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("legacy-models.sqlite");
        let base = "https://legacy.invalid/v1";
        let id = "workbuddy/legacy";
        let catalog_id = "workbuddy/current";
        let binding = GatewayConnection {
            base_url: base.into(),
            model_id: catalog_id.into(),
        };
        let catalog_model = |id: &str, name: &str| GatewayModel {
            id: id.into(),
            name: name.into(),
            native_tools_advertised: None,
        };
        let current = catalog_model(catalog_id, "Current");
        let legacy = catalog_model(id, "Legacy now listed");

        let mut store = ChatStore::open(&path)?;
        store.bind_configuration(&binding, "", std::slice::from_ref(&current), true, None)?;
        crate::workspace_agent_store::remove_document_rename_schema_fixture(store.sql())?;
        remove_alias_schema_fixture(store.sql())?;
        store.sql().execute(
            "UPDATE gateway_models SET manual_name='Catalog alias' WHERE base_url=?1 AND id=?2",
            params![base, catalog_id],
        )?;
        store.sql().execute(
            "INSERT INTO gateway_models(base_url,id,manual_name) VALUES(?1,?2,'Legacy alias')",
            params![base, id],
        )?;
        store.sql().execute(
            "INSERT INTO gateway_model_settings(base_url,id,enabled) VALUES(?1,?2,1)",
            params![base, id],
        )?;
        store.sql().pragma_update(None, "user_version", 26)?;
        drop(store);

        let mut store = ChatStore::open(&path)?;
        assert_eq!(store.connection()?.as_ref(), Some(&binding));
        let db = store.sql();
        let rows = list(db, base)?;
        assert_eq!(rows[0].name, "Catalog alias");
        assert!(rows[0].listed && !rows[0].manual && rows[0].enabled);
        assert_eq!(rows[1].name, "Legacy alias");
        assert!(!rows[1].listed && rows[1].manual && !rows[1].enabled);
        let tx = db.transaction()?;
        refresh(&tx, base, &[current.clone(), legacy])?;
        tx.commit()?;
        assert!(!list(db, base)?[1].manual);
        set_enabled(db, base, id, true)?; // Enable the directory result, not an off-catalog target.
        let tx = db.transaction()?;
        refresh(&tx, base, &[current])?;
        tx.commit()?;
        assert!(!contains(db, base, id)?);
        save_manual(db, base, id, "")?;
        assert_eq!(list(db, base)?[1].name, "Legacy alias");
        assert!(!enabled(db, base, id)?);
        set_enabled(db, base, id, true)?;
        assert!(enabled(db, base, id)?);
        assert!(!listed(db, base, id)?);
        Ok(())
    }
}
