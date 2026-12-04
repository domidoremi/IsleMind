use super::*;

struct Setup {
    dir: tempfile::TempDir,
    a: Authority,
    p: Peer,
    q: Peer,
    target: CreateSessionTarget,
}
impl Setup {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let a = Authority::new(
            Store::open(dir.path(), &[1; 32], &[2; 32]).unwrap(),
            "desktop".into(),
            "identity-1".into(),
        )
        .unwrap();
        let mut s = Self {
            dir,
            a,
            p: Peer {
                device: "phone-a".into(),
                epoch: "pair-a".into(),
                public_key: vec![10; 32],
            },
            q: Peer {
                device: "phone-b".into(),
                epoch: "pair-b".into(),
                public_key: vec![11; 32],
            },
            target: CreateSessionTarget {
                device_id: "desktop".into(),
                environment_id: "windows".into(),
                project_id: "project".into(),
                agent_profile_id: "offline".into(),
                scope_revision: 1,
                capability_revision: "cap1".into(),
            },
        };
        let g = Grant {
            environment: "windows".into(),
            project: "project".into(),
            profile: "offline".into(),
            scope_revision: 1,
            capability_revision: "cap1".into(),
            permissions: (1..=7).collect(),
        };
        s.a.pair(&s.p, std::slice::from_ref(&g)).unwrap();
        s.a.pair(&s.q, &[g]).unwrap();
        s
    }
    fn command(&self, body: remote_command::Body) -> RemoteCommand {
        seal_command(RemoteCommand {
            command_id: new_id(),
            client_device_id: self.p.device.clone(),
            pairing_epoch: self.p.epoch.clone(),
            body: Some(body),
            ..Default::default()
        })
    }
    fn lease(&mut self, target: ControlLeaseTarget) -> ControlLeaseProof {
        let g = self
            .a
            .acquire(
                &self.p,
                &AcquireControlLease {
                    request_id: new_id(),
                    target: Some(target),
                    request_nonce: vec![1; 16],
                },
                0,
            )
            .unwrap();
        ControlLeaseProof {
            lease_id: g.lease_id,
            lease_generation: g.lease_generation,
        }
    }
    fn create_request(&mut self) -> SubmitRemoteCommand {
        let proof = self.lease(ControlLeaseTarget {
            resource: Some(control_lease_target::Resource::CreateScope(
                self.target.clone(),
            )),
        });
        SubmitRemoteCommand {
            command: Some(self.command(remote_command::Body::CreateSession(
                CreateSessionCommand {
                    target: Some(self.target.clone()),
                    payload: Some(CreateSession {}),
                },
            ))),
            lease_proof: Some(proof),
            request_nonce: vec![2; 16],
        }
    }
    fn ready(&mut self, mode: ModelApplyMode) -> (String, ControlLeaseProof) {
        let req = self.create_request();
        let c = req.command.as_ref().unwrap();
        self.a.admit(&self.p, &req, 0).unwrap();
        let dispatch = self.a.dispatch(&self.p, &c.command_id).unwrap();
        self.a
            .install_catalog(
                &dispatch.session,
                catalog(mode, 2),
                Some((&self.p, &c.command_id, &dispatch.attempt)),
            )
            .unwrap();
        let target = self.existing(&dispatch.session);
        let lease = self.lease(ControlLeaseTarget {
            resource: Some(control_lease_target::Resource::Session(
                SessionLeaseTarget {
                    target: Some(target),
                },
            )),
        });
        (dispatch.session, lease)
    }
    fn existing(&self, id: &str) -> ExistingSessionTarget {
        let s = self.a.store.snapshot(id).unwrap();
        ExistingSessionTarget {
            device_id: self.a.device.clone(),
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
    fn send(&self, id: &str, lease: ControlLeaseProof) -> SubmitRemoteCommand {
        let m = self
            .a
            .store
            .snapshot(id)
            .unwrap()
            .model_configuration
            .unwrap();
        SubmitRemoteCommand {
            command: Some(
                self.command(remote_command::Body::SendMessage(SendMessageCommand {
                    target: Some(self.existing(id)),
                    payload: Some(SendMessage {
                        text: "hello".into(),
                        expected_model_revision: m.model_revision,
                        position: Some(send_message::Position::FirstTurn(InitialTurn {})),
                    }),
                })),
            ),
            lease_proof: Some(lease),
            request_nonce: vec![3; 16],
        }
    }
    fn setter(&self, id: &str, lease: ControlLeaseProof) -> SubmitRemoteCommand {
        let s = self.a.store.snapshot(id).unwrap();
        let m = s.model_configuration.unwrap();
        let page = self
            .a
            .model_options(
                &self.p,
                &ReadModelOptions {
                    session_id: id.into(),
                    runtime_epoch: s.runtime_epoch.unwrap(),
                    expected_model_revision: m.model_revision,
                    expected_model_catalog_revision: m.model_catalog_revision.clone(),
                    kind: ModelSettingKind::Model as i32,
                    page_size: 2,
                    request_nonce: vec![4; 16],
                    ..Default::default()
                },
            )
            .unwrap();
        SubmitRemoteCommand {
            command: Some(self.command(remote_command::Body::SetModelOption(
                SetModelOptionCommand {
                    target: Some(self.existing(id)),
                    payload: Some(SetModelOption {
                        kind: ModelSettingKind::Model as i32,
                        option_id: page.options[1].option_id.clone(),
                        expected_model_revision: m.model_revision,
                        expected_model_catalog_revision: m.model_catalog_revision,
                    }),
                },
            ))),
            lease_proof: Some(lease),
            request_nonce: vec![5; 16],
        }
    }
}
fn catalog(mode: ModelApplyMode, count: usize) -> ModelCatalog {
    ModelCatalog {
        apply_mode: mode,
        selectors: vec![AdapterModelSelectorCatalog {
            selector: Some(AdapterModelSelector {
                current: Some(AdapterModelValue {
                    kind: ModelSettingKind::Model as i32,
                    source_selector_id: "model".into(),
                    source_value_id: "model-0".into(),
                }),
                apply_mode: mode as i32,
                total_options: count as u32,
                display_name: "Model".into(),
                ..Default::default()
            }),
            options: (0..count)
                .map(|i| AdapterModelOption {
                    source_value_id: format!("model-{i}"),
                    display_name: format!("Model {i}"),
                    ..Default::default()
                })
                .collect(),
        }],
    }
}
#[test]
fn create_identity_is_reserved_before_dispatch_and_retries_do_not_dispatch() {
    let mut s = Setup::new();
    let mut r = s.create_request();
    let Admission::New(accepted) = s.a.admit(&s.p, &r, 0).unwrap() else {
        panic!()
    };
    assert!(accepted.session_id.is_some());
    r.request_nonce = vec![9; 16];
    let Admission::Existing(retry) = s.a.admit(&s.p, &r, 0).unwrap() else {
        panic!()
    };
    assert_eq!(accepted, retry);
    let d =
        s.a.dispatch(&s.p, &r.command.as_ref().unwrap().command_id)
            .unwrap();
    assert_eq!(Some(d.session.clone()), accepted.session_id);
    assert!(s.a.dispatch(&s.p, &d.command.command_id).is_err());
    let c = r.command.as_mut().unwrap();
    if let Some(remote_command::Body::CreateSession(v)) = &mut c.body {
        v.target.as_mut().unwrap().project_id = "changed".into();
    }
    c.command_digest = command_digest(c);
    assert!(matches!(
        s.a.admit(&s.p, &r, 0).unwrap(),
        Admission::Conflict
    ));
}
#[test]
fn crash_before_barrier_rejects_and_after_barrier_fences_without_replay() {
    for barrier in [false, true] {
        let mut s = Setup::new();
        let req = s.create_request();
        let c = req.command.as_ref().unwrap();
        s.a.admit(&s.p, &req, 0).unwrap();
        if barrier {
            s.a.dispatch(&s.p, &c.command_id).unwrap();
        }
        let a = s.a;
        drop(a);
        let mut recovered = Authority::new(
            Store::open(s.dir.path(), &[1; 32], &[2; 32]).unwrap(),
            "desktop".into(),
            "identity-1".into(),
        )
        .unwrap();
        let Admission::Existing(r) = recovered.admit(&s.p, &req, 0).unwrap() else {
            panic!()
        };
        assert_eq!(
            r.status,
            if barrier {
                CommandStatus::UnknownOutcome
            } else {
                CommandStatus::Rejected
            } as i32
        );
        assert!(recovered.dispatch(&s.p, &c.command_id).is_err());
        if barrier {
            assert_eq!(
                recovered
                    .store
                    .snapshot(r.session_id.as_ref().unwrap())
                    .unwrap()
                    .unresolved_unknown_count,
                1
            );
        }
    }
}

fn unknown_observation_setup(
    native_refs: bool,
) -> (Setup, ReadUnknownObservation, AdapterReconcile) {
    let mut setup = Setup::new();
    let (session, lease) = setup.ready(ModelApplyMode::UpstreamSession);
    let send = setup.send(&session, lease);
    let command = send.command.as_ref().unwrap();
    setup.a.admit(&setup.p, &send, 0).unwrap();
    let dispatch = setup.a.dispatch(&setup.p, &command.command_id).unwrap();
    if native_refs {
        setup
            .a
            .record_adapter_refs(
                &setup.p,
                &AdapterReply {
                    session_id: session.clone(),
                    command_id: command.command_id.clone(),
                    dispatch_attempt_id: dispatch.attempt.clone(),
                    runtime_epoch: setup.existing(&session).runtime_epoch,
                    upstream_session_id: "original-thread".into(),
                    upstream_operation_id: "original-rpc".into(),
                    upstream_turn_id: Some("original-turn".into()),
                    ..Default::default()
                },
            )
            .unwrap();
    }
    let receipt = setup
        .a
        .complete(
            &setup.p,
            &command.command_id,
            &dispatch.attempt,
            CommandStatus::UnknownOutcome,
            None,
        )
        .unwrap();
    let request = ReadUnknownObservation {
        command_id: receipt.command_id,
        command_digest: receipt.command_digest,
        target_digest: receipt.target_digest,
        blocker_id: receipt.blocker_id.unwrap(),
        request_nonce: vec![9; 16],
    };
    let expected = setup
        .a
        .prepare_unknown_observation(&setup.p, &request, &new_id())
        .unwrap();
    (setup, request, expected)
}

#[test]
fn unknown_observation_is_read_only_and_missing_turn_never_releases_barrier() {
    let (setup, request, expected) = unknown_observation_setup(true);
    let revision = setup.a.store.revision().unwrap();
    let snapshot = setup.a.store.snapshot(&expected.session_id).unwrap();
    let receipt = setup
        .a
        .store
        .receipt(&setup.p.device, &setup.p.epoch, &request.command_id)
        .unwrap();
    let refs = setup
        .a
        .store
        .native_refs(
            &setup.p.device,
            &setup.p.epoch,
            &request.command_id,
            &expected.dispatch_attempt_id,
        )
        .unwrap();
    for status in ["idle", "notLoaded", "systemError", "active"] {
        let observation = AdapterReconcileObservation {
            request: Some(expected.clone()),
            result: adapter_reconcile_observation::Result::MetadataObserved as i32,
            thread_status: status.into(),
            evidence_digest: vec![1; 32],
            turn_result: adapter_reconcile_observation::TurnResult::Unavailable as i32,
            ..Default::default()
        };
        setup
            .a
            .validate_unknown_observation(&setup.p, &request, &expected, &observation)
            .unwrap();
    }
    for status in ["completed", "interrupted", "failed", "inProgress"] {
        let observation = observed_turn(&expected, status);
        setup
            .a
            .validate_unknown_observation(&setup.p, &request, &expected, &observation)
            .unwrap();
    }
    let missing = AdapterReconcileObservation {
        turn_result: adapter_reconcile_observation::TurnResult::NotObserved as i32,
        turn_id: None,
        turn_status: String::new(),
        scanned_pages: 3,
        scanned_turns: 60,
        page_limit_reached: true,
        ..observed_turn(&expected, "completed")
    };
    setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &missing)
        .unwrap();
    assert_eq!(setup.a.store.revision().unwrap(), revision);
    assert_eq!(
        setup.a.store.snapshot(&expected.session_id).unwrap(),
        snapshot
    );
    assert_eq!(
        setup
            .a
            .store
            .receipt(&setup.p.device, &setup.p.epoch, &request.command_id)
            .unwrap(),
        receipt
    );
    let barrier: bool = setup
        .a
        .store
        .control
        .query_row(
            "SELECT barrier FROM ledger WHERE peer=? AND epoch=? AND id=?",
            params![setup.p.device, setup.p.epoch, request.command_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(barrier);
    assert_eq!(
        setup
            .a
            .store
            .native_refs(
                &setup.p.device,
                &setup.p.epoch,
                &request.command_id,
                &expected.dispatch_attempt_id
            )
            .unwrap(),
        refs
    );
}

fn observed_turn(expected: &AdapterReconcile, status: &str) -> AdapterReconcileObservation {
    AdapterReconcileObservation {
        request: Some(expected.clone()),
        result: adapter_reconcile_observation::Result::MetadataObserved as i32,
        thread_status: "idle".into(),
        evidence_digest: vec![1; 32],
        turn_result: adapter_reconcile_observation::TurnResult::Observed as i32,
        turn_id: expected.upstream_turn_id.clone(),
        turn_status: status.into(),
        scanned_turns: 1,
        scanned_pages: 1,
        turn_evidence_digest: vec![2; 32],
        ..Default::default()
    }
}

#[test]
fn unknown_observation_rejects_unbound_or_unbounded_turn_evidence() {
    use adapter_reconcile_observation::TurnResult;
    let (setup, request, expected) = unknown_observation_setup(true);
    for field in 0..17 {
        let mut value = observed_turn(&expected, "completed");
        match field {
            0 => value.turn_id = Some("foreign-turn".into()),
            1 => value.turn_id = None,
            2 => value.turn_status = "unknown".into(),
            3 => value.turn_evidence_digest.clear(),
            4 => value.turn_evidence_digest.push(0),
            5 => value.scanned_pages = 0,
            6 => value.scanned_pages = 4,
            7 => value.scanned_turns = 21,
            8 => value.scanned_turns = 0,
            9 => value.page_limit_reached = true,
            10 => value.turn_result = 99,
            11 => value.turn_result = TurnResult::Unspecified as i32,
            12 => value.turn_result = TurnResult::NotRequested as i32,
            13 => value.turn_result = TurnResult::NotObserved as i32,
            14 => value.turn_result = TurnResult::Unavailable as i32,
            15 => {
                value.result = adapter_reconcile_observation::Result::Unavailable as i32;
                value.thread_status.clear();
                value.evidence_digest.clear();
            }
            _ => value.request.as_mut().unwrap().upstream_turn_id = Some("foreign-turn".into()),
        }
        assert!(
            setup
                .a
                .validate_unknown_observation(&setup.p, &request, &expected, &value)
                .is_err(),
            "invalid turn evidence {field}"
        );
    }
    let mut missing = AdapterReconcileObservation {
        turn_result: TurnResult::NotObserved as i32,
        turn_id: None,
        turn_status: String::new(),
        ..observed_turn(&expected, "completed")
    };
    setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &missing)
        .unwrap();
    missing.page_limit_reached = true;
    assert!(setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &missing)
        .is_err());
    let (setup, request, expected) = unknown_observation_setup(false);
    let value = AdapterReconcileObservation {
        request: Some(expected.clone()),
        result: adapter_reconcile_observation::Result::Unavailable as i32,
        turn_result: TurnResult::Unavailable as i32,
        ..Default::default()
    };
    assert!(
        setup
            .a
            .validate_unknown_observation(&setup.p, &request, &expected, &value)
            .is_err(),
        "without a trusted turn, target lookup must be NotRequested"
    );
}

