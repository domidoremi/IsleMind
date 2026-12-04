use crate::{
    driver::{parse_acp_catalog, Upstream},
    profile::Driver,
};
use anyhow::{ensure, Context, Result};
use desktop_link_protocol::*;
use prost::Message;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[path = "host_native_children.rs"]
mod native_children;
#[path = "host_native_questions.rs"]
mod native_questions;
#[path = "host_reconcile.rs"]
mod reconcile;
use native_children::{
    ChildMessage, EarlyNativeChild, NativeApprovalRegistry, NativeChild, NativeRoot,
};
use native_questions::QuestionCallback;

pub async fn read_ipc<R: AsyncRead + Unpin>(read: &mut R) -> Result<AdapterEnvelope> {
    let len = read.read_u32().await? as usize;
    ensure!((1..=IPC_LIMIT).contains(&len), "IPC frame limit");
    let mut bytes = vec![0; len];
    read.read_exact(&mut bytes).await?;
    decode_strict(&bytes, "AdapterEnvelope", IPC_LIMIT)
}
pub async fn write_ipc<W: AsyncWrite + Unpin>(write: &mut W, value: AdapterEnvelope) -> Result<()> {
    let bytes = value.encode_to_vec();
    ensure!(bytes.len() <= IPC_LIMIT, "IPC frame limit");
    write.write_u32(bytes.len() as u32).await?;
    write.write_all(&bytes).await?;
    write.flush().await?;
    Ok(())
}
struct ApprovalCallback {
    id: Value,
    allow: String,
    deny: String,
    event: ApprovalRequestedEvent,
    native: Option<NativeApproval>,
}
struct NativeApproval {
    root: NativeRoot,
    answer: Option<AdapterCommand>,
    session: String,
    thread: String,
    turn: String,
    item: String,
    resolved: bool,
    execution_observed: bool,
    execution_reported: bool,
    terminal_status: Option<String>,
}
struct EarlyModelReroute {
    start_request_id: String,
    session_id: String,
    runtime_epoch: String,
    internal_turn_id: String,
    notice: crate::codex_model_rerouted::ModelRerouted,
    source_evidence_digest: Vec<u8>,
}
pub struct Host {
    pub upstream: Upstream,
    epochs: HashMap<String, String>,
    turns: HashMap<String, String>,
    pending: HashMap<String, AdapterCommand>,
    reconcile_pending: HashMap<String, reconcile::PendingRead>,
    next_reconcile_rpc: u64,
    callbacks: HashMap<String, ApprovalCallback>,
    questions: HashMap<String, QuestionCallback>,
    native_question_outputs: HashSet<(String, String, String)>,
    seq: HashMap<String, u64>,
    observed: HashSet<String>,
    content: HashMap<String, Vec<u8>>,
    native_turns: HashMap<String, String>,
    early_native: Vec<Value>,
    early_model_reroutes: HashMap<String, Vec<EarlyModelReroute>>,
    retired_turns: HashSet<(String, String)>,
    terminal_interrupts: HashSet<String>,
    last_native_reroute: HashMap<String, crate::codex_model_rerouted::ModelRerouted>,
    native_patches: HashMap<(String, String, String), crate::codex::FilePatch>,
    native_approval_registry: NativeApprovalRegistry,
    native_children: HashMap<String, NativeChild>,
    early_native_children: HashMap<String, Vec<EarlyNativeChild>>,
}
impl Host {
    fn stop_reply(command: &AdapterCommand, event: TurnStateEvent) -> AdapterEnvelope {
        let outcome = if event.state == turn_state_event::State::Interrupted as i32 {
            InterruptOutcome::Stopped
        } else {
            InterruptOutcome::AlreadyTerminal
        };
        let mut envelope = Self::reply(command, adapter_reply::Evidence::TurnState(event));
        if let Some(adapter_envelope::Body::Reply(reply)) = envelope.body.as_mut() {
            reply.interrupt_outcome = outcome as i32;
        }
        envelope
    }
    pub fn new(upstream: Upstream) -> Self {
        Self {
            upstream,
            epochs: HashMap::new(),
            turns: HashMap::new(),
            pending: HashMap::new(),
            reconcile_pending: HashMap::new(),
            next_reconcile_rpc: 0,
            callbacks: HashMap::new(),
            questions: HashMap::new(),
            native_question_outputs: HashSet::new(),
            seq: HashMap::new(),
            observed: HashSet::new(),
            content: HashMap::new(),
            native_turns: HashMap::new(),
            early_native: vec![],
            early_model_reroutes: HashMap::new(),
            retired_turns: HashSet::new(),
            terminal_interrupts: HashSet::new(),
            last_native_reroute: HashMap::new(),
            native_patches: HashMap::new(),
            native_approval_registry: NativeApprovalRegistry::default(),
            native_children: HashMap::new(),
            early_native_children: HashMap::new(),
        }
    }
    fn reply(command: &AdapterCommand, evidence: adapter_reply::Evidence) -> AdapterEnvelope {
        AdapterEnvelope {
            body: Some(adapter_envelope::Body::Reply(AdapterReply {
                session_id: command.session_id.clone(),
                command_id: command.command_id.clone(),
                dispatch_attempt_id: command.dispatch_attempt_id.clone(),
                runtime_epoch: command.runtime_epoch.clone(),
                outcome: adapter_reply::Outcome::UpstreamState as i32,
                evidence: Some(evidence),
                ..Default::default()
            })),
        }
    }

    fn pending_acp_approval(&self, session: &str, tool: &str) -> Option<(String, String)> {
        let epoch = self.epochs.get(session)?;
        self.callbacks.iter().find_map(|(key, callback)| {
            if callback.event.upstream_tool_call_id != tool {
                return None;
            }
            let pending_key = format!("approval:{key}");
            let command = self.pending.get(&pending_key)?;
            (command.session_id == session && &command.runtime_epoch == epoch)
                .then(|| (key.clone(), pending_key))
        })
    }

