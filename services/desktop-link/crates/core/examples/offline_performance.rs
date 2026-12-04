//! Component benchmark with synthetic data, real SQLCipher, 10k events and 8 sessions.
//! It measures native storage/queue cost, not device UI or cross-network performance.
use anyhow::Result;
use desktop_link_core::{protocol::*, store::Store};
use sha2::{Digest, Sha256};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Instant,
};

#[cfg(target_os = "linux")]
fn process_resources() -> Result<(u64, u64)> {
    let stat = std::fs::read_to_string("/proc/self/stat")?;
    let fields: Vec<_> = stat
        .rsplit_once(')')
        .unwrap()
        .1
        .split_whitespace()
        .collect();
    let cpu_ticks = fields[11].parse::<u64>()? + fields[12].parse::<u64>()?;
    let status = std::fs::read_to_string("/proc/self/status")?;
    let peak_rss = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))
        .ok_or_else(|| anyhow::anyhow!("peak RSS unavailable"))?
        .split_whitespace()
        .next()
        .unwrap()
        .parse::<u64>()?
        * 1024;
    Ok((cpu_ticks, peak_rss))
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let output = std::env::args()
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("report output required"))?;
    let directory = tempfile::tempdir()?;
    let mut store = Store::open(directory.path(), &[91; 32], &[92; 32])?;
    #[cfg(target_os = "linux")]
    let (cpu_start, ticks_per_second) = {
        let value = std::process::Command::new("getconf")
            .arg("CLK_TCK")
            .output()?;
        anyhow::ensure!(value.status.success(), "clock tick query failed");
        (
            process_resources()?.0,
            std::str::from_utf8(&value.stdout)?.trim().parse::<u64>()?,
        )
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel::<(String, Vec<RuntimeEvent>)>(32);
    let peak = Arc::new(AtomicUsize::new(0));
    let producer_peak = peak.clone();
    let chunk = "离线🏝️".repeat(256).into_bytes();
    let chunk_bytes = chunk.len();
    let mut final_digest = Sha256::new();
    for _ in 0..1248 {
        final_digest.update(&chunk);
    }
    let final_digest = final_digest.finalize().to_vec();
    let producer = tokio::spawn(async move {
        for start in (1u64..=1250).step_by(32) {
            for session in 0..8 {
                let mut events = vec![];
                for seq in start..=(start + 31).min(1250) {
                    let event = if seq == 1 {
                        runtime_event::Event::MessageItemCreated(MessageItemCreatedEvent {
                            item_id: "long-message".into(),
                            role: 2,
                            ..Default::default()
                        })
                    } else if seq == 1250 {
                        runtime_event::Event::ItemCompleted(ItemCompletedEvent {
                            item_id: "long-message".into(),
                            total_utf8_bytes: (1248 * chunk_bytes) as u64,
                            final_content_digest: final_digest.clone(),
                        })
                    } else {
                        runtime_event::Event::MessageDelta(MessageDeltaEvent {
                            item_id: "long-message".into(),
                            byte_offset: (seq - 2) * chunk_bytes as u64,
                            utf8_delta: chunk.clone(),
                        })
                    };
                    events.push(RuntimeEvent {
                        runtime_seq: seq,
                        first_runtime_seq: seq,
                        event: Some(event),
                        ..Default::default()
                    });
                }
                tx.send((format!("session-{session}"), events))
                    .await
                    .unwrap();
                producer_peak.fetch_max(32 - tx.capacity(), Ordering::Relaxed);
            }
        }
    });
    let started = Instant::now();
    let mut latency_us = vec![];
    let mut count = 0;
    let mut wal_peak_bytes = 0;
    while let Some((session, events)) = rx.recv().await {
        let before = Instant::now();
        store.append_events(&session, "epoch", &events, 64 * 1024 * 1024)?;
        latency_us.push(before.elapsed().as_micros() as u64);
        count += events.len();
        let bytes: u64 = ["control.db-wal", "events.db-wal"]
            .iter()
            .filter_map(|f| std::fs::metadata(directory.path().join(f)).ok())
            .map(|m| m.len())
            .sum();
        wal_peak_bytes = wal_peak_bytes.max(bytes);
    }
    producer.await?;
    let ingest_ms = started.elapsed().as_secs_f64() * 1000.;
    let read_started = Instant::now();
    let mut total_messages = 0;
    let mut history = vec![];
    for session in 0..8 {
        let id = format!("session-{session}");
        let items = store.history_metadata(&id)?;
        for item in &items {
            let hydrated = store.hydrate_item(&id, item)?;
            assert!(hydrated.content.is_some());
        }
        total_messages += items.len();
        history.push((id, items));
    }
    assert_eq!(count, 10000);
    assert_eq!(total_messages, 8);
    let history_ms = read_started.elapsed().as_secs_f64() * 1000.;
    let content_started = Instant::now();
    let mut read_bytes = 0;
    let mut content_pages = 0;
    for (session, items) in &history {
        for item in items {
            let Some(materialized_item::Content::Message(message)) = item.content.as_ref() else {
                anyhow::bail!("benchmark message unavailable");
            };
            let mut offset = 0;
            let mut actual_digest = Sha256::new();
            while offset < message.total_utf8_bytes {
                let page = store.item_content(session, item, offset, 16384)?;
                anyhow::ensure!(!page.utf8_content.is_empty(), "empty content page");
                actual_digest.update(&page.utf8_content);
                offset += page.utf8_content.len() as u64;
                content_pages += 1;
            }
            assert_eq!(offset, message.total_utf8_bytes);
            assert_eq!(actual_digest.finalize().as_slice(), message.content_digest);
            read_bytes += offset;
        }
    }
    assert_eq!(read_bytes, (8 * 1248 * chunk_bytes) as u64);
    let content_ms = content_started.elapsed().as_secs_f64() * 1000.;
    let wall_seconds = started.elapsed().as_secs_f64();
    #[cfg(target_os = "linux")]
    let resources = {
        let (cpu_end, rss) = process_resources()?;
        let cpu_seconds = (cpu_end - cpu_start) as f64 / ticks_per_second as f64;
        serde_json::json!({"processPeakRssBytes":rss,"processCpuSeconds":cpu_seconds,"averageCpuPercentOfOneCore":100. * cpu_seconds / wall_seconds,"measurement":"Linux /proc process CPU ticks and VmHWM; ingestion, history prefixes and digest-verified full content paging"})
    };
    #[cfg(not(target_os = "linux"))]
    let resources = serde_json::json!({"measurement":"not collected on this platform"});
    latency_us.sort_unstable();
    let percentile = |p: usize| latency_us[((latency_us.len() - 1) * p) / 100];
    let report = serde_json::json!({
        "schema":"islemind.desktop-link.offline-performance.v1", "scope":"native storage and bounded queue component benchmark", "realProductCompatibility":0,
        "platform":std::env::consts::OS, "architecture":std::env::consts::ARCH, "sessions":8, "events":count, "longMessageBytes":1248 * chunk_bytes, "totalContentBytes":8 * 1248 * chunk_bytes,
        "buildProfile":if cfg!(debug_assertions) {"debug"} else {"release"}, "wallSeconds":wall_seconds,"resources":resources,
        "ingestMs":ingest_ms, "eventsPerSecond":count as f64 * 1000. / ingest_ms, "historyMetadataAndPrefixesAllSessionsMs":history_ms,
        "fullContentPagingAndDigestVerificationMs":content_ms,"fullContentReadBytes":read_bytes,"contentPages":content_pages,
        "appendBatchLatencyUs":{"p50":percentile(50),"p95":percentile(95),"p99":percentile(99),"max":latency_us.last()},
        "normalQueueCapacity":32,"normalQueuePeak":peak.load(Ordering::Relaxed),"stopQueueCapacity":4,"walPeakBytes":wal_peak_bytes,
        "deviceOrNetworkPerformanceVerified":false
    });
    std::fs::write(output, serde_json::to_vec_pretty(&report)?)?;
    println!("{report}");
    Ok(())
}
