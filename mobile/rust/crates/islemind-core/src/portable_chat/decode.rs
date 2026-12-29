use super::*;

pub fn decode(bytes: &[u8]) -> Res<PortablePreview> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(PortableError("limit"));
    }
    audit::check(bytes)?;
    let doc: &RawValue = serde_json::from_slice(bytes).map_err(|_| PortableError("json"))?;
    let top = obj(doc)?;
    let mut w = Warn::new();
    let mut skipped = BTreeSet::new();
    let (payload, selection) = if let Some(raw_schema) = top.get("schema") {
        if string(raw_schema, 128)? != SCHEMA || u53(req(&top, "version")?)? != 2 {
            return Err(PortableError("version"));
        }
        let _ = u53(req(&top, "createdAt")?)?;
        extra(
            &top,
            &["schema", "version", "createdAt", "selection", "payload"],
            "envelope_metadata_omitted",
            &mut w,
        )?;
        let sel = obj(req(&top, "selection")?)?;
        let mode = string(req(&sel, "mode")?, 16)?;
        let mut categories = BTreeSet::new();
        for raw in arr(req(&sel, "categories")?)? {
            let name = string(raw, 32)?;
            if !CATEGORIES.contains(&name.as_str()) || !categories.insert(name) {
                return Err(PortableError("selection"));
            }
        }
        if mode != "selective" && mode != "full"
            || (mode == "full" && categories.len() != CATEGORIES.len())
            || sel.len() != 2
        {
            return Err(PortableError("selection"));
        }
        skipped.extend(
            categories
                .iter()
                .filter(|s| s.as_str() != "conversations")
                .cloned(),
        );
        (obj(req(&top, "payload")?)?, Some((mode, categories)))
    } else {
        (top, None)
    };
    if string(req(&payload, "app")?, 32)? != "islemind"
        || !matches!(u53(req(&payload, "version")?)?, 1 | 2)
    {
        return Err(PortableError("version"));
    }
    if !req(&payload, "providers")?.get().starts_with('[') {
        return Err(PortableError("shape"));
    }
    let rows = arr(req(&payload, "conversations")?)?;
    let stamp = payload.get("exportedAt").map(|r| u53(r)).transpose()?;
    const FIELDS: &[(&str, &str)] = &[
        ("providers", "providers"),
        ("settings", "settings"),
        ("agentDefinitions", "settings"),
        ("languagePreferenceSource", "settings"),
        ("skills", "skills"),
        ("mcpServers", "mcp"),
        ("context", "knowledge"),
        ("mem0", "knowledge"),
        ("tavernSnapshots", "workspaces"),
        ("tavernSnapshotAudits", "workspaces"),
        ("tavernActiveScopes", "workspaces"),
        ("usage", "usage"),
        ("savedDocuments", "documents"),
    ];
    for &(field, category) in FIELDS {
        let Some(value) = payload.get(field) else {
            continue;
        };
        let nonempty = if field == "context" && value.get() != "null" {
            obj(value)?.values().any(|r| populated(r))
        } else {
            populated(value)
        };
        if !nonempty {
            continue;
        }
        if let Some((_, set)) = &selection {
            if !(set.contains(category) || (field == "providers" && set.contains("models"))) {
                return Err(PortableError("selection"));
            }
        } else {
            skipped.insert(category.to_string());
            if field == "providers" {
                skipped.insert("models".into());
            }
        }
    }
    if let Some((mode, set)) = &selection {
        if !set.contains("conversations") && !rows.is_empty() {
            return Err(PortableError("selection"));
        }
        if mode == "selective"
            && ((set.contains("usage")
                && !payload
                    .get("usage")
                    .is_some_and(|r| r.get().starts_with('{')))
                || (set.contains("documents")
                    && !payload
                        .get("savedDocuments")
                        .is_some_and(|r| r.get().starts_with('['))))
        {
            return Err(PortableError("selection"));
        }
    }
    for k in payload.keys() {
        if !matches!(
            k.as_str(),
            "app" | "version" | "exportedAt" | "conversations"
        ) && !FIELDS.iter().any(|(f, _)| k == f)
        {
            w.insert("payload_metadata_omitted");
        }
    }
    if rows.len() > MAX_CHATS {
        return Err(PortableError("limit"));
    }
    let mut ids = HashSet::new();
    let mut count = 0usize;
    let mut citation_count = 0usize;
    let mut chats = Vec::new();
    for row in rows {
        let c = obj(row)?;
        let cid = id(&c, "id")?;
        if !ids.insert(cid.clone()) {
            return Err(PortableError("duplicate_id"));
        }
        let title = string(req(&c, "title")?, 4096)?;
        let items = arr(req(&c, "messages")?)?;
        count += items.len();
        if count > MAX_MESSAGES {
            return Err(PortableError("limit"));
        }
        let mut messages = Vec::new();
        let mut answer_parents = Vec::new();
        for (index, r) in items.into_iter().enumerate() {
            let (msg, answer_parent) = message(r, &mut w)?;
            citation_count += msg.citations.len();
            if citation_count > MAX_CITATIONS {
                return Err(PortableError("limit"));
            }
            if !ids.insert(msg.id.clone()) {
                return Err(PortableError("duplicate_id"));
            }
            if let Some(parent) = answer_parent {
                answer_parents.push((index, parent));
            }
            messages.push(msg);
        }
        let created = c.get("createdAt").map(|r| u53(r)).transpose()?;
        let updated = c.get("updatedAt").map(|r| u53(r)).transpose()?;
        if created.is_none() || updated.is_none() {
            w.insert("chat_timestamps_inferred");
        }
        let created_at = created
            .or_else(|| messages.first().map(|m| m.timestamp))
            .or(stamp)
            .unwrap_or(0);
        let updated_at = updated
            .or_else(|| messages.last().map(|m| m.timestamp))
            .or(stamp)
            .unwrap_or(created_at);
        let answer_selections = c.get("answerVersionSelections").copied();
        if !answer_parents.is_empty() || answer_selections.is_some() {
            project_selected_answers(&mut messages, answer_parents, answer_selections, &mut w)?;
        }
        // Binding, prompt, tools, route preferences and operational settings are not copyable authority.
        for key in ["providerId", "model"] {
            let _ = opt_string(&c, key, 512)?;
        }
        if [
            "providerId",
            "model",
            "systemPrompt",
            "providerModelMode",
            "temperature",
            "maxTokens",
        ]
        .iter()
        .any(|k| c.get(*k).is_some_and(|v| populated(v)))
        {
            w.insert("chat_configuration_not_restored");
        }
        extra(
            &c,
            &[
                "id",
                "title",
                "messages",
                "createdAt",
                "updatedAt",
                "providerId",
                "model",
                "systemPrompt",
                "providerModelMode",
                "temperature",
                "maxTokens",
                ROUTE_FIELD,
                ROUTE_GROUP_FIELD,
                "routingPlan",
                "answerVersionSelections",
            ],
            "chat_metadata_omitted",
            &mut w,
        )?;
        if c.get("routingPlan").is_some_and(|v| populated(v)) {
            w.insert("legacy_route_not_restored");
        }
        let read_route = |raw: &&RawValue, group: bool| -> Res<PortableRoute> {
            if raw.get().len() > 4096 {
                return Err(PortableError("limit"));
            }
            let route: PortableRoute =
                serde_json::from_str(raw.get()).map_err(|_| PortableError("route_snapshot"))?;
            route.validate()?;
            if route.group_alternates.is_some() != group {
                return Err(PortableError("route_snapshot"));
            }
            Ok(route)
        };
        let simple = c
            .get(ROUTE_FIELD)
            .map(|raw| read_route(raw, false))
            .transpose()?;
        let group = c
            .get(ROUTE_GROUP_FIELD)
            .map(|raw| read_route(raw, true))
            .transpose()?;
        if let Some(group) = &group
            && !simple.as_ref().is_some_and(|simple| {
                simple.name == group.name
                    && simple.primary == group.primary
                    && simple.standby.is_none()
            })
        {
            return Err(PortableError("route_snapshot"));
        }
        let routing_snapshot = group.or(simple);
        if routing_snapshot.is_some() {
            w.insert("rsfl_route_inactive");
        }
        let c = PortableChat {
            id: cid,
            title,
            created_at,
            updated_at,
            messages,
            routing_snapshot,
        };
        if !c.has_simple_pairs() {
            w.insert("non_alternating_history");
        }
        chats.push(c)
    }
    Ok(PortablePreview {
        chats,
        ignored_categories: skipped.into_iter().collect(),
        warnings: w.into_iter().map(str::to_owned).collect(),
    })
}

