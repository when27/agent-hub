//! Which shell to start, and with which environment.

use std::ffi::OsString;
use std::path::PathBuf;

use portable_pty::CommandBuilder;

/// What the hub tells its own helpers. Its other variables are settings of the user.
const HUB_MARKS: [&str; 12] = [
    "AGENT_HUB_CALLER",
    "AGENT_HUB_DEPTH",
    "AGENT_HUB_EDIT_TOKEN",
    "AGENT_HUB_MANAGER_PROBE",
    "AGENT_HUB_MODE",
    "AGENT_HUB_PARENT_CALL",
    "AGENT_HUB_READ_ONLY",
    "AGENT_HUB_SCOPE",
    "AGENT_HUB_SHARED_SKILLS",
    "AGENT_HUB_SKILL_SERVER",
    "AGENT_HUB_SUB_HELPER",
    "AGENT_HUB_WORKSPACE_ROOT",
];

/// Sign-in, provider and folder settings among the names that the agents also use for marks. The agents
/// add marks with every version, so everything else that starts like one is taken for a mark.
const AGENT_SETTINGS: [&str; 14] = [
    "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
    "CLAUDE_CODE_CERT_STORE",
    "CLAUDE_CODE_GIT_BASH_PATH",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_VERTEX",
    "CODEX_API_KEY",
    "CODEX_CA_CERTIFICATE",
    "CODEX_HOME",
    "CODEX_SQLITE_HOME",
];

/// Marks that the window got from the chat that opened it. An agent started in the terminal is a new
/// session of its own and must not take itself for that chat's helper.
fn is_agent_mark(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    let is_agent_name = [
        "CLAUDECODE",
        "CLAUDE_AGENT_SDK_",
        "CLAUDE_CODE_",
        "CLAUDE_PID",
        "CLAUDE_EFFORT",
        "CODEX_",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix));
    HUB_MARKS.contains(&name.as_str())
        || (is_agent_name && !AGENT_SETTINGS.contains(&name.as_str()))
}

pub struct ShellCommand {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub folder: PathBuf,
}

impl ShellCommand {
    pub fn to_builder(&self) -> CommandBuilder {
        let mut command = CommandBuilder::new(&self.program);
        command.args(&self.args);
        command.cwd(&self.folder);
        let marks: Vec<String> = command
            .iter_full_env_as_str()
            .map(|(name, _)| name.to_owned())
            .filter(|name| is_agent_mark(name))
            .collect();
        for name in marks {
            command.env_remove(name);
        }
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        command
    }
}

pub fn home_folder() -> PathBuf {
    std::env::home_dir()
        .filter(|path| path.is_dir())
        .unwrap_or_else(std::env::temp_dir)
}

/// The name of the shell that a new terminal starts, for its tab label.
pub fn shell_name() -> String {
    let shell = default_shell(home_folder());
    PathBuf::from(&shell.program)
        .file_stem()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "shell".to_owned())
}

/// Always a full path, so a program with the same name in `folder` is never started instead.
pub fn default_shell(folder: PathBuf) -> ShellCommand {
    let (program, args) = if cfg!(windows) {
        let windows = std::env::var_os("SystemRoot").map(PathBuf::from);
        let program = windows
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        (program, vec!["-NoLogo".into()])
    } else {
        let shell = std::env::var_os("SHELL").map(PathBuf::from);
        let program = shell
            .filter(|path| path.is_absolute() && path.is_file())
            .unwrap_or_else(|| PathBuf::from("/bin/sh"));
        (program, Vec::new())
    };
    ShellCommand {
        program: program.into(),
        args,
        folder,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_of_the_calling_agent_are_removed_and_settings_stay() {
        for name in [
            "AGENT_HUB_DEPTH",
            "agent_hub_caller",
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_MESSAGING_TOKEN",
            "CLAUDE_AGENT_SDK_VERSION",
            "CODEX_THREAD_ID",
        ] {
            assert!(is_agent_mark(name), "{name}");
        }
        for name in [
            "PATH",
            "CODEX_HOME",
            "codex_home",
            "CLAUDE_CODE_GIT_BASH_PATH",
            "CLAUDE_CODE_USE_BEDROCK",
            "AGENT_HUB_CONFIG",
            "AGENT_HUB_STATE_DIR",
            "CLAUDE_CONFIG_DIR",
            "MY_AGENT_HUB_X",
        ] {
            assert!(!is_agent_mark(name), "{name}");
        }
    }

    #[test]
    fn the_shell_has_a_full_path_and_the_terminal_settings() {
        let shell = default_shell(std::env::temp_dir());
        let program = PathBuf::from(&shell.program);
        assert!(program.is_absolute() && program.is_file(), "{program:?}");
        let command = shell.to_builder();
        assert_eq!(command.get_env("TERM"), Some("xterm-256color".as_ref()));
        assert!(
            command
                .iter_full_env_as_str()
                .all(|(name, _)| !is_agent_mark(name))
        );
    }

    #[test]
    fn the_shell_name_comes_from_the_program() {
        let shell = default_shell(std::env::temp_dir());
        let expected = PathBuf::from(&shell.program)
            .file_stem()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(shell_name(), expected);
        assert!(!shell_name().contains('/') && !shell_name().contains('\\'));
    }
}
