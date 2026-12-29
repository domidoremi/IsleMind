use anyhow::Result;

use crate::chat_service::agent;

use super::{
    gateway::GatewayConnection,
    library::{ChatSource, NoteTask},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentPreview {
    pub ticket: String,
    pub conversation_id: String,
    pub workspace_name: String,
    pub connection: GatewayConnection,
    pub source: ChatSource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentState {
    Proposing,
    AwaitingApproval,
    ReceiptReady,
    Answering,
    Finished,
    Failed,
    Cancelled,
    Stale,
    Interrupted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentRunSummary {
    pub id: String,
    pub source_title: String,
    pub state: AgentState,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentRunPage {
    /// Current overlay. Active rows can also appear in `rows`.
    pub active: Vec<AgentRunSummary>,
    pub rows: Vec<AgentRunSummary>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentRun {
    pub id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub connection: GatewayConnection,
    pub source_title: String,
    pub state: AgentState,
    pub note: Option<NoteTask>,
    pub answer: Option<String>,
    pub issue: Option<String>,
    pub can_continue: bool,
}

/// Local preview only. Neither a request nor a write is authorized by reading it.
pub fn preview_agent_note(
    workspace_id: String,
    item_id: String,
    revision: i32,
    offset: i32,
    excerpt: String,
) -> Result<AgentPreview> {
    agent::preview(&workspace_id, &item_id, revision, offset, &excerpt)
}

/// Native tools are opt-in for this send; a failed tool request is never retried as text.
pub fn start_agent_note(
    ticket: String,
    api_key: String,
    native_tool: Option<bool>,
) -> Result<AgentRun> {
    agent::start(&ticket, api_key, native_tool.unwrap_or(false))
}

pub fn agent_runs(workspace_id: String) -> Result<Vec<AgentRunSummary>> {
    agent::list(&workspace_id)
}

pub fn agent_runs_page(workspace_id: String, before: Option<String>) -> Result<AgentRunPage> {
    agent::list_page(&workspace_id, before.as_deref())
}

pub fn agent_run(workspace_id: String, run_id: String) -> Result<AgentRun> {
    agent::read(&workspace_id, &run_id)
}

pub fn decide_agent_note(workspace_id: String, run_id: String, allow: bool) -> Result<AgentRun> {
    agent::decide(&workspace_id, &run_id, allow)
}

pub fn stop_agent_note(workspace_id: String, run_id: String) -> Result<AgentRun> {
    agent::stop(&workspace_id, &run_id)
}

/// A separate user action. Only a redacted receipt is sent, once, to the same
/// model and connection revision. The selected text is not sent a second time.
pub fn continue_agent_note(
    workspace_id: String,
    run_id: String,
    api_key: String,
) -> Result<AgentRun> {
    agent::continue_run(&workspace_id, &run_id, api_key)
}
