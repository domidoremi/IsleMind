//! Templates are local names; a conversation owns the exact selected revision.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::api::gateway::{GatewayConnection, GatewayFallback, GatewayRoute, GatewayRouteReceipt};

pub(crate) mod group;
pub(crate) mod portable;

pub(crate) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE gateway_routes(
           id TEXT PRIMARY KEY NOT NULL DEFAULT ('route_'||lower(hex(randomblob(16)))),
           name TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
           revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 2147483647)
         ) STRICT;
         CREATE TABLE conversation_routes(
           conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
           route_id TEXT, name TEXT, base_url TEXT, model TEXT, revision INTEGER,
           context_after INTEGER NOT NULL,
           CHECK ((route_id IS NULL AND name IS NULL AND base_url IS NULL AND model IS NULL AND revision IS NULL)
               OR (route_id IS NOT NULL AND name IS NOT NULL AND base_url IS NOT NULL AND model IS NOT NULL AND revision IS NOT NULL))
         ) STRICT;",
    )?;
    Ok(())
}

pub(crate) fn migrate_standby(tx: &Transaction<'_>) -> Result<()> {
    for table in ["gateway_routes", "conversation_routes"] {
        tx.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN standby_base TEXT;
             ALTER TABLE {table} ADD COLUMN standby_model TEXT;
             ALTER TABLE {table} ADD COLUMN standby_allow INTEGER;
             ALTER TABLE {table} ADD COLUMN standby_epoch TEXT CHECK (
                (standby_base IS NULL AND standby_model IS NULL AND standby_allow IS NULL AND standby_epoch IS NULL)
                OR (standby_base IS NOT NULL AND standby_model IS NOT NULL AND standby_allow IS NOT NULL
                    AND standby_allow IN (0,1) AND standby_epoch IS NOT NULL));"
        ))?;
    }
    tx.execute_batch(
        "CREATE TABLE turn_dispatch (
            turn_id INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
            route_name TEXT, base_url TEXT NOT NULL, model TEXT NOT NULL,
            standby_base TEXT, standby_model TEXT,
            CHECK ((standby_base IS NULL)=(standby_model IS NULL))
         ) STRICT;",
    )?;
    Ok(())
}

fn route(row: &Row<'_>) -> rusqlite::Result<GatewayRoute> {
    let fallback = if let Some(base_url) = row.get(5)? {
        Some(GatewayFallback {
            connection: GatewayConnection {
                base_url,
                model_id: row.get(6)?,
            },
            allow_cross_connection: row.get(7)?,
        })
    } else {
        None
    };
    let group_alternates = row
        .get::<_, Option<String>>(8)?
        .as_deref()
        .map(group::names)
        .transpose()
        .map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(err))
        })?;
    Ok(GatewayRoute {
        id: row.get(0)?,
        name: row.get(1)?,
        base_url: row.get(2)?,
        model_id: row.get(3)?,
        revision: row.get(4)?,
        fallback,
        group_alternates,
    })
}

pub(crate) fn list(db: &Connection) -> Result<Vec<GatewayRoute>> {
    let mut stmt = db.prepare(
        "SELECT id,name,base_url,model,revision,standby_base,standby_model,standby_allow,group_targets
         FROM gateway_routes ORDER BY name,id",
    )?;
    Ok(stmt
        .query_map([], route)?
        .collect::<rusqlite::Result<_>>()?)
}

fn get(db: &Connection, id: &str) -> Result<Option<GatewayRoute>> {
    Ok(db
        .query_row(
            "SELECT id,name,base_url,model,revision,standby_base,standby_model,standby_allow,group_targets
             FROM gateway_routes WHERE id=?1",
            [id],
            route,
        )
        .optional()?)
}

pub(crate) fn save(
    db: &Connection,
    name: &str,
    base: &str,
    model: &str,
    original: Option<&GatewayRoute>,
    standby: Option<(&GatewayFallback, &str)>,
) -> Result<GatewayRoute> {
    save_plan(db, name, base, model, original, standby, None)
}

