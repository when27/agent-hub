use super::app;
use super::inspector::{self, InspectorState, InspectorTarget};
use super::logic::{self, BoundsOutcome, BoundsReporter, MonitorRect, SettingsTracker, ViewModel};
use super::sidebar;
use super::style;
use super::terminal::{self, TerminalView};
use super::toolbar::{self, ToolbarView};
use crate::client::{ClientCommand, ClientEvent, Request, WindowBounds};
use crate::state::{Call, Chat, Item, OtherProgram, SyncedState};
use eframe::egui;
use hub_protocol::{
    CallChange, EndRecord, EndStatus, Hello, InfoPatch, ItemKind, ItemOp, ItemState, ProcessRecord,
    ProcessSource, ProcessState, ProcessStatus, Role, SessionRecord, SessionStatus, ShowMode,
    StreamMessage, UpdateStatus,
};
use hub_terminal::TerminalColors;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CODE: &str = "0123456789abcdef0123456789abcdef";

fn bounds(x: f64, y: f64, w: f64, h: f64) -> WindowBounds {
    WindowBounds { x, y, w, h }
}

// ---------------------------------------------------------------------------
// Startup line

fn startup_json(pad_to: usize) -> String {
    let mut line = format!(
        r#"{{"port": 1234, "code": "{CODE}", "bounds": {{"x": 10, "y": 20, "w": 800, "h": 600}}, "alwaysOnTop": true}}"#
    );
    if line.len() < pad_to {
        line.push_str(&" ".repeat(pad_to - line.len()));
    }
    line
}

#[test]
fn startup_line_is_parsed() {
    let input = format!("{}\n", startup_json(0));
    let startup = logic::read_startup(&mut Cursor::new(input.as_bytes())).expect("valid startup");
    assert_eq!(startup.port, 1234);
    assert_eq!(startup.code, CODE);
    assert!(startup.always_on_top);
    assert_eq!(startup.bounds, Some(bounds(10.0, 20.0, 800.0, 600.0)));
    assert!(!format!("{startup:?}").contains(CODE));
}

#[test]
fn startup_line_at_the_4096_byte_limit_is_accepted() {
    let json = startup_json(4096);
    assert_eq!(json.len(), 4096);
    let mut lf = json.clone();
    lf.push('\n');
    assert!(logic::read_startup(&mut Cursor::new(lf.as_bytes())).is_ok());

    let mut crlf = json;
    crlf.push_str("\r\n");
    assert!(logic::read_startup(&mut Cursor::new(crlf.as_bytes())).is_ok());

    // End of file directly after 4096 bytes is still one line of 4096 bytes.
    let eof = startup_json(4096);
    assert!(logic::read_startup(&mut Cursor::new(eof.as_bytes())).is_ok());
}

#[test]
fn startup_line_over_the_4096_byte_limit_is_rejected_without_echo() {
    let mut line = startup_json(4097);
    assert_eq!(line.len(), 4097);
    line.push('\n');
    let err = logic::read_startup(&mut Cursor::new(line.as_bytes())).expect_err("too long");
    assert_eq!(err, logic::STARTUP_TOO_LONG);
    assert!(!err.contains(CODE));
    assert!(!err.contains("1234"));

    let mut no_newline = startup_json(4097);
    no_newline.push_str("SECRET-TAIL");
    let err = logic::read_startup(&mut Cursor::new(no_newline.as_bytes())).expect_err("too long");
    assert_eq!(err, logic::STARTUP_TOO_LONG);
    assert!(!err.contains("SECRET-TAIL"));
}

#[test]
fn missing_startup_line_is_reported() {
    let empty: &[u8] = b"";
    let err = logic::read_startup(&mut Cursor::new(empty)).expect_err("missing line");
    assert_eq!(err, logic::STARTUP_MISSING);
    assert!(!err.contains(CODE));
}

