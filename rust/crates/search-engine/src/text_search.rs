#![forbid(unsafe_code)]

//! Parallel text and regex search with linear-time matching and JS-compatible
//! snippets, offsets and line handling.

use crate::ast::{is_js_whitespace, utf16_len};
use crate::filters::{is_blocked_dir_name, is_blocked_segment, is_local_search_file_name};
#[cfg(not(windows))]
use crate::walker::{is_within_root, normalize_for_compare};
use crate::walker::{open_file_nofollow, resolve_workspace_root};
use crate::{TextSearchFileResult, TextSearchHit, TextSearchOptions, TextSearchResult};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const DEFAULT_MAX_FILE_BYTES: u64 = 256 * 1024;
const DEFAULT_SNIPPET_MAX_CHARS: usize = 160;
const SEARCH_CHUNK_SIZE: usize = 64;
const DEADLINE_LINE_INTERVAL: usize = 256;
/// Some patterns rescan the rest of a long line for every match, so a line checks the deadline too.
const DEADLINE_MATCH_INTERVAL: u32 = 256;

const JS_WS_CLASS_CONTENT: &str = concat!(
    "\\t\\n\\x0B\\f\\r \u{00A0}\u{1680}\u{2000}-\u{200A}",
    "\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}"
);

enum Matcher {
    Plain { needle: String, ignore_case: bool },
    Regex { regex: Regex, ignore_case: bool },
}

enum FileOutcome {
    Matches {
        rel_path: String,
        hits: Vec<TextSearchHit>,
        total_matches: u32,
    },
    Fallback {
        rel_path: String,
    },
    TooLarge,
    Expired,
    Skip,
}

pub fn text_search(options: &TextSearchOptions) -> Result<TextSearchResult, String> {
    let canonical_root = resolve_workspace_root(&options.root)?;
    let matcher = if options.is_regex {
        if options.ignore_case && regex_case_needs_fallback(&options.pattern) {
            return Ok(unsupported_regex_result());
        }
        let Some(translated) = translate_js_regex(&options.pattern) else {
            return Ok(unsupported_regex_result());
        };
        let regex = match RegexBuilder::new(&translated)
            .case_insensitive(options.ignore_case)
            .build()
        {
            Ok(regex) => regex,
            Err(_) => return Ok(unsupported_regex_result()),
        };
        Matcher::Regex {
            regex,
            ignore_case: options.ignore_case,
        }
    } else {
        let needle = if options.ignore_case {
            options.pattern.to_lowercase()
        } else {
            options.pattern.clone()
        };
        Matcher::Plain {
            needle,
            ignore_case: options.ignore_case,
        }
    };
    let max_file_bytes = options
        .max_file_bytes
        .map(u64::from)
        .unwrap_or(DEFAULT_MAX_FILE_BYTES);
    let snippet_max_chars = options
        .snippet_max_chars
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_SNIPPET_MAX_CHARS);
    let max_snippet_sites = options.limit.map(|value| value as usize);
    let deadline = options
        .deadline_ms
        .map(|millis| Instant::now() + Duration::from_millis(u64::from(millis)));
    let stopped_early = AtomicBool::new(false);
    let mut searched_files = 0u32;
    let mut too_large_count = 0u32;
    let mut files = Vec::new();
    let mut fallback_rel_paths = Vec::new();
    let mut shown_sites = 0usize;
    for chunk in options.rel_paths.chunks(SEARCH_CHUNK_SIZE) {
        if should_stop(deadline, &stopped_early) {
            stopped_early.store(true, Ordering::Relaxed);
            break;
        }
        let max_hits = max_snippet_sites.map(|limit| limit.saturating_sub(shown_sites));
        let config = SearchFileConfig {
            canonical_root: &canonical_root,
            matcher: &matcher,
            max_file_bytes,
            snippet_max_chars,
            max_hits,
            deadline,
            stopped_early: &stopped_early,
        };
        let outcomes: Vec<FileOutcome> = chunk
            .par_iter()
            .map(|rel_path| {
                if should_stop(deadline, &stopped_early) {
                    stopped_early.store(true, Ordering::Relaxed);
                    return FileOutcome::Expired;
                }
                search_file(&config, rel_path)
            })
            .collect();
        let mut chunk_expired = false;
        for outcome in outcomes {
            match outcome {
                FileOutcome::Matches {
                    rel_path,
                    mut hits,
                    total_matches,
                } => {
                    searched_files = searched_files.saturating_add(1);
                    if let Some(limit) = max_snippet_sites {
                        let remaining = limit.saturating_sub(shown_sites);
                        if hits.len() > remaining {
                            hits.truncate(remaining);
                        }
                    }
                    shown_sites = shown_sites.saturating_add(hits.len());
                    files.push(TextSearchFileResult {
                        rel_path,
                        hits,
                        total_matches,
                    });
                }
                FileOutcome::Fallback { rel_path } => {
                    fallback_rel_paths.push(rel_path);
                }
                FileOutcome::TooLarge => {
                    searched_files = searched_files.saturating_add(1);
                    too_large_count = too_large_count.saturating_add(1);
                }
                FileOutcome::Expired => {
                    stopped_early.store(true, Ordering::Relaxed);
                    chunk_expired = true;
                }
                FileOutcome::Skip => {
                    searched_files = searched_files.saturating_add(1);
                }
            }
        }
        if chunk_expired || stopped_early.load(Ordering::Relaxed) {
            stopped_early.store(true, Ordering::Relaxed);
            break;
        }
    }
    Ok(TextSearchResult {
        unsupported_regex: false,
        searched_files,
        too_large_count,
        files,
        stopped_early: stopped_early.load(Ordering::Relaxed),
        fallback_rel_paths,
    })
}

