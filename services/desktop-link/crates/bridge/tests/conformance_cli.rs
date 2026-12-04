use anyhow::Result;
use desktop_link_adapter::profile::{
    AgentIntegrationProfile, Driver, SignedProfile, CODEX_VERSION,
};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, process::Command};

#[test]
fn real_serve_rejects_invalid_codex_home_before_creating_state() -> Result<()> {
    let root = tempfile::tempdir()?;
    let root = root.path().canonicalize()?;
    let project = root.join("project");
    let home = root.join("authorized-home");
    let other_home = root.join("other-home");
    let working = root.join("working");
    for path in [&project, &home, &other_home, &working] {
        fs::create_dir(path)?;
    }
    // An invalid Adapter guarantees no subprocess or listener can start, even
    // on a Bridge that proceeds past the preflight and creates its state.
    let config = root.join("bridge.json");
    fs::write(
        &config,
        serde_json::to_vec(&json!({
            "adapter_executable": root.join("no-adapter"),
            "trusted_profile_key": "00".repeat(32),
            "offline_test": false,
            "conformance_test": true,
            "projects": [{"environment":"isolated", "id":"project", "display_name":"Project", "directory":project, "scope_revision":1}],
            "profiles": []
        }))?,
    )?;
    let state = root.join("state");
    for (requested, configured) in [
        (None, Some(&home)),
        (Some(&home), None),
        (Some(&home), Some(&other_home)),
        (Some(&project), Some(&project)),
        (Some(&working), Some(&working)),
    ] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_desktop-link-bridge"));
        command
            .current_dir(&working)
            .arg("serve")
            .arg("--config")
            .arg(&config)
            .arg("--data")
            .arg(&state)
            .arg("--conformance-test")
            .env_remove("CODEX_HOME");
        if let Some(path) = requested {
            command.arg("--codex-home").arg(path);
        }
        if let Some(path) = configured {
            command.env("CODEX_HOME", path);
        }
        let output = command.output()?;
        assert!(!output.status.success());
        assert!(!state.exists(), "invalid Codex home created Bridge state");
    }
    Ok(())
}

#[test]
fn conformance_preflight_checks_staged_inputs_without_opening_state() -> Result<()> {
    let root = tempfile::tempdir()?;
    let root = root.path().canonicalize()?;
    let working = root.join("working");
    let home = root.join("authorized-home");
    let project = root.join("project");
    for path in [&working, &home, &project] {
        fs::create_dir(path)?;
    }
    let config = root.join("bridge.json");
    let staged_adapter = root.join("adapter.exe");
    fs::write(&staged_adapter, b"not an executable")?;
    let staged_profile = root.join("unsigned-profile.json");
    fs::write(&staged_profile, b"{}")?;
    let mut settings = json!({
        "adapter_executable": staged_adapter,
        "trusted_profile_key": "00".repeat(32),
        "offline_test": false,
        "conformance_test": true,
        "projects": [{"environment":"isolated", "id":"project", "display_name":"Project", "directory":project, "scope_revision":1}],
        "profiles": [{"id":"codex", "display_name":"Codex", "signed_profile":staged_profile, "runtime_version":"0.172.0", "capability_revision":"fixture"}]
    });
    let check = |expected: &str| -> Result<()> {
        let output = Command::new(env!("CARGO_BIN_EXE_desktop-link-bridge"))
            .current_dir(&working)
            .arg("conformance-preflight")
            .arg("--config")
            .arg(&config)
            .arg("--conformance-test")
            .arg("--codex-home")
            .arg(&home)
            .env("CODEX_HOME", &home)
            .output()?;
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr)?;
        assert!(stderr.contains(expected), "unexpected diagnostic: {stderr}");
        assert_eq!(fs::read_dir(&working)?.count(), 0);
        assert_eq!(fs::read_dir(&home)?.count(), 0);
        Ok(())
    };
    fs::write(&config, serde_json::to_vec(&settings)?)?;
    check("invalid signed profile JSON")?;

    let signing = SigningKey::from_bytes(&[7; 32]); // Deterministic test key, no account access.
    let upstream = root.join("not-codex.exe");
    let staged_bytes = b"synthetic staged file";
    fs::write(&upstream, staged_bytes)?;
    let profile = AgentIntegrationProfile {
        id: "codex".into(),
        product: "Synthetic CLI fixture".into(),
        runtime_version: CODEX_VERSION.into(),
        driver: Driver::CodexStdio,
        executable: upstream,
        executable_sha256: hex::encode(Sha256::digest(staged_bytes)),
        arguments: vec!["app-server".into()],
        allowed_environment: vec!["CODEX_HOME".into()],
        model_selector: "model".into(),
        reasoning_selector: None,
        supports_questions: false,
        test_only: false,
        codex_protocol: None,
    };
    let signature = hex::encode(signing.sign(&serde_json::to_vec(&profile)?).to_bytes());
    settings["trusted_profile_key"] = json!(hex::encode(signing.verifying_key().to_bytes()));
    fs::write(&config, serde_json::to_vec(&settings)?)?;
    fs::write(
        &staged_profile,
        serde_json::to_vec(&SignedProfile { profile, signature })?,
    )?;
    check("fixed Codex executable, schema or mode does not match")?;

    settings["profiles"] = json!([]);
    fs::write(&config, serde_json::to_vec(&settings)?)?;
    check("conformance preflight requires a configured project and signed profile")?;
    Ok(())
}
