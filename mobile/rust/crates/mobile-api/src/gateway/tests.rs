use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};

const FIXTURE_KEY: &str = "local-fixture-only";
const MODEL: &str = "workbuddy-ai/chat-test";

async fn request(s: &mut TcpStream) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut segment = [0; 1024];
    loop {
        let n = s.read(&mut segment).await.unwrap();
        assert!(n > 0);
        buf.extend_from_slice(&segment[..n]);
        assert!(buf.len() < 64 * 1024);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = std::str::from_utf8(&buf[..end]).unwrap();
            let length = head
                .lines()
                .filter_map(|l| l.split_once(':'))
                .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                .map(|(_, v)| v.trim().parse::<usize>().unwrap())
                .unwrap_or(0);
            if buf.len() >= end + 4 + length {
                return buf;
            }
        }
    }
}

async fn mock(raw: Vec<u8>) -> (String, JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        timeout(Duration::from_secs(4), async {
            let (mut s, _) = listener.accept().await.unwrap();
            let received = request(&mut s).await;
            for part in raw.chunks(7) {
                if s.write_all(part).await.is_err() {
                    break;
                }
                tokio::task::yield_now().await;
            }
            received
        })
        .await
        .unwrap()
    });
    (base, task)
}

fn ok(kind: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).into_bytes()
}
fn prompt() -> Vec<Value> {
    vec![json!({"role":"user","content":"one-synthetic-turn"})]
}

#[test]
fn endpoint_and_model_boundaries() {
    assert_eq!(
        normalize(" https://Example.COM/prefix/v1/// ").unwrap(),
        "https://example.com/prefix/v1"
    );
    assert!(normalize("http://127.0.0.1:9876/v1").is_ok());
    assert!(normalize("http://[::1]:9876/v1").is_ok());
    for bad in [
        "http://localhost/v1",
        "http://127.1",
        "http://2130706433",
        "http://0177.0.0.1",
        "http://127.0.0.1.example/v1",
        "http://127.0.0.2/v1",
        "http://user@127.0.0.1/v1",
        "https://@example.com",
        "https://example.com?",
        "https://example.com/#",
        "https://example.com\\@elsewhere",
        "http://[::ffff:127.0.0.1]/v1",
        "https://example.com/old/../v1",
        "https://example.com/v1%2Fother",
        "https://example.com/%xx",
        "https://example.com/v1//other",
    ] {
        assert!(normalize(bad).is_err(), "{bad}");
    }
    for bad in [
        "auto/other",
        "workbuddy-ai/",
        "workbuddy/auto",
        "workbuddy/a/b",
        "workbuddy/a\n",
        "workbuddy/../x",
    ] {
        assert!(!valid_model(bad));
    }
}

#[tokio::test]
async fn discovery_uses_path_filters_nonchat_and_preserves_provider_id() {
    let chat = "/v1/chat/completions";
    let row = |id: &str, endpoint: &str, input: &str, output: &str| {
        json!({
            "id": id, "native_endpoints": [endpoint], "modalities": {"input":[input],"output":[output]}
        })
    };
    let mut named = row(MODEL, chat, "text", "text");
    named["display_name"] = json!("文字测试");
    named["modalities"]["input"] = json!(["image", "text"]);
    // Labels and branded names are presentation only, never capability signals.
    let mut labeled = row("workbuddy/video-example", chat, "text", "text");
    labeled["magpie_label"] = json!("WorkBuddy Video label");
    let data = json!({"data":[
        named, row(MODEL, chat, "text", "text"), labeled,
        row("auto/chat", chat, "text", "text"),
        row("other/chat", chat, "text", "text"),
        row("other/generate", chat, "text", "image"),
        row("workbuddy/output-image", chat, "text", "image"),
        row("workbuddy/input-audio", chat, "audio", "text"),
        row("workbuddy/wrong-endpoint", "/v1/responses", "text", "text"),
        {"id":"workbuddy/missing", "display_name":"Text chat"},
        {"id":"workbuddy/no-endpoint", "modalities":{"input":["text"],"output":["text"]}},
        {"id":"workbuddy/no-input", "native_endpoints":[chat],"modalities":{"output":["text"]}},
        {"id":"workbuddy/no-output", "native_endpoints":[chat],"modalities":{"input":["text"]}},
        {"id":"workbuddy/wrong-types", "native_endpoints":chat,"modalities":{"input":"text","output":"text"}}
    ]}).to_string();
    let (base, server) = mock(ok("application/json", &data)).await;
    let models = discover(&base, "").await.unwrap();
    assert_eq!(
        models
            .iter()
            .map(|m| (m.id.as_str(), m.name.as_str()))
            .collect::<Vec<_>>(),
        [
            (MODEL, "文字测试"),
            ("workbuddy/video-example", "WorkBuddy Video label")
        ]
    );
    let request = String::from_utf8(server.await.unwrap()).unwrap();
    assert!(request.starts_with("GET /v1/models HTTP/1.1"));
    assert!(!request.to_ascii_lowercase().contains("authorization:"));
}

