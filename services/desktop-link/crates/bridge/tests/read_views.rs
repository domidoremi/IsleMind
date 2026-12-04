use desktop_link_bridge::service::{Config, Service};
use desktop_link_bridge::views::Views;
use desktop_link_core::{
    authority::{Authority, Grant, Peer},
    new_id,
    protocol::*,
    store::Store,
};
use sha2::{Digest, Sha256};

#[tokio::test]
async fn runtime_replay_distinguishes_retention_from_a_caught_up_reader() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path(), &[51; 32], &[52; 32])?;
    let mut authority = Authority::new(store, "pc".into(), new_id())?;
    let phone = Peer {
        device: "phone".into(),
        epoch: new_id(),
        public_key: vec![8; 32],
    };
    authority.pair(
        &phone,
        &[Grant {
            environment: "test".into(),
            project: "test".into(),
            profile: "test".into(),
            scope_revision: 1,
            capability_revision: "fixture".into(),
            permissions: vec![1],
        }],
    )?;
    let session = new_id();
    let epoch = new_id();
    let turn = new_id();
    authority.save_new_session(&SessionSnapshot {
        session_id: session.clone(),
        runtime_epoch: Some(epoch.clone()),
        active_turn_id: Some(turn.clone()),
        environment_id: "test".into(),
        project_id: "test".into(),
        agent_profile_id: "test".into(),
        capability_revision: Some("fixture".into()),
        scope_revision: 1,
        state: session_snapshot::State::Running as i32,
        ..Default::default()
    })?;
    let report = TurnModelReport {
        kind: turn_model_report::Kind::TurnModelReportModel as i32,
        model_display_id: "fixture/model".into(),
        ..Default::default()
    };
    let mut event = RuntimeEvent {
        first_runtime_seq: 1,
        runtime_seq: 1,
        event: Some(runtime_event::Event::TurnModelReported(
            TurnModelReportedEvent {
                turn_id: turn,
                source_evidence_digest: vec![7; 32],
                report: Some(report.clone()),
            },
        )),
        ..Default::default()
    };
    authority.observe_runtime(&session, &epoch, &mut event)?;
    let bridge = Service::new(
        authority,
        Config {
            adapter_executable: std::env::current_exe()?,
            trusted_profile_key: "00".repeat(32),
            offline_test: true,
            conformance_test: false,
            projects: vec![],
            profiles: vec![],
        },
    )?;
    let since = |seq| {
        bridge.handle(
            &phone,
            ClientRequest {
                request: Some(client_request::Request::SubscribeRuntime(
                    SubscribeRuntime {
                        subscription_id: "fixture-subscription".into(),
                        session_id: session.clone(),
                        runtime_epoch: epoch.clone(),
                        after_runtime_seq: seq,
                        request_nonce: vec![3; 16],
                    },
                )),
            },
        )
    };
    assert!(matches!(since(0).await?.message,
        Some(bridge_message::Message::RuntimeEvents(batch)) if batch.events == vec![event]));

    // Pressure from another session can evict this session's entire replay window.
    let pressure: Vec<_> = (1..=24)
        .map(|seq| RuntimeEvent {
            first_runtime_seq: seq,
            runtime_seq: seq,
            event: Some(runtime_event::Event::Activity(ActivityEvent {
                display_label: "x".repeat(48 * 1024),
                ..Default::default()
            })),
            ..Default::default()
        })
        .collect();
    {
        let mut authority = bridge.authority.lock().unwrap();
        authority
            .store
            .append_events("busy", "busy-epoch", &pressure, 1024 * 1024)?;
        assert!(authority.store.history(&session, &epoch, 0, 10)?.is_empty());
        assert_eq!(authority.store.event_cursor(&session, &epoch)?, 1);
    }
    let behind = since(0).await?.message;
    assert!(
        matches!(behind, Some(bridge_message::Message::RuntimeGap(ref gap))
        if gap.oldest_available_runtime_seq == 0 && gap.current_runtime_watermark == 1),
        "a missing event history must be reported as a gap: {behind:?}"
    );
    assert!(matches!(since(1).await?.message,
        Some(bridge_message::Message::RuntimeEvents(batch)) if batch.events.is_empty()));
    {
        let mut authority = bridge.authority.lock().unwrap();
        let mut snapshot = authority.store.snapshot(&session)?;
        // A control snapshot can be committed before the event cache catches up.
        snapshot.runtime_watermark = 2;
        snapshot.runtime_history_complete = true;
        snapshot.materialized_items_complete = true;
        authority.save_new_session(&snapshot)?;
    }
    assert!(matches!(since(1).await?.message,
        Some(bridge_message::Message::RuntimeGap(gap)) if gap.current_runtime_watermark == 2));
    let reply = bridge
        .handle(
            &phone,
            ClientRequest {
                request: Some(client_request::Request::FetchSessionSnapshot(
                    FetchSessionSnapshot {
                        session_id: session,
                        request_nonce: vec![4; 16],
                    },
                )),
            },
        )
        .await?;
    assert!(
        matches!(reply.message, Some(bridge_message::Message::SessionSnapshot(snapshot))
        if snapshot.active_turn_model_report == Some(report) && snapshot.runtime_watermark == 2
            && !snapshot.runtime_history_complete && !snapshot.materialized_items_complete)
    );
    Ok(())
}

