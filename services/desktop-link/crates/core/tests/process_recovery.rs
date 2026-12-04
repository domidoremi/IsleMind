#![cfg(feature = "offline-tests")]
use desktop_link_core::{
    authority::{Admission, Authority, Peer},
    protocol::*,
    store::Store,
};
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    sync::mpsc,
    time::Duration,
};

#[test]
fn forced_process_death_preserves_draft_outbox_ledger_barrier_and_terminal() {
    for stage in [
        "draft",
        "outbox",
        "ack",
        "barrier",
        "upstream",
        "terminal",
        "phone-receipt",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let worker = std::env::var_os("DESKTOP_LINK_RECOVERY_WORKER")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_desktop-link-recovery-worker").into());
        let mut child = Command::new(worker)
            .arg(dir.path())
            .arg(stage)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let output = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            let result = BufReader::new(output).read_line(&mut line).map(|_| line);
            let _ = tx.send(result);
        });
        let line = rx.recv_timeout(Duration::from_secs(15)).unwrap().unwrap();
        let command: RemoteCommand =
            serde_json::from_str(&line).unwrap_or_else(|_| panic!("worker did not reach {stage}"));
        child.kill().unwrap();
        child.wait().unwrap();
        let store = Store::open(dir.path(), &[31; 32], &[32; 32]).unwrap();
        assert_eq!(store.drafts().unwrap()[0].text, "Crash recovery draft");
        assert_eq!(
            store.outbox().unwrap().len(),
            if stage == "draft" { 0 } else { 1 }
        );
        let mut a =
            Authority::new(store, "recovery-pc".into(), "recovery-identity".into()).unwrap();
        let receipt = a
            .store
            .receipt(
                &command.client_device_id,
                &command.pairing_epoch,
                &command.command_id,
            )
            .unwrap();
        if matches!(stage, "draft" | "outbox") {
            assert!(receipt.is_none());
            continue;
        }
        let receipt = receipt.unwrap();
        assert_eq!(
            receipt.status,
            match stage {
                "ack" => CommandStatus::Rejected,
                "barrier" | "upstream" => CommandStatus::UnknownOutcome,
                _ => CommandStatus::Succeeded,
            } as i32,
            "{stage}"
        );
        let peer = Peer {
            device: command.client_device_id.clone(),
            epoch: command.pairing_epoch.clone(),
            public_key: vec![7; 32],
        };
        assert!(
            matches!(a.lookup_command(&peer,&command).unwrap(),Some(Admission::Existing(ref r)) if r==&receipt)
        );
        assert!(a.dispatch(&peer, &command.command_id).is_err());
        let revision = a.store.revision().unwrap();
        drop(a);
        let mut a = Authority::new(
            Store::open(dir.path(), &[31; 32], &[32; 32]).unwrap(),
            "recovery-pc".into(),
            "recovery-identity".into(),
        )
        .unwrap();
        assert_eq!(
            a.store.revision().unwrap(),
            revision,
            "recovery is idempotent"
        );
        a.store.rebuild_event_cache().unwrap();
        assert_eq!(
            a.store
                .receipt(&peer.device, &peer.epoch, &command.command_id)
                .unwrap()
                .unwrap(),
            receipt,
            "event rebuild cannot change an execution receipt"
        );
        assert!(
            !a.store
                .snapshot(receipt.session_id.as_ref().unwrap())
                .unwrap()
                .runtime_history_complete
        );
    }
}
