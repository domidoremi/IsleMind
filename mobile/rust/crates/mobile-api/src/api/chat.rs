use anyhow::Result;

use crate::{
    api::{
        gateway::{GatewayConnection, GatewayDispatch},
        library::ChatSource,
    },
    chat_service,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatPhase {
    Running,
    Completed,
    Stopped,
    Interrupted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedCitation {
    pub title: String,
    pub excerpt: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedLine {
    pub is_assistant: bool,
    pub citations: Vec<ArchivedCitation>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandbyConfirmation {
    pub ticket: String,
    pub target: GatewayConnection,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatTurn {
    pub id: i32,
    pub conversation_id: String,
    pub question: String,
    pub answer: String,
    pub phase: ChatPhase,
    /// None for offline demonstration turns created by the first APK.
    pub model_id: Option<String>,
    /// A fixed, non-sensitive category; never the upstream response body.
    pub issue: Option<String>,
    /// One ordered, immutable legacy message, including unpaired roles.
    pub archived: Option<ArchivedLine>,
    /// Workspace-local references attached by the user, not provider claims.
    pub sources: Option<Vec<ChatSource>>,
    /// Live only. A cold open never restores a pending send authorization.
    pub standby_confirmation: Option<StandbyConfirmation>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveExchange {
    pub question: String,
    pub answer: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveContextPreview {
    pub ticket: String,
    pub base_url: String,
    pub model_id: String,
    pub exchanges: Vec<ArchiveExchange>,
}

/// A consistent local snapshot for one conversation; no credentials or
/// messages from the other conversation appear when a reply is in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatView {
    pub conversation_id: String,
    pub title: String,
    pub draft: String,
    pub turns: Vec<ChatTurn>,
    pub running_conversation_id: Option<String>,
    pub has_archived_history: bool,
}

/// Reopening restores the last selection; it never starts a provider request.
pub fn open_chat(database_path: String) -> Result<ChatView> {
    chat_service::open(database_path.as_ref())
}

pub fn list_conversations() -> Result<Vec<ConversationSummary>> {
    chat_service::conversations()
}

pub fn rename_conversation(
    conversation_id: String,
    expected_title: String,
    new_title: String,
) -> Result<ConversationSummary> {
    chat_service::rename_conversation(&conversation_id, &expected_title, &new_title)
}

pub fn create_conversation() -> Result<ChatView> {
    chat_service::create_conversation()
}

pub fn select_conversation(conversation_id: String) -> Result<ChatView> {
    chat_service::select_conversation(&conversation_id)
}

pub fn save_chat_draft(conversation_id: String, text: String) -> Result<()> {
    chat_service::save_draft(&conversation_id, &text)
}

pub fn running_chat_conversation() -> Result<Option<String>> {
    chat_service::running_conversation()
}

pub fn older_chat_turns(conversation_id: String, before_id: i32) -> Result<Vec<ChatTurn>> {
    chat_service::older(&conversation_id, before_id)
}

/// Reads local history only. The returned text is not attached to ordinary sends.
pub fn preview_archive_context(conversation_id: String) -> Result<Option<ArchiveContextPreview>> {
    chat_service::preview_archive_context(&conversation_id)
}

pub fn discard_archive_context(ticket: String) -> Result<()> {
    chat_service::discard_archive_context(&ticket)
}

/// The explicitly chosen destination must still match the stored binding.
pub fn send_chat(
    conversation_id: String,
    text: String,
    dispatch: GatewayDispatch,
    api_key: String,
    standby_api_key: Option<String>,
) -> Result<ChatTurn> {
    chat_service::send(
        &conversation_id,
        &text,
        dispatch,
        api_key,
        standby_api_key,
        None,
        None,
    )
}

/// The previewed source is sent only for this user action. Neither indexing,
/// navigating to a source nor reading a backup can call this operation.
pub fn send_cited_chat(
    conversation_id: String,
    text: String,
    dispatch: GatewayDispatch,
    api_key: String,
    source: ChatSource,
) -> Result<ChatTurn> {
    chat_service::send(
        &conversation_id,
        &text,
        dispatch,
        api_key,
        None,
        Some(source),
        None,
    )
}

/// Includes only the reviewed snapshot on this specific send; never an entire archive.
pub fn send_chat_with_archive(
    conversation_id: String,
    text: String,
    dispatch: GatewayDispatch,
    api_key: String,
    ticket: String,
    source: Option<ChatSource>,
) -> Result<ChatTurn> {
    chat_service::send(
        &conversation_id,
        &text,
        dispatch,
        api_key,
        None,
        source,
        Some(&ticket),
    )
}

pub fn read_chat_turn(conversation_id: String, turn_id: i32) -> Result<ChatTurn> {
    chat_service::read(&conversation_id, turn_id)
}

/// None declines. Some supplies only the reviewed target's key (empty for anonymous).
pub fn decide_chat_standby(
    conversation_id: String,
    turn_id: i32,
    ticket: String,
    api_key: Option<String>,
) -> Result<()> {
    chat_service::decide_standby(&conversation_id, turn_id, &ticket, api_key)
}

pub fn stop_chat_turn(conversation_id: String, turn_id: i32) -> Result<ChatTurn> {
    chat_service::stop(&conversation_id, turn_id)
}
