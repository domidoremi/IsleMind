use super::*;
use serde_json::{Value, json};
const NONCE: &str = "abcdef0123456789abcdef0123456789";
fn base() -> Value {
    json!({"app":"islemind","version":2,"exportedAt":30,"providers":[],"conversations":[{
    "id":"old-chat","title":"旧版对话","createdAt":1,"updatedAt":25,
    "providerId":"old-provider","model":"old-model","systemPrompt":"not copied","temperature":0,"maxTokens":4096,
    "messages":[{"id":"q1","role":"user","timestamp":2,"content":"原来问题","status":"done"},
    {"id":"a1","role":"assistant","timestamp":25,"content":"历史正文","responseText":"独立的回复正文","status":"cancelled","providerId":"turn-p","model":"turn-m",
    "citations":[{"id":"source-1","type":"knowledge","title":"来源","excerpt":"岛🌊","documentId":"external-doc","sourceUri":"local:do-not-open"}]}]}]})
}
fn run(v: &Value) -> Res<PortablePreview> {
    decode(&serde_json::to_vec(v).unwrap())
}
fn envelope(payload: Value, categories: Value) -> Value {
    json!({"schema":SCHEMA,"version":2,"createdAt":50,"selection":{"mode":"selective","categories":categories},"payload":payload})
}

#[test]
fn portable_route_preserves_the_longest_concrete_model_but_never_a_grant() {
    let mut p = base();
    p["conversations"][0]["routingPlan"] = json!({"schema":"islemind.model-routing-plan.v1"});
    let old = run(&p).unwrap();
    assert!(old.chats[0].routing_snapshot.is_none());
    assert!(
        old.warnings
            .iter()
            .any(|w| w == "legacy_route_not_restored")
    );
    let longest = format!("workbuddy-ai/{}", "a".repeat(180));
    let mut route = json!({"name":"清晰的首选", "primary":{
        "connectionFingerprint":"a".repeat(64), "modelId":longest
    }});
    p["conversations"][0][ROUTE_FIELD] = route.clone();
    let ready = run(&p).unwrap();
    assert!(ready.warnings.iter().any(|w| w == "rsfl_route_inactive"));
    let copy = encode_copies(&ready.chats, 35, NONCE).unwrap();
    assert_eq!(
        decode(&copy).unwrap().chats[0].routing_snapshot,
        ready.chats[0].routing_snapshot
    );

    route["primary"]["modelId"] = json!("workbuddy/auto");
    p["conversations"][0][ROUTE_FIELD] = route;
    assert_eq!(run(&p).unwrap_err().code(), "route_snapshot");
    p["conversations"][0][ROUTE_FIELD]["primary"]["modelId"] = json!("workbuddy/local");
    p["conversations"][0][ROUTE_FIELD]["allowCrossConnection"] = json!(true);
    assert_eq!(run(&p).unwrap_err().code(), "route_snapshot");
}

#[test]
fn ordered_route_groups_keep_an_inert_old_client_hint_and_reject_conflicting_shapes() {
    let mut p = base();
    let primary = json!({"connectionFingerprint": "c".repeat(64), "modelId": "workbuddy-ai/exact"});
    let simple = json!({"name":"固定顺序", "primary":primary});
    let mut group = simple.clone();
    group["groupAlternates"] = json!(["b".repeat(64), "a".repeat(64)]);
    p["conversations"][0][ROUTE_FIELD] = simple.clone();
    p["conversations"][0][ROUTE_GROUP_FIELD] = group.clone();

    let current = run(&p).unwrap();
    assert!(current.warnings.iter().any(|w| w == "rsfl_route_inactive"));
    let copy = encode_copies(&current.chats, 35, NONCE).unwrap();
    let wire: Value = serde_json::from_slice(&copy).unwrap();
    assert_eq!(wire["payload"]["conversations"][0][ROUTE_FIELD], simple);
    assert_eq!(
        wire["payload"]["conversations"][0][ROUTE_GROUP_FIELD],
        group
    );
    assert_eq!(
        decode(&copy).unwrap().chats[0].routing_snapshot,
        current.chats[0].routing_snapshot
    );

    for alternates in [
        json!([]),
        json!(["c".repeat(64)]),
        json!(vec!["b".repeat(64); 2]),
        json!(["A".repeat(64)]),
        json!(["https://untrusted.invalid/v1"]),
        json!([
            "a".repeat(64),
            "b".repeat(64),
            "d".repeat(64),
            "e".repeat(64),
            "f".repeat(64)
        ]),
    ] {
        let mut invalid = p.clone();
        invalid["conversations"][0][ROUTE_GROUP_FIELD]["groupAlternates"] = alternates;
        assert_eq!(run(&invalid).unwrap_err().code(), "route_snapshot");
    }
    for (key, value) in [
        ("name", json!("不同路由")),
        ("allowCrossConnection", json!(true)),
    ] {
        let mut invalid = p.clone();
        invalid["conversations"][0][ROUTE_GROUP_FIELD][key] = value;
        assert_eq!(run(&invalid).unwrap_err().code(), "route_snapshot");
    }
    p["conversations"][0]
        .as_object_mut()
        .unwrap()
        .remove(ROUTE_FIELD);
    assert_eq!(run(&p).unwrap_err().code(), "route_snapshot");
}