#[tokio::test]
async fn history_reports_expiration_only_for_a_currently_authorized_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), &[51; 32], &[52; 32]).unwrap();
    let mut a = Authority::new(store, "pc".into(), new_id()).unwrap();
    let phone = Peer {
        device: "phone".into(),
        epoch: new_id(),
        public_key: vec![8; 32],
    };
    let other = Peer {
        device: "other".into(),
        epoch: new_id(),
        public_key: vec![9; 32],
    };
    let grant = Grant {
        environment: "test".into(),
        project: "test".into(),
        profile: "test".into(),
        scope_revision: 1,
        capability_revision: "fixture".into(),
        permissions: vec![1],
    };
    a.pair(&phone, std::slice::from_ref(&grant)).unwrap();
    a.pair(&other, std::slice::from_ref(&grant)).unwrap();
    let session_id = new_id();
    a.save_new_session(&SessionSnapshot {
        session_id: session_id.clone(),
        runtime_epoch: Some(new_id()),
        environment_id: "test".into(),
        project_id: "test".into(),
        agent_profile_id: "test".into(),
        capability_revision: Some("fixture".into()),
        scope_revision: 1,
        state: session_snapshot::State::Ready as i32,
        ..Default::default()
    })
    .unwrap();
    let bridge = Service::new(
        a,
        Config {
            adapter_executable: std::env::current_exe().unwrap(),
            trusted_profile_key: "00".repeat(32),
            offline_test: true,
            conformance_test: false,
            projects: vec![],
            profiles: vec![],
        },
    )
    .unwrap();
    let nonce = vec![3; 16];
    let request = |cursor: String| ClientRequest {
        request: Some(client_request::Request::ReadSessionHistory(
            ReadSessionHistory {
                session_id: session_id.clone(),
                before_page_cursor: cursor,
                page_size: 1,
                request_nonce: nonce.clone(),
                ..Default::default()
            },
        )),
    };
    let first = bridge.handle(&phone, request(String::new())).await.unwrap();
    let Some(bridge_message::Message::SessionHistory(page)) = first.message else {
        panic!("expected history")
    };
    let cursor = |view: &str, expiry| {
        let authority = bridge.authority.lock().unwrap();
        let signed = authority
            .cursors
            .issue_expiring_at(
                &format!("{}:{}", phone.device, phone.epoch),
                &format!("history:{session_id}:{view}"),
                &authority.grant_revision(&phone).unwrap().to_string(),
                0,
                expiry,
            )
            .unwrap();
        format!("{view}:{signed}")
    };
    let expired = cursor(&page.history_view_id, 0);
    let reply = bridge
        .handle(&phone, request(expired.clone()))
        .await
        .unwrap();
    assert_eq!(
        reply.message,
        Some(bridge_message::Message::Error(BridgeError {
            request_nonce: nonce.clone(),
            code: bridge_error::Code::BridgeErrorStaleCursor as i32,
        }))
    );
    for (peer, cursor) in [
        (&other, expired.clone()),
        (&phone, format!("{}:", page.history_view_id)),
        (&phone, format!("{expired}!")),
        (
            &phone,
            cursor("unknown-view", desktop_link_core::unix_ms() + 60_000),
        ),
    ] {
        assert!(bridge.handle(peer, request(cursor)).await.is_err());
    }
    bridge
        .authority
        .lock()
        .unwrap()
        .set_grants_local(&phone, std::slice::from_ref(&grant))
        .unwrap();
    assert!(
        bridge.handle(&phone, request(expired)).await.is_err(),
        "old grant revision remains rejected"
    );
    let expired = cursor(&page.history_view_id, 0);
    bridge
        .authority
        .lock()
        .unwrap()
        .set_grants_local(&phone, &[])
        .unwrap();
    assert!(
        bridge.handle(&phone, request(expired)).await.is_err(),
        "revoked read remains rejected"
    );
}