#[test]
fn startup_parse_errors_are_short_sentences_without_the_input() {
    let secret = "secret-code-that-must-not-leak";
    let malformed = format!(r#"{{"port": 1234, "code": "{secret}", "#);
    let err = logic::read_startup(&mut Cursor::new(malformed.as_bytes())).expect_err("malformed");
    assert!(!err.is_empty());
    assert!(!err.contains(secret), "error repeated the input: {err}");
    assert!(!err.contains('\n'));
    assert!(err.chars().count() <= 160, "error is not short: {err}");

    let invalid = format!(r#"{{"port": 0, "code": "{CODE}"}}"#);
    let err = logic::read_startup(&mut Cursor::new(invalid.as_bytes())).expect_err("port 0");
    assert!(!err.is_empty());
    assert!(!err.contains(CODE), "error repeated the code: {err}");
    assert!(!err.contains('\n'));
    assert!(err.chars().count() <= 160, "error is not short: {err}");
}

#[test]
fn startup_line_must_be_text() {
    let bytes: &[u8] = &[0xff, 0xfe, 0xfd, b'\n'];
    let err = logic::read_startup(&mut Cursor::new(bytes)).expect_err("not text");
    assert_eq!(err, logic::STARTUP_NOT_TEXT);
}

// ---------------------------------------------------------------------------
// Settings counters

#[test]
fn older_settings_answer_does_not_undo_a_newer_choice() {
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    let (second, _) = tracker.choose("show", serde_json::json!("active"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The older answer arrives first and must not touch Active.
    assert_eq!(tracker.on_saved(first, None), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // A broadcast from before the newer choice must not overwrite it either.
    tracker.reconcile("show", serde_json::json!("task"), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The newer answer arrives.
    assert_eq!(tracker.on_saved(second, None), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The server catches up with the newer choice; from then on broadcasts show through.
    tracker.reconcile("show", serde_json::json!("active"), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
    tracker.reconcile("show", serde_json::json!("all"), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
}

#[test]
fn switching_back_quickly_does_not_flash_the_choice_in_between() {
    let mut tracker = SettingsTracker::default();
    let (there, _) = tracker.choose("show", serde_json::json!("all"));
    let (back, _) = tracker.choose("show", serde_json::json!("task"));
    // The server still reports the value from before both choices, which equals the last one.
    tracker.reconcile("show", serde_json::json!("task"), None);
    // Then the first choice is broadcast.
    tracker.reconcile("show", serde_json::json!("all"), None);
    assert_eq!(tracker.show(ShowMode::All), ShowMode::Task);

    assert_eq!(tracker.on_saved(there, None), None);
    assert_eq!(tracker.on_saved(back, None), Some("show"));
    tracker.reconcile("show", serde_json::json!("task"), None);
    // Nothing is left over, so a change made elsewhere shows.
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
}

#[test]
fn newer_answer_before_older_answer_keeps_the_newer_choice() {
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    let (second, _) = tracker.choose("show", serde_json::json!("task"));
    assert_eq!(tracker.on_saved(second, None), Some("show"));
    assert_eq!(tracker.on_saved(first, None), None);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Task);
    // A stale broadcast from the old save must not overwrite the newer choice.
    tracker.reconcile("show", serde_json::json!("all"), None);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Task);
}

#[test]
fn failed_save_returns_to_the_server_value_and_reports_the_message() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);
    let message = tracker.on_failed(id, "Could not save setting.".to_owned());
    assert_eq!(message.as_deref(), Some("Could not save setting."));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
}

#[test]
fn older_failure_does_not_revert_a_newer_choice() {
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    let (second, _) = tracker.choose("show", serde_json::json!("task"));
    assert_eq!(tracker.on_failed(first, "old failure".to_owned()), None);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Task);
    assert_eq!(
        tracker
            .on_failed(second, "new failure".to_owned())
            .as_deref(),
        Some("new failure")
    );
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
}

#[test]
fn a_fresh_picture_drops_answered_choices_but_keeps_pending_ones() {
    let mut tracker = SettingsTracker::default();
    let (confirmed, _) = tracker.choose("show", serde_json::json!("all"));
    assert_eq!(tracker.on_saved(confirmed, None), Some("show"));
    tracker.on_synced(ShowMode::Task, None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);

    let (pending, _) = tracker.choose("show", serde_json::json!("active"));
    tracker.on_synced(ShowMode::Task, None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The report of this choice was lost with the connection and another window chose something
    // else since. The late answer keeps the choice optimistic until a settings report settles it.
    assert_eq!(tracker.on_saved(pending, None), Some("show"));
    assert_eq!(tracker.show(ShowMode::All), ShowMode::Active);
    tracker.reconcile("show", serde_json::json!("all"), None);
    assert_eq!(tracker.show(ShowMode::All), ShowMode::All);
}

#[test]
fn a_choice_made_after_a_reconnect_waits_for_its_own_report() {
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced(ShowMode::Task, None);
    let (second, _) = tracker.choose("show", serde_json::json!("active"));
    assert_eq!(tracker.on_saved(first, None), None);
    assert_eq!(tracker.on_saved(second, None), Some("show"));
    assert_eq!(tracker.show(ShowMode::All), ShowMode::Active);
}

#[test]
fn show_does_not_flash_when_its_save_answers_right_after_a_reconnect() {
    let mut app = test_app();
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    app.choose_show(ShowMode::All);
    assert_eq!(app.shown_mode(), ShowMode::All);

    // Reconnect while the save is unanswered; the synced snapshot still has the old Show.
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    assert_eq!(app.shown_mode(), ShowMode::All);

    // The save answer arrives before its settings broadcast: the optimistic Show must stay.
    app.handle_event(
        ClientEvent::SettingSaved {
            id: 1,
            rev: None,
            settings: None,
        },
        0.0,
    );
    assert_eq!(
        app.shown_mode(),
        ShowMode::All,
        "the old server Show flashed before the settings broadcast"
    );

    send_message(
        &mut app,
        StreamMessage::parse_line(r#"{"type":"settings","settings":{"show":"all"}}"#, 0.0)
            .expect("settings message"),
    );
    assert_eq!(app.shown_mode(), ShowMode::All);
    send_message(
        &mut app,
        StreamMessage::parse_line(r#"{"type":"settings","settings":{"show":"active"}}"#, 0.0)
            .expect("settings message"),
    );
    assert_eq!(app.shown_mode(), ShowMode::Active);
}

#[test]
fn delayed_settings_broadcast_after_reconnect_does_not_flash_the_show() {
    let mut app = test_app();
    let send = |app: &mut app::ShellApp, line: &str| {
        let message = StreamMessage::parse_line(line, 0.0).expect("stream message");
        app.handle_event(ClientEvent::Message(Box::new(message)), 0.0);
    };
    send(
        &mut app,
        r#"{"type":"hello","version":"1","settings":{"show":"task"},"settingsRev":3}"#,
    );
    send(&mut app, r#"{"type":"synced"}"#);
    app.choose_show(ShowMode::All);
    assert_eq!(app.shown_mode(), ShowMode::All);

    // Reconnect while the save is unanswered; the snapshot still has the old Show.
    send(
        &mut app,
        r#"{"type":"hello","version":"1","settings":{"show":"task"},"settingsRev":3}"#,
    );
    send(&mut app, r#"{"type":"synced"}"#);
    assert_eq!(app.shown_mode(), ShowMode::All);

    app.handle_event(
        ClientEvent::SettingSaved {
            id: 1,
            rev: Some(5),
            settings: None,
        },
        0.0,
    );
    // A delayed broadcast from before our acknowledged save must not flash the previous Show.
    send(
        &mut app,
        r#"{"type":"settings","settings":{"show":"task"},"settingsRev":4}"#,
    );
    assert_eq!(
        app.shown_mode(),
        ShowMode::All,
        "the delayed broadcast flashed the old Show"
    );

    // A newer external edit at or after our acknowledged revision shows through.
    send(
        &mut app,
        r#"{"type":"settings","settings":{"show":"active"},"settingsRev":6}"#,
    );
    assert_eq!(app.shown_mode(), ShowMode::Active);
}

#[test]
fn failed_save_reverts_show_immediately_after_a_reconnect() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced(ShowMode::Task, None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);
    assert_eq!(
        tracker
            .on_failed(id, "Could not save the setting.".to_owned())
            .as_deref(),
        Some("Could not save the setting.")
    );
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
}

#[test]
fn synced_without_a_pending_save_clears_stale_unconfirmed_overlays() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    assert_eq!(tracker.on_saved(id, None), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);
    tracker.on_synced(ShowMode::Task, None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);

    // A save answered right after a reconnect without a matching snapshot stays optimistic until
    // the next idle settings report settles it, then yields so it cannot stick forever.
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced(ShowMode::Task, None);
    assert_eq!(tracker.on_saved(id, None), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);
    tracker.reconcile("show", serde_json::json!("active"), None);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
}

#[test]
fn delayed_older_broadcast_does_not_flash_the_optimistic_show_after_reconnect() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced(ShowMode::Task, Some(3));
    assert_eq!(tracker.on_saved(id, Some(5)), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);

    tracker.reconcile("show", serde_json::json!("task"), Some(4));
    assert_eq!(
        tracker.show(ShowMode::Task),
        ShowMode::All,
        "a delayed pre-save broadcast must not flash the previous Show"
    );
}

#[test]
fn newer_broadcast_after_acknowledged_save_yields_to_an_external_edit() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced(ShowMode::Task, Some(3));
    assert_eq!(tracker.on_saved(id, Some(5)), Some("show"));
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::All);

    tracker.reconcile("show", serde_json::json!("active"), Some(6));
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
}

#[test]
fn matching_broadcast_at_the_acknowledged_revision_confirms_and_yields() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced(ShowMode::Task, Some(3));
    assert_eq!(tracker.on_saved(id, Some(5)), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);

    tracker.reconcile("show", serde_json::json!("all"), Some(5));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
    tracker.reconcile("show", serde_json::json!("active"), None);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
}

#[test]
fn ack_arriving_after_newer_synced_snapshot_yields_to_newer_revision() {
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    // Another client saved "active" at revision 6 and the reconnect snapshot reports it before
    // our HTTP acknowledgement for revision 5 arrives.
    tracker.on_synced(ShowMode::Active, Some(6));
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::All);

    // Once our ack for revision 5 arrives, the tracker already holds authoritative revision 6,
    // so it must drop the stale overlay without waiting for another broadcast.
    assert_eq!(tracker.on_saved(id, Some(5)), Some("show"));
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
}

#[test]
fn only_messages_with_settings_confirm_a_choice() {
    let startup = crate::client::Startup {
        port: 1,
        code: CODE.to_owned(),
        bounds: None,
        always_on_top: false,
    };
    let client = crate::client::start(startup, std::sync::Arc::new(|| {})).expect("client starts");
    let mut app = app::ShellApp::new(client, None, None, false);
    let send = |app: &mut app::ShellApp, line: &str| {
        let message = StreamMessage::parse_line(line, 0.0).expect("stream message");
        app.handle_event(ClientEvent::Message(Box::new(message)), 0.0);
    };
    send(
        &mut app,
        r#"{"type":"hello","version":"1","settings":{"show":"task"}}"#,
    );
    send(&mut app, r#"{"type":"synced"}"#);
    app.choose_show(ShowMode::All);
    app.choose_show(ShowMode::Task);
    // Still the value from before both choices: it equals the second one but does not answer it.
    send(&mut app, r#"{"type":"ping"}"#);
    send(&mut app, r#"{"type":"settings","settings":{"show":"all"}}"#);
    app.handle_event(
        ClientEvent::SettingSaved {
            id: 1,
            rev: None,
            settings: None,
        },
        0.0,
    );
    app.handle_event(
        ClientEvent::SettingSaved {
            id: 2,
            rev: None,
            settings: None,
        },
        0.0,
    );
    assert_eq!(
        app.shown_mode(),
        ShowMode::Task,
        "the choice in between flashed"
    );
    send(
        &mut app,
        r#"{"type":"settings","settings":{"show":"task"}}"#,
    );
    send(
        &mut app,
        r#"{"type":"settings","settings":{"show":"active"}}"#,
    );
    assert_eq!(app.shown_mode(), ShowMode::Active);
}

fn test_app() -> app::ShellApp {
    let startup = crate::client::Startup {
        port: 1,
        code: CODE.to_owned(),
        bounds: None,
        always_on_top: false,
    };
    let client = crate::client::start(startup, std::sync::Arc::new(|| {})).expect("client starts");
    app::ShellApp::new(client, None, None, false)
}

fn send_message(app: &mut app::ShellApp, message: StreamMessage) {
    app.handle_event(ClientEvent::Message(Box::new(message)), 0.0);
}

fn viewport_title_commands(app: &mut app::ShellApp, ctx: &egui::Context, time: f64) -> Vec<String> {
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(800.0, 600.0),
        )),
        time: Some(time),
        ..Default::default()
    };
    let output = ctx.run_ui(input, |ui| {
        app.sync_title(ui.ctx());
    });
    let titles = output
        .viewport_output
        .get(&egui::ViewportId::ROOT)
        .map(|viewport| {
            viewport
                .commands
                .iter()
                .filter_map(|command| match command {
                    egui::ViewportCommand::Title(title) => Some(title.clone()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    output.drop_without_applying_deltas();
    titles
}

#[test]
fn busy_reset_on_hello_ignores_stale_answers() {
    let mut app = test_app();
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);

    app.request(Request::CheckUpdate);
    assert_eq!(app.busy(), Some("check"));
    send_message(&mut app, hello_message());
    assert_eq!(
        app.busy(),
        Some("check"),
        "hello keeps an update check busy"
    );
    app.handle_event(
        ClientEvent::Response {
            request: Request::CheckUpdate,
            result: Ok(serde_json::json!({})),
        },
        0.0,
    );
    assert_eq!(app.busy(), None);

    app.request(Request::Update);
    assert_eq!(app.busy(), Some("update"));
    send_message(&mut app, hello_message());
    assert_eq!(app.busy(), None, "hello re-enables Update and Restart");

    app.request(Request::CheckUpdate);
    assert_eq!(app.busy(), Some("check"));
    app.handle_event(
        ClientEvent::Response {
            request: Request::Update,
            result: Ok(serde_json::json!({ "restarting": true })),
        },
        0.0,
    );
    assert_eq!(
        app.busy(),
        Some("check"),
        "a stale update answer must not clear or replace the new busy state"
    );

    app.request(Request::Restart);
    assert_eq!(app.busy(), Some("check"));
    app.handle_event(
        ClientEvent::Response {
            request: Request::CheckUpdate,
            result: Ok(serde_json::json!({})),
        },
        0.0,
    );
    assert_eq!(app.busy(), None);
    app.request(Request::Restart);
    assert_eq!(app.busy(), Some("restart"));
    send_message(&mut app, hello_message());
    assert_eq!(app.busy(), None);
}

#[test]
fn manage_agent_hub_request_ignores_a_second_click_and_shows_failures() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    while commands.try_recv().is_ok() {}

    app.request(Request::Manager);
    assert_eq!(app.busy(), None);
    assert_eq!(app.status_message(), None);
    app.request(Request::Manager);
    let mut requests = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::Request(request) = command {
            requests.push(request);
        }
    }
    assert_eq!(
        requests,
        vec![Request::Manager],
        "a second click while the first request is running does nothing"
    );

    app.handle_event(
        ClientEvent::Response {
            request: Request::Manager,
            result: Ok(serde_json::json!({ "ok": true })),
        },
        0.0,
    );
    assert_eq!(app.status_message(), None, "success shows nothing");
    app.request(Request::Manager);
    let mut requests = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::Request(request) = command {
            requests.push(request);
        }
    }
    assert_eq!(
        requests,
        vec![Request::Manager],
        "another click works after the first answer"
    );

    app.handle_event(
        ClientEvent::Response {
            request: Request::Manager,
            result: Err("Could not open the manager. Run agent-hub gui.".to_owned()),
        },
        0.0,
    );
    assert_eq!(
        app.status_message(),
        Some("Could not open the manager. Run agent-hub gui."),
        "failure shows the server's error text"
    );
    assert_eq!(
        app.busy(),
        None,
        "manager requests keep update buttons enabled"
    );
}

#[test]
fn synced_preloads_models_and_keeps_failure_in_the_card_error() {
    let mut app = test_app();
    send_message(&mut app, hello_message());
    assert!(!app.models_loading());
    send_message(&mut app, StreamMessage::Synced);
    assert!(
        app.models_loading(),
        "the first synced should request models"
    );

    app.handle_event(
        ClientEvent::Response {
            request: Request::Models(false),
            result: Err("Could not reach Harness Hub.".to_owned()),
        },
        0.0,
    );
    assert!(!app.models_loading());
    assert_eq!(app.models_error(), Some("Could not reach Harness Hub."));

    send_message(&mut app, StreamMessage::Synced);
    assert!(app.models_loading());
    assert_eq!(app.models_error(), None);
}

#[test]
fn window_title_follows_the_running_helper_count() {
    let mut app = test_app();
    let ctx = egui::Context::default();
    style::init(&ctx);
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    assert!(viewport_title_commands(&mut app, &ctx, 0.0).is_empty());

    send_message(
        &mut app,
        change_with_items("c1", "Running helper", 1000.0, vec![], None),
    );
    assert_eq!(
        viewport_title_commands(&mut app, &ctx, 0.1),
        vec!["1 · Harness Hub".to_owned()]
    );
    assert!(viewport_title_commands(&mut app, &ctx, 0.2).is_empty());

    send_message(&mut app, finished_change("c1", "Running helper", 1000.0));
    assert_eq!(
        viewport_title_commands(&mut app, &ctx, 0.3),
        vec!["Harness Hub".to_owned()]
    );
}

fn update_status(tag: Option<&str>, version: Option<&str>) -> UpdateStatus {
    UpdateStatus {
        available: true,
        current_version: "0.6.0".to_owned(),
        latest_version: version.map(str::to_owned),
        latest_tag: tag.map(str::to_owned),
        release_url: None,
        packaged: true,
        checked_at: Some(1000.0),
        message: String::new(),
        warning: None,
    }
}

fn sidebar_update_texts(status: &UpdateStatus, busy: Option<&str>) -> Vec<String> {
    let palette = light_palette();
    render(900.0, 600.0, |ui| {
        egui::Panel::left("sidebar")
            .exact_size(sidebar::SIDEBAR_WIDTH)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface_subtle)
                    .inner_margin(egui::Margin::symmetric(8, 8)),
            )
            .show(ui, |ui| {
                let _ = sidebar::show(
                    ui,
                    palette,
                    &[],
                    "0.6.0",
                    0,
                    sidebar::Navigation {
                        update: Some(status),
                        busy,
                        ..Default::default()
                    },
                );
            });
    })
}

#[test]
fn sidebar_update_label_follows_the_page() {
    let version_only = update_status(None, Some("0.7.0"));
    let texts = sidebar_update_texts(&version_only, None);
    assert_has(&texts, "Update & Restart (v0.7.0)");
    assert_lacks(&texts, "(0.7.0)");

    let texts = sidebar_update_texts(&version_only, Some("update"));
    assert_has(&texts, "Updating…");
    assert_lacks(&texts, "Update & Restart");

    let no_version = update_status(None, None);
    let texts = sidebar_update_texts(&no_version, None);
    assert_has(&texts, "Update & Restart");
    assert_lacks(&texts, "new version");
}

#[test]
fn the_first_window_fits_every_graphics_limit() {
    let startup = |w: f64, h: f64| crate::client::Startup {
        port: 1,
        code: CODE.to_owned(),
        bounds: Some(bounds(10.0, 20.0, w, h)),
        always_on_top: false,
    };
    let size = |w, h| {
        let startup = startup(w, h);
        super::window_options(startup.bounds, startup.always_on_top).inner_size
    };
    assert_eq!(size(1194.0, 798.0), Some(egui::vec2(1194.0, 798.0)));
    let capped = size(6000.0, 6000.0).expect("capped first size");
    assert_eq!(capped, egui::vec2(2048.0, 2048.0));
    assert!(capped.x * 4.0 <= logic::DEFAULT_MAX_TEXTURE_DIMENSION_2D as f32);
}

#[test]
fn deferred_waker_waits_for_the_egui_context() {
    use std::sync::{Arc, OnceLock};

    let slot = Arc::new(OnceLock::new());
    let wake = super::deferred_wake(&slot);
    wake();
    let ctx = egui::Context::default();
    slot.set(ctx.clone()).expect("empty slot");
    wake();
    assert!(ctx.has_requested_repaint());
}

#[test]
fn a_confirmed_choice_yields_to_the_server_once_the_save_answers() {
    // The server confirms our choice, another window changes it, then our answer arrives.
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.reconcile("show", serde_json::json!("all"), None);
    tracker.reconcile("show", serde_json::json!("active"), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);

    assert_eq!(tracker.on_saved(id, None), Some("show"));
    // No save is running and the choice was confirmed, so the server's current value shows.
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);

    // A new choice starts unconfirmed, even after an earlier choice was confirmed.
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.reconcile("show", serde_json::json!("all"), None);
    let (second, _) = tracker.choose("show", serde_json::json!("active"));
    assert_eq!(tracker.on_saved(first, None), None);
    assert_eq!(tracker.on_saved(second, None), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);
    tracker.reconcile("show", serde_json::json!("active"), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
}

// ---------------------------------------------------------------------------
// Bounds reporting

#[test]
fn bounds_are_reported_once_one_second_after_a_change() {
    let mut reporter = BoundsReporter::default();
    let start = bounds(10.0, 20.0, 1180.0, 760.0);
    assert_eq!(
        reporter.observe(Some(start), 0.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(
        reporter.observe(Some(start), 999.0),
        BoundsOutcome::Wait { after_ms: 1 }
    );
    assert_eq!(
        reporter.observe(Some(start), 1000.0),
        BoundsOutcome::Report(start)
    );
    assert_eq!(reporter.observe(Some(start), 2000.0), BoundsOutcome::Idle);
    assert_eq!(reporter.observe(Some(start), 5000.0), BoundsOutcome::Idle);
}

#[test]
fn bounds_change_restarts_the_one_second_delay() {
    let mut reporter = BoundsReporter::default();
    let first = bounds(0.0, 0.0, 800.0, 600.0);
    let second = bounds(40.0, 60.0, 900.0, 700.0);
    let third = bounds(40.0, 60.0, 920.0, 700.0);
    assert_eq!(
        reporter.observe(Some(first), 0.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(
        reporter.observe(Some(second), 500.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(
        reporter.observe(Some(third), 900.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(
        reporter.observe(Some(third), 1899.0),
        BoundsOutcome::Wait { after_ms: 1 }
    );
    assert_eq!(
        reporter.observe(Some(third), 1900.0),
        BoundsOutcome::Report(third)
    );
}

#[test]
fn returning_to_the_reported_bounds_cancels_the_report() {
    let mut reporter = BoundsReporter::default();
    let start = bounds(0.0, 0.0, 800.0, 600.0);
    assert_eq!(
        reporter.observe(Some(start), 0.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(
        reporter.observe(Some(start), 1000.0),
        BoundsOutcome::Report(start)
    );
    let moved = bounds(100.0, 100.0, 800.0, 600.0);
    assert_eq!(
        reporter.observe(Some(moved), 2000.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(reporter.observe(Some(start), 2400.0), BoundsOutcome::Idle);
    assert_eq!(reporter.observe(Some(start), 3500.0), BoundsOutcome::Idle);
}

#[test]
fn missing_viewport_observations_delay_pending_reports() {
    let mut reporter = BoundsReporter::default();
    let start = bounds(0.0, 0.0, 800.0, 600.0);
    assert_eq!(
        reporter.observe(Some(start), 0.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    // When the viewport is unavailable the caller passes None and nothing is reported.
    assert_eq!(reporter.observe(None, 1000.0), BoundsOutcome::Idle);
    assert_eq!(reporter.observe(None, 5000.0), BoundsOutcome::Idle);
    // Restored with the same bounds: the delay has already passed.
    assert_eq!(
        reporter.observe(Some(start), 6000.0),
        BoundsOutcome::Report(start)
    );
    // Missing another observation while a new size is pending: held back until restored.
    let bigger = bounds(0.0, 0.0, 1600.0, 900.0);
    assert_eq!(
        reporter.observe(Some(bigger), 7000.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    assert_eq!(reporter.observe(None, 8000.0), BoundsOutcome::Idle);
    assert_eq!(
        reporter.observe(Some(bigger), 9000.0),
        BoundsOutcome::Report(bigger)
    );
}

#[test]
fn observed_bounds_keep_normal_bounds_while_minimized_and_follow_maximize() {
    let mut last_normal = None;
    let normal = egui::ViewportInfo {
        outer_rect: Some(egui::Rect::from_min_size(
            egui::pos2(10.0, 20.0),
            egui::vec2(800.0, 600.0),
        )),
        ..Default::default()
    };
    assert_eq!(
        app::observed_bounds(&normal, &mut last_normal),
        Some(bounds(10.0, 20.0, 800.0, 600.0))
    );
    assert_eq!(last_normal, Some(bounds(10.0, 20.0, 800.0, 600.0)));

    let minimized = egui::ViewportInfo {
        minimized: Some(true),
        outer_rect: Some(egui::Rect::from_min_size(
            egui::pos2(-32000.0, -32000.0),
            egui::vec2(160.0, 28.0),
        )),
        ..Default::default()
    };
    assert_eq!(
        app::observed_bounds(&minimized, &mut last_normal),
        Some(bounds(10.0, 20.0, 800.0, 600.0)),
        "minimizing must keep the last sane normal bounds"
    );

    let maximized = egui::ViewportInfo {
        maximized: Some(true),
        outer_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(1600.0, 900.0),
        )),
        ..Default::default()
    };
    assert_eq!(
        app::observed_bounds(&maximized, &mut last_normal),
        Some(bounds(0.0, 0.0, 1600.0, 900.0))
    );
    assert_eq!(last_normal, Some(bounds(10.0, 20.0, 800.0, 600.0)));
    assert_eq!(
        app::observed_bounds(&minimized, &mut last_normal),
        Some(bounds(10.0, 20.0, 800.0, 600.0))
    );
}

#[test]
fn unusable_bounds_are_ignored() {
    let mut reporter = BoundsReporter::default();
    assert_eq!(
        reporter.observe(Some(bounds(0.0, 0.0, 0.0, 0.0)), 0.0),
        BoundsOutcome::Idle
    );
    assert_eq!(
        reporter.observe(Some(bounds(f64::NAN, 0.0, 10.0, 10.0)), 0.0),
        BoundsOutcome::Idle
    );
    assert_eq!(
        reporter.observe(Some(bounds(0.0, 0.0, 10.0, 10.0)), 0.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
}

#[test]
fn rounded_bounds_match_javascript_rounding() {
    assert_eq!(logic::js_round(2.5), 3.0);
    assert_eq!(logic::js_round(-2.5), -2.0);
    assert_eq!(logic::js_round(-0.5), 0.0);
    assert_eq!(logic::js_round(-0.6), -1.0);
    let rounded = logic::rounded_bounds(10.5, -2.5, 800.4, 600.6).expect("valid bounds");
    assert_eq!(rounded, bounds(11.0, -2.0, 800.0, 601.0));
    assert_eq!(logic::rounded_bounds(0.0, 0.0, 0.4, 600.0), None);
    assert_eq!(
        logic::rounded_bounds(f64::INFINITY, 0.0, 800.0, 600.0),
        None
    );
}

#[test]
fn saved_bounds_outside_every_monitor_are_dropped() {
    let monitors = [
        MonitorRect {
            x: 0.0,
            y: 0.0,
            w: 1920.0,
            h: 1080.0,
        },
        MonitorRect {
            x: 1920.0,
            y: 0.0,
            w: 1280.0,
            h: 720.0,
        },
    ];
    let on_second = bounds(2000.0, 50.0, 1180.0, 760.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(on_second), &monitors),
        Some(on_second)
    );
    let straddling = bounds(1900.0, 0.0, 1180.0, 760.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(straddling), &monitors),
        Some(straddling)
    );
    let nowhere = bounds(5000.0, 2000.0, 1180.0, 760.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(nowhere), &monitors),
        None
    );
    // Without monitor information the API cannot tell, so the bounds are kept.
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(nowhere), &[]),
        Some(nowhere)
    );
    assert_eq!(logic::filter_bounds_for_monitors(None, &monitors), None);
}

#[test]
fn bounds_are_centered_on_a_monitor() {
    let monitor = MonitorRect {
        x: 0.0,
        y: 0.0,
        w: 1920.0,
        h: 1080.0,
    };
    assert_eq!(
        logic::center_in_monitor(&monitor, 1180.0, 760.0),
        (370.0, 160.0)
    );
    let small = MonitorRect {
        x: -800.0,
        y: -600.0,
        w: 640.0,
        h: 480.0,
    };
    assert_eq!(
        logic::center_in_monitor(&small, 1180.0, 760.0),
        (-800.0, -600.0)
    );
}

#[test]
fn restored_inner_size_is_limited_by_the_texture_size() {
    assert_eq!(
        logic::limit_inner_size(1180.0, 760.0, 1.0, 8192),
        (1180.0, 760.0)
    );
    assert_eq!(
        logic::limit_inner_size(1024.0, 640.0, 1.5, 8192),
        (1024.0, 640.0)
    );
    // A window wider or taller than the texture limit shrinks to the limit.
    assert_eq!(
        logic::limit_inner_size(12_000.0, 600.0, 1.0, 8192),
        (8192.0, 600.0)
    );
    assert_eq!(
        logic::limit_inner_size(600.0, 12_000.0, 1.0, 8192),
        (600.0, 8192.0)
    );
    // Points are multiplied by the scale factor, so at 2x only 4096 points fit.
    assert_eq!(
        logic::limit_inner_size(12_000.0, 12_000.0, 2.0, 8192),
        (4096.0, 4096.0)
    );
    // Broken scale factors fall back to 1 and still give a finite, usable size.
    for scale in [0.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -2.0] {
        let (width, height) = logic::limit_inner_size(12_000.0, 12_000.0, scale, 8192);
        assert!(width.is_finite() && width > 0.0 && width >= logic::MIN_WIDTH);
        assert!(height.is_finite() && height > 0.0 && height >= logic::MIN_HEIGHT);
        assert!(width <= 8192.0 && height <= 8192.0);
    }
    // A tiny limit never pushes the window below the minimum size.
    assert_eq!(
        logic::limit_inner_size(100.0, 100.0, 1.0, 100),
        (logic::MIN_WIDTH, logic::MIN_HEIGHT)
    );
}

#[test]
fn sidebar_folds_on_the_first_narrow_frame_and_when_crossing_down_only() {
    let mut folding = logic::SidebarFolding::default();
    // Starts narrow: fold at once, then leave the sidebar alone so it can be reopened.
    assert!(folding.observe(900.0));
    assert!(!folding.observe(900.0));
    assert!(!folding.observe(700.0));
    // Getting wider never reopens it and never folds it.
    assert!(!folding.observe(1200.0));
    assert!(!folding.observe(1300.0));
    assert!(!folding.observe(900.1));
    // Crossing from above the limit folds it again, exactly on the crossing frame.
    assert!(folding.observe(900.0));
    assert!(!folding.observe(899.0));

    let mut wide = logic::SidebarFolding::default();
    assert!(!wide.observe(1000.0));
    assert!(!wide.observe(950.0));
    assert!(wide.observe(900.0));
    assert!(!wide.observe(900.0));
}

// ---------------------------------------------------------------------------
// Selection, cached trees and text helpers

#[test]
fn hidden_last_text_matches_the_page_rule() {
    use crate::state::{Call, CallInfo, Item};

    let make = |items: Vec<Item>, answer: &str| Call {
        id: "c1".to_owned(),
        order: 1,
        info: CallInfo::default(),
        doing: String::new(),
        items,
        end: Some(EndRecord {
            status: EndStatus::Done,
            at: 2000.0,
            answer: answer.to_owned(),
            error: String::new(),
        }),
    };
    let text = |name: &str, kind: ItemKind, value: &str| Item {
        key: name.to_owned(),
        kind,
        text: value.to_owned(),
        state: None,
        detail: String::new(),
    };

    assert!(logic::has_hidden_last_text(&make(
        vec![text("a", ItemKind::Text, "  same answer \n")],
        "same answer"
    )));
    assert!(!logic::has_hidden_last_text(&make(
        vec![text("a", ItemKind::Text, "different")],
        "same answer"
    )));
    assert!(!logic::has_hidden_last_text(&make(
        vec![text("a", ItemKind::Tool, "same answer")],
        "same answer"
    )));
    assert!(!logic::has_hidden_last_text(&make(vec![], "same answer")));
    assert!(!logic::has_hidden_last_text(&make(
        vec![text("a", ItemKind::Text, "   ")],
        "same answer"
    )));
    assert!(!logic::has_hidden_last_text(&make(
        vec![text("a", ItemKind::Text, "same answer")],
        ""
    )));
    let mut open = make(
        vec![text("a", ItemKind::Text, "same answer")],
        "same answer",
    );
    open.end = None;
    assert!(!logic::has_hidden_last_text(&open));
}

#[test]
fn tool_states_and_labels_follow_the_model() {
    assert_eq!(
        logic::tool_state_label(Some(ItemState::Running), false),
        "running"
    );
    assert_eq!(
        logic::tool_state_label(Some(ItemState::Running), true),
        "done"
    );
    assert_eq!(
        logic::tool_state_label(Some(ItemState::Failed), true),
        "failed"
    );
    assert_eq!(
        logic::tool_state_label(Some(ItemState::Done), false),
        "done"
    );
    assert_eq!(logic::tool_state_label(None, false), "done");
    assert_eq!(logic::access_label(Some(true)), "read only");
    assert_eq!(logic::access_label(Some(false)), "can edit");
    assert_eq!(logic::access_label(None), "");
}

// ---------------------------------------------------------------------------
// State fixtures

fn hello_message() -> StreamMessage {
    StreamMessage::Hello(Box::new(Hello {
        v: 2.0,
        version: "0.6.0".to_owned(),
        platform: "windows".to_owned(),
        can_pin: true,
        settings: serde_json::json!({}),
        settings_rev: None,
        update: None,
    }))
}

fn session_message(
    key: &str,
    harness: &str,
    title: &str,
    prompt: Option<&str>,
    turn: f64,
) -> StreamMessage {
    StreamMessage::Session(Box::new(SessionRecord {
        key: key.to_owned(),
        harness: harness.to_owned(),
        title: title.to_owned(),
        model: Some("opus-5.5".to_owned()),
        effort: Some("high".to_owned()),
        folder: "C:\\work\\project".to_owned(),
        status: SessionStatus::Working,
        turn,
        turn_at: Some(900.0),
        prompt: prompt.map(str::to_owned),
        started_at: 500.0,
        updated_at: 900.0,
        implicit: false,
        review: None,
    }))
}

fn info_patch(title: &str, role: Role, read_only: Option<bool>, started: f64) -> InfoPatch {
    InfoPatch {
        caller: Some("claude".to_owned()),
        agent: Some("deepseek".to_owned()),
        title: Some(title.to_owned()),
        folder: Some("C:\\work\\project\\src".to_owned()),
        prompt: Some("Do the task".to_owned()),
        model: Some(Some("deepseek-v4".to_owned())),
        effort: Some(Some("high".to_owned())),
        session: Some(Some("s1".to_owned())),
        role: Some(Some(role)),
        read_only,
        started: Some(started),
        ..InfoPatch::default()
    }
}

fn item_op(
    key: &str,
    kind: ItemKind,
    text: &str,
    state: Option<ItemState>,
    detail: &str,
) -> ItemOp {
    ItemOp {
        key: key.to_owned(),
        kind: Some(kind),
        text: Some(text.to_owned()),
        append: false,
        state,
        detail: Some(detail.to_owned()),
    }
}

fn change_with_items(
    id: &str,
    title: &str,
    started: f64,
    items: Vec<ItemOp>,
    end: Option<EndRecord>,
) -> StreamMessage {
    StreamMessage::Change(Box::new(CallChange {
        id: id.to_owned(),
        reset: false,
        info: Some(info_patch(title, Role::Implementor, Some(false), started)),
        doing: Some("Reading files".to_owned()),
        items,
        end,
    }))
}

fn finished_change(id: &str, title: &str, started: f64) -> StreamMessage {
    StreamMessage::Change(Box::new(CallChange {
        id: id.to_owned(),
        reset: false,
        info: Some(info_patch(title, Role::Implementor, Some(false), started)),
        doing: None,
        items: vec![item_op("done-1", ItemKind::Text, "Finished.", None, "")],
        end: Some(EndRecord {
            status: EndStatus::Done,
            at: started + 500.0,
            answer: "Finished.".to_owned(),
            error: String::new(),
        }),
    }))
}

fn base_state(messages: Vec<StreamMessage>) -> SyncedState {
    let mut state = SyncedState::default();
    let _ = state.apply(hello_message(), 1000.0);
    for message in messages {
        let _ = state.apply(message, 1000.0);
    }
    let _ = state.apply(StreamMessage::Synced, 1000.0);
    state
}

fn view_model_state() -> SyncedState {
    base_state(vec![
        session_message(
            "s1",
            "claude",
            "Claude Code",
            Some("Please fix the bug"),
            2.0,
        ),
        change_with_items(
            "c1",
            "Running helper",
            1000.0,
            vec![item_op("i1", ItemKind::Text, "Working.", None, "")],
            None,
        ),
        finished_change("c2", "Old helper", 600.0),
    ])
}

#[test]
fn trees_rebuild_only_when_state_show_or_collapse_changes() {
    let state = view_model_state();
    let mut view = ViewModel::default();
    view.on_state_changed();

    view.start_frame(state.visible(), ShowMode::Task, 10_000.0);
    assert_eq!(view.rebuild_count(), 1);
    let nodes: usize = view.trees().iter().map(|tree| tree.nodes.len()).sum();
    assert_eq!(nodes, 2); // session + running helper; the finished call is outside this task

    view.start_frame(state.visible(), ShowMode::Task, 10_500.0);
    view.start_frame(state.visible(), ShowMode::Task, 11_000.0);
    assert_eq!(view.rebuild_count(), 1);

    // Changing the Show choice rebuilds, and All includes the finished helper.
    view.start_frame(state.visible(), ShowMode::All, 11_500.0);
    assert_eq!(view.rebuild_count(), 2);
    let nodes: usize = view.trees().iter().map(|tree| tree.nodes.len()).sum();
    assert_eq!(nodes, 3);

    // Collapsing the session hides both helpers.
    view.toggle_collapse("session:s1");
    view.start_frame(state.visible(), ShowMode::All, 12_000.0);
    assert_eq!(view.rebuild_count(), 3);
    let nodes: usize = view.trees().iter().map(|tree| tree.nodes.len()).sum();
    assert_eq!(nodes, 1);
    assert_eq!(view.hidden_counts().get("session:s1"), Some(&2));

    view.start_frame(state.visible(), ShowMode::All, 12_500.0);
    assert_eq!(view.rebuild_count(), 3);

    // A state change rebuilds again.
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 13_000.0);
    assert_eq!(view.rebuild_count(), 4);
}

#[test]
fn selection_is_dropped_only_when_the_node_is_gone() {
    let mut state = view_model_state();
    let mut view = ViewModel::default();
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 10_000.0);

    // A finished helper hidden by the Show filter still exists, so it stays selected.
    view.select("call:c2");
    view.start_frame(state.visible(), ShowMode::Task, 10_100.0);
    assert_eq!(view.selected(), Some("call:c2"));

    // Dropping the call from the state deselects it.
    let _ = state.apply(StreamMessage::Drop(vec!["c2".to_owned()]), 10_200.0);
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::Task, 10_300.0);
    assert_eq!(view.selected(), None);

    // A chat node exists while its session does.
    view.select("session:s1");
    view.start_frame(state.visible(), ShowMode::Task, 10_400.0);
    assert_eq!(view.selected(), Some("session:s1"));

    // Remove the helper too, then the session: the node is gone and the selection drops.
    let _ = state.apply(StreamMessage::Drop(vec!["c1".to_owned()]), 10_500.0);
    let _ = state.apply(StreamMessage::SessionGone("s1".to_owned()), 10_600.0);
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::Task, 10_700.0);
    assert_eq!(view.selected(), None);

    view.select("not-a-node");
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::Task, 10_800.0);
    assert_eq!(view.selected(), None);
}

// ---------------------------------------------------------------------------
// Headless UI

fn render(width: f32, height: f32, build: impl FnMut(&mut egui::Ui)) -> Vec<String> {
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    let palette = style::palette_for(egui::Theme::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(width, height),
        )),
        time: Some(0.0),
        ..Default::default()
    };
    let output = ctx.run_ui(input, build);
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    texts
}

fn collect_shape(shape: &egui::Shape, texts: &mut Vec<String>) {
    match shape {
        egui::Shape::Text(text) => texts.push(text.galley.text().to_owned()),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_shape(shape, texts);
            }
        }
        _ => {}
    }
}

fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, egui::Rect)>) {
    match shape {
        egui::Shape::Text(text) => {
            // Right-aligned text lies to the left of its position, so ask the text for its place.
            out.push((
                text.galley.text().to_owned(),
                text.galley.rect.translate(text.pos.to_vec2()),
            ));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_positions(shape, out);
            }
        }
        _ => {}
    }
}

