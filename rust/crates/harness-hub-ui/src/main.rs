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
    if is_version_only(&args) {
        print_version();
        return ExitCode::SUCCESS;
    }
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::new());
    match harness_hub_ui::manager::choose_mode(&args, &exe) {
        harness_hub_ui::manager::Mode::VersionOnly => {
            print_version();
            ExitCode::SUCCESS
        }
        harness_hub_ui::manager::Mode::Manager(file) => match harness_hub_ui::manager::run(file) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                eprintln!("harness-hub-ui: {message}");
                ExitCode::from(CANNOT_START)
            }
        },
        harness_hub_ui::manager::Mode::HarnessHub => match harness_hub_ui::shell::run() {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                eprintln!("harness-hub-ui: {message}");
                ExitCode::from(CANNOT_START)
            }
        },
    }
}

fn print_version() {
    let _ = writeln!(
        std::io::stdout(),
        "harness-hub-ui {}",
        env!("CARGO_PKG_VERSION")
    );
}

fn is_version_only(args: &[OsString]) -> bool {
    args.len() == 1 && args[0].as_os_str() == "--version"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_flag_is_only_the_single_version_argument() {
        assert!(is_version_only(&[OsString::from("--version")]));
        assert!(!is_version_only(&[]));
        assert!(!is_version_only(&[
            OsString::from("--version"),
            OsString::from("--other")
        ]));
        assert!(!is_version_only(&[OsString::from("--help")]));
        assert!(!is_version_only(&[OsString::from("version")]));
    }
}
