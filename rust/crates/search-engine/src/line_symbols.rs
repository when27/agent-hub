#![forbid(unsafe_code)]

//! Native port of the line-oriented symbol extraction in `src/symbols.js`.

use crate::ast::{self, clean_kind, js_trim};
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

const MAX_SYMBOLS_PER_FILE: usize = 1000;
const MAX_NAME_LENGTH: usize = 200;

const JS_WS_CLASS: &str = r"[\x09\x0A\x0B\x0C\x0D \x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";
const JS_DOT_CLASS: &str = r"[^\n\r\u{2028}\u{2029}]";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineSymbol {
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub column: u32,
    pub container: Option<String>,
    pub end_line: Option<u32>,
}

/// Port of `extractSymbols(relPath, text)` from `src/symbols.js`.
pub fn extract_line_symbols(rel_path: &str, text: &str) -> Vec<LineSymbol> {
    let Some(language) = language_for_path(rel_path) else {
        return Vec::new();
    };
    match language {
        "js" => extract_js(text),
        "python" => extract_python(text),
        "go" => extract_with_rules(text, go_rules()),
        "rust" => extract_with_rules(text, rust_rules()),
        "jvm" => extract_with_rules(text, jvm_rules()),
        "csharp" => extract_with_rules(text, csharp_rules()),
        "c" => extract_with_rules(text, c_rules()),
        "ruby" => extract_with_rules(text, ruby_rules()),
        "php" => extract_with_rules(text, php_rules()),
        "swift" => extract_with_rules(text, swift_rules()),
        "dart" => extract_with_rules(text, dart_rules()),
        "elixir" => extract_with_rules(text, elixir_rules()),
        "erlang" => extract_with_rules(text, erlang_rules()),
        "lua" => extract_with_rules(text, lua_rules()),
        "r" => extract_with_rules(text, r_rules()),
        "perl" => extract_with_rules(text, perl_rules()),
        "zig" => extract_with_rules(text, zig_rules()),
        "nim" => extract_with_rules(text, nim_rules()),
        "v" => extract_with_rules(text, v_rules()),
        "clojure" => extract_with_rules(text, clojure_rules()),
        "shell" => extract_with_rules(text, shell_rules()),
        _ => Vec::new(),
    }
}

fn js_regex(pattern: &str) -> Regex {
    let expanded = pattern
        .replace("{WS}", JS_WS_CLASS)
        .replace("{DOT}", JS_DOT_CLASS)
        .replace("{WC}", "A-Za-z0-9_");
    Regex::new(&expanded)
        .unwrap_or_else(|error| panic!("invalid JS-port regex `{pattern}`: {error}"))
}

fn language_for_path(rel_path: &str) -> Option<&'static str> {
    let ext = path_extname(rel_path).to_lowercase();
    match ext.as_str() {
        ".js" | ".mjs" | ".cjs" | ".jsx" | ".ts" | ".mts" | ".cts" | ".tsx" | ".vue"
        | ".svelte" | ".astro" => Some("js"),
        ".py" | ".pyi" => Some("python"),
        ".go" => Some("go"),
        ".rs" => Some("rust"),
        ".java" | ".kt" | ".kts" | ".scala" | ".groovy" | ".gradle" => Some("jvm"),
        ".cs" => Some("csharp"),
        ".c" | ".h" | ".cc" | ".cpp" | ".cxx" | ".hpp" | ".hh" => Some("c"),
        ".rb" => Some("ruby"),
        ".php" => Some("php"),
        ".swift" => Some("swift"),
        ".dart" => Some("dart"),
        ".ex" | ".exs" => Some("elixir"),
        ".erl" => Some("erlang"),
        ".lua" => Some("lua"),
        ".r" => Some("r"),
        ".pl" | ".pm" => Some("perl"),
        ".zig" => Some("zig"),
        ".nim" => Some("nim"),
        ".v" => Some("v"),
        ".clj" | ".cljs" => Some("clojure"),
        ".sh" | ".bash" | ".zsh" | ".ps1" | ".psm1" => Some("shell"),
        _ => None,
    }
}

