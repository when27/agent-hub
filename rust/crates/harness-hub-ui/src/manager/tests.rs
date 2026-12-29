use super::client::{self, Call, Reply};
use super::process::{self, LineEvent, ProcessEvent, Ready, Settings};
use super::state::{
    ButtonId, ConfirmKind, Dialog, ManagerState, Page, Phase, Status, mode_name, normalize_mode,
};
use super::view;
use super::{ManagerApp, Mode, Resources, choose_mode};
use crate::shell::tests::{assert_has, assert_lacks, key_press, pointer_button};
use eframe::egui;
use serde_json::{Value, json};
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const HIDDEN: &str = "[hidden]";

struct TempDir {
    path: PathBuf,
}
impl TempDir {
    fn new(name: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "agent-hub-manager-test-{}-{}-{name}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
    fn path(&self) -> &Path {
        &self.path
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn ok(body: Value) -> Result<Reply, String> {
    Ok(Reply {
        status: 200,
        body: Some(body),
    })
}
fn call_for(state: &mut ManagerState, button: ButtonId, now_ms: f64) -> Call {
    assert!(state.click(button, now_ms), "{button:?}");
    last_call(state)
}
fn reply_ok(state: &mut ManagerState, now_ms: f64, call: Call, body: Value) {
    state.on_reply(now_ms, call.id, ok(body));
}
fn reply_result(state: &mut ManagerState, now_ms: f64, call: Call, result: Result<Reply, String>) {
    state.on_reply(now_ms, call.id, result);
}
fn confirm_kind(state: &ManagerState) -> Option<ConfirmKind> {
    match state.dialog {
        Some(Dialog::Confirm(kind)) => Some(kind),
        _ => None,
    }
}
fn switch_value(state: &ManagerState, field: &str) -> bool {
    let status = state.status.as_ref().expect("status");
    match field {
        "notifications" => status.notifications,
        "autoLaunch" => status.auto_launch,
        "autoUpdate" => status.auto_update,
        _ => panic!("unknown switch {field}"),
    }
}

#[test]
fn mode_choice_handles_flags_exe_name_and_settings_path() {
    let dir = std::env::temp_dir();
    let exe = dir.join("harness-hub-ui.exe");
    let launcher_settings = dir.join("Agent Hub Manager.json");
    assert_eq!(
        choose_mode(&[OsString::from("--version")], &exe),
        Mode::VersionOnly
    );
    assert_eq!(
        choose_mode(
            &[OsString::from("--version"), OsString::from("extra")],
            &exe
        ),
        Mode::HarnessHub
    );
    let file = PathBuf::from("settings.json");
    assert_eq!(
        choose_mode(
            &[OsString::from("--manager"), file.clone().into_os_string()],
            &exe
        ),
        Mode::Manager(file)
    );
    assert_eq!(
        choose_mode(&[OsString::from("--manager")], &exe),
        Mode::HarnessHub
    );
    assert_eq!(
        choose_mode(
            &[
                OsString::from("--manager"),
                OsString::from("a"),
                OsString::from("b")
            ],
            &exe
        ),
        Mode::HarnessHub
    );
    assert_eq!(choose_mode(&[], &exe), Mode::HarnessHub);
    assert_eq!(
        choose_mode(&[OsString::from("--window")], &exe),
        Mode::HarnessHub
    );
    assert_eq!(
        choose_mode(&[OsString::from("--window"), OsString::from("extra")], &exe),
        Mode::HarnessHub
    );
    assert_eq!(
        choose_mode(&[OsString::from("--other")], &exe),
        Mode::HarnessHub
    );
    for name in [
        "Agent Hub Manager.exe",
        "agent hub manager.EXE",
        "Agent Hub Manager.Exe",
        "Agent Hub Manager",
        "Agent Hub Manager 2.exe",
    ] {
        let stem = if name.to_ascii_lowercase().ends_with(".exe") {
            &name[..name.len() - 4]
        } else {
            name
        };
        assert_eq!(
            choose_mode(&[], &dir.join(name)),
            Mode::Manager(dir.join(format!("{stem}.json")))
        );
        assert_eq!(
            choose_mode(&[OsString::from("--window")], &dir.join(name)),
            Mode::HarnessHub,
            "--window with {name}"
        );
    }
    for name in [
        "Harness Hub.exe",
        "harness hub.EXE",
        "Harness Hub 2.exe",
        "Harness Hub",
    ] {
        assert_eq!(
            choose_mode(&[], &dir.join(name)),
            Mode::Launcher(launcher_settings.clone()),
            "no arguments with {name}"
        );
        assert_eq!(
            choose_mode(&[OsString::from("--window")], &dir.join(name)),
            Mode::HarnessHub,
            "--window with {name}"
        );
    }
}

#[test]
fn mode_choice_handles_unix_paths_bundles_and_process_serial() {
    let bundle = PathBuf::from("/Users/me/Applications/Harness Hub.app/Contents/MacOS/Harness Hub");
    assert_eq!(
        choose_mode(&[], &bundle),
        Mode::Launcher(bundle.with_file_name("Agent Hub Manager.json"))
    );
    let manager = PathBuf::from(
        "/Users/me/Applications/Agent Hub Manager.app/Contents/MacOS/Agent Hub Manager",
    );
    assert_eq!(
        choose_mode(&[], &manager),
        Mode::Manager(manager.with_file_name("Agent Hub Manager.json"))
    );
    let linux = PathBuf::from("/home/me/.local/share/agent-hub/app/Harness Hub");
    assert_eq!(
        choose_mode(&[], &linux),
        Mode::Launcher(linux.with_file_name("Agent Hub Manager.json"))
    );
    let linux_manager = PathBuf::from("/home/me/.local/share/agent-hub/app/Agent Hub Manager");
    assert_eq!(
        choose_mode(&[], &linux_manager),
        Mode::Manager(linux_manager.with_file_name("Agent Hub Manager.json"))
    );
    let psn = OsString::from("-psn_0_12345");
    assert_eq!(
        choose_mode(std::slice::from_ref(&psn), &manager),
        Mode::Manager(manager.with_file_name("Agent Hub Manager.json")),
        "Finder may pass a process serial number"
    );
    assert_eq!(
        choose_mode(std::slice::from_ref(&psn), &bundle),
        Mode::Launcher(bundle.with_file_name("Agent Hub Manager.json"))
    );
    assert_eq!(
        choose_mode(&[psn, OsString::from("--window")], &bundle),
        Mode::HarnessHub
    );
}

#[test]
fn launch_wait_polls_until_exit_or_deadline() {
    let far = Instant::now() + Duration::from_secs(30);
    let mut polls = 0;
    let result = process::wait_until(far, Duration::ZERO, || {
        polls += 1;
        if polls < 3 { None } else { Some(true) }
    });
    assert_eq!(result, Some(true));
    assert_eq!(polls, 3);

    let mut polls = 0;
    let result = process::wait_until(far, Duration::ZERO, || {
        polls += 1;
        Some(false)
    });
    assert_eq!(result, Some(false));
    assert_eq!(polls, 1);

    let expired = Instant::now();
    let timed_out: Option<bool> = process::wait_until(expired, Duration::ZERO, || None);
    assert_eq!(timed_out, None);
}

#[test]
fn settings_file_accepts_valid_paths_and_rejects_bad_files() {
    let dir = TempDir::new("settings");
    // Any program that exists will do. Windows sometimes refused to let the test write one of its own.
    let node = std::env::current_exe().unwrap();
    let root = dir.path().join("hub");
    fs::create_dir_all(&root).unwrap();
    let text = json!({
        "v": 1,
        "node": node.to_string_lossy(),
        "root": root.to_string_lossy(),
        "unknown": true
    })
    .to_string();
    let settings = Settings::parse(&text).expect("valid settings");
    assert_eq!(settings.node, node);
    assert_eq!(settings.root, root);
    let file = dir.path().join("Agent Hub Manager.json");
    fs::write(&file, &text).unwrap();
    assert_eq!(Settings::load(&file).expect("valid file"), settings);
    assert!(Settings::load(&dir.path().join("missing.json")).is_err());
    let relative = json!({"v":1,"node":"node.exe","root":root.to_string_lossy()}).to_string();
    assert!(Settings::parse(&relative).is_err());
    let missing = json!({"v":1,"node":node.to_string_lossy(),"root":dir.path().join("nope").to_string_lossy()}).to_string();
    assert!(Settings::parse(&missing).is_err());
    let wrong_version =
        json!({"v":2,"node":node.to_string_lossy(),"root":root.to_string_lossy()}).to_string();
    assert!(Settings::parse(&wrong_version).is_err());
    assert!(Settings::parse("{broken").is_err());
    let mut long = " ".repeat(process::MAX_SETTINGS_BYTES + 1);
    assert!(Settings::parse(&long).is_err());
    long.pop();
    let long_file = dir.path().join("long.json");
    fs::write(&long_file, " ".repeat(process::MAX_SETTINGS_BYTES + 1)).unwrap();
    assert!(Settings::load(&long_file).is_err());
}

#[test]
fn node_command_uses_the_absolute_node_path_from_settings() {
    let dir = TempDir::new("node-command");
    // Any program that exists will do. Windows sometimes refused to let the test write one of its own.
    let node = std::env::current_exe().unwrap();
    let root = dir.path().join("hub");
    fs::create_dir_all(&root).unwrap();
    let text = json!({
        "v": 1,
        "node": node.to_string_lossy(),
        "root": root.to_string_lossy()
    })
    .to_string();
    let settings = Settings::parse(&text).expect("valid settings");
    let command = process::node_command(&settings);
    assert_eq!(command.get_program(), settings.node.as_os_str());
    assert_eq!(command.get_current_dir(), Some(root.as_path()));
}

#[test]
fn line_parser_accepts_ready_and_rejects_bad_lines() {
    let valid = format!(r#"{{"type":"ready","origin":"http://127.0.0.1:4567","key":"{KEY}"}}"#);
    let parsed = process::parse_line(&valid).expect("valid ready");
    assert_eq!(
        parsed,
        LineEvent::Ready(Ready {
            origin: "http://127.0.0.1:4567".to_string(),
            key: KEY.to_string()
        })
    );
    let LineEvent::Ready(ready) = parsed else {
        unreachable!();
    };
    let debug = format!("{ready:?}");
    assert!(debug.contains("http://127.0.0.1:4567"));
    assert!(!debug.contains(KEY), "key leaked in Debug: {debug}");
    assert!(debug.contains("hidden"));
    for origin in [
        "http://127.0.0.1:0",
        "http://127.0.0.1:65536",
        "http://127.0.0.1:99999",
        "http://127.0.0.1:abc",
        "http://127.0.0.1:",
        "http://127.0.0.1:0123",
        "http://localhost:4567",
        "https://127.0.0.1:4567",
        "http://127.0.0.2:4567",
    ] {
        let line = format!(r#"{{"type":"ready","origin":"{origin}","key":"{KEY}"}}"#);
        assert!(process::parse_line(&line).is_none(), "bad origin: {origin}");
    }
    for key in [
        "a".repeat(63),
        "a".repeat(65),
        "A".repeat(64),
        "g".repeat(64),
        String::new(),
    ] {
        let line = format!(r#"{{"type":"ready","origin":"http://127.0.0.1:4567","key":"{key}"}}"#);
        assert!(process::parse_line(&line).is_none());
    }
    assert!(process::parse_line("{broken").is_none());
    assert!(process::parse_line(r#"{"type":"other"}"#).is_none());
    assert!(process::parse_line(r#"{"type":"ready"}"#).is_none());
    assert_eq!(
        process::parse_line(r#"{"type":"running"}"#),
        Some(LineEvent::Running)
    );
    assert_eq!(
        process::parse_line(r#"{"type":"raise"}"#),
        Some(LineEvent::Raise)
    );
    assert_eq!(
        process::parse_line(r#"{"type":"error","message":"Could not start."}"#),
        Some(LineEvent::Error("Could not start.".to_string()))
    );
    let long = format!(
        r#"{{"type":"error","message":"{}"}}"#,
        "x".repeat(process::MAX_LINE_BYTES)
    );
    assert!(long.len() > process::MAX_LINE_BYTES);
    assert!(process::parse_line(&long).is_none());
    assert!(process::valid_origin("http://127.0.0.1:1"));
    assert!(process::valid_origin("http://127.0.0.1:65535"));
    assert!(process::is_lower_hex(KEY, 64));
    assert!(process::is_cleanup_plan_id(&"a".repeat(64)));
    assert!(!process::is_cleanup_plan_id(&"A".repeat(64)));
}

fn status_json(first_run: bool) -> Value {
    json!({
        "notifications": true,
        "autoLaunch": false,
        "autoUpdate": false,
        "app": {"supported": true, "installed": false},
        "firstRun": first_run,
        "packaged": false,
        "version": "0.7.1",
        "platform": "win32",
        "projectsDir": "C:\\Projects",
        "runtimeMode": {
            "requested": "auto",
            "window": {"effective": "native", "fallback": false},
            "search": {"effective": "native", "fallback": false},
            "rust": {"window": {"available": true}, "search": {"available": true}},
            "env": {"nativeDisabled": false, "uiOverride": false, "searchOverride": false}
        },
        "clients": [
            {"id": "claude", "title": "Claude Code", "installed": true, "canInstall": true, "docs": "https://example.com/claude", "signIn": "claude"},
            {"id": "codex", "title": "Codex", "installed": false, "canInstall": true, "docs": "https://example.com/codex", "signIn": "codex"},
            {"id": "gemini", "title": "Gemini", "installed": false, "canInstall": false, "docs": "https://example.com/gemini", "signIn": "gemini"}
        ]
    })
}
fn boot_status(state: &mut ManagerState, status: Value) {
    let boot = state.take_outbox();
    assert_eq!(boot.len(), 1);
    assert_eq!(boot[0].payload, json!({"action":"status"}));
    state.on_reply(0.0, boot[0].id, ok(status));
}
fn ready_state_with(status: Value) -> ManagerState {
    let mut state = ManagerState::new();
    state.on_ready();
    boot_status(&mut state, status);
    state
}
fn idle_state() -> ManagerState {
    let mut state = ready_state_with(status_json(true));
    state.show_setup = false;
    state.take_outbox();
    state
}

#[test]
fn rea_check_asks_for_the_read_only_check_action() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::ReaCheck, 0.0);
    assert_eq!(call.payload, json!({"action":"rea","reaAction":"check"}));
    assert!(
        state
            .progress_text(0.0)
            .unwrap()
            .starts_with("Checking for Reverse Engineer Anything (REA) updates")
    );
}
fn last_call(state: &mut ManagerState) -> Call {
    let calls = state.take_outbox();
    assert_eq!(calls.len(), 1, "expected one queued call: {calls:?}");
    calls.into_iter().next().unwrap()
}
fn settle_refresh(state: &mut ManagerState, now_ms: f64) {
    let call = last_call(state);
    assert_eq!(call.payload, json!({"action":"status"}));
    reply_ok(state, now_ms, call, status_json(false));
}
fn cleanup_preview(plan_id: &str, items: &[&str]) -> Value {
    let mut events: Vec<Value> = items
        .iter()
        .map(
            |message| json!({"id":"cleanup","message":message,"status":"planned","planId":plan_id}),
        )
        .collect();
    events.push(json!({"id":"manager","message":"Checked","status":"info"}));
    Value::Array(events)
}

#[test]
fn status_parses_defensively_and_builds_runtime_sentences() {
    let status = Status::parse(&status_json(false));
    assert!(status.notifications);
    assert!(!status.auto_launch);
    assert!(!status.auto_update);
    assert!(Status::parse(&json!({"autoUpdate": true})).auto_update);
    assert!(status.app_supported);
    assert!(!status.app_installed);
    assert_eq!(status.version, "0.7.1");
    assert_eq!(status.platform, "win32");
    assert_eq!(status.projects_dir, "C:\\Projects");
    assert_eq!(status.clients.len(), 3);
    assert_eq!(status.clients[1].id, "codex");
    assert!(status.clients[1].can_install);
    assert!(!status.clients[2].can_install);
    let runtime = status.runtime.as_ref().expect("runtime");
    assert_eq!(runtime.requested, "auto");
    assert_eq!(
        runtime.effective,
        "Effective state: Rust native window + Rust native search."
    );
    assert_eq!(runtime.unavailable, None);
    let empty = Status::parse(&json!({}));
    assert!(!empty.first_run);
    assert!(empty.platform.is_empty());
    assert!(empty.clients.is_empty());
    assert!(empty.runtime.is_none());
    let wrong = Status::parse(&json!({
        "notifications": "yes",
        "clients": [{"id": 1}, "bad", {"id": "ok"}],
        "runtimeMode": {"requested": "nonsense", "window": 4, "env": []}
    }));
    assert!(!wrong.notifications);
    assert_eq!(wrong.clients.len(), 1);
    assert_eq!(wrong.runtime.expect("runtime").requested, "auto");

    let fallback = Status::parse(&json!({
        "runtimeMode": {
            "requested": "js",
            "window": {"effective": "browser", "fallback": true},
            "search": {"effective": "js", "fallback": true},
            "rust": {"window": {"available": false, "platformSupported": true}, "search": {"available": false}},
            "env": {"nativeDisabled": false, "uiOverride": false, "searchOverride": false}
        }
    }));
    let runtime = fallback.runtime.expect("runtime");
    assert_eq!(runtime.requested, "js");
    assert_eq!(
        runtime.effective,
        "Effective state: browser window + JavaScript search. Missing Rust components fall back to JavaScript and the browser."
    );
    assert_eq!(
        runtime.unavailable.as_deref(),
        Some(
            "Rust components unavailable (native window: native window file not installed; native search: platform not supported). Rust requests fall back to the browser or JavaScript until the native files are installed."
        )
    );
    let disabled = Status::parse(&json!({
        "runtimeMode": {"requested": "rust", "window": {"effective": "browser", "fallback": true},
            "search": {"effective": "js"}, "env": {"nativeDisabled": true}}
    }));
    assert!(
        disabled
            .runtime
            .unwrap()
            .effective
            .ends_with("AGENT_HUB_NATIVE=0 forces the JavaScript variant.")
    );
    let overridden = Status::parse(&json!({
        "runtimeMode": {"window": {"effective": "browser"}, "search": {"effective": "js"},
            "rust": {"window": {"available": false, "override": true}, "search": {"available": false, "override": true}},
            "env": {"uiOverride": true, "searchOverride": true}}
    }));
    let runtime = overridden.runtime.unwrap();
    assert!(
        runtime
            .effective
            .contains("override wins for that component.")
    );
    assert!(
        runtime
            .unavailable
            .unwrap()
            .contains("AGENT_HUB_NATIVE_UI path is not usable")
    );
    assert_eq!(mode_name("auto"), "Auto");
    assert_eq!(mode_name("js"), "JavaScript");
    assert_eq!(mode_name("rust"), "Rust");
    assert_eq!(normalize_mode("other"), "auto");
}

#[test]
fn ready_requests_status_then_auto_doctor_and_polls_progress() {
    let mut state = ManagerState::new();
    state.on_ready();
    assert_eq!(state.phase, Phase::Ready);
    let boot = state.take_outbox();
    assert_eq!(boot.len(), 1);
    assert_eq!(boot[0].payload, json!({"action":"status"}));
    state.on_reply(100.0, boot[0].id, ok(status_json(false)));
    let doctor = last_call(&mut state);
    assert_eq!(doctor.payload, json!({"action":"doctor"}));
    assert!(
        state
            .progress_text(100.0)
            .unwrap()
            .starts_with("Checking installation · 0:")
    );
    assert!(!state.controls_enabled());
    assert!(!state.click(ButtonId::CheckUpdate, 200.0));
    assert!(
        state.take_outbox().is_empty(),
        "busy state must ignore clicks"
    );
    assert!(state.progress_text(1100.0).unwrap().ends_with("0:01"));
    state.tick(1599.0);
    assert!(state.take_outbox().is_empty());
    state.tick(1600.0);
    let poll = last_call(&mut state);
    assert_eq!(poll.payload, json!({"action":"progress"}));
    reply_ok(
        &mut state,
        1600.0,
        poll,
        json!({"progress":{"step":"Installing","elapsedMs":5000}}),
    );
    assert_eq!(
        state.progress_text(1600.0).as_deref(),
        Some("Installing · 0:05")
    );
    assert_eq!(
        state.progress_text(2600.0).as_deref(),
        Some("Installing · 0:06")
    );
    state.on_reply(
        1700.0,
        doctor.id,
        Err("Could not reach the manager.".to_string()),
    );
    assert!(state.controls_enabled());
    assert_eq!(state.error.as_deref(), Some("Could not reach the manager."));
    assert_eq!(state.results_title, "Action stopped");
    let doctor = call_for(&mut state, ButtonId::Doctor, 2000.0);
    reply_ok(
        &mut state,
        2100.0,
        doctor,
        json!([{"id":"claude","message":"Ready","status":"info"}]),
    );
    assert_eq!(state.results_title, "Installation report");
    assert_eq!(state.events.len(), 1);
    let refresh = last_call(&mut state);
    assert_eq!(refresh.payload, json!({"action":"status"}));
    assert!(
        !state.controls_enabled(),
        "controls stay disabled until refresh"
    );
    reply_ok(&mut state, 2200.0, refresh, status_json(false));
    assert!(state.controls_enabled());
}

#[test]
fn status_poll_errors_are_ignored_and_409_reports_busy() {
    let mut state = idle_state();
    let action = call_for(&mut state, ButtonId::Doctor, 0.0);
    state.tick(1500.0);
    let poll = last_call(&mut state);
    assert_eq!(poll.payload, json!({"action":"progress"}));
    state.on_reply(
        1500.0,
        poll.id,
        Err("Could not reach the manager.".to_string()),
    );
    assert!(!state.controls_enabled());
    assert!(state.error.is_none());
    reply_result(
        &mut state,
        1501.0,
        action,
        Ok(Reply {
            status: 409,
            body: None,
        }),
    );
    assert!(state.controls_enabled());
    assert_eq!(
        state.error.as_deref(),
        Some("Another action is already running.")
    );
    assert_eq!(state.results_title, "Action stopped");
    assert!(state.progress_text(1501.0).is_none());
}

#[test]
fn late_progress_from_an_earlier_action_is_ignored_and_one_poll_stays_outstanding() {
    let mut state = idle_state();
    let first = call_for(&mut state, ButtonId::Doctor, 0.0);
    state.tick(1600.0);
    let old_poll = last_call(&mut state);
    assert_eq!(old_poll.payload, json!({"action":"progress"}));
    state.tick(1700.0);
    state.tick(3200.0);
    assert!(state.take_outbox().is_empty(), "one poll stays outstanding");
    reply_ok(&mut state, 1600.0, first, json!([]));
    let refresh = last_call(&mut state);
    assert_eq!(refresh.payload, json!({"action":"status"}));
    reply_ok(&mut state, 1601.0, refresh, status_json(false));
    let second = call_for(&mut state, ButtonId::CheckUpdate, 1700.0);
    assert_eq!(second.payload, json!({"action":"check"}));
    reply_ok(
        &mut state,
        1702.0,
        old_poll,
        json!({"progress":{"step":"Old step","elapsedMs":9000}}),
    );
    assert_eq!(
        state.progress_text(1700.0).as_deref(),
        Some("Checking for updates · 0:00")
    );
}

#[test]
fn progress_polls_use_progress_action_and_validate_step_and_elapsed() {
    let mut state = idle_state();
    assert_eq!(
        call_for(&mut state, ButtonId::Doctor, 0.0).payload,
        json!({"action":"doctor"})
    );
    state.tick(1500.0);
    let poll = last_call(&mut state);
    assert_eq!(poll.payload, json!({"action":"progress"}));
    reply_ok(
        &mut state,
        1500.0,
        poll,
        json!({"progress":{"step":"","elapsedMs":5000}}),
    );
    assert_eq!(
        state.progress_text(1500.0).as_deref(),
        Some("Checking installation · 0:01")
    );
    state.tick(3000.0);
    let poll = last_call(&mut state);
    reply_ok(
        &mut state,
        3000.0,
        poll,
        json!({"progress":{"step":"Installing","elapsedMs":-5}}),
    );
    assert_eq!(
        state.progress_text(3000.0).as_deref(),
        Some("Installing · 0:03")
    );
    state.tick(4500.0);
    let poll = last_call(&mut state);
    reply_ok(&mut state, 4500.0, poll, json!({"progress":null}));
    assert_eq!(
        state.progress_text(4500.0).as_deref(),
        Some("Installing · 0:04")
    );
    state.tick(6000.0);
    let poll = last_call(&mut state);
    reply_ok(
        &mut state,
        6000.0,
        poll,
        json!({"progress":{"step":"Done","elapsedMs":12000}}),
    );
    assert_eq!(state.progress_text(6000.0).as_deref(), Some("Done · 0:12"));
}

#[test]
fn repaint_schedule_targets_the_next_second_or_poll() {
    let mut state = idle_state();
    assert!(state.repaint_after(0.0).is_none());
    assert!(state.click(ButtonId::Doctor, 1000.0));
    for (now, ms) in [(1000.0, 1000), (1500.0, 500), (1900.0, 100), (2400.0, 100)] {
        assert_eq!(
            state.repaint_after(now).map(|d| d.as_millis()),
            Some(ms),
            "{now}"
        );
    }
}

#[test]
fn controls_wait_for_refresh_and_only_the_newest_status_reply_applies() {
    let mut state = idle_state();
    let doctor = call_for(&mut state, ButtonId::Doctor, 0.0);
    reply_ok(&mut state, 1.0, doctor, json!([]));
    assert!(
        !state.controls_enabled(),
        "controls wait for the post-action status"
    );
    let refresh = last_call(&mut state);
    assert_eq!(refresh.payload, json!({"action":"status"}));
    assert!(!state.click(ButtonId::Ask(ConfirmKind::Update), 2.0));
    assert!(state.take_outbox().is_empty());
    reply_ok(&mut state, 3.0, refresh, status_json(false));
    assert!(state.controls_enabled());
    state.variant_choice = "rust".to_string();
    state.request_status();
    let older = last_call(&mut state);
    state.request_status();
    let newer = last_call(&mut state);
    let mut old_status = status_json(false);
    old_status["notifications"] = json!(false);
    let mut new_status = status_json(false);
    new_status["autoLaunch"] = json!(true);
    reply_ok(&mut state, 4.0, older, old_status);
    assert!(state.status.as_ref().unwrap().notifications);
    assert!(!state.status.as_ref().unwrap().auto_launch);
    assert_eq!(
        state.variant_choice, "rust",
        "stale status must not reset the choice"
    );
    assert!(!state.controls_enabled());
    reply_ok(&mut state, 5.0, newer, new_status);
    assert!(state.status.as_ref().unwrap().auto_launch);
    assert_eq!(state.variant_choice, "auto");
    assert!(state.controls_enabled());
}

#[test]
fn switch_failures_restore_the_previous_value() {
    let failures = [
        Ok(Reply {
            status: 409,
            body: None,
        }),
        ok(json!({"error": "Nope"})),
        Err("Could not reach the manager.".to_string()),
    ];
    for (button, field) in [
        (ButtonId::Notifications(false), "notifications"),
        (ButtonId::AutoLaunch(true), "autoLaunch"),
        (ButtonId::AutoUpdate(true), "autoUpdate"),
    ] {
        for failure in &failures {
            let mut state = idle_state();
            let before = switch_value(&state, field);
            let call = call_for(&mut state, button, 0.0);
            assert_eq!(switch_value(&state, field), !before);
            reply_result(&mut state, 1.0, call, failure.clone());
            assert_eq!(switch_value(&state, field), before);
            assert!(state.error.is_some());
            assert!(state.controls_enabled());
        }
    }
}

#[test]
fn an_answer_of_the_wrong_kind_ends_the_wait_with_an_error() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Doctor, 0.0);
    reply_ok(&mut state, 0.0, call, json!({"version": "0.7.1"}));
    assert!(state.controls_enabled(), "the action is over");
    assert_eq!(
        state.error.as_deref(),
        Some("The manager sent an invalid answer.")
    );
    let mut state = ManagerState::new();
    state.on_ready();
    let call = last_call(&mut state);
    assert!(state.is_loading());
    reply_ok(&mut state, 0.0, call, json!([]));
    assert!(!state.is_loading(), "the window leaves its start screen");
    assert!(state.error.is_some());
}

#[test]
fn changing_actions_ask_first_cancel_reopen_and_send_only_after_confirm() {
    let cases = [
        (
            ConfirmKind::Update,
            "Apply update?",
            "Apply update",
            "update",
        ),
        (
            ConfirmKind::Install,
            "Install integrations?",
            "Install",
            "install",
        ),
        (
            ConfirmKind::Repair,
            "Repair integrations?",
            "Repair",
            "repair",
        ),
        (
            ConfirmKind::Rollback,
            "Roll back the last change?",
            "Roll back",
            "rollback",
        ),
        (
            ConfirmKind::Uninstall,
            "Uninstall integrations?",
            "Uninstall",
            "uninstall",
        ),
    ];
    for (kind, question, label, action) in cases {
        let mut state = idle_state();
        state.keep_local = true;
        state.include_embeddings = true;
        assert!(state.click(ButtonId::Ask(kind), 10.0));
        assert_eq!(confirm_kind(&state), Some(kind));
        assert!(kind.question().contains(question));
        assert!(
            kind.question()
                .ends_with(" This can change your local installation.")
        );
        assert_eq!(kind.confirm_label(), label);
        assert!(state.take_outbox().is_empty(), "no request before confirm");
        assert!(state.click(ButtonId::Cancel, 11.0));
        assert_eq!(state.dialog, None);
        assert!(state.take_outbox().is_empty());
        assert!(state.click(ButtonId::Ask(kind), 12.0));
        let call = call_for(&mut state, ButtonId::Confirm, 13.0);
        assert_eq!(call.payload["action"], action);
        if matches!(action, "update" | "install" | "repair") {
            assert_eq!(call.payload["local"], true);
            assert_eq!(call.payload["embeddings"], true);
        } else {
            assert_eq!(call.payload, json!({"action": action}));
        }
        assert!(!state.controls_enabled());
    }
    let mut state = idle_state();
    state.set_selected("codex", true);
    state.projects_input = "  /tmp/projects  ".to_string();
    state.meaning_search = true;
    assert!(state.click(ButtonId::SetupSubmit, 0.0));
    assert_eq!(confirm_kind(&state), Some(ConfirmKind::SetupAgents));
    assert!(state.click(ButtonId::Cancel, 1.0));
    assert_eq!(state.dialog, None);
    assert!(state.take_outbox().is_empty());
    assert!(state.click(ButtonId::SetupSubmit, 2.0));
    let call = call_for(&mut state, ButtonId::Confirm, 3.0);
    assert_eq!(
        call.payload,
        json!({"action":"setup","clients":["codex"],"projectsDir":"/tmp/projects","embeddings":true})
    );
}

#[test]
fn immediate_actions_send_the_contract_payload_without_a_question() {
    let cases = [
        (ButtonId::Doctor, json!({"action":"doctor"})),
        (ButtonId::CheckUpdate, json!({"action":"check"})),
        (
            ButtonId::PreviewUpdate,
            json!({"action":"update","dryRun":true,"local":false,"embeddings":false}),
        ),
        (ButtonId::Cleanup, json!({"action":"cleanup","dryRun":true})),
        (
            ButtonId::Notifications(true),
            json!({"action":"notifications","setting":"on"}),
        ),
        (
            ButtonId::Notifications(false),
            json!({"action":"notifications","setting":"off"}),
        ),
        (
            ButtonId::AutoLaunch(true),
            json!({"action":"autolaunch","setting":"on"}),
        ),
        (
            ButtonId::AutoLaunch(false),
            json!({"action":"autolaunch","setting":"off"}),
        ),
        (
            ButtonId::AutoUpdate(true),
            json!({"action":"autoupdate","setting":"on"}),
        ),
        (
            ButtonId::AutoUpdate(false),
            json!({"action":"autoupdate","setting":"off"}),
        ),
    ];
    for (button, payload) in cases {
        let mut state = idle_state();
        assert!(state.click(button, 0.0), "{button:?}");
        assert_eq!(state.dialog, None, "{button:?}");
        assert_eq!(last_call(&mut state).payload, payload, "{button:?}");
        assert!(!state.controls_enabled(), "{button:?}");
    }
    let mut preview = idle_state();
    preview.keep_local = true;
    preview.include_embeddings = true;
    assert!(preview.click(ButtonId::PreviewUpdate, 0.0));
    assert_eq!(
        last_call(&mut preview).payload,
        json!({"action":"update","dryRun":true,"local":true,"embeddings":true})
    );
    for mode in ["auto", "js", "rust"] {
        let mut state = idle_state();
        state.variant_choice = mode.to_string();
        let call = call_for(&mut state, ButtonId::Variant, 0.0);
        assert_eq!(state.dialog, None);
        assert_eq!(call.payload, json!({"action":"variant","setting":mode}));
    }
    for (input, payload) in [
        ("  ", json!({"action":"terminal"})),
        (
            "  C:\\Projects  ",
            json!({"action":"terminal","projectsDir":"C:\\Projects"}),
        ),
    ] {
        let mut state = idle_state();
        state.terminal_input = input.to_string();
        assert_eq!(
            call_for(&mut state, ButtonId::Terminal, 0.0).payload,
            payload
        );
    }
    for (installed, supported, payload) in [
        (
            false,
            true,
            Some(json!({"action":"app","setting":"install"})),
        ),
        (true, true, Some(json!({"action":"app","setting":"remove"}))),
        (false, false, None),
    ] {
        let mut state = idle_state();
        let status = state.status.as_mut().unwrap();
        status.app_installed = installed;
        status.app_supported = supported;
        assert_eq!(state.click(ButtonId::AppToggle, 0.0), payload.is_some());
        if let Some(payload) = payload {
            assert_eq!(last_call(&mut state).payload, payload);
        } else {
            assert!(state.take_outbox().is_empty());
        }
    }
}

#[test]
fn auto_update_checkbox_saves_reports_progress_and_rolls_back_on_failure() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::AutoUpdate(true), 0.0);
    assert_eq!(call.payload, json!({"action":"autoupdate","setting":"on"}));
    assert_eq!(
        state
            .progress_text(0.0)
            .as_deref()
            .map(|text| text.split(" · ").next()),
        Some(Some("Saving automatic updates"))
    );
    assert!(state.status.as_ref().unwrap().auto_update);
    reply_ok(&mut state, 1.0, call, json!([]));
    let refresh = last_call(&mut state);
    reply_ok(&mut state, 2.0, refresh, status_json(false));
    assert!(state.controls_enabled());
    assert!(!state.status.as_ref().unwrap().auto_update);

    let call = call_for(&mut state, ButtonId::AutoUpdate(true), 3.0);
    assert!(state.status.as_ref().unwrap().auto_update);
    reply_result(
        &mut state,
        4.0,
        call,
        Err("Could not reach the manager.".to_string()),
    );
    assert!(
        !state.status.as_ref().unwrap().auto_update,
        "a failed save restores the previous setting"
    );
    assert!(state.error.is_some());
    assert!(state.controls_enabled());
}

#[test]
fn cleanup_preview_offers_list_and_yes_posts_plan_id() {
    let plan_id = "a".repeat(64);
    let mut state = idle_state();
    let preview = call_for(&mut state, ButtonId::Cleanup, 0.0);
    assert_eq!(preview.payload, json!({"action":"cleanup","dryRun":true}));
    reply_ok(
        &mut state,
        10.0,
        preview,
        cleanup_preview(&plan_id, &["Old runtime", "Old staging"]),
    );
    assert_eq!(state.results_title, "Cleanup preview");
    assert!(
        state.dialog.is_none(),
        "cleanup waits for the status refresh"
    );
    let refresh = last_call(&mut state);
    reply_ok(&mut state, 11.0, refresh, status_json(false));
    let Some(Dialog::Cleanup(question)) = &state.dialog else {
        panic!("cleanup question");
    };
    assert_eq!(question.plan_id, plan_id);
    assert_eq!(question.items.len(), 2);
    assert_eq!(state.events.len(), 3);
    assert!(state.click(ButtonId::CleanupKeep, 20.0));
    assert!(state.dialog.is_none());
    assert!(state.take_outbox().is_empty());
    let preview = call_for(&mut state, ButtonId::Cleanup, 30.0);
    reply_ok(
        &mut state,
        31.0,
        preview,
        cleanup_preview(&plan_id, &["Old runtime"]),
    );
    settle_refresh(&mut state, 32.0);
    assert!(matches!(state.dialog, Some(Dialog::Cleanup(_))));
    let call = call_for(&mut state, ButtonId::CleanupRemove, 40.0);
    assert_eq!(
        call.payload,
        json!({"action":"cleanup","confirmed":true,"planId":plan_id})
    );
    assert_eq!(
        state.progress_text(40.0).unwrap().split(" · ").next(),
        Some("Removing old files")
    );
}

#[test]
fn cleanup_ignores_missing_or_invalid_plan_id() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Cleanup, 0.0);
    reply_ok(
        &mut state,
        1.0,
        call,
        json!([
            {"id": "cleanup", "message": "Old runtime", "status": "planned"},
            {"id": "cleanup", "message": "Bad id", "status": "planned", "planId": "A".repeat(64)}
        ]),
    );
    assert!(state.dialog.is_none());
    let refresh = last_call(&mut state);
    reply_ok(&mut state, 2.0, refresh, status_json(false));
    assert!(state.dialog.is_none());
}

#[test]
fn action_errors_keep_events_and_clear_busy() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Doctor, 0.0);
    reply_result(
        &mut state,
        1.0,
        call,
        Ok(Reply {
            status: 500,
            body: Some(json!({
                "error": "Operation stopped.",
                "events": [{"id":"x","message":"Partial","status":"warning"}]
            })),
        }),
    );
    assert!(state.controls_enabled());
    assert_eq!(state.error.as_deref(), Some("Operation stopped."));
    assert_eq!(state.results_title, "Action stopped");
    assert_eq!(state.events.len(), 1);
    assert_eq!(state.events[0].message, "Partial");
    assert!(state.take_outbox().is_empty());
    let call = call_for(&mut state, ButtonId::Doctor, 2.0);
    reply_ok(&mut state, 3.0, call, json!({"error": "Nope"}));
    assert_eq!(state.error.as_deref(), Some("Nope"));
    let call = call_for(&mut state, ButtonId::Doctor, 4.0);
    reply_result(
        &mut state,
        5.0,
        call,
        Err("Could not reach the manager.".to_string()),
    );
    assert_eq!(state.error.as_deref(), Some("Could not reach the manager."));
    let call = call_for(&mut state, ButtonId::Doctor, 6.0);
    reply_result(
        &mut state,
        7.0,
        call,
        Ok(Reply {
            status: 200,
            body: None,
        }),
    );
    assert_eq!(
        state.error.as_deref(),
        Some("The manager sent an invalid answer.")
    );
}

#[test]
fn first_run_setup_shows_next_steps_and_opens_manager() {
    let mut state = ManagerState::new();
    state.on_ready();
    boot_status(&mut state, status_json(true));
    assert!(state.show_setup);
    assert!(state.take_outbox().is_empty(), "no doctor on first run");
    state.set_selected("codex", true);
    state.meaning_search = true;
    state.projects_input = "C:\\Work".to_string();
    assert!(state.click(ButtonId::SetupSubmit, 0.0));
    assert_eq!(confirm_kind(&state), Some(ConfirmKind::Setup));
    assert!(
        confirm_kind(&state)
            .unwrap()
            .question()
            .contains("Set up Agent Hub")
    );
    let setup_call = call_for(&mut state, ButtonId::Confirm, 1.0);
    assert_eq!(
        setup_call.payload,
        json!({"action":"setup","clients":["codex"],"projectsDir":"C:\\Work","embeddings":true})
    );
    let plan_id = "b".repeat(64);
    reply_ok(
        &mut state,
        2.0,
        setup_call,
        json!([
            {"id": "setup", "message": "Done", "status": "info"},
            {"id": "cleanup", "message": "Old files", "status": "planned", "planId": plan_id}
        ]),
    );
    assert!(!state.show_next_steps(), "next steps wait for fresh status");
    assert_eq!(state.results_title, "Setup complete");
    assert!(state.dialog.is_none(), "cleanup waits for fresh status");
    let refresh = last_call(&mut state);
    assert_eq!(refresh.payload, json!({"action":"status"}));
    let mut fresh = status_json(false);
    fresh["clients"][1]["installed"] = json!(true);
    reply_ok(&mut state, 3.0, refresh, fresh);
    assert!(state.show_next_steps());
    assert!(matches!(state.dialog, Some(Dialog::Cleanup(_))));
    let steps = state.next_steps();
    let texts: Vec<&str> = steps.iter().map(|step| step.text.as_str()).collect();
    assert!(
        texts
            .iter()
            .any(|text| text.contains("Claude Code: open a NEW terminal and run claude."))
    );
    assert!(
        texts
            .iter()
            .any(|text| text.contains("Codex: open a NEW terminal and run codex."))
    );
    assert!(
        texts
            .iter()
            .any(|text| text.contains("Restart your agent apps"))
    );
    assert!(
        texts
            .iter()
            .any(|text| text.contains("Approve the hook prompts"))
    );
    assert!(!steps.iter().any(|step| step.warning));
    assert!(state.click(ButtonId::CleanupKeep, 3.5));
    assert!(state.dialog.is_none());
    let doctor = call_for(&mut state, ButtonId::OpenManager, 4.0);
    assert!(!state.show_setup);
    assert!(!state.show_next_steps());
    assert_eq!(doctor.payload, json!({"action":"doctor"}));
}

#[test]
fn next_steps_warn_only_after_the_fresh_status_shows_missing_agents() {
    let mut state = ready_state_with(status_json(true));
    state.set_selected("codex", true);
    assert!(state.click(ButtonId::SetupSubmit, 0.0));
    let call = call_for(&mut state, ButtonId::Confirm, 1.0);
    reply_ok(&mut state, 2.0, call, json!([]));
    assert!(
        !state.show_next_steps(),
        "next steps wait for the fresh status"
    );
    let refresh = last_call(&mut state);
    assert_eq!(refresh.payload, json!({"action":"status"}));
    reply_ok(&mut state, 3.0, refresh, status_json(false));
    assert!(state.show_next_steps());
    let steps = state.next_steps();
    assert!(
        steps
            .iter()
            .any(|step| step.warning && step.text.contains("at least two agents"))
    );
    let codex = steps
        .iter()
        .find(|step| step.text.contains("Codex could not be installed"))
        .expect("codex warning");
    assert!(codex.warning);
    assert!(codex.text.contains("https://example.com/codex"));
    assert_eq!(codex.link.as_deref(), Some("https://example.com/codex"));
}

#[test]
fn failed_post_setup_status_shows_the_error_instead_of_stale_warnings() {
    let mut state = ready_state_with(status_json(true));
    state.set_selected("codex", true);
    assert!(state.click(ButtonId::SetupSubmit, 0.0));
    let call = call_for(&mut state, ButtonId::Confirm, 1.0);
    reply_ok(
        &mut state,
        2.0,
        call,
        json!([{"id":"codex","message":"Installed Codex","status":"done"}]),
    );
    assert!(!state.show_next_steps());
    assert_eq!(state.events.len(), 1);
    let refresh = last_call(&mut state);
    reply_result(
        &mut state,
        3.0,
        refresh,
        Err("Could not reach the manager.".to_string()),
    );
    assert_eq!(state.error.as_deref(), Some("Could not reach the manager."));
    assert!(!state.show_next_steps());
    assert_eq!(state.results_title, "Setup stopped");
    assert!(
        state.events.is_empty(),
        "the setup list is not shown under Setup stopped"
    );
    assert!(
        state
            .next_steps()
            .iter()
            .all(|step| !step.text.contains("could not be installed"))
    );
}

#[test]
fn action_titles_warnings_badge_and_terminal_note() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::CheckUpdate, 0.0);
    reply_ok(
        &mut state,
        1.0,
        call,
        json!([{"id":"source","message":"Update available","status":"available"}]),
    );
    assert_eq!(state.results_title, "Update check");
    assert!(state.update_available);
    settle_refresh(&mut state, 1.5);
    let call = call_for(&mut state, ButtonId::CheckUpdate, 2.0);
    reply_ok(
        &mut state,
        3.0,
        call,
        json!([{"id":"source","message":"Up to date","status":"info"}]),
    );
    assert!(!state.update_available);
    settle_refresh(&mut state, 3.5);
    let call = call_for(&mut state, ButtonId::PreviewUpdate, 4.0);
    reply_ok(
        &mut state,
        5.0,
        call,
        json!([{"id":"source","message":"Update available","status":"available"}]),
    );
    assert_eq!(state.results_title, "Planned changes");
    assert!(!state.update_available);
    settle_refresh(&mut state, 5.5);
    assert!(state.click(ButtonId::Ask(ConfirmKind::Update), 6.0));
    let call = call_for(&mut state, ButtonId::Confirm, 7.0);
    reply_ok(
        &mut state,
        8.0,
        call,
        json!([{"id":"source","message":"Update available","status":"available"}]),
    );
    assert_eq!(state.results_title, "Update complete");
    assert!(state.update_available);
    settle_refresh(&mut state, 8.5);
    let call = call_for(&mut state, ButtonId::Terminal, 9.0);
    reply_ok(
        &mut state,
        10.0,
        call,
        json!([{"id":"terminal","message":"Opened a PowerShell window.","status":"info"}]),
    );
    assert_eq!(state.results_title, "Terminal opened");
    assert_eq!(
        state.terminal_note.as_deref(),
        Some("Opened a PowerShell window.")
    );
    settle_refresh(&mut state, 10.5);
    let call = call_for(&mut state, ButtonId::Doctor, 11.0);
    reply_ok(
        &mut state,
        12.0,
        call,
        json!([{"id":"x","message":"Needs attention","status":"warning"}]),
    );
    assert_eq!(state.results_title, "Review warnings");
    let ordered = state.ordered_events();
    assert_eq!(ordered.len(), 1);
    assert_eq!(ordered[0].status, "warning");
    assert_eq!(super::state::event_status_word("warning"), "Warning");
}

#[test]
fn results_show_warnings_before_the_rest_in_order() {
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Doctor, 0.0);
    reply_ok(
        &mut state,
        1.0,
        call,
        json!([
            {"id":"a","message":"first info","status":"info"},
            {"id":"b","message":"warning one","status":"warning"},
            {"id":"c","message":"planned item","status":"planned"},
            {"id":"d","message":"warning two","status":"warning"}
        ]),
    );
    let messages: Vec<&str> = state
        .ordered_events()
        .into_iter()
        .map(|e| e.message.as_str())
        .collect();
    assert_eq!(
        messages,
        vec!["warning one", "warning two", "first info", "planned item"]
    );
}

