//! Bounded read observation: no resume, item hydration, replay, or command receipt.
use super::*;
use adapter_reconcile_observation::{Result as ReadResult, TurnResult};
use std::time::{Duration, Instant};

const PAGE_SIZE: usize = 20;
const PAGE_LIMIT: u32 = 3;
pub(super) const READ_RPC_PREFIX: &str = "islemind-read-";

pub(super) struct PendingRead {
    pub request: AdapterReconcile,
    deadline: Instant,
    metadata: Option<(String, Vec<u8>)>,
    pages: u32,
    turns: u32,
    cursors: HashSet<String>,
    turn_ids: HashSet<String>,
    digest: Sha256,
}

struct TurnPage {
    next_cursor: Option<String>,
    observed: Option<(String, String)>,
}

fn envelope(value: AdapterReconcileObservation) -> AdapterEnvelope {
    AdapterEnvelope {
        body: Some(adapter_envelope::Body::ReconcileObservation(value)),
    }
}

fn unavailable(request: AdapterReconcile) -> AdapterEnvelope {
    let turn_result = if request.upstream_turn_id.is_some() {
        TurnResult::Unavailable
    } else {
        TurnResult::NotRequested
    };
    envelope(AdapterReconcileObservation {
        request: Some(request),
        result: ReadResult::Unavailable as i32,
        turn_result: turn_result as i32,
        ..Default::default()
    })
}

// This helper observes only thread metadata. A trusted target needs a subsequent
// turns/list response before it can be reported as observed or not observed.
pub(super) fn observe(request: AdapterReconcile, response: &Value) -> AdapterEnvelope {
    let thread = &response["result"]["thread"];
    let status = thread["status"]["type"].as_str().unwrap_or_default();
    if response.get("error").is_some()
        || thread["id"].as_str() != request.upstream_session_id.as_deref()
        || !matches!(status, "notLoaded" | "idle" | "systemError" | "active")
        || thread
            .get("turns")
            .is_some_and(|turns| !turns.as_array().is_some_and(Vec::is_empty))
    {
        return unavailable(request);
    }
    let turn_result = if request.upstream_turn_id.is_some() {
        TurnResult::Unavailable
    } else {
        TurnResult::NotRequested
    };
    envelope(AdapterReconcileObservation {
        request: Some(request),
        result: ReadResult::MetadataObserved as i32,
        thread_status: status.into(),
        evidence_digest: Sha256::digest(serde_json::to_vec(response).unwrap()).to_vec(),
        turn_result: turn_result as i32,
        ..Default::default()
    })
}

fn bounded_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control)
}

fn cursor<'a>(response: &'a Value, field: &str) -> Option<Option<&'a str>> {
    match response.get(field) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(value)) if !value.is_empty() && value.len() <= 512 => Some(Some(value)),
        _ => None,
    }
}

impl PendingRead {
    fn finish(
        &self,
        result: TurnResult,
        observed: Option<(&str, &str)>,
        page_limit_reached: bool,
    ) -> AdapterEnvelope {
        let (thread_status, evidence_digest) = self.metadata.clone().unwrap_or_default();
        envelope(AdapterReconcileObservation {
            request: Some(self.request.clone()),
            result: if self.metadata.is_some() {
                ReadResult::MetadataObserved as i32
            } else {
                ReadResult::Unavailable as i32
            },
            thread_status,
            evidence_digest,
            turn_result: result as i32,
            turn_id: observed.map(|(id, _)| id.into()),
            turn_status: observed
                .map(|(_, status)| status.into())
                .unwrap_or_default(),
            scanned_turns: self.turns,
            scanned_pages: self.pages,
            page_limit_reached,
            turn_evidence_digest: if matches!(
                result,
                TurnResult::Observed | TurnResult::NotObserved
            ) {
                self.digest.clone().finalize().to_vec()
            } else {
                vec![]
            },
        })
    }

    fn failed(&self) -> AdapterEnvelope {
        self.finish(
            if self.request.upstream_turn_id.is_some() {
                TurnResult::Unavailable
            } else {
                TurnResult::NotRequested
            },
            None,
            false,
        )
    }