/// Port of Node's `path.extname(path).toLowerCase()` for the current platform.
fn path_extname(path: &str) -> &str {
    fn is_separator(byte: u8) -> bool {
        byte == b'/' || (cfg!(windows) && byte == b'\\')
    }
    let bytes = path.as_bytes();
    let mut start_dot: isize = -1;
    let mut start_part: usize = 0;
    let mut end: isize = -1;
    let mut matched_slash = true;
    let mut pre_dot_state: i32 = 0;
    let mut i = bytes.len() as isize - 1;
    while i >= 0 {
        let code = bytes[i as usize];
        if is_separator(code) {
            if !matched_slash {
                start_part = i as usize + 1;
                break;
            }
            i -= 1;
            continue;
        }
        if end == -1 {
            matched_slash = false;
            end = i + 1;
        }
        if code == b'.' {
            if start_dot == -1 {
                start_dot = i;
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot != -1 {
            pre_dot_state = -1;
        }
        i -= 1;
    }
    if start_dot == -1
        || end == -1
        || pre_dot_state == 0
        || (pre_dot_state == 1 && start_dot == end - 1 && start_dot == start_part as isize + 1)
    {
        return "";
    }
    &path[start_dot as usize..end as usize]
}

fn is_js_whitespace_unit(unit: u16) -> bool {
    matches!(
        unit,
        0x0009..=0x000D
            | 0x0020
            | 0x00A0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

fn clean_name(name: &str) -> String {
    ast::clean_name(name, MAX_NAME_LENGTH)
}

fn make_symbol(
    name: &str,
    kind: &str,
    line: u32,
    column: u32,
    container: Option<&str>,
    end_line: Option<u32>,
) -> Option<LineSymbol> {
    let safe_name = clean_name(name);
    if safe_name.is_empty() {
        return None;
    }
    let mut symbol = LineSymbol {
        name: safe_name,
        kind: clean_kind(kind),
        line,
        column,
        container: None,
        end_line: None,
    };
    if let Some(container) = container.filter(|value| !value.is_empty()) {
        let safe_container = clean_name(container);
        if !safe_container.is_empty() {
            symbol.container = Some(safe_container);
        }
    }
    if let Some(end_line) = end_line.filter(|value| *value >= line) {
        symbol.end_line = Some(end_line);
    }
    Some(symbol)
}

fn finalize(mut symbols: Vec<LineSymbol>) -> Vec<LineSymbol> {
    // Strictly increasing lines already imply both order and unique keys.
    if symbols.is_sorted_by(|a, b| a.line < b.line) {
        symbols.truncate(MAX_SYMBOLS_PER_FILE);
        return symbols;
    }
    let mut seen: HashSet<String> = HashSet::new();
    symbols.retain(|symbol| {
        let key = format!(
            "{}:{}:{}:{}",
            symbol.line,
            symbol.column,
            symbol.container.as_deref().unwrap_or(""),
            symbol.name
        );
        seen.insert(key)
    });
    symbols.sort_by(|a, b| {
        a.line
            .cmp(&b.line)
            .then_with(|| a.column.cmp(&b.column))
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.name.cmp(&b.name))
    });
    symbols.truncate(MAX_SYMBOLS_PER_FILE);
    symbols
}

fn utf16_column(line: &str, byte_index: usize) -> u32 {
    (line[..byte_index].encode_utf16().count() as u32) + 1
}

fn split_js_lines(text: &str) -> Vec<&str> {
    let mut lines: Vec<_> = text.lines().collect();
    if text.is_empty() || text.ends_with('\n') {
        lines.push("");
    }
    lines
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MaskState {
    Code,
    Line,
    Block,
    Single,
    Double,
    Template,
}

fn is_ascii_word_unit(unit: u16) -> bool {
    (unit <= 0x7F && (unit as u8).is_ascii_alphanumeric()) || unit == b'_' as u16
}

fn is_regex_boundary_char(unit: u16) -> bool {
    matches!(
        unit,
        0x3D | 0x28 | 0x3A | 0x2C | 0x21 | 0x26 | 0x7C | 0x3F | 0x3B | 0x7B | 0x7D
    )
}

/// Matches `/(?:^|[=(:,!&|?;{}]|\breturn)\s*$/` against a UTF-16 slice.
fn regex_literal_lookback(slice: &[u16]) -> bool {
    let mut end = slice.len();
    while end > 0 && is_js_whitespace_unit(slice[end - 1]) {
        end -= 1;
    }
    if end == 0 {
        return true;
    }
    if is_regex_boundary_char(slice[end - 1]) {
        return true;
    }
    const RETURN: [u16; 6] = [
        b'r' as u16,
        b'e' as u16,
        b't' as u16,
        b'u' as u16,
        b'r' as u16,
        b'n' as u16,
    ];
    if end >= RETURN.len() && slice[end - RETURN.len()..end] == RETURN {
        let before = end - RETURN.len();
        if before == 0 || !is_ascii_word_unit(slice[before - 1]) {
            return true;
        }
    }
    false
}

fn mask_js_source(text: &str) -> String {
    let original: Vec<u16> = text.encode_utf16().collect();
    let mut chars = original.clone();
    let length = chars.len();
    let mut state = MaskState::Code;
    let mut i = 0usize;
    while i < length {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        match state {
            MaskState::Code => {
                if ch == b'/' as u16 && next == Some(b'/' as u16) {
                    chars[i] = b' ' as u16;
                    chars[i + 1] = b' ' as u16;
                    i += 1;
                    state = MaskState::Line;
                } else if ch == b'/' as u16 && next == Some(b'*' as u16) {
                    chars[i] = b' ' as u16;
                    chars[i + 1] = b' ' as u16;
                    i += 1;
                    state = MaskState::Block;
                } else if ch == b'/' as u16
                    && regex_literal_lookback(&original[i.saturating_sub(36)..i])
                {
                    let mut in_class = false;
                    let mut j = i + 1;
                    while j < length && chars[j] != b'\n' as u16 {
                        if chars[j] == b'\\' as u16 {
                            j += 2;
                            continue;
                        }
                        if chars[j] == b'[' as u16 {
                            in_class = true;
                        }
                        if chars[j] == b']' as u16 {
                            in_class = false;
                        }
                        if !in_class && chars[j] == b'/' as u16 {
                            for slot in &mut chars[i..=j] {
                                *slot = b' ' as u16;
                            }
                            i = j;
                            break;
                        }
                        j += 1;
                    }
                } else if ch == b'\'' as u16 || ch == b'"' as u16 || ch == b'`' as u16 {
                    chars[i] = b' ' as u16;
                    state = match ch as u8 {
                        b'\'' => MaskState::Single,
                        b'"' => MaskState::Double,
                        _ => MaskState::Template,
                    };
                }
            }
            MaskState::Line => {
                if ch == b'\n' as u16 {
                    state = MaskState::Code;
                } else {
                    chars[i] = b' ' as u16;
                }
            }
            MaskState::Block => {
                if ch == b'*' as u16 && next == Some(b'/' as u16) {
                    chars[i] = b' ' as u16;
                    chars[i + 1] = b' ' as u16;
                    i += 1;
                    state = MaskState::Code;
                } else if ch != b'\n' as u16 {
                    chars[i] = b' ' as u16;
                }
            }
            _ => {
                let quote = match state {
                    MaskState::Single => b'\'' as u16,
                    MaskState::Double => b'"' as u16,
                    _ => b'`' as u16,
                };
                if ch == b'\\' as u16 {
                    chars[i] = b' ' as u16;
                    if i + 1 < length && chars[i + 1] != b'\n' as u16 {
                        chars[i + 1] = b' ' as u16;
                        i += 1;
                    }
                } else if ch == quote {
                    chars[i] = b' ' as u16;
                    state = MaskState::Code;
                } else if ch == b'\n' as u16 && state != MaskState::Template {
                    state = MaskState::Code;
                } else if ch != b'\n' as u16 {
                    chars[i] = b' ' as u16;
                }
            }
        }
        i += 1;
    }
    String::from_utf16_lossy(&chars)
}

fn line_number_at_byte(text: &str, byte_index: usize) -> u32 {
    let bytes = text.as_bytes();
    let clamped = byte_index.min(bytes.len());
    (bytes[..clamped]
        .iter()
        .filter(|byte| **byte == b'\n')
        .count() as u32)
        + 1
}

struct JsClassRange<'a> {
    name: &'a str,
    start_line: u32,
    end_line: u32,
}

struct JsRules {
    primary: Vec<(Regex, &'static str)>,
    methods: Vec<(Regex, &'static str)>,
    class_scan: Regex,
    class_decl: Regex,
}

fn js_rules() -> &'static JsRules {
    static RULES: OnceLock<JsRules> = OnceLock::new();
    RULES.get_or_init(|| JsRules {
        primary: vec![
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:default{WS}+)?(?:declare{WS}+)?(?:abstract{WS}+)?class{WS}+([A-Za-z_$][{WC}$]*)",
                ),
                "class",
            ),
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:declare{WS}+)?interface{WS}+([A-Za-z_$][{WC}$]*)",
                ),
                "interface",
            ),
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:declare{WS}+)?type{WS}+([A-Za-z_$][{WC}$]*){WS}*(?:<[^>]*>)?{WS}*=",
                ),
                "type",
            ),
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:declare{WS}+)?(?:const{WS}+)?enum{WS}+([A-Za-z_$][{WC}$]*)",
                ),
                "enum",
            ),
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:declare{WS}+)?namespace{WS}+([A-Za-z_$][{WC}$]*)",
                ),
                "namespace",
            ),
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:default{WS}+)?(?:declare{WS}+)?(?:async{WS}+)?function{WS}*\*?{WS}*([A-Za-z_$][{WC}$]*){WS}*\(",
                ),
                "function",
            ),
            (
                js_regex(
                    r"^{WS}*(?:export{WS}+)?(?:const|let|var){WS}+([A-Za-z_$][{WC}$]*){WS}*(?::[^=]+)?={WS}*(?:async{WS}+)?(?:function(?-u:\b)|(?:\([^)]*\)|[A-Za-z_$][{WC}$]*){WS}*=>)",
                ),
                "function",
            ),
        ],
        methods: vec![
            (
                js_regex(
                    r"^{WS}*(?:(?:public|private|protected|static|readonly|async|override|abstract|declare|get|set){WS}+)*([A-Za-z_$][{WC}$]*){WS}*(?:<[^>]*>)?{WS}*\([^;]*\){WS}*(?::{WS}*[^={;]+)?\{",
                ),
                "method",
            ),
            (
                js_regex(
                    r"^{WS}*(?:(?:public|private|protected|static|readonly|async|override|abstract|declare){WS}+)*([A-Za-z_$][{WC}$]*){WS}*={WS}*(?:async{WS}*)?(?:\([^)]*\)|[A-Za-z_$][{WC}$]*){WS}*=>",
                ),
                "method",
            ),
        ],
        class_scan: js_regex(r"(?-u:\b)class{WS}+([A-Za-z_$][{WC}$]*)"),
        class_decl: js_regex(
            r"^{WS}*(?:export{WS}+)?(?:default{WS}+)?(?:abstract{WS}+)?class(?-u:\b)",
        ),
    })
}

