// Without this, Windows opens a console next to the window.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::process::ExitCode;

fn main() -> ExitCode {
    match harness_hub_ui::shell::run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("harness-hub-ui: {message}");
            ExitCode::FAILURE
        }
    }
}
