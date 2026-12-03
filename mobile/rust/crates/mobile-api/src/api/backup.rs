use anyhow::Result;

use crate::{backup_service, document_backup};

/// Preview contains descriptions and counts, never executable settings.
pub struct ChatBackupPreview {
    pub ticket: String,
    pub workspace_name: String,
    pub conversation_count: u32,
    pub message_count: u32,
    pub duplicate_count: u32,
    pub conversations: Vec<ChatBackupReviewRow>,
    pub skipped_categories: Vec<String>,
    pub warnings: Vec<String>,
}

pub struct ChatBackupReviewRow {
    pub title: String,
    pub message_count: u32,
    pub duplicate: bool,
}

pub struct ChatBackupExportChoice {
    pub id: String,
    pub title: String,
    pub message_count: u32,
    pub updated_at_ms: i64,
}

pub struct ChatBackupExport {
    pub bytes: Vec<u8>,
    pub workspace_name: String,
    pub conversation_count: u32,
    pub message_count: u32,
    pub warnings: Vec<String>,
}

pub fn preview_chat_backup(bytes: Vec<u8>) -> Result<ChatBackupPreview> {
    backup_service::preview(bytes)
}

pub fn discard_chat_backup(ticket: String) -> Result<()> {
    backup_service::discard(&ticket)
}

/// Explicitly keep all incoming conversations as separate local copies.
pub fn commit_chat_backup(ticket: String) -> Result<u32> {
    backup_service::commit(&ticket, backup_service::ImportMode::AllCopies)
}

/// Keep only conversations whose IDs were not already present at preview.
pub fn commit_new_chat_backup(ticket: String) -> Result<u32> {
    backup_service::commit(&ticket, backup_service::ImportMode::NewOnly)
}

pub fn export_chat_backup() -> Result<ChatBackupExport> {
    backup_service::export(None)
}

/// List metadata in the current workspace without reading message bodies.
pub fn list_chat_backup_export_choices() -> Result<Vec<ChatBackupExportChoice>> {
    backup_service::export_choices()
}

/// Export complete conversations identified by their local IDs in the current workspace.
pub fn export_selected_chat_backup(conversation_ids: Vec<String>) -> Result<ChatBackupExport> {
    backup_service::export(Some(&conversation_ids))
}

pub struct DocumentBackupPreview {
    pub ticket: String,
    pub workspace_name: String,
    pub titles: Vec<String>,
    pub warnings: Vec<String>,
}

pub fn preview_document_backup(
    workspace_id: String,
    bytes: Vec<u8>,
) -> Result<DocumentBackupPreview> {
    document_backup::preview(&workspace_id, &bytes)
}

pub fn discard_document_backup(ticket: String) -> Result<()> {
    document_backup::discard(&ticket)
}

pub fn commit_document_backup(ticket: String) -> Result<u32> {
    document_backup::commit(&ticket)
}

pub fn export_document_backup(
    workspace_id: String,
    item_id: String,
    expected_revision: i32,
) -> Result<Vec<u8>> {
    document_backup::export(&workspace_id, &item_id, expected_revision)
}
