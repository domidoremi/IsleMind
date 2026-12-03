//! Transport for one explicitly chosen OpenAI-compatible endpoint. No stored history,
//! credentials, retries, endpoint fallbacks or logging belong in this module.
use std::{collections::HashSet, fmt, sync::Arc, time::Duration};

use reqwest::{Client, RequestBuilder, Response, Url, header};
use serde_json::{Value, json};

use crate::api::gateway::GatewayModel;

mod note_tool;
mod sse;
#[cfg(test)]
mod tests;

pub(crate) use note_tool::{
    NativeNoteProposal, READ_WORKSPACE_TOOL, RENAME_DOCUMENT_TOOL, SAVE_NOTE_TOOL, WorkspaceTools,
    WorkspaceTurn, ask_workspace_native, propose_note_native,
};

type Result<T> = std::result::Result<T, GatewayError>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct GatewayError(&'static str);

impl GatewayError {
    pub(crate) fn code(&self) -> &'static str {
        self.0
    }
}
impl fmt::Display for GatewayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for GatewayError {}

pub(crate) fn normalize(raw: &str) -> Result<String> {
    if raw.chars().any(char::is_control) {
        return Err(GatewayError("endpoint"));
    }
    let raw = raw.trim();
    let invalid = GatewayError("endpoint");
    if raw.len() > 2048
        || raw.contains(['\\', '?', '#'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(invalid);
    }
    let (_, rest) = raw.split_once("://").ok_or(invalid)?;
    let authority = rest.split('/').next().ok_or(invalid)?;
    if authority.is_empty() || authority.contains('@') || authority.ends_with(':') {
        return Err(invalid);
    }
    let url = Url::parse(raw).map_err(|_| invalid)?;
    if !url.has_host() || !url.username().is_empty() || url.port() == Some(0) {
        return Err(invalid);
    }
    // Check the *literal* authority, before URL parsers canonicalize 127.1,
    // integer/octal addresses etc. DNS names are never a cleartext exception.
    let local = ["127.0.0.1", "[::1]"].iter().any(|&h| {
        authority == h
            || authority
                .strip_prefix(h)
                .and_then(|s| s.strip_prefix(':'))
                .is_some_and(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
    });
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(invalid);
    }
    // Keep Android's credential scope and the network destination identical:
    // never pass an ambiguous or encoded path separator to either parser.
    let path = rest
        .split_once('/')
        .map_or("", |(_, path)| path)
        .trim_end_matches('/');
    if path.contains("//")
        || path.starts_with('/')
        || path.split('/').any(|part| {
            let lower = part.to_ascii_lowercase();
            let dots = lower.replace("%2e", ".");
            matches!(dots.as_str(), "." | "..")
                || lower.as_bytes().windows(3).any(|w| {
                    w[0] == b'%'
                        && (matches!(&w[1..], b"2f" | b"5c" | b"7f")
                            || (matches!(w[1], b'0' | b'1') && w[2].is_ascii_hexdigit()))
                })
                || part.match_indices('%').any(|(i, _)| {
                    !part
                        .as_bytes()
                        .get(i + 1..i + 3)
                        .is_some_and(|v| v.iter().all(u8::is_ascii_hexdigit))
                })
        })
    {
        return Err(invalid);
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

pub(crate) use islemind_core::model_id::is_workbuddy as valid_model;
pub(crate) const MAX_LISTED_MODELS: usize = 1024;

fn with_credential(request: RequestBuilder, key: &str) -> Result<RequestBuilder> {
    if key.is_empty() {
        return Ok(request);
    }
    if key.len() > 8192 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(GatewayError("auth"));
    }
    let mut value = header::HeaderValue::from_str(&format!("Bearer {key}"))
        .map_err(|_| GatewayError("auth"))?;
    value.set_sensitive(true);
    Ok(request.header(header::AUTHORIZATION, value))
}

pub(crate) fn normalize_user_agent(raw: &str) -> Result<String> {
    if raw.len() > 256 || !raw.bytes().all(|b| (b' '..=b'~').contains(&b)) {
        return Err(GatewayError("user_agent"));
    }
    Ok(raw.trim_matches(' ').to_owned())
}

fn with_user_agent(request: RequestBuilder, user_agent: &str) -> Result<RequestBuilder> {
    let user_agent = normalize_user_agent(user_agent)?;
    if user_agent.is_empty() {
        return Ok(request);
    }
    Ok(request.header(header::USER_AGENT, user_agent))
}

fn client() -> Result<Client> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| GatewayError("network"))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Client::builder()
        .tls_backend_preconfigured(tls)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(60))
        .timeout(Duration::from_secs(240))
        .build()
        .map_err(transport)
}

fn transport(e: reqwest::Error) -> GatewayError {
    GatewayError(if e.is_timeout() { "timeout" } else { "network" })
}

fn status(r: Response, missing: &'static str) -> Result<Response> {
    match r.status().as_u16() {
        200 => Ok(r),
        401 | 403 => Err(GatewayError("auth")),
        404 => Err(GatewayError(missing)),
        429 => Err(GatewayError("rate")),
        300..=399 => Err(GatewayError("endpoint")),
        _ => Err(GatewayError("network")),
    }
}

#[cfg(test)]
pub(crate) async fn discover(base: &str, key: &str) -> Result<Vec<GatewayModel>> {
    discover_with_user_agent(base, key, "").await
}

