//! One-level native children are isolated, never promoted to root execution evidence.
//! Pinned 0.172.0 supplies both parent subAgentActivity and child rootTurnId.
use super::*;

const CHILD_LIMIT: usize = 256;
const EARLY_LIMIT: usize = 128;
const NATIVE_APPROVAL_IDENTITY_LIMIT: usize = 4096;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct NativeRoot {
    pub(super) session: String,
    thread: String,
    pub(super) native_turn: String,
    pub(super) runtime_epoch: String,
    internal_turn: String,
    command_id: String,
    attempt: String,
}

impl NativeRoot {
    fn new(command: &AdapterCommand, thread: &str, turn: &str) -> Result<Self> {
        let internal_turn = command
            .assigned_turn_id
            .as_deref()
            .context("native root internal turn")?;
        for id in [
            command.session_id.as_str(),
            thread,
            turn,
            command.runtime_epoch.as_str(),
            internal_turn,
            command.command_id.as_str(),
            command.dispatch_attempt_id.as_str(),
        ] {
            crate::codex::identifier(&json!(id))?;
        }
        ensure!(
            matches!(
                command.operation,
                Some(adapter_command::Operation::SendMessage(_))
            ),
            "native root send required"
        );
        Ok(Self {
            session: command.session_id.clone(),
            thread: thread.into(),
            native_turn: turn.into(),
            runtime_epoch: command.runtime_epoch.clone(),
            internal_turn: internal_turn.into(),
            command_id: command.command_id.clone(),
            attempt: command.dispatch_attempt_id.clone(),
        })
    }

    fn matches(&self, command: &AdapterCommand) -> bool {
        command.session_id == self.session
            && command.runtime_epoch == self.runtime_epoch
            && command.command_id == self.command_id
            && command.dispatch_attempt_id == self.attempt
            && command.assigned_turn_id.as_ref() == Some(&self.internal_turn)
            && matches!(
                command.operation,
                Some(adapter_command::Operation::SendMessage(_))
            )
    }
}

#[derive(Default)]
pub(super) struct NativeApprovalRegistry {
    requests: HashSet<String>,
    items: HashSet<(NativeRoot, String)>,
}

impl NativeApprovalRegistry {
    pub(super) fn contains_request(&self, request: &str) -> bool {
        self.requests.contains(request)
    }

    pub(super) fn register(&mut self, request: &str, root: &NativeRoot, item: &str) -> Result<()> {
        let item = (root.clone(), item.to_owned());
        // Keep identities for this Host's lifetime: late notifications carry no
        // approval generation. Repeated approvals for one root item are unsupported.
        ensure!(
            !self.requests.contains(request) && !self.items.contains(&item),
            "native approval request or root item identity reused"
        );
        // Do not evict tombstones and make stale evidence attributable again.
        ensure!(
            self.requests.len() < NATIVE_APPROVAL_IDENTITY_LIMIT
                && self.items.len() < NATIVE_APPROVAL_IDENTITY_LIMIT,
            "native approval lifetime identity quota"
        );
        self.requests.insert(request.to_owned());
        self.items.insert(item);
        Ok(())
    }
}

pub(super) struct NativeChild {
    pub(super) root: NativeRoot,
    item: String,
    turn: Option<String>,
    pub(super) retired: bool,
}

pub(super) struct EarlyNativeChild {
    root: NativeRoot,
    thread: String,
    item: String,
    messages: Vec<Value>,
}

pub(super) enum ChildMessage {
    Pass,
    Isolated,
    Unsupported,
}

impl Host {
    pub(super) fn native_root_current(&self, root: &NativeRoot) -> bool {
        self.epochs.get(&root.session) == Some(&root.runtime_epoch)
            && self.turns.get(&root.session) == Some(&root.internal_turn)
            && self.upstream.sessions.get(&root.session) == Some(&root.thread)
            && self
                .upstream
                .sessions
                .values()
                .filter(|thread| **thread == root.thread)
                .count()
                == 1
            && self.native_turns.get(&root.session) == Some(&root.native_turn)
            && !self
                .retired_turns
                .contains(&(root.session.clone(), root.native_turn.clone()))
            && self
                .pending
                .get(&format!("turn:{}", root.session))
                .is_some_and(|command| root.matches(command))
    }

    pub(super) fn current_native_root(&self, session: &str) -> Option<NativeRoot> {
        let root = NativeRoot::new(
            self.pending.get(&format!("turn:{session}"))?,
            self.upstream.sessions.get(session)?,
            self.native_turns.get(session)?,
        )
        .ok()?;
        (root.session == session && self.native_root_current(&root)).then_some(root)
    }

