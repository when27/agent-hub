use super::app;
use super::logic::{self, BoundsOutcome, BoundsReporter, MonitorRect, SettingsTracker, ViewModel};
use super::sidebar;
use super::style;
use super::terminal::TerminalView;
use crate::client::{ClientCommand, ClientEvent, Request, WindowBounds};
use crate::state::SyncedState;
use eframe::egui;
use hub_protocol::{
    CallChange, EndRecord, EndStatus, Hello, InfoPatch, ItemKind, ItemOp, ItemState, ProcessRecord,
    ProcessSource, ProcessState, ProcessStatus, Role, SessionRecord, SessionStatus, ShowMode,
    StreamMessage, UpdateProgress,
};
use hub_terminal::TerminalColors;
use std::io::Cursor;
use std::sync::{Arc, Mutex};

pub(crate) const CODE: &str = "0123456789abcdef0123456789abcdef";

pub(crate) fn bounds(x: f64, y: f64, w: f64, h: f64) -> WindowBounds {
    WindowBounds { x, y, w, h }
}

// ---------------------------------------------------------------------------
// Startup line

pub(crate) fn startup_json(pad_to: usize) -> String {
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

pub(crate) fn test_app() -> app::ShellApp {
    let startup = crate::client::Startup {
        port: 1,
        code: CODE.to_owned(),
        bounds: None,
        always_on_top: false,
    };
    let client = crate::client::start(startup, std::sync::Arc::new(|| {})).expect("client starts");
    app::ShellApp::new(client, None, None, false)
}

pub(crate) fn send_message(app: &mut app::ShellApp, message: StreamMessage) {
    app.handle_event(ClientEvent::Message(Box::new(message)), 0.0);
}

pub(crate) fn viewport_title_commands(
    app: &mut app::ShellApp,
    ctx: &egui::Context,
    time: f64,
) -> Vec<String> {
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
fn update_progress_blocks_update_requests_until_cleared() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    send_message(&mut app, hello_message());
    send_message(&mut app, StreamMessage::Synced);
    while commands.try_recv().is_ok() {}

    let active = UpdateProgress {
        stage: "Downloading…".to_owned(),
        percent: Some(40),
    };
    send_message(
        &mut app,
        StreamMessage::UpdateProgress(Some(active.clone())),
    );
    assert_eq!(app.active_update_progress(), Some(active));
    app.request(Request::Update);
    app.request(Request::CheckUpdate);
    app.request(Request::Restart);
    assert_eq!(app.busy(), None);
    assert!(
        commands.try_recv().is_err(),
        "no update or restart request while progress is active"
    );
    assert_eq!(app.status_message(), None);

    send_message(&mut app, StreamMessage::UpdateProgress(None));
    assert_eq!(app.active_update_progress(), None);
    app.request(Request::Update);
    assert_eq!(app.busy(), Some("update"));
    assert!(matches!(
        commands.try_recv(),
        Ok(ClientCommand::Request(Request::Update))
    ));
    assert_eq!(
        app.active_update_progress(),
        Some(UpdateProgress {
            stage: "Starting update…".to_owned(),
            percent: None,
        })
    );
    app.handle_event(
        ClientEvent::Response {
            request: Request::Update,
            result: Ok(serde_json::json!({ "restarting": false })),
        },
        0.0,
    );
    assert_eq!(app.busy(), None);
    assert_eq!(app.active_update_progress(), None);
}

#[test]
fn canvas_refresh_waits_for_synced_and_reports_a_failed_reconnect() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    while commands.try_recv().is_ok() {}

    // A plain synced message is not a refresh.
    send_message(&mut app, StreamMessage::Synced);
    assert_eq!(app.test_note(), None);
    while commands.try_recv().is_ok() {}

    app.refresh_current_page();
    assert!(matches!(commands.try_recv(), Ok(ClientCommand::Reconnect)));
    assert_eq!(app.test_note(), None, "not announced before synced");
    send_message(&mut app, StreamMessage::Synced);
    assert_eq!(app.test_note(), Some("Refreshed Canvas."));

    let (handle, mut commands) = crate::client::test_handle();
    let mut failed = app::ShellApp::new(handle, None, None, false);
    while commands.try_recv().is_ok() {}
    failed.refresh_current_page();
    assert_eq!(failed.test_note(), None);
    failed.handle_event(ClientEvent::Disconnected { retry_in_ms: 1000 }, 20.0);
    assert_eq!(failed.test_note(), Some("Could not refresh Canvas."));
}