#[test]
fn failed_start_and_ended_process_show_try_again_and_retry_resets() {
    let mut state = ManagerState::new();
    state.fail("Could not start the manager service.".to_string());
    assert_eq!(
        state.phase,
        Phase::Failed("Could not start the manager service.".to_string())
    );
    assert!(!state.click(ButtonId::Doctor, 0.0));
    assert!(state.click(ButtonId::Retry, 1.0));
    assert_eq!(state.phase, Phase::Starting);
    assert!(state.take_retry());
    state.on_ready();
    assert_eq!(state.phase, Phase::Ready);
    assert_eq!(state.take_outbox()[0].payload, json!({"action":"status"}));
    let mut state = idle_state();
    state.on_process_ended();
    assert!(matches!(state.phase, Phase::Failed(_)));
    let mut state = ManagerState::new();
    state.on_process_ended();
    assert!(matches!(state.phase, Phase::Failed(_)));
    let mut state = ManagerState::new();
    state.fail("The manager could not start.".to_string());
    state.on_process_ended();
    assert_eq!(
        state.phase,
        Phase::Failed("The manager could not start.".to_string())
    );
}

#[test]
fn format_elapsed_is_minutes_and_seconds() {
    for (ms, text) in [
        (0.0, "0:00"),
        (-5.0, "0:00"),
        (65_000.0, "1:05"),
        (39_000.0, "0:39"),
    ] {
        assert_eq!(super::state::format_elapsed(ms), text);
    }
}

