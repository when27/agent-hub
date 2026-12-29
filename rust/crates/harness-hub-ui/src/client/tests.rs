use super::*;
use hub_protocol::StreamMessage;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TEST_CODE: &str = "0123456789abcdef0123456789abcdef";
const TEST_COOKIE: &str = concat!(
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef"
);
const EVENT_TIMEOUT: Duration = Duration::from_secs(4);

fn test_config() -> ClientConfig {
    ClientConfig {
        retry_delays_ms: vec![20, 40, 80],
        idle_timeout: Duration::from_secs(5),
        connect_timeout: Duration::from_millis(500),
        request_timeout: Duration::from_secs(3),
        action_timeout: Duration::from_secs(3),
        update_timeout: Duration::from_secs(3),
        max_response_bytes: MAX_RESPONSE_BYTES,
    }
}

fn start_test_client(port: u16) -> ClientHandle {
    start_test_client_with_config(port, test_config())
}

fn start_test_client_with_config(port: u16, config: ClientConfig) -> ClientHandle {
    let startup = Startup {
        port,
        code: TEST_CODE.to_string(),
        bounds: None,
        always_on_top: false,
    };
    start_with_config(startup, Arc::new(|| {}), config).expect("client thread starts")
}

fn wait_event(handle: &ClientHandle, timeout: Duration) -> ClientEvent {
    handle
        .events
        .recv_timeout(timeout)
        .unwrap_or_else(|error| panic!("timed out waiting for a client event: {error:?}"))
}

fn wait_for_event(
    handle: &ClientHandle,
    timeout: Duration,
    matches: impl Fn(&ClientEvent) -> bool,
) -> ClientEvent {
    let deadline = Instant::now() + timeout;
    loop {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            panic!("timed out waiting for the expected client event");
        };
        match handle.events.recv_timeout(remaining) {
            Ok(event) if matches(&event) => return event,
            Ok(_) => {}
            Err(error) => {
                panic!("timed out or disconnected waiting for the expected client event: {error:?}")
            }
        }
    }
}

fn expect_client_end(handle: &ClientHandle, timeout: Duration) {
    match handle.events.recv_timeout(timeout) {
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {}
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => panic!("the client did not end"),
        Ok(event) => panic!("unexpected event after the end: {event:?}"),
    }
}

fn wait_for_requests(server: &FakeServer, count: usize, timeout: Duration) -> Vec<RecordedRequest> {
    let deadline = Instant::now() + timeout;
    loop {
        let requests = server.requests();
        if requests.len() >= count {
            return requests;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            panic!(
                "timed out waiting for {count} request(s); saw {}",
                requests.len()
            );
        };
        if remaining.is_zero() {
            panic!(
                "timed out waiting for {count} request(s); saw {}",
                requests.len()
            );
        }
        std::thread::sleep(remaining.min(Duration::from_millis(5)));
    }
}

#[test]
fn line_splitter_keeps_partial_lines_and_split_utf8() {
    let mut splitter = LineSplitter::new();
    let mut lines = Vec::new();
    assert!(splitter.push(b"{\"a\":", &mut lines));
    assert!(lines.is_empty());
    assert!(splitter.push(b"1}\n{\"b\":2}\n{\"c\":3", &mut lines));
    assert_eq!(lines, vec![b"{\"a\":1}".to_vec(), b"{\"b\":2}".to_vec()]);
    assert_eq!(splitter.finish(), Some(b"{\"c\":3".to_vec()));
    assert_eq!(splitter.finish(), None);

    let text = "{\"type\":\"session-gone\",\"key\":\"caf\u{e9}-\u{65e5}\u{672c}\"}\n";
    let bytes = text.as_bytes();
    let split_at = text
        .find('\u{e9}')
        .expect("the message has a multi-byte character")
        + 1;
    lines.clear();
    assert!(splitter.push(&bytes[..split_at], &mut lines));
    assert!(lines.is_empty());
    assert!(splitter.push(&bytes[split_at..], &mut lines));
    assert_eq!(lines.len(), 1);
    assert_eq!(
        std::str::from_utf8(&lines[0]).expect("valid UTF-8"),
        text.trim_end()
    );
}

#[test]
fn line_splitter_handles_empty_lines_and_enforces_the_limit() {
    assert_eq!(LineSplitter::new().max_line_bytes, MAX_LINE_BYTES);
    let mut splitter = LineSplitter::with_limit(8);
    let mut lines = Vec::new();
    assert!(splitter.push(b"1234", &mut lines));
    assert!(splitter.push(b"5678\n", &mut lines));
    assert_eq!(lines, vec![b"12345678".to_vec()]);
    lines.clear();
    assert!(splitter.push(b"\n\n", &mut lines));
    assert_eq!(lines, vec![Vec::<u8>::new(), Vec::<u8>::new()]);

    let mut splitter = LineSplitter::with_limit(8);
    let mut lines = Vec::new();
    assert!(!splitter.push(b"123456789", &mut lines));
    assert!(lines.is_empty());

    let mut splitter = LineSplitter::with_limit(8);
    let mut lines = Vec::new();
    assert!(splitter.push(b"1234", &mut lines));
    assert!(!splitter.push(b"56789\n", &mut lines));
    assert!(lines.is_empty());
}

#[test]
fn write_order_stays_stopped_after_later_completions() {
    let order = WriteOrder::new();
    let progress = order.subscribe();
    assert!(matches!(*progress.borrow(), WriteProgress::Handled(0)));
    order.complete(1);
    assert!(matches!(*progress.borrow(), WriteProgress::Handled(1)));
    order.stop();
    order.complete(2);
    assert!(matches!(*progress.borrow(), WriteProgress::Stopped));
}

#[test]
fn backoff_walks_the_schedule_and_stays_at_the_last_delay() {
    let mut backoff = Backoff::new(vec![1000, 2000, 4000, 8000, 15000]);
    assert_eq!(backoff.next_ms(), 1000);
    assert_eq!(backoff.next_ms(), 2000);
    assert_eq!(backoff.next_ms(), 4000);
    assert_eq!(backoff.next_ms(), 8000);
    assert_eq!(backoff.next_ms(), 15000);
    assert_eq!(backoff.next_ms(), 15000);
    backoff.reset();
    assert_eq!(backoff.next_ms(), 1000);

    assert_eq!(
        ClientConfig::default().retry_delays_ms,
        vec![1000, 2000, 4000, 8000, 15000]
    );
    assert_eq!(Backoff::new(Vec::new()).next_ms(), 0);
}

#[test]
fn view_cookie_requires_exact_name_and_64_lowercase_hex() {
    let with_attrs = format!("ah_view={TEST_COOKIE}; HttpOnly; SameSite=Strict; Path=/");
    assert_eq!(
        parse_view_cookie(&with_attrs),
        Some(TEST_COOKIE.to_string())
    );
    assert_eq!(
        parse_view_cookie(&format!("ah_view={TEST_COOKIE}")),
        Some(TEST_COOKIE.to_string())
    );
    let upper = TEST_COOKIE.to_ascii_uppercase();
    assert_eq!(parse_view_cookie(&format!("ah_view={upper}")), None);
    assert_eq!(
        parse_view_cookie(&format!("ah_view={}", &TEST_COOKIE[..63])),
        None
    );
    assert_eq!(
        parse_view_cookie(&format!("ah_view={}a", TEST_COOKIE)),
        None
    );
    let bad = format!("{}g", &TEST_COOKIE[..63]);
    assert_eq!(parse_view_cookie(&format!("ah_view={bad}")), None);
    assert_eq!(parse_view_cookie("other=0123"), None);
    assert_eq!(parse_view_cookie("ah_view"), None);
    assert_eq!(parse_view_cookie(""), None);
    assert_eq!(parse_view_cookie(&format!("ah_view= {TEST_COOKIE}")), None);
}

#[test]
fn startup_parse_accepts_a_good_line_and_hides_the_code_in_debug() {
    let line = format!(
        "{{\"port\":54321,\"code\":\"{TEST_CODE}\",\"bounds\":{{\"x\":-0.6,\"y\":2.5,\"w\":200.4,\"h\":150.5}},\"alwaysOnTop\":true}}"
    );
    let startup = Startup::parse(&line).expect("valid start-up line");
    assert_eq!(startup.port, 54321);
    assert_eq!(startup.code, TEST_CODE);
    assert!(startup.always_on_top);
    assert_eq!(
        startup.bounds,
        Some(WindowBounds {
            x: -1.0,
            y: 3.0,
            w: 200.0,
            h: 151.0,
        })
    );
    let debug = format!("{startup:?}");
    assert!(
        !debug.contains(TEST_CODE),
        "Debug output must not contain the code: {debug}"
    );
}

#[test]
fn startup_parse_rounds_bounds_like_math_round() {
    let line = format!(
        "{{\"port\":1,\"code\":\"{TEST_CODE}\",\"bounds\":{{\"x\":-0.5,\"y\":-2.5,\"w\":200.0,\"h\":150.0}}}}"
    );
    let startup = Startup::parse(&line).expect("valid start-up line");
    let bounds = startup.bounds.expect("bounds are kept");
    assert_eq!(bounds.x, 0.0);
    assert_eq!(bounds.y, -2.0);
    assert_eq!(bounds.w, 200.0);
    assert_eq!(bounds.h, 150.0);
}

#[test]
fn startup_parse_drops_bounds_that_fail_sane_bounds() {
    let cases = [
        "{\"x\":0,\"y\":0,\"w\":199,\"h\":300}",
        "{\"x\":0,\"y\":0,\"w\":6001,\"h\":300}",
        "{\"x\":0,\"y\":0,\"w\":300,\"h\":149}",
        "{\"x\":0,\"y\":0,\"w\":300,\"h\":6001}",
        "{\"x\":-20001,\"y\":0,\"w\":300,\"h\":300}",
        "{\"x\":20001,\"y\":0,\"w\":300,\"h\":300}",
        "{\"x\":0,\"y\":-20001,\"w\":300,\"h\":300}",
        "{\"x\":0,\"y\":20001,\"w\":300,\"h\":300}",
        "{\"x\":\"0\",\"y\":0,\"w\":300,\"h\":300}",
        "{\"x\":0,\"y\":0,\"w\":300}",
        "[1,2,3,4]",
        "null",
        "\"bounds\"",
    ];
    for bounds in cases {
        let line = format!("{{\"port\":2,\"code\":\"{TEST_CODE}\",\"bounds\":{bounds}}}");
        let startup =
            Startup::parse(&line).unwrap_or_else(|error| panic!("bounds {bounds}: {error}"));
        assert_eq!(startup.bounds, None, "bounds {bounds}");
    }
    let line = format!(
        "{{\"port\":2,\"code\":\"{TEST_CODE}\",\"bounds\":{{\"x\":-20000,\"y\":20000,\"w\":6000,\"h\":150}}}}"
    );
    let startup = Startup::parse(&line).expect("boundary bounds are valid");
    assert_eq!(
        startup.bounds,
        Some(WindowBounds {
            x: -20000.0,
            y: 20000.0,
            w: 6000.0,
            h: 150.0,
        })
    );
}