#[test]
fn rea_check_and_update_send_their_own_actions() {
    use crate::new_look::rea::Action;
    let ctx = egui::Context::default();
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    while commands.try_recv().is_ok() {}

    app.apply_rea_action(Action::Check, &ctx, 0.0);
    match commands.try_recv().expect("the check request") {
        ClientCommand::Request(Request::ReaAction { body }) => {
            assert_eq!(body["action"], "check");
        }
        other => panic!("unexpected command: {other:?}"),
    }
    app.handle_event(
        ClientEvent::Response {
            request: Request::ReaAction {
                body: serde_json::json!({ "action": "check" }),
            },
            result: Ok(serde_json::json!({ "ok": true, "message": "Checked." })),
        },
        10.0,
    );
    while commands.try_recv().is_ok() {}

    app.apply_rea_action(Action::Update, &ctx, 20.0);
    match commands.try_recv().expect("the update request") {
        ClientCommand::Request(Request::ReaAction { body }) => {
            assert_eq!(body["action"], "update");
        }
        other => panic!("unexpected command: {other:?}"),
    }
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
fn a_failed_clear_shows_the_note_with_the_pages_words() {
    let (handle, _commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    app.handle_event(
        ClientEvent::ClearFailed("Could not clear the finished helpers: HTTP 500.".to_owned()),
        0.0,
    );
    assert_eq!(
        app.test_note(),
        Some("Could not clear the finished helpers: HTTP 500.")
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
fn the_plugins_stay_when_asking_for_them_again_fails() {
    let mut app = test_app();
    let answer = |app: &mut app::ShellApp, result| {
        let request = Request::Plugins(true);
        app.handle_event(ClientEvent::Response { request, result }, 0.0);
    };
    app.test_navigate(sidebar::View::Plugins);
    assert!(app.plugins_facts().is_loading, "opening the page asks");
    assert!(
        app.plugins_facts().open.is_none(),
        "nobody said what is open"
    );

    answer(&mut app, Ok(serde_json::json!({ "hub": [], "apps": [] })));
    assert!(!app.plugins_facts().is_loading);
    assert!(app.plugins_facts().data.is_some());

    app.request(Request::Plugins(true));
    answer(&mut app, Err("Could not reach Harness Hub.".to_owned()));
    let facts = app.plugins_facts();
    assert_eq!(facts.error, Some("Could not reach Harness Hub."));
    assert!(facts.data.is_some(), "the last list is better than none");

    app.request(Request::Plugins(true));
    assert_eq!(app.plugins_facts().error, None);
    answer(&mut app, Ok(serde_json::json!({ "hub": "none" })));
    assert!(
        app.plugins_facts().error.is_some(),
        "the answer makes no sense"
    );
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
fn observed_bounds_keep_normal_bounds_while_minimized_maximized_or_fullscreen() {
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
        Some(bounds(10.0, 20.0, 800.0, 600.0)),
        "maximizing must keep the last normal bounds"
    );
    assert_eq!(last_normal, Some(bounds(10.0, 20.0, 800.0, 600.0)));

    let fullscreen = egui::ViewportInfo {
        fullscreen: Some(true),
        outer_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(1920.0, 1080.0),
        )),
        ..Default::default()
    };
    assert_eq!(
        app::observed_bounds(&fullscreen, &mut last_normal),
        Some(bounds(10.0, 20.0, 800.0, 600.0)),
        "fullscreen must keep the last normal bounds"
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

// ---------------------------------------------------------------------------
// State fixtures

pub(crate) fn hello_message() -> StreamMessage {
    StreamMessage::Hello(Box::new(Hello {
        v: 2.0,
        version: "0.6.0".to_owned(),
        platform: "windows".to_owned(),
        can_pin: true,
        settings: serde_json::json!({}),
        settings_rev: None,
        update: None,
        update_progress: None,
    }))
}

pub(crate) fn session_message(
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

pub(crate) fn info_patch(
    title: &str,
    role: Role,
    read_only: Option<bool>,
    started: f64,
) -> InfoPatch {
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

pub(crate) fn item_op(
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

pub(crate) fn change_with_items(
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

pub(crate) fn finished_change(id: &str, title: &str, started: f64) -> StreamMessage {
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

pub(crate) fn base_state(messages: Vec<StreamMessage>) -> SyncedState {
    let mut state = SyncedState::default();
    let _ = state.apply(hello_message(), 1000.0);
    for message in messages {
        let _ = state.apply(message, 1000.0);
    }
    let _ = state.apply(StreamMessage::Synced, 1000.0);
    state
}

pub(crate) fn view_model_state() -> SyncedState {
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

pub(crate) fn pointer_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

pub(crate) fn key_press(key: egui::Key, modifiers: egui::Modifiers) -> egui::Event {
    egui::Event::Key {
        key,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers,
    }
}

pub(crate) fn read_key_actions(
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
        actions = app::read_keys(ui.ctx());
    });
    output.drop_without_applying_deltas();
    actions
}

pub(crate) fn assert_has(texts: &[String], needle: &str) {
    assert!(
        texts.iter().any(|text| text.contains(needle)),
        "expected {needle:?} in rendered texts: {texts:?}"
    );
}

pub(crate) fn assert_lacks(texts: &[String], needle: &str) {
    assert!(
        !texts.iter().any(|text| text.contains(needle)),
        "did not expect {needle:?} in rendered texts: {texts:?}"
    );
}

pub(crate) fn sidebar_process(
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
fn first_window_fits_a_short_monitor() {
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

// ---------------------------------------------------------------------------
// Audit fixes

pub(crate) fn ui_test_app() -> app::ShellApp {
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
fn close_request_hides_the_window_and_queues_bounds() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut app = app::ShellApp::new(handle, None, None, false);
    let ctx = egui::Context::default();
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
    let output = ctx.run_ui(input, |ui| app.look_after_window(ui.ctx()));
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

pub(crate) fn process_message(state: ProcessState, processes: Vec<ProcessRecord>) -> StreamMessage {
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
pub(crate) struct FakeTerminalState {
    pub(crate) focused: bool,
    pub(crate) running: bool,
    pub(crate) show_calls: usize,
    pub(crate) read_calls: usize,
    pub(crate) stop_calls: usize,
    pub(crate) colors: Option<TerminalColors>,
}

pub(crate) type FakeTerminalStateRef = Arc<Mutex<FakeTerminalState>>;
pub(crate) type TestCommands = tokio::sync::mpsc::UnboundedReceiver<ClientCommand>;

pub(crate) struct FakeTerminal {
    state: FakeTerminalStateRef,
}

impl TerminalView for FakeTerminal {
    fn read_output(&mut self, _ctx: &egui::Context) {
        self.state.lock().expect("fake terminal state").read_calls += 1;
    }

    fn show(
        &mut self,
        _ui: &mut egui::Ui,
        colors: &TerminalColors,
        _draw: hub_terminal::DrawTabs<'_>,
    ) {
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

pub(crate) fn fake_terminal(focused: bool, running: bool) -> (FakeTerminal, FakeTerminalStateRef) {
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

pub(crate) fn app_with_terminal(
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

pub(crate) fn read_key_actions_when_terminal_focused(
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
fn closing_the_window_stops_the_terminal() {
    let (mut app, state, _commands) = app_with_terminal(false, true);
    let ctx = egui::Context::default();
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
    let output = ctx.run_ui(input, |ui| app.look_after_window(ui.ctx()));
    output.drop_without_applying_deltas();
    assert!(state.lock().unwrap().stop_calls >= 1);
    assert!(!state.lock().unwrap().running);
}

// ---------------------------------------------------------------------------
// Card marks and the right-click menu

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