#[test]
fn reads_both_bare_versions_and_real_selection_without_pairing_messages() {
    for v in [1, 2] {
        let mut p = base();
        p["version"] = json!(v);
        p["conversations"][0]["messages"][1]["role"] = json!("user");
        p["providers"] = json!([{"apiKey":"synthetic-do-not-retain","models":["a"]}]);
        p["conversations"][0]["messages"][1]["attachments"] = json!([{"uri":"file:never-open"}]);
        let bare = run(&p).unwrap();
        let b = run(&envelope(
            p,
            json!(["conversations", "providers", "models"]),
        ))
        .unwrap();
        assert_eq!(b.chats, bare.chats);
        assert_eq!(b.ignored_categories, ["models", "providers"]);
        let c = &b.chats[0];
        assert_eq!((c.created_at, c.updated_at), (1, 25));
        assert!(!c.has_simple_pairs());
        assert_eq!(
            c.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["q1", "a1"]
        );
        let m = &c.messages[1];
        assert_eq!(
            (
                m.timestamp,
                m.status.as_str(),
                m.content.as_str(),
                m.response_text.as_deref()
            ),
            (25, "cancelled", "历史正文", Some("独立的回复正文"))
        );
        assert_eq!(m.citations[0].id, "source-1");
        assert_eq!(m.citations[0].excerpt.as_deref(), Some("岛🌊"));
        for reason in [
            "non_alternating_history",
            "attachments_not_copied",
            "citation_links_not_restored",
        ] {
            assert!(b.warnings.iter().any(|w| w == reason));
        }
        let view = serde_json::to_string(&b).unwrap();
        for unwanted in [
            "synthetic-do-not-retain",
            "file:never-open",
            "local:do-not-open",
            "not copied",
        ] {
            assert!(!view.contains(unwanted));
        }
    }
}