fn js_class_ranges(masked: &str) -> Vec<JsClassRange<'_>> {
    let rules = js_rules();
    let bytes = masked.as_bytes();
    let mut ranges = Vec::new();
    let mut search = 0usize;
    while let Some(caps) = rules.class_scan.captures_at(masked, search) {
        if ranges.len() >= 200 {
            break;
        }
        let whole = caps.get(0).expect("class scan match has group 0");
        let name = caps.get(1).expect("class scan match has group 1").as_str();
        let Some(offset) = bytes[whole.end()..].iter().position(|byte| *byte == b'{') else {
            search = whole.end();
            continue;
        };
        let open = whole.end() + offset;
        let mut depth: i32 = 0;
        let mut close: Option<usize> = None;
        let mut i = open;
        while i < bytes.len() {
            match bytes[i] {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        close = Some(i);
                        break;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        let close_index = close.unwrap_or_else(|| masked.len().saturating_sub(1));
        ranges.push(JsClassRange {
            name,
            start_line: line_number_at_byte(masked, whole.start()),
            end_line: line_number_at_byte(masked, close_index),
        });
        search = open + 1;
    }
    ranges
}

fn is_js_keyword(name: &str) -> bool {
    matches!(
        name,
        "if" | "for"
            | "while"
            | "switch"
            | "catch"
            | "with"
            | "function"
            | "return"
            | "do"
            | "try"
            | "else"
            | "new"
            | "typeof"
            | "instanceof"
            | "delete"
            | "void"
            | "in"
            | "of"
            | "case"
            | "throw"
            | "await"
            | "yield"
            | "class"
            | "extends"
            | "super"
            | "import"
            | "export"
            | "const"
            | "let"
            | "var"
    )
}

fn is_c_keyword(name: &str) -> bool {
    matches!(
        name,
        "if" | "for"
            | "while"
            | "switch"
            | "catch"
            | "return"
            | "sizeof"
            | "do"
            | "else"
            | "case"
            | "new"
            | "delete"
            | "throw"
            | "namespace"
            | "class"
            | "struct"
            | "enum"
            | "union"
            | "typedef"
            | "using"
            | "template"
            | "operator"
            | "public"
            | "private"
            | "protected"
    )
}

fn extract_js(text: &str) -> Vec<LineSymbol> {
    let rules = js_rules();
    let masked = mask_js_source(text);
    let masked_lines = split_js_lines(&masked);
    let ranges = js_class_ranges(&masked);
    let mut symbols = Vec::new();
    for (index, line) in masked_lines.iter().enumerate() {
        if js_trim(line).is_empty() {
            continue;
        }
        let line_number = index as u32 + 1;
        for (regex, kind) in &rules.primary {
            let Some(caps) = regex.captures(line) else {
                continue;
            };
            let Some(name_match) = caps.get(1) else {
                continue;
            };
            let column = utf16_column(line, name_match.start());
            if let Some(symbol) =
                make_symbol(name_match.as_str(), kind, line_number, column, None, None)
            {
                symbols.push(symbol);
            }
        }
    }
    for range in &ranges {
        let mut line_number = range.start_line;
        while line_number <= range.end_line {
            let line = masked_lines
                .get((line_number - 1) as usize)
                .copied()
                .unwrap_or("");
            if js_trim(line).is_empty() {
                line_number += 1;
                continue;
            }
            if line_number == range.start_line && rules.class_decl.is_match(line) {
                line_number += 1;
                continue;
            }
            for (regex, kind) in &rules.methods {
                let Some(caps) = regex.captures(line) else {
                    continue;
                };
                let Some(name_match) = caps.get(1) else {
                    continue;
                };
                let name = name_match.as_str();
                if is_js_keyword(name) {
                    continue;
                }
                let column = utf16_column(line, name_match.start());
                if let Some(symbol) =
                    make_symbol(name, kind, line_number, column, Some(range.name), None)
                {
                    symbols.push(symbol);
                    break;
                }
            }
            line_number += 1;
        }
    }
    finalize(symbols)
}

fn python_class_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| js_regex(r"^({WS}*)class{WS}+([A-Za-z_][{WC}]*)"))
}

fn python_def_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| js_regex(r"^({WS}*)(?:async{WS}+)?def{WS}+([A-Za-z_][{WC}]*)"))
}

