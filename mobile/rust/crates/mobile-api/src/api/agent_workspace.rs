use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::{
    chat_service, chat_service::workspace_agent, workspace_agent_store, workspace_assistants,
    workspace_skills,
};

use super::{
    agent::AgentState,
    gateway::GatewayConnection,
    library::{ChatSource, NoteTask},
};

mod legacy;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LegacyWorkspaceAssistantDraft {
    pub name: String,
    pub instructions: String,
}

/// Preview a standalone old-app definition without creating a local assistant.
pub fn preview_legacy_workspace_assistant_json(
    bytes: Vec<u8>,
) -> Result<LegacyWorkspaceAssistantDraft> {
    legacy::preview(&bytes)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LegacyWorkspaceSkillDraft {
    pub name: String,
    pub instructions: String,
}

/// Project a standalone portable skill into editable text, without saving it.
pub fn preview_legacy_workspace_skill_json(bytes: Vec<u8>) -> Result<LegacyWorkspaceSkillDraft> {
    legacy::preview_skill(&bytes)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentWorkspacePreview {
    pub ticket: String,
    pub workspace_name: String,
    pub connection: GatewayConnection,
    pub sources: Vec<ChatSource>,
    pub assistant: Option<WorkspaceAssistant>,
    pub skill: Option<WorkspaceSkill>,
    /// Zero-based positions of documents eligible for a rename proposal in this preview.
    pub document_source_indexes: Option<Vec<i32>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceAssistant {
    pub id: String,
    pub revision: i32,
    pub name: String,
    pub instructions: String,
    pub can_suggest_note: bool,
    /// None follows the current conversation. No credential or grant is stored.
    pub connection: Option<GatewayConnection>,
}

/// Reusable answer instructions. A skill cannot grant tools or permissions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceSkill {
    pub id: String,
    pub revision: i32,
    pub name: String,
    pub instructions: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentWorkspaceSource {
    pub number: i32,
    pub source: ChatSource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceAgentStepKind {
    Review,
    ModelRequest,
    SourceRead,
    NoteApproval,
    NoteWrite,
    Continuation,
    Result,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceAgentStepState {
    Pending,
    Running,
    Completed,
    Rejected,
    Cancelled,
    Failed,
    Stale,
    Interrupted,
    Unverified,
}

/// Local checkpoints only. A model request may have an unknown remote outcome.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceAgentStep {
    pub sequence: i32,
    pub kind: WorkspaceAgentStepKind,
    pub state: WorkspaceAgentStepState,
    pub source_number: Option<i32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceNoteApproval {
    pub ordinal: i32,
    /// Empty only for a legacy record with no matching historical excerpt.
    pub source_number: Option<i32>,
    pub note: NoteTask,
    pub state: WorkspaceAgentStepState,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceDocumentRename {
    pub source_number: i32,
    pub previous_title: String,
    pub proposed_title: String,
    pub state: WorkspaceAgentStepState,
    /// The document revision recorded when the title change was committed.
    pub committed_revision: Option<i32>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WorkspaceAgentMode {
    #[default]
    Answer,
    Brief,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceBriefItem {
    pub text: String,
    pub sources: Vec<i32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentWorkspaceRun {
    pub id: String,
    pub question: String,
    pub assistant_name: Option<String>,
    pub skill_name: Option<String>,
    pub connection: GatewayConnection,
    pub state: AgentState,
    pub mode: WorkspaceAgentMode,
    pub answer: Option<String>,
    pub brief: Option<Vec<WorkspaceBriefItem>>,
    pub issue: Option<String>,
    /// Prefills a fresh reviewed search; never dispatched automatically.
    pub suggested_query: Option<String>,
    /// History links only. A follow-up never inherits sources or tool grants.
    pub follow_up_to: Option<String>,
    pub latest_follow_up_id: Option<String>,
    pub sources: Vec<AgentWorkspaceSource>,
    /// Ordered approval history. The latest entry is also exposed as `note`.
    pub note_approvals: Vec<WorkspaceNoteApproval>,
    pub note: Option<NoteTask>,
    /// Exact recorded source of an interrupted proposal, for manual review only.
    pub note_source_number: Option<i32>,
    /// At most one title change. This action ends without a network continuation.
    pub rename_approval: Option<WorkspaceDocumentRename>,
    /// The note created by explicitly saving the final answer, not a model proposal.
    pub saved_answer_id: Option<String>,
    /// The document created by explicitly saving a finished brief.
    pub saved_brief_document_id: Option<String>,
    pub can_continue: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentWorkspaceSummary {
    pub id: String,
    pub question: String,
    pub state: AgentState,
    pub mode: WorkspaceAgentMode,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentWorkspacePage {
    /// Current overlay. Active rows can also appear in `rows`.
    pub active: Vec<AgentWorkspaceSummary>,
    pub rows: Vec<AgentWorkspaceSummary>,
    pub next_cursor: Option<String>,
}

pub fn list_workspace_assistants(workspace_id: String) -> Result<Vec<WorkspaceAssistant>> {
    chat_service::with_store(|s| workspace_assistants::list(s.sql(), &workspace_id))
}

pub fn save_workspace_assistant(
    workspace_id: String,
    original: Option<WorkspaceAssistant>,
    name: String,
    instructions: String,
    can_suggest_note: bool,
    connection: Option<GatewayConnection>,
) -> Result<WorkspaceAssistant> {
    chat_service::with_store(|s| {
        workspace_assistants::save(
            s.sql(),
            &workspace_id,
            original.as_ref(),
            &name,
            &instructions,
            can_suggest_note,
            connection.as_ref(),
        )
    })
}

pub fn delete_workspace_assistant(
    workspace_id: String,
    original: WorkspaceAssistant,
) -> Result<()> {
    chat_service::with_store(|s| workspace_assistants::delete(s.sql(), &workspace_id, &original))
}

pub fn list_workspace_skills(workspace_id: String) -> Result<Vec<WorkspaceSkill>> {
    chat_service::with_store(|s| workspace_skills::list(s.sql(), &workspace_id))
}

pub fn save_workspace_skill(
    workspace_id: String,
    original: Option<WorkspaceSkill>,
    name: String,
    instructions: String,
) -> Result<WorkspaceSkill> {
    chat_service::with_store(|s| {
        workspace_skills::save(
            s.sql(),
            &workspace_id,
            original.as_ref(),
            &name,
            &instructions,
        )
    })
}

pub fn delete_workspace_skill(workspace_id: String, original: WorkspaceSkill) -> Result<()> {
    chat_service::with_store(|s| workspace_skills::delete(s.sql(), &workspace_id, &original))
}

/// Local search only. No model request or reading permission is granted here.
pub fn preview_workspace_agent(
    workspace_id: String,
    question: String,
    query: String,
    assistant_id: Option<String>,
    skill_id: Option<String>,
    mode: Option<WorkspaceAgentMode>,
    follow_up_to: Option<String>,
) -> Result<AgentWorkspacePreview> {
    workspace_agent::preview(
        &workspace_id,
        &question,
        &query,
        assistant_id.as_deref(),
        skill_id.as_deref(),
        mode.unwrap_or_default(),
        follow_up_to.as_deref(),
    )
}

/// Source indexes refer to the matching, single-use preview on this device.
pub fn start_workspace_agent(
    ticket: String,
    source_indexes: Vec<i32>,
    api_key: String,
    suggest_note: Option<bool>,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::start(
        &ticket,
        source_indexes,
        api_key,
        i32::from(suggest_note.unwrap_or(false)),
        false,
    )
}

/// Note limit: 0 is read-only, 1 is a single proposal, and 2 is two separate approvals.
pub fn start_workspace_agent_with_note_limit(
    ticket: String,
    source_indexes: Vec<i32>,
    api_key: String,
    note_limit: i32,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::start(&ticket, source_indexes, api_key, note_limit, false)
}

/// Explicitly allow one suggestion for a selected saved document, in place of note suggestions.
pub fn start_workspace_agent_with_document_rename(
    ticket: String,
    source_indexes: Vec<i32>,
    api_key: String,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::start(&ticket, source_indexes, api_key, 0, true)
}

/// Decide the only title change attached to this run. No network request is made.
pub fn decide_workspace_document_rename(
    workspace_id: String,
    run_id: String,
    allow: bool,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::decide_document_rename(&workspace_id, &run_id, allow)
}

pub fn workspace_agent_run(workspace_id: String, run_id: String) -> Result<AgentWorkspaceRun> {
    workspace_agent::read(&workspace_id, &run_id)
}

/// Old tasks without checkpoints return an empty list; this read does not resume a run.
pub fn list_workspace_agent_steps(
    workspace_id: String,
    run_id: String,
) -> Result<Vec<WorkspaceAgentStep>> {
    chat_service::with_store(|s| {
        workspace_agent_store::steps::list(s.sql(), &workspace_id, &run_id)
    })
}

/// Save the finished answer and its historical excerpts once, with no model request.
pub fn save_workspace_agent_answer(
    workspace_id: String,
    run_id: String,
    title: String,
) -> Result<AgentWorkspaceRun> {
    chat_service::with_store(|s| {
        workspace_agent_store::save_answer(s.sql(), &workspace_id, &run_id, &title)
    })
}

/// Save a finished brief and its cited historical excerpts as a new document once.
pub fn save_workspace_agent_brief_document(
    workspace_id: String,
    run_id: String,
    title: String,
) -> Result<AgentWorkspaceRun> {
    chat_service::with_store(|s| {
        workspace_agent_store::save_brief_document(s.sql(), &workspace_id, &run_id, &title)
    })
}

pub fn workspace_agent_runs(workspace_id: String) -> Result<Vec<AgentWorkspaceSummary>> {
    workspace_agent::list(&workspace_id)
}

pub fn workspace_agent_runs_page(
    workspace_id: String,
    before: Option<String>,
) -> Result<AgentWorkspacePage> {
    workspace_agent::list_page(&workspace_id, before.as_deref())
}

pub fn stop_workspace_agent(workspace_id: String, run_id: String) -> Result<AgentWorkspaceRun> {
    workspace_agent::stop(&workspace_id, &run_id)
}

/// Approve or decline just this local write. Neither action sends data.
pub fn decide_workspace_note(
    workspace_id: String,
    run_id: String,
    allow: bool,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::decide(&workspace_id, &run_id, None, allow)
}

/// Approve or decline the exact proposal displayed to the user, without a network request.
pub fn decide_workspace_note_for_task(
    workspace_id: String,
    run_id: String,
    note_id: String,
    allow: bool,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::decide(&workspace_id, &run_id, Some(&note_id), allow)
}

/// Explicitly send the receipt and the same reviewed context to the same model.
pub fn continue_workspace_agent(
    workspace_id: String,
    run_id: String,
    api_key: String,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::continue_run(&workspace_id, &run_id, None, api_key)
}

/// Continue from the exact receipt shown to the user, on the same model.
pub fn continue_workspace_agent_for_task(
    workspace_id: String,
    run_id: String,
    note_id: String,
    api_key: String,
) -> Result<AgentWorkspaceRun> {
    workspace_agent::continue_run(&workspace_id, &run_id, Some(&note_id), api_key)
}
