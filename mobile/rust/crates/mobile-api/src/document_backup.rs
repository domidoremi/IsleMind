//! Copy only reviewed document text; old IDs and access rights never enter the library.
use anyhow::{Context, Result, ensure};
use islemind_core::portable_documents::{
    DecodedSavedDocuments, PortableDocument, decode_saved_documents, encode_saved_document_copy,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::{
    api::{backup::DocumentBackupPreview, library::LibraryKind},
    chat_service,
    chat_store::ChatStore,
    library_store as library,
};

const LIFETIME: Duration = Duration::from_secs(600);

pub(crate) struct Pending {
    ticket: String,
    workspace: String,
    expires: Instant,
    documents: Vec<PortableDocument>,
}

pub(crate) fn preview(workspace: &str, bytes: &[u8]) -> Result<DocumentBackupPreview> {
    chat_service::with_store(|s| library::require_scope(s.sql(), workspace))?;
    // Parse outside the database lock so the active reply can still checkpoint.
    let parsed = decode_saved_documents(bytes)?;
    for doc in &parsed.documents {
        library::validate_text(&doc.title, &doc.body)?;
    }
    chat_service::with_document_backup(|store, pending| {
        prepare_preview(store, pending, workspace, parsed)
    })
}

fn prepare_preview(
    store: &mut ChatStore,
    pending: &mut Option<Pending>,
    workspace: &str,
    parsed: DecodedSavedDocuments,
) -> Result<DocumentBackupPreview> {
    let scope = library::current_scope(store.sql())?;
    ensure!(scope.id == workspace, "workspace_changed");
    let mut warnings = Vec::new();
    if parsed.omitted_origin {
        warnings.push("不导入关联的旧回答、引用摘录、模型或原链接。".into());
    }
    if parsed.omitted_review {
        warnings.push("不导入旧审阅上下文及其中保存的资料或记忆摘录。".into());
    }
    if parsed.ignored_categories {
        warnings.push("此处只导入已保存文档。备份中的其他类别不会写入此工作区。".into());
    }
    let ticket = store.random_token()?;
    let review = DocumentBackupPreview {
        ticket: ticket.clone(),
        workspace_name: scope.name,
        titles: parsed
            .documents
            .iter()
            .map(|doc| doc.title.clone())
            .collect(),
        warnings,
    };
    *pending = Some(Pending {
        ticket,
        workspace: scope.id,
        expires: Instant::now() + LIFETIME,
        documents: parsed.documents,
    });
    Ok(review)
}

pub(crate) fn discard(ticket: &str) -> Result<()> {
    chat_service::with_document_backup(|_, pending| {
        discard_in(pending, ticket);
        Ok(())
    })
}

fn discard_in(pending: &mut Option<Pending>, ticket: &str) {
    if pending.as_ref().is_some_and(|p| p.ticket == ticket) {
        *pending = None;
    }
}

pub(crate) fn commit(ticket: &str) -> Result<u32> {
    chat_service::with_document_backup(|store, pending| commit_in(store, pending, ticket))
}

fn commit_in(store: &mut ChatStore, pending: &mut Option<Pending>, ticket: &str) -> Result<u32> {
    ensure!(
        pending.as_ref().is_some_and(|p| p.ticket == ticket),
        "preview_gone"
    );
    let preview = pending.take().context("preview_gone")?;
    ensure!(
        Instant::now() < preview.expires && store.current_workspace()? == preview.workspace,
        "preview_gone"
    );
    let count = u32::try_from(preview.documents.len())?;
    ensure!(count > 0, "no_documents");
    library::import_documents(
        store.sql(),
        &preview.workspace,
        preview
            .documents
            .iter()
            .map(|doc| (doc.title.as_str(), doc.body.as_str())),
    )
    .context("import_unavailable")?;
    Ok(count)
}

pub(crate) fn export(workspace: &str, id: &str, revision: i32) -> Result<Vec<u8>> {
    let (item, namespace) = chat_service::with_store(|store| {
        let item = export_item(store, workspace, id, revision)?;
        Ok((item, store.random_token()?))
    })?;
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?;
    Ok(encode_saved_document_copy(
        &item.title,
        &item.body,
        millis,
        &namespace,
    )?)
}

fn export_item(
    store: &mut ChatStore,
    workspace: &str,
    id: &str,
    revision: i32,
) -> Result<crate::api::library::LibraryItem> {
    library::require_scope(store.sql(), workspace)?;
    let item = library::read(store.sql(), workspace, id).context("revision_conflict")?;
    ensure!(
        item.kind == LibraryKind::Document && item.revision == revision,
        "revision_conflict"
    );
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BODY: &str = "开头\n\n    保留缩进\n";

    #[test]
    fn document_review_is_read_only_and_confirmation_creates_fresh_exact_copies() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut store = ChatStore::open(&dir.path().join("documents.sqlite"))?;
        let workspace = store.current_workspace()?;
        let mut pending = None;
        let title = "  文档标题  ";
        let bytes = encode_saved_document_copy(title, BODY, 1, &store.random_token()?)?;
        let review = prepare_preview(
            &mut store,
            &mut pending,
            &workspace,
            decode_saved_documents(&bytes)?,
        )?;
        assert_eq!(review.titles, [title]);
        assert!(library::search(store.sql(), &workspace, "", None)?.is_empty());
        discard_in(&mut pending, &review.ticket);
        assert!(commit_in(&mut store, &mut pending, &review.ticket).is_err());
        assert!(library::search(store.sql(), &workspace, "", None)?.is_empty());

        for _ in 0..2 {
            let review = prepare_preview(
                &mut store,
                &mut pending,
                &workspace,
                decode_saved_documents(&bytes)?,
            )?;
            assert_eq!(commit_in(&mut store, &mut pending, &review.ticket)?, 1);
            assert!(commit_in(&mut store, &mut pending, &review.ticket).is_err());
        }
        let rows = library::search(
            store.sql(),
            &workspace,
            "保留缩进",
            Some(LibraryKind::Document),
        )?;
        assert_eq!(rows.len(), 2);
        assert_ne!(rows[0].id, rows[1].id);
        for row in &rows {
            let item = export_item(&mut store, &workspace, &row.id, row.revision)?;
            assert_eq!((item.title.as_str(), item.body.as_str()), (title, BODY));
            assert!(export_item(&mut store, &workspace, &row.id, row.revision + 1).is_err());
        }

        let review = prepare_preview(
            &mut store,
            &mut pending,
            &workspace,
            decode_saved_documents(&bytes)?,
        )?;
        let other = library::create_workspace(store.sql(), "另一工作区")?;
        assert!(commit_in(&mut store, &mut pending, &review.ticket).is_err());
        assert!(export_item(&mut store, &other.id, &rows[0].id, rows[0].revision).is_err());
        assert!(library::search(store.sql(), &other.id, "", None)?.is_empty());
        Ok(())
    }

    #[test]
    fn error_halfway_through_document_batch_rolls_back_text_and_search_index() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut store = ChatStore::open(&dir.path().join("documents.sqlite"))?;
        let workspace = store.current_workspace()?;
        store.sql().execute_batch(
            "CREATE TRIGGER failure BEFORE INSERT ON library_items WHEN new.title='blocked'
             BEGIN SELECT RAISE(ABORT,'cannot insert'); END;",
        )?;
        assert!(
            library::import_documents(
                store.sql(),
                &workspace,
                [("allowed", BODY), ("blocked", BODY)]
            )
            .is_err()
        );
        assert!(library::search(store.sql(), &workspace, "", None)?.is_empty());
        assert!(library::search(store.sql(), &workspace, "保留缩进", None)?.is_empty());
        Ok(())
    }
}