#[test]
fn startup_parse_rejects_a_bad_port_without_repeating_input() {
    let cases = ["0", "65536", "-1", "54321.5", "\"54321\"", "null"];
    for port in cases {
        let line =
            format!("{{\"port\":{port},\"code\":\"{TEST_CODE}\",\"note\":\"UNIQUE_PORT_INPUT\"}}");
        let error = Startup::parse(&line).expect_err("bad port is rejected");
        assert!(
            !error.contains(TEST_CODE),
            "error repeated the code: {error}"
        );
        assert!(
            !error.contains("UNIQUE_PORT_INPUT"),
            "error repeated the input: {error}"
        );
    }
    let line = format!("{{\"code\":\"{TEST_CODE}\"}}");
    let error = Startup::parse(&line).expect_err("missing port is rejected");
    assert!(
        !error.contains(TEST_CODE),
        "error repeated the code: {error}"
    );
    let error = Startup::parse("{\"port\":1}").expect_err("missing code is rejected");
    assert!(
        !error.contains("{\"port\":1}"),
        "error repeated the input: {error}"
    );
}

#[test]
fn startup_parse_rejects_a_bad_code_without_repeating_input() {
    let bad_codes = [
        "short",
        "0123456789abcdef0123456789abcde",
        "0123456789abcdef0123456789abcdef0",
        "0123456789ABCDEF0123456789abcdef",
        "0123456789abcdef0123456789abcdeg",
    ];
    for code in bad_codes {
        let line = format!("{{\"port\":1,\"code\":\"{code}\"}}");
        let error = Startup::parse(&line).expect_err("bad code is rejected");
        assert!(!error.contains(code), "error repeated the code: {error}");
        assert!(
            !error.contains("0123456789"),
            "error repeated part of the code: {error}"
        );
    }
    for field in ["\"code\":5", "\"code\":null", "\"code\":true"] {
        let line = format!("{{\"port\":1,{field}}}");
        let error = Startup::parse(&line).expect_err("non-string code is rejected");
        assert!(!error.contains(field), "error repeated the input: {error}");
    }
}

#[test]
fn startup_parse_rejects_bad_json_without_repeating_input() {
    let lines = [
        "not json at all",
        "{\"port\":1,\"code\":\"secret-sentinel",
        "[]",
        "\"secret-sentinel\"",
        "null",
        "{\"port\":1,\"code\":\"secret-sentinel\"} trailing",
    ];
    for line in lines {
        let error = Startup::parse(line).expect_err("bad JSON is rejected");
        assert!(
            !error.contains("secret-sentinel"),
            "error repeated the input: {error}"
        );
        assert!(!error.contains(line), "error repeated the input: {error}");
    }
}

#[test]
fn startup_parse_limits_the_line_to_4096_bytes() {
    let base = format!("{{\"port\":1,\"code\":\"{TEST_CODE}\"}}");
    let padded = format!("{base}{}", " ".repeat(MAX_STARTUP_LINE_BYTES - base.len()));
    assert_eq!(padded.len(), MAX_STARTUP_LINE_BYTES);
    assert!(Startup::parse(&padded).is_ok());
    let too_long = format!("{padded} ");
    let error = Startup::parse(&too_long).expect_err("overlong line is rejected");
    assert!(
        !error.contains(TEST_CODE),
        "error repeated the input: {error}"
    );
}

#[test]
fn setting_failure_message_prefers_the_server_error_and_truncates() {
    assert_eq!(
        setting_failure_message(400, b"{\"error\":\"Bad theme value\"}"),
        "Bad theme value"
    );
    assert_eq!(
        setting_failure_message(400, b"{}"),
        "Could not save the setting (HTTP 400)."
    );
    assert_eq!(
        setting_failure_message(500, b"not json"),
        "Could not save the setting (HTTP 500)."
    );
    assert_eq!(
        setting_failure_message(400, b"{\"error\":\"\"}"),
        "Could not save the setting (HTTP 400)."
    );
    let long = "\u{e9}".repeat(250);
    let body = serde_json::to_vec(&serde_json::json!({ "error": long })).expect("json body");
    let message = setting_failure_message(400, &body);
    assert_eq!(message.chars().count(), 200);
    assert_eq!(message, "\u{e9}".repeat(200));
}

#[test]
fn open_handshake_sends_the_right_headers_and_body() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let port = server.port();
    let handle = start_test_client(port);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    let requests = wait_for_requests(&server, 2, EVENT_TIMEOUT);
    let host = format!("127.0.0.1:{port}");

    let open = requests
        .iter()
        .find(|request| request.path == "/open")
        .expect("open request");
    assert_eq!(open.method, "POST");
    assert_eq!(open.header("host"), Some(host.as_str()));
    assert_eq!(open.header("origin"), Some("null"));
    assert_eq!(
        open.header("content-type"),
        Some("application/x-www-form-urlencoded")
    );
    assert_eq!(open.header("cookie"), None);
    assert_eq!(open.body, format!("code={TEST_CODE}").into_bytes());

    let stream_request = requests
        .iter()
        .find(|request| request.path == "/stream")
        .expect("stream request");
    assert_eq!(stream_request.method, "GET");
    assert_eq!(stream_request.header("host"), Some(host.as_str()));
    let cookie = format!("ah_view={TEST_COOKIE}");
    assert_eq!(stream_request.header("cookie"), Some(cookie.as_str()));
    assert_eq!(stream_request.header("origin"), None);
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn multi_byte_character_split_across_chunks_arrives_whole() {
    let server_stream_count = Arc::new(AtomicUsize::new(0));
    let server = FakeServer::start(move |request, mut stream| {
        let stream_count = Arc::clone(&server_stream_count);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    let index = stream_count.fetch_add(1, Ordering::SeqCst);
                    start_stream(&mut stream).await;
                    if index == 0 {
                        let text =
                            "{\"type\":\"session-gone\",\"key\":\"caf\u{e9}-\u{65e5}\u{672c}\"}\n";
                        let bytes = text.as_bytes();
                        let split_at = text
                            .find('\u{e9}')
                            .expect("the message has a multi-byte character")
                            + 1;
                        let _ = stream.write_all(&bytes[..split_at]).await;
                        let _ = stream.flush().await;
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        let _ = stream.write_all(&bytes[split_at..]).await;
                        let _ = stream.flush().await;
                    }
                    hold_stream().await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    let message = wait_for_event(&handle, EVENT_TIMEOUT, |event| {
        matches!(event, ClientEvent::Message(_))
    });
    assert_eq!(
        message,
        ClientEvent::Message(Box::new(StreamMessage::SessionGone(
            "caf\u{e9}-\u{65e5}\u{672c}".to_string()
        )))
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn dropped_stream_reconnects_with_the_cookie_without_opening_again() {
    let open_count = Arc::new(AtomicUsize::new(0));
    let stream_count = Arc::new(AtomicUsize::new(0));
    let server_open_count = Arc::clone(&open_count);
    let server_stream_count = Arc::clone(&stream_count);
    let server = FakeServer::start(move |request, mut stream| {
        let open_count = Arc::clone(&server_open_count);
        let stream_count = Arc::clone(&server_stream_count);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => {
                    open_count.fetch_add(1, Ordering::SeqCst);
                    answer_open(&mut stream).await;
                }
                ("GET", "/stream") => {
                    let index = stream_count.fetch_add(1, Ordering::SeqCst);
                    start_stream(&mut stream).await;
                    let _ = stream.write_all(b"{\"type\":\"ping\"}\n").await;
                    let _ = stream.flush().await;
                    if index == 0 {
                        return;
                    }
                    hold_stream().await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let port = server.port();
    let handle = start_test_client(port);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Message(Box::new(StreamMessage::Ping))
    );
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Disconnected { retry_in_ms: 20 }
    );
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Message(Box::new(StreamMessage::Ping))
    );

    let requests = wait_for_requests(&server, 3, EVENT_TIMEOUT);
    let open_requests = requests
        .iter()
        .filter(|request| request.path == "/open")
        .count();
    assert_eq!(open_requests, 1);
    assert_eq!(open_count.load(Ordering::SeqCst), 1);
    let host = format!("127.0.0.1:{port}");
    let cookie = format!("ah_view={TEST_COOKIE}");
    let stream_requests: Vec<&RecordedRequest> = requests
        .iter()
        .filter(|request| request.path == "/stream")
        .collect();
    assert_eq!(stream_requests.len(), 2);
    for stream_request in stream_requests {
        assert_eq!(stream_request.method, "GET");
        assert_eq!(stream_request.header("host"), Some(host.as_str()));
        assert_eq!(stream_request.header("cookie"), Some(cookie.as_str()));
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn close_message_ends_the_client_once() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                let _ = stream.write_all(b"{\"type\":\"close\"}\n").await;
                let _ = stream.flush().await;
                hold_stream().await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Close);
    expect_client_end(&handle, EVENT_TIMEOUT);
    let requests = server.requests();
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.path == "/stream")
            .count(),
        1
    );
}

#[test]
fn last_line_without_a_newline_is_used_when_the_stream_ends() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                send_response(
                    &mut stream,
                    "200 OK",
                    &[("Content-Type", "application/x-ndjson; charset=utf-8")],
                    b"{\"type\":\"ping\"}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Message(Box::new(StreamMessage::Ping))
    );
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Disconnected { retry_in_ms: 20 }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn status_410_on_the_stream_ends_the_client() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                send_response(
                    &mut stream,
                    "410 Gone",
                    &[("Content-Type", "application/json")],
                    b"{\"exiting\":true}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Close);
    expect_client_end(&handle, EVENT_TIMEOUT);
    let requests = server.requests();
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.path == "/stream")
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.path == "/open")
            .count(),
        1
    );
}

#[test]
fn status_410_on_open_ends_the_client() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => {
                send_response(
                    &mut stream,
                    "410 Gone",
                    &[("Content-Type", "application/json")],
                    b"{\"exiting\":true}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Close);
    expect_client_end(&handle, EVENT_TIMEOUT);
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/open");
}

#[test]
fn status_410_on_a_settings_save_ends_the_client() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/settings") => {
                send_response(
                    &mut stream,
                    "410 Gone",
                    &[("Content-Type", "application/json")],
                    b"{\"exiting\":true}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Close);
    expect_client_end(&handle, EVENT_TIMEOUT);
}

#[test]
fn close_from_a_410_save_wins_when_more_commands_arrive_together() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/settings") => {
                send_response(
                    &mut stream,
                    "410 Gone",
                    &[("Content-Type", "application/json")],
                    b"{\"exiting\":true}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    for attempt in 0..30 {
        let handle = start_test_client(server.port());
        assert_eq!(
            wait_event(&handle, EVENT_TIMEOUT),
            ClientEvent::Connected,
            "attempt {attempt}"
        );
        handle.send(ClientCommand::SaveSettings {
            id: 1,
            patch: serde_json::json!({ "theme": "dark" }),
        });
        for _ in 0..5000 {
            handle.send(ClientCommand::ClearFinished(Vec::new()));
        }
        assert_eq!(
            wait_event(&handle, EVENT_TIMEOUT),
            ClientEvent::Close,
            "attempt {attempt}"
        );
        expect_client_end(&handle, EVENT_TIMEOUT);
    }
}