fn populated(r: &RawValue) -> bool {
    let s = r.get();
    if s == "null" || s == "\"\"" {
        return false;
    }
    if s.starts_with(['[', '{']) {
        return s[1..s.len() - 1].bytes().any(|b| !b.is_ascii_whitespace());
    }
    true
}

fn message(raw: &RawValue, w: &mut Warn) -> Res<(PortableMessage, Option<String>)> {
    let m = obj(raw)?;
    for key in m.keys().filter(|k| unknown_id_field(k)) {
        match key.as_str() {
            "providerId" => (), // projected and validated below
            "errorProviderId" => {
                id(&m, key)?;
            }
            _ => return Err(PortableError("unsupported_reference")),
        }
    }
    let mid = id(&m, "id")?;
    let answer_parent = m
        .contains_key("answerVersionOf")
        .then(|| id(&m, "answerVersionOf").map_err(|_| PortableError("reference")))
        .transpose()?;
    let role = string(req(&m, "role")?, 16)?;
    if !matches!(role.as_str(), "user" | "assistant") {
        return Err(PortableError("role"));
    }
    let status = match m.get("status") {
        Some(r) => string(r, 16)?,
        None => {
            w.insert("legacy_status_assumed_done");
            "done".into()
        }
    };
    if !valid_status(&status) {
        return Err(PortableError("status"));
    }
    if matches!(status.as_str(), "streaming" | "sending") {
        w.insert("unfinished_history_only");
    }
    let timestamp = u53(req(&m, "timestamp")?)?;
    let content = string(req(&m, "content")?, MAX_TEXT)?;
    let response_text = opt_string(&m, "responseText", MAX_TEXT)?;
    let provider_id = opt_string(&m, "providerId", 512)?;
    let model = opt_string(&m, "model", 512)?;
    if provider_id.iter().chain(&model).any(|v| !valid_id(v)) {
        return Err(PortableError("reference"));
    }
    if let Some(v) = m.get("usageExecution") {
        let r = obj(v)?;
        if string(req(&r, "schema")?, 96)? != "islemind.message-usage-reference.v1" {
            return Err(PortableError("version"));
        }
        let usage_id = |s: &str| {
            !s.is_empty()
                && s.trim() == s
                && s.encode_utf16().count() <= 160
                && !s.chars().any(char::is_control)
        };
        if r.len() != 3 || !usage_id(&id(&r, "responseExecutionId")?) {
            return Err(PortableError("reference"));
        }
        let mut ids = HashSet::new();
        for item in arr(req(&r, "requestIds")?)? {
            let s = string(item, 640)?;
            if !usage_id(&s) || ids.len() >= 128 || !ids.insert(s) {
                return Err(PortableError("reference"));
            }
        }
        w.insert("execution_links_omitted");
    }
    if let Some(v) = m.get("generationProtocol") {
        let r = obj(v)?;
        if string(req(&r, "schema")?, 96)? != "islemind.message-protocol.v1" {
            return Err(PortableError("version"));
        }
        if !matches!(
            id(&r, "adapterId")?.as_str(),
            "openai-chat"
                | "openai-responses"
                | "anthropic"
                | "google"
                | "openai-compatible-chat"
                | "openai-compatible-responses"
                | "openai-compatible-anthropic"
                | "xiaomi-mimo-chat"
                | "xiaomi-mimo-anthropic"
        ) {
            return Err(PortableError("reference"));
        }
        w.insert("message_metadata_omitted");
    }
    for (keys, warning) in [
        (&["attachments"][..], "attachments_not_copied"),
        (
            &["reasoning", "toolCalls", "retrievalTrace"][..],
            "traces_not_copied",
        ),
        (
            &["usage", "tokenCount", "estimatedTokens"][..],
            "usage_metadata_omitted",
        ),
        (
            &[
                "responseLifecycle",
                "startedAt",
                "completedAt",
                "durationMs",
                "errorCode",
                "errorHasPartialResponse",
                "errorProviderId",
            ][..],
            "lifecycle_metadata_omitted",
        ),
    ] {
        if keys.iter().any(|k| m.get(*k).is_some_and(|v| populated(v))) {
            w.insert(warning);
        }
    }
    let mut citations = Vec::new();
    if let Some(r) = m.get("citations") {
        let refs = arr(r)?;
        if refs.len() > MAX_CITATIONS_PER_MESSAGE {
            return Err(PortableError("limit"));
        }
        let mut used = HashSet::new();
        for raw in refs {
            let r = obj(raw)?;
            if r.keys()
                .any(|k| unknown_id_field(k) && !matches!(k.as_str(), "documentId" | "chunkId"))
            {
                return Err(PortableError("unsupported_reference"));
            }
            let id = id(&r, "id")?;
            if !used.insert(id.clone()) {
                return Err(PortableError("reference"));
            }
            let kind = string(req(&r, "type")?, 16)?;
            if !matches!(kind.as_str(), "knowledge" | "memory" | "web") {
                return Err(PortableError("reference"));
            }
            let title = string(req(&r, "title")?, 8192)?;
            let excerpt = opt_string(&r, "excerpt", MAX_TEXT)?;
            for key in ["documentId", "chunkId"] {
                if r.contains_key(key) {
                    super::id(&r, key)?;
                }
            }
            for key in ["url", "sourceUri"] {
                if let Some(v) = r.get(key)
                    && !v.get().starts_with('"')
                {
                    return Err(PortableError("reference"));
                }
            }
            if let Some(support) = r.get("providerSupport") {
                validate_support(support)?;
            }
            extra(
                &r,
                &["id", "type", "title", "excerpt"],
                "citation_metadata_omitted",
                w,
            )?;
            if r.keys()
                .any(|k| matches!(k.as_str(), "url" | "sourceUri" | "documentId" | "chunkId"))
            {
                w.insert("citation_links_not_restored");
            }
            citations.push(PortableCitation {
                id,
                kind,
                title,
                excerpt,
            });
        }
    }
    extra(
        &m,
        &[
            "id",
            "role",
            "status",
            "timestamp",
            "content",
            "responseText",
            "providerId",
            "model",
            "citations",
            "generationProtocol",
            "usageExecution",
            "answerVersionOf",
        ],
        "message_metadata_omitted",
        w,
    )?;
    Ok((
        PortableMessage {
            id: mid,
            role,
            status,
            timestamp,
            content,
            response_text,
            provider_id,
            model,
            citations,
        },
        answer_parent,
    ))
}

