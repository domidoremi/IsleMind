//! A bounded, in-memory replay of supplied UTF-8 text. No model or transport.

use std::collections::VecDeque;

pub const MAX_TEXT_BYTES: usize = 64 * 1024;
const WINDOW: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Running,
    Completed,
    Cancelled,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Batch {
    pub from_seq: u32,
    pub to_seq: u32,
    pub text: String,
    pub snapshot: bool,
    pub phase: Phase,
}

pub struct Run {
    source: String,
    chunk_scalars: usize,
    visible_end: usize,
    seq: u32,
    // UTF-8 start offsets for the last WINDOW events; cancellation has empty text.
    recent: VecDeque<usize>,
    phase: Phase,
}

impl Run {
    pub fn new(text: String, chunk_scalars: u32) -> Result<Self, &'static str> {
        if text.is_empty() || text.len() > MAX_TEXT_BYTES {
            return Err("text must contain 1..=65536 UTF-8 bytes");
        }
        if !(1..=1024).contains(&chunk_scalars) {
            return Err("chunkScalars must be in 1..=1024");
        }
        Ok(Self {
            source: text,
            chunk_scalars: chunk_scalars as usize,
            visible_end: 0,
            seq: 0,
            recent: VecDeque::with_capacity(WINDOW),
            phase: Phase::Running,
        })
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    fn record(&mut self, start: usize) {
        if self.recent.len() == WINDOW {
            self.recent.pop_front();
        }
        self.recent.push_back(start);
        // Each text event consumes at least one byte; at most one cancel event follows.
        self.seq += 1;
    }

    pub fn advance(&mut self) {
        if self.phase != Phase::Running {
            return;
        }
        let start = self.visible_end;
        self.visible_end = self.source[start..]
            .char_indices()
            .nth(self.chunk_scalars)
            .map_or(self.source.len(), |(offset, _)| start + offset);
        self.record(start);
        if self.visible_end == self.source.len() {
            self.phase = Phase::Completed;
        }
    }

    pub fn cancel(&mut self) {
        if self.phase == Phase::Running {
            self.phase = Phase::Cancelled;
            self.record(self.visible_end);
        }
    }

    pub fn read_after(&self, after: u32) -> Batch {
        let oldest_cursor = self.seq - self.recent.len() as u32;
        let snapshot = after < oldest_cursor || after > self.seq;
        let (from_seq, start) = if snapshot {
            (0, 0)
        } else if after == self.seq {
            (after, self.visible_end)
        } else {
            (after + 1, self.recent[(after - oldest_cursor) as usize])
        };
        Batch {
            from_seq,
            to_seq: self.seq,
            text: self.source[start..self.visible_end].to_owned(),
            snapshot,
            phase: self.phase,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reattaching_preserves_utf8_and_does_not_duplicate() {
        let mut run = Run::new("岛🙂a🦀尾".into(), 2).unwrap();
        run.advance();
        let first = run.read_after(0);
        assert_eq!(first.text, "岛🙂");
        run.advance();
        run.advance();
        let next = run.read_after(first.to_seq);
        assert_eq!((next.from_seq, next.to_seq), (2, 3));
        assert_eq!(next.phase, Phase::Completed);
        assert_eq!(next.text, "a🦀尾");
        assert!(!next.snapshot);
        run.cancel();
        assert_eq!(run.read_after(3).text, "");
        assert_eq!(run.phase(), Phase::Completed);
    }

    #[test]
    fn slow_observer_gets_snapshot_and_can_resume_without_gaps() {
        let mut run = Run::new("界".repeat(WINDOW + 3), 1).unwrap();
        for _ in 0..=WINDOW {
            run.advance();
        }
        let full = run.read_after(0);
        assert!(full.snapshot);
        assert_eq!(full.text, "界".repeat(WINDOW + 1));
        assert!(!run.read_after(1).snapshot);
        assert_eq!(run.read_after(1).text, "界".repeat(WINDOW));
        run.advance();
        assert_eq!(run.read_after(full.to_seq).text, "界");
        assert!(run.read_after(u32::MAX).snapshot);
    }

    #[test]
    fn cancellation_stays_terminal_even_before_any_text() {
        let mut run = Run::new("不可晚到".into(), 1).unwrap();
        run.cancel();
        run.advance();
        run.cancel();
        let cancelled = run.read_after(0);
        assert_eq!((cancelled.from_seq, cancelled.to_seq), (1, 1));
        assert_eq!(cancelled.phase, Phase::Cancelled);
        assert!(cancelled.text.is_empty());
    }
}
