//! Backup snapshots are inert until explicitly selected against local profiles.
use anyhow::{Result, ensure};
use islemind_core::portable_chat::{PortableRoute, PortableRouteTarget};
use ring::digest::{SHA256, digest};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::api::gateway::{GatewayConnection, GatewayRoute};

const LOCAL_PREFIX: &str = "restored_route_";

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE archived_routes (
           conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES archived_chats(conversation_id) ON DELETE CASCADE,
           snapshot TEXT NOT NULL CHECK(length(snapshot) BETWEEN 1 AND 4096)
         ) STRICT, WITHOUT ROWID;",
    )?;
    Ok(())
}

pub(crate) fn park(db: &Connection, conversation: &str, json: &str) -> Result<()> {
    db.execute(
        "INSERT INTO archived_routes VALUES(?1,?2)",
        params![conversation, json],
    )?;
    Ok(())
}

pub(crate) fn archived(db: &Connection, conversation: &str) -> Result<Option<PortableRoute>> {
    let archive: Option<String> = db
        .query_row(
            "SELECT snapshot FROM archived_routes WHERE conversation_id=?1",
            [conversation],
            |r| r.get(0),
        )
        .optional()?;
    Ok(archive.as_deref().map(serde_json::from_str).transpose()?)
}

fn fingerprint(base: &str) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    let d = digest(&SHA256, base.as_bytes());
    d.as_ref()
        .iter()
        .flat_map(|b| {
            [
                HEX[(b >> 4) as usize] as char,
                HEX[(b & 15) as usize] as char,
            ]
        })
        .collect()
}

fn target(base: &str, model: &str) -> PortableRouteTarget {
    PortableRouteTarget {
        connection_fingerprint: fingerprint(base),
        model_id: model.to_owned(),
    }
}

pub(crate) fn capture(db: &Connection, conversation: &str) -> Result<Option<PortableRoute>> {
    if let Some(route) = super::selected(db, conversation)? {
        return Ok(Some(PortableRoute {
            name: route.name,
            primary: target(&route.base_url, &route.model_id),
            standby: route
                .fallback
                .map(|f| target(&f.connection.base_url, &f.connection.model_id)),
            group_alternates: route
                .group_alternates
                .map(|bases| bases.into_iter().map(|base| fingerprint(&base)).collect()),
        }));
    }
    archived(db, conversation)
}

pub(crate) fn match_target(
    connection_fingerprint: &str,
    profiles: &[GatewayConnection],
) -> Option<String> {
    profiles
        .iter()
        .find(|p| fingerprint(&p.base_url) == connection_fingerprint)
        .map(|p| p.base_url.clone())
}

pub(crate) fn local_id(conversation: &str) -> String {
    format!("{LOCAL_PREFIX}{conversation}")
}

pub(crate) fn requires_review(route: &GatewayRoute) -> bool {
    route.id.starts_with(LOCAL_PREFIX)
}

pub(crate) fn select(
    db: &Connection,
    conversation: &str,
    route: &GatewayRoute,
    standby_epoch: Option<&str>,
    group_targets: Option<&str>,
) -> Result<()> {
    let standby = route.fallback.as_ref().map(|f| &f.connection);
    let changed = db.execute(
        "INSERT INTO conversation_routes(conversation_id,route_id,name,base_url,model,revision,context_after,
             standby_base,standby_model,standby_allow,standby_epoch,group_targets)
         SELECT v.conversation_id,?2,?3,?4,?5,1,
             (SELECT coalesce(max(id),0) FROM turns WHERE conversation_id=?1),
             ?6,?7,CASE WHEN ?6 IS NOT NULL THEN 0 END,?8,?9
         FROM chat_view v JOIN archived_routes a USING(conversation_id) WHERE v.id=1 AND v.conversation_id=?1
         ON CONFLICT(conversation_id) DO UPDATE SET route_id=excluded.route_id,name=excluded.name,
           base_url=excluded.base_url,model=excluded.model,revision=excluded.revision,context_after=excluded.context_after,
           standby_base=excluded.standby_base,standby_model=excluded.standby_model,standby_allow=excluded.standby_allow,
           standby_epoch=excluded.standby_epoch,group_targets=excluded.group_targets",
        params![conversation, route.id, route.name, route.base_url, route.model_id,
            standby.map(|s| &s.base_url), standby.map(|s| &s.model_id), standby_epoch, group_targets],
    )?;
    ensure!(changed == 1, "route_changed");
    Ok(())
}
