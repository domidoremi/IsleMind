use crate::profile::{AgentIntegrationProfile, Driver};
use anyhow::{bail, ensure, Context, Result};
use desktop_link_protocol::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin},
    sync::{mpsc, Mutex},
    time::{timeout, Duration},
};

const NATIVE_TRACE_LIMIT: u64 = 64 * 1024 * 1024;
const ACP_PROTOCOL_VERSION: u64 = 1;

struct NativeTrace {
    file: std::fs::File,
    seq: u64,
    bytes: u64,
    limit: u64,
    failed: bool,
}
impl NativeTrace {
    fn create(path: &Path, limit: u64) -> Result<Self> {
        ensure!(path.is_absolute(), "native trace path must be absolute");
        Ok(Self {
            file: std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .context("create new native trace")?,
            seq: 0,
            bytes: 0,
            limit,
            failed: false,
        })
    }
    fn prepare(&mut self, direction: &str, message: &Value) -> Result<Vec<u8>> {
        ensure!(!self.failed, "native trace previously failed");
        let mut line = serde_json::to_vec(&json!({
            "seq": self.seq + 1,
            "direction": direction,
            "message": message
        }))?;
        line.push(b'\n');
        if self.bytes.saturating_add(line.len() as u64) > self.limit {
            self.failed = true;
            bail!("native trace byte limit");
        }
        Ok(line)
    }
    fn append(&mut self, line: &[u8]) -> Result<()> {
        ensure!(!self.failed, "native trace previously failed");
        if let Err(error) = self.file.write_all(line).and_then(|_| self.file.flush()) {
            self.failed = true;
            return Err(error).context("write and flush native trace");
        }
        self.seq += 1;
        self.bytes += line.len() as u64;
        Ok(())
    }
}

