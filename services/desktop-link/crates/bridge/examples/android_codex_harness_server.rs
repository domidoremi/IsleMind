//! Explicit, test-only desktop owner for Android's real Codex conformance entry.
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
    let adb_reverse = args.get(4).is_some_and(|arg| arg == "--adb-reverse");
    ensure!(
        (args.len() == 4 || (args.len() == 5 && adb_reverse)) && args[3] == "--conformance-test",
        "CONFIG NEW_DATA QR_OUTPUT --conformance-test [--adb-reverse]"
    );
    let config: Config = serde_json::from_slice(&std::fs::read(&args[0])?)?;
    ensure!(
        config.conformance_test && !config.offline_test,
        "explicit real Codex conformance configuration required"
    );
    ensure!(
        config.projects.len() == 1 && config.profiles.len() == 1,
        "one isolated project and one fixed conformance profile required"
    );
    let data = PathBuf::from(&args[1]);
    let output = PathBuf::from(&args[2]);
    ensure!(!data.exists(), "new native state directory required");
    ensure!(!output.exists(), "new pairing input file required");
    let keys = HostKeys::load_or_create(&data)?;
    let data = std::fs::canonicalize(data)?;
    let store = keys.open_store(&data)?;
    let device = new_id();
    let epoch = new_id();
    store.set_metadata("bridge-device", device.as_bytes())?;
    store.set_metadata("bridge-identity-epoch", epoch.as_bytes())?;
    // Service validates the signed profile, fixed executable/schema hashes and
    // mutually exclusive test modes before any Android product session exists.
    let service = Service::new(Authority::new(store, device, epoch)?, config)?;
    let _job = desktop_link_adapter::supervision::ManagedJob::join_current_process()?;
    let listener = tokio::net::TcpListener::bind(if adb_reverse {
        "127.0.0.1:41823"
    } else {
        "127.0.0.1:0"
    })
    .await?;
    let endpoint = format!(
        "ws://{}:{}",
        if adb_reverse { "127.0.0.1" } else { "10.0.2.2" },
        listener.local_addr()?.port()
    );
    let offer = service.offers.lock().unwrap().create(&endpoint)?;
    let input = serde_json::to_vec(&serde_json::json!({"qr":serde_json::to_string(&offer)?}))?;
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output)?;
    file.write_all(&input)?;
    #[cfg(windows)]
    {
        let service = service.clone();
        tokio::spawn(async move { admin::serve(service, &data).await.context("admin IPC") });
    }
    service.serve(listener, Arc::new(keys.identity)).await
}