fn unsupported_regex_result() -> TextSearchResult {
    TextSearchResult {
        unsupported_regex: true,
        searched_files: 0,
        too_large_count: 0,
        files: Vec::new(),
        stopped_early: false,
        fallback_rel_paths: Vec::new(),
    }
}

fn should_stop(deadline: Option<Instant>, stopped_early: &AtomicBool) -> bool {
    stopped_early.load(Ordering::Relaxed) || deadline.is_some_and(|at| Instant::now() >= at)
}

#[derive(Clone, Copy)]
struct SearchFileConfig<'a> {
    canonical_root: &'a Path,
    matcher: &'a Matcher,
    max_file_bytes: u64,
    snippet_max_chars: usize,
    max_hits: Option<usize>,
    deadline: Option<Instant>,
    stopped_early: &'a AtomicBool,
}

fn search_file(config: &SearchFileConfig<'_>, rel_path: &str) -> FileOutcome {
    let SearchFileConfig {
        canonical_root,
        matcher,
        max_file_bytes,
        snippet_max_chars,
        max_hits,
        deadline,
        stopped_early,
    } = *config;
    if !is_safe_relative_file_path(rel_path) {
        return FileOutcome::Skip;
    }
    if let Matcher::Plain { needle, .. } = matcher
        && needle.is_empty()
    {
        return FileOutcome::Skip;
    }
    let full_path = join_relative(canonical_root, rel_path);
    let listing_stat = match fs::symlink_metadata(&full_path) {
        Ok(stat) => stat,
        Err(_) => return FileOutcome::Skip,
    };
    if listing_stat.file_type().is_symlink() || !listing_stat.is_file() {
        return FileOutcome::Skip;
    }
    if listing_stat.len() > max_file_bytes {
        return FileOutcome::TooLarge;
    }
    #[cfg(not(windows))]
    {
        let real = match fs::canonicalize(&full_path) {
            Ok(real) => real,
            Err(_) => return FileOutcome::Skip,
        };
        if !is_within_root(canonical_root, &real)
            || normalize_for_compare(&real) != normalize_for_compare(&full_path)
        {
            return FileOutcome::Skip;
        }
    }
    let file = match open_file_nofollow(&full_path) {
        Ok(file) => file,
        Err(_) => return FileOutcome::Skip,
    };
    let file_stat = match file.metadata() {
        Ok(stat) => stat,
        Err(_) => return FileOutcome::Skip,
    };
    if !file_stat.is_file() {
        return FileOutcome::Skip;
    }
    #[cfg(windows)]
    {
        if !crate::verify_windows_opened_file(&file, canonical_root, &full_path) {
            return FileOutcome::Skip;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file_stat.nlink() > 1
            || listing_stat.dev() != file_stat.dev()
            || listing_stat.ino() != file_stat.ino()
        {
            return FileOutcome::Skip;
        }
    }
    if file_stat.len() > max_file_bytes {
        return FileOutcome::TooLarge;
    }
    let mut bytes = Vec::new();
    if file
        .take(max_file_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
    {
        return FileOutcome::Skip;
    }
    if bytes.len() as u64 > max_file_bytes {
        return FileOutcome::TooLarge;
    }
    if memchr::memchr(0, &bytes).is_some() {
        return FileOutcome::Skip;
    }
    if let Matcher::Regex { ignore_case, .. } = matcher {
        let non_bmp = bytes.iter().any(|&byte| byte >= 0xF0);
        let unicode_case = *ignore_case && bytes.iter().any(|&byte| byte >= 0x80);
        if non_bmp || unicode_case {
            return FileOutcome::Fallback {
                rel_path: rel_path.to_string(),
            };
        }
    }
    if let Matcher::Plain {
        needle,
        ignore_case: false,
    } = matcher
        && plain_can_prefilter(needle)
    {
        let finder = memchr::memmem::Finder::new(needle.as_bytes());
        if finder.find(&bytes).is_none() {
            return FileOutcome::Skip;
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines = split_lines(&text);
    let mut hits = Vec::new();
    let mut total_matches = 0u32;
    for (index, line) in lines.iter().enumerate() {
        if index.is_multiple_of(DEADLINE_LINE_INTERVAL) && should_stop(deadline, stopped_early) {
            stopped_early.store(true, Ordering::Relaxed);
            return FileOutcome::Expired;
        }
        let hit = match matcher {
            Matcher::Plain {
                needle,
                ignore_case,
            } => match_plain_line(line, needle, *ignore_case),
            Matcher::Regex { regex, .. } => {
                match match_regex_line(regex, line, || should_stop(deadline, stopped_early)) {
                    Ok(hit) => hit,
                    Err(LineExpired) => {
                        stopped_early.store(true, Ordering::Relaxed);
                        return FileOutcome::Expired;
                    }
                }
            }
        };
        if let Some((count, first_col)) = hit {
            total_matches = total_matches.saturating_add(count);
            if max_hits.is_none_or(|cap| hits.len() < cap) {
                hits.push(TextSearchHit {
                    line_no: (index as u32).saturating_add(1),
                    count,
                    first_col,
                    snippet: format_snippet(line, first_col as usize, snippet_max_chars),
                });
            }
        }
    }
    if total_matches == 0 {
        FileOutcome::Skip
    } else {
        FileOutcome::Matches {
            rel_path: rel_path.to_string(),
            hits,
            total_matches,
        }
    }
}

fn plain_can_prefilter(needle: &str) -> bool {
    !needle.bytes().any(|byte| byte == b'\n' || byte == b'\r') && !needle.contains('\u{FFFD}')
}

fn join_relative(root: &Path, rel_path: &str) -> std::path::PathBuf {
    let mut full = root.to_path_buf();
    for part in rel_path.split('/') {
        full.push(part);
    }
    full
}

fn is_safe_relative_file_path(rel_path: &str) -> bool {
    if rel_path.is_empty() || rel_path.encode_utf16().count() > 2048 {
        return false;
    }
    if rel_path.chars().any(|ch| {
        let code = ch as u32;
        code <= 0x1f || code == 0x7f
    }) {
        return false;
    }
    if rel_path.contains('\\') || rel_path.starts_with('/') {
        return false;
    }
    let bytes = rel_path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    if Path::new(rel_path).is_absolute() {
        return false;
    }
    let parts: Vec<&str> = rel_path.split('/').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return false;
    }
    for part in &parts[..parts.len() - 1] {
        if is_blocked_segment(part) || is_blocked_dir_name(part) {
            return false;
        }
    }
    let last = parts[parts.len() - 1];
    is_local_search_file_name(last)
}

fn match_plain_line(line: &str, needle: &str, ignore_case: bool) -> Option<(u32, u32)> {
    if needle.is_empty() {
        return None;
    }
    let lowered;
    let haystack: &str = if ignore_case {
        lowered = line.to_lowercase();
        &lowered
    } else {
        line
    };
    let mut position = 0usize;
    let mut count = 0u32;
    let mut first_col = None;
    while position <= haystack.len() {
        let Some(offset) = haystack[position..].find(needle) else {
            break;
        };
        let index = position + offset;
        if first_col.is_none() {
            first_col = Some(utf16_len(&haystack[..index]) as u32);
        }
        count = count.saturating_add(1);
        position = index.saturating_add(needle.len());
    }
    first_col.map(|column| (count, column))
}

/// The deadline passed while one line was being matched.
#[derive(Debug, PartialEq, Eq)]
struct LineExpired;

fn match_regex_line(
    regex: &Regex,
    line: &str,
    expired: impl Fn() -> bool,
) -> Result<Option<(u32, u32)>, LineExpired> {
    let mut start_byte = 0usize;
    let mut count = 0u32;
    let mut first_col = None;
    while let Some(found) = regex.find_at(line, start_byte) {
        if count > 0 && count.is_multiple_of(DEADLINE_MATCH_INTERVAL) && expired() {
            return Err(LineExpired);
        }
        if first_col.is_none() {
            first_col = Some(utf16_len(&line[..found.start()]) as u32);
        }
        count = count.saturating_add(1);
        if found.start() == found.end() {
            if found.end() >= line.len() {
                break;
            }
            let Some(ch) = line[found.end()..].chars().next() else {
                break;
            };
            start_byte = found.end() + ch.len_utf8();
        } else {
            start_byte = found.end();
        }
    }
    Ok(first_col.map(|column| (count, column)))
}

fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            let mut end = index;
            if end > start && bytes[end - 1] == b'\r' {
                end -= 1;
            }
            lines.push(&text[start..end]);
            start = index + 1;
        }
    }
    if start < bytes.len() {
        lines.push(&text[start..]);
    }
    lines
}