#[test]
fn refused_open_reports_open_failed_without_the_code() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => send_response(&mut stream, "403 Forbidden", &[], b"").await,
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    let event = wait_event(&handle, EVENT_TIMEOUT);
    match event {
        ClientEvent::OpenFailed(message) => {
            assert!(
                !message.contains(TEST_CODE),
                "message repeated the code: {message}"
            );
            assert!(
                !message.contains(TEST_COOKIE),
                "message repeated a cookie: {message}"
            );
            assert!(
                message.contains("403"),
                "message should mention the status: {message}"
            );
        }
        other => panic!("expected OpenFailed, got {other:?}"),
    }
    expect_client_end(&handle, EVENT_TIMEOUT);
    let requests = wait_for_requests(&server, 1, EVENT_TIMEOUT);
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/open");
    assert_eq!(requests[0].body, format!("code={TEST_CODE}").into_bytes());
    std::thread::sleep(Duration::from_millis(80));
    assert_eq!(
        server.requests().len(),
        1,
        "the client must not retry /open"
    );
}

#[test]
fn open_with_an_invalid_cookie_reports_open_failed_without_the_cookie() {
    let invalid_cookie = format!("ah_view={}; HttpOnly; Path=/", "A".repeat(64));
    let server_cookie = invalid_cookie.clone();
    let server = FakeServer::start(move |request, mut stream| {
        let bad_cookie = server_cookie.clone();
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => {
                    send_response(
                        &mut stream,
                        "200 OK",
                        &[("Set-Cookie", bad_cookie.as_str())],
                        b"<html></html>",
                    )
                    .await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::OpenFailed(message) => {
            assert!(
                !message.contains(&"A".repeat(64)),
                "message repeated the cookie: {message}"
            );
            assert!(
                !message.contains(TEST_CODE),
                "message repeated the code: {message}"
            );
        }
        other => panic!("expected OpenFailed, got {other:?}"),
    }
    expect_client_end(&handle, EVENT_TIMEOUT);
    assert!(
        server
            .requests()
            .iter()
            .all(|request| request.path != "/stream")
    );
}

#[test]
fn settings_rev_is_parsed_from_settings_answers() {
    let index = Arc::new(AtomicUsize::new(0));
    let server_index = Arc::clone(&index);
    let server = FakeServer::start(move |request, mut stream| {
        let server_index = Arc::clone(&server_index);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings") => {
                    let body = match server_index.fetch_add(1, Ordering::SeqCst) {
                        0 => r#"{"ok":true,"settings":{"theme":"dark"},"settingsRev":7}"#,
                        1 => r#"{"ok":true}"#,
                        _ => "not json",
                    };
                    send_json_response(&mut stream, "200 OK", body).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    let settings = Some(serde_json::json!({ "theme": "dark" }));
    for (id, rev, settings) in [(1, Some(7), settings), (2, None, None), (3, None, None)] {
        handle.send(ClientCommand::SaveSettings {
            id,
            patch: serde_json::json!({ "theme": "dark" }),
        });
        assert_eq!(
            wait_event(&handle, EVENT_TIMEOUT),
            ClientEvent::SettingSaved { id, rev, settings }
        );
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn two_settings_saves_arrive_in_order() {
    let saved_bodies = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
    let server_saved = Arc::clone(&saved_bodies);
    let server = FakeServer::start(move |request, mut stream| {
        let saved_bodies = Arc::clone(&server_saved);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings") => {
                    if let Ok(mut list) = saved_bodies.lock() {
                        list.push(request.body.clone());
                    }
                    // A slow first answer must still keep the second save behind it.
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    send_response(
                        &mut stream,
                        "200 OK",
                        &[("Content-Type", "application/json")],
                        b"{\"ok\":true}",
                    )
                    .await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let port = server.port();
    let handle = start_test_client(port);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    handle.send(ClientCommand::SaveSettings {
        id: 2,
        patch: serde_json::json!({ "theme": "light" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingSaved {
            id: 1,
            rev: None,
            settings: None,
        }
    );
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingSaved {
            id: 2,
            rev: None,
            settings: None,
        }
    );

    let requests = wait_for_requests(&server, 3, EVENT_TIMEOUT);
    let settings_requests: Vec<&RecordedRequest> = requests
        .iter()
        .filter(|request| request.path == "/settings")
        .collect();
    assert_eq!(settings_requests.len(), 2);
    let first: serde_json::Value =
        serde_json::from_slice(&settings_requests[0].body).expect("first JSON body");
    let second: serde_json::Value =
        serde_json::from_slice(&settings_requests[1].body).expect("second JSON body");
    assert_eq!(first, serde_json::json!({ "theme": "dark" }));
    assert_eq!(second, serde_json::json!({ "theme": "light" }));

    let saved = saved_bodies
        .lock()
        .map(|list| list.clone())
        .unwrap_or_default();
    assert_eq!(saved.len(), 2);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&saved[0]).expect("saved JSON"),
        first
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&saved[1]).expect("saved JSON"),
        second
    );

    let host = format!("127.0.0.1:{port}");
    let origin = format!("http://127.0.0.1:{port}");
    let cookie = format!("ah_view={TEST_COOKIE}");
    for settings_request in settings_requests {
        assert_eq!(settings_request.method, "POST");
        assert_eq!(settings_request.header("host"), Some(host.as_str()));
        assert_eq!(settings_request.header("origin"), Some(origin.as_str()));
        assert_eq!(settings_request.header("cookie"), Some(cookie.as_str()));
        assert_eq!(
            settings_request.header("content-type"),
            Some("application/json")
        );
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn settings_errors_use_the_server_message_or_a_plain_sentence() {
    let settings_count = Arc::new(AtomicUsize::new(0));
    let server_count = Arc::clone(&settings_count);
    let server = FakeServer::start(move |request, mut stream| {
        let settings_count = Arc::clone(&server_count);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings") => {
                    let index = settings_count.fetch_add(1, Ordering::SeqCst);
                    match index {
                        0 => {
                            send_response(
                                &mut stream,
                                "400 Bad Request",
                                &[("Content-Type", "application/json")],
                                b"{\"error\":\"Bad theme value\"}",
                            )
                            .await;
                        }
                        1 => {
                            send_response(
                                &mut stream,
                                "400 Bad Request",
                                &[("Content-Type", "application/json")],
                                b"{}",
                            )
                            .await;
                        }
                        _ => {
                            send_response(
                                &mut stream,
                                "500 Internal Server Error",
                                &[("Content-Type", "text/plain")],
                                b"oops",
                            )
                            .await;
                        }
                    }
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 4,
        patch: serde_json::json!({ "theme": "neon" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingFailed {
            id: 4,
            message: "Bad theme value".to_string(),
        }
    );
    handle.send(ClientCommand::SaveSettings {
        id: 5,
        patch: serde_json::json!({ "theme": "neon" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingFailed {
            id: 5,
            message: "Could not save the setting (HTTP 400).".to_string(),
        }
    );
    handle.send(ClientCommand::SaveSettings {
        id: 6,
        patch: serde_json::json!({ "theme": "neon" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingFailed {
            id: 6,
            message: "Could not save the setting (HTTP 500).".to_string(),
        }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn only_the_start_of_a_huge_error_answer_is_read() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/settings") => {
                // Valid JSON as a whole, so the message only appears if everything was read.
                let padding = "x".repeat(MAX_ERROR_BODY_BYTES);
                let body = format!("{{\"error\":\"Read it all\",\"padding\":\"{padding}\"}}");
                send_response(
                    &mut stream,
                    "400 Bad Request",
                    &[("Content-Type", "application/json")],
                    body.as_bytes(),
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 7,
        patch: serde_json::json!({ "theme": "neon" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingFailed {
            id: 7,
            message: "Could not save the setting (HTTP 400).".to_string(),
        }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn unreachable_server_reports_could_not_reach_harness_hub() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            // Closing the connection without an answer looks like a network failure to the client.
            ("POST", "/settings") => {}
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 8,
        patch: serde_json::json!({ "theme": "light" }),
    });
    let event = wait_for_event(&handle, EVENT_TIMEOUT, |event| {
        matches!(event, ClientEvent::SettingFailed { id: 8, .. })
    });
    assert_eq!(
        event,
        ClientEvent::SettingFailed {
            id: 8,
            message: "Could not reach Harness Hub.".to_string(),
        }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn clear_and_report_bounds_send_json_commands_in_order() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/clear") | ("POST", "/window") => {
                send_response(
                    &mut stream,
                    "200 OK",
                    &[("Content-Type", "application/json")],
                    b"{\"ok\":true}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let port = server.port();
    let handle = start_test_client(port);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::ClearFinished(vec![
        "a".to_owned(),
        "b".to_owned(),
    ]));
    handle.send(ClientCommand::ClearHelpers(vec!["c".to_owned()]));
    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 1.0,
        y: 2.0,
        w: 800.0,
        h: 600.0,
    }));
    let requests = wait_for_requests(&server, 5, EVENT_TIMEOUT);
    let post_paths: Vec<&str> = requests
        .iter()
        .filter(|request| request.path != "/open" && request.path != "/stream")
        .map(|request| request.path.as_str())
        .collect();
    assert_eq!(post_paths, vec!["/clear", "/clear", "/window"]);

    let clears: Vec<_> = requests
        .iter()
        .filter(|request| request.path == "/clear")
        .collect();
    let bodies: Vec<serde_json::Value> = clears
        .iter()
        .map(|clear| serde_json::from_slice(&clear.body).expect("clear JSON"))
        .collect();
    assert_eq!(
        serde_json::json!(bodies),
        serde_json::json!([{ "keep": ["a", "b"] }, { "only": ["c"] }])
    );
    let window = requests
        .iter()
        .find(|request| request.path == "/window")
        .expect("window request");
    let body: serde_json::Value = serde_json::from_slice(&window.body).expect("window JSON body");
    assert_eq!(
        body,
        serde_json::json!({ "bounds": { "x": 1.0, "y": 2.0, "w": 800.0, "h": 600.0 } })
    );
    let origin = format!("http://127.0.0.1:{port}");
    let cookie = format!("ah_view={TEST_COOKIE}");
    for request in clears.into_iter().chain([window]) {
        assert_eq!(request.header("origin"), Some(origin.as_str()));
        assert_eq!(request.header("cookie"), Some(cookie.as_str()));
        assert_eq!(request.header("content-type"), Some("application/json"));
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn a_failed_clear_reports_the_pages_note() {
    let clear_count = Arc::new(AtomicUsize::new(0));
    let server = FakeServer::start(move |request, mut stream| {
        let clear_count = Arc::clone(&clear_count);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/clear") => {
                    if clear_count.fetch_add(1, Ordering::SeqCst) == 0 {
                        send_response(&mut stream, "500 Internal Server Error", &[], b"").await;
                    }
                    // The next clear gets no answer, which the client reports as unreachable.
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::ClearFinished(Vec::new()));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::ClearFailed("Could not clear the finished helpers: HTTP 500.".to_string())
    );
    handle.send(ClientCommand::ClearHelpers(vec!["c".to_owned()]));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::ClearFailed(
            "Could not clear the finished helpers. Harness Hub did not answer.".to_string()
        )
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn idle_stream_times_out_and_reconnects() {
    let server_stream_count = Arc::new(AtomicUsize::new(0));
    let server = FakeServer::start(move |request, mut stream| {
        let stream_count = Arc::clone(&server_stream_count);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    let index = stream_count.fetch_add(1, Ordering::SeqCst);
                    start_stream(&mut stream).await;
                    if index > 0 {
                        let _ = stream.write_all(b"{\"type\":\"ping\"}\n").await;
                        let _ = stream.flush().await;
                    }
                    hold_stream().await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let mut config = test_config();
    config.idle_timeout = Duration::from_millis(120);
    let handle = start_test_client_with_config(server.port(), config);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Disconnected { retry_in_ms: 20 }
    );
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Message(Box::new(StreamMessage::Ping))
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn shutdown_ends_the_client_without_an_event() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
    expect_client_end(&handle, EVENT_TIMEOUT);
}

#[test]
fn closing_the_command_channel_ends_the_client() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    let ClientHandle {
        events, commands, ..
    } = handle;
    drop(commands);
    match events.recv_timeout(EVENT_TIMEOUT) {
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {}
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => panic!("the client did not end"),
        Ok(event) => panic!("unexpected event after the command channel closed: {event:?}"),
    }
}

fn finish_client(first_save_delay: Duration) -> (FakeServer, ClientHandle) {
    let first = Arc::new(AtomicBool::new(true));
    let server = FakeServer::start(move |request, mut stream| {
        let first = Arc::clone(&first);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings" | "/window" | "/clear") => {
                    if request.path == "/settings" && first.swap(false, Ordering::SeqCst) {
                        tokio::time::sleep(first_save_delay).await;
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    (server, handle)
}

#[test]
fn finish_merges_queued_saves_in_order_and_returns_early() {
    let (server, mut handle) = finish_client(Duration::from_millis(150));
    for (id, patch) in [
        serde_json::json!({ "theme": "dark", "minimap": false }),
        serde_json::json!({ "show": "all" }),
        serde_json::json!({ "theme": "light" }),
    ]
    .into_iter()
    .enumerate()
    {
        handle.send(ClientCommand::SaveSettings {
            id: id as u64 + 1,
            patch,
        });
    }
    let started = Instant::now();
    handle.finish(Duration::from_secs(2));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(1),
        "finish waited too long: {elapsed:?}"
    );

    // A save already in flight may arrive after the merged one.
    let requests = wait_for_requests(&server, 3, EVENT_TIMEOUT);
    let newest = requests
        .iter()
        .filter(|request| request.path == "/settings")
        .max_by_key(|request| write_number(request))
        .expect("a settings save");
    assert_eq!(
        newest.json(),
        serde_json::json!({ "theme": "light", "minimap": false, "show": "all" })
    );
}

/// The write number a request carries in `X-Hub-Write`, after checking the window number.
fn write_number(request: &RecordedRequest) -> u64 {
    let header = request.header("x-hub-write").expect("a write number");
    let seq = header
        .strip_prefix("7-")
        .expect("the window number from /open");
    seq.parse().expect("a numeric write number")
}

fn queued(seq: u64, request: PostRequest) -> QueuedPost {
    QueuedPost { seq, request }
}

fn settings_post(seq: u64, id: u64, patch: serde_json::Value) -> QueuedPost {
    queued(seq, PostRequest::SaveSettings { id, patch })
}

fn bounds_post(seq: u64, x: f64) -> QueuedPost {
    queued(
        seq,
        PostRequest::ReportBounds(WindowBounds {
            x,
            y: 0.0,
            w: 800.0,
            h: 600.0,
        }),
    )
}

#[test]
fn closing_merges_the_save_in_flight_under_later_saves() {
    use serde_json::json;
    let writes = coalesce_finish_posts(
        Some(settings_post(
            4,
            1,
            json!({ "show": "all", "theme": "dark" }),
        )),
        [
            settings_post(5, 2, json!({ "theme": "light" })),
            bounds_post(6, 1.0),
            queued(7, PostRequest::Clear(serde_json::json!({ "keep": [] }))),
            bounds_post(8, 2.0),
            settings_post(9, 3, json!({ "minimap": false })),
            settings_post(10, 4, json!("not an object")),
        ],
    );
    assert_eq!(
        writes,
        [
            queued(7, PostRequest::Clear(serde_json::json!({ "keep": [] }))),
            settings_post(10, 4, json!("not an object")),
            settings_post(
                9,
                3,
                json!({ "show": "all", "theme": "light", "minimap": false })
            ),
            bounds_post(8, 2.0),
        ]
    );
}

#[test]
fn closing_does_not_resend_the_write_in_flight_alone() {
    let in_flight = Some(settings_post(4, 1, serde_json::json!({ "show": "all" })));
    assert!(coalesce_finish_posts(in_flight.clone(), []).is_empty());
    assert_eq!(
        coalesce_finish_posts(in_flight, [bounds_post(5, 3.0)]),
        [bounds_post(5, 3.0)]
    );
    let save = settings_post(5, 2, serde_json::json!({ "theme": "dark" }));
    assert_eq!(
        coalesce_finish_posts(Some(bounds_post(4, 1.0)), [save.clone()]),
        [save]
    );
}

#[test]
fn a_choice_made_before_the_window_connected_is_saved_when_it_closes_at_once() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => {
                tokio::time::sleep(Duration::from_millis(200)).await;
                answer_open(&mut stream).await;
            }
            ("POST", "/settings") => {
                let headers = [("Content-Type", "application/json")];
                send_response(&mut stream, "200 OK", &headers, b"{\"ok\":true}").await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut handle = start_test_client(server.port());
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "show": "all" }),
    });
    handle.finish(EVENT_TIMEOUT);
    let requests = server.requests();
    let saved = requests.iter().find(|request| request.path == "/settings");
    assert_eq!(
        saved.expect("the save was sent").body,
        b"{\"show\":\"all\"}"
    );
}

#[test]
fn closing_before_the_server_answers_does_not_wait_for_long() {
    let server = FakeServer::start(|_request, stream| async move {
        let _stream = stream;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    // With nothing to save, the client ends at once; with a save, it waits for the caller's limit.
    for (save, limit, lower, upper) in [
        (
            false,
            Duration::from_secs(5),
            Duration::ZERO,
            Duration::from_millis(400),
        ),
        (
            true,
            Duration::from_millis(400),
            Duration::from_millis(300),
            Duration::from_millis(1000),
        ),
    ] {
        let mut handle = start_test_client(server.port());
        if save {
            handle.send(ClientCommand::SaveSettings {
                id: 1,
                patch: serde_json::json!({ "show": "all" }),
            });
        }
        let started = Instant::now();
        handle.finish(limit);
        let elapsed = started.elapsed();
        assert!(elapsed < upper, "waited {:?} with save: {save}", elapsed);
        assert!(
            elapsed >= lower,
            "finish returned before the caller's limit: {elapsed:?}"
        );
    }
}

#[test]
fn finish_keeps_a_save_that_the_server_answers_after_two_seconds() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/settings") => {
                tokio::time::sleep(Duration::from_secs(2)).await;
                send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    let started = Instant::now();
    handle.finish(Duration::from_secs(5));
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(1900),
        "finish returned before the slow save answer: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(4),
        "finish waited too long: {elapsed:?}"
    );
    let requests = server.requests();
    let saved = requests
        .iter()
        .find(|request| request.path == "/settings")
        .expect("the slow save reached the server");
    assert_eq!(saved.body, b"{\"theme\":\"dark\"}");
}

#[test]
fn finish_never_waits_longer_than_the_deadline_across_open_and_drain() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => {
                tokio::time::sleep(Duration::from_millis(400)).await;
                answer_open(&mut stream).await;
            }
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/settings") => {
                tokio::time::sleep(Duration::from_millis(500)).await;
                send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut handle = start_test_client(server.port());
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    let started = Instant::now();
    handle.finish(Duration::from_millis(500));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(750),
        "finish used one limit for /open and another for the drain: {elapsed:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(400),
        "finish returned before its limit: {elapsed:?}"
    );
}

#[test]
fn finish_returns_at_its_limit_when_the_server_never_answers() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/settings") => {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    wait_for_requests(&server, 3, EVENT_TIMEOUT);
    let started = Instant::now();
    handle.finish(Duration::from_millis(300));
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(250),
        "finish returned before its limit: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(1),
        "finish waited too long: {elapsed:?}"
    );
}

#[test]
fn finish_is_fast_when_called_twice() {
    let (_server, mut handle) = finish_client(Duration::ZERO);
    handle.finish(Duration::from_secs(2));
    let started = Instant::now();
    handle.finish(Duration::from_secs(2));
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "second finish waited: {:?}",
        started.elapsed()
    );
    expect_client_end(&handle, EVENT_TIMEOUT);
}

#[test]
fn finish_is_fast_after_the_server_closed() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                let _ = stream.write_all(b"{\"type\":\"close\"}\n").await;
                let _ = stream.flush().await;
                hold_stream().await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Close);
    expect_client_end(&handle, EVENT_TIMEOUT);
    let started = Instant::now();
    handle.finish(Duration::from_secs(2));
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "finish after close waited: {:?}",
        started.elapsed()
    );
    let started = Instant::now();
    handle.finish(Duration::from_secs(2));
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "second finish after close waited: {:?}",
        started.elapsed()
    );
}

#[test]
fn finish_sends_later_writes_when_the_first_answer_is_slow() {
    let (server, mut handle) = finish_client(Duration::from_secs(1));
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "show": "all" }),
    });
    wait_for_requests(&server, 3, EVENT_TIMEOUT);

    handle.send(ClientCommand::SaveSettings {
        id: 2,
        patch: serde_json::json!({ "theme": "light", "minimap": false }),
    });
    handle.send(ClientCommand::SaveSettings {
        id: 3,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 1.0,
        y: 2.0,
        w: 800.0,
        h: 600.0,
    }));
    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 10.0,
        y: 20.0,
        w: 900.0,
        h: 700.0,
    }));
    handle.send(ClientCommand::ClearFinished(Vec::new()));
    let started = Instant::now();
    handle.finish(Duration::from_millis(300));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(900),
        "finish waited too long: {elapsed:?}"
    );

    let requests = wait_for_requests(&server, 6, EVENT_TIMEOUT);
    let for_path = |path: &str| {
        requests
            .iter()
            .filter(|r| r.path == path)
            .collect::<Vec<_>>()
    };
    let settings = for_path("/settings");
    assert_eq!(settings.len(), 2);
    assert_eq!(settings[0].json(), serde_json::json!({ "show": "all" }));
    assert_eq!(
        settings[1].json(),
        serde_json::json!({ "theme": "dark", "minimap": false, "show": "all" })
    );
    assert!(write_number(settings[1]) > write_number(settings[0]));
    let expected_origin = format!("http://127.0.0.1:{}", server.port());
    let expected_cookie = format!("ah_view={TEST_COOKIE}");
    assert_eq!(settings[1].header("origin"), Some(expected_origin.as_str()));
    assert_eq!(settings[1].header("cookie"), Some(expected_cookie.as_str()));
    let windows = for_path("/window");
    assert_eq!(windows.len(), 1);
    write_number(windows[0]);
    assert_eq!(
        windows[0].json(),
        serde_json::json!({ "bounds": { "x": 10.0, "y": 20.0, "w": 900.0, "h": 700.0 } })
    );
    let clears = for_path("/clear");
    assert_eq!(clears.len(), 1);
    assert_eq!(clears[0].body, br#"{"keep":[]}"#.to_vec());
    assert_eq!(clears[0].header("x-hub-write"), None);
}

#[test]
fn finish_returns_promptly_when_the_server_is_unreachable() {
    let (server, mut handle) = finish_client(Duration::ZERO);
    drop(server);
    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 1.0,
        y: 2.0,
        w: 800.0,
        h: 600.0,
    }));
    handle.send(ClientCommand::ClearFinished(Vec::new()));
    let started = Instant::now();
    handle.finish(Duration::from_secs(2));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(800),
        "finish waited too long with an unreachable server: {elapsed:?}"
    );
}

