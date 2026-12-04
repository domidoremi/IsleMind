//! Outbound path establishment. Relay authenticates routing; Noise authenticates the phone.
use crate::service::Service;
use anyhow::{ensure, Result};
use desktop_link_core::{crypto::Identity, transport::websocket_config};
use serde::Deserialize;
use std::{path::Path, sync::Arc};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestRouteFile {
    endpoint: String,
    ticket: String,
}
pub async fn connect(
    service: Arc<Service>,
    identity: Arc<Identity>,
    endpoint: &str,
    ticket: &str,
) -> Result<()> {
    ensure!(
        endpoint.len() <= 2048
            && (endpoint.starts_with("ws://") || endpoint.starts_with("wss://"))
            && !ticket.is_empty()
            && ticket.len() <= 2048,
        "route input bound"
    );
    let mut request = endpoint.into_client_request()?;
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {ticket}").parse()?);
    let (socket, _) = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        tokio_tungstenite::connect_async_with_config(request, Some(websocket_config()), true),
    )
    .await??;
    service.serve_authenticated(socket, identity).await
}
/// Explicit offline-only issuer port. Never enabled by a production configuration.
pub async fn connect_test_file(
    service: Arc<Service>,
    identity: Arc<Identity>,
    path: &Path,
) -> Result<()> {
    ensure!(service.config.offline_test, "test issuer is disabled");
    let raw = Zeroizing::new(std::fs::read(path)?);
    ensure!(raw.len() <= 8192, "route input bound");
    let mut route: TestRouteFile = serde_json::from_slice(&raw)?;
    let ticket = Zeroizing::new(std::mem::take(&mut route.ticket));
    connect(service, identity, &route.endpoint, &ticket).await
}
