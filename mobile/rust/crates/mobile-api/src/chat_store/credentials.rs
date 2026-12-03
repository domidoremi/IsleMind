use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use super::ChatStore;
use crate::api::gateway::{
    GatewayCredentialRemoval, GatewayCredentialSettings, GatewayCredentialSlot, GatewayModel,
};

const ANONYMOUS: &str = "anonymous";
const LEGACY: &str = "legacy";

pub(super) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE gateway_connections ADD COLUMN credential_slot TEXT NOT NULL DEFAULT 'anonymous';
         CREATE TABLE gateway_credential_slots (
           base_url TEXT NOT NULL REFERENCES gateway_connections(base_url) ON DELETE CASCADE,
           id TEXT NOT NULL, label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 60),
           PRIMARY KEY (base_url,id)
         ) STRICT, WITHOUT ROWID;
         CREATE TABLE gateway_credential_removals (
           base_url TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(base_url,id)
         ) STRICT, WITHOUT ROWID;
         INSERT INTO gateway_credential_slots SELECT base_url,'legacy','原连接凭据' FROM gateway_connections;
         UPDATE gateway_connections SET credential_slot='legacy';",
    )?;
    Ok(())
}

fn is_named(id: &str) -> bool {
    id.strip_prefix("key-").is_some_and(|hex| {
        hex.len() == 32
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

pub(super) fn insert(db: &Connection, base: &str, slot: &GatewayCredentialSlot) -> Result<()> {
    ensure!(is_named(&slot.id), "credential_slot");
    let label = slot.label.trim();
    ensure!(
        (1..=60).contains(&label.chars().count()) && !slot.label.chars().any(char::is_control),
        "credential_label"
    );
    ensure!(
        db.execute(
            "INSERT INTO gateway_credential_slots(base_url,id,label)
             SELECT ?1,?2,?3 WHERE (SELECT count(*) FROM gateway_credential_slots
               WHERE base_url=?1 AND id<>'legacy')<8",
            params![base, slot.id, label],
        )? == 1,
        "credential_limit"
    );
    Ok(())
}

pub(super) fn set_active(db: &Connection, base: &str, id: &str) -> Result<()> {
    db.execute(
        "UPDATE gateway_connections SET credential_slot=?2,incarnation=lower(hex(randomblob(16))),
           context_after=(SELECT coalesce(max(id),0) FROM turns) WHERE base_url=?1",
        params![base, id],
    )?;
    revoke_standby_consent(db, base)
}

pub(super) fn revoke_standby_consent(db: &Connection, base: &str) -> Result<()> {
    for table in ["gateway_routes", "conversation_routes"] {
        db.execute(
            &format!("UPDATE {table} SET standby_allow=0 WHERE standby_allow=1 AND (base_url=?1 OR standby_base=?1)"),
            [base],
        )?;
    }
    Ok(())
}

impl ChatStore {
    pub(crate) fn credential_settings(
        &self,
        base: &str,
        revision: &str,
    ) -> Result<GatewayCredentialSettings> {
        let current = self.active_credential(base)?;
        let registered = current.is_some();
        let mut slots = vec![GatewayCredentialSlot {
            id: ANONYMOUS.into(),
            label: "不使用密钥".into(),
        }];
        let mut stmt = self.0.prepare(
            "SELECT id,label FROM gateway_credential_slots WHERE base_url=?1 ORDER BY id='legacy' DESC,label,id",
        )?;
        for row in stmt.query_map([base], |row| {
            Ok(GatewayCredentialSlot {
                id: row.get(0)?,
                label: row.get(1)?,
            })
        })? {
            slots.push(row?);
        }
        Ok(GatewayCredentialSettings {
            revision: revision.into(),
            active_id: current.unwrap_or_else(|| ANONYMOUS.into()),
            registered,
            slots,
        })
    }

    fn active_credential(&self, base: &str) -> Result<Option<String>> {
        Ok(self
            .0
            .query_row(
                "SELECT credential_slot FROM gateway_connections WHERE base_url=?1",
                [base],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub(crate) fn add_credential(&self, base: &str, slot: &GatewayCredentialSlot) -> Result<()> {
        self.active_credential(base)?.context("binding")?;
        insert(&self.0, base, slot)
    }

    pub(crate) fn remove_credential(&mut self, base: &str, id: &str) -> Result<()> {
        ensure!(id == LEGACY || is_named(id), "credential_slot");
        let active = self.active_credential(base)?.context("binding")?;
        ensure!(active != id, "credential_active");
        let tx = self.0.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO gateway_credential_removals
             SELECT base_url,id FROM gateway_credential_slots WHERE base_url=?1 AND id=?2",
            params![base, id],
        )?;
        tx.execute(
            "DELETE FROM gateway_credential_slots WHERE base_url=?1 AND id=?2",
            params![base, id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn pending_credential_removals(&self) -> Result<Vec<GatewayCredentialRemoval>> {
        let mut stmt = self
            .0
            .prepare("SELECT base_url,id FROM gateway_credential_removals ORDER BY base_url,id")?;
        Ok(stmt
            .query_map([], |row| {
                Ok(GatewayCredentialRemoval {
                    base_url: row.get(0)?,
                    id: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn finish_credential_removal(&self, base: &str, id: &str) -> Result<()> {
        self.0.execute(
            "DELETE FROM gateway_credential_removals WHERE base_url=?1 AND id=?2",
            params![base, id],
        )?;
        Ok(())
    }

    pub(crate) fn remove_profile(&mut self, base: &str) -> Result<()> {
        let tx = self.0.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO gateway_credential_removals
            SELECT base_url,id FROM gateway_credential_slots WHERE base_url=?1",
            [base],
        )?;
        tx.execute("DELETE FROM gateway_connections WHERE base_url=?1", [base])?;
        tx.execute(
            "DELETE FROM gateway_model_settings WHERE base_url=?1",
            [base],
        )?;
        tx.execute("DELETE FROM gateway_user_agents WHERE base_url=?1", [base])?;
        revoke_standby_consent(&tx, base)?;
        tx.commit()?;
        Ok(())
    }

    fn check_new_active_credential(&self, base: &str, id: &str) -> Result<()> {
        let active = self.active_credential(base)?.context("binding")?;
        ensure!(active != id, "credential_active");
        ensure!(id == ANONYMOUS || self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM gateway_credential_slots WHERE base_url=?1 AND id=?2)",
            params![base, id],
            |row| row.get::<_, bool>(0),
        )?, "credential_slot");
        Ok(())
    }

    pub(crate) fn credential_activation_user_agent(&self, base: &str, id: &str) -> Result<String> {
        self.check_new_active_credential(base, id)?;
        self.user_agent(base)
    }

    pub(crate) fn switch_credential(
        &mut self,
        base: &str,
        id: &str,
        model: &str,
        rows: &[GatewayModel],
    ) -> Result<()> {
        self.check_new_active_credential(base, id)?;
        ensure!(
            crate::gateway::valid_model(model) && rows.iter().any(|row| row.id == model),
            "credential_model"
        );
        let tx = self.0.transaction()?;
        set_active(&tx, base, id)?;
        crate::model_library::refresh(&tx, base, rows)?;
        if !crate::model_library::enabled(&tx, base, model)? {
            crate::model_library::set_enabled(&tx, base, model, true)?;
        }
        tx.execute(
            "UPDATE gateway_connections SET model=?2 WHERE base_url=?1",
            params![base, model],
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::gateway::{GatewayConnection, GatewayFallback},
        model_routes,
    };

    #[test]
    fn v15_keeps_prior_binding_and_uses_the_legacy_slot_only_for_old_profiles() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("credentials.sqlite");
        let mut store = ChatStore::open(&path)?;
        let profile = GatewayConnection {
            base_url: "https://one.invalid/v1".into(),
            model_id: "workbuddy/example".into(),
        };
        let conversation = store.current_conversation()?;
        store.save_draft(&conversation, "do not send on reopen")?;
        store.bind_configuration(&profile, "synthetic-UA", &[], true, None)?;
        store.downgrade_v15_fixture()?;
        store.sql().pragma_update(None, "user_version", 15)?;
        drop(store);

        let mut store = ChatStore::open(&path)?;
        assert_eq!(store.connection()?, Some(profile.clone()));
        assert_eq!(store.user_agent(&profile.base_url)?, "synthetic-UA");
        assert_eq!(store.draft(&conversation)?, "do not send on reopen");
        let old = store.credential_settings(&profile.base_url, "revision")?;
        assert_eq!(old.active_id, LEGACY);
        assert!(old.registered && old.slots.iter().any(|slot| slot.id == LEGACY));

        let fresh = GatewayConnection {
            base_url: "https://one.invalid/other/v1".into(),
            ..profile
        };
        store.bind_configuration(&fresh, "", &[], false, None)?;
        let new = store.credential_settings(&fresh.base_url, "revision")?;
        assert!(new.registered);
        assert_eq!(new.active_id, ANONYMOUS);
        assert_eq!(new.slots.len(), 1);
        Ok(())
    }

    #[test]
    fn removal_survives_reopen_without_restoring_the_slot() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("credentials.sqlite");
        let mut store = ChatStore::open(&path)?;
        let profile = GatewayConnection {
            base_url: "https://one.invalid/a/v1".into(),
            model_id: "workbuddy/example".into(),
        };
        let base = &profile.base_url;
        let slot = GatewayCredentialSlot {
            id: format!("key-{}", store.random_token()?),
            label: "Test key".into(),
        };
        store.bind_configuration(&profile, "", &[], true, None)?;
        store.add_credential(base, &slot)?;
        store.remove_credential(base, &slot.id)?;
        drop(store);

        let store = ChatStore::open(&path)?;
        assert_eq!(store.connection()?, Some(profile.clone()));
        let config = store.credential_settings(base, "revision")?;
        assert_eq!(config.active_id, ANONYMOUS);
        assert!(!config.slots.iter().any(|row| row.id == slot.id));
        assert!(
            store
                .credential_activation_user_agent(base, &slot.id)
                .is_err()
        );
        assert_eq!(
            store.pending_credential_removals()?,
            vec![GatewayCredentialRemoval {
                base_url: base.clone(),
                id: slot.id.clone()
            }]
        );
        store.finish_credential_removal("https://one.invalid/b/v1", &slot.id)?;
        assert_eq!(store.pending_credential_removals()?.len(), 1);
        store.finish_credential_removal(base, &slot.id)?;
        assert!(store.pending_credential_removals()?.is_empty());
        Ok(())
    }

    #[test]
    fn removed_connection_cannot_restore_automatic_standby() -> Result<()> {
        for previously_removed in [false, true] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("routes.sqlite");
            let mut store = ChatStore::open(&path)?;
            let connection = |path: &str| GatewayConnection {
                base_url: format!("https://one.invalid/{path}/v1"),
                model_id: "workbuddy/example".into(),
            };
            let primary = connection("primary");
            let standby = connection("standby");
            let independent = connection("independent");
            for profile in [&primary, &standby, &independent] {
                store.bind_configuration(profile, "", &[], false, None)?;
            }
            let fallback = GatewayFallback {
                connection: standby.clone(),
                allow_cross_connection: true,
            };
            let epoch = model_routes::profile_epoch(store.sql(), &standby.base_url)?
                .context("missing standby profile")?;
            let mut save_route = |name, endpoint: &GatewayConnection| {
                model_routes::save(
                    store.sql(),
                    name,
                    &endpoint.base_url,
                    &endpoint.model_id,
                    None,
                    Some((&fallback, &epoch)),
                )
            };
            let mut route = save_route("Original", &primary)?;
            let other = save_route("Independent", &independent)?;
            let conversation = store.current_conversation()?;
            model_routes::select(store.sql(), &conversation, Some(&route))?;
            store.save_draft(&conversation, "keep this draft")?;

            route
                .fallback
                .as_mut()
                .context("missing standby")?
                .allow_cross_connection = false;
            if previously_removed {
                // An older version could leave permission in both route records.
                store.sql().execute(
                    "DELETE FROM gateway_connections WHERE base_url=?1",
                    [&primary.base_url],
                )?;
            } else {
                store.remove_profile(&primary.base_url)?;
                assert_eq!(
                    model_routes::list(store.sql())?,
                    vec![other.clone(), route.clone()]
                );
                assert_eq!(
                    model_routes::selected(store.sql(), &conversation)?,
                    Some(route.clone())
                );
            }
            drop(store);

            let mut store = ChatStore::open(&path)?;
            store.bind_configuration(&primary, "", &[], false, None)?;
            assert_eq!(model_routes::list(store.sql())?, vec![other, route.clone()]);
            assert_eq!(
                model_routes::selected(store.sql(), &conversation)?,
                Some(route)
            );
            assert_eq!(store.draft(&conversation)?, "keep this draft");
        }
        Ok(())
    }
}