    fn page(&mut self, response: &Value) -> Option<TurnPage> {
        if response.get("error").is_some() || self.pages >= PAGE_LIMIT {
            return None;
        }
        let result = &response["result"];
        if result
            .get("threadId")
            .is_some_and(|id| id.as_str() != self.request.upstream_session_id.as_deref())
        {
            return None;
        }
        let turns = result["data"].as_array()?;
        if turns.len() > PAGE_SIZE {
            return None;
        }
        let next = cursor(result, "nextCursor")?;
        cursor(result, "backwardsCursor")?;
        if next.is_some_and(|value| self.cursors.contains(value)) {
            return None;
        }
        let mut ids = HashSet::new();
        let mut observed = None;
        for turn in turns {
            let id = turn["id"].as_str()?;
            let status = turn["status"].as_str()?;
            if !bounded_id(id)
                || !matches!(
                    status,
                    "completed" | "interrupted" | "failed" | "inProgress"
                )
                || turn["itemsView"] != "notLoaded"
                || !turn["items"].as_array().is_some_and(Vec::is_empty)
                || self.turn_ids.contains(id)
                || !ids.insert(id.to_owned())
                || turn.get("threadId").is_some_and(|thread| {
                    thread.as_str() != self.request.upstream_session_id.as_deref()
                })
            {
                return None;
            }
            if Some(id) == self.request.upstream_turn_id.as_deref() {
                observed = Some((id.to_owned(), status.to_owned()));
            }
        }
        self.turn_ids.extend(ids);
        self.pages += 1;
        self.turns += turns.len() as u32;
        // Hash each complete validated page with its length to bind page order
        // without retaining or publishing item, error, or model text.
        let bytes = serde_json::to_vec(response).ok()?;
        self.digest.update((bytes.len() as u64).to_be_bytes());
        self.digest.update(bytes);
        Some(TurnPage {
            next_cursor: next.map(str::to_owned),
            observed,
        })
    }
}

impl Host {
    pub(super) async fn reconcile(
        &mut self,
        request: AdapterReconcile,
    ) -> Result<Vec<AdapterEnvelope>> {
        // Unavailable is a read result, never a reason to kill a live session.
        let valid = request.request_id.len() == 32
            && hex::decode(&request.request_id).is_ok()
            && request.command_digest.len() == 32
            && request.target_digest.len() == 32
            && !request.command_id.is_empty()
            && !request.dispatch_attempt_id.is_empty()
            && !request.blocker_id.is_empty()
            && self.epochs.get(&request.session_id) == Some(&request.runtime_epoch)
            && request.original_runtime_epoch == request.runtime_epoch
            && request.upstream_session_id.as_ref().is_some_and(|id| {
                bounded_id(id) && self.upstream.sessions.get(&request.session_id) == Some(id)
            })
            && request.upstream_turn_id.as_deref().is_none_or(bounded_id)
            && self.upstream.profile.driver == Driver::CodexStdio;
        if !valid {
            return Ok(vec![unavailable(request)]);
        }
        // A request may be handled before the watchdog tick for an expired read.
        let mut replies = self.expire_reconcile_reads();
        if self.reconcile_pending.len() >= 8
            || self
                .reconcile_pending
                .values()
                .any(|read| read.request.request_id == request.request_id)
        {
            replies.push(unavailable(request));
            return Ok(replies);
        }
        let params = json!({"threadId":request.upstream_session_id,"includeTurns":false});
        let read = PendingRead {
            request,
            deadline: Instant::now() + Duration::from_secs(5),
            metadata: None,
            pages: 0,
            turns: 0,
            cursors: HashSet::new(),
            turn_ids: HashSet::new(),
            digest: Sha256::new(),
        };
        replies.extend(
            self.write_reconcile_read(read, "thread/read", params)
                .await?,
        );
        Ok(replies)
    }

    async fn write_reconcile_read(
        &mut self,
        read: PendingRead,
        method: &str,
        params: Value,
    ) -> Result<Vec<AdapterEnvelope>> {
        // Never reuse an RPC ID, even when a caller retries the same read request.
        let id = format!("{READ_RPC_PREFIX}{}", self.next_reconcile_rpc);
        self.next_reconcile_rpc = self
            .next_reconcile_rpc
            .checked_add(1)
            .context("read RPC sequence exhausted")?;
        let key = serde_json::to_string(&id)?;
        let remaining = read.deadline.saturating_duration_since(Instant::now());
        self.reconcile_pending.insert(key.clone(), read);
        let write = tokio::time::timeout(
            remaining,
            self.upstream
                .write(json!({"id":id,"method":method,"params":params})),
        )
        .await;
        if !matches!(write, Ok(Ok(()))) {
            let read = self.reconcile_pending.remove(&key).unwrap();
            return Ok(vec![read.failed()]);
        }
        Ok(vec![])
    }

