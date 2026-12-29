use serde::Deserialize;
use serde_json::{Value, json};

use super::{GatewayError, Result, chat_body, post_chat, sse::Frames, transport};

pub(crate) const SAVE_NOTE_TOOL: &str = "propose_save_note";
pub(crate) const READ_WORKSPACE_TOOL: &str = "read_workspace_excerpt";
pub(crate) const RENAME_DOCUMENT_TOOL: &str = "propose_rename_document";
const SUGGEST_SEARCH_TOOL: &str = "suggest_workspace_search";
const SEARCH_QUERY_LIMIT: usize = 120;
const RENAME_TITLE_LIMIT: usize = 80;
const INVALID_NOTE: GatewayError = GatewayError("agent_response");
const INVALID_WORKSPACE: GatewayError = GatewayError("agent_tool");
const OUTPUT: usize = 4096;
const WIRE: usize = 256 * 1024;
const WORKSPACE_READ_LIMIT: usize = 4;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NativeNoteProposal {
    Title(String),
    Text(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum WorkspaceTurn {
    Answer(String),
    Read(Vec<WorkspaceRead>),
    Note {
        call_id: String,
        source_number: i32,
        title: String,
    },
    Rename {
        call_id: String,
        source_number: i32,
        title: String,
    },
    Search {
        call_id: String,
        query: String,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct WorkspaceRead {
    pub call_id: String,
    pub source_number: i32,
}

#[derive(Debug, PartialEq, Eq)]
enum NativeTurn {
    Text(String),
    Title(String),
    Read(Vec<WorkspaceRead>),
    Note {
        call_id: String,
        source_number: i32,
        title: String,
    },
    Rename {
        call_id: String,
        source_number: i32,
        title: String,
    },
    Search {
        call_id: String,
        query: String,
    },
}

#[derive(Clone, Copy, Default)]
pub(crate) struct WorkspaceTools {
    pub read: bool,
    pub note: bool,
    pub rename: bool,
    pub suggest_search: bool,
}

pub(crate) async fn propose_note_native(
    base: &str,
    key: &str,
    ua: &str,
    model: &str,
    messages: Vec<Value>,
) -> Result<NativeNoteProposal> {
    let mut body = chat_body(model, messages, 512)?;
    body["tools"] = json!([{
        "type": "function",
        "function": {
            "name": SAVE_NOTE_TOOL,
            "description": "Suggest a short title for a possible local note. This does not save it.",
            "parameters": {
                "type": "object",
                "properties": {"title": {"type": "string", "maxLength": 80}},
                "required": ["title"],
                "additionalProperties": false
            }
        }
    }]);
    body["tool_choice"] = json!("auto");
    match request(base, key, ua, &body, Offered::Note).await? {
        NativeTurn::Title(title) => Ok(NativeNoteProposal::Title(title)),
        NativeTurn::Text(text) => Ok(NativeNoteProposal::Text(text)),
        _ => Err(INVALID_NOTE),
    }
}

pub(crate) async fn ask_workspace_native(
    base: &str,
    key: &str,
    ua: &str,
    model: &str,
    messages: Vec<Value>,
    tools: WorkspaceTools,
) -> Result<WorkspaceTurn> {
    if !super::valid_model(model) {
        return Err(GatewayError("model"));
    }
    let body = workspace_body(model, messages, tools)?;
    match request(base, key, ua, &body, Offered::Workspace(tools)).await? {
        NativeTurn::Text(text) => Ok(WorkspaceTurn::Answer(text)),
        NativeTurn::Read(reads) => Ok(WorkspaceTurn::Read(reads)),
        NativeTurn::Note {
            call_id,
            source_number,
            title,
        } => Ok(WorkspaceTurn::Note {
            call_id,
            source_number,
            title,
        }),
        NativeTurn::Rename {
            call_id,
            source_number,
            title,
        } => Ok(WorkspaceTurn::Rename {
            call_id,
            source_number,
            title,
        }),
        NativeTurn::Search { call_id, query } => Ok(WorkspaceTurn::Search { call_id, query }),
        NativeTurn::Title(_) => Err(INVALID_WORKSPACE),
    }
}

fn workspace_body(model: &str, messages: Vec<Value>, tools: WorkspaceTools) -> Result<Value> {
    let [system, user, transcript @ ..] = messages.as_slice() else {
        return Err(INVALID_WORKSPACE);
    };
    if system["role"] != "system" || user["role"] != "user" || transcript.len() > 12 {
        return Err(INVALID_WORKSPACE);
    }
    let (mut reads, mut receipts) = (0, 0);
    let mut seen_ids = Vec::new();
    let mut transcript = transcript;
    while let [assistant, tail @ ..] = transcript {
        let calls = assistant["tool_calls"]
            .as_array()
            .ok_or(INVALID_WORKSPACE)?;
        if assistant["role"] != "assistant" || !(1..=WORKSPACE_READ_LIMIT).contains(&calls.len()) {
            return Err(INVALID_WORKSPACE);
        }
        let (results, rest) = tail
            .split_at_checked(calls.len())
            .ok_or(INVALID_WORKSPACE)?;
        for (call, tool) in calls.iter().zip(results) {
            let id = call["id"].as_str().ok_or(INVALID_WORKSPACE)?;
            if tool["role"] != "tool"
                || id.is_empty()
                || tool["tool_call_id"] != id
                || seen_ids.contains(&id)
            {
                return Err(INVALID_WORKSPACE);
            }
            seen_ids.push(id);
            match call["function"]["name"].as_str() {
                Some(READ_WORKSPACE_TOOL) if receipts == 0 && reads < WORKSPACE_READ_LIMIT => {
                    reads += 1;
                }
                Some(SAVE_NOTE_TOOL)
                    if calls.len() == 1
                        && reads > 0
                        && receipts < 2
                        && !tools.read
                        && !tools.suggest_search =>
                {
                    receipts += 1;
                    let status: Value =
                        serde_json::from_str(tool["content"].as_str().ok_or(INVALID_WORKSPACE)?)
                            .map_err(|_| INVALID_WORKSPACE)?;
                    match status["status"].as_str() {
                        Some("saved") => {}
                        Some("declined") if rest.is_empty() && !tools.note => {}
                        _ => return Err(INVALID_WORKSPACE),
                    }
                }
                _ => return Err(INVALID_WORKSPACE),
            }
        }
        transcript = rest;
    }
    if (tools.note || tools.rename || tools.suggest_search) && reads == 0 {
        return Err(INVALID_WORKSPACE);
    }
    if tools.rename && (tools.note || receipts != 0) {
        return Err(INVALID_WORKSPACE);
    }
    if tools.note && receipts > 0 && (receipts != 1 || reads < 2) {
        return Err(INVALID_WORKSPACE);
    }
    let mut body = json!({"model":model,"messages":messages,"stream":true,"max_tokens":1536});
    let mut definitions = Vec::new();
    if tools.read {
        definitions.push(json!({
            "type":"function",
            "function":{
                "name": READ_WORKSPACE_TOOL,
                "description": "Read one eligible numbered excerpt from the user's current workspace.",
                "parameters":{
                    "type":"object",
                    "properties":{"source_number":{"type":"integer","minimum":1,"maximum":4}},
                    "required":["source_number"],
                    "additionalProperties":false
                }
            }
        }));
    }
    if tools.note {
        definitions.push(json!({
            "type":"function",
            "function":{
                "name": SAVE_NOTE_TOOL,
                "description": "Suggest saving one excerpt already read as a new local note. This does not save it.",
                "parameters":{
                    "type":"object",
                    "properties":{
                        "source_number":{"type":"integer","minimum":1,"maximum":4},
                        "title":{"type":"string","maxLength":80}
                    },
                    "required":["source_number","title"],
                    "additionalProperties":false
                }
            }
        }));
    }
    if tools.rename {
        definitions.push(json!({
            "type":"function",
            "function":{
                "name": RENAME_DOCUMENT_TOOL,
                "description": "Suggest a new single-line title for one local document whose numbered excerpt has already been read. This does not rename it.",
                "parameters":{
                    "type":"object",
                    "properties":{
                        "source_number":{"type":"integer","minimum":1,"maximum":WORKSPACE_READ_LIMIT},
                        "title":{"type":"string","minLength":1,"maxLength":RENAME_TITLE_LIMIT}
                    },
                    "required":["source_number","title"],
                    "additionalProperties":false
                }
            }
        }));
    }
    if tools.suggest_search {
        definitions.push(json!({
            "type":"function",
            "function":{
                "name": SUGGEST_SEARCH_TOOL,
                "description": "Suggest a short workspace search phrase for user review. This ends the current task without starting a search.",
                "parameters":{
                    "type":"object",
                    "properties":{"query":{"type":"string","minLength":1,"maxLength":SEARCH_QUERY_LIMIT}},
                    "required":["query"],
                    "additionalProperties":false
                }
            }
        }));
    }
    if !definitions.is_empty() {
        body["tools"] = json!(definitions);
        body["tool_choice"] = json!("auto");
        body["parallel_tool_calls"] = json!(false);
    }
    Ok(body)
}

async fn request(
    base: &str,
    key: &str,
    ua: &str,
    body: &Value,
    offered: Offered,
) -> Result<NativeTurn> {
    let mut response = post_chat(base, key, ua, body).await?;
    let mut remaining = WIRE;
    let mut frames = Frames::default();
    let mut tool = Tool {
        offered,
        ..Tool::default()
    };
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        remaining = remaining
            .checked_sub(chunk.len())
            .ok_or(GatewayError("limit"))?;
        if frames.push(&chunk, |data| tool.accept(data))? {
            return tool.finished.take().ok_or(offered.error());
        }
    }
    Err(offered.error())
}

#[derive(Clone, Copy, Default)]
enum Offered {
    #[default]
    Note,
    Workspace(WorkspaceTools),
}

impl Offered {
    fn allows(self, name: &str) -> bool {
        match (self, name) {
            (Self::Note, SAVE_NOTE_TOOL) => true,
            (Self::Workspace(tools), READ_WORKSPACE_TOOL) => tools.read,
            (Self::Workspace(tools), SAVE_NOTE_TOOL) => tools.note,
            (Self::Workspace(tools), RENAME_DOCUMENT_TOOL) => tools.rename,
            (Self::Workspace(tools), SUGGEST_SEARCH_TOOL) => tools.suggest_search,
            _ => false,
        }
    }

    fn has_tools(self) -> bool {
        self.allows(SAVE_NOTE_TOOL)
            || self.allows(READ_WORKSPACE_TOOL)
            || self.allows(RENAME_DOCUMENT_TOOL)
            || self.allows(SUGGEST_SEARCH_TOOL)
    }

    fn error(self) -> GatewayError {
        match self {
            Self::Note => INVALID_NOTE,
            _ => INVALID_WORKSPACE,
        }
    }
}

#[derive(Default)]
struct Tool {
    offered: Offered,
    calls: [Option<Call>; WORKSPACE_READ_LIMIT],
    text: String,
    finished: Option<NativeTurn>,
}

#[derive(Default)]
struct Call {
    id: Option<String>,
    name: Option<&'static str>,
    args: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    title: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    source_number: i32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceTitleArgs {
    source_number: i32,
    title: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    query: String,
}

impl Tool {
    fn accept(&mut self, data: &[u8]) -> Result<bool> {
        let invalid = self.offered.error();
        if data == b"[DONE]" {
            return self.finished.as_ref().map(|_| true).ok_or(invalid);
        }
        let event: Value = serde_json::from_slice(data).map_err(|_| invalid)?;
        if event.get("error").is_some_and(|v| !v.is_null()) {
            return Err(invalid);
        }
        let choices = event["choices"].as_array().ok_or(invalid)?;
        // A usage-only event can follow the terminal choice.
        let choice = match choices.as_slice() {
            [] => return Ok(false),
            [choice] if choice["index"].as_u64() == Some(0) && self.finished.is_none() => choice,
            _ => return Err(invalid),
        };
        let delta = &choice["delta"];
        if !delta.is_null() && !delta.is_object() {
            return Err(invalid);
        }
        if !delta["function_call"].is_null() || !delta["refusal"].is_null() {
            return Err(invalid);
        }
        if !delta["content"].is_null() {
            extend(&mut self.text, &delta["content"], invalid)?;
        }
        if !delta["tool_calls"].is_null() {
            let calls = delta["tool_calls"].as_array().ok_or(invalid)?;
            let limit = if self.offered.allows(READ_WORKSPACE_TOOL) {
                WORKSPACE_READ_LIMIT
            } else {
                1
            };
            let mut seen_in_frame = [false; WORKSPACE_READ_LIMIT];
            for call in calls {
                let index = call["index"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|&i| i < limit)
                    .ok_or(invalid)?;
                if std::mem::replace(&mut seen_in_frame[index], true) {
                    return Err(invalid);
                }
                self.calls[index]
                    .get_or_insert_with(Call::default)
                    .part(call, self.offered)?;
            }
        }
        self.finished = match &choice["finish_reason"] {
            Value::Null => None,
            Value::String(reason) if reason == "tool_calls" => Some(self.complete_call()?),
            Value::String(reason) if reason == "stop" => {
                if self.calls.iter().any(Option::is_some) || self.text.trim().is_empty() {
                    return Err(invalid);
                }
                Some(NativeTurn::Text(self.text.trim().to_owned()))
            }
            _ => return Err(invalid),
        };
        Ok(false)
    }

    fn complete_call(&self) -> Result<NativeTurn> {
        let invalid = self.offered.error();
        let last = self
            .calls
            .iter()
            .rposition(Option::is_some)
            .ok_or(invalid)?;
        let first = self.calls[0].as_ref().ok_or(invalid)?;
        if last == 0 && first.name != Some(READ_WORKSPACE_TOOL) {
            return first.complete_one(self.offered);
        }
        // Only a complete batch of unique reads may share one response. A
        // proposal or search suggestion is always a single terminal call.
        let mut reads = Vec::<WorkspaceRead>::with_capacity(last + 1);
        for call in &self.calls[..=last] {
            let call = call.as_ref().ok_or(invalid)?;
            let (call_id, name, args) = call.parts(invalid)?;
            if name != READ_WORKSPACE_TOOL {
                return Err(invalid);
            }
            let ReadArgs { source_number } = serde_json::from_str(args).map_err(|_| invalid)?;
            if !(1..=4).contains(&source_number)
                || reads
                    .iter()
                    .any(|read| read.source_number == source_number || read.call_id == call_id)
            {
                return Err(invalid);
            }
            reads.push(WorkspaceRead {
                call_id: call_id.to_owned(),
                source_number,
            });
        }
        Ok(NativeTurn::Read(reads))
    }
}

impl Call {
    fn part(&mut self, call: &Value, offered: Offered) -> Result<()> {
        let invalid = offered.error();
        if !offered.has_tools()
            || (!call["type"].is_null() && call["type"].as_str() != Some("function"))
        {
            return Err(invalid);
        }
        if !call["id"].is_null() {
            let id = call["id"].as_str().ok_or(invalid)?;
            if id.is_empty()
                || id.len() > 128
                || !id.bytes().all(|b| b.is_ascii_graphic())
                || self.id.as_ref().is_some_and(|seen| seen != id)
            {
                return Err(invalid);
            }
            if self.id.is_none() {
                self.id = Some(id.to_owned());
            }
        }
        let f = &call["function"];
        if !f.is_null() && !f.is_object() {
            return Err(invalid);
        }
        if !f["name"].is_null() {
            let name = match f["name"].as_str() {
                Some(SAVE_NOTE_TOOL) => SAVE_NOTE_TOOL,
                Some(READ_WORKSPACE_TOOL) => READ_WORKSPACE_TOOL,
                Some(RENAME_DOCUMENT_TOOL) => RENAME_DOCUMENT_TOOL,
                Some(SUGGEST_SEARCH_TOOL) => SUGGEST_SEARCH_TOOL,
                _ => return Err(invalid),
            };
            if !offered.allows(name) || self.name.is_some_and(|seen| seen != name) {
                return Err(invalid);
            }
            self.name = Some(name);
        }
        if !f["arguments"].is_null() {
            extend(&mut self.args, &f["arguments"], invalid)?;
        }
        Ok(())
    }

    fn parts(&self, invalid: GatewayError) -> Result<(&str, &'static str, &str)> {
        let call_id = self.id.as_deref().ok_or(invalid)?;
        let name = self.name.ok_or(invalid)?;
        if !self.args.trim_start().starts_with('{') {
            return Err(invalid);
        }
        Ok((call_id, name, &self.args))
    }

    fn complete_one(&self, offered: Offered) -> Result<NativeTurn> {
        let invalid = offered.error();
        let (call_id, name, args) = self.parts(invalid)?;
        match (offered, name) {
            (Offered::Note, SAVE_NOTE_TOOL) => {
                let Args { title } = serde_json::from_str(args).map_err(|_| invalid)?;
                Ok(NativeTurn::Title(note_title(&title, invalid)?))
            }
            (Offered::Workspace(_), SAVE_NOTE_TOOL) => {
                let WorkspaceTitleArgs {
                    source_number,
                    title,
                } = serde_json::from_str(args).map_err(|_| invalid)?;
                if !(1..=4).contains(&source_number) {
                    return Err(invalid);
                }
                Ok(NativeTurn::Note {
                    call_id: call_id.to_owned(),
                    source_number,
                    title: note_title(&title, invalid)?,
                })
            }
            (Offered::Workspace(_), RENAME_DOCUMENT_TOOL) => {
                let WorkspaceTitleArgs {
                    source_number,
                    title,
                } = serde_json::from_str(args).map_err(|_| invalid)?;
                if !(1..=WORKSPACE_READ_LIMIT as i32).contains(&source_number)
                    || title.chars().count() > RENAME_TITLE_LIMIT
                    || title
                        .chars()
                        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
                {
                    return Err(invalid);
                }
                let title = title.trim();
                if title.is_empty() {
                    return Err(invalid);
                }
                Ok(NativeTurn::Rename {
                    call_id: call_id.to_owned(),
                    source_number,
                    title: title.to_owned(),
                })
            }
            (Offered::Workspace(_), SUGGEST_SEARCH_TOOL) => {
                let SearchArgs { query } = serde_json::from_str(args).map_err(|_| invalid)?;
                // A terminal suggestion may arrive with narration. Only the
                // validated query is used; the narration is not an answer.
                if query.chars().count() > SEARCH_QUERY_LIMIT
                    || query
                        .chars()
                        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
                {
                    return Err(invalid);
                }
                let query = query.trim();
                if query.is_empty() {
                    return Err(invalid);
                }
                Ok(NativeTurn::Search {
                    call_id: call_id.to_owned(),
                    query: query.to_owned(),
                })
            }
            _ => Err(invalid),
        }
    }
}

fn note_title(title: &str, invalid: GatewayError) -> Result<String> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 80 || title.chars().any(char::is_control) {
        return Err(invalid);
    }
    Ok(title.to_owned())
}

fn extend(buffer: &mut String, value: &Value, invalid: GatewayError) -> Result<()> {
    let part = value.as_str().ok_or(invalid)?;
    if part.len() > OUTPUT - buffer.len() {
        return Err(GatewayError("limit"));
    }
    buffer.push_str(part);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const NAME: &str = SAVE_NOTE_TOOL;

    fn event(delta: Value, finish: Option<&str>) -> Value {
        json!({"choices": [{"index":0,"delta":delta,"finish_reason":finish}]})
    }

    fn call(id: Value, index: u32, name: Value, args: &str) -> Value {
        json!({"tool_calls": [{"id":id,"index":index,"type":"function",
          "function":{"name":name,"arguments":args}}]})
    }

    fn push(frames: &mut Frames, tool: &mut Tool, event: Value) -> Result<bool> {
        let bytes = format!("data: {event}\r\n\r\n");
        for part in bytes.as_bytes().chunks(3) {
            assert!(!frames.push(part, |data| tool.accept(data))?);
        }
        Ok(false)
    }

    #[test]
    fn split_utf8_and_arguments_only_complete_after_done() -> Result<()> {
        let mut frames = Frames::default();
        let mut tool = Tool::default();
        push(
            &mut frames,
            &mut tool,
            event(
                call(json!("call_1"), 0, json!(NAME), "{\"title\":\"潮"),
                None,
            ),
        )?;
        push(
            &mut frames,
            &mut tool,
            event(call(Value::Null, 0, Value::Null, "汐🌊\"}"), None),
        )?;
        assert!(tool.finished.is_none());
        push(&mut frames, &mut tool, event(json!({}), Some("tool_calls")))?;
        push(&mut frames, &mut tool, json!({"choices": [], "usage": {}}))?;
        assert!(frames.push(b"data: [DONE]\n\n", |data| tool.accept(data))?);
        assert_eq!(tool.finished, Some(NativeTurn::Title("潮汐🌊".into())));
        Ok(())
    }

    #[test]
    fn incomplete_unknown_or_parallel_calls_and_unexpected_arguments_never_make_a_proposal()
    -> Result<()> {
        for args in [
            "{",
            r#"["x"]"#,
            r#"{"title":"x","title":"y"}"#,
            r#"{"title":"x","workspace":"other"}"#,
            r#"{"title":" "}"#,
        ] {
            let mut tool = Tool::default();
            tool.accept(
                event(call(json!("id"), 0, json!(NAME), args), None)
                    .to_string()
                    .as_bytes(),
            )?;
            assert!(
                tool.accept(event(json!({}), Some("tool_calls")).to_string().as_bytes())
                    .is_err()
            );
            assert!(tool.finished.is_none());
        }
        let mut tool = Tool::default();
        assert!(tool.accept(b"[DONE]").is_err());
        for data in [
            call(json!("id"), 1, json!(NAME), ""),
            call(json!("id"), 0, json!("write_file"), ""),
            json!({"tool_calls":[{"index":0},{"index":0}]}),
        ] {
            assert!(
                tool.accept(event(data, None).to_string().as_bytes())
                    .is_err()
            );
        }
        tool.accept(
            event(call(json!("id"), 0, json!(NAME), ""), None)
                .to_string()
                .as_bytes(),
        )?;
        assert!(
            tool.accept(
                event(call(json!("different"), 0, json!(NAME), ""), None)
                    .to_string()
                    .as_bytes()
            )
            .is_err()
        );
        assert!(tool.finished.is_none());
        Ok(())
    }

    #[test]
    fn workspace_batches_reject_duplicates_gaps_and_mixed_calls() {
        let read = |index, id, args: &str| {
            call(json!(id), index, json!(READ_WORKSPACE_TOOL), args)["tool_calls"][0].clone()
        };
        let first = read(0, "a", r#"{"source_number":1}"#);
        let note = call(
            json!("b"),
            1,
            json!(NAME),
            r#"{"source_number":1,"title":"Tide"}"#,
        )["tool_calls"][0]
            .clone();
        for second in [
            read(0, "b", r#"{"source_number":2}"#),
            read(2, "b", r#"{"source_number":2}"#),
            read(4, "b", r#"{"source_number":2}"#),
            read(1, "a", r#"{"source_number":2}"#),
            read(1, "b", r#"{"source_number":1}"#),
            read(1, "b", r#"{"source_number":2"#),
            note,
        ] {
            let mut tool = Tool {
                offered: Offered::Workspace(WorkspaceTools {
                    read: true,
                    note: true,
                    rename: false,
                    suggest_search: true,
                }),
                ..Tool::default()
            };
            let complete = event(json!({"tool_calls":[first, second]}), Some("tool_calls"));
            assert_eq!(
                tool.accept(complete.to_string().as_bytes()),
                Err(INVALID_WORKSPACE)
            );
            assert!(tool.accept(b"[DONE]").is_err());
        }
    }

    #[test]
    fn rename_requires_prior_reads_without_a_note_offer_or_receipt() -> Result<()> {
        let tools = WorkspaceTools {
            read: true,
            rename: true,
            suggest_search: true,
            ..WorkspaceTools::default()
        };
        let first = vec![json!({"role":"system"}), json!({"role":"user"})];
        assert_eq!(
            workspace_body("fixture", first.clone(), tools),
            Err(INVALID_WORKSPACE),
        );

        let exchange = |name, id, args, content| {
            let calls = call(json!(id), 0, json!(name), args)["tool_calls"].clone();
            [
                json!({"role":"assistant","tool_calls":calls}),
                json!({"role":"tool","tool_call_id":id,"content":content}),
            ]
        };
        let mut read = first;
        read.extend(exchange(
            READ_WORKSPACE_TOOL,
            "read",
            r#"{"source_number":1}"#,
            r#"{"source_number":1,"excerpt":"Low tide 16:20"}"#,
        ));
        let body = workspace_body("fixture", read.clone(), tools)?;
        let names: Vec<_> = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["function"]["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                READ_WORKSPACE_TOOL,
                RENAME_DOCUMENT_TOOL,
                SUGGEST_SEARCH_TOOL
            ]
        );
        assert_eq!(
            workspace_body(
                "fixture",
                read.clone(),
                WorkspaceTools {
                    note: true,
                    ..tools
                }
            ),
            Err(INVALID_WORKSPACE),
        );

        let mut saved = read.clone();
        saved.extend(exchange(
            SAVE_NOTE_TOOL,
            "note",
            r#"{"source_number":1,"title":"Pier A"}"#,
            r#"{"status":"saved"}"#,
        ));
        assert_eq!(
            workspace_body(
                "fixture",
                saved,
                WorkspaceTools {
                    rename: true,
                    ..WorkspaceTools::default()
                },
            ),
            Err(INVALID_WORKSPACE),
        );

        read.extend(exchange(
            RENAME_DOCUMENT_TOOL,
            "rename",
            r#"{"source_number":1,"title":"Pier A"}"#,
            r#"{"status":"renamed"}"#,
        ));
        assert_eq!(
            workspace_body("fixture", read, WorkspaceTools::default()),
            Err(INVALID_WORKSPACE),
        );
        Ok(())
    }

    #[test]
    fn rename_decodes_only_closed_single_line_args_when_offered() -> Result<()> {
        fn parse(args: &str, tools: WorkspaceTools) -> Result<NativeTurn> {
            let mut tool = Tool {
                offered: Offered::Workspace(tools),
                ..Tool::default()
            };
            let request = call(json!("rename"), 0, json!(RENAME_DOCUMENT_TOOL), args);
            assert!(!tool.accept(event(request, Some("tool_calls")).to_string().as_bytes())?);
            assert!(tool.accept(b"[DONE]")?);
            tool.finished.ok_or(INVALID_WORKSPACE)
        }

        let tools = WorkspaceTools {
            rename: true,
            ..WorkspaceTools::default()
        };
        let limit = "🌊".repeat(RENAME_TITLE_LIMIT);
        for (input, expected) in [(" Pier A ", "Pier A"), (&limit, &limit)] {
            assert_eq!(
                parse(&json!({"source_number":2,"title":input}).to_string(), tools)?,
                NativeTurn::Rename {
                    call_id: "rename".into(),
                    source_number: 2,
                    title: expected.into()
                },
            );
        }
        for args in [
            r#"{"title":"x"}"#.into(),
            r#"{"source_number":1,"title":"x","title":"y"}"#.into(),
            r#"{"source_number":1,"title":"x","item_id":"untrusted"}"#.into(),
            r#"{"source_number":"1","title":"x"}"#.into(),
            r#"{"source_number":0,"title":"x"}"#.into(),
            r#"{"source_number":5,"title":"x"}"#.into(),
            json!({"source_number":1,"title":" "}).to_string(),
            json!({"source_number":1,"title":"x\n"}).to_string(),
            json!({"source_number":1,"title":"\u{2028}x"}).to_string(),
            json!({"source_number":1,"title":"x\u{2029}"}).to_string(),
            json!({"source_number":1,"title":format!(" {limit}")}).to_string(),
        ] {
            assert_eq!(
                parse(&args, tools),
                Err(INVALID_WORKSPACE),
                "accepted {args}"
            );
        }
        assert_eq!(
            parse(
                r#"{"source_number":1,"title":"x"}"#,
                WorkspaceTools::default()
            ),
            Err(INVALID_WORKSPACE),
        );
        Ok(())
    }

    #[test]
    fn rename_rejects_batches_with_another_call() {
        let rename = call(
            json!("rename"),
            0,
            json!(RENAME_DOCUMENT_TOOL),
            r#"{"source_number":1,"title":"Pier A"}"#,
        )["tool_calls"][0]
            .clone();
        for (name, args) in [
            (READ_WORKSPACE_TOOL, r#"{"source_number":2}"#),
            (SUGGEST_SEARCH_TOOL, r#"{"query":"Pier"}"#),
            (
                RENAME_DOCUMENT_TOOL,
                r#"{"source_number":2,"title":"Pier B"}"#,
            ),
        ] {
            let mut tool = Tool {
                offered: Offered::Workspace(WorkspaceTools {
                    read: true,
                    rename: true,
                    suggest_search: true,
                    ..WorkspaceTools::default()
                }),
                ..Tool::default()
            };
            let second = call(json!("other"), 1, json!(name), args)["tool_calls"][0].clone();
            let complete = event(json!({"tool_calls":[rename, second]}), Some("tool_calls"));
            assert_eq!(
                tool.accept(complete.to_string().as_bytes()),
                Err(INVALID_WORKSPACE)
            );
            assert!(tool.accept(b"[DONE]").is_err());
        }
    }

    #[test]
    fn search_suggestion_requires_one_complete_call_and_one_bounded_line() -> Result<()> {
        fn parse(args: &str, tools: WorkspaceTools) -> Result<NativeTurn> {
            let mut tool = Tool {
                offered: Offered::Workspace(tools),
                ..Tool::default()
            };
            let request = call(json!("search"), 0, json!(SUGGEST_SEARCH_TOOL), args);
            assert!(
                !tool.accept(&serde_json::to_vec(&event(request, Some("tool_calls"))).unwrap())?
            );
            assert!(tool.accept(b"[DONE]")?);
            tool.finished.ok_or(INVALID_WORKSPACE)
        }

        let tools = WorkspaceTools {
            suggest_search: true,
            ..WorkspaceTools::default()
        };
        let limit = "🌊".repeat(SEARCH_QUERY_LIMIT);
        assert_eq!(
            parse(&json!({"query":limit}).to_string(), tools)?,
            NativeTurn::Search {
                call_id: "search".into(),
                query: limit
            },
        );
        for args in [
            "{}".into(),
            r#"{"query":"x","query":"y"}"#.into(),
            r#"{"query":"x","scope":"all"}"#.into(),
            r#"{"query":["x"]}"#.into(),
            json!({"query":" "}).to_string(),
            json!({"query":"x\n"}).to_string(),
            json!({"query":"x\u{2028}y"}).to_string(),
            json!({"query":"🌊".repeat(SEARCH_QUERY_LIMIT + 1)}).to_string(),
        ] {
            assert!(parse(&args, tools).is_err(), "accepted {args}");
        }
        assert!(parse(r#"{"query":"x"}"#, WorkspaceTools::default()).is_err());
        assert_eq!(
            parse(
                r#"{"query":"x"}"#,
                WorkspaceTools {
                    note: true,
                    ..tools
                }
            )?,
            NativeTurn::Search {
                call_id: "search".into(),
                query: "x".into(),
            },
        );
        Ok(())
    }
}