#[test]
fn unknown_observation_rejects_wrong_digests_attempt_epoch_and_native_identity() {
    let (setup, request, expected) = unknown_observation_setup(true);
    for field in 0..4 {
        let mut request = request.clone();
        match field {
            0 => request.command_digest[0] ^= 1,
            1 => request.target_digest[0] ^= 1,
            2 => request.blocker_id = new_id(),
            _ => request.request_nonce.clear(),
        }
        assert!(setup
            .a
            .prepare_unknown_observation(&setup.p, &request, &new_id())
            .is_err());
    }
    for field in 0..5 {
        let mut wrong = expected.clone();
        match field {
            0 => wrong.dispatch_attempt_id = new_id(),
            1 => wrong.original_runtime_epoch = new_id(),
            2 => wrong.upstream_session_id = Some("foreign-thread".into()),
            3 => wrong.upstream_turn_id = Some("foreign-turn".into()),
            _ => wrong.upstream_operation_id = Some("foreign-rpc".into()),
        }
        let observation = AdapterReconcileObservation {
            request: Some(wrong),
            result: adapter_reconcile_observation::Result::Unavailable as i32,
            ..Default::default()
        };
        assert!(setup
            .a
            .validate_unknown_observation(&setup.p, &request, &expected, &observation)
            .is_err());
    }
}