fn extract_python(text: &str) -> Vec<LineSymbol> {
    let mut symbols = Vec::new();
    let mut class_stack: Vec<(usize, &str)> = Vec::new();
    for (index, line) in text.lines().enumerate() {
        let stripped = js_trim(line);
        if stripped.is_empty() || stripped.starts_with('#') {
            continue;
        }
        let (caps, is_class) = if let Some(caps) = python_class_regex().captures(line) {
            (caps, true)
        } else if let Some(caps) = python_def_regex().captures(line) {
            (caps, false)
        } else {
            continue;
        };
        let indent = caps[1].chars().count();
        while class_stack
            .last()
            .is_some_and(|&(level, _)| level >= indent)
        {
            class_stack.pop();
        }
        let container = class_stack.last().map(|&(_, name)| name);
        let kind = if is_class {
            "class"
        } else if container.is_some() {
            "method"
        } else {
            "function"
        };
        let name = caps.get(2).expect("Python declaration has a name");
        let column = utf16_column(line, name.start());
        if let Some(symbol) = make_symbol(
            name.as_str(),
            kind,
            index as u32 + 1,
            column,
            container,
            None,
        ) {
            symbols.push(symbol);
        }
        if is_class {
            class_stack.push((indent, name.as_str()));
        }
    }
    finalize(symbols)
}

enum RuleKind {
    Fixed(&'static str),
    SwiftDeclaration,
}

struct Rule {
    regex: Regex,
    kind: RuleKind,
    exclude_c_keywords: bool,
    group: usize,
}

fn fixed_rule(pattern: &str, kind: &'static str) -> Rule {
    Rule {
        regex: js_regex(pattern),
        kind: RuleKind::Fixed(kind),
        exclude_c_keywords: false,
        group: 1,
    }
}

fn c_excluding_rule(pattern: &str, kind: &'static str) -> Rule {
    Rule {
        exclude_c_keywords: true,
        ..fixed_rule(pattern, kind)
    }
}

fn extract_with_rules(text: &str, rules: &[Rule]) -> Vec<LineSymbol> {
    let mut symbols = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if js_trim(line).is_empty() {
            continue;
        }
        let line_number = index as u32 + 1;
        for rule in rules {
            let Some(caps) = rule.regex.captures(line) else {
                continue;
            };
            let Some(name_match) = caps.get(rule.group) else {
                continue;
            };
            let name = name_match.as_str();
            if name.is_empty() {
                continue;
            }
            if rule.exclude_c_keywords && is_c_keyword(name) {
                continue;
            }
            let column = utf16_column(line, name_match.start());
            let kind = match &rule.kind {
                RuleKind::Fixed(kind) => *kind,
                RuleKind::SwiftDeclaration => {
                    if caps.get(1).map(|m| m.as_str()) == Some("extension") {
                        "extension"
                    } else {
                        "class"
                    }
                }
            };
            if let Some(symbol) = make_symbol(name, kind, line_number, column, None, None) {
                symbols.push(symbol);
            }
        }
    }
    finalize(symbols)
}

fn go_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*func{WS}+\([^)]*\){WS}*([A-Za-z_][{WC}]*){WS}*\(",
                "method",
            ),
            fixed_rule(
                r"^{WS}*func{WS}+([A-Za-z_][{WC}]*){WS}*(?:\[[^\]]*\])?{WS}*\(",
                "function",
            ),
            fixed_rule(
                r"^{WS}*type{WS}+([A-Za-z_][{WC}]*){WS}+struct(?-u:\b)",
                "struct",
            ),
            fixed_rule(
                r"^{WS}*type{WS}+([A-Za-z_][{WC}]*){WS}+interface(?-u:\b)",
                "interface",
            ),
            fixed_rule(r"^{WS}*type{WS}+([A-Za-z_][{WC}]*)(?-u:\b)", "type"),
            fixed_rule(
                r"^{WS}*(?:var|const){WS}+([A-Za-z_][{WC}]*)(?-u:\b)",
                "variable",
            ),
        ]
    })
}

fn rust_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?(?:async{WS}+)?(?:unsafe{WS}+)?(?:const{WS}+)?fn{WS}+([A-Za-z_][{WC}]*)",
                "function",
            ),
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?struct{WS}+([A-Za-z_][{WC}]*)",
                "struct",
            ),
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?enum{WS}+([A-Za-z_][{WC}]*)",
                "enum",
            ),
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?trait{WS}+([A-Za-z_][{WC}]*)",
                "trait",
            ),
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?(?:type|union){WS}+([A-Za-z_][{WC}]*)",
                "type",
            ),
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?mod{WS}+([A-Za-z_][{WC}]*)",
                "module",
            ),
            fixed_rule(
                r"^{WS}*(?:pub(?:\([^)]*\))?{WS}+)?const{WS}+([A-Za-z_][{WC}]*)",
                "constant",
            ),
            fixed_rule(
                r"^{WS}*macro_rules!{WS}*([A-Za-z_][{WC}]*)",
                "macro",
            ),
            fixed_rule(
                r"^{WS}*impl(?:<[^>]*>)?{WS}+(?:[A-Za-z0-9_:<>]+{WS}+for{WS}+)?([A-Za-z_][{WC}]*)",
                "impl",
            ),
        ]
    })
}

fn jvm_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:(?:public|private|protected|static|final|abstract|sealed|open|data|inner|annotation|enum){WS}+)*(?:class|record|interface|enum|object|trait){WS}+([A-Za-z_][{WC}]*)",
                "class",
            ),
            fixed_rule(
                r"^{WS}*(?:(?:public|private|protected|static|final|abstract|override|suspend|inline|operator|infix|tailrec){WS}+)*fun{WS}+(?:<[^>]*>{WS}*)?([A-Za-z_][{WC}]*){WS}*\(",
                "method",
            ),
            fixed_rule(
                r"^{WS}*def{WS}+([A-Za-z_][{WC}]*){WS}*[(:\[]",
                "function",
            ),
            c_excluding_rule(
                r"^{WS}*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default){WS}+)+(?:[{WC}<>\[\],.?]+{WS}+)+([A-Za-z_][{WC}]*){WS}*\(",
                "method",
            ),
        ]
    })
}

fn csharp_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly){WS}+)*(?:class|interface|struct|enum|record|delegate){WS}+([A-Za-z_][{WC}]*)",
                "class",
            ),
            fixed_rule(
                r"^{WS}*(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|new|extern|unsafe|partial){WS}+)+(?:[{WC}<>\[\],.?]+{WS}+)+([A-Za-z_][{WC}]*){WS}*(?:<[^>]*>)?{WS}*\(",
                "method",
            ),
            fixed_rule(
                r"^{WS}*namespace{WS}+([A-Za-z_][{WC}.]*)",
                "namespace",
            ),
        ]
    })
}

fn c_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:typedef{WS}+)?(?:class|struct|union|enum(?:{WS}+class)?){WS}+([A-Za-z_][{WC}]*)",
                "class",
            ),
            fixed_rule(
                r"^{WS}*namespace{WS}+([A-Za-z_][{WC}]*)",
                "namespace",
            ),
            fixed_rule(
                r"^{WS}*#{WS}*define{WS}+([A-Za-z_][{WC}]*)",
                "macro",
            ),
            c_excluding_rule(
                r"^{WS}*(?:[{WC}:<>,*&~]+{WS}+)+([A-Za-z_~][{WC}]*(?:::[{WC}]+)*){WS}*\([^;]*\){WS}*(?:const{WS}*)?(?:noexcept{WS}*)?\{",
                "function",
            ),
        ]
    })
}