    fn event(&mut self, session: &str, event: runtime_event::Event) -> AdapterEnvelope {
        let seq = self.seq.entry(session.into()).or_insert(0);
        *seq += 1;
        AdapterEnvelope {
            body: Some(adapter_envelope::Body::RuntimeOutput(
                AdapterRuntimeOutput {
                    session_id: session.into(),
                    runtime_epoch: self.epochs.get(session).cloned().unwrap_or_default(),
                    event: Some(RuntimeEvent {
                        runtime_seq: *seq,
                        first_runtime_seq: *seq,
                        event: Some(event),
                        ..Default::default()
                    }),
                    dispatch_attempt_id: None,
                },
            )),
        }
    }
    pub async fn command(&mut self, value: AdapterEnvelope) -> Result<Vec<AdapterEnvelope>> {
        use adapter_envelope::Body;
        match value.body.context("IPC body")? {
            Body::HelloAck(v) => {
                ensure!(
                    v.protocol_major == 1 && v.schema_fingerprint == schema_fingerprint(),
                    "IPC schema mismatch"
                );
                Ok(vec![])
            }
            Body::OpenSession(v) => {
                let (upstream, catalog) = self
                    .upstream
                    .open(&v.session_id, &v.canonical_working_directory)
                    .await?;
                self.epochs
                    .insert(v.session_id.clone(), v.runtime_epoch.clone());
                let observation = self.observation(
                    &v.session_id,
                    &catalog,
                    adapter_model_observation::Source::SessionSetup,
                    String::new(),
                );
                Ok(vec![
                    AdapterEnvelope {
                        body: Some(Body::Reply(AdapterReply {
                            session_id: v.session_id,
                            command_id: v.command_id,
                            dispatch_attempt_id: v.dispatch_attempt_id,
                            runtime_epoch: v.runtime_epoch,
                            outcome: adapter_reply::Outcome::UpstreamState as i32,
                            upstream_session_id: upstream,
                            evidence: Some(adapter_reply::Evidence::SessionReady(
                                AdapterSessionReady {},
                            )),
                            ..Default::default()
                        })),
                    },
                    observation,
                ])
            }
            Body::ReadModelOptions(v) => {
                let catalog = self
                    .upstream
                    .catalogs
                    .get(&v.session_id)
                    .context("catalog")?;
                let sel = catalog
                    .selectors
                    .iter()
                    .find(|s| s.selector.as_ref().unwrap().setting_kind() == v.kind)
                    .context("selector")?;
                let offset = if v.page_cursor.is_empty() {
                    0
                } else {
                    v.page_cursor.parse::<usize>()?
                };
                ensure!(
                    v.page_size > 0 && v.page_size <= 32 && offset <= sel.options.len(),
                    "model page"
                );
                let end = (offset + v.page_size as usize).min(sel.options.len());
                Ok(vec![AdapterEnvelope {
                    body: Some(Body::ModelOptionsPage(AdapterModelOptionsPage {
                        session_id: v.session_id,
                        runtime_epoch: v.runtime_epoch,
                        source_view_id: v.source_view_id,
                        kind: v.kind,
                        options: sel.options[offset..end].to_vec(),
                        next_page_cursor: if end < sel.options.len() {
                            end.to_string()
                        } else {
                            String::new()
                        },
                        request_id: v.request_id,
                    })),
                }])
            }
            Body::Reconcile(request) => self.reconcile(request).await,
            Body::Command(command) => {
                ensure!(
                    self.epochs.get(&command.session_id) == Some(&command.runtime_epoch),
                    "command epoch"
                );
                let session = self
                    .upstream
                    .sessions
                    .get(&command.session_id)
                    .context("session")?
                    .clone();
                let op = command.operation.as_ref().context("operation")?;
                match op {
                    adapter_command::Operation::SendMessage(p) => {
                        self.validate_binding(&command)?;
                        let turn = command.assigned_turn_id.clone().context("assigned turn")?;
                        self.turns.insert(command.session_id.clone(), turn);
                        let params = match self.upstream.profile.driver {
                            Driver::AcpV1 => {
                                json!({"sessionId":session,"prompt":[{"type":"text","text":p.text}]})
                            }
                            Driver::CodexStdio => {
                                let b = command
                                    .model_binding
                                    .as_ref()
                                    .context("native model binding")?;
                                let model = b
                                    .selections
                                    .iter()
                                    .find(|v| v.kind == ModelSettingKind::Model as i32)
                                    .context("selected native model")?;
                                let mut params = json!({"threadId":session,"input":[{"type":"text","text":p.text}],"model":model.source_value_id});
                                if let Some(effort) = b
                                    .selections
                                    .iter()
                                    .find(|v| v.kind == ModelSettingKind::ReasoningLevel as i32)
                                {
                                    params["effort"] = json!(effort.source_value_id);
                                }
                                if self.upstream.profile.experimental_questions() {
                                    params["collaborationMode"] = json!({"mode":"plan","settings":{
                                        "model":model.source_value_id,
                                        "reasoning_effort":params["effort"],
                                        "developer_instructions":null
                                    }});
                                }
                                params
                            }
                        };
                        let method = if self.upstream.profile.driver == Driver::AcpV1 {
                            "session/prompt"
                        } else {
                            "turn/start"
                        };
                        let events = self.user_message(&command, &p.text)?;
                        let id = self.upstream.request(method, params).await?;
                        self.pending.insert(serde_json::to_string(&id)?, command);
                        Ok(events)
                    }
                    adapter_command::Operation::InterruptTurn(p) => {
                        ensure!(
                            self.turns.get(&command.session_id) == Some(&p.turn_id),
                            "cancel targets original turn"
                        );
                        if self
                            .pending
                            .contains_key(&format!("stop:{}", command.session_id))
                        {
                            return Ok(vec![not_dispatched(&command, "STOP_ALREADY_PENDING")]);
                        }
                        if self.upstream.profile.driver == Driver::AcpV1 {
                            self.upstream.write(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}})).await?;
                            self.pending
                                .insert(format!("stop:{}", command.session_id), command);
                            Ok(vec![])
                        } else {
                            let Some(turn) = self.native_turns.get(&command.session_id) else {
                                self.pending
                                    .insert(format!("stop:{}", command.session_id), command);
                                return Ok(vec![]);
                            };
                            let id = self
                                .upstream
                                .request(
                                    "turn/interrupt",
                                    json!({"threadId":session,"turnId":turn}),
                                )
                                .await?;
                            self.pending
                                .insert(serde_json::to_string(&id)?, command.clone());
                            self.pending
                                .insert(format!("stop:{}", command.session_id), command);
                            Ok(vec![])
                        }
                    }
                    adapter_command::Operation::SetModelOption(p) => {
                        ensure!(
                            self.upstream.profile.driver == Driver::AcpV1,
                            "native model selection is Core-owned turn override"
                        );
                        let choice = p.choice.as_ref().context("choice")?;
                        let id=self.upstream.request("session/set_config_option",json!({"sessionId":session,"configId":choice.source_selector_id,"value":choice.source_value_id})).await?;
                        self.pending.insert(serde_json::to_string(&id)?, command);
                        Ok(vec![])
                    }
                    adapter_command::Operation::ResolveApproval(p) => {
                        let callback = self
                            .callbacks
                            .get(&p.upstream_request_id)
                            .context("approval callback missing")?;
                        ensure!(
                            callback.event.approval_id == p.approval_id
                                && callback.event.request_revision == p.request_revision
                                && callback.event.content_digest == p.content_digest
                                && matches!(p.decision, 1 | 2),
                            "approval binding"
                        );
                        let option = if p.decision == resolve_approval::Decision::AllowOnce as i32 {
                            &callback.allow
                        } else {
                            &callback.deny
                        };
                        if let Some(scope) = &callback.native {
                            ensure!(
                                scope.session == command.session_id
                                    && self.native_root_current(&scope.root)
                                    && command.runtime_epoch == scope.root.runtime_epoch
                                    && self.native_turns.get(&command.session_id)
                                        == Some(&scope.turn)
                                    && self.upstream.sessions.get(&command.session_id)
                                        == Some(&scope.thread)
                                    && scope.answer.is_none(),
                                "native approval scope changed"
                            );
                            let now = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)?
                                .as_millis();
                            if now >= u128::from(callback.event.display_expires_at_unix_ms) {
                                return Ok(vec![not_dispatched(&command, "APPROVAL_EXPIRED")]);
                            }
                            self.upstream
                                .write(json!({"id":callback.id,"result":{"decision":option}}))
                                .await?;
                        } else {
                            self.upstream.write(json!({"jsonrpc":"2.0","id":callback.id,"result":{"outcome":{"outcome":"selected","optionId":option}}})).await?;
                        }
                        if let Some(scope) = self
                            .callbacks
                            .get_mut(&p.upstream_request_id)
                            .and_then(|callback| callback.native.as_mut())
                        {
                            scope.answer = Some(command.clone());
                        }
                        // A successful pipe write is not proof that the Agent applied this answer.
                        self.pending
                            .insert(format!("approval:{}", p.upstream_request_id), command);
                        Ok(vec![])
                    }
                    adapter_command::Operation::AnswerQuestion(p) => {
                        self.answer_question(command.clone(), p).await
                    }
                    adapter_command::Operation::SteerTurn(p) => {
                        if self.upstream.profile.driver != Driver::CodexStdio {
                            return Ok(vec![not_dispatched(&command, "UNSUPPORTED_STEER")]);
                        }
                        ensure!(
                            self.turns.get(&command.session_id) == Some(&p.expected_turn_id)
                                && !p.text.trim().is_empty()
                                && p.text.len() <= 48 * 1024,
                            "steer target"
                        );
                        let upstream_turn = self
                            .native_turns
                            .get(&command.session_id)
                            .context("native turn mapping")?;
                        let id=self.upstream.request("turn/steer",json!({"threadId":session,"expectedTurnId":upstream_turn,"input":[{"type":"text","text":p.text}]})).await?;
                        self.pending.insert(serde_json::to_string(&id)?, command);
                        Ok(vec![])
                    }
                }
            }
            _ => anyhow::bail!("unsupported IPC request"),
        }
    }
    fn validate_binding(&self, c: &AdapterCommand) -> Result<()> {
        let b = c.model_binding.as_ref().context("model binding required")?;
        let catalog = self
            .upstream
            .catalogs
            .get(&c.session_id)
            .context("model catalog")?;
        ensure!(
            b.source_view_id
                == hex::encode(hash(
                    b"IsleMind/desktop-link/model-catalog/v1",
                    &catalog.encode_to_vec()
                ))
                && b.model_revision > 0
                && b.selections.len() + usize::from(b.unobservable_agent_default)
                    == catalog.selectors.len()
                && b.unobservable_agent_default
                    == catalog
                        .selectors
                        .iter()
                        .any(|s| s.selector.as_ref().is_some_and(|v| v.current.is_none())),
            "stale source model view"
        );
        let mut entries = vec![];
        let mut seen = HashSet::new();
        for value in &b.selections {
            ensure!(seen.insert(value.kind), "duplicate model setting");
            let s = catalog
                .selectors
                .iter()
                .find(|s| {
                    s.selector.as_ref().is_some_and(|v| {
                        v.setting_kind() == value.kind
                            && v.selector_id() == value.source_selector_id
                    })
                })
                .context("unknown model selector")?;
            let mode = s.selector.as_ref().unwrap().apply_mode;
            ensure!(
                s.options
                    .iter()
                    .any(|o| o.source_value_id == value.source_value_id),
                "unknown model option"
            );
            if mode == ModelApplyMode::UpstreamSession as i32 {
                ensure!(
                    s.selector.as_ref().unwrap().current.as_ref() == Some(value),
                    "model source changed before send"
                );
            }
            entries.push(ModelSelectionDigestEntry {
                value: Some(value.clone()),
                apply_mode: mode,
            });
        }
        entries.sort_by_key(|e| e.value.as_ref().unwrap().kind);
        if let (Some(model), Some(effort)) = (
            b.selections
                .iter()
                .find(|v| v.kind == ModelSettingKind::Model as i32),
            b.selections
                .iter()
                .find(|v| v.kind == ModelSettingKind::ReasoningLevel as i32),
        ) {
            let model = catalog
                .selectors
                .iter()
                .find(|v| {
                    v.selector.as_ref().unwrap().setting_kind() == ModelSettingKind::Model as i32
                })
                .and_then(|s| {
                    s.options
                        .iter()
                        .find(|v| v.source_value_id == model.source_value_id)
                })
                .context("model dependency")?;
            ensure!(
                model.allowed_reasoning_efforts.is_empty()
                    || model
                        .allowed_reasoning_efforts
                        .contains(&effort.source_value_id),
                "invalid model and reasoning combination"
            );
        }
        let input = ModelSelectionDigestInput {
            agent_profile_id: self.upstream.profile.id.clone(),
            session_id: c.session_id.clone(),
            runtime_epoch: c.runtime_epoch.clone(),
            selections: entries,
            unobservable_agent_default: b.unobservable_agent_default,
        };
        ensure!(
            b.selection_digest
                == hash(
                    b"IsleMind/desktop-link/model-selection/v1",
                    &input.encode_to_vec()
                ),
            "model selection digest mismatch"
        );
        Ok(())
    }
    fn user_message(&mut self, c: &AdapterCommand, text: &str) -> Result<Vec<AdapterEnvelope>> {
        let item = format!("{}-user", c.assigned_turn_id.as_ref().context("turn")?);
        let mut result = vec![self.event(
            &c.session_id,
            runtime_event::Event::MessageItemCreated(MessageItemCreatedEvent {
                item_id: item.clone(),
                command_id: c.command_id.clone(),
                role: message_item_created_event::Role::MessageRoleUser as i32,
                utf8_content: vec![],
                turn_id: c.assigned_turn_id.clone().unwrap(),
            }),
        )];
        for (offset, chunk) in text_chunks(text) {
            result.push(self.event(
                &c.session_id,
                runtime_event::Event::MessageDelta(MessageDeltaEvent {
                    item_id: item.clone(),
                    byte_offset: offset as u64,
                    utf8_delta: chunk.as_bytes().to_vec(),
                }),
            ));
        }
        result.push(self.event(
            &c.session_id,
            runtime_event::Event::ItemCompleted(ItemCompletedEvent {
                item_id: item,
                final_content_digest: Sha256::digest(text.as_bytes()).to_vec(),
                total_utf8_bytes: text.len() as u64,
            }),
        ));
        Ok(result)
    }
    fn assistant_delta(&mut self, session: &str, text: &str) -> Result<Vec<AdapterEnvelope>> {
        self.assistant_delta_item(session, text, None)
    }
    fn assistant_delta_item(
        &mut self,
        session: &str,
        text: &str,
        native_item: Option<&str>,
    ) -> Result<Vec<AdapterEnvelope>> {
        let mut item = format!(
            "{}-assistant",
            self.turns.get(session).context("active turn")?
        );
        if let Some(native) = native_item {
            item.push('-');
            item.push_str(&hex::encode(hash(
                b"IsleMind/codex-item/v1",
                native.as_bytes(),
            )));
        }
        let mut result = vec![];
        if !self.content.contains_key(&item) {
            self.content.insert(item.clone(), vec![]);
            result.push(self.event(
                session,
                runtime_event::Event::MessageItemCreated(MessageItemCreatedEvent {
                    item_id: item.clone(),
                    role: message_item_created_event::Role::MessageRoleAssistant as i32,
                    turn_id: self.turns[session].clone(),
                    ..Default::default()
                }),
            ));
        }
        let offset = self.content[&item].len();
        ensure!(
            offset + text.len() <= 16 * 1024 * 1024,
            "assistant content bound"
        );
        self.content
            .get_mut(&item)
            .unwrap()
            .extend_from_slice(text.as_bytes());
        for (index, chunk) in text_chunks(text) {
            result.push(self.event(
                session,
                runtime_event::Event::MessageDelta(MessageDeltaEvent {
                    item_id: item.clone(),
                    byte_offset: (offset + index) as u64,
                    utf8_delta: chunk.as_bytes().to_vec(),
                }),
            ));
        }
        Ok(result)
    }
    fn finish_content(&mut self, session: &str) -> Vec<AdapterEnvelope> {
        let Some(turn) = self.turns.get(session) else {
            return vec![];
        };
        let prefix = format!("{turn}-assistant");
        let mut items = self
            .content
            .keys()
            .filter(|v| **v == prefix || v.starts_with(&format!("{prefix}-")))
            .cloned()
            .collect::<Vec<_>>();
        items.sort();
        items
            .into_iter()
            .map(|item| {
                let bytes = self.content.remove(&item).unwrap();
                self.event(
                    session,
                    runtime_event::Event::ItemCompleted(ItemCompletedEvent {
                        item_id: item,
                        final_content_digest: Sha256::digest(&bytes).to_vec(),
                        total_utf8_bytes: bytes.len() as u64,
                    }),
                )
            })
            .collect()
    }
    fn prompt_observation(
        &mut self,
        session: &str,
        evidence: &Value,
    ) -> Result<Vec<AdapterEnvelope>> {
        let command = self
            .pending
            .iter()
            .find(|(_, c)| {
                c.session_id == session
                    && matches!(
                        c.operation,
                        Some(adapter_command::Operation::SendMessage(_))
                    )
            })
            .map(|(k, c)| (k.clone(), c.clone()));
        let Some((key, c)) = command else {
            return Ok(vec![]);
        };
        if !self.observed.insert(c.command_id.clone()) {
            return Ok(vec![]);
        }
        Ok(vec![Self::reply(
            &c,
            adapter_reply::Evidence::PromptObserved(AdapterPromptObserved {
                bridge_turn_id: c.assigned_turn_id.clone().context("turn")?,
                upstream_request_id: key,
                source: adapter_prompt_observed::Source::AttributableUpdate as i32,
                evidence_digest: hash(
                    b"IsleMind/desktop-link/attributable-update/v1",
                    &serde_json::to_vec(evidence)?,
                ),
            }),
        )])
    }
    fn observation(
        &self,
        session: &str,
        catalog: &AdapterModelCatalogContent,
        source: adapter_model_observation::Source,
        request: String,
    ) -> AdapterEnvelope {
        let digest = hash(
            b"IsleMind/desktop-link/model-catalog/v1",
            &catalog.encode_to_vec(),
        );
        AdapterEnvelope {
            body: Some(adapter_envelope::Body::ModelObserved(
                AdapterModelObservation {
                    session_id: session.into(),
                    runtime_epoch: self.epochs.get(session).cloned().unwrap_or_default(),
                    source_view_id: hex::encode(&digest),
                    source_catalog_digest: digest,
                    selectors: catalog
                        .selectors
                        .iter()
                        .filter_map(|s| s.selector.clone())
                        .collect(),
                    source: source as i32,
                    upstream_request_id: request,
                    evidence_digest: hash(
                        b"IsleMind/desktop-link/upstream-model/v1",
                        &catalog.encode_to_vec(),
                    ),
                    source_state_complete: true,
                    policy_fingerprint: vec![0; 32],
                },
            )),
        }
    }
    fn model_rerouted(&mut self, value: Value) -> Result<Vec<AdapterEnvelope>> {
        let notice = crate::codex_model_rerouted::ModelRerouted::parse(&value)?;
        let source_evidence_digest = crate::codex_model_rerouted::source_digest(&value)?;
        let mut sessions = self
            .upstream
            .sessions
            .iter()
            .filter(|(_, thread)| **thread == notice.thread);
        let session = sessions
            .next()
            .map(|(session, _)| session.clone())
            .context("unattributed native reroute");
        let Ok(session) = session else {
            return Ok(vec![]);
        };
        if sessions.next().is_some() {
            return Ok(vec![]);
        }
        if self
            .retired_turns
            .contains(&(session.clone(), notice.turn.clone()))
        {
            return Ok(vec![]);
        }
        let (Some(epoch), Some(turn)) = (self.epochs.get(&session), self.turns.get(&session))
        else {
            return Ok(vec![]);
        };
        if epoch.is_empty() || turn.is_empty() {
            return Ok(vec![]);
        }
        let bound_send = |command: &AdapterCommand| {
            command.session_id == session
                && command.runtime_epoch == *epoch
                && command.assigned_turn_id.as_ref() == Some(turn)
                && matches!(
                    command.operation,
                    Some(adapter_command::Operation::SendMessage(_))
                )
        };
        if !self.native_turns.contains_key(&session) {
            let pending_start_ids = self
                .pending
                .iter()
                .filter(|(key, command)| {
                    !key.starts_with("turn:") && !key.starts_with("stop:") && bound_send(command)
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            if pending_start_ids.len() != 1 {
                return Ok(vec![]);
            }
            let start_request_id = pending_start_ids.into_iter().next().unwrap();
            let pending_count = self
                .early_model_reroutes
                .values()
                .map(Vec::len)
                .sum::<usize>();
            let pending = self
                .early_model_reroutes
                .entry(start_request_id.clone())
                .or_default();
            if pending.last().is_some_and(|last| last.notice == notice) {
                return Ok(vec![]);
            }
            ensure!(pending_count < 128, "early reroute event bound");
            pending.push(EarlyModelReroute {
                start_request_id,
                session_id: session,
                runtime_epoch: epoch.clone(),
                internal_turn_id: turn.clone(),
                notice,
                source_evidence_digest,
            });
            return Ok(vec![]);
        }
        if self.native_turns.get(&session) != Some(&notice.turn)
            || !self
                .pending
                .get(&format!("turn:{session}"))
                .is_some_and(bound_send)
        {
            return Ok(vec![]);
        }
        // No event ID exists in this pinned notification. Suppress consecutive
        // identical declarations, while allowing subsequent distinct reroutes.
        if self.last_native_reroute.get(&session) == Some(&notice) {
            return Ok(vec![]);
        }
        let event = TurnModelReportedEvent {
            turn_id: turn.clone(),
            report: Some(notice.report()),
            source_evidence_digest,
        };
        self.last_native_reroute.insert(session.clone(), notice);
        Ok(vec![self.event(
            &session,
            runtime_event::Event::TurnModelReported(event),
        )])
    }
    fn apply_early_model_reroutes(
        &mut self,
        start_request_id: &str,
        early_reroutes: Vec<EarlyModelReroute>,
        command: &AdapterCommand,
        native_thread: &str,
        native_turn: &str,
        native_status: &str,
    ) -> Vec<AdapterEnvelope> {
        let mut output = vec![];
        for early in early_reroutes {
            let matching_start = early.start_request_id == start_request_id
                && early.session_id == command.session_id
                && early.runtime_epoch == command.runtime_epoch
                && command.assigned_turn_id.as_ref() == Some(&early.internal_turn_id)
                && self.epochs.get(&early.session_id) == Some(&early.runtime_epoch)
                && self.turns.get(&early.session_id) == Some(&early.internal_turn_id)
                && self.upstream.sessions.get(&early.session_id) == Some(&early.notice.thread)
                && early.notice.thread == native_thread
                && early.notice.turn == native_turn
                && native_status == "inProgress"
                && self
                    .native_turns
                    .get(&early.session_id)
                    .is_some_and(|v| v == native_turn)
                && self
                    .pending
                    .get(&format!("turn:{}", early.session_id))
                    .is_some_and(|send| {
                        send.session_id == early.session_id
                            && send.runtime_epoch == early.runtime_epoch
                            && send.assigned_turn_id.as_ref() == Some(&early.internal_turn_id)
                            && matches!(
                                send.operation,
                                Some(adapter_command::Operation::SendMessage(_))
                            )
                    });
            if !matching_start
                || self.last_native_reroute.get(&early.session_id) == Some(&early.notice)
            {
                continue;
            }
            let event = TurnModelReportedEvent {
                turn_id: early.internal_turn_id.clone(),
                report: Some(early.notice.report()),
                source_evidence_digest: early.source_evidence_digest,
            };
            self.last_native_reroute
                .insert(early.session_id.clone(), early.notice);
            output.push(self.event(
                &early.session_id,
                runtime_event::Event::TurnModelReported(event),
            ));
        }
        output
    }
    pub async fn upstream_message(&mut self, value: Value) -> Result<Vec<AdapterEnvelope>> {
        let mut output = vec![];
        if self.upstream.profile.driver == Driver::CodexStdio {
            match self.native_child_message(&value)? {
                ChildMessage::Pass => {}
                ChildMessage::Isolated => return Ok(output),
                ChildMessage::Unsupported => {
                    self.upstream.write(json!({"jsonrpc":"2.0","id":value["id"],"error":{"code":-32601,"message":"Unsupported client callback"}})).await?;
                    return Ok(output);
                }
            }
        }
        if let Some(id) = value.get("id").filter(|_| value.get("method").is_none()) {
            let key = serde_json::to_string(id)?;
            if id
                .as_str()
                .is_some_and(|id| id.starts_with(reconcile::READ_RPC_PREFIX))
            {
                if let Some(read) = self.reconcile_pending.remove(&key) {
                    return self.reconcile_response(read, &value).await;
                }
                // Finished or expired reads must not flush another turn's buffered events.
                return Ok(output);
            }
            if let Some(command) = self.pending.remove(&key) {
                // Retain the original RPC/command association until its response
                // arrives, but never publish a second result after native terminal.
                if self.terminal_interrupts.remove(&key) {
                    ensure!(
                        matches!(
                            command.operation,
                            Some(adapter_command::Operation::InterruptTurn(_))
                        ),
                        "terminal interrupt RPC operation"
                    );
                    return Ok(output);
                }
                let early_children = self.early_native_children.remove(&key).unwrap_or_default();
                let early_model_reroutes = if self.upstream.profile.driver == Driver::CodexStdio
                    && matches!(
                        command.operation.as_ref(),
                        Some(adapter_command::Operation::SendMessage(_))
                    ) {
                    self.early_model_reroutes.remove(&key).unwrap_or_default()
                } else {
                    vec![]
                };
                let send_state = if self.upstream.profile.driver == Driver::AcpV1
                    && matches!(
                        command.operation.as_ref(),
                        Some(adapter_command::Operation::SendMessage(_))
                    ) {
                    use turn_state_event::State;
                    match value["result"]["stopReason"].as_str() {
                        Some("end_turn") => Some(State::Completed),
                        Some("cancelled") => Some(State::Interrupted),
                        Some("max_tokens" | "max_turn_requests" | "refusal") => Some(State::Failed),
                        _ => None,
                    }
                } else {
                    Some(turn_state_event::State::Started)
                };
                if value.get("error").is_some() || send_state.is_none() {
                    // Only protocol-level rejection proves non-application. Provider/tool errors
                    // and unknown ACP results must retain the barrier without killing the runtime.
                    let rejected = matches!(value["error"]["code"].as_i64(), Some(-32602..=-32600));
                    output.push(AdapterEnvelope {
                        body: Some(adapter_envelope::Body::Reply(AdapterReply {
                            session_id: command.session_id.clone(),
                            command_id: command.command_id.clone(),
                            dispatch_attempt_id: command.dispatch_attempt_id.clone(),
                            runtime_epoch: command.runtime_epoch.clone(),
                            outcome: if rejected {
                                adapter_reply::Outcome::UpstreamRejected
                            } else {
                                adapter_reply::Outcome::ResultUnknown
                            } as i32,
                            upstream_operation_id: key,
                            upstream_session_id: self
                                .upstream
                                .sessions
                                .get(&command.session_id)
                                .cloned()
                                .unwrap_or_default(),
                            upstream_turn_id: self.native_turns.get(&command.session_id).cloned(),
                            bounded_error_code: if rejected {
                                "UPSTREAM_PROTOCOL_REJECTION"
                            } else {
                                "UPSTREAM_RESULT_UNKNOWN"
                            }
                            .into(),
                            ..Default::default()
                        })),
                    });
                    if matches!(
                        command.operation,
                        Some(adapter_command::Operation::InterruptTurn(_))
                    ) {
                        self.pending.remove(&format!("stop:{}", command.session_id));
                    }
                    return Ok(output);
                }
                match command.operation.as_ref().unwrap() {
                    adapter_command::Operation::SetModelOption(p) => {
                        let catalog = parse_acp_catalog(&self.upstream.profile, &value["result"])?;
                        let expected = p.choice.as_ref().context("setter choice")?;
                        ensure!(
                            catalog
                                .selectors
                                .iter()
                                .filter_map(|s| s.selector.as_ref()?.current.as_ref())
                                .any(|v| v == expected),
                            "setter readback did not apply requested selection"
                        );
                        self.upstream
                            .catalogs
                            .insert(command.session_id.clone(), catalog.clone());
                        let mut observation = self.observation(
                            &command.session_id,
                            &catalog,
                            adapter_model_observation::Source::SetResponse,
                            id.to_string(),
                        );
                        let Some(adapter_envelope::Body::ModelObserved(observed)) =
                            observation.body.take()
                        else {
                            unreachable!()
                        };
                        output.push(Self::reply(
                            &command,
                            adapter_reply::Evidence::ModelObserved(observed),
                        ));
                    }
                    adapter_command::Operation::SendMessage(_) => {
                        let state = send_state.context("send response state")?;
                        let turn = command.assigned_turn_id.clone().context("turn")?;
                        let event = TurnStateEvent {
                            turn_id: turn,
                            state: state as i32,
                            ..Default::default()
                        };
                        let mut codex_start = None;
                        if self.upstream.profile.driver == Driver::CodexStdio {
                            let (native_turn, native_status) =
                                crate::codex::turn(&value["result"]["turn"])?;
                            let native_thread = self
                                .upstream
                                .sessions
                                .get(&command.session_id)
                                .context("native session")?
                                .clone();
                            codex_start = Some((
                                native_thread,
                                native_turn.to_owned(),
                                native_status.to_owned(),
                            ));
                            self.native_turns
                                .insert(command.session_id.clone(), native_turn.into());
                            self.pending
                                .insert(format!("turn:{}", command.session_id), command.clone());
                            if let Some(stop) = self
                                .pending
                                .get(&format!("stop:{}", command.session_id))
                                .cloned()
                            {
                                let upstream = self
                                    .upstream
                                    .sessions
                                    .get(&command.session_id)
                                    .context("native session")?;
                                let turn = self
                                    .native_turns
                                    .get(&command.session_id)
                                    .context("native turn")?;
                                let id = self
                                    .upstream
                                    .request(
                                        "turn/interrupt",
                                        json!({"threadId":upstream,"turnId":turn}),
                                    )
                                    .await?;
                                self.pending.insert(serde_json::to_string(&id)?, stop);
                            }
                        } else {
                            output.extend(self.finish_content(&command.session_id));
                            self.observed.remove(&command.command_id);
                        }
                        output.push(Self::reply(
                            &command,
                            adapter_reply::Evidence::TurnState(event.clone()),
                        ));
                        output.push(self.event(
                            &command.session_id,
                            runtime_event::Event::TurnState(event.clone()),
                        ));
                        if let Some((native_thread, native_turn, native_status)) = codex_start {
                            if native_status == "inProgress" {
                                self.apply_early_native_children(early_children)?;
                                output.extend(self.apply_early_model_reroutes(
                                    &key,
                                    early_model_reroutes,
                                    &command,
                                    &native_thread,
                                    &native_turn,
                                    &native_status,
                                ));
                            }
                        }
                        if state != turn_state_event::State::Started {
                            if let Some(stop) =
                                self.pending.remove(&format!("stop:{}", command.session_id))
                            {
                                output.push(Self::stop_reply(&stop, event));
                            }
                        }
                    }
                    adapter_command::Operation::SteerTurn(_) => {
                        if self.upstream.profile.driver == Driver::CodexStdio {
                            crate::codex::steer(
                                &value["result"],
                                self.native_turns
                                    .get(&command.session_id)
                                    .context("steer turn")?,
                            )?;
                        }
                        output.push(Self::reply(
                            &command,
                            adapter_reply::Evidence::ControlApplied(AdapterControlApplied {}),
                        ));
                    }
                    adapter_command::Operation::InterruptTurn(_) => {
                        ensure!(value["result"].is_object(), "interrupt response object");
                        let mut ack = Self::reply(
                            &command,
                            adapter_reply::Evidence::ControlApplied(AdapterControlApplied {}),
                        );
                        if let Some(adapter_envelope::Body::Reply(reply)) = ack.body.as_mut() {
                            reply.interrupt_outcome = InterruptOutcome::Requested as i32;
                        }
                        output.push(ack);
                    }
                    _ => {}
                }
            }
            self.attach_refs(&mut output, Some(&key));
            if self.upstream.profile.driver == Driver::CodexStdio && !self.early_native.is_empty() {
                let buffered = std::mem::take(&mut self.early_native);
                for event in buffered {
                    output.extend(Box::pin(self.upstream_message(event)).await?);
                }
            }
            return Ok(output);
        }
        if value["method"] == "session/update" && self.upstream.profile.driver == Driver::AcpV1 {
            let params = &value["params"];
            let session = self
                .upstream
                .sessions
                .iter()
                .find(|(_, v)| Some(v.as_str()) == params["sessionId"].as_str())
                .map(|(s, _)| s.clone())
                .context("unattributed update")?;
            let update = &params["update"];
            match update["sessionUpdate"].as_str().unwrap_or("") {
                "agent_message_chunk" => {
                    // The attributable update can release the dispatch slot, but is not a terminal result.
                    output.extend(self.prompt_observation(&session, &value)?);
                    output.extend(self.assistant_delta(
                        &session,
                        update["content"]["text"].as_str().context("text chunk")?,
                    )?);
                }
                "config_option_update" => {
                    let catalog = parse_acp_catalog(&self.upstream.profile, update)?;
                    self.upstream
                        .catalogs
                        .insert(session.clone(), catalog.clone());
                    output.push(self.observation(
                        &session,
                        &catalog,
                        adapter_model_observation::Source::SessionUpdate,
                        String::new(),
                    ));
                }
                "tool_call_update" => {
                    let tool = update["toolCallId"].as_str().context("tool update id")?;
                    if matches!(
                        update["status"].as_str(),
                        Some("in_progress" | "completed" | "failed")
                    ) {
                        if let Some((key, pending_key)) = self.pending_acp_approval(&session, tool)
                        {
                            let command = self.pending.remove(&pending_key).unwrap();
                            let callback = self.callbacks.remove(&key).unwrap();
                            let Some(adapter_command::Operation::ResolveApproval(p)) =
                                &command.operation
                            else {
                                unreachable!()
                            };
                            output.push(Self::reply(
                                &command,
                                adapter_reply::Evidence::ControlApplied(AdapterControlApplied {}),
                            ));
                            output.push(self.event(
                                &session,
                                runtime_event::Event::ApprovalResolved(ApprovalResolvedEvent {
                                    approval_id: callback.event.approval_id,
                                    content_digest: callback.event.content_digest,
                                    decision: p.decision,
                                    state: approval_resolved_event::State::ApprovalResolvedStateAcceptedByAgent as i32,
                                }),
                            ));
                        }
                    }
                }
                _ => {}
            }
        } else if self.upstream.profile.driver == Driver::CodexStdio
            && value["method"] == "rawResponseItem/completed"
        {
            output.extend(self.native_question_proof(&value)?);
        } else if self.upstream.profile.driver == Driver::CodexStdio
            && value["method"] == "model/rerouted"
        {
            output.extend(self.model_rerouted(value)?);
        } else if self.upstream.profile.driver == Driver::CodexStdio
            && matches!(
                value["method"].as_str(),
                Some("item/agentMessage/delta" | "turn/completed")
            )
        {
            let p = &value["params"];
            let session = self
                .upstream
                .sessions
                .iter()
                .find(|(_, v)| Some(v.as_str()) == p["threadId"].as_str())
                .map(|(s, _)| s.clone())
                .context("unattributed native update")?;
            let turn = if value["method"] == "turn/completed" {
                p["turn"]["id"].as_str()
            } else {
                p["turnId"].as_str()
            }
            .context("native turn")?;
            if self.retired_turns.contains(&(session.clone(), turn.into())) {
                return Ok(output);
            }
            if !self.native_turns.contains_key(&session)
                && self.pending.values().any(|c| {
                    c.session_id == session
                        && matches!(
                            c.operation,
                            Some(adapter_command::Operation::SendMessage(_))
                        )
                })
            {
                ensure!(
                    self.early_native.len() < 128 && serde_json::to_vec(&value)?.len() <= 64 * 1024,
                    "early native event bound"
                );
                self.early_native.push(value);
                return Ok(output);
            }
            ensure!(
                self.native_turns.get(&session).is_some_and(|v| v == turn),
                "native turn scope mismatch"
            );
            if value["method"] == "item/agentMessage/delta" {
                output.extend(self.assistant_delta_item(
                    &session,
                    p["delta"].as_str().context("native text")?,
                    Some(crate::codex::identifier(&p["itemId"])?),
                )?);
            } else {
                let c = self
                    .pending
                    .remove(&format!("turn:{session}"))
                    .context("native turn command")?;
                let state = match p["turn"]["status"].as_str() {
                    Some("completed") => turn_state_event::State::Completed,
                    Some("interrupted") => turn_state_event::State::Interrupted,
                    Some("failed") => turn_state_event::State::Failed,
                    _ => anyhow::bail!("unknown native turn status"),
                };
                let event = TurnStateEvent {
                    turn_id: c.assigned_turn_id.clone().context("turn")?,
                    state: state as i32,
                    ..Default::default()
                };
                output.extend(self.finish_content(&session));
                output.push(Self::reply(
                    &c,
                    adapter_reply::Evidence::TurnState(event.clone()),
                ));
                output.push(self.event(&session, runtime_event::Event::TurnState(event.clone())));
                if let Some(stop) = self.pending.remove(&format!("stop:{session}")) {
                    let outstanding: Vec<_> = self
                        .pending
                        .iter()
                        .filter_map(|(key, pending)| (pending == &stop).then_some(key.clone()))
                        .collect();
                    ensure!(
                        self.terminal_interrupts.len() + outstanding.len() <= 4096,
                        "terminal interrupt RPC bound"
                    );
                    self.terminal_interrupts.extend(outstanding);
                    output.push(Self::stop_reply(&stop, event));
                }
                self.attach_refs(&mut output, None);
                ensure!(self.retired_turns.len() < 4096, "retired turn bound");
                self.retired_turns.insert((session.clone(), turn.into()));
                for child in self.native_children.values_mut() {
                    if child.root.session == session && child.root.native_turn == turn {
                        child.retired = true;
                    }
                }
                self.native_turns.remove(&session);
                self.last_native_reroute.remove(&session);
                self.native_patches
                    .retain(|(s, t, _), _| s != &session || t != turn);
            }
        } else if self.upstream.profile.driver == Driver::CodexStdio
            && (value["method"] == "item/fileChange/patchUpdated"
                || (value["method"] == "item/started"
                    && value["params"]["item"]["type"] == "fileChange"))
        {
            let p = &value["params"];
            let thread = crate::codex::identifier(&p["threadId"])?;
            let turn = crate::codex::identifier(&p["turnId"])?;
            let session = self
                .upstream
                .sessions
                .iter()
                .find(|(_, t)| t.as_str() == thread)
                .map(|(s, _)| s.clone())
                .context("native patch thread")?;
            if self.retired_turns.contains(&(session.clone(), turn.into())) {
                return Ok(output);
            }
            if !self.native_turns.contains_key(&session)
                && self.pending.values().any(|c| {
                    c.session_id == session
                        && matches!(
                            c.operation,
                            Some(adapter_command::Operation::SendMessage(_))
                        )
                })
            {
                ensure!(
                    self.early_native.len() < 128 && serde_json::to_vec(&value)?.len() <= 64 * 1024,
                    "early native patch bound"
                );
                self.early_native.push(value);
                return Ok(output);
            }
            ensure!(
                self.native_turns.get(&session).is_some_and(|t| t == turn),
                "native patch turn"
            );
            let started = value["method"] == "item/started";
            let item = crate::codex::identifier(if started {
                &p["item"]["id"]
            } else {
                &p["itemId"]
            })?;
            let changes = if started {
                &p["item"]["changes"]
            } else {
                &p["changes"]
            };
            // An empty item/started is not a complete patch and must never authorize a write.
            if started && changes.as_array().is_some_and(|v| v.is_empty()) {
                return Ok(output);
            }
            let patch = crate::codex::file_patch(
                changes,
                self.upstream
                    .working_directories
                    .get(&session)
                    .context("native patch directory")?,
            )?;
            let key = (session.clone(), turn.to_owned(), item.to_owned());
            let awaiting = self.callbacks.values().any(|c| {
                c.native
                    .as_ref()
                    .is_some_and(|n| n.session == session && n.turn == turn && n.item == item)
            });
            ensure!(
                !awaiting || self.native_patches.get(&key) == Some(&patch),
                "native patch changed during approval"
            );
            ensure!(
                self.native_patches.contains_key(&key) || self.native_patches.len() < 32,
                "native patch cache bound"
            );
            self.native_patches.insert(key, patch);
        } else if self.upstream.profile.driver == Driver::CodexStdio
            && matches!(
                value["method"].as_str(),
                Some("item/commandExecution/requestApproval" | "item/fileChange/requestApproval")
            )
        {
            let p = &value["params"];
            let thread = crate::codex::identifier(&p["threadId"])?;
            let turn = crate::codex::identifier(&p["turnId"])?;
            let item = crate::codex::identifier(&p["itemId"])?;
            let session = self
                .upstream
                .sessions
                .iter()
                .find(|(_, t)| t.as_str() == thread)
                .map(|(s, _)| s.clone())
                .context("native approval thread")?;
            ensure!(
                self.native_turns.get(&session).is_some_and(|t| t == turn),
                "native approval turn"
            );
            let root = self
                .current_native_root(&session)
                .context("native approval active root")?;
            let id = value.get("id").context("native approval ID")?.clone();
            ensure!(id.is_string() || id.is_i64(), "native approval ID type");
            let key = serde_json::to_string(&id)?;
            ensure!(
                key.len() <= 128
                    && self.callbacks.len() < 64
                    && !self.callbacks.contains_key(&key)
                    && !self.questions.values().any(|callback| callback.id == id),
                "native approval quota or duplicate"
            );
            let command = value["method"] == "item/commandExecution/requestApproval";
            ensure!(
                !command || p["kind"].as_str().is_none_or(|v| v == "command"),
                "native stdin approval unsupported"
            );
            ensure!(
                p["networkApprovalContext"].is_null() && p["grantRoot"].is_null(),
                "permission expansion requires a separate mapping"
            );
            let summary = if command {
                p["command"]
                    .as_str()
                    .context("native command presentation")?
            } else {
                "Apply the Agent's file changes in this project"
            };
            let mut details = vec![
                approval_requested_event::ActionDetail {
                    label: "Thread".into(),
                    value: thread.into(),
                },
                approval_requested_event::ActionDetail {
                    label: "Turn".into(),
                    value: turn.into(),
                },
                approval_requested_event::ActionDetail {
                    label: "Item".into(),
                    value: item.into(),
                },
            ];
            if command {
                details.push(approval_requested_event::ActionDetail {
                    label: "Command".into(),
                    value: summary.into(),
                });
                details.push(approval_requested_event::ActionDetail {
                    label: "Working directory".into(),
                    value: p["cwd"]
                        .as_str()
                        .context("native command directory")?
                        .into(),
                });
            }
            let mut relative_paths = vec![];
            if !command {
                let patch = self
                    .native_patches
                    .get(&(session.clone(), turn.into(), item.into()))
                    .context("native file approval lacks complete patch presentation")?;
                relative_paths = patch.relative_paths.clone();
                details.extend(patch.details.clone());
            }
            let mut event = ApprovalRequestedEvent {
                approval_id:format!("approval-{}",hex::encode(hash(b"IsleMind/desktop-link/approval-id/v1",key.as_bytes()))),
                upstream_request_id:key.clone(),request_revision:1,tool_name:if command {"commandExecution"} else {"fileChange"}.into(),action_summary:if command {"Execute the displayed command"} else {"Apply the displayed file changes"}.into(),action_details:details,relative_paths,
                requested_effects:vec![if command {"Execute only this command; no persistent policy amendment. Denial can cancel the active turn when the upstream offers only cancel."} else {"Apply only the complete displayed patch once; no persistent file or directory grant."}.into()],
                reason:p["reason"].as_str().unwrap_or("Agent command requires approval").into(),
                upstream_tool_call_id:item.into(),display_expires_at_unix_ms:std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64 + 120000,
                presentation_complete:true,kind:approval_requested_event::Kind::ApprovalKindToolPermission as i32,..Default::default()
            };
            ensure!(
                event.encoded_len() <= 24 * 1024 && event.action_summary.len() <= 1024,
                "native approval presentation bounds"
            );
            event.content_digest = hash(
                b"IsleMind/desktop-link/approval-content/v1",
                &event.encode_to_vec(),
            );
            let deny = if p["availableDecisions"]
                .as_array()
                .is_some_and(|v| !v.iter().any(|v| v == "decline"))
            {
                "cancel"
            } else {
                "decline"
            };
            self.native_approval_registry.register(&key, &root, item)?;
            self.callbacks.insert(
                key,
                ApprovalCallback {
                    id,
                    allow: "accept".into(),
                    deny: deny.into(),
                    event: event.clone(),
                    native: Some(NativeApproval {
                        root,
                        answer: None,
                        session: session.clone(),
                        thread: thread.into(),
                        turn: turn.into(),
                        item: item.into(),
                        resolved: false,
                        execution_observed: false,
                        execution_reported: false,
                        terminal_status: None,
                    }),
                },
            );
            output.push(self.event(&session, runtime_event::Event::ApprovalRequested(event)));
        } else if self.upstream.profile.driver == Driver::CodexStdio
            && matches!(
                value["method"].as_str(),
                Some(
                    "serverRequest/resolved"
                        | "item/started"
                        | "item/completed"
                        | "item/commandExecution/outputDelta"
                )
            )
        {
            let p = &value["params"];
            let active_approvals = self.active_native_approvals();
            if value["method"] == "serverRequest/resolved" {
                self.close_native_question(&value)?;
                let key = serde_json::to_string(&p["requestId"])?;
                if let Some(scope) = self.callbacks.get_mut(&key).and_then(|c| c.native.as_mut()) {
                    ensure!(
                        p["threadId"].as_str() == Some(scope.thread.as_str()),
                        "native approval resolution thread"
                    );
                    // Resolution before our answer was dispatched cannot attest
                    // that the Agent accepted that answer.
                    if active_approvals.contains(&key) {
                        scope.resolved = true;
                    }
                }
            } else {
                for (key, callback) in &mut self.callbacks {
                    if !active_approvals.contains(key) {
                        continue;
                    }
                    if let Some(scope) = callback.native.as_mut() {
                        let delta = value["method"] == "item/commandExecution/outputDelta";
                        if p["threadId"].as_str() == Some(scope.thread.as_str())
                            && p["turnId"].as_str() == Some(scope.turn.as_str())
                            && (if delta {
                                &p["itemId"]
                            } else {
                                &p["item"]["id"]
                            })
                            .as_str()
                                == Some(scope.item.as_str())
                            && self.native_turns.get(&scope.session) == Some(&scope.turn)
                            && self.upstream.sessions.get(&scope.session) == Some(&scope.thread)
                        {
                            if value["method"] == "item/completed"
                                && p["item"]["type"].as_str()
                                    == Some(callback.event.tool_name.as_str())
                            {
                                scope.terminal_status =
                                    p["item"]["status"].as_str().map(str::to_owned);
                            } else if callback.event.tool_name == "commandExecution"
                                && ((delta
                                    && p["delta"].as_str().is_some_and(|delta| !delta.is_empty()))
                                    || (value["method"] == "item/started"
                                        && p["item"]["type"] == "commandExecution"
                                        && p["item"]["status"] == "inProgress"))
                            {
                                scope.execution_observed = true;
                            }
                        }
                    }
                }
            }
            for (key, callback) in &mut self.callbacks {
                let Some(scope) = callback.native.as_mut() else {
                    continue;
                };
                let Some(command) = self.pending.get(&format!("approval:{key}")) else {
                    continue;
                };
                if active_approvals.contains(key)
                    && scope.resolved
                    && scope.execution_observed
                    && !scope.execution_reported
                    && scope.terminal_status.is_none()
                    && matches!(&command.operation, Some(adapter_command::Operation::ResolveApproval(approval)) if approval.decision == resolve_approval::Decision::AllowOnce as i32)
                {
                    // This releases only the application-evidence deadline. The
                    // original approval remains pending until matching item completion.
                    output.push(AdapterEnvelope {
                        body: Some(adapter_envelope::Body::Reply(AdapterReply {
                            session_id: command.session_id.clone(),
                            command_id: command.command_id.clone(),
                            dispatch_attempt_id: command.dispatch_attempt_id.clone(),
                            runtime_epoch: command.runtime_epoch.clone(),
                            outcome: adapter_reply::Outcome::AdapterOutcomeAccepted as i32,
                            upstream_operation_id: key.clone(),
                            upstream_session_id: scope.thread.clone(),
                            upstream_turn_id: Some(scope.turn.clone()),
                            ..Default::default()
                        })),
                    });
                    scope.execution_reported = true;
                }
            }
            let finished = self
                .callbacks
                .iter()
                .filter(|(key, c)| {
                    active_approvals.contains(*key)
                        && c.native
                            .as_ref()
                            .is_some_and(|s| s.resolved && s.terminal_status.is_some())
                        && self.pending.contains_key(&format!("approval:{key}"))
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            for key in finished {
                let command = self.pending.remove(&format!("approval:{key}")).unwrap();
                let callback = self.callbacks.remove(&key).unwrap();
                let scope = callback.native.context("native scope")?;
                self.native_patches.remove(&(
                    scope.session.clone(),
                    scope.turn.clone(),
                    scope.item.clone(),
                ));
                let Some(adapter_command::Operation::ResolveApproval(p)) = &command.operation
                else {
                    unreachable!()
                };
                let applied = if p.decision == resolve_approval::Decision::AllowOnce as i32 {
                    matches!(
                        scope.terminal_status.as_deref(),
                        Some("completed" | "failed")
                    )
                } else {
                    scope.terminal_status.as_deref() == Some("declined")
                };
                ensure!(
                    applied,
                    "native approval decision lacks attributable application evidence"
                );
                output.push(Self::reply(
                    &command,
                    adapter_reply::Evidence::ControlApplied(AdapterControlApplied {}),
                ));
                output.push(self.event(
                    &scope.session,
                    runtime_event::Event::ApprovalResolved(ApprovalResolvedEvent {
                        approval_id: callback.event.approval_id,
                        content_digest: callback.event.content_digest,
                        decision: p.decision,
                        state: approval_resolved_event::State::ApprovalResolvedStateAcceptedByAgent
                            as i32,
                    }),
                ));
            }
            self.attach_refs(&mut output, None);
        } else if value["method"] == "session/request_permission"
            && self.upstream.profile.driver == Driver::AcpV1
        {
            let p = &value["params"];
            let session = self
                .upstream
                .sessions
                .iter()
                .find(|(_, v)| Some(v.as_str()) == p["sessionId"].as_str())
                .map(|(s, _)| s.clone())
                .context("permission session")?;
            let id = value.get("id").context("permission request id")?.clone();
            ensure!(id.is_string() || id.is_i64(), "request ID type");
            let request = serde_json::to_string(&id)?;
            ensure!(
                request.len() <= 128 && self.callbacks.len() < 64,
                "permission quota"
            );
            let options = p["options"].as_array().context("permission choices")?;
            let allow = options
                .iter()
                .find(|v| v["kind"] == "allow_once")
                .and_then(|v| v["optionId"].as_str())
                .context("allow once unavailable")?
                .to_owned();
            let deny = options
                .iter()
                .find(|v| v["kind"] == "reject_once")
                .and_then(|v| v["optionId"].as_str())
                .context("deny unavailable")?
                .to_owned();
            let tool = &p["toolCall"];
            let mut event = ApprovalRequestedEvent {
                approval_id: format!(
                    "approval-{}",
                    hex::encode(hash(
                        b"IsleMind/desktop-link/approval-id/v1",
                        request.as_bytes()
                    ))
                ),
                upstream_request_id: request.clone(),
                request_revision: 1,
                tool_name: tool["kind"].as_str().unwrap_or("unknown").into(),
                action_summary: tool["title"].as_str().context("permission title")?.into(),
                upstream_tool_call_id: tool["toolCallId"].as_str().context("tool call ID")?.into(),
                display_expires_at_unix_ms: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_millis() as u64
                    + 120000,
                kind: approval_requested_event::Kind::ApprovalKindToolPermission as i32,
                ..Default::default()
            };
            // A Profile must provide a complete structured presentation; arbitrary rawInput is never
            // serialized as a command proxy. Unmapped permission requests remain computer-only.
            if self.upstream.profile.test_only
                && tool["rawInput"]["fixturePresentation"].is_object()
            {
                let presentation = &tool["rawInput"]["fixturePresentation"];
                event.reason = presentation["reason"].as_str().context("reason")?.into();
                event.requested_effects = presentation["effects"]
                    .as_array()
                    .context("effects")?
                    .iter()
                    .map(|v| v.as_str().context("effect").map(str::to_owned))
                    .collect::<Result<_>>()?;
                event.presentation_complete = true;
            }
            ensure!(
                event.encoded_len() <= 24 * 1024 && event.action_summary.len() <= 1024,
                "permission bounds"
            );
            event.content_digest = hash(
                b"IsleMind/desktop-link/approval-content/v1",
                &event.encode_to_vec(),
            );
            self.callbacks.insert(
                request,
                ApprovalCallback {
                    id,
                    allow,
                    deny,
                    event: event.clone(),
                    native: None,
                },
            );
            output.extend(self.prompt_observation(&session, &value)?);
            output.push(self.event(&session, runtime_event::Event::ApprovalRequested(event)));
        } else if value["method"] == "item/tool/requestUserInput"
            && self.upstream.profile.supports_questions
            && (self.upstream.profile.driver != Driver::CodexStdio
                || self.upstream.profile.test_only
                || self.upstream.profile.experimental_questions())
        {
            output.extend(self.question_requested(&value)?);
        } else if value["method"] == "fixture/questionApplied"
            && self.upstream.profile.test_only
            && self.upstream.profile.driver == Driver::AcpV1
        {
            let key = value["params"]["questionId"]
                .as_str()
                .context("question evidence")?;
            if let Some(c) = self.pending.remove(&format!("question:{key}")) {
                output.push(Self::reply(
                    &c,
                    adapter_reply::Evidence::ControlApplied(AdapterControlApplied {}),
                ));
                self.questions.remove(key);
            }
        } else if let Some(id) = value.get("id") {
            // No arbitrary filesystem/terminal callbacks: this client never advertises those capabilities.
            self.upstream.write(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported client callback"}})).await?;
        }
        Ok(output)
    }
    fn attach_refs(&self, output: &mut [AdapterEnvelope], operation: Option<&str>) {
        for envelope in output {
            if let Some(adapter_envelope::Body::Reply(reply)) = envelope.body.as_mut() {
                if reply.upstream_session_id.is_empty() {
                    reply.upstream_session_id = self
                        .upstream
                        .sessions
                        .get(&reply.session_id)
                        .cloned()
                        .unwrap_or_default();
                }
                if reply.upstream_turn_id.is_none() {
                    reply.upstream_turn_id = self.native_turns.get(&reply.session_id).cloned();
                }
                if let Some(id) = operation {
                    reply.upstream_operation_id = id.into();
                }
            }
        }
    }
}

#[cfg(all(test, feature = "test-fixtures"))]
#[path = "host_model_rerouted_tests.rs"]
mod model_rerouted_tests;

#[cfg(all(test, feature = "test-fixtures"))]
#[path = "host_native_children_tests.rs"]
mod native_children_tests;

#[cfg(all(test, feature = "test-fixtures"))]
#[path = "host_stop_tests.rs"]
mod stop_tests;
fn text_chunks(mut text: &str) -> Vec<(usize, &str)> {
    let mut parts = vec![];
    let mut offset = 0;
    while !text.is_empty() {
        let mut end = text.len().min(16 * 1024);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        parts.push((offset, &text[..end]));
        offset += end;
        text = &text[end..];
    }
    parts
}

#[cfg(all(test, feature = "test-fixtures"))]
mod native_approval_tests {
    use super::*;
    use crate::profile::AgentIntegrationProfile;

    async fn host() -> Host {
        let target = std::path::PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap());
        let fixture = std::env::var_os("DESKTOP_LINK_FIXTURE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| {
                target.join(if cfg!(windows) {
                    "debug/desktop-link-fixture-agent.exe"
                } else {
                    "debug/desktop-link-fixture-agent"
                })
            });
        let profile = AgentIntegrationProfile {
            id: "test".into(),
            product: "Offline approval validation".into(),
            runtime_version: "fixture-1".into(),
            driver: Driver::CodexStdio,
            executable_sha256: hex::encode(Sha256::digest(std::fs::read(&fixture).unwrap())),
            executable: fixture,
            arguments: vec![],
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: None,
            supports_questions: false,
            test_only: true,
            codex_protocol: None,
        };
        let mut upstream = Upstream::spawn(profile).await.unwrap();
        upstream.sessions.insert("s".into(), "thread".into());
        let mut host = Host::new(upstream);
        host.epochs.insert("s".into(), "epoch".into());
        host.native_turns.insert("s".into(), "turn".into());
        host.turns.insert("s".into(), "internal-turn".into());
        host.pending.insert(
            "turn:s".into(),
            AdapterCommand {
                session_id: "s".into(),
                command_id: "root-send".into(),
                dispatch_attempt_id: "root-attempt".into(),
                runtime_epoch: "epoch".into(),
                assigned_turn_id: Some("internal-turn".into()),
                operation: Some(adapter_command::Operation::SendMessage(
                    SendMessage::default(),
                )),
                ..Default::default()
            },
        );
        host
    }
    fn request(thread: &str, turn: &str) -> Value {
        json!({"id":7,"method":"item/commandExecution/requestApproval","params":{"threadId":thread,"turnId":turn,"itemId":"item","command":"python -m unittest -v","cwd":"/isolated/project"}})
    }

    #[tokio::test]
    async fn acp_approval_receipts_follow_the_pending_command_session_and_epoch() {
        let mut rig = super::question_tests::Rig::new(Driver::AcpV1).await;
        let host = &mut rig.host;
        host.upstream
            .sessions
            .insert("other".into(), "other-thread".into());
        host.epochs.insert("other".into(), "other-epoch".into());
        let permission = |id: i32, upstream: &str| {
            json!({"id":id,"method":"session/request_permission","params":{
                "sessionId":upstream,"toolCall":{"toolCallId":"session-local-tool","title":"Synthetic read"},
                "options":[{"optionId":"allow","kind":"allow_once"},{"optionId":"deny","kind":"reject_once"}]
            }})
        };
        let update = |upstream: &str| {
            json!({"method":"session/update","params":{"sessionId":upstream,"update":{
                "sessionUpdate":"tool_call_update","toolCallId":"session-local-tool","status":"completed"
            }}})
        };
        host.upstream_message(permission(7, "thread"))
            .await
            .unwrap();
        let first = host.callbacks["7"].event.clone();
        assert!(host.command(answer(&first, 2)).await.unwrap().is_empty());
        assert!(host
            .upstream_message(update("other-thread"))
            .await
            .unwrap()
            .is_empty());

        host.upstream_message(permission(8, "other-thread"))
            .await
            .unwrap();
        let second = host.callbacks["8"].event.clone();
        let mut response = answer(&second, 2);
        let Some(adapter_envelope::Body::Command(command)) = response.body.as_mut() else {
            unreachable!()
        };
        command.session_id = "other".into();
        command.runtime_epoch = "other-epoch".into();
        assert!(host.command(response).await.unwrap().is_empty());
        let received = host.upstream_message(update("other-thread")).await.unwrap();
        assert!(matches!(received.as_slice(), [
            AdapterEnvelope { body: Some(adapter_envelope::Body::Reply(reply)) },
            AdapterEnvelope { body: Some(adapter_envelope::Body::RuntimeOutput(output)) },
        ] if reply.session_id == "other" && output.session_id == "other"
            && output.runtime_epoch == "other-epoch"
            && matches!(reply.evidence, Some(adapter_reply::Evidence::ControlApplied(_)))
            && matches!(output.event.as_ref().and_then(|event| event.event.as_ref()),
                Some(runtime_event::Event::ApprovalResolved(resolved))
                    if resolved.approval_id == second.approval_id)));
        assert!(host.pending.contains_key("approval:7"));
        host.epochs.insert("s".into(), "next-epoch".into());
        assert!(host
            .upstream_message(update("thread"))
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn native_approval_requires_scope_and_resolved_plus_matching_item_evidence() {
        let mut host = host().await;
        assert!(host
            .upstream_message(request("wrong", "turn"))
            .await
            .is_err());
        assert!(host
            .upstream_message(request("thread", "wrong"))
            .await
            .is_err());
        assert_eq!(
            host.upstream_message(request("thread", "turn"))
                .await
                .unwrap()
                .len(),
            1
        );
        let event = host.callbacks.get("7").unwrap().event.clone();
        assert!(host
            .upstream_message(request("thread", "turn"))
            .await
            .is_err());
        let command = AdapterCommand {
            session_id: "s".into(),
            command_id: "approval-command".into(),
            dispatch_attempt_id: "attempt".into(),
            runtime_epoch: "epoch".into(),
            operation: Some(adapter_command::Operation::ResolveApproval(
                ResolveApproval {
                    approval_id: event.approval_id.clone(),
                    upstream_request_id: event.upstream_request_id.clone(),
                    request_revision: event.request_revision,
                    content_digest: event.content_digest.clone(),
                    decision: 1,
                },
            )),
            ..Default::default()
        };
        assert!(
            host.command(AdapterEnvelope {
                body: Some(adapter_envelope::Body::Command(command))
            })
            .await
            .unwrap()
            .is_empty(),
            "a pipe write is not application evidence"
        );
        assert!(host.upstream_message(json!({"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":7}})).await.unwrap().is_empty());
        assert!(host.upstream_message(json!({"method":"item/completed","params":{"threadId":"thread","turnId":"wrong","item":{"id":"item","type":"commandExecution","status":"completed"}}})).await.unwrap().is_empty());
        let applied=host.upstream_message(json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"id":"item","type":"commandExecution","status":"completed"}}})).await.unwrap();
        assert_eq!(applied.len(), 2);
        assert!(!host.callbacks.contains_key("7"));
    }
    #[tokio::test]
    async fn native_incomplete_or_expanded_permission_presentations_are_not_remote_approvals() {
        let mut host = host().await;
        let mut request = request("thread", "turn");
        request["params"]["networkApprovalContext"] = json!({"host":"example.invalid"});
        assert!(host.upstream_message(request).await.is_err());
        assert!(host.upstream_message(json!({"id":9,"method":"item/fileChange/requestApproval","params":{"threadId":"thread","turnId":"turn","itemId":"item"}})).await.is_err());
        assert!(host.callbacks.is_empty());
    }

    #[tokio::test]
    async fn native_file_approval_binds_complete_scoped_patch_and_requires_application() {
        let mut host = host().await;
        let project = tempfile::tempdir().unwrap();
        host.upstream
            .working_directories
            .insert("s".into(), project.path().to_path_buf());
        let request = json!({"id":8,"method":"item/fileChange/requestApproval","params":{"threadId":"thread","turnId":"turn","itemId":"file","startedAtMs":1}});
        assert!(host.upstream_message(request.clone()).await.is_err());
        let patch = json!({"method":"item/fileChange/patchUpdated","params":{"threadId":"thread","turnId":"turn","itemId":"file","changes":[{"path":"intervals.py","kind":{"type":"update","move_path":null},"diff":"-a <= b\n+a < b\n"}]}});
        let mut wrong_turn = patch.clone();
        wrong_turn["params"]["turnId"] = json!("other");
        assert!(host.upstream_message(wrong_turn).await.is_err());
        assert!(host.upstream_message(json!({"method":"item/started","params":{"threadId":"thread","turnId":"turn","item":{"id":"file","type":"fileChange","changes":patch["params"]["changes"].clone(),"status":"inProgress"}}})).await.unwrap().is_empty());
        assert!(host
            .upstream_message(patch.clone())
            .await
            .unwrap()
            .is_empty());
        let events = host.upstream_message(request).await.unwrap();
        assert_eq!(events.len(), 1);
        let event = host.callbacks.get("8").unwrap().event.clone();
        assert_eq!(event.tool_name, "fileChange");
        assert_eq!(event.relative_paths, ["intervals.py"]);
        assert!(event
            .action_details
            .iter()
            .any(|d| d.value == "-a <= b\n+a < b\n"));
        let mut changed = patch;
        changed["params"]["changes"][0]["diff"] = json!("+different\n");
        assert!(host.upstream_message(changed).await.is_err());
        let command = AdapterCommand {
            session_id: "s".into(),
            command_id: "file-approval-command".into(),
            dispatch_attempt_id: "attempt".into(),
            runtime_epoch: "epoch".into(),
            operation: Some(adapter_command::Operation::ResolveApproval(
                ResolveApproval {
                    approval_id: event.approval_id,
                    upstream_request_id: event.upstream_request_id,
                    request_revision: event.request_revision,
                    content_digest: event.content_digest,
                    decision: 1,
                },
            )),
            ..Default::default()
        };
        assert!(host
            .command(AdapterEnvelope {
                body: Some(adapter_envelope::Body::Command(command))
            })
            .await
            .unwrap()
            .is_empty());
        assert!(host.upstream_message(json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"id":"file","type":"fileChange","status":"completed"}}})).await.unwrap().is_empty());
        let applied = host.upstream_message(json!({"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":8}})).await.unwrap();
        assert_eq!(applied.len(), 2);
        assert!(host.native_patches.is_empty());
    }

    fn answer(event: &ApprovalRequestedEvent, decision: i32) -> AdapterEnvelope {
        AdapterEnvelope {
            body: Some(adapter_envelope::Body::Command(AdapterCommand {
                session_id: "s".into(),
                command_id: "approval-command".into(),
                dispatch_attempt_id: "attempt".into(),
                runtime_epoch: "epoch".into(),
                operation: Some(adapter_command::Operation::ResolveApproval(
                    ResolveApproval {
                        approval_id: event.approval_id.clone(),
                        upstream_request_id: event.upstream_request_id.clone(),
                        request_revision: event.request_revision,
                        content_digest: event.content_digest.clone(),
                        decision,
                    },
                )),
                ..Default::default()
            })),
        }
    }
    fn output() -> Value {
        json!({"method":"item/commandExecution/outputDelta","params":{"threadId":"thread","turnId":"turn","itemId":"item","delta":"command has entered execution\n"}})
    }
    fn resolved() -> Value {
        json!({"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":7}})
    }
    #[tokio::test]
    async fn expired_native_approval_is_not_written_upstream() {
        let mut host = host().await;
        host.upstream_message(request("thread", "turn"))
            .await
            .unwrap();
        let callback = host.callbacks.get_mut("7").unwrap();
        callback.event.display_expires_at_unix_ms = 1;
        let event = callback.event.clone();

        for decision in [1, 2] {
            let output = host.command(answer(&event, decision)).await.unwrap();
            assert!(matches!(
                output.as_slice(),
                [AdapterEnvelope { body: Some(adapter_envelope::Body::Reply(reply)) }]
                    if reply.outcome == adapter_reply::Outcome::AdapterOutcomeRejectedNotDispatched as i32
                        && reply.bounded_error_code == "APPROVAL_EXPIRED"
            ));
        }
        assert!(!host.pending.contains_key("approval:7"));
        assert!(host.callbacks["7"]
            .native
            .as_ref()
            .unwrap()
            .answer
            .is_none());
    }
    #[tokio::test]
    async fn native_execution_acceptance_requires_resolved_request_and_matching_post_answer_item() {
        let mut host = host().await;
        host.upstream_message(request("thread", "turn"))
            .await
            .unwrap();
        let event = host.callbacks.get("7").unwrap().event.clone();
        assert!(host.command(answer(&event, 1)).await.unwrap().is_empty());
        assert!(host.upstream_message(resolved()).await.unwrap().is_empty());
        for field in ["threadId", "turnId", "itemId"] {
            let mut wrong = output();
            wrong["params"][field] = json!("other");
            assert!(host.upstream_message(wrong).await.unwrap().is_empty());
        }
        let mut empty = output();
        empty["params"]["delta"] = json!("");
        assert!(host.upstream_message(empty).await.unwrap().is_empty());
        assert!(host.upstream_message(json!({"method":"item/started","params":{"threadId":"thread","turnId":"turn","item":{"id":"item","type":"agentMessage","status":"inProgress"}}})).await.unwrap().is_empty());
        assert!(host.upstream_message(json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"id":"item","type":"fileChange","status":"completed"}}})).await.unwrap().is_empty());
        let accepted = host.upstream_message(output()).await.unwrap();
        let [AdapterEnvelope {
            body: Some(adapter_envelope::Body::Reply(ack)),
        }] = accepted.as_slice()
        else {
            panic!("expected exactly one execution acceptance");
        };
        assert_eq!(
            ack.outcome,
            adapter_reply::Outcome::AdapterOutcomeAccepted as i32
        );
        assert_eq!(ack.upstream_operation_id, event.upstream_request_id);
        assert_eq!(ack.upstream_session_id, "thread");
        assert_eq!(ack.upstream_turn_id.as_deref(), Some("turn"));
        assert!(ack.evidence.is_none());
        assert!(host.pending.contains_key("approval:7"));
        assert!(host.callbacks.contains_key("7"));
        assert!(
            host.upstream_message(output()).await.unwrap().is_empty(),
            "acceptance is emitted once"
        );
        let completed = host.upstream_message(json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"id":"item","type":"commandExecution","status":"failed"}}})).await.unwrap();
        assert_eq!(
            completed.len(),
            2,
            "a failed command can still prove the approval was applied"
        );
        assert!(!host.pending.contains_key("approval:7"));
        assert!(!host.callbacks.contains_key("7"));
    }
    #[tokio::test]
    async fn native_pre_answer_updates_and_missing_resolution_never_accept_the_answer() {
        let mut host = host().await;
        host.upstream_message(request("thread", "turn"))
            .await
            .unwrap();
        assert!(host.upstream_message(output()).await.unwrap().is_empty());
        assert!(host.upstream_message(resolved()).await.unwrap().is_empty());
        let event = host.callbacks.get("7").unwrap().event.clone();
        assert!(host.command(answer(&event, 1)).await.unwrap().is_empty());
        assert!(host.upstream_message(output()).await.unwrap().is_empty());
        let mut wrong_request = resolved();
        wrong_request["params"]["requestId"] = json!(8);
        assert!(host
            .upstream_message(wrong_request)
            .await
            .unwrap()
            .is_empty());
        let mut wrong_thread = resolved();
        wrong_thread["params"]["threadId"] = json!("other");
        assert!(host.upstream_message(wrong_thread).await.is_err());
        let accepted = host.upstream_message(resolved()).await.unwrap();
        assert!(
            matches!(accepted.as_slice(), [AdapterEnvelope { body: Some(adapter_envelope::Body::Reply(ack)) }] if ack.outcome == adapter_reply::Outcome::AdapterOutcomeAccepted as i32)
        );
    }
    #[tokio::test]
    async fn native_denial_never_uses_execution_as_approval_acceptance() {
        let mut host = host().await;
        host.upstream_message(request("thread", "turn"))
            .await
            .unwrap();
        let event = host.callbacks.get("7").unwrap().event.clone();
        assert!(host.command(answer(&event, 2)).await.unwrap().is_empty());
        assert!(host.upstream_message(resolved()).await.unwrap().is_empty());
        assert!(host.upstream_message(output()).await.unwrap().is_empty());
        let completed = host.upstream_message(json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"id":"item","type":"commandExecution","status":"declined"}}})).await.unwrap();
        assert_eq!(completed.len(), 2);
    }
}
#[cfg(all(test, feature = "test-fixtures"))]
mod question_tests {
    use super::*;
    use crate::profile::AgentIntegrationProfile;

