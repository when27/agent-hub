use super::app;
use super::inspector::{self, InspectorState, InspectorTarget};
use super::logic::{self, BoundsOutcome, BoundsReporter, MonitorRect, SettingsTracker, ViewModel};
use super::sidebar;
use super::style;
use super::toolbar::{self, ToolbarView};
use crate::client::{ClientEvent, WindowBounds};
use crate::state::{Call, Item, SyncedState};
use eframe::egui;
use hub_protocol::{
    CallChange, EndRecord, EndStatus, Hello, InfoPatch, ItemKind, ItemOp, ItemState, Role,
    SessionRecord, SessionStatus, ShowMode, StreamMessage,
};
use std::io::Cursor;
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
    assert_eq!(tracker.on_saved(first), None);
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // A broadcast from before the newer choice must not overwrite it either.
    tracker.reconcile("show", serde_json::json!("task"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The newer answer arrives.
    assert_eq!(tracker.on_saved(second), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The server catches up with the newer choice; from then on broadcasts show through.
    tracker.reconcile("show", serde_json::json!("active"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
    tracker.reconcile("show", serde_json::json!("all"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
}

#[test]
fn switching_back_quickly_does_not_flash_the_choice_in_between() {
    let mut tracker = SettingsTracker::default();
    let (there, _) = tracker.choose("show", serde_json::json!("all"));
    let (back, _) = tracker.choose("show", serde_json::json!("task"));
    // The server still reports the value from before both choices, which equals the last one.
    tracker.reconcile("show", serde_json::json!("task"));
    // Then the first choice is broadcast.
    tracker.reconcile("show", serde_json::json!("all"));
    assert_eq!(tracker.show(ShowMode::All), ShowMode::Task);

    assert_eq!(tracker.on_saved(there), None);
    assert_eq!(tracker.on_saved(back), Some("show"));
    tracker.reconcile("show", serde_json::json!("task"));
    // Nothing is left over, so a change made elsewhere shows.
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);
}

#[test]
fn newer_answer_before_older_answer_keeps_the_newer_choice() {
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    let (second, _) = tracker.choose("show", serde_json::json!("task"));
    assert_eq!(tracker.on_saved(second), Some("show"));
    assert_eq!(tracker.on_saved(first), None);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Task);
    // A stale broadcast from the old save must not overwrite the newer choice.
    tracker.reconcile("show", serde_json::json!("all"));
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
    assert_eq!(tracker.on_saved(confirmed), Some("show"));
    tracker.on_synced();
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);

    let (pending, _) = tracker.choose("show", serde_json::json!("active"));
    tracker.on_synced();
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);

    // The report of this choice was lost with the connection and another window chose something
    // else since. Once the late answer is in, the server's value must show, not the old choice.
    assert_eq!(tracker.on_saved(pending), Some("show"));
    assert_eq!(tracker.show(ShowMode::All), ShowMode::All);
}

#[test]
fn a_choice_made_after_a_reconnect_waits_for_its_own_report() {
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.on_synced();
    let (second, _) = tracker.choose("show", serde_json::json!("active"));
    assert_eq!(tracker.on_saved(first), None);
    assert_eq!(tracker.on_saved(second), Some("show"));
    assert_eq!(tracker.show(ShowMode::All), ShowMode::Active);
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
    app.handle_event(ClientEvent::SettingSaved { id: 1 }, 0.0);
    app.handle_event(ClientEvent::SettingSaved { id: 2 }, 0.0);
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

#[test]
fn the_first_window_fits_every_graphics_limit() {
    let startup = |w: f64, h: f64| crate::client::Startup {
        port: 1,
        code: CODE.to_owned(),
        bounds: Some(bounds(10.0, 20.0, w, h)),
        always_on_top: false,
    };
    let size = |w, h| super::window_options(&startup(w, h)).inner_size;
    assert_eq!(size(1194.0, 798.0), Some(egui::vec2(1194.0, 798.0)));
    assert_eq!(size(6000.0, 6000.0), Some(egui::vec2(4096.0, 4096.0)));
}

#[test]
fn a_confirmed_choice_yields_to_the_server_once_the_save_answers() {
    // The server confirms our choice, another window changes it, then our answer arrives.
    let mut tracker = SettingsTracker::default();
    let (id, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.reconcile("show", serde_json::json!("all"));
    tracker.reconcile("show", serde_json::json!("active"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::All);

    assert_eq!(tracker.on_saved(id), Some("show"));
    // No save is running and the choice was confirmed, so the server's current value shows.
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Task);
    assert_eq!(tracker.show(ShowMode::Active), ShowMode::Active);

    // A new choice starts unconfirmed, even after an earlier choice was confirmed.
    let mut tracker = SettingsTracker::default();
    let (first, _) = tracker.choose("show", serde_json::json!("all"));
    tracker.reconcile("show", serde_json::json!("all"));
    let (second, _) = tracker.choose("show", serde_json::json!("active"));
    assert_eq!(tracker.on_saved(first), None);
    assert_eq!(tracker.on_saved(second), Some("show"));
    assert_eq!(tracker.show(ShowMode::Task), ShowMode::Active);
    tracker.reconcile("show", serde_json::json!("active"));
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
fn bounds_are_not_reported_while_minimized_or_maximized() {
    let mut reporter = BoundsReporter::default();
    let start = bounds(0.0, 0.0, 800.0, 600.0);
    assert_eq!(
        reporter.observe(Some(start), 0.0),
        BoundsOutcome::Wait { after_ms: 1000 }
    );
    // Minimized: the caller passes None and nothing is reported.
    assert_eq!(reporter.observe(None, 1000.0), BoundsOutcome::Idle);
    assert_eq!(reporter.observe(None, 5000.0), BoundsOutcome::Idle);
    // Restored with the same bounds: the delay has already passed.
    assert_eq!(
        reporter.observe(Some(start), 6000.0),
        BoundsOutcome::Report(start)
    );
    // Maximized again while a new size is pending: held back until restored.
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

#[test]
fn preview_and_first_line_handle_unicode_safely() {
    let text = "héllo wörld\nsecond line";
    assert_eq!(logic::first_line(text), "héllo wörld");
    assert_eq!(logic::preview_chars(text, 4), ("héll", true));
    assert_eq!(logic::preview_chars("abc", 3), ("abc", false));
    assert_eq!(logic::preview_chars("", 5), ("", false));
    let long = "é".repeat(5000);
    let (shown, cut) = logic::preview_chars(&long, 1200);
    assert!(cut);
    assert_eq!(shown.chars().count(), 1200);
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

fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, egui::Pos2)>) {
    match shape {
        egui::Shape::Text(text) => {
            // Right-aligned text lies to the left of its position, so ask the text for its place.
            out.push((
                text.galley.text().to_owned(),
                text.pos + text.galley.rect.center().to_vec2(),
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
                let _ = sidebar::show(ui, palette, &chats, "0.6.0", running);
            });
    });
    assert_has(&texts, "Harness Hub");
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "work/project");
    assert_has(&texts, "1");
    assert_has(&texts, "v0.6.0");
    assert_has(&texts, "1 helpers running");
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
        let mut run = |events: Vec<egui::Event>| -> (Option<String>, Vec<(String, egui::Pos2)>) {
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
                        action = sidebar::show(ui, palette, &chats, "0.6.0", running).center_on;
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
            .map(|entry| entry.1)
            .unwrap_or_else(|| panic!("missing sidebar text {needle:?}"));
        let _ = run(vec![egui::Event::PointerMoved(center)]);
        let _ = run(vec![pointer_button(center, true)]);
        let (action, _) = run(vec![pointer_button(center, false)]);
        assert_eq!(action.as_deref(), Some("s1"), "clicking {needle:?}");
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
                let _ = sidebar::show(ui, palette, &chats, "", running);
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
    for modifiers in [egui::Modifiers::CTRL, egui::Modifiers::ALT] {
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
    assert_has(&texts, "Connection lost. Trying again…");
    assert_has(&texts, "Could not save setting.");
    assert_has(&texts, "Task");
    assert_has(&texts, "Active");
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
    assert_has(&texts, "«architect»");
    assert_has(&texts, "The Architect");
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
    assert_has(&texts, "«implementor»");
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
    assert_has(&texts, "Show thinking · First thought line");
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
    assert_has(&texts, "«implementor»");
    assert_has(&texts, "Long answer");
    assert_has(&texts, "failed");
    assert_has(&texts, "7s");
    // The last text repeats the answer, so it is hidden and only the two other steps remain.
    assert_has(&texts, "STEPS (2)");
    assert_has(&texts, "Checking the logs.");
    assert_has(&texts, "First failure");
    assert_has(&texts, "the detail");
    assert_has(&texts, "ANSWER");
    assert_has(&texts, "Show all");
    assert_has(&texts, "word word");
    // The long text is cut before the preview limit until "Show all" is clicked.
    assert_lacks(&texts, "TAIL-MARKER");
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
        |shown: Option<(&Call, &str)>, events: Vec<egui::Event>| -> Vec<(String, egui::Pos2)> {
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
    let show_all_y = |positions: &[(String, egui::Pos2)]| -> f32 {
        positions
            .iter()
            .find(|entry| entry.0.contains("Show all"))
            // egui does not draw what is scrolled out of view; here that is always below.
            .map_or(f32::INFINITY, |entry| entry.1.y)
    };

    // The long helper starts at the bottom.
    for _ in 0..3 {
        let _ = run(Some((&long, "call:c2")), Vec::new());
    }
    let positions = run(Some((&long, "call:c2")), Vec::new());
    let bottom_y = show_all_y(&positions);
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
    let scrolled_y = show_all_y(&positions);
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
    let reopened_y = show_all_y(&positions);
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
    let reopened_y = show_all_y(&positions);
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
        .map(|entry| entry.1.y)
        .expect("new tail marker");
    assert!(
        marker_y < screen.height(),
        "new text should be followed at the bottom: {marker_y}"
    );
}

#[test]
fn graphics_options_save_memory() {
    use eframe::{egui_wgpu::WgpuSetup, wgpu};
    let WgpuSetup::CreateNew(setup) = super::graphics_options().wgpu_setup else {
        panic!("eframe must create the graphics device itself");
    };
    if wgpu::PowerPreference::from_env().is_none() {
        assert_eq!(setup.power_preference, wgpu::PowerPreference::LowPower);
    }
    if cfg!(windows) && wgpu::Backends::from_env().is_none() {
        let backends = setup.instance_descriptor.backends;
        assert!(backends.contains(wgpu::Backends::DX12));
        assert!(
            backends.contains(wgpu::Backends::GL),
            "a computer without DirectX 12 needs a fallback"
        );
        assert!(
            !backends.contains(wgpu::Backends::VULKAN),
            "Vulkan doubles the memory use"
        );
    }
}

#[test]
fn the_wheel_moves_and_zooms_like_the_page() {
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
    let expected_zoom = 1.18_f32.ln() / 100.0;
    assert!(
        (zoom - expected_zoom).abs() < 1e-7,
        "expected one 100-point notch to zoom by 1.18, got speed {zoom}"
    );
    assert!(
        ((zoom * 100.0).exp() - 1.18).abs() < 1e-5,
        "one 100-point notch should give 1.18, got {}",
        (zoom * 100.0).exp()
    );
    assert!(!keyboard_zoom, "plus and minus belong to the canvas");
}

#[test]
fn one_ctrl_wheel_notch_zooms_by_eighteen_percent() {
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
        (total - 1.18).abs() < 0.002,
        "one notch should zoom to 1.18, got {total}"
    );
}