fn format_snippet(raw_line: &str, first_col: usize, snippet_max_chars: usize) -> String {
    let trimmed_start = raw_line.trim_start_matches(is_js_whitespace);
    let leading = utf16_len(raw_line).saturating_sub(utf16_len(trimmed_start));
    let trimmed = raw_line.trim_matches(is_js_whitespace);
    let trimmed_len = utf16_len(trimmed);
    if trimmed_len <= snippet_max_chars {
        return trimmed.to_string();
    }
    let col = first_col.saturating_sub(leading);
    let candidate = col as i64 - 60;
    let max_chars = snippet_max_chars as i64;
    let trimmed_i = trimmed_len as i64;
    let start = 0.max(candidate.min(trimmed_i - max_chars)) as usize;
    let end = trimmed_i.min(start as i64 + max_chars) as usize;
    let mut slice = slice_by_utf16(trimmed, start, end);
    if start > 0 {
        let mut chars = slice.chars();
        let _ = chars.next();
        slice = format!("\u{2026}{}", chars.as_str());
    }
    if end < trimmed_len {
        let mut chars = slice.chars();
        let _ = chars.next_back();
        slice = format!("{}\u{2026}", chars.as_str());
    }
    slice
}

fn slice_by_utf16(text: &str, start_utf16: usize, end_utf16: usize) -> String {
    if start_utf16 >= end_utf16 {
        return String::new();
    }
    let mut start_byte = None;
    let mut end_byte = text.len();
    let mut position = 0usize;
    for (byte_index, ch) in text.char_indices() {
        let next = position + ch.len_utf16();
        if start_byte.is_none() && next > start_utf16 {
            start_byte = Some(byte_index);
        }
        if next >= end_utf16 {
            end_byte = if next == end_utf16 {
                byte_index + ch.len_utf8()
            } else {
                byte_index
            };
            break;
        }
        position = next;
    }
    let start = start_byte.unwrap_or(text.len());
    if start >= end_byte {
        String::new()
    } else {
        text[start..end_byte].to_string()
    }
}

/// JavaScript's non-Unicode `i` flag folds only simple ASCII case, so patterns
/// whose iteration domain includes non-ASCII code points must run in JS.
fn regex_case_needs_fallback(pattern: &str) -> bool {
    if !pattern.is_ascii() {
        return true;
    }
    if pattern.contains("\\p{") || pattern.contains("\\P{") {
        return true;
    }
    let mut chars = pattern.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            continue;
        }
        let Some(next) = chars.next() else {
            break;
        };
        let digits = match next {
            'u' => 4,
            'x' => 2,
            _ => continue,
        };
        let mut hex = String::with_capacity(digits);
        for _ in 0..digits {
            match chars.next() {
                Some(digit) => hex.push(digit),
                None => return false,
            }
        }
        if u32::from_str_radix(&hex, 16).is_ok_and(|value| value >= 0x80) {
            return true;
        }
    }
    false
}

