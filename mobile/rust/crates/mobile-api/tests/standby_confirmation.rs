use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use islemind_mobile_api::api::{backup::*, chat::*, gateway::*, library::*};
use serde_json::{Value, json};

const PRIMARY: &str = "workbuddy/primary";
const SAME_CONNECTION: &str = "workbuddy/same-connection";
const STANDBY: &str = "workbuddy-ai/standby";
const PRIMARY_KEY: &str = "synthetic-primary";
const REPLACEMENT_KEY: &str = "synthetic-primary-account-b";
const STANDBY_KEY: &str = "synthetic-standby";
const PRIMARY_UA: &str = "IsleMind-Primary";
const STANDBY_UA: &str = "IsleMind-Standby";
const RESCUE_KEY: &str = "synthetic-rescue";
const RESCUE_UA: &str = "IsleMind-Rescue";
const CITED_MARKER: &str = "RSFL synthetic cited excerpt";
const ARCHIVE_MARKER: &str = "RSFL synthetic archived reply";
const OLD_ACCOUNT_HISTORY: &str = "synthetic account A history";

fn receive(mut socket: TcpStream) -> Result<(String, String, String, Value, TcpStream)> {
    let mut reader = BufReader::new(&mut socket);
    let mut request = String::new();
    reader.read_line(&mut request)?;
    let path = request.split_whitespace().nth(1).context("request path")?;
    let mut length = 0;
    let mut auth = String::new();
    let mut ua = String::new();
    loop {
        let mut header = String::new();
        ensure!(reader.read_line(&mut header)? > 0, "incomplete headers");
        if header == "\r\n" {
            break;
        }
        let (name, value) = header.split_once(':').context("request header")?;
        match name.to_ascii_lowercase().as_str() {
            "content-length" => length = value.trim().parse()?,
            "authorization" => auth = value.trim().into(),
            "user-agent" => ua = value.trim().into(),
            _ => {}
        }
    }
    ensure!(length < 256 * 1024, "oversized fixture request");
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes)?;
    let body = if length == 0 {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)?
    };
    Ok((path.into(), auth, ua, body, socket))
}

fn respond(socket: &mut TcpStream, status: &str, kind: &str, body: &str) -> Result<()> {
    write!(
        socket,
        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )?;
    Ok(())
}

