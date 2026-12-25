#![forbid(unsafe_code)]

//! Safe workspace walker with deterministic ordering, `.gitignore` chains and
//! identical limits to `FileIndex` and `scanSafeProjectFiles`.

use crate::filters::{is_blocked_dir_name, is_blocked_segment, is_local_search_file_name};
use crate::{ParentIgnore, ScanOptions, ScanResult, ScannedFile};
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use std::collections::HashSet;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const DEFAULT_MAX_DEPTH: u32 = 12;
const MAX_GITIGNORE_BYTES: usize = 64 * 1024;
const WORKSPACE_UNAVAILABLE: &str = "workspace folder is no longer available.";

struct IgnoreRule {
    base: String,
    prefix: String,
    matcher: Gitignore,
}

struct Walker<'a> {
    root: PathBuf,
    max_files: Option<u64>,
    max_entries: Option<u64>,
    max_depth: u32,
    max_path_chars: Option<u64>,
    excluded: Option<PathBuf>,
    admitted: Option<HashSet<&'a str>>,
    files: Vec<ScannedFile>,
    visited_entries: u64,
    path_chars: u64,
    truncated: bool,
    capped: bool,
    unreadable_folders: u32,
    stop: bool,
}

/// Walk a canonical workspace root and return the safe source files it contains.
pub fn scan_workspace(options: &ScanOptions) -> Result<ScanResult, String> {
    let root = resolve_workspace_root(&options.root)?;
    let mut inherited = Vec::new();
    if let Some(parents) = &options.parent_ignores {
        for parent in parents {
            inherited.push(parent_ignore_rule(parent)?);
        }
    }
    let admitted = options
        .admitted
        .as_ref()
        .map(|paths| paths.iter().map(String::as_str).collect());
    let excluded = options
        .exclude_base
        .as_deref()
        .map(|base| normalize_for_compare(Path::new(base)))
        // Compared with every entry, so only when the walk can meet it.
        .filter(|base| is_within_root(&root, base) || is_within_root(base, &root));
    let mut walker = Walker {
        root: root.clone(),
        max_files: options.max_files.map(u64::from),
        max_entries: options.max_entries.map(u64::from),
        max_depth: options.max_depth.unwrap_or(DEFAULT_MAX_DEPTH),
        max_path_chars: options.max_path_chars.map(u64::from),
        excluded,
        admitted,
        files: Vec::new(),
        visited_entries: 0,
        path_chars: 0,
        truncated: false,
        capped: false,
        unreadable_folders: 0,
        stop: false,
    };
    walker.visit(&root, "", 0, &mut inherited)?;
    let mut files = walker.files;
    files.sort_by(|left, right| {
        left.rel_path
            .encode_utf16()
            .cmp(right.rel_path.encode_utf16())
    });
    Ok(ScanResult {
        files,
        truncated: walker.truncated,
        capped: walker.capped,
        unreadable_folders: walker.unreadable_folders,
    })
}

