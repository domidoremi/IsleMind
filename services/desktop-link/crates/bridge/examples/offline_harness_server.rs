//! Test-only desktop owner for the independent Android harness. Never part of a product catalog.
#[cfg(windows)]
use anyhow::Context;
use anyhow::{ensure, Result};
#[cfg(windows)]
use desktop_link_bridge::admin;
use desktop_link_bridge::{
    keys::HostKeys,
    service::{Config, Service},
};
use desktop_link_core::{authority::Authority, new_id};
use std::{path::PathBuf, sync::Arc};
#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    ensure!(args.len() == 3, "CONFIG DATA QR_OUTPUT");
    let config: Config = serde_json::from_slice(&std::fs::read(&args[0])?)?;
    ensure!(config.offline_test, "offline fixtures only");
    let data = PathBuf::from(&args[1]);
    let keys = HostKeys::load_or_create(&data)?;
    let data = std::fs::canonicalize(data)?;
    let store = keys.open_store(&data)?;
    let device = store
        .metadata("bridge-device")?
        .map(String::from_utf8)
        .transpose()?
        .unwrap_or_else(new_id);
    let epoch = store
        .metadata("bridge-identity-epoch")?
        .map(String::from_utf8)
        .transpose()?
        .unwrap_or_else(new_id);
    store.set_metadata("bridge-device", device.as_bytes())?;
    store.set_metadata("bridge-identity-epoch", epoch.as_bytes())?;
    let service = Service::new(Authority::new(store, device, epoch)?, config)?;
    let _job = desktop_link_adapter::supervision::ManagedJob::join_current_process()?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:41820").await?;
    let offer = service
        .offers
        .lock()
        .unwrap()
        .create("ws://10.0.2.2:41820")?;
    let output = PathBuf::from(&args[2]);
    ensure!(!output.exists(), "new native input file required");
    std::fs::write(
        &output,
        serde_json::to_vec(&serde_json::json!({"qr":serde_json::to_string(&offer)?}))?,
    )?;
    #[cfg(windows)]
    {
        let service = service.clone();
        tokio::spawn(async move { admin::serve(service, &data).await.context("admin IPC") });
    }
    let identity = Arc::new(keys.identity);
    let route_service = service.clone();
    let route_identity = identity.clone();
    let route_file = PathBuf::from(&args[1]).join("relay-route.json");
    tokio::spawn(async move {
        while !route_file.is_file() {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        if desktop_link_bridge::relay_path::connect_test_file(
            route_service,
            route_identity,
            &route_file,
        )
        .await
        .is_err()
        {
            eprintln!("Offline Relay route closed; a fresh single-use ticket is required.");
        }
    });
    service.serve(listener, identity).await
}