pub(crate) fn save_group(
    db: &Connection,
    name: &str,
    bases: &[String],
    model: &str,
    original: Option<&GatewayRoute>,
) -> Result<GatewayRoute> {
    let targets = group::prepare(db, bases, model)?;
    save_plan(db, name, &bases[0], model, original, None, Some(&targets))
}

fn save_plan(
    db: &Connection,
    name: &str,
    base: &str,
    model: &str,
    original: Option<&GatewayRoute>,
    standby: Option<(&GatewayFallback, &str)>,
    group_targets: Option<&str>,
) -> Result<GatewayRoute> {
    let title = name.trim();
    ensure!(
        !title.is_empty() && title.chars().count() <= 60 && !name.chars().any(char::is_control),
        "route_name"
    );
    let standby_base = standby.map(|(f, _)| &f.connection.base_url);
    let standby_model = standby.map(|(f, _)| &f.connection.model_id);
    let standby_allow = standby.map(|(f, _)| f.allow_cross_connection);
    let standby_epoch = standby.map(|(_, epoch)| epoch);
    if let Some(old) = original {
        ensure!(get(db, &old.id)?.as_ref() == Some(old), "route_changed");
        ensure!(
            old.group_alternates.is_some() == group_targets.is_some(),
            "route_changed"
        );
        if old.base_url == base
            && old.model_id == model
            && let Some((target, epoch)) = standby
            && target.allow_cross_connection
            && old.fallback.as_ref() == Some(target)
        {
            // A rename can preserve consent, but not grant it to a replacement connection.
            let unchanged: bool = db.query_row(
                "SELECT standby_epoch=?2 FROM gateway_routes WHERE id=?1",
                params![old.id, epoch],
                |row| row.get(0),
            )?;
            ensure!(unchanged, "route_consent_changed");
        }
        return Ok(db.query_row(
            "UPDATE gateway_routes SET name=?1,base_url=?2,model=?3,revision=revision+1,
               standby_base=?4,standby_model=?5,standby_allow=?6,standby_epoch=?7,group_targets=?8
             WHERE id=?9 AND revision=?10
             RETURNING id,name,base_url,model,revision,standby_base,standby_model,standby_allow,group_targets",
            params![
                title,
                base,
                model,
                standby_base,
                standby_model,
                standby_allow,
                standby_epoch,
                group_targets,
                old.id,
                old.revision
            ],
            route,
        )?);
    }
    db.query_row(
        "INSERT INTO gateway_routes(name,base_url,model,revision,standby_base,standby_model,standby_allow,standby_epoch,group_targets)
         SELECT ?1,?2,?3,1,?4,?5,?6,?7,?8 WHERE (SELECT count(*) FROM gateway_routes)<50
         RETURNING id,name,base_url,model,revision,standby_base,standby_model,standby_allow,group_targets",
        params![title,base,model,standby_base,standby_model,standby_allow,standby_epoch,group_targets],
        route,
    )
    .optional()?
    .context("route_limit")
}

pub(crate) fn delete(db: &Connection, original: &GatewayRoute) -> Result<()> {
    ensure!(
        get(db, &original.id)?.as_ref() == Some(original),
        "route_changed"
    );
    db.execute("DELETE FROM gateway_routes WHERE id=?1", [&original.id])?;
    Ok(())
}

pub(crate) fn selected(db: &Connection, conversation: &str) -> Result<Option<GatewayRoute>> {
    Ok(db
        .query_row(
            "SELECT v.route_id,v.name,v.base_url,v.model,v.revision,v.standby_base,v.standby_model,v.standby_allow,v.group_targets
             FROM conversation_routes v
         WHERE v.conversation_id=?1 AND v.route_id IS NOT NULL",
            [conversation],
            route,
        )
        .optional()?)
}

