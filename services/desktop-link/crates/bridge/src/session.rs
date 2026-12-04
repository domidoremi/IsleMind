//! One bounded owner per Agent session. No upstream or network await holds the authority lock.
use crate::service::Service;
use anyhow::{ensure, Context, Result};
use desktop_link_adapter::host::{read_ipc, write_ipc};
use desktop_link_core::{
    authority::{Dispatch, ModelCatalog, Peer},
    new_id,
};
use desktop_link_protocol::*;
use prost::Message;
use std::{collections::HashMap, process::Stdio, sync::Arc};
use tokio::{
    io::AsyncReadExt,
    process::ChildStdin,
    sync::{mpsc, oneshot},
    time::{timeout, Duration},
};

#[derive(Clone)]
pub struct ActorHandle {
    pub normal: mpsc::Sender<ActorCommand>,
    pub stop: mpsc::Sender<ActorCommand>,
    pub observations: mpsc::Sender<ActorObservation>,
}

pub struct ActorObservation {
    pub peer: Peer,
    pub source: ReadUnknownObservation,
    pub expected: AdapterReconcile,
    pub reply: oneshot::Sender<Result<AdapterReconcileObservation>>,
}

struct PendingObservation {
    request: ActorObservation,
    deadline: tokio::time::Instant,
}

#[cfg(all(test, feature = "offline-tests"))]
mod approval_deadline_tests {
    use super::*;
    use desktop_link_adapter::profile::SignedProfile;
    use desktop_link_core::{
        authority::{Authority, Grant},
        store::Store,
        unix_ms,
    };
    use ed25519_dalek::{Signer, SigningKey};
    use sha2::{Digest, Sha256};

    #[derive(Clone, Copy)]
    enum ObservationPeer {
        Traced,
        InProgress,
        ExitOnTurnList,
    }

