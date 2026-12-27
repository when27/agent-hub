//! The native Agent Hub update manager window, a second mode of this program.

mod client;
mod process;
mod state;
mod view;

#[cfg(test)]
pub(crate) mod tests;

use eframe::egui;
use process::{LineEvent, ProcessEvent, ProcessHandle, Ready};
use state::ManagerState;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Keep equal to `APP_NAME` in `src/updater/app.js`.
const APP_NAME: &str = "Harness Hub";
/// Keep equal to `MANAGER_NAME` in `src/updater/app.js`.
const MANAGER_NAME: &str = "Agent Hub Manager";
const WINDOW_TITLE: &str = MANAGER_NAME;
const APP_ID: &str = "agent-hub-manager";
const WINDOW_SIZE: (f32, f32) = (900.0, 680.0);
const MIN_SIZE: (f32, f32) = (560.0, 420.0);
const FIRST_LINE_TIMEOUT: Duration = Duration::from_secs(10);
const STOPPED_EARLY: &str = "The manager service stopped before it was ready.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    VersionOnly,
    Manager(PathBuf),
    Launcher(PathBuf),
    /// The trial of the new look with made-up data.
    NewLook,
    /// The window in the new look, next to today's until it replaces it.
    NewHarnessHub,
    HarnessHub,
}

/// Pick the program mode before anything reads stdin.
pub fn choose_mode(args: &[OsString], exe: &Path) -> Mode {
    // macOS Launch Services may add a process serial number when it starts an app bundle.
    let args: &[OsString] = match args {
        [only] if only.to_string_lossy().starts_with("-psn_") => &[],
        _ => args,
    };
    if args.len() == 1 && args[0].as_os_str() == "--version" {
        return Mode::VersionOnly;
    }
    if args.len() == 2 && args[0].as_os_str() == "--manager" {
        return Mode::Manager(PathBuf::from(args[1].clone()));
    }
    if args.len() == 1 && args[0].as_os_str() == "--window" {
        return Mode::HarnessHub;
    }
    if args == ["--window", "--new-look"] {
        return Mode::NewHarnessHub;
    }
    if args.len() == 1 && args[0].as_os_str() == "--new-look" {
        return Mode::NewLook;
    }
    if args.is_empty()
        && let Some(name) = exe.file_name().and_then(|name| name.to_str())
    {
        if has_name_prefix(name, MANAGER_NAME) {
            let base = match name
                .len()
                .checked_sub(4)
                .and_then(|at| name.split_at_checked(at))
            {
                Some((base, end)) if end.eq_ignore_ascii_case(".exe") => base,
                _ => name,
            };
            return Mode::Manager(exe.with_file_name(format!("{base}.json")));
        }
        if has_name_prefix(name, APP_NAME) {
            return Mode::Launcher(exe.with_file_name(format!("{MANAGER_NAME}.json")));
        }
    }
    Mode::HarnessHub
}

fn has_name_prefix(name: &str, prefix: &str) -> bool {
    name.get(..prefix.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
}

enum First {
    Running,
    Ready(Ready),
    Failed(String),
    Timeout,
}

fn wait_first(handle: &ProcessHandle, timeout: Duration) -> First {
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return First::Timeout;
        }
        match handle.events.recv_timeout(remaining) {
            Ok(ProcessEvent::Line(LineEvent::Raise)) => continue,
            Ok(ProcessEvent::Line(LineEvent::Running)) => return First::Running,
            Ok(ProcessEvent::Line(LineEvent::Ready(ready))) => return First::Ready(ready),
            Ok(ProcessEvent::Line(LineEvent::Error(message))) => return First::Failed(message),
            Ok(ProcessEvent::Ended) | Err(RecvTimeoutError::Disconnected) => {
                return First::Failed(STOPPED_EARLY.to_string());
            }
            Err(RecvTimeoutError::Timeout) => return First::Timeout,
        }
    }
}

struct Resources {
    state: ManagerState,
    process: Option<ProcessHandle>,
    client: Option<client::ClientHandle>,
    settings_file: PathBuf,
    wake: Arc<dyn Fn() + Send + Sync>,
}

impl Resources {
    fn spawn_process(&mut self) -> Result<(), String> {
        self.process = None;
        self.client = None;
        let settings = process::Settings::load(&self.settings_file)?;
        self.process = Some(process::spawn(&settings, Arc::clone(&self.wake))?);
        Ok(())
    }

    fn start_client(&mut self, ready: &Ready) -> bool {
        let Ok(handle) = client::start(ready, Arc::clone(&self.wake)) else {
            self.state
                .fail("Could not start the manager client.".to_string());
            return false;
        };
        self.client = Some(handle);
        self.state.on_ready();
        true
    }

    /// False when another manager window is already open and this one should exit silently.
    fn boot(&mut self) -> bool {
        if let Err(message) = self.spawn_process() {
            self.state.fail(message);
            return true;
        }
        let Some(handle) = self.process.as_ref() else {
            return true;
        };
        match wait_first(handle, FIRST_LINE_TIMEOUT) {
            First::Running => false,
            First::Ready(ready) => {
                if !self.start_client(&ready) {
                    self.process = None;
                }
                true
            }
            First::Failed(message) => {
                self.process = None;
                self.state.fail(message);
                true
            }
            First::Timeout => true,
        }
    }
}

