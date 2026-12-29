use std::collections::HashMap;
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use anyhow::{Result, anyhow, ensure};
use islemind_core::loopback::{Batch, Phase, Run};

const MAX_RUNS: usize = 8;

#[derive(Default)]
struct Registry {
    next_id: u32,
    runs: HashMap<u32, Entry>,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);

struct Entry {
    state: Arc<(Mutex<Run>, Condvar)>,
    worker: JoinHandle<()>,
}

fn lock<T>(value: &Mutex<T>) -> Result<MutexGuard<'_, T>> {
    value
        .lock()
        .map_err(|_| anyhow!("loopback state unavailable"))
}

impl Entry {
    fn spawn(run: Run, tick: Duration) -> Result<Self> {
        let state = Arc::new((Mutex::new(run), Condvar::new()));
        let worker_state = Arc::clone(&state);
        let worker = thread::Builder::new()
            .name("rsfl-loopback".into())
            .stack_size(256 * 1024)
            .spawn(move || {
                let (mutex, wake) = &*worker_state;
                let Ok(mut run) = mutex.lock() else { return };
                while run.phase() == Phase::Running {
                    let Ok((next, timeout)) =
                        wake.wait_timeout_while(run, tick, |r| r.phase() == Phase::Running)
                    else {
                        return;
                    };
                    run = next;
                    if timeout.timed_out() {
                        run.advance();
                    }
                }
            })?;
        Ok(Self { state, worker })
    }

    fn cancel(&self) -> Result<()> {
        let (mutex, wake) = &*self.state;
        lock(mutex)?.cancel();
        wake.notify_one();
        Ok(())
    }
}

fn lookup(registry: &Registry, id: u32) -> Result<&Entry> {
    registry
        .runs
        .get(&id)
        .ok_or_else(|| anyhow!("unknown loopback run"))
}

pub(crate) fn start(text: String, chunk: u32, tick_ms: u32) -> Result<u32> {
    ensure!((1..=1000).contains(&tick_ms), "tickMs must be in 1..=1000");
    let run = Run::new(text, chunk).map_err(anyhow::Error::msg)?;
    let mut registry = lock(&REGISTRY)?;
    ensure!(
        registry.runs.len() < MAX_RUNS,
        "release a previous loopback run first"
    );
    let id = registry
        .next_id
        .checked_add(1)
        .ok_or_else(|| anyhow!("run IDs exhausted"))?;
    let entry = Entry::spawn(run, Duration::from_millis(tick_ms.into()))?;
    registry.runs.insert(id, entry);
    registry.next_id = id;
    Ok(id)
}

pub(crate) fn read(id: u32, after: u32) -> Result<Batch> {
    let registry = lock(&REGISTRY)?;
    let entry = lookup(&registry, id)?;
    Ok(lock(&entry.state.0)?.read_after(after))
}

pub(crate) fn cancel(id: u32) -> Result<()> {
    let registry = lock(&REGISTRY)?;
    lookup(&registry, id)?.cancel()
}

pub(crate) fn release(id: u32) -> Result<()> {
    let mut registry = lock(&REGISTRY)?;
    if let Some(entry) = registry.runs.remove(&id) {
        // Joining while holding this registry slot bounds actual threads as well as IDs.
        // The worker never takes the registry lock, and cancel wakes it immediately.
        entry.cancel()?;
        entry
            .worker
            .join()
            .map_err(|_| anyhow!("loopback worker stopped unexpectedly"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn producer_completes_while_detached_and_release_invalidates_id() {
        let id = start("海🙂".into(), 1, 1).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let done = loop {
            let batch = read(id, 0).unwrap();
            if batch.phase == Phase::Completed {
                break batch;
            }
            assert!(Instant::now() < deadline, "producer did not finish");
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(done.text, "海🙂");
        assert_eq!(read(id, 1).unwrap().text, "🙂");
        release(id).unwrap();
        assert!(read(id, 0).is_err());
        release(id).unwrap();
    }
}
