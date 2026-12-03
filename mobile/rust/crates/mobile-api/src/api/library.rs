use anyhow::Result;

use crate::{chat_service, library_store as store};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibraryScope {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LibraryKind {
    Document,
    Memory,
    Note,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibraryRow {
    pub id: String,
    pub title: String,
    pub excerpt: String,
    pub kind: LibraryKind,
    pub revision: i32,
    /// Unicode scalar offset into this revision of the saved body.
    pub offset: i32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibraryItem {
    pub id: String,
    pub title: String,
    pub body: String,
    pub kind: LibraryKind,
    pub revision: i32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatSource {
    pub workspace_id: String,
    pub item_id: String,
    pub title: String,
    pub revision: i32,
    pub offset: i32,
    pub excerpt: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoteState {
    Proposed,
    Cancelled,
    Expired,
    Unverified,
    Completed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NoteTask {
    pub id: String,
    pub title: String,
    pub excerpt: String,
    pub state: NoteState,
    pub result_id: Option<String>,
}

pub fn library_workspaces() -> Result<Vec<LibraryScope>> {
    chat_service::with_store(|s| store::workspaces(s.sql()))
}
pub fn current_library_workspace() -> Result<LibraryScope> {
    chat_service::with_store(|s| store::current_scope(s.sql()))
}
pub fn create_library_workspace(name: String) -> Result<LibraryScope> {
    chat_service::with_idle_store(|s| store::create_workspace(s.sql(), &name))
}
pub fn select_library_workspace(workspace_id: String) -> Result<LibraryScope> {
    chat_service::with_idle_store(|s| store::select_workspace(s.sql(), &workspace_id))
}
pub fn search_library(
    workspace_id: String,
    query: String,
    kind: Option<LibraryKind>,
) -> Result<Vec<LibraryRow>> {
    chat_service::with_store(|s| store::search(s.sql(), &workspace_id, &query, kind))
}
pub fn read_library_item(workspace_id: String, item_id: String) -> Result<LibraryItem> {
    chat_service::with_store(|s| store::read(s.sql(), &workspace_id, &item_id))
}
pub fn save_library_item(
    workspace_id: String,
    item_id: Option<String>,
    expected_revision: Option<i32>,
    kind: LibraryKind,
    title: String,
    body: String,
) -> Result<LibraryItem> {
    chat_service::with_store(|s| {
        store::save(
            s.sql(),
            &workspace_id,
            item_id.as_deref(),
            expected_revision,
            kind,
            &title,
            &body,
        )
    })
}
pub fn delete_library_item(
    workspace_id: String,
    item_id: String,
    expected_revision: i32,
) -> Result<()> {
    chat_service::with_store(|s| store::delete(s.sql(), &workspace_id, &item_id, expected_revision))
}
/// Links a local excerpt chosen by the user. This action never sends it to a provider.
pub fn cite_library_item(
    workspace_id: String,
    conversation_id: String,
    turn_id: i32,
    item_id: String,
    expected_revision: i32,
    offset: i32,
    excerpt: String,
) -> Result<ChatSource> {
    chat_service::with_store(|s| {
        store::cite(
            s.sql(),
            &workspace_id,
            &conversation_id,
            turn_id,
            store::Selection {
                id: &item_id,
                revision: expected_revision,
                offset,
                excerpt: &excerpt,
            },
        )
    })
}
pub fn propose_note(
    workspace_id: String,
    item_id: String,
    expected_revision: i32,
    offset: i32,
    excerpt: String,
    title: String,
) -> Result<NoteTask> {
    chat_service::with_store(|s| {
        store::tasks::propose(
            s.sql(),
            &workspace_id,
            store::Selection {
                id: &item_id,
                revision: expected_revision,
                offset,
                excerpt: &excerpt,
            },
            &title,
        )
    })
}
pub fn permit_note(workspace_id: String, task_id: String) -> Result<NoteTask> {
    chat_service::with_store(|s| {
        crate::agent_store::require_manual_task(s.sql(), &task_id)?;
        store::tasks::permit(s.sql(), &workspace_id, &task_id)
    })
}
pub fn cancel_note(workspace_id: String, task_id: String) -> Result<NoteTask> {
    chat_service::with_store(|s| {
        crate::agent_store::require_manual_task(s.sql(), &task_id)?;
        store::tasks::cancel(s.sql(), &workspace_id, &task_id)
    })
}
pub fn check_note(workspace_id: String, task_id: String) -> Result<NoteTask> {
    chat_service::with_store(|s| {
        crate::agent_store::require_manual_task(s.sql(), &task_id)?;
        store::tasks::check(s.sql(), &workspace_id, &task_id)
    })
}
pub fn note_tasks(workspace_id: String) -> Result<Vec<NoteTask>> {
    chat_service::with_store(|s| store::tasks::list(s.sql(), &workspace_id))
}
