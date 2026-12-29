//! Project only saved-document text from the legacy portable envelope.
use serde::{Deserialize, Deserializer, de};
use serde_json::{json, value::RawValue};
use std::{collections::HashSet, fmt, str};

use crate::portable_chat::MAX_FILE_BYTES;

const ENVELOPE: &str = "islemind.portable-backup.v2";
const DOCUMENT_V1: &str = "islemind.saved-document.v1";
const DOCUMENT_V2: &str = "islemind.saved-document.v2";
const JS_MAX_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_DOCUMENTS: usize = 100;
const LEGACY_TITLE_UTF16: usize = 240;
const LEGACY_BODY_UTF16: usize = 1_000_000;
const CATEGORIES: [&str; 10] = [
    "settings",
    "providers",
    "models",
    "conversations",
    "workspaces",
    "knowledge",
    "skills",
    "mcp",
    "usage",
    "documents",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DocumentBackupError(&'static str);

impl fmt::Display for DocumentBackupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for DocumentBackupError {}

const INVALID: DocumentBackupError = DocumentBackupError("invalid_structure");
const LIMIT: DocumentBackupError = DocumentBackupError("limit");
const EMPTY: DocumentBackupError = DocumentBackupError("no_documents");

#[derive(Debug, PartialEq, Eq)]
pub struct PortableDocument {
    pub title: String,
    pub body: String,
}

#[derive(Debug)]
pub struct DecodedSavedDocuments {
    pub documents: Vec<PortableDocument>,
    pub omitted_origin: bool,
    pub omitted_review: bool,
    pub ignored_categories: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<'a> {
    schema: String,
    version: u32,
    created_at: u64,
    #[serde(borrow)]
    selection: Selection<'a>,
    #[serde(borrow)]
    payload: Payload<'a>,
}

#[derive(Deserialize)]
struct Selection<'a> {
    mode: String,
    #[serde(borrow)]
    categories: &'a RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload<'a> {
    app: String,
    version: u32,
    exported_at: u64,
    #[serde(default, borrow)]
    saved_documents: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedDocument<'a> {
    schema: String,
    id: String,
    revision: String,
    title: String,
    body: String,
    created_at: u64,
    updated_at: u64,
    #[serde(default, borrow)]
    origin: Option<&'a RawValue>,
    #[serde(default, borrow)]
    review_context: Option<&'a RawValue>,
}

struct Rows<'a> {
    max: usize,
    exceeded: &'a mut bool,
}

impl<'de> de::Visitor<'de> for Rows<'_> {
    type Value = Vec<&'de RawValue>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a bounded array")
    }

    fn visit_seq<A: de::SeqAccess<'de>>(self, mut input: A) -> Result<Self::Value, A::Error> {
        let mut rows = Vec::new();
        while let Some(row) = input.next_element()? {
            if rows.len() == self.max {
                *self.exceeded = true;
                return Err(de::Error::custom("too many entries"));
            }
            rows.push(row);
        }
        Ok(rows)
    }
}

fn bounded_rows(value: &RawValue, max: usize) -> Result<Vec<&RawValue>, DocumentBackupError> {
    let mut exceeded = false;
    serde_json::Deserializer::from_str(value.get())
        .deserialize_seq(Rows {
            max,
            exceeded: &mut exceeded,
        })
        .map_err(|_| if exceeded { LIMIT } else { INVALID })
}

fn identity(value: &str) -> bool {
    !value.trim().is_empty() && value.encode_utf16().count() <= 512
}

fn legacy_text_limit(title: &str, body: &str) -> bool {
    title.encode_utf16().take(LEGACY_TITLE_UTF16 + 1).count() <= LEGACY_TITLE_UTF16
        && body.encode_utf16().take(LEGACY_BODY_UTF16 + 1).count() <= LEGACY_BODY_UTF16
}

pub fn decode_saved_documents(bytes: &[u8]) -> Result<DecodedSavedDocuments, DocumentBackupError> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(LIMIT);
    }
    let input = str::from_utf8(bytes).map_err(|_| INVALID)?;
    let envelope: Envelope = serde_json::from_str(input).map_err(|_| INVALID)?;
    let payload = envelope.payload;
    let selection = envelope.selection;
    let mut categories = HashSet::new();
    for raw in bounded_rows(selection.categories, CATEGORIES.len())? {
        // The longest supported name is shorter than 16 ASCII characters.
        if raw.get().len() > 16 * 6 + 2 {
            return Err(INVALID);
        }
        let name: String = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
        if !CATEGORIES.contains(&name.as_str()) || !categories.insert(name) {
            return Err(INVALID);
        }
    }
    if envelope.schema != ENVELOPE
        || envelope.version != 2
        || envelope.created_at > JS_MAX_INTEGER
        || payload.app != "islemind"
        || payload.version != 2
        || payload.exported_at > JS_MAX_INTEGER
        || !matches!(selection.mode.as_str(), "full" | "selective")
        || (selection.mode == "full" && categories.len() != CATEGORIES.len())
    {
        return Err(INVALID);
    }
    if !categories.contains("documents") {
        return Err(EMPTY);
    }
    let snapshot = payload.saved_documents.ok_or(EMPTY)?;
    // Reject excess rows before allocating storage for the whole array.
    let rows = bounded_rows(snapshot, MAX_DOCUMENTS)?;
    if rows.is_empty() {
        return Err(EMPTY);
    }
    let mut ids = HashSet::with_capacity(rows.len());
    let mut decoded = DecodedSavedDocuments {
        documents: Vec::with_capacity(rows.len()),
        omitted_origin: false,
        omitted_review: false,
        ignored_categories: categories.len() > 1,
    };
    for raw in rows {
        let row: SavedDocument = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
        if (row.schema != DOCUMENT_V2
            && (row.schema != DOCUMENT_V1 || row.review_context.is_some()))
            || !identity(&row.id)
            || !identity(&row.revision)
            || !ids.insert(row.id)
            || row.updated_at < row.created_at
            || row.updated_at > JS_MAX_INTEGER
            || row.title.trim().is_empty()
        {
            return Err(INVALID);
        }
        if !legacy_text_limit(&row.title, &row.body) {
            return Err(LIMIT);
        }
        decoded.omitted_origin |= row.origin.is_some();
        decoded.omitted_review |= row.review_context.is_some();
        decoded.documents.push(PortableDocument {
            title: row.title,
            body: row.body,
        });
    }
    Ok(decoded)
}