    struct Rig {
        service: Arc<Service>,
        peer: Peer,
        leases: std::sync::Mutex<HashMap<Vec<u8>, ControlLeaseProof>>,
        _directory: tempfile::TempDir,
    }
    impl Drop for Rig {
        fn drop(&mut self) {
            let _ = self.service.shutdown.send(true);
        }
    }
    impl Rig {
        fn new() -> Self {
            Self::with_observation_peer(None)
        }
        fn with_observation_peer(observation_peer: Option<ObservationPeer>) -> Self {
            let directory = tempfile::tempdir().unwrap();
            let target = std::path::PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap());
            let config_directory = directory.path().join("config");
            crate::offline::initialize(&config_directory, &target.join("debug")).unwrap();
            let mut config: crate::service::Config = serde_json::from_slice(
                &std::fs::read(config_directory.join("bridge.json")).unwrap(),
            )
            .unwrap();
            if let Some(observation_peer) = observation_peer {
                config.profiles.retain(|entry| entry.id == "offline-codex");
                let entry = config
                    .profiles
                    .iter()
                    .find(|entry| entry.id == "offline-codex")
                    .unwrap();
                let mut signed: SignedProfile =
                    serde_json::from_slice(&std::fs::read(&entry.signed_profile).unwrap()).unwrap();
                signed.profile.arguments = if matches!(
                    observation_peer,
                    ObservationPeer::InProgress
                ) {
                    let suffix = if cfg!(windows) { ".exe" } else { "" };
                    signed.profile.executable =
                        target.join(format!("debug/examples/native_gap_acceptance{suffix}"));
                    assert!(
                        signed.profile.executable.is_file(),
                        "build the existing native_gap_acceptance example for its synthetic inProgress peer"
                    );
                    signed.profile.executable_sha256 = hex::encode(Sha256::digest(
                        std::fs::read(&signed.profile.executable).unwrap(),
                    ));
                    vec!["--synthetic-peer".into()]
                } else {
                    let mut arguments = vec![
                        "--rpc-trace".into(),
                        directory
                            .path()
                            .join("observation-rpc.jsonl")
                            .to_str()
                            .unwrap()
                            .into(),
                    ];
                    if matches!(observation_peer, ObservationPeer::ExitOnTurnList) {
                        arguments.push("--exit-on-turn-list".into());
                    }
                    arguments
                };
                let signing = SigningKey::from_bytes(&[37; 32]);
                signed.signature = hex::encode(
                    signing
                        .sign(&serde_json::to_vec(&signed.profile).unwrap())
                        .to_bytes(),
                );
                std::fs::write(&entry.signed_profile, serde_json::to_vec(&signed).unwrap())
                    .unwrap();
                config.trusted_profile_key = hex::encode(signing.verifying_key().to_bytes());
            }
            let peer = Peer {
                device: "approval-deadline-fixture-phone".into(),
                epoch: new_id(),
                public_key: vec![3; 32],
            };
            let mut authority = Authority::new(
                Store::open(&directory.path().join("state"), &[21; 32], &[22; 32]).unwrap(),
                "approval-deadline-fixture-desktop".into(),
                new_id(),
            )
            .unwrap();
            authority
                .pair(
                    &peer,
                    &[Grant {
                        environment: config.projects[0].environment.clone(),
                        project: config.projects[0].id.clone(),
                        profile: "offline-codex".into(),
                        scope_revision: 1,
                        capability_revision: "offline-cap-1".into(),
                        permissions: (1..=7).collect(),
                    }],
                )
                .unwrap();
            Self {
                service: Service::new(authority, config).unwrap(),
                peer,
                leases: std::sync::Mutex::new(HashMap::new()),
                _directory: directory,
            }
        }
        fn snapshot(&self, session: &str) -> SessionSnapshot {
            self.service
                .authority
                .lock()
                .unwrap()
                .store
                .snapshot(session)
                .unwrap()
        }
        fn target(&self, session: &str) -> ExistingSessionTarget {
            let snapshot = self.snapshot(session);
            ExistingSessionTarget {
                device_id: "approval-deadline-fixture-desktop".into(),
                environment_id: snapshot.environment_id,
                project_id: snapshot.project_id,
                agent_instance_id: snapshot.agent_instance_id.unwrap(),
                session_id: snapshot.session_id,
                runtime_epoch: snapshot.runtime_epoch.unwrap(),
                expected_session_revision: snapshot.session_revision,
                scope_revision: snapshot.scope_revision,
                capability_revision: snapshot.capability_revision.unwrap(),
            }
        }
        async fn dispatch(&self, body: remote_command::Body) -> String {
            let resource = match &body {
                remote_command::Body::CreateSession(create) => {
                    control_lease_target::Resource::CreateScope(create.target.clone().unwrap())
                }
                remote_command::Body::SendMessage(send) => {
                    control_lease_target::Resource::Session(SessionLeaseTarget {
                        target: send.target.clone(),
                    })
                }
                remote_command::Body::ResolveApproval(approval) => {
                    control_lease_target::Resource::Session(SessionLeaseTarget {
                        target: approval.target.clone(),
                    })
                }
                _ => unreachable!(),
            };
            let create = matches!(body, remote_command::Body::CreateSession(_));
            let command = seal_command(RemoteCommand {
                command_id: new_id(),
                client_device_id: self.peer.device.clone(),
                pairing_epoch: self.peer.epoch.clone(),
                body: Some(body),
                ..Default::default()
            });
            let dispatch = {
                let mut authority = self.service.authority.lock().unwrap();
                let target = ControlLeaseTarget {
                    resource: Some(resource),
                };
                // Session revisions change while a lease still owns the same
                // session, so retain its proof rather than reacquiring it.
                let key = if let Some(control_lease_target::Resource::Session(session)) =
                    &target.resource
                {
                    session
                        .target
                        .as_ref()
                        .unwrap()
                        .session_id
                        .as_bytes()
                        .to_vec()
                } else {
                    target.encode_to_vec()
                };
                let mut leases = self.leases.lock().unwrap();
                let proof = if let Some(proof) = leases.get(&key) {
                    proof.clone()
                } else {
                    let lease = authority
                        .acquire(
                            &self.peer,
                            &AcquireControlLease {
                                request_id: new_id(),
                                target: Some(target),
                                request_nonce: vec![7; 16],
                            },
                            unix_ms(),
                        )
                        .unwrap();
                    let proof = ControlLeaseProof {
                        lease_id: lease.lease_id,
                        lease_generation: lease.lease_generation,
                    };
                    leases.insert(key, proof.clone());
                    proof
                };
                let admission = authority
                    .admit(
                        &self.peer,
                        &SubmitRemoteCommand {
                            command: Some(command.clone()),
                            lease_proof: Some(proof),
                            request_nonce: vec![8; 16],
                        },
                        unix_ms(),
                    )
                    .unwrap();
                assert!(
                    matches!(admission, desktop_link_core::authority::Admission::New(receipt) if receipt.status == CommandStatus::Accepted as i32)
                );
                authority.dispatch(&self.peer, &command.command_id).unwrap()
            };
            if create {
                let actor = spawn_actor(self.service.clone(), self.peer.clone(), dispatch.clone())
                    .await
                    .unwrap();
                self.service
                    .actors
                    .lock()
                    .await
                    .insert(dispatch.session.clone(), actor);
            } else {
                // Native fixture approvals stay disabled in the public catalog. Test
                // the actor contract after the same authority admission and barrier.
                let actor = self
                    .service
                    .actors
                    .lock()
                    .await
                    .get(&dispatch.session)
                    .unwrap()
                    .clone();
                actor
                    .normal
                    .send(ActorCommand {
                        peer: self.peer.clone(),
                        dispatch,
                    })
                    .await
                    .unwrap();
            }
            command.command_id
        }
        fn receipt(&self, command: &str) -> CommandReceipt {
            self.service
                .authority
                .lock()
                .unwrap()
                .store
                .receipt(&self.peer.device, &self.peer.epoch, command)
                .unwrap()
                .unwrap()
        }
        async fn terminal(&self, command: &str) -> CommandReceipt {
            timeout(Duration::from_secs(24), async {
                loop {
                    let receipt = self.receipt(command);
                    if receipt.status >= CommandStatus::Succeeded as i32 {
                        return receipt;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        }
    }

    async fn unknown_observation_rig() -> (Rig, String, ReadUnknownObservation) {
        let rig = Rig::new();
        let project = &rig.service.config.projects[0];
        let create = rig
            .dispatch(remote_command::Body::CreateSession(CreateSessionCommand {
                target: Some(CreateSessionTarget {
                    device_id: "approval-deadline-fixture-desktop".into(),
                    environment_id: project.environment.clone(),
                    project_id: project.id.clone(),
                    agent_profile_id: "offline-codex".into(),
                    scope_revision: 1,
                    capability_revision: "offline-cap-1".into(),
                }),
                payload: Some(CreateSession {}),
            }))
            .await;
        let session = rig.terminal(&create).await.session_id.unwrap();
        let send = rig
            .dispatch(remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(rig.target(&session)),
                payload: Some(SendMessage {
                    text: "fixture:unknown-observation".into(),
                    expected_model_revision: rig
                        .snapshot(&session)
                        .model_configuration
                        .unwrap()
                        .model_revision,
                    position: Some(send_message::Position::FirstTurn(InitialTurn {})),
                }),
            }))
            .await;
        let receipt = rig.terminal(&send).await;
        assert_eq!(receipt.status, CommandStatus::UnknownOutcome as i32);
        let request = ReadUnknownObservation {
            command_id: send,
            command_digest: receipt.command_digest,
            target_digest: receipt.target_digest,
            blocker_id: receipt.blocker_id.unwrap(),
            request_nonce: vec![9; 16],
        };
        (rig, session, request)
    }

    async fn trusted_target_observation_rig(
        peer: ObservationPeer,
        missing: bool,
    ) -> (Rig, String, ReadUnknownObservation) {
        let rig = Rig::with_observation_peer(Some(peer));
        let running = matches!(peer, ObservationPeer::InProgress);
        let project = &rig.service.config.projects[0];
        let create = rig
            .dispatch(remote_command::Body::CreateSession(CreateSessionCommand {
                target: Some(CreateSessionTarget {
                    device_id: "approval-deadline-fixture-desktop".into(),
                    environment_id: project.environment.clone(),
                    project_id: project.id.clone(),
                    agent_profile_id: "offline-codex".into(),
                    scope_revision: 1,
                    capability_revision: "offline-cap-1".into(),
                }),
                payload: Some(CreateSession {}),
            }))
            .await;
        let session = rig.terminal(&create).await.session_id.unwrap();
        let target = rig.target(&session);
        let command = seal_command(RemoteCommand {
            command_id: new_id(),
            client_device_id: rig.peer.device.clone(),
            pairing_epoch: rig.peer.epoch.clone(),
            body: Some(remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(target.clone()),
                payload: Some(SendMessage {
                    text: "Seeded offline original; observation must not dispatch this".into(),
                    expected_model_revision: rig
                        .snapshot(&session)
                        .model_configuration
                        .unwrap()
                        .model_revision,
                    position: Some(send_message::Position::FirstTurn(InitialTurn {})),
                }),
            })),
            ..Default::default()
        });
        // Seed only the lost-operation boundary through Authority, not an Actor
        // write. Its persisted native refs are the trusted lookup target; the
        // observation still crosses the production Actor/Adapter/Host paths;
        // only the upstream response is synthetic.
        let receipt = {
            let mut authority = rig.service.authority.lock().unwrap();
            let lease = authority
                .acquire(
                    &rig.peer,
                    &AcquireControlLease {
                        request_id: new_id(),
                        target: Some(ControlLeaseTarget {
                            resource: Some(control_lease_target::Resource::Session(
                                SessionLeaseTarget {
                                    target: Some(target.clone()),
                                },
                            )),
                        }),
                        request_nonce: vec![7; 16],
                    },
                    unix_ms(),
                )
                .unwrap();
            authority
                .admit(
                    &rig.peer,
                    &SubmitRemoteCommand {
                        command: Some(command.clone()),
                        lease_proof: Some(ControlLeaseProof {
                            lease_id: lease.lease_id,
                            lease_generation: lease.lease_generation,
                        }),
                        request_nonce: vec![8; 16],
                    },
                    unix_ms(),
                )
                .unwrap();
            let dispatch = authority.dispatch(&rig.peer, &command.command_id).unwrap();
            authority
                .record_adapter_refs(
                    &rig.peer,
                    &AdapterReply {
                        session_id: session.clone(),
                        runtime_epoch: target.runtime_epoch,
                        command_id: command.command_id.clone(),
                        dispatch_attempt_id: dispatch.attempt.clone(),
                        upstream_session_id: if running {
                            "gap-native-thread"
                        } else {
                            "fixture-thread"
                        }
                        .into(),
                        upstream_operation_id: "fixture-original-rpc".into(),
                        upstream_turn_id: Some(
                            if missing {
                                "missing-original-turn"
                            } else if running {
                                "gap-native-turn"
                            } else {
                                "original-turn"
                            }
                            .into(),
                        ),
                        ..Default::default()
                    },
                )
                .unwrap();
            authority
                .complete(
                    &rig.peer,
                    &command.command_id,
                    &dispatch.attempt,
                    CommandStatus::UnknownOutcome,
                    None,
                )
                .unwrap()
        };
        let request = ReadUnknownObservation {
            command_id: command.command_id,
            command_digest: receipt.command_digest,
            target_digest: receipt.target_digest,
            blocker_id: receipt.blocker_id.unwrap(),
            request_nonce: vec![9; 16],
        };
        (rig, session, request)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn trusted_unknown_target_pages_preserve_ledger_barrier_and_actor() {
        for (peer, missing) in [
            (ObservationPeer::Traced, false),
            (ObservationPeer::InProgress, false),
            (ObservationPeer::Traced, true),
        ] {
            let running = matches!(peer, ObservationPeer::InProgress);
            let (rig, session, request) = trusted_target_observation_rig(peer, missing).await;
            let request_id = new_id();
            let (expected, revision, snapshot, receipt, command, refs) = {
                let authority = rig.service.authority.lock().unwrap();
                let expected = authority
                    .prepare_unknown_observation(&rig.peer, &request, &request_id)
                    .unwrap();
                let refs = authority
                    .store
                    .native_refs(
                        &rig.peer.device,
                        &rig.peer.epoch,
                        &request.command_id,
                        &expected.dispatch_attempt_id,
                    )
                    .unwrap();
                (
                    expected,
                    authority.store.revision().unwrap(),
                    authority.store.snapshot(&session).unwrap(),
                    authority
                        .store
                        .receipt(&rig.peer.device, &rig.peer.epoch, &request.command_id)
                        .unwrap(),
                    authority
                        .store
                        .command(&rig.peer.device, &rig.peer.epoch, &request.command_id)
                        .unwrap(),
                    refs,
                )
            };
            assert!(expected.upstream_turn_id.is_some());
            let actor = rig.service.actors.lock().await[&session].clone();
            let trace_path = rig._directory.path().join("observation-rpc.jsonl");
            let trace_before = (!running).then(|| std::fs::read(&trace_path).unwrap());
            let result = timeout(
                Duration::from_secs(10),
                rig.service.handle(
                    &rig.peer,
                    ClientRequest {
                        request: Some(client_request::Request::ReadUnknownObservation(
                            request.clone(),
                        )),
                    },
                ),
            )
            .await
            .unwrap()
            .unwrap();
            let Some(bridge_message::Message::UnknownCommandObservation(result)) = result.message
            else {
                panic!("dedicated target observation required")
            };
            assert_eq!(result.request_nonce, request.request_nonce);
            let observation = result.observation.unwrap();
            let mut actual_expected = expected.clone();
            actual_expected.request_id = observation.request.as_ref().unwrap().request_id.clone();
            assert_eq!(observation.request.as_ref(), Some(&actual_expected));
            assert_eq!(
                observation.result,
                adapter_reconcile_observation::Result::MetadataObserved as i32
            );
            assert_eq!(observation.scanned_pages, 1);
            assert_eq!(observation.scanned_turns, 1);
            assert_eq!(observation.turn_evidence_digest.len(), 32);
            assert!(!observation.page_limit_reached);
            assert_eq!(
                observation.turn_result,
                if missing {
                    adapter_reconcile_observation::TurnResult::NotObserved as i32
                } else {
                    adapter_reconcile_observation::TurnResult::Observed as i32
                }
            );
            assert_eq!(
                observation.turn_id,
                (!missing).then(|| expected.upstream_turn_id.clone().unwrap())
            );
            assert_eq!(
                observation.turn_status,
                if missing {
                    ""
                } else if running {
                    "inProgress"
                } else {
                    "completed"
                }
            );
            {
                let authority = rig.service.authority.lock().unwrap();
                authority
                    .validate_unknown_observation(
                        &rig.peer,
                        &request,
                        &actual_expected,
                        &observation,
                    )
                    .unwrap();
                assert_eq!(authority.store.revision().unwrap(), revision);
                assert_eq!(authority.store.snapshot(&session).unwrap(), snapshot);
                assert_eq!(
                    authority
                        .store
                        .receipt(&rig.peer.device, &rig.peer.epoch, &request.command_id)
                        .unwrap(),
                    receipt
                );
                assert_eq!(
                    authority
                        .store
                        .command(&rig.peer.device, &rig.peer.epoch, &request.command_id)
                        .unwrap(),
                    command
                );
                assert_eq!(
                    authority
                        .store
                        .native_refs(
                            &rig.peer.device,
                            &rig.peer.epoch,
                            &request.command_id,
                            &expected.dispatch_attempt_id,
                        )
                        .unwrap(),
                    refs
                );
                // Preparation requires status UNKNOWN, barrier=1 and no
                // resolution in the ledger; equality also protects its attempt.
                assert_eq!(
                    authority
                        .prepare_unknown_observation(&rig.peer, &request, &request_id)
                        .unwrap(),
                    expected
                );
            }
            let actors = rig.service.actors.lock().await;
            assert_eq!(actors.len(), 1);
            assert!(actors[&session].normal.same_channel(&actor.normal));
            assert!(actors[&session]
                .observations
                .same_channel(&actor.observations));
            drop(actors);
            if let Some(before) = trace_before {
                assert_traced_observation_reads(&trace_path, &before, true);
            }
        }
    }