pub(crate) async fn discover_with_user_agent(
    base: &str,
    key: &str,
    user_agent: &str,
) -> Result<Vec<GatewayModel>> {
    const MAX: usize = 2 * 1024 * 1024;
    let uri = format!("{}/models", normalize(base)?);
    let mut r = status(
        with_user_agent(with_credential(client()?.get(uri), key)?, user_agent)?
            .header(header::ACCEPT, "application/json")
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(transport)?,
        "endpoint",
    )?;
    let mut body = Vec::new();
    while let Some(b) = r.chunk().await.map_err(transport)? {
        if b.len() > MAX - body.len() {
            return Err(GatewayError("limit"));
        }
        body.extend_from_slice(&b);
    }
    let value: Value = serde_json::from_slice(&body).map_err(|_| GatewayError("model"))?;
    let rows = value
        .get("data")
        .and_then(Value::as_array)
        .ok_or(GatewayError("model"))?;
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for row in rows {
        let Some(id) = row.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !valid_model(id) || !text_route(row) || !seen.insert(id) {
            continue;
        }
        let name = [
            "/display_name",
            "/magpie_label",
            "/name",
            "/label",
            "/labels/display_name",
            "/labels/name",
        ]
        .iter()
        .find_map(|p| {
            row.pointer(p)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty() && v.len() <= 300 && !v.chars().any(char::is_control))
        })
        .unwrap_or(id);
        models.push(GatewayModel {
            id: id.to_owned(),
            name: name.to_owned(),
            native_tools_advertised: row["tool_call"].as_bool(),
        });
        if models.len() > MAX_LISTED_MODELS {
            return Err(GatewayError("limit"));
        }
    }
    Ok(models)
}

fn text_route(row: &Value) -> bool {
    let advertised = |path: &str, expected: &str| {
        row.pointer(path)
            .and_then(Value::as_array)
            .is_some_and(|values| values.iter().any(|v| v.as_str() == Some(expected)))
    };
    advertised("/native_endpoints", "/v1/chat/completions")
        && advertised("/modalities/input", "text")
        && advertised("/modalities/output", "text")
}

#[cfg(test)]
pub(crate) async fn stream(
    base: &str,
    key: &str,
    model: &str,
    messages: Vec<Value>,
    on_delta: impl FnMut(&str) -> bool + Send,
) -> Result<()> {
    stream_with_user_agent(base, key, "", model, messages, on_delta).await
}

pub(crate) async fn stream_with_user_agent(
    base: &str,
    key: &str,
    user_agent: &str,
    model: &str,
    messages: Vec<Value>,
    on_delta: impl FnMut(&str) -> bool + Send,
) -> Result<()> {
    stream_request(base, key, user_agent, model, messages, 4096, on_delta).await
}

pub(crate) async fn check_model(base: &str, key: &str, ua: &str, model: &str) -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(20),
        stream_request(
            base,
            key,
            ua,
            model,
            vec![json!({"role":"user","content":"Reply briefly with OK."})],
            32,
            |_| true,
        ),
    )
    .await
    .map_err(|_| GatewayError("timeout"))?
}

async fn stream_request(
    base: &str,
    key: &str,
    user_agent: &str,
    model: &str,
    messages: Vec<Value>,
    max_tokens: u32,
    mut on_delta: impl FnMut(&str) -> bool + Send,
) -> Result<()> {
    let body = chat_body(model, messages, max_tokens)?;
    let mut response = post_chat(base, key, user_agent, &body).await?;
    let mut parser = sse::Decoder::default();
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if parser.push(&chunk, &mut on_delta)? {
            return Ok(());
        }
    }
    Err(GatewayError("stream"))
}

fn chat_body(model: &str, messages: Vec<Value>, max_tokens: u32) -> Result<Value> {
    if !valid_model(model) {
        return Err(GatewayError("model"));
    }
    if messages.is_empty()
        || messages.len() > 128
        || messages
            .last()
            .and_then(|m| m.get("role"))
            .and_then(Value::as_str)
            != Some("user")
    {
        return Err(GatewayError("limit"));
    }
    let mut input_bytes = 0;
    for m in &messages {
        let clean = m
            .as_object()
            .is_some_and(|o| o.len() == 2 && o.contains_key("role") && o.contains_key("content"));
        let role = m.get("role").and_then(Value::as_str);
        let text = m
            .get("content")
            .and_then(Value::as_str)
            .ok_or(GatewayError("limit"))?;
        if !clean
            || !matches!(role, Some("user" | "assistant"))
            || text.trim().is_empty()
            || text.len() > 128 * 1024 - input_bytes
        {
            return Err(GatewayError("limit"));
        }
        input_bytes += text.len();
    }
    Ok(json!({"model":model,"messages":messages,"stream":true,"max_tokens":max_tokens}))
}

async fn post_chat(base: &str, key: &str, user_agent: &str, body: &Value) -> Result<Response> {
    let uri = format!("{}/chat/completions", normalize(base)?);
    let body = serde_json::to_vec(body).map_err(|_| GatewayError("limit"))?;
    if body.len() > 256 * 1024 {
        return Err(GatewayError("limit"));
    }
    let response = with_user_agent(with_credential(client()?.post(uri), key)?, user_agent)?
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "text/event-stream")
        .body(body)
        .send()
        .await
        .map_err(transport)?;
    // A delta or an SSE error can never produce this pre-stream status.
    if response.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
        return Err(GatewayError("unavailable"));
    }
    let r = status(response, "model")?;
    if !r
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("text/event-stream"))
    {
        return Err(GatewayError("stream"));
    }
    Ok(r)
}
