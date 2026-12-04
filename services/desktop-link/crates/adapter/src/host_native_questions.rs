//! Experimental native questions: closure is distinct from exact answer application.
use super::*;

#[derive(Clone)]
pub(super) struct QuestionCallback {
    pub(super) id: Value,
    pub(super) event: QuestionRequestedEvent,
    pub(super) session: String,
    pub(super) runtime_epoch: String,
    pub(super) internal_turn: String,
    pub(super) answer: Option<AdapterCommand>,
    pub(super) native: Option<NativeQuestion>,
}

#[derive(Clone)]
pub(super) struct NativeQuestion {
    pub(super) root: NativeRoot,
    pub(super) thread: String,
    pub(super) item: String,
    pub(super) closed: bool,
    resolved_sequence: Option<u64>,
    written: Option<(u64, Value)>,
    invalid_proof: bool,
    applied: bool,
    proof_digest: Option<Vec<u8>>,
}

impl Host {
    pub(super) async fn answer_question(
        &mut self,
        command: AdapterCommand,
        payload: &AnswerQuestion,
    ) -> Result<Vec<AdapterEnvelope>> {
        let callback = self
            .questions
            .get(&payload.question_id)
            .context("question callback")?
            .clone();
        ensure!(callback.session == command.session_id, "question session");
        ensure!(
            callback.runtime_epoch == command.runtime_epoch
                && self.turns.get(&command.session_id) == Some(&callback.internal_turn),
            "question scope changed"
        );
        ensure!(callback.answer.is_none(), "question answer already sent");
        let result = json!({"answers": Self::question_answers(&callback, payload)?});
        if let Some(native) = &callback.native {
            ensure!(
                (self.upstream.profile.test_only || self.upstream.profile.experimental_questions())
                    && self.upstream.profile.supports_questions
                    && !native.closed
                    && !native.invalid_proof
                    && native.root.session == command.session_id
                    && self.native_root_current(&native.root)
                    && self.native_turns.get(&command.session_id) == Some(&native.root.native_turn)
                    && self.upstream.sessions.get(&command.session_id) == Some(&native.thread),
                "native question scope changed"
            );
        }
        // Reserve the attempt before writing: a partial write is UNKNOWN and
        // must never authorize a second answer in this runtime.
        self.questions.get_mut(&payload.question_id).unwrap().answer = Some(command.clone());
        let fence = self
            .upstream
            .write_question_answer(json!({"id":callback.id,"result":result}))
            .await?;
        if let Some(native) = self
            .questions
            .get_mut(&payload.question_id)
            .and_then(|c| c.native.as_mut())
        {
            native.written = Some((fence, result));
        }
        self.pending
            .insert(format!("question:{}", payload.question_id), command);
        Ok(vec![])
    }

    fn question_answers(
        callback: &QuestionCallback,
        payload: &AnswerQuestion,
    ) -> Result<serde_json::Map<String, Value>> {
        ensure!(
            payload.schema_revision == callback.event.schema_revision,
            "question schema changed"
        );
        ensure!(
            !payload.answers.is_empty() && payload.answers.len() <= callback.event.fields.len(),
            "question answer bounds"
        );
        let mut answers = serde_json::Map::new();
        let mut seen = HashSet::new();
        for answer in &payload.answers {
            ensure!(
                seen.insert(answer.field_id.clone()),
                "duplicate question field"
            );
            let field = callback
                .event
                .fields
                .iter()
                .find(|field| field.field_id == answer.field_id)
                .context("unknown field")?;
            let value = answer
                .value
                .as_ref()
                .and_then(|value| value.value.as_ref())
                .context("answer")?;
            let values = match (field.input.as_ref().context("question type")?, value) {
                (question_field::Input::TextInput(spec), answer_value::Value::Text(value)) => {
                    ensure!(
                        value.len() <= spec.max_text_bytes as usize
                            && (!field.required || !value.trim().is_empty()),
                        "text answer bound"
                    );
                    vec![value.clone()]
                }
                (
                    question_field::Input::SingleSelect(spec),
                    answer_value::Value::OptionId(value),
                ) => {
                    ensure!(
                        spec.options.iter().any(|option| option.option_id == *value),
                        "unknown choice"
                    );
                    vec![value.clone()]
                }
                _ => anyhow::bail!("question answer type mismatch"),
            };
            answers.insert(answer.field_id.clone(), json!({"answers":values}));
        }
        ensure!(
            callback
                .event
                .fields
                .iter()
                .filter(|field| field.required)
                .all(|field| seen.contains(&field.field_id)),
            "required question field missing"
        );
        Ok(answers)
    }

