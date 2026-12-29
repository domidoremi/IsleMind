use anyhow::Result;
use islemind_core::loopback::Phase;

use crate::runtime;

pub enum LoopbackPhase {
    Running,
    Completed,
    Cancelled,
}

pub struct LoopbackBatch {
    pub from_seq: u32,
    pub to_seq: u32,
    pub text: String,
    pub snapshot: bool,
    pub phase: LoopbackPhase,
}

#[flutter_rust_bridge::frb(init)]
pub fn initialize() {
    flutter_rust_bridge::setup_default_user_utils();
}

/// Starts an in-memory fixture, not a provider request. Retain its ID to reattach.
pub fn start_loopback(text: String, chunk_scalars: u32, tick_ms: u32) -> Result<u32> {
    runtime::start(text, chunk_scalars, tick_ms)
}

/// Polling is pull-based: stop polling to detach. Replace, rather than append,
/// when `snapshot` is set. An unchanged cursor returns an empty delta.
pub fn read_loopback(run_id: u32, after_seq: u32) -> Result<LoopbackBatch> {
    let batch = runtime::read(run_id, after_seq)?;
    Ok(LoopbackBatch {
        from_seq: batch.from_seq,
        to_seq: batch.to_seq,
        text: batch.text,
        snapshot: batch.snapshot,
        phase: match batch.phase {
            Phase::Running => LoopbackPhase::Running,
            Phase::Completed => LoopbackPhase::Completed,
            Phase::Cancelled => LoopbackPhase::Cancelled,
        },
    })
}

/// Stops future production if still running. The final state remains readable.
pub fn cancel_loopback(run_id: u32) -> Result<()> {
    runtime::cancel(run_id)
}

/// Frees the slot, stops its worker and invalidates the ID; safe to repeat.
pub fn release_loopback(run_id: u32) -> Result<()> {
    runtime::release(run_id)
}