#[test]
fn unknown_observation_rechecks_revocation_and_human_resolution_before_returning() {
    let (mut setup, request, expected) = unknown_observation_setup(true);
    let observation = AdapterReconcileObservation {
        request: Some(expected.clone()),
        result: adapter_reconcile_observation::Result::Unavailable as i32,
        turn_result: adapter_reconcile_observation::TurnResult::Unavailable as i32,
        ..Default::default()
    };
    setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &observation)
        .unwrap();
    let grants = setup.a.grants(&setup.p).unwrap();
    let mut revoked = grants.clone();
    revoked[0]
        .permissions
        .retain(|permission| *permission != PairingPermission::ReconcileUnknown as i32);
    setup.a.set_grants_local(&setup.p, &revoked).unwrap();
    assert!(setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &observation)
        .is_err());
    setup.a.set_grants_local(&setup.p, &grants).unwrap();
    setup
        .a
        .resolve_unknown(
            &setup.p,
            &ResolveUnknownRequest {
                resolution_id: new_id(),
                command_id: request.command_id.clone(),
                command_digest: request.command_digest.clone(),
                target_digest: request.target_digest.clone(),
                blocker_id: request.blocker_id.clone(),
                resolution: resolve_unknown_request::Resolution::ContinueWithDuplicationRisk as i32,
                request_nonce: vec![7; 16],
            },
        )
        .unwrap();
    assert!(setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &observation)
        .is_err());
}

