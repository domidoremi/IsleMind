//! Exercise a real SSE reply and SQLite checkpoint across distinct processes.
use std::{
    env,
    fs::OpenOptions,
    net::Ipv4Addr,
    path::Path,
    process::{self, Command},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use islemind_mobile_api::api::{chat::*, gateway::*};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::mpsc::{self, UnboundedSender},
    time::{sleep, timeout},
};

const TEST: &str = "streaming_chat_recovers_without_resend";
const PHASE: &str = "ISLEMIND_TEST_CHAT_RECOVERY_PHASE";
const PORT: &str = "ISLEMIND_TEST_CHAT_RECOVERY_PORT";
const DIRECTORY: &str = "rsfl-chat-recovery-";
const MODEL: &str = "workbuddy/chat-recovery-fixture";
const QUESTION: &str = "RSFL synthetic interrupted chat";
const DRAFT: &str = "RSFL unsent B draft";
const EXIT_WHILE_RUNNING: i32 = 42;
const LIMIT: Duration = Duration::from_secs(7);
const QUIET: Duration = Duration::from_millis(800);

#[derive(Debug, PartialEq, Eq)]
enum Event {
    Catalog,
    Attempt,
    Disconnected,
    Invalid,
}

fn chunk(index: usize) -> String {
    format!("[{index:03}]\n")
}

async fn request(socket: &mut TcpStream, events: &UnboundedSender<Event>) -> Result<bool> {
    let mut input = BufReader::new(socket).take(4096);
    let mut line = String::new();
    input.read_line(&mut line).await?;
    let catalog = line == "GET /v1/models HTTP/1.1\r\n";
    // Count rejected attempts, not just requests that get an SSE response.
    events.send(if catalog {
        Event::Catalog
    } else {
        Event::Attempt
    })?;
    ensure!(catalog || line == "POST /v1/chat/completions HTTP/1.1\r\n");
    let mut length = 0;
    loop {
        line.clear();
        ensure!(input.read_line(&mut line).await? > 0, "incomplete headers");
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':').context("invalid header")?;
        ensure!(!name.eq_ignore_ascii_case("authorization"));
        if name.eq_ignore_ascii_case("content-length") {
            length = value.trim().parse::<usize>()?;
        }
    }
    ensure!(length <= 1024);
    if !catalog {
        let mut bytes = vec![0; length];
        input.read_exact(&mut bytes).await?;
        let body: Value = serde_json::from_slice(&bytes)?;
        ensure!(body["model"] == MODEL && body["stream"] == true);
        ensure!(body["messages"] == json!([{"role":"user", "content":QUESTION}]));
    }
    Ok(catalog)
}

async fn serve(mut socket: TcpStream, events: &UnboundedSender<Event>) -> Result<()> {
    if timeout(LIMIT, request(&mut socket, events)).await?? {
        let body = json!({"data":[{
            "id": MODEL, "native_endpoints": ["/v1/chat/completions"],
            "modalities": {"input": ["text"], "output": ["text"]}
        }]})
        .to_string();
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(reply.as_bytes()).await?;
        return Ok(());
    }
    socket
        .write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        )
        .await?;
    for index in 1..=120 {
        let event = json!({"choices":[{"index":0,"delta":{"content":chunk(index)}}]});
        if socket
            .write_all(format!("data: {event}\n\n").as_bytes())
            .await
            .is_err()
        {
            events.send(Event::Disconnected)?;
            return Ok(());
        }
        let mut byte = [0];
        tokio::select! {
            received = socket.read(&mut byte) => {
                ensure!(!matches!(received, Ok(1)), "unexpected bytes after request");
                events.send(Event::Disconnected)?;
                return Ok(());
            }
            () = sleep(Duration::from_millis(100)) => {}
        }
    }
    anyhow::bail!("fixture did not observe a disconnect")
}

fn checkpoint(path: &Path, base: &str) -> Result<(String, i32, String)> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::from_secs(1))?;
    Ok(db.query_row(
        "SELECT conversation_id,id,answer FROM turns
         WHERE question=?1 AND model=?2 AND gateway=?3 AND phase='running'",
        (QUESTION, MODEL, base),
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?)
}