#[test]
fn request_timeouts_cover_setup_actions_and_quick_calls() {
    let seconds = |action: &str| client::timeout_for(&json!({"action": action}));
    assert_eq!(seconds("setup"), Duration::from_secs(81 * 60));
    for action in [
        "doctor",
        "check",
        "update",
        "install",
        "repair",
        "cleanup",
        "rollback",
        "uninstall",
    ] {
        assert_eq!(seconds(action), Duration::from_secs(41 * 60), "{action}");
    }
    for action in [
        "status",
        "progress",
        "notifications",
        "variant",
        "terminal",
        "app",
    ] {
        assert_eq!(seconds(action), Duration::from_secs(30), "{action}");
    }
}

#[test]
fn client_posts_json_with_origin_and_bearer_headers() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let key = "b".repeat(64);
    let expected_auth = format!("authorization: bearer {key}");
    let server_origin = origin.clone();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        let mut head = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            head.push_str(&line);
            if line == "\r\n" {
                break;
            }
        }
        let length = head
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            })
            .unwrap_or(0);
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body).unwrap();
        let lower = head.to_ascii_lowercase();
        assert!(head.starts_with("POST /run HTTP/1.1"), "{head}");
        assert!(
            lower.contains(&format!("origin: {}", server_origin.to_ascii_lowercase())),
            "{head}"
        );
        assert!(lower.contains(&expected_auth), "authorization missing");
        assert!(lower.contains("content-type: application/json"), "{head}");
        assert_eq!(body, br#"{"action":"doctor"}"#);
        let reply = r#"[{"id":"x","message":"done","status":"info"}]"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
            reply.len()
        );
        socket.write_all(response.as_bytes()).unwrap();
    });
    let ready = Ready { origin, key };
    let handle = client::start(&ready, Arc::new(|| {})).expect("client start");
    handle.send(Call {
        id: 7,
        payload: json!({"action":"doctor"}),
    });
    let (id, result) = handle
        .events
        .recv_timeout(Duration::from_secs(10))
        .expect("client reply");
    assert_eq!(id, 7);
    let reply = result.expect("reply");
    assert_eq!(reply.status, 200);
    assert!(reply.body.expect("body").is_array());
    server.join().unwrap();
}

