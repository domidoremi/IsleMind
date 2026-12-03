//! At most one immutable preview per attached database. A ticket is neither
//! persisted nor replayed on reopen. File I/O is owned by the system picker.
use crate::{
    api::backup::{
        ChatBackupExport, ChatBackupExportChoice, ChatBackupPreview, ChatBackupReviewRow,
    },
    chat_service,
    chat_store::ChatStore,
    library_store,
};
use anyhow::{Context, Result, ensure};
use islemind_core::portable_chat::{PortableChat, decode, encode_copies};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const LIFETIME: Duration = Duration::from_secs(600);
pub(crate) struct Pending {
    ticket: String,
    workspace: String,
    opened: Instant,
    chats: Vec<PortableChat>,
    conflicts: Vec<bool>,
}

pub(crate) enum ImportMode {
    NewOnly,
    AllCopies,
}

impl Pending {
    fn new(s: &ChatStore, workspace: String, chats: Vec<PortableChat>) -> Result<Self> {
        let conflicts = s.import_conflicts(&chats)?;
        Ok(Self {
            ticket: s.random_token()?,
            workspace,
            opened: Instant::now(),
            chats,
            conflicts,
        })
    }

    fn review_rows(&self) -> Vec<ChatBackupReviewRow> {
        self.chats
            .iter()
            .zip(&self.conflicts)
            .map(|(chat, &duplicate)| ChatBackupReviewRow {
                title: chat.title.clone(),
                message_count: chat.messages.len() as u32,
                duplicate,
            })
            .collect()
    }
}

fn count_messages(chats: &[PortableChat]) -> u32 {
    chats.iter().map(|c| c.messages.len() as u32).sum()
}
fn category(c: &str) -> &str {
    match c {
        "settings" => "设置",
        "providers" => "服务商与连接",
        "models" => "模型配置",
        "workspaces" => "工作区",
        "knowledge" => "知识与记忆",
        "skills" => "技能",
        "mcp" => "工具配置",
        "usage" => "使用记录",
        "documents" => "文档",
        _ => "其他类别",
    }
}
fn warning(code: &str) -> &str {
    match code {
        "chat_timestamps_inferred" => "旧库缺少部分会话时间，使用可核实的消息时间。",
        "legacy_status_assumed_done" => "没有状态的旧消息按已完成的历史消息展示。",
        "unfinished_history_only" => "未完成的消息只保留已有文字，不续跑、不发送。",
        "non_alternating_history" => "保留未配对消息及其原始顺序。",
        "answer_versions_omitted" => "只导入旧版显示的回复。其他版本请保留原备份。",
        "citation_links_not_restored" | "citation_metadata_omitted" => {
            "来源只带入标题和摘录，不恢复原链接或访问权。"
        }
        "chat_configuration_not_restored" => "会话配置不用于设置网关、模型或工作区。",
        "legacy_route_not_restored" => "旧版路由方案不会设置本机连接，请在会话路由中重新选用。",
        "rsfl_route_inactive" => {
            "备份中的路由需在 Rust + Flutter 版重新选用，不包含地址、密钥或自动切换许可。"
        }
        "execution_links_omitted" => "历史执行关联不会恢复任务或授权。",
        "attachments_not_copied" => "不迁移消息附件、媒体文件或设备文件权限。",
        "traces_not_copied" => "不迁移思考过程、工具调用和检索过程记录。",
        "usage_metadata_omitted" | "lifecycle_metadata_omitted" | "reply_issue_details_omitted" => {
            "不迁移运行明细、错误详情与用量。"
        }
        "drafts_not_exported" => "此旧版格式不包含未发送的草稿。",
        "local_demo_source_not_exported" => "离线演示保留正文，不作为可用模型配置。",
        "undated_legacy_timestamps" | "unknown_timestamps_as_zero" => {
            "早期本机记录没有时间，保留文字并以 0 表示未知；旧版可能显示为 1970 年。"
        }
        _ => "仅迁移受支持的消息和引用字段，不迁移其余附加信息。",
    }
}
fn warnings(codes: &[String]) -> Vec<String> {
    let mut translated = Vec::new();
    for code in codes {
        let text = warning(code);
        if !translated.iter().any(|s| s == text) {
            translated.push(text.to_owned());
        }
    }
    translated
}
pub(crate) fn preview(bytes: Vec<u8>) -> Result<ChatBackupPreview> {
    // Capture destination first; decoding a large file is CPU work and must
    // neither hold the active reply lock nor retarget a completed preview.
    let scope = chat_service::with_store(|s| s.current_workspace())?;
    let data = decode(&bytes)?;
    chat_service::with_backup(|s, pending| {
        let workspace = library_store::current_scope(s.sql())?;
        ensure!(workspace.id == scope, "workspace_changed");
        let review = Pending::new(s, scope, data.chats)?;
        let response = ChatBackupPreview {
            ticket: review.ticket.clone(),
            workspace_name: workspace.name,
            conversation_count: review.chats.len() as u32,
            message_count: count_messages(&review.chats),
            duplicate_count: review
                .conflicts
                .iter()
                .filter(|&&conflict| conflict)
                .count() as u32,
            conversations: review.review_rows(),
            skipped_categories: data
                .ignored_categories
                .iter()
                .map(|c| category(c).to_owned())
                .collect(),
            warnings: warnings(&data.warnings),
        };
        *pending = Some(review);
        Ok(response)
    })
}
pub(crate) fn discard(ticket: &str) -> Result<()> {
    chat_service::with_backup(|_, pending| {
        if pending.as_ref().is_some_and(|p| p.ticket == ticket) {
            *pending = None;
        }
        Ok(())
    })
}
pub(crate) fn commit(ticket: &str, mode: ImportMode) -> Result<u32> {
    chat_service::with_backup(|s, pending| commit_in(s, pending, ticket, mode))
}