/// Start the manager window. Another running manager returns without opening a window.
pub fn run(settings_file: PathBuf) -> Result<(), String> {
    let wake_ctx: Arc<OnceLock<egui::Context>> = Arc::new(OnceLock::new());
    let wake = crate::shell::deferred_wake(&wake_ctx);
    let mut resources = Resources {
        state: ManagerState::new(),
        process: None,
        client: None,
        settings_file,
        wake,
    };
    if !resources.boot() {
        return Ok(());
    }
    let resources = Arc::new(Mutex::new(Some(resources)));
    for &backends in crate::shell::backend_attempts(eframe::wgpu::Backends::from_env().is_some()) {
        let options = eframe::NativeOptions {
            viewport: crate::shell::window_builder(WINDOW_TITLE, APP_ID, WINDOW_SIZE, MIN_SIZE),
            wgpu_options: crate::shell::graphics_options(backends),
            persist_window: false,
            ..Default::default()
        };
        let slot = Arc::clone(&resources);
        let wake_ctx = Arc::clone(&wake_ctx);
        let launch = Box::new(move |cc: &eframe::CreationContext<'_>| {
            let resources = slot
                .lock()
                .ok()
                .and_then(|mut slot| slot.take())
                .ok_or("Could not start the window.")?;
            Ok(create_app(cc, resources, &wake_ctx))
        });
        if eframe::run_native(WINDOW_TITLE, options, launch).is_ok() {
            return Ok(());
        }
        if resources.lock().is_ok_and(|slot| slot.is_none()) {
            break;
        }
    }
    Err("Could not open the window.".to_string())
}

/// Ask the hub to open or raise its Harness Hub window. When that fails, open the manager window
/// instead, where the user can run diagnostics and repair.
pub fn launch(settings_file: PathBuf) -> Result<(), String> {
    if let Ok(settings) = process::Settings::load(&settings_file)
        && process::launch_window(&settings)
    {
        return Ok(());
    }
    run(settings_file)
}

fn create_app(
    cc: &eframe::CreationContext<'_>,
    resources: Resources,
    wake_ctx: &OnceLock<egui::Context>,
) -> Box<dyn eframe::App> {
    let ctx = cc.egui_ctx.clone();
    let _ = wake_ctx.set(ctx.clone());
    ctx.set_theme(egui::ThemePreference::System);
    ctx.request_repaint();
    crate::new_look::init(&ctx);
    crate::new_look::motion::follow_system(&ctx);
    Box::new(ManagerApp {
        resources,
        applied_theme: None,
    })
}

struct ManagerApp {
    resources: Resources,
    applied_theme: Option<egui::Theme>,
}

impl ManagerApp {
    fn apply_theme(&mut self, ctx: &egui::Context) {
        let theme = ctx.theme();
        if self.applied_theme != Some(theme) {
            self.applied_theme = Some(theme);
            crate::new_look::theme::apply_visuals(ctx, theme);
        }
    }

    fn pump(&mut self, ctx: &egui::Context, now_ms: f64) {
        while let Some(event) = self
            .resources
            .process
            .as_ref()
            .and_then(|p| p.events.try_recv().ok())
        {
            self.handle_process_event(ctx, event);
        }
        while let Some((id, result)) = self
            .resources
            .client
            .as_ref()
            .and_then(|c| c.events.try_recv().ok())
        {
            self.resources.state.on_reply(now_ms, id, result);
        }
        self.resources.state.tick(now_ms);
        self.send_requests();
    }

    /// Send what the last answers or clicks asked for.
    fn send_requests(&mut self) {
        let calls = self.resources.state.take_outbox();
        if let Some(client) = &self.resources.client {
            calls.into_iter().for_each(|call| client.send(call));
        }
        if self.resources.state.take_retry()
            && let Err(message) = self.resources.spawn_process()
        {
            self.resources.state.fail(message);
        }
    }

    fn handle_process_event(&mut self, ctx: &egui::Context, event: ProcessEvent) {
        match event {
            ProcessEvent::Line(LineEvent::Raise) => {
                ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
                ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
            }
            ProcessEvent::Line(LineEvent::Ready(ready)) => {
                if self.resources.client.is_none() {
                    self.resources.start_client(&ready);
                }
            }
            ProcessEvent::Line(LineEvent::Error(message)) => self.resources.state.fail(message),
            ProcessEvent::Line(LineEvent::Running) => {
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                (self.resources.process, self.resources.client) = (None, None);
            }
            ProcessEvent::Ended => {
                (self.resources.process, self.resources.client) = (None, None);
                self.resources.state.on_process_ended();
            }
        }
    }
}

impl eframe::App for ManagerApp {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let now_ms = ctx.input(|input| input.time) * 1000.0;
        self.pump(ctx, now_ms);
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        self.apply_theme(ui.ctx());
        let now_ms = ui.input(|input| input.time) * 1000.0;
        let look = crate::new_look::theme::Look::of(ui.ctx().theme());
        view::show(ui, &mut self.resources.state, look, now_ms);
        self.send_requests();
        if let Some(delay) = self.resources.state.repaint_after(now_ms) {
            ui.ctx().request_repaint_after(delay);
        }
    }
}
