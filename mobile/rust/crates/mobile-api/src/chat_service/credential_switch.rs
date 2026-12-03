use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};

use super::{Database, check_credential_revision, database, state};
use crate::{
    api::gateway::{GatewayCredentialSwitchPreview, GatewayModel},
    model_library,
};

const PREVIEW_LIFETIME: Duration = Duration::from_secs(5 * 60);

pub(super) struct Pending {
    ticket: String,
    revision: String,
    base: String,
    slot: String,
    expires: Instant,
    rows: Option<Vec<GatewayModel>>,
}

impl Database {
    fn begin_credential_switch(
        &mut self,
        base: &str,
        expected: &str,
        slot: &str,
        key: &str,
    ) -> Result<(String, String)> {
        check_credential_revision(self, expected)?;
        ensure!(
            matches!(slot, "anonymous" | "legacy") || !key.is_empty(),
            "credential_missing"
        );
        ensure!(slot != "anonymous" || key.is_empty(), "credential_slot");
        let ua = self.store.credential_activation_user_agent(base, slot)?;
        let ticket = self.store.random_token()?;
        self.pending_credential_switch = Some(Pending {
            ticket: ticket.clone(),
            revision: expected.into(),
            base: base.into(),
            slot: slot.into(),
            expires: Instant::now() + PREVIEW_LIFETIME,
            rows: None,
        });
        Ok((ticket, ua))
    }

    fn pending_credential_switch(&self, ticket: &str) -> Result<&Pending> {
        let pending = self
            .pending_credential_switch
            .as_ref()
            .filter(|p| p.ticket == ticket && Instant::now() < p.expires)
            .context("credential_stale")?;
        check_credential_revision(self, &pending.revision)?;
        Ok(pending)
    }

    fn preview_credential_switch(
        &mut self,
        ticket: &str,
        rows: Vec<GatewayModel>,
    ) -> Result<GatewayCredentialSwitchPreview> {
        let pending = self.pending_credential_switch(ticket)?;
        ensure!(pending.rows.is_none(), "credential_stale");
        self.store
            .credential_activation_user_agent(&pending.base, &pending.slot)?;
        let base = pending.base.clone();
        let profile = self.store.gateway_profile(&base)?.context("binding")?;
        ensure!(!rows.is_empty(), "credential_model");
        let mut disabled_model_ids = Vec::new();
        for model in &rows {
            if !model_library::enabled(self.store.sql(), &base, &model.id)? {
                disabled_model_ids.push(model.id.clone());
            }
        }
        self.pending_credential_switch
            .as_mut()
            .context("credential_stale")?
            .rows = Some(rows.clone());
        Ok(GatewayCredentialSwitchPreview {
            ticket: ticket.into(),
            current_model_id: profile.model_id,
            models: rows,
            disabled_model_ids,
        })
    }

    fn commit_credential_switch(&mut self, ticket: &str, model: &str) -> Result<()> {
        self.pending_credential_switch(ticket)?;
        let pending = self
            .pending_credential_switch
            .take()
            .context("credential_stale")?;
        let rows = pending.rows.context("credential_stale")?;
        let revision = self.store.random_token()?;
        self.store
            .switch_credential(&pending.base, &pending.slot, model, &rows)?;
        self.configuration_changed(revision);
        self.catalog = None;
        Ok(())
    }

    fn discard_credential_switch(&mut self, ticket: &str) {
        if self
            .pending_credential_switch
            .as_ref()
            .is_some_and(|p| p.ticket == ticket)
        {
            self.pending_credential_switch = None;
        }
    }
}

pub(crate) fn begin_credential_switch(
    base: &str,
    expected: &str,
    slot: &str,
    key: &str,
) -> Result<(String, String)> {
    database(&mut *state()?)?.begin_credential_switch(base, expected, slot, key)
}

pub(crate) fn preview_credential_switch(
    ticket: &str,
    rows: Vec<GatewayModel>,
) -> Result<GatewayCredentialSwitchPreview> {
    database(&mut *state()?)?.preview_credential_switch(ticket, rows)
}

pub(crate) fn commit_credential_switch(ticket: &str, model: &str) -> Result<()> {
    database(&mut *state()?)?.commit_credential_switch(ticket, model)
}