fn pointer_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn key_press(key: egui::Key, modifiers: egui::Modifiers) -> egui::Event {
    egui::Event::Key {
        key,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers,
    }
}

fn read_key_actions(ctx: &egui::Context, time: f64, events: Vec<egui::Event>) -> app::KeyActions {
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(800.0, 600.0),
        )),
        time: Some(time),
        events,
        ..Default::default()
    };
    let mut actions = app::KeyActions::default();
    let output = ctx.run_ui(input, |ui| {
        actions = app::read_keys(ui.ctx());
    });
    output.drop_without_applying_deltas();
    actions
}

fn assert_has(texts: &[String], needle: &str) {
    assert!(
        texts.iter().any(|text| text.contains(needle)),
        "expected {needle:?} in rendered texts: {texts:?}"
    );
}

fn assert_lacks(texts: &[String], needle: &str) {
    assert!(
        !texts.iter().any(|text| text.contains(needle)),
        "did not expect {needle:?} in rendered texts: {texts:?}"
    );
}

fn light_palette() -> &'static crate::theme::Palette {
    style::palette_for(egui::Theme::Light)
}

#[test]
fn visuals_follow_the_palette_and_corner_radii() {
    let light = &crate::theme::LIGHT;
    let visuals = style::visuals_from(light, false);
    assert!(!visuals.dark_mode);
    assert_eq!(visuals.panel_fill, light.bg);
    assert_eq!(visuals.window_fill, light.surface);
    assert_eq!(visuals.window_stroke.color, light.border);
    assert_eq!(visuals.window_corner_radius, egui::CornerRadius::same(6));
    assert_eq!(visuals.menu_corner_radius, egui::CornerRadius::same(6));
    assert_eq!(visuals.widgets.inactive.bg_fill, light.surface);
    assert_eq!(visuals.widgets.inactive.weak_bg_fill, light.surface);
    assert_eq!(visuals.widgets.inactive.bg_stroke.color, light.border);
    assert_eq!(visuals.widgets.inactive.fg_stroke.color, light.fg);
    assert_eq!(visuals.widgets.hovered.weak_bg_fill, light.surface_hover);
    assert_eq!(visuals.widgets.active.weak_bg_fill, light.surface_active);
    assert_eq!(
        visuals.widgets.inactive.corner_radius,
        egui::CornerRadius::same(4)
    );
    assert_eq!(visuals.widgets.noninteractive.bg_stroke.color, light.border);
    assert_eq!(visuals.selection.bg_fill, light.accent_soft);
    assert_eq!(visuals.selection.stroke.color, light.fg);
    assert_eq!(visuals.override_text_color, Some(light.fg));
    assert_eq!(visuals.weak_text_color, Some(light.fg_muted));

    let dark_palette = &crate::theme::DARK;
    let dark = style::visuals_from(dark_palette, true);
    assert!(dark.dark_mode);
    assert_eq!(dark.panel_fill, dark_palette.bg);
    assert_eq!(dark.window_fill, dark_palette.surface);
    assert_eq!(dark.selection.bg_fill, dark_palette.accent_soft);
}

#[test]
fn headless_open_failed_screen_shows_message_reason_and_close() {
    let palette = light_palette();
    let texts = render(800.0, 500.0, |ui| {
        let close = app::open_failed_screen(ui, palette, "connection refused");
        assert!(!close);
    });
    assert_has(&texts, "Could not connect to Harness Hub.");
    assert_has(&texts, "connection refused");
    assert_has(&texts, "Close");
}

#[test]
fn headless_sidebar_lists_chats_and_footer() {
    let state = view_model_state();
    let now = 10_000.0;
    let chats = state.visible().chats(now);
    let running = state.visible().running_helpers();
    let palette = light_palette();
    let texts = render(900.0, 600.0, |ui| {
        egui::Panel::left("sidebar")
            .exact_size(sidebar::SIDEBAR_WIDTH)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface_subtle)
                    .inner_margin(egui::Margin::symmetric(8, 8)),
            )
            .show(ui, |ui| {
                let _ = sidebar::show(ui, palette, &chats, "0.6.0", running, Default::default());
            });
    });
    assert_has(&texts, "Harness Hub");
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "work/project");
    assert_has(&texts, "1");
    assert_has(&texts, "v0.6.0");
    assert_has(&texts, "1 helpers running");
}

fn other_program(
    id: &str,
    name: &str,
    pid: Option<u64>,
    source: ProcessSource,
    note: &'static str,
    hint: &str,
) -> OtherProgram {
    OtherProgram {
        id: format!("process:{id}"),
        name: name.to_owned(),
        harness: "claude".to_owned(),
        pid,
        source,
        note,
        hint: hint.to_owned(),
    }
}

fn sidebar_program_frame(
    ui_ctx: &egui::Context,
    frame: &mut u32,
    mode: sidebar::Mode,
    chats: &[Chat],
    programs: &[OtherProgram],
    processes_state: ProcessState,
    active_program: Option<&str>,
    height: f32,
    events: Vec<egui::Event>,
) -> (sidebar::SidebarAction, Vec<(String, egui::Rect)>) {
    let palette = light_palette();
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(900.0, height),
        )),
        time: Some(f64::from(*frame) * 0.1),
        events,
        ..Default::default()
    };
    *frame += 1;
    let mut action = sidebar::SidebarAction::default();
    let output = ui_ctx.run_ui(input, |ui| {
        egui::Panel::left("sidebar")
            .exact_size(if mode == sidebar::Mode::Icons {
                54.0
            } else {
                sidebar::SIDEBAR_WIDTH
            })
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface_subtle)
                    .inner_margin(egui::Margin::symmetric(8, 8)),
            )
            .show(ui, |ui| {
                action = sidebar::show(
                    ui,
                    palette,
                    chats,
                    "0.6.0",
                    0,
                    sidebar::Navigation {
                        mode,
                        programs,
                        processes_state,
                        active_program,
                        ..Default::default()
                    },
                );
            });
    });
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        collect_text_positions(&clipped.shape, &mut positions);
    }
    output.drop_without_applying_deltas();
    (action, positions)
}

fn sidebar_texts(positions: &[(String, egui::Rect)]) -> Vec<String> {
    positions.iter().map(|(text, _)| text.clone()).collect()
}

fn sidebar_process(
    id: &str,
    pid: Option<u64>,
    harness: &str,
    name: &str,
    source: ProcessSource,
    status: ProcessStatus,
    description: &str,
) -> ProcessRecord {
    ProcessRecord {
        id: id.to_owned(),
        pid,
        harness: harness.to_owned(),
        name: name.to_owned(),
        source,
        status,
        description: description.to_owned(),
        last_seen_at: Some(1_700_000_000_000.0),
        chats: vec![],
        calls: vec![],
    }
}

#[test]
fn sidebar_footer_sits_below_the_other_programs_list() {
    let programs = [
        other_program(
            "mcp:1",
            "Claude Code",
            Some(1),
            ProcessSource::Mcp,
            "",
            "MCP native · PID 1",
        ),
        other_program(
            "foreign:2",
            "OpenAI Codex",
            Some(2),
            ProcessSource::Foreign,
            "",
            "Foreign AI · PID 2",
        ),
    ];
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let rect_of = |needle: &str| {
        positions
            .iter()
            .find(|(text, _)| text.contains(needle))
            .map(|(_, rect)| *rect)
            .unwrap_or_else(|| panic!("{needle:?} drawn: {positions:?}"))
    };
    let last_row = rect_of("OpenAI Codex");
    let helpers = rect_of("helpers running");
    let version = rect_of("v0.6.0");
    assert!(
        last_row.bottom() <= helpers.top(),
        "{last_row:?} {helpers:?}"
    );
    assert!(helpers.bottom() <= version.top(), "{helpers:?} {version:?}");
    assert!(
        version.bottom() <= 600.0,
        "the footer stays inside the window: {version:?}"
    );
}

#[test]
fn sidebar_program_rows_follow_given_order_and_click_reports_id() {
    let programs = [
        other_program(
            "p2",
            "Zeta AI",
            Some(220),
            ProcessSource::Mcp,
            "",
            "MCP native · PID 220",
        ),
        other_program(
            "p1",
            "Alpha AI",
            Some(110),
            ProcessSource::Foreign,
            "",
            "Foreign AI · PID 110",
        ),
    ];
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let texts = sidebar_texts(&positions);
    assert_has(&texts, "OTHER AI PROGRAMS");
    assert_has(&texts, "2");
    assert_has(&texts, "220");
    assert_has(&texts, "110");
    let zeta = positions
        .iter()
        .find(|entry| entry.0 == "Zeta AI")
        .map(|entry| entry.1)
        .expect("first program row");
    let alpha = positions
        .iter()
        .find(|entry| entry.0 == "Alpha AI")
        .map(|entry| entry.1)
        .expect("second program row");
    assert!(
        zeta.top() < alpha.top(),
        "rows must keep the order given: {zeta:?} {alpha:?}"
    );

    let center = zeta.center();
    let _ = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![egui::Event::PointerMoved(center)],
    );
    let _ = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![pointer_button(center, true)],
    );
    let (action, _) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![pointer_button(center, false)],
    );
    assert_eq!(action.open_program.as_deref(), Some("process:p2"));

    ctx.memory_mut(|memory| memory.request_focus(sidebar::program_row_id("process:p1")));
    let (action, _) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![key_press(egui::Key::Enter, egui::Modifiers::NONE)],
    );
    assert_eq!(action.open_program.as_deref(), Some("process:p1"));
}

#[test]
fn sidebar_program_row_shows_its_note() {
    let programs = [other_program(
        "pid:4200",
        "Claude Code",
        Some(4200),
        ProcessSource::Mcp,
        "Open, no active chat",
        "MCP native · PID 4200 · Working through MCP",
    )];
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let texts = sidebar_texts(&positions);
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "4200");
    assert_has(&texts, "Open, no active chat");
}

#[test]
fn sidebar_program_messages_for_loading_empty_and_unavailable() {
    let ctx = app_context();
    let mut frame = 0u32;
    for (state, message) in [
        (ProcessState::Loading, "Looking for AI programs…"),
        (ProcessState::Empty, "No other AI programs open."),
        (
            ProcessState::Unavailable,
            "AI programs can't be detected right now.",
        ),
        (ProcessState::Ready, "No other AI programs open."),
    ] {
        let (_, positions) = sidebar_program_frame(
            &ctx,
            &mut frame,
            sidebar::Mode::Expanded,
            &[],
            &[],
            state,
            None,
            600.0,
            Vec::new(),
        );
        let texts = sidebar_texts(&positions);
        assert_has(&texts, "OTHER AI PROGRAMS");
        assert_has(&texts, message);
        assert!(
            !texts.iter().any(|text| text.as_str() == "0"),
            "no count badge at zero for {state:?}: {texts:?}"
        );
    }
}

#[test]
fn sidebar_programs_scroll_within_the_maximum_height() {
    let programs: Vec<OtherProgram> = (0..100)
        .map(|index| {
            other_program(
                &format!("p{index}"),
                &format!("Program {index}"),
                Some(1000 + index as u64),
                ProcessSource::Mcp,
                "",
                "MCP native · hint",
            )
        })
        .collect();
    let state = view_model_state();
    let chats = state.visible().chats(10_000.0);
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &chats,
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let texts = sidebar_texts(&positions);
    assert_has(&texts, "Program 0");
    assert_lacks(&texts, "Program 99");
    assert_has(&texts, "Claude Code");
    let heading = positions
        .iter()
        .find(|entry| entry.0 == "OTHER AI PROGRAMS")
        .map(|entry| entry.1)
        .expect("program list heading");
    let footer = positions
        .iter()
        .find(|entry| entry.0.contains("helpers running"))
        .map(|entry| entry.1)
        .expect("sidebar footer");
    assert!(
        footer.top() - heading.top() <= 220.0,
        "the list stays near its maximum height: {heading:?} {footer:?}"
    );
    assert!(footer.bottom() <= 600.0, "footer stays inside: {footer:?}");
}