#[test]
fn unknown_observation_without_saved_refs_cannot_report_metadata() {
    let (setup, request, expected) = unknown_observation_setup(false);
    assert!(expected.upstream_session_id.is_none());
    let mut observation = AdapterReconcileObservation {
        request: Some(expected.clone()),
        result: adapter_reconcile_observation::Result::Unavailable as i32,
        turn_result: adapter_reconcile_observation::TurnResult::NotRequested as i32,
        ..Default::default()
    };
    setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &observation)
        .unwrap();
    observation.result = adapter_reconcile_observation::Result::MetadataObserved as i32;
    observation.thread_status = "idle".into();
    observation.evidence_digest = vec![1; 32];
    assert!(setup
        .a
        .validate_unknown_observation(&setup.p, &request, &expected, &observation)
        .is_err());
}
#[test]
fn model_setter_uses_its_own_reservation_and_send_cannot_overtake_it() {
    let mut s = Setup::new();
    let (id, lease) = s.ready(ModelApplyMode::UpstreamSession);
    let old_send = s.send(&id, lease.clone());
    let setter = s.setter(&id, lease);
    s.a.admit(&s.p, &setter, 0).unwrap();
    assert!(s.a.admit(&s.p, &old_send, 0).is_err());
    let c = setter.command.unwrap();
    let d = s.a.dispatch(&s.p, &c.command_id).unwrap();
    assert_eq!(d.session, id);
    assert!(
        s.a.install_catalog(
            &id,
            catalog(ModelApplyMode::UpstreamSession, 2),
            Some((&s.p, &c.command_id, &d.attempt))
        )
        .is_err(),
        "an unchanged readback is not applied evidence"
    );
    assert!(
        s.a.set_catalog(&id, catalog(ModelApplyMode::UpstreamSession, 2))
            .is_err(),
        "unsolicited updates cannot release a setter reservation"
    );
    let mut cat = catalog(ModelApplyMode::UpstreamSession, 2);
    cat.selectors[0]
        .selector
        .as_mut()
        .unwrap()
        .current
        .as_mut()
        .unwrap()
        .source_value_id = "model-1".into();
    s.a.install_catalog(&id, cat, Some((&s.p, &c.command_id, &d.attempt)))
        .unwrap();
    assert_eq!(
        s.a.store.snapshot(&id).unwrap().state,
        session_snapshot::State::Ready as i32
    );
}
#[test]
fn admitted_send_blocks_later_set_and_source_change_invalidates_barrier() {
    let mut s = Setup::new();
    let (id, lease) = s.ready(ModelApplyMode::UpstreamSession);
    let setter = s.setter(&id, lease.clone());
    let send = s.send(&id, lease);
    let c = send.command.as_ref().unwrap();
    s.a.admit(&s.p, &send, 0).unwrap();
    assert!(s.a.admit(&s.p, &setter, 0).is_err());
    s.a.set_catalog(&id, catalog(ModelApplyMode::UpstreamSession, 2))
        .unwrap();
    assert!(s.a.dispatch(&s.p, &c.command_id).is_err());
    s.a.reject_accepted(&s.p, &c.command_id).unwrap();
}
#[test]
fn native_override_commits_without_upstream_barrier_and_binds_the_next_turn() {
    let mut s = Setup::new();
    let (id, lease) = s.ready(ModelApplyMode::BridgeTurnOverride);
    let setter = s.setter(&id, lease.clone());
    let c = setter.command.as_ref().unwrap();
    let Admission::New(r) = s.a.admit(&s.p, &setter, 0).unwrap() else {
        panic!()
    };
    assert_eq!(r.status, CommandStatus::Succeeded as i32);
    assert!(s.a.dispatch(&s.p, &c.command_id).is_err());
    let send = s.send(&id, lease);
    let c = send.command.as_ref().unwrap();
    s.a.admit(&s.p, &send, 0).unwrap();
    let d = s.a.dispatch(&s.p, &c.command_id).unwrap();
    assert_eq!(d.binding.unwrap().selections[0].source_value_id, "model-1");
}
#[test]
fn leases_compete_renew_idempotently_and_never_survive_restart() {
    let mut s = Setup::new();
    let target = ControlLeaseTarget {
        resource: Some(control_lease_target::Resource::CreateScope(
            s.target.clone(),
        )),
    };
    let req = AcquireControlLease {
        request_id: new_id(),
        target: Some(target.clone()),
        request_nonce: vec![1; 16],
    };
    let g = s.a.acquire(&s.p, &req, 0).unwrap();
    assert!(s
        .a
        .acquire(
            &s.q,
            &AcquireControlLease {
                request_id: new_id(),
                ..req.clone()
            },
            0
        )
        .is_err());
    let proof = ControlLeaseProof {
        lease_id: g.lease_id,
        lease_generation: g.lease_generation,
    };
    let mut renew = RenewControlLease {
        request_id: new_id(),
        lease_proof: Some(proof.clone()),
        target: Some(target),
        request_nonce: vec![2; 16],
        expected_renew_sequence: 0,
    };
    let first = s.a.renew(&s.p, &renew, 0).unwrap();
    renew.request_nonce = vec![3; 16];
    let second = s.a.renew(&s.p, &renew, u64::MAX).unwrap();
    assert_eq!(second.renew_sequence, first.renew_sequence);
    assert!(second.remaining_ttl_ms <= first.remaining_ttl_ms);
    drop(s.a);
    let mut recovered = Authority::new(
        Store::open(s.dir.path(), &[1; 32], &[2; 32]).unwrap(),
        "desktop".into(),
        "identity-1".into(),
    )
    .unwrap();
    assert!(recovered.acquire(&s.p, &req, 0).is_err());
    assert!(recovered.renew(&s.p, &renew, 0).is_err());
}
#[test]
fn model_pages_bind_peer_revision_and_reject_tampered_cursor() {
    let mut s = Setup::new();
    let (id, _) = s.ready(ModelApplyMode::UpstreamSession);
    s.a.set_catalog(&id, catalog(ModelApplyMode::UpstreamSession, 70))
        .unwrap();
    let snapshot = s.a.store.snapshot(&id).unwrap();
    let m = snapshot.model_configuration.unwrap();
    let mut q = ReadModelOptions {
        session_id: id.clone(),
        runtime_epoch: snapshot.runtime_epoch.unwrap(),
        expected_model_revision: m.model_revision,
        expected_model_catalog_revision: m.model_catalog_revision,
        kind: ModelSettingKind::Model as i32,
        page_size: 32,
        request_nonce: vec![1; 16],
        ..Default::default()
    };
    let mut ids = HashSet::new();
    loop {
        let page = s.a.model_options(&s.p, &q).unwrap();
        for v in page.options {
            assert!(ids.insert(v.option_id));
        }
        if page.next_page_cursor.is_empty() {
            break;
        }
        q.page_cursor = page.next_page_cursor;
        assert!(s.a.model_options(&s.q, &q).is_err());
    }
    assert_eq!(ids.len(), 70);
    q.page_cursor.push('x');
    assert!(s.a.model_options(&s.p, &q).is_err());
}