fn commit_in(
    s: &mut ChatStore,
    pending: &mut Option<Pending>,
    ticket: &str,
    mode: ImportMode,
) -> Result<u32> {
    ensure!(
        pending.as_ref().is_some_and(|p| p.ticket == ticket),
        "preview_gone"
    );
    let p = pending.take().context("preview_gone")?;
    ensure!(
        p.opened.elapsed() < LIFETIME && s.current_workspace()? == p.workspace,
        "preview_gone"
    );
    ensure!(!p.chats.is_empty(), "empty_preview");
    let chats = match mode {
        ImportMode::AllCopies => p.chats,
        ImportMode::NewOnly => {
            // The store stays locked from this check through the import transaction.
            ensure!(
                s.import_conflicts(&p.chats)? == p.conflicts,
                "preview_changed"
            );
            p.chats
                .into_iter()
                .zip(p.conflicts)
                .filter_map(|(chat, conflict)| (!conflict).then_some(chat))
                .collect()
        }
    };
    if !chats.is_empty() {
        s.import_chats(&chats)?;
    }
    Ok(chats.len() as u32)
}
pub(crate) fn export(selected: Option<&[String]>) -> Result<ChatBackupExport> {
    prepare_export(selected).map_err(|err| {
        anyhow::Error::msg(match err.to_string().as_str() {
            "limit" => "limit",
            "invalid_selection" => "invalid_selection",
            _ => "export_unavailable",
        })
    })
}

pub(crate) fn export_choices() -> Result<Vec<ChatBackupExportChoice>> {
    chat_service::with_store(|s| s.backup_export_choices())
}

