use super::*;
use hub_protocol::StreamMessage;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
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
                tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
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
                    tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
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
                    tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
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
                tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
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
                tokio::time::sleep(Duration::from_secs(5)).await;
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
                tokio::time::sleep(Duration::from_secs(5)).await;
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
            handle.send(ClientCommand::ClearFinished);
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
                    tokio::time::sleep(Duration::from_secs(5)).await;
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
        ClientEvent::SettingSaved { id: 1 }
    );
    assert_eq!(
        wait_event(&handle, EVENT_TIMEOUT),
        ClientEvent::SettingSaved { id: 2 }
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
    handle.send(ClientCommand::Shutdown);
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
                    tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
}

#[test]
fn only_the_start_of_a_huge_error_answer_is_read() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
}

#[test]
fn unreachable_server_reports_could_not_reach_harness_hub() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
}

#[test]
fn clear_and_report_bounds_send_json_commands_in_order() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::ClearFinished);
    handle.send(ClientCommand::ReportBounds(WindowBounds {
        x: 1.0,
        y: 2.0,
        w: 800.0,
        h: 600.0,
    }));
    let requests = wait_for_requests(&server, 4, EVENT_TIMEOUT);
    let post_paths: Vec<&str> = requests
        .iter()
        .filter(|request| request.path != "/open" && request.path != "/stream")
        .map(|request| request.path.as_str())
        .collect();
    assert_eq!(post_paths, vec!["/clear", "/window"]);

    let clear = requests
        .iter()
        .find(|request| request.path == "/clear")
        .expect("clear request");
    assert_eq!(clear.body, b"{}".to_vec());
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
    for request in [clear, window] {
        assert_eq!(request.header("origin"), Some(origin.as_str()));
        assert_eq!(request.header("cookie"), Some(cookie.as_str()));
        assert_eq!(request.header("content-type"), Some("application/json"));
    }
    handle.send(ClientCommand::Shutdown);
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
                    tokio::time::sleep(Duration::from_secs(5)).await;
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
    handle.send(ClientCommand::Shutdown);
}

#[test]
fn shutdown_ends_the_client_without_an_event() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    handle.send(ClientCommand::Shutdown);
    expect_client_end(&handle, EVENT_TIMEOUT);
}

#[test]
fn closing_the_command_channel_ends_the_client() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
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

#[test]
fn finish_sends_queued_saves_in_order_and_returns_early() {
    let settings_count = Arc::new(AtomicUsize::new(0));
    let server_count = Arc::clone(&settings_count);
    let server = FakeServer::start(move |request, mut stream| {
        let settings_count = Arc::clone(&server_count);
        async move {
            match (request.method.as_str(), request.path.as_str()) {
                ("POST", "/open") => answer_open(&mut stream).await,
                ("GET", "/stream") => {
                    start_stream(&mut stream).await;
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                ("POST", "/settings") => {
                    if settings_count.fetch_add(1, Ordering::SeqCst) == 0 {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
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
    let mut handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
    for id in 1u64..=3 {
        handle.send(ClientCommand::SaveSettings {
            id,
            patch: serde_json::json!({ "id": id }),
        });
    }
    let started = Instant::now();
    handle.finish(Duration::from_secs(2));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(1),
        "finish waited too long: {elapsed:?}"
    );

    let requests = wait_for_requests(&server, 5, EVENT_TIMEOUT);
    let settings: Vec<&RecordedRequest> = requests
        .iter()
        .filter(|request| request.path == "/settings")
        .collect();
    assert_eq!(settings.len(), 3);
    for (index, request) in settings.iter().enumerate() {
        let body: serde_json::Value =
            serde_json::from_slice(&request.body).expect("settings JSON body");
        assert_eq!(body, serde_json::json!({ "id": index as u64 + 1 }));
    }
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
    let server = FakeServer::start(|_request, _stream| async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    // With nothing to save, the client ends at once; with a save, after its short limit.
    for (save, limit) in [(false, 400), (true, 1600)] {
        let mut handle = start_test_client(server.port());
        if save {
            handle.send(ClientCommand::SaveSettings {
                id: 1,
                patch: serde_json::json!({ "show": "all" }),
            });
        }
        let started = Instant::now();
        handle.finish(Duration::from_secs(5));
        assert!(
            started.elapsed() < Duration::from_millis(limit),
            "waited {:?} with save: {save}",
            started.elapsed()
        );
    }
}

#[test]
fn finish_returns_at_its_limit_when_the_server_never_answers() {
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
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
    let server = FakeServer::start(|request, mut stream| async move {
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/open") => answer_open(&mut stream).await,
            ("GET", "/stream") => {
                start_stream(&mut stream).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            _ => send_response(&mut stream, "404 Not Found", &[], b"").await,
        }
    });
    let mut handle = start_test_client(server.port());
    assert_eq!(wait_event(&handle, EVENT_TIMEOUT), ClientEvent::Connected);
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
                tokio::time::sleep(Duration::from_secs(5)).await;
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
        ],
        b"<html></html>",
    )
    .await;
}
