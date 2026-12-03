use anyhow::Result;

use crate::{chat_service, gateway};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayConnection {
    pub base_url: String,
    pub model_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayCredentialSlot {
    pub id: String,
    pub label: String,
}

/// Local metadata only; encrypted keys are never stored in the Rust database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayCredentialSettings {
    pub revision: String,
    pub active_id: String,
    pub registered: bool,
    pub slots: Vec<GatewayCredentialSlot>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayCredentialRemoval {
    pub base_url: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayCredentialSwitchPreview {
    pub ticket: String,
    pub current_model_id: String,
    pub models: Vec<GatewayModel>,
    pub disabled_model_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayModel {
    pub id: String,
    pub name: String,
    pub native_tools_advertised: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayLibraryEntry {
    pub id: String,
    pub name: String,
    pub listed: bool,
    pub manual: bool,
    pub enabled: bool,
    pub favorite: bool,
    /// Last explicit text check on this exact connection configuration.
    pub check_passed: Option<bool>,
    pub native_tools_advertised: Option<bool>,
    /// True after a sourced answer with a native tool on this configuration.
    pub native_tools_checked: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayModelSelection {
    pub connection_revision: String,
    /// When true, new directory and manual entries start disabled.
    pub explicit: bool,
    pub models: Vec<GatewayLibraryEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRoute {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model_id: String,
    pub revision: i32,
    pub fallback: Option<GatewayFallback>,
    /// Ordered additional API bases for the same model. Never an automatic grant.
    pub group_alternates: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayFallback {
    pub connection: GatewayConnection,
    /// Explicit automatic permission across API bases or provider namespaces.
    /// Without it, crossing either boundary requires per-turn confirmation.
    pub allow_cross_connection: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRouteReceipt {
    pub route_name: Option<String>,
    pub primary: GatewayConnection,
    /// Present once a single standby attempt was committed locally. Does not
    /// imply an upstream receipt; the turn's state tells whether it replied.
    pub standby_attempt: Option<GatewayConnection>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRouting {
    pub conversation_id: String,
    pub connection_revision: String,
    pub default_connection: Option<GatewayConnection>,
    pub effective_connection: Option<GatewayConnection>,
    pub selected_route: Option<GatewayRoute>,
    pub routes: Vec<GatewayRoute>,
    pub connections: Vec<GatewayConnection>,
    pub imported_route: Option<GatewayImportedRoute>,
    pub primary_availability: GatewayRoutingPrimaryAvailability,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GatewayPrimaryStatus {
    Available,
    MissingGateway,
    Disabled,
    Delisted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRoutingPrimaryAvailability {
    pub default_status: Option<GatewayPrimaryStatus>,
    pub selected_status: Option<GatewayPrimaryStatus>,
    /// Status of each template, in the order of `GatewayRouting::routes`.
    pub template_statuses: Vec<GatewayPrimaryStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayImportedRoute {
    pub name: String,
    pub primary: GatewayImportedRouteTarget,
    pub standby: Option<GatewayImportedRouteTarget>,
    pub group_alternates: Option<Vec<GatewayImportedRouteTarget>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayImportedRouteTarget {
    pub model_id: String,
    pub local_base_url: Option<String>,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayDispatch {
    pub conversation_id: String,
    pub connection: GatewayConnection,
    pub revision: String,
    /// An eligible standby that can run without asking. For key lookup only.
    /// A per-use confirmation instead appears on the live turn after a 503.
    pub standby: Option<GatewayConnection>,
}

pub fn normalize_gateway(base_url: String) -> Result<String> {
    Ok(gateway::normalize(&base_url)?)
}

/// This is a local read. Opening the app does not contact Magpie.
pub fn gateway_connection() -> Result<Option<GatewayConnection>> {
    chat_service::connection()
}

pub fn default_gateway_connection() -> Result<Option<GatewayConnection>> {
    chat_service::default_connection()
}

pub fn gateway_connections() -> Result<Vec<GatewayConnection>> {
    chat_service::gateway_connections()
}

pub fn activate_gateway_connection(base_url: String) -> Result<GatewayConnection> {
    chat_service::activate_connection(&gateway::normalize(&base_url)?)
}

pub fn remove_gateway_connection(base_url: String) -> Result<()> {
    chat_service::remove_connection(&gateway::normalize(&base_url)?)
}

pub fn gateway_credential_settings(base_url: String) -> Result<GatewayCredentialSettings> {
    chat_service::credential_settings(&gateway::normalize(&base_url)?)
}

/// Allocate a new ID without creating an active reference to a missing key.
pub fn new_gateway_credential_id() -> Result<String> {
    chat_service::new_credential_id()
}

pub fn add_gateway_credential(
    base_url: String,
    revision: String,
    slot: GatewayCredentialSlot,
) -> Result<()> {
    chat_service::add_credential(&gateway::normalize(&base_url)?, &revision, &slot)
}

pub fn remove_gateway_credential(base_url: String, revision: String, id: String) -> Result<()> {
    chat_service::remove_credential(&gateway::normalize(&base_url)?, &revision, &id)
}

pub fn pending_gateway_credential_removals() -> Result<Vec<GatewayCredentialRemoval>> {
    chat_service::pending_credential_removals()
}

pub fn finish_gateway_credential_removal(base_url: String, id: String) -> Result<()> {
    chat_service::finish_credential_removal(&gateway::normalize(&base_url)?, &id)
}

/// Read the directory under the proposed key without modifying the connection.
pub async fn preview_gateway_credential_switch(
    base_url: String,
    revision: String,
    id: String,
    api_key: String,
) -> Result<GatewayCredentialSwitchPreview> {
    let base = gateway::normalize(&base_url)?;
    let (ticket, ua) = chat_service::begin_credential_switch(&base, &revision, &id, &api_key)?;
    let preview = match gateway::discover_with_user_agent(&base, &api_key, &ua).await {
        Ok(rows) => chat_service::preview_credential_switch(&ticket, rows),
        Err(error) => Err(error.into()),
    };
    if preview.is_err() {
        let _ = chat_service::discard_credential_switch(&ticket);
    }
    preview
}

pub fn commit_gateway_credential_switch(ticket: String, model_id: String) -> Result<()> {
    chat_service::commit_credential_switch(&ticket, &model_id)
}

pub fn discard_gateway_credential_switch(ticket: String) -> Result<()> {
    chat_service::discard_credential_switch(&ticket)
}

pub fn gateway_dispatch(conversation_id: String) -> Result<GatewayDispatch> {
    chat_service::gateway_dispatch(&conversation_id)
}

pub fn gateway_route_receipt(
    conversation_id: String,
    turn_id: i32,
) -> Result<Option<GatewayRouteReceipt>> {
    chat_service::route_receipt(&conversation_id, turn_id)
}

pub async fn discover_gateway(
    base_url: String,
    api_key: String,
    user_agent: Option<String>,
    connection_revision: Option<String>,
) -> Result<Vec<GatewayModel>> {
    let base = gateway::normalize(&base_url)?;
    let user_agent = gateway::normalize_user_agent(user_agent.as_deref().unwrap_or_default())?;
    let revision = chat_service::discovery_revision(connection_revision.as_deref())?;
    let models = gateway::discover_with_user_agent(&base, &api_key, &user_agent).await?;
    chat_service::remember_catalog(base, user_agent, revision, &models)?;
    Ok(models)
}

pub fn select_gateway(
    base_url: String,
    model_id: String,
    user_agent: Option<String>,
) -> Result<GatewayConnection> {
    save_gateway_connection(base_url, model_id, user_agent, true, None)
}

pub fn save_gateway_connection(
    base_url: String,
    model_id: String,
    user_agent: Option<String>,
    make_default: bool,
    new_credential: Option<GatewayCredentialSlot>,
) -> Result<GatewayConnection> {
    chat_service::save_connection(
        &gateway::normalize(&base_url)?,
        &model_id,
        &gateway::normalize_user_agent(user_agent.as_deref().unwrap_or_default())?,
        make_default,
        new_credential.as_ref(),
    )
}

pub fn disconnect_gateway() -> Result<()> {
    chat_service::disconnect()
}

pub fn gateway_user_agent(base_url: String) -> Result<String> {
    chat_service::user_agent(&gateway::normalize(&base_url)?)
}

/// Verify the new header using this saved connection's active credential.
/// The configured model is never replaced, and no chat request is sent.
pub async fn update_gateway_user_agent(
    base_url: String,
    connection_revision: String,
    user_agent: String,
    api_key: String,
) -> Result<bool> {
    let base = gateway::normalize(&base_url)?;
    let value = gateway::normalize_user_agent(&user_agent)?;
    if !chat_service::needs_user_agent_update(&base, &connection_revision, &value)? {
        return Ok(false);
    }
    let rows = gateway::discover_with_user_agent(&base, &api_key, &value).await?;
    chat_service::update_user_agent(&base, &connection_revision, &value, &rows)?;
    Ok(true)
}

pub fn gateway_library(base_url: String) -> Result<Vec<GatewayLibraryEntry>> {
    chat_service::gateway_library(&gateway::normalize(&base_url)?)
}

pub fn gateway_model_selection(base_url: String) -> Result<GatewayModelSelection> {
    chat_service::gateway_model_selection(&gateway::normalize(&base_url)?)
}

/// Replace the enabled IDs for this saved connection without contacting it.
pub fn save_gateway_model_selection(
    base_url: String,
    connection_revision: String,
    enabled_model_ids: Vec<String>,
) -> Result<()> {
    chat_service::save_gateway_model_selection(
        &gateway::normalize(&base_url)?,
        &connection_revision,
        &enabled_model_ids,
    )
}

/// Only an explicit refresh writes a new directory snapshot. Network failure
/// or a concurrent connection change leaves the previous snapshot untouched.
pub async fn refresh_gateway_library(
    base_url: String,
    connection_revision: String,
    api_key: String,
) -> Result<()> {
    let base = gateway::normalize(&base_url)?;
    let ua = chat_service::library_refresh_user_agent(&base, &connection_revision)?;
    let models = gateway::discover_with_user_agent(&base, &api_key, &ua).await?;
    chat_service::refresh_library(&base, &connection_revision, &models)
}

pub fn save_gateway_library_model(base_url: String, model_id: String, name: String) -> Result<()> {
    chat_service::save_manual_model(&gateway::normalize(&base_url)?, &model_id, &name)
}

/// Rename a known model without changing availability. An empty name resets its display.
pub fn rename_gateway_library_model(
    base_url: String,
    model_id: String,
    name: String,
) -> Result<()> {
    chat_service::rename_model(&gateway::normalize(&base_url)?, &model_id, &name)
}

pub fn delete_gateway_library_model(base_url: String, model_id: String) -> Result<()> {
    chat_service::delete_manual_model(&gateway::normalize(&base_url)?, &model_id)
}

pub fn set_gateway_model_enabled(base_url: String, model_id: String, enabled: bool) -> Result<()> {
    chat_service::set_model_enabled(&gateway::normalize(&base_url)?, &model_id, enabled)
}

/// Change only the local model picker preference, never the active binding.
pub fn set_gateway_model_favorite(
    base_url: String,
    model_id: String,
    favorite: bool,
) -> Result<()> {
    chat_service::set_model_favorite(&gateway::normalize(&base_url)?, &model_id, favorite)
}

/// Sends a fixed synthetic prompt only; never a draft, history, or local source.
pub async fn check_gateway_model(
    base_url: String,
    model_id: String,
    connection_revision: String,
    api_key: String,
) -> Result<()> {
    let base = gateway::normalize(&base_url)?;
    let ua = chat_service::model_check_user_agent(&base, &model_id, &connection_revision)?;
    let result = gateway::check_model(&base, &api_key, &ua, &model_id).await;
    chat_service::record_model_check(&base, &model_id, &connection_revision, result.is_ok())?;
    Ok(result?)
}

pub fn gateway_routing(conversation_id: String) -> Result<GatewayRouting> {
    chat_service::gateway_routing(&conversation_id)
}

pub fn save_gateway_route(
    name: String,
    base_url: String,
    model_id: String,
    original: Option<GatewayRoute>,
    fallback: Option<GatewayFallback>,
    connection_revision: Option<String>,
) -> Result<GatewayRoute> {
    let fallback = fallback
        .map(|mut target| {
            target.connection.base_url = gateway::normalize(&target.connection.base_url)?;
            Ok::<_, gateway::GatewayError>(target)
        })
        .transpose()?;
    chat_service::save_route(
        &name,
        &gateway::normalize(&base_url)?,
        &model_id,
        original.as_ref(),
        fallback.as_ref(),
        connection_revision.as_deref(),
    )
}

pub fn save_gateway_route_group(
    name: String,
    model_id: String,
    bases: Vec<String>,
    original: Option<GatewayRoute>,
    connection_revision: String,
) -> Result<GatewayRoute> {
    ensure_group_size(bases.len())?;
    let bases = bases
        .iter()
        .map(|base| gateway::normalize(base))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    chat_service::save_route_group(
        &name,
        &model_id,
        &bases,
        original.as_ref(),
        &connection_revision,
    )
}

fn ensure_group_size(len: usize) -> Result<()> {
    anyhow::ensure!((2..=5).contains(&len), "route_group_size");
    Ok(())
}

pub fn delete_gateway_route(route: GatewayRoute) -> Result<()> {
    chat_service::delete_route(&route)
}

/// Accept the exact preview, not whatever revision the template has now.
/// Null explicitly returns this conversation to the default gateway model.
pub fn use_gateway_route(
    conversation_id: String,
    connection_revision: String,
    route: Option<GatewayRoute>,
) -> Result<Option<GatewayConnection>> {
    chat_service::use_route(&conversation_id, &connection_revision, route.as_ref())
}

pub fn use_imported_gateway_route(
    conversation_id: String,
    connection_revision: String,
    preview: GatewayImportedRoute,
) -> Result<GatewayConnection> {
    chat_service::use_imported_route(&conversation_id, &connection_revision, &preview)
}
