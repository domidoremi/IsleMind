use anyhow::{ensure, Result};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Driver {
    AcpV1,
    CodexStdio,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentIntegrationProfile {
    pub id: String,
    pub product: String,
    pub runtime_version: String,
    pub driver: Driver,
    pub executable: PathBuf,
    pub executable_sha256: String,
    pub arguments: Vec<String>,
    pub allowed_environment: Vec<String>,
    pub model_selector: String,
    pub reasoning_selector: Option<String>,
    pub supports_questions: bool,
    pub test_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_protocol: Option<CodexProtocol>,
}

pub const CODEX_VERSION: &str = "0.172.0";
pub const CODEX_EXE_SHA256: &str =
    "3f42b12274b353ecb3ec555e6c8d0a43f6c6cb29c3a546179bc12dee4855deb6";
pub const CODEX_SCHEMA_SHA256: &str =
    "88f541c50da39797a301e606fc3b40ec6fa4f97926fb89bfdda2336780333a61";
pub const CODEX_QUESTIONS_SCHEMA_SHA256: &str =
    "b0ba23a68f1985e614f2036c630f1b86307951f6348607bea3ce48f94b724ee6";

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CodexProtocol {
    pub schema_path: PathBuf,
    pub schema_sha256: String,
    pub experimental_api: bool,
    // Omission preserves the exact serialization of existing signed profiles.
    #[serde(default, skip_serializing_if = "is_false")]
    pub experimental_questions: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignedProfile {
    pub profile: AgentIntegrationProfile,
    pub signature: String,
}

impl SignedProfile {
    pub fn verify(self, key: &[u8; 32], offline_test: bool) -> Result<AgentIntegrationProfile> {
        let bytes: [u8; 64] = hex::decode(&self.signature)?
            .try_into()
            .map_err(|_| anyhow::anyhow!("signature length"))?;
        VerifyingKey::from_bytes(key)?.verify(
            &serde_json::to_vec(&self.profile)?,
            &Signature::from_bytes(&bytes),
        )?;
        ensure!(
            !self.profile.test_only || offline_test,
            "test profile disabled"
        );
        self.profile.validate_executable()?;
        Ok(self.profile)
    }
}
impl AgentIntegrationProfile {
    pub fn experimental_questions(&self) -> bool {
        self.driver == Driver::CodexStdio
            && self.supports_questions
            && self.codex_protocol.as_ref().is_some_and(|protocol| {
                protocol.experimental_api && protocol.experimental_questions
            })
    }

    pub fn validate_conformance(&self) -> Result<()> {
        ensure!(
            !self.test_only
                && self.driver == Driver::CodexStdio
                && self.runtime_version == CODEX_VERSION
                && self.executable_sha256 == CODEX_EXE_SHA256
                && self.arguments == ["app-server"],
            "unpinned conformance runtime"
        );
        let protocol = self
            .codex_protocol
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("pinned Codex schema required"))?;
        let expected_schema = if protocol.experimental_questions {
            CODEX_QUESTIONS_SCHEMA_SHA256
        } else {
            CODEX_SCHEMA_SHA256
        };
        ensure!(
            protocol.schema_path.is_absolute()
                && protocol.schema_path.is_file()
                && protocol.schema_sha256 == expected_schema
                && hex::encode(Sha256::digest(std::fs::read(&protocol.schema_path)?))
                    == protocol.schema_sha256,
            "Codex schema mismatch"
        );
        ensure!(
            self.supports_questions == protocol.experimental_questions
                && (!protocol.experimental_questions || protocol.experimental_api),
            "questions require explicit experimental questions profile"
        );
        Ok(())
    }
    pub fn validate_executable(&self) -> Result<()> {
        ensure!(
            !self
                .codex_protocol
                .as_ref()
                .is_some_and(|protocol| protocol.experimental_questions)
                || self.experimental_questions(),
            "invalid experimental questions profile"
        );
        ensure!(
            self.executable.is_absolute() && self.executable.is_file(),
            "profile requires absolute executable"
        );
        ensure!(
            !self.id.is_empty() && !self.runtime_version.is_empty() && self.arguments.len() <= 32,
            "profile bounds"
        );
        ensure!(
            !self.arguments.iter().any(|v| v.len() > 4096),
            "argument bound"
        );
        let extension = self
            .executable
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        ensure!(
            !matches!(extension.as_str(), "cmd" | "bat" | "ps1" | "sh"),
            "shell entrypoints forbidden"
        );
        let actual = hex::encode(Sha256::digest(std::fs::read(&self.executable)?));
        ensure!(actual == self.executable_sha256, "runtime hash mismatch");
        ensure!(
            self.allowed_environment.iter().all(|v| matches!(
                v.as_str(),
                "SYSTEMROOT"
                    | "WINDIR"
                    | "TEMP"
                    | "TMP"
                    | "USERPROFILE"
                    | "LOCALAPPDATA"
                    | "APPDATA"
                    | "PATH"
                    | "HOME"
                    | "CODEX_HOME"
            )),
            "environment allowlist"
        );
        // Test children cannot read home/config/credential directories through inherited variables.
        ensure!(
            !self.test_only
                || self
                    .allowed_environment
                    .iter()
                    .all(|v| matches!(v.as_str(), "SYSTEMROOT" | "WINDIR" | "TEMP" | "TMP")),
            "test credential isolation"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_profile() -> AgentIntegrationProfile {
        let executable = std::env::current_exe().unwrap();
        AgentIntegrationProfile {
            id: "isolated-profile-test".into(),
            product: "Isolated profile test".into(),
            runtime_version: "fixture-1".into(),
            driver: Driver::CodexStdio,
            executable_sha256: hex::encode(Sha256::digest(std::fs::read(&executable).unwrap())),
            executable,
            arguments: vec![],
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: None,
            supports_questions: false,
            test_only: true,
            codex_protocol: Some(CodexProtocol {
                schema_path: PathBuf::from("unused-schema.json"),
                schema_sha256: CODEX_SCHEMA_SHA256.into(),
                experimental_api: false,
                experimental_questions: false,
            }),
        }
    }

    #[test]
    fn old_protocol_bytes_remain_identical_for_signed_profiles() {
        let legacy = r#"{"schema_path":"schema.json","schema_sha256":"legacy-pin","experimental_api":false}"#;
        let protocol: CodexProtocol = serde_json::from_str(legacy).unwrap();
        assert!(!protocol.experimental_questions);
        assert_eq!(serde_json::to_string(&protocol).unwrap(), legacy);
        let mut experimental = protocol;
        experimental.experimental_questions = true;
        let bytes = serde_json::to_vec(&experimental).unwrap();
        assert!(
            serde_json::from_slice::<CodexProtocol>(&bytes)
                .unwrap()
                .experimental_questions
        );
        assert_ne!(bytes, legacy.as_bytes());
    }

    #[test]
    fn native_questions_require_every_explicit_opt_in() {
        let baseline = fixture_profile();
        for bits in 0..16 {
            let mut profile = baseline.clone();
            profile.driver = if bits & 1 == 0 {
                Driver::AcpV1
            } else {
                Driver::CodexStdio
            };
            profile.supports_questions = bits & 2 != 0;
            let protocol = profile.codex_protocol.as_mut().unwrap();
            protocol.experimental_api = bits & 4 != 0;
            protocol.experimental_questions = bits & 8 != 0;
            assert_eq!(profile.experimental_questions(), bits == 15, "case {bits}");
            assert_eq!(
                profile.validate_executable().is_ok(),
                bits & 8 == 0 || bits == 15,
                "case {bits}"
            );
        }
        let mut profile = baseline;
        profile.supports_questions = true;
        profile.codex_protocol = None;
        assert!(!profile.experimental_questions());
        assert!(profile.validate_conformance().is_err());
    }

    #[test]
    fn question_opt_in_keeps_test_credential_isolation() {
        let mut profile = fixture_profile();
        profile.supports_questions = true;
        let protocol = profile.codex_protocol.as_mut().unwrap();
        protocol.experimental_api = true;
        protocol.experimental_questions = true;
        for forbidden in [
            "CODEX_HOME",
            "HOME",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "PATH",
        ] {
            profile.allowed_environment = vec![forbidden.into()];
            assert_eq!(
                profile.validate_executable().unwrap_err().to_string(),
                "test credential isolation",
                "{forbidden}"
            );
        }
        profile.allowed_environment = vec!["SYSTEMROOT".into(), "TEMP".into()];
        assert!(profile.validate_executable().is_ok());
    }

    #[test]
    fn real_profile_requires_fixed_codex_executable_and_schema() {
        let profile = AgentIntegrationProfile {
            id: "codex-test".into(),
            product: "Codex".into(),
            runtime_version: CODEX_VERSION.into(),
            driver: Driver::CodexStdio,
            executable: PathBuf::from("C:/codex.exe"),
            executable_sha256: CODEX_EXE_SHA256.into(),
            arguments: vec!["app-server".into()],
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: Some("effort".into()),
            supports_questions: false,
            test_only: true,
            codex_protocol: None,
        };
        assert!(profile.validate_conformance().is_err());
    }
}