#[test]
fn running_line_closes_the_window_and_drops_the_handles() {
    let ctx = app_context(false);
    let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
    let mut app = ManagerApp {
        resources: Resources {
            state: ManagerState::new(),
            process: None,
            client: None,
            settings_file: PathBuf::from("missing.json"),
            wake,
        },
        applied_theme: None,
    };
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(900.0, 680.0),
        )),
        ..Default::default()
    };
    let output = ctx.run_ui(input, |ui| {
        app.handle_process_event(ui.ctx(), ProcessEvent::Line(LineEvent::Running));
    });
    let closed = output.viewport_output.values().any(|viewport| {
        viewport
            .commands
            .iter()
            .any(|command| matches!(command, egui::ViewportCommand::Close))
    });
    output.drop_without_applying_deltas();
    assert!(closed, "a late running line must close this window");
    assert!(app.resources.process.is_none());
    assert!(app.resources.client.is_none());
}

fn app_context(dark: bool) -> egui::Context {
    let ctx = crate::test_support::context();
    ctx.set_theme(if dark {
        egui::ThemePreference::Dark
    } else {
        egui::ThemePreference::Light
    });
    let theme = if dark {
        egui::Theme::Dark
    } else {
        egui::Theme::Light
    };
    crate::new_look::theme::apply_visuals(&ctx, theme);
    ctx
}
struct FrameText {
    text: String,
    rect: egui::Rect,
    clip: egui::Rect,
}
#[derive(Default)]
struct Frame {
    texts: Vec<FrameText>,
    thin_wide_rects: Vec<egui::Rect>,
    bottom_lines: Vec<f32>,
}
fn collect_frame(shape: &egui::Shape, clip: egui::Rect, frame: &mut Frame) {
    match shape {
        egui::Shape::Text(text) => frame.texts.push(FrameText {
            text: text.galley.text().to_owned(),
            rect: text.galley.rect.translate(text.pos.to_vec2()),
            clip,
        }),
        egui::Shape::Rect(rect) => {
            if rect.rect.height() <= 2.5 && rect.rect.width() > 300.0 {
                frame.thin_wide_rects.push(rect.rect);
            }
        }
        egui::Shape::LineSegment { points, .. } => {
            let is_flat = (points[0].y - points[1].y).abs() < 0.5;
            let is_seen = clip.y_range().contains(points[0].y);
            if is_flat && is_seen && (points[0].x - points[1].x).abs() > 300.0 {
                frame.bottom_lines.push(points[0].y);
            }
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_frame(shape, clip, frame);
            }
        }
        _ => {}
    }
}
fn render_detailed(
    ctx: &egui::Context,
    state: &mut ManagerState,
    dark: bool,
    width: f32,
    height: f32,
    time: f64,
    events: Vec<egui::Event>,
) -> Frame {
    let theme = if dark {
        egui::Theme::Dark
    } else {
        egui::Theme::Light
    };
    let look = crate::new_look::theme::Look::of(theme);
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(width, height),
        )),
        time: Some(time),
        predicted_dt: 0.1,
        events,
        ..Default::default()
    };
    let output = ctx.run_ui(input, |ui| view::show(ui, state, look, time * 1000.0));
    let mut frame = Frame::default();
    for clipped in &output.shapes {
        collect_frame(&clipped.shape, clipped.clip_rect, &mut frame);
    }
    output.drop_without_applying_deltas();
    frame
}
fn render_frame(
    ctx: &egui::Context,
    state: &mut ManagerState,
    dark: bool,
    width: f32,
    height: f32,
    time: f64,
    events: Vec<egui::Event>,
) -> Vec<(String, egui::Rect)> {
    render_detailed(ctx, state, dark, width, height, time, events)
        .texts
        .into_iter()
        .map(|text| (text.text, text.rect))
        .collect()
}
fn frame_runner<'a>(
    ctx: &'a egui::Context,
    dark: bool,
    width: f32,
    height: f32,
) -> impl FnMut(&mut ManagerState, Vec<egui::Event>) -> Vec<(String, egui::Rect)> + 'a {
    let mut time = 0.0;
    move |state, events| {
        let rendered = render_frame(ctx, state, dark, width, height, time, events);
        time += 0.1;
        rendered
    }
}
fn render_texts(state: &mut ManagerState, dark: bool, width: f32, height: f32) -> Vec<String> {
    let ctx = app_context(dark);
    render_frame(&ctx, state, dark, width, height, 0.0, Vec::new())
        .into_iter()
        .map(|(text, _)| text)
        .collect()
}
fn settled_texts(state: &mut ManagerState, dark: bool, width: f32, height: f32) -> Vec<String> {
    let ctx = app_context(dark);
    let mut draw = frame_runner(&ctx, dark, width, height);
    let _ = draw(state, Vec::new());
    draw(state, Vec::new())
        .into_iter()
        .map(|(text, _)| text)
        .collect()
}

