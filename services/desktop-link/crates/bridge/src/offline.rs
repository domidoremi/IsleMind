//! Creates only independent test processes. No product Agent discovery or credential loading.
use crate::service::{Config, ProfileEntry, Project};
use anyhow::{ensure, Result};
use desktop_link_adapter::profile::{AgentIntegrationProfile, Driver, SignedProfile};
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path};

/// Prepare a one-run, fixed-version Codex conformance directory. It never edits a candidate
/// profile, enables production compatibility, or persists the signing private key.
pub fn initialize_codex_conformance(
    directory: &Path,
    binaries: &Path,
    codex: &Path,
    schema: &Path,
    project: &Path,
) -> Result<()> {
    initialize_codex_profile(directory, binaries, codex, schema, project, false)
}

/// A separate, explicit experimental question run. Default profiles remain unchanged.
pub fn initialize_codex_questions_conformance(
    directory: &Path,
    binaries: &Path,
    codex: &Path,
    experimental_schema: &Path,
    project: &Path,
) -> Result<()> {
    initialize_codex_profile(
        directory,
        binaries,
        codex,
        experimental_schema,
        project,
        true,
    )
}

fn initialize_codex_profile(
    directory: &Path,
    binaries: &Path,
    codex: &Path,
    schema: &Path,
    project: &Path,
    experimental_questions: bool,
) -> Result<()> {
    use crate::service::Service;
    use crate::service::{Config, ProfileEntry, Project};
    use desktop_link_adapter::profile::{
        CodexProtocol, CODEX_EXE_SHA256, CODEX_QUESTIONS_SCHEMA_SHA256, CODEX_SCHEMA_SHA256,
        CODEX_VERSION,
    };

    ensure!(!directory.exists(), "conformance directory already exists");
    let codex = std::fs::canonicalize(codex)?;
    let schema = std::fs::canonicalize(schema)?;
    let project = std::fs::canonicalize(project)?;
    ensure!(project.is_dir(), "isolated project directory required");
    ensure!(schema.is_file(), "generated App Server schema required");
    let cwd = std::fs::canonicalize(std::env::current_dir()?)?;
    ensure!(
        !project.starts_with(&cwd) && !cwd.starts_with(&project),
        "use a project directory isolated from the IsleMind repository"
    );
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let adapter = std::fs::canonicalize(binaries.join(format!("desktop-link-adapter{suffix}")))?;
    ensure!(adapter.is_file(), "build the Adapter Host first");
    let (codex_hash, schema_hash) = (
        hex::encode(Sha256::digest(std::fs::read(&codex)?)),
        hex::encode(Sha256::digest(std::fs::read(&schema)?)),
    );
    ensure!(
        codex_hash == CODEX_EXE_SHA256,
        "Codex executable hash mismatch"
    );
    let expected_schema = if experimental_questions {
        CODEX_QUESTIONS_SCHEMA_SHA256
    } else {
        CODEX_SCHEMA_SHA256
    };
    ensure!(schema_hash == expected_schema, "Codex schema hash mismatch");
    let profile_id = if experimental_questions {
        "codex-stdio-windows-questions-experimental-0.172.0"
    } else {
        "codex-stdio-windows-conformance-0.172.0"
    };
    let signing = SigningKey::from_bytes(&rand::random());
    let profile = AgentIntegrationProfile {
        id: profile_id.into(),
        product: "Codex App Server (conformance only)".into(),
        runtime_version: CODEX_VERSION.into(),
        driver: Driver::CodexStdio,
        executable: codex,
        executable_sha256: codex_hash,
        arguments: vec!["app-server".into()],
        allowed_environment: [
            "PATH",
            "SYSTEMROOT",
            "WINDIR",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "CODEX_HOME",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect(),
        model_selector: "model".into(),
        reasoning_selector: Some("effort".into()),
        supports_questions: experimental_questions,
        test_only: false,
        codex_protocol: Some(CodexProtocol {
            schema_path: schema,
            schema_sha256: schema_hash,
            experimental_api: experimental_questions,
            experimental_questions,
        }),
    };
    profile.validate_executable()?;
    profile.validate_conformance()?;
    let signature = hex::encode(signing.sign(&serde_json::to_vec(&profile)?).to_bytes());
    std::fs::create_dir_all(directory)?;
    let directory = std::fs::canonicalize(directory)?;
    let signed_profile = directory.join("codex.signed.json");
    write_new(
        &signed_profile,
        &serde_json::to_vec_pretty(&SignedProfile { profile, signature })?,
    )?;
    let config = Config {
        adapter_executable: adapter,
        trusted_profile_key: hex::encode(signing.verifying_key().to_bytes()),
        offline_test: false,
        conformance_test: true,
        projects: vec![Project {
            environment: "codex-windows-x64-conformance".into(),
            id: "isolated-codex-test-project".into(),
            display_name: "Isolated Codex conformance project".into(),
            directory: project,
            scope_revision: 1,
        }],
        profiles: vec![ProfileEntry {
            id: profile_id.into(),
            display_name: "Codex 0.172.0 (conformance only)".into(),
            signed_profile,
            runtime_version: CODEX_VERSION.into(),
            capability_revision: format!("codex-0.172.0-{}", &expected_schema[..12]),
        }],
    };
    write_new(
        &directory.join("bridge.json"),
        &serde_json::to_vec_pretty(&config)?,
    )?;
    // Re-verify the prepared config exactly as Service will, without opening a session.
    let _ = Service::new(
        desktop_link_core::authority::Authority::new(
            desktop_link_core::store::Store::open(
                &directory.join("validation-state"),
                &[91; 32],
                &[92; 32],
            )?,
            "codex-conformance-validation".into(),
            desktop_link_core::new_id(),
        )?,
        config,
    )?;
    std::fs::remove_dir_all(directory.join("validation-state"))?;
    println!("Prepared fixed-version Codex conformance config; no Agent session was opened and compatibility remains 0/24.");
    Ok(())
}

pub fn initialize(directory: &Path, binaries: &Path) -> Result<()> {
    ensure!(!directory.exists(), "offline directory already exists");
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let adapter = binaries.join(format!("desktop-link-adapter{suffix}"));
    let fixture = binaries.join(format!("desktop-link-fixture-agent{suffix}"));
    ensure!(
        adapter.is_file() && fixture.is_file(),
        "build the offline fixture and Adapter Host first"
    );
    let hash = hex::encode(Sha256::digest(std::fs::read(&fixture)?));
    let signing = SigningKey::from_bytes(&rand::random());
    std::fs::create_dir_all(directory.join("project"))?;
    let directory = std::fs::canonicalize(directory)?;
    let mut entries = vec![];
    for (id, driver) in [
        ("offline-acp", Driver::AcpV1),
        ("offline-codex", Driver::CodexStdio),
    ] {
        let profile = AgentIntegrationProfile {
            id: id.into(),
            product: "Independent offline test process (not a product)".into(),
            runtime_version: "fixture-1".into(),
            driver,
            executable: std::fs::canonicalize(&fixture)?,
            executable_sha256: hash.clone(),
            arguments: vec![],
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: Some("effort".into()),
            supports_questions: true,
            test_only: true,
            codex_protocol: None,
        };
        let signature = hex::encode(signing.sign(&serde_json::to_vec(&profile)?).to_bytes());
        let path = directory.join(format!("{id}.signed.json"));
        write_new(
            &path,
            &serde_json::to_vec_pretty(&SignedProfile { profile, signature })?,
        )?;
        entries.push(ProfileEntry {
            id: id.into(),
            display_name: format!("{id} (test only)"),
            signed_profile: path,
            runtime_version: "fixture-1".into(),
            capability_revision: "offline-cap-1".into(),
        });
    }
    let config = Config {
        adapter_executable: std::fs::canonicalize(adapter)?,
        trusted_profile_key: hex::encode(signing.verifying_key().to_bytes()),
        offline_test: true,
        conformance_test: false,
        projects: vec![Project {
            environment: "offline-windows".into(),
            id: "offline-project".into(),
            display_name: "Offline test project".into(),
            directory: directory.join("project"),
            scope_revision: 1,
        }],
        profiles: entries,
    };
    write_new(
        &directory.join("bridge.json"),
        &serde_json::to_vec_pretty(&config)?,
    )?;
    Ok(())
}
fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}