fn ruby_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*def{WS}+(?:self\.)?([A-Za-z_][{WC}]*[!?=]?)",
                "method",
            ),
            fixed_rule(
                r"^{WS}*class{WS}+([A-Za-z_][{WC}]*(?:::[A-Za-z_][{WC}]*)*)",
                "class",
            ),
            fixed_rule(
                r"^{WS}*module{WS}+([A-Za-z_][{WC}]*(?:::[A-Za-z_][{WC}]*)*)",
                "module",
            ),
        ]
    })
}

fn php_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:(?:public|private|protected|static|final|abstract){WS}+)*function{WS}+&?{WS}*([A-Za-z_][{WC}]*){WS}*\(",
                "function",
            ),
            fixed_rule(
                r"^{WS}*(?:(?:abstract|final|readonly){WS}+)*(?:class|interface|trait|enum){WS}+([A-Za-z_][{WC}]*)",
                "class",
            ),
        ]
    })
}

fn swift_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:(?:public|private|internal|fileprivate|open|static|class|final|override|mutating|nonmutating|async|convenience|required){WS}+)*func{WS}+([A-Za-z_][{WC}]*)",
                "function",
            ),
            Rule {
                regex: js_regex(
                    r"^{WS}*(?:(?:public|private|internal|fileprivate|open|final){WS}+)*(class|struct|enum|protocol|extension|actor){WS}+([A-Za-z_][{WC}]*)",
                ),
                kind: RuleKind::SwiftDeclaration,
                exclude_c_keywords: false,
                group: 2,
            },
        ]
    })
}

fn dart_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:(?:abstract|base|final|sealed|interface){WS}+)*(?:class|mixin|enum|extension|typedef){WS}+([A-Za-z_][{WC}]*)",
                "class",
            ),
            c_excluding_rule(
                r"^{WS}*(?:(?:static|external|abstract|async|sync|get|set){WS}+)*(?:[{WC}<>?\[\]]+{WS}+)+([A-Za-z_][{WC}]*){WS}*\([^;]*\){WS}*(?:async{WS}*)?\{",
                "method",
            ),
        ]
    })
}

fn elixir_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(r"^{WS}*defmodule{WS}+([A-Za-z_][{WC}.]*)", "module"),
            fixed_rule(r"^{WS}*defp?{WS}+([A-Za-z_][{WC}]*[!?]?)", "function"),
        ]
    })
}

fn erlang_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![fixed_rule(
            r"^{WS}*([a-z][A-Za-z0-9_]*){WS}*\([^)]*\){WS}*(?:when(?-u:\b){DOT}*)?->",
            "function",
        )]
    })
}

fn lua_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![fixed_rule(
            r"^{WS}*(?:local{WS}+)?function{WS}+([A-Za-z_][{WC}.:]*)",
            "function",
        )]
    })
}

fn r_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![fixed_rule(
            r"^{WS}*([A-Za-z_.][{WC}.]*){WS}*(?:<-|=){WS}*function{WS}*\(",
            "function",
        )]
    })
}

fn perl_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(r"^{WS}*sub{WS}+([A-Za-z_][{WC}]*)", "function"),
            fixed_rule(r"^{WS}*package{WS}+([A-Za-z_][{WC}:]*)", "module"),
        ]
    })
}

fn zig_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:pub{WS}+)?(?:export{WS}+)?(?:async{WS}+)?fn{WS}+([A-Za-z_][{WC}]*)",
                "function",
            ),
            fixed_rule(
                r"^{WS}*(?:pub{WS}+)?const{WS}+([A-Za-z_][{WC}]*){WS}*={WS}*(?:struct|enum|union|opaque)(?-u:\b)",
                "type",
            ),
        ]
    })
}

fn nim_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:proc|func|method|iterator|template|macro){WS}+([A-Za-z_][{WC}]*)",
                "function",
            ),
            fixed_rule(r"^{WS}*(?:type|object){WS}+([A-Za-z_][{WC}]*)", "type"),
        ]
    })
}

fn v_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:pub{WS}+)?fn{WS}+(?:\([^)]*\){WS}*)?([A-Za-z_][{WC}]*)",
                "function",
            ),
            fixed_rule(
                r"^{WS}*(?:pub{WS}+)?(?:struct|enum|interface|type){WS}+([A-Za-z_][{WC}]*)",
                "type",
            ),
        ]
    })
}

fn clojure_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*\({WS}*defn-?{WS}+([A-Za-z0-9_!?*+<>/.-]+)",
                "function",
            ),
            fixed_rule(r"^{WS}*\({WS}*def{WS}+([A-Za-z0-9_!?*+<>/.-]+)", "variable"),
            fixed_rule(r"^{WS}*\({WS}*ns{WS}+([A-Za-z0-9_.-]+)", "module"),
        ]
    })
}