#[test]
fn view_renders_pages_controls_and_dark_theme() {
    for dark in [false, true] {
        let mut state = idle_state();
        let texts = render_texts(&mut state, dark, 900.0, 1400.0);
        for label in [
            "Agent Hub Manager",
            "Version 0.7.1",
            "Overview",
            "Agents",
            "Maintenance",
            "Settings",
            "Run diagnostics",
            "Check for updates",
            "Claude Code",
        ] {
            assert_has(&texts, label);
        }
        state.page = Page::Maintenance;
        let texts = render_texts(&mut state, dark, 900.0, 1400.0);
        for label in [
            "Preview update",
            "Apply update",
            "Keep current source code",
            "Include local embeddings",
            "Install integrations",
            "Repair",
            "Clean up old files",
            "Roll back last change",
            "Uninstall integrations",
        ] {
            assert_has(&texts, label);
        }
        state.page = Page::Agents;
        let texts = render_texts(&mut state, dark, 900.0, 1400.0);
        for label in [
            "Install selected agents",
            "Projects folder",
            "Install from vendor",
            "Installed",
        ] {
            assert_has(&texts, label);
        }
        state.page = Page::Settings;
        let texts = render_texts(&mut state, dark, 900.0, 1400.0);
        for label in [
            "Check for updates daily",
            "Open this manager when an agent app starts",
            "Update the agent apps when Harness Hub opens",
            "Runtime variant",
            "Effective state: Rust native window + Rust native search.",
            "Save runtime variant",
            "Open terminal",
            "Add to Start menu",
            "To pin it: right-click its taskbar icon and choose Pin to taskbar.",
        ] {
            assert_has(&texts, label);
        }
    }
}