async fn child(phase: &str) -> Result<()> {
    let dir = env::current_dir()?;
    ensure!(
        dir.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(DIRECTORY))
    );
    let path = dir.join("synthetic.sqlite3");
    let database = path.to_str().context("test path must be UTF-8")?.to_owned();
    let port: u16 = env::var(PORT)?.parse()?;
    ensure!(port != 0);
    let base = format!("http://127.0.0.1:{port}/v1");
    match phase {
        "interrupt" => {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
            let a = open_chat(database)?.conversation_id;
            let b = create_conversation()?.conversation_id;
            select_conversation(a.clone())?;
            discover_gateway(base.clone(), String::new(), None, None).await?;
            save_gateway_connection(base.clone(), MODEL.into(), None, true, None)?;
            let sent = send_chat(
                a.clone(),
                QUESTION.into(),
                gateway_dispatch(a.clone())?,
                String::new(),
                None,
            )?;
            timeout(LIMIT, async {
                while checkpoint(&path, &base)?.2.is_empty() {
                    sleep(Duration::from_millis(30)).await;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await??;
            let view = select_conversation(b.clone())?;
            assert_eq!(view.running_conversation_id.as_deref(), Some(a.as_str()));
            assert!(view.turns.is_empty() && view.draft.is_empty());
            save_chat_draft(b, DRAFT.into())?;
            assert_eq!(checkpoint(&path, &base)?.1, sent.id);
            assert_eq!(running_chat_conversation()?, Some(a));
            // Do not stop the reply or let runtime destructors close the store.
            process::exit(EXIT_WHILE_RUNNING);
        }
        "reopen" => {
            let (a, id, persisted) = checkpoint(&path, &base)?;
            let count = persisted.lines().count();
            assert!(count > 0 && count <= 120);
            assert_eq!(persisted, (1..=count).map(chunk).collect::<String>());
            let b = open_chat(database)?;
            assert_ne!(b.conversation_id, a);
            assert_eq!(b.draft, DRAFT);
            assert!(b.turns.is_empty() && b.running_conversation_id.is_none());
            let recovered = select_conversation(a)?;
            assert!(recovered.draft.is_empty() && recovered.running_conversation_id.is_none());
            let [turn] = recovered.turns.as_slice() else {
                anyhow::bail!("expected exactly one turn")
            };
            assert_eq!(turn.id, id);
            assert_eq!(turn.question, QUESTION);
            assert_eq!(turn.answer, persisted);
            assert_eq!(turn.phase, ChatPhase::Interrupted);
            sleep(QUIET).await;
            assert_eq!(read_chat_turn(recovered.conversation_id, id)?, *turn);
            Ok(())
        }
        _ => anyhow::bail!("unexpected child phase"),
    }
}

async fn run_child(dir: &Path, port: u16, phase: &str, expected: i32) -> Result<()> {
    let mut child = Command::new(env::current_exe()?)
        .args(["--exact", TEST, "--nocapture"])
        .current_dir(dir)
        .env(PHASE, phase)
        .env(PORT, port.to_string())
        .spawn()?;
    let deadline = Instant::now() + LIMIT * 2;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            anyhow::bail!("test subprocess {phase} timed out");
        }
        sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(status.code(), Some(expected), "test subprocess {phase}");
    Ok(())
}

#[tokio::test]
async fn streaming_chat_recovers_without_resend() -> Result<()> {
    if let Some(phase) = env::var_os(PHASE) {
        return child(phase.to_str().context("invalid test phase")?).await;
    }
    let dir = tempfile::Builder::new().prefix(DIRECTORY).tempdir()?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    let (send, mut events) = mpsc::unbounded_channel();
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let send = send.clone();
            tokio::spawn(async move {
                if let Err(error) = serve(socket, &send).await {
                    eprintln!("invalid synthetic fixture request: {error}");
                    let _ = send.send(Event::Invalid);
                }
            });
        }
    });
    run_child(dir.path(), port, "interrupt", EXIT_WHILE_RUNNING).await?;
    for expected in [Event::Catalog, Event::Attempt, Event::Disconnected] {
        assert_eq!(timeout(LIMIT, events.recv()).await?, Some(expected));
    }
    run_child(dir.path(), port, "reopen", 0).await?;
    assert!(
        timeout(QUIET, events.recv()).await.is_err(),
        "unexpected request or listener shutdown"
    );
    server.abort();
    Ok(())
}
