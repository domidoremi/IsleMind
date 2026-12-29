use super::*;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{self, Write},
};

/// `copy_namespace` must be fresh for **each** export, e.g. lower(hex(randomblob(16))).
/// Input ids are never suitable as the namespace. No claim is made about a destination
/// file the caller has not inspected. Even with a fresh namespace reject known collisions.
pub fn encode_copies(
    chats: &[PortableChat],
    exported_at: u64,
    copy_namespace: &str,
) -> Res<Vec<u8>> {
    if copy_namespace.len() != 32
        || !copy_namespace
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortableError("copy_namespace"));
    }
    if exported_at > JS_SAFE {
        return Err(PortableError("number"));
    }
    if chats.len() > MAX_CHATS {
        return Err(PortableError("limit"));
    }
    let mut owner = HashSet::new();
    let mut reserved = HashSet::new();
    let mut cost = 0usize;
    let mut count = 0usize;
    let mut refs_total = 0usize;
    for c in chats {
        if !valid_id(&c.id) || !owner.insert(c.id.as_str()) {
            return Err(PortableError("duplicate_id"));
        }
        reserved.insert(c.id.as_str());
        if c.created_at > JS_SAFE || c.updated_at > JS_SAFE {
            return Err(PortableError("number"));
        }
        charge(&mut cost, &c.title, 4096)?;
        if let Some(route) = &c.routing_snapshot {
            route.validate()?;
            let encoded =
                serde_json::to_string(route).map_err(|_| PortableError("route_snapshot"))?;
            charge(&mut cost, &encoded, 4096)?;
            if route.group_alternates.is_some() {
                charge(&mut cost, &encoded, 4096)?;
            }
        }
        count = count
            .checked_add(c.messages.len())
            .ok_or(PortableError("limit"))?;
        if count > MAX_MESSAGES {
            return Err(PortableError("limit"));
        }
        for m in &c.messages {
            if !valid_id(&m.id) || !owner.insert(m.id.as_str()) {
                return Err(PortableError("duplicate_id"));
            }
            reserved.insert(m.id.as_str());
            if !matches!(m.role.as_str(), "assistant" | "user") {
                return Err(PortableError("role"));
            }
            if !valid_status(&m.status) {
                return Err(PortableError("status"));
            }
            if m.timestamp > JS_SAFE {
                return Err(PortableError("number"));
            }
            for s in m.provider_id.iter().chain(m.model.iter()) {
                if !valid_id(s) {
                    return Err(PortableError("reference"));
                }
                charge(&mut cost, s, 512)?;
            }
            charge(&mut cost, &m.content, MAX_TEXT)?;
            if let Some(s) = &m.response_text {
                charge(&mut cost, s, MAX_TEXT)?;
            }
            if m.citations.len() > MAX_CITATIONS_PER_MESSAGE {
                return Err(PortableError("limit"));
            }
            refs_total += m.citations.len();
            if refs_total > MAX_CITATIONS {
                return Err(PortableError("limit"));
            }
            let mut within = HashSet::new();
            for r in &m.citations {
                if !valid_id(&r.id)
                    || !within.insert(&r.id)
                    || !matches!(r.kind.as_str(), "web" | "knowledge" | "memory")
                {
                    return Err(PortableError("reference"));
                }
                reserved.insert(r.id.as_str());
                charge(&mut cost, &r.title, 8192)?;
                if let Some(s) = &r.excerpt {
                    charge(&mut cost, s, MAX_TEXT)?;
                }
            }
        }
    }
    let new_id = |tag: char, n: usize| -> Res<String> {
        let id = format!("rsfl-copy-{copy_namespace}-{tag}{n}");
        if reserved.contains(id.as_str()) {
            Err(PortableError("copy_collision"))
        } else {
            Ok(id)
        }
    };
    let mut conversations = Vec::with_capacity(chats.len());
    let mut msg_index = 0;
    let mut excerpt_ids = HashMap::new();
    for (n, c) in chats.iter().enumerate() {
        let mut messages = Vec::with_capacity(c.messages.len());
        for m in &c.messages {
            let mut row = json!({"id":new_id('m',msg_index)?,"role":m.role,"timestamp":m.timestamp,"status":m.status,"content":m.content});
            msg_index += 1;
            for (field, value) in [
                ("responseText", &m.response_text),
                ("providerId", &m.provider_id),
                ("model", &m.model),
            ] {
                if let Some(s) = value {
                    row[field] = Value::String(s.clone());
                }
            }
            if !m.citations.is_empty() {
                let mut refs = Vec::with_capacity(m.citations.len());
                for r in &m.citations {
                    let key = (r.kind.as_str(), r.id.as_str());
                    let index = excerpt_ids.len();
                    let rid = *excerpt_ids.entry(key).or_insert(index);
                    let mut v = json!({"id":new_id('s',rid)?,"type":r.kind,"title":r.title});
                    if let Some(s) = &r.excerpt {
                        v["excerpt"] = Value::String(s.clone());
                    }
                    refs.push(v);
                }
                row["citations"] = Value::Array(refs);
            }
            messages.push(row);
        }
        let mut row = json!({"id":new_id('c',n)?,"title":c.title,"createdAt":c.created_at,"updatedAt":c.updated_at,
            "providerId":null,"model":null,"systemPrompt":"","temperature":1,"maxTokens":4096,"messages":messages});
        if let Some(route) = &c.routing_snapshot {
            let mut hint =
                serde_json::to_value(route).map_err(|_| PortableError("route_snapshot"))?;
            if route.group_alternates.is_some() {
                row[ROUTE_GROUP_FIELD] = hint.clone();
                // Earlier Rust clients can still review the primary, with no standby authority.
                hint.as_object_mut()
                    .ok_or(PortableError("route_snapshot"))?
                    .remove("groupAlternates");
            }
            row[ROUTE_FIELD] = hint;
        }
        conversations.push(row);
    }
    let doc = json!({"schema":SCHEMA,"version":2,"createdAt":exported_at,
      "selection":{"mode":"selective","categories":["conversations"]},
      "payload":{"app":"islemind","version":2,"exportedAt":exported_at,"settings":null,"providers":[],"skills":[],"mcpServers":[],
        "context":{"memories":[],"documents":[],"chunks":[]},"conversations":conversations}});
    let mut output = Bounded(Vec::new());
    serde_json::to_writer(&mut output, &doc).map_err(|_| PortableError("limit"))?;
    Ok(output.0)
}

fn charge(cost: &mut usize, s: &str, limit: usize) -> Res<()> {
    if s.len() > limit || s.len() > MAX_FILE_BYTES - *cost {
        return Err(PortableError("limit"));
    }
    *cost += s.len();
    Ok(())
}
struct Bounded(Vec<u8>);
impl Write for Bounded {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_FILE_BYTES - self.0.len() {
            return Err(io::Error::other("limit"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
