// Without this, Windows opens a console next to the window.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

/// The exit code when the window could not be shown at all, for example without a usable graphics
/// device. The hub then opens the browser window; other exit codes mean the window was closed.
/// Keep it equal to NATIVE_UI_CANNOT_START in src/harness-hub/native-ui.js.
const CANNOT_START: u8 = 3;

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::new());
    let result = match harness_hub_ui::manager::choose_mode(&args, &exe) {
        harness_hub_ui::manager::Mode::VersionOnly => {
            let _ = writeln!(
                std::io::stdout(),
                "harness-hub-ui {}",
                env!("CARGO_PKG_VERSION")
            );
            return ExitCode::SUCCESS;
        }
        harness_hub_ui::manager::Mode::Manager(file) => harness_hub_ui::manager::run(file),
        harness_hub_ui::manager::Mode::Launcher(file) => harness_hub_ui::manager::launch(file),
        harness_hub_ui::manager::Mode::NewLook => harness_hub_ui::new_look::run(),
        harness_hub_ui::manager::Mode::NewHarnessHub => harness_hub_ui::shell::run(true),
        harness_hub_ui::manager::Mode::HarnessHub => harness_hub_ui::shell::run(false),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("harness-hub-ui: {message}");
            ExitCode::from(CANNOT_START)
        }
    }
}