#[test]
fn turn_binding_survives_a_later_setting_change_and_actual_report_is_separate() {
    let mut s = Setup::new();
    let (id, lease) = s.ready(ModelApplyMode::BridgeTurnOverride);
    let send = s.send(&id, lease.clone());
    let command = send.command.as_ref().unwrap();
    s.a.admit(&s.p, &send, 0).unwrap();
    let dispatch = s.a.dispatch(&s.p, &command.command_id).unwrap();
    let mut snapshot = s.a.store.snapshot(&id).unwrap();
    let binding = snapshot.active_turn_model_binding.clone().unwrap();
    assert_eq!(
        binding.selection_digest,
        dispatch.binding.unwrap().selection_digest
    );
    assert_eq!(
        snapshot.active_turn_model_report.as_ref().unwrap().kind,
        turn_model_report::Kind::TurnModelReportNotReported as i32
    );
    snapshot.state = session_snapshot::State::Ready as i32;
    s.a.complete(
        &s.p,
        &command.command_id,
        &dispatch.attempt,
        CommandStatus::Succeeded,
        Some(snapshot),
    )
    .unwrap();
    let setter = s.setter(&id, lease);
    s.a.admit(&s.p, &setter, 0).unwrap();
    let before = s.a.store.snapshot(&id).unwrap();
    assert_eq!(before.active_turn_model_binding.as_ref(), Some(&binding));
    assert!(before.model_configuration.as_ref().unwrap().model_revision > binding.model_revision);
    let mut report = RuntimeEvent {
        runtime_seq: 1,
        first_runtime_seq: 1,
        event: Some(runtime_event::Event::TurnModelReported(
            TurnModelReportedEvent {
                turn_id: before.active_turn_id.clone().unwrap(),
                source_evidence_digest: vec![8; 32],
                report: Some(TurnModelReport {
                    kind: turn_model_report::Kind::TurnModelReportModel as i32,
                    model_display_id: "fixture/actual-fallback".into(),
                    fallback_reported: true,
                    ..Default::default()
                }),
            },
        )),
        ..Default::default()
    };
    s.a.observe_runtime(&id, before.runtime_epoch.as_ref().unwrap(), &mut report)
        .unwrap();
    let after = s.a.store.snapshot(&id).unwrap();
    assert_eq!(after.active_turn_model_binding, Some(binding));
    assert_eq!(after.model_configuration, before.model_configuration);
    assert_eq!(
        after.active_turn_model_report.unwrap().model_display_id,
        "fixture/actual-fallback"
    );
    let revision = s.a.store.revision().unwrap();
    if let Some(runtime_event::Event::TurnModelReported(v)) = report.event.as_mut() {
        v.turn_id = "old-turn".into();
    }
    report.first_runtime_seq = 2;
    report.runtime_seq = 2;
    assert!(s
        .a
        .observe_runtime(&id, before.runtime_epoch.as_ref().unwrap(), &mut report)
        .is_err());
    assert_eq!(s.a.store.revision().unwrap(), revision);
}