    pub(super) struct Rig {
        pub(super) host: Host,
        trace: tempfile::TempDir,
    }

    impl Rig {
        pub(super) async fn new(driver: Driver) -> Self {
            let fixture = std::env::var_os("DESKTOP_LINK_FIXTURE")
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
            let profile = AgentIntegrationProfile {
                id: "question-fixture".into(),
                product: "Isolated question contract test".into(),
                runtime_version: "fixture-1".into(),
                driver,
                executable_sha256: hex::encode(Sha256::digest(std::fs::read(&fixture).unwrap())),
                executable: fixture,
                arguments: vec![],
                allowed_environment: vec![],
                model_selector: "model".into(),
                reasoning_selector: None,
                supports_questions: true,
                test_only: true,
                codex_protocol: None,
            };
            let trace = tempfile::tempdir().unwrap();
            let mut upstream = Upstream::spawn_traced(profile, &trace.path().join("rpc.jsonl"))
                .await
                .unwrap();
            upstream.sessions.insert("s".into(), "thread".into());
            let mut host = Host::new(upstream);
            host.epochs.insert("s".into(), "epoch".into());
            host.turns.insert("s".into(), "internal-turn".into());
            host.native_turns.insert("s".into(), "turn".into());
            host.pending.insert(
                "turn:s".into(),
                AdapterCommand {
                    session_id: "s".into(),
                    command_id: "root-send".into(),
                    dispatch_attempt_id: "root-attempt".into(),
                    runtime_epoch: "epoch".into(),
                    assigned_turn_id: Some("internal-turn".into()),
                    operation: Some(adapter_command::Operation::SendMessage(
                        SendMessage::default(),
                    )),
                    ..Default::default()
                },
            );
            Self { host, trace }
        }

