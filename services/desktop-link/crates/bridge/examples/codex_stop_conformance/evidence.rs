//! Evidence rules shared by the independent runner and encrypted fixture tests.
//! No ACK, setting value, or elapsed delay establishes an upstream terminal state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub command_id: String,
    pub digest: Vec<u8>,
    pub attempt: String,
    pub epoch: String,
    pub thread: String,
    pub turn: String,
}
impl Binding {
    fn valid(&self) -> bool {
        !self.command_id.is_empty()
            && self.digest.len() == 32
            && !self.attempt.is_empty()
            && !self.epoch.is_empty()
            && !self.thread.is_empty()
            && !self.turn.is_empty()
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Stopped,
    AlreadyTerminal,
    Requested,
    Unknown,
    NotObserved,
    Invalid,
}
impl Verdict {
    pub fn label(self) -> &'static str {
        match self {
            Self::Stopped => "STOPPED",
            Self::AlreadyTerminal => "ALREADY_TERMINAL",
            Self::Requested => "REQUESTED",
            Self::Unknown => "UNKNOWN",
            Self::NotObserved => "not_observed",
            Self::Invalid => "invalid_evidence",
        }
    }
}
pub struct StopFacts<'a> {
    pub binding: &'a Binding,
    pub observed_binding: Option<&'a Binding>,
    pub receipt_status: i32,
    pub interrupt_outcome: i32,
    pub terminal_status: Option<&'a str>,
    pub native_interrupt_index: Option<usize>,
    pub native_terminal_index: Option<usize>,
    pub native_ack_index: Option<usize>,
}
pub fn classify(facts: &StopFacts<'_>) -> Verdict {
    if !facts.binding.valid()
        || facts.observed_binding != Some(facts.binding)
        || facts.native_terminal_index.is_some() != facts.terminal_status.is_some()
    {
        return Verdict::Invalid;
    }
    match facts.terminal_status {
        Some("interrupted")
            if facts.receipt_status == 5
                && facts.interrupt_outcome == 2
                && facts.native_interrupt_index.is_some_and(|request| {
                    facts
                        .native_terminal_index
                        .is_some_and(|terminal| request < terminal)
                }) =>
        {
            Verdict::Stopped
        }
        Some("completed" | "failed")
            if facts.receipt_status == 5 && facts.interrupt_outcome == 3 =>
        {
            Verdict::AlreadyTerminal
        }
        None if facts.receipt_status == 9 => Verdict::Unknown,
        None if matches!(facts.receipt_status, 1..=4)
            && facts.interrupt_outcome == 1
            && facts.native_interrupt_index.is_some()
            && facts.native_ack_index.is_some() =>
        {
            Verdict::Requested
        }
        None if facts.interrupt_outcome == 2 || facts.receipt_status == 5 => Verdict::Invalid,
        Some(_) => Verdict::Invalid,
        None => Verdict::NotObserved,
    }
}
/// A completion/stop overlap is observed only when completion follows the actual
/// interrupt request. A sleep or an intended scheduling window proves nothing.
pub fn overlap_observed(facts: &StopFacts<'_>) -> bool {
    facts.native_interrupt_index.is_some_and(|request| {
        facts
            .native_terminal_index
            .is_some_and(|terminal| request < terminal)
    }) && facts.terminal_status == Some("completed")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn binding() -> Binding {
        Binding {
            command_id: "stop-command".into(),
            digest: vec![7; 32],
            attempt: "attempt".into(),
            epoch: "runtime-epoch".into(),
            thread: "native-thread".into(),
            turn: "native-turn".into(),
        }
    }
    #[test]
    fn terminal_and_ack_matrix() {
        let b = binding();
        let mut facts = StopFacts {
            binding: &b,
            observed_binding: Some(&b),
            receipt_status: 3,
            interrupt_outcome: 1,
            terminal_status: None,
            native_interrupt_index: Some(3),
            native_terminal_index: None,
            native_ack_index: Some(4),
        };
        assert_eq!(classify(&facts), Verdict::Requested);
        facts.receipt_status = 9;
        assert_eq!(classify(&facts), Verdict::Unknown);
        facts.receipt_status = 5;
        facts.interrupt_outcome = 2;
        assert_eq!(
            classify(&facts),
            Verdict::Invalid,
            "ACK cannot prove STOPPED"
        );
        facts.terminal_status = Some("interrupted");
        facts.native_terminal_index = Some(5);
        assert_eq!(classify(&facts), Verdict::Stopped);
        facts.terminal_status = Some("completed");
        assert_eq!(classify(&facts), Verdict::Invalid);
        facts.interrupt_outcome = 3;
        assert_eq!(classify(&facts), Verdict::AlreadyTerminal);
        assert!(overlap_observed(&facts));
        facts.native_terminal_index = Some(2);
        assert!(
            !overlap_observed(&facts),
            "completed before request is not an overlap"
        );
        facts.native_interrupt_index = None;
        assert_eq!(classify(&facts), Verdict::AlreadyTerminal);
        assert!(!overlap_observed(&facts));
    }
    #[test]
    fn every_binding_dimension_must_match() {
        let b = binding();
        for field in 0..6 {
            let mut other = b.clone();
            match field {
                0 => other.command_id.push('x'),
                1 => other.digest[0] ^= 1,
                2 => other.attempt.push('x'),
                3 => other.epoch.push('x'),
                4 => other.thread.push('x'),
                _ => other.turn.push('x'),
            }
            assert_eq!(
                classify(&StopFacts {
                    binding: &b,
                    observed_binding: Some(&other),
                    receipt_status: 5,
                    interrupt_outcome: 2,
                    terminal_status: Some("interrupted"),
                    native_interrupt_index: Some(1),
                    native_terminal_index: Some(3),
                    native_ack_index: Some(2)
                }),
                Verdict::Invalid
            );
        }
    }
    #[test]
    fn missing_and_unrecognized_evidence_is_not_success() {
        let b = binding();
        let mut facts = StopFacts {
            binding: &b,
            observed_binding: Some(&b),
            receipt_status: 2,
            interrupt_outcome: 0,
            terminal_status: None,
            native_interrupt_index: Some(1),
            native_terminal_index: None,
            native_ack_index: None,
        };
        assert_eq!(classify(&facts), Verdict::NotObserved);
        facts.terminal_status = Some("inProgress");
        facts.native_terminal_index = Some(2);
        assert_eq!(classify(&facts), Verdict::Invalid);
        facts.terminal_status = None;
        assert_eq!(classify(&facts), Verdict::Invalid);
        facts.native_terminal_index = None;
        facts.observed_binding = None;
        assert_eq!(classify(&facts), Verdict::Invalid);
    }
}