#[test]
fn request_route_maps_every_request_to_the_server_route() {
    assert_eq!(request_route(Request::Models(false)), ("GET", "/models"));
    assert_eq!(
        request_route(Request::Models(true)),
        ("GET", "/models?refresh=1")
    );
    assert_eq!(request_route(Request::Pipeline), ("GET", "/pipeline"));
    assert_eq!(request_route(Request::Plugins(false)), ("GET", "/plugins"));
    assert_eq!(
        request_route(Request::Plugins(true)),
        ("GET", "/plugins?refresh=1")
    );
    assert_eq!(request_route(Request::Skills), ("GET", "/skills"));
    assert_eq!(request_route(Request::Tools), ("GET", "/tools"));
    assert_eq!(
        request_route(Request::CheckUpdate),
        ("GET", "/update?refresh=1")
    );
    assert_eq!(request_route(Request::Update), ("POST", "/update"));
    assert_eq!(request_route(Request::Restart), ("POST", "/restart"));
    assert_eq!(request_route(Request::Changelog), ("GET", "/changelog"));
    assert_eq!(request_route(Request::Manager), ("POST", "/manager"));
    assert_eq!(
        request_route(Request::ClientUpdate("claude")),
        ("POST", "/client-update")
    );
}

#[test]
fn request_timeouts_cover_the_js_server_deadlines() {
    let config = ClientConfig::default();
    let timeouts = RequestTimeouts {
        default: config.request_timeout,
        action: config.action_timeout,
        update: config.update_timeout,
    };
    assert_eq!(timeouts.for_request(Request::Pipeline), REQUEST_TIMEOUT);
    assert_eq!(timeouts.for_request(Request::Changelog), REQUEST_TIMEOUT);
    for request in [
        Request::Models(false),
        Request::Models(true),
        Request::CheckUpdate,
        Request::Restart,
        Request::Manager,
        Request::Rea { refresh: false },
        Request::ReaIdentify {
            file_path: "C:/work/sample.bin".to_owned(),
        },
    ] {
        assert_eq!(
            timeouts.for_request(request.clone()),
            ACTION_REQUEST_TIMEOUT
        );
        assert!(
            timeouts.for_request(request.clone()) > Duration::from_secs(15),
            "{request:?} must outlive the 15-second discovery and update check deadline"
        );
    }
    assert!(
        timeouts.for_request(Request::Restart) > Duration::from_secs(22),
        "restart can wait for two 10-second mutex attempts and a 2-second spawn"
    );
    assert_eq!(
        timeouts.for_request(Request::Update),
        UPDATE_REQUEST_TIMEOUT
    );
    assert_eq!(
        timeouts.for_request(Request::ClientUpdate("claude")),
        UPDATE_REQUEST_TIMEOUT
    );
    assert_eq!(
        timeouts.for_request(Request::ReaAction {
            body: serde_json::json!({ "action": "check" }),
        }),
        REA_ACTION_TIMEOUT
    );
    assert_eq!(REA_ACTION_TIMEOUT, Duration::from_secs(16 * 60));
    assert!(
        timeouts.for_request(Request::Update) > Duration::from_secs(15 * 60 + 22),
        "update runs a 15-minute updater subprocess before restarting"
    );
}

