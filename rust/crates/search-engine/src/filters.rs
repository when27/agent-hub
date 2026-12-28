#![forbid(unsafe_code)]

//! Filename and directory filters, ported 1:1 from `src/gemini-files.js`.

use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

const BLOCKED_DIRS: &[&str] = &[
    "node_modules",
    "vendor",
    "third_party",
    "third-party",
    "bower_components",
    "jspm_packages",
    "logs",
    "log",
    "run",
    "generated",
    "__generated__",
    "dist",
    "build",
    "out",
    "output",
    "coverage",
    "htmlcov",
    "__pycache__",
    "target",
    "obj",
    "tmp",
    "temp",
    "cache",
    "caches",
    "artifacts",
    "storybook-static",
    "playwright-report",
    "test-results",
    "venv",
    "virtualenv",
    "site-packages",
    "secrets",
    "secret",
    "credentials",
    "creds",
    "certs",
    "certificates",
    "private",
];

const ALLOWED_EXTENSIONS: &[&str] = &[
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro",
    ".html", ".htm", ".css", ".scss", ".sass", ".less", ".json", ".jsonc", ".yaml", ".yml",
    ".toml", ".xml", ".md", ".mdx", ".txt", ".rst", ".graphql", ".gql", ".prisma", ".sql", ".py",
    ".pyi", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".groovy", ".gradle", ".c", ".h",
    ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".cs", ".fs", ".rb", ".php", ".swift", ".m", ".mm",
    ".dart", ".ex", ".exs", ".erl", ".hs", ".lua", ".r", ".pl", ".pm", ".zig", ".nim", ".v",
    ".clj", ".cljs", ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".mk", ".cmake",
];

const ALLOWED_EXTENSIONLESS_FILES: &[&str] = &[
    "makefile",
    "dockerfile",
    "readme",
    "license",
    "licence",
    "copying",
    "notice",
    "changelog",
    "authors",
    "contributing",
    "codeowners",
    "gemfile",
    "rakefile",
    "procfile",
    "justfile",
];

const SECRET_EXACT_FILES: &[&str] = &[
    "auth.json",
    "token.json",
    "tokens.json",
    "local.settings.json",
    "kubeconfig",
    "netrc",
    "npmrc",
    "pypirc",
    "pgpass",
    "dockercfg",
    "my.cnf",
    "wp-config.php",
];

const BLOCKED_EXACT_FILES: &[&str] = &[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "composer.lock",
    "cargo.lock",
    "poetry.lock",
    "gemfile.lock",
    "pipfile.lock",
    "go.sum",
    "gemini-budget.json",
];

const SECRET_NAME_PATTERNS: &[&str] = &[
    r"(?i)(^|[._-])(dot)?env([._-]|$)",
    r"(?i)secret",
    r"(?i)credential",
    r"(?i)password|passwd|htpasswd",
    r"(?i)private[_-]?key|privkey",
    r"(?i)^id_(rsa|ed25519|ecdsa|dsa)(\.|$)",
    r"(?i)api[_-]?key",
    r"(?i)(access|auth|refresh|oauth)[_-]?token",
    r"(?i)service[_-]?account",
    r"(?i)keystore|truststore",
    r"(?i)master\.key$",
    r"^g?shadow-?$|\.(pem|key|pfx|p12|p8|jks|kdbx?|ppk|gpg|pgp|asc|ovpn|keytab)$",
];

const SENSITIVE_NAME_PATTERNS: &[&str] = &[
    r"(?i)shadow",
    r"(?i)\.min\.(js|css)$",
    r"(?i)\.bundle\.js$",
    r"(?i)\.map$",
];

const CODE_EXTENSIONS: &[&str] = &[
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro",
    ".css", ".scss", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".swift", ".dart",
];

fn blocked_dirs() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| BLOCKED_DIRS.iter().copied().collect())
}

fn allowed_extensions() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| ALLOWED_EXTENSIONS.iter().copied().collect())
}

fn allowed_extensionless_files() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| ALLOWED_EXTENSIONLESS_FILES.iter().copied().collect())
}

fn blocked_exact_files() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| BLOCKED_EXACT_FILES.iter().copied().collect())
}

fn secret_exact_files() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| SECRET_EXACT_FILES.iter().copied().collect())
}

fn code_extensions() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| CODE_EXTENSIONS.iter().copied().collect())
}

fn name_regexes(patterns: &[&str]) -> Vec<Regex> {
    patterns
        .iter()
        .map(|pattern| Regex::new(pattern).expect("filename pattern must compile"))
        .collect()
}

fn secret_name_regexes() -> &'static [Regex] {
    static REGEXES: OnceLock<Vec<Regex>> = OnceLock::new();
    REGEXES.get_or_init(|| name_regexes(SECRET_NAME_PATTERNS))
}

fn sensitive_name_regexes() -> &'static [Regex] {
    static REGEXES: OnceLock<Vec<Regex>> = OnceLock::new();
    REGEXES.get_or_init(|| name_regexes(SENSITIVE_NAME_PATTERNS))
}