#[test]
fn model_report_reopen_keeps_only_contiguous_runtime_evidence() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let open = || Store::open(directory.path(), &[1; 32], &[2; 32]);
    let mut authority = Authority::new(open()?, "desktop".into(), "identity".into())?;
    let session = "model-session";
    let epoch = "model-epoch";
    let turn_id = "model-turn";
    let model_binding = TurnModelBinding {
        model_revision: 3,
        selection_digest: vec![8; 32],
        ..Default::default()
    };
    authority.save_new_session(&SessionSnapshot {
        session_id: session.into(),
        runtime_epoch: Some(epoch.into()),
        active_turn_id: Some(turn_id.into()),
        active_turn_model_binding: Some(model_binding.clone()),
        state: session_snapshot::State::Running as i32,
        ..Default::default()
    })?;
    let model_report = |seq, model: &str| RuntimeEvent {
        runtime_seq: seq,
        first_runtime_seq: seq,
        event: Some(runtime_event::Event::TurnModelReported(
            TurnModelReportedEvent {
                turn_id: turn_id.into(),
                source_evidence_digest: vec![seq as u8; 32],
                report: Some(TurnModelReport {
                    kind: turn_model_report::Kind::TurnModelReportModel as i32,
                    model_display_id: model.into(),
                    ..Default::default()
                }),
            },
        )),
        ..Default::default()
    };
    let mut valid = model_report(1, "fixture/confirmed");
    authority.observe_runtime(session, epoch, &mut valid)?;
    let snapshot = authority.store.snapshot(session)?;
    let revision = authority.store.revision()?;
    assert!(authority
        .observe_runtime(session, epoch, &mut model_report(3, "fixture/gap"))
        .is_err());
    assert_eq!(
        authority.store.snapshot(session)?,
        snapshot,
        "a gap must not change the model report or revisions"
    );
    assert!(authority
        .observe_runtime(session, epoch, &mut model_report(1, "fixture/replay"))
        .is_err());
    drop(authority);

    let store = open()?;
    assert_eq!(store.snapshot(session)?, snapshot);
    assert_eq!(snapshot.active_turn_model_binding, Some(model_binding));
    assert_eq!(store.revision()?, revision);
    assert_eq!(store.event_cursor(session, epoch)?, 1);
    assert_eq!(store.history(session, epoch, 0, 10)?, vec![valid]);
    Ok(())
}

