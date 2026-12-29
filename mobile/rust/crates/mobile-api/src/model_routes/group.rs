//! Ordered standbys share the plan's exact model and require per-send consent.
use std::collections::HashSet;

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use crate::{api::gateway::GatewayConnection, gateway, model_library};

#[derive(Deserialize, Serialize)]
pub(super) struct Alternate {
    base: String,
    epoch: String,
}

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    for table in ["gateway_routes", "conversation_routes"] {
        tx.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN group_targets TEXT CHECK (
               group_targets IS NULL OR (standby_base IS NULL AND length(group_targets) BETWEEN 1 AND 32768));"
        ))?;
    }
    Ok(())
}

pub(crate) fn listed_target(db: &Connection, base: &str, model: &str) -> Result<bool> {
    Ok(model_library::listed(db, base, model)? && model_library::enabled(db, base, model)?)
}

pub(crate) fn prepare(db: &Connection, bases: &[String], model: &str) -> Result<String> {
    ensure!((2..=5).contains(&bases.len()), "route_group_size");
    ensure!(gateway::valid_model(model), "model");
    let mut unique = HashSet::with_capacity(bases.len());
    let mut targets = Vec::with_capacity(bases.len() - 1);
    for (index, base) in bases.iter().enumerate() {
        ensure!(unique.insert(base), "route_same_target");
        ensure!(listed_target(db, base, model)?, "route_unavailable");
        let epoch = super::profile_epoch(db, base)?.context("route_unavailable")?;
        if index != 0 {
            targets.push(Alternate {
                base: base.clone(),
                epoch,
            });
        }
    }
    Ok(serde_json::to_string(&targets)?)
}

pub(super) fn names(json: &str) -> serde_json::Result<Vec<String>> {
    Ok(serde_json::from_str::<Vec<Alternate>>(json)?
        .into_iter()
        .map(|target| target.base)
        .collect())
}

pub(crate) fn first_ready(
    db: &Connection,
    conversation: &str,
    model: &str,
) -> Result<Option<GatewayConnection>> {
    let group: Option<String> = db
        .query_row(
            "SELECT group_targets FROM conversation_routes WHERE conversation_id=?1",
            [conversation],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let Some(group) = group else { return Ok(None) };
    for alternate in serde_json::from_str::<Vec<Alternate>>(&group)? {
        if listed_target(db, &alternate.base, model)?
            && super::profile_epoch(db, &alternate.base)?.as_ref() == Some(&alternate.epoch)
        {
            return Ok(Some(GatewayConnection {
                base_url: alternate.base,
                model_id: model.into(),
            }));
        }
    }
    Ok(None)
}