fn windows_reserved_name_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?i)^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)")
            .expect("Windows reserved name pattern must compile")
    })
}

fn windows_short_name_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"~[0-9]+(\.|$)").expect("Windows short name pattern must compile")
    })
}

/// Match Node's `path.extname(name)` for a single path segment.
pub fn extname_js(name: &str) -> &str {
    let separator = |ch: char| ch == '/' || (cfg!(windows) && ch == '\\');
    let base_start = name
        .char_indices()
        .filter(|(_, ch)| separator(*ch))
        .map(|(index, ch)| index + ch.len_utf8())
        .next_back()
        .unwrap_or(0);
    let base = &name[base_start..];
    if base.is_empty() || base == ".." {
        return "";
    }
    match base.rfind('.') {
        Some(0) | None => "",
        Some(index) => &base[index..],
    }
}

/// Whether a single path segment must never be read or traversed.
pub fn is_blocked_segment(segment: &str) -> bool {
    if segment.is_empty() || segment == "." || segment == ".." {
        return true;
    }
    if segment.starts_with('.') || segment.ends_with('.') || segment.ends_with(' ') {
        return true;
    }
    if segment.chars().any(|ch| {
        let code = ch as u32;
        code <= 0x1f || code == 0x7f || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*')
    }) {
        return true;
    }
    if windows_reserved_name_regex().is_match(segment) {
        return true;
    }
    windows_short_name_regex().is_match(segment)
}

pub fn is_blocked_dir_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    blocked_dirs().contains(lower.as_str())
}

pub fn is_secret_file_name(name: &str) -> bool {
    let lower_owned = name.to_lowercase();
    let lower = strip_secret_backup_suffix(&lower_owned);
    let bare = lower.strip_prefix('.').unwrap_or(lower);
    secret_exact_files().contains(bare)
        || secret_name_regexes()
            .iter()
            .any(|regex| regex.is_match(lower))
}

fn strip_secret_backup_suffix(lower: &str) -> &str {
    [".gz", ".bz2", ".xz", ".zst", ".bak", ".old", ".orig"]
        .iter()
        .copied()
        .find_map(|suffix| lower.strip_suffix(suffix))
        .unwrap_or(lower)
}

pub fn is_sensitive_file_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    blocked_exact_files().contains(lower.as_str())
        || is_secret_file_name(name)
        || sensitive_name_regexes()
            .iter()
            .any(|regex| regex.is_match(&lower))
}

pub fn is_allowed_file_name(name: &str) -> bool {
    if is_blocked_segment(name) || is_sensitive_file_name(name) {
        return false;
    }
    let lower = name.to_lowercase();
    let ext = extname_js(&lower);
    if ext.is_empty() {
        allowed_extensionless_files().contains(lower.as_str())
    } else {
        allowed_extensions().contains(ext)
    }
}

/// Local search also allows code files such as `PasswordInput.tsx`, while every
/// other sensitive pattern and every blocked segment still applies.
pub fn is_local_search_file_name(name: &str) -> bool {
    if is_allowed_file_name(name) {
        return true;
    }
    if is_blocked_segment(name) {
        return false;
    }
    let ext = extname_js(name).to_lowercase();
    if !code_extensions().contains(ext.as_str()) {
        return false;
    }
    if !contains_password_ascii_ci(name) {
        return false;
    }
    !is_sensitive_file_name(&strip_password_ascii_ci(name))
}

fn contains_password_ascii_ci(name: &str) -> bool {
    name.as_bytes()
        .windows(8)
        .any(|window| window.eq_ignore_ascii_case(b"password"))
}