#[test]
fn model_report_event_write_failure_recovers_without_reapplying_control() -> Result<()> {
    model_report_event_write_failure(false, false)?;
    model_report_event_write_failure(true, false)
}

#[test]
fn cache_rebuild_does_not_replay_discarded_control_events() -> Result<()> {
    model_report_event_write_failure(true, true)
}

#[test]
fn accepted_runtime_event_survives_failed_cleanup_without_duplicate_history() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let open = || Store::open(directory.path(), &[1; 32], &[2; 32]);
    let mut authority = Authority::new(open()?, "desktop".into(), "identity".into())?;
    let (session, epoch, turn) = ("model-session", "model-epoch", "model-turn");
    authority.save_new_session(&SessionSnapshot {
        session_id: session.into(),
        runtime_epoch: Some(epoch.into()),
        active_turn_id: Some(turn.into()),
        state: session_snapshot::State::Closed as i32,
        ..Default::default()
    })?;
    authority.store.control.execute_batch(
        "CREATE TEMP TRIGGER fixture_stop_cleanup BEFORE DELETE ON runtime_event_recovery
         BEGIN SELECT RAISE(ABORT, 'fixture cleanup interrupted'); END;",
    )?;
    let report = TurnModelReport {
        kind: turn_model_report::Kind::TurnModelReportModel as i32,
        model_display_id: "fixture/durable-model".into(),
        ..Default::default()
    };
    let mut event = RuntimeEvent {
        first_runtime_seq: 1,
        runtime_seq: 1,
        event: Some(runtime_event::Event::TurnModelReported(
            TurnModelReportedEvent {
                turn_id: turn.into(),
                source_evidence_digest: vec![7; 32],
                report: Some(report.clone()),
            },
        )),
        ..Default::default()
    };
    let failure = authority
        .observe_runtime(session, epoch, &mut event)
        .unwrap_err();
    assert!(failure.to_string().contains("fixture cleanup interrupted"));
    assert_eq!(authority.store.event_cursor(session, epoch)?, 1);
    let revision = authority.store.revision()?;
    let snapshot = authority.store.snapshot(session)?;
    assert_eq!(snapshot.active_turn_model_report, Some(report));
    assert_eq!(
        authority.store.history(session, epoch, 0, 10)?,
        vec![event.clone()]
    );
    drop(authority);

    let mut authority = Authority::new(open()?, "desktop".into(), "identity".into())?;
    assert_eq!(authority.store.snapshot(session)?, snapshot);
    assert_eq!(authority.store.event_cursor(session, epoch)?, 1);
    let pending: u64 = authority.store.control.query_row(
        "SELECT count(*) FROM runtime_event_recovery",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(pending, 0);
    assert!(authority
        .observe_runtime(session, epoch, &mut event)
        .is_err());
    assert_eq!(authority.store.revision()?, revision);
    assert_eq!(authority.store.history(session, epoch, 0, 10)?, vec![event]);
    Ok(())
}