    pub(super) fn active_native_approvals(&self) -> HashSet<String> {
        self.callbacks
            .iter()
            .filter_map(|(key, callback)| {
                let scope = callback.native.as_ref()?;
                let answer = scope.answer.as_ref()?;
                if self.native_root_current(&scope.root)
                    && self.pending.get(&format!("approval:{key}")) == Some(answer)
                    && answer.session_id == scope.root.session
                    && answer.runtime_epoch == scope.root.runtime_epoch
                {
                    Some(key.clone())
                } else {
                    None
                }
            })
            .collect()
    }

    // Early declarations belong to one exact start RPC and immutable root binding.
    // No unrelated ACK can install/replay them via the older early_native queue.
    fn early_child_root(
        &self,
        session: &str,
        thread: &str,
        turn: &str,
    ) -> Result<(String, NativeRoot)> {
        ensure!(
            !self.native_turns.contains_key(session),
            "native child parent turn mismatch"
        );
        let mut starts = self.pending.iter().filter(|(key, command)| {
            !key.starts_with("turn:")
                && !key.starts_with("stop:")
                && command.session_id == session
                && matches!(
                    command.operation,
                    Some(adapter_command::Operation::SendMessage(_))
                )
        });
        let (key, command) = starts.next().context("native child parent start missing")?;
        ensure!(
            starts.next().is_none(),
            "ambiguous native child parent start"
        );
        let root = NativeRoot::new(command, thread, turn)?;
        ensure!(
            self.epochs.get(session) == Some(&root.runtime_epoch)
                && self.turns.get(session) == Some(&root.internal_turn)
                && !self.retired_turns.contains(&(session.into(), turn.into())),
            "stale native child parent start"
        );
        Ok((key.clone(), root))
    }