fn prepare_export(selected: Option<&[String]>) -> Result<ChatBackupExport> {
    let (chats, notes, namespace, workspace_name) = chat_service::with_store(|s| {
        let workspace = library_store::current_scope(s.sql())?;
        let (chats, notes) = s.export_chats(selected)?;
        Ok((chats, notes, s.random_token()?, workspace.name))
    })?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?;
    Ok(ChatBackupExport {
        bytes: encode_copies(&chats, now, &namespace)?,
        workspace_name,
        conversation_count: chats.len() as u32,
        message_count: count_messages(&chats),
        warnings: warnings(&notes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use islemind_core::portable_chat::PortableMessage;

    fn chat(id: &str, text: &str) -> PortableChat {
        PortableChat {
            id: id.into(),
            title: text.into(),
            created_at: 1,
            updated_at: 1,
            routing_snapshot: None,
            messages: vec![PortableMessage {
                id: format!("{id}-question"),
                role: "user".into(),
                status: "done".into(),
                timestamp: 1,
                content: text.into(),
                response_text: None,
                provider_id: None,
                model: None,
                citations: vec![],
            }],
        }
    }

    #[test]
    fn later_backup_can_import_only_new_chats_without_replacing_edited_local_copies() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let mut db = ChatStore::open(&dir.path().join("import.sqlite"))?;
        let active = db.current_conversation()?;
        let ws = db.current_workspace()?;
        let first = chat("a", "原问答");
        db.import_chats(std::slice::from_ref(&first))?;
        let copy = db.conversations()?[0].id.clone();
        db.rename_conversation(&copy, "原问答", "手工整理过")?;
        db.save_draft(&copy, "只在本机的草稿")?;

        let backup = vec![chat("a", "在旧端修改过"), chat("b", "另一个会话")];
        let review = Pending::new(&db, ws.clone(), backup.clone())?;
        let rows = review.review_rows();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (&*rows[0].title, rows[0].message_count, rows[0].duplicate),
            ("在旧端修改过", 1, true)
        );
        assert_eq!(
            (&*rows[1].title, rows[1].message_count, rows[1].duplicate),
            ("另一个会话", 1, false)
        );
        let ticket = review.ticket.clone();
        let mut pending = Some(review);
        assert_eq!(
            commit_in(&mut db, &mut pending, &ticket, ImportMode::NewOnly)?,
            1
        );
        assert!(commit_in(&mut db, &mut pending, &ticket, ImportMode::AllCopies).is_err());
        assert_eq!(db.current_conversation()?, active);
        assert_eq!(db.conversation_title(&copy)?, "手工整理过");
        assert_eq!(db.draft(&copy)?, "只在本机的草稿");
        let (imported, _) = db.export_chats(None)?;
        assert_eq!(imported.len(), 3);
        assert_eq!(imported[1].messages, first.messages);
        assert_eq!(imported[2], backup[1]);

        let review = Pending::new(&db, ws.clone(), backup.clone())?;
        let ticket = review.ticket.clone();
        assert_eq!(
            commit_in(&mut db, &mut Some(review), &ticket, ImportMode::NewOnly)?,
            0
        );
        assert_eq!(db.conversations()?.len(), 3);

        let review = Pending::new(&db, ws, backup)?;
        let ticket = review.ticket.clone();
        assert_eq!(
            commit_in(&mut db, &mut Some(review), &ticket, ImportMode::AllCopies)?,
            2
        );
        assert_eq!(db.conversations()?.len(), 5);
        assert_eq!(db.conversation_title(&copy)?, "手工整理过");
        Ok(())
    }

    #[test]
    fn conflicts_changed_since_preview_require_a_new_preview() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = ChatStore::open(&dir.path().join("changed.sqlite"))?;
        let backup = vec![chat("a", "最先写入"), chat("b", "尚未写入")];
        let review = Pending::new(&db, db.current_workspace()?, backup.clone())?;
        let ticket = review.ticket.clone();
        let mut pending = Some(review);
        db.import_chats(&backup[..1])?;
        assert!(
            pending
                .as_ref()
                .unwrap()
                .review_rows()
                .iter()
                .all(|r| !r.duplicate)
        );
        assert_eq!(
            commit_in(&mut db, &mut pending, &ticket, ImportMode::NewOnly)
                .unwrap_err()
                .to_string(),
            "preview_changed"
        );
        assert!(pending.is_none());
        assert_eq!(db.import_conflicts(&backup)?, [true, false]);
        assert_eq!(db.conversations()?.len(), 2);
        Ok(())
    }
}