fn shell_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            fixed_rule(
                r"^{WS}*(?:function{WS}+)?([A-Za-z_][{WC}-]*){WS}*\(\){WS}*\{?",
                "function",
            ),
            fixed_rule(
                r"^{WS}*function{WS}+([A-Za-z_][{WC}-]*){WS}*(?:\(\))?{WS}*\{?",
                "function",
            ),
        ]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sym(name: &str, kind: &str, line: u32, column: u32, container: Option<&str>) -> LineSymbol {
        LineSymbol {
            name: name.to_string(),
            kind: kind.to_string(),
            line,
            column,
            container: container.map(str::to_string),
            end_line: None,
        }
    }

    #[test]
    fn javascript_family_and_class_methods() {
        let text = r#"import x from "y";
// class Hidden { method() {} }
/* function no() {} */
const s = "class Fake { m() {} }";
const re = /class Fake2 { m() {}/;
class Widget extends Base {
  constructor(a) { this.a = a; }
  /*😀*/run() {}
  async render() {
    if (foo) { bar(); }
  }
  if() {}
  static create = async (x) => x;
  onClick = (e) => e;
}
export default function boot() {
  return 1;
}
const arrow = (a, b) => a + b;
const fn = async function named() {};
interface Shape { }
type Alias<T> = T;
enum Color { Red }
namespace Space {}
class Outer { inner() {} }
"#;
        assert_eq!(
            extract_line_symbols("app.ts", text),
            vec![
                sym("Widget", "class", 6, 7, None),
                sym("constructor", "method", 7, 3, Some("Widget")),
                sym("run", "method", 8, 9, Some("Widget")),
                sym("render", "method", 9, 9, Some("Widget")),
                sym("create", "method", 13, 10, Some("Widget")),
                sym("onClick", "method", 14, 3, Some("Widget")),
                sym("boot", "function", 16, 25, None),
                sym("arrow", "function", 19, 7, None),
                sym("fn", "function", 20, 7, None),
                sym("Shape", "interface", 21, 11, None),
                sym("Alias", "type", 22, 6, None),
                sym("Color", "enum", 23, 6, None),
                sym("Space", "namespace", 24, 11, None),
                sym("Outer", "class", 25, 7, None),
            ]
        );

        let component = r#"<template><div class="fake">x</div></template>
<script>
export default class Page {
  mounted() {}
}
</script>
"#;
        let expected = vec![
            sym("Page", "class", 3, 22, None),
            sym("mounted", "method", 4, 3, Some("Page")),
        ];
        for path in ["page.vue", "page.svelte", "page.astro", "page.tsx"] {
            assert_eq!(
                extract_line_symbols(path, component),
                expected,
                "path {path}"
            );
        }
    }

    #[test]
    fn javascript_masking_keywords_and_regex_literals() {
        let text = r#"// class Commented { m() {} }
/* class Hidden {
   method() {}
} */
const s = "class Fake { m() {} }";
const t = `class Template {
  inside() {}
}`;
const re = /["'`]/;
class Real {
  /*😀*/run() {}
  escaped() {}
}
const div = 1 / 2; class AfterSemicolon {}
const regexAfterReturn = function() { return /class Nope { m() {} }/; };
class Next {
  x = () => {};
  public static async make(a, b) { return a; }
  if() {}
  get() {}
  =bad() {}
}
"#;
        assert_eq!(
            extract_line_symbols("mask.js", text),
            vec![
                sym("Real", "class", 10, 7, None),
                sym("run", "method", 11, 9, Some("Real")),
                sym("escaped", "method", 12, 3, Some("Real")),
                sym("regexAfterReturn", "function", 15, 7, None),
                sym("Next", "class", 16, 7, None),
                sym("x", "method", 17, 3, Some("Next")),
                sym("make", "method", 18, 23, Some("Next")),
                sym("get", "method", 20, 3, Some("Next")),
            ]
        );
    }

    #[test]
    fn python_family() {
        let text = r#"class Outer:
    def method(self):
        pass
    class Inner:
        async def inner_method(self):
            pass
def top():
    pass
# class Commented:
    def after_indent(self):
        pass
class Next:
    def run(self):
        pass
"#;
        assert_eq!(
            extract_line_symbols("worker.py", text),
            vec![
                sym("Outer", "class", 1, 7, None),
                sym("method", "method", 2, 9, Some("Outer")),
                sym("Inner", "class", 4, 11, Some("Outer")),
                sym("inner_method", "method", 5, 19, Some("Inner")),
                sym("top", "function", 7, 5, None),
                sym("after_indent", "function", 10, 9, None),
                sym("Next", "class", 12, 7, None),
                sym("run", "method", 13, 9, Some("Next")),
            ]
        );

        let unicode = "\u{00A0}def unicode_col():\n\tclass Tabs:\n\t\tdef m(self):\n\t\t\tpass\n";
        assert_eq!(
            extract_line_symbols("unicode.py", unicode),
            vec![
                sym("unicode_col", "function", 1, 6, None),
                sym("Tabs", "class", 2, 8, None),
                sym("m", "method", 3, 7, Some("Tabs")),
            ]
        );
    }

    #[test]
    fn go_family() {
        let text = r#"package main
type Server struct {}
type Reader interface {}
type Alias = int
type Named string
var Global = 1
const Limit = 2
func (s *Server) Start() {}
func Run[T any](x T) {}
"#;
        assert_eq!(
            extract_line_symbols("main.go", text),
            vec![
                sym("Server", "struct", 2, 6, None),
                sym("Reader", "interface", 3, 6, None),
                sym("Alias", "type", 4, 6, None),
                sym("Named", "type", 5, 6, None),
                sym("Global", "variable", 6, 5, None),
                sym("Limit", "variable", 7, 7, None),
                sym("Start", "method", 8, 18, None),
                sym("Run", "function", 9, 6, None),
            ]
        );
    }

    #[test]
    fn rust_family() {
        let text = r#"pub struct Foo;
pub(crate) enum Bar {}
trait Baz {}
pub type Alias = i32;
mod inner;
pub const MAX: u32 = 1;
macro_rules! my_macro { () => {} }
impl<T> Foo<T> { pub async fn run(&self) {} }
pub unsafe fn danger() {}
impl Trait for Foo {}
"#;
        assert_eq!(
            extract_line_symbols("lib.rs", text),
            vec![
                sym("Foo", "struct", 1, 12, None),
                sym("Bar", "enum", 2, 17, None),
                sym("Baz", "trait", 3, 7, None),
                sym("Alias", "type", 4, 10, None),
                sym("inner", "module", 5, 5, None),
                sym("MAX", "constant", 6, 11, None),
                sym("my_macro", "macro", 7, 14, None),
                sym("Foo", "impl", 8, 9, None),
                sym("danger", "function", 9, 15, None),
                sym("Foo", "impl", 10, 16, None),
            ]
        );
    }

    #[test]
    fn jvm_and_csharp_families() {
        let java = r#"public class Main {
    public static void main(String[] args) {}
    private int value;
    public String name() {}
}
fun <T> run(x: T) {}
def scalaFunc(x: Int) = x
public int if(int x) {}
"#;
        assert_eq!(
            extract_line_symbols("Main.java", java),
            vec![
                sym("Main", "class", 1, 14, None),
                sym("main", "method", 2, 24, None),
                sym("name", "method", 4, 19, None),
                sym("run", "method", 6, 9, None),
                sym("scalaFunc", "function", 7, 5, None),
            ]
        );

        let csharp = r#"namespace Demo.App {
  public class Service {
    public async Task<int> RunAsync(int x) { return x; }
  }
}
"#;
        assert_eq!(
            extract_line_symbols("Service.cs", csharp),
            vec![
                sym("Demo.App", "namespace", 1, 11, None),
                sym("Service", "class", 2, 16, None),
                sym("RunAsync", "method", 3, 28, None),
            ]
        );
    }

    #[test]
    fn c_family() {
        let text = r#"struct Node { int x; };
typedef struct {
  int y;
} Other;
namespace ns {}
#define MAX_SIZE 10
int compute(int a, int b) {
  return a + b;
}
static const char *name(void) {
  return 0;
}
int if(int x) {
}
"#;
        assert_eq!(
            extract_line_symbols("main.c", text),
            vec![
                sym("Node", "class", 1, 8, None),
                sym("ns", "namespace", 5, 11, None),
                sym("MAX_SIZE", "macro", 6, 9, None),
                sym("compute", "function", 7, 5, None),
            ]
        );
    }

    #[test]
    fn ruby_php_swift_dart_families() {
        let ruby = r#"module Outer
  class Widget::Thing
    def self.build(arg)
    end
    def run!
    end
    def valid?
    end
  end
end
def top_level
end
"#;
        assert_eq!(
            extract_line_symbols("thing.rb", ruby),
            vec![
                sym("Outer", "module", 1, 8, None),
                sym("Widget::Thing", "class", 2, 9, None),
                sym("build", "method", 3, 14, None),
                sym("run!", "method", 5, 9, None),
                sym("valid?", "method", 7, 9, None),
                sym("top_level", "method", 11, 5, None),
            ]
        );

        let php = r#"<?php
class Service {
  public static function make(&$x) {}
  abstract function run();
}
interface Contract {}
"#;
        assert_eq!(
            extract_line_symbols("index.php", php),
            vec![
                sym("Service", "class", 2, 7, None),
                sym("make", "function", 3, 26, None),
                sym("run", "function", 4, 21, None),
                sym("Contract", "class", 6, 11, None),
            ]
        );

        let swift = r#"public class ViewController {
  override func viewDidLoad() {}
  static func make() -> ViewController {}
}
extension ViewController: Protocol {
}
private struct Model {}
"#;
        assert_eq!(
            extract_line_symbols("View.swift", swift),
            vec![
                sym("ViewController", "class", 1, 14, None),
                sym("viewDidLoad", "function", 2, 17, None),
                sym("make", "function", 3, 15, None),
                sym("ViewController", "extension", 5, 11, None),
                sym("Model", "class", 7, 16, None),
            ]
        );

        let dart = r#"abstract class Base {}