impl Walker<'_> {
    /// A folder that is there but may not be read. One that has just been deleted is no gap.
    fn count_unreadable(&mut self, error: &std::io::Error) {
        if !matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) {
            self.unreadable_folders += 1;
        }
    }

    fn visit(
        &mut self,
        dir_full: &Path,
        rel_dir: &str,
        depth: u32,
        rules: &mut Vec<IgnoreRule>,
    ) -> Result<(), String> {
        if self.stop {
            return Ok(());
        }
        let is_root = rel_dir.is_empty();
        // visit_entries has just checked every other folder.
        if is_root {
            let is_folder = fs::symlink_metadata(dir_full)
                .is_ok_and(|stat| stat.is_dir() && !stat.file_type().is_symlink());
            if !is_folder {
                return Err(WORKSPACE_UNAVAILABLE.to_string());
            }
        }

        let ignore_file = dir_full.join(".gitignore");
        let pushed = match fs::symlink_metadata(&ignore_file) {
            Ok(stat) => {
                let content = read_gitignore(&ignore_file, &stat, rel_dir)?;
                rules.push(IgnoreRule {
                    base: rel_dir.to_string(),
                    prefix: String::new(),
                    matcher: build_gitignore(&content, rel_dir)?,
                });
                true
            }
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(_) if is_root => return Err("cannot inspect .gitignore in ..".to_string()),
            // The rules are unknown, but nothing else in this folder can be read either.
            Err(_) => {
                self.unreadable_folders += 1;
                return Ok(());
            }
        };
        let result = self.visit_entries(dir_full, rel_dir, depth, is_root, rules);
        if pushed {
            rules.pop();
        }
        result
    }

    fn visit_entries(
        &mut self,
        dir_full: &Path,
        rel_dir: &str,
        depth: u32,
        is_root: bool,
        rules: &mut Vec<IgnoreRule>,
    ) -> Result<(), String> {
        let read_dir = match fs::read_dir(dir_full) {
            Ok(read_dir) => read_dir,
            Err(error) => {
                if is_root {
                    return Err("workspace folder is not readable.".to_string());
                }
                self.count_unreadable(&error);
                return Ok(());
            }
        };
        let mut entries = Vec::new();
        let remaining_budget = self
            .max_entries
            .map(|limit| limit.saturating_sub(self.visited_entries));
        let mut dir_capped = false;
        let mut read_count = 0u64;
        for entry in read_dir {
            if let Some(remaining) = remaining_budget
                && read_count >= remaining
            {
                dir_capped = true;
                break;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => {
                    if is_root {
                        return Err("workspace folder is not readable.".to_string());
                    }
                    self.visited_entries = self.visited_entries.saturating_add(read_count);
                    self.unreadable_folders += 1;
                    return Ok(());
                }
            };
            read_count = read_count.saturating_add(1);
            let name = entry.file_name();
            if let Some(name) = name.to_str() {
                entries.push((name.to_string(), entry));
            }
        }
        entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
        self.visited_entries = self.visited_entries.saturating_add(read_count);
        if dir_capped {
            self.truncated = true;
            self.capped = true;
        }

        for (name, entry) in entries {
            if self.stop {
                return Ok(());
            }
            if is_blocked_segment(&name) {
                continue;
            }
            let entry_full = dir_full.join(&name);
            if let Some(excluded) = &self.excluded {
                let entry_norm = normalize_for_compare(&entry_full);
                if entry_norm == *excluded || entry_norm.starts_with(excluded) {
                    continue;
                }
            }
            // The listing already holds the type. Opening every entry to ask for it is most of a walk on Windows.
            let Ok(entry_type) = entry.file_type() else {
                continue;
            };
            if entry_type.is_symlink() {
                continue;
            }
            let rel_path = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };

            if entry_type.is_dir() {
                if is_blocked_dir_name(&name) || is_ignored(&rel_path, true, rules) {
                    continue;
                }
                match resolves_in_place(&self.root, &entry_full) {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(error) => {
                        self.count_unreadable(&error);
                        continue;
                    }
                }
                if depth >= self.max_depth {
                    self.truncated = true;
                    continue;
                }
                self.visit(&entry_full, &rel_path, depth + 1, rules)?;
                if self.stop {
                    return Ok(());
                }
            } else if entry_type.is_file() {
                if !is_local_search_file_name(&name) {
                    continue;
                }
                if let Some(admitted) = &self.admitted
                    && !admitted.contains(rel_path.as_str())
                {
                    continue;
                }
                if is_ignored(&rel_path, false, rules) {
                    continue;
                }
                // It is no link and its folder resolves in place, so the file does too. Whoever reads it checks again.
                let Ok(entry_stat) = entry.metadata() else {
                    continue;
                };
                let rel_chars = rel_path.encode_utf16().count() as u64;
                let over_files = self
                    .max_files
                    .is_some_and(|max_files| self.files.len() as u64 >= max_files);
                let over_chars = self
                    .max_path_chars
                    .is_some_and(|max_chars| self.path_chars.saturating_add(rel_chars) > max_chars);
                if over_files || over_chars {
                    self.truncated = true;
                    self.capped = true;
                    self.stop = true;
                    return Ok(());
                }
                self.files.push(ScannedFile {
                    rel_path: rel_path.clone(),
                    size: entry_stat.len() as f64,
                    mtime_ms: mtime_ms(&entry_stat),
                });
                self.path_chars = self.path_chars.saturating_add(rel_chars);
            }
        }
        if dir_capped {
            self.stop = true;
        }
        Ok(())
    }
}

fn mtime_ms(metadata: &fs::Metadata) -> f64 {
    match metadata.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_secs_f64() * 1000.0,
            Err(error) => -(error.duration().as_secs_f64() * 1000.0),
        },
        Err(_) => 0.0,
    }
}