fn model_report_event_write_failure(reopen: bool, rebuild: bool) -> Result<()> {
    let directory = tempfile::tempdir()?;
    let open = || Store::open(directory.path(), &[1; 32], &[2; 32]);
    let mut authority = Authority::new(open()?, "desktop".into(), "identity".into())?;
    let (session, epoch, turn) = ("model-session", "model-epoch", "model-turn");
    authority.save_new_session(&SessionSnapshot {
        session_id: session.into(),
        runtime_epoch: Some(epoch.into()),
        active_turn_id: Some(turn.into()),
        state: session_snapshot::State::Running as i32,
        ..Default::default()
    })?;
    let report = TurnModelReport {
        kind: turn_model_report::Kind::TurnModelReportModel as i32,
        model_display_id: "fixture/recovered-model".into(),
        ..Default::default()
    };
    let mut event = RuntimeEvent {
        first_runtime_seq: 1,
        runtime_seq: 1,
        event: Some(runtime_event::Event::TurnModelReported(
            TurnModelReportedEvent {
                turn_id: turn.into(),
                source_evidence_digest: vec![7; 32],
                report: Some(report.clone()),
            },
        )),
        ..Default::default()
    };
    let pending = |a: &Authority| -> Result<bool> {
        Ok(a.store.control.query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_event_recovery WHERE session=?)",
            [session],
            |r| r.get(0),
        )?)
    };
    authority
        .store
        .events
        .pragma_update(None, "query_only", true)?;
    let failure = authority
        .observe_runtime(session, epoch, &mut event)
        .unwrap_err();
    assert!(matches!(failure.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::SqliteFailure(error, _))
        if error.code == rusqlite::ErrorCode::ReadOnly));
    let accepted = authority.store.snapshot(session)?;
    assert_eq!(accepted.active_turn_model_report, Some(report.clone()));
    assert_eq!(authority.store.event_cursor(session, epoch)?, 0);
    assert!(pending(&authority)?);
    let expected_commit = accepted.control_revision;
    if rebuild {
        authority
            .store
            .events
            .pragma_update(None, "query_only", false)?;
        authority.store.rebuild_event_cache()?;
    }
    if reopen {
        drop(authority);
        authority = Authority::new(open()?, "desktop".into(), "identity".into())?;
        assert_eq!(
            authority.store.event_cursor(session, epoch)?,
            u64::from(!rebuild)
        );
    } else {
        authority
            .store
            .events
            .pragma_update(None, "query_only", false)?;
    }
    let before_retry = authority.store.revision()?;
    let replay = authority.observe_runtime(session, epoch, &mut event);
    let after_retry = authority.store.revision()?;
    let snapshot = authority.store.snapshot(session)?;
    assert_eq!(snapshot.active_turn_model_report, Some(report));
    assert_eq!(
        (
            authority.store.event_cursor(session, epoch)?,
            replay.is_ok(),
            after_retry == before_retry
        ),
        (u64::from(!rebuild), false, true),
        "repair must replay only the missing event, without accepting the same event again"
    );
    assert!(!pending(&authority)?);
    assert_eq!(event.control_revision, expected_commit);
    let history = authority.store.history(session, epoch, 0, 10)?;
    if rebuild {
        assert!(history.is_empty());
        assert!(!snapshot.runtime_history_complete && !snapshot.materialized_items_complete);
    } else {
        assert_eq!(history, vec![event]);
    }
    assert_eq!(
        authority
            .store
            .events
            .pragma_query_value(None, "synchronous", |r| r.get::<_, i32>(0))?,
        1,
        "streaming cache remains WAL/NORMAL"
    );
    Ok(())
}