    pub(super) fn question_requested(&mut self, value: &Value) -> Result<Vec<AdapterEnvelope>> {
        let p = &value["params"];
        let mut sessions = self
            .upstream
            .sessions
            .iter()
            .filter(|(_, v)| Some(v.as_str()) == p["threadId"].as_str());
        let session = sessions
            .next()
            .map(|(s, _)| s.clone())
            .context("question session")?;
        let native_driver = self.upstream.profile.driver == Driver::CodexStdio;
        ensure!(
            !native_driver || sessions.next().is_none(),
            "ambiguous native question session"
        );
        let id = value.get("id").context("question request id")?.clone();
        ensure!(id.is_string() || id.is_i64(), "question request ID type");
        let key = serde_json::to_string(&id)?;
        ensure!(
            key.len() <= 128
                && self.questions.len() < 64
                && !self.questions.values().any(|callback| callback.id == id)
                && !self.callbacks.contains_key(&key),
            "question quota"
        );
        let runtime_epoch = self.epochs.get(&session).context("question epoch")?.clone();
        let internal_turn = self.turns.get(&session).context("question turn")?.clone();
        let native = if native_driver {
            ensure!(
                !self.native_approval_registry.contains_request(&key),
                "native question RPC identity reused"
            );
            ensure!(
                p["isBlocking"] == true,
                "non-blocking questions unsupported"
            );
            let thread = crate::codex::identifier(&p["threadId"])?;
            let turn = crate::codex::identifier(&p["turnId"])?;
            let item = crate::codex::identifier(&p["itemId"])?;
            let root = self
                .current_native_root(&session)
                .context("native question active root")?;
            ensure!(
                self.upstream.sessions.get(&session).map(String::as_str) == Some(thread)
                    && root.native_turn == turn,
                "native question turn scope"
            );
            ensure!(
                !self.questions.values().any(|callback| callback
                    .native
                    .as_ref()
                    .is_some_and(|native| native.root == root && native.item == item))
                    && !self.native_question_outputs.contains(&(
                        thread.into(),
                        turn.into(),
                        item.into()
                    )),
                "native question item reused"
            );
            Some(NativeQuestion {
                root,
                thread: thread.into(),
                item: item.into(),
                closed: false,
                resolved_sequence: None,
                written: None,
                invalid_proof: false,
                applied: false,
                proof_digest: None,
            })
        } else {
            None
        };
        let questions = p["questions"].as_array().context("questions")?;
        ensure!(
            !questions.is_empty() && questions.len() <= 16,
            "question bounds"
        );
        let mut fields = vec![];
        let mut field_ids = HashSet::new();
        for q in questions {
            ensure!(
                q["isSecret"] != true && (native_driver || q["isOther"] != true),
                "question option mapping unavailable"
            );
            if native_driver {
                q["header"].as_str().context("question header")?;
                for flag in ["isSecret", "isOther"] {
                    ensure!(
                        q.get(flag).is_none_or(Value::is_boolean),
                        "question flag type"
                    );
                }
                ensure!(
                    q["options"].is_null() || q["options"].is_array(),
                    "question options type"
                );
            }
            let field_id = crate::codex::identifier(&q["id"])?;
            ensure!(
                field_ids.insert(field_id.to_owned()),
                "duplicate question field"
            );
            let mut label = q["question"].as_str().context("question label")?.to_owned();
            let input = if let Some(options) = q["options"].as_array() {
                ensure!(
                    !options.is_empty() && options.len() <= 64,
                    "question option bounds"
                );
                let mut option_ids = HashSet::new();
                let mut choices = vec![];
                for option in options {
                    let choice = option["label"].as_str().context("choice")?;
                    ensure!(
                        !choice.is_empty()
                            && choice.len() <= 512
                            && option_ids.insert(choice.to_owned()),
                        "question choice bounds or duplicate"
                    );
                    if native_driver {
                        let description = option["description"]
                            .as_str()
                            .context("choice description")?;
                        if q["isOther"] == true {
                            label.push_str(&format!("\n{choice}: {description}"));
                        }
                    }
                    choices.push(StringOption {
                        option_id: choice.into(),
                        label: choice.into(),
                    });
                }
                if native_driver && q["isOther"] == true {
                    label.push_str("\nEnter an option's full label or another answer.");
                    question_field::Input::TextInput(TextInputSpec {
                        max_text_bytes: 8192,
                    })
                } else {
                    question_field::Input::SingleSelect(SingleSelectInputSpec { options: choices })
                }
            } else {
                question_field::Input::TextInput(TextInputSpec {
                    max_text_bytes: 8192,
                })
            };
            fields.push(QuestionField {
                field_id: field_id.into(),
                label,
                required: true,
                input: Some(input),
            });
        }
        let event = QuestionRequestedEvent {
            question_id: format!(
                "question-{}",
                hex::encode(hash(
                    b"IsleMind/desktop-link/question-id/v1",
                    key.as_bytes()
                ))
            ),
            schema_revision: 1,
            prompt: "Agent question".into(),
            fields,
        };
        ensure!(event.encoded_len() <= 16 * 1024, "question event bound");
        self.questions.insert(
            event.question_id.clone(),
            QuestionCallback {
                id,
                event: event.clone(),
                session: session.clone(),
                runtime_epoch,
                internal_turn,
                answer: None,
                native,
            },
        );
        let mut output = self.prompt_observation(&session, value)?;
        output.push(self.event(&session, runtime_event::Event::QuestionRequested(event)));
        Ok(output)
    }

