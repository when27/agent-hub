//! The manager settings file, the Node child process and its JSON lines.

use serde_json::Value;
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, Instant};

pub(crate) const MAX_SETTINGS_BYTES: usize = 8 * 1024;
pub(crate) const MAX_LINE_BYTES: usize = 8 * 1024;
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(45);
const LAUNCH_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Settings {
    pub(crate) node: PathBuf,
    pub(crate) root: PathBuf,
}

impl Settings {
    pub(crate) fn load(path: &Path) -> Result<Self, String> {
        let bad_file = || "Could not read the manager settings file.".to_string();
        let file = File::open(path).map_err(|_| bad_file())?;
        let mut bytes = Vec::new();
        file.take((MAX_SETTINGS_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| bad_file())?;
        if bytes.len() > MAX_SETTINGS_BYTES {
            return Err("The manager settings file is too large.".to_string());
        }
        let text = String::from_utf8(bytes)
            .map_err(|_| "The manager settings file is not valid text.".to_string())?;
        Self::parse(&text)
    }

    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        if text.len() > MAX_SETTINGS_BYTES {
            return Err("The manager settings file is too large.".to_string());
        }
        let value: Value = serde_json::from_str(text)
            .map_err(|_| "The manager settings file is not valid JSON.".to_string())?;
        let object = value
            .as_object()
            .ok_or_else(|| "The manager settings file must be a JSON object.".to_string())?;
        if object.get("v").and_then(Value::as_u64) != Some(1) {
            return Err("The manager settings file needs version 1.".to_string());
        }
        let field = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        };
        let (Some(node), Some(root)) = (field("node"), field("root")) else {
            return Err(
                "The manager settings file needs a Node path and a hub folder.".to_string(),
            );
        };
        let (node, root) = (PathBuf::from(node), PathBuf::from(root));
        if !node.is_absolute() || !root.is_absolute() {
            return Err("The manager settings paths must be absolute.".to_string());
        }
        if !node.exists() || !root.exists() {
            return Err("The Node program or hub folder does not exist.".to_string());
        }
        Ok(Self { node, root })
    }
}

/// The `ready` line's origin and one-time key. The key never reaches `Debug` output.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Ready {
    pub(crate) origin: String,
    pub(crate) key: String,
}