    pub(super) async fn reconcile_response(
        &mut self,
        mut read: PendingRead,
        response: &Value,
    ) -> Result<Vec<AdapterEnvelope>> {
        if read.deadline <= Instant::now()
            || self.epochs.get(&read.request.session_id) != Some(&read.request.runtime_epoch)
            || self.upstream.sessions.get(&read.request.session_id)
                != read.request.upstream_session_id.as_ref()
        {
            return Ok(vec![read.failed()]);
        }
        let next = if read.metadata.is_none() {
            let Some(adapter_envelope::Body::ReconcileObservation(metadata)) =
                observe(read.request.clone(), response).body
            else {
                unreachable!()
            };
            if metadata.result != ReadResult::MetadataObserved as i32 {
                return Ok(vec![read.failed()]);
            }
            read.metadata = Some((metadata.thread_status, metadata.evidence_digest));
            if read.request.upstream_turn_id.is_none() {
                return Ok(vec![read.finish(TurnResult::NotRequested, None, false)]);
            }
            None
        } else {
            let Some(page) = read.page(response) else {
                return Ok(vec![read.failed()]);
            };
            if let Some((id, status)) = page.observed {
                return Ok(vec![read.finish(
                    TurnResult::Observed,
                    Some((&id, &status)),
                    false,
                )]);
            }
            if page.next_cursor.is_none() || read.pages >= PAGE_LIMIT {
                return Ok(vec![read.finish(
                    TurnResult::NotObserved,
                    None,
                    page.next_cursor.is_some(),
                )]);
            }
            page.next_cursor
        };
        if let Some(next) = &next {
            read.cursors.insert(next.clone());
        }
        let params = json!({
            "threadId":read.request.upstream_session_id,"cursor":next,
            "limit":PAGE_SIZE,"sortDirection":"desc","itemsView":"notLoaded"
        });
        self.write_reconcile_read(read, "thread/turns/list", params)
            .await
    }

    pub(super) fn expire_reconcile_reads(&mut self) -> Vec<AdapterEnvelope> {
        let now = Instant::now();
        self.reconcile_pending
            .extract_if(|_, read| read.deadline <= now)
            .map(|(_, read)| read.failed())
            .collect()
    }
}

#[cfg(all(test, feature = "test-fixtures"))]
mod tests {
    use super::*;
    use crate::profile::AgentIntegrationProfile;