fn parent_ignore_rule(parent: &ParentIgnore) -> Result<IgnoreRule, String> {
    Ok(IgnoreRule {
        base: String::new(),
        prefix: parent.prefix.clone(),
        matcher: build_gitignore(&parent.content, ".")?,
    })
}

fn build_gitignore(content: &str, rel_dir: &str) -> Result<Gitignore, String> {
    let label = if rel_dir.is_empty() { "." } else { rel_dir };
    let mut builder = GitignoreBuilder::new(".");
    builder
        .case_insensitive(cfg!(windows))
        .map_err(|_| format!("invalid .gitignore in {label}."))?;
    for (index, line) in content.lines().enumerate() {
        let line = if index == 0 {
            line.trim_start_matches('\u{feff}')
        } else {
            line
        };
        builder
            .add_line(None, line)
            .map_err(|_| format!("invalid .gitignore in {label}."))?;
    }
    builder
        .build()
        .map_err(|_| format!("invalid .gitignore in {label}."))
}

pub(crate) fn open_file_nofollow(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

fn is_ignored(rel_path: &str, is_dir: bool, rules: &[IgnoreRule]) -> bool {
    let mut ignored = false;
    for rule in rules {
        let relative = if rule.base.is_empty() {
            rel_path
        } else {
            let prefix = format!("{}/", rule.base);
            match rel_path.strip_prefix(&prefix) {
                Some(relative) => relative,
                None => continue,
            }
        };
        if relative.is_empty() {
            continue;
        }
        let candidate = if rule.prefix.is_empty() {
            relative.to_string()
        } else {
            format!("{}{}", rule.prefix, relative)
        };
        match rule.matcher.matched(Path::new(&candidate), is_dir) {
            Match::Ignore(_) => ignored = true,
            Match::Whitelist(_) => ignored = false,
            Match::None => {}
        }
    }
    ignored
}

fn read_gitignore(file: &Path, stat: &fs::Metadata, rel_dir: &str) -> Result<String, String> {
    let label = if rel_dir.is_empty() { "." } else { rel_dir };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(format!("refusing non-regular .gitignore in {label}."));
    }
    let real =
        fs::canonicalize(file).map_err(|_| format!("cannot inspect .gitignore in {label}."))?;
    if normalize_for_compare(&real) != normalize_for_compare(file) {
        return Err(format!("refusing non-regular .gitignore in {label}."));
    }
    if stat.len() > MAX_GITIGNORE_BYTES as u64 {
        return Err(format!(
            ".gitignore in {label} exceeds {MAX_GITIGNORE_BYTES} bytes."
        ));
    }
    let file_handle =
        open_file_nofollow(file).map_err(|_| format!("cannot read .gitignore in {label}."))?;
    let opened_stat = file_handle
        .metadata()
        .map_err(|_| format!("cannot read .gitignore in {label}."))?;
    if !opened_stat.is_file() {
        return Err(format!("refusing non-regular .gitignore in {label}."));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened_stat.nlink() > 1
            || opened_stat.dev() != stat.dev()
            || opened_stat.ino() != stat.ino()
        {
            return Err(format!("refusing non-regular .gitignore in {label}."));
        }
    }
    let mut bytes = Vec::new();
    if file_handle
        .take(MAX_GITIGNORE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Err(format!("cannot read .gitignore in {label}."));
    }
    if bytes.len() > MAX_GITIGNORE_BYTES {
        return Err(format!(
            ".gitignore in {label} exceeds {MAX_GITIGNORE_BYTES} bytes."
        ));
    }
    let content = String::from_utf8_lossy(&bytes).into_owned();
    if content.len() > MAX_GITIGNORE_BYTES {
        return Err(format!(
            ".gitignore in {label} exceeds {MAX_GITIGNORE_BYTES} bytes."
        ));
    }
    Ok(content)
}

/// Validate and canonicalize a workspace root, rejecting symlinks and aliases.
pub(crate) fn resolve_workspace_root(raw: &str) -> Result<PathBuf, String> {
    let unavailable = || WORKSPACE_UNAVAILABLE.to_string();
    let path = Path::new(raw);
    let stat = fs::symlink_metadata(path).map_err(|_| unavailable())?;
    if stat.file_type().is_symlink() || !stat.is_dir() {
        return Err(unavailable());
    }
    let canonical = fs::canonicalize(path).map_err(|_| unavailable())?;
    let resolved = lexical_absolute(path).ok_or_else(unavailable)?;
    if normalize_for_compare(&canonical) != normalize_for_compare(&resolved) {
        return Err(unavailable());
    }
    Ok(canonical)
}