class App extends Base {
  static int compute(int x) {
    return x;
  }
  void run() async {
  }
  void if() {
  }
}
"#;
        assert_eq!(
            extract_line_symbols("app.dart", dart),
            vec![
                sym("Base", "class", 1, 16, None),
                sym("App", "class", 2, 7, None),
                sym("compute", "method", 3, 14, None),
                sym("run", "method", 6, 8, None),
            ]
        );
    }

    #[test]
    fn elixir_erlang_lua_r_perl_families() {
        let elixir = r#"defmodule MyApp.Worker do
  def start(x) do
  end
  defp helper?(x) do
  end
end
"#;
        assert_eq!(
            extract_line_symbols("worker.ex", elixir),
            vec![
                sym("MyApp.Worker", "module", 1, 11, None),
                sym("start", "function", 2, 7, None),
                sym("helper?", "function", 4, 8, None),
            ]
        );

        let erlang = r#"-module(demo).
start(Args) ->
    ok.
handle(Event) when is_map(Event) ->
    ok.
"#;
        assert_eq!(
            extract_line_symbols("demo.erl", erlang),
            vec![
                sym("start", "function", 2, 1, None),
                sym("handle", "function", 4, 1, None),
            ]
        );

        let lua = r#"local function helper(x)
end
function M.run(x)
end
function M:foo()
end
"#;
        assert_eq!(
            extract_line_symbols("mod.lua", lua),
            vec![
                sym("helper", "function", 1, 16, None),
                sym("M.run", "function", 3, 10, None),
                sym("M:foo", "function", 5, 10, None),
            ]
        );

        let r = r#"f <- function(x) {
}
g = function(y) {
  y
}
.my.fun <- function() NULL
"#;
        assert_eq!(
            extract_line_symbols("analysis.R", r),
            vec![
                sym("f", "function", 1, 1, None),
                sym("g", "function", 3, 1, None),
                sym(".my.fun", "function", 6, 1, None),
            ]
        );

        let perl = r#"package My::Module;