/// Translate the JavaScript (non-Unicode-mode) regex subset where Rust's
/// defaults differ. Returns `None` when JavaScript fallback should handle it.
fn translate_js_regex(pattern: &str) -> Option<String> {
    if has_nullable_quantified_group(pattern) {
        return None;
    }
    let mut out = String::with_capacity(pattern.len() + 16);
    let mut chars = pattern.chars().peekable();
    let mut in_class = false;
    let mut class_empty = false;
    let mut prev_was_expanded_escape = false;

    while let Some(ch) = chars.next() {
        if ch == '\\' {
            let next = chars.next()?;
            let expanded_escape = in_class && matches!(next, 'd' | 'w' | 's');
            if in_class {
                class_empty = false;
            }
            prev_was_expanded_escape = expanded_escape;
            match next {
                'd' => {
                    if in_class {
                        out.push_str("0-9");
                    } else {
                        out.push_str("[0-9]");
                    }
                }
                'D' => {
                    if in_class {
                        return None;
                    }
                    out.push_str("[^0-9]");
                }
                'w' => {
                    if in_class {
                        out.push_str("A-Za-z0-9_");
                    } else {
                        out.push_str("[A-Za-z0-9_]");
                    }
                }
                'W' => {
                    if in_class {
                        return None;
                    }
                    out.push_str("[^A-Za-z0-9_]");
                }
                's' => {
                    if in_class {
                        out.push_str(JS_WS_CLASS_CONTENT);
                    } else {
                        out.push('[');
                        out.push_str(JS_WS_CLASS_CONTENT);
                        out.push(']');
                    }
                }
                'S' => {
                    if in_class {
                        return None;
                    }
                    out.push_str("[^");
                    out.push_str(JS_WS_CLASS_CONTENT);
                    out.push(']');
                }
                'b' => {
                    if in_class {
                        out.push_str("\\x08");
                    } else {
                        out.push_str("(?-u:\\b)");
                    }
                }
                'B' => {
                    if in_class {
                        return None;
                    }
                    out.push_str("(?-u:\\B)");
                }
                'f' | 'n' | 'r' | 't' | 'v' => {
                    out.push('\\');
                    out.push(next);
                }
                'x' => {
                    let first = chars.next()?;
                    let second = chars.next()?;
                    if !first.is_ascii_hexdigit() || !second.is_ascii_hexdigit() {
                        return None;
                    }
                    out.push_str("\\x");
                    out.push(first);
                    out.push(second);
                }
                'u' => {
                    let mut hex = String::with_capacity(4);
                    for _ in 0..4 {
                        let digit = chars.next()?;
                        if !digit.is_ascii_hexdigit() {
                            return None;
                        }
                        hex.push(digit);
                    }
                    let value = u32::from_str_radix(&hex, 16).ok()?;
                    let scalar = char::from_u32(value)?;
                    out.push_str(&format!("\\x{{{:X}}}", scalar as u32));
                }
                next if next.is_ascii_alphanumeric() || next == '_' || !next.is_ascii() => {
                    return None;
                }
                other => {
                    out.push('\\');
                    out.push(other);
                }
            }
            continue;
        }

        if !in_class && ch == '[' {
            in_class = true;
            class_empty = true;
            prev_was_expanded_escape = false;
            out.push(ch);
            continue;
        }
        if in_class {
            let is_first_in_class = class_empty;
            if class_empty {
                if ch == ']' {
                    return None;
                }
                if ch != '^' {
                    class_empty = false;
                }
            }
            if ch == ']' {
                in_class = false;
                prev_was_expanded_escape = false;
                out.push(ch);
                continue;
            }
            if ch == '[' {
                return None;
            }
            if matches!(ch, '&' | '-' | '~') && chars.peek() == Some(&ch) {
                return None;
            }
            if ch == '-' {
                let is_last_in_class = chars.peek() == Some(&']');
                if !is_first_in_class
                    && !is_last_in_class
                    && (prev_was_expanded_escape || next_is_expanded_class_escape(&chars))
                {
                    return None;
                }
            }
            prev_was_expanded_escape = false;
            out.push(ch);
            continue;
        }
        if ch == '.' {
            out.push_str("[^\\n\\r\u{2028}\u{2029}]");
        } else {
            out.push(ch);
        }
    }
    if in_class {
        return None;
    }
    Some(out)
}

fn next_is_expanded_class_escape(chars: &std::iter::Peekable<std::str::Chars<'_>>) -> bool {
    let mut lookahead = chars.clone();
    if lookahead.next() != Some('\\') {
        return false;
    }
    matches!(lookahead.next(), Some('d' | 'w' | 's'))
}

#[derive(Clone, Copy)]
enum QuantifierKind {
    Nullable,
    PreservesAtom,
}

/// Detects quantified groups whose alternatives can match the empty string. Rust's `regex`
/// crate and JavaScript's `RegExp` disagree on those forms, so the pattern must run in JS.
/// Structural parse failures also return `true`, leaving JavaScript to handle invalid patterns.
fn has_nullable_quantified_group(pattern: &str) -> bool {
    let chars: Vec<char> = pattern.chars().collect();
    let mut parser = RegexStructureParser {
        chars: &chars,
        index: 0,
        depth: 0,
    };
    parser.parse_pattern().is_none()
}

const MAX_REGEX_DEPTH: usize = 64;

struct RegexStructureParser<'a> {
    chars: &'a [char],
    index: usize,
    depth: usize,
}