#[test]
fn app_controls_name_each_platforms_place() {
    for (platform, place, step, forbidden) in [
        (
            "win32",
            "Start menu",
            "Changing the Start menu entry",
            ["Applications folder", "app menu"],
        ),
        (
            "darwin",
            "Applications folder",
            "Changing the Applications folder app",
            ["Start menu", "app menu"],
        ),
        (
            "linux",
            "app menu",
            "Changing the app menu entry",
            ["Start menu", "Applications folder"],
        ),
    ] {
        let mut status = status_json(true); // the first run starts no check that would still be running
        status["platform"] = json!(platform);
        status["app"] = json!({"supported": true, "installed": false});
        let mut state = ready_state_with(status);
        state.show_setup = false;
        state.page = Page::Settings;
        let texts = render_texts(&mut state, false, 900.0, 1400.0);
        assert_has(&texts, &format!("Add to {place}"));
        assert_has(&texts, place);
        for word in forbidden {
            assert_lacks(&texts, word);
        }
        assert!(state.click(ButtonId::AppToggle, 0.0));
        let progress = state.progress_text(0.0).expect("progress");
        assert!(progress.starts_with(step), "{platform}: {progress}");
    }
}

#[test]
fn view_first_run_shows_only_setup() {
    let mut state = ready_state_with(status_json(true));
    let texts = render_texts(&mut state, false, 900.0, 680.0);
    for label in [
        "Set up",
        "Set up Agent Hub",
        "Projects folder",
        "Include meaning search (about 25 MB download)",
        "Claude Code",
    ] {
        assert_has(&texts, label);
    }
    assert_lacks(&texts, "Maintenance");
    assert_lacks(&texts, "Run diagnostics");
}

#[test]
fn view_update_badge_error_line_and_vendor_terms_render() {
    let mut state = idle_state();
    state.update_available = true;
    state.error = Some("Something went wrong.".to_string());
    let texts = render_texts(&mut state, false, 900.0, 680.0);
    for label in ["Update available", "Something went wrong.", "0.7.1"] {
        assert_has(&texts, label);
    }
    state.page = Page::Agents;
    let texts = render_texts(&mut state, false, 900.0, 1400.0);
    for label in ["Claude Code,", "Codex,", "Gemini."] {
        assert_has(&texts, label);
    }
    assert!(
        !texts.iter().any(|text| text == ","),
        "commas must not be separate labels"
    );
}