impl fmt::Debug for Ready {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ready")
            .field("origin", &self.origin)
            .field("key", &"[hidden]")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LineEvent {
    Ready(Ready),
    Running,
    Raise,
    Error(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProcessEvent {
    Line(LineEvent),
    Ended,
}

pub(crate) fn valid_origin(origin: &str) -> bool {
    let Some(text) = origin.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    !text.is_empty()
        && text.bytes().all(|b| b.is_ascii_digit())
        && matches!(text.parse::<u16>(), Ok(port) if port >= 1 && port.to_string() == text)
}

pub(crate) fn is_lower_hex(input: &str, length: usize) -> bool {
    input.len() == length
        && input
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_cleanup_plan_id(input: &str) -> bool {
    is_lower_hex(input, 64)
}

pub(crate) fn parse_line(line: &str) -> Option<LineEvent> {
    if line.len() > MAX_LINE_BYTES {
        return None;
    }
    let value: Value = serde_json::from_str(line).ok()?;
    let object = value.as_object()?;
    match object.get("type")?.as_str()? {
        "ready" => {
            let origin = object.get("origin")?.as_str()?;
            let key = object.get("key")?.as_str()?;
            (valid_origin(origin) && is_lower_hex(key, 64)).then(|| {
                LineEvent::Ready(Ready {
                    origin: origin.to_string(),
                    key: key.to_string(),
                })
            })
        }
        "running" => Some(LineEvent::Running),
        "raise" => Some(LineEvent::Raise),
        "error" => {
            let message: String = object
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .take(300)
                .collect();
            let message = message.trim();
            let text = if message.is_empty() {
                "The manager could not start."
            } else {
                message
            };
            Some(LineEvent::Error(text.to_string()))
        }
        _ => None,
    }
}

/// A running Node child. Dropping it closes stdin, which ends the service; it is never killed.
pub(crate) struct ProcessHandle {
    pub(crate) events: Receiver<ProcessEvent>,
    _stdin: ChildStdin,
}

/// The shared Node command setup: the hub folder as working directory, no stderr output, and on
/// Windows no console window.
pub(crate) fn node_command(settings: &Settings) -> Command {
    let mut command = Command::new(&settings.node);
    command.current_dir(&settings.root).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

pub(crate) fn spawn(
    settings: &Settings,
    wake: Arc<dyn Fn() + Send + Sync>,
) -> Result<ProcessHandle, String> {
    let mut command = node_command(settings);
    command
        .arg(settings.root.join("bin").join("updater.js"))
        .args(["gui", "--app"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let failed = || "Could not start the manager service.".to_string();
    let mut child = command.spawn().map_err(|_| failed())?;
    let stdin = child.stdin.take().ok_or_else(failed)?;
    let stdout = child.stdout.take().ok_or_else(failed)?;
    let (sender, events) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("agent-hub-manager-process".to_string())
        .spawn(move || {
            read_lines(stdout, sender, wake);
            // macOS and Linux keep an ended process in their list until somebody asks how it ended.
            let _ = child.wait();
        })
        .map_err(|_| failed())?;
    Ok(ProcessHandle {
        events,
        _stdin: stdin,
    })
}

/// Ask the hub to open or raise its Harness Hub window. True only when the helper exited cleanly
/// within the deadline; a slow child is left running.
pub(crate) fn launch_window(settings: &Settings) -> bool {
    let mut command = node_command(settings);
    command
        .arg(settings.root.join("bin").join("harness-hub.js"))
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    let Ok(mut child) = command.spawn() else {
        return false;
    };
    let deadline = Instant::now() + LAUNCH_TIMEOUT;
    let result = wait_until(deadline, LAUNCH_POLL_INTERVAL, || match child.try_wait() {
        Ok(Some(status)) => Some(status.success()),
        Ok(None) => None,
        Err(_) => Some(false),
    });
    if result.is_none() {
        // It goes on, and somebody has to ask how it ended here too.
        let _ = std::thread::Builder::new().spawn(move || child.wait());
    }
    result.unwrap_or(false)
}

pub(crate) fn wait_until<T>(
    deadline: Instant,
    poll_interval: Duration,
    mut poll: impl FnMut() -> Option<T>,
) -> Option<T> {
    loop {
        if let Some(value) = poll() {
            return Some(value);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        std::thread::sleep(poll_interval.min(remaining));
    }
}

fn read_lines(
    mut stdout: std::process::ChildStdout,
    sender: Sender<ProcessEvent>,
    wake: Arc<dyn Fn() + Send + Sync>,
) {
    let mut buffer = [0u8; 4096];
    let mut line = Vec::new();
    let mut too_long = false;
    loop {
        let count = match stdout.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(count) => count,
        };
        for &byte in &buffer[..count] {
            if byte == b'\n' {
                if !too_long {
                    emit_line(&line, &sender, &wake);
                }
                line.clear();
                too_long = false;
            } else if !too_long {
                if line.len() < MAX_LINE_BYTES {
                    line.push(byte);
                } else {
                    line.clear();
                    too_long = true;
                }
            }
        }
    }
    if !too_long && !line.is_empty() {
        emit_line(&line, &sender, &wake);
    }
    let _ = sender.send(ProcessEvent::Ended);
    (wake)();
}

fn emit_line(line: &[u8], sender: &Sender<ProcessEvent>, wake: &Arc<dyn Fn() + Send + Sync>) {
    let Ok(text) = std::str::from_utf8(line) else {
        return;
    };
    if let Some(event) = parse_line(text.trim_end_matches('\r')) {
        let _ = sender.send(ProcessEvent::Line(event));
        (wake)();
    }
}
