//! Local-only development Relay and one-shot test issuer. No account login or production issuer.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use desktop_link_core::{new_id, unix_ms};
use desktop_link_relay::{Relay, RouteTicket};
use ed25519_dalek::{Signer, SigningKey};
use std::{collections::HashMap, io::Write, path::PathBuf};

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    if run().await.is_err() {
        eprintln!("desktop-link-relay: local configuration or route unavailable");
        std::process::exit(1);
    }
}
async fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let operation = args.next().unwrap_or_else(|| "help".into());
    if operation == "help" {
        println!("desktop-link-relay issue-test-tickets --output PATH --phone ID --bridge ID --epoch ID\ndesktop-link-relay serve --test-verifier PATH [--listen 127.0.0.1:41821]");
        return Ok(());
    }
    let mut values = HashMap::new();
    while let Some(k) = args.next() {
        ensure!(
            k.starts_with("--") && !values.contains_key(&k),
            "CLI argument"
        );
        values.insert(k, args.next().context("CLI value")?);
    }
    let get = |k: &str| -> Result<&str> { Ok(values.get(k).context("required CLI argument")?) };
    if operation == "issue-test-tickets" {
        let directory = PathBuf::from(get("--output")?);
        ensure!(!directory.exists(), "output directory already exists");
        std::fs::create_dir_all(&directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
        }
        let key = SigningKey::from_bytes(&rand::random());
        let route = new_id();
        let now = unix_ms();
        let mut tickets = serde_json::Map::new();
        for (side, device) in [("phone", get("--phone")?), ("bridge", get("--bridge")?)] {
            let t = RouteTicket {
                account: "offline-test-issuer".into(),
                route: route.clone(),
                device: device.into(),
                pairing_epoch: get("--epoch")?.into(),
                side: side.into(),
                issued_at_ms: now,
                expires_at_ms: now + 120000,
                nonce: new_id(),
            };
            let bytes = serde_json::to_vec(&t)?;
            let token = format!(
                "{}.{}",
                URL_SAFE_NO_PAD.encode(&bytes),
                URL_SAFE_NO_PAD.encode(key.sign(&bytes).to_bytes())
            );
            tickets.insert(side.into(), token.into());
        }
        for (name, bytes) in [
            (
                "verifier.public",
                hex::encode(key.verifying_key().to_bytes()).into_bytes(),
            ),
            ("tickets.json", serde_json::to_vec_pretty(&tickets)?),
        ] {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(directory.join(name))?;
            file.write_all(&bytes)?;
            file.sync_all()?;
        }
        println!("Single-use test tickets written; validity 120 seconds. The issuer private key was not saved.");
        return Ok(());
    }
    ensure!(operation == "serve", "unknown CLI operation");
    let key: [u8; 32] = hex::decode(std::fs::read_to_string(get("--test-verifier")?)?.trim())?
        .try_into()
        .map_err(|_| anyhow::anyhow!("verifier size"))?;
    let address: std::net::SocketAddr = values
        .get("--listen")
        .map(String::as_str)
        .unwrap_or("127.0.0.1:41821")
        .parse()?;
    ensure!(address.ip().is_loopback(), "test Relay only binds loopback");
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("Local test Relay listening on {}", listener.local_addr()?);
    tokio::select! {result=Relay::new(key)?.serve(listener)=>result?,_=tokio::signal::ctrl_c()=>{}};
    Ok(())
}