#[test]
fn request_failure_message_prefers_the_server_error_and_truncates() {
    assert_eq!(
        request_failure_message(Request::Pipeline, 500, br#"{"error":"Pipeline is busy"}"#),
        "Pipeline is busy"
    );
    assert_eq!(
        request_failure_message(Request::Update, 500, br#"{"message":"Download failed"}"#),
        "Download failed"
    );
    assert_eq!(
        request_failure_message(
            Request::Update,
            500,
            br#"{"error":"Server says no","message":"ignored"}"#
        ),
        "Server says no"
    );
    assert_eq!(
        request_failure_message(Request::Restart, 500, br#"{"message":"ignored"}"#),
        "Harness Hub answered HTTP 500."
    );
    assert_eq!(
        request_failure_message(Request::Models(false), 403, b""),
        "Harness Hub answered HTTP 403."
    );
    assert_eq!(
        request_failure_message(Request::Changelog, 500, b"not json"),
        "Harness Hub answered HTTP 500."
    );
    let long = "\u{e9}".repeat(250);
    let body = serde_json::to_vec(&serde_json::json!({ "error": long })).expect("json body");
    let message = request_failure_message(Request::Pipeline, 400, &body);
    assert_eq!(message.chars().count(), 200);
    assert_eq!(message, "\u{e9}".repeat(200));
}

#[test]
fn ok_failure_flags_only_false_update_and_restart_answers() {
    assert_eq!(
        ok_failure(
            Request::Update,
            &serde_json::json!({ "ok": true, "restarting": false })
        ),
        None
    );
    assert_eq!(
        ok_failure(
            Request::Restart,
            &serde_json::json!({ "ok": false, "error": "Restart refused" })
        ),
        Some("Restart refused".to_string())
    );
    assert_eq!(
        ok_failure(Request::Update, &serde_json::json!({ "ok": false })),
        Some("Update failed.".to_string())
    );
    assert_eq!(
        ok_failure(
            Request::ClientUpdate("claude"),
            &serde_json::json!({ "ok": true, "message": "Updated Claude Code." })
        ),
        None
    );
    assert_eq!(
        ok_failure(
            Request::ClientUpdate("claude"),
            &serde_json::json!({ "ok": false, "error": "Update refused" })
        ),
        Some("Update refused".to_string())
    );
    assert_eq!(
        ok_failure(
            Request::ClientUpdate("claude"),
            &serde_json::json!({ "ok": false })
        ),
        Some("The update failed.".to_string())
    );
    assert_eq!(
        ok_failure(Request::Restart, &serde_json::json!({ "ok": false })),
        Some("Could not restart Harness Hub.".to_string())
    );
    assert_eq!(
        ok_failure(
            Request::Pipeline,
            &serde_json::json!({ "ok": false, "error": "ignored" })
        ),
        None
    );
}

#[test]
fn manager_request_enters_the_pool_without_waiting_for_writes() {
    let (post_sender, _post_rx) = tokio::sync::mpsc::unbounded_channel();
    let post_tx = PostSender {
        sender: post_sender,
        order: Arc::new(WriteOrder::new()),
    };
    // A queued write must not delay this request the way restart and update are delayed.
    post_tx.order.next_seq();
    let (request_tx, mut request_rx) = tokio::sync::mpsc::channel(8);
    let (_control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel();
    let (events_tx, _events_rx) = std::sync::mpsc::channel();
    let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
    let sink = EventSink {
        events: events_tx,
        wake,
    };
    let outcome = handle_command(
        ClientCommand::Request(Request::Manager),
        &post_tx,
        &request_tx,
        &mut control_rx,
        &sink,
    );
    assert!(matches!(outcome, CommandOutcome::Continue));
    let queued = request_rx.try_recv().expect("queued manager request");
    assert!(matches!(queued.work, Work::Page(Request::Manager)));
    assert_eq!(
        queued.after_write, 0,
        "a manager request must not wait for earlier page writes"
    );
}

#[test]
fn page_requests_send_the_expected_routes_methods_and_auth_headers() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("GET", "/models") => {
                send_json_response(
                    &mut stream,
                    "200 OK",
                    r#"{"workers":[],"auditors":[],"agents":[],"generatedAt":1}"#,
                )
                .await;
            }
            ("GET", "/models?refresh=1") => {
                send_json_response(&mut stream, "200 OK", r#"{"refreshed":true}"#).await;
            }
            ("GET", "/pipeline") => {
                send_json_response(&mut stream, "200 OK", r#"{"runs":[],"activeRunId":null}"#)
                    .await;
            }
            ("GET", "/update?refresh=1") => {
                send_json_response(
                    &mut stream,
                    "200 OK",
                    r#"{"available":false,"message":"Up to date"}"#,
                )
                .await;
            }
            ("POST", "/update") => {
                send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":true}"#).await;
            }
            ("POST", "/restart") => {
                send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                    .await;
            }
            ("GET", "/plugins") => {
                send_json_response(&mut stream, "200 OK", r#"{"hub":[],"apps":[]}"#).await;
            }
            ("GET", "/plugins?refresh=1") => {
                send_json_response(&mut stream, "200 OK", r#"{"hub":[],"apps":[],"readAt":2}"#)
                    .await;
            }
            ("GET", "/changelog") => {
                send_json_response(
                    &mut stream,
                    "200 OK",
                    r##"{"version":"1.2.3","markdown":"# Changes"}"##,
                )
                .await;
            }
            ("POST", "/manager") => {
                send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
            }
            ("GET", "/update") => {
                send_json_response(&mut stream, "200 OK", r#"{"wrong":"unrefreshed"}"#).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let port = server.port();
    let handle = start_test_client(port);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    let cases = [
        (
            Request::Models(false),
            serde_json::json!({
                "workers": [],
                "auditors": [],
                "agents": [],
                "generatedAt": 1
            }),
        ),
        (
            Request::Models(true),
            serde_json::json!({ "refreshed": true }),
        ),
        (
            Request::Pipeline,
            serde_json::json!({ "runs": [], "activeRunId": null }),
        ),
        (
            Request::Plugins(false),
            serde_json::json!({ "hub": [], "apps": [] }),
        ),
        (
            Request::Plugins(true),
            serde_json::json!({ "hub": [], "apps": [], "readAt": 2 }),
        ),
        (
            Request::CheckUpdate,
            serde_json::json!({ "available": false, "message": "Up to date" }),
        ),
        (
            Request::Update,
            serde_json::json!({ "ok": true, "restarting": true }),
        ),
        (
            Request::Restart,
            serde_json::json!({ "ok": true, "restarting": false }),
        ),
        (
            Request::Changelog,
            serde_json::json!({ "version": "1.2.3", "markdown": "# Changes" }),
        ),
        (Request::Manager, serde_json::json!({ "ok": true })),
    ];
    for (request, expected) in cases {
        handle.send(ClientCommand::Request(request.clone()));
        match wait_event(&handle, EVENT_TIMEOUT) {
            ClientEvent::Response {
                request: got,
                result,
            } => {
                assert_eq!(got, request);
                match result {
                    Ok(value) => assert_eq!(value, expected, "response to {request:?}"),
                    Err(error) => panic!("expected Ok for {request:?}, got error: {error}"),
                }
            }
            other => panic!("expected a response to {request:?}, got {other:?}"),
        }
    }

    let requests = wait_for_requests(&server, 12, EVENT_TIMEOUT);
    let page_requests: Vec<&RecordedRequest> = requests
        .iter()
        .filter(|request| request.path != "/open" && request.path != "/stream")
        .collect();
    let routes: Vec<(&str, &str)> = page_requests
        .iter()
        .map(|request| (request.method.as_str(), request.path.as_str()))
        .collect();
    assert_eq!(
        routes,
        vec![
            ("GET", "/models"),
            ("GET", "/models?refresh=1"),
            ("GET", "/pipeline"),
            ("GET", "/plugins"),
            ("GET", "/plugins?refresh=1"),
            ("GET", "/update?refresh=1"),
            ("POST", "/update"),
            ("POST", "/restart"),
            ("GET", "/changelog"),
            ("POST", "/manager"),
        ]
    );
    let host = format!("127.0.0.1:{port}");
    let origin = format!("http://127.0.0.1:{port}");
    let cookie = format!("ah_view={TEST_COOKIE}");
    for request in page_requests {
        assert_eq!(request.header("host"), Some(host.as_str()));
        assert_eq!(request.header("cookie"), Some(cookie.as_str()));
        if request.method == "POST" {
            assert_eq!(request.header("origin"), Some(origin.as_str()));
            assert_eq!(request.header("content-type"), Some("application/json"));
            assert_eq!(request.body, b"{}".to_vec());
        } else {
            assert_eq!(request.header("origin"), None);
        }
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn skill_calls_send_their_key_and_texts_and_answer_with_their_id() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("GET", "/skills/text?key=plugin%3Aa%2Fnotes+%26+more%2FSKILL.md") => {
                send_json_response(&mut stream, "200 OK", r##"{"text":"# Größe"}"##).await;
            }
            ("POST", "/skills/save") => {
                send_json_response(
                    &mut stream,
                    "409 Conflict",
                    r#"{"ok":false,"error":"This skill was changed somewhere else."}"#,
                )
                .await;
            }
            ("POST", "/skills/remove") => {
                send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    let body = serde_json::json!({ "key": "my/a/SKILL.md", "text": "Größe \"x\"\n" });
    let answer = |id, result| ClientEvent::Skill { id, result };
    let calls = [
        (
            SkillCall::Read("plugin:a/notes & more/SKILL.md".to_owned()),
            answer(1, Ok(serde_json::json!({ "text": "# Größe" }))),
        ),
        (
            SkillCall::Save(body.clone()),
            answer(2, Err("This skill was changed somewhere else.".to_owned())),
        ),
        (
            SkillCall::Remove(body.clone()),
            answer(3, Ok(serde_json::json!({ "ok": true }))),
        ),
        (
            SkillCall::Read("my/gone/SKILL.md".to_owned()),
            answer(4, Err("Harness Hub answered HTTP 404.".to_owned())),
        ),
    ];
    for (id, (call, expected)) in (1..).zip(calls) {
        handle.send(ClientCommand::Skill { id, call });
        assert_eq!(wait_event(&handle, EVENT_TIMEOUT), expected);
    }

    let requests = server.requests();
    let sent = requests
        .iter()
        .filter(|request| request.body == body.to_string().into_bytes());
    let paths: Vec<_> = sent.map(|request| request.path.as_str()).collect();
    assert_eq!(paths, ["/skills/save", "/skills/remove"]);
    let origin = format!("http://127.0.0.1:{}", server.port());
    for request in requests
        .iter()
        .filter(|request| request.path.starts_with("/skills/"))
    {
        let is_write = request.method == "POST";
        assert!(request.header("cookie").is_some(), "{}", request.path);
        assert_eq!(
            request.header("origin"),
            is_write.then_some(origin.as_str())
        );
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn page_request_errors_use_server_messages_or_plain_sentences() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("GET", "/pipeline") => {
                send_json_response(
                    &mut stream,
                    "500 Internal Server Error",
                    r#"{"error":"Pipeline is busy"}"#,
                )
                .await;
            }
            ("GET", "/changelog") => {
                send_response(
                    &mut stream,
                    "404 Not Found",
                    &[("Content-Type", "text/plain")],
                    b"nope",
                )
                .await;
            }
            ("GET", "/models") => {
                send_json_response(&mut stream, "200 OK", "not json").await;
            }
            ("GET", "/models?refresh=1") => {
                send_json_response(&mut stream, "200 OK", r#"{"refreshed":true}"#).await;
            }
            ("POST", "/restart") => {
                send_json_response(
                    &mut stream,
                    "200 OK",
                    r#"{"ok":false,"error":"Restart refused"}"#,
                )
                .await;
            }
            ("POST", "/update") => {
                send_json_response(
                    &mut stream,
                    "409 Conflict",
                    r#"{"ok":false,"error":"An update or restart is already in progress."}"#,
                )
                .await;
            }
            ("POST", "/manager") => {
                send_json_response(
                    &mut stream,
                    "501 Not Implemented",
                    r#"{"ok":false,"error":"The manager is not available."}"#,
                )
                .await;
            }
            ("POST", "/client-update") => {
                send_json_response(
                    &mut stream,
                    "409 Conflict",
                    r#"{"ok":false,"error":"Another update is running."}"#,
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::Pipeline));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Pipeline,
            result: Err("Pipeline is busy".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Changelog));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Changelog,
            result: Err("Harness Hub answered HTTP 404.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Models(false)));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Models(false),
            result: Err(REQUEST_INVALID_MESSAGE.to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Restart));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Restart,
            result: Err("Restart refused".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Update));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Update,
            result: Err("An update or restart is already in progress.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Manager));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Manager,
            result: Err("The manager is not available.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::ClientUpdate("claude")));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::ClientUpdate("claude"),
            result: Err("Another update is running.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Models(true)));
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Models(true));
            assert_eq!(result, Ok(serde_json::json!({ "refreshed": true })));
        }
        other => panic!("expected a Models response, got {other:?}"),
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn client_update_sends_the_app_id_and_does_not_block_other_requests() {
    let release = Arc::new(tokio::sync::Notify::new());
    let server_release = Arc::clone(&release);
    let server = FakeServer::start(move |request, mut stream| {
        let release = Arc::clone(&server_release);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/client-update") => {
                    release.notified().await;
                    send_json_response(
                        &mut stream,
                        "200 OK",
                        r#"{"ok":true,"message":"Updated Claude Code."}"#,
                    )
                    .await;
                }
                ("GET", "/pipeline") => {
                    send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let port = server.port();
    let handle = start_test_client(port);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::ClientUpdate("claude")));
    handle.send(ClientCommand::Request(Request::Pipeline));
    let pipeline = wait_for_event(&handle, EVENT_TIMEOUT, |event| {
        matches!(
            event,
            ClientEvent::Response {
                request: Request::Pipeline,
                ..
            }
        )
    });
    assert_eq!(
        pipeline,
        ClientEvent::Response {
            request: Request::Pipeline,
            result: Ok(serde_json::json!({ "runs": [] })),
        }
    );

    let requests = wait_for_requests(&server, 4, EVENT_TIMEOUT);
    let update = requests
        .iter()
        .find(|request| request.path == "/client-update")
        .expect("client update request");
    assert_eq!(update.method, "POST");
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&update.body).expect("update JSON"),
        serde_json::json!({ "id": "claude" })
    );
    assert_eq!(
        update.header("origin"),
        Some(format!("http://127.0.0.1:{port}").as_str())
    );
    assert_eq!(
        update.header("cookie"),
        Some(format!("ah_view={TEST_COOKIE}").as_str())
    );
    assert_eq!(update.header("content-type"), Some("application/json"));

    release.notify_one();
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::ClientUpdate("claude"),
            result: Ok(serde_json::json!({ "ok": true, "message": "Updated Claude Code." })),
        }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn oversized_page_answer_is_refused_and_the_client_keeps_running() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("GET", "/changelog") => {
                let body = format!(r#"{{"version":"1","markdown":"{}"}}"#, "x".repeat(200));
                send_uncounted_json(&mut stream, "200 OK", body.as_bytes()).await;
            }
            ("GET", "/pipeline") => {
                let empty = r#"{"runs":[],"pad":""}"#;
                let exact = format!(r#"{{"runs":[],"pad":"{}"}}"#, "x".repeat(64 - empty.len()));
                assert_eq!(exact.len(), 64);
                send_json_response(&mut stream, "200 OK", &exact).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut config = test_config();
    config.max_response_bytes = 64;
    let handle = start_test_client_with_config(server.port(), config);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::Changelog));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Changelog,
            result: Err(REQUEST_TOO_LARGE_MESSAGE.to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Pipeline));
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Pipeline);
            let Ok(value) = result else {
                panic!("expected the exact-size answer to be accepted");
            };
            assert_eq!(value.get("runs"), Some(&serde_json::json!([])));
        }
        other => panic!("expected a Pipeline response, got {other:?}"),
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn slow_page_request_times_out_without_ending_the_session() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("GET", "/pipeline") => {
                tokio::time::sleep(Duration::from_secs(1)).await;
                send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
            }
            ("POST", "/update") => {
                tokio::time::sleep(Duration::from_secs(1)).await;
                send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                    .await;
            }
            ("GET", "/models") => {
                // Headers arrive, but the body does not finish before the request timeout.
                let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"";
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.flush().await;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            ("GET", "/changelog") => {
                send_json_response(&mut stream, "200 OK", r#"{"version":"1"}"#).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut config = test_config();
    config.request_timeout = Duration::from_millis(300);
    config.action_timeout = Duration::from_millis(300);
    config.update_timeout = Duration::from_millis(300);
    let handle = start_test_client_with_config(server.port(), config);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::Pipeline));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Pipeline,
            result: Err(REQUEST_TIMEOUT_MESSAGE.to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Models(false)));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Models(false),
            result: Err(REQUEST_TIMEOUT_MESSAGE.to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Update));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Update,
            result: Err(REQUEST_TIMEOUT_MESSAGE.to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Changelog));
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Changelog);
            assert_eq!(result, Ok(serde_json::json!({ "version": "1" })));
        }
        other => panic!("expected a Changelog response, got {other:?}"),
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn slow_long_requests_outlive_the_short_page_timeout() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("GET", "/models") => {
                tokio::time::sleep(Duration::from_millis(250)).await;
                send_json_response(
                    &mut stream,
                    "200 OK",
                    r#"{"workers":[],"auditors":[],"agents":[],"generatedAt":1}"#,
                )
                .await;
            }
            ("GET", "/update?refresh=1") => {
                tokio::time::sleep(Duration::from_millis(250)).await;
                send_json_response(
                    &mut stream,
                    "200 OK",
                    r#"{"available":false,"message":"Up to date"}"#,
                )
                .await;
            }
            ("POST", "/restart") => {
                tokio::time::sleep(Duration::from_millis(250)).await;
                send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                    .await;
            }
            ("POST", "/update") => {
                tokio::time::sleep(Duration::from_millis(250)).await;
                send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                    .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut config = test_config();
    config.request_timeout = Duration::from_millis(100);
    config.action_timeout = Duration::from_secs(3);
    config.update_timeout = Duration::from_secs(3);
    let handle = start_test_client_with_config(server.port(), config);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    let cases = [
        (
            Request::Models(false),
            serde_json::json!({
                "workers": [],
                "auditors": [],
                "agents": [],
                "generatedAt": 1
            }),
        ),
        (
            Request::CheckUpdate,
            serde_json::json!({ "available": false, "message": "Up to date" }),
        ),
        (
            Request::Restart,
            serde_json::json!({ "ok": true, "restarting": false }),
        ),
        (
            Request::Update,
            serde_json::json!({ "ok": true, "restarting": false }),
        ),
    ];
    for (request, expected) in cases {
        handle.send(ClientCommand::Request(request.clone()));
        assert_eq!(
            wait_event(&handle, EVENT_TIMEOUT),
            ClientEvent::Response {
                request,
                result: Ok(expected),
            }
        );
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn long_request_failures_report_server_messages_after_the_short_timeout() {
    let update_calls = Arc::new(AtomicUsize::new(0));
    let restart_calls = Arc::new(AtomicUsize::new(0));
    let server_updates = Arc::clone(&update_calls);
    let server_restarts = Arc::clone(&restart_calls);
    let server = FakeServer::start(move |request, mut stream| {
        let server_updates = Arc::clone(&server_updates);
        let server_restarts = Arc::clone(&server_restarts);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/update") => {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    match server_updates.fetch_add(1, Ordering::SeqCst) {
                        0 => {
                            send_json_response(
                                &mut stream,
                                "500 Internal Server Error",
                                r#"{"ok":false,"error":"Download failed."}"#,
                            )
                            .await;
                        }
                        1 => {
                            send_json_response(
                                &mut stream,
                                "200 OK",
                                r#"{"ok":false,"message":"Update refused."}"#,
                            )
                            .await;
                        }
                        _ => {
                            send_json_response(
                                &mut stream,
                                "200 OK",
                                r#"{"ok":true,"restarting":false}"#,
                            )
                            .await;
                        }
                    }
                }
                ("POST", "/restart") => {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if server_restarts.fetch_add(1, Ordering::SeqCst) == 0 {
                        send_json_response(
                            &mut stream,
                            "500 Internal Server Error",
                            r#"{"ok":false,"error":"Could not restart Harness Hub."}"#,
                        )
                        .await;
                    } else {
                        send_json_response(
                            &mut stream,
                            "200 OK",
                            r#"{"ok":true,"restarting":false}"#,
                        )
                        .await;
                    }
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let mut config = test_config();
    config.request_timeout = Duration::from_millis(100);
    config.action_timeout = Duration::from_secs(3);
    config.update_timeout = Duration::from_secs(3);
    let handle = start_test_client_with_config(server.port(), config);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::Update));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Update,
            result: Err("Download failed.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Update));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Update,
            result: Err("Update refused.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Restart));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Restart,
            result: Err("Could not restart Harness Hub.".to_string()),
        }
    );
    handle.send(ClientCommand::Request(Request::Update));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Update,
            result: Ok(serde_json::json!({ "ok": true, "restarting": false })),
        }
    );
    handle.send(ClientCommand::Request(Request::Restart));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Restart,
            result: Ok(serde_json::json!({ "ok": true, "restarting": false })),
        }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn page_request_does_not_block_the_stream() {
    let pipeline_started = Arc::new(AtomicBool::new(false));
    let release_pipeline = Arc::new(AtomicBool::new(false));
    let server_started = Arc::clone(&pipeline_started);
    let server_release = Arc::clone(&release_pipeline);
    let server = FakeServer::start(move |request, mut stream| {
        let pipeline_started = Arc::clone(&server_started);
        let release_pipeline = Arc::clone(&server_release);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    while !pipeline_started.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    let _ = stream.write_all(b"{\"type\":\"ping\"}\n").await;
                    let _ = stream.flush().await;
                    hold_stream().await;
                }
                ("GET", "/pipeline") => {
                    pipeline_started.store(true, Ordering::SeqCst);
                    while !release_pipeline.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::Pipeline));
    // The ping is written only after /pipeline reached the server, and the answer waits for us.
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Message(Box::new(StreamMessage::Ping))
    );
    release_pipeline.store(true, Ordering::SeqCst);
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Pipeline);
            assert_eq!(result, Ok(serde_json::json!({ "runs": [] })));
        }
        other => panic!("expected a Pipeline response, got {other:?}"),
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn page_request_does_not_starve_settings_saves() {
    let models_started = Arc::new(AtomicBool::new(false));
    let release_models = Arc::new(AtomicBool::new(false));
    let server_started = Arc::clone(&models_started);
    let server_release = Arc::clone(&release_models);
    let server = FakeServer::start(move |request, mut stream| {
        let models_started = Arc::clone(&server_started);
        let release_models = Arc::clone(&server_release);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("GET", "/models") => {
                    models_started.store(true, Ordering::SeqCst);
                    while !release_models.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    send_json_response(
                        &mut stream,
                        "200 OK",
                        r#"{"workers":[],"auditors":[],"agents":[],"generatedAt":1}"#,
                    )
                    .await;
                }
                ("POST", "/settings") => {
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::Request(Request::Models(false)));
    wait_until(EVENT_TIMEOUT, || models_started.load(Ordering::SeqCst));
    handle.send(ClientCommand::SaveSettings {
        id: 7,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingSaved {
            id: 7,
            rev: None,
            settings: None,
        }
    );
    release_models.store(true, Ordering::SeqCst);
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Models(false));
            assert_eq!(
                result,
                Ok(serde_json::json!({
                    "workers": [],
                    "auditors": [],
                    "agents": [],
                    "generatedAt": 1
                }))
            );
        }
        other => panic!("expected a Models response, got {other:?}"),
    }
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn request_410_closes_the_client_without_a_response() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                hold_stream().await;
            }
            ("POST", "/restart") => {
                send_response(
                    &mut stream,
                    "410 Gone",
                    &[("Content-Type", "application/json")],
                    b"{\"exiting\":true}",
                )
                .await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::Request(Request::Restart));
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Close);
    expect_client_end(&handle, EVENT_TIMEOUT);
}

#[test]
fn restart_waits_for_earlier_saves_and_bounds_while_gets_stay_concurrent() {
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    let save_started = Arc::new(AtomicBool::new(false));
    let release_save = Arc::new(AtomicBool::new(false));
    let server_order = Arc::clone(&order);
    let server_save_started = Arc::clone(&save_started);
    let server_release_save = Arc::clone(&release_save);
    let server = FakeServer::start(move |request, mut stream| {
        let order = Arc::clone(&server_order);
        let save_started = Arc::clone(&server_save_started);
        let release_save = Arc::clone(&server_release_save);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/settings".to_string());
                    }
                    save_started.store(true, Ordering::SeqCst);
                    while !release_save.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
                }
                ("POST", "/window") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/window".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
                }
                ("POST", "/restart") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/restart".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                        .await;
                }
                ("GET", "/pipeline") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/pipeline".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    wait_until(EVENT_TIMEOUT, || save_started.load(Ordering::SeqCst));
    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 0.0,
        y: 0.0,
        w: 800.0,
        h: 600.0,
    }));
    handle.send(ClientCommand::Request(Request::Restart));
    handle.send(ClientCommand::Request(Request::Pipeline));
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Pipeline);
            assert_eq!(result, Ok(serde_json::json!({ "runs": [] })));
        }
        other => panic!("expected a Pipeline response, got {other:?}"),
    }
    let before_release = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(
        before_release,
        vec!["/settings".to_string(), "/pipeline".to_string()]
    );

    release_save.store(true, Ordering::SeqCst);
    assert_eq!(
        wait_for_event(&handle, EVENT_TIMEOUT, |event| matches!(
            event,
            ClientEvent::Response {
                request: Request::Restart,
                ..
            }
        )),
        ClientEvent::Response {
            request: Request::Restart,
            result: Ok(serde_json::json!({ "ok": true, "restarting": false })),
        }
    );
    wait_for_requests(&server, 6, EVENT_TIMEOUT);
    let after_release = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(
        after_release,
        vec![
            "/settings".to_string(),
            "/pipeline".to_string(),
            "/window".to_string(),
            "/restart".to_string()
        ]
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn update_waits_for_bounds_then_keeps_later_saves_flowing_while_it_runs() {
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    let bounds_started = Arc::new(AtomicBool::new(false));
    let release_bounds = Arc::new(AtomicBool::new(false));
    let update_started = Arc::new(AtomicBool::new(false));
    let release_update = Arc::new(AtomicBool::new(false));
    let server_order = Arc::clone(&order);
    let server_bounds_started = Arc::clone(&bounds_started);
    let server_release_bounds = Arc::clone(&release_bounds);
    let server_update_started = Arc::clone(&update_started);
    let server_release_update = Arc::clone(&release_update);
    let server = FakeServer::start(move |request, mut stream| {
        let order = Arc::clone(&server_order);
        let bounds_started = Arc::clone(&server_bounds_started);
        let release_bounds = Arc::clone(&server_release_bounds);
        let update_started = Arc::clone(&server_update_started);
        let release_update = Arc::clone(&server_release_update);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/window") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/window".to_string());
                    }
                    bounds_started.store(true, Ordering::SeqCst);
                    while !release_bounds.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
                }
                ("GET", "/pipeline") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/pipeline".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
                }
                ("POST", "/update") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/update".to_string());
                    }
                    update_started.store(true, Ordering::SeqCst);
                    while !release_update.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                        .await;
                }
                ("POST", "/settings") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/settings".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 10.0,
        y: 20.0,
        w: 900.0,
        h: 700.0,
    }));
    wait_until(EVENT_TIMEOUT, || bounds_started.load(Ordering::SeqCst));
    handle.send(ClientCommand::Request(Request::Update));
    handle.send(ClientCommand::Request(Request::Pipeline));
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, result } => {
            assert_eq!(request, Request::Pipeline);
            assert_eq!(result, Ok(serde_json::json!({ "runs": [] })));
        }
        other => panic!("expected a Pipeline response, got {other:?}"),
    }
    let before_bounds = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(
        before_bounds,
        vec!["/window".to_string(), "/pipeline".to_string()]
    );

    release_bounds.store(true, Ordering::SeqCst);
    wait_until(EVENT_TIMEOUT, || update_started.load(Ordering::SeqCst));
    handle.send(ClientCommand::SaveSettings {
        id: 9,
        patch: serde_json::json!({ "theme": "light" }),
    });
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingSaved {
            id: 9,
            rev: None,
            settings: None,
        }
    );
    let during_update = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(
        during_update,
        vec![
            "/window".to_string(),
            "/pipeline".to_string(),
            "/update".to_string(),
            "/settings".to_string()
        ]
    );

    release_update.store(true, Ordering::SeqCst);
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Update,
            result: Ok(serde_json::json!({ "ok": true, "restarting": false })),
        }
    );
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn shutdown_drops_a_restart_waiting_for_earlier_writes() {
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    let save_started = Arc::new(AtomicBool::new(false));
    let server_order = Arc::clone(&order);
    let server_save_started = Arc::clone(&save_started);
    let server = FakeServer::start(move |request, mut stream| {
        let order = Arc::clone(&server_order);
        let save_started = Arc::clone(&server_save_started);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/settings".to_string());
                    }
                    save_started.store(true, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                ("GET", "/pipeline") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/pipeline".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
                }
                ("POST", "/restart") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/restart".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                        .await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let mut handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::SaveSettings {
        id: 1,
        patch: serde_json::json!({ "theme": "dark" }),
    });
    wait_until(EVENT_TIMEOUT, || save_started.load(Ordering::SeqCst));
    handle.send(ClientCommand::Request(Request::Restart));
    handle.send(ClientCommand::Request(Request::Pipeline));
    match wait_event(&handle, EVENT_TIMEOUT) {
        ClientEvent::Response { request, .. } => assert_eq!(request, Request::Pipeline),
        other => panic!("expected a Pipeline response, got {other:?}"),
    }
    let before_finish = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(
        before_finish,
        vec!["/settings".to_string(), "/pipeline".to_string()]
    );

    let started = Instant::now();
    handle.finish(Duration::from_millis(250));
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "finish waited too long: {:?}",
        started.elapsed()
    );
    expect_client_end(&handle, EVENT_TIMEOUT);
    let after_finish = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(
        after_finish,
        vec!["/settings".to_string(), "/pipeline".to_string()]
    );
}

