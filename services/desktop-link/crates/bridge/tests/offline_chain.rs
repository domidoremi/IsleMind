#![cfg(feature = "offline-tests")]
//! Real encrypted sockets, SQLCipher files, Adapter Host and a separate offline Agent process.
use desktop_link_adapter::profile::{AgentIntegrationProfile, Driver, SignedProfile};
use desktop_link_bridge::service::{Config, ProfileEntry, Project, Service};
use desktop_link_core::{
    authority::{Authority, Grant, Peer},
    client::Client,
    crypto::Identity,
    new_id,
    store::Store,
};
use desktop_link_protocol::*;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::Arc};
use tokio::{
    net::TcpListener,
    time::{timeout, Duration},
};
#[path = "../examples/codex_stop_conformance/evidence.rs"]
mod stop_evidence;

struct Rig {
    service: Arc<Service>,
    peer: Peer,
    client: Client,
    server: tokio::task::JoinHandle<anyhow::Result<()>>,
    identity: Arc<Identity>,
    phone: Identity,
    url: String,
    _dir: tempfile::TempDir,
}

#[tokio::test]
async fn runtime_burst_yields_to_bounded_transport_writer() {
    let mut rig = Rig::new(Driver::AcpV1).await;
    let session = rig.create().await;
    let epoch = rig.target(&session).runtime_epoch;
    // A hot broadcast receiver is immediately ready on every iteration. Even a
    // healthy socket must get scheduled before the 32-slot text queue fills.
    for seq in 1..=64 {
        rig.service
            .updates
            .send(BridgeMessage {
                message: Some(bridge_message::Message::RuntimeEvents(RuntimeEventBatch {
                    session_id: session.clone(),
                    runtime_epoch: epoch.clone(),
                    first_runtime_seq: seq,
                    last_runtime_seq: seq,
                    events: vec![RuntimeEvent {
                        runtime_seq: seq,
                        event: Some(runtime_event::Event::MessageDelta(MessageDeltaEvent {
                            item_id: "burst-item".into(),
                            byte_offset: seq - 1,
                            utf8_delta: vec![b'x'],
                        })),
                        ..Default::default()
                    }],
                    ..Default::default()
                })),
            })
            .unwrap();
    }
    let received = timeout(Duration::from_secs(5), async {
        let mut sequences = Vec::new();
        while sequences.len() < 64 {
            let message = rig.client.receive().await?;
            if let Some(bridge_message::Message::RuntimeEvents(batch)) = message.message {
                sequences.extend(batch.events.into_iter().map(|event| event.runtime_seq));
            }
        }
        anyhow::Ok(sequences)
    })
    .await
    .expect("healthy encrypted socket stalled")
    .expect("runtime burst disconnected a healthy consumer");
    assert_eq!(received, (1..=64).collect::<Vec<_>>());
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = self.service.shutdown.send(true);
        self.server.abort();
    }
}
impl Rig {
    // Capture the actual Core dispatch token before handing it to the existing
    // actor. Status/recovery still crosses the authenticated encrypted socket.
    // This test seam does not add a production dispatch or observation API.
    async fn matrix_dispatch(
        &mut self,
        body: remote_command::Body,
        lease: Option<ControlLeaseProof>,
    ) -> (
        RemoteCommand,
        Option<desktop_link_core::authority::Dispatch>,
    ) {
        use desktop_link_core::authority::Admission;
        let command = seal_command(RemoteCommand {
            command_id: new_id(),
            client_device_id: self.peer.device.clone(),
            pairing_epoch: self.peer.epoch.clone(),
            body: Some(body),
            ..Default::default()
        });
        let dispatch = {
            let mut authority = self.service.authority.lock().unwrap();
            let admitted = authority
                .admit(
                    &self.peer,
                    &SubmitRemoteCommand {
                        command: Some(command.clone()),
                        lease_proof: lease,
                        request_nonce: vec![31; 16],
                    },
                    desktop_link_core::unix_ms(),
                )
                .unwrap();
            let Admission::New(receipt) = admitted else {
                panic!("new matrix command")
            };
            if receipt.status >= 5 {
                None
            } else {
                Some(authority.dispatch(&self.peer, &command.command_id).unwrap())
            }
        };
        if let Some(dispatch) = dispatch.clone() {
            let actor = self.service.actors.lock().await[&dispatch.session].clone();
            let lane = if matches!(command.body, Some(remote_command::Body::InterruptTurn(_))) {
                &actor.stop
            } else {
                &actor.normal
            };
            lane.send(desktop_link_bridge::session::ActorCommand {
                peer: self.peer.clone(),
                dispatch,
            })
            .await
            .unwrap();
        }
        (command, dispatch)
    }
    async fn matrix_send(
        &mut self,
        session: &str,
        lease: ControlLeaseProof,
        text: &str,
    ) -> (RemoteCommand, desktop_link_core::authority::Dispatch) {
        let snapshot = self
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(session)
            .unwrap();
        let (command, dispatch) = self
            .matrix_dispatch(
                remote_command::Body::SendMessage(SendMessageCommand {
                    target: Some(self.target(session)),
                    payload: Some(SendMessage {
                        text: text.into(),
                        expected_model_revision: snapshot
                            .model_configuration
                            .unwrap()
                            .model_revision,
                        position: Some(match snapshot.active_turn_id {
                            Some(turn_id) => {
                                send_message::Position::AfterTurn(PreviousTurn { turn_id })
                            }
                            None => send_message::Position::FirstTurn(InitialTurn {}),
                        }),
                    }),
                }),
                Some(lease),
            )
            .await;
        (command, dispatch.unwrap())
    }
    fn matrix_stop_body(&self, session: &str, turn: &str) -> remote_command::Body {
        remote_command::Body::InterruptTurn(InterruptTurnCommand {
            target: Some(self.target(session)),
            payload: Some(InterruptTurn {
                turn_id: turn.into(),
            }),
        })
    }
    async fn matrix_running(&self, command: &RemoteCommand) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let receipt = self
                .service
                .authority
                .lock()
                .unwrap()
                .store
                .receipt(&self.peer.device, &self.peer.epoch, &command.command_id)
                .unwrap()
                .unwrap();
            if receipt.status == CommandStatus::Running as i32 {
                return;
            }
            assert!(
                receipt.status < 5,
                "fixture unexpectedly became terminal: {receipt:?}"
            );
            assert!(
                tokio::time::Instant::now() < deadline,
                "fixture did not start"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    async fn new(driver: Driver) -> Self {
        Self::with_arguments(driver, vec![]).await
    }
    async fn with_arguments(driver: Driver, arguments: Vec<String>) -> Self {
        Self::with_extra_projects(driver, arguments, 0).await
    }
    async fn with_extra_projects(
        driver: Driver,
        arguments: Vec<String>,
        extra_projects: usize,
    ) -> Self {
        Self::with_engineering_capture(driver, arguments, extra_projects, None).await
    }
    async fn with_engineering_capture(
        driver: Driver,
        arguments: Vec<String>,
        extra_projects: usize,
        engineering_output: Option<PathBuf>,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let target = PathBuf::from(
            std::env::var_os("CARGO_TARGET_DIR").expect("test command must set CARGO_TARGET_DIR"),
        );
        let suffix = if cfg!(windows) { ".exe" } else { "" };
        let adapter = target.join(format!("debug/desktop-link-adapter{suffix}"));
        let fixture = target.join(format!("debug/desktop-link-fixture-agent{suffix}"));
        assert!(
            adapter.is_file() && fixture.is_file(),
            "build offline fixture binaries first"
        );
        let signing = SigningKey::from_bytes(&[19; 32]);
        let profile = AgentIntegrationProfile {
            id: "offline-test".into(),
            product: "Independent offline fixture".into(),
            runtime_version: "fixture-1".into(),
            driver,
            executable: fixture.clone(),
            executable_sha256: hex::encode(Sha256::digest(std::fs::read(fixture).unwrap())),
            arguments,
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: Some("effort".into()),
            supports_questions: true,
            test_only: true,
            codex_protocol: None,
        };
        let signature = hex::encode(
            signing
                .sign(&serde_json::to_vec(&profile).unwrap())
                .to_bytes(),
        );
        let signed_path = dir.path().join("fixture.signed.json");
        std::fs::write(
            &signed_path,
            serde_json::to_vec(&SignedProfile { profile, signature }).unwrap(),
        )
        .unwrap();
        let identity = Arc::new(Identity::generate().unwrap());
        let phone = Identity::generate().unwrap();
        let peer = Peer {
            device: new_id(),
            epoch: new_id(),
            public_key: phone.public.clone(),
        };
        let mut a = Authority::new(
            Store::open(&dir.path().join("state"), &[21; 32], &[22; 32]).unwrap(),
            "offline-desktop".into(),
            new_id(),
        )
        .unwrap();
        a.pair(
            &peer,
            &[Grant {
                environment: "offline-native".into(),
                project: "fixture-project".into(),
                profile: "offline-test".into(),
                scope_revision: 1,
                capability_revision: "fixture-cap-1".into(),
                permissions: (1..=7).collect(),
            }],
        )
        .unwrap();
        let config = Config {
            adapter_executable: adapter,
            trusted_profile_key: hex::encode(signing.verifying_key().to_bytes()),
            offline_test: true,
            conformance_test: false,
            projects: std::iter::once(Project {
                environment: "offline-native".into(),
                id: "fixture-project".into(),
                display_name: "Offline project".into(),
                directory: dir.path().to_path_buf(),
                scope_revision: 1,
            })
            .chain((0..extra_projects).map(|i| Project {
                environment: "offline-native".into(),
                id: format!("fixture-extra-{i:02}"),
                display_name: format!("Offline project {i}"),
                directory: dir.path().to_path_buf(),
                scope_revision: 1,
            }))
            .collect(),
            profiles: vec![ProfileEntry {
                id: "offline-test".into(),
                display_name: "Offline fixture (not a product)".into(),
                signed_profile: signed_path,
                runtime_version: "fixture-1".into(),
                capability_revision: "fixture-cap-1".into(),
            }],
        };
        let service = match engineering_output {
            None => Service::new(a, config),
            #[cfg(all(windows, feature = "conformance-trace"))]
            Some(output) => Service::new_with_acceptance_evidence(a, config, None, Some(output)),
            #[cfg(not(all(windows, feature = "conformance-trace")))]
            Some(_) => unreachable!("engineering capture requires Windows conformance-trace"),
        }
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(service.clone().serve(listener, identity.clone()));
        let url = format!("ws://{address}");
        let client = Client::connect(&url, &phone, &identity.public)
            .await
            .unwrap();
        Self {
            service,
            peer,
            client,
            server,
            identity,
            phone,
            url,
            _dir: dir,
        }
    }
    fn target(&self, id: &str) -> ExistingSessionTarget {
        let s = self
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(id)
            .unwrap();
        ExistingSessionTarget {
            device_id: "offline-desktop".into(),
            environment_id: s.environment_id,
            agent_instance_id: s.agent_instance_id.unwrap(),
            session_id: s.session_id,
            runtime_epoch: s.runtime_epoch.unwrap(),
            expected_session_revision: s.session_revision,
            project_id: s.project_id,
            scope_revision: s.scope_revision,
            capability_revision: s.capability_revision.unwrap(),
        }
    }
    async fn lease(&mut self, target: control_lease_target::Resource) -> ControlLeaseProof {
        Self::acquire_lease(&mut self.client, target).await
    }
    async fn acquire_lease(
        client: &mut Client,
        target: control_lease_target::Resource,
    ) -> ControlLeaseProof {
        let nonce = vec![7; 16];
        client
            .send(ClientRequest {
                request: Some(client_request::Request::AcquireLease(AcquireControlLease {
                    request_id: new_id(),
                    target: Some(ControlLeaseTarget {
                        resource: Some(target),
                    }),
                    request_nonce: nonce.clone(),
                })),
            })
            .await
            .unwrap();
        loop {
            let m = timeout(Duration::from_secs(15), client.receive())
                .await
                .unwrap()
                .unwrap();
            if let Some(bridge_message::Message::LeaseResponse(r)) = m.message {
                if r.request_nonce == nonce {
                    let Some(control_lease_response::Result::Granted(g)) = r.result else {
                        panic!("lease denied");
                    };
                    return ControlLeaseProof {
                        lease_id: g.lease_id,
                        lease_generation: g.lease_generation,
                    };
                }
            }
        }
    }
    async fn submit(
        &mut self,
        body: remote_command::Body,
        lease: Option<ControlLeaseProof>,
    ) -> RemoteCommand {
        Self::submit_on(&mut self.client, &self.peer, body, lease).await
    }
    async fn submit_on(
        client: &mut Client,
        peer: &Peer,
        body: remote_command::Body,
        lease: Option<ControlLeaseProof>,
    ) -> RemoteCommand {
        let command = seal_command(RemoteCommand {
            command_id: new_id(),
            client_device_id: peer.device.clone(),
            pairing_epoch: peer.epoch.clone(),
            body: Some(body),
            ..Default::default()
        });
        client
            .send(ClientRequest {
                request: Some(client_request::Request::SubmitCommand(
                    SubmitRemoteCommand {
                        command: Some(command.clone()),
                        lease_proof: lease,
                        request_nonce: vec![8; 16],
                    },
                )),
            })
            .await
            .unwrap();
        command
    }
    async fn terminal(&mut self, c: &RemoteCommand) -> CommandReceipt {
        match Self::wait_for_terminal(&mut self.client, &self.peer, c).await {
            Ok(r) => r,
            Err(err) => {
                let receipt = self.service.authority.lock().unwrap().store.receipt(
                    &self.peer.device,
                    &self.peer.epoch,
                    &c.command_id,
                );
                panic!("waiting for {:?}: {err}; receipt {receipt:?}", c.body);
            }
        }
    }
    async fn wait_for_terminal(
        client: &mut Client,
        peer: &Peer,
        c: &RemoteCommand,
    ) -> anyhow::Result<CommandReceipt> {
        // Bridge permits 25 seconds for create and 15 for other evidence.
        // The test deadline must outlive those production deadlines.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            client
                .send(ClientRequest {
                    request: Some(client_request::Request::CommandStatus(
                        CommandStatusRequest {
                            client_device_id: peer.device.clone(),
                            pairing_epoch: peer.epoch.clone(),
                            command_id: c.command_id.clone(),
                            command_digest: c.command_digest.clone(),
                            request_nonce: vec![9; 16],
                        },
                    )),
                })
                .await?;
            loop {
                let m = tokio::time::timeout_at(deadline, client.receive()).await??;
                match m.message {
                    Some(bridge_message::Message::CommandStatus(CommandStatusResponse {
                        result: Some(command_status_response::Result::Found(r)),
                        ..
                    })) if r.command_id == c.command_id => {
                        if r.status >= 5 {
                            return Ok(r);
                        }
                        break;
                    }
                    _ => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    async fn create(&mut self) -> String {
        let target = CreateSessionTarget {
            device_id: "offline-desktop".into(),
            environment_id: "offline-native".into(),
            project_id: "fixture-project".into(),
            agent_profile_id: "offline-test".into(),
            scope_revision: 1,
            capability_revision: "fixture-cap-1".into(),
        };
        let lease = self
            .lease(control_lease_target::Resource::CreateScope(target.clone()))
            .await;
        let c = self
            .submit(
                remote_command::Body::CreateSession(CreateSessionCommand {
                    target: Some(target),
                    payload: Some(CreateSession {}),
                }),
                Some(lease),
            )
            .await;
        let r = self.terminal(&c).await;
        assert_eq!(r.status, CommandStatus::Succeeded as i32);
        r.session_id.unwrap()
    }
    async fn send(&mut self, id: &str, lease: ControlLeaseProof, text: &str) -> RemoteCommand {
        let s = self
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(id)
            .unwrap();
        let payload = SendMessage {
            text: text.into(),
            expected_model_revision: s.model_configuration.unwrap().model_revision,
            position: Some(if let Some(turn_id) = s.active_turn_id {
                send_message::Position::AfterTurn(PreviousTurn { turn_id })
            } else {
                send_message::Position::FirstTurn(InitialTurn {})
            }),
        };
        self.submit(
            remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(self.target(id)),
                payload: Some(payload),
            }),
            Some(lease),
        )
        .await
    }
}

#[cfg(all(windows, feature = "conformance-trace"))]
#[tokio::test]
async fn bridge_cli_captures_only_opted_in_adapter_evidence() -> anyhow::Result<()> {
    use anyhow::{ensure, Context};
    use desktop_link_bridge::{keys::HostKeys, offline};
    use serde_json::{json, Value};
    use std::{fs, io, net::SocketAddr, process::Stdio};
    use tokio::{io::AsyncBufReadExt, process::Command};

    let binaries = PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").context("fixture target")?)
        .join("debug");
    for (capture_startup, capture_engineering) in [(true, true), (true, false), (false, false)] {
        let dir = tempfile::tempdir()?;
        let fixture_dir = dir.path().join("fixture");
        offline::initialize(&fixture_dir, &binaries)?;
        let config_path = fixture_dir.join("bridge.json");
        let mut config: Config = serde_json::from_slice(&fs::read(&config_path)?)?;
        // Give each case an image path no other fixture session can be using.
        let adapter = dir.path().join("desktop-link-adapter.exe");
        fs::copy(&config.adapter_executable, &adapter)?;
        config.adapter_executable = fs::canonicalize(adapter)?;
        fs::write(&config_path, serde_json::to_vec(&config)?)?;
        let project = &config.projects[0];
        let profile = &config.profiles[0];
        let state = dir.path().join("state");
        let output = dir.path().join("evidence");
        fs::create_dir(&output)?;
        let phone = Identity::generate()?;
        let peer = Peer {
            device: "offline-phone".into(),
            epoch: new_id(),
            public_key: phone.public.clone(),
        };
        let device = new_id();
        let bridge_key = {
            let keys = HostKeys::load_or_create(&state)?;
            let store = keys.open_store(&fs::canonicalize(&state)?)?;
            let epoch = new_id();
            store.set_metadata("bridge-device", device.as_bytes())?;
            store.set_metadata("bridge-identity-epoch", epoch.as_bytes())?;
            Authority::new(store, device.clone(), epoch)?.pair(
                &peer,
                &[Grant {
                    environment: project.environment.clone(),
                    project: project.id.clone(),
                    profile: profile.id.clone(),
                    scope_revision: project.scope_revision,
                    capability_revision: profile.capability_revision.clone(),
                    permissions: vec![
                        PairingPermission::Read as i32,
                        PairingPermission::Create as i32,
                        PairingPermission::Write as i32,
                    ],
                }],
            )?;
            keys.identity.public.clone()
        };
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_desktop-link-bridge"));
        cmd.arg("serve")
            .arg("--config")
            .arg(&config_path)
            .arg("--data")
            .arg(&state)
            .args(["--listen", "127.0.0.1:0", "--offline-test"])
            .current_dir(dir.path())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        if capture_startup {
            cmd.arg("--adapter-evidence-dir").arg(&output);
        }
        if capture_engineering {
            cmd.arg("--engineering-ipc-dir").arg(&output);
        }
        let mut child = cmd.spawn()?;
        let stdout = child.stdout.take().context("Bridge stdout")?;
        let check = timeout(Duration::from_secs(55), async {
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            let line = lines.next_line().await?.context("Bridge did not start")?;
            let endpoint: SocketAddr = line
                .strip_prefix("desktop-link listening on ")
                .and_then(|line| {
                    line.strip_suffix("; offline fixtures: true; real product compatibility: 0")
                })
                .context("expected offline Bridge listener")?
                .parse()?;
            ensure!(endpoint.ip().is_loopback() && endpoint.port() != 0);
            let mut client =
                Client::connect(&format!("ws://{endpoint}"), &phone, &bridge_key).await?;
            let target = CreateSessionTarget {
                device_id: device.clone(),
                environment_id: project.environment.clone(),
                project_id: project.id.clone(),
                agent_profile_id: profile.id.clone(),
                scope_revision: project.scope_revision,
                capability_revision: profile.capability_revision.clone(),
            };
            let lease = Rig::acquire_lease(
                &mut client,
                control_lease_target::Resource::CreateScope(target.clone()),
            )
            .await;
            let command = Rig::submit_on(
                &mut client,
                &peer,
                remote_command::Body::CreateSession(CreateSessionCommand {
                    target: Some(target),
                    payload: Some(CreateSession {}),
                }),
                Some(lease),
            )
            .await;
            let receipt = Rig::wait_for_terminal(&mut client, &peer, &command).await?;
            ensure!(
                receipt.command_id == command.command_id
                    && receipt.operation == RemoteOperation::CreateSession as i32
                    && receipt.status == CommandStatus::Succeeded as i32,
                "expected successful Bridge CLI create receipt"
            );
            let session = receipt.session_id.context("created session id")?;
            client
                .send(ClientRequest {
                    request: Some(client_request::Request::FetchSessionSnapshot(
                        FetchSessionSnapshot {
                            session_id: session.clone(),
                            request_nonce: vec![1; 16],
                        },
                    )),
                })
                .await?;
            let snapshot = loop {
                if let Some(bridge_message::Message::SessionSnapshot(snapshot)) =
                    client.receive().await?.message
                {
                    if snapshot.session_id == session
                        && snapshot.state == session_snapshot::State::Ready as i32
                    {
                        break snapshot;
                    }
                }
            };
            let epoch = snapshot
                .runtime_epoch
                .clone()
                .context("created runtime epoch")?;
            if capture_startup {
                let path = output.join(format!("adapter-startup-{epoch}.json"));
                let files = fs::read_dir(&output)?.collect::<io::Result<Vec<_>>>()?;
                ensure!(
                    files.len() == 1 && files[0].path() == path,
                    "expected exactly one startup receipt"
                );
                let evidence: Value = serde_json::from_slice(&fs::read(&path)?)?;
                let id = |field| {
                    evidence[field]
                        .as_str()
                        .filter(|s| {
                            s.len() == 32
                                && s.bytes()
                                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                        })
                        .with_context(|| format!("invalid startup receipt {field}"))
                };
                let pid = u32::try_from(evidence["adapterPid"].as_u64().context("Adapter PID")?)?;
                let image = live_process_image(pid)?;
                ensure!(
                    fs::canonicalize(&image)? == config.adapter_executable,
                    "unexpected running Adapter image"
                );
                let sha = hex::encode(Sha256::digest(fs::read(image)?));
                ensure!(
                    evidence
                        == json!({
                            "schema": "islemind.desktop-link.windows-adapter-startup-capture.v1",
                            "source": "process_bound_adapter_image",
                            "bridgeRunId": id("bridgeRunId")?,
                            "profileId": profile.id,
                            "sessionId": session,
                            "runtimeEpoch": epoch,
                            "createCommandId": command.command_id,
                            "dispatchAttemptId": id("dispatchAttemptId")?,
                            "adapterPid": pid,
                            "imageSha256": sha,
                        }),
                    "startup receipt must match the live image and create without extra fields"
                );
            } else {
                ensure!(
                    fs::read_dir(&output)?.next().is_none(),
                    "omission must not capture startup evidence"
                );
            }
            let target = ExistingSessionTarget {
                device_id: device,
                environment_id: snapshot.environment_id,
                agent_instance_id: snapshot.agent_instance_id.context("Agent instance")?,
                session_id: session.clone(),
                runtime_epoch: epoch.clone(),
                expected_session_revision: snapshot.session_revision,
                project_id: snapshot.project_id,
                scope_revision: snapshot.scope_revision,
                capability_revision: snapshot
                    .capability_revision
                    .context("capability revision")?,
            };
            let lease = Rig::acquire_lease(
                &mut client,
                control_lease_target::Resource::Session(SessionLeaseTarget {
                    target: Some(target.clone()),
                }),
            )
            .await;
            let prompt = "offline evidence test input";
            let sent = Rig::submit_on(
                &mut client,
                &peer,
                remote_command::Body::SendMessage(SendMessageCommand {
                    target: Some(target),
                    payload: Some(SendMessage {
                        text: prompt.into(),
                        position: Some(send_message::Position::FirstTurn(InitialTurn {})),
                        expected_model_revision: snapshot
                            .model_configuration
                            .context("model")?
                            .model_revision,
                    }),
                }),
                Some(lease),
            )
            .await;
            let receipt = Rig::wait_for_terminal(&mut client, &peer, &sent).await?;
            ensure!(
                receipt.command_id == sent.command_id
                    && receipt.session_id.as_deref() == Some(session.as_str())
                    && receipt.operation == RemoteOperation::SendMessage as i32
                    && receipt.status == CommandStatus::Succeeded as i32,
                "expected successful Bridge CLI send receipt before checking trace"
            );
            let trace_path = output.join(format!("adapter-engineering-{epoch}.jsonl"));
            if capture_engineering {
                // The polled receipt can arrive as soon as the durable commit completes.
                let trace = timeout(Duration::from_secs(5), async {
                    loop {
                        let trace = fs::read_to_string(&trace_path)?;
                        if trace.ends_with('\n') && trace.lines().count() >= 2 {
                            return Ok::<_, io::Error>(trace);
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .context("successful opt-in send did not record Adapter completion")??;
                check_private_trace_acl(&trace_path)?;
                let rows = trace
                    .lines()
                    .map(serde_json::from_str)
                    .collect::<serde_json::Result<Vec<Value>>>()?;
                ensure!(
                    rows.len() == 2,
                    "capture must contain only send and completed reply"
                );
                ensure!(rows[0]["seq"] == 1 && rows[0]["direction"] == "to_adapter");
                ensure!(rows[1]["seq"] == 2 && rows[1]["direction"] == "from_adapter");
                ensure!(rows[0].get("bridgeCommittedReceipt").is_none());
                ensure!(
                    rows[1]["bridgeCommittedReceipt"] == serde_json::to_value(&receipt)?,
                    "completion trace must match the terminal receipt returned to the client"
                );
                let dispatch = &rows[0]["envelope"]["body"]["command"];
                let reply = &rows[1]["envelope"]["body"]["reply"];
                ensure!(
                    dispatch["operation"]["sendMessage"]["text"] == prompt
                        && dispatch["commandId"] == receipt.command_id
                        && dispatch["sessionId"] == session
                        && dispatch["runtimeEpoch"] == epoch
                        && dispatch["dispatchAttemptId"]
                            .as_str()
                            .is_some_and(|id| id.len() == 32)
                        && [
                            "commandId",
                            "sessionId",
                            "runtimeEpoch",
                            "dispatchAttemptId"
                        ]
                        .iter()
                        .all(|key| dispatch[key] == reply[key])
                        && reply["outcome"] == adapter_reply::Outcome::UpstreamState as i32
                        && reply["evidence"]["turnState"]["state"]
                            == turn_state_event::State::Completed as i32
                        && reply["evidence"]["turnState"]["turnId"] == dispatch["assignedTurnId"]
                        && reply["evidence"]["turnState"]["turnId"]
                            .as_str()
                            .is_some_and(|id| id.len() == 32),
                    "trace does not match the successful dispatch and terminal"
                );
            } else {
                ensure!(
                    !trace_path.exists(),
                    "omission must not capture engineering IPC"
                );
                ensure!(fs::read_dir(&output)?.count() == usize::from(capture_startup));
            }
            client.close().await
        })
        .await;
        // Reap the Bridge before dropping its isolated files. Its Job Object
        // also stops the Adapter and offline fixture if a check fails.
        let stopped = child.kill().await;
        drop(child);
        // Windows can reap the Bridge before its Job Object releases the child images.
        let cleanup = timeout(Duration::from_secs(5), async {
            loop {
                match fs::remove_dir_all(dir.path()) {
                    Ok(()) => break Ok(()),
                    Err(err) if err.kind() == io::ErrorKind::NotFound => break Ok(()),
                    Err(err) if matches!(err.raw_os_error(), Some(5 | 32)) => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(err) => break Err(err),
                }
            }
        })
        .await;
        check??;
        stopped?;
        cleanup.context("isolated Bridge files remained locked after shutdown")??;
    }
    Ok(())
}

#[cfg(all(windows, feature = "conformance-trace"))]
fn check_private_trace_acl(path: &std::path::Path) -> anyhow::Result<()> {
    use anyhow::ensure;
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT},
            GetSecurityDescriptorControl, DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
        },
    };
    let path = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let (mut descriptor, mut dacl) = (null_mut(), null_mut());
    let status = unsafe {
        GetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    ensure!(status == 0, "read engineering IPC file ACL: {status}");
    let (mut control, mut revision) = (0, 0);
    let restricted = unsafe {
        !dacl.is_null()
            && (*dacl).AceCount == 1
            && GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) != 0
            && control & SE_DACL_PROTECTED != 0
    };
    unsafe { LocalFree(descriptor) };
    ensure!(
        restricted,
        "trace file must not inherit directory permissions"
    );
    Ok(())
}

#[cfg(all(windows, feature = "conformance-trace"))]
fn live_process_image(pid: u32) -> std::io::Result<PathBuf> {
    use std::{
        ffi::OsString,
        io,
        os::windows::{
            ffi::OsStringExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    let mut path = vec![0u16; 32_768];
    let mut len = path.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, path.as_mut_ptr(), &mut len)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(OsString::from_wide(&path[..len as usize]).into())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acp_and_native_create_switch_send_keep_session_and_history() {
    for driver in [Driver::AcpV1, Driver::CodexStdio] {
        let mut r = Rig::new(driver.clone()).await;
        let session = r.create().await;
        let t = r.target(&session);
        let lease = r
            .lease(control_lease_target::Resource::Session(
                SessionLeaseTarget { target: Some(t) },
            ))
            .await;
        let m = r
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(&session)
            .unwrap()
            .model_configuration
            .unwrap();
        let epoch = r.target(&session).runtime_epoch;
        let options = r
            .service
            .authority
            .lock()
            .unwrap()
            .model_options(
                &r.peer,
                &ReadModelOptions {
                    session_id: session.clone(),
                    runtime_epoch: epoch,
                    expected_model_revision: m.model_revision,
                    expected_model_catalog_revision: m.model_catalog_revision.clone(),
                    kind: ModelSettingKind::Model as i32,
                    page_size: 32,
                    request_nonce: vec![2; 16],
                    ..Default::default()
                },
            )
            .unwrap();
        let c = r
            .submit(
                remote_command::Body::SetModelOption(SetModelOptionCommand {
                    target: Some(r.target(&session)),
                    payload: Some(SetModelOption {
                        expected_model_revision: m.model_revision,
                        expected_model_catalog_revision: m.model_catalog_revision,
                        kind: ModelSettingKind::Model as i32,
                        option_id: options.options[1].option_id.clone(),
                    }),
                }),
                Some(lease.clone()),
            )
            .await;
        assert_eq!(r.terminal(&c).await.status, CommandStatus::Succeeded as i32);
        if driver == Driver::CodexStdio {
            let s = r
                .service
                .authority
                .lock()
                .unwrap()
                .store
                .snapshot(&session)
                .unwrap();
            let m = s.model_configuration.unwrap();
            assert!(m
                .selectors
                .iter()
                .any(|v| v.reason_code == "RECONFIRM_DEPENDENT_SETTING"));
            let options = r
                .service
                .authority
                .lock()
                .unwrap()
                .model_options(
                    &r.peer,
                    &ReadModelOptions {
                        session_id: session.clone(),
                        runtime_epoch: s.runtime_epoch.unwrap(),
                        expected_model_revision: m.model_revision,
                        expected_model_catalog_revision: m.model_catalog_revision.clone(),
                        kind: ModelSettingKind::ReasoningLevel as i32,
                        page_size: 32,
                        ..Default::default()
                    },
                )
                .unwrap();
            assert_eq!(options.options.len(), 1, "model B only allows medium");
            let effort = r
                .submit(
                    remote_command::Body::SetModelOption(SetModelOptionCommand {
                        target: Some(r.target(&session)),
                        payload: Some(SetModelOption {
                            expected_model_revision: m.model_revision,
                            expected_model_catalog_revision: m.model_catalog_revision,
                            kind: ModelSettingKind::ReasoningLevel as i32,
                            option_id: options.options[0].option_id.clone(),
                        }),
                    }),
                    Some(lease.clone()),
                )
                .await;
            assert_eq!(
                r.terminal(&effort).await.status,
                CommandStatus::Succeeded as i32
            );
        }
        let send = r.send(&session, lease, "offline message").await;
        assert_eq!(
            r.terminal(&send).await.status,
            CommandStatus::Succeeded as i32
        );
        {
            let a = r.service.authority.lock().unwrap();
            let s = a.store.snapshot(&session).unwrap();
            assert_eq!(s.session_id, session);
            assert_eq!(s.state, session_snapshot::State::Ready as i32);
            let events = a
                .store
                .history(&session, s.runtime_epoch.as_ref().unwrap(), 0, 100)
                .unwrap();
            assert!(events
                .iter()
                .any(|e| matches!(e.event, Some(runtime_event::Event::MessageDelta(_)))));
        }
        r.client.close().await.unwrap();
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setter_response_without_applied_value_is_unknown_and_fences_writes() {
    let mut r = Rig::with_arguments(Driver::AcpV1, vec!["--setter-unapplied".into()]).await;
    let id = r.create().await;
    let lease = r
        .lease(control_lease_target::Resource::Session(
            SessionLeaseTarget {
                target: Some(r.target(&id)),
            },
        ))
        .await;
    let s = r
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .snapshot(&id)
        .unwrap();
    let m = s.model_configuration.unwrap();
    let options = r
        .service
        .authority
        .lock()
        .unwrap()
        .model_options(
            &r.peer,
            &ReadModelOptions {
                session_id: id.clone(),
                runtime_epoch: s.runtime_epoch.unwrap(),
                expected_model_revision: m.model_revision,
                expected_model_catalog_revision: m.model_catalog_revision.clone(),
                kind: ModelSettingKind::Model as i32,
                page_size: 32,
                ..Default::default()
            },
        )
        .unwrap();
    let c = r
        .submit(
            remote_command::Body::SetModelOption(SetModelOptionCommand {
                target: Some(r.target(&id)),
                payload: Some(SetModelOption {
                    expected_model_revision: m.model_revision,
                    expected_model_catalog_revision: m.model_catalog_revision,
                    kind: ModelSettingKind::Model as i32,
                    option_id: options.options[1].option_id.clone(),
                }),
            }),
            Some(lease),
        )
        .await;
    assert_eq!(
        r.terminal(&c).await.status,
        CommandStatus::UnknownOutcome as i32
    );
    let s = r
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .snapshot(&id)
        .unwrap();
    assert_eq!(s.state, session_snapshot::State::UnknownOutcome as i32);
    assert_eq!(s.unresolved_unknown_count, 1);
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_targets_exact_turn_and_lost_process_is_unknown_without_redelivery() {
    for driver in [Driver::AcpV1, Driver::CodexStdio] {
        for crash in [false, true] {
            let mut r = Rig::new(driver.clone()).await;
            let id = r.create().await;
            let target = r.target(&id);
            let lease = r
                .lease(control_lease_target::Resource::Session(
                    SessionLeaseTarget {
                        target: Some(target),
                    },
                ))
                .await;
            let send = r
                .send(
                    &id,
                    lease.clone(),
                    if crash {
                        "fixture:crash"
                    } else {
                        "fixture:hold"
                    },
                )
                .await;
            if crash {
                assert_eq!(
                    r.terminal(&send).await.status,
                    CommandStatus::UnknownOutcome as i32
                );
            } else {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                // The barrier reserves an ID before upstream evidence. Wait for the
                // observed revision so this test does not submit a deliberately stale stop.
                while r
                    .service
                    .authority
                    .lock()
                    .unwrap()
                    .store
                    .receipt(&r.peer.device, &r.peer.epoch, &send.command_id)
                    .unwrap()
                    .is_none_or(|receipt| receipt.status != CommandStatus::Running as i32)
                {
                    assert!(tokio::time::Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                let s = r
                    .service
                    .authority
                    .lock()
                    .unwrap()
                    .store
                    .snapshot(&id)
                    .unwrap();
                if driver == Driver::CodexStdio {
                    let steer = r
                        .submit(
                            remote_command::Body::SteerTurn(SteerTurnCommand {
                                target: Some(r.target(&id)),
                                payload: Some(SteerTurn {
                                    expected_turn_id: s.active_turn_id.clone().unwrap(),
                                    text: "Offline native steer".into(),
                                }),
                            }),
                            Some(lease.clone()),
                        )
                        .await;
                    assert_eq!(
                        r.terminal(&steer).await.status,
                        CommandStatus::Succeeded as i32
                    );
                }
                // An old turn must never be stopped through a freshly read target.
                let old_stop = seal_command(RemoteCommand {
                    command_id: new_id(),
                    client_device_id: r.peer.device.clone(),
                    pairing_epoch: r.peer.epoch.clone(),
                    body: Some(remote_command::Body::InterruptTurn(InterruptTurnCommand {
                        target: Some(r.target(&id)),
                        payload: Some(InterruptTurn {
                            turn_id: "old-turn".into(),
                        }),
                    })),
                    ..Default::default()
                });
                assert!(r
                    .service
                    .handle(
                        &r.peer,
                        ClientRequest {
                            request: Some(client_request::Request::SubmitCommand(
                                SubmitRemoteCommand {
                                    command: Some(old_stop),
                                    request_nonce: vec![6; 16],
                                    ..Default::default()
                                }
                            ))
                        }
                    )
                    .await
                    .is_err());
                let stop = r
                    .submit(
                        remote_command::Body::InterruptTurn(InterruptTurnCommand {
                            target: Some(r.target(&id)),
                            payload: Some(InterruptTurn {
                                turn_id: s.active_turn_id.unwrap(),
                            }),
                        }),
                        None,
                    )
                    .await;
                assert_eq!(
                    r.terminal(&stop).await.status,
                    CommandStatus::Succeeded as i32
                );
                assert_eq!(
                    r.terminal(&send).await.status,
                    CommandStatus::Interrupted as i32
                );
            }
            let before = r
                .service
                .authority
                .lock()
                .unwrap()
                .store
                .receipt(&r.peer.device, &r.peer.epoch, &send.command_id)
                .unwrap()
                .unwrap();
            r.client
                .send(ClientRequest {
                    request: Some(client_request::Request::SubmitCommand(
                        SubmitRemoteCommand {
                            command: Some(send),
                            lease_proof: None,
                            request_nonce: vec![5; 16],
                        },
                    )),
                })
                .await
                .unwrap();
            loop {
                let m = timeout(Duration::from_secs(5), r.client.receive())
                    .await
                    .unwrap()
                    .unwrap();
                if let Some(bridge_message::Message::SubmitResponse(
                    SubmitRemoteCommandResponse {
                        result: Some(submit_remote_command_response::Result::DurableReceipt(retry)),
                        ..
                    },
                )) = m.message
                {
                    assert_eq!(retry, before);
                    break;
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_reconciliation_binds_audit_and_preserves_dead_session_fence() {
    for resolution in 1..=3 {
        let mut rig = Rig::new(Driver::CodexStdio).await;
        let id = rig.create().await;
        let lease = rig
            .lease(control_lease_target::Resource::Session(
                SessionLeaseTarget {
                    target: Some(rig.target(&id)),
                },
            ))
            .await;
        let command = rig.send(&id, lease, "fixture:crash").await;
        let original = rig.terminal(&command).await;
        assert_eq!(original.status, CommandStatus::UnknownOutcome as i32);
        let request = ResolveUnknownRequest {
            resolution_id: new_id(),
            command_id: original.command_id.clone(),
            command_digest: original.command_digest.clone(),
            target_digest: original.target_digest.clone(),
            blocker_id: original.blocker_id.clone().unwrap(),
            resolution,
            request_nonce: vec![3; 16],
        };
        {
            let mut authority = rig.service.authority.lock().unwrap();
            let reader = Peer {
                device: "read-only-auditor".into(),
                epoch: new_id(),
                public_key: vec![6; 32],
            };
            let mut grants = authority.grants(&rig.peer).unwrap();
            grants[0].permissions = vec![PairingPermission::Read as i32];
            authority.pair(&reader, &grants).unwrap();
            let revision = authority.store.revision().unwrap();
            assert!(authority.resolve_unknown(&reader, &request).is_err());
            for field in 0..6 {
                let mut invalid = request.clone();
                match field {
                    0 => invalid.command_digest[0] ^= 1,
                    1 => invalid.target_digest[0] ^= 1,
                    2 => invalid.blocker_id = new_id(),
                    3 => invalid.resolution = 0,
                    4 => invalid.resolution_id = "invalid".into(),
                    _ => invalid.request_nonce.clear(),
                }
                assert!(authority.resolve_unknown(&rig.peer, &invalid).is_err());
                assert_eq!(authority.store.revision().unwrap(), revision);
            }
            let (recorded, closed) = authority.resolve_unknown(&rig.peer, &request).unwrap();
            assert_eq!(closed.unresolved_unknown_count, 0);
            assert_eq!(closed.state, session_snapshot::State::Closed as i32);
            assert_eq!(
                closed.model_configuration.as_ref().unwrap().status,
                ModelConfigurationStatus::Unavailable as i32
            );
            assert_eq!(recorded.audit_revision, revision + 1);
            let mut retry = request.clone();
            retry.request_nonce = vec![4; 16];
            assert_eq!(
                authority.resolve_unknown(&rig.peer, &retry).unwrap(),
                (recorded, closed)
            );
            retry.resolution_id = new_id();
            assert!(authority.resolve_unknown(&rig.peer, &retry).is_err());
            retry.resolution_id = request.resolution_id.clone();
            retry.resolution = resolution % 3 + 1;
            assert!(authority.resolve_unknown(&rig.peer, &retry).is_err());
            assert_eq!(authority.store.revision().unwrap(), revision + 1);
            assert_eq!(
                authority
                    .store
                    .receipt(&rig.peer.device, &rig.peer.epoch, &command.command_id)
                    .unwrap()
                    .unwrap(),
                original
            );
        }
        // Exercise admission with a fresh target and valid proof, independently
        // of the phone's local model guard and the dead Actor's closed queue.
        let lease = rig
            .lease(control_lease_target::Resource::Session(
                SessionLeaseTarget {
                    target: Some(rig.target(&id)),
                },
            ))
            .await;
        let snapshot = rig
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(&id)
            .unwrap();
        let probe = seal_command(RemoteCommand {
            command_id: new_id(),
            client_device_id: rig.peer.device.clone(),
            pairing_epoch: rig.peer.epoch.clone(),
            body: Some(remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(rig.target(&id)),
                payload: Some(SendMessage {
                    text: "dead-session admission probe".into(),
                    expected_model_revision: snapshot.model_configuration.unwrap().model_revision,
                    position: Some(send_message::Position::AfterTurn(PreviousTurn {
                        turn_id: snapshot.active_turn_id.unwrap(),
                    })),
                }),
            })),
            ..Default::default()
        });
        let mut authority = rig.service.authority.lock().unwrap();
        let revision = authority.store.revision().unwrap();
        let result = authority.admit(
            &rig.peer,
            &SubmitRemoteCommand {
                command: Some(probe.clone()),
                lease_proof: Some(lease),
                request_nonce: vec![5; 16],
            },
            0,
        );
        assert!(
            matches!(result, Err(error) if error.to_string() == "send requires idle and bounded text")
        );
        assert_eq!(authority.store.revision().unwrap(), revision);
        assert!(authority
            .store
            .receipt(&rig.peer.device, &rig.peer.epoch, &probe.command_id)
            .unwrap()
            .is_none());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_start_ack_survives_past_application_evidence_window_and_natural_stop_race() {
    let mut r = Rig::new(Driver::CodexStdio).await;
    let id = r.create().await;
    let lease = r
        .lease(control_lease_target::Resource::Session(
            SessionLeaseTarget {
                target: Some(r.target(&id)),
            },
        ))
        .await;
    let send = r.send(&id, lease, "fixture:complete-during-stop").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while r
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .receipt(&r.peer.device, &r.peer.epoch, &send.command_id)
        .unwrap()
        .is_none_or(|v| v.status != CommandStatus::Running as i32)
    {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_secs(16)).await;
    assert_eq!(
        r.service
            .authority
            .lock()
            .unwrap()
            .store
            .receipt(&r.peer.device, &r.peer.epoch, &send.command_id)
            .unwrap()
            .unwrap()
            .status,
        CommandStatus::Running as i32,
        "a valid start ACK must end the evidence deadline"
    );
    let snapshot = r
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .snapshot(&id)
        .unwrap();
    let stop = r
        .submit(
            remote_command::Body::InterruptTurn(InterruptTurnCommand {
                target: Some(r.target(&id)),
                payload: Some(InterruptTurn {
                    turn_id: snapshot.active_turn_id.unwrap(),
                }),
            }),
            None,
        )
        .await;
    let stopped = r.terminal(&stop).await;
    assert_eq!(stopped.status, CommandStatus::Succeeded as i32);
    assert_eq!(
        stopped.interrupt_outcome,
        InterruptOutcome::AlreadyTerminal as i32
    );
    assert_eq!(
        r.terminal(&send).await.status,
        CommandStatus::Succeeded as i32
    );
}

fn matrix_trace(path: &std::path::Path) -> Vec<serde_json::Value> {
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}
fn matrix_archive(name: &str, value: serde_json::Value, trace: &[serde_json::Value]) {
    if let Some(directory) = std::env::var_os("ISLEMIND_STOP_MATRIX_EVIDENCE") {
        let directory = PathBuf::from(directory);
        std::fs::create_dir_all(&directory).unwrap();
        for (suffix, value) in [(".json", value), ("-native.json", serde_json::json!(trace))] {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(directory.join(format!("{name}{suffix}")))
                .unwrap();
            file.write_all(&serde_json::to_vec_pretty(&value).unwrap())
                .unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_matrix_classifies_native_terminal_order_and_ack_only_recovery() {
    use stop_evidence::{classify, overlap_observed, Binding, StopFacts, Verdict};
    for (name, scenario, expected) in [
        (
            "active-interrupt",
            "fixture:stop-matrix-hold",
            Verdict::Stopped,
        ),
        (
            "complete-after-ack",
            "fixture:complete-during-stop",
            Verdict::AlreadyTerminal,
        ),
        (
            "complete-before-ack",
            "fixture:stop-matrix-complete-before-ack",
            Verdict::AlreadyTerminal,
        ),
        (
            "ack-only",
            "fixture:stop-matrix-ack-only",
            Verdict::Requested,
        ),
    ] {
        let trace_directory = tempfile::tempdir().unwrap();
        let trace_path = trace_directory.path().join("native.jsonl");
        let mut rig = Rig::with_arguments(
            Driver::CodexStdio,
            vec![
                "--rpc-trace".into(),
                trace_path.to_string_lossy().into_owned(),
            ],
        )
        .await;
        let session = rig.create().await;
        let lease = rig
            .lease(control_lease_target::Resource::Session(
                SessionLeaseTarget {
                    target: Some(rig.target(&session)),
                },
            ))
            .await;
        let (send, dispatch) = rig.matrix_send(&session, lease.clone(), scenario).await;
        rig.matrix_running(&send).await;
        let bridge_turn = dispatch.turn.clone().unwrap();
        let refs = rig
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .native_refs(
                &rig.peer.device,
                &rig.peer.epoch,
                &send.command_id,
                &dispatch.attempt,
            )
            .unwrap()
            .unwrap();
        let (stop, stop_dispatch) = rig
            .matrix_dispatch(rig.matrix_stop_body(&session, &bridge_turn), None)
            .await;
        let stop_dispatch = stop_dispatch.unwrap();
        let stopped = if expected == Verdict::Requested {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            loop {
                let receipt = rig
                    .service
                    .authority
                    .lock()
                    .unwrap()
                    .store
                    .receipt(&rig.peer.device, &rig.peer.epoch, &stop.command_id)
                    .unwrap()
                    .unwrap();
                assert!(receipt.status < 5, "empty interrupt ACK became terminal");
                if receipt.interrupt_outcome == InterruptOutcome::Requested as i32 {
                    break receipt;
                }
                assert!(tokio::time::Instant::now() < deadline);
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        } else {
            rig.terminal(&stop).await
        };
        let stop_refs = rig
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .native_refs(
                &rig.peer.device,
                &rig.peer.epoch,
                &stop.command_id,
                &stop_dispatch.attempt,
            )
            .unwrap()
            .unwrap();
        let before_receipt = rig
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .receipt(&rig.peer.device, &rig.peer.epoch, &send.command_id)
            .unwrap()
            .unwrap();
        let trace = matrix_trace(&trace_path);
        let native_turn = refs.upstream_turn_id.as_deref().unwrap();
        let request_index = trace
            .iter()
            .position(|row| {
                row["direction"] == "to_fixture"
                    && row["message"]["method"] == "turn/interrupt"
                    && row["message"]["params"]["turnId"] == native_turn
            })
            .unwrap();
        let request_id = &trace[request_index]["message"]["id"];
        let ack_index = trace.iter().position(|row| {
            row["direction"] == "from_fixture"
                && row["message"]["id"] == *request_id
                && row["message"].get("result").is_some()
        });
        let terminal_index = trace.iter().position(|row| {
            row["message"]["method"] == "turn/completed"
                && row["message"]["params"]["turn"]["id"] == native_turn
        });
        let terminal_status = terminal_index
            .and_then(|index| trace[index]["message"]["params"]["turn"]["status"].as_str());
        let binding = Binding {
            command_id: stop.command_id.clone(),
            digest: stop.command_digest.clone(),
            attempt: stop_dispatch.attempt.clone(),
            epoch: stop_refs.runtime_epoch.clone(),
            thread: stop_refs.upstream_session_id.clone(),
            turn: stop_refs.upstream_turn_id.clone().unwrap(),
        };
        let observed_binding = Binding {
            command_id: stopped.command_id.clone(),
            digest: stopped.command_digest.clone(),
            attempt: stop_refs.dispatch_attempt_id.clone(),
            epoch: refs.runtime_epoch.clone(),
            thread: refs.upstream_session_id.clone(),
            turn: native_turn.into(),
        };
        let facts = StopFacts {
            binding: &binding,
            observed_binding: Some(&observed_binding),
            receipt_status: stopped.status,
            interrupt_outcome: stopped.interrupt_outcome,
            terminal_status,
            native_interrupt_index: Some(request_index),
            native_terminal_index: terminal_index,
            native_ack_index: ack_index,
        };
        assert_eq!(
            classify(&facts),
            expected,
            "native evidence and receipt disagree"
        );
        assert_eq!(
            overlap_observed(&facts),
            expected == Verdict::AlreadyTerminal
        );
        if name == "complete-before-ack" {
            assert!(terminal_index.unwrap() < ack_index.unwrap());
        }
        if name == "complete-after-ack" {
            assert!(ack_index.unwrap() < terminal_index.unwrap());
        }
        // Query after a new Noise handshake. No original SubmitCommand is resent.
        rig.client = Client::connect(&rig.url, &rig.phone, &rig.identity.public)
            .await
            .unwrap();
        let request = CommandStatusRequest {
            client_device_id: rig.peer.device.clone(),
            pairing_epoch: rig.peer.epoch.clone(),
            command_id: stop.command_id.clone(),
            command_digest: stop.command_digest.clone(),
            request_nonce: vec![41; 16],
        };
        rig.client
            .send(ClientRequest {
                request: Some(client_request::Request::CommandStatus(request)),
            })
            .await
            .unwrap();
        let recovered = loop {
            let message = timeout(Duration::from_secs(5), rig.client.receive())
                .await
                .unwrap()
                .unwrap();
            if let Some(bridge_message::Message::CommandStatus(response)) = message.message {
                if let Some(command_status_response::Result::Found(receipt)) = response.result {
                    if receipt.command_id == stop.command_id {
                        break receipt;
                    }
                }
            }
        };
        assert_eq!(recovered, stopped);
        let recovered_refs = rig
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .native_refs(
                &rig.peer.device,
                &rig.peer.epoch,
                &stop.command_id,
                &stop_dispatch.attempt,
            )
            .unwrap()
            .unwrap();
        assert_eq!(recovered_refs, stop_refs);
        let recovered_trace = matrix_trace(&trace_path);
        assert_eq!(
            recovered_trace, trace,
            "status recovery must not issue upstream writes"
        );
        let after_receipt = rig
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .receipt(&rig.peer.device, &rig.peer.epoch, &send.command_id)
            .unwrap()
            .unwrap();
        assert_eq!(before_receipt, after_receipt);
        matrix_archive(
            name,
            serde_json::json!({"scope":"offline-fixture-only","acceptedL2AndM1":false,
            "verdict":expected.label(),"overlapObserved":overlap_observed(&facts),
            "sendCommand":send,"sendAttempt":dispatch.attempt,"bridgeTurn":bridge_turn,"sendRefs":refs,
            "stopCommand":stop,"stopAttempt":stop_dispatch.attempt,"stopRefs":stop_refs,"stopReceipt":stopped,
            "recoveredReceipt":recovered,"recoveredRefs":recovered_refs,"originalReceipt":before_receipt,
            "originalReceiptAfterRecovery":after_receipt,"nativeRequestIndex":request_index,
            "nativeAckIndex":ack_index,"nativeTerminalIndex":terminal_index,"nativeTerminalStatus":terminal_status,
            "newNoiseHandshake":true,"originalWriteResubmitted":false}),
            &trace,
        );
        if name == "complete-before-ack" {
            // Final receipts survive actor loss, so status recovery alone
            // cannot prove that the late ACK left this session usable.
            let (next, next_dispatch) = rig
                .matrix_send(&session, lease, "fixture:stop-matrix-natural")
                .await;
            assert_eq!(
                rig.terminal(&next).await.status,
                CommandStatus::Succeeded as i32,
                "a late interrupt ACK must not fence the session or lose its next turn"
            );
            let authority = rig.service.authority.lock().unwrap();
            let snapshot = authority.store.snapshot(&session).unwrap();
            let next_refs = authority
                .store
                .native_refs(
                    &rig.peer.device,
                    &rig.peer.epoch,
                    &next.command_id,
                    &next_dispatch.attempt,
                )
                .unwrap()
                .unwrap();
            assert_eq!(snapshot.state, session_snapshot::State::Ready as i32);
            assert_eq!(snapshot.active_turn_id, next_dispatch.turn);
            assert_eq!(next_refs.runtime_epoch, refs.runtime_epoch);
            assert_eq!(next_refs.upstream_session_id, refs.upstream_session_id);
            assert_ne!(next_refs.upstream_turn_id, refs.upstream_turn_id);
            assert_eq!(
                authority
                    .store
                    .receipt(&rig.peer.device, &rig.peer.epoch, &stop.command_id)
                    .unwrap()
                    .unwrap(),
                stopped,
                "the next turn must preserve the earlier terminal stop receipt"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_matrix_rejects_overlapping_stop_without_losing_the_first_or_the_session() {
    let trace_directory = tempfile::tempdir().unwrap();
    let trace_path = trace_directory.path().join("native.jsonl");
    let mut rig = Rig::with_arguments(
        Driver::CodexStdio,
        vec![
            "--rpc-trace".into(),
            trace_path.to_string_lossy().into_owned(),
        ],
    )
    .await;
    let session = rig.create().await;
    let lease = rig
        .lease(control_lease_target::Resource::Session(
            SessionLeaseTarget {
                target: Some(rig.target(&session)),
            },
        ))
        .await;
    let (send, dispatch) = rig
        .matrix_send(&session, lease.clone(), "fixture:stop-matrix-overlap")
        .await;
    rig.matrix_running(&send).await;
    let turn = dispatch.turn.as_deref().unwrap();
    let (first, first_dispatch) = rig
        .matrix_dispatch(rig.matrix_stop_body(&session, turn), None)
        .await;
    let first_dispatch = first_dispatch.unwrap();
    let (second, _) = rig
        .matrix_dispatch(rig.matrix_stop_body(&session, turn), None)
        .await;
    let rejected = rig.terminal(&second).await;
    assert_eq!(
        rejected.status,
        CommandStatus::Failed as i32,
        "the overlapping stop must terminate as not dispatched"
    );
    let before_release = matrix_trace(&trace_path);
    assert_eq!(
        before_release
            .iter()
            .filter(|row| row["direction"] == "to_fixture"
                && row["message"]["method"] == "turn/interrupt")
            .count(),
        1,
        "the overlapping stop must not write a second native interrupt"
    );
    {
        let authority = rig.service.authority.lock().unwrap();
        let snapshot = authority.store.snapshot(&session).unwrap();
        assert_eq!(snapshot.state, session_snapshot::State::Running as i32);
        assert_eq!(snapshot.unresolved_unknown_count, 0);
        assert_eq!(snapshot.active_turn_id.as_deref(), Some(turn));
        let pending = authority
            .store
            .receipt(&rig.peer.device, &rig.peer.epoch, &first.command_id)
            .unwrap()
            .unwrap();
        assert_eq!(pending.status, CommandStatus::Dispatching as i32);
    }
    // The separate fixture cannot ACK or complete the first interrupt until
    // the real Bridge has applied the second command's not-dispatched result.
    std::fs::write(rig._dir.path().join("stop-overlap-complete"), b"complete").unwrap();
    let stopped = rig.terminal(&first).await;
    assert_eq!(stopped.status, CommandStatus::Succeeded as i32);
    assert_eq!(stopped.interrupt_outcome, InterruptOutcome::Stopped as i32);
    assert_eq!(
        rig.terminal(&send).await.status,
        CommandStatus::Interrupted as i32
    );
    let refs = rig
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .native_refs(
            &rig.peer.device,
            &rig.peer.epoch,
            &first.command_id,
            &first_dispatch.attempt,
        )
        .unwrap()
        .unwrap();
    assert_eq!(refs.dispatch_attempt_id, first_dispatch.attempt);
    assert_eq!(refs.upstream_session_id, "fixture-thread");
    assert!(refs.upstream_turn_id.is_some());
    let (next, next_dispatch) = rig
        .matrix_send(&session, lease, "fixture:stop-matrix-natural")
        .await;
    assert_eq!(
        rig.terminal(&next).await.status,
        CommandStatus::Succeeded as i32
    );
    let authority = rig.service.authority.lock().unwrap();
    let snapshot = authority.store.snapshot(&session).unwrap();
    assert_eq!(snapshot.state, session_snapshot::State::Ready as i32);
    assert_eq!(snapshot.active_turn_id, next_dispatch.turn);
    assert_eq!(
        snapshot.runtime_epoch.as_deref(),
        Some(refs.runtime_epoch.as_str())
    );
    assert_eq!(snapshot.unresolved_unknown_count, 0);
    assert_eq!(
        authority
            .store
            .receipt(&rig.peer.device, &rig.peer.epoch, &first.command_id)
            .unwrap()
            .unwrap(),
        stopped
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_matrix_natural_completion_and_old_turn_never_interrupt_new_turn() {
    let trace_directory = tempfile::tempdir().unwrap();
    let trace_path = trace_directory.path().join("native.jsonl");
    let mut rig = Rig::with_arguments(
        Driver::CodexStdio,
        vec![
            "--rpc-trace".into(),
            trace_path.to_string_lossy().into_owned(),
        ],
    )
    .await;
    let session = rig.create().await;
    let lease = rig
        .lease(control_lease_target::Resource::Session(
            SessionLeaseTarget {
                target: Some(rig.target(&session)),
            },
        ))
        .await;
    let (first, first_dispatch) = rig
        .matrix_send(&session, lease.clone(), "fixture:stop-matrix-natural")
        .await;
    assert_eq!(
        rig.terminal(&first).await.status,
        CommandStatus::Succeeded as i32
    );
    let old_turn = first_dispatch.turn.clone().unwrap();
    let first_refs = rig
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .native_refs(
            &rig.peer.device,
            &rig.peer.epoch,
            &first.command_id,
            &first_dispatch.attempt,
        )
        .unwrap()
        .unwrap();
    let trace_before_stop = matrix_trace(&trace_path);
    let (natural_stop, no_dispatch) = rig
        .matrix_dispatch(rig.matrix_stop_body(&session, &old_turn), None)
        .await;
    assert!(
        no_dispatch.is_none(),
        "natural completion stop must not dispatch upstream"
    );
    let natural_receipt = rig.terminal(&natural_stop).await;
    assert_eq!(
        natural_receipt.interrupt_outcome,
        InterruptOutcome::AlreadyTerminal as i32
    );
    assert_eq!(
        matrix_trace(&trace_path),
        trace_before_stop,
        "already terminal must not create a turn"
    );
    let (second, second_dispatch) = rig
        .matrix_send(&session, lease, "fixture:stop-matrix-hold")
        .await;
    rig.matrix_running(&second).await;
    let second_refs = rig
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .native_refs(
            &rig.peer.device,
            &rig.peer.epoch,
            &second.command_id,
            &second_dispatch.attempt,
        )
        .unwrap()
        .unwrap();
    let before_old = matrix_trace(&trace_path);
    let old_command = seal_command(RemoteCommand {
        command_id: new_id(),
        client_device_id: rig.peer.device.clone(),
        pairing_epoch: rig.peer.epoch.clone(),
        body: Some(rig.matrix_stop_body(&session, &old_turn)),
        ..Default::default()
    });
    let rejection = rig
        .service
        .handle(
            &rig.peer,
            ClientRequest {
                request: Some(client_request::Request::SubmitCommand(
                    SubmitRemoteCommand {
                        command: Some(old_command.clone()),
                        request_nonce: vec![51; 16],
                        ..Default::default()
                    },
                )),
            },
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(rejection.contains("stop turn mismatch"));
    assert_eq!(
        matrix_trace(&trace_path),
        before_old,
        "old turn rejection wrote an upstream interrupt"
    );
    assert_eq!(
        rig.service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(&session)
            .unwrap()
            .active_turn_id,
        second_dispatch.turn,
        "old stop changed the new turn"
    );
    rig.matrix_running(&second).await;
    assert!(rig
        .service
        .authority
        .lock()
        .unwrap()
        .store
        .receipt(&rig.peer.device, &rig.peer.epoch, &old_command.command_id)
        .unwrap()
        .is_none());
    let (new_stop, _) = rig
        .matrix_dispatch(
            rig.matrix_stop_body(&session, second_dispatch.turn.as_deref().unwrap()),
            None,
        )
        .await;
    assert_eq!(
        rig.terminal(&new_stop).await.interrupt_outcome,
        InterruptOutcome::Stopped as i32
    );
    assert_eq!(
        rig.terminal(&second).await.status,
        CommandStatus::Interrupted as i32
    );
    let trace = matrix_trace(&trace_path);
    assert_eq!(
        trace
            .iter()
            .filter(|row| row["message"]["method"] == "turn/start")
            .count(),
        2
    );
    let interrupts: Vec<_> = trace
        .iter()
        .filter(|row| row["message"]["method"] == "turn/interrupt")
        .collect();
    assert_eq!(interrupts.len(), 1);
    assert_eq!(
        interrupts[0]["message"]["params"]["turnId"],
        "fixture-matrix-turn-2"
    );
    matrix_archive(
        "natural-before-stop-and-old-turn",
        serde_json::json!({
            "scope":"offline-fixture-only","acceptedL2AndM1":false,"naturalVerdict":"ALREADY_TERMINAL",
            "firstCommand":first,"firstAttempt":first_dispatch.attempt,"firstBridgeTurn":old_turn,"firstRefs":first_refs,
            "naturalStopCommand":natural_stop,"naturalStopReceipt":natural_receipt,"naturalStopDispatched":false,
            "secondCommand":second,"secondAttempt":second_dispatch.attempt,"secondBridgeTurn":second_dispatch.turn,
            "secondRefs":second_refs,
            "oldStopCommand":old_command,"oldStopError":rejection,"newTurnUnchangedAfterOldStop":true,
            "upstreamInterruptCount":interrupts.len(),"newTurnStopCommand":new_stop,"originalWriteResubmitted":false,
        }),
        &trace,
    );
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn running_send_releases_slot_for_approval_and_typed_question() {
    for question in [false, true] {
        let mut r = Rig::new(Driver::AcpV1).await;
        let id = r.create().await;
        let t = r.target(&id);
        let lease = r
            .lease(control_lease_target::Resource::Session(
                SessionLeaseTarget { target: Some(t) },
            ))
            .await;
        let send = r
            .send(
                &id,
                lease.clone(),
                if question {
                    "fixture:question"
                } else {
                    "fixture:approval"
                },
            )
            .await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let control = loop {
            let s = r
                .service
                .authority
                .lock()
                .unwrap()
                .store
                .snapshot(&id)
                .unwrap();
            if let Some(p) = s.pending_controls.first() {
                break p.clone();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "callback not observed"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let body = match control.control.unwrap() {
            pending_control::Control::Approval(a) => {
                remote_command::Body::ResolveApproval(ResolveApprovalCommand {
                    target: Some(r.target(&id)),
                    payload: Some(ResolveApproval {
                        approval_id: a.approval_id,
                        upstream_request_id: a.upstream_request_id,
                        request_revision: a.request_revision,
                        content_digest: a.content_digest,
                        decision: resolve_approval::Decision::AllowOnce as i32,
                    }),
                })
            }
            pending_control::Control::Question(q) => {
                remote_command::Body::AnswerQuestion(AnswerQuestionCommand {
                    target: Some(r.target(&id)),
                    payload: Some(AnswerQuestion {
                        question_id: q.question_id,
                        schema_revision: q.schema_revision,
                        answers: vec![FieldAnswer {
                            field_id: "choice".into(),
                            value: Some(AnswerValue {
                                value: Some(answer_value::Value::OptionId("A".into())),
                            }),
                        }],
                    }),
                })
            }
        };
        let mut stale_body = body.clone();
        match &mut stale_body {
            remote_command::Body::ResolveApproval(v) => {
                v.payload.as_mut().unwrap().request_revision += 1
            }
            remote_command::Body::AnswerQuestion(v) => {
                v.payload.as_mut().unwrap().schema_revision += 1
            }
            _ => unreachable!(),
        }
        let stale = seal_command(RemoteCommand {
            command_id: new_id(),
            client_device_id: r.peer.device.clone(),
            pairing_epoch: r.peer.epoch.clone(),
            body: Some(stale_body),
            ..Default::default()
        });
        let revision = r
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .revision()
            .unwrap();
        assert!(r
            .service
            .handle(
                &r.peer,
                ClientRequest {
                    request: Some(client_request::Request::SubmitCommand(
                        SubmitRemoteCommand {
                            command: Some(stale),
                            lease_proof: Some(lease.clone()),
                            request_nonce: vec![6; 16]
                        }
                    ))
                }
            )
            .await
            .is_err());
        assert_eq!(
            r.service
                .authority
                .lock()
                .unwrap()
                .store
                .revision()
                .unwrap(),
            revision
        );
        let answer = r.submit(body, Some(lease)).await;
        assert_eq!(
            r.terminal(&answer).await.status,
            CommandStatus::Succeeded as i32
        );
        assert_eq!(
            r.terminal(&send).await.status,
            CommandStatus::Succeeded as i32
        );
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_phone_reconnect_projects_only_current_readable_session_cache() {
    use desktop_link_core::phone::{Action, Phone};

    let rig = Rig::with_extra_projects(Driver::AcpV1, vec![], 33).await;
    let phone_dir = tempfile::tempdir().unwrap();
    let record = Phone::generate_record().unwrap();
    let phone = Phone::open(phone_dir.path(), &record).unwrap();
    let offer = rig.service.offers.lock().unwrap().create(&rig.url).unwrap();
    let sas = phone
        .scan_pairing(&serde_json::to_string(&offer).unwrap())
        .await
        .unwrap();
    rig.service
        .offers
        .lock()
        .unwrap()
        .confirm(&offer.offer_id, &sas)
        .unwrap();
    phone.execute(Action::ConfirmPairing { sas }).await.unwrap();
    let peer = rig
        .service
        .authority
        .lock()
        .unwrap()
        .peer_by_key(&record[32..64])
        .unwrap();
    let grants: Vec<_> = rig
        .service
        .config
        .projects
        .iter()
        .map(|project| Grant {
            environment: project.environment.clone(),
            project: project.id.clone(),
            profile: "offline-test".into(),
            scope_revision: 1,
            capability_revision: "fixture-cap-1".into(),
            permissions: vec![PairingPermission::Read as i32],
        })
        .collect();
    let session_id = |number: u32| format!("{number:032x}");
    let (revoked, retained, later) = (session_id(1), session_id(2), session_id(35));
    {
        let mut authority = rig.service.authority.lock().unwrap();
        authority.set_grants_local(&peer, &grants).unwrap();
        for number in 1..=35 {
            let project_id = match number {
                1 => "fixture-extra-00",
                2 => "fixture-extra-01",
                _ => "fixture-project",
            };
            authority
                .save_new_session(&SessionSnapshot {
                    session_id: session_id(number),
                    runtime_epoch: Some(new_id()),
                    environment_id: "offline-native".into(),
                    project_id: project_id.into(),
                    agent_profile_id: "offline-test".into(),
                    capability_revision: Some("fixture-cap-1".into()),
                    scope_revision: 1,
                    state: session_snapshot::State::Ready as i32,
                    ..Default::default()
                })
                .unwrap();
        }
    }
    let connect = Action::Connect {
        device_id: phone.view().unwrap().devices[0].device_id.clone(),
        route_id: None,
    };
    phone.execute(connect).await.unwrap();
    for id in [&revoked, &retained, &later] {
        phone
            .execute(Action::Session {
                session_id: id.clone(),
            })
            .await
            .unwrap();
    }
    assert_eq!(phone.view().unwrap().sessions.len(), 3);

    let narrowed: Vec<_> = grants
        .iter()
        .filter(|grant| grant.project != "fixture-extra-00")
        .cloned()
        .collect();
    rig.service
        .authority
        .lock()
        .unwrap()
        .set_grants_local(&peer, &narrowed)
        .unwrap();
    let device_id = phone.view().unwrap().devices[0].device_id.clone();
    phone
        .execute(Action::Connect {
            device_id: device_id.clone(),
            route_id: None,
        })
        .await
        .unwrap();
    let view = phone.view().unwrap();
    let bootstrap = view.bootstrap.unwrap();
    assert_eq!(bootstrap.grant_snapshot.unwrap().pairing_epoch, peer.epoch);
    let catalog = bootstrap.agent_catalog.unwrap();
    assert!(!catalog.next_page_cursor.is_empty());
    assert!(catalog
        .entries
        .iter()
        .all(|entry| entry.project.as_ref().unwrap().project_id != "fixture-project"));
    assert!(view.sessions.iter().any(|s| s.session_id == retained));
    assert!(
        !view.sessions.iter().any(|s| s.session_id == revoked),
        "a cached session remains visible after its read grant was removed"
    );
    assert!(phone
        .execute(Action::Session {
            session_id: revoked.clone()
        })
        .await
        .is_err());

    let first = phone
        .execute(Action::Sessions {
            cursor: String::new(),
        })
        .await
        .unwrap();
    let Some(bridge_message::Message::SessionsPage(first)) =
        serde_json::from_value::<BridgeMessage>(first)
            .unwrap()
            .message
    else {
        panic!("expected first session page");
    };
    assert!(!first.next_page_cursor.is_empty());
    assert!(first.sessions.iter().all(|s| s.session_id != later));
    phone
        .execute(Action::Sessions {
            cursor: first.next_page_cursor,
        })
        .await
        .unwrap();
    let view = phone.view().unwrap();
    assert!(view.session_summaries.iter().any(|s| s.session_id == later));
    assert!(view.sessions.iter().any(|s| s.session_id == later));
    phone
        .execute(Action::Session {
            session_id: later.clone(),
        })
        .await
        .unwrap();
    assert!(phone
        .view()
        .unwrap()
        .sessions
        .iter()
        .any(|s| s.session_id == later));

    rig.service
        .authority
        .lock()
        .unwrap()
        .set_grants_local(&peer, &grants)
        .unwrap();
    phone
        .execute(Action::Connect {
            device_id,
            route_id: None,
        })
        .await
        .unwrap();
    assert!(
        phone
            .view()
            .unwrap()
            .sessions
            .iter()
            .any(|s| s.session_id == revoked),
        "revoking access must not erase the cached session"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_phone_pairs_creates_sends_and_reconciles_dead_upstream() {
    use desktop_link_core::phone::{Action, Phone};
    fn recorded(value: serde_json::Value) -> UnknownResolutionReceipt {
        let message: BridgeMessage = serde_json::from_value(value).unwrap();
        let Some(bridge_message::Message::ResolveUnknown(response)) = message.message else {
            panic!("expected reconciliation response");
        };
        let Some(resolve_unknown_response::Result::Recorded(receipt)) = response.result else {
            panic!("expected recorded resolution");
        };
        receipt
    }
    for driver in [Driver::AcpV1, Driver::CodexStdio] {
        #[cfg(all(windows, feature = "conformance-trace"))]
        let evidence = tempfile::tempdir().unwrap();
        #[cfg(all(windows, feature = "conformance-trace"))]
        let rig = Rig::with_engineering_capture(
            driver.clone(),
            vec![],
            0,
            Some(evidence.path().to_path_buf()),
        )
        .await;
        #[cfg(not(all(windows, feature = "conformance-trace")))]
        let rig = Rig::new(driver.clone()).await;
        let phone_dir = tempfile::tempdir().unwrap();
        let record = Phone::generate_record().unwrap();
        let phone = Phone::open(phone_dir.path(), &record).unwrap();
        let offer = rig.service.offers.lock().unwrap().create(&rig.url).unwrap();
        let offer_id = offer.offer_id.clone();
        let sas = phone
            .scan_pairing(&serde_json::to_string(&offer).unwrap())
            .await
            .unwrap();
        assert_eq!(
            rig.service.offers.lock().unwrap().0[&offer_id].sas.as_ref(),
            Some(&sas)
        );
        rig.service
            .offers
            .lock()
            .unwrap()
            .confirm(&offer_id, &sas)
            .unwrap();
        phone.execute(Action::ConfirmPairing { sas }).await.unwrap();
        let view = phone.view().unwrap();
        assert!(view.connected);
        assert!(view.sas.is_none());
        assert!(!view.pairing_recovery);
        assert_eq!(view.devices.len(), 1);
        assert_eq!(view.devices[0].endpoint, rig.url);
        assert!(view
            .bootstrap
            .as_ref()
            .unwrap()
            .agent_catalog
            .as_ref()
            .unwrap()
            .entries
            .is_empty());
        let peer = rig
            .service
            .authority
            .lock()
            .unwrap()
            .peer_by_key(&record[32..64])
            .unwrap();
        rig.service
            .authority
            .lock()
            .unwrap()
            .set_grants_local(
                &peer,
                &[Grant {
                    environment: "offline-native".into(),
                    project: "fixture-project".into(),
                    profile: "offline-test".into(),
                    scope_revision: 1,
                    capability_revision: "fixture-cap-1".into(),
                    permissions: (1..=7).collect(),
                }],
            )
            .unwrap();
        phone
            .execute(Action::Connect {
                device_id: view.devices[0].device_id.clone(),
                route_id: None,
            })
            .await
            .unwrap();
        phone
            .execute(Action::AcquireCreate { catalog_index: 0 })
            .await
            .unwrap();
        phone
            .execute(Action::Create { catalog_index: 0 })
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(22);
        let mut session = loop {
            let view = phone.view().unwrap();
            for command_id in view.pending_commands {
                phone.execute(Action::Status { command_id }).await.unwrap();
            }
            if let Some(s) = view
                .sessions
                .into_iter()
                .find(|s| s.state == session_snapshot::State::Ready as i32)
            {
                break s;
            }
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        phone
            .execute(Action::AcquireSession {
                session_id: session.session_id.clone(),
                session_revision: session.session_revision.to_string(),
            })
            .await
            .unwrap();
        if driver == Driver::CodexStdio {
            // Native turn overrides commit inside admission without waking the Adapter.
            // The phone must still learn the new revision and dependent confirmation.
            for kind in [ModelSettingKind::Model, ModelSettingKind::ReasoningLevel] {
                let model = session.model_configuration.clone().unwrap();
                let option = model
                    .selectors
                    .iter()
                    .find(|s| s.kind == kind as i32)
                    .unwrap()
                    .current
                    .as_ref()
                    .unwrap();
                phone
                    .execute(Action::SetModel {
                        session_id: session.session_id.clone(),
                        session_revision: session.session_revision.to_string(),
                        model_revision: model.model_revision.to_string(),
                        catalog_revision: model.model_catalog_revision,
                        kind: kind as i32,
                        option_id: option.option_id.clone(),
                    })
                    .await
                    .unwrap();
                let updated_by = tokio::time::Instant::now() + Duration::from_secs(2);
                session = loop {
                    let current = phone
                        .view()
                        .unwrap()
                        .sessions
                        .into_iter()
                        .find(|s| s.session_id == session.session_id)
                        .unwrap();
                    if current.model_configuration.as_ref().unwrap().model_revision
                        > model.model_revision
                    {
                        break current;
                    }
                    assert!(
                        tokio::time::Instant::now() < updated_by,
                        "committed local model setting was not pushed to the phone"
                    );
                    tokio::time::sleep(Duration::from_millis(10)).await;
                };
                let reasoning = session
                    .model_configuration
                    .as_ref()
                    .unwrap()
                    .selectors
                    .iter()
                    .find(|s| s.kind == ModelSettingKind::ReasoningLevel as i32)
                    .unwrap();
                assert_eq!(
                    reasoning.reason_code,
                    if kind == ModelSettingKind::Model {
                        "RECONFIRM_DEPENDENT_SETTING"
                    } else {
                        ""
                    }
                );
            }
        }
        phone
            .execute(Action::Send {
                session_id: session.session_id.clone(),
                session_revision: session.session_revision.to_string(),
                model_revision: session
                    .model_configuration
                    .unwrap()
                    .model_revision
                    .to_string(),
                text: "offline from native phone".into(),
            })
            .await
            .unwrap();
        let receipt = loop {
            let view = phone.view().unwrap();
            for command_id in view.pending_commands {
                phone.execute(Action::Status { command_id }).await.unwrap();
            }
            if let Some(receipt) = view.receipts.into_iter().find(|r| {
                r.operation == RemoteOperation::SendMessage as i32
                    && r.status == CommandStatus::Succeeded as i32
            }) {
                break receipt;
            }
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert_eq!(
            receipt.session_id.as_deref(),
            Some(session.session_id.as_str())
        );
        #[cfg(all(windows, feature = "conformance-trace"))]
        {
            let native_state = phone.execute(Action::State).await.unwrap();
            let native_receipt = native_state["receipts"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| {
                    row["commandId"] == receipt.command_id
                        && row["sessionId"] == session.session_id
                        && row["operation"] == RemoteOperation::SendMessage as i32
                        && row["status"] == CommandStatus::Succeeded as i32
                })
                .expect("native state did not expose the terminal send receipt");
            let epoch = session.runtime_epoch.as_deref().unwrap();
            let path = evidence
                .path()
                .join(format!("adapter-engineering-{epoch}.jsonl"));
            // The phone may observe the durable commit while the trace append is still pending.
            let trace = timeout(Duration::from_secs(5), async {
                loop {
                    let trace = std::fs::read_to_string(&path).unwrap();
                    if trace.ends_with('\n') && trace.lines().count() >= 2 {
                        break trace;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("native phone send did not record Adapter completion");
            let terminal = trace
                .lines()
                .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
                .find(|row| {
                    let reply = &row["envelope"]["body"]["reply"];
                    row["direction"] == "from_adapter"
                        && reply["commandId"] == receipt.command_id
                        && reply["sessionId"] == session.session_id
                        && reply["runtimeEpoch"] == epoch
                })
                .expect("missing Adapter completion for the native phone send");
            assert_eq!(
                native_receipt, &terminal["bridgeCommittedReceipt"],
                "native state must preserve the complete committed send receipt"
            );
        }
        phone
            .execute(Action::Session {
                session_id: session.session_id.clone(),
            })
            .await
            .unwrap();
        let current = phone
            .view()
            .unwrap()
            .sessions
            .into_iter()
            .find(|s| s.session_id == session.session_id)
            .unwrap();
        let before: std::collections::HashSet<_> = phone
            .view()
            .unwrap()
            .receipts
            .into_iter()
            .map(|r| r.command_id)
            .collect();
        phone
            .execute(Action::Send {
                session_id: current.session_id.clone(),
                session_revision: current.session_revision.to_string(),
                model_revision: current
                    .model_configuration
                    .unwrap()
                    .model_revision
                    .to_string(),
                text: "fixture:crash".into(),
            })
            .await
            .unwrap();
        let command_id = phone
            .view()
            .unwrap()
            .receipts
            .into_iter()
            .find(|r| !before.contains(&r.command_id))
            .unwrap()
            .command_id;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
        let original = loop {
            phone
                .execute(Action::Status {
                    command_id: command_id.clone(),
                })
                .await
                .unwrap();
            let view = phone.view().unwrap();
            if let Some(receipt) = view.receipts.into_iter().find(|r| {
                r.command_id == command_id && r.status == CommandStatus::UnknownOutcome as i32
            }) {
                if view.sessions.iter().any(|s| {
                    s.session_id == session.session_id
                        && s.model_configuration.as_ref().is_some_and(|m| {
                            m.status == ModelConfigurationStatus::Unavailable as i32
                        })
                }) {
                    break receipt;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "upstream loss was not fenced"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let blocker_id = original.blocker_id.clone().unwrap();
        phone
            .execute(Action::Unknowns {
                cursor: String::new(),
                control_revision: "0".into(),
            })
            .await
            .unwrap();
        let resolution = recorded(
            phone
                .execute(Action::ResolveBlocker {
                    blocker_id: blocker_id.clone(),
                    resolution: resolve_unknown_request::Resolution::ContinueWithDuplicationRisk
                        as i32,
                })
                .await
                .unwrap(),
        );
        assert_eq!(resolution.command_id, original.command_id);
        assert_eq!(resolution.command_digest, original.command_digest);
        assert_eq!(resolution.target_digest, original.target_digest);
        assert_eq!(resolution.blocker_id, blocker_id);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let current = phone
                .view()
                .unwrap()
                .sessions
                .into_iter()
                .find(|s| s.session_id == session.session_id)
                .unwrap();
            if current.unresolved_unknown_count == 0 {
                assert_eq!(current.state, session_snapshot::State::Closed as i32);
                assert_eq!(
                    current.model_configuration.unwrap().status,
                    ModelConfigurationStatus::Unavailable as i32
                );
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "committed reconciliation was not pushed to the phone"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let unknowns: BridgeMessage = serde_json::from_value(
            phone
                .execute(Action::Unknowns {
                    cursor: String::new(),
                    control_revision: "0".into(),
                })
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(
            matches!(unknowns.message, Some(bridge_message::Message::UnknownCommandsPage(page)) if page.blockers.is_empty())
        );
        let device_id = phone.view().unwrap().devices[0].device_id.clone();
        phone.disconnect();
        drop(phone);
        let phone = Phone::open(phone_dir.path(), &record).unwrap();
        phone
            .execute(Action::Connect {
                device_id,
                route_id: None,
            })
            .await
            .unwrap();
        // A lost audit reply can be retried after restart without a now-removed blocker cache.
        let retried = recorded(
            phone
                .execute(Action::ResolveBlocker {
                    blocker_id: blocker_id.clone(),
                    resolution: resolve_unknown_request::Resolution::ContinueWithDuplicationRisk
                        as i32,
                })
                .await
                .unwrap(),
        );
        assert_eq!(retried, resolution);
        assert!(phone
            .execute(Action::ResolveBlocker {
                blocker_id,
                resolution: resolve_unknown_request::Resolution::ConfirmedNotExecuted as i32,
            })
            .await
            .is_err());
        phone.execute(Action::Status { command_id }).await.unwrap();
        let view = phone.view().unwrap();
        assert_eq!(
            view.receipts
                .into_iter()
                .find(|r| r.command_id == original.command_id)
                .unwrap(),
            original
        );
        let current = view
            .sessions
            .into_iter()
            .find(|s| s.session_id == session.session_id)
            .unwrap();
        assert!(phone
            .execute(Action::Send {
                session_id: current.session_id,
                session_revision: current.session_revision.to_string(),
                model_revision: current
                    .model_configuration
                    .unwrap()
                    .model_revision
                    .to_string(),
                text: "must remain fenced".into(),
            })
            .await
            .is_err());
        assert!(phone.view().unwrap().pending_commands.is_empty());
        phone.disconnect();
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn relay_rehandshakes_and_reads_the_original_ledger() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use desktop_link_relay::{Relay, RouteTicket};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut rig = Rig::new(Driver::AcpV1).await;
    let session = rig.create().await;
    rig.client.close().await.unwrap();
    let issuer = SigningKey::from_bytes(&[29; 32]);
    let relay = Relay::new(issuer.verifying_key().to_bytes()).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let relay_task = tokio::spawn(relay.serve(listener));
    let route = new_id();
    let ticket = |side: &str, device: &str| {
        let t = RouteTicket {
            account: "offline-issuer".into(),
            route: route.clone(),
            device: device.into(),
            pairing_epoch: rig.peer.epoch.clone(),
            side: side.into(),
            issued_at_ms: desktop_link_core::unix_ms(),
            expires_at_ms: desktop_link_core::unix_ms() + 30000,
            nonce: new_id(),
        };
        let bytes = serde_json::to_vec(&t).unwrap();
        format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(&bytes),
            URL_SAFE_NO_PAD.encode(issuer.sign(&bytes).to_bytes())
        )
    };
    let mut request = url.clone().into_client_request().unwrap();
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {}", ticket("bridge", "offline-desktop"))
            .parse()
            .unwrap(),
    );
    let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    let bridge_task = tokio::spawn(
        rig.service
            .clone()
            .serve_authenticated(socket, rig.identity.clone()),
    );
    let mut client = Client::connect_via(
        &url,
        &rig.phone,
        &rig.identity.public,
        Some(&ticket("phone", &rig.peer.device)),
    )
    .await
    .unwrap();
    client
        .send(ClientRequest {
            request: Some(client_request::Request::FetchSessionSnapshot(
                FetchSessionSnapshot {
                    session_id: session.clone(),
                    request_nonce: vec![1; 16],
                },
            )),
        })
        .await
        .unwrap();
    let message = timeout(Duration::from_secs(5), client.receive())
        .await
        .unwrap()
        .unwrap();
    let Some(bridge_message::Message::SessionSnapshot(s)) = message.message else {
        panic!("snapshot expected");
    };
    assert_eq!(s.session_id, session);
    client.close().await.unwrap();
    bridge_task.abort();
    relay_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lost_pairing_finalized_receipt_recovers_the_same_phone_epoch() {
    use desktop_link_core::phone::{Action, Phone};
    use futures_util::{SinkExt, StreamExt};
    let rig = Rig::new(Driver::AcpV1).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_url = format!("ws://{}", listener.local_addr().unwrap());
    let offer = rig
        .service
        .offers
        .lock()
        .unwrap()
        .create(&proxy_url)
        .unwrap();
    let offer_id = offer.offer_id.clone();
    let original = rig.url.clone();
    let id = offer_id.clone();
    let proxy = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let phone = tokio_tungstenite::accept_async(socket).await.unwrap();
        let (bridge, _) = tokio_tungstenite::connect_async(format!("{original}/pair/{id}"))
            .await
            .unwrap();
        let (mut pw, mut pr) = phone.split();
        let (mut bw, mut br) = bridge.split();
        let to_bridge = async {
            while let Some(Ok(m)) = pr.next().await {
                if bw.send(m).await.is_err() {
                    break;
                }
            }
        };
        let to_phone = async {
            let mut binary = 0;
            while let Some(Ok(m)) = br.next().await {
                if m.is_binary() {
                    binary += 1;
                }
                if binary == 3 {
                    break;
                }
                if pw.send(m).await.is_err() {
                    break;
                }
            }
        };
        tokio::select! {_=to_bridge=>{},_=to_phone=>{}}
    });
    let dir = tempfile::tempdir().unwrap();
    let record = Phone::generate_record().unwrap();
    let phone = Phone::open(dir.path(), &record).unwrap();
    let sas = phone
        .scan_pairing(&serde_json::to_string(&offer).unwrap())
        .await
        .unwrap();
    rig.service
        .offers
        .lock()
        .unwrap()
        .confirm(&offer_id, &sas)
        .unwrap();
    assert!(phone.execute(Action::ConfirmPairing { sas }).await.is_err());
    assert!(phone.view().unwrap().sas.is_none());
    assert!(phone.view().unwrap().pairing_recovery);
    let peer = rig
        .service
        .authority
        .lock()
        .unwrap()
        .peer_by_key(&record[32..64])
        .unwrap();
    drop(phone);
    let phone = Phone::open(dir.path(), &record).unwrap();
    // The saved candidate pins the real Bridge identity, but its old endpoint was the dropped test proxy.
    // Restore that address with a transparent forwarder for the IK recovery connection.
    proxy.await.unwrap();
    let addr = proxy_url.strip_prefix("ws://").unwrap();
    let listener = TcpListener::bind(addr).await.unwrap();
    let original = rig.url.clone();
    let proxy = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut local = tokio_tungstenite::accept_async(socket).await.unwrap();
        let (mut upstream, _) = tokio_tungstenite::connect_async(original).await.unwrap();
        loop {
            tokio::select! {m=local.next()=>{let Some(Ok(m))=m else{break;};if upstream.send(m).await.is_err(){break;}},m=upstream.next()=>{let Some(Ok(m))=m else{break;};if local.send(m).await.is_err(){break;}}}
        }
    });
    phone.execute(Action::RecoverPairing).await.unwrap();
    let view = phone.view().unwrap();
    assert!(view.connected);
    assert!(!view.pairing_recovery);
    let current = rig
        .service
        .authority
        .lock()
        .unwrap()
        .peer_by_key(&record[32..64])
        .unwrap();
    assert_eq!(current.device, peer.device);
    assert_eq!(current.epoch, peer.epoch);
    phone.disconnect();
    proxy.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn protocol_corruption_and_unapplied_approval_remain_unknown() {
    for text in [
        "fixture:malformed",
        "fixture:foreign-update",
        "fixture:approval-unapplied",
    ] {
        let mut r = Rig::new(Driver::AcpV1).await;
        let id = r.create().await;
        let lease = r
            .lease(control_lease_target::Resource::Session(
                SessionLeaseTarget {
                    target: Some(r.target(&id)),
                },
            ))
            .await;
        let command = r.send(&id, lease.clone(), text).await;
        if text.ends_with("unapplied") {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            let approval = loop {
                let s = r
                    .service
                    .authority
                    .lock()
                    .unwrap()
                    .store
                    .snapshot(&id)
                    .unwrap();
                if let Some(pending_control::Control::Approval(a)) =
                    s.pending_controls.first().and_then(|p| p.control.clone())
                {
                    break a;
                }
                assert!(tokio::time::Instant::now() < deadline);
                tokio::time::sleep(Duration::from_millis(5)).await;
            };
            let resolve = r
                .submit(
                    remote_command::Body::ResolveApproval(ResolveApprovalCommand {
                        target: Some(r.target(&id)),
                        payload: Some(ResolveApproval {
                            approval_id: approval.approval_id,
                            upstream_request_id: approval.upstream_request_id,
                            request_revision: approval.request_revision,
                            content_digest: approval.content_digest,
                            decision: 1,
                        }),
                    }),
                    Some(lease),
                )
                .await;
            assert_eq!(
                r.terminal(&resolve).await.status,
                CommandStatus::UnknownOutcome as i32
            );
        }
        assert_eq!(
            r.terminal(&command).await.status,
            CommandStatus::UnknownOutcome as i32
        );
    }
}
