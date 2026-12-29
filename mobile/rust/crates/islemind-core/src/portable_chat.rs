//! Read-only conversation projections. No provider, account, URI resolver, filesystem
//! or task executor is reachable through this codec. Never feed imported history
//! into a model without independent product-level authorization.
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;

mod audit;
mod decode;
mod encode;
#[cfg(test)]
mod tests;

pub use decode::decode;
pub use encode::encode_copies;

pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_CHATS: usize = 500;
pub const MAX_MESSAGES: usize = 25_000;
pub const MAX_CITATIONS_PER_MESSAGE: usize = 64;
const MAX_CITATIONS: usize = 32_768;
const MAX_TEXT: usize = 512 * 1024;
const JS_SAFE: u64 = 9_007_199_254_740_991;
const SCHEMA: &str = "islemind.portable-backup.v2";
const ROUTE_FIELD: &str = "rsflRoutingSnapshotV1";
const ROUTE_GROUP_FIELD: &str = "rsflRoutingSnapshotV2";
const CATEGORIES: &[&str] = &[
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
type Obj<'a> = BTreeMap<String, &'a RawValue>;
type Warn = BTreeSet<&'static str>;
type Res<T> = Result<T, PortableError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortableError(&'static str);
impl PortableError {
    pub fn code(&self) -> &'static str {
        self.0
    }
}
impl fmt::Display for PortableError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for PortableError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortablePreview {
    pub chats: Vec<PortableChat>,
    pub ignored_categories: Vec<String>,
    /// Stable localization keys, never untrusted field names, data or secret values.
    pub warnings: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortableChat {
    pub id: String,
    pub title: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub messages: Vec<PortableMessage>,
    pub routing_snapshot: Option<PortableRoute>,
}

/// Identity hints only. There are no addresses, credentials or grants in this shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PortableRoute {
    pub name: String,
    pub primary: PortableRouteTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub standby: Option<PortableRouteTarget>,
    /// Ordered fingerprints. Every member uses the primary's exact model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_alternates: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PortableRouteTarget {
    pub connection_fingerprint: String,
    pub model_id: String,
}

impl PortableRoute {
    fn validate(&self) -> Res<()> {
        let valid_fingerprint = |s: &str| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        let valid_target = |target: &PortableRouteTarget| {
            valid_fingerprint(&target.connection_fingerprint)
                && crate::model_id::is_workbuddy(&target.model_id)
        };
        if self.name.is_empty()
            || self.name.trim() != self.name
            || self.name.chars().count() > 60
            || self.name.chars().any(char::is_control)
            || !valid_target(&self.primary)
            || self
                .standby
                .as_ref()
                .is_some_and(|s| s == &self.primary || !valid_target(s))
            || self.group_alternates.as_ref().is_some_and(|members| {
                let mut seen = HashSet::from([self.primary.connection_fingerprint.as_str()]);
                self.standby.is_some()
                    || !(1..=4).contains(&members.len())
                    || members
                        .iter()
                        .any(|s| !valid_fingerprint(s) || !seen.insert(s))
            })
        {
            return Err(PortableError("route_snapshot"));
        }
        Ok(())
    }
}
impl PortableChat {
    /// Consumers using paired turn rows must not discard unpaired or branched history.
    pub fn has_simple_pairs(&self) -> bool {
        self.messages
            .chunks(2)
            .all(|p| p.len() == 2 && p[0].role == "user" && p[1].role == "assistant")
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortableMessage {
    pub id: String,
    pub role: String,
    pub status: String,
    pub timestamp: u64,
    pub content: String,
    pub response_text: Option<String>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub citations: Vec<PortableCitation>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortableCitation {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub excerpt: Option<String>,
}

fn valid_id(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control)
}
fn valid_status(s: &str) -> bool {
    matches!(s, "sending" | "streaming" | "done" | "error" | "cancelled")
}
fn string(raw: &RawValue, max: usize) -> Res<String> {
    // Escapes may expand up to six source bytes per decoded ASCII byte.
    if raw.get().len() > max.saturating_mul(6) + 2 {
        return Err(PortableError("limit"));
    }
    let s: String = serde_json::from_str(raw.get()).map_err(|_| PortableError("shape"))?;
    if s.len() > max {
        return Err(PortableError("limit"));
    }
    Ok(s)
}
fn obj(raw: &RawValue) -> Res<Obj<'_>> {
    serde_json::from_str(raw.get()).map_err(|_| PortableError("shape"))
}
fn arr(raw: &RawValue) -> Res<Vec<&RawValue>> {
    serde_json::from_str(raw.get()).map_err(|_| PortableError("shape"))
}
fn req<'a>(o: &Obj<'a>, k: &str) -> Res<&'a RawValue> {
    o.get(k).copied().ok_or(PortableError("shape"))
}
fn id(o: &Obj<'_>, k: &str) -> Res<String> {
    let s = string(req(o, k)?, 512)?;
    if valid_id(&s) {
        Ok(s)
    } else {
        Err(PortableError("reference"))
    }
}
fn u53(raw: &RawValue) -> Res<u64> {
    serde_json::from_str::<u64>(raw.get())
        .ok()
        .filter(|n| *n <= JS_SAFE)
        .ok_or(PortableError("number"))
}
fn opt_string(o: &Obj<'_>, k: &str, max: usize) -> Res<Option<String>> {
    o.get(k)
        .filter(|v| v.get() != "null")
        .map(|v| string(v, max))
        .transpose()
}
fn unchecked_ref_key(k: &str) -> bool {
    let k = k.to_ascii_lowercase();
    [
        "messageid",
        "messageids",
        "conversationid",
        "conversationids",
        "replyid",
        "replyids",
    ]
    .iter()
    .any(|s| k.ends_with(s))
}
fn unknown_id_field(key: &str) -> bool {
    key.ends_with("Id")
        || key.ends_with("Ids")
        || key.ends_with("ID")
        || key.ends_with("IDs")
        || key.ends_with("_id")
        || key.ends_with("_ids")
}
fn extra(o: &Obj<'_>, allow: &[&str], warning: &'static str, w: &mut Warn) -> Res<()> {
    for k in o.keys().filter(|k| !allow.contains(&k.as_str())) {
        if unchecked_ref_key(k) {
            return Err(PortableError("unsupported_reference"));
        }
        w.insert(warning);
    }
    Ok(())
}