#[test]
fn restart_continues_after_an_earlier_save_fails() {
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    let server_order = Arc::clone(&order);
    let server = FakeServer::start(move |request, mut stream| {
        let order = Arc::clone(&server_order);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("POST", "/settings") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/settings".to_string());
                    }
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    send_json_response(
                        &mut stream,
                        "400 Bad Request",
                        r#"{"error":"Bad setting"}"#,
                    )
                    .await;
                }
                ("POST", "/restart") => {
                    if let Ok(mut list) = order.lock() {
                        list.push("/restart".to_string());
                    }
                    send_json_response(&mut stream, "200 OK", r#"{"ok":true,"restarting":false}"#)
                        .await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    handle.send(ClientCommand::SaveSettings {
        id: 3,
        patch: serde_json::json!({ "theme": "neon" }),
    });
    handle.send(ClientCommand::Request(Request::Restart));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingFailed {
            id: 3,
            message: "Bad setting".to_string(),
        }
    );
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Restart,
            result: Ok(serde_json::json!({ "ok": true, "restarting": false })),
        }
    );
    let seen = order.lock().map(|list| list.clone()).unwrap_or_default();
    assert_eq!(seen, vec!["/settings".to_string(), "/restart".to_string()]);
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

#[test]
fn page_requests_are_bounded_in_flight_and_in_queue() {
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let seen = Arc::new(AtomicUsize::new(0));
    let release = Arc::new(AtomicBool::new(false));
    let server_active = Arc::clone(&active);
    let server_max_active = Arc::clone(&max_active);
    let server_seen = Arc::clone(&seen);
    let server_release = Arc::clone(&release);
    let server = FakeServer::start(move |request, mut stream| {
        let active = Arc::clone(&server_active);
        let max_active = Arc::clone(&server_max_active);
        let seen = Arc::clone(&server_seen);
        let release = Arc::clone(&server_release);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    hold_stream().await;
                }
                ("GET", "/pipeline") => {
                    seen.fetch_add(1, Ordering::SeqCst);
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(now, Ordering::SeqCst);
                    while !release.load(Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                    send_json_response(&mut stream, "200 OK", r#"{"runs":[]}"#).await;
                }
                _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
            }
        }
    });
    let mut config = test_config();
    config.request_timeout = Duration::from_secs(10);
    let handle = start_test_client_with_config(server.port(), config);
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);

    for _ in 0..MAX_IN_FLIGHT_REQUESTS {
        handle.send(ClientCommand::Request(Request::Pipeline));
    }
    wait_until(EVENT_TIMEOUT, || {
        active.load(Ordering::SeqCst) == MAX_IN_FLIGHT_REQUESTS
    });
    for _ in 0..REQUEST_QUEUE_LIMIT {
        handle.send(ClientCommand::Request(Request::Pipeline));
    }
    handle.send(ClientCommand::Request(Request::Pipeline));
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::Response {
            request: Request::Pipeline,
            result: Err(REQUEST_BUSY_MESSAGE.to_string()),
        }
    );

    release.store(true, Ordering::SeqCst);
    let total = MAX_IN_FLIGHT_REQUESTS + REQUEST_QUEUE_LIMIT;
    let mut ok_count = 0;
    while ok_count < total {
        match wait_event(&handle, EVENT_TIMEOUT) {
            ClientEvent::Response {
                request: Request::Pipeline,
                result: Ok(value),
            } => {
                assert_eq!(value, serde_json::json!({ "runs": [] }));
                ok_count += 1;
            }
            other => panic!("unexpected event while draining page requests: {other:?}"),
        }
    }
    assert_eq!(seen.load(Ordering::SeqCst), total);
    assert_eq!(max_active.load(Ordering::SeqCst), MAX_IN_FLIGHT_REQUESTS);
    handle.send(ClientCommand::Shutdown {
        limit: Duration::from_secs(1),
    });
}