#[test]
fn history_view_freezes_growing_utf8_content_and_binds_reader_grant_and_session() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path(), &[51; 32], &[52; 32]).unwrap();
    let mut a = Authority::new(store, "pc".into(), new_id()).unwrap();
    let p = Peer {
        device: "phone".into(),
        epoch: new_id(),
        public_key: vec![8; 32],
    };
    let q = Peer {
        device: "other".into(),
        epoch: new_id(),
        public_key: vec![9; 32],
    };
    let grant = Grant {
        environment: "test".into(),
        project: "test".into(),
        profile: "test".into(),
        scope_revision: 1,
        capability_revision: "test-1".into(),
        permissions: (1..=7).collect(),
    };
    a.pair(&p, std::slice::from_ref(&grant)).unwrap();
    a.pair(&q, std::slice::from_ref(&grant)).unwrap();
    let session = new_id();
    let epoch = new_id();
    a.save_new_session(&SessionSnapshot {
        session_id: session.clone(),
        runtime_epoch: Some(epoch.clone()),
        environment_id: "test".into(),
        project_id: "test".into(),
        agent_profile_id: "test".into(),
        capability_revision: Some("test-1".into()),
        scope_revision: 1,
        state: session_snapshot::State::Ready as i32,
        ..Default::default()
    })
    .unwrap();
    let content = "离线🏝️".repeat(1600).into_bytes();
    let item = new_id();
    let created = RuntimeEvent {
        runtime_seq: 1,
        first_runtime_seq: 1,
        event: Some(runtime_event::Event::MessageItemCreated(
            MessageItemCreatedEvent {
                item_id: item.clone(),
                role: 2,
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let delta = RuntimeEvent {
        runtime_seq: 2,
        first_runtime_seq: 2,
        event: Some(runtime_event::Event::MessageDelta(MessageDeltaEvent {
            item_id: item.clone(),
            utf8_delta: content[..content.len() / 2].to_vec(),
            ..Default::default()
        })),
        ..Default::default()
    };
    a.store
        .append_events(&session, &epoch, &[created, delta], 64 * 1024 * 1024)
        .unwrap();
    let mut views = Views::default();
    let request = ReadSessionHistory {
        session_id: session.clone(),
        page_size: 16,
        ..Default::default()
    };
    let page = views.history(&a, &p, &request).unwrap();
    let Some(materialized_item::Content::Message(m)) = &page.items[0].content else {
        panic!()
    };
    let mut output = m.utf8_prefix.clone();
    let mut cursor = m.next_content_cursor.clone();
    let frozen_total = m.total_utf8_bytes;
    let digest = m.content_digest.clone();
    let events = [
        RuntimeEvent {
            runtime_seq: 3,
            first_runtime_seq: 3,
            event: Some(runtime_event::Event::MessageDelta(MessageDeltaEvent {
                item_id: item.clone(),
                byte_offset: frozen_total,
                utf8_delta: content[frozen_total as usize..].to_vec(),
            })),
            ..Default::default()
        },
        RuntimeEvent {
            runtime_seq: 4,
            first_runtime_seq: 4,
            event: Some(runtime_event::Event::ItemCompleted(ItemCompletedEvent {
                item_id: item.clone(),
                total_utf8_bytes: content.len() as u64,
                final_content_digest: Sha256::digest(&content).to_vec(),
            })),
            ..Default::default()
        },
    ];
    a.store
        .append_events(&session, &epoch, &events, 64 * 1024 * 1024)
        .unwrap();
    while !cursor.is_empty() {
        let req = ReadItemContent {
            session_id: session.clone(),
            content_cursor: cursor.clone(),
            max_bytes: 4096,
            ..Default::default()
        };
        assert!(views.content(&a, &q, &req).is_err());
        let mut bad = req.clone();
        bad.content_cursor.push('x');
        assert!(views.content(&a, &p, &bad).is_err());
        let chunk = views.content(&a, &p, &req).unwrap();
        assert_eq!(chunk.total_utf8_bytes, frozen_total);
        assert_eq!(chunk.content_digest, digest);
        output.extend(chunk.utf8_content);
        cursor = chunk.next_content_cursor;
    }
    assert_eq!(output, content[..frozen_total as usize]);
    assert_eq!(digest, Sha256::digest(&output).to_vec());
    let refreshed = views
        .history(
            &a,
            &p,
            &ReadSessionHistory {
                replaces_history_view_id: page.history_view_id.clone(),
                ..request.clone()
            },
        )
        .unwrap();
    let Some(materialized_item::Content::Message(m)) = &refreshed.items[0].content else {
        panic!()
    };
    assert!(m.terminal);
    assert_eq!(m.total_utf8_bytes, content.len() as u64);
    let cursor = m.next_content_cursor.clone();
    a.set_grants_local(&p, &[grant]).unwrap();
    assert!(views
        .content(
            &a,
            &p,
            &ReadItemContent {
                session_id: session,
                content_cursor: cursor,
                max_bytes: 4096,
                ..Default::default()
            }
        )
        .is_err());
}