#[test]
fn in_a_very_low_window_the_whole_sidebar_scrolls() {
    let programs: Vec<OtherProgram> = (0..64)
        .map(|index| {
            other_program(
                &format!("p{index}"),
                &format!("Program {index}"),
                Some(1000 + index as u64),
                ProcessSource::Foreign,
                "",
                "Foreign AI · hint",
            )
        })
        .collect();
    let chats = view_model_state().visible().chats(10_000.0);
    let ctx = egui::Context::default();
    style::init(&ctx);
    let height = logic::MIN_HEIGHT as f32;
    let mut frame = 0u32;
    let mut draw = |events| {
        sidebar_program_frame(
            &ctx,
            &mut frame,
            sidebar::Mode::Expanded,
            &chats,
            &programs,
            ProcessState::Ready,
            None,
            height,
            events,
        )
        .1
    };
    draw(Vec::new());
    let find = |positions: &[(String, egui::Rect)], text: &str| {
        positions
            .iter()
            .find(|entry| entry.0.contains(text))
            .map(|entry| entry.1)
    };
    let chat = find(&draw(Vec::new()), "Claude Code").expect("a chat");
    assert!(chat.bottom() < height, "a chat is in view: {chat:?}");
    draw(vec![egui::Event::PointerMoved(chat.center())]);
    for _ in 0..40 {
        draw(vec![egui::Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta: egui::vec2(0.0, -200.0),
            source: egui::MouseWheelSource::Wheel,
            phase: egui::TouchPhase::Move,
            modifiers: egui::Modifiers::NONE,
        }]);
    }
    let footer = find(&draw(Vec::new()), "v0.6.0").expect("the footer is drawn");
    assert!(footer.bottom() <= height, "it can be reached: {footer:?}");
}

#[test]
fn long_non_ascii_program_names_do_not_widen_the_sidebar() {
    let long_name = format!("{}🚀", "非常长的AI程序名称".repeat(30));
    let programs = [other_program(
        "p1",
        &long_name,
        Some(4200),
        ProcessSource::Unknown,
        "这是一条很长的说明文字，它也应该被截断而不是撑宽侧边栏",
        "Unknown · PID 4200 · activity unavailable",
    )];
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    for (text, rect) in &positions {
        assert!(
            rect.right() <= sidebar::SIDEBAR_WIDTH + 0.5,
            "{text:?} widened the sidebar: {rect:?}"
        );
    }
}

#[test]
fn right_click_and_shift_f10_report_the_program_menu() {
    let programs = [other_program(
        "p1",
        "Orbit Agent",
        Some(77),
        ProcessSource::Foreign,
        "",
        "Foreign AI · PID 77",
    )];
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let row = positions
        .iter()
        .find(|entry| entry.0 == "Orbit Agent")
        .map(|entry| entry.1)
        .expect("program row");
    let center = row.center();
    let _ = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![egui::Event::PointerMoved(center)],
    );
    let _ = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![secondary_button(center, true)],
    );
    let (action, _) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![secondary_button(center, false)],
    );
    let (id, pos) = action.program_menu.expect("right-click menu");
    assert_eq!(id, "process:p1");
    assert!(
        pos.x >= row.left() && pos.x <= row.right() && pos.y >= row.top() && pos.y <= row.bottom(),
        "menu opens at the pointer: {pos:?} {row:?}"
    );

    ctx.memory_mut(|memory| memory.request_focus(sidebar::program_row_id("process:p1")));
    let _ = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let (action, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Expanded,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    );
    let (id, pos) = action.program_menu.expect("Shift+F10 menu");
    assert_eq!(id, "process:p1");
    let row = positions
        .iter()
        .find(|entry| entry.0 == "Orbit Agent")
        .map(|entry| entry.1)
        .expect("program row for menu position");
    assert!(
        pos.x >= 0.0
            && pos.x <= sidebar::SIDEBAR_WIDTH
            && pos.y >= row.top()
            && pos.y <= row.bottom() + 24.0,
        "keyboard menu opens at the row: {pos:?} {row:?}"
    );
}

#[test]
fn icons_sidebar_shows_only_the_other_program_count() {
    let programs = [
        other_program("p1", "Orbit Agent", Some(1), ProcessSource::Mcp, "", "hint"),
        other_program("p2", "Nova AI", Some(2), ProcessSource::Foreign, "", "hint"),
        other_program("p3", "Mystery", None, ProcessSource::Unknown, "", "hint"),
    ];
    let ctx = app_context();
    let mut frame = 0u32;
    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Icons,
        &[],
        &programs,
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let texts = sidebar_texts(&positions);
    assert_has(&texts, "3");
    assert_lacks(&texts, "OTHER AI PROGRAMS");
    assert_lacks(&texts, "Orbit Agent");

    let (_, positions) = sidebar_program_frame(
        &ctx,
        &mut frame,
        sidebar::Mode::Icons,
        &[],
        &[],
        ProcessState::Ready,
        None,
        600.0,
        Vec::new(),
    );
    let texts = sidebar_texts(&positions);
    assert!(
        !texts.iter().any(|text| text.as_str() == "0"),
        "icons mode has no badge at zero: {texts:?}"
    );
    assert_lacks(&texts, "OTHER AI PROGRAMS");
}

#[test]
fn clicking_a_chat_name_folder_or_status_centers_on_the_chat() {
    let state = view_model_state();
    let now = 10_000.0;
    let chats = state.visible().chats(now);
    let running = state.visible().running_helpers();
    let palette = light_palette();

    for needle in ["Claude Code", "work/project", "working"] {
        let ctx = egui::Context::default();
        style::init(&ctx);
        ctx.set_theme(egui::ThemePreference::Light);
        style::apply_visuals(&ctx, palette, egui::Theme::Light);
        let mut frame = 0u32;
        let mut run = |events: Vec<egui::Event>| -> (Option<String>, Vec<(String, egui::Rect)>) {
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(900.0, 600.0),
                )),
                time: Some(f64::from(frame) * 0.1),
                events,
                ..Default::default()
            };
            frame += 1;
            let mut action = None;
            let output = ctx.run_ui(input, |ui| {
                egui::Panel::left("sidebar")
                    .exact_size(sidebar::SIDEBAR_WIDTH)
                    .resizable(false)
                    .frame(
                        egui::Frame::new()
                            .fill(palette.surface_subtle)
                            .inner_margin(egui::Margin::symmetric(8, 8)),
                    )
                    .show(ui, |ui| {
                        action = sidebar::show(
                            ui,
                            palette,
                            &chats,
                            "0.6.0",
                            running,
                            Default::default(),
                        )
                        .center_on;
                    });
            });
            let mut positions = Vec::new();
            for clipped in &output.shapes {
                collect_text_positions(&clipped.shape, &mut positions);
            }
            output.drop_without_applying_deltas();
            (action, positions)
        };

        let (_, positions) = run(Vec::new());
        let center = positions
            .iter()
            .find(|entry| entry.0.as_str() == needle)
            .map(|entry| entry.1.center())
            .unwrap_or_else(|| panic!("missing sidebar text {needle:?}"));
        let _ = run(vec![egui::Event::PointerMoved(center)]);
        let _ = run(vec![pointer_button(center, true)]);
        let (action, _) = run(vec![pointer_button(center, false)]);
        assert_eq!(action.as_deref(), Some("s1"), "clicking {needle:?}");
    }
}

#[test]
fn sidebar_manage_agent_hub_is_an_action_in_both_modes() {
    let palette = light_palette();
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let mut frame = 0u32;
    let mut run = |mode: sidebar::Mode, events: Vec<egui::Event>| {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(900.0, 600.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            events,
            ..Default::default()
        };
        frame += 1;
        let mut action = sidebar::SidebarAction::default();
        let output = ctx.run_ui(input, |ui| {
            egui::Panel::left("sidebar")
                .exact_size(sidebar::SIDEBAR_WIDTH)
                .resizable(false)
                .frame(
                    egui::Frame::new()
                        .fill(palette.surface_subtle)
                        .inner_margin(egui::Margin::symmetric(8, 8)),
                )
                .show(ui, |ui| {
                    action = sidebar::show(
                        ui,
                        palette,
                        &[],
                        "0.6.0",
                        0,
                        sidebar::Navigation {
                            mode,
                            view: sidebar::View::Settings,
                            ..Default::default()
                        },
                    );
                });
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        (action, positions)
    };

    for (mode, label) in [
        (sidebar::Mode::Expanded, "Manage Agent Hub"),
        (sidebar::Mode::Icons, "↗"),
    ] {
        let (_, positions) = run(mode, Vec::new());
        let center = positions
            .iter()
            .find(|entry| entry.0 == label)
            .map(|entry| entry.1.center())
            .unwrap_or_else(|| panic!("missing sidebar control {label:?}"));
        let _ = run(mode, vec![egui::Event::PointerMoved(center)]);
        let _ = run(mode, vec![pointer_button(center, true)]);
        let (action, _) = run(mode, vec![pointer_button(center, false)]);
        assert!(action.manager, "clicking {label:?} must set manager");
        assert_eq!(action.view, None, "clicking {label:?} must not pick a view");
        assert!(!action.toggle);
        assert!(!action.update);
        assert_eq!(action.open_program, None);
        assert_eq!(action.program_menu, None);
        assert_eq!(action.center_on, None);
    }
}

#[test]
fn headless_empty_state_sidebar_and_toolbar() {
    let state = base_state(vec![]);
    let chats = state.visible().chats(10_000.0);
    assert!(chats.is_empty());
    let running = state.visible().running_helpers();
    let palette = light_palette();
    let view = ToolbarView {
        view: sidebar::View::Canvas,
        preset: None,
        sidebar_visible: true,
        connected: true,
        status_message: None,
        show: ShowMode::Task,
        zoom_percent: 100,
    };
    let texts = render(900.0, 400.0, |ui| {
        egui::Panel::left("sidebar")
            .exact_size(sidebar::SIDEBAR_WIDTH)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface_subtle)
                    .inner_margin(egui::Margin::symmetric(8, 8)),
            )
            .show(ui, |ui| {
                let _ = sidebar::show(ui, palette, &chats, "", running, Default::default());
            });
        egui::Panel::top("toolbar")
            .exact_size(toolbar::TOOLBAR_HEIGHT)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface)
                    .inner_margin(egui::Margin::symmetric(10, 0)),
            )
            .show(ui, |ui| {
                let _ = toolbar::show(ui, palette, &view);
            });
    });
    assert_has(&texts, "No chats yet");
    assert_has(&texts, "v—");
    assert_has(&texts, "0 helpers running");
    assert_has(&texts, "Canvas");
    assert_has(&texts, "100%");
    assert_lacks(&texts, "Connection lost");
}

#[test]
fn number_keys_choose_the_show_mode_when_plain() {
    let ctx = egui::Context::default();
    style::init(&ctx);
    let mut time = 0.0;
    for (key, expected) in [
        (egui::Key::Num1, Some(ShowMode::Task)),
        (egui::Key::Num2, Some(ShowMode::Active)),
        (egui::Key::Num3, Some(ShowMode::All)),
    ] {
        let actions = read_key_actions(&ctx, time, vec![key_press(key, egui::Modifiers::NONE)]);
        time += 0.1;
        assert_eq!(actions.show, expected);
    }
    for modifiers in [
        egui::Modifiers::CTRL,
        egui::Modifiers::ALT,
        egui::Modifiers::SHIFT,
    ] {
        let actions = read_key_actions(&ctx, time, vec![key_press(egui::Key::Num1, modifiers)]);
        time += 0.1;
        assert_eq!(
            actions.show, None,
            "modifiers {modifiers:?} must not choose Show"
        );
    }

    // A focused text field keeps the shortcut keys for typing.
    let mut text = String::new();
    let edit_id = egui::Id::unique("number-key-focus");
    for frame in 0..2 {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(800.0, 600.0),
            )),
            time: Some(time),
            events: if frame == 1 {
                vec![key_press(egui::Key::Num1, egui::Modifiers::NONE)]
            } else {
                Vec::new()
            },
            ..Default::default()
        };
        time += 0.1;
        let mut actions = app::KeyActions::default();
        let output = ctx.run_ui(input, |ui| {
            if frame == 0 {
                let response = ui.add(egui::TextEdit::singleline(&mut text).id(edit_id));
                response.request_focus();
            } else {
                actions = app::read_keys(ui.ctx());
                let _ = ui.add(egui::TextEdit::singleline(&mut text).id(edit_id));
            }
        });
        output.drop_without_applying_deltas();
        if frame == 1 {
            assert_eq!(
                actions.show, None,
                "a focused text field must keep the number keys"
            );
        }
    }
}

#[test]
fn headless_toolbar_shows_connection_note_show_choice_and_controls() {
    let palette = light_palette();
    let view = ToolbarView {
        view: sidebar::View::Canvas,
        preset: None,
        sidebar_visible: false,
        connected: false,
        status_message: Some("Could not save setting."),
        show: ShowMode::Active,
        zoom_percent: 115,
    };
    let texts = render(1100.0, 200.0, |ui| {
        egui::Panel::top("toolbar")
            .exact_size(toolbar::TOOLBAR_HEIGHT)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface)
                    .inner_margin(egui::Margin::symmetric(10, 0)),
            )
            .show(ui, |ui| {
                let _ = toolbar::show(ui, palette, &view);
            });
    });
    assert_has(&texts, "Canvas");
    assert_has(&texts, "Connection lost — reconnecting…");
    assert_has(&texts, "Could not save setting.");
    assert_has(&texts, "Current task");
    assert_has(&texts, "Running");
    assert_has(&texts, "All");
    assert_has(&texts, "Clear finished");
    assert_has(&texts, "Auto arrange");
    assert_has(&texts, "Fit");
    assert_has(&texts, "115%");
    assert_has(&texts, "+");
    assert_has(&texts, "-");
}

fn inspector_state() -> SyncedState {
    let long_answer = format!("{}TAIL-MARKER", "word ".repeat(1500));
    base_state(vec![
        session_message(
            "s1",
            "claude",
            "Claude Code",
            Some("Please fix the bug"),
            2.0,
        ),
        change_with_items(
            "c1",
            "Fix bug",
            2000.0,
            vec![
                item_op("t1", ItemKind::Text, "Reading the file.", None, ""),
                item_op(
                    "t2",
                    ItemKind::Thinking,
                    "First thought line\nSecond thought line",
                    None,
                    "",
                ),
                item_op(
                    "t3",
                    ItemKind::Tool,
                    "read_file",
                    Some(ItemState::Running),
                    "src/main.rs",
                ),
                item_op("t4", ItemKind::Error, "Boom happened", None, "stack trace"),
            ],
            None,
        ),
        change_with_items(
            "c2",
            "Long answer",
            3000.0,
            vec![
                item_op("t5", ItemKind::Text, "Checking the logs.", None, ""),
                item_op("t6", ItemKind::Error, "First failure", None, "the detail"),
                item_op("t7", ItemKind::Text, &long_answer, None, ""),
            ],
            Some(EndRecord {
                status: EndStatus::Failed,
                at: 10_000.0,
                answer: long_answer,
                error: String::new(),
            }),
        ),
        change_with_items(
            "c3",
            "Broken helper",
            5000.0,
            vec![],
            Some(EndRecord {
                status: EndStatus::Timeout,
                at: 6000.0,
                answer: String::new(),
                error: "Timed out waiting for the tool.".to_owned(),
            }),
        ),
    ])
}

#[test]
fn headless_inspector_for_a_chat() {
    let state = inspector_state();
    let now = 10_000.0;
    let tree = state
        .visible()
        .visible_trees(ShowMode::All, now)
        .into_iter()
        .find(|tree| tree.key == "s1")
        .expect("chat tree");
    let node = tree
        .nodes
        .iter()
        .find(|node| node.id == "session:s1")
        .cloned()
        .expect("chat node");
    let palette = light_palette();
    let mut ui_state = InspectorState::default();
    let texts = render(1000.0, 1200.0, |ui| {
        let _ = inspector::panel(
            ui,
            palette,
            InspectorTarget::Chat {
                id: "session:s1",
                node: &node,
            },
            now,
            &mut ui_state,
        );
    });
    assert_has(&texts, "«Architect»");
    assert_has(&texts, "Please fix the bug");
    assert_has(&texts, "Harness");
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "Model");
    assert_has(&texts, "opus-5.5");
    assert_has(&texts, "Effort");
    assert_has(&texts, "high");
    assert_has(&texts, "Folder");
    assert_has(&texts, "C:\\work\\project");
    assert_has(&texts, "Status");
    assert_has(&texts, "working");
    assert_has(&texts, "Tasks");
    assert_has(&texts, "2");
    assert_has(&texts, "LAST PROMPT");
    assert_has(&texts, "Please fix the bug");
}

/// How long egui would wait before drawing the panel of this helper again without any input.
fn inspector_repaint_delay(call_id: &str) -> Duration {
    let state = inspector_state();
    let call = state.visible().call(call_id).cloned().expect("helper");
    let ctx = egui::Context::default();
    style::init(&ctx);
    let mut ui_state = InspectorState::default();
    let mut delay = Duration::ZERO;
    // The first frames ask for another one while sizes settle.
    for frame in 0..10 {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 1400.0),
            )),
            time: Some(f64::from(frame)),
            ..Default::default()
        };
        let output = ctx.run_ui(input, |ui| {
            let target = InspectorTarget::Helper {
                id: "call",
                call: &call,
            };
            let _ = inspector::panel(ui, light_palette(), target, 10_000.0, &mut ui_state);
        });
        delay = output
            .viewport_output
            .get(&egui::ViewportId::ROOT)
            .expect("main window")
            .repaint_delay;
        output.drop_without_applying_deltas();
    }
    delay
}

#[test]
fn inspector_keeps_time_only_while_its_helper_runs() {
    let running = inspector_repaint_delay("c1");
    assert!(
        running > Duration::ZERO && running <= Duration::from_secs(1),
        "{running:?}"
    );
    let finished = inspector_repaint_delay("c2");
    assert!(finished > Duration::from_secs(3600), "{finished:?}");
}

#[test]
fn headless_inspector_for_a_running_helper() {
    let state = inspector_state();
    let now = 10_000.0;
    let call = state.visible().call("c1").cloned().expect("running helper");
    let palette = light_palette();
    let mut ui_state = InspectorState::default();
    let texts = render(1000.0, 1400.0, |ui| {
        let _ = inspector::panel(
            ui,
            palette,
            InspectorTarget::Helper {
                id: "call:c1",
                call: &call,
            },
            now,
            &mut ui_state,
        );
    });
    assert_has(&texts, "«Implementor»");
    assert_has(&texts, "Fix bug");
    assert_has(&texts, "Status");
    assert_has(&texts, "working");
    assert_has(&texts, "Elapsed");
    assert_has(&texts, "8s");
    assert_has(&texts, "deepseek-v4");
    assert_has(&texts, "high");
    assert_has(&texts, "can edit");
    assert_has(&texts, "C:\\work\\project\\src");
    assert_has(&texts, "PROMPT");
    assert_has(&texts, "Do the task");
    assert_has(&texts, "Copy");
    assert_has(&texts, "STEPS (4)");
    assert_has(&texts, "Reading the file.");
    assert_has(&texts, "▸ Thinking");
    assert_lacks(&texts, "Second thought line");
    assert_has(&texts, "read_file");
    assert_has(&texts, "running");
    assert_has(&texts, "src/main.rs");
    assert_has(&texts, "Boom happened");
    assert_has(&texts, "stack trace");
    assert_lacks(&texts, "ANSWER");
    assert_lacks(&texts, "No steps recorded.");
}

