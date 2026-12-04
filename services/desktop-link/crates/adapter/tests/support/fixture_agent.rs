//! Offline fixture only. Never included in a product Profile or compatibility numerator.
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::{Mutex, OnceLock};
static RPC_TRACE: OnceLock<Mutex<std::fs::File>> = OnceLock::new();
fn trace(direction: &str, value: &Value) {
    if let Some(file) = RPC_TRACE.get() {
        let mut file = file.lock().unwrap();
        writeln!(file, "{}", json!({"direction":direction,"message":value})).unwrap();
        file.flush().unwrap();
    }
}
fn emit(value: Value) {
    trace("from_fixture", &value);
    println!("{value}");
    io::stdout().flush().unwrap();
}
fn configs(model: &str, effort: &str) -> Value {
    json!({"configOptions":[
        {"id":"model","name":"Model","category":"model","type":"select","currentValue":model,"options":[{"value":"fixture/model-a","name":"Offline A"},{"value":"fixture/model-b","name":"Offline B"}]},
        {"id":"effort","name":"Reasoning","category":"thought_level","type":"select","currentValue":effort,"options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"}]}
    ]})
}
fn main() {
    let arguments: Vec<_> = std::env::args().collect();
    let exit_on_turn_list = arguments.iter().any(|value| value == "--exit-on-turn-list");
    let acp_init_version = arguments
        .windows(2)
        .find(|pair| pair[0] == "--acp-initialize-version")
        .map(|pair| pair[1].as_str());
    if let Some(index) = arguments.iter().position(|value| value == "--rpc-trace") {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(arguments.get(index + 1).expect("fixture trace path"))
            .unwrap();
        RPC_TRACE.set(Mutex::new(file)).unwrap();
    }
    #[cfg(windows)]
    {
        let args: Vec<_> = std::env::args().collect();
        if args.get(1).is_some_and(|v| v == "--supervision-idle") {
            loop {
                std::thread::park();
            }
        }
        if args.get(1).is_some_and(|v| v == "--supervision-probe") {
            let _job =
                desktop_link_adapter::supervision::ManagedJob::join_current_process().unwrap();
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            use std::os::windows::process::CommandExt;
            let child = command
                .arg("--supervision-idle")
                .creation_flags(0x08000000)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            std::fs::write(&args[2], format!("{}", child.id())).unwrap();
            loop {
                std::thread::park();
            }
        }
    }
    let mut model = "fixture/model-a".to_owned();
    let mut effort = "medium".to_owned();
    let unapplied = std::env::args().any(|a| a == "--setter-unapplied");
    let mut held: Option<Value> = None;
    let mut scenario = String::new();
    let mut matrix_turn = 0;
    let mut native_turn = "fixture-turn".to_owned();
    let mut project_directory: Option<std::path::PathBuf> = None;
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let v: Value = serde_json::from_str(&line).unwrap();
        trace("to_fixture", &v);
        let id = v["id"].clone();
        if v.get("method").is_none() {
            if id == "fixture-native-permission" && scenario == "fixture:native-approval-long" {
                assert_eq!(v["result"]["decision"], "accept");
                emit(
                    json!({"method":"serverRequest/resolved","params":{"threadId":"fixture-thread","requestId":id}}),
                );
                emit(
                    json!({"method":"item/commandExecution/outputDelta","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-command","delta":"Independent offline command has entered execution.\n"}}),
                );
                // A marker in this disposable fixture project controls completion;
                // a slow test host cannot race its >15-second running assertion.
                let marker = project_directory
                    .as_ref()
                    .unwrap()
                    .join("approval-command-complete");
                while !marker.is_file() {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                emit(
                    json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":"fixture-turn","item":{"id":"fixture-command","type":"commandExecution","status":"completed","exitCode":0}}}),
                );
                emit(
                    json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"completed"}}}),
                );
            }
            if id == "fixture-permission" && scenario != "fixture:approval-unapplied" {
                emit(
                    json!({"method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"tool_call_update","toolCallId":"fixture-tool","status":"completed"}}}),
                );
                if let Some(prompt) = held.take() {
                    emit(json!({"id":prompt,"result":{"stopReason":"end_turn"}}));
                }
            }
            if id == "fixture-question" {
                let key = serde_json::to_string(&id).unwrap();
                let question = format!(
                    "question-{}",
                    hex::encode(desktop_link_protocol::hash(
                        b"IsleMind/desktop-link/question-id/v1",
                        key.as_bytes()
                    ))
                );
                emit(json!({"method":"fixture/questionApplied","params":{"questionId":question}}));
                if let Some(prompt) = held.take() {
                    emit(json!({"id":prompt,"result":{"stopReason":"end_turn"}}));
                }
            }
            continue;
        }
        match v["method"].as_str().unwrap_or("") {
            "initialize" => {
                let mut result = json!({"agentCapabilities":{}});
                match acp_init_version {
                    Some("missing") => {}
                    Some(value) => result["protocolVersion"] = serde_json::from_str(value).unwrap(),
                    None => result["protocolVersion"] = json!(1),
                }
                emit(json!({"id":id,"result":result}));
            }
            "initialized" => {}
            "session/new" => {
                let mut r = configs(&model, &effort);
                r["sessionId"] = json!("fixture-session");
                emit(json!({"id":id,"result":r}));
            }
            "thread/start" => {
                project_directory = Some(v["params"]["cwd"].as_str().unwrap().into());
                emit(
                    json!({"id":id,"result":{"thread":{"id":"fixture-thread"},"model":model,"modelProvider":"fixture","reasoningEffort":effort}}),
                );
            }
            "thread/read" => {
                assert_eq!(v["params"]["includeTurns"], false);
                let thread = v["params"]["threadId"].as_str().unwrap();
                if thread != "fixture-read-hold" {
                    emit(
                        json!({"id":id,"result":{"thread":{"id":thread,"status":{"type":"idle"},"turns":[]}}}),
                    );
                }
            }
            "thread/turns/list" => {
                assert_eq!(v["params"]["limit"], 20);
                assert_eq!(v["params"]["sortDirection"], "desc");
                assert_eq!(v["params"]["itemsView"], "notLoaded");
                if exit_on_turn_list {
                    std::process::exit(37);
                }
                if v["params"]["threadId"] != "fixture-turn-hold" {
                    emit(json!({"id":id,"result":{"data":[{
                        "id":"original-turn","status":"completed","items":[],"itemsView":"notLoaded"
                    }],"nextCursor":null}}));
                }
            }
            "model/list" => emit(
                json!({"id":id,"result":{"data":[{"model":"fixture/model-a","displayName":"Offline A","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"medium"}]},{"model":"fixture/model-b","displayName":"Offline B","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}],"nextCursor":null}}),
            ),
            "session/set_config_option" => {
                if !unapplied && v["params"]["configId"] == "model" {
                    model = v["params"]["value"].as_str().unwrap().into();
                }
                if !unapplied && v["params"]["configId"] == "effort" {
                    effort = v["params"]["value"].as_str().unwrap().into();
                }
                emit(json!({"id":id,"result":configs(&model, &effort)}));
            }
            "session/prompt" => {
                let text = v["params"]["prompt"][0]["text"].as_str().unwrap();
                if text == "fixture:crash" {
                    std::process::exit(37);
                }
                if text == "fixture:malformed" {
                    println!("invalid JSON response");
                    io::stdout().flush().unwrap();
                    continue;
                }
                if text == "fixture:foreign-update" {
                    emit(
                        json!({"method":"session/update","params":{"sessionId":"unowned-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"must never become attributable output"}}}}),
                    );
                    continue;
                }
                if text == "fixture:hold" {
                    emit(
                        json!({"method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Offline turn is waiting."}}}}),
                    );
                    held = Some(id);
                    continue;
                }
                if matches!(text, "fixture:approval" | "fixture:approval-unapplied") {
                    held = Some(id);
                    scenario = text.into();
                    emit(
                        json!({"jsonrpc":"2.0","id":"fixture-permission","method":"session/request_permission","params":{"sessionId":"fixture-session","toolCall":{"toolCallId":"fixture-tool","kind":"read","title":"Inspect an offline fixture","rawInput":{"fixturePresentation":{"reason":"Offline permission contract test; no tool is executed.","effects":["Read synthetic data"]}}},"options":[{"optionId":"fixture-allow","kind":"allow_once"},{"optionId":"fixture-deny","kind":"reject_once"}]}}),
                    );
                    continue;
                }
                if text == "fixture:question" {
                    held = Some(id);
                    emit(
                        json!({"id":"fixture-question","method":"item/tool/requestUserInput","params":{"threadId":"fixture-session","questions":[{"id":"choice","question":"Choose an offline fixture","isOther":false,"isSecret":false,"options":[{"label":"A"},{"label":"B"}]}]}}),
                    );
                    continue;
                }
                emit(
                    json!({"method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":format!("Offline response using {model}")}}}}),
                );
                emit(json!({"id":id,"result":{"stopReason":"end_turn"}}));
            }
            "session/cancel" => {
                if let Some(id) = held.take() {
                    emit(json!({"id":id,"result":{"stopReason":"cancelled"}}));
                }
            }
            "turn/start" => {
                let text = v["params"]["input"][0]["text"].as_str().unwrap_or("");
                scenario = text.to_owned();
                if text == "fixture:unknown-observation" {
                    emit(
                        json!({"id":id,"error":{"code":-32000,"message":"isolated fixture outcome is unknown"}}),
                    );
                    continue;
                }
                if text.starts_with("fixture:stop-matrix-") {
                    matrix_turn += 1;
                    native_turn = format!("fixture-matrix-turn-{matrix_turn}");
                }
                if text == "fixture:crash" {
                    std::process::exit(37);
                }
                emit(
                    json!({"id":id,"result":{"turn":{"id":native_turn,"status":"inProgress","items":[]}}}),
                );
                emit(
                    json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":native_turn,"itemId":"fixture-item","delta":"Offline native response"}}),
                );
                if text == "fixture:native-approval-long" {
                    // Codex starts the item before asking for permission. This is not
                    // evidence that an eventual approval answer was applied.
                    emit(
                        json!({"method":"item/started","params":{"threadId":"fixture-thread","turnId":"fixture-turn","item":{"id":"fixture-command","type":"commandExecution","status":"inProgress"}}}),
                    );
                    emit(
                        json!({"id":"fixture-native-permission","method":"item/commandExecution/requestApproval","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-command","command":"Independent offline fixture waits for explicit completion; no local command is executed","cwd":"/offline/project","startedAtMs":1}}),
                    );
                    continue;
                }
                if matches!(
                    text,
                    "fixture:hold"
                        | "fixture:complete-during-stop"
                        | "fixture:stop-matrix-hold"
                        | "fixture:stop-matrix-ack-only"
                        | "fixture:stop-matrix-overlap"
                        | "fixture:stop-matrix-complete-before-ack"
                ) {
                    held = Some(id);
                    continue;
                }
                emit(
                    json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":native_turn,"status":"completed"}}}),
                );
            }
            "turn/interrupt" => {
                assert_eq!(v["params"]["turnId"], native_turn);
                if scenario == "fixture:stop-matrix-overlap" {
                    let marker = project_directory
                        .as_ref()
                        .unwrap()
                        .join("stop-overlap-complete");
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                    while !marker.is_file() {
                        assert!(
                            std::time::Instant::now() < deadline,
                            "timed out waiting for stop-overlap-complete marker"
                        );
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                }
                if scenario == "fixture:stop-matrix-complete-before-ack" {
                    assert!(held.take().is_some());
                    emit(
                        json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":native_turn,"status":"completed"}}}),
                    );
                    emit(json!({"id":id,"result":{}}));
                    continue;
                }
                emit(json!({"id":id,"result":{}}));
                if scenario == "fixture:stop-matrix-ack-only" {
                    continue;
                }
                if held.take().is_some() {
                    emit(
                        json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":native_turn,"status":if scenario == "fixture:complete-during-stop" { "completed" } else { "interrupted" }}}}),
                    );
                }
            }
            "turn/steer" => emit(json!({"id":id,"result":{"turnId":"fixture-turn"}})),
            _ => {
                if !id.is_null() {
                    emit(
                        json!({"id":id,"error":{"code":-32601,"message":"fixture method unsupported"}}),
                    );
                }
            }
        }
    }
}
