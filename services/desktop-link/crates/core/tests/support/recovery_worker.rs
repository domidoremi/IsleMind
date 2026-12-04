//! Disposable process; all identities, projects and keys here are synthetic fixtures.
use anyhow::{Context, Result};
use desktop_link_core::{
    authority::{Authority, Grant, ModelCatalog, Peer},
    drafts::{Binding, Destination},
    new_id,
    protocol::*,
    store::Store,
};
use std::{io::Write, path::Path};
fn checkpoint(command: &RemoteCommand) -> Result<()> {
    println!("{}", serde_json::to_string(command)?);
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(())
}
fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let stage = args.get(1).context("stage")?;
    let store = Store::open(Path::new(&args[0]), &[31; 32], &[32; 32])?;
    let mut a = Authority::new(store, "recovery-pc".into(), "recovery-identity".into())?;
    let p = Peer {
        device: "recovery-phone".into(),
        epoch: "recovery-pair".into(),
        public_key: vec![7; 32],
    };
    a.pair(
        &p,
        &[Grant {
            environment: "fixture".into(),
            project: "fixture".into(),
            profile: "fixture".into(),
            scope_revision: 1,
            capability_revision: "fixture-1".into(),
            permissions: (1..=7).collect(),
        }],
    )?;
    let target = CreateSessionTarget {
        device_id: a.device.clone(),
        environment_id: "fixture".into(),
        project_id: "fixture".into(),
        agent_profile_id: "fixture".into(),
        scope_revision: 1,
        capability_revision: "fixture-1".into(),
    };
    let c = seal_command(RemoteCommand {
        client_device_id: p.device.clone(),
        pairing_epoch: p.epoch.clone(),
        command_id: new_id(),
        body: Some(remote_command::Body::CreateSession(CreateSessionCommand {
            target: Some(target.clone()),
            payload: Some(CreateSession {}),
        })),
        ..Default::default()
    });
    let draft = new_id();
    a.store.save_draft(
        &draft,
        None,
        &Binding {
            client_device_id: p.device.clone(),
            pairing_epoch: p.epoch.clone(),
            destination: Destination::New {
                target: target.clone(),
            },
        },
        "Crash recovery draft",
    )?;
    if stage == "draft" {
        return checkpoint(&c);
    }
    a.store.promote_draft(&draft, 1, &c)?;
    if stage == "outbox" {
        return checkpoint(&c);
    }
    let g = a.acquire(
        &p,
        &AcquireControlLease {
            request_id: new_id(),
            target: Some(ControlLeaseTarget {
                resource: Some(control_lease_target::Resource::CreateScope(target)),
            }),
            request_nonce: vec![1; 16],
        },
        0,
    )?;
    a.admit(
        &p,
        &SubmitRemoteCommand {
            command: Some(c.clone()),
            lease_proof: Some(ControlLeaseProof {
                lease_id: g.lease_id,
                lease_generation: g.lease_generation,
            }),
            request_nonce: vec![2; 16],
        },
        0,
    )?;
    if stage == "ack" {
        return checkpoint(&c);
    }
    let d = a.dispatch(&p, &c.command_id)?;
    if stage == "barrier" {
        return checkpoint(&c);
    }
    let catalog = ModelCatalog {
        apply_mode: ModelApplyMode::UpstreamSession,
        selectors: vec![AdapterModelSelectorCatalog {
            selector: Some(AdapterModelSelector {
                current: Some(AdapterModelValue {
                    kind: 1,
                    source_selector_id: "model".into(),
                    source_value_id: "fixture-a".into(),
                }),
                apply_mode: ModelApplyMode::UpstreamSession as i32,
                total_options: 1,
                ..Default::default()
            }),
            options: vec![AdapterModelOption {
                source_value_id: "fixture-a".into(),
                display_name: "Fixture A".into(),
                ..Default::default()
            }],
        }],
    };
    if stage == "upstream" {
        a.set_catalog(&d.session, catalog)?;
        return checkpoint(&c);
    }
    a.install_catalog(&d.session, catalog, Some((&p, &c.command_id, &d.attempt)))?;
    if stage == "terminal" {
        return checkpoint(&c);
    }
    let receipt = a
        .store
        .receipt(&p.device, &p.epoch, &c.command_id)?
        .context("terminal")?;
    a.store.apply_receipt(&receipt)?;
    checkpoint(&c)
}