#[test]
fn headless_inspector_for_a_failed_helper_with_a_very_long_answer() {
    let state = inspector_state();
    let now = 10_000.0;
    let call = state.visible().call("c2").cloned().expect("failed helper");
    let palette = light_palette();
    let mut ui_state = InspectorState::default();
    let texts = render(1000.0, 1400.0, |ui| {
        let _ = inspector::panel(
            ui,
            palette,
            InspectorTarget::Helper {
                id: "call:c2",
                call: &call,
            },
            now,
            &mut ui_state,
        );
    });
    assert_has(&texts, "«Implementor»");
    assert_has(&texts, "Long answer");
    assert_has(&texts, "failed");
    assert_has(&texts, "7s");
    // The last text repeats the answer, so it is hidden and only the two other steps remain.
    assert_has(&texts, "STEPS (2)");
    assert_has(&texts, "Checking the logs.");
    assert_has(&texts, "First failure");
    assert_has(&texts, "the detail");
    assert_has(&texts, "ANSWER");
    assert_lacks(&texts, "Show all");
    assert_has(&texts, "word word");
    assert_has(&texts, "TAIL-MARKER");
}

#[test]
fn headless_inspector_shows_the_end_error_without_an_answer() {
    let state = inspector_state();
    let now = 10_000.0;
    let call = state.visible().call("c3").cloned().expect("broken helper");
    let palette = light_palette();
    let mut ui_state = InspectorState::default();
    let texts = render(1000.0, 1400.0, |ui| {
        let _ = inspector::panel(
            ui,
            palette,
            InspectorTarget::Helper {
                id: "call:c3",
                call: &call,
            },
            now,
            &mut ui_state,
        );
    });
    assert_has(&texts, "Broken helper");
    assert_has(&texts, "timed out");
    assert_has(&texts, "TIMED OUT");
    assert_has(&texts, "Timed out waiting for the tool.");
    assert_has(&texts, "No steps recorded.");
}

#[test]
fn switching_helpers_resets_the_inspector_scroll_to_the_bottom() {
    let state = inspector_state();
    let now = 10_000.0;
    let long = state.visible().call("c2").cloned().expect("failed helper");
    let other = state.visible().call("c1").cloned().expect("running helper");
    let palette = light_palette();
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let mut ui_state = InspectorState::default();
    let screen = egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(1000.0, 320.0));
    let mut time = 0.0;
    let mut run =
        |shown: Option<(&Call, &str)>, events: Vec<egui::Event>| -> Vec<(String, egui::Rect)> {
            let input = egui::RawInput {
                screen_rect: Some(screen),
                time: Some(time),
                predicted_dt: 0.1,
                events,
                ..Default::default()
            };
            time += 0.1;
            let output = ctx.run_ui(input, |ui| match shown {
                Some((call, id)) => {
                    let _ = inspector::panel(
                        ui,
                        palette,
                        InspectorTarget::Helper { id, call },
                        now,
                        &mut ui_state,
                    );
                }
                None => ui_state.close(),
            });
            let mut positions = Vec::new();
            for clipped in &output.shapes {
                collect_text_positions(&clipped.shape, &mut positions);
            }
            output.drop_without_applying_deltas();
            positions
        };
    let answer_bottom_y = |positions: &[(String, egui::Rect)]| -> f32 {
        positions
            .iter()
            .find(|entry| entry.0.contains("TAIL-MARKER"))
            // egui does not draw what is scrolled out of view; here that is always below.
            .map_or(f32::INFINITY, |entry| entry.1.bottom())
    };

    // The long helper starts at the bottom.
    for _ in 0..3 {
        let _ = run(Some((&long, "call:c2")), Vec::new());
    }
    let positions = run(Some((&long, "call:c2")), Vec::new());
    let bottom_y = answer_bottom_y(&positions);
    assert!(
        bottom_y < screen.height(),
        "bottom should start visible: {bottom_y}"
    );

    // Scrolling up inside the open helper stops following the bottom.
    let wheel = egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, 500.0),
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers: egui::Modifiers::NONE,
    };
    let pointer = egui::Event::PointerMoved(egui::pos2(800.0, 160.0));
    let _ = run(
        Some((&long, "call:c2")),
        vec![pointer.clone(), wheel.clone()],
    );
    for _ in 0..40 {
        let _ = run(Some((&long, "call:c2")), Vec::new());
    }
    let positions = run(Some((&long, "call:c2")), Vec::new());
    let scrolled_y = answer_bottom_y(&positions);
    assert!(
        scrolled_y > screen.height(),
        "scrolling up should move the bottom off screen: {scrolled_y}"
    );

    // Closing the panel and opening the same helper again starts at the bottom.
    let _ = run(None, Vec::new());
    for _ in 0..4 {
        let _ = run(Some((&long, "call:c2")), Vec::new());
    }
    let positions = run(Some((&long, "call:c2")), Vec::new());
    let reopened_y = answer_bottom_y(&positions);
    assert!(
        reopened_y < screen.height(),
        "reopening the same helper should show the bottom: {reopened_y}"
    );
    let _ = run(Some((&long, "call:c2")), vec![pointer, wheel]);
    for _ in 0..40 {
        let _ = run(Some((&long, "call:c2")), Vec::new());
    }

    // Switching to another helper and back starts at the bottom again.
    let _ = run(Some((&other, "call:c1")), Vec::new());
    let _ = run(Some((&other, "call:c1")), Vec::new());
    for _ in 0..3 {
        let _ = run(Some((&long, "call:c2")), Vec::new());
    }
    let positions = run(Some((&long, "call:c2")), Vec::new());
    let reopened_y = answer_bottom_y(&positions);
    assert!(
        reopened_y < screen.height(),
        "reopening should show the bottom: {reopened_y}"
    );
    assert!(
        reopened_y > screen.height() * 0.5,
        "the reopened helper should be at the bottom: {reopened_y}"
    );

    // New text in the open helper still follows the bottom.
    let mut longer = long.clone();
    longer.end = None;
    longer.items.push(Item {
        key: "tail".to_owned(),
        kind: ItemKind::Text,
        text: "NEW TAIL MARKER".to_owned(),
        state: None,
        detail: String::new(),
    });
    for _ in 0..3 {
        let _ = run(Some((&longer, "call:c2")), Vec::new());
    }
    let positions = run(Some((&longer, "call:c2")), Vec::new());
    let marker_y = positions
        .iter()
        .find(|entry| entry.0.as_str() == "NEW TAIL MARKER")
        .map(|entry| entry.1.bottom())
        .expect("new tail marker");
    assert!(
        marker_y < screen.height(),
        "new text should be followed at the bottom: {marker_y}"
    );
}

#[test]
fn graphics_options_save_memory() {
    use eframe::{egui_wgpu::WgpuSetup, wgpu};
    let WgpuSetup::CreateNew(setup) =
        super::graphics_options(Some(wgpu::Backends::DX12)).wgpu_setup
    else {
        panic!("eframe must create the graphics device itself");
    };
    if wgpu::PowerPreference::from_env().is_none() {
        assert_eq!(setup.power_preference, wgpu::PowerPreference::LowPower);
    }
    assert_eq!(
        setup.instance_descriptor.backends,
        wgpu::Backends::DX12,
        "two backends at once double the memory use"
    );
}

#[test]
fn windows_tries_one_backend_after_another() {
    use eframe::wgpu::Backends;
    let attempts = super::backend_attempts(false);
    if cfg!(windows) {
        assert_eq!(
            attempts,
            vec![
                Some(Backends::VULKAN),
                Some(Backends::DX12),
                Some(Backends::GL)
            ],
            "fastest first, and a computer without Vulkan or DirectX 12 still gets a window"
        );
    } else {
        assert_eq!(attempts, vec![None]);
    }
    assert_eq!(
        super::backend_attempts(true),
        vec![None],
        "WGPU_BACKEND keeps eframe's own choice"
    );
}

#[test]
fn the_wheel_settings_leave_zoom_to_the_canvas() {
    let ctx = egui::Context::default();
    style::init(&ctx);
    let (line, zoom, keyboard_zoom) = ctx.options(|options| {
        let input = &options.input_options;
        (
            input.line_scroll_speed,
            input.scroll_zoom_speed,
            options.zoom_with_keyboard,
        )
    });
    assert_eq!(line, 100.0);
    assert_eq!(
        zoom, 0.0,
        "the canvas applies the page's raw Ctrl/Cmd wheel factor itself"
    );
    assert!(!keyboard_zoom, "plus and minus belong to the canvas");
}

#[test]
fn egui_does_not_apply_its_own_ctrl_wheel_zoom() {
    let ctx = egui::Context::default();
    style::init(&ctx);
    let mut total = 1.0_f64;
    for frame in 0..80 {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(800.0, 600.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            events: if frame == 0 {
                vec![egui::Event::MouseWheel {
                    unit: egui::MouseWheelUnit::Line,
                    delta: egui::vec2(0.0, 1.0),
                    phase: egui::TouchPhase::Move,
                    source: egui::MouseWheelSource::Unknown,
                    modifiers: egui::Modifiers::CTRL,
                }]
            } else {
                Vec::new()
            },
            ..Default::default()
        };
        let output = ctx.run_ui(input, |ui| {
            total *= f64::from(ui.input(|input| input.zoom_delta()));
        });
        output.drop_without_applying_deltas();
    }
    assert!(
        (total - 1.0).abs() < 1e-6,
        "the canvas applies the wheel factor itself; egui gave {total}"
    );
}

#[test]
fn native_focus_shortcuts_and_icon() {
    use sidebar::Mode::*;
    assert_eq!(Expanded.next(), Icons);
    assert_eq!(Icons.next(), Hidden);
    assert_eq!(Hidden.next(), Expanded);
    let keys = egui::Context::default();
    for (i, key) in [egui::Key::OpenBracket, egui::Key::CloseBracket]
        .into_iter()
        .enumerate()
    {
        assert_eq!(
            read_key_actions(&keys, i as f64, vec![key_press(key, egui::Modifiers::NONE)]).sibling,
            Some(i == 1)
        );
    }
    assert!(matches!(
        hub_protocol::StreamMessage::parse_line(r#"{"type":"focus"}"#, 0.0),
        Some(hub_protocol::StreamMessage::Focus)
    ));
    let ctx = egui::Context::default();
    assert!(
        read_key_actions(
            &ctx,
            0.0,
            vec![key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT)]
        )
        .shortcuts
    );
    let icon = super::window_icon();
    assert_eq!(icon.rgba.len(), (icon.width * icon.height * 4) as usize);
    assert!(
        icon.rgba
            .as_chunks::<4>()
            .0
            .iter()
            .any(|pixel| pixel[3] == 0)
    );
}

#[test]
fn first_window_keeps_the_hud_on_a_short_monitor() {
    let screen = logic::MonitorRect {
        x: 0.,
        y: 0.,
        w: 1280.,
        h: 720.,
    };
    let (width, height) = logic::first_inner_size(Some(&screen), 14., 38.);
    assert!(width + 14. <= screen.w && height + 38. <= screen.h - 70.);
    assert_eq!(
        logic::first_inner_size(None, 0., 0.),
        (logic::DEFAULT_WIDTH, logic::DEFAULT_HEIGHT)
    );
}

#[test]
fn flush_pending_bounds_before_shutdown_only_once() {
    let mut reporter = BoundsReporter::default();
    let first = bounds(2.0, 3.0, 900.0, 700.0);
    let last = bounds(4.0, 5.0, 900.0, 700.0);
    reporter.observe(Some(first), 0.0);
    reporter.observe(Some(last), 100.0);
    assert_eq!(reporter.flush(), Some(last));
    assert_eq!(reporter.flush(), None);
    assert_eq!(reporter.observe(Some(last), 1200.0), BoundsOutcome::Idle);
    reporter.observe(Some(first), 1300.0);
    assert_eq!(
        reporter.observe(Some(first), 3300.0),
        BoundsOutcome::Report(first)
    );
    assert_eq!(reporter.flush(), None);
}

#[test]
fn acceptance_multi_monitor_bounds_handle_negative_coords_mixed_dpi_and_disconnected_fallback() {
    let left = logic::monitor_rect(-1920, 0, 1920, 1080, 1.0).expect("left monitor");
    let primary = logic::monitor_rect(0, 0, 3840, 2160, 2.0).expect("primary monitor");
    let right = logic::monitor_rect(3840, -540, 1920, 1080, 1.5).expect("right monitor");
    assert_eq!(
        left,
        MonitorRect {
            x: -1920.0,
            y: 0.0,
            w: 1920.0,
            h: 1080.0,
        }
    );
    assert_eq!(
        primary,
        MonitorRect {
            x: 0.0,
            y: 0.0,
            w: 1920.0,
            h: 1080.0,
        }
    );
    assert_eq!(
        right,
        MonitorRect {
            x: 2560.0,
            y: -360.0,
            w: 1280.0,
            h: 720.0,
        }
    );
    let monitors = [left, primary, right];

    let on_left = bounds(-1500.0, 100.0, 1180.0, 760.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(on_left), &monitors),
        Some(on_left)
    );
    let straddling = bounds(-100.0, 50.0, 1180.0, 760.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(straddling), &monitors),
        Some(straddling)
    );
    let on_right = bounds(2600.0, -200.0, 1000.0, 600.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(on_right), &monitors),
        Some(on_right)
    );

    // A saved window on a disconnected monitor is dropped and the first window is centred on
    // the primary monitor, using its logical size after mixed DPI scaling.
    let disconnected = bounds(9000.0, 500.0, 1180.0, 760.0);
    assert_eq!(
        logic::filter_bounds_for_monitors(Some(disconnected), &monitors),
        None
    );
    let chrome_w = 14.0;
    let chrome_h = 38.0;
    let (width, height) = logic::first_inner_size(Some(&primary), chrome_w, chrome_h);
    let (width, height) = logic::limit_inner_size(width, height, 2.0, 8192);
    let (x, y) = logic::center_in_monitor(&primary, width + chrome_w, height + chrome_h);
    assert!(x >= primary.x && y >= primary.y);
    assert!(x + width + chrome_w <= primary.x + primary.w + 0.001);
    assert!(y + height + chrome_h <= primary.y + primary.h + 0.001);

    // Clamping keeps the graphical surface within the 8,192-pixel limit at high DPI too.
    for scale in [2.5, 4.0] {
        let (width, height) = logic::limit_inner_size(2048.0, 2048.0, scale, 8192);
        assert!(width * scale <= 8192.0 && height * scale <= 8192.0);
    }
}

#[test]
fn acceptance_large_transcript_renders_without_panic_or_text_truncation() {
    let payload = "lorem ipsum dolor sit amet ".repeat(80);
    assert!(payload.len() > 2048);
    let mut ops = Vec::with_capacity(500);
    for index in 0..500 {
        let text = if index == 499 {
            format!("{payload}TAIL-MARKER-499")
        } else {
            format!("{payload}item-{index}")
        };
        ops.push(item_op(
            &format!("k{index}"),
            ItemKind::Text,
            &text,
            None,
            "",
        ));
    }
    let state = base_state(vec![
        session_message("s1", "claude", "Claude Code", Some("Large transcript"), 2.0),
        change_with_items("big", "Large transcript", 1000.0, ops, None),
    ]);
    let call = state.visible().call("big").expect("large call").clone();
    assert_eq!(
        call.items.len(),
        400,
        "the state keeps the newest 400 items like the page"
    );
    assert_eq!(
        call.items.first().map(|item| item.key.as_str()),
        Some("k100")
    );
    assert_eq!(
        call.items.last().map(|item| item.key.as_str()),
        Some("k499")
    );
    let last = call.items.last().expect("last item");
    assert!(last.text.len() > 2048);
    assert!(last.text.ends_with("TAIL-MARKER-499"));

    let palette = light_palette();
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let mut ui_state = InspectorState::default();
    let mut texts = Vec::new();
    let mut all_texts = Vec::new();
    for frame in 0..4 {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 1200.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            ..Default::default()
        };
        let output = ctx.run_ui(input, |ui| {
            let target = InspectorTarget::Helper {
                id: "call:big",
                call: &call,
            };
            let _ = inspector::panel(ui, palette, target, 10_000.0, &mut ui_state);
        });
        texts.clear();
        for clipped in &output.shapes {
            collect_shape(&clipped.shape, &mut texts);
        }
        all_texts.extend(texts.iter().cloned());
        output.drop_without_applying_deltas();
    }
    assert_has(&all_texts, "STEPS (400)");
    assert_has(&texts, "TAIL-MARKER-499");
    assert_lacks(&texts, "Show all");
    assert_lacks(&texts, "Show less");
}

// ---------------------------------------------------------------------------
// Audit fixes

fn app_context() -> egui::Context {
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    let palette = style::palette_for(egui::Theme::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    ctx
}

fn run_app_frame(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: f64,
    events: Vec<egui::Event>,
) -> egui::FullOutput {
    run_app_frame_of_height(app, ctx, time, events, 700.0)
}

fn run_app_frame_of_height(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: f64,
    events: Vec<egui::Event>,
    height: f32,
) -> egui::FullOutput {
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(1000.0, height),
        )),
        time: Some(time),
        predicted_dt: 0.1,
        events,
        ..Default::default()
    };
    ctx.run_ui(input, |ui| app.test_frame(ui))
}

fn ui_test_app() -> app::ShellApp {
    let (handle, _commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(
        &mut app,
        session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0),
    );
    send_message(
        &mut app,
        change_with_items("c1", "Running helper", 1000.0, vec![], None),
    );
    send_message(&mut app, StreamMessage::Synced);
    app
}

#[test]
fn shortcuts_dialog_takes_focus_and_blocks_node_keys() {
    let mut app = ui_test_app();
    let ctx = app_context();
    let mut time = 0.0;
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;

    app.test_focus_node("call:c1");
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;
    let node_focus = ctx.memory(|memory| memory.focused()).expect("node focus");
    let before = app.test_node_rect("call:c1").expect("node rect");

    run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    time += 0.1;
    assert!(app.test_shortcuts_open());
    assert_ne!(
        ctx.memory(|memory| memory.focused()),
        Some(node_focus),
        "the dialog must take focus from the node"
    );

    run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::ArrowRight, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    time += 0.1;
    run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Enter, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_node_rect("call:c1"), Some(before));
    assert_eq!(app.test_selected(), None);

    if app.test_shortcuts_open() {
        run_app_frame(
            &mut app,
            &ctx,
            time,
            vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
        )
        .drop_without_applying_deltas();
    }
    assert!(!app.test_shortcuts_open());
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(node_focus));
}

#[test]
fn escape_in_empty_search_closes_inspector_and_selection() {
    let mut app = ui_test_app();
    let ctx = app_context();
    let mut time = 0.0;
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;

    app.test_select("call:c1");
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_selected(), Some("call:c1"));

    run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Slash, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    time += 0.1;
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;

    run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert_eq!(app.test_selected(), None);
}