/// Keeps a fake stream open until the server drops, which drops its runtime and the tasks with it.
async fn hold_stream() {
    std::future::pending::<()>().await;
}

struct FakeServer {
    port: u16,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl FakeServer {
    fn start<F, Fut>(handler: F) -> Self
    where
        F: Fn(RecordedRequest, TcpStream) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<u16>();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let handler = Arc::new(handler);
        let thread_requests = Arc::clone(&requests);
        let thread = std::thread::Builder::new()
            .name("fake-hub".to_string())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("fake server runtime");
                runtime.block_on(async move {
                    let listener = TcpListener::bind("127.0.0.1:0")
                        .await
                        .expect("fake server bind");
                    let port = listener
                        .local_addr()
                        .expect("fake server local address")
                        .port();
                    let _ = ready_tx.send(port);
                    let mut stop_rx = stop_rx;
                    loop {
                        tokio::select! {
                            _ = &mut stop_rx => break,
                            accepted = listener.accept() => {
                                let Ok((mut stream, _)) = accepted else { break; };
                                let requests = Arc::clone(&thread_requests);
                                let handler = Arc::clone(&handler);
                                drop(tokio::spawn(async move {
                                    let Some(request) = read_request(&mut stream).await else {
                                        return;
                                    };
                                    if let Ok(mut list) = requests.lock() {
                                        list.push(request.clone());
                                    }
                                    let future = handler.as_ref()(request, stream);
                                    future.await;
                                }));
                            }
                        }
                    }
                });
            })
            .expect("spawn fake server thread");
        let port = ready_rx.recv().expect("fake server port");
        Self {
            port,
            requests,
            stop: Some(stop_tx),
            thread: Some(thread),
        }
    }

    fn port(&self) -> u16 {
        self.port
    }

    fn requests(&self) -> Vec<RecordedRequest> {
        self.requests
            .lock()
            .map(|list| list.clone())
            .unwrap_or_default()
    }
}