pub(crate) fn discard_credential_switch(ticket: &str) -> Result<()> {
    database(&mut *state()?)?.discard_credential_switch(ticket);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::gateway::{GatewayConnection, GatewayCredentialSlot, GatewayFallback},
        chat_service::open_in,
        model_routes,
    };

    const BASE: &str = "https://example.invalid/a/v1";

    fn model(id: &str) -> GatewayModel {
        GatewayModel {
            id: id.into(),
            name: id.into(),
            native_tools_advertised: None,
        }
    }

    fn set_up(db: &mut Database) -> Result<(GatewayConnection, String, String)> {
        let primary = GatewayConnection {
            base_url: BASE.into(),
            model_id: "workbuddy/old".into(),
        };
        db.store.bind_configuration(
            &primary,
            "fixture-UA",
            &[model(&primary.model_id)],
            true,
            None,
        )?;
        let slot = format!("key-{}", db.store.random_token()?);
        db.store.add_credential(
            BASE,
            &GatewayCredentialSlot {
                id: slot.clone(),
                label: "Alternate".into(),
            },
        )?;
        Ok((primary, db.connection_revision.clone(), slot))
    }

    #[test]
    fn switching_disjoint_catalogs_changes_default_and_revokes_authority_without_rebinding_routes()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut state = None;
        open_in(&mut state, &dir.path().join("switch.sqlite"))?;
        let db = database(&mut state)?;
        let (primary, revision, slot) = set_up(db)?;
        let conversation = db.store.current_conversation()?;
        let standby = GatewayConnection {
            base_url: "https://example.invalid/other/v1".into(),
            model_id: "workbuddy/standby".into(),
        };
        db.store
            .bind_configuration(&standby, "", &[model(&standby.model_id)], false, None)?;
        let grant = (
            GatewayFallback {
                connection: standby.clone(),
                allow_cross_connection: true,
            },
            model_routes::profile_epoch(db.store.sql(), &standby.base_url)?.unwrap(),
        );
        let route = model_routes::save(
            db.store.sql(),
            "Original",
            BASE,
            &primary.model_id,
            None,
            Some((&grant.0, &grant.1)),
        )?;
        model_routes::select(db.store.sql(), &conversation, Some(&route))?;
        let profile_epoch = model_routes::profile_epoch(db.store.sql(), BASE)?.unwrap();
        model_library::record_check(
            db.store.sql(),
            BASE,
            &primary.model_id,
            &profile_epoch,
            true,
        )?;
        let next = model("workbuddy-ai/new");
        let unselected = model("workbuddy-ai/unselected");
        model_library::set_enabled(db.store.sql(), BASE, &next.id, false)?;
        model_library::set_enabled(db.store.sql(), BASE, &unselected.id, false)?;
        let (ticket, ua) = db.begin_credential_switch(BASE, &revision, &slot, "synthetic")?;
        assert_eq!(ua, "fixture-UA");
        let preview =
            db.preview_credential_switch(&ticket, vec![next.clone(), unselected.clone()])?;
        assert_eq!(preview.current_model_id, primary.model_id);
        assert_eq!(
            preview.disabled_model_ids,
            [next.id.clone(), unselected.id.clone()]
        );
        assert_eq!(db.store.connection()?, Some(primary.clone()));
        assert_eq!(
            db.store.credential_settings(BASE, &revision)?.active_id,
            "anonymous"
        );
        db.commit_credential_switch(&ticket, &next.id)?;
        assert_ne!(db.connection_revision, revision);
        assert_eq!(
            db.store.credential_settings(BASE, &revision)?.active_id,
            slot
        );
        assert_eq!(db.store.connection()?.unwrap().model_id, next.id);
        assert!(model_library::enabled(db.store.sql(), BASE, &next.id)?);
        assert!(!model_library::enabled(
            db.store.sql(),
            BASE,
            &unselected.id
        )?);
        assert_ne!(
            model_routes::profile_epoch(db.store.sql(), BASE)?,
            Some(profile_epoch)
        );
        assert_eq!(db.store.user_agent(BASE)?, "fixture-UA");
        let pinned = model_routes::selected(db.store.sql(), &conversation)?.unwrap();
        assert_eq!((pinned.id, pinned.model_id), (route.id, primary.model_id));
        assert!(!pinned.fallback.unwrap().allow_cross_connection);
        assert!(db.selected_connection(&conversation)?.is_none());
        assert!(db.commit_credential_switch(&ticket, &next.id).is_err());
        Ok(())
    }

    #[test]
    fn cancellation_supersession_and_configuration_changes_do_not_switch_credentials() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let mut state = None;
        open_in(&mut state, &dir.path().join("cancelled.sqlite"))?;
        let db = database(&mut state)?;
        let (primary, revision, slot) = set_up(db)?;
        let next = model("workbuddy-ai/next");
        let (cancelled, _) = db.begin_credential_switch(BASE, &revision, &slot, "synthetic")?;
        db.preview_credential_switch(&cancelled, vec![next.clone()])?;
        db.discard_credential_switch(&cancelled);
        assert!(db.commit_credential_switch(&cancelled, &next.id).is_err());
        let (older, _) = db.begin_credential_switch(BASE, &revision, &slot, "synthetic")?;
        let (newer, _) = db.begin_credential_switch(BASE, &revision, &slot, "synthetic")?;
        assert!(
            db.preview_credential_switch(&older, vec![next.clone()])
                .is_err()
        );
        db.discard_credential_switch(&older);
        assert!(
            db.preview_credential_switch(&newer, vec![next.clone()])
                .is_ok()
        );
        assert!(
            db.commit_credential_switch(&newer, &primary.model_id)
                .is_err()
        );
        let (stale, _) = db.begin_credential_switch(BASE, &revision, &slot, "synthetic")?;
        db.preview_credential_switch(&stale, vec![next.clone()])?;
        db.configuration_changed(db.store.random_token()?);
        assert!(db.commit_credential_switch(&stale, &next.id).is_err());
        assert_eq!(db.store.connection()?, Some(primary));
        assert_eq!(
            db.store.credential_settings(BASE, &revision)?.active_id,
            "anonymous"
        );
        assert!(!model_library::listed(db.store.sql(), BASE, &next.id)?);
        Ok(())
    }
}