#[test]
fn settings_answer_applies_settings_without_undoing_newer_choice() {
    let mut app = ui_test_app();
    send_message(
        &mut app,
        StreamMessage::parse_line(
            r#"{"type":"hello","version":"1","settings":{"theme":"light","show":"task"},"settingsRev":3}"#,
            0.0,
        )
        .expect("hello message"),
    );
    send_message(&mut app, StreamMessage::Synced);
    app.handle_event(ClientEvent::Disconnected { retry_in_ms: 1000 }, 0.0);

    app.handle_event(
        ClientEvent::SettingSaved {
            id: 1,
            rev: Some(4),
            settings: Some(serde_json::json!({ "theme": "dark", "show": "task" })),
        },
        0.0,
    );
    assert_eq!(app.test_settings().theme, hub_protocol::Theme::Dark);

    // A delayed older answer is ignored by the revision guard.
    app.handle_event(
        ClientEvent::SettingSaved {
            id: 2,
            rev: Some(2),
            settings: Some(serde_json::json!({ "theme": "light", "show": "task" })),
        },
        0.0,
    );
    assert_eq!(app.test_settings().theme, hub_protocol::Theme::Dark);

    app.choose_show(ShowMode::All);
    app.choose_show(ShowMode::Task);
    app.handle_event(
        ClientEvent::SettingSaved {
            id: 1,
            rev: Some(5),
            settings: Some(serde_json::json!({ "show": "all" })),
        },
        0.0,
    );
    assert_eq!(
        app.shown_mode(),
        ShowMode::Task,
        "an older answer must not undo the newer Show choice"
    );
    app.handle_event(
        ClientEvent::SettingSaved {
            id: 2,
            rev: Some(6),
            settings: Some(serde_json::json!({ "show": "task" })),
        },
        0.0,
    );
    assert_eq!(app.shown_mode(), ShowMode::Task);
}

#[test]
fn changelog_page_shows_the_load_error_next_to_retry() {
    let mut app = ui_test_app();
    let ctx = app_context();
    app.test_navigate(sidebar::View::Changelog);
    app.handle_event(
        ClientEvent::Response {
            request: Request::Changelog,
            result: Err("Harness Hub answered HTTP 500.".to_owned()),
        },
        0.0,
    );
    let output = run_app_frame(&mut app, &ctx, 0.0, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    assert_has(
        &texts,
        "Could not load changelog: Harness Hub answered HTTP 500.",
    );
    assert_has(&texts, "Retry loading changelog");
}

#[test]
fn icons_sidebar_hides_chats_and_open_harnesses() {
    let state = view_model_state();
    let chats = state.visible().chats(10_000.0);
    let open = vec!["claude".to_owned()];
    let palette = light_palette();
    let texts = render(900.0, 600.0, |ui| {
        egui::Panel::left("sidebar")
            .exact_size(54.0)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface_subtle)
                    .inner_margin(egui::Margin::symmetric(8, 8)),
            )
            .show(ui, |ui| {
                let _ = sidebar::show(
                    ui,
                    palette,
                    &chats,
                    "0.6.0",
                    1,
                    sidebar::Navigation {
                        mode: sidebar::Mode::Icons,
                        open: Some(&open),
                        ..Default::default()
                    },
                );
            });
    });
    assert_has(&texts, "▦");
    assert_lacks(&texts, "Claude Code");
    assert_lacks(&texts, "No chats yet");
    assert_lacks(&texts, "Open:");
}

#[test]
fn toolbar_fits_at_the_minimum_window_width() {
    let palette = light_palette();
    let view = ToolbarView {
        view: sidebar::View::Canvas,
        preset: Some(hub_protocol::PresetId::High),
        sidebar_visible: true,
        connected: false,
        status_message: Some("Could not save setting."),
        show: ShowMode::Task,
        zoom_percent: 115,
    };
    for width in [244.0, 406.0, 480.0] {
        let ctx = egui::Context::default();
        style::init(&ctx);
        ctx.set_theme(egui::ThemePreference::Light);
        style::apply_visuals(&ctx, palette, egui::Theme::Light);
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(width, 200.0),
            )),
            time: Some(0.0),
            ..Default::default()
        };
        let output = ctx.run_ui(input, |ui| {
            egui::Panel::top("toolbar")
                .exact_size(toolbar::TOOLBAR_HEIGHT)
                .resizable(false)
                .frame(
                    egui::Frame::new()
                        .fill(palette.surface)
                        .inner_margin(egui::Margin::symmetric(10, 0)),
                )
                .show(ui, |ui| {
                    let _ = toolbar::show(ui, palette, &view);
                });
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        for (text, rect) in positions {
            assert!(
                rect.left() >= -0.5 && rect.right() <= width + 0.5,
                "toolbar width {width}: {text:?} at {rect:?}"
            );
        }
    }
}

#[test]
fn close_request_hides_the_window_and_queues_bounds() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    let ctx = app_context();
    let mut viewports = egui::ViewportIdMap::default();
    viewports.insert(
        egui::ViewportId::ROOT,
        egui::ViewportInfo {
            outer_rect: Some(egui::Rect::from_min_size(
                egui::pos2(10.0, 20.0),
                egui::vec2(900.0, 700.0),
            )),
            events: vec![egui::ViewportEvent::Close],
            ..Default::default()
        },
    );
    let input = egui::RawInput {
        viewports,
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(900.0, 700.0),
        )),
        time: Some(0.0),
        ..Default::default()
    };
    let output = ctx.run_ui(input, |ui| app.test_tick(ui.ctx()));
    let commands_for_viewport = output
        .viewport_output
        .get(&egui::ViewportId::ROOT)
        .map(|viewport| viewport.commands.clone())
        .unwrap_or_default();
    output.drop_without_applying_deltas();
    assert!(
        commands_for_viewport.contains(&egui::ViewportCommand::Visible(false)),
        "close request must hide the window first: {commands_for_viewport:?}"
    );
    let mut reported = None;
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::ReportBounds(bounds) = command {
            reported = Some(bounds);
        }
    }
    assert_eq!(reported, Some(bounds(10.0, 20.0, 900.0, 700.0)));
}

fn process_message(state: ProcessState, processes: Vec<ProcessRecord>) -> StreamMessage {
    StreamMessage::Processes { state, processes }
}

#[test]
fn view_model_keeps_program_selection_when_it_moves_onto_a_card() {
    let mut state = base_state(vec![
        session_message(
            "s1",
            "claude",
            "Claude Code",
            Some("Please fix the bug"),
            2.0,
        ),
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Planning",
            )],
        ),
    ]);
    let mut view = ViewModel::default();
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 10_000.0);
    assert_eq!(view.programs().len(), 1);
    assert_eq!(view.programs()[0].id, "process:mcp:4200");
    assert_eq!(view.programs()[0].name, "Claude Code");
    assert_eq!(view.programs()[0].pid, Some(4200));
    view.select("process:mcp:4200");
    view.start_frame(state.visible(), ShowMode::All, 10_100.0);
    assert_eq!(view.selected(), Some("process:mcp:4200"));

    // Activity-only refresh keeps the selection.
    let applied = state.apply(
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
        10_200.0,
    );
    assert!(applied.changed);
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 10_300.0);
    assert_eq!(view.selected(), Some("process:mcp:4200"));

    // The program moves onto the chat's card: no longer a sidebar row, still selected.
    let moved = ProcessRecord {
        chats: vec!["s1".to_owned()],
        ..sidebar_process(
            "mcp:4200",
            Some(4200),
            "claude",
            "claude.exe",
            ProcessSource::Mcp,
            ProcessStatus::Working,
            "Running the chat",
        )
    };
    let applied = state.apply(process_message(ProcessState::Ready, vec![moved]), 10_400.0);
    assert!(applied.changed);
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 10_500.0);
    assert!(view.programs().is_empty(), "the program has a card now");
    assert_eq!(view.selected(), Some("process:mcp:4200"));

    // A final frame with the same key does not rebuild the cached program list.
    let rebuilds = view.rebuild_count();
    view.start_frame(state.visible(), ShowMode::All, 10_600.0);
    assert_eq!(view.rebuild_count(), rebuilds);

    // The record disappears, so the selection goes too.
    state.apply(process_message(ProcessState::Ready, vec![]), 10_700.0);
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 10_800.0);
    assert_eq!(view.selected(), None);
}

#[test]
fn headless_inspector_for_an_ai_process_is_read_only() {
    let process = sidebar_process(
        "mcp:4200",
        Some(4200),
        "claude",
        "claude.exe",
        ProcessSource::Mcp,
        ProcessStatus::Working,
        "Building the canvas UI",
    );
    let palette = light_palette();
    let mut ui_state = InspectorState::default();
    let texts = render(1000.0, 1400.0, |ui| {
        let _ = inspector::panel(
            ui,
            palette,
            InspectorTarget::Process {
                id: "process:mcp:4200",
                process: &process,
            },
            10_000.0,
            &mut ui_state,
        );
    });
    assert_has(&texts, "«AI Program»");
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "Provenance");
    assert_has(&texts, "MCP native");
    assert_has(&texts, "PID");
    assert_has(&texts, "PID 4200");
    assert_has(&texts, "Status");
    assert_has(&texts, "working");
    assert_has(&texts, "Last seen");
    assert_has(&texts, "2023-11-14 22:13:20 UTC");
    assert_has(&texts, "DESCRIPTION");
    assert_has(&texts, "Building the canvas UI");
    assert_has(&texts, "Copy MD");
    for call_control in ["PROMPT", "STEPS", "ANSWER", "Role", "Elapsed", "Asked by"] {
        assert_lacks(&texts, call_control);
    }
    // Sibling stepping is disabled for a process selection.
    assert_eq!(ui_state.sibling(true), None);
    assert_eq!(ui_state.sibling(false), None);
}

#[test]
fn app_selects_process_opens_inspector_and_clears_when_it_disappears() {
    let mut app = ui_test_app();
    // Keep only the chat-free program so its description lives in the program list, not a card.
    send_message(
        &mut app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
    );
    let ctx = app_context();
    let mut time = 0.0;
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "4200");
    assert_lacks(&texts, "Building the canvas UI");
    time += 0.1;
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;

    app.test_select("process:mcp:4200");
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_has(&texts, "«AI Program»");
    assert_has(&texts, "Building the canvas UI");
    assert_has(&texts, "Last seen");
    assert_has(&texts, "2023-11-14 22:13:20 UTC");
    assert_lacks(&texts, "STEPS");
    assert_eq!(app.test_selected(), Some("process:mcp:4200"));

    // Activity refresh keeps the inspector and selection.
    send_message(
        &mut app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Refining the inspector",
            )],
        ),
    );
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_selected(), Some("process:mcp:4200"));
    assert_has(&texts, "Refining the inspector");

    // The process disappearing closes the inspector and drops the selection.
    send_message(&mut app, process_message(ProcessState::Ready, vec![]));
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    assert_eq!(app.test_selected(), None);
    assert_lacks(&texts, "«AI Program»");
}

#[test]
fn open_program_from_another_view_selects_and_opens_the_inspector() {
    let (handle, _commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(
        &mut app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
    );
    send_message(&mut app, StreamMessage::Synced);
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..2 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    app.test_navigate(sidebar::View::Settings);
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(app.test_page(), sidebar::View::Settings);

    click_text(&mut app, &ctx, &mut time, "Claude Code");
    assert_eq!(app.test_page(), sidebar::View::Canvas);
    assert_eq!(app.test_selected(), Some("process:mcp:4200"));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "«AI Program»");
    assert_has(&texts, "Building the canvas UI");
}

fn program_menu_app() -> (app::ShellApp, TestCommands) {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(
        &mut app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "deepseek",
                "deepseek.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
    );
    send_message(&mut app, StreamMessage::Synced);
    while commands.try_recv().is_ok() {}
    (app, commands)
}

#[test]
fn program_menu_also_opens_while_another_view_is_shown() {
    let (mut app, _commands) = program_menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    app.test_navigate(sidebar::View::Settings);
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(app.test_page(), sidebar::View::Settings);
    right_click_text(&mut app, &ctx, &mut time, "4200");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Open details");
    assert_has(&texts, "Copy process ID");
    assert_eq!(app.test_page(), sidebar::View::Settings);
    assert!(app.test_program_menu_open());
}

#[test]
fn program_menu_choices_open_copy_and_update() {
    let (mut app, mut commands) = program_menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }

    right_click_text(&mut app, &ctx, &mut time, "4200");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    for needle in ["Open details", "Copy process ID", "Update DeepSeek Harness"] {
        assert_has(&texts, needle);
    }

    let output = click_text(&mut app, &ctx, &mut time, "Copy process ID");
    assert_eq!(copy_text(&output), "4200");
    assert_eq!(app.test_note(), Some("Copied."));

    right_click_text(&mut app, &ctx, &mut time, "4200");
    click_text(&mut app, &ctx, &mut time, "Open details");
    assert_eq!(app.test_page(), sidebar::View::Canvas);
    assert_eq!(app.test_selected(), Some("process:mcp:4200"));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_has(&texts, "«AI Program»");
    assert_eq!(
        ctx.memory(|memory| memory.focused()),
        Some(sidebar::program_row_id("process:mcp:4200")),
        "focus returns to the row after a menu choice"
    );

    right_click_text(&mut app, &ctx, &mut time, "4200");
    click_text(&mut app, &ctx, &mut time, "Update DeepSeek Harness");
    assert_eq!(app.test_note(), Some("Updating DeepSeek Harness…"));
    assert_eq!(app.busy(), None);
    let requested = take_requested_commands(&mut commands);
    assert_eq!(requested, vec![Request::ClientUpdate("deepseek")]);
}

#[test]
fn program_menu_closes_when_its_program_disappears() {
    let (mut app, _commands) = program_menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "4200");
    assert!(app.test_program_menu_open());
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Open details");

    send_message(&mut app, process_message(ProcessState::Ready, vec![]));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert!(!app.test_program_menu_open());
    assert_lacks(&texts, "Open details");
}

#[test]
fn escape_closes_the_program_menu_but_not_the_inspector() {
    let (mut app, _commands) = program_menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    app.test_select("process:mcp:4200");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "«AI Program»");

    right_click_text(&mut app, &ctx, &mut time, "4200");
    assert!(app.test_program_menu_open());
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert!(!app.test_program_menu_open());
    assert_eq!(app.test_selected(), Some("process:mcp:4200"));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_has(&texts, "«AI Program»");
    assert_eq!(
        ctx.memory(|memory| memory.focused()),
        Some(sidebar::program_row_id("process:mcp:4200")),
        "focus returns to the row after Escape"
    );
}

#[test]
fn tab_closes_the_program_menu_and_keeps_the_focus_on_its_row() {
    for modifiers in [egui::Modifiers::NONE, egui::Modifiers::SHIFT] {
        let (mut app, _commands) = program_menu_app();
        let ctx = app_context();
        let mut time = 0.0;
        for _ in 0..3 {
            next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        right_click_text(&mut app, &ctx, &mut time, "4200");
        assert!(app.test_program_menu_open());
        let tab = vec![key_press(egui::Key::Tab, modifiers)];
        next_frame(&mut app, &ctx, &mut time, tab).drop_without_applying_deltas();
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        assert!(!app.test_program_menu_open());
        assert_eq!(
            ctx.memory(|memory| memory.focused()),
            Some(sidebar::program_row_id("process:mcp:4200")),
            "{modifiers:?}"
        );
    }
}

#[test]
fn the_program_menu_closes_when_its_row_moves_or_the_window_loses_the_focus() {
    let wheel = egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, -20.0),
        source: egui::MouseWheelSource::Wheel,
        phase: egui::TouchPhase::Move,
        modifiers: egui::Modifiers::NONE,
    };
    for event in [wheel, egui::Event::WindowFocused(false)] {
        let (mut app, _commands) = program_menu_app();
        let ctx = app_context();
        let mut time = 0.0;
        for _ in 0..3 {
            next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        right_click_text(&mut app, &ctx, &mut time, "4200");
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        assert!(app.test_program_menu_open(), "it stays open by itself");
        next_frame(&mut app, &ctx, &mut time, vec![event.clone()]).drop_without_applying_deltas();
        assert!(!app.test_program_menu_open(), "{event:?}");
    }
}

#[test]
fn program_menu_keeps_shortcuts_and_canvas_keys_quiet() {
    let (mut app, _commands) = program_menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    assert_eq!(app.shown_mode(), ShowMode::Task);
    right_click_text(&mut app, &ctx, &mut time, "4200");
    assert!(app.test_program_menu_open());

    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Num3, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert_eq!(app.shown_mode(), ShowMode::Task);
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    assert!(!app.test_shortcuts_open());
    assert!(app.test_program_menu_open());

    app.test_select("process:mcp:4200");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert!(!app.test_program_menu_open());
    assert_eq!(app.test_selected(), Some("process:mcp:4200"));
}

#[test]
fn saved_or_sent_canvas_sources_is_ignored() {
    let (handle, _commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    send_message(
        &mut app,
        StreamMessage::parse_line(
            r#"{"type":"settings","settings":{"canvasSources":"foreign"}}"#,
            0.0,
        )
        .expect("settings message"),
    );
    assert_eq!(app.test_settings().show, ShowMode::Task);
    send_message(
        &mut app,
        StreamMessage::parse_line(
            r#"{"type":"settings","settings":{"canvasSources":"mcp+foreign","show":"all"}}"#,
            0.0,
        )
        .expect("settings message"),
    );
    assert_eq!(app.test_settings().show, ShowMode::All);
}

#[test]
fn choosing_a_chat_in_the_sidebar_centers_it_without_saving_settings() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(
        &mut app,
        StreamMessage::parse_line(
            r#"{"type":"settings","settings":{"show":"all","theme":"light"}}"#,
            0.0,
        )
        .expect("settings"),
    );
    send_message(
        &mut app,
        session_message("s1", "claude", "Claude Code", Some("Fix"), 2.0),
    );
    send_message(
        &mut app,
        change_with_items("c1", "Running helper", 1000.0, vec![], None),
    );
    send_message(&mut app, StreamMessage::Synced);
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    while commands.try_recv().is_ok() {}
    click_text(&mut app, &ctx, &mut time, "Claude Code");
    assert_eq!(app.test_page(), sidebar::View::Canvas);
    let mut patches = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::SaveSettings { patch, .. } = command {
            patches.push(patch);
        }
    }
    assert!(
        patches.is_empty(),
        "centering a chat saves no setting: {patches:?}"
    );
}

#[test]
fn a_saved_setting_still_round_trips_show() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    app.choose_show(ShowMode::All);
    let mut patches = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::SaveSettings { patch, .. } = command {
            patches.push(patch);
        }
    }
    assert_eq!(patches, vec![serde_json::json!({"show": "all"})]);
}

// ---------------------------------------------------------------------------
// Terminal page and sidebar glyphs

#[derive(Default)]
struct FakeTerminalState {
    focused: bool,
    running: bool,
    show_calls: usize,
    read_calls: usize,
    stop_calls: usize,
    colors: Option<TerminalColors>,
}

type FakeTerminalStateRef = Arc<Mutex<FakeTerminalState>>;
type TestCommands = tokio::sync::mpsc::UnboundedReceiver<ClientCommand>;

struct FakeTerminal {
    state: FakeTerminalStateRef,
}

impl TerminalView for FakeTerminal {
    fn read_output(&mut self, _ctx: &egui::Context) {
        self.state.lock().expect("fake terminal state").read_calls += 1;
    }

    fn show(&mut self, _ui: &mut egui::Ui, colors: &TerminalColors) {
        let mut state = self.state.lock().expect("fake terminal state");
        state.show_calls += 1;
        state.colors = Some(*colors);
    }

    fn has_focus(&self) -> bool {
        self.state.lock().expect("fake terminal state").focused
    }

    fn is_running(&self) -> bool {
        self.state.lock().expect("fake terminal state").running
    }

    fn stop(&mut self) {
        let mut state = self.state.lock().expect("fake terminal state");
        state.stop_calls += 1;
        state.running = false;
    }
}

fn fake_terminal(focused: bool, running: bool) -> (FakeTerminal, FakeTerminalStateRef) {
    let state = Arc::new(Mutex::new(FakeTerminalState {
        focused,
        running,
        ..FakeTerminalState::default()
    }));
    let fake = FakeTerminal {
        state: Arc::clone(&state),
    };
    (fake, state)
}