    pub(super) fn native_child_message(&mut self, value: &Value) -> Result<ChildMessage> {
        let Some(method) = value["method"].as_str() else {
            return Ok(ChildMessage::Pass);
        };
        let p = &value["params"];
        let thread = p["threadId"].as_str().unwrap_or("");
        let declaration = matches!(method, "item/started" | "item/completed")
            && p["item"]["type"] == "subAgentActivity";
        let early_key = self
            .early_native_children
            .iter()
            .find_map(|(key, children)| {
                children
                    .iter()
                    .any(|child| child.thread == thread)
                    .then(|| key.clone())
            });
        let known = self.native_children.contains_key(thread) || early_key.is_some();
        if (known || declaration) && value.get("id").is_some() {
            let id = &value["id"];
            ensure!(
                id.is_string() || id.is_i64(),
                "native child callback ID type"
            );
            ensure!(
                serde_json::to_vec(id)?.len() <= 128,
                "native child callback ID bound"
            );
            return Ok(ChildMessage::Unsupported);
        }
        if let Some(key) = early_key {
            let total = self
                .early_native_children
                .values()
                .flatten()
                .map(|child| child.messages.len() + 1)
                .sum::<usize>();
            ensure!(
                total < EARLY_LIMIT && serde_json::to_vec(value)?.len() <= 64 * 1024,
                "early native child message bound"
            );
            self.early_native_children
                .get_mut(&key)
                .unwrap()
                .iter_mut()
                .find(|child| child.thread == thread)
                .unwrap()
                .messages
                .push(value.clone());
            return Ok(ChildMessage::Isolated);
        }
        if let Some(child) = self.native_children.get(thread) {
            ensure!(
                !self.upstream.sessions.values().any(|root| root == thread),
                "native child/root thread collision"
            );
            let current = !child.retired && self.native_root_current(&child.root);
            if method == "turn/started" {
                let (turn, status) = crate::codex::turn(&p["turn"])?;
                ensure!(
                    p["turn"]["rootTurnId"].as_str() == Some(child.root.native_turn.as_str())
                        && turn != child.root.native_turn
                        && status == "inProgress",
                    "native child root turn mismatch"
                );
                ensure!(
                    child.turn.as_ref().is_none_or(|known| known == turn),
                    "native child turn changed"
                );
                if current {
                    self.native_children.get_mut(thread).unwrap().turn = Some(turn.into());
                }
            } else {
                let turn = if method == "turn/completed" {
                    &p["turn"]["id"]
                } else {
                    &p["turnId"]
                };
                if !turn.is_null() {
                    ensure!(
                        child.turn.as_deref() == Some(crate::codex::identifier(turn)?),
                        "native child turn scope mismatch"
                    );
                } else {
                    ensure!(
                        matches!(
                            method,
                            "thread/status/changed"
                                | "thread/tokenUsage/updated"
                                | "serverRequest/resolved"
                        ),
                        "native child notification lacks turn"
                    );
                }
                if method == "turn/completed" {
                    let (_, status) = crate::codex::turn(&p["turn"])?;
                    ensure!(
                        matches!(status, "completed" | "interrupted" | "failed"),
                        "native child terminal status"
                    );
                    if current {
                        self.native_children.get_mut(thread).unwrap().retired = true;
                    }
                }
            }
            if !current {
                self.native_children.get_mut(thread).unwrap().retired = true;
            }
            return Ok(ChildMessage::Isolated);
        }
        if !declaration {
            return Ok(ChildMessage::Pass);
        }
        // Only a registered root can declare one level of children. Child items
        // were already isolated above, so nested declarations grant no mapping.
        let mut sessions = self
            .upstream
            .sessions
            .iter()
            .filter(|(_, root)| root.as_str() == thread);
        let Some((session, _)) = sessions.next() else {
            return Ok(ChildMessage::Isolated);
        };
        ensure!(
            sessions.next().is_none(),
            "ambiguous native child parent thread"
        );
        let session = session.clone();
        let turn = crate::codex::identifier(&p["turnId"])?;
        if self.retired_turns.contains(&(session.clone(), turn.into())) {
            return Ok(ChildMessage::Isolated);
        }
        if p["item"]["kind"] != "started" {
            return Ok(ChildMessage::Isolated);
        }
        ensure!(
            serde_json::to_vec(value)?.len() <= 64 * 1024,
            "native child declaration bound"
        );
        let child_thread = crate::codex::identifier(&p["item"]["agentThreadId"])?;
        let item = crate::codex::identifier(&p["item"]["id"])?;
        crate::codex::identifier(&p["item"]["agentPath"])?;
        ensure!(
            !self
                .upstream
                .sessions
                .values()
                .any(|root| root == child_thread),
            "native child/root thread collision"
        );
        let (start, root) = if let Some(root) = self.current_native_root(&session) {
            ensure!(
                root.native_turn == turn,
                "native child parent turn mismatch"
            );
            (None, root)
        } else {
            let (key, root) = self.early_child_root(&session, thread, turn)?;
            (Some(key), root)
        };
        if let Some(existing) = self.native_children.get(child_thread) {
            ensure!(
                existing.root == root && existing.item == item,
                "native child ownership changed"
            );
            return Ok(ChildMessage::Isolated);
        }
        if let Some(existing) = self
            .early_native_children
            .values()
            .flatten()
            .find(|child| child.thread == child_thread)
        {
            ensure!(
                existing.root == root && existing.item == item,
                "early native child ownership changed"
            );
            return Ok(ChildMessage::Isolated);
        }
        ensure!(
            self.native_children.len()
                + self
                    .early_native_children
                    .values()
                    .map(Vec::len)
                    .sum::<usize>()
                < CHILD_LIMIT,
            "native child registry bound"
        );
        if let Some(start) = start {
            let total = self
                .early_native_children
                .values()
                .flatten()
                .map(|child| child.messages.len() + 1)
                .sum::<usize>();
            ensure!(total < EARLY_LIMIT, "early native child message bound");
            self.early_native_children
                .entry(start)
                .or_default()
                .push(EarlyNativeChild {
                    root,
                    thread: child_thread.into(),
                    item: item.into(),
                    messages: vec![],
                });
        } else {
            self.native_children.insert(
                child_thread.into(),
                NativeChild {
                    root,
                    item: item.into(),
                    turn: None,
                    retired: false,
                },
            );
        }
        Ok(ChildMessage::Isolated)
    }

    pub(super) fn apply_early_native_children(
        &mut self,
        children: Vec<EarlyNativeChild>,
    ) -> Result<()> {
        for child in children {
            if !self.native_root_current(&child.root) {
                continue;
            }
            ensure!(
                !self.native_children.contains_key(&child.thread)
                    && self.native_children.len() < CHILD_LIMIT,
                "early native child registry collision"
            );
            self.native_children.insert(
                child.thread.clone(),
                NativeChild {
                    root: child.root,
                    item: child.item,
                    turn: None,
                    retired: false,
                },
            );
            for message in child.messages {
                ensure!(
                    matches!(self.native_child_message(&message)?, ChildMessage::Isolated),
                    "early native child replay scope"
                );
            }
        }
        Ok(())
    }
}