    fn assert_traced_observation_reads(path: &std::path::Path, before: &[u8], turn_reply: bool) {
        let after = std::fs::read(path).unwrap();
        assert!(after.starts_with(before));
        let rows: Vec<serde_json::Value> = after[before.len()..]
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();
        assert_eq!(rows.len(), if turn_reply { 4 } else { 3 });
        assert_eq!(rows[0]["direction"], "to_fixture");
        assert_eq!(rows[0]["message"]["method"], "thread/read");
        assert_eq!(
            rows[0]["message"]["params"],
            serde_json::json!({"threadId":"fixture-thread","includeTurns":false})
        );
        assert_eq!(rows[1]["direction"], "from_fixture");
        assert_eq!(rows[1]["message"]["id"], rows[0]["message"]["id"]);
        assert_eq!(rows[2]["direction"], "to_fixture");
        assert_eq!(rows[2]["message"]["method"], "thread/turns/list");
        assert_eq!(
            rows[2]["message"]["params"],
            serde_json::json!({"threadId":"fixture-thread","cursor":null,"limit":20,"sortDirection":"desc","itemsView":"notLoaded"})
        );
        if turn_reply {
            assert_eq!(rows[3]["direction"], "from_fixture");
            assert_eq!(rows[3]["message"]["id"], rows[2]["message"]["id"]);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn upstream_exit_during_unknown_turn_read_preserves_barrier() {
        let (rig, session, request) =
            trusted_target_observation_rig(ObservationPeer::ExitOnTurnList, false).await;
        let trace_path = rig._directory.path().join("observation-rpc.jsonl");
        let trace_before = std::fs::read(&trace_path).unwrap();
        let actor = rig.service.actors.lock().await[&session].clone();
        let receipt = rig.receipt(&request.command_id);
        let request_id = new_id();
        let expected = rig
            .service
            .authority
            .lock()
            .unwrap()
            .prepare_unknown_observation(&rig.peer, &request, &request_id)
            .unwrap();

        let result = timeout(
            Duration::from_secs(10),
            rig.service.handle(
                &rig.peer,
                ClientRequest {
                    request: Some(client_request::Request::ReadUnknownObservation(
                        request.clone(),
                    )),
                },
            ),
        )
        .await
        .expect("upstream exit must not hang the read")
        .unwrap();
        let Some(bridge_message::Message::UnknownCommandObservation(result)) = result.message
        else {
            panic!("dedicated target observation required");
        };
        assert_eq!(result.request_nonce, request.request_nonce);
        let observation = result.observation.unwrap();
        let mut expected_reply = expected.clone();
        expected_reply.request_id = observation.request.as_ref().unwrap().request_id.clone();
        assert_eq!(
            observation,
            AdapterReconcileObservation {
                request: Some(expected_reply),
                result: adapter_reconcile_observation::Result::Unavailable as i32,
                turn_result: adapter_reconcile_observation::TurnResult::Unavailable as i32,
                ..Default::default()
            }
        );
        assert!(
            actor.observations.is_closed(),
            "upstream EOF reached the actor"
        );
        assert_traced_observation_reads(&trace_path, &trace_before, false);
        assert_eq!(rig.receipt(&request.command_id), receipt);
        // A new prepare succeeds only if the same unresolved barrier still exists.
        assert_eq!(
            rig.service
                .authority
                .lock()
                .unwrap()
                .prepare_unknown_observation(&rig.peer, &request, &request_id)
                .unwrap(),
            expected
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn existing_actor_reads_unknown_metadata_without_resolving_or_replaying() {
        let (rig, session, request) = unknown_observation_rig().await;
        let before = rig.snapshot(&session);
        let receipt = rig.receipt(&request.command_id);
        let result = rig
            .service
            .handle(
                &rig.peer,
                ClientRequest {
                    request: Some(client_request::Request::ReadUnknownObservation(
                        request.clone(),
                    )),
                },
            )
            .await
            .unwrap();
        let Some(bridge_message::Message::UnknownCommandObservation(result)) = result.message
        else {
            panic!("dedicated observation required")
        };
        assert_eq!(result.request_nonce, request.request_nonce);
        let observation = result.observation.unwrap();
        assert_eq!(
            observation.result,
            adapter_reconcile_observation::Result::MetadataObserved as i32
        );
        assert_eq!(observation.thread_status, "idle");
        assert_eq!(
            observation.turn_result,
            adapter_reconcile_observation::TurnResult::NotRequested as i32
        );
        assert_eq!(rig.snapshot(&session), before);
        assert_eq!(rig.receipt(&request.command_id), receipt);
        assert_eq!(rig.service.actors.lock().await.len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unknown_read_without_an_actor_is_unavailable_and_does_not_spawn() {
        let (rig, session, request) = unknown_observation_rig().await;
        rig.service.actors.lock().await.remove(&session);
        let before = rig.snapshot(&session);
        let result = rig
            .service
            .handle(
                &rig.peer,
                ClientRequest {
                    request: Some(client_request::Request::ReadUnknownObservation(
                        request.clone(),
                    )),
                },
            )
            .await
            .unwrap();
        let Some(bridge_message::Message::UnknownCommandObservation(result)) = result.message
        else {
            panic!("dedicated observation required")
        };
        let observation = result.observation.unwrap();
        assert_eq!(
            observation.result,
            adapter_reconcile_observation::Result::Unavailable as i32
        );
        assert!(observation.evidence_digest.is_empty());
        assert_eq!(
            observation.turn_result,
            adapter_reconcile_observation::TurnResult::NotRequested as i32
        );
        assert!(rig.service.actors.lock().await.is_empty());
        assert_eq!(rig.snapshot(&session), before);
        assert_eq!(
            rig.receipt(&request.command_id).status,
            CommandStatus::UnknownOutcome as i32
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn native_approved_command_runs_past_application_evidence_deadline() {
        let rig = Rig::new();
        let project = &rig.service.config.projects[0];
        let create = rig
            .dispatch(remote_command::Body::CreateSession(CreateSessionCommand {
                target: Some(CreateSessionTarget {
                    device_id: "approval-deadline-fixture-desktop".into(),
                    environment_id: project.environment.clone(),
                    project_id: project.id.clone(),
                    agent_profile_id: "offline-codex".into(),
                    scope_revision: 1,
                    capability_revision: "offline-cap-1".into(),
                }),
                payload: Some(CreateSession {}),
            }))
            .await;
        let created = rig.terminal(&create).await;
        assert_eq!(created.status, CommandStatus::Succeeded as i32);
        let session = created.session_id.unwrap();
        let send = rig
            .dispatch(remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(rig.target(&session)),
                payload: Some(SendMessage {
                    text: "fixture:native-approval-long".into(),
                    expected_model_revision: rig
                        .snapshot(&session)
                        .model_configuration
                        .unwrap()
                        .model_revision,
                    position: Some(send_message::Position::FirstTurn(InitialTurn {})),
                }),
            }))
            .await;
        let approval = timeout(Duration::from_secs(5), async {
            loop {
                if let Some(approval) = rig
                    .snapshot(&session)
                    .pending_controls
                    .into_iter()
                    .find_map(|control| match control.control {
                        Some(pending_control::Control::Approval(approval)) => Some(approval),
                        _ => None,
                    })
                {
                    break approval;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let started = tokio::time::Instant::now();
        let answer = rig
            .dispatch(remote_command::Body::ResolveApproval(
                ResolveApprovalCommand {
                    target: Some(rig.target(&session)),
                    payload: Some(ResolveApproval {
                        approval_id: approval.approval_id,
                        upstream_request_id: approval.upstream_request_id,
                        request_revision: approval.request_revision,
                        content_digest: approval.content_digest,
                        decision: resolve_approval::Decision::AllowOnce as i32,
                    }),
                },
            ))
            .await;
        tokio::time::sleep(Duration::from_secs(16)).await;
        assert_eq!(rig.receipt(&answer).status, CommandStatus::Running as i32, "accepted approval must remain running while its attributable command executes beyond 15 seconds");
        assert_eq!(rig.snapshot(&session).unresolved_unknown_count, 0);
        assert!(
            !rig.snapshot(&session).pending_controls.is_empty(),
            "execution acceptance is not a terminal approval result"
        );
        std::fs::write(
            rig.service.config.projects[0]
                .directory
                .join("approval-command-complete"),
            b"complete fixture command",
        )
        .unwrap();
        assert_eq!(
            rig.terminal(&answer).await.status,
            CommandStatus::Succeeded as i32
        );
        assert!(started.elapsed() >= Duration::from_secs(16));
        assert_eq!(
            rig.terminal(&send).await.status,
            CommandStatus::Succeeded as i32
        );
        assert!(rig.snapshot(&session).pending_controls.is_empty());
    }

    #[test]
    fn execution_acceptance_is_scoped_to_the_original_allow_once_request() {
        let command = RemoteCommand {
            body: Some(remote_command::Body::ResolveApproval(
                ResolveApprovalCommand {
                    target: Some(ExistingSessionTarget {
                        session_id: "session".into(),
                        runtime_epoch: "epoch".into(),
                        ..Default::default()
                    }),
                    payload: Some(ResolveApproval {
                        upstream_request_id: "request".into(),
                        decision: resolve_approval::Decision::AllowOnce as i32,
                        ..Default::default()
                    }),
                },
            )),
            ..Default::default()
        };
        let reply = AdapterReply {
            session_id: "session".into(),
            runtime_epoch: "epoch".into(),
            upstream_operation_id: "request".into(),
            upstream_session_id: "thread".into(),
            upstream_turn_id: Some("turn".into()),
            ..Default::default()
        };
        assert!(validate_approval_execution_ack(&reply, &command).is_ok());
        for field in 0..6 {
            let mut wrong = reply.clone();
            match field {
                0 => wrong.session_id = "other".into(),
                1 => wrong.runtime_epoch = "other".into(),
                2 => wrong.upstream_operation_id = "other".into(),
                3 => wrong.upstream_session_id.clear(),
                4 => wrong.upstream_turn_id = None,
                _ => {
                    wrong.evidence = Some(adapter_reply::Evidence::ControlApplied(
                        AdapterControlApplied {},
                    ))
                }
            }
            assert!(validate_approval_execution_ack(&wrong, &command).is_err());
        }
        let mut denial = command.clone();
        let Some(remote_command::Body::ResolveApproval(approval)) = denial.body.as_mut() else {
            unreachable!()
        };
        approval.payload.as_mut().unwrap().decision = resolve_approval::Decision::Deny as i32;
        assert!(validate_approval_execution_ack(&reply, &denial).is_err());
        assert!(validate_approval_execution_ack(&reply, &RemoteCommand::default()).is_err());
    }
}
#[derive(Clone)]
pub struct ActorCommand {
    pub peer: Peer,
    pub dispatch: Dispatch,
}
struct CatalogRead {
    observation: AdapterModelObservation,
    catalogs: Vec<AdapterModelSelectorCatalog>,
    index: usize,
    request: String,
    finished: Option<ActorCommand>,
}
struct Actor {
    service: Arc<Service>,
    session: String,
    epoch: String,
    active: HashMap<String, ActorCommand>,
    evidence_deadlines: HashMap<String, tokio::time::Instant>,
    catalog: Option<CatalogRead>,
    observations: HashMap<String, PendingObservation>,
    #[cfg(all(windows, feature = "conformance-trace"))]
    engineering_ipc: Option<crate::engineering_ipc::EngineeringIpc>,
}

#[cfg(test)]
mod model_report_updates {
    use super::*;
    use desktop_link_core::{authority::Authority, store::Store};

    #[test]
    fn live_model_report_publishes_the_updated_session_snapshot() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let mut authority = Authority::new(
            Store::open(&directory.path().join("state"), &[21; 32], &[22; 32])?,
            "model-report-bridge".into(),
            new_id(),
        )?;
        let binding = TurnModelBinding {
            model_revision: 3,
            selection_digest: vec![1; 32],
            ..Default::default()
        };
        authority.save_new_session(&SessionSnapshot {
            session_id: "model-report-session".into(),
            runtime_epoch: Some("model-report-epoch".into()),
            active_turn_id: Some("model-report-turn".into()),
            state: session_snapshot::State::Running as i32,
            session_revision: 5,
            active_turn_model_binding: Some(binding.clone()),
            active_turn_model_report: Some(TurnModelReport {
                kind: turn_model_report::Kind::TurnModelReportNotReported as i32,
                ..Default::default()
            }),
            ..Default::default()
        })?;
        let service = Service::new(
            authority,
            crate::service::Config {
                adapter_executable: std::env::current_exe()?,
                trusted_profile_key: hex::encode([3; 32]),
                offline_test: true,
                conformance_test: false,
                projects: vec![],
                profiles: vec![],
            },
        )?;
        let mut updates = service.updates.subscribe();
        let actor = Actor {
            service,
            session: "model-report-session".into(),
            epoch: "model-report-epoch".into(),
            active: HashMap::new(),
            evidence_deadlines: HashMap::new(),
            catalog: None,
            observations: HashMap::new(),
            #[cfg(all(windows, feature = "conformance-trace"))]
            engineering_ipc: None,
        };
        let report = TurnModelReport {
            kind: turn_model_report::Kind::TurnModelReportAutoRoute as i32,
            model_display_id: "fixture-routing-target".into(),
            ..Default::default()
        };
        let runtime_output = |turn_id: &str| AdapterRuntimeOutput {
            session_id: actor.session.clone(),
            runtime_epoch: actor.epoch.clone(),
            event: Some(RuntimeEvent {
                first_runtime_seq: 1,
                runtime_seq: 1,
                event: Some(runtime_event::Event::TurnModelReported(
                    TurnModelReportedEvent {
                        turn_id: turn_id.into(),
                        report: Some(report.clone()),
                        source_evidence_digest: vec![9; 32],
                    },
                )),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(actor
            .receive_runtime_output(runtime_output("previous-turn"))
            .is_err());
        assert!(matches!(
            updates.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));

        actor.receive_runtime_output(runtime_output("model-report-turn"))?;
        assert!(matches!(updates.try_recv()?.message,
            Some(bridge_message::Message::RuntimeEvents(batch)) if batch.first_runtime_seq == 1 && batch.events.len() == 1));
        let Some(bridge_message::Message::SessionSnapshot(snapshot)) = updates
            .try_recv()
            .context("model report must notify subscribers without a session refresh")?
            .message
        else {
            anyhow::bail!("expected updated session snapshot");
        };
        assert_eq!(snapshot.active_turn_model_report, Some(report));
        assert_eq!(snapshot.active_turn_model_binding, Some(binding));
        assert_eq!(
            snapshot.active_turn_id.as_deref(),
            Some("model-report-turn")
        );
        assert_eq!(snapshot.session_revision, 6);
        assert_eq!(snapshot.state, session_snapshot::State::Running as i32);
        Ok(())
    }
}

pub async fn spawn_actor(
    service: Arc<Service>,
    peer: Peer,
    dispatch: Dispatch,
) -> Result<ActorHandle> {
    let (normal, normal_rx) = mpsc::channel(32);
    let (stop, stop_rx) = mpsc::channel(4);
    let (observations, observations_rx) = mpsc::channel(8);
    let epoch = service
        .authority
        .lock()
        .unwrap()
        .store
        .snapshot(&dispatch.session)?
        .runtime_epoch
        .context("session epoch")?;
    let first = ActorCommand { peer, dispatch };
    let mut actor = Actor {
        session: first.dispatch.session.clone(),
        epoch,
        service,
        active: HashMap::from([(first.dispatch.command.command_id.clone(), first.clone())]),
        evidence_deadlines: HashMap::from([(
            first.dispatch.command.command_id.clone(),
            tokio::time::Instant::now() + Duration::from_secs(25),
        )]),
        catalog: None,
        observations: HashMap::new(),
        #[cfg(all(windows, feature = "conformance-trace"))]
        engineering_ipc: None,
    };
    tokio::spawn(async move {
        if let Err(error) = actor.run(first, normal_rx, stop_rx, observations_rx).await {
            if actor.service.config.conformance_test {
                eprintln!("desktop-link actor conformance: {error:#}");
            }
            actor.fence();
        }
    });
    Ok(ActorHandle {
        normal,
        stop,
        observations,
    })
}
impl Actor {
    fn publish_snapshot(&self) -> Result<()> {
        let snapshot = self
            .service
            .authority
            .lock()
            .unwrap()
            .store
            .snapshot(&self.session)?;
        let _ = self.service.updates.send(BridgeMessage {
            message: Some(bridge_message::Message::SessionSnapshot(Box::new(snapshot))),
        });
        Ok(())
    }
    fn fence(&mut self) {
        let mut a = self.service.authority.lock().unwrap();
        let _ = a.fence_session(&self.session);
        drop(a);
        let _ = self.publish_snapshot();
    }
    async fn run(
        &mut self,
        first: ActorCommand,
        mut normal: mpsc::Receiver<ActorCommand>,
        mut stop: mpsc::Receiver<ActorCommand>,
        mut observations: mpsc::Receiver<ActorObservation>,
    ) -> Result<()> {
        let remote_command::Body::CreateSession(create) =
            first.dispatch.command.body.as_ref().context("create")?
        else {
            anyhow::bail!("actor must start with create");
        };
        let target = create.target.as_ref().context("target")?;
        let project = self
            .service
            .config
            .projects
            .iter()
            .find(|p| {
                p.environment == target.environment_id
                    && p.id == target.project_id
                    && p.scope_revision == target.scope_revision
            })
            .context("project removed")?
            .clone();
        let profile = self
            .service
            .config
            .profiles
            .iter()
            .find(|p| {
                p.id == target.agent_profile_id
                    && p.capability_revision == target.capability_revision
            })
            .context("profile removed")?
            .clone();
        let cwd = std::fs::canonicalize(&project.directory)
            .context("canonical project directory")?
            .to_string_lossy()
            .into_owned();
        let mut command = tokio::process::Command::new(&self.service.config.adapter_executable);
        #[cfg(all(windows, feature = "conformance-trace"))]
        let pinned_image = self
            .service
            .startup_evidence
            .as_ref()
            .map(|_| crate::adapter_image::pin(&self.service.config.adapter_executable))
            .transpose()?;
        desktop_link_adapter::supervision::parent_death_signal(&mut command);
        command
            .arg(&profile.signed_profile)
            .arg(&self.service.config.trusted_profile_key);
        if self.service.config.offline_test {
            command.arg("--offline-test");
        }
        if self.service.config.conformance_test {
            command.arg("--conformance-test");
        }
        command
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let verified = self
            .service
            .verified_profiles
            .get(&profile.id)
            .context("verified profile")?;
        crate::service::host_environment(&mut command, verified);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn().context("start signed Adapter Host")?;
        let mut stdin = child.stdin.take().context("adapter input")?;
        let mut stdout = child.stdout.take().context("adapter output")?;
        let mut stderr = child.stderr.take().context("adapter diagnostic stream")?;
        let conformance = self.service.config.conformance_test;
        let diagnostics = tokio::spawn(async move {
            let mut bytes = [0; 4096];
            let mut remaining = 4096;
            while let Ok(n) = stderr.read(&mut bytes).await {
                if n == 0 {
                    break;
                }
                if conformance && remaining > 0 {
                    let length = n.min(remaining);
                    eprint!("{}", String::from_utf8_lossy(&bytes[..length]));
                    remaining -= length;
                }
            }
        });
        let (tx, mut output) = mpsc::channel(128);
        // Dedicated frame reader: cancellation of a select branch must never eat half an IPC frame.
        let reader = tokio::spawn(async move {
            while let Ok(value) = read_ipc(&mut stdout).await {
                if tx.send(value).await.is_err() {
                    break;
                }
            }
        });
        let mut shutdown = self.service.shutdown.subscribe();
        let result:Result<()>=async {
            let hello=timeout(Duration::from_secs(20),output.recv()).await?.context("adapter closed during hello")?;
            let Some(adapter_envelope::Body::Hello(hello))=hello.body else{anyhow::bail!("adapter hello required");};
            ensure!(hello.protocol_major==1 && hello.protocol_minor==0 && hello.schema_fingerprint==schema_fingerprint(),"adapter protocol mismatch");
            ensure!(hello.runtime_version==profile.runtime_version,"profile version mismatch");
            #[cfg(all(windows, feature = "conformance-trace"))]
            let mut startup_image = pinned_image.map(|image| crate::adapter_image::identify(image, &mut child)).transpose()?;
            write_ipc(&mut stdin,AdapterEnvelope{body:Some(adapter_envelope::Body::HelloAck(AdapterHelloAck{protocol_major:1,protocol_minor:0,schema_fingerprint:schema_fingerprint(),host_id:new_id(),runtime_epoch:self.epoch.clone()}))}).await?;
            write_ipc(&mut stdin,AdapterEnvelope{body:Some(adapter_envelope::Body::OpenSession(AdapterOpenSession{session_id:self.session.clone(),environment_id:target.environment_id.clone(),project_id:target.project_id.clone(),agent_profile_id:target.agent_profile_id.clone(),scope_revision:target.scope_revision,canonical_working_directory:cwd,command_id:first.dispatch.command.command_id.clone(),dispatch_attempt_id:first.dispatch.attempt.clone(),runtime_epoch:self.epoch.clone()}))}).await?;
            let mut watchdog=tokio::time::interval(Duration::from_millis(250));
            loop {
                tokio::select! {biased;
                    _=shutdown.changed()=>break,
                    _=watchdog.tick()=>{
                        self.observations.retain(|_, read| !read.request.reply.is_closed() && read.deadline > tokio::time::Instant::now());
                        ensure!(!self.evidence_deadlines.values().any(|v|*v<=tokio::time::Instant::now()),"upstream application evidence deadline expired");
                    }
                    value=stop.recv()=>{let Some(value)=value else{break;};
                        // A stop can overtake text output, but its original turn must reach the
                        // ordered IPC pipe first if the normal queue has not been drained yet.
                        if !self.active.values().any(|c|c.dispatch.turn.is_some()){
                            if let Ok(original)=normal.try_recv(){self.send_command(&mut stdin,original).await?;}
                        }
                        self.send_command(&mut stdin,value).await?;
                    }
                    value=output.recv()=>{
                        let value = value.context("adapter process lost")?;
                        #[cfg(all(windows, feature = "conformance-trace"))]
                        let ready = startup_image.is_some() && matches!(&value.body,
                            Some(adapter_envelope::Body::Reply(reply)) if reply.command_id == first.dispatch.command.command_id
                                && reply.outcome == adapter_reply::Outcome::UpstreamState as i32
                                && matches!(&reply.evidence, Some(adapter_reply::Evidence::SessionReady(_))));
                        self.receive(&mut stdin,value).await?;
                        #[cfg(all(windows, feature = "conformance-trace"))]
                        if ready {
                            self.service.startup_evidence.as_ref().unwrap().write(
                                startup_image.take().unwrap(), &profile.id, &self.session, &self.epoch,
                                &first.dispatch.command.command_id, &first.dispatch.attempt,
                            )?;
                        }
                    }
                    Some(value)=observations.recv()=>{self.send_observation(&mut stdin,value).await?;}
                    value=normal.recv()=>{let Some(value)=value else{break;};self.send_command(&mut stdin,value).await?;}
                }
            }
            Ok(())
        }.await;
        // Reap before dropping the owner. Windows Job Objects also close the entire child subtree.
        let _ = child.kill().await;
        let _ = child.wait().await;
        reader.abort();
        diagnostics.abort();
        result
    }
    async fn send_observation(
        &mut self,
        stdin: &mut ChildStdin,
        request: ActorObservation,
    ) -> Result<()> {
        let valid = (|| -> Result<()> {
            ensure!(
                self.observations.len() < 8 && !request.reply.is_closed(),
                "observation queue full or cancelled"
            );
            ensure!(
                request.expected.session_id == self.session
                    && request.expected.runtime_epoch == self.epoch,
                "observation actor binding"
            );
            let expected = self
                .service
                .authority
                .lock()
                .unwrap()
                .prepare_unknown_observation(
                    &request.peer,
                    &request.source,
                    &request.expected.request_id,
                )?;
            ensure!(
                expected == request.expected,
                "observation authorization changed"
            );
            Ok(())
        })();
        if let Err(error) = valid {
            let _ = request.reply.send(Err(error));
            return Ok(());
        }
        let message = AdapterEnvelope {
            body: Some(adapter_envelope::Body::Reconcile(request.expected.clone())),
        };
        self.observations.insert(
            request.expected.request_id.clone(),
            PendingObservation {
                request,
                deadline: tokio::time::Instant::now() + Duration::from_secs(6),
            },
        );
        write_ipc(stdin, message).await
    }
    async fn send_command(&mut self, stdin: &mut ChildStdin, c: ActorCommand) -> Result<()> {
        let operation = match c.dispatch.command.body.as_ref().context("operation")? {
            remote_command::Body::SendMessage(v) => {
                adapter_command::Operation::SendMessage(v.payload.clone().context("payload")?)
            }
            remote_command::Body::SteerTurn(v) => {
                adapter_command::Operation::SteerTurn(v.payload.clone().context("payload")?)
            }
            remote_command::Body::InterruptTurn(v) => {
                adapter_command::Operation::InterruptTurn(v.payload.clone().context("payload")?)
            }
            remote_command::Body::ResolveApproval(v) => {
                adapter_command::Operation::ResolveApproval(v.payload.clone().context("payload")?)
            }
            remote_command::Body::AnswerQuestion(v) => {
                adapter_command::Operation::AnswerQuestion(v.payload.clone().context("payload")?)
            }
            remote_command::Body::SetModelOption(v) => {
                let p = v.payload.as_ref().context("payload")?;
                let choice = self
                    .service
                    .authority
                    .lock()
                    .unwrap()
                    .model_choice(&self.session, p)?;
                adapter_command::Operation::SetModelOption(AdapterSetModelOption {
                    source_view_id: p.expected_model_catalog_revision.clone(),
                    choice: Some(choice),
                })
            }
            _ => anyhow::bail!("duplicate create in actor"),
        };
        let message = AdapterCommand {
            session_id: self.session.clone(),
            command_id: c.dispatch.command.command_id.clone(),
            dispatch_attempt_id: c.dispatch.attempt.clone(),
            runtime_epoch: self.epoch.clone(),
            assigned_turn_id: c.dispatch.turn.clone(),
            model_binding: c.dispatch.binding.clone(),
            operation: Some(operation),
        };
        let envelope = AdapterEnvelope {
            body: Some(adapter_envelope::Body::Command(message)),
        };
        #[cfg(all(windows, feature = "conformance-trace"))]
        let capture = if matches!(
            c.dispatch.command.body,
            Some(remote_command::Body::SendMessage(_))
        ) {
            self.service
                .engineering_ipc_dir
                .as_ref()
                .map(|directory| {
                    if self.engineering_ipc.is_none() {
                        self.engineering_ipc = Some(
                            crate::engineering_ipc::EngineeringIpc::create(directory, &self.epoch)?,
                        );
                    }
                    Ok::<_, anyhow::Error>(envelope.clone())
                })
                .transpose()?
        } else {
            None
        };
        let deadline = if matches!(
            c.dispatch.command.body,
            Some(remote_command::Body::InterruptTurn(_))
        ) {
            5
        } else {
            15
        };
        self.evidence_deadlines.insert(
            c.dispatch.command.command_id.clone(),
            tokio::time::Instant::now() + Duration::from_secs(deadline),
        );
        self.active.insert(c.dispatch.command.command_id.clone(), c);
        write_ipc(stdin, envelope).await?;
        #[cfg(all(windows, feature = "conformance-trace"))]
        if let Some(envelope) = capture {
            self.engineering_ipc
                .as_mut()
                .context("missing engineering IPC trace")?
                .record("to_adapter", &envelope)?;
        }
        Ok(())
    }
    async fn receive(&mut self, stdin: &mut ChildStdin, value: AdapterEnvelope) -> Result<()> {
        use adapter_envelope::Body;
        match value.body.context("adapter body")? {
            Body::ReconcileObservation(observation) => {
                let request_id = observation
                    .request
                    .as_ref()
                    .context("observation binding")?
                    .request_id
                    .clone();
                // A read may time out independently; ignore its late observation.
                if let Some(read) = self.observations.remove(&request_id) {
                    let request = read.request;
                    let result = self
                        .service
                        .authority
                        .lock()
                        .unwrap()
                        .validate_unknown_observation(
                            &request.peer,
                            &request.source,
                            &request.expected,
                            &observation,
                        )
                        .map(|()| observation);
                    let _ = request.reply.send(result);
                }
            }
            Body::Reply(reply) => {
                ensure!(
                    reply.session_id == self.session && reply.runtime_epoch == self.epoch,
                    "reply scope"
                );
                let c = self
                    .active
                    .get(&reply.command_id)
                    .context("unattributed reply")?
                    .clone();
                ensure!(
                    c.dispatch.attempt == reply.dispatch_attempt_id,
                    "reply attempt"
                );
                if reply.outcome == adapter_reply::Outcome::AdapterOutcomeAccepted as i32 {
                    validate_approval_execution_ack(&reply, &c.dispatch.command)?;
                    self.service
                        .authority
                        .lock()
                        .unwrap()
                        .complete_with_evidence(
                            &c.peer,
                            &reply.command_id,
                            &c.dispatch.attempt,
                            CommandStatus::Running,
                            None,
                            Some(&reply),
                        )?;
                    self.evidence_deadlines.remove(&reply.command_id);
                    self.publish_snapshot()?;
                    return Ok(());
                }
                self.service
                    .authority
                    .lock()
                    .unwrap()
                    .record_adapter_refs(&c.peer, &reply)?;
                if matches!(
                    adapter_reply::Outcome::try_from(reply.outcome)?,
                    adapter_reply::Outcome::AdapterOutcomeRejectedNotDispatched
                        | adapter_reply::Outcome::UpstreamRejected
                        | adapter_reply::Outcome::ResultUnknown
                ) {
                    self.service
                        .authority
                        .lock()
                        .unwrap()
                        .complete_with_evidence(
                            &c.peer,
                            &reply.command_id,
                            &c.dispatch.attempt,
                            if reply.outcome == adapter_reply::Outcome::ResultUnknown as i32 {
                                CommandStatus::UnknownOutcome
                            } else {
                                CommandStatus::Failed
                            },
                            None,
                            Some(&reply),
                        )?;
                    self.active.remove(&reply.command_id);
                    self.evidence_deadlines.remove(&reply.command_id);
                    self.publish_snapshot()?;
                    return Ok(());
                }
                ensure!(
                    reply.outcome == adapter_reply::Outcome::UpstreamState as i32,
                    "unknown adapter outcome"
                );
                match reply.evidence.clone().context("reply evidence")? {
                    adapter_reply::Evidence::SessionReady(_) => {
                        ensure!(
                            matches!(
                                c.dispatch.command.body,
                                Some(remote_command::Body::CreateSession(_))
                            ),
                            "unexpected ready"
                        );
                    }
                    adapter_reply::Evidence::ModelObserved(v) => {
                        self.start_catalog(stdin, v, Some(c)).await?
                    }
                    adapter_reply::Evidence::PromptObserved(v) => {
                        self.evidence_deadlines.remove(&reply.command_id);
                        ensure!(
                            c.dispatch.turn.as_ref() == Some(&v.bridge_turn_id)
                                && v.evidence_digest.len() == 32
                                && !v.upstream_request_id.is_empty()
                                && v.source != 0,
                            "invalid prompt evidence"
                        );
                        self.service.authority.lock().unwrap().complete(
                            &c.peer,
                            &reply.command_id,
                            &c.dispatch.attempt,
                            CommandStatus::Running,
                            None,
                        )?;
                        self.publish_snapshot()?;
                    }
                    adapter_reply::Evidence::TurnState(v) => {
                        #[cfg(all(windows, feature = "conformance-trace"))]
                        let capture_completion = self.engineering_ipc.is_some()
                            && v.state == turn_state_event::State::Completed as i32
                            && matches!(
                                c.dispatch.command.body,
                                Some(remote_command::Body::SendMessage(_))
                            );
                        #[cfg(all(windows, feature = "conformance-trace"))]
                        if capture_completion {
                            ensure!(
                                c.dispatch.turn.as_ref() == Some(&v.turn_id),
                                "engineering IPC turn binding"
                            );
                        }
                        let mut a = self.service.authority.lock().unwrap();
                        let mut s = a.store.snapshot(&self.session)?;
                        ensure!(
                            s.active_turn_id.as_ref() == Some(&v.turn_id),
                            "turn evidence target"
                        );
                        let terminal = v.state != turn_state_event::State::Started as i32;
                        if !terminal {
                            // Started is attributable acceptance, not a deadline for execution.
                            self.evidence_deadlines.remove(&reply.command_id);
                        }
                        let mut status = match turn_state_event::State::try_from(v.state)? {
                            turn_state_event::State::Started => CommandStatus::Running,
                            turn_state_event::State::Completed => CommandStatus::Succeeded,
                            turn_state_event::State::Interrupted => CommandStatus::Interrupted,
                            turn_state_event::State::Failed => CommandStatus::Failed,
                            _ => anyhow::bail!("unknown turn state"),
                        };
                        if terminal
                            && matches!(
                                c.dispatch.command.body,
                                Some(remote_command::Body::InterruptTurn(_))
                            )
                        {
                            status = CommandStatus::Succeeded;
                        }
                        if terminal && s.unresolved_unknown_count == 0 {
                            s.state = session_snapshot::State::Ready as i32;
                        }
                        let _committed = a.complete_with_evidence(
                            &c.peer,
                            &reply.command_id,
                            &c.dispatch.attempt,
                            status,
                            Some(s),
                            Some(&reply),
                        )?;
                        drop(a);
                        if terminal {
                            self.active.remove(&reply.command_id);
                            self.evidence_deadlines.remove(&reply.command_id);
                        }
                        #[cfg(all(windows, feature = "conformance-trace"))]
                        if capture_completion {
                            self.engineering_ipc
                                .as_mut()
                                .context("missing engineering IPC trace")?
                                .record_completion(
                                    &AdapterEnvelope {
                                        body: Some(Body::Reply(reply)),
                                    },
                                    &_committed,
                                )?;
                        }
                        self.publish_snapshot()?;
                    }
                    adapter_reply::Evidence::ControlApplied(_) => {
                        if matches!(
                            c.dispatch.command.body,
                            Some(remote_command::Body::InterruptTurn(_))
                        ) {
                            ensure!(
                                reply.interrupt_outcome == InterruptOutcome::Requested as i32,
                                "interrupt ACK evidence"
                            );
                            self.service
                                .authority
                                .lock()
                                .unwrap()
                                .complete_with_evidence(
                                    &c.peer,
                                    &reply.command_id,
                                    &c.dispatch.attempt,
                                    CommandStatus::Running,
                                    None,
                                    Some(&reply),
                                )?;
                            self.publish_snapshot()?;
                            return Ok(());
                        }
                        ensure!(
                            matches!(
                                c.dispatch.command.body,
                                Some(
                                    remote_command::Body::SteerTurn(_)
                                        | remote_command::Body::ResolveApproval(_)
                                        | remote_command::Body::AnswerQuestion(_)
                                )
                            ),
                            "unexpected applied evidence"
                        );
                        self.service.authority.lock().unwrap().complete(
                            &c.peer,
                            &reply.command_id,
                            &c.dispatch.attempt,
                            CommandStatus::Succeeded,
                            None,
                        )?;
                        self.active.remove(&reply.command_id);
                        self.evidence_deadlines.remove(&reply.command_id);
                        self.publish_snapshot()?;
                    }
                }
            }
            Body::ModelObserved(v) => {
                let creating = self
                    .active
                    .values()
                    .find(|c| {
                        matches!(
                            c.dispatch.command.body,
                            Some(remote_command::Body::CreateSession(_))
                        )
                    })
                    .cloned();
                self.start_catalog(stdin, v, creating).await?;
            }
            Body::ModelOptionsPage(page) => {
                let read = self.catalog.as_mut().context("unsolicited model page")?;
                let selector = &mut read.catalogs[read.index];
                ensure!(
                    page.session_id == self.session
                        && page.runtime_epoch == self.epoch
                        && page.source_view_id == read.observation.source_view_id
                        && page.request_id == read.request
                        && page.kind == selector.selector.as_ref().unwrap().setting_kind(),
                    "model page binding"
                );
                ensure!(
                    !page.options.is_empty() && page.options.len() <= 32,
                    "model page bounds"
                );
                selector.options.extend(page.options);
                ensure!(selector.options.len() <= 4096, "catalog bounds");
                if page.next_page_cursor.is_empty() {
                    ensure!(
                        selector.options.len()
                            == selector.selector.as_ref().unwrap().total_options as usize,
                        "catalog incomplete"
                    );
                    read.index += 1;
                }
                if read.index == read.catalogs.len() {
                    let read = self.catalog.take().unwrap();
                    let content = AdapterModelCatalogContent {
                        selectors: read.catalogs.clone(),
                    };
                    ensure!(
                        hash(
                            b"IsleMind/desktop-link/model-catalog/v1",
                            &content.encode_to_vec()
                        ) == read.observation.source_catalog_digest,
                        "catalog digest mismatch"
                    );
                    let mode = ModelApplyMode::try_from(
                        read.catalogs[0].selector.as_ref().unwrap().apply_mode,
                    )?;
                    ensure!(
                        read.catalogs
                            .iter()
                            .all(|s| s.selector.as_ref().unwrap().apply_mode == mode as i32),
                        "mixed profile model modes"
                    );
                    let mut a = self.service.authority.lock().unwrap();
                    let finish = read.finished.as_ref().map(|c| {
                        (
                            &c.peer,
                            c.dispatch.command.command_id.as_str(),
                            c.dispatch.attempt.as_str(),
                        )
                    });
                    a.install_catalog(
                        &self.session,
                        ModelCatalog {
                            selectors: read.catalogs,
                            apply_mode: mode,
                        },
                        finish,
                    )?;
                    drop(a);
                    if let Some(c) = read.finished {
                        self.active.remove(&c.dispatch.command.command_id);
                        self.evidence_deadlines
                            .remove(&c.dispatch.command.command_id);
                    }
                    self.publish_snapshot()?;
                } else {
                    self.request_page(stdin, page.next_page_cursor).await?;
                }
            }
            Body::RuntimeOutput(v) => self.receive_runtime_output(v)?,
            _ => anyhow::bail!("unexpected adapter frame"),
        }
        Ok(())
    }
    fn receive_runtime_output(&self, output: AdapterRuntimeOutput) -> Result<()> {
        ensure!(
            output.session_id == self.session && output.runtime_epoch == self.epoch,
            "runtime scope"
        );
        let mut event = output.event.context("runtime event")?;
        let publish_snapshot = matches!(
            event.event,
            Some(
                runtime_event::Event::ApprovalRequested(_)
                    | runtime_event::Event::ApprovalResolved(_)
                    | runtime_event::Event::QuestionRequested(_)
                    | runtime_event::Event::TurnState(_)
                    | runtime_event::Event::TurnModelReported(_)
            )
        );
        {
            let mut a = self.service.authority.lock().unwrap();
            a.observe_runtime(&self.session, &self.epoch, &mut event)?;
        }
        let seq = event.runtime_seq;
        let _ = self.service.updates.send(BridgeMessage {
            message: Some(bridge_message::Message::RuntimeEvents(RuntimeEventBatch {
                session_id: self.session.clone(),
                runtime_epoch: self.epoch.clone(),
                first_runtime_seq: seq,
                last_runtime_seq: seq,
                events: vec![event],
                ..Default::default()
            })),
        });
        if publish_snapshot {
            self.publish_snapshot()?;
        }
        Ok(())
    }
    async fn start_catalog(
        &mut self,
        stdin: &mut ChildStdin,
        v: AdapterModelObservation,
        finished: Option<ActorCommand>,
    ) -> Result<()> {
        ensure!(
            self.catalog.is_none()
                && v.session_id == self.session
                && v.runtime_epoch == self.epoch
                && v.source_state_complete
                && v.evidence_digest.len() == 32
                && v.source_catalog_digest.len() == 32
                && v.policy_fingerprint.len() == 32
                && (1..=4).contains(&v.selectors.len()),
            "incomplete model evidence"
        );
        if let Some(c) = &finished {
            if matches!(
                c.dispatch.command.body,
                Some(remote_command::Body::SetModelOption(_))
            ) {
                ensure!(
                    v.source == adapter_model_observation::Source::SetResponse as i32
                        && !v.upstream_request_id.is_empty(),
                    "unattributed setter result"
                );
            }
        }
        let catalogs = v
            .selectors
            .iter()
            .map(|s| AdapterModelSelectorCatalog {
                selector: Some(s.clone()),
                options: vec![],
            })
            .collect();
        self.catalog = Some(CatalogRead {
            observation: v,
            catalogs,
            index: 0,
            request: String::new(),
            finished,
        });
        self.request_page(stdin, String::new()).await
    }
    async fn request_page(&mut self, stdin: &mut ChildStdin, cursor: String) -> Result<()> {
        let read = self.catalog.as_mut().context("catalog")?;
        read.request = new_id();
        let kind = read.catalogs[read.index]
            .selector
            .as_ref()
            .context("selector")?
            .setting_kind();
        write_ipc(
            stdin,
            AdapterEnvelope {
                body: Some(adapter_envelope::Body::ReadModelOptions(
                    AdapterReadModelOptions {
                        session_id: self.session.clone(),
                        runtime_epoch: self.epoch.clone(),
                        source_view_id: read.observation.source_view_id.clone(),
                        kind,
                        page_cursor: cursor,
                        page_size: 32,
                        request_id: read.request.clone(),
                    },
                )),
            },
        )
        .await
    }
}

fn validate_approval_execution_ack(reply: &AdapterReply, command: &RemoteCommand) -> Result<()> {
    let Some(remote_command::Body::ResolveApproval(approval)) = &command.body else {
        anyhow::bail!("execution acceptance requires an approval command");
    };
    let target = approval.target.as_ref().context("approval target")?;
    let payload = approval.payload.as_ref().context("approval payload")?;
    ensure!(
        reply.evidence.is_none()
            && reply.interrupt_outcome == InterruptOutcome::Unspecified as i32
            && payload.decision == resolve_approval::Decision::AllowOnce as i32
            && !payload.upstream_request_id.is_empty()
            && reply.upstream_operation_id == payload.upstream_request_id
            && reply.session_id == target.session_id
            && reply.runtime_epoch == target.runtime_epoch
            && !reply.upstream_session_id.is_empty()
            && reply
                .upstream_turn_id
                .as_ref()
                .is_some_and(|turn| !turn.is_empty()),
        "unattributed approval execution acceptance"
    );
    Ok(())
}