fn app_with_terminal(
    focused: bool,
    running: bool,
) -> (app::ShellApp, FakeTerminalStateRef, TestCommands) {
    let (handle, commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    let (fake, state) = fake_terminal(focused, running);
    app.test_set_terminal(Box::new(fake));
    send_message(&mut app, hello_message());
    send_message(
        &mut app,
        session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0),
    );
    send_message(
        &mut app,
        change_with_items("c1", "Running helper", 1000.0, vec![], None),
    );
    send_message(&mut app, StreamMessage::Synced);
    (app, state, commands)
}

fn take_requested_commands(commands: &mut TestCommands) -> Vec<Request> {
    let mut requested = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::Request(request) = command {
            requested.push(request);
        }
    }
    requested
}

fn click_app_exact(app: &mut app::ShellApp, ctx: &egui::Context, time: &mut f64, exact: &str) {
    let mut positions = Vec::new();
    for _ in 0..2 {
        let output = run_app_frame_of_height(app, ctx, *time, Vec::new(), 3000.0);
        positions.clear();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        *time += 0.1;
    }
    let pos = positions
        .iter()
        .find(|(text, _)| text == exact)
        .map(|(_, rect)| rect.center())
        .unwrap_or_else(|| {
            panic!(
                "missing {exact:?}; rendered: {:?}",
                positions
                    .iter()
                    .map(|(text, _)| text.as_str())
                    .collect::<Vec<_>>()
            )
        });
    let output = run_app_frame_of_height(
        app,
        ctx,
        *time,
        vec![egui::Event::PointerMoved(pos)],
        3000.0,
    );
    output.drop_without_applying_deltas();
    *time += 0.1;
    let output = run_app_frame_of_height(app, ctx, *time, vec![pointer_button(pos, true)], 3000.0);
    output.drop_without_applying_deltas();
    *time += 0.1;
    let output = run_app_frame_of_height(app, ctx, *time, vec![pointer_button(pos, false)], 3000.0);
    output.drop_without_applying_deltas();
    *time += 0.1;
}

#[test]
fn sidebar_glyphs_exist_in_the_bundled_fonts() {
    let ctx = egui::Context::default();
    style::init(&ctx);
    let font = egui::FontId::monospace(12.0);
    let mut glyphs: Vec<&str> = sidebar::NAV_VIEWS.iter().map(|(_, glyph)| *glyph).collect();
    glyphs.extend([
        sidebar::FOLD_GLYPH,
        sidebar::MANAGER_GLYPH,
        sidebar::UPDATE_GLYPH,
    ]);
    ctx.fonts_mut(|fonts| {
        for glyph in glyphs {
            assert!(
                fonts.has_glyphs(&font, glyph),
                "bundled fonts lack sidebar glyph {glyph:?}"
            );
        }
    });
}

#[test]
fn sidebar_lists_terminal_between_presets_and_changelog() {
    let views: Vec<sidebar::View> = sidebar::NAV_VIEWS.iter().map(|(view, _)| *view).collect();
    assert_eq!(
        views,
        vec![
            sidebar::View::Canvas,
            sidebar::View::Presets,
            sidebar::View::Terminal,
            sidebar::View::Changelog,
            sidebar::View::Settings,
        ]
    );
    assert_eq!(sidebar::View::Terminal.title(), "Terminal");
}

#[test]
fn terminal_colours_come_from_the_palette() {
    let light = terminal::colors(&crate::theme::LIGHT);
    assert_eq!(light.background, crate::theme::LIGHT.code_bg);
    assert_eq!(light.foreground, crate::theme::LIGHT.fg);
    assert_eq!(light.muted, crate::theme::LIGHT.fg_muted);
    assert_eq!(light.accent, crate::theme::LIGHT.accent);
    assert_eq!(light.selection, crate::theme::LIGHT.accent_soft);
    assert_eq!(light.error, crate::theme::LIGHT.status_failed);

    let dark = terminal::colors(&crate::theme::DARK);
    assert_eq!(dark.background, crate::theme::DARK.code_bg);
    assert_eq!(dark.foreground, crate::theme::DARK.fg);
    assert_eq!(dark.error, crate::theme::DARK.status_failed);
}

#[test]
fn terminal_page_opens_from_the_sidebar_keeps_running_and_returns_to_canvas() {
    let (mut app, state, mut commands) = app_with_terminal(false, false);
    send_message(
        &mut app,
        StreamMessage::parse_line(r#"{"type":"settings","settings":{"theme":"light"}}"#, 0.0)
            .expect("settings message"),
    );
    let ctx = app_context();
    let mut time = 0.0;
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_page(), sidebar::View::Canvas);
    assert_has(&texts, "Terminal");
    assert_eq!(state.lock().unwrap().show_calls, 0);

    click_app_exact(&mut app, &ctx, &mut time, "Terminal");
    assert_eq!(app.test_page(), sidebar::View::Terminal);
    {
        let state = state.lock().unwrap();
        assert!(
            state.show_calls >= 1,
            "the terminal page must draw the panel"
        );
        assert_eq!(state.colors, Some(terminal::colors(&crate::theme::LIGHT)));
        assert_eq!(state.stop_calls, 0);
    }

    // Looking at another page hides the terminal but leaves it running.
    app.test_navigate(sidebar::View::Settings);
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_page(), sidebar::View::Settings);
    {
        let state = state.lock().unwrap();
        assert_eq!(state.stop_calls, 0);
    }
    let (shown_before, read_before) = {
        let state = state.lock().unwrap();
        (state.show_calls, state.read_calls)
    };
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.show_calls, shown_before);
        assert!(
            state.read_calls > read_before,
            "a hidden terminal must keep reading"
        );
    }

    // Ctrl+` opens the terminal again and a second press returns to the canvas.
    let output = run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Backtick, egui::Modifiers::COMMAND)],
    );
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_page(), sidebar::View::Terminal);
    let output = run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Backtick, egui::Modifiers::COMMAND)],
    );
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_page(), sidebar::View::Canvas);

    // The same shortcut leaves the terminal even while it has the keyboard.
    state.lock().unwrap().focused = true;
    app.test_navigate(sidebar::View::Terminal);
    let output = run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::Backtick, egui::Modifiers::COMMAND)],
    );
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(app.test_page(), sidebar::View::Canvas);
    assert_eq!(state.lock().unwrap().stop_calls, 0);

    // A hidden terminal does not leave its focus blocking the other pages' shortcuts.
    let output = run_app_frame(
        &mut app,
        &ctx,
        time,
        vec![key_press(egui::Key::P, egui::Modifiers::NONE)],
    );
    output.drop_without_applying_deltas();
    assert_eq!(app.test_page(), sidebar::View::Presets);
    let _ = take_requested_commands(&mut commands);
}

fn read_key_actions_when_terminal_focused(
    ctx: &egui::Context,
    time: f64,
    events: Vec<egui::Event>,
) -> app::KeyActions {
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(800.0, 600.0),
        )),
        time: Some(time),
        events,
        ..Default::default()
    };
    let mut actions = app::KeyActions::default();
    let output = ctx.run_ui(input, |ui| {
        actions = app::read_keys_for(ui.ctx(), true);
    });
    output.drop_without_applying_deltas();
    actions
}

#[test]
fn terminal_focus_keeps_every_window_shortcut_quiet_except_its_toggle() {
    let ctx = egui::Context::default();
    style::init(&ctx);
    let events = vec![
        key_press(egui::Key::P, egui::Modifiers::NONE),
        key_press(egui::Key::F, egui::Modifiers::NONE),
        key_press(egui::Key::A, egui::Modifiers::NONE),
        key_press(egui::Key::Num0, egui::Modifiers::NONE),
        key_press(egui::Key::Num1, egui::Modifiers::NONE),
        key_press(egui::Key::Num2, egui::Modifiers::NONE),
        key_press(egui::Key::Num3, egui::Modifiers::NONE),
        key_press(egui::Key::Slash, egui::Modifiers::NONE),
        key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT),
        key_press(egui::Key::Plus, egui::Modifiers::NONE),
        key_press(egui::Key::Minus, egui::Modifiers::NONE),
        key_press(egui::Key::B, egui::Modifiers::COMMAND),
        key_press(egui::Key::Escape, egui::Modifiers::NONE),
        key_press(egui::Key::ArrowRight, egui::Modifiers::NONE),
        key_press(egui::Key::Backtick, egui::Modifiers::COMMAND),
    ];
    let actions = read_key_actions_when_terminal_focused(&ctx, 0.0, events);
    assert_eq!(
        actions,
        app::KeyActions {
            terminal: true,
            ..app::KeyActions::default()
        }
    );

    // Without Ctrl+` the terminal keeps every key for the shell.
    let actions = read_key_actions_when_terminal_focused(
        &ctx,
        0.1,
        vec![
            key_press(egui::Key::P, egui::Modifiers::NONE),
            key_press(egui::Key::Escape, egui::Modifiers::NONE),
        ],
    );
    assert_eq!(actions, app::KeyActions::default());
}

#[test]
fn terminal_focus_stops_sidebar_shortcuts_in_the_app() {
    let (mut app, state, _commands) = app_with_terminal(true, false);
    state.lock().unwrap().focused = true;
    let ctx = app_context();
    let mut time = 0.0;
    run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;
    app.test_select("call:c1");
    app.test_navigate(sidebar::View::Terminal);
    for event in [
        key_press(egui::Key::P, egui::Modifiers::NONE),
        key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT),
        key_press(egui::Key::Escape, egui::Modifiers::NONE),
        key_press(egui::Key::B, egui::Modifiers::COMMAND),
    ] {
        let output = run_app_frame(&mut app, &ctx, time, vec![event]);
        output.drop_without_applying_deltas();
        time += 0.1;
    }
    assert_eq!(app.test_page(), sidebar::View::Terminal);
    assert!(!app.test_shortcuts_open());
    assert_eq!(app.test_selected(), Some("call:c1"));
}

#[test]
fn terminal_shortcut_row_is_in_the_dialog_reference() {
    assert!(
        super::shortcuts::ROWS
            .iter()
            .any(|(description, keys)| description.contains("Terminal") && keys.contains('`')),
        "the shortcuts dialog must list Ctrl+`"
    );
}

#[test]
fn update_and_restart_warn_first_while_the_terminal_runs() {
    for (request, busy) in [(Request::Update, "update"), (Request::Restart, "restart")] {
        let (mut app, state, mut commands) = app_with_terminal(false, true);
        let ctx = app_context();
        let mut time = 0.0;
        run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
        time += 0.1;
        let _ = take_requested_commands(&mut commands);

        app.request(request);
        assert!(app.test_terminal_confirm_open());
        assert_eq!(app.busy(), None);
        // The first frame only measures the dialog.
        run_app_frame(&mut app, &ctx, time, Vec::new()).drop_without_applying_deltas();
        time += 0.1;
        let output = run_app_frame(&mut app, &ctx, time, Vec::new());
        let mut texts = Vec::new();
        for clipped in &output.shapes {
            collect_shape(&clipped.shape, &mut texts);
        }
        output.drop_without_applying_deltas();
        time += 0.1;
        assert_has(
            &texts,
            "The terminal is still open. Its programs end when Harness Hub restarts.",
        );
        assert_has(&texts, "Continue");
        assert_has(&texts, "Cancel");
        assert!(take_requested_commands(&mut commands).is_empty());

        click_app_exact(&mut app, &ctx, &mut time, "Cancel");
        assert!(!app.test_terminal_confirm_open());
        assert!(state.lock().unwrap().running);
        assert_eq!(state.lock().unwrap().stop_calls, 0);
        assert!(take_requested_commands(&mut commands).is_empty());

        app.request(request);
        assert!(app.test_terminal_confirm_open());
        click_app_exact(&mut app, &ctx, &mut time, "Continue");
        assert!(!app.test_terminal_confirm_open());
        assert!(!state.lock().unwrap().running);
        assert_eq!(state.lock().unwrap().stop_calls, 1);
        assert_eq!(app.busy(), Some(busy));
        assert_eq!(take_requested_commands(&mut commands), vec![request]);
    }
}

#[test]
fn update_and_restart_skip_the_warning_when_no_terminal_runs() {
    let (mut app, state, mut commands) = app_with_terminal(false, false);
    let ctx = app_context();
    run_app_frame(&mut app, &ctx, 0.0, Vec::new()).drop_without_applying_deltas();
    let _ = take_requested_commands(&mut commands);
    app.request(Request::Restart);
    assert!(!app.test_terminal_confirm_open());
    assert_eq!(app.busy(), Some("restart"));
    assert_eq!(
        take_requested_commands(&mut commands),
        vec![Request::Restart]
    );
    assert_eq!(state.lock().unwrap().stop_calls, 0);
}

#[test]
fn closing_the_window_stops_the_terminal() {
    let (mut app, state, _commands) = app_with_terminal(false, true);
    let ctx = app_context();
    let mut viewports = egui::ViewportIdMap::default();
    viewports.insert(
        egui::ViewportId::ROOT,
        egui::ViewportInfo {
            outer_rect: Some(egui::Rect::from_min_size(
                egui::pos2(10.0, 20.0),
                egui::vec2(900.0, 700.0),
            )),
            events: vec![egui::ViewportEvent::Close],
            ..Default::default()
        },
    );
    let input = egui::RawInput {
        viewports,
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(900.0, 700.0),
        )),
        time: Some(0.0),
        ..Default::default()
    };
    let output = ctx.run_ui(input, |ui| app.test_tick(ui.ctx()));
    output.drop_without_applying_deltas();
    assert!(state.lock().unwrap().stop_calls >= 1);
    assert!(!state.lock().unwrap().running);
}

#[test]
fn template_patch_goes_through_the_page_save_path() {
    let mut template_settings = serde_json::Map::new();
    template_settings.insert("preset".to_owned(), serde_json::json!("low"));
    for key in hub_protocol::RoleKey::ALL {
        template_settings.insert(key.setting_name().to_owned(), serde_json::Value::Null);
    }
    let pipeline = serde_json::json!({
        "templates": [{
            "id": "quick",
            "title": "Quick",
            "summary": "A small preset.",
            "preset": "low",
            "settings": template_settings
        }]
    });

    let (mut app, _state, mut commands) = app_with_terminal(false, false);
    let ctx = app_context();
    let mut time = 0.0;
    app.test_navigate(sidebar::View::Presets);
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;
    app.handle_event(
        ClientEvent::Response {
            request: Request::Pipeline,
            result: Ok(pipeline),
        },
        0.0,
    );
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;

    click_app_exact(&mut app, &ctx, &mut time, "Use template");
    let mut saved = None;
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::SaveSettings { id, patch } = command {
            saved = Some((id, patch));
        }
    }
    let (id, patch) = saved.expect("template save command");
    let object = patch.as_object().expect("object patch");
    assert_eq!(object.len(), 13);
    assert_eq!(object.get("preset"), Some(&serde_json::json!("low")));
    for key in hub_protocol::RoleKey::ALL {
        assert!(
            object.contains_key(key.setting_name()),
            "missing {}",
            key.setting_name()
        );
    }

    app.handle_event(
        ClientEvent::SettingFailed {
            id,
            message: "Could not save setting.".to_owned(),
        },
        0.0,
    );
    let output = run_app_frame(&mut app, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    assert_has(&texts, "Could not save setting.");
}

// ---------------------------------------------------------------------------
// Card marks and the right-click menu

fn secondary_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Secondary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn next_frame(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
    events: Vec<egui::Event>,
) -> egui::FullOutput {
    let output = run_app_frame(app, ctx, *time, events);
    *time += 0.1;
    output
}

fn frame_text_centers(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
) -> Vec<(String, egui::Pos2)> {
    let output = next_frame(app, ctx, time, Vec::new());
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        collect_text_positions(&clipped.shape, &mut positions);
    }
    output.drop_without_applying_deltas();
    positions
        .into_iter()
        .map(|(text, rect)| (text, rect.center()))
        .collect()
}

fn find_text_center(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> egui::Pos2 {
    let positions = frame_text_centers(app, ctx, time);
    positions
        .iter()
        .find(|(text, _)| text == exact)
        .map(|(_, pos)| *pos)
        .unwrap_or_else(|| {
            panic!(
                "missing {exact:?}; rendered: {:?}",
                positions
                    .iter()
                    .map(|(text, _)| text.as_str())
                    .collect::<Vec<_>>()
            )
        })
}

fn find_canvas_text_rect(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> egui::Rect {
    let output = next_frame(app, ctx, time, Vec::new());
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        collect_text_positions(&clipped.shape, &mut positions);
    }
    output.drop_without_applying_deltas();
    positions
        .into_iter()
        .filter(|(text, _)| text == exact)
        .map(|(_, rect)| rect)
        .find(|rect| rect.left() > sidebar::SIDEBAR_WIDTH)
        .unwrap_or_else(|| panic!("missing canvas text {exact:?}"))
}

fn click_at(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
    pos: egui::Pos2,
) -> Vec<egui::OutputCommand> {
    next_frame(app, ctx, time, vec![egui::Event::PointerMoved(pos)]).drop_without_applying_deltas();
    next_frame(app, ctx, time, vec![pointer_button(pos, true)]).drop_without_applying_deltas();
    let output = next_frame(app, ctx, time, vec![pointer_button(pos, false)]);
    let commands = output.platform_output.commands.clone();
    output.drop_without_applying_deltas();
    commands
}

fn click_text(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> Vec<egui::OutputCommand> {
    let pos = find_text_center(app, ctx, time, exact);
    click_at(app, ctx, time, pos)
}

fn right_click_at(app: &mut app::ShellApp, ctx: &egui::Context, time: &mut f64, pos: egui::Pos2) {
    next_frame(app, ctx, time, vec![egui::Event::PointerMoved(pos)]).drop_without_applying_deltas();
    next_frame(app, ctx, time, vec![secondary_button(pos, true)]).drop_without_applying_deltas();
    next_frame(app, ctx, time, vec![secondary_button(pos, false)]).drop_without_applying_deltas();
    next_frame(app, ctx, time, Vec::new()).drop_without_applying_deltas();
}

fn right_click_text(app: &mut app::ShellApp, ctx: &egui::Context, time: &mut f64, exact: &str) {
    let pos = find_text_center(app, ctx, time, exact);
    right_click_at(app, ctx, time, pos);
}

fn menu_texts(app: &mut app::ShellApp, ctx: &egui::Context, time: &mut f64) -> Vec<String> {
    frame_text_centers(app, ctx, time)
        .into_iter()
        .map(|(text, _)| text)
        .collect()
}

fn collect_circles(shape: &egui::Shape, fill: egui::Color32, out: &mut Vec<egui::Pos2>) {
    match shape {
        egui::Shape::Circle(circle) if circle.fill == fill => out.push(circle.center),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_circles(shape, fill, out);
            }
        }
        _ => {}
    }
}

fn yellow_button_center(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: &mut f64,
) -> egui::Pos2 {
    let output = next_frame(app, ctx, time, Vec::new());
    let mut centers = Vec::new();
    for clipped in &output.shapes {
        collect_circles(
            &clipped.shape,
            crate::theme::LIGHT.mark_yellow,
            &mut centers,
        );
    }
    output.drop_without_applying_deltas();
    assert_eq!(
        centers.len(),
        1,
        "expected one yellow highlight button, got {centers:?}"
    );
    centers[0]
}

