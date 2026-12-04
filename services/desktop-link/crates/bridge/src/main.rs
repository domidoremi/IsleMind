use anyhow::{ensure, Context, Result};
#[cfg(windows)]
use desktop_link_bridge::admin;
use desktop_link_bridge::{
    keys::HostKeys,
    offline,
    service::{Config, Service},
};
use desktop_link_core::{authority::Authority, new_id};
use std::{collections::HashMap, path::PathBuf, sync::Arc};

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let mut args = std::env::args().skip(1);
    let operation = args.next().unwrap_or_else(|| "help".into());
    if let Err(error) = run(&operation, args).await {
        if operation == "conformance-preflight" {
            // The outer error is a fixed check label; the cause may contain local values.
            eprintln!("desktop-link: preflight failed: {error}");
        } else {
            eprintln!("desktop-link: operation failed; review configuration or local state");
        }
        std::process::exit(1);
    }
}
async fn run(operation: &str, mut args: impl Iterator<Item = String>) -> Result<()> {
    if operation == "diagnostics" {
        println!(
            "{}",
            serde_json::json!({"schemaFingerprint":hex::encode(desktop_link_core::protocol::schema_fingerprint()),"fixedVectorDigest":desktop_link_core::crypto::offline_conformance_digest()?})
        );
        return Ok(());
    }
    if operation == "help" {
        println!("desktop-link-bridge offline-init --directory PATH --binaries PATH\ndesktop-link-bridge conformance-init --directory PATH --binaries PATH --codex PATH --schema PATH --project PATH\ndesktop-link-bridge conformance-init-questions --directory PATH --binaries PATH --codex PATH --schema PATH --project PATH\ndesktop-link-bridge serve --config PATH --data PATH [--listen 127.0.0.1:41820] [--offline-test | --conformance-test --codex-home AUTHORIZED_DIRECTORY]\ndesktop-link-bridge ctl --data PATH --action-file PATH");
        println!("desktop-link-bridge conformance-preflight --config PATH --conformance-test --codex-home AUTHORIZED_DIRECTORY");
        #[cfg(all(windows, feature = "conformance-trace"))]
        println!("serve also accepts --adapter-evidence-dir ABSOLUTE_PRIVATE_DIRECTORY and --engineering-ipc-dir ABSOLUTE_PRIVATE_DIRECTORY in explicit acceptance mode");
        return Ok(());
    }
    let mut values = HashMap::new();
    while let Some(key) = args.next() {
        ensure!(
            key.starts_with("--") && !values.contains_key(&key),
            "CLI argument"
        );
        let v = if matches!(key.as_str(), "--offline-test" | "--conformance-test") {
            "true".into()
        } else {
            args.next().context("CLI value")?
        };
        values.insert(key, v);
    }
    let path = |key: &str| -> Result<PathBuf> {
        Ok(PathBuf::from(
            values.get(key).context("required path argument")?,
        ))
    };
    if operation == "offline-init" {
        offline::initialize(&path("--directory")?, &path("--binaries")?)?;
        println!("Offline fixture configuration created. Real product compatibility: 0.");
        return Ok(());
    }
    if matches!(operation, "conformance-init" | "conformance-init-questions") {
        let initialize_conformance = if operation == "conformance-init-questions" {
            offline::initialize_codex_questions_conformance
        } else {
            offline::initialize_codex_conformance
        };
        initialize_conformance(
            &path("--directory")?,
            &path("--binaries")?,
            &path("--codex")?,
            &path("--schema")?,
            &path("--project")?,
        )?;
        return Ok(());
    }
    if operation == "ctl" {
        #[cfg(windows)]
        {
            let data = std::fs::canonicalize(path("--data")?)?;
            let action = serde_json::from_slice(&std::fs::read(path("--action-file")?)?)?;
            println!("{}", admin::request(&data, action).await?);
            return Ok(());
        }
        #[cfg(not(windows))]
        anyhow::bail!("Windows local IPC is required");
    }
    let preflight = operation == "conformance-preflight";
    ensure!(operation == "serve" || preflight, "unknown CLI operation");
    if preflight {
        ensure!(
            values.keys().all(|key| matches!(
                key.as_str(),
                "--config" | "--conformance-test" | "--codex-home"
            )),
            "preflight only accepts --config, --conformance-test and --codex-home"
        );
    }
    let config_file = path("--config").context("explicit --config required")?;
    let config: Config = serde_json::from_slice(
        &std::fs::read(config_file).context("cannot read Bridge configuration")?,
    )
    .context("invalid Bridge configuration JSON")?;
    if preflight {
        ensure!(
            config.conformance_test && !config.offline_test,
            "preflight requires real conformance configuration"
        );
    }
    ensure!(
        !config.offline_test || values.contains_key("--offline-test"),
        "explicit offline-test flag required"
    );
    ensure!(
        !config.conformance_test || values.contains_key("--conformance-test"),
        "explicit conformance-test flag required"
    );
    if config.conformance_test {
        let authorized = path("--codex-home").context("explicit --codex-home required")?;
        let working = std::env::current_dir()
            .and_then(|path| path.canonicalize())
            .context("cannot resolve current working directory")?;
        let projects = config
            .projects
            .iter()
            .map(|project| project.directory.canonicalize())
            .collect::<std::io::Result<Vec<_>>>()
            .context("cannot resolve configured project directory")?;
        let disjoint = std::iter::once(working.as_path())
            .chain(projects.iter().map(PathBuf::as_path))
            .collect::<Vec<_>>();
        desktop_link_bridge::conformance_home::check(
            &authorized,
            std::env::var_os("CODEX_HOME").as_deref(),
            &disjoint,
        )
        .context("CODEX_HOME must match --codex-home and be disjoint from the current and project directories")?;
    } else {
        ensure!(
            !values.contains_key("--codex-home"),
            "--codex-home requires real conformance mode"
        );
    }
    if preflight {
        config.preflight_conformance()?;
        println!("Staged conformance configuration passed static checks. Adapter and upstream were not started; runtime capabilities and compatibility were not verified.");
        return Ok(());
    }
    #[cfg(not(all(windows, feature = "conformance-trace")))]
    ensure!(
        !values.contains_key("--adapter-evidence-dir")
            && !values.contains_key("--engineering-ipc-dir"),
        "Adapter and engineering IPC evidence require a Windows conformance-trace build"
    );
    #[cfg(all(windows, feature = "conformance-trace"))]
    let (adapter_evidence, engineering_evidence) = {
        let output = |flag: &str| -> Result<Option<PathBuf>> {
            values
                .get(flag)
                .map(|value| {
                    ensure!(
                        config.conformance_test ^ config.offline_test,
                        "explicit acceptance mode required"
                    );
                    let path = PathBuf::from(value);
                    ensure!(
                        path.is_absolute() && path.is_dir(),
                        "absolute acceptance output directory required"
                    );
                    Ok(path)
                })
                .transpose()
        };
        (
            output("--adapter-evidence-dir")?,
            output("--engineering-ipc-dir")?,
        )
    };
    let data = path("--data")?;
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
    let authority = Authority::new(store, device, epoch)?;
    #[cfg(all(windows, feature = "conformance-trace"))]
    let service = match (&adapter_evidence, &engineering_evidence) {
        (None, None) => Service::new(authority, config)?,
        _ => Service::new_with_acceptance_evidence(
            authority,
            config,
            adapter_evidence.as_deref(),
            engineering_evidence,
        )?,
    };
    #[cfg(not(all(windows, feature = "conformance-trace")))]
    let service = Service::new(authority, config)?;
    let _job = desktop_link_adapter::supervision::ManagedJob::join_current_process()?;
    let listener = tokio::net::TcpListener::bind(
        values
            .get("--listen")
            .map(String::as_str)
            .unwrap_or("127.0.0.1:41820"),
    )
    .await?;
    println!(
        "desktop-link listening on {}; offline fixtures: {}; real product compatibility: 0",
        listener.local_addr()?,
        service.config.offline_test
    );
    #[cfg(windows)]
    {
        let service = service.clone();
        tokio::spawn(async move {
            if admin::serve(service.clone(), &data).await.is_err() {
                let _ = service.shutdown.send(true);
            }
        });
    }
    let identity = Arc::new(keys.identity);
    if let Some(route_file) = values.get("--test-relay-file") {
        ensure!(service.config.offline_test, "test issuer is disabled");
        let route_service = service.clone();
        let route_identity = identity.clone();
        let route_file = PathBuf::from(route_file);
        tokio::spawn(async move {
            if desktop_link_bridge::relay_path::connect_test_file(
                route_service,
                route_identity,
                &route_file,
            )
            .await
            .is_err()
            {
                eprintln!("Offline Relay route closed; a fresh ticket is required.");
            }
        });
    }
    let running = service.clone().serve(listener, identity);
    tokio::select! {result=running=>result?,_=tokio::signal::ctrl_c()=>{let _=service.shutdown.send(true);}}
    Ok(())
}