        pub(super) fn outbound(&self) -> Vec<Value> {
            std::fs::read_to_string(self.trace.path().join("rpc.jsonl"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|row| row["direction"] == "to_upstream")
                .map(|row| row["message"].clone())
                .collect()
        }

        pub(super) async fn request(&mut self) -> QuestionRequestedEvent {
            let output = self.host.upstream_message(request()).await.unwrap();
            output
                .into_iter()
                .find_map(|envelope| match envelope.body {
                    Some(adapter_envelope::Body::RuntimeOutput(output)) => {
                        match output.event?.event? {
                            runtime_event::Event::QuestionRequested(event) => Some(event),
                            _ => None,
                        }
                    }
                    _ => None,
                })
                .expect("typed question event")
        }
    }

    pub(super) fn request() -> Value {
        json!({"id":71,"method":"item/tool/requestUserInput","params":{
        "threadId":"thread","turnId":"turn","itemId":"question-item","isBlocking":true,
        "questions":[
            {"id":"choice","header":"Choice","question":"Choose one","options":[
                {"label":"A","description":"First option"},
                {"label":"B","description":"Second option"}]},
            {"id":"text","header":"Detail","question":"Provide detail","options":null}
        ]}})
    }

    pub(super) fn answer(event: &QuestionRequestedEvent) -> AdapterCommand {
        AdapterCommand {
            session_id: "s".into(),
            command_id: "question-answer".into(),
            dispatch_attempt_id: "answer-attempt".into(),
            runtime_epoch: "epoch".into(),
            operation: Some(adapter_command::Operation::AnswerQuestion(AnswerQuestion {
                question_id: event.question_id.clone(),
                schema_revision: event.schema_revision,
                answers: vec![
                    FieldAnswer {
                        field_id: "choice".into(),
                        value: Some(AnswerValue {
                            value: Some(answer_value::Value::OptionId("A".into())),
                        }),
                    },
                    FieldAnswer {
                        field_id: "text".into(),
                        value: Some(AnswerValue {
                            value: Some(answer_value::Value::Text("detail".into())),
                        }),
                    },
                ],
            })),
            ..Default::default()
        }
    }

