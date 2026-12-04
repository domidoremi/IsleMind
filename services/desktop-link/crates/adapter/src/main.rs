use anyhow::{Context, Result};
use desktop_link_adapter::{
    driver::Upstream,
    host::{run_host, Host},
    profile::SignedProfile,
    supervision::ManagedJob,
};
#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let path = args.next().context(
        "usage: desktop-link-adapter <signed-profile> <trusted-public-key> [--offline-test]",
    )?;
    let key: [u8; 32] = hex::decode(args.next().context("trusted public key")?)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("key length"))?;
    let flags = args.collect::<Vec<_>>();
    let offline = flags.iter().any(|v| v == "--offline-test");
    let conformance = flags.iter().any(|v| v == "--conformance-test");
    anyhow::ensure!(
        !(offline && conformance)
            && flags
                .iter()
                .all(|v| matches!(v.as_str(), "--offline-test" | "--conformance-test")),
        "adapter mode flags"
    );
    let signed: SignedProfile = serde_json::from_slice(&std::fs::read(path)?)?;
    let profile = signed.verify(&key, offline)?;
    anyhow::ensure!(
        profile.test_only || conformance,
        "real runtime requires explicit conformance mode"
    );
    let _job = ManagedJob::join_current_process()?;
    let result = async { run_host(Host::new(Upstream::spawn(profile).await?)).await }.await;
    // Tokio's stdin uses a blocking OS read that cannot be cancelled. A dedicated Host must
    // close its process on upstream loss, rather than waiting forever for that stdin thread.
    if let Err(error) = &result {
        if conformance {
            // Only local validation contexts are exposed; upstream stderr and JSON
            // payloads remain private inside the driver.
            eprintln!("desktop-link-adapter conformance: {error:#}");
        }
        eprintln!("desktop-link-adapter: upstream or IPC closed");
        std::process::exit(1);
    }
    result
}