const VISIBLE: &str = "\u{feff}: ping\r\ndata: {\"choices\":[{\"index\":1,\"delta\":{\"content\":\"wrong\"}},{\"index\":0,\r\ndata: \"delta\":{\"reasoning_content\":\"hidden\",\"content\":\"岛🌊\"}}]}\r\n\r\n";
const END: &str = "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";

#[tokio::test]
async fn checking_a_model_sends_only_a_bounded_test_prompt() {
    let (base, server) = mock(ok("text/event-stream", &format!("{VISIBLE}{END}"))).await;
    check_model(&base, FIXTURE_KEY, "IsleMind-check/1", MODEL)
        .await
        .unwrap();
    let raw = server.await.unwrap();
    let split = raw.windows(4).position(|p| p == b"\r\n\r\n").unwrap();
    let headers = std::str::from_utf8(&raw[..split]).unwrap();
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("user-agent: islemind-check/1")
    );
    let body: Value = serde_json::from_slice(&raw[split + 4..]).unwrap();
    assert_eq!(
        body,
        json!({
            "model": MODEL,
            "stream": true,
            "max_tokens": 32,
            "messages": [{"role":"user","content":"Reply briefly with OK."}]
        })
    );
}

#[tokio::test]
async fn one_post_for_one_question_emits_only_choice_zero_text() {
    let (base, server) = mock(ok(
        "text/event-stream; charset=utf-8",
        &format!("{VISIBLE}{END}"),
    ))
    .await;
    let mut visible = String::new();
    stream(&base, FIXTURE_KEY, MODEL, prompt(), |s| {
        visible.push_str(s);
        true
    })
    .await
    .unwrap();
    assert_eq!(visible, "岛🌊");
    let raw = server.await.unwrap();
    assert!(raw.starts_with(b"POST /v1/chat/completions HTTP/1.1"));
    let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let body: Value = serde_json::from_slice(&raw[sep + 4..]).unwrap();
    assert_eq!(body["model"], MODEL);
    assert!(
        String::from_utf8_lossy(&raw[..sep])
            .to_ascii_lowercase()
            .contains("authorization: bearer local-fixture-only")
    );
    assert_eq!(body["messages"], Value::Array(prompt()));
    assert_eq!(body["stream"], true);
    assert!(body.get("tools").is_none());
}

#[test]
fn decoder_handles_every_byte_split_and_bounds() {
    let mut decoder = sse::Decoder::default();
    let mut rendered = String::new();
    let mut done = false;
    for b in format!("{VISIBLE}{END}").as_bytes().chunks(1) {
        done = decoder
            .push(b, &mut |s| {
                rendered.push_str(s);
                true
            })
            .unwrap();
        if done {
            break;
        }
    }
    assert!(done);
    assert_eq!(rendered, "岛🌊");
    let blank_finish = END.as_bytes();
    assert_eq!(
        sse::Decoder::default()
            .push(blank_finish, &mut |_| true)
            .unwrap_err()
            .code(),
        "stream"
    );
    assert_eq!(
        sse::Decoder::default()
            .push(&vec![b'x'; 256 * 1024 + 1], &mut |_| true)
            .unwrap_err()
            .code(),
        "limit"
    );
}

#[tokio::test]
async fn eof_without_done_is_not_success() {
    let body = format!(
        "{VISIBLE}data: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\n"
    );
    let (base, server) = mock(ok("text/event-stream", &body)).await;
    let mut saved = String::new();
    let err = stream(&base, FIXTURE_KEY, MODEL, prompt(), |s| {
        saved.push_str(s);
        true
    })
    .await
    .unwrap_err();
    assert_eq!(saved, "岛🌊");
    assert_eq!(err.code(), "stream");
    server.await.unwrap();
}

#[tokio::test]
async fn redirect_does_not_contact_second_receiver() {
    let second = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let response = format!(
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{}/sink\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        second.local_addr().unwrap()
    );
    let (base, first) = mock(response.into_bytes()).await;
    let err = stream(&base, FIXTURE_KEY, MODEL, prompt(), |_| true)
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "endpoint");
    assert!(first.await.unwrap().starts_with(b"POST "));
    assert!(
        timeout(Duration::from_millis(100), second.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn dropping_an_inflight_turn_closes_the_idle_socket() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let task =
        tokio::spawn(async move { stream(&base, FIXTURE_KEY, MODEL, prompt(), |_| true).await });
    timeout(Duration::from_secs(4),async {
        let (mut s,_) = listener.accept().await.unwrap();
        let _ = request(&mut s).await;
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let mut buf = [0u8;1];
        assert!(!matches!(s.read(&mut buf).await,Ok(n) if n>0));
    }).await.unwrap();
}