#[test]
fn view_results_render_all_events_without_a_short_scroll() {
    let ctx = app_context(false);
    let mut state = idle_state();
    state.page = Page::Maintenance;
    state.results_title = "Review warnings".to_string();
    state.events = (0..8)
        .map(|index| super::state::Event {
            id: format!("item{index}"),
            message: format!("Event message number {index}"),
            status: if index % 2 == 0 { "warning" } else { "info" }.to_string(),
            plan_id: None,
        })
        .collect();
    let _ = render_detailed(&ctx, &mut state, false, 900.0, 1400.0, 0.0, Vec::new());
    let frame = render_detailed(&ctx, &mut state, false, 900.0, 1400.0, 0.1, Vec::new());
    for index in 0..8 {
        let needle = format!("Event message number {index}");
        let text = frame
            .texts
            .iter()
            .find(|text| text.text.contains(&needle))
            .unwrap_or_else(|| panic!("missing {needle}"));
        assert!(
            text.rect.bottom() <= text.clip.bottom() + 1.0,
            "event {index} is clipped: {:?} vs {:?}",
            text.rect,
            text.clip
        );
    }
}

#[test]
fn view_works_from_560x420_with_wrapping_and_no_overflow() {
    for (width, height) in [(560.0, 1400.0), (1200.0, 1400.0)] {
        let ctx = app_context(false);
        let mut state = idle_state();
        state.page = Page::Maintenance;
        state.results_title = "Review warnings".to_string();
        state.events = vec![super::state::Event {
            id: "cleanup".to_string(),
            message: "A very long message that must wrap inside the readable column instead of running off the window edge on narrow screens".to_string(),
            status: "warning".to_string(),
            plan_id: None,
        }];
        let mut draw = frame_runner(&ctx, false, width, height);
        let _ = draw(&mut state, Vec::new());
        let positions = draw(&mut state, Vec::new());
        let texts: Vec<String> = positions.iter().map(|(text, _)| text.clone()).collect();
        for label in ["Maintenance", "Apply update", "A very long message"] {
            assert_has(&texts, label);
        }
        for (text, rect) in &positions {
            assert!(
                rect.left() >= -1.0 && rect.right() <= width + 1.0,
                "text {text:?} out of bounds: {rect:?}"
            );
        }
    }
    let ctx = app_context(false);
    let mut state = idle_state();
    state.page = Page::Maintenance;
    let positions = render_frame(&ctx, &mut state, false, 560.0, 420.0, 0.0, Vec::new());
    let texts: Vec<String> = positions.iter().map(|(text, _)| text.clone()).collect();
    assert_has(&texts, "Maintenance");
    assert_has(&texts, "Apply update");
    for (text, rect) in &positions {
        assert!(
            rect.left() >= -1.0 && rect.right() <= 561.0,
            "text {text:?} out of bounds: {rect:?}"
        );
    }
}

#[test]
fn view_click_opens_confirm_with_cancel_focus_and_escape_cancels() {
    let ctx = app_context(false);
    let mut state = idle_state();
    state.page = Page::Maintenance;
    let mut draw = frame_runner(&ctx, false, 900.0, 680.0);
    let _ = draw(&mut state, Vec::new());
    let positions = draw(&mut state, Vec::new());
    let center = positions
        .iter()
        .find(|(text, _)| text == "Apply update")
        .map(|(_, rect)| rect.center())
        .expect("Apply update button");
    let _ = draw(&mut state, vec![egui::Event::PointerMoved(center)]);
    let _ = draw(&mut state, vec![pointer_button(center, true)]);
    let _ = draw(&mut state, vec![pointer_button(center, false)]);
    assert_eq!(
        confirm_kind(&state),
        Some(ConfirmKind::Update),
        "click should open confirm"
    );
    let positions = draw(&mut state, Vec::new());
    let texts: Vec<String> = positions.into_iter().map(|(text, _)| text).collect();
    assert_has(
        &texts,
        "Apply update? This can change your local installation.",
    );
    assert_has(&texts, "Cancel");
    assert!(state.take_outbox().is_empty());
    assert!(
        ctx.memory(|memory| memory.focused()).is_some(),
        "Cancel must have keyboard focus"
    );
    let _ = draw(
        &mut state,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    );
    assert_eq!(state.dialog, None);
    assert!(state.take_outbox().is_empty());
}

#[test]
fn view_enter_on_focused_cancel_and_cleanup_keep_cancels() {
    let ctx = app_context(false);
    let mut state = idle_state();
    assert!(state.click(ButtonId::Ask(ConfirmKind::Update), 0.0));
    let mut draw = frame_runner(&ctx, false, 900.0, 680.0);
    let _ = draw(&mut state, Vec::new());
    let _ = draw(&mut state, Vec::new());
    assert_eq!(confirm_kind(&state), Some(ConfirmKind::Update));
    let _ = draw(
        &mut state,
        vec![key_press(egui::Key::Enter, egui::Modifiers::NONE)],
    );
    assert_eq!(state.dialog, None);
    assert!(state.take_outbox().is_empty());
    let plan_id = "d".repeat(64);
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Cleanup, 0.0);
    reply_ok(
        &mut state,
        1.0,
        call,
        cleanup_preview(&plan_id, &["Old runtime"]),
    );
    settle_refresh(&mut state, 2.0);
    let ctx = app_context(false);
    let mut draw = frame_runner(&ctx, false, 900.0, 680.0);
    let _ = draw(&mut state, Vec::new());
    let _ = draw(&mut state, Vec::new());
    assert!(matches!(state.dialog, Some(Dialog::Cleanup(_))));
    let _ = draw(
        &mut state,
        vec![key_press(egui::Key::Enter, egui::Modifiers::NONE)],
    );
    assert!(state.dialog.is_none());
    assert!(state.take_outbox().is_empty());
}

#[test]
fn view_cleanup_question_lists_items_and_keeps_by_default() {
    let plan_id = "c".repeat(64);
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Cleanup, 0.0);
    reply_ok(
        &mut state,
        1.0,
        call,
        cleanup_preview(&plan_id, &["Old runtime files"]),
    );
    settle_refresh(&mut state, 2.0);
    let texts = settled_texts(&mut state, false, 900.0, 680.0);
    for label in [
        "Old files can be removed",
        "Old runtime files",
        "No, keep files",
        "Yes, remove old files",
    ] {
        assert_has(&texts, label);
    }
    assert!(matches!(state.dialog, Some(Dialog::Cleanup(_))));
}

#[test]
fn view_busy_shows_progress_panel_without_a_separator() {
    let ctx = app_context(false);
    let mut state = idle_state();
    assert!(state.click(ButtonId::Doctor, 0.0));
    state.take_outbox();
    let frame = render_detailed(&ctx, &mut state, false, 560.0, 420.0, 0.0, Vec::new());
    let texts: Vec<String> = frame.texts.iter().map(|text| text.text.clone()).collect();
    assert_has(&texts, "Working…");
    assert_has(&texts, "Checking installation");
    assert_has(
        &texts,
        "You can close this window; the action keeps running.",
    );
    assert_lacks(&texts, "The current action continues in the background.");
    assert!(
        frame.thin_wide_rects.is_empty(),
        "progress panel line: {:?}",
        frame.thin_wide_rects
    );
    // The parts of a page have lines between them, but none may lie at the edge of the panel.
    let words = frame
        .texts
        .iter()
        .find(|text| text.text.starts_with("Checking installation"));
    let panel_top = words.expect("the panel says what it does").rect.top() - 8.0;
    assert!(
        frame.bottom_lines.iter().all(|&y| y < panel_top - 3.0),
        "bottom separator at {panel_top}: {:?}",
        frame.bottom_lines
    );
}

/// The manager with an installation and the results of a look at it, for `new_look/pictures.rs`.
pub(crate) fn sample(ui: &mut egui::Ui, state: &mut Option<ManagerState>) {
    let state = state.get_or_insert_with(|| {
        let mut state = idle_state();
        assert!(state.click(ButtonId::Doctor, 0.0));
        let call = last_call(&mut state);
        let results = json!([
            {"id": "claude", "status": "ok", "message": "Connected. Its hooks are in place."},
            {"id": "gemini", "status": "warning", "message": "Its settings have an older entry. Choose Repair to renew it."},
            {"id": "agent-hub", "status": "available", "message": "Version 0.12.0 is available."},
        ]);
        reply_ok(&mut state, 1.0, call, results);
        settle_refresh(&mut state, 2.0);
        state
    });
    let look = crate::new_look::theme::Look::of(ui.ctx().theme());
    super::view::show(ui, state, look, 0.0);
}

/// A button far down on a page has its result at the top.
#[test]
fn the_results_come_into_view_when_the_action_ends() {
    let ctx = app_context(false);
    let mut state = idle_state();
    state.page = Page::Settings;
    let seen = |frame: &Frame, wanted: &str| {
        let is_seen = |text: &&FrameText| text.text == wanted && text.clip.contains_rect(text.rect);
        frame.texts.iter().any(|text| is_seen(&text))
    };
    let top = "Choose how Agent Hub behaves and where it opens a terminal.";
    let mut time = 0.0;
    let mut draw = |state: &mut ManagerState, events: Vec<egui::Event>| {
        time += 0.1;
        render_detailed(&ctx, state, false, 700.0, 420.0, time, events)
    };
    let wheel = || {
        vec![
            egui::Event::PointerMoved(egui::pos2(400.0, 300.0)),
            egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta: egui::vec2(0.0, -300.0),
                phase: egui::TouchPhase::Move,
                modifiers: egui::Modifiers::NONE,
                source: egui::MouseWheelSource::Unknown,
            },
        ]
    };
    let mut frame = draw(&mut state, Vec::new());
    for _ in 0..40 {
        if seen(&frame, "Open terminal") {
            break;
        }
        frame = draw(&mut state, wheel());
    }
    // The wheel comes to rest before anyone can click.
    for _ in 0..10 {
        frame = draw(&mut state, Vec::new());
    }
    assert!(!seen(&frame, top), "the page did not scroll");

    assert!(state.click(ButtonId::Terminal, 0.0));
    let call = last_call(&mut state);
    draw(&mut state, Vec::new());
    let results =
        json!([{"id": "terminal", "status": "ok", "message": "Opened a terminal window."}]);
    reply_ok(&mut state, 1.0, call, results);
    settle_refresh(&mut state, 2.0);
    for _ in 0..40 {
        frame = draw(&mut state, Vec::new());
    }
    assert!(seen(&frame, "Terminal opened"), "the result is out of view");
}