    async fn rig() -> (Host, tempfile::TempDir) {
        let fixture = std::env::var_os("DESKTOP_LINK_FIXTURE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| {
                std::path::PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap()).join(
                    if cfg!(windows) {
                        "debug/desktop-link-fixture-agent.exe"
                    } else {
                        "debug/desktop-link-fixture-agent"
                    },
                )
            });
        let profile = AgentIntegrationProfile {
            id: "read-observation-fixture".into(),
            product: "Offline metadata read".into(),
            runtime_version: "fixture-1".into(),
            driver: Driver::CodexStdio,
            executable_sha256: hex::encode(Sha256::digest(std::fs::read(&fixture).unwrap())),
            executable: fixture,
            arguments: vec![],
            allowed_environment: vec![],
            model_selector: "model".into(),
            reasoning_selector: None,
            supports_questions: false,
            test_only: true,
            codex_protocol: None,
        };
        let trace = tempfile::tempdir().unwrap();
        let mut upstream = Upstream::spawn_traced(profile, &trace.path().join("rpc.jsonl"))
            .await
            .unwrap();
        upstream
            .sessions
            .insert("s".into(), "fixture-thread".into());
        let mut host = Host::new(upstream);
        host.epochs.insert("s".into(), "epoch".into());
        (host, trace)
    }

    fn request() -> AdapterReconcile {
        AdapterReconcile {
            session_id: "s".into(),
            runtime_epoch: "epoch".into(),
            original_runtime_epoch: "epoch".into(),
            command_id: "unknown-send".into(),
            dispatch_attempt_id: "attempt".into(),
            request_id: "0123456789abcdef0123456789abcdef".into(),
            command_digest: vec![1; 32],
            target_digest: vec![2; 32],
            blocker_id: "blocker".into(),
            upstream_session_id: Some("fixture-thread".into()),
            upstream_operation_id: Some("root-rpc".into()),
            upstream_turn_id: None,
            operation: RemoteOperation::SendMessage as i32,
        }
    }

    fn observation(envelope: AdapterEnvelope) -> AdapterReconcileObservation {
        let Some(adapter_envelope::Body::ReconcileObservation(value)) = envelope.body else {
            panic!("dedicated read observation required")
        };
        value
    }

    #[tokio::test]
    async fn metadata_read_is_correlated_and_does_not_complete_the_original_command() {
        let (mut host, trace) = rig().await;
        let request = request();
        assert!(host.reconcile(request.clone()).await.unwrap().is_empty());
        assert!(
            host.pending.is_empty(),
            "read must not enter command pending"
        );
        let response = host.upstream.receive().await.unwrap();
        let outputs = host.upstream_message(response).await.unwrap();
        assert_eq!(outputs.len(), 1);
        let value = observation(outputs.into_iter().next().unwrap());
        assert_eq!(value.request, Some(request));
        assert_eq!(
            value.result,
            adapter_reconcile_observation::Result::MetadataObserved as i32
        );
        assert_eq!(value.thread_status, "idle");
        assert_eq!(value.evidence_digest.len(), 32);
        assert_eq!(value.turn_result, TurnResult::NotRequested as i32);
        assert!(value.turn_id.is_none());
        assert_eq!(value.scanned_pages, 0);
        assert_eq!(value.scanned_turns, 0);
        assert!(value.turn_evidence_digest.is_empty());
        assert!(host.reconcile_pending.is_empty());
        let rows: Vec<Value> = std::fs::read_to_string(trace.path().join("rpc.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let writes: Vec<_> = rows
            .iter()
            .filter(|row| row["direction"] == "to_upstream")
            .collect();
        assert_eq!(
            writes
                .iter()
                .map(|row| row["message"]["method"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["initialize", "initialized", "thread/read"],
            "only startup handshake and one metadata read; no operation replay"
        );
        assert_eq!(
            writes[2]["message"]["params"],
            json!({"threadId":"fixture-thread","includeTurns":false})
        );
    }

    #[tokio::test]
    async fn read_does_not_swallow_an_unrelated_callback_or_command_response() {
        let (mut host, trace) = rig().await;
        host.reconcile(AdapterReconcile {
            upstream_turn_id: Some("original-turn".into()),
            ..request()
        })
        .await
        .unwrap();
        let metadata = host.upstream.receive().await.unwrap();
        assert!(host.upstream_message(metadata).await.unwrap().is_empty());
        let callback = host
            .upstream_message(
                json!({"id":"unrelated-callback","method":"fixture/unsupported","params":{}}),
            )
            .await
            .unwrap();
        assert!(callback.is_empty());
        assert_eq!(host.reconcile_pending.len(), 1);
        host.pending.insert(
            serde_json::to_string("normal-write").unwrap(),
            AdapterCommand {
                session_id: "s".into(),
                runtime_epoch: "epoch".into(),
                command_id: "normal-write".into(),
                dispatch_attempt_id: "normal-attempt".into(),
                operation: Some(adapter_command::Operation::InterruptTurn(
                    InterruptTurn::default(),
                )),
                ..Default::default()
            },
        );
        let unrelated = host
            .upstream_message(json!({"id":"normal-write","result":{}}))
            .await
            .unwrap();
        assert!(
            matches!(unrelated.as_slice(), [AdapterEnvelope { body: Some(adapter_envelope::Body::Reply(reply)) }] if reply.command_id == "normal-write")
        );
        assert_eq!(host.reconcile_pending.len(), 1);
        let response = host.upstream.receive().await.unwrap();
        let output = host.upstream_message(response).await.unwrap();
        assert_eq!(output.len(), 1);
        let observed = observation(output.into_iter().next().unwrap());
        assert_eq!(observed.turn_result, TurnResult::Observed as i32);
        assert_eq!(observed.turn_status, "completed");
        let rows: Vec<Value> = std::fs::read_to_string(trace.path().join("rpc.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert!(rows.iter().any(|row| row["direction"] == "to_upstream"
            && row["message"]["id"] == "unrelated-callback"
            && row["message"]["error"]["code"] == -32601));
    }

    #[tokio::test]
    async fn wrong_epoch_or_thread_never_writes_a_read_or_resumes() {
        let (mut host, trace) = rig().await;
        let before = std::fs::read(trace.path().join("rpc.jsonl")).unwrap();
        for field in 0..4 {
            let mut wrong = request();
            match field {
                0 => wrong.runtime_epoch = "wrong".into(),
                1 => wrong.original_runtime_epoch = "wrong".into(),
                2 => wrong.upstream_session_id = Some("wrong".into()),
                _ => wrong.command_digest.clear(),
            }
            let output = host.reconcile(wrong).await.unwrap();
            assert_eq!(
                observation(output.into_iter().next().unwrap()).result,
                adapter_reconcile_observation::Result::Unavailable as i32
            );
        }
        assert!(host.reconcile_pending.is_empty());
        assert_eq!(
            std::fs::read(trace.path().join("rpc.jsonl")).unwrap(),
            before
        );
    }

    #[tokio::test]
    async fn independent_read_timeout_does_not_change_a_write_or_reuse_late_reply() {
        let (mut host, _trace) = rig().await;
        host.upstream
            .sessions
            .insert("s".into(), "fixture-read-hold".into());
        let mut request = request();
        request.upstream_session_id = Some("fixture-read-hold".into());
        host.reconcile(request).await.unwrap();
        let (id, read) = host.reconcile_pending.iter_mut().next().unwrap();
        let id: Value = serde_json::from_str(id).unwrap();
        read.deadline = Instant::now() - Duration::from_secs(1);
        let output = host.expire_reconcile_reads();
        assert_eq!(
            observation(output.into_iter().next().unwrap()).result,
            adapter_reconcile_observation::Result::Unavailable as i32
        );
        assert!(host.expire_reconcile_reads().is_empty());
        assert!(host.upstream_message(json!({"id":id,"result":{"thread":{"id":"fixture-read-hold","status":{"type":"idle"}}}})).await.unwrap().is_empty());
        assert!(host.pending.is_empty());
        assert!(host.reconcile_pending.is_empty());
    }

    #[test]
    fn mismatched_thread_errors_and_unloaded_metadata_never_prove_command_outcome() {
        for response in [
            json!({"error":{"code":-32601}}),
            json!({"result":{"thread":{"id":"wrong","status":{"type":"idle"}}}}),
            json!({"result":{"thread":{"id":"fixture-thread","status":{"type":"unknown"}}}}),
        ] {
            let value = observation(observe(request(), &response));
            assert_eq!(
                value.result,
                adapter_reconcile_observation::Result::Unavailable as i32
            );
            assert!(value.evidence_digest.is_empty());
        }
        for status in ["idle", "notLoaded", "systemError", "active"] {
            let value = observation(observe(
                request(),
                &json!({"result":{"thread":{"id":"fixture-thread","status":{"type":status}}}}),
            ));
            assert_eq!(
                value.result,
                adapter_reconcile_observation::Result::MetadataObserved as i32
            );
            assert_eq!(value.thread_status, status);
        }
    }

    async fn target_rig() -> (Host, tempfile::TempDir, AdapterReconcile) {
        let (mut host, trace) = rig().await;
        host.upstream
            .sessions
            .insert("s".into(), "fixture-turn-hold".into());
        let request = AdapterReconcile {
            upstream_session_id: Some("fixture-turn-hold".into()),
            upstream_turn_id: Some("original-turn".into()),
            ..request()
        };
        assert!(host.reconcile(request.clone()).await.unwrap().is_empty());
        let metadata = host.upstream.receive().await.unwrap();
        assert!(host.upstream_message(metadata).await.unwrap().is_empty());
        (host, trace, request)
    }

    fn turn(id: &str, status: &str) -> Value {
        json!({"id":id,"status":status,"items":[],"itemsView":"notLoaded"})
    }

    fn page_result(page: u32, next: Option<&str>) -> Value {
        let turns: Vec<_> = (0..20)
            .map(|index| turn(&format!("other-{page}-{index}"), "completed"))
            .collect();
        json!({"data":turns,"nextCursor":next})
    }

    async fn respond(host: &mut Host, result: Value) -> Vec<AdapterEnvelope> {
        assert_eq!(host.reconcile_pending.len(), 1);
        let id: Value =
            serde_json::from_str(host.reconcile_pending.keys().next().unwrap()).unwrap();
        host.upstream_message(json!({"id":id,"result":result}))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn target_turn_status_is_observed_without_hydrating_or_replaying() {
        for status in ["completed", "interrupted", "failed", "inProgress"] {
            let (mut host, trace, request) = target_rig().await;
            let output = respond(
                &mut host,
                json!({"data":[turn("original-turn",status)],"nextCursor":null}),
            )
            .await;
            assert_eq!(output.len(), 1);
            let value = observation(output.into_iter().next().unwrap());
            assert_eq!(value.request, Some(request));
            assert_eq!(value.result, ReadResult::MetadataObserved as i32);
            assert_eq!(value.turn_result, TurnResult::Observed as i32);
            assert_eq!(value.turn_id.as_deref(), Some("original-turn"));
            assert_eq!(value.turn_status, status);
            assert_eq!(value.scanned_pages, 1);
            assert_eq!(value.scanned_turns, 1);
            assert_eq!(value.turn_evidence_digest.len(), 32);
            assert!(!value.page_limit_reached);
            assert!(host.pending.is_empty());
            assert!(host.reconcile_pending.is_empty());
            let rows: Vec<Value> = std::fs::read_to_string(trace.path().join("rpc.jsonl"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let writes: Vec<_> = rows
                .iter()
                .filter(|row| row["direction"] == "to_upstream")
                .collect();
            assert_eq!(
                writes
                    .iter()
                    .map(|row| row["message"]["method"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                [
                    "initialize",
                    "initialized",
                    "thread/read",
                    "thread/turns/list"
                ]
            );
            assert_eq!(
                writes[3]["message"]["params"],
                json!({"threadId":"fixture-turn-hold","cursor":null,"limit":20,"sortDirection":"desc","itemsView":"notLoaded"})
            );
        }
    }

    #[tokio::test]
    async fn later_page_target_is_bound_to_the_original_turn() {
        let (mut host, _trace, _) = target_rig().await;
        for page in 1..3 {
            assert!(
                respond(&mut host, page_result(page, Some(&format!("page-{page}"))))
                    .await
                    .is_empty()
            );
        }
        let output = respond(
            &mut host,
            json!({"data":[turn("original-turn","inProgress")],"nextCursor":null}),
        )
        .await;
        let value = observation(output.into_iter().next().unwrap());
        assert_eq!(value.turn_result, TurnResult::Observed as i32);
        assert_eq!(value.turn_status, "inProgress");
        assert_eq!(value.scanned_pages, 3);
        assert_eq!(value.scanned_turns, 41);
        assert_eq!(value.turn_evidence_digest.len(), 32);
    }

    #[tokio::test]
    async fn empty_or_exhausted_history_is_not_observed_and_keeps_outcome_unknown() {
        for result in [json!({"data":[],"nextCursor":null}), page_result(1, None)] {
            let (mut host, _trace, _) = target_rig().await;
            let output = respond(&mut host, result.clone()).await;
            let value = observation(output.into_iter().next().unwrap());
            assert_eq!(value.turn_result, TurnResult::NotObserved as i32);
            assert!(value.turn_id.is_none());
            assert!(value.turn_status.is_empty());
            assert_eq!(value.scanned_pages, 1);
            assert_eq!(
                value.scanned_turns,
                result["data"].as_array().unwrap().len() as u32
            );
            assert_eq!(value.turn_evidence_digest.len(), 32);
            assert!(!value.page_limit_reached);
        }
    }

    #[tokio::test]
    async fn pagination_stops_at_three_pages_and_sixty_turns() {
        let (mut host, trace, _) = target_rig().await;
        for page in 1..3 {
            assert!(
                respond(&mut host, page_result(page, Some(&format!("page-{page}"))))
                    .await
                    .is_empty()
            );
        }
        let output = respond(&mut host, page_result(3, Some("page-3"))).await;
        let value = observation(output.into_iter().next().unwrap());
        assert_eq!(value.turn_result, TurnResult::NotObserved as i32);
        assert_eq!(value.scanned_pages, 3);
        assert_eq!(value.scanned_turns, 60);
        assert!(value.page_limit_reached);
        assert!(host.reconcile_pending.is_empty());
        let rows: Vec<Value> = std::fs::read_to_string(trace.path().join("rpc.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let reads: Vec<_> = rows
            .iter()
            .filter(|row| {
                row["direction"] == "to_upstream" && row["message"]["method"] == "thread/turns/list"
            })
            .collect();
        assert_eq!(reads.len(), 3);
        for (index, cursor) in [Value::Null, json!("page-1"), json!("page-2")]
            .iter()
            .enumerate()
        {
            assert_eq!(reads[index]["message"]["params"]["cursor"], *cursor);
        }
    }

    #[tokio::test]
    async fn invalid_page_shapes_do_not_publish_a_target_status() {
        let valid = turn("original-turn", "completed");
        let mut bad_turns = vec![];
        for field in 0..6 {
            let mut value = valid.clone();
            match field {
                0 => value["id"] = json!(""),
                1 => value["id"] = json!("x".repeat(513)),
                2 => value["status"] = json!("unknown"),
                3 => value["itemsView"] = json!("full"),
                4 => value["items"] = json!([{"text":"never publish"}]),
                _ => {
                    value.as_object_mut().unwrap().remove("itemsView");
                }
            }
            bad_turns.push(json!({"data":[value]}));
        }
        let mut pages = vec![
            json!({}),
            json!({"data":{}}),
            json!({"data":vec![valid.clone();21]}),
            json!({"data":[valid.clone(),valid.clone()]}),
            json!({"data":[valid.clone()],"threadId":"foreign-thread"}),
            json!({"data":[valid.clone()],"nextCursor":""}),
            json!({"data":[valid.clone()],"nextCursor":"x".repeat(513)}),
            json!({"data":[valid.clone()],"nextCursor":7}),
            json!({"data":[valid],"backwardsCursor":{}}),
        ];
        pages.extend(bad_turns);
        for result in pages {
            let (mut host, _trace, _) = target_rig().await;
            let output = respond(&mut host, result).await;
            let value = observation(output.into_iter().next().unwrap());
            assert_eq!(value.result, ReadResult::MetadataObserved as i32);
            assert_eq!(value.turn_result, TurnResult::Unavailable as i32);
            assert!(value.turn_id.is_none());
            assert!(value.turn_status.is_empty());
            assert!(value.turn_evidence_digest.is_empty());
            assert_eq!(value.scanned_pages, 0);
        }
    }

    #[tokio::test]
    async fn repeated_cursor_or_cross_page_turn_is_unavailable() {
        for repeat_cursor in [false, true] {
            let (mut host, _trace, _) = target_rig().await;
            assert!(respond(&mut host, page_result(1, Some("same-cursor")))
                .await
                .is_empty());
            let next = if repeat_cursor {
                page_result(2, Some("same-cursor"))
            } else {
                page_result(1, None)
            };
            let output = respond(&mut host, next).await;
            let value = observation(output.into_iter().next().unwrap());
            assert_eq!(value.turn_result, TurnResult::Unavailable as i32);
            assert_eq!(value.scanned_pages, 1);
            assert_eq!(value.scanned_turns, 20);
            assert!(value.turn_evidence_digest.is_empty());
        }
    }

    #[tokio::test]
    async fn turn_page_rpc_error_is_unavailable() {
        let (mut host, _trace, _) = target_rig().await;
        let id: Value =
            serde_json::from_str(host.reconcile_pending.keys().next().unwrap()).unwrap();
        let output = host
            .upstream_message(json!({"id":id,"error":{"code":-32601}}))
            .await
            .unwrap();
        let value = observation(output.into_iter().next().unwrap());
        assert_eq!(value.result, ReadResult::MetadataObserved as i32);
        assert_eq!(value.turn_result, TurnResult::Unavailable as i32);
        assert!(value.turn_status.is_empty());
        assert!(host.pending.is_empty());
    }

    #[tokio::test]
    async fn total_deadline_is_not_reset_between_pages_and_late_reply_is_swallowed() {
        let (mut host, _trace, _) = target_rig().await;
        let deadline = host.reconcile_pending.values().next().unwrap().deadline;
        assert!(respond(&mut host, page_result(1, Some("next")))
            .await
            .is_empty());
        let (id, read) = host.reconcile_pending.iter_mut().next().unwrap();
        assert_eq!(read.deadline, deadline);
        let id: Value = serde_json::from_str(id).unwrap();
        read.deadline = Instant::now() - Duration::from_millis(1);
        let expired = host.expire_reconcile_reads();
        let value = observation(expired.into_iter().next().unwrap());
        assert_eq!(value.result, ReadResult::MetadataObserved as i32);
        assert_eq!(value.turn_result, TurnResult::Unavailable as i32);
        assert_eq!(value.scanned_pages, 1);
        assert_eq!(value.scanned_turns, 20);
        assert!(value.turn_evidence_digest.is_empty());
        assert!(host.expire_reconcile_reads().is_empty());
        assert!(host
            .upstream_message(
                json!({"id":id,"result":{"data":[turn("original-turn","completed")]}})
            )
            .await
            .unwrap()
            .is_empty());
        assert!(host.pending.is_empty());
        assert!(host.reconcile_pending.is_empty());
    }

    #[tokio::test]
    async fn response_after_deadline_without_timer_tick_cannot_report_a_turn() {
        let (mut host, _trace, _) = target_rig().await;
        host.reconcile_pending.values_mut().next().unwrap().deadline =
            Instant::now() - Duration::from_millis(1);
        let output = respond(
            &mut host,
            json!({"data":[turn("original-turn","completed")]}),
        )
        .await;
        let value = observation(output.into_iter().next().unwrap());
        assert_eq!(value.turn_result, TurnResult::Unavailable as i32);
        assert!(value.turn_id.is_none());
    }

    #[tokio::test]
    async fn changed_epoch_between_pages_stops_without_another_read() {
        let (mut host, trace, _) = target_rig().await;
        let before = std::fs::read(trace.path().join("rpc.jsonl")).unwrap();
        host.epochs.insert("s".into(), "new-epoch".into());
        let output = respond(&mut host, page_result(1, Some("next"))).await;
        let value = observation(output.into_iter().next().unwrap());
        assert_eq!(value.turn_result, TurnResult::Unavailable as i32);
        assert_eq!(value.scanned_pages, 0);
        assert_eq!(
            std::fs::read(trace.path().join("rpc.jsonl")).unwrap(),
            before
        );
    }

    #[tokio::test]
    async fn timed_out_reads_do_not_exhaust_the_eight_active_read_slots() {
        let (mut host, trace) = rig().await;
        host.upstream
            .sessions
            .insert("s".into(), "fixture-read-hold".into());
        for index in 0..8 {
            let request = AdapterReconcile {
                request_id: format!("{index:032x}"),
                upstream_session_id: Some("fixture-read-hold".into()),
                ..request()
            };
            assert!(host.reconcile(request).await.unwrap().is_empty());
        }
        let before = std::fs::read(trace.path().join("rpc.jsonl")).unwrap();
        let excess = AdapterReconcile {
            request_id: format!("{:032x}", 8),
            upstream_session_id: Some("fixture-read-hold".into()),
            ..request()
        };
        let output = host.reconcile(excess).await.unwrap();
        assert_eq!(
            observation(output.into_iter().next().unwrap()).result,
            ReadResult::Unavailable as i32
        );
        assert_eq!(host.reconcile_pending.len(), 8);
        assert_eq!(
            std::fs::read(trace.path().join("rpc.jsonl")).unwrap(),
            before
        );

        let retried = AdapterReconcile {
            request_id: format!("{:032x}", 0),
            upstream_session_id: Some("fixture-read-hold".into()),
            ..request()
        };
        let old_id: Value = serde_json::from_str(
            host.reconcile_pending
                .iter()
                .find_map(|(id, read)| (read.request == retried).then_some(id))
                .unwrap(),
        )
        .unwrap();
        for read in host.reconcile_pending.values_mut() {
            read.deadline = Instant::now() - Duration::from_millis(1);
        }
        // The new request is processed before the periodic watchdog can run.
        let expired = host.reconcile(retried.clone()).await.unwrap();
        assert_eq!(expired.len(), 8);
        let expired_ids: HashSet<_> = expired
            .into_iter()
            .map(|reply| {
                let value = observation(reply);
                assert_eq!(value.result, ReadResult::Unavailable as i32);
                assert_eq!(value.turn_result, TurnResult::NotRequested as i32);
                assert!(value.evidence_digest.is_empty());
                value.request.unwrap().request_id
            })
            .collect();
        assert_eq!(
            expired_ids,
            (0..8).map(|index| format!("{index:032x}")).collect()
        );
        assert!(host.expire_reconcile_reads().is_empty());
        let after = std::fs::read(trace.path().join("rpc.jsonl")).unwrap();
        let tail = after.strip_prefix(before.as_slice()).unwrap();
        let sent: Value = serde_json::from_slice(tail).unwrap();
        assert_eq!(sent["direction"], "to_upstream");
        assert_eq!(sent["message"]["method"], "thread/read");
        assert_eq!(
            sent["message"]["params"],
            json!({"threadId":"fixture-read-hold","includeTurns":false})
        );

        let late = json!({"id":old_id,"result":{"thread":{
            "id":"fixture-read-hold","status":{"type":"idle"}
        }}});
        let buffered = json!({"method":"item/agentMessage/delta","params":{
            "threadId":"fixture-read-hold","turnId":"starting-turn","itemId":"item","delta":"x"
        }});
        host.early_native.push(buffered.clone());
        assert!(host.upstream_message(late).await.unwrap().is_empty());
        assert_eq!(host.early_native, vec![buffered]);
        let output = respond(
            &mut host,
            json!({"thread":{"id":"fixture-read-hold","status":{"type":"active"}}}),
        )
        .await;
        let recovered = observation(output.into_iter().next().unwrap());
        assert_eq!(recovered.request, Some(retried));
        assert_eq!(recovered.result, ReadResult::MetadataObserved as i32);
        assert_eq!(recovered.thread_status, "active");
        assert!(host.pending.is_empty());
        assert!(host.reconcile_pending.is_empty());
    }
}