    pub(super) async fn dispatch(
        host: &mut Host,
        command: AdapterCommand,
    ) -> Result<Vec<AdapterEnvelope>> {
        host.command(AdapterEnvelope {
            body: Some(adapter_envelope::Body::Command(command)),
        })
        .await
    }

    pub(super) fn resolved(id: Value, thread: &str) -> Value {
        json!({"method":"serverRequest/resolved","params":{"requestId":id,"threadId":thread}})
    }

    #[tokio::test]
    async fn native_answer_maps_exact_values_and_close_never_claims_applied() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let event = rig.request().await;
        let before = rig.outbound().len();
        let command = answer(&event);
        assert!(dispatch(&mut rig.host, command.clone())
            .await
            .unwrap()
            .is_empty());
        let outbound = rig.outbound();
        assert_eq!(outbound.len(), before + 1);
        assert_eq!(
            outbound.last().unwrap(),
            &json!({"id":71,"result":{"answers":{
            "choice":{"answers":["A"]},"text":{"answers":["detail"]}}}})
        );
        let callback = &rig.host.questions[&event.question_id];
        assert_eq!(callback.native.as_ref().unwrap().item, "question-item");
        assert_eq!(callback.answer.as_ref(), Some(&command));
        for notification in [
            resolved(json!("71"), "thread"),
            resolved(json!(72), "thread"),
        ] {
            assert!(rig
                .host
                .upstream_message(notification)
                .await
                .unwrap()
                .is_empty());
        }
        assert!(
            !rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .closed
        );
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "wrong"))
            .await
            .is_err());
        assert!(
            !rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .closed
        );
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        assert!(
            rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .closed
        );
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            rig.host
                .pending
                .get(&format!("question:{}", event.question_id)),
            Some(&command)
        );
        // Test-only ACP evidence cannot attest a native answer, either.
        assert!(rig
            .host
            .upstream_message(json!({"method":"fixture/questionApplied",
            "params":{"questionId":event.question_id}}))
            .await
            .unwrap()
            .is_empty());
        assert!(dispatch(&mut rig.host, command).await.is_err());
        assert_eq!(rig.outbound(), outbound);
    }

    #[tokio::test]
    async fn invalid_answers_never_write_or_consume_the_callback() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let event = rig.request().await;
        let baseline = rig.outbound();
        for case in 0..10 {
            let mut command = answer(&event);
            let Some(adapter_command::Operation::AnswerQuestion(payload)) =
                command.operation.as_mut()
            else {
                unreachable!()
            };
            match case {
                0 => payload.schema_revision += 1,
                1 => payload.answers.clear(),
                2 => {
                    payload.answers.pop();
                }
                3 => payload.answers[1] = payload.answers[0].clone(),
                4 => payload.answers[0].field_id = "unknown".into(),
                5 => payload.answers[0].value = None,
                6 => payload.answers[0].value.as_mut().unwrap().value = None,
                7 => {
                    payload.answers[0].value = Some(AnswerValue {
                        value: Some(answer_value::Value::Text("A".into())),
                    })
                }
                8 => {
                    payload.answers[0].value = Some(AnswerValue {
                        value: Some(answer_value::Value::OptionId("missing".into())),
                    })
                }
                9 => {
                    payload.answers[1].value = Some(AnswerValue {
                        // Byte bounds must apply to UTF-8, not character count.
                        value: Some(answer_value::Value::Text("字".repeat(2731))),
                    })
                }
                _ => unreachable!(),
            }
            assert!(
                dispatch(&mut rig.host, command).await.is_err(),
                "case {case}"
            );
            assert!(rig.host.questions[&event.question_id].answer.is_none());
            assert!(!rig
                .host
                .pending
                .contains_key(&format!("question:{}", event.question_id)));
            assert_eq!(rig.outbound(), baseline, "case {case}");
        }
        assert!(dispatch(&mut rig.host, answer(&event))
            .await
            .unwrap()
            .is_empty());
        assert!(dispatch(&mut rig.host, answer(&event)).await.is_err());
        assert_eq!(rig.outbound().len(), baseline.len() + 1);
    }

    #[tokio::test]
    async fn native_request_requires_pinned_fields_and_unambiguous_active_root() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let baseline = rig.outbound();
        let root = rig.host.pending["turn:s"].clone();
        for case in 0..15 {
            let mut value = request();
            match case {
                0 => value["params"]["threadId"] = json!("wrong"),
                1 => value["params"]["turnId"] = json!("wrong"),
                2 => {
                    value["params"].as_object_mut().unwrap().remove("itemId");
                }
                3 => {
                    value["params"]
                        .as_object_mut()
                        .unwrap()
                        .remove("isBlocking");
                }
                4 => value["params"]["isBlocking"] = json!(false),
                5 => value["id"] = Value::Null,
                6 => value["params"]["questions"][1]["id"] = json!("choice"),
                7 => value["params"]["questions"][0]["options"][1]["label"] = json!("A"),
                8 => value["params"]["questions"][0]["options"] = json!({}),
                9 => value["params"]["questions"][0]["isSecret"] = json!(true),
                10 => value["params"]["questions"][0]["isSecret"] = json!("false"),
                11 => {
                    value["params"]["questions"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("header");
                }
                12 => {
                    value["params"]["questions"][0]["options"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("description");
                }
                13 => {
                    rig.host.pending.remove("turn:s");
                }
                14 => {
                    rig.host
                        .upstream
                        .sessions
                        .insert("other".into(), "thread".into());
                }
                _ => unreachable!(),
            }
            let error = rig.host.upstream_message(value).await.unwrap_err();
            if case == 14 {
                assert_eq!(error.to_string(), "ambiguous native question session");
            }
            assert!(rig.host.questions.is_empty(), "case {case}");
            assert_eq!(rig.outbound(), baseline, "case {case}");
            if case == 13 {
                rig.host.pending.insert("turn:s".into(), root.clone());
            }
        }
    }

    #[tokio::test]
    async fn answer_requires_original_session_epoch_turn_and_root_attempt() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let event = rig.request().await;
        let baseline = rig.outbound();
        rig.host
            .upstream
            .sessions
            .insert("other".into(), "other-thread".into());
        rig.host.epochs.insert("other".into(), "epoch".into());
        let mut wrong_session = answer(&event);
        wrong_session.session_id = "other".into();
        assert!(dispatch(&mut rig.host, wrong_session).await.is_err());
        let mut wrong_epoch = answer(&event);
        wrong_epoch.runtime_epoch = "other-epoch".into();
        assert!(dispatch(&mut rig.host, wrong_epoch).await.is_err());
        rig.host
            .turns
            .insert("s".into(), "new-internal-turn".into());
        assert!(dispatch(&mut rig.host, answer(&event)).await.is_err());
        rig.host.turns.insert("s".into(), "internal-turn".into());
        rig.host
            .native_turns
            .insert("s".into(), "new-native-turn".into());
        assert!(dispatch(&mut rig.host, answer(&event)).await.is_err());
        rig.host.native_turns.insert("s".into(), "turn".into());
        rig.host
            .pending
            .get_mut("turn:s")
            .unwrap()
            .dispatch_attempt_id = "new-attempt".into();
        assert!(dispatch(&mut rig.host, answer(&event)).await.is_err());
        assert_eq!(rig.outbound(), baseline);
        assert!(rig.host.questions[&event.question_id].answer.is_none());
    }

    #[tokio::test]
    async fn close_before_answer_prevents_dispatch_and_stale_root_cannot_close() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let event = rig.request().await;
        let baseline = rig.outbound();
        let root = rig.host.pending.remove("turn:s").unwrap();
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        assert!(
            !rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .closed
        );
        assert!(dispatch(&mut rig.host, answer(&event)).await.is_err());
        rig.host.pending.insert("turn:s".into(), root);
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        assert!(
            rig.host.questions[&event.question_id]
                .native
                .as_ref()
                .unwrap()
                .closed
        );
        assert!(dispatch(&mut rig.host, answer(&event)).await.is_err());
        assert_eq!(rig.outbound(), baseline);
    }

    #[tokio::test]
    async fn native_rpc_and_item_identities_cannot_overwrite_an_answer() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let event = rig.request().await;
        let command = answer(&event);
        dispatch(&mut rig.host, command.clone()).await.unwrap();
        let baseline = rig.outbound();
        assert!(rig.host.upstream_message(request()).await.is_err());
        let mut reused_item = request();
        reused_item["id"] = json!(72);
        assert!(rig.host.upstream_message(reused_item).await.is_err());
        let approval = json!({"id":71,"method":"item/commandExecution/requestApproval",
            "params":{"threadId":"thread","turnId":"turn","itemId":"approval-item",
            "command":"echo isolated","cwd":"/isolated"}});
        assert!(rig.host.upstream_message(approval.clone()).await.is_err());
        assert_eq!(
            rig.host.questions[&event.question_id].answer.as_ref(),
            Some(&command)
        );
        assert_eq!(rig.outbound(), baseline);
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        assert!(rig.host.upstream_message(request()).await.is_err());

        let mut rig = Rig::new(Driver::CodexStdio).await;
        rig.host.upstream_message(approval).await.unwrap();
        assert!(rig.host.upstream_message(request()).await.is_err());
        assert!(rig.host.questions.is_empty());
        assert!(rig.host.callbacks.contains_key("71"));
    }

    #[tokio::test]
    async fn completed_approval_rpc_identity_cannot_be_reused_by_a_question() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let approval = json!({"id":71,"method":"item/commandExecution/requestApproval",
            "params":{"threadId":"thread","turnId":"turn","itemId":"approval-item",
            "command":"echo isolated","cwd":"/isolated"}});
        rig.host.upstream_message(approval).await.unwrap();
        let event = rig.host.callbacks["71"].event.clone();
        let command = AdapterCommand {
            session_id: "s".into(),
            command_id: "approval-answer".into(),
            dispatch_attempt_id: "approval-attempt".into(),
            runtime_epoch: "epoch".into(),
            operation: Some(adapter_command::Operation::ResolveApproval(
                ResolveApproval {
                    approval_id: event.approval_id,
                    upstream_request_id: event.upstream_request_id,
                    request_revision: event.request_revision,
                    content_digest: event.content_digest,
                    decision: resolve_approval::Decision::AllowOnce as i32,
                },
            )),
            ..Default::default()
        };
        assert!(dispatch(&mut rig.host, command).await.unwrap().is_empty());
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        let completed = json!({"method":"item/completed","params":{
            "threadId":"thread","turnId":"turn","item":{
                "id":"approval-item","type":"commandExecution","status":"completed"}}});
        assert_eq!(rig.host.upstream_message(completed).await.unwrap().len(), 2);
        assert!(!rig.host.callbacks.contains_key("71"));
        assert!(rig.host.native_approval_registry.contains_request("71"));
        let baseline = rig.outbound();
        let error = rig.host.upstream_message(request()).await.unwrap_err();
        assert_eq!(error.to_string(), "native question RPC identity reused");
        assert!(rig.host.questions.is_empty());
        assert!(rig
            .host
            .upstream_message(resolved(json!(71), "thread"))
            .await
            .unwrap()
            .is_empty());
        assert_eq!(rig.outbound(), baseline);
    }

    #[tokio::test]
    async fn disabled_native_profiles_only_reject_callbacks() {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let baseline = rig.outbound().len();
        rig.host.upstream.profile.supports_questions = false;
        assert!(rig
            .host
            .upstream_message(request())
            .await
            .unwrap()
            .is_empty());
        // Simulate the production gate on this already-spawned fixture; no real
        // executable or signed production profile is opened or modified.
        rig.host.upstream.profile.test_only = false;
        assert!(rig
            .host
            .upstream_message(request())
            .await
            .unwrap()
            .is_empty());
        rig.host.upstream.profile.supports_questions = true;
        assert!(rig
            .host
            .upstream_message(request())
            .await
            .unwrap()
            .is_empty());
        let outbound = rig.outbound();
        assert_eq!(outbound.len(), baseline + 3);
        for response in &outbound[baseline..] {
            assert_eq!(response["id"], 71);
            assert_eq!(response["error"]["code"], -32601);
            assert!(response.get("result").is_none());
        }
        assert!(rig.host.questions.is_empty());
        let forged = QuestionRequestedEvent {
            question_id: "forged".into(),
            ..Default::default()
        };
        assert!(dispatch(&mut rig.host, answer(&forged)).await.is_err());
        assert_eq!(rig.outbound(), outbound);
    }

    #[tokio::test]
    async fn legacy_acp_fixture_needs_no_native_fields_and_keeps_its_own_confirmation() {
        let mut rig = Rig::new(Driver::AcpV1).await;
        let output = rig
            .host
            .upstream_message(json!({"id":"fixture-question",
            "method":"item/tool/requestUserInput","params":{"threadId":"thread","questions":[
                {"id":"choice","question":"Choose an offline fixture","isOther":false,
                 "isSecret":false,"options":[{"label":"A"},{"label":"B"}]}]}}))
            .await
            .unwrap();
        assert!(output.iter().any(|envelope| matches!(&envelope.body,
            Some(adapter_envelope::Body::RuntimeOutput(output))
                if matches!(output.event.as_ref().and_then(|event| event.event.as_ref()),
                    Some(runtime_event::Event::QuestionRequested(_))))));
        let event = rig.host.questions.values().next().unwrap().event.clone();
        assert!(rig.host.questions[&event.question_id].native.is_none());
        let mut command = answer(&event);
        let Some(adapter_command::Operation::AnswerQuestion(payload)) = command.operation.as_mut()
        else {
            unreachable!()
        };
        payload.answers.pop();
        assert!(dispatch(&mut rig.host, command).await.unwrap().is_empty());
        let output = rig
            .host
            .upstream_message(json!({"method":"fixture/questionApplied",
            "params":{"questionId":event.question_id}}))
            .await
            .unwrap();
        assert!(matches!(output.as_slice(), [AdapterEnvelope {
            body: Some(adapter_envelope::Body::Reply(reply))
        }] if matches!(reply.evidence,
            Some(adapter_reply::Evidence::ControlApplied(_)))));
        assert!(rig.host.questions.is_empty());
    }
}
fn not_dispatched(c: &AdapterCommand, code: &str) -> AdapterEnvelope {
    AdapterEnvelope {
        body: Some(adapter_envelope::Body::Reply(AdapterReply {
            session_id: c.session_id.clone(),
            command_id: c.command_id.clone(),
            dispatch_attempt_id: c.dispatch_attempt_id.clone(),
            runtime_epoch: c.runtime_epoch.clone(),
            outcome: adapter_reply::Outcome::AdapterOutcomeRejectedNotDispatched as i32,
            bounded_error_code: code.into(),
            ..Default::default()
        })),
    }
}
pub async fn run_host(mut host: Host) -> Result<()> {
    let mut input = tokio::io::stdin();
    let mut output = tokio::io::stdout();
    let (tx, mut commands) = tokio::sync::mpsc::channel(32);
    let _reader = tokio::spawn(async move {
        while let Ok(command) = read_ipc(&mut input).await {
            if tx.send(command).await.is_err() {
                break;
            }
        }
    });
    write_ipc(
        &mut output,
        AdapterEnvelope {
            body: Some(adapter_envelope::Body::Hello(AdapterHello {
                protocol_major: 1,
                protocol_minor: 0,
                schema_fingerprint: schema_fingerprint(),
                adapter_version: "0.1.0".into(),
                runtime_version: host.upstream.profile.runtime_version.clone(),
                supports_multiple_sessions: true,
            })),
        },
    )
    .await?;
    let mut read_watchdog = tokio::time::interval(std::time::Duration::from_millis(250));
    loop {
        let replies = tokio::select! {
            command=commands.recv()=>host.command(command.context("Bridge IPC closed")?).await?,
            update=host.upstream.receive()=>host.upstream_message(update?).await?,
            _=read_watchdog.tick()=>host.expire_reconcile_reads(),
        };
        for reply in replies {
            write_ipc(&mut output, reply).await?;
        }
    }
}