pub(crate) fn select(
    db: &Connection,
    conversation: &str,
    choice: Option<&GatewayRoute>,
) -> Result<()> {
    if let Some(choice) = choice {
        ensure!(
            get(db, &choice.id)?.as_ref() == Some(choice),
            "route_changed"
        );
    }
    let changed = db.execute(
        "INSERT INTO conversation_routes(conversation_id,route_id,name,base_url,model,revision,context_after,
             standby_base,standby_model,standby_allow,standby_epoch,group_targets)
         SELECT v.conversation_id,r.id,r.name,r.base_url,r.model,r.revision,
             (SELECT coalesce(max(id),0) FROM turns WHERE conversation_id=?1),
             r.standby_base,r.standby_model,r.standby_allow,r.standby_epoch,r.group_targets
         FROM chat_view v LEFT JOIN gateway_routes r ON r.id=?2 WHERE v.id=1 AND v.conversation_id=?1
         ON CONFLICT(conversation_id) DO UPDATE SET route_id=excluded.route_id,name=excluded.name,
           base_url=excluded.base_url,model=excluded.model,revision=excluded.revision,context_after=excluded.context_after,
           standby_base=excluded.standby_base,standby_model=excluded.standby_model,
           standby_allow=excluded.standby_allow,standby_epoch=excluded.standby_epoch,group_targets=excluded.group_targets",
        params![conversation, choice.map(|r| &r.id)],
    )?;
    ensure!(changed == 1, "conversation");
    Ok(())
}

pub(crate) fn profile_epoch(db: &Connection, base: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT incarnation FROM gateway_connections WHERE base_url=?1",
            [base],
            |r| r.get(0),
        )
        .optional()?)
}

pub(crate) fn standby_grant_current(db: &Connection, conversation: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM conversation_routes r JOIN gateway_connections g ON g.base_url=r.standby_base
         WHERE r.conversation_id=?1 AND r.standby_epoch=g.incarnation)",
        [conversation], |r| r.get(0),
    )?)
}

pub(crate) fn record_primary(
    db: &Connection,
    turn: i32,
    target: &GatewayConnection,
    route: Option<&str>,
) -> Result<()> {
    db.execute(
        "INSERT INTO turn_dispatch(turn_id,route_name,base_url,model) VALUES(?1,?2,?3,?4)",
        params![turn, route, target.base_url, target.model_id],
    )?;
    Ok(())
}

pub(crate) fn record_standby(
    db: &mut Connection,
    turn: i32,
    target: &GatewayConnection,
) -> Result<()> {
    let tx = db.transaction()?;
    let updated = tx.execute(
        "UPDATE turns SET gateway=?2,model=?3 WHERE id=?1 AND phase='running' AND answer=''",
        params![turn, target.base_url, target.model_id],
    )?;
    ensure!(updated == 1, "standby_stale");
    let recorded = tx.execute(
        "UPDATE turn_dispatch SET standby_base=?2,standby_model=?3 WHERE turn_id=?1 AND standby_base IS NULL",
        params![turn,target.base_url,target.model_id],
    )?;
    ensure!(recorded == 1, "standby_stale");
    tx.commit()?;
    Ok(())
}

pub(crate) fn receipt(
    db: &Connection,
    conversation: &str,
    turn: i32,
) -> Result<Option<GatewayRouteReceipt>> {
    Ok(db.query_row(
        "SELECT d.route_name,d.base_url,d.model,d.standby_base,d.standby_model
         FROM turn_dispatch d JOIN turns t ON t.id=d.turn_id WHERE t.conversation_id=?1 AND t.id=?2",
        params![conversation, turn],
        |r| {
            let standby_attempt = if let Some(base_url) = r.get(3)? {
                Some(GatewayConnection { base_url, model_id: r.get(4)? })
            } else { None };
            Ok(GatewayRouteReceipt {
                route_name: r.get(0)?,
                primary: GatewayConnection { base_url: r.get(1)?, model_id: r.get(2)? },
                standby_attempt,
            })
        },
    ).optional()?)
}