impl RegexStructureParser<'_> {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.index).copied()
    }

    fn parse_pattern(&mut self) -> Option<bool> {
        let nullable = self.parse_alternation(None)?;
        if self.index != self.chars.len() {
            return None;
        }
        Some(nullable)
    }

    fn parse_alternation(&mut self, terminator: Option<char>) -> Option<bool> {
        let mut nullable = false;
        loop {
            if self.parse_sequence(terminator)? {
                nullable = true;
            }
            if self.peek() == Some('|') {
                self.index += 1;
                continue;
            }
            break;
        }
        Some(nullable)
    }

    fn parse_sequence(&mut self, terminator: Option<char>) -> Option<bool> {
        let mut nullable = true;
        while let Some(ch) = self.peek() {
            if Some(ch) == terminator || ch == '|' {
                break;
            }
            if ch == ')' {
                return None;
            }
            let item_nullable = self.parse_item()?;
            nullable = nullable && item_nullable;
        }
        Some(nullable)
    }

    fn parse_item(&mut self) -> Option<bool> {
        let ch = self.peek()?;
        let (atom_nullable, is_group) = match ch {
            '(' => (self.parse_group()?, true),
            '[' => {
                self.parse_class()?;
                (false, false)
            }
            '\\' => (self.parse_escape_atom()?, false),
            '^' | '$' => {
                self.index += 1;
                (true, false)
            }
            '*' | '+' | '?' => return None,
            _ => {
                self.index += 1;
                (false, false)
            }
        };
        let quantifier = self.parse_quantifier();
        if is_group && atom_nullable && quantifier.is_some() {
            return None;
        }
        let item_nullable = match quantifier {
            Some(QuantifierKind::Nullable) => true,
            Some(QuantifierKind::PreservesAtom) | None => atom_nullable,
        };
        Some(item_nullable)
    }

    fn parse_escape_atom(&mut self) -> Option<bool> {
        self.index += 1;
        let escaped = self.peek()?;
        self.index += 1;
        match escaped {
            'x' => {
                self.consume_ascii_hex_digits(2)?;
                Some(false)
            }
            'u' => {
                self.consume_ascii_hex_digits(4)?;
                Some(false)
            }
            'c' => match self.peek() {
                Some(ch) if ch.is_ascii_alphabetic() => {
                    self.index += 1;
                    Some(false)
                }
                _ => None,
            },
            'p' | 'P' | 'k' | '1'..='9' => None,
            'b' | 'B' => Some(true),
            _ => Some(false),
        }
    }

    fn consume_ascii_hex_digits(&mut self, count: usize) -> Option<()> {
        for _ in 0..count {
            let digit = self.peek()?;
            if !digit.is_ascii_hexdigit() {
                return None;
            }
            self.index += 1;
        }
        Some(())
    }

    fn parse_quantifier(&mut self) -> Option<QuantifierKind> {
        match self.peek()? {
            '*' | '?' => {
                self.index += 1;
                self.skip_lazy();
                Some(QuantifierKind::Nullable)
            }
            '+' => {
                self.index += 1;
                self.skip_lazy();
                Some(QuantifierKind::PreservesAtom)
            }
            '{' => {
                let saved = self.index;
                let Some(min) = self.parse_repetition() else {
                    self.index = saved;
                    return None;
                };
                self.skip_lazy();
                if min == 0 {
                    Some(QuantifierKind::Nullable)
                } else {
                    Some(QuantifierKind::PreservesAtom)
                }
            }
            _ => None,
        }
    }

    fn skip_lazy(&mut self) {
        if self.peek() == Some('?') {
            self.index += 1;
        }
    }

    fn parse_repetition(&mut self) -> Option<u32> {
        self.index += 1;
        let min = self.parse_decimal()?;
        match self.peek() {
            Some('}') => {
                self.index += 1;
                Some(min)
            }
            Some(',') => {
                self.index += 1;
                if self.peek() != Some('}') {
                    self.parse_decimal()?;
                }
                if self.peek() == Some('}') {
                    self.index += 1;
                    Some(min)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn parse_decimal(&mut self) -> Option<u32> {
        let start = self.index;
        let mut value: u32 = 0;
        while let Some(ch) = self.peek() {
            let Some(digit) = ch.to_digit(10) else {
                break;
            };
            value = value.saturating_mul(10).saturating_add(digit);
            self.index += 1;
        }
        if self.index == start {
            None
        } else {
            Some(value)
        }
    }

    fn parse_group(&mut self) -> Option<bool> {
        self.depth += 1;
        if self.depth > MAX_REGEX_DEPTH {
            self.depth -= 1;
            return None;
        }
        let result = self.parse_group_body();
        self.depth -= 1;
        result
    }

    fn parse_group_body(&mut self) -> Option<bool> {
        self.index += 1;
        if self.peek() == Some('?') {
            self.index += 1;
            match self.peek() {
                Some(':') | Some('=') | Some('!') => {
                    self.index += 1;
                }
                Some('<') => {
                    self.index += 1;
                    match self.peek() {
                        Some('=') | Some('!') => {
                            self.index += 1;
                        }
                        _ => {
                            self.skip_group_name()?;
                        }
                    }
                }
                Some('P') if self.chars.get(self.index + 1) == Some(&'<') => {
                    self.index += 2;
                    self.skip_group_name()?;
                }
                _ => return None,
            }
        }
        let inner_nullable = self.parse_alternation(Some(')'))?;
        if self.peek() != Some(')') {
            return None;
        }
        self.index += 1;
        Some(inner_nullable)
    }

    fn skip_group_name(&mut self) -> Option<()> {
        while let Some(ch) = self.peek() {
            self.index += 1;
            if ch == '>' {
                return Some(());
            }
        }
        None
    }

    fn parse_class(&mut self) -> Option<()> {
        self.index += 1;
        if self.peek() == Some('^') {
            self.index += 1;
        }
        while let Some(ch) = self.peek() {
            if ch == '\\' {
                self.index += 1;
                if self.peek().is_some() {
                    self.index += 1;
                }
                continue;
            }
            self.index += 1;
            if ch == ']' {
                return Some(());
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use std::collections::HashMap;

    #[test]
    fn a_long_line_checks_the_deadline_between_matches() {
        let regex = Regex::new("a").unwrap();
        let interval = DEADLINE_MATCH_INTERVAL as usize;
        let long = "a".repeat(interval * 4);
        assert_eq!(
            match_regex_line(&regex, &long, || false),
            Ok(Some((interval as u32 * 4, 0)))
        );
        assert_eq!(match_regex_line(&regex, &long, || true), Err(LineExpired));
        let short = "a".repeat(interval);
        assert_eq!(
            match_regex_line(&regex, &short, || true),
            Ok(Some((interval as u32, 0)))
        );
    }

    fn options(root: &Path, rel_paths: &[&str], pattern: &str) -> TextSearchOptions {
        TextSearchOptions {
            root: root.to_string_lossy().into_owned(),
            rel_paths: rel_paths.iter().map(|path| path.to_string()).collect(),
            pattern: pattern.to_string(),
            is_regex: false,
            ignore_case: false,
            max_file_bytes: None,
            snippet_max_chars: None,
            deadline_ms: None,
            limit: None,
        }
    }

    fn hit_map(result: &TextSearchResult) -> HashMap<String, Vec<(u32, u32, u32, String)>> {
        result
            .files
            .iter()
            .map(|file| {
                (
                    file.rel_path.clone(),
                    file.hits
                        .iter()
                        .map(|hit| (hit.line_no, hit.count, hit.first_col, hit.snippet.clone()))
                        .collect(),
                )
            })
            .collect()
    }

    #[test]
    fn plain_search_counts_non_overlapping_matches() {
        let dir = TempDir::new("search-plain");
        dir.write("a.js", "foo foo\nnothing\nxfoofoo\n");
        let result = text_search(&options(dir.path(), &["a.js"], "foo")).expect("search");
        assert!(!result.unsupported_regex);
        assert_eq!(result.searched_files, 1);
        assert_eq!(
            hit_map(&result)["a.js"],
            vec![
                (1, 2, 0, "foo foo".to_string()),
                (3, 2, 1, "xfoofoo".to_string()),
            ]
        );
    }

    #[test]
    fn plain_search_ignore_case_matches_js_offsets() {
        let dir = TempDir::new("search-plain-ci");
        dir.write("a.js", "  Hello HELLO\n");
        let mut opts = options(dir.path(), &["a.js"], "hello");
        opts.ignore_case = true;
        let result = text_search(&opts).expect("search");
        assert_eq!(
            hit_map(&result)["a.js"],
            vec![(1, 2, 2, "Hello HELLO".to_string())]
        );
    }

    #[test]
    fn regex_search_handles_zero_length_and_js_classes() {
        let dir = TempDir::new("search-regex");
        dir.write("a.js", "abc\n123\n");
        let mut opts = options(dir.path(), &["a.js"], "^");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(!result.unsupported_regex);
        assert_eq!(hit_map(&result)["a.js"][0], (1, 1, 0, "abc".to_string()));

        let mut opts = options(dir.path(), &["a.js"], "a*");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        let hits = &hit_map(&result)["a.js"];
        assert_eq!(hits[0], (1, 4, 0, "abc".to_string()));
        assert_eq!(hits[1], (2, 4, 0, "123".to_string()));

        let mut opts = options(dir.path(), &["a.js"], r"\d+");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        let hits = &hit_map(&result)["a.js"];
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0], (2, 1, 0, "123".to_string()));
    }

    #[test]
    fn class_escape_beside_hyphen_falls_back_to_js() {
        for pattern in [
            r"[\w-z]", r"[+-\d]", r"[a-\d]", r"[\d-z]", r"[\s-z]", r"[+-\s]",
        ] {
            assert!(
                translate_js_regex(pattern).is_none(),
                "expected JavaScript fallback for {pattern}"
            );
        }
        for pattern in [
            r"[\w-]", r"[-\w]", r"[a\w-]", r"[^-\w]", r"[\w\-z]", r"[\d-]", r"[-\d]", r"[a\s-]",
            r"[^-\s]",
        ] {
            let translated = translate_js_regex(pattern)
                .unwrap_or_else(|| panic!("expected native support for {pattern}"));
            Regex::new(&translated)
                .unwrap_or_else(|err| panic!("translated {pattern} did not compile: {err}"));
        }

        let escaped = translate_js_regex(r"[\w\-z]").expect("escaped hyphen stays native");
        let regex = Regex::new(&escaped).expect("escaped hyphen regex compiles");
        for text in ["a", "-", "z"] {
            assert!(regex.is_match(text), "expected match for {text:?}");
        }
        assert!(!regex.is_match("]"));
    }

    #[test]
    fn class_escape_beside_hyphen_uses_js_instead_of_wrong_native_matches() {
        let dir = TempDir::new("search-class-hyphen");
        dir.write("a.js", "`\n-\n5\n");
        let mut opts = options(dir.path(), &["a.js"], r"[\w-z]");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(result.unsupported_regex);

        opts.pattern = r"[+-\d]".to_string();
        let result = text_search(&opts).expect("search");
        assert!(result.unsupported_regex);
    }

    #[test]
    fn hard_linked_files_are_skipped() {
        let dir = TempDir::new("search-hardlink");
        dir.write("orig.js", "const secret = 'needle';\n");
        let orig = dir.path().join("orig.js");
        let link = dir.path().join("alias.js");
        if std::fs::hard_link(&orig, &link).is_err() {
            return;
        }
        let opts = options(dir.path(), &["orig.js", "alias.js"], "needle");
        let result = text_search(&opts).expect("search");
        let hits = hit_map(&result);
        assert!(
            !hits.contains_key("orig.js") && !hits.contains_key("alias.js"),
            "hard-linked files (nlink > 1) must not be read: {hits:?}"
        );
    }

    #[test]
    fn unsupported_js_regex_returns_flag() {
        let dir = TempDir::new("search-unsupported");
        dir.write("a.js", "foo bar\n");
        let mut opts = options(dir.path(), &["a.js"], "(?=foo)");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(result.unsupported_regex);
        assert!(result.files.is_empty());

        let mut opts = options(dir.path(), &["a.js"], r"(foo)\1");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(result.unsupported_regex);
    }

    #[test]
    fn too_large_binary_and_crlf_rules_are_enforced() {
        let dir = TempDir::new("search-limits");
        dir.write("big.js", &"a".repeat(20));
        dir.write("binary.js", "a\0b");
        dir.write("lines.js", "one\r\ntwo\nthree");
        let mut opts = options(dir.path(), &["big.js", "binary.js", "lines.js"], "two");
        opts.max_file_bytes = Some(16);
        let result = text_search(&opts).expect("search");
        assert_eq!(result.searched_files, 3);
        assert_eq!(result.too_large_count, 1);
        let hits = hit_map(&result);
        assert!(!hits.contains_key("big.js"));
        assert!(!hits.contains_key("binary.js"));
        assert_eq!(hits["lines.js"][0].0, 2);
    }

    #[test]
    fn long_line_snippet_windows_with_ellipsis_and_multibyte_safety() {
        let dir = TempDir::new("search-snippet");
        let long_line = format!("{}NEEDLE{}", "a".repeat(200), "b".repeat(200));
        dir.write("long.js", &long_line);
        let cjk = format!("{}needle{}", "漢".repeat(200), "字".repeat(200));
        dir.write("cjk.js", &cjk);
        let opts = options(dir.path(), &["long.js", "cjk.js"], "NEEDLE");
        let result = text_search(&opts).expect("search");
        let hits = hit_map(&result);
        let snippet = &hits["long.js"][0].3;
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
        assert_eq!(snippet.chars().count(), 160);

        let opts = options(dir.path(), &["cjk.js"], "needle");
        let result = text_search(&opts).expect("search");
        let cjk_hits = hit_map(&result);
        let snippet = &cjk_hits["cjk.js"][0].3;
        assert!(snippet.contains("needle"));
        assert!(!snippet.is_empty());
    }

    #[test]
    fn snippet_windows_keep_whole_emoji_characters() {
        let inside = format!("NEEDLE{}😀{}", "a".repeat(153), "b".repeat(10));
        let expected = format!("NEEDLE{}…", "a".repeat(152));
        assert_eq!(format_snippet(&inside, 0, 160), expected);

        let complete = format!("NEEDLE{}😀{}", "a".repeat(152), "b".repeat(10));
        assert_eq!(format_snippet(&complete, 0, 160), expected);

        let front = format!(
            "{}😀{}NEEDLE{}",
            "a".repeat(100),
            "b".repeat(58),
            "c".repeat(94)
        );
        assert_eq!(
            format_snippet(&front, 160, 160),
            format!("…{}NEEDLE{}", "b".repeat(58), "c".repeat(94))
        );
    }

    #[test]
    fn symlinks_and_unsafe_paths_are_skipped_and_order_is_preserved() {
        let dir = TempDir::new("search-safety");
        dir.write("z.js", "hit\n");
        dir.write("a.js", "hit\n");
        dir.write("m.js", "hit\n");
        if dir.try_symlink_file("link.js", "z.js") {
            let result = text_search(&options(dir.path(), &["link.js"], "hit")).expect("search");
            assert!(result.files.is_empty());
            assert_eq!(result.searched_files, 1);
        }
        let result = text_search(&options(
            dir.path(),
            &["z.js", "../outside.js", "secrets/key.js", "a.js", "m.js"],
            "hit",
        ))
        .expect("search");
        assert_eq!(result.searched_files, 5);
        let order: Vec<&str> = result
            .files
            .iter()
            .map(|file| file.rel_path.as_str())
            .collect();
        assert_eq!(order, vec!["z.js", "a.js", "m.js"]);
    }

    #[test]
    fn bounded_snippet_limit_keeps_first_chunks_and_exact_total_matches() {
        let dir = TempDir::new("search-limit");
        let mut rel_paths = Vec::new();
        for index in 0..130 {
            let name = format!("f{index:03}.js");
            dir.write(&name, "foo foo\nbar\n");
            rel_paths.push(name);
        }
        let path_refs: Vec<&str> = rel_paths.iter().map(String::as_str).collect();
        let mut opts = options(dir.path(), &path_refs, "foo");
        opts.limit = Some(2);
        let result = text_search(&opts).expect("search");
        assert!(!result.stopped_early);
        assert!(result.fallback_rel_paths.is_empty());
        assert_eq!(result.searched_files, 130);
        assert_eq!(result.files.len(), 130);
        assert!(result.files.iter().all(|file| file.total_matches == 2));
        let total: u32 = result.files.iter().map(|file| file.total_matches).sum();
        assert_eq!(total, 260);
        let retained_hits: usize = result.files.iter().map(|file| file.hits.len()).sum();
        assert_eq!(retained_hits, 2);
        assert!(
            result.files[..2]
                .iter()
                .all(|file| file.hits.len() == 1 && file.hits[0].count == 2)
        );
        assert!(result.files[2..].iter().all(|file| file.hits.is_empty()));

        // Single dense file with many matching lines must also cap retained hits at `limit`.
        let dense = "hit\n".repeat(200);
        dir.write("dense.js", &dense);
        let mut dense_opts = options(dir.path(), &["dense.js"], "hit");
        dense_opts.limit = Some(1);
        let dense_result = text_search(&dense_opts).expect("dense search");
        assert_eq!(dense_result.files.len(), 1);
        assert_eq!(dense_result.files[0].hits.len(), 1);
        assert_eq!(dense_result.files[0].total_matches, 200);

        let unlimited = text_search(&options(dir.path(), &path_refs, "foo")).expect("search");
        assert!(unlimited.files.iter().all(|file| file.hits.len() == 1));
    }

    #[test]
    fn deadline_stops_cooperatively_and_generous_budget_finishes() {
        let dir = TempDir::new("search-deadline");
        dir.write("a.js", "hit\n");
        dir.write("b.js", "hit\n");
        dir.write("c.js", "hit\n");
        let mut opts = options(dir.path(), &["a.js", "b.js", "c.js"], "hit");
        opts.deadline_ms = Some(0);
        let stopped = text_search(&opts).expect("search");
        assert!(stopped.stopped_early);
        assert_eq!(stopped.searched_files, 0);
        assert!(stopped.files.is_empty());

        opts.deadline_ms = Some(60_000);
        let finished = text_search(&opts).expect("search");
        assert!(!finished.stopped_early);
        assert_eq!(finished.searched_files, 3);
        assert_eq!(finished.files.len(), 3);
    }

    #[test]
    fn regex_non_bmp_files_fall_back_to_js() {
        let dir = TempDir::new("search-nonbmp");
        dir.write("emoji.js", "😀\n");
        dir.write("ascii.js", "abc\n");
        let mut opts = options(dir.path(), &["emoji.js", "ascii.js"], ".");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(!result.unsupported_regex);
        assert_eq!(result.fallback_rel_paths, vec!["emoji.js".to_string()]);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].rel_path, "ascii.js");
        assert_eq!(result.files[0].total_matches, 3);

        opts.pattern = "(?:)".to_string();
        let result = text_search(&opts).expect("search");
        assert_eq!(result.fallback_rel_paths, vec!["emoji.js".to_string()]);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].rel_path, "ascii.js");
        assert_eq!(result.files[0].total_matches, 4);
    }

    #[test]
    fn regex_ignore_case_non_ascii_files_fall_back_to_js() {
        let dir = TempDir::new("search-unicode-case");
        dir.write("kelvin.js", "\u{212A}\n");
        dir.write("latin.js", "\u{00C9}\n");
        dir.write("plain.js", "k\n");
        let mut opts = options(dir.path(), &["kelvin.js", "latin.js", "plain.js"], "k");
        opts.is_regex = true;
        opts.ignore_case = true;
        let result = text_search(&opts).expect("search");
        assert!(!result.unsupported_regex);
        assert_eq!(
            result.fallback_rel_paths,
            vec!["kelvin.js".to_string(), "latin.js".to_string()]
        );
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].rel_path, "plain.js");
        assert_eq!(result.files[0].total_matches, 1);

        let mut opts = options(dir.path(), &["latin.js"], "\u{00E9}");
        opts.is_regex = true;
        opts.ignore_case = true;
        let result = text_search(&opts).expect("search");
        assert!(result.unsupported_regex);

        let mut opts = options(dir.path(), &["latin.js"], "\u{00C9}");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(!result.unsupported_regex);
        assert!(result.fallback_rel_paths.is_empty());
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].total_matches, 1);
    }

    #[test]
    fn bmp_regex_without_ignore_case_stays_native() {
        let dir = TempDir::new("search-bmp");
        dir.write("cjk.js", "漢 字\n");
        let mut opts = options(dir.path(), &["cjk.js"], "字");
        opts.is_regex = true;
        let result = text_search(&opts).expect("search");
        assert!(!result.unsupported_regex);
        assert!(result.fallback_rel_paths.is_empty());
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].total_matches, 1);
        assert_eq!(result.files[0].hits[0].first_col, 2);
        assert_eq!(result.files[0].hits[0].snippet, "漢 字");
    }

    #[test]
    fn nullable_quantified_groups_fall_back_to_js_regex() {
        let dir = TempDir::new("search-nullable-groups");
        dir.write("a.js", "const foo = 'bar';\n");
        let mut opts = options(dir.path(), &["a.js"], "");
        opts.is_regex = true;
        for pattern in ["(?:|const)*", "(?:a*|b)*", "(?:|ab)*", "(a?)+", "(|x)*"] {
            opts.pattern = pattern.to_string();
            let result = text_search(&opts).expect("search");
            assert!(result.unsupported_regex, "expected fallback for {pattern}");
        }
        for pattern in [
            r"(?:foo|bar)+",
            r"(?:const|let)\s+\w+",
            "foo|bar",
            "|const",
            r"[(?:|x)]*",
        ] {
            opts.pattern = pattern.to_string();
            let result = text_search(&opts).expect("search");
            assert!(
                !result.unsupported_regex,
                "expected native support for {pattern}"
            );
        }
    }

    #[test]
    fn escaped_nullable_groups_and_deep_regex_nesting_fall_back_to_js() {
        let dir = TempDir::new("search-escaped-nullable");
        dir.write("a.js", "export const foo = 1;\n");
        let mut opts = options(dir.path(), &["a.js"], "");
        opts.is_regex = true;
        for pattern in [
            r"(?:\x63*|export)*",
            r"(?:\u0063*|export)*",
            r"(?:\x63?|a)*",
            r"(?:\x63{0,2}|a)+",
            r"(?:\x63*?|a)*",
        ] {
            opts.pattern = pattern.to_string();
            let result = text_search(&opts).expect("search");
            assert!(result.unsupported_regex, "expected fallback for {pattern}");
        }
        let deep = format!("{}a{}", "(".repeat(200), ")".repeat(200));
        opts.pattern = deep;
        let result = text_search(&opts).expect("search");
        assert!(
            result.unsupported_regex,
            "expected fallback for 200-deep regex groups"
        );
    }
}