fn fixture(listener: TcpListener) -> Result<()> {
    let mut accepted_standby = false;
    let mut accepted_rescue = false;
    let mut accepted_rate_limit = false;
    let mut replacement_directory_requests = 0;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let socket = match listener.accept() {
            Ok((socket, _)) => socket,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                ensure!(Instant::now() < deadline, "missing fixture request");
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        socket.set_nonblocking(false)?;
        socket.set_read_timeout(Some(Duration::from_secs(2)))?;
        let (path, auth, ua, body, mut socket) = receive(socket)?;
        let rescue = path.starts_with("/rescue/");
        let (model, key, agent) = if path.starts_with("/primary/") {
            (PRIMARY, PRIMARY_KEY, PRIMARY_UA)
        } else if path.starts_with("/standby/") {
            (STANDBY, STANDBY_KEY, STANDBY_UA)
        } else if rescue {
            (PRIMARY, RESCUE_KEY, RESCUE_UA)
        } else {
            anyhow::bail!("unexpected endpoint");
        };
        assert_eq!(ua, agent);
        if path.ends_with("/models") {
            if auth == format!("Bearer {REPLACEMENT_KEY}") {
                assert_eq!(path, "/primary/v1/models");
                assert!(body.is_null());
                replacement_directory_requests += 1;
            }
            assert!(
                auth == format!("Bearer {key}")
                    || path.starts_with("/primary/") && auth == format!("Bearer {REPLACEMENT_KEY}")
            );
            let models = if model == STANDBY {
                vec![STANDBY, PRIMARY]
            } else if !rescue {
                vec![PRIMARY, SAME_CONNECTION]
            } else {
                vec![model]
            };
            let rows: Vec<_> = models.into_iter().map(|id| json!({"id": id,
                "native_endpoints": ["/v1/chat/completions"], "modalities": {"input": ["text"], "output": ["text"]}
            })).collect();
            respond(
                &mut socket,
                "200 OK",
                "application/json",
                &json!({"data": rows}).to_string(),
            )?;
            continue;
        }
        assert!(path.ends_with("/chat/completions"));
        let same_connection = path.starts_with("/primary/") && body["model"] == SAME_CONNECTION;
        assert_eq!(
            body["model"],
            if same_connection {
                SAME_CONNECTION
            } else {
                model
            }
        );
        let messages = body["messages"].as_array().context("messages")?;
        let question = messages.last().context("question")?["content"]
            .as_str()
            .context("question")?;
        let key = if path.starts_with("/primary/")
            && matches!(
                question,
                "credential-b" | "credential-b-unavailable" | "finish"
            ) {
            REPLACEMENT_KEY
        } else {
            key
        };
        assert_eq!(auth, format!("Bearer {key}"));
        if same_connection {
            assert!(!accepted_rate_limit);
            assert_eq!(
                messages,
                &[json!({"role":"user", "content":"rate-approve"})]
            );
            assert!(body.get("tools").is_none());
            accepted_rate_limit = true;
        } else if rescue {
            assert!(!accepted_rescue);
            assert_eq!(
                messages,
                &[json!({"role":"user", "content":"group-approve"})]
            );
            accepted_rescue = true;
        } else if model == STANDBY {
            assert!(!accepted_standby);
            assert_eq!(messages, &[json!({"role":"user", "content":"approve"})]);
            accepted_standby = true;
        } else {
            match question.lines().next().context("empty question")? {
                "approve"
                | "decline"
                | "stop"
                | "leave"
                | "expired-profile"
                | "group-decline"
                | "group-approve"
                | "restored-group-decline"
                | "cited"
                | "archive"
                | "credential-b-unavailable" => {
                    if question.starts_with("cited\n") {
                        assert!(question.contains(CITED_MARKER));
                    } else if question == "archive" {
                        assert!(messages.iter().any(|m| m["content"] == ARCHIVE_MARKER));
                    }
                    respond(&mut socket, "503 Service Unavailable", "text/plain", "")?;
                    continue;
                }
                "bad-key" => {
                    respond(&mut socket, "401 Unauthorized", "text/plain", "")?;
                    continue;
                }
                "rate-decline" | "rate-approve" | "rate-cross-connection" => {
                    if question != "rate-cross-connection" {
                        assert!(messages.iter().any(|m| m["content"] == "rate-history"));
                    }
                    respond(&mut socket, "429 Too Many Requests", "text/plain", "")?;
                    continue;
                }
                "truncated" => {
                    respond(
                        &mut socket,
                        "200 OK",
                        "text/event-stream",
                        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n",
                    )?;
                    continue;
                }
                "next" => assert_eq!(
                    messages,
                    &[
                        json!({"role":"user", "content":"first"}),
                        json!({"role":"assistant", "content":"result"}),
                        json!({"role":"user", "content":"next"}),
                    ]
                ),
                "first" | "rate-history" | OLD_ACCOUNT_HISTORY => {}
                "credential-b" => assert_eq!(
                    messages,
                    &[json!({"role":"user", "content":"credential-b"})]
                ),
                "finish" => {
                    assert_eq!(replacement_directory_requests, 1);
                    ensure!(
                        accepted_standby && accepted_rescue && accepted_rate_limit,
                        "approved requests did not arrive"
                    );
                }
                _ => anyhow::bail!("unexpected question"),
            }
        }
        respond(
            &mut socket,
            "200 OK",
            "text/event-stream",
            concat!(
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"result\"}}]}\n\n",
                "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n"
            ),
        )?;
        if question == "finish" {
            return Ok(());
        }
    }
}