fn strip_password_ascii_ci(name: &str) -> String {
    const NEEDLE: &[u8] = b"password";
    let bytes = name.as_bytes();
    let mut out = String::with_capacity(name.len());
    let mut index = 0;
    while index < bytes.len() {
        if index + NEEDLE.len() <= bytes.len()
            && bytes[index..index + NEEDLE.len()].eq_ignore_ascii_case(NEEDLE)
        {
            index += NEEDLE.len();
        } else {
            let ch = name[index..]
                .chars()
                .next()
                .expect("index must be on a character boundary");
            out.push(ch);
            index += ch.len_utf8();
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_dirs_are_case_insensitive() {
        assert!(is_blocked_dir_name("node_modules"));
        assert!(is_blocked_dir_name("Node_Modules"));
        assert!(is_blocked_dir_name("SECRETS"));
        assert!(!is_blocked_dir_name("src"));
        assert!(!is_blocked_dir_name(".git"));
    }

    #[test]
    fn blocked_segments_match_node_rules() {
        for blocked in [
            "",
            ".",
            "..",
            ".git",
            "foo.",
            "foo ",
            "a\x00b",
            "a:b",
            "a*b",
            "CON",
            "con.txt",
            "NUL",
            "COM1",
            "com¹.log",
            "LPT³.txt",
            "clock$",
            "foo~1",
            "foo~12.js",
        ] {
            assert!(
                is_blocked_segment(blocked),
                "expected blocked segment: {blocked:?}"
            );
        }
        for allowed in ["src", "app.js", "Makefile", "foo,bar", "README.md"] {
            assert!(
                !is_blocked_segment(allowed),
                "expected allowed segment: {allowed:?}"
            );
        }
    }

    #[test]
    fn sensitive_patterns_and_exact_files_are_blocked() {
        for sensitive in [
            ".env",
            ".env.local",
            "foo.env",
            "foo_env.js",
            "dotenv.js",
            "my.secret.ts",
            "credentials.json",
            "db_password.txt",
            "private_key.pem",
            "id_rsa",
            "id_ed25519.pub",
            "api-key.js",
            "access_token.json",
            "service-account.json",
            "app.keystore",
            "master.key",
            "app.min.js",
            "app.bundle.js",
            "app.js.map",
            "package-lock.json",
            "CARGO.LOCK",
            "auth.json",
        ] {
            assert!(
                is_sensitive_file_name(sensitive),
                "expected sensitive: {sensitive}"
            );
        }
        for allowed in ["package.json", "src/app.ts", "myenv.js", "Makefile"] {
            assert!(
                !is_sensitive_file_name(allowed),
                "expected non-sensitive: {allowed}"
            );
        }
    }

    #[test]
    fn secret_file_names_match_the_javascript_rule() {
        for name in [
            ".env",
            ".ENV.local",
            ".env.gz",
            "id_rsa",
            "id_rsa.bak",
            "server.key",
            "server.key.gz",
            "Server.PEM.old",
            "credentials.json",
            "credentials.json.gz",
            ".npmrc",
            ".netrc",
            ".pgpass",
            ".auth.json",
            "cert.pem",
        ] {
            assert!(is_secret_file_name(name), "expected secret: {name}");
            assert!(is_sensitive_file_name(name), "expected sensitive: {name}");
        }
        for name in [
            "readme.md",
            "keyboard.js",
            "level.pak",
            "monkey.png",
            "data.gz",
            "environment.ts",
            "key.js",
            "tokens.js",
            "keyboard.ts",
        ] {
            assert!(!is_secret_file_name(name), "expected non-secret: {name}");
            assert!(
                !is_sensitive_file_name(name),
                "expected non-sensitive: {name}"
            );
        }
    }

    #[test]
    fn extname_matches_node_path_extname() {
        assert_eq!(extname_js("foo.js"), ".js");
        assert_eq!(extname_js("foo."), ".");
        assert_eq!(extname_js(".bashrc"), "");
        assert_eq!(extname_js("Makefile"), "");
        assert_eq!(extname_js("a.b.ts"), ".ts");
        assert_eq!(extname_js(".."), "");
        assert_eq!(extname_js("..."), ".");
        assert_eq!(extname_js(".a."), ".");
        assert_eq!(extname_js("a.."), ".");
        assert_eq!(extname_js("foo..bar"), ".bar");
        assert_eq!(extname_js(".foo.bar"), ".bar");
        assert_eq!(extname_js("..foo"), ".foo");
        assert_eq!(extname_js("a.b."), ".");
        assert_eq!(extname_js("."), "");
        assert_eq!(extname_js("..a"), ".a");
        assert_eq!(extname_js("dir.name/file"), "");
        assert_eq!(extname_js("dir.name/file.tar.gz"), ".gz");
        #[cfg(windows)]
        assert_eq!(extname_js("a.js\\b"), "");
        #[cfg(not(windows))]
        assert_eq!(extname_js("a.js\\b"), ".js\\b");
    }

    #[test]
    fn allowed_file_names_match_extension_rules() {
        assert!(is_allowed_file_name("app.ts"));
        assert!(is_allowed_file_name("README.MD"));
        assert!(is_allowed_file_name("Makefile"));
        assert!(is_allowed_file_name("Dockerfile"));
        assert!(is_allowed_file_name("LICENSE"));
        assert!(!is_allowed_file_name("package-lock.json"));
        assert!(!is_allowed_file_name("unknown.exe"));
        assert!(!is_allowed_file_name("no_extension"));
        assert!(!is_allowed_file_name(".hidden.js"));
        assert!(!is_allowed_file_name("secret.ts"));
    }

    #[test]
    fn local_search_password_rule_matches_js() {
        assert!(is_local_search_file_name("PasswordInput.tsx"));
        assert!(is_local_search_file_name("Password.js"));
        assert!(!is_local_search_file_name("password.txt"));
        assert!(!is_local_search_file_name("password_secret.ts"));
        assert!(!is_local_search_file_name("env_password.js"));
        assert!(is_local_search_file_name("src_app.ts"));
        assert!(is_local_search_file_name("notes.md"));
        assert!(!is_local_search_file_name("password-notes.md"));
    }
}