fn resolves_in_place(root_real: &Path, entry_path: &Path) -> std::io::Result<bool> {
    let real = fs::canonicalize(entry_path)?;
    Ok(is_within_root(root_real, &real)
        && normalize_for_compare(&real) == normalize_for_compare(entry_path))
}

pub(crate) fn is_within_root(root: &Path, candidate: &Path) -> bool {
    let root_norm = normalize_for_compare(root);
    let candidate_norm = normalize_for_compare(candidate);
    candidate_norm == root_norm || candidate_norm.starts_with(&root_norm)
}

pub(crate) fn normalize_for_compare(path: &Path) -> PathBuf {
    let normalized = lexical_absolute(path).unwrap_or_else(|| path.to_path_buf());
    let cleaned = strip_verbatim_prefix(normalized);
    if cfg!(windows) {
        PathBuf::from(cleaned.to_string_lossy().to_lowercase())
    } else {
        cleaned
    }
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    if !cfg!(windows) {
        return path;
    }
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{rest}"));
    }
    if let Some(rest) = raw.strip_prefix("\\\\?\\") {
        return PathBuf::from(rest);
    }
    path
}

fn lexical_absolute(path: &Path) -> Option<PathBuf> {
    let absolute = std::path::absolute(path).ok()?;
    let mut out = PathBuf::new();
    let mut normal_depth = 0usize;
    for component in absolute.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if normal_depth > 0 {
                    out.pop();
                    normal_depth -= 1;
                }
            }
            Component::Normal(name) => {
                out.push(name);
                normal_depth += 1;
            }
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use std::fs;

    fn scan(root: &Path, configure: impl FnOnce(&mut ScanOptions)) -> ScanResult {
        let mut options = ScanOptions {
            root: root.to_string_lossy().into_owned(),
            max_files: None,
            max_entries: None,
            max_depth: None,
            max_path_chars: None,
            exclude_base: None,
            parent_ignores: None,
            admitted: None,
        };
        configure(&mut options);
        scan_workspace(&options).expect("scan should succeed")
    }

    fn rel_paths(result: &ScanResult) -> Vec<&str> {
        result
            .files
            .iter()
            .map(|file| file.rel_path.as_str())
            .collect()
    }

    #[test]
    fn skips_gitignored_negated_and_blocked_files() {
        let dir = TempDir::new("walker-gitignore");
        dir.write("keep.js", "export const keep = 1;\n");
        dir.write("ignored.js", "ignored\n");
        dir.write("nested/keep.js", "nested keep\n");
        dir.write("nested/drop.js", "nested drop\n");
        dir.write("nested/.gitignore", "!keep.js\ndrop.js\n");
        dir.write(".gitignore", "ignored.js\n*.tmp.js\n");
        dir.write("node_modules/pkg/index.js", "blocked\n");
        dir.write(".git/config", "blocked\n");
        dir.write("secrets/key.js", "blocked\n");
        dir.write(".env", "SECRET=1\n");
        dir.write("package-lock.json", "{}");
        dir.write("Makefile", "all:\n");
        let root = dir.path();
        let result = scan(root, |_| {});
        assert_eq!(
            rel_paths(&result),
            vec!["Makefile", "keep.js", "nested/keep.js"]
        );
        assert!(!result.truncated);
        assert!(!result.capped);
    }

    #[test]
    fn directory_whitelist_does_not_admit_ignored_descendant_files() {
        let dir = TempDir::new("walker-dir-whitelist");
        dir.write(".gitignore", "*.js\n!src/\n");
        dir.write("src/excluded.js", "export const x = 1;\n");
        dir.write("src/kept.ts", "export const y = 2;\n");
        let result = scan(dir.path(), |_| {});
        assert_eq!(rel_paths(&result), vec!["src/kept.ts"]);

        dir.write(".gitignore", "*.js\n!src/\n!src/admitted.js\n");
        dir.write("src/admitted.js", "export const z = 3;\n");
        let result = scan(dir.path(), |_| {});
        assert_eq!(rel_paths(&result), vec!["src/admitted.js", "src/kept.ts"]);
    }

    #[test]
    fn nested_gitignore_unignores_ancestor_rule() {
        let dir = TempDir::new("walker-negation");
        dir.write(".gitignore", "*.js\n");
        dir.write("src/keep.js", "keep\n");
        dir.write("src/also.js", "also\n");
        dir.write("src/.gitignore", "!keep.js\n");
        let result = scan(dir.path(), |_| {});
        assert_eq!(rel_paths(&result), vec!["src/keep.js"]);
    }

    #[test]
    fn parent_ignores_are_rebased_onto_subproject() {
        let dir = TempDir::new("walker-parent-ignore");
        dir.write("keep.js", "keep\n");
        dir.write("skip.js", "skip\n");
        dir.write("docs/note.js", "skip docs\n");
        let result = scan(dir.path(), |options| {
            options.parent_ignores = Some(vec![ParentIgnore {
                prefix: "sub/".to_string(),
                content: "skip.js\ndocs/\n".to_string(),
            }]);
        });
        assert_eq!(rel_paths(&result), vec!["keep.js"]);
    }

    #[test]
    fn symlinks_are_skipped() {
        let dir = TempDir::new("walker-symlink");
        dir.write("real.js", "real\n");
        // Not "target": that folder is skipped like other build output.
        dir.write("nested/inside.js", "inside\n");
        if dir.try_symlink_file("link.js", "real.js") {
            let result = scan(dir.path(), |_| {});
            assert_eq!(rel_paths(&result), vec!["nested/inside.js", "real.js"]);
        }
    }

    #[test]
    fn max_depth_truncates_without_capping_walk() {
        let dir = TempDir::new("walker-depth");
        dir.write("root.js", "root\n");
        dir.write("a/one.js", "one\n");
        dir.write("a/b/two.js", "two\n");
        let result = scan(dir.path(), |options| {
            options.max_depth = Some(1);
        });
        assert_eq!(rel_paths(&result), vec!["a/one.js", "root.js"]);
        assert!(result.truncated);
        assert!(!result.capped);
    }

    #[test]
    fn max_files_and_path_chars_cap_the_walk() {
        let dir = TempDir::new("walker-caps");
        dir.write("a.js", "a\n");
        dir.write("b.js", "b\n");
        dir.write("c.js", "c\n");
        let by_files = scan(dir.path(), |options| options.max_files = Some(2));
        assert_eq!(rel_paths(&by_files), vec!["a.js", "b.js"]);
        assert!(by_files.truncated);
        assert!(by_files.capped);

        let by_chars = scan(dir.path(), |options| options.max_path_chars = Some(6));
        assert_eq!(rel_paths(&by_chars), vec!["a.js"]);
        assert!(by_chars.truncated);
        assert!(by_chars.capped);
    }

    #[test]
    fn max_entries_and_exclude_base_are_enforced() {
        let dir = TempDir::new("walker-entries");
        dir.write("a.js", "a\n");
        dir.write("b.js", "b\n");
        dir.write("c.js", "c\n");
        let capped = scan(dir.path(), |options| options.max_entries = Some(2));
        // Which two entries come first is up to the file system; they are then sorted.
        let kept = rel_paths(&capped);
        assert_eq!(kept.len(), 2);
        assert!(kept.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(
            kept.iter()
                .all(|path| ["a.js", "b.js", "c.js"].contains(path))
        );
        assert!(capped.truncated);
        assert!(capped.capped);

        let exclude = dir.path().join("nested");
        dir.write("nested/inside.js", "inside\n");
        let excluded = scan(dir.path(), |options| {
            options.exclude_base = Some(exclude.to_string_lossy().into_owned());
        });
        assert_eq!(rel_paths(&excluded), vec!["a.js", "b.js", "c.js"]);
    }

    #[test]
    fn admitted_limits_files_and_sorted_output_is_deterministic() {
        let dir = TempDir::new("walker-admitted");
        dir.write("z.js", "z\n");
        dir.write("a.js", "a\n");
        dir.write("m/b.js", "b\n");
        let result = scan(dir.path(), |options| {
            options.admitted = Some(vec!["z.js".to_string(), "m/b.js".to_string()]);
        });
        assert_eq!(rel_paths(&result), vec!["m/b.js", "z.js"]);
    }

    #[test]
    fn oversized_or_non_regular_gitignore_returns_errors() {
        let dir = TempDir::new("walker-bad-gitignore");
        dir.write("a.js", "a\n");
        let gitignore = dir.path().join(".gitignore");
        fs::write(&gitignore, "x".repeat(MAX_GITIGNORE_BYTES + 1)).expect("write large gitignore");
        let err = scan_workspace(&ScanOptions {
            root: dir.path().to_string_lossy().into_owned(),
            max_files: None,
            max_entries: None,
            max_depth: None,
            max_path_chars: None,
            exclude_base: None,
            parent_ignores: None,
            admitted: None,
        })
        .expect_err("oversized gitignore must fail");
        assert_eq!(
            err,
            format!(".gitignore in . exceeds {MAX_GITIGNORE_BYTES} bytes.")
        );

        fs::remove_file(&gitignore).expect("remove gitignore");
        fs::create_dir(&gitignore).expect("create gitignore directory");
        let err = scan_workspace(&ScanOptions {
            root: dir.path().to_string_lossy().into_owned(),
            max_files: None,
            max_entries: None,
            max_depth: None,
            max_path_chars: None,
            exclude_base: None,
            parent_ignores: None,
            admitted: None,
        })
        .expect_err("directory .gitignore must fail");
        assert_eq!(err, "refusing non-regular .gitignore in ..".to_string());
    }

    #[test]
    fn missing_or_symlink_root_is_rejected() {
        let dir = TempDir::new("walker-root");
        let missing = dir.path().join("missing");
        let err = scan_workspace(&ScanOptions {
            root: missing.to_string_lossy().into_owned(),
            max_files: None,
            max_entries: None,
            max_depth: None,
            max_path_chars: None,
            exclude_base: None,
            parent_ignores: None,
            admitted: None,
        })
        .expect_err("missing root must fail");
        assert_eq!(err, WORKSPACE_UNAVAILABLE);
    }

    #[cfg(unix)]
    #[test]
    fn folders_that_may_not_be_read_are_left_out_and_counted() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new("walker-locked");
        dir.write("open.js", "open\n");
        dir.write("shut/a.js", "a\n");
        dir.write("listed/b.js", "b\n");
        let set_mode = |name: &str, mode: u32| {
            fs::set_permissions(dir.path().join(name), fs::Permissions::from_mode(mode)).unwrap();
        };
        set_mode("shut", 0o000);
        set_mode("listed", 0o400);
        let may_read_all = fs::read_dir(dir.path().join("shut")).is_ok();
        let result = scan(dir.path(), |_| {});
        set_mode("shut", 0o700);
        set_mode("listed", 0o700);
        if may_read_all {
            return; // root
        }
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].rel_path, "open.js");
        assert_eq!(result.unreadable_folders, 2);
        assert!(!result.truncated);
    }

    #[test]
    fn max_entries_charges_directory_entries_before_recursing() {
        let dir = TempDir::new("walker-nested-entries");
        dir.write("a/one.js", "one\n");
        dir.write("b/two.js", "two\n");

        let none = scan(dir.path(), |options| options.max_entries = Some(2));
        assert!(rel_paths(&none).is_empty());
        assert!(none.truncated);
        assert!(none.capped);

        let one = scan(dir.path(), |options| options.max_entries = Some(3));
        assert_eq!(rel_paths(&one), vec!["a/one.js"]);
        assert!(one.truncated);
        assert!(one.capped);

        let zero = scan(dir.path(), |options| options.max_entries = Some(0));
        assert!(rel_paths(&zero).is_empty());
        assert!(zero.truncated);
        assert!(zero.capped);
    }

    #[test]
    fn max_entries_stops_at_subdirectory_after_reading_parent_siblings() {
        let dir = TempDir::new("walker-parent-siblings");
        dir.write("a.js", "a\n");
        dir.write("b.js", "b\n");
        dir.write("c.js", "c\n");
        dir.write("zdir/inside.js", "inside\n");
        let result = scan(dir.path(), |options| options.max_entries = Some(4));
        assert_eq!(rel_paths(&result), vec!["a.js", "b.js", "c.js"]);
        assert!(result.truncated);
        assert!(result.capped);

        let empty = TempDir::new("walker-empty-zero");
        let empty_result = scan(empty.path(), |options| options.max_entries = Some(0));
        assert!(rel_paths(&empty_result).is_empty());
        assert!(!empty_result.truncated);
        assert!(!empty_result.capped);
    }
}
