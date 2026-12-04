//! Dedicated acceptance-only Adapter entrypoint. Product main and Host stay
//! untouched; upstream tracing is enabled explicitly only by this executable.
use anyhow::{ensure, Context, Result};
use desktop_link_adapter::{
    driver::Upstream,
    host::{read_ipc, write_ipc, Host},
    profile::SignedProfile,
    supervision::ManagedJob,
};
use desktop_link_protocol::{adapter_envelope, AdapterEnvelope, AdapterHello};
use serde_json::json;
use std::{
    fs::{File, OpenOptions},
    io::Write,
};
use tokio::time::{timeout, Duration};

fn record(
    file: &mut File,
    sequence: &mut u64,
    direction: &str,
    envelope: &AdapterEnvelope,
) -> Result<()> {
    *sequence += 1;
    let mut line =
        serde_json::to_vec(&json!({"seq":sequence,"direction":direction,"envelope":envelope}))?;
    line.push(b'\n');
    ensure!(
        file.metadata()?.len().saturating_add(line.len() as u64) <= 64 * 1024 * 1024,
        "private IPC trace bound"
    );
    file.write_all(&line)?;
    file.flush()?;
    Ok(())
}
pub async fn run(args: &[String]) -> Result<()> {
    ensure!(
        args.len() == 3 && args[2] == "--conformance-test",
        "explicit adapter conformance mode required"
    );
    let key: [u8; 32] = hex::decode(&args[1])?
        .try_into()
        .map_err(|_| anyhow::anyhow!("profile key length"))?;
    let signed: SignedProfile = serde_json::from_slice(&std::fs::read(&args[0])?)?;
    let profile = signed.verify(&key, false)?;
    profile.validate_conformance()?;
    let _job = ManagedJob::join_current_process()?;
    let output = std::env::current_exe()?
        .parent()
        .context("dedicated adapter directory")?
        .to_path_buf();
    let mut ipc = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(output.join("adapter-ipc.jsonl"))?;
    let mut ipc_sequence = 0;
    let mut stop_observations = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(output.join("stop-ipc-observations.jsonl"))?;
    let (observe, mut observations) = tokio::sync::mpsc::unbounded_channel();
    let native_path = output.join("native.jsonl");
    let observation_writer = tokio::task::spawn_blocking(move || {
        while let Some((sequence, reply)) = observations.blocking_recv() {
            let checkpoint = super::rows(&native_path)?;
            let mut line = serde_json::to_vec(&json!({
                "source":"adapter-ipc-event-after-forward",
                "ipcSequence":sequence,"reply":reply,
                "nativeCheckpoint":checkpoint,"phoneReceipt":null,
            }))?;
            line.push(b'\n');
            ensure!(
                stop_observations
                    .metadata()?
                    .len()
                    .saturating_add(line.len() as u64)
                    <= 64 * 1024 * 1024,
                "stop event trace bound"
            );
            stop_observations.write_all(&line)?;
            stop_observations.flush()?;
        }
        Ok::<(), anyhow::Error>(())
    });
    let result = timeout(Duration::from_secs(super::ADAPTER_LIMIT_SECONDS), async {
        let mut host =
            Host::new(Upstream::spawn_traced(profile, &output.join("native.jsonl")).await?);
        let mut input = tokio::io::stdin();
        let mut stdout = tokio::io::stdout();
        let (tx, mut commands) = tokio::sync::mpsc::channel(32);
        tokio::spawn(async move {
            while let Ok(command) = read_ipc(&mut input).await {
                if tx.send(command).await.is_err() {
                    break;
                }
            }
        });
        let hello = AdapterEnvelope {
            body: Some(adapter_envelope::Body::Hello(AdapterHello {
                protocol_major: 1,
                protocol_minor: 0,
                schema_fingerprint: desktop_link_protocol::schema_fingerprint(),
                adapter_version: "0.1.0".into(),
                runtime_version: host.upstream.profile.runtime_version.clone(),
                supports_multiple_sessions: true,
            })),
        };
        record(&mut ipc, &mut ipc_sequence, "from_adapter", &hello)?;
        write_ipc(&mut stdout, hello).await?;
        loop {
            let replies = tokio::select! {
                command=commands.recv()=>{
                    let command=command.context("Bridge IPC closed")?;
                    record(&mut ipc,&mut ipc_sequence,"to_adapter",&command)?;
                    host.command(command).await?
                },
                update=host.upstream.receive()=>host.upstream_message(update?).await?,
            };
            for reply in replies {
                record(&mut ipc, &mut ipc_sequence, "from_adapter", &reply)?;
                let stop_reply = match &reply.body {
                    Some(adapter_envelope::Body::Reply(value)) if value.interrupt_outcome != 0 => {
                        Some(value.clone())
                    }
                    _ => None,
                };
                write_ipc(&mut stdout, reply).await?;
                if let Some(reply) = stop_reply {
                    // A separate observer runs after forwarding. It cannot hold
                    // a later ACK/terminal to manufacture a Phone window.
                    observe.send((ipc_sequence, reply))?;
                }
                ensure!(
                    !observation_writer.is_finished(),
                    "stop event observer failed"
                );
            }
        }
        #[allow(unreachable_code)]
        Ok::<(), anyhow::Error>(())
    })
    .await;
    // Tokio stdin uses an uncancellable blocking read. This is a dedicated child
    // executable, so exit after saving/forwarding all completed IPC records.
    match &result {
        Err(error) => eprintln!("acceptance adapter deadline: {error}"),
        Ok(Err(error)) => eprintln!("acceptance adapter closed: {error:#}"),
        Ok(Ok(())) => {}
    }
    std::process::exit(if matches!(result, Ok(Ok(()))) { 0 } else { 1 });
}