fn wait(turn: &ChatTurn, ready: impl Fn(&ChatTurn) -> bool) -> Result<ChatTurn> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let next = read_chat_turn(turn.conversation_id.clone(), turn.id)?;
        if ready(&next) {
            return Ok(next);
        }
        ensure!(
            next.phase == ChatPhase::Running && Instant::now() < deadline,
            "unexpected fixture turn: {next:?}"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[tokio::test]
async fn standby_sends_only_the_approved_turn_to_its_own_endpoint_and_credentials() -> Result<()> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let addr = listener.local_addr()?;
    let relay = thread::spawn(move || fixture(listener));
    let temp = tempfile::tempdir()?;
    let id = open_chat(
        temp.path()
            .join("fixture.db")
            .to_string_lossy()
            .into_owned(),
    )?
    .conversation_id;
    let primary = format!("http://{addr}/primary/v1");
    let standby = format!("http://{addr}/standby/v1");
    for (base, model, key, ua, default) in [
        (&primary, PRIMARY, PRIMARY_KEY, PRIMARY_UA, true),
        (&standby, STANDBY, STANDBY_KEY, STANDBY_UA, false),
    ] {
        discover_gateway(base.clone(), key.into(), Some(ua.into()), None).await?;
        let slot = if default {
            Some(GatewayCredentialSlot {
                id: new_gateway_credential_id()?,
                label: "Account A".into(),
            })
        } else {
            None
        };
        save_gateway_connection(base.clone(), model.into(), Some(ua.into()), default, slot)?;
    }
    let fallback = GatewayFallback {
        connection: GatewayConnection {
            base_url: standby.clone(),
            model_id: STANDBY.into(),
        },
        allow_cross_connection: false,
    };
    let r = gateway_routing(id.clone())?;
    let route = save_gateway_route(
        "ask".into(),
        primary.clone(),
        PRIMARY.into(),
        None,
        Some(fallback.clone()),
        Some(r.connection_revision.clone()),
    )?;
    use_gateway_route(id.clone(), r.connection_revision, Some(route.clone()))?;
    let send = |question: &str| -> Result<ChatTurn> {
        let dispatch = gateway_dispatch(id.clone())?;
        assert_eq!(dispatch.standby, None, "loaded standby key before consent");
        send_chat(
            id.clone(),
            question.into(),
            dispatch,
            PRIMARY_KEY.into(),
            None,
        )
    };
    let done = |t: &ChatTurn| t.phase != ChatPhase::Running;
    let offer = |t: &ChatTurn| wait(t, |t| t.standby_confirmation.is_some());
    let decide = |t: &ChatTurn, key: Option<&str>| {
        decide_chat_standby(
            t.conversation_id.clone(),
            t.id,
            t.standby_confirmation.as_ref().unwrap().ticket.clone(),
            key.map(str::to_owned),
        )
    };
    assert_eq!(wait(&send("first")?, done)?.phase, ChatPhase::Completed);
    let t = offer(&send("approve")?)?;
    assert_eq!(
        t.standby_confirmation.as_ref().unwrap().target,
        fallback.connection
    );
    assert_eq!(
        gateway_route_receipt(id.clone(), t.id)?
            .unwrap()
            .standby_attempt,
        None
    );
    decide(&t, Some(STANDBY_KEY))?;
    assert!(decide(&t, Some(STANDBY_KEY)).is_err());
    let completed = wait(&t, done)?;
    assert_eq!(
        (completed.phase, completed.model_id.as_deref()),
        (ChatPhase::Completed, Some(STANDBY))
    );
    assert_eq!(
        gateway_route_receipt(id.clone(), t.id)?
            .unwrap()
            .standby_attempt,
        Some(fallback.connection)
    );
    assert_eq!(wait(&send("next")?, done)?.phase, ChatPhase::Completed);
    let t = offer(&send("decline")?)?;
    decide(&t, None)?;
    assert_eq!(wait(&t, done)?.issue.as_deref(), Some("unavailable"));
    let t = offer(&send("stop")?)?;
    assert_eq!(stop_chat_turn(id.clone(), t.id)?.phase, ChatPhase::Stopped);
    assert!(decide(&t, Some(STANDBY_KEY)).is_err());
    let t = offer(&send("leave")?)?;
    create_conversation()?;
    select_conversation(id.clone())?;
    assert!(decide(&t, Some(STANDBY_KEY)).is_err());
    assert_eq!(wait(&t, done)?.issue.as_deref(), Some("unavailable"));
    for (question, issue) in [("bad-key", "auth"), ("truncated", "stream")] {
        let t = wait(&send(question)?, |t| {
            done(t) || t.standby_confirmation.is_some()
        })?;
        assert_eq!(t.issue.as_deref(), Some(issue));
    }
    let same_connection = GatewayConnection {
        base_url: primary.clone(),
        model_id: SAME_CONNECTION.into(),
    };
    let revision = gateway_routing(id.clone())?.connection_revision;
    let rate_route = save_gateway_route(
        "same connection".into(),
        primary.clone(),
        PRIMARY.into(),
        None,
        Some(GatewayFallback {
            connection: same_connection.clone(),
            allow_cross_connection: false,
        }),
        Some(revision.clone()),
    )?;
    use_gateway_route(id.clone(), revision, Some(rate_route))?;
    let send_rate = |question: &str| -> Result<ChatTurn> {
        let dispatch = gateway_dispatch(id.clone())?;
        assert_eq!(dispatch.standby.as_ref(), Some(&same_connection));
        send_chat(
            id.clone(),
            question.into(),
            dispatch,
            PRIMARY_KEY.into(),
            None,
        )
    };
    assert_eq!(
        wait(&send_rate("rate-history")?, done)?.phase,
        ChatPhase::Completed
    );
    for question in ["rate-decline", "rate-approve"] {
        let t = offer(&send_rate(question)?)?;
        assert_eq!(
            t.standby_confirmation.as_ref().unwrap().target,
            same_connection
        );
        assert!(
            gateway_route_receipt(id.clone(), t.id)?
                .context("receipt")?
                .standby_attempt
                .is_none()
        );
        let allow = question == "rate-approve";
        decide(&t, allow.then_some(PRIMARY_KEY))?;
        let final_turn = wait(&t, done)?;
        let attempt = gateway_route_receipt(id.clone(), t.id)?
            .context("receipt")?
            .standby_attempt;
        if allow {
            assert_eq!(final_turn.phase, ChatPhase::Completed);
            assert_eq!(attempt.as_ref(), Some(&same_connection));
        } else {
            assert_eq!(final_turn.issue.as_deref(), Some("rate"));
            assert!(attempt.is_none());
        }
    }
    let revision = gateway_routing(id.clone())?.connection_revision;
    use_gateway_route(id.clone(), revision, Some(route.clone()))?;
    remove_gateway_connection(standby.clone())?;
    discover_gateway(
        standby.clone(),
        STANDBY_KEY.into(),
        Some(STANDBY_UA.into()),
        None,
    )
    .await?;
    save_gateway_connection(
        standby.clone(),
        STANDBY.into(),
        Some(STANDBY_UA.into()),
        false,
        None,
    )?;
    let t = wait(&send("expired-profile")?, |t| {
        done(t) || t.standby_confirmation.is_some()
    })?;
    assert_eq!(t.issue.as_deref(), Some("unavailable"));

    let rescue = format!("http://{addr}/rescue/v1");
    discover_gateway(
        rescue.clone(),
        RESCUE_KEY.into(),
        Some(RESCUE_UA.into()),
        None,
    )
    .await?;
    save_gateway_connection(
        rescue.clone(),
        PRIMARY.into(),
        Some(RESCUE_UA.into()),
        false,
        None,
    )?;
    let revision = gateway_routing(id.clone())?.connection_revision;
    let make_group = |bases: Vec<String>| {
        save_gateway_route_group(
            "group".into(),
            PRIMARY.into(),
            bases,
            None,
            revision.clone(),
        )
    };
    assert_eq!(
        make_group(vec![primary.clone(), format!("{primary}/")])
            .unwrap_err()
            .to_string(),
        "route_same_target"
    );
    save_gateway_library_model(rescue.clone(), STANDBY.into(), "manual only".into())?;
    set_gateway_model_enabled(rescue.clone(), STANDBY.into(), true)?;
    let revision = gateway_routing(id.clone())?.connection_revision;
    assert_eq!(
        save_gateway_route_group(
            "bad group".into(),
            STANDBY.into(),
            vec![standby.clone(), rescue.clone()],
            None,
            revision.clone()
        )
        .unwrap_err()
        .to_string(),
        "route_unavailable"
    );
    let group = save_gateway_route_group(
        "group".into(),
        PRIMARY.into(),
        vec![primary.clone(), standby.clone(), rescue.clone()],
        None,
        revision.clone(),
    )?;
    use_gateway_route(id.clone(), revision, Some(group.clone()))?;
    let capped = wait(&send("rate-cross-connection")?, |t| {
        done(t) || t.standby_confirmation.is_some()
    })?;
    assert_eq!(
        (capped.phase, capped.issue.as_deref()),
        (ChatPhase::Interrupted, Some("rate"))
    );
    assert!(capped.standby_confirmation.is_none());
    let offered = offer(&send("group-decline")?)?;
    let target = |base: &str| GatewayConnection {
        base_url: base.into(),
        model_id: PRIMARY.into(),
    };
    assert_eq!(
        offered.standby_confirmation.as_ref().unwrap().target,
        target(&standby)
    );
    decide(&offered, None)?;
    assert_eq!(wait(&offered, done)?.issue.as_deref(), Some("unavailable"));

    // Reconnecting the first alternate never silently grants its new account access.
    discover_gateway(
        standby.clone(),
        STANDBY_KEY.into(),
        Some(STANDBY_UA.into()),
        None,
    )
    .await?;
    save_gateway_connection(
        standby.clone(),
        STANDBY.into(),
        Some(STANDBY_UA.into()),
        false,
        None,
    )?;
    let offered = offer(&send("group-approve")?)?;
    assert_eq!(
        offered.standby_confirmation.as_ref().unwrap().target,
        target(&rescue)
    );
    decide(&offered, Some(RESCUE_KEY))?;
    assert_eq!(wait(&offered, done)?.phase, ChatPhase::Completed);
    let receipt = gateway_route_receipt(id.clone(), offered.id)?.context("receipt")?;
    assert_eq!(
        (
            receipt.route_name.as_deref(),
            receipt.primary,
            receipt.standby_attempt
        ),
        (Some("group"), target(&primary), Some(target(&rescue)))
    );

    let no_standby = |turn: &ChatTurn| -> Result<()> {
        let t = wait(turn, |t| done(t) || t.standby_confirmation.is_some())?;
        assert_eq!(
            (t.phase, t.issue.as_deref()),
            (ChatPhase::Interrupted, Some("unavailable"))
        );
        assert!(t.standby_confirmation.is_none());
        assert!(
            gateway_route_receipt(t.conversation_id, t.id)?
                .unwrap()
                .standby_attempt
                .is_none()
        );
        Ok(())
    };
    let ws = current_library_workspace()?.id;
    let item = save_library_item(
        ws.clone(),
        None,
        None,
        LibraryKind::Document,
        "Synthetic source".into(),
        CITED_MARKER.into(),
    )?;
    no_standby(&send_cited_chat(
        id.clone(),
        "cited".into(),
        gateway_dispatch(id.clone())?,
        PRIMARY_KEY.into(),
        ChatSource {
            workspace_id: ws,
            item_id: item.id,
            title: item.title,
            revision: item.revision,
            offset: 0,
            excerpt: item.body,
        },
    )?)?;
    let backup = preview_chat_backup(serde_json::to_vec(&json!({
        "app":"islemind","version":2,"exportedAt":3,"providers":[],"conversations":[{
            "id":"standby-archive","title":"Archived standby fixture","createdAt":1,"updatedAt":3,
            "messages":[{"id":"q1","role":"user","timestamp":1,"content":"Old question","status":"done"},
                        {"id":"a1","role":"assistant","timestamp":2,"content":ARCHIVE_MARKER,"status":"done"}]
        }]
    }))?)?;
    assert_eq!(commit_chat_backup(backup.ticket)?, 1);
    let imported = list_conversations()?
        .into_iter()
        .find(|c| c.title == "Archived standby fixture")
        .context("imported chat")?
        .id;
    select_conversation(imported.clone())?;
    let routing = gateway_routing(imported.clone())?;
    use_gateway_route(
        imported.clone(),
        routing.connection_revision,
        Some(group.clone()),
    )?;
    let archive = preview_archive_context(imported.clone())?.context("archive preview")?;
    no_standby(&send_chat_with_archive(
        imported.clone(),
        "archive".into(),
        gateway_dispatch(imported.clone())?,
        PRIMARY_KEY.into(),
        archive.ticket,
        None,
    )?)?;

    delete_gateway_route(group.clone())?;
    assert_eq!(
        gateway_routing(imported.clone())?.selected_route,
        Some(group)
    );
    let exported = export_selected_chat_backup(vec![imported.clone()])?;
    assert!(exported.warnings.iter().any(|s| s.contains("重新选用")));
    let portable = islemind_core::portable_chat::decode(&exported.bytes)?;
    let hint = portable.chats[0]
        .routing_snapshot
        .as_ref()
        .context("group hint")?;
    assert_eq!(
        (hint.primary.model_id.as_str(), hint.standby.as_ref()),
        (PRIMARY, None)
    );
    assert_eq!(
        hint.group_alternates.as_ref().context("alternates")?.len(),
        2
    );
    let preview = preview_chat_backup(exported.bytes)?;
    assert_eq!(commit_chat_backup(preview.ticket)?, 1);
    let copy = list_conversations()?
        .into_iter()
        .find(|row| row.id != imported && row.title == "Archived standby fixture")
        .context("returned chat")?
        .id;
    select_conversation(copy.clone())?;
    let pending = gateway_routing(copy.clone())?;
    assert!(pending.selected_route.is_none());
    let reviewed = pending.imported_route.context("reviewable group")?;
    assert_eq!(
        reviewed
            .group_alternates
            .as_ref()
            .context("reviewable alternates")?
            .iter()
            .map(|entry| entry.local_base_url.as_deref())
            .collect::<Vec<_>>(),
        [Some(standby.as_str()), Some(rescue.as_str())],
    );
    assert_eq!(
        use_imported_gateway_route(copy.clone(), pending.connection_revision, reviewed)?,
        target(&primary)
    );
    let dispatch = gateway_dispatch(copy.clone())?;
    assert_eq!(
        dispatch.standby, None,
        "group backup restored standby permission"
    );
    let offered = offer(&send_chat(
        copy,
        "restored-group-decline".into(),
        dispatch,
        PRIMARY_KEY.into(),
        None,
    )?)?;
    assert_eq!(
        offered.standby_confirmation.as_ref().unwrap().target,
        target(&standby)
    );
    decide(&offered, None)?;
    no_standby(&wait(&offered, done)?)?;

    select_conversation(id.clone())?;
    let revision = gateway_routing(id.clone())?.connection_revision;
    let automatic = save_gateway_route(
        "automatic before account switch".into(),
        primary.clone(),
        PRIMARY.into(),
        None,
        Some(GatewayFallback {
            connection: target(&standby),
            allow_cross_connection: true,
        }),
        Some(revision.clone()),
    )?;
    use_gateway_route(id.clone(), revision, Some(automatic))?;
    let dispatch = gateway_dispatch(id.clone())?;
    assert_eq!(dispatch.standby, Some(target(&standby)));
    let turn = send_chat(
        id.clone(),
        OLD_ACCOUNT_HISTORY.into(),
        dispatch,
        PRIMARY_KEY.into(),
        Some(STANDBY_KEY.into()),
    )?;
    assert_eq!(wait(&turn, done)?.phase, ChatPhase::Completed);
    let settings = gateway_credential_settings(primary.clone())?;
    let replacement = GatewayCredentialSlot {
        id: new_gateway_credential_id()?,
        label: "Account B".into(),
    };
    add_gateway_credential(primary.clone(), settings.revision, replacement.clone())?;
    let stale = gateway_dispatch(id.clone())?;
    let before = select_conversation(id.clone())?.turns;
    let settings = gateway_credential_settings(primary.clone())?;
    assert_ne!(settings.active_id, replacement.id);
    let preview = preview_gateway_credential_switch(
        primary.clone(),
        settings.revision.clone(),
        replacement.id.clone(),
        REPLACEMENT_KEY.into(),
    )
    .await?;
    assert_eq!(preview.current_model_id, PRIMARY);
    assert!(preview.models.iter().any(|model| model.id == PRIMARY));
    assert_eq!(gateway_credential_settings(primary.clone())?, settings);
    commit_gateway_credential_switch(preview.ticket, PRIMARY.into())?;
    assert_eq!(
        gateway_credential_settings(primary.clone())?.active_id,
        replacement.id
    );
    assert_eq!(
        send_chat(
            id.clone(),
            "stale dispatch must never reach fixture".into(),
            stale,
            PRIMARY_KEY.into(),
            Some(STANDBY_KEY.into())
        )
        .unwrap_err()
        .to_string(),
        "binding"
    );
    assert_eq!(select_conversation(id.clone())?.turns, before);
    let send_replacement = |question: &str| -> Result<ChatTurn> {
        let dispatch = gateway_dispatch(id.clone())?;
        assert_eq!(dispatch.connection, target(&primary));
        assert_eq!(
            dispatch.standby, None,
            "automatic standby survived an account switch"
        );
        send_chat(
            id.clone(),
            question.into(),
            dispatch,
            REPLACEMENT_KEY.into(),
            None,
        )
    };
    assert_eq!(
        wait(&send_replacement("credential-b")?, done)?.phase,
        ChatPhase::Completed
    );
    let pending = offer(&send_replacement("credential-b-unavailable")?)?;
    assert_eq!(
        pending.standby_confirmation.as_ref().unwrap().target,
        target(&standby)
    );
    decide(&pending, None)?;
    no_standby(&wait(&pending, done)?)?;
    assert_eq!(
        wait(&send_replacement("finish")?, done)?.phase,
        ChatPhase::Completed
    );
    relay.join().expect("standby fixture panicked")?;
    Ok(())
}