    pub(super) fn close_native_question(&mut self, value: &Value) -> Result<()> {
        let params = &value["params"];
        let id = &params["requestId"];
        let Some((question_id, callback)) = self
            .questions
            .iter()
            .find(|(_, callback)| callback.id == *id && callback.native.is_some())
        else {
            return Ok(());
        };
        let thread = crate::codex::identifier(&params["threadId"])?;
        let question_id = question_id.clone();
        let native = callback.native.as_ref().context("native question")?;
        ensure!(native.thread == thread, "native question resolution thread");
        if native.closed || !self.native_root_current(&native.root) {
            return Ok(());
        }
        let sequence = self.upstream.question_proof_sequence(value);
        let native = self
            .questions
            .get_mut(&question_id)
            .and_then(|c| c.native.as_mut())
            .context("native question disappeared")?;
        native.closed = true;
        native.resolved_sequence = sequence;
        // Closure does not attest parsing, delivery, or adoption of any answer.
        Ok(())
    }

    pub(super) fn native_question_proof(&mut self, value: &Value) -> Result<Vec<AdapterEnvelope>> {
        if !self.upstream.profile.experimental_questions() {
            return Ok(vec![]);
        }
        let p = &value["params"];
        let item = &p["item"];
        if item["type"] != "function_call_output" {
            return Ok(vec![]);
        }
        // Codex also emits injected function output without a call ID. It is
        // unrelated to a native callback and cannot attest any answer.
        let (Some(thread), Some(turn), Some(call)) = (
            p["threadId"].as_str(),
            p["turnId"].as_str(),
            item["call_id"].as_str(),
        ) else {
            return Ok(vec![]);
        };
        crate::codex::identifier(&p["threadId"])?;
        crate::codex::identifier(&p["turnId"])?;
        crate::codex::identifier(&item["call_id"])?;
        let Some((question_id, callback)) = self
            .questions
            .iter()
            .find(|(_, callback)| {
                callback.native.as_ref().is_some_and(|native| {
                    native.thread == thread
                        && native.root.native_turn == turn
                        && native.item == call
                })
            })
            .map(|(id, callback)| (id.clone(), callback.clone()))
        else {
            // Remember early outputs on active roots so a later callback cannot
            // reuse an already completed call as fresh answer evidence.
            if self.upstream.sessions.iter().any(|(session, known)| {
                known == thread
                    && self
                        .native_turns
                        .get(session)
                        .is_some_and(|known| known == turn)
            }) {
                ensure!(
                    self.native_question_outputs.len() < 4096,
                    "native question output bound"
                );
                self.native_question_outputs
                    .insert((thread.into(), turn.into(), call.into()));
            }
            return Ok(vec![]);
        };
        let native = callback.native.as_ref().unwrap();
        if native.applied
            || native.invalid_proof
            || !self.native_root_current(&native.root)
            || self.epochs.get(&callback.session) != Some(&callback.runtime_epoch)
            || self
                .upstream
                .sessions
                .get(&callback.session)
                .map(String::as_str)
                != Some(thread)
        {
            return Ok(vec![]);
        }
        // A first wrong or premature output cannot be repaired by replaying a
        // second output for the same native call.
        ensure!(
            self.native_question_outputs.len() < 4096,
            "native question output bound"
        );
        let first = self
            .native_question_outputs
            .insert((thread.into(), turn.into(), call.into()));
        let parsed = item["output"]
            .as_str()
            .and_then(|text| serde_json::from_str::<Value>(text).ok());
        let pending_key = format!("question:{question_id}");
        let valid = first && native.closed && native.written.as_ref().is_some_and(|(fence, expected)| {
            parsed.as_ref() == Some(expected)
                && native.resolved_sequence.is_some_and(|resolved| resolved > *fence
                    && self.upstream.question_proof_sequence(value).is_some_and(|proof| proof > resolved))
        }) && callback.answer.as_ref().is_some_and(|answer| {
            self.pending.get(&pending_key) == Some(answer)
                && answer.session_id == callback.session && answer.runtime_epoch == callback.runtime_epoch
                && matches!(answer.operation.as_ref(), Some(adapter_command::Operation::AnswerQuestion(payload))
                    if payload.question_id == question_id && payload.schema_revision == callback.event.schema_revision)
        });
        let scope = self
            .questions
            .get_mut(&question_id)
            .unwrap()
            .native
            .as_mut()
            .unwrap();
        if !valid {
            scope.invalid_proof = true;
            return Ok(vec![]);
        }
        let digest = hash(
            b"IsleMind/desktop-link/codex-question-output/v1",
            &serde_json::to_vec(value)?,
        );
        scope.applied = true;
        scope.proof_digest = Some(digest.clone());
        let answer = self
            .pending
            .remove(&pending_key)
            .context("native question answer pending")?;
        let mut applied = Self::reply(
            &answer,
            adapter_reply::Evidence::ControlApplied(AdapterControlApplied {}),
        );
        if let Some(adapter_envelope::Body::Reply(reply)) = applied.body.as_mut() {
            reply.upstream_session_id = native.thread.clone();
            reply.upstream_turn_id = Some(native.root.native_turn.clone());
            // Persist both the original typed RPC identity and the exact source
            // output digest in the existing bounded native operation locator.
            reply.upstream_operation_id = serde_json::to_string(&json!({
                "kind":"codex_question_output_v1", "requestId":callback.id,
                "sourceDigest":hex::encode(digest)
            }))?;
        }
        // Keep the bounded callback tombstone, original answer, and source hash.
        Ok(vec![applied])
    }
}

#[cfg(all(test, feature = "test-fixtures"))]
#[path = "host_native_questions_tests.rs"]
mod tests;