#[test]
fn fail_closed_versions_selection_and_forged_authority_without_echoing_input() {
    let mut p = base();
    p["version"] = json!(3);
    assert_eq!(run(&p).unwrap_err().code(), "version");
    let mut e = envelope(base(), json!(["conversations"]));
    e["schema"] = json!("islemind.portable-backup.v77");
    assert_eq!(run(&e).unwrap_err().code(), "version");
    for selected in [
        json!(["conversations", "conversations"]),
        json!(["mystery"]),
        json!(["settings"]),
    ] {
        assert_eq!(
            run(&envelope(base(), selected)).unwrap_err().code(),
            "selection"
        );
    }
    let mut p = base();
    p["providers"] = json!([{"apiKey":"secret"}]);
    assert_eq!(
        run(&envelope(p, json!(["conversations"])))
            .unwrap_err()
            .code(),
        "selection"
    );
    for loc in ["/conversations/0", "/conversations/0/messages/1"] {
        let mut p = base();
        p.pointer_mut(loc).unwrap()["state"] = json!({"grants":["write"]});
        assert_eq!(run(&p).unwrap_err().code(), "execution_authority");
    }
    let mut p = base();
    p["agentDefinitions"] = json!([{"id":"a","continuationToken":"fake-sensitive-value"}]);
    assert_eq!(run(&p).unwrap_err().to_string(), "execution_authority");
    assert_eq!(
        decode(br#"{"app":"islemind","\u0061pp":"no"}"#)
            .unwrap_err()
            .code(),
        "duplicate_key"
    );
}

#[test]
fn rejects_ambiguous_or_unsupported_structural_references() {
    let mut p = base();
    p["conversations"][0]["messages"][1]["id"] = json!("q1");
    assert_eq!(run(&p).unwrap_err().code(), "duplicate_id");
    let mut p = base();
    p["conversations"][0]["messages"][1]["citations"][0]["chunkId"] = json!(false);
    assert!(run(&p).is_err());
    let mut p = base();
    p["conversations"][0]["messages"][1]["parentMessageId"] = json!("dangling");
    assert_eq!(run(&p).unwrap_err().code(), "unsupported_reference");
    let mut p = base();
    p["conversations"][0]["messages"][1]["usageExecution"] = json!({"schema":"islemind.message-usage-reference.v1","responseExecutionId":"u","requestIds":["r","r"]});
    assert_eq!(run(&p).unwrap_err().code(), "reference");
}

#[test]
fn validates_even_omitted_provider_ranges_and_references() {
    let mut p = base();
    let at = "/conversations/0/messages/1/citations/0";
    p.pointer_mut(at).unwrap()["providerSupport"] = json!({
        "schema":"islemind.provider-citation-support.v1","provider":"google","answerSha256":"a".repeat(64),
        "passages":[{"text":"🌊","partIndex":0,"startByte":3,"endByte":7}]
    });
    let preview = run(&p).unwrap();
    assert_eq!(
        preview.chats[0].messages[1].citations[0].excerpt.as_deref(),
        Some("岛🌊")
    );
    assert!(
        !serde_json::to_string(&preview)
            .unwrap()
            .contains("answerSha256")
    );
    p.pointer_mut(at).unwrap()["providerSupport"]["passages"][0]["endByte"] = json!(5);
    assert_eq!(run(&p).unwrap_err().code(), "reference");
    p.pointer_mut(at).unwrap()["relatedSourceIds"] = json!(["missing"]);
    assert_eq!(run(&p).unwrap_err().code(), "unsupported_reference");
    let mut p = base();
    p["savedDocuments"] = Value::Null;
    assert_eq!(
        run(&envelope(p, json!(["documents", "conversations"])))
            .unwrap_err()
            .code(),
        "selection"
    );
}

#[test]
fn imports_the_selected_legacy_answer_and_its_own_citations() {
    let mut p = base();
    let chat = &mut p["conversations"][0];
    chat["answerVersionSelections"] = json!({"a1": "a1"});
    chat["messages"][1]["status"] = json!("done");
    chat["messages"].as_array_mut().unwrap().extend([
        json!({"id":"a1-new","role":"assistant","timestamp":26,"content":"Newer answer", "status":"done",
            "answerVersionOf":"a1","citations":[{"id":"new-cite","type":"knowledge","title":"Other source","excerpt":"Other evidence"}]}),
        json!({"id":"q2","role":"user","timestamp":27,"content":"Second question","status":"done"}),
        json!({"id":"a2","role":"assistant","timestamp":28,"content":"First try","status":"done"}),
        json!({"id":"a2-new","role":"assistant","timestamp":29,"content":"Latest completed","answerVersionOf":"a2"}),
        json!({"id":"a2-stop","role":"assistant","timestamp":30,"content":"Stopped","status":"cancelled","answerVersionOf":"a2"}),
        json!({"id":"q3","role":"user","timestamp":31,"content":"Third question","status":"done"}),
        json!({"id":"a3","role":"assistant","timestamp":32,"content":"Failed","status":"error"}),
        json!({"id":"a3-stop","role":"assistant","timestamp":33,"content":"Stopped again","status":"cancelled","answerVersionOf":"a3"}),
        json!({"id":"a4","role":"assistant","timestamp":34,"content":"Unrelated answer","status":"done"}),
    ]);

    let preview = run(&p).unwrap();
    let copied = &preview.chats[0].messages;
    assert_eq!(
        copied.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["q1", "a1", "q2", "a2-new", "q3", "a3-stop", "a4"]
    );
    assert_eq!(copied[1].content, "历史正文");
    assert_eq!(copied[1].citations.len(), 1);
    assert_eq!(copied[1].citations[0].id, "source-1");
    assert!(
        preview
            .warnings
            .iter()
            .any(|w| w == "answer_versions_omitted")
    );
}

#[test]
fn rejects_legacy_answer_version_references_across_turns_or_to_unfinished_answers() {
    let mut p = base();
    p["conversations"][0]["answerVersionSelections"] = json!({"a1":"a1"});
    assert_eq!(run(&p).unwrap_err().code(), "reference");

    let chat = &mut p["conversations"][0];
    chat.as_object_mut()
        .unwrap()
        .remove("answerVersionSelections");
    chat["messages"].as_array_mut().unwrap().extend([
        json!({"id":"q2","role":"user","timestamp":26,"content":"Second question","status":"done"}),
        json!({"id":"a2","role":"assistant","timestamp":27,"content":"Other answer","status":"done","answerVersionOf":"a1"}),
    ]);
    assert_eq!(run(&p).unwrap_err().code(), "reference");
}

#[test]
fn independently_extended_histories_survive_old_merge_by_id_as_separate_copies() {
    let mut original = base();
    let mut local = run(&original).unwrap().chats;
    original["conversations"][0]["messages"].as_array_mut().unwrap().push(json!({"id":"rn-only","role":"user","content":"旧端续写","timestamp":31,"status":"done"}));
    let mut more = local[0].messages[0].clone();
    more.id = "rs-only".into();
    more.content = "新端续写".into();
    more.timestamp = 32;
    local[0].messages.push(more);
    let copy = encode_copies(&local, 35, NONCE).unwrap();
    let wire: Value = serde_json::from_slice(&copy).unwrap();
    assert_eq!(
        wire["selection"],
        json!({"mode":"selective","categories":["conversations"]})
    );
    let v = &wire["payload"];
    assert_eq!(v["providers"], json!([]));
    assert!(v["settings"].is_null());
    assert!(v["conversations"][0]["providerId"].is_null());
    let new = decode(&copy).unwrap();
    let mut old = run(&original).unwrap().chats;
    let all_old: HashSet<_> = old[0].messages.iter().map(|m| m.id.as_str()).collect();
    assert_ne!(new.chats[0].id, old[0].id);
    assert!(
        new.chats[0]
            .messages
            .iter()
            .all(|m| !all_old.contains(m.id.as_str()))
    );
    let ref_copy = &new.chats[0].messages[1].citations[0];
    assert_eq!(ref_copy.excerpt.as_deref(), Some("岛🌊"));
    assert_ne!(ref_copy.id, "source-1");
    assert_eq!(new.chats[0].messages[1].model.as_deref(), Some("turn-m"));
    assert_eq!(
        new.chats[0].messages[1].response_text.as_deref(),
        Some("独立的回复正文")
    );
    let mut merged: BTreeMap<_, _> = old.drain(..).map(|c| (c.id.clone(), c)).collect();
    for c in new.chats {
        merged.insert(c.id.clone(), c);
    }
    assert_eq!(merged.len(), 2);
    assert_eq!(
        merged["old-chat"].messages.last().unwrap().content,
        "旧端续写"
    );
    assert!(
        merged
            .values()
            .any(|c| c.messages.last().unwrap().content == "新端续写")
    );
    let mut collision = local.clone();
    collision[0].id = format!("rsfl-copy-{NONCE}-m0");
    assert_eq!(
        encode_copies(&collision, 35, NONCE).unwrap_err().code(),
        "copy_collision"
    );
}

#[test]
fn limits_reject_before_accepting_a_partial_chat() {
    assert_eq!(
        decode(&vec![b' '; MAX_FILE_BYTES + 1]).unwrap_err().code(),
        "limit"
    );
    let mut p = base();
    p["conversations"][0]["messages"][1]["citations"] =
        json!(vec![json!({}); MAX_CITATIONS_PER_MESSAGE + 1]);
    assert_eq!(run(&p).unwrap_err().code(), "limit");
    let v = run(&base()).unwrap();
    assert_eq!(
        encode_copies(&v.chats, 1, "original-id")
            .unwrap_err()
            .code(),
        "copy_namespace"
    );
}