#[test]
fn view_failed_and_starting_screens() {
    let mut state = ManagerState::new();
    assert_has(&render_texts(&mut state, false, 900.0, 680.0), "Starting…");
    state.fail("Could not read the manager settings file.".to_string());
    let texts = render_texts(&mut state, false, 900.0, 680.0);
    assert_has(&texts, "Could not read the manager settings file.");
    assert_has(&texts, "Try again");
}

#[test]
fn view_next_steps_hide_pages_and_open_manager_restores_them() {
    let mut state = ready_state_with(status_json(true));
    state.set_selected("codex", true);
    assert!(state.click(ButtonId::SetupSubmit, 0.0));
    let call = call_for(&mut state, ButtonId::Confirm, 1.0);
    reply_ok(
        &mut state,
        2.0,
        call,
        json!([{"id":"setup","message":"Done","status":"info"}]),
    );
    assert!(!state.show_next_steps());
    let refresh = last_call(&mut state);
    reply_ok(&mut state, 3.0, refresh, status_json(false));
    let texts = render_texts(&mut state, false, 900.0, 680.0);
    for label in [
        "Agent Hub is installed",
        "Next steps",
        "Open manager",
        "Restart your agent apps",
    ] {
        assert_has(&texts, label);
    }
    assert_lacks(&texts, "Maintenance");
    let doctor = call_for(&mut state, ButtonId::OpenManager, 4.0);
    assert_eq!(doctor.payload, json!({"action":"doctor"}));
    let texts = render_texts(&mut state, false, 900.0, 680.0);
    assert_has(&texts, "Maintenance");
    assert_has(&texts, "Run diagnostics");
}

#[test]
fn key_is_not_in_any_state_reply_or_event_debug() {
    let body = json!({
        "error": format!("Rejected key {KEY}"),
        "events": [{"id": "x", "message": format!("Echo {KEY}"), "status": "warning"}]
    });
    let answer = client::redact_answer(
        Ok(Reply {
            status: 500,
            body: Some(body),
        }),
        KEY,
    )
    .expect("redacted reply");
    let answer_debug = format!("{answer:?}");
    assert!(!answer_debug.contains(KEY), "key leaked in Reply Debug");
    assert!(answer_debug.contains(HIDDEN));
    let mut state = idle_state();
    let call = call_for(&mut state, ButtonId::Doctor, 0.0);
    reply_result(&mut state, 1.0, call, Ok(answer));
    assert_eq!(state.error.as_deref(), Some("Rejected key [hidden]"));
    assert_eq!(state.events[0].message, "Echo [hidden]");
    assert!(
        !format!("{state:?}").contains(KEY),
        "key leaked in state Debug"
    );
    assert!(!format!("{:?}", state.events).contains(KEY));
    let texts = render_texts(&mut state, false, 900.0, 680.0);
    assert_has(&texts, HIDDEN);
    assert!(!texts.iter().any(|text| text.contains(KEY)));
    let transport = client::redact_answer(Err(format!("Failed with {KEY}")), KEY)
        .expect_err("redacted transport error");
    assert_eq!(transport, "Failed with [hidden]");
}

#[test]
fn view_new_look_pages_and_dialogs_draw_at_every_size_in_both_themes() {
    fn next_steps_state() -> ManagerState {
        let mut state = ready_state_with(status_json(true));
        state.set_selected("codex", true);
        assert!(state.click(ButtonId::SetupSubmit, 0.0));
        let call = call_for(&mut state, ButtonId::Confirm, 1.0);
        reply_ok(
            &mut state,
            2.0,
            call,
            json!([{"id":"setup","message":"Done","status":"info"}]),
        );
        assert!(!state.show_next_steps());
        let refresh = last_call(&mut state);
        reply_ok(&mut state, 3.0, refresh, status_json(false));
        assert!(state.show_next_steps());
        state
    }

    let sizes = [(480.0, 320.0), (700.0, 500.0), (1100.0, 760.0)];
    for dark in [false, true] {
        for (width, height) in sizes {
            for page in [
                Page::Overview,
                Page::Agents,
                Page::Maintenance,
                Page::Settings,
            ] {
                let mut state = idle_state();
                state.page = page;
                let ctx = app_context(dark);
                let mut draw = frame_runner(&ctx, dark, width, height);
                let _ = draw(&mut state, Vec::new());
                let _ = draw(&mut state, Vec::new());
            }
            for mut state in [ready_state_with(status_json(true)), next_steps_state()] {
                let ctx = app_context(dark);
                let mut draw = frame_runner(&ctx, dark, width, height);
                let _ = draw(&mut state, Vec::new());
                let _ = draw(&mut state, Vec::new());
            }
            let mut confirm = idle_state();
            assert!(confirm.click(ButtonId::Ask(ConfirmKind::Update), 0.0));
            let ctx = app_context(dark);
            let mut draw = frame_runner(&ctx, dark, width, height);
            let _ = draw(&mut confirm, Vec::new());
            let _ = draw(&mut confirm, Vec::new());
            let mut cleanup = idle_state();
            cleanup.dialog = Some(Dialog::Cleanup(super::state::CleanupQuestion {
                plan_id: "d".repeat(64),
                items: vec![super::state::Event {
                    id: "cleanup".to_string(),
                    message: "Old runtime files".to_string(),
                    status: "planned".to_string(),
                    plan_id: Some("d".repeat(64)),
                }],
            }));
            let ctx = app_context(dark);
            let mut draw = frame_runner(&ctx, dark, width, height);
            let _ = draw(&mut cleanup, Vec::new());
            let _ = draw(&mut cleanup, Vec::new());
        }
    }
}

#[test]
fn view_new_look_results_come_above_the_parts() {
    for dark in [false, true] {
        let ctx = app_context(dark);
        let mut state = idle_state();
        state.page = Page::Maintenance;
        state.error = Some("Something went wrong.".to_string());
        state.results_title = "Review warnings".to_string();
        state.events = vec![super::state::Event {
            id: "cleanup".to_string(),
            message: "Old runtime files".to_string(),
            status: "warning".to_string(),
            plan_id: None,
        }];
        let mut draw = frame_runner(&ctx, dark, 900.0, 900.0);
        let _ = draw(&mut state, Vec::new());
        let positions = draw(&mut state, Vec::new());
        let find = |needle: &str| {
            positions
                .iter()
                .find(|(text, _)| text == needle)
                .map(|(_, rect)| *rect)
                .unwrap_or_else(|| panic!("missing {needle:?}"))
        };
        let part_top = find("Update").top();
        for above in [
            "Something went wrong.",
            "Review warnings",
            "Old runtime files",
        ] {
            assert!(
                find(above).bottom() <= part_top,
                "{above:?} must be above the parts"
            );
        }
    }
}

#[test]
fn view_new_look_overview_lists_installed_agents_before_diagnostics() {
    let ctx = app_context(false);
    let mut state = idle_state();
    let positions = render_frame(&ctx, &mut state, false, 900.0, 900.0, 0.0, Vec::new());
    let top_of = |needle: &str| {
        positions
            .iter()
            .find(|(text, _)| text == needle)
            .map(|(_, rect)| rect.top())
            .unwrap_or_else(|| panic!("missing {needle:?}"))
    };
    assert!(top_of("Installed agents") < top_of("Diagnostics and updates"));
}

#[test]
fn screen_readers_hear_the_header_progress_and_chosen_page_wide_and_narrow() {
    use egui_kittest::Harness;
    use egui_kittest::kittest::NodeT;

    let spoken = |harness: &Harness<'_>| -> Vec<String> {
        harness
            .root()
            .children_recursive()
            .filter_map(|node| {
                let access = node.accesskit_node();
                access.label().or_else(|| access.value())
            })
            .collect()
    };
    for (width, height) in [(900.0, 680.0), (560.0, 420.0)] {
        let mut state = idle_state();
        state.page = Page::Settings;
        state.update_available = true;
        assert!(state.click(ButtonId::Doctor, 0.0));
        let mut harness = Harness::builder()
            .with_size(egui::vec2(width, height))
            .with_theme(egui::Theme::Dark)
            .with_context_setup(crate::new_look::init)
            .allow_missing_glyphs()
            .build_ui(move |ui| {
                let look = crate::new_look::theme::Look::of(ui.ctx().theme());
                view::show(ui, &mut state, look, 0.0);
            });
        harness.run();
        let texts = spoken(&harness);
        let case = format!("{width}x{height}: {texts:?}");
        for wanted in ["Agent Hub Manager", "Version 0.7.1", "Update available"] {
            assert!(
                texts.iter().any(|text| text == wanted),
                "{wanted:?} is missing at {case}"
            );
        }
        let progress =
            "Checking installation · 0:00. You can close this window; the action keeps running.";
        assert!(
            texts.iter().any(|text| text == progress),
            "the progress is missing at {case}"
        );
        let chosen = harness.root().children_recursive().any(|node| {
            let access = node.accesskit_node();
            access.role() == egui::accesskit::Role::Button
                && access.label().as_deref() == Some("Settings")
                && access.toggled() == Some(egui::accesskit::Toggled::True)
        });
        assert!(chosen, "the chosen page is not spoken at {case}");
    }
}