fn copy_text(commands: &[egui::OutputCommand]) -> String {
    commands
        .iter()
        .find_map(|command| match command {
            egui::OutputCommand::CopyText(text) => Some(text.clone()),
            _ => None,
        })
        .expect("clipboard text")
}

fn menu_app() -> (
    app::ShellApp,
    tokio::sync::mpsc::UnboundedReceiver<ClientCommand>,
) {
    cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0),
        change_with_items("c1", "Running helper", 1000.0, vec![], None),
    ])
}

fn cards_app(
    messages: Vec<StreamMessage>,
) -> (
    app::ShellApp,
    tokio::sync::mpsc::UnboundedReceiver<ClientCommand>,
) {
    let (handle, commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    for message in messages {
        send_message(&mut app, message);
    }
    send_message(
        &mut app,
        StreamMessage::parse_line(
            r#"{"type":"settings","settings":{"show":"all","theme":"light"}}"#,
            0.0,
        )
        .expect("settings"),
    );
    send_message(&mut app, StreamMessage::Synced);
    (app, commands)
}

fn role_change(
    id: &str,
    session: &str,
    title: &str,
    role: Role,
    started: f64,
    finished: bool,
) -> StreamMessage {
    let mut info = info_patch(title, role, Some(false), started);
    info.session = Some(Some(session.to_owned()));
    let end = finished.then(|| EndRecord {
        status: EndStatus::Done,
        at: started + 500.0,
        answer: "Finished.".to_owned(),
        error: String::new(),
    });
    StreamMessage::Change(Box::new(CallChange {
        id: id.to_owned(),
        reset: false,
        info: Some(info),
        doing: None,
        items: Vec::new(),
        end,
    }))
}

fn session_with_status(key: &str, prompt: &str, status: SessionStatus) -> StreamMessage {
    let mut message = session_message(key, "claude", "Claude Code", Some(prompt), 2.0);
    if let StreamMessage::Session(record) = &mut message {
        record.status = status;
    }
    message
}

#[test]
fn card_menu_pins_highlights_copies_updates_and_closes() {
    let (mut app, mut commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    while commands.try_recv().is_ok() {}

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    for needle in [
        "Open details",
        "Pin here",
        "Highlight",
        "Copy summary",
        "Update DeepSeek Harness",
        "Close card",
        "Hides this helper",
    ] {
        assert_has(&texts, needle);
    }

    click_text(&mut app, &ctx, &mut time, "Pin here");
    assert!(app.test_marks().pinned.contains("call:c1"));
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Unpin");
    assert_lacks(&texts, "Reset position");
    click_text(&mut app, &ctx, &mut time, "Unpin");
    assert!(!app.test_marks().pinned.contains("call:c1"));

    // Unpinning leaves the card where it is, so Reset position is offered until it is used.
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Pin here");
    assert_has(&texts, "Reset position");
    click_text(&mut app, &ctx, &mut time, "Reset position");
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Reset position");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();

    // Highlight sets a colour, and choosing the active colour again removes it.
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let yellow = yellow_button_center(&mut app, &ctx, &mut time);
    click_at(&mut app, &ctx, &mut time, yellow);
    assert_eq!(
        app.test_marks().colors.get("call:c1"),
        Some(&crate::state::cards::CardColor::Yellow)
    );
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let yellow = yellow_button_center(&mut app, &ctx, &mut time);
    click_at(&mut app, &ctx, &mut time, yellow);
    assert_eq!(app.test_marks().colors.get("call:c1"), None);

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let commands_out = click_text(&mut app, &ctx, &mut time, "Copy summary");
    let copied = copy_text(&commands_out);
    assert!(copied.starts_with("# Running helper"), "{copied}");
    assert!(copied.contains("- Role: "), "{copied}");
    assert_eq!(app.test_note(), Some("Copied."));

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    let commands_out = click_text(&mut app, &ctx, &mut time, "Copy folder path");
    assert_eq!(copy_text(&commands_out), "C:\\work\\project\\src");
    assert_eq!(app.test_note(), Some("Copied."));

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    click_text(&mut app, &ctx, &mut time, "Update DeepSeek Harness");
    assert_eq!(app.test_note(), Some("Updating DeepSeek Harness…"));
    assert_eq!(app.busy(), None);
    let mut requested = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::Request(request) = command {
            requested.push(request);
        }
    }
    assert_eq!(requested, vec![Request::ClientUpdate("deepseek")]);
    app.handle_event(
        ClientEvent::Response {
            request: Request::ClientUpdate("deepseek"),
            result: Ok(serde_json::json!({ "ok": true, "message": "Updated DeepSeek Harness." })),
        },
        logic::now_unix_ms(),
    );
    assert_eq!(app.test_note(), Some("Updated DeepSeek Harness."));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Updated DeepSeek Harness.");
    app.handle_event(
        ClientEvent::Response {
            request: Request::ClientUpdate("deepseek"),
            result: Err("Another update is running.".to_owned()),
        },
        logic::now_unix_ms(),
    );
    assert_eq!(app.test_note(), Some("Another update is running."));

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    app.test_select("call:c1");
    click_text(&mut app, &ctx, &mut time, "Close card");
    assert!(app.test_marks().closed.contains_key("call:c1"));
    assert_eq!(app.test_selected(), None);
    assert_eq!(
        app.test_note(),
        Some("Card closed. Right-click the empty canvas to bring it back.")
    );
}

#[test]
fn canvas_menu_shows_closed_cards_and_clears_keeping_pinned_helpers() {
    let (mut app, mut commands) = menu_app();
    send_message(&mut app, finished_change("c2", "Old helper", 600.0));
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    while commands.try_recv().is_ok() {}

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    click_text(&mut app, &ctx, &mut time, "Pin here");
    right_click_text(&mut app, &ctx, &mut time, "Old helper");
    click_text(&mut app, &ctx, &mut time, "Close card");
    assert!(app.test_marks().closed.contains_key("call:c2"));

    // An empty spot left of the tree below the filter bar.
    right_click_at(&mut app, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    for needle in [
        "Show the closed card",
        "Auto-arrange",
        "Fit to view",
        "Clear finished helpers",
    ] {
        assert_has(&texts, needle);
    }
    click_text(&mut app, &ctx, &mut time, "Clear finished helpers");
    let mut cleared = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::ClearFinished(keep) = command {
            cleared.push(keep);
        }
    }
    assert_eq!(cleared, vec![vec!["c1".to_owned()]]);

    right_click_at(&mut app, &ctx, &mut time, egui::pos2(276.0, 300.0));
    assert_eq!(
        app.test_note(),
        Some("Card closed. Right-click the empty canvas to bring it back.")
    );
    click_text(&mut app, &ctx, &mut time, "Show the closed card");
    assert!(app.test_marks().closed.is_empty());
    assert_eq!(app.test_note(), None);
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Old helper");
}

#[test]
fn close_all_keeps_pinned_helpers_and_reopens_all_cards() {
    let (mut app, _commands) = cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("First chat"), 2.0),
        session_message("s2", "claude", "Claude Code", Some("Second chat"), 2.0),
        role_change(
            "c_pin",
            "s1",
            "Pinned helper",
            Role::Implementor,
            1000.0,
            true,
        ),
        role_change(
            "c_other",
            "s1",
            "Another helper",
            Role::Reader,
            1100.0,
            true,
        ),
        role_change("d1", "s2", "Second helper", Role::Reader, 1200.0, true),
    ]);
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "Pinned helper");
    click_text(&mut app, &ctx, &mut time, "Pin here");
    assert!(app.test_marks().pinned.contains("call:c_pin"));

    right_click_at(&mut app, &ctx, &mut time, egui::pos2(276.0, 300.0));
    app.test_select("call:d1");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Close all cards");
    click_text(&mut app, &ctx, &mut time, "Close all cards");
    assert_eq!(
        app.test_note(),
        Some("Cards closed. Right-click the empty canvas to bring them back.")
    );
    assert_eq!(app.test_selected(), None);
    assert_eq!(
        app.test_marks().closed.keys().cloned().collect::<Vec<_>>(),
        vec!["call:c_other".to_owned(), "session:s2".to_owned()]
    );
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    for id in ["session:s1", "call:c_pin"] {
        assert!(app.test_node_rect(id).is_some(), "card {id} must stay");
    }
    for id in ["call:c_other", "session:s2", "call:d1"] {
        assert!(app.test_node_rect(id).is_none(), "card {id} must close");
    }

    right_click_at(&mut app, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Show 2 closed cards");
    click_text(&mut app, &ctx, &mut time, "Show 2 closed cards");
    assert!(app.test_marks().closed.is_empty());
    assert_eq!(app.test_note(), None);
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    for id in [
        "session:s1",
        "call:c_pin",
        "call:c_other",
        "session:s2",
        "call:d1",
    ] {
        assert!(app.test_node_rect(id).is_some(), "card {id} must return");
    }
}

#[test]
fn clear_closed_chats_hides_only_the_closed_chat() {
    let (mut app, _commands) = cards_app(vec![
        session_with_status("closed", "Closed chat", SessionStatus::Closed),
        session_with_status("idle", "Idle chat", SessionStatus::Idle),
        session_with_status("working", "Working chat", SessionStatus::Working),
    ]);
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_at(&mut app, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Clear closed chats");
    click_text(&mut app, &ctx, &mut time, "Clear closed chats");
    assert_eq!(
        app.test_marks().closed.keys().cloned().collect::<Vec<_>>(),
        vec!["session:closed".to_owned()]
    );
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert!(app.test_node_rect("session:closed").is_none());
    assert!(app.test_node_rect("session:idle").is_some());
    assert!(app.test_node_rect("session:working").is_some());
}

#[test]
fn clear_finished_role_sends_only_that_roles_finished_helpers() {
    let (mut app, mut commands) = cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("Role chat"), 2.0),
        role_change("r1", "s1", "Finished reader", Role::Reader, 1000.0, true),
        role_change("r2", "s1", "Running reader", Role::Reader, 1100.0, false),
        role_change("r3", "s1", "Pinned reader", Role::Reader, 1200.0, true),
        role_change(
            "i1",
            "s1",
            "Finished writer",
            Role::Implementor,
            1300.0,
            true,
        ),
    ]);
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "Pinned reader");
    click_text(&mut app, &ctx, &mut time, "Pin here");
    assert!(app.test_marks().pinned.contains("call:r3"));

    right_click_at(&mut app, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Clear finished readers");
    click_text(&mut app, &ctx, &mut time, "Clear finished readers");
    let mut cleared = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::ClearHelpers(ids) = command {
            cleared.push(ids);
        }
    }
    assert_eq!(cleared, vec![vec!["r1".to_owned()]]);
    assert!(app.test_marks().closed.is_empty());
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    for id in ["session:s1", "call:r1", "call:r2", "call:r3", "call:i1"] {
        assert!(app.test_node_rect(id).is_some(), "card {id} must stay");
    }
}

#[test]
fn choosing_a_closed_chat_in_the_sidebar_brings_its_card_back() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "Fix the bug");
    click_text(&mut app, &ctx, &mut time, "Close card");
    assert!(app.test_marks().closed.contains_key("session:s1"));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Fix the bug");

    click_text(&mut app, &ctx, &mut time, "Claude Code");
    assert!(!app.test_marks().closed.contains_key("session:s1"));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Fix the bug");
}

#[test]
fn a_new_prompt_brings_a_closed_chat_back() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "Fix the bug");
    click_text(&mut app, &ctx, &mut time, "Close card");
    assert!(app.test_marks().closed.contains_key("session:s1"));
    send_message(
        &mut app,
        session_message("s1", "claude", "Claude Code", Some("Next task"), 3.0),
    );
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    assert!(!app.test_marks().closed.contains_key("session:s1"));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Next task");
}

#[test]
fn card_menu_row_is_in_the_shortcuts_reference() {
    assert!(
        super::shortcuts::ROWS
            .iter()
            .any(
                |(description, keys)| *description == "Pin, highlight, update or close a node"
                    && keys.contains("right-click")
                    && keys.contains("Shift")
                    && keys.contains("F10")
            ),
        "the shortcuts dialog must list the card menu"
    );
}

#[test]
fn mark_colours_and_tint_come_from_the_palette() {
    use crate::state::cards::CardColor;
    use eframe::egui::Color32;
    let light = &crate::theme::LIGHT;
    assert_eq!(light.mark_yellow, Color32::from_rgb(0xc2, 0x8a, 0x00));
    assert_eq!(light.mark_green, Color32::from_rgb(0x2f, 0x9e, 0x44));
    assert_eq!(light.mark_blue, Color32::from_rgb(0x2f, 0x7f, 0xd6));
    assert_eq!(light.mark_pink, Color32::from_rgb(0xd6, 0x40, 0x8f));
    let dark = &crate::theme::DARK;
    assert_eq!(dark.mark_yellow, Color32::from_rgb(0xe0, 0xb3, 0x41));
    assert_eq!(dark.mark_green, Color32::from_rgb(0x57, 0xc2, 0x6b));
    assert_eq!(dark.mark_blue, Color32::from_rgb(0x62, 0xa8, 0xf5));
    assert_eq!(dark.mark_pink, Color32::from_rgb(0xf0, 0x7a, 0xb8));
    assert_eq!(
        light.mark_tint(CardColor::Yellow),
        Color32::from_rgb(0xf6, 0xef, 0xdb)
    );
    assert_eq!(light.mark_color(CardColor::Blue), light.mark_blue);
}

#[test]
fn closing_a_chat_card_clears_its_helpers_inspector_but_an_unrelated_close_keeps_it() {
    let state = view_model_state();
    let mut view = ViewModel::default();
    view.on_state_changed();
    view.start_frame(state.visible(), ShowMode::All, 10_000.0);

    view.select("call:c1");
    assert!(view.close_card("call:c2"));
    assert_eq!(
        view.selected(),
        Some("call:c1"),
        "closing an unrelated helper keeps the selection"
    );
    assert!(view.close_card("session:s1"));
    assert_eq!(
        view.selected(),
        None,
        "closing the chat hides its helper and clears the inspector"
    );
}

#[test]
fn reset_pos_in_the_inspector_also_unpins_the_card() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    click_text(&mut app, &ctx, &mut time, "Pin here");
    assert!(app.test_marks().pinned.contains("call:c1"));

    app.test_select("call:c1");
    click_text(&mut app, &ctx, &mut time, "Reset pos");
    assert!(
        !app.test_marks().pinned.contains("call:c1"),
        "Reset pos must also unpin the card"
    );
}

#[test]
fn a_pinned_card_stays_held_when_auto_arrange_runs_in_the_next_frame() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    let initial = app.test_node_rect("call:c1").expect("call rect");
    let start = find_text_center(&mut app, &ctx, &mut time, "Running helper");
    let target = start + egui::vec2(160.0, 90.0);
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![egui::Event::PointerMoved(start)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, vec![pointer_button(start, true)])
        .drop_without_applying_deltas();
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![egui::Event::PointerMoved(start + egui::vec2(30.0, 20.0))],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![egui::Event::PointerMoved(target)],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![pointer_button(target, false)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let dragged = app.test_node_rect("call:c1").expect("dragged rect");
    assert_ne!(dragged, initial, "the drag must move the card");

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    click_text(&mut app, &ctx, &mut time, "Pin here");
    assert!(app.test_marks().pinned.contains("call:c1"));
    let held = app.test_node_rect("call:c1").expect("held rect");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::A, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert_eq!(
        app.test_node_rect("call:c1"),
        Some(held),
        "auto-arrange must keep a pinned card where it is"
    );

    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    click_text(&mut app, &ctx, &mut time, "Unpin");
    assert!(!app.test_marks().pinned.contains("call:c1"));
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::A, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    let arranged = app.test_node_rect("call:c1").expect("arranged rect");
    assert_ne!(arranged, held, "after Unpin auto-arrange lets the card go");
    assert_eq!(arranged, initial);
}

#[test]
fn choosing_a_closed_chat_centres_its_reopened_card_like_an_open_chat() {
    let (handle, _commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(
        &mut app,
        session_message("s1", "claude", "Claude Code", Some("Fix"), 2.0),
    );
    send_message(
        &mut app,
        session_message("s2", "codex", "Codex", Some("Other task"), 2.0),
    );
    send_message(
        &mut app,
        StreamMessage::parse_line(
            r#"{"type":"settings","settings":{"show":"all","theme":"light"}}"#,
            0.0,
        )
        .expect("settings"),
    );
    send_message(&mut app, StreamMessage::Synced);
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }

    right_click_text(&mut app, &ctx, &mut time, "Other task");
    click_text(&mut app, &ctx, &mut time, "Close card");
    assert!(app.test_marks().closed.contains_key("session:s2"));
    click_text(&mut app, &ctx, &mut time, "OpenAI Codex");
    assert!(!app.test_marks().closed.contains_key("session:s2"));
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    let reopened = find_canvas_text_rect(&mut app, &ctx, &mut time, "Other task");

    click_text(&mut app, &ctx, &mut time, "Claude Code");
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    let open = find_canvas_text_rect(&mut app, &ctx, &mut time, "Fix");
    assert!(
        (reopened.left() - open.left()).abs() < 2.0
            && (reopened.center().y - open.center().y).abs() < 2.0,
        "a reopened chat must be centred like an open one: {reopened:?} vs {open:?}"
    );
}

#[test]
fn a_chat_inspector_in_show_all_still_lists_a_closed_helper() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut app, &ctx, &mut time, "Running helper");
    click_text(&mut app, &ctx, &mut time, "Close card");
    assert!(app.test_marks().closed.contains_key("call:c1"));

    app.test_select("session:s1");
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "HELPERS (1)");
    assert_has(&texts, "Running helper");
}

#[test]
fn keyboard_card_menu_pins_and_returns_focus_on_escape_and_tab() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    app.test_focus_node("call:c1");
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let node_focus = ctx.memory(|memory| memory.focused()).expect("node focus");

    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Open details");
    assert_has(&texts, "Pin here");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::ArrowDown, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Enter, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert!(app.test_marks().pinned.contains("call:c1"));
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(
        ctx.memory(|memory| memory.focused()),
        Some(node_focus),
        "the card gets its focus back after the menu choice"
    );
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");

    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Unpin");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(node_focus));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");

    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_has(&texts, "Open details");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Tab, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(node_focus));
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
}

#[test]
fn shift_f10_is_ignored_while_the_search_or_a_toolbar_control_has_focus() {
    let (mut app, _commands) = menu_app();
    let ctx = app_context();
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Slash, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let search_focus = ctx.memory(|memory| memory.focused()).expect("search focus");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_lacks(&texts, "Auto-arrange");

    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Tab, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let filter_focus = ctx.memory(|memory| memory.focused()).expect("filter focus");
    assert_ne!(filter_focus, search_focus);
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_lacks(&texts, "Auto-arrange");

    app.test_focus_node("session:s1");
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let node_focus = ctx.memory(|memory| memory.focused()).expect("node focus");
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Tab, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut app, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let toolbar_focus = ctx
        .memory(|memory| memory.focused())
        .expect("toolbar focus");
    assert_ne!(toolbar_focus, node_focus);
    next_frame(
        &mut app,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut app, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_lacks(&texts, "Auto-arrange");
}