impl Drop for FakeServer {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl RecordedRequest {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("JSON request body")
    }

    fn header(&self, name: &str) -> Option<&str> {
        let wanted = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(key, _)| key == &wanted)
            .map(|(_, value)| value.as_str())
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<RecordedRequest> {
    let mut buffer = Vec::new();
    let mut temp = [0u8; 4096];
    let head_end = loop {
        if let Some(at) = find_bytes(&buffer, b"\r\n\r\n") {
            break at;
        }
        let read = stream.read(&mut temp).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&temp[..read]);
        if buffer.len() > 1024 * 1024 {
            return None;
        }
    };
    let head = std::str::from_utf8(buffer.get(..head_end)?).ok()?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split(' ');
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
        }
    }
    let content_length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buffer.get(head_end + 4..).unwrap_or(&[]).to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut temp).await.ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&temp[..read]);
    }
    body.truncate(content_length);
    Some(RecordedRequest {
        method,
        path,
        headers,
        body,
    })
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

async fn send_response(
    stream: &mut TcpStream,
    status: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) {
    let mut head = format!("HTTP/1.1 {status}\r\n");
    for &(name, value) in headers {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    let _ = stream.write_all(head.as_bytes()).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
}

async fn start_stream(stream: &mut TcpStream) {
    let _ = stream
        .write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson; charset=utf-8\r\nConnection: close\r\n\r\n",
        )
        .await;
    let _ = stream.flush().await;
}

async fn answer_open(stream: &mut TcpStream) {
    let cookie = format!("ah_view={TEST_COOKIE}; HttpOnly; SameSite=Strict; Path=/");
    send_response(
        stream,
        "200 OK",
        &[
            ("Set-Cookie", cookie.as_str()),
            ("Content-Type", "text/html; charset=utf-8"),
            ("X-Hub-Window", "7"),
        ],
        b"<html></html>",
    )
    .await;
}

async fn send_json_response(stream: &mut TcpStream, status: &str, body: &str) {
    send_response(
        stream,
        status,
        &[("Content-Type", "application/json; charset=utf-8")],
        body.as_bytes(),
    )
    .await;
}

/// Sends a body without a Content-Length header, so the client must count chunks itself.
async fn send_uncounted_json(stream: &mut TcpStream, status: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + timeout;
    while !condition() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for the test condition"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}