/// Always use a fresh random namespace. Importing the same exported file back
/// into the old client can conflict with that copy, not with its original.
pub fn encode_saved_document_copy(
    title: &str,
    body: &str,
    now_ms: u64,
    namespace: &str,
) -> Result<Vec<u8>, DocumentBackupError> {
    if namespace.len() != 32
        || !namespace
            .bytes()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
        || now_ms > JS_MAX_INTEGER
        || title.trim().is_empty()
    {
        return Err(INVALID);
    }
    if !legacy_text_limit(title, body) {
        return Err(LIMIT);
    }
    let document = json!({
        "schema": DOCUMENT_V2, "id": format!("rsfl-doc-{namespace}"),
        "revision": format!("rsfl-rev-{namespace}"),
        "title": title, "body": body, "createdAt": now_ms, "updatedAt": now_ms,
    });
    let bytes = serde_json::to_vec(&json!({
        "schema": ENVELOPE, "version": 2, "createdAt": now_ms,
        "selection": { "mode": "selective", "categories": ["documents"] },
        "payload": {
            "app": "islemind", "version": 2, "exportedAt": now_ms, "savedDocuments": [document],
            "settings": null, "conversations": [], "providers": [], "skills": [], "mcpServers": [],
            "context": { "memories": [], "documents": [], "chunks": [] },
        },
    }))
    .map_err(|_| INVALID)?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err(LIMIT);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NS: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn preserves_text_but_discards_old_review_and_origin() -> Result<(), Box<dyn std::error::Error>>
    {
        let title = "  Isle 🌊";
        let body = "\n\n    keep space\r\n\tkeep tabs\n";
        let bytes = encode_saved_document_copy(title, body, 1, NS)?;
        let mut backup: serde_json::Value = serde_json::from_slice(&bytes)?;
        let rows = backup["payload"]["savedDocuments"].as_array_mut().unwrap();
        let mut v1 = rows[0].clone();
        v1["schema"] = json!(DOCUMENT_V1);
        v1["id"] = json!("previous");
        rows[0]["origin"] = json!({"originalText": "old answer"});
        rows[0]["reviewContext"] = json!({"sources": [{"text": "private review"}]});
        rows.push(v1);
        backup["selection"] = json!({"mode": "full", "categories": CATEGORIES});
        let decoded = decode_saved_documents(&serde_json::to_vec(&backup)?)?;
        assert!(decoded.omitted_origin && decoded.omitted_review && decoded.ignored_categories);
        assert_eq!(decoded.documents.len(), 2);
        for doc in decoded.documents {
            assert_eq!(doc.title, title);
            assert_eq!(doc.body, body);
        }
        assert!(!decode_saved_documents(&bytes)?.omitted_origin);
        Ok(())
    }

    #[test]
    fn rejects_duplicate_source_id_and_rejects_inactive_category()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut backup: serde_json::Value =
            serde_json::from_slice(&encode_saved_document_copy("Title", "body", 1, NS)?)?;
        let doc = backup["payload"]["savedDocuments"][0].clone();
        backup["payload"]["savedDocuments"] = json!([doc, doc]);
        assert_eq!(
            decode_saved_documents(&serde_json::to_vec(&backup)?).unwrap_err(),
            INVALID
        );
        backup["selection"]["categories"] = json!(["conversations"]);
        assert_eq!(
            decode_saved_documents(&serde_json::to_vec(&backup)?).unwrap_err(),
            EMPTY
        );
        Ok(())
    }

    #[test]
    fn rejects_limits_and_invalid_utf8_in_ignored_fields() -> Result<(), Box<dyn std::error::Error>>
    {
        assert_eq!(
            encode_saved_document_copy(&"🌊".repeat(121), "body", 1, NS).unwrap_err(),
            LIMIT
        );
        let mut backup: serde_json::Value =
            serde_json::from_slice(&encode_saved_document_copy("Title", "body", 1, NS)?)?;
        let doc = backup["payload"]["savedDocuments"][0].clone();
        backup["payload"]["savedDocuments"] = json!(vec![doc; MAX_DOCUMENTS + 1]);
        assert_eq!(
            decode_saved_documents(&serde_json::to_vec(&backup)?).unwrap_err(),
            LIMIT
        );
        backup["selection"]["categories"] = json!(vec!["documents"; CATEGORIES.len() + 1]);
        assert_eq!(
            decode_saved_documents(&serde_json::to_vec(&backup)?).unwrap_err(),
            LIMIT
        );
        backup["payload"]["ignored"] = json!("utf8_fixture");
        let mut bytes = serde_json::to_vec(&backup)?;
        let pos = bytes
            .windows(12)
            .position(|w| w == b"utf8_fixture")
            .unwrap();
        bytes[pos] = 255;
        assert_eq!(decode_saved_documents(&bytes).unwrap_err(), INVALID);
        Ok(())
    }
}