sub run {
}
sub helper;
"#;
        assert_eq!(
            extract_line_symbols("Module.pm", perl),
            vec![
                sym("My::Module", "module", 1, 9, None),
                sym("run", "function", 2, 5, None),
                sym("helper", "function", 4, 5, None),
            ]
        );
    }

    #[test]
    fn zig_nim_v_clojure_families() {
        let zig = r#"pub fn main() void {}
pub export async fn worker() void {}
pub const Config = struct {
};
const Other = enum { a };
"#;
        assert_eq!(
            extract_line_symbols("main.zig", zig),
            vec![
                sym("main", "function", 1, 8, None),
                sym("worker", "function", 2, 21, None),
                sym("Config", "type", 3, 11, None),
                sym("Other", "type", 5, 7, None),
            ]
        );

        let nim = r#"proc run(x: int) =
type Point = object
object Foo
func helper(): int =
iterator items(): int =
"#;
        assert_eq!(
            extract_line_symbols("mod.nim", nim),
            vec![
                sym("run", "function", 1, 6, None),
                sym("Point", "type", 2, 6, None),
                sym("Foo", "type", 3, 8, None),
                sym("helper", "function", 4, 6, None),
                sym("items", "function", 5, 10, None),
            ]
        );

        let v = r#"pub fn main() {}
fn (mut r Runner) run() {}
pub struct Point {}
interface Shape {}
pub type Alias = int
"#;
        assert_eq!(
            extract_line_symbols("main.v", v),
            vec![
                sym("main", "function", 1, 8, None),
                sym("run", "function", 2, 19, None),
                sym("Point", "type", 3, 12, None),
                sym("Shape", "type", 4, 11, None),
                sym("Alias", "type", 5, 10, None),
            ]
        );

        let clojure = r#"(ns my.app.core)
(defn start [x] x)
(defn- helper [x] x)
(def greeting "hi")
"#;
        assert_eq!(
            extract_line_symbols("core.clj", clojure),
            vec![
                sym("my.app.core", "module", 1, 5, None),
                sym("start", "function", 2, 7, None),
                sym("helper", "function", 3, 8, None),
                sym("greeting", "variable", 4, 6, None),
            ]
        );
    }

    #[test]
    fn shell_family_and_powershell_extensions() {
        let sh = r#"#!/bin/bash
function deploy() {
  echo hi
}
build() {
  true
}
deploy_all () { }
function my-fn {
}
"#;
        assert_eq!(
            extract_line_symbols("deploy.sh", sh),
            vec![
                sym("deploy", "function", 2, 10, None),
                sym("build", "function", 5, 1, None),
                sym("deploy_all", "function", 8, 1, None),
                sym("my-fn", "function", 9, 10, None),
            ]
        );

        let ps = r#"function Get-Thing {
}
function Set-Thing() {
}
"#;
        assert_eq!(
            extract_line_symbols("setup.ps1", ps),
            vec![
                sym("Get-Thing", "function", 1, 10, None),
                sym("Set-Thing", "function", 3, 10, None),
            ]
        );
        assert_eq!(
            extract_line_symbols("module.PSM1", ps),
            extract_line_symbols("setup.ps1", ps)
        );
    }

    #[test]
    fn crlf_and_line_splitting() {
        assert_eq!(
            split_js_lines("a\r\nb\rc\nd\r\r\ne\n"),
            vec!["a", "b\rc", "d\r", "e", ""]
        );
        let crlf = "class C {\r\n  run() {}\r\n}\r\n";
        assert_eq!(
            extract_line_symbols("crlf.js", crlf),
            vec![
                sym("C", "class", 1, 7, None),
                sym("run", "method", 2, 3, Some("C")),
            ]
        );
        let lone_cr = "class A {}\rclass B {}\r\n";
        assert_eq!(
            extract_line_symbols("lone.js", lone_cr),
            vec![sym("A", "class", 1, 7, None)]
        );
    }

    #[test]
    fn extensions_and_unsupported_paths() {
        assert_eq!(language_for_path("src/app.js"), Some("js"));
        assert_eq!(language_for_path("src/app.TS"), Some("js"));
        assert_eq!(language_for_path("src/app.Vue"), Some("js"));
        assert_eq!(language_for_path("script.psm1"), Some("shell"));
        assert_eq!(language_for_path("script.PS1"), Some("shell"));
        assert_eq!(language_for_path("..js"), Some("js"));
        assert_eq!(language_for_path(".js"), None);
        assert_eq!(language_for_path("foo."), None);
        assert_eq!(language_for_path("dir/a.b/c"), None);
        assert_eq!(language_for_path("README"), None);
        assert_eq!(language_for_path("notes.txt"), None);
        assert_eq!(language_for_path(""), None);
        assert_eq!(path_extname("foo."), ".");
        assert_eq!(path_extname(".."), "");
        assert_eq!(path_extname("..."), ".");
        assert_eq!(path_extname(".index.js"), ".js");
        assert_eq!(path_extname("dir/.js"), "");

        for (ext, family) in [
            (".mjs", "js"),
            (".cjs", "js"),
            (".jsx", "js"),
            (".mts", "js"),
            (".cts", "js"),
            (".svelte", "js"),
            (".astro", "js"),
            (".pyi", "python"),
            (".kt", "jvm"),
            (".kts", "jvm"),
            (".scala", "jvm"),
            (".groovy", "jvm"),
            (".gradle", "jvm"),
            (".cc", "c"),
            (".cpp", "c"),
            (".cxx", "c"),
            (".hpp", "c"),
            (".hh", "c"),
            (".exs", "elixir"),
            (".pl", "perl"),
            (".cljs", "clojure"),
            (".bash", "shell"),
            (".zsh", "shell"),
        ] {
            assert_eq!(
                language_for_path(&format!("x{ext}")),
                Some(family),
                "extension {ext}"
            );
        }
        assert_eq!(extract_line_symbols("", "class A {}"), Vec::new());
        assert_eq!(extract_line_symbols("notes.txt", "class A {}"), Vec::new());
        assert_eq!(extract_line_symbols(".js", "class A {}"), Vec::new());
    }

    #[test]
    fn unicode_extension_case_folds_like_javascript() {
        let symbols = extract_line_symbols("a.Kt", "fun hello() {}\n");
        assert!(symbols.iter().any(|symbol| symbol.name == "hello"));
    }

    #[test]
    fn clean_make_and_finalize_helpers() {
        assert_eq!(clean_name("  foo  "), "foo");
        assert_eq!(clean_name(&"a".repeat(200)), "a".repeat(200));
        assert_eq!(clean_name(&"a".repeat(201)), "");
        assert_eq!(clean_name("a\u{1}b"), "");
        assert_eq!(clean_name("a\u{7f}"), "");
        assert_eq!(clean_name("   "), "");
        assert_eq!(clean_name(&"😀".repeat(100)), "😀".repeat(100));
        assert_eq!(clean_name(&"😀".repeat(101)), "");

        assert_eq!(clean_kind("method"), "method");
        assert_eq!(clean_kind("a_b"), "a_b");
        assert_eq!(clean_kind("Function"), "symbol");
        assert_eq!(clean_kind("a_b1"), "symbol");
        assert_eq!(clean_kind("a b"), "symbol");
        assert_eq!(clean_kind(""), "symbol");
        assert_eq!(clean_kind(&"a".repeat(40)), "a".repeat(40));
        assert_eq!(clean_kind(&"a".repeat(41)), "symbol");

        let made = make_symbol(" name ", "method", 3, 9, Some("  "), None).unwrap();
        assert_eq!(made, sym("name", "method", 3, 9, None));
        assert_eq!(
            make_symbol("name", "bad kind", 3, 9, Some(" Box "), Some(3)).unwrap(),
            LineSymbol {
                name: "name".to_string(),
                kind: "symbol".to_string(),
                line: 3,
                column: 9,
                container: Some("Box".to_string()),
                end_line: Some(3),
            }
        );
        assert!(
            make_symbol("name", "method", 3, 9, None, Some(2))
                .unwrap()
                .end_line
                .is_none()
        );
        assert!(make_symbol(&"a".repeat(201), "method", 3, 9, None, None).is_none());

        let duplicate_first = sym("dup", "method", 1, 1, Some("C"));
        let duplicate_second = sym("dup", "function", 1, 1, Some("C"));
        let other = sym("other", "function", 1, 1, None);
        let finalized = finalize(vec![
            duplicate_first.clone(),
            other.clone(),
            duplicate_second,
        ]);
        assert_eq!(finalized, vec![other, duplicate_first]);

        let many: Vec<LineSymbol> = (0..1105)
            .map(|index| sym(&format!("s{index}"), "function", index as u32 + 1, 1, None))
            .collect();
        let capped = finalize(many);
        assert_eq!(capped.len(), 1000);
        assert_eq!(capped.first().unwrap().line, 1);
        assert_eq!(capped.last().unwrap().line, 1000);

        let python = (0..1105)
            .map(|index| format!("def fn{index}():\n"))
            .collect::<String>();
        let extracted = extract_line_symbols("many.py", &python);
        assert_eq!(extracted.len(), 1000);
        assert_eq!(extracted.first().unwrap().name, "fn0");
        assert_eq!(extracted.last().unwrap().name, "fn999");
    }

    #[test]
    fn duplicates_are_deduplicated() {
        let dup = "function dup() {\n}\n";
        assert_eq!(
            extract_line_symbols("dup.sh", dup),
            vec![sym("dup", "function", 1, 10, None)]
        );
    }

    #[test]
    fn non_ascii_columns_use_utf16_units() {
        let text = "class C {\n  /*😀*/run() {}\n}\n";
        assert_eq!(
            extract_line_symbols("wide.js", text),
            vec![
                sym("C", "class", 1, 7, None),
                sym("run", "method", 2, 9, Some("C")),
            ]
        );
    }
}