// Match the legacy display selection without importing the alternate answers
// or their version links. All input rows, including omitted ones, were validated.
fn project_selected_answers(
    messages: &mut Vec<PortableMessage>,
    parents: Vec<(usize, String)>,
    selections: Option<&RawValue>,
    w: &mut Warn,
) -> Res<()> {
    let invalid = PortableError("reference");
    let mut selections = selections
        .map(|raw| obj(raw).map_err(|_| invalid))
        .transpose()?
        .unwrap_or_default();
    let mut parents = parents.into_iter().peekable();
    let mut keep = vec![true; messages.len()];
    let mut start = 0;
    while start < messages.len() {
        if parents.peek().is_some_and(|(index, _)| *index == start) {
            return Err(invalid);
        }
        let root = &messages[start];
        let mut end = start + 1;
        if root.role == "assistant" {
            while let Some((index, parent)) = parents.peek() {
                if *index != end {
                    break;
                }
                if parent != &root.id || messages[end].role != "assistant" {
                    return Err(invalid);
                }
                parents.next();
                end += 1;
            }
            let selected = if let Some(raw) = selections.remove(&root.id) {
                let wanted = string(raw, 512).map_err(|_| invalid)?;
                (start..end)
                    .find(|&i| messages[i].id == wanted && messages[i].status == "done")
                    .ok_or(invalid)?
            } else {
                (start..end)
                    .rfind(|&i| messages[i].status == "done")
                    .unwrap_or(end - 1)
            };
            if end > start + 1 {
                keep[start..end].fill(false);
                keep[selected] = true;
                w.insert("answer_versions_omitted");
            }
        }
        start = end;
    }
    if !selections.is_empty() {
        return Err(invalid);
    }
    let mut index = 0;
    messages.retain(|_| {
        let include = keep[index];
        index += 1;
        include
    });
    Ok(())
}

