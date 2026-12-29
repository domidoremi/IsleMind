use anyhow::{Context, Result, ensure};

use super::Database;
use crate::{
    api::gateway::{
        GatewayConnection, GatewayFallback, GatewayImportedRoute, GatewayImportedRouteTarget,
        GatewayRoute,
    },
    model_library,
    model_routes::{group, portable, profile_epoch},
};

impl Database {
    fn describe_imported_target(
        &mut self,
        fingerprint: &str,
        model: &str,
        profiles: &[GatewayConnection],
        require_listed: bool,
    ) -> Result<GatewayImportedRouteTarget> {
        let local = portable::match_target(fingerprint, profiles);
        let available = if let Some(local) = &local {
            self.target_available(local, model)?
                && (!require_listed || model_library::listed(self.store.sql(), local, model)?)
        } else {
            false
        };
        Ok(GatewayImportedRouteTarget {
            local_base_url: local,
            model_id: model.into(),
            available,
        })
    }

    pub(super) fn preview_imported_route(
        &mut self,
        conversation: &str,
        profiles: &[GatewayConnection],
    ) -> Result<Option<GatewayImportedRoute>> {
        let Some(snapshot) = portable::archived(self.store.sql(), conversation)? else {
            return Ok(None);
        };
        let primary = self.describe_imported_target(
            &snapshot.primary.connection_fingerprint,
            &snapshot.primary.model_id,
            profiles,
            snapshot.group_alternates.is_some(),
        )?;
        let standby = snapshot
            .standby
            .as_ref()
            .map(|target| {
                self.describe_imported_target(
                    &target.connection_fingerprint,
                    &target.model_id,
                    profiles,
                    true,
                )
            })
            .transpose()?;
        let group_alternates = snapshot
            .group_alternates
            .as_ref()
            .map(|members| {
                members
                    .iter()
                    .map(|fingerprint| {
                        self.describe_imported_target(
                            fingerprint,
                            &snapshot.primary.model_id,
                            profiles,
                            true,
                        )
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?;
        Ok(Some(GatewayImportedRoute {
            name: snapshot.name,
            primary,
            standby,
            group_alternates,
        }))
    }

    pub(super) fn select_imported_route(
        &mut self,
        conversation: &str,
        expected: &str,
        preview: &GatewayImportedRoute,
    ) -> Result<GatewayConnection> {
        ensure!(self.idle(), "busy");
        self.require_selected(conversation)?;
        ensure!(self.connection_revision == expected, "route_changed");
        let profiles = self.store.gateway_connections()?;
        let current = self.preview_imported_route(conversation, &profiles)?;
        ensure!(current.as_ref() == Some(preview), "route_changed");
        let connection = |target: &GatewayImportedRouteTarget| -> Result<GatewayConnection> {
            ensure!(target.available, "route_unavailable");
            Ok(GatewayConnection {
                base_url: target.local_base_url.clone().context("route_unavailable")?,
                model_id: target.model_id.clone(),
            })
        };
        let primary = connection(&preview.primary)?;
        let standby = preview.standby.as_ref().map(connection).transpose()?;
        let group_bases = preview
            .group_alternates
            .as_ref()
            .map(|members| {
                members
                    .iter()
                    .map(|member| connection(member).map(|target| target.base_url))
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?;
        let group_targets = group_bases
            .as_ref()
            .map(|members| {
                let mut bases = vec![primary.base_url.clone()];
                bases.extend(members.iter().cloned());
                group::prepare(self.store.sql(), &bases, &primary.model_id)
            })
            .transpose()?;
        let epoch = standby
            .as_ref()
            .map(|target| {
                profile_epoch(self.store.sql(), &target.base_url)?.context("route_unavailable")
            })
            .transpose()?;
        let revision = self.store.random_token()?;
        portable::select(
            self.store.sql(),
            conversation,
            &GatewayRoute {
                id: portable::local_id(conversation),
                name: preview.name.clone(),
                base_url: primary.base_url.clone(),
                model_id: primary.model_id.clone(),
                revision: 1,
                fallback: standby.map(|connection| GatewayFallback {
                    connection,
                    allow_cross_connection: false,
                }),
                group_alternates: group_bases,
            },
            epoch.as_deref(),
            group_targets.as_deref(),
        )?;
        self.configuration_changed(revision);
        Ok(primary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::gateway::GatewayModel,
        chat_service::{database, open_in},
        model_routes,
    };
    use islemind_core::portable_chat::{decode, encode_copies};
    use tempfile::tempdir;

    #[test]
    fn ordered_group_restores_only_after_all_exact_local_targets_are_ready() -> Result<()> {
        let dir = tempdir()?;
        let mut state = None;
        open_in(&mut state, &dir.path().join("group.sqlite"))?;
        let db = database(&mut state)?;
        let original = db.store.current_conversation()?;
        let model_id = "workbuddy/ordered";
        // Deliberately reverse lexical order for the two alternate paths.
        let bases = ["main", "z-first", "a-second"]
            .map(|name| format!("https://fixture.invalid/{name}/v1"));
        let connections = bases.each_ref().map(|base_url| GatewayConnection {
            base_url: base_url.clone(),
            model_id: model_id.into(),
        });
        let models = [GatewayModel {
            id: model_id.into(),
            name: "Ordered".into(),
            native_tools_advertised: None,
        }];
        let default = GatewayConnection {
            base_url: "https://fixture.invalid/same-model-at-another-path/v1".into(),
            model_id: model_id.into(),
        };
        for connection in &connections {
            db.store
                .bind_configuration(connection, "route-group-test-UA", &models, false, None)?;
        }
        db.store
            .bind_configuration(&default, "", &models, true, None)?;
        let template = model_routes::save_group(db.store.sql(), "Ordered", &bases, model_id, None)?;
        model_routes::select(db.store.sql(), &original, Some(&template))?;
        let (chats, _) = db
            .store
            .export_chats(Some(std::slice::from_ref(&original)))?;
        let bytes = encode_copies(&chats, 5, "0123456789abcdef0123456789abcdef")?;
        let wire = std::str::from_utf8(&bytes)?;
        assert!(!wire.contains("fixture.invalid") && !wire.contains("route-group-test-UA"));
        let decoded = decode(&bytes)?;
        db.store.import_chats(&decoded.chats)?;
        let copy = db.store.conversations()?[0].id.clone();
        db.store.select_conversation(&copy)?;
        assert_ne!(copy, original);
        assert_eq!(db.selected_connection(&copy)?, Some(default));
        assert!(db.ready_standby(&copy, &connections[0])?.is_none());

        let describe = |db: &mut Database| -> Result<GatewayImportedRoute> {
            Ok(db
                .preview_imported_route(&copy, &db.store.gateway_connections()?)?
                .unwrap())
        };
        let all_present = describe(db)?;
        db.store.remove_profile(&bases[1])?;
        let missing = describe(db)?;
        let members = missing.group_alternates.as_ref().unwrap();
        assert_eq!(members[0].local_base_url, None);
        assert_eq!(members[1].local_base_url.as_ref(), Some(&bases[2]));
        let revision = db.connection_revision.clone();
        assert_eq!(
            db.select_imported_route(&copy, &revision, &all_present)
                .unwrap_err()
                .to_string(),
            "route_changed"
        );
        assert_eq!(
            db.select_imported_route(&copy, &revision, &missing)
                .unwrap_err()
                .to_string(),
            "route_unavailable"
        );
        assert!(model_routes::selected(db.store.sql(), &copy)?.is_none());

        db.store
            .bind_configuration(&connections[1], "new-local-UA", &models, false, None)?;
        model_library::set_enabled(db.store.sql(), &bases[2], model_id, false)?;
        let disabled = describe(db)?;
        assert_eq!(
            disabled.group_alternates.as_ref().unwrap()[1]
                .local_base_url
                .as_ref(),
            Some(&bases[2])
        );
        assert_eq!(
            db.select_imported_route(&copy, &revision, &disabled)
                .unwrap_err()
                .to_string(),
            "route_unavailable"
        );
        assert!(model_routes::selected(db.store.sql(), &copy)?.is_none());
        model_library::set_enabled(db.store.sql(), &bases[2], model_id, true)?;
        let ready = describe(db)?;
        assert_eq!(
            db.select_imported_route(&copy, &revision, &ready)?,
            connections[0]
        );
        let selected = model_routes::selected(db.store.sql(), &copy)?.unwrap();
        assert_eq!(selected.group_alternates.as_deref(), Some(&bases[1..]));
        let first = db.ready_standby(&copy, &connections[0])?.unwrap();
        assert_eq!(first.target, connections[1]);
        assert!(first.ask_each_time);
        db.store.remove_profile(&bases[1])?;
        let next = db.ready_standby(&copy, &connections[0])?.unwrap();
        assert_eq!(next.target, connections[2]);
        assert!(next.ask_each_time);
        assert_eq!(
            model_routes::selected(db.store.sql(), &original)?,
            Some(template)
        );
        let (reexport, _) = db.store.export_chats(Some(&[copy]))?;
        assert_eq!(
            reexport[0].routing_snapshot,
            decoded.chats[0].routing_snapshot
        );
        Ok(())
    }

    #[test]
    fn a_route_copy_is_inert_until_exact_review_even_with_a_same_gateway_standby() -> Result<()> {
        let dir = tempdir()?;
        let mut state = None;
        open_in(&mut state, &dir.path().join("routes.sqlite"))?;
        let db = database(&mut state)?;
        let original = db.store.current_conversation()?;
        let base = "https://fixture.invalid/work/v1";
        let other_base = "https://fixture.invalid/other/v1";
        let primary = GatewayConnection {
            base_url: base.into(),
            model_id: "workbuddy/main".into(),
        };
        let backup = GatewayConnection {
            base_url: base.into(),
            model_id: "workbuddy/backup".into(),
        };
        let default = GatewayConnection {
            base_url: other_base.into(),
            model_id: primary.model_id.clone(),
        };
        let row = |conn: &GatewayConnection| GatewayModel {
            id: conn.model_id.clone(),
            name: conn.model_id.clone(),
            native_tools_advertised: None,
        };
        let models = [row(&primary), row(&backup)];
        db.store
            .bind_configuration(&primary, "synthetic-UA", &models, false, None)?;
        db.store
            .bind_configuration(&default, "", &models, true, None)?;
        let grant = GatewayFallback {
            connection: backup.clone(),
            allow_cross_connection: true,
        };
        let epoch = profile_epoch(db.store.sql(), base)?.unwrap();
        let mut route = model_routes::save(
            db.store.sql(),
            "工作路由",
            base,
            &primary.model_id,
            None,
            Some((&grant, &epoch)),
        )?;
        model_routes::select(db.store.sql(), &original, Some(&route))?;

        let (chats, _) = db
            .store
            .export_chats(Some(std::slice::from_ref(&original)))?;
        let bytes = encode_copies(&chats, 5, "00001111222233334444555566667777")?;
        let wire = std::str::from_utf8(&bytes)?;
        assert!(
            !wire.contains(base)
                && !wire.contains("synthetic-UA")
                && !wire.contains("allowCrossConnection")
        );
        let decoded = decode(&bytes)?;
        assert_eq!(decoded.chats[0].routing_snapshot, chats[0].routing_snapshot);
        db.store.import_chats(&decoded.chats)?;
        let copy = db.store.conversations()?[0].id.clone();
        assert_ne!(copy, original);
        db.store.select_conversation(&copy)?;
        assert_eq!(db.selected_connection(&copy)?, Some(default));
        assert!(model_routes::selected(db.store.sql(), &copy)?.is_none());

        let describe = |db: &mut Database| -> Result<GatewayImportedRoute> {
            let profiles = db.store.gateway_connections()?;
            Ok(db.preview_imported_route(&copy, &profiles)?.unwrap())
        };
        let previous = describe(db)?;
        let previous_revision = db.connection_revision.clone();
        db.store.remove_profile(base)?;
        route.fallback.as_mut().unwrap().allow_cross_connection = false;
        assert_eq!(
            model_routes::selected(db.store.sql(), &original)?,
            Some(route.clone())
        );
        let missing = describe(db)?;
        assert_eq!(missing.primary.local_base_url, None);
        assert!(!missing.primary.available);
        assert!(!missing.standby.as_ref().unwrap().available);
        assert_eq!(
            db.select_imported_route(&copy, &previous_revision, &missing)
                .unwrap_err()
                .to_string(),
            "route_unavailable"
        );

        db.store
            .bind_configuration(&primary, "new-local-UA", &models[..1], false, None)?;
        model_library::save_manual(db.store.sql(), base, &backup.model_id, "手动补录")?;
        model_library::set_enabled(db.store.sql(), base, &backup.model_id, true)?;
        let manual = describe(db)?;
        assert!(manual.primary.available && !manual.standby.unwrap().available);
        assert_eq!(
            db.select_imported_route(&copy, &previous_revision, &previous)
                .unwrap_err()
                .to_string(),
            "route_changed"
        );
        db.store
            .bind_configuration(&primary, "new-local-UA", &models, false, None)?;
        let current = describe(db)?;
        let revision = db.store.random_token()?;
        db.configuration_changed(revision.clone());
        assert_eq!(
            db.select_imported_route(&copy, &previous_revision, &current)
                .unwrap_err()
                .to_string(),
            "route_changed"
        );
        assert_eq!(
            db.select_imported_route(&copy, &revision, &current)?,
            primary
        );
        let active = model_routes::selected(db.store.sql(), &copy)?.unwrap();
        assert_eq!(active.name, route.name);
        assert!(!active.fallback.unwrap().allow_cross_connection);
        let standby = db.ready_standby(&copy, &primary)?.unwrap();
        assert!(standby.ask_each_time);
        assert_eq!(standby.target, backup);
        assert_eq!(
            model_routes::selected(db.store.sql(), &original)?,
            Some(route)
        );
        Ok(())
    }
}