pub struct Upstream {
    _child: Child,
    stdin: ChildStdin,
    output: mpsc::Receiver<Result<(u64, Value)>>,
    transport_sequence: Arc<AtomicU64>,
    last_received: Option<(u64, Value)>,
    trace: Option<Arc<Mutex<NativeTrace>>>,
    pub profile: AgentIntegrationProfile,
    next_id: u64,
    pub sessions: HashMap<String, String>,
    pub catalogs: HashMap<String, AdapterModelCatalogContent>,
    pub working_directories: HashMap<String, std::path::PathBuf>,
}
impl Upstream {
    pub async fn spawn(profile: AgentIntegrationProfile) -> Result<Self> {
        Self::spawn_with_trace(profile, None).await
    }
    /// Explicit conformance-only capture. Profile and executable validation are
    /// identical to `spawn`; the default entrypoint never enables recording.
    #[cfg(feature = "test-fixtures")]
    pub async fn spawn_traced(profile: AgentIntegrationProfile, trace_path: &Path) -> Result<Self> {
        Self::spawn_with_trace(profile, Some(trace_path)).await
    }
    async fn spawn_with_trace(
        profile: AgentIntegrationProfile,
        trace_path: Option<&Path>,
    ) -> Result<Self> {
        profile.validate_executable()?;
        if !profile.test_only {
            profile.validate_conformance()?;
        }
        let trace = trace_path
            .map(|path| NativeTrace::create(path, NATIVE_TRACE_LIMIT))
            .transpose()?
            .map(|trace| Arc::new(Mutex::new(trace)));
        let mut command = tokio::process::Command::new(&profile.executable);
        crate::supervision::parent_death_signal(&mut command);
        command
            .args(&profile.arguments)
            .env_clear()
            .kill_on_drop(true)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        for key in &profile.allowed_environment {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn()?;
        let stdin = child.stdin.take().context("stdin")?;
        let stdout = child.stdout.take().context("stdout")?;
        let mut stderr = child.stderr.take().context("stderr")?;
        // Drain diagnostics without forwarding private runtime output into logs.
        tokio::spawn(async move {
            let mut buf = [0; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
            }
        });
        let (tx, output) = mpsc::channel(128);
        let transport_sequence = Arc::new(AtomicU64::new(0));
        let reader_sequence = transport_sequence.clone();
        let reader_trace = trace.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = Vec::new();
                let result = (&mut reader)
                    .take((1024 * 1024 + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .await;
                match result {
                    Ok(0) | Err(_) => break,
                    _ => {}
                }
                if line.len() > 1024 * 1024 || !line.ends_with(b"\n") {
                    break;
                }
                let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                    break;
                };
                // Stamp before any trace lock or channel wait. A queued proof
                // must not become newer merely because Host processes it later.
                let sequence = reader_sequence.fetch_add(1, Ordering::SeqCst) + 1;
                if let Some(trace) = &reader_trace {
                    // The writer holds this same lock across upstream write,
                    // flush, and request capture, so even an immediate response
                    // cannot appear in the trace before its request.
                    let result = {
                        let mut trace = trace.lock().await;
                        trace
                            .prepare("from_upstream", &value)
                            .and_then(|line| trace.append(&line))
                    };
                    if let Err(error) = result {
                        let _ = tx.send(Err(error)).await;
                        break;
                    }
                }
                if tx.send(Ok((sequence, value))).await.is_err() {
                    break;
                }
            }
        });
        let mut this = Self {
            _child: child,
            stdin,
            output,
            transport_sequence,
            last_received: None,
            trace,
            profile,
            next_id: 1,
            sessions: HashMap::new(),
            catalogs: HashMap::new(),
            working_directories: HashMap::new(),
        };
        let params = match this.profile.driver {
            Driver::AcpV1 => {
                json!({"protocolVersion":ACP_PROTOCOL_VERSION,"clientInfo":{"name":"islemind","version":"0.1.0"},"clientCapabilities":{}})
            }
            Driver::CodexStdio => {
                json!({"clientInfo":{"name":"islemind","version":"0.1.0"},"capabilities":{"experimentalApi":this.profile.codex_protocol.as_ref().is_some_and(|p| p.experimental_api)}})
            }
        };
        let init = this.request("initialize", params).await?;
        let negotiated = this.await_response(init).await?;
        match this.profile.driver {
            Driver::AcpV1 => ensure!(
                negotiated["protocolVersion"].as_u64() == Some(ACP_PROTOCOL_VERSION),
                "ACP protocol version mismatch (expected {ACP_PROTOCOL_VERSION})"
            ),
            Driver::CodexStdio => {
                this.write(json!({"method":"initialized"})).await?;
            }
        }
        Ok(this)
    }
    pub async fn write(&mut self, value: Value) -> Result<()> {
        self.write_fenced(value).await.map(|_| ())
    }
    async fn write_fenced(&mut self, value: Value) -> Result<u64> {
        let mut bytes = serde_json::to_vec(&value)?;
        ensure!(bytes.len() <= 1024 * 1024, "upstream request size");
        bytes.push(b'\n');
        let trace = self.trace.clone();
        let mut trace = match &trace {
            Some(trace) => Some(trace.lock().await),
            None => None,
        };
        // Reserve the trace budget before sending a request. Once capture has
        // failed, further upstream writes must fail rather than go unrecorded.
        let trace_line = trace
            .as_mut()
            .map(|trace| trace.prepare("to_upstream", &value))
            .transpose()?;
        let written = timeout(Duration::from_secs(5), async {
            self.stdin.write_all(&bytes).await?;
            self.stdin.flush().await
        })
        .await
        .context("upstream write timeout")
        .and_then(|result| result.context("upstream write and flush"));
        if let Err(error) = written {
            if let Some(trace) = trace.as_mut() {
                trace.failed = true;
            }
            return Err(error);
        }
        // Fence the completed pipe write immediately. Synchronous trace flush
        // can be slower than a server response and must not move this boundary.
        let fence = self.transport_sequence.fetch_add(1, Ordering::SeqCst) + 1;
        if let (Some(trace), Some(line)) = (trace.as_mut(), trace_line) {
            trace.append(&line)?;
        }
        Ok(fence)
    }
    pub async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = json!(format!("islemind-{}", self.next_id));
        self.next_id += 1;
        let mut value = json!({"id":id,"method":method,"params":params});
        if self.profile.driver == Driver::AcpV1 {
            value["jsonrpc"] = json!("2.0");
        }
        self.write(value).await?;
        Ok(id)
    }
    pub async fn receive(&mut self) -> Result<Value> {
        let (sequence, value) = self.output.recv().await.context("upstream closed")??;
        self.last_received = Some((sequence, value.clone()));
        Ok(value)
    }
    pub(crate) async fn write_question_answer(&mut self, value: Value) -> Result<u64> {
        self.write_fenced(value).await
    }
    pub(crate) fn question_proof_sequence(&self, value: &Value) -> Option<u64> {
        self.last_received
            .as_ref()
            .filter(|(_, received)| received == value)
            .map(|(sequence, _)| *sequence)
    }
    #[cfg(all(test, feature = "test-fixtures"))]
    pub(crate) fn observe_test_message(&mut self, value: &Value) -> u64 {
        let sequence = self.transport_sequence.fetch_add(1, Ordering::SeqCst) + 1;
        self.last_received = Some((sequence, value.clone()));
        sequence
    }
    #[cfg(all(test, feature = "test-fixtures"))]
    pub(crate) fn dequeue_test_message(&mut self, sequence: u64, value: &Value) {
        self.last_received = Some((sequence, value.clone()));
    }
    pub async fn await_response(&mut self, id: Value) -> Result<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let value = tokio::time::timeout_at(deadline, self.receive()).await??;
            if value.get("id") == Some(&id) && value.get("method").is_none() {
                ensure!(value.get("error").is_none(), "upstream rejected request");
                return Ok(value["result"].clone());
            }
            // No side-effecting callbacks during initialization/read: deny rather than execute local tools.
            if let Some(id) = value.get("id") {
                self.write(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported client callback"}})).await?;
            }
        }
    }
    pub async fn open(
        &mut self,
        session: &str,
        cwd: &str,
    ) -> Result<(String, AdapterModelCatalogContent)> {
        ensure!(
            std::path::Path::new(cwd).is_absolute(),
            "absolute project directory required"
        );
        let (method, mut params) = match self.profile.driver {
            Driver::AcpV1 => ("session/new", json!({"cwd":cwd,"mcpServers":[]})),
            Driver::CodexStdio => (
                "thread/start",
                json!({"cwd":cwd,"approvalPolicy":"untrusted","sandbox":"workspace-write","config":{"mcp_servers":{}}}),
            ),
        };
        if self.profile.experimental_questions() {
            params["experimentalRawEvents"] = json!(true);
        }
        let id = self.request(method, params).await?;
        let response = self.await_response(id).await?;
        let upstream = match self.profile.driver {
            Driver::AcpV1 => response["sessionId"].as_str(),
            Driver::CodexStdio => response["thread"]["id"].as_str(),
        }
        .context("upstream session id")?
        .to_owned();
        let catalog = match self.profile.driver {
            Driver::AcpV1 => parse_acp_catalog(&self.profile, &response)?,
            Driver::CodexStdio => {
                let mut data = vec![];
                let mut cursor = Value::Null;
                let mut seen = std::collections::HashSet::new();
                loop {
                    let id = self
                        .request("model/list", json!({"limit":100,"cursor":cursor}))
                        .await?;
                    let page = self.await_response(id).await?;
                    let models = page["data"].as_array().context("model directory")?;
                    ensure!(
                        models.len() <= 100 && data.len() + models.len() <= 4096,
                        "model directory bound"
                    );
                    data.extend(models.iter().cloned());
                    if page["nextCursor"].is_null() {
                        break;
                    }
                    let next = page["nextCursor"].as_str().context("model cursor")?;
                    ensure!(
                        !next.is_empty() && next.len() <= 512 && seen.insert(next.to_owned()),
                        "repeated model cursor"
                    );
                    cursor = json!(next);
                }
                let models = json!({"data":data});
                parse_codex_catalog(
                    &models,
                    response["model"]
                        .as_str()
                        .context("native model readback required")?,
                    response["reasoningEffort"].as_str(),
                )?
            }
        };
        self.sessions.insert(session.into(), upstream.clone());
        self.catalogs.insert(session.into(), catalog.clone());
        self.working_directories
            .insert(session.into(), std::path::PathBuf::from(cwd));
        Ok((upstream, catalog))
    }
}
pub fn parse_acp_catalog(
    profile: &AgentIntegrationProfile,
    result: &Value,
) -> Result<AdapterModelCatalogContent> {
    let configs = result["configOptions"]
        .as_array()
        .context("model configOptions unavailable")?;
    let mut selectors = vec![];
    for (key, kind) in [
        Some((&profile.model_selector, ModelSettingKind::Model)),
        profile
            .reasoning_selector
            .as_ref()
            .map(|s| (s, ModelSettingKind::ReasoningLevel)),
    ]
    .into_iter()
    .flatten()
    {
        let Some(config) = configs.iter().find(|v| v["id"].as_str() == Some(key)) else {
            if kind == ModelSettingKind::Model {
                bail!("model selector unavailable");
            }
            continue;
        };
        ensure!(
            config["type"] == "select",
            "only allowlisted select options are writable"
        );
        let current = config["currentValue"]
            .as_str()
            .context("current model value")?;
        let mut options = vec![];
        for item in config["options"].as_array().context("model options")? {
            let values = if item.get("group").is_some() {
                item["options"].as_array().context("group options")?.clone()
            } else {
                vec![item.clone()]
            };
            for value in values {
                options.push(AdapterModelOption {
                    source_value_id: value["value"].as_str().context("option id")?.into(),
                    display_name: value["name"].as_str().context("option name")?.into(),
                    ..Default::default()
                });
            }
        }
        ensure!(
            options.len() <= 4096 && options.iter().any(|v| v.source_value_id == current),
            "incomplete model directory"
        );
        selectors.push(AdapterModelSelectorCatalog {
            selector: Some(AdapterModelSelector {
                current: Some(AdapterModelValue {
                    kind: kind as i32,
                    source_selector_id: key.clone(),
                    source_value_id: current.into(),
                }),
                apply_mode: ModelApplyMode::UpstreamSession as i32,
                total_options: options.len() as u32,
                display_name: config["name"].as_str().unwrap_or(key).into(),
                reason_code: String::new(),
                kind: kind as i32,
                source_selector_id: key.clone(),
            }),
            options,
        });
    }
    Ok(AdapterModelCatalogContent { selectors })
}
pub fn parse_codex_catalog(
    result: &Value,
    current: &str,
    effort: Option<&str>,
) -> Result<AdapterModelCatalogContent> {
    let mut models = result["data"]
        .as_array()
        .context("native model directory")?
        .clone();
    let session_only = !models.iter().any(|v| v["model"].as_str() == Some(current));
    if session_only {
        crate::codex::identifier(&json!(current))?;
        if let Some(value) = effort {
            crate::codex::identifier(&json!(value))?;
        }
        // Custom-provider settings can be returned by thread/start but omitted by model/list.
        // Retain only the observed setting; do not invent a supported effort directory.
        models.push(json!({
            "model": current,
            "displayName": current,
            "supportedReasoningEfforts": effort.into_iter().map(|v| json!({"reasoningEffort":v})).collect::<Vec<_>>()
        }));
    }
    let options = models
        .iter()
        .map(|v| {
            Ok(AdapterModelOption {
                source_value_id: v["model"].as_str().context("native model id")?.into(),
                display_name: v["displayName"]
                    .as_str()
                    .context("native display name")?
                    .into(),
                allowed_reasoning_efforts: v["supportedReasoningEfforts"]
                    .as_array()
                    .map(|values| {
                        values
                            .iter()
                            .map(|v| {
                                v["reasoningEffort"]
                                    .as_str()
                                    .context("reasoning id")
                                    .map(String::from)
                            })
                            .collect::<Result<Vec<_>>>()
                    })
                    .transpose()?
                    .unwrap_or_default(),
                ..Default::default()
            })
        })
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        options.iter().any(|o| o.source_value_id == current),
        "current native model absent"
    );
    let mut selectors = vec![AdapterModelSelectorCatalog {
        selector: Some(AdapterModelSelector {
            current: Some(AdapterModelValue {
                kind: ModelSettingKind::Model as i32,
                source_selector_id: "model".into(),
                source_value_id: current.into(),
            }),
            apply_mode: ModelApplyMode::BridgeTurnOverride as i32,
            total_options: options.len() as u32,
            display_name: if session_only {
                "Model (current setting from thread/start)".into()
            } else {
                "Model".into()
            },
            reason_code: String::new(),
            kind: ModelSettingKind::Model as i32,
            source_selector_id: "model".into(),
        }),
        options,
    }];
    let current_model = models
        .iter()
        .find(|v| v["model"].as_str() == Some(current))
        .context("current model")?;
    if let Some(efforts) = current_model["supportedReasoningEfforts"].as_array() {
        ensure!(efforts.len() <= 32, "reasoning option bound");
        if !efforts.is_empty() {
            let mut ids = std::collections::BTreeSet::new();
            for model in &models {
                if let Some(values) = model["supportedReasoningEfforts"].as_array() {
                    for v in values {
                        ids.insert(
                            v["reasoningEffort"]
                                .as_str()
                                .context("native reasoning effort")?
                                .to_owned(),
                        );
                    }
                }
            }
            let options = ids
                .into_iter()
                .map(|id| AdapterModelOption {
                    display_name: id.clone(),
                    source_value_id: id,
                    ..Default::default()
                })
                .collect::<Vec<_>>();
            ensure!(
                effort.is_none_or(|id| efforts
                    .iter()
                    .any(|v| v["reasoningEffort"].as_str() == Some(id))),
                "current reasoning unavailable"
            );
            selectors.push(AdapterModelSelectorCatalog {
                selector: Some(AdapterModelSelector {
                    current: effort.map(|effort| AdapterModelValue {
                        kind: ModelSettingKind::ReasoningLevel as i32,
                        source_selector_id: "effort".into(),
                        source_value_id: effort.into(),
                    }),
                    apply_mode: ModelApplyMode::BridgeTurnOverride as i32,
                    total_options: options.len() as u32,
                    display_name: "Reasoning".into(),
                    kind: ModelSettingKind::ReasoningLevel as i32,
                    source_selector_id: "effort".into(),
                    reason_code: if effort.is_none() {
                        "UNOBSERVABLE_AGENT_DEFAULT".into()
                    } else {
                        String::new()
                    },
                }),
                options,
            });
        }
    }
    Ok(AdapterModelCatalogContent { selectors })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_trace_requires_a_new_absolute_file_and_never_overwrites() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("native.jsonl");
        let mut trace = NativeTrace::create(&path, 4096).unwrap();
        let message = json!({"id":"one","method":"read"});
        let line = trace.prepare("to_upstream", &message).unwrap();
        trace.append(&line).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(NativeTrace::create(&path, 4096).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(NativeTrace::create(Path::new("relative-native.jsonl"), 4096).is_err());
        assert_eq!(trace.seq, 1);
        assert_eq!(trace.bytes, before.len() as u64);
    }

    #[test]
    fn native_trace_limit_and_io_failures_are_terminal() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("limited.jsonl");
        let mut trace = NativeTrace::create(&path, 4096).unwrap();
        let line = trace.prepare("to_upstream", &json!({"id":1})).unwrap();
        trace.limit = line.len() as u64;
        trace.append(&line).unwrap();
        assert!(trace.prepare("from_upstream", &json!({"id":1})).is_err());
        trace.limit = 4096;
        assert!(trace.prepare("to_upstream", &json!({"id":2})).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), line);

        let path = directory.path().join("read-only.jsonl");
        let mut trace = NativeTrace::create(&path, 4096).unwrap();
        // Substitute a read-only handle to deterministically exercise a write
        // error without relying on platform permissions or disk exhaustion.
        trace.file = std::fs::File::open(&path).unwrap();
        let line = trace.prepare("to_upstream", &json!({"id":1})).unwrap();
        assert!(trace.append(&line).is_err());
        assert!(trace.prepare("to_upstream", &json!({"id":2})).is_err());
        assert_eq!(trace.seq, 0);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
    }

    #[cfg(feature = "test-fixtures")]
    fn trace_fixture_profile() -> AgentIntegrationProfile {
        use sha2::{Digest, Sha256};
        let executable = std::env::var_os("DESKTOP_LINK_FIXTURE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| {
                std::path::PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap()).join(
                    if cfg!(windows) {
                        "debug/desktop-link-fixture-agent.exe"
                    } else {
                        "debug/desktop-link-fixture-agent"
                    },
                )
            });
        AgentIntegrationProfile {
            id: "native-trace-test".into(),
            product: "Offline trace test".into(),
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
            codex_protocol: None,
        }
    }

    #[cfg(feature = "test-fixtures")]
    #[tokio::test]
    async fn default_spawn_does_not_enable_native_trace() {
        let profile = trace_fixture_profile();
        let expected = serde_json::to_value(&profile).unwrap();
        let mut upstream = Upstream::spawn(profile).await.unwrap();
        assert!(upstream.trace.is_none());
        let id = upstream.request("model/list", json!({})).await.unwrap();
        upstream.await_response(id).await.unwrap();
        assert!(upstream.trace.is_none());
        assert_eq!(serde_json::to_value(&upstream.profile).unwrap(), expected);
    }

    #[cfg(feature = "test-fixtures")]
    #[tokio::test]
    async fn acp_requires_supported_initialize_version_before_opening_session() {
        for (negotiated, expected_methods) in [
            ("1", &["initialize", "session/new"][..]),
            ("2", &["initialize"][..]),
            ("missing", &["initialize"][..]),
            ("\"1\"", &["initialize"][..]),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("acp.jsonl");
            let mut profile = trace_fixture_profile();
            profile.driver = Driver::AcpV1;
            profile.arguments = vec!["--acp-initialize-version".into(), negotiated.into()];
            let opened = match Upstream::spawn_traced(profile, &path).await {
                Ok(mut upstream) => upstream
                    .open("s", directory.path().to_str().unwrap())
                    .await
                    .map(|_| ()),
                Err(error) => Err(error),
            };
            let methods: Vec<String> = std::fs::read_to_string(&path)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|row| row["direction"] == "to_upstream")
                .map(|row| row["message"]["method"].as_str().unwrap().to_owned())
                .collect();
            assert_eq!(methods, expected_methods, "version {negotiated}");
            if negotiated == "1" {
                opened.unwrap();
            } else {
                assert_eq!(
                    opened.unwrap_err().to_string(),
                    "ACP protocol version mismatch (expected 1)"
                );
            }
        }
    }

    #[cfg(feature = "test-fixtures")]
    #[tokio::test]
    async fn explicit_trace_preserves_bidirectional_json_and_request_response_order() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("native.jsonl");
        let profile = trace_fixture_profile();
        let expected = serde_json::to_value(&profile).unwrap();
        let mut upstream = Upstream::spawn_traced(profile, &path).await.unwrap();
        let mut ids = vec![];
        for index in 0..16 {
            let params = json!({"limit":index,"cursor":null,"verbatim":"a\nb\"c"});
            let id = upstream.request("model/list", params).await.unwrap();
            upstream.await_response(id.clone()).await.unwrap();
            ids.push(id);
        }
        assert_eq!(serde_json::to_value(&upstream.profile).unwrap(), expected);
        let records: Vec<Value> = std::fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(records.len(), 3 + 2 * ids.len());
        for (index, record) in records.iter().enumerate() {
            assert_eq!(record["seq"], json!(index + 1));
        }
        assert_eq!(records[0]["direction"], "to_upstream");
        assert_eq!(records[0]["message"]["method"], "initialize");
        assert_eq!(records[1]["direction"], "from_upstream");
        assert_eq!(records[0]["message"]["id"], records[1]["message"]["id"]);
        assert_eq!(records[2]["message"]["method"], "initialized");
        for (index, id) in ids.iter().enumerate() {
            let request = &records[3 + index * 2];
            let response = &records[4 + index * 2];
            assert_eq!(request["direction"], "to_upstream");
            assert_eq!(response["direction"], "from_upstream");
            assert_eq!(request["message"]["id"], *id);
            assert_eq!(response["message"]["id"], *id);
            assert_eq!(request["message"]["params"]["limit"], json!(index));
            assert_eq!(request["message"]["params"]["verbatim"], "a\nb\"c");
            assert!(response["message"]["result"]["data"].is_array());
        }
    }

    #[cfg(feature = "test-fixtures")]
    #[tokio::test]
    async fn capture_failure_is_returned_and_blocks_further_upstream_writes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("native.jsonl");
        let mut upstream = Upstream::spawn_traced(trace_fixture_profile(), &path)
            .await
            .unwrap();
        let next_id = json!(format!("islemind-{}", upstream.next_id));
        let request = json!({"id":next_id,"method":"model/list","params":{}});
        {
            let mut trace = upstream.trace.as_ref().unwrap().lock().await;
            let line = trace.prepare("to_upstream", &request).unwrap();
            trace.limit = trace.bytes + line.len() as u64;
        }
        let id = upstream.request("model/list", json!({})).await.unwrap();
        let error = upstream.await_response(id).await.unwrap_err();
        assert!(format!("{error:#}").contains("native trace byte limit"));
        let captured = std::fs::read(&path).unwrap();
        assert!(upstream.request("model/list", json!({})).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), captured);
    }

    #[cfg(feature = "test-fixtures")]
    #[tokio::test]
    async fn experimental_questions_alone_enable_initialize_and_thread_raw_events() {
        use crate::profile::{CodexProtocol, CODEX_QUESTIONS_SCHEMA_SHA256};
        for enabled in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("native.jsonl");
            let mut profile = trace_fixture_profile();
            profile.supports_questions = enabled;
            profile.codex_protocol = Some(CodexProtocol {
                schema_path: "unused-fixture-schema.json".into(),
                schema_sha256: CODEX_QUESTIONS_SCHEMA_SHA256.into(),
                experimental_api: enabled,
                experimental_questions: enabled,
            });
            let mut upstream = Upstream::spawn_traced(profile, &path).await.unwrap();
            upstream
                .open("s", directory.path().to_str().unwrap())
                .await
                .unwrap();
            let rows: Vec<Value> = std::fs::read_to_string(&path)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let initialize = &rows
                .iter()
                .find(|row| row["message"]["method"] == "initialize")
                .unwrap()["message"];
            assert_eq!(
                initialize["params"]["capabilities"]["experimentalApi"],
                enabled
            );
            let start = &rows
                .iter()
                .find(|row| row["message"]["method"] == "thread/start")
                .unwrap()["message"];
            assert_eq!(
                start["params"].get("experimentalRawEvents"),
                enabled.then_some(&json!(true))
            );
        }
    }

    #[test]
    fn custom_provider_current_readback_is_not_a_fabricated_directory() {
        let directory = json!({"data":[{"model":"listed","displayName":"Listed","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}]});
        let c = parse_codex_catalog(&directory, "custom/model", Some("max")).unwrap();
        assert_eq!(c.selectors[0].options.len(), 2);
        assert!(c.selectors[0]
            .selector
            .as_ref()
            .unwrap()
            .display_name
            .contains("thread/start"));
        let observed = c.selectors[0]
            .options
            .iter()
            .find(|v| v.source_value_id == "custom/model")
            .unwrap();
        assert_eq!(observed.allowed_reasoning_efforts, ["max"]);
        let absent = parse_codex_catalog(&directory, "custom/model", None).unwrap();
        assert_eq!(absent.selectors.len(), 1);
        assert!(absent.selectors[0].options[1]
            .allowed_reasoning_efforts
            .is_empty());
    }
    #[test]
    fn session_effort_is_not_the_catalog_default() {
        let directory = json!({"data":[{"model":"m","displayName":"M","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"medium"},{"reasoningEffort":"high"}]}]});
        let c = parse_codex_catalog(&directory, "m", Some("high")).unwrap();
        assert_eq!(
            c.selectors[1]
                .selector
                .as_ref()
                .unwrap()
                .current
                .as_ref()
                .unwrap()
                .source_value_id,
            "high"
        );
        let c = parse_codex_catalog(&directory, "m", None).unwrap();
        let s = c.selectors[1].selector.as_ref().unwrap();
        assert!(s.current.is_none());
        assert_eq!(s.setting_kind(), ModelSettingKind::ReasoningLevel as i32);
        assert_eq!(s.reason_code, "UNOBSERVABLE_AGENT_DEFAULT");
    }
}