// These are provider-local byte ranges, not references into the displayed answer.
// Check the legacy contract before dropping them; never present discarded metadata as verified evidence.
fn validate_support(raw: &RawValue) -> Res<()> {
    let s = obj(raw)?;
    if string(req(&s, "schema")?, 96)? != "islemind.provider-citation-support.v1" {
        return Err(PortableError("version"));
    }
    let hash = string(req(&s, "answerSha256")?, 64)?;
    let rows = arr(req(&s, "passages")?)?;
    if string(req(&s, "provider")?, 16)? != "google"
        || hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        || !(1..=16).contains(&rows.len())
    {
        return Err(PortableError("reference"));
    }
    let mut total = 0;
    for row in rows {
        let p = obj(row)?;
        let idx = |field| -> Res<u64> {
            let n = u53(req(&p, field)?)?;
            (n <= i32::MAX as u64)
                .then_some(n)
                .ok_or(PortableError("reference"))
        };
        let _ = idx("partIndex")?;
        let (start, end) = (idx("startByte")?, idx("endByte")?);
        let text = string(req(&p, "text")?, 4 * 2_048)?;
        let chars = text.encode_utf16().count();
        total += chars;
        if text.trim().is_empty()
            || chars > 2_048
            || total > 8_192
            || end.checked_sub(start) != Some(text.len() as u64)
        {
            return Err(PortableError("reference"));
        }
    }
    Ok(())
}
