//! Host interop: run with `cargo test -p islemind-core --test legacy_roundtrip -- --ignored`.
//! Requires Node and the legacy JS dependencies; no Android, network or private database.
use islemind_core::portable_chat::{PortableRoute, PortableRouteTarget, decode, encode_copies};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

#[test]
#[ignore = "host interop requires Node and the legacy application's JS dependencies"]
fn independent_edits_survive_the_legacy_reader_and_merge() {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/legacy_roundtrip.cjs");
    let mut legacy = Command::new(std::env::var_os("RSFL_NODE").unwrap_or_else(|| "node".into()))
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start the legacy in-memory harness");
    // The single line wraps the exact string returned by the real, pretty-printing exporter.
    let mut line = String::new();
    BufReader::new(legacy.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let exported: String = serde_json::from_str(&line).expect("legacy export");
    let mut preview = decode(exported.as_bytes()).unwrap();
    assert_eq!(preview.ignored_categories, ["models", "providers"]);
    assert_eq!(preview.chats.len(), 1);
    let chat = &mut preview.chats[0];
    assert_eq!(chat.messages.len(), 1_000);
    assert!(chat.has_simple_pairs());
    assert_eq!(
        chat.messages
            .iter()
            .map(|m| m.citations.len())
            .sum::<usize>(),
        71
    );
    assert_eq!(
        chat.messages[1].response_text.as_deref(),
        Some("独立回复文本 🌊")
    );
    assert_eq!(
        chat.messages[1].provider_id.as_deref(),
        Some("fixture-provider")
    );
    let mut question = chat.messages[0].clone();
    question.id = "rs-question".into();
    question.content = "Rust 端续写".into();
    question.timestamp = chat.updated_at + 1;
    let mut answer = chat.messages[1].clone();
    answer.id = "rs-answer".into();
    answer.content = "Rust 端回答".into();
    answer.response_text = Some("Rust 端回答".into());
    answer.timestamp = question.timestamp + 1;
    chat.updated_at = answer.timestamp;
    chat.messages.extend([question, answer]);
    chat.routing_snapshot = Some(PortableRoute {
        name: "Rust 路由".into(),
        primary: PortableRouteTarget {
            connection_fingerprint: "a".repeat(64),
            model_id: "workbuddy/fixture".into(),
        },
        standby: None,
        group_alternates: Some(vec!["c".repeat(64), "b".repeat(64)]),
    });
    let output = encode_copies(
        &preview.chats,
        1_770_000_000_000,
        "abcd0000000000000000000000000000",
    )
    .unwrap();
    // Closing stdin is the message boundary. The other direction compares every original
    // message and attachment-free citation, not just counts or successful parsing.
    legacy.stdin.take().unwrap().write_all(&output).unwrap();
    assert!(legacy.wait().unwrap().success(), "legacy merge failed");
}
