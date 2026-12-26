#![forbid(unsafe_code)]
//! Native PowerShell declaration and call scanner.

use crate::ast::{
    AstAnalysisResult, AstLimits, AstRelation, AstSymbol, RootBlock, build_ast_chunks,
    split_text_lines,
};
use regex::Regex;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

const DEFAULT_MAX_RELATIONS_PER_FILE: usize = 2000;
const DEFAULT_MAX_CALLER_LENGTH: usize = 300;
const DEFAULT_MAX_IMPORT_TARGET_LENGTH: usize = 300;
const FALLBACK_MAX_SYMBOLS_PER_FILE: usize = 1000;
const FALLBACK_MAX_NAME_LENGTH: usize = 200;

const KEYWORDS: &[&str] = &[
    "begin",
    "break",
    "catch",
    "class",
    "continue",
    "data",
    "do",
    "dynamicparam",
    "else",
    "elseif",
    "end",
    "enum",
    "exit",
    "filter",
    "finally",
    "for",
    "foreach",
    "from",
    "function",
    "if",
    "in",
    "param",
    "process",
    "return",
    "switch",
    "throw",
    "trap",
    "try",
    "until",
    "using",
    "while",
    "workflow",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PowerShellResult {
    pub symbols: Vec<AstSymbol>,
    pub root_blocks: Vec<RootBlock>,
    pub relations: Vec<AstRelation>,
}

struct LimitValues {
    max_symbols_per_file: usize,
    max_name_length: usize,
    max_relations_per_file: usize,
    max_caller_length: usize,
    max_import_target_length: usize,
}

fn limit_values(limits: &AstLimits) -> LimitValues {
    LimitValues {
        max_symbols_per_file: positive_limit(
            limits.max_symbols_per_file,
            FALLBACK_MAX_SYMBOLS_PER_FILE,
        ),
        max_name_length: positive_limit(limits.max_name_length, FALLBACK_MAX_NAME_LENGTH),
        max_relations_per_file: positive_limit(
            limits.max_relations_per_file,
            DEFAULT_MAX_RELATIONS_PER_FILE,
        ),
        max_caller_length: positive_limit(limits.max_caller_length, DEFAULT_MAX_CALLER_LENGTH),
        max_import_target_length: positive_limit(
            limits.max_import_target_length,
            DEFAULT_MAX_IMPORT_TARGET_LENGTH,
        ),
    }
}

fn positive_limit(value: usize, fallback: usize) -> usize {
    if value >= 1 { value } else { fallback }
}

#[derive(Debug, Clone)]
struct Declaration {
    name: String,
    kind: &'static str,
    line: usize,
    column: usize,
    start_line: usize,
    end_line: usize,
    start_offset: usize,
    end_offset: usize,
    open_index: usize,
    close_index: Option<usize>,
    parent: Option<usize>,
    qualified: String,
    container: Option<String>,
}

struct DeclarationMatch {
    keyword: &'static str,
    raw_name: String,
    match_index: usize,
    match_end: usize,
    name_offset: usize,
}

struct Candidate {
    keyword: &'static str,
    name: String,
    raw_name_len: usize,
    match_index: usize,
    name_offset: usize,
}

struct PairMatches {
    forward: HashMap<usize, usize>,
    backward: HashMap<usize, usize>,
}

struct PowerShellPairs {
    brace: PairMatches,
    paren: PairMatches,
}

#[derive(Debug, Clone, Copy)]
struct Position {
    line: usize,
    column: usize,
}

#[derive(Debug, Clone)]
struct SymbolRecord {
    name: String,
    kind: String,
    line: usize,
    column: usize,
    start_line: usize,
    end_line: usize,
    container: Option<String>,
}

/// Analyze PowerShell text without a Tree-sitter grammar.
pub fn extract_powershell(text: &str, limits: &AstLimits) -> PowerShellResult {
    let source: Vec<u16> = text.encode_utf16().collect();
    let masked = mask_powershell(&source);
    let starts = line_starts_for(&source);
    let last_line = last_line_number(&source, &starts);
    let pairs = PowerShellPairs {
        brace: match_pairs(&masked, b'{' as u16, b'}' as u16),
        paren: match_pairs(&masked, b'(' as u16, b')' as u16),
    };
    let declarations = collect_declarations(&masked, &starts, last_line, &pairs, limits);
    let ordered = order_declarations(declarations, limits);
    let (symbols, root_blocks) = build_output(&ordered, limits);
    let relations = extract_calls(&source, &masked, &starts, &ordered, limits);
    PowerShellResult {
        symbols,
        root_blocks,
        relations,
    }
}

/// Analyze one PowerShell document and build its AST-aligned chunks.
pub fn extract_powershell_document(
    text: &str,
    rel_path: &str,
    limits: &AstLimits,
) -> AstAnalysisResult {
    let PowerShellResult {
        symbols,
        root_blocks,
        relations,
    } = extract_powershell(text, limits);
    let lines = split_text_lines(text);
    let chunks = build_ast_chunks(&lines, rel_path, &root_blocks, limits);
    AstAnalysisResult {
        symbols,
        chunks,
        relations,
    }
}

fn is_js_whitespace(unit: u16) -> bool {
    matches!(
        unit,
        0x0009 | 0x000A | 0x000B | 0x000C | 0x000D | 0x0020 | 0x00A0 | 0x1680 | 0x2000
            ..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF
    )
}

fn is_js_whitespace_char(ch: char) -> bool {
    let code = ch as u32;
    code <= 0xFFFF && is_js_whitespace(code as u16)
}

fn unit_at(units: &[u16], index: usize) -> Option<u16> {
    units.get(index).copied()
}

fn units_to_string(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn is_ascii_letter(unit: u16) -> bool {
    unit < 0x80 && (unit as u8).is_ascii_alphabetic()
}

fn is_ascii_digit(unit: u16) -> bool {
    unit < 0x80 && (unit as u8).is_ascii_digit()
}

fn is_word_part_unit(unit: u16) -> bool {
    is_ascii_letter(unit) || is_ascii_digit(unit) || unit == b'_' as u16 || unit == b'-' as u16
}

fn is_word_start_unit(unit: u16) -> bool {
    is_ascii_letter(unit) || unit == b'_' as u16
}

fn is_ascii_alnum(unit: u16) -> bool {
    is_ascii_letter(unit) || is_ascii_digit(unit)
}

fn is_ascii_alnum_or_underscore(unit: u16) -> bool {
    is_ascii_alnum(unit) || unit == b'_' as u16
}

fn clean_name(value: &str, max_length: usize) -> String {
    let trimmed = value.trim_matches(is_js_whitespace_char);
    if trimmed.is_empty() || trimmed.encode_utf16().count() > max_length {
        return String::new();
    }
    if trimmed.chars().any(|ch| {
        let code = ch as u32;
        code <= 0x001F || code == 0x007F
    }) {
        return String::new();
    }
    trimmed.to_string()
}

fn line_starts_for(text: &[u16]) -> Vec<usize> {
    let mut starts = vec![0];
    for (index, &unit) in text.iter().enumerate() {
        if unit == b'\n' as u16 {
            starts.push(index + 1);
        }
    }
    starts
}

fn position_at(starts: &[usize], offset: usize) -> Position {
    let mut low: isize = 0;
    let mut high: isize = starts.len() as isize - 1;
    while low <= high {
        let middle = (low + high) >> 1;
        if starts[middle as usize] <= offset {
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }
    let line = (high + 1).max(1) as usize;
    let column = (offset as isize - starts[line - 1] as isize + 1).max(1) as usize;
    Position { line, column }
}

fn last_line_number(text: &[u16], starts: &[usize]) -> usize {
    let trailing_newline = starts.len() > 1
        && text
            .last()
            .is_some_and(|&unit| unit == b'\r' as u16 || unit == b'\n' as u16);
    (starts.len() - usize::from(trailing_newline)).max(1)
}

fn is_comment_start(text: &[u16], index: usize) -> bool {
    if index == 0 {
        return true;
    }
    let previous = text[index - 1];
    !(is_ascii_alnum_or_underscore(previous)
        || previous == b'$' as u16
        || previous == b'.' as u16
        || previous == b'-' as u16
        || previous == b'/' as u16
        || previous == b':' as u16)
}

fn is_here_string_start(text: &[u16], index: usize) -> bool {
    if unit_at(text, index) != Some(b'@' as u16) {
        return false;
    }
    match unit_at(text, index + 1) {
        Some(unit) if unit == b'\'' as u16 || unit == b'"' as u16 => {}
        _ => return false,
    }
    if index > 0 && is_ascii_alnum_or_underscore(text[index - 1]) {
        return false;
    }
    if index > 0 && text[index - 1] == b'$' as u16 {
        return false;
    }
    let mut cursor = index + 2;
    while cursor < text.len() && (text[cursor] == b' ' as u16 || text[cursor] == b'\t' as u16) {
        cursor += 1;
    }
    matches!(
        unit_at(text, cursor),
        Some(unit) if unit == b'\n' as u16 || unit == b'\r' as u16
    )
}

fn skip_single_quoted(text: &[u16], index: usize) -> usize {
    let mut cursor = index + 1;
    while cursor < text.len() {
        if text[cursor] == b'\'' as u16 {
            if unit_at(text, cursor + 1) == Some(b'\'' as u16) {
                cursor += 2;
                continue;
            }
            return cursor + 1;
        }
        cursor += 1;
    }
    text.len()
}

/// What the current place is in. `SubExpression` is a `$( )` inside a string.
#[derive(Clone, Copy, PartialEq)]
enum MaskFrame {
    DoubleString,
    HereString,
    SubExpression { paren_depth: usize },
}

fn find_hash_close(text: &[u16], from: usize) -> Option<usize> {
    let mut cursor = from;
    while cursor + 1 < text.len() {
        if text[cursor] == b'#' as u16 && text[cursor + 1] == b'>' as u16 {
            return Some(cursor);
        }
        cursor += 1;
    }
    None
}

fn skip_braced_variable(text: &[u16], index: usize) -> usize {
    let mut cursor = index + 2;
    while cursor < text.len() {
        if text[cursor] == b'}' as u16 {
            return cursor + 1;
        }
        if text[cursor] == b'\n' as u16 || text[cursor] == b'\r' as u16 {
            return cursor;
        }
        cursor += 1;
    }
    text.len()
}

fn skip_single_quoted_here_string(text: &[u16], index: usize) -> usize {
    let mut cursor = index + 2;
    while cursor + 2 < text.len() {
        if text[cursor] == b'\n' as u16
            && text[cursor + 1] == b'\'' as u16
            && text[cursor + 2] == b'@' as u16
        {
            return cursor + 3;
        }
        cursor += 1;
    }
    text.len()
}

fn is_line_end(text: &[u16], index: usize) -> bool {
    matches!(unit_at(text, index), Some(unit) if unit == b'\n' as u16 || unit == b'\r' as u16)
}

/// Blanks everything but line ends, and returns `end`.
fn blank(chars: &mut [u16], start: usize, end: usize) -> usize {
    let last = end.min(chars.len());
    for slot in &mut chars[start..last] {
        if *slot != b'\n' as u16 && *slot != b'\r' as u16 {
            *slot = b' ' as u16;
        }
    }
    end
}

/// The text with comments and strings blanked out. Code in `$( )` inside a string stays, because it runs.
fn mask_powershell(text: &[u16]) -> Vec<u16> {
    let length = text.len();
    let mut chars = text.to_vec();
    let mut open: Vec<MaskFrame> = Vec::new();
    let mut outer_start = 0usize;
    let mut cursor = 0usize;
    while cursor < length {
        let ch = text[cursor];
        let next = unit_at(text, cursor + 1);
        let inside = open.last().copied();
        if let Some(frame @ (MaskFrame::DoubleString | MaskFrame::HereString)) = inside {
            let is_here = frame == MaskFrame::HereString;
            let closes = ch == b'"' as u16
                && if is_here {
                    next == Some(b'@' as u16) && text[cursor - 1] == b'\n' as u16
                } else {
                    next != Some(b'"' as u16)
                };
            if closes {
                cursor = blank(&mut chars, cursor, cursor + if is_here { 2 } else { 1 });
                open.pop();
            } else if ch == b'$' as u16 && next == Some(b'(' as u16) {
                cursor += 2;
                open.push(MaskFrame::SubExpression { paren_depth: 1 });
            } else {
                let is_pair = (ch == b'`' as u16 && !is_line_end(text, cursor + 1))
                    || (ch == b'"' as u16 && !is_here);
                cursor = blank(&mut chars, cursor, cursor + if is_pair { 2 } else { 1 });
            }
            continue;
        }
        let is_here_string = ch == b'@' as u16 && is_here_string_start(text, cursor);
        if ch == b'#' as u16 && is_comment_start(text, cursor) {
            let mut end = cursor + 1;
            while end < length && !is_line_end(text, end) {
                end += 1;
            }
            cursor = blank(&mut chars, cursor, end);
        } else if ch == b'<' as u16 && next == Some(b'#' as u16) {
            let end = find_hash_close(text, cursor + 2).map_or(length, |close| close + 2);
            cursor = blank(&mut chars, cursor, end);
        } else if is_here_string && next == Some(b'\'' as u16) {
            let end = skip_single_quoted_here_string(text, cursor);
            cursor = blank(&mut chars, cursor, end);
        } else if ch == b'\'' as u16 {
            let end = skip_single_quoted(text, cursor);
            cursor = blank(&mut chars, cursor, end);
        } else if is_here_string || ch == b'"' as u16 {
            if open.is_empty() {
                outer_start = cursor;
            }
            open.push(if is_here_string {
                MaskFrame::HereString
            } else {
                MaskFrame::DoubleString
            });
            cursor = blank(
                &mut chars,
                cursor,
                cursor + if is_here_string { 2 } else { 1 },
            );
        } else if ch == b'`' as u16 {
            let end = cursor + if is_line_end(text, cursor + 1) { 1 } else { 2 };
            cursor = blank(&mut chars, cursor, end);
        } else if ch == b'$' as u16 && next == Some(b'{' as u16) {
            let end = skip_braced_variable(text, cursor).max(cursor + 1);
            cursor = blank(&mut chars, cursor, end);
        } else {
            if let Some(MaskFrame::SubExpression { paren_depth }) = open.last_mut() {
                if ch == b'(' as u16 {
                    *paren_depth += 1;
                } else if ch == b')' as u16 {
                    *paren_depth -= 1;
                    if *paren_depth == 0 {
                        open.pop();
                    }
                }
            }
            cursor += 1;
        }
    }
    // Without its end, nothing after the first quote can be told apart from text.
    if !open.is_empty() {
        blank(&mut chars, outer_start, length);
    }
    chars
}

fn match_pairs(text: &[u16], open_char: u16, close_char: u16) -> PairMatches {
    let mut forward = HashMap::new();
    let mut backward = HashMap::new();
    let mut stack = Vec::new();
    for (index, &unit) in text.iter().enumerate() {
        if unit == open_char {
            stack.push(index);
        } else if unit == close_char
            && let Some(open) = stack.pop()
        {
            forward.insert(open, index);
            backward.insert(index, open);
        }
    }
    PairMatches { forward, backward }
}

fn in_command_position(masked: &[u16], index: usize) -> bool {
    let mut cursor = index as isize - 1;
    while cursor >= 0 {
        let unit = masked[cursor as usize];
        if unit == b' ' as u16 || unit == b'\t' as u16 || unit == b'\r' as u16 {
            cursor -= 1;
        } else {
            break;
        }
    }
    if cursor < 0 || masked[cursor as usize] == b'\n' as u16 {
        return true;
    }
    matches!(
        masked[cursor as usize],
        unit if unit == b';' as u16
            || unit == b'{' as u16
            || unit == b'}' as u16
            || unit == b'|' as u16
            || unit == b'(' as u16
            || unit == b'&' as u16
            || unit == b'=' as u16
    )
}

fn declaration_kind(keyword: &str) -> &'static str {
    match keyword {
        "class" => "class",
        "enum" => "enum",
        _ => "function",
    }
}

fn skip_whitespace(masked: &[u16], index: usize) -> usize {
    let mut cursor = index;
    while cursor < masked.len() && is_js_whitespace(masked[cursor]) {
        cursor += 1;
    }
    cursor
}

fn is_class_header_unit(unit: u16) -> bool {
    is_ascii_alnum(unit)
        || unit == b'_' as u16
        || unit == b'.' as u16
        || unit == b'[' as u16
        || unit == b']' as u16
        || unit == b',' as u16
        || is_js_whitespace(unit)
}

fn is_enum_type_unit(unit: u16) -> bool {
    is_ascii_alnum(unit) || unit == b'_' as u16 || unit == b'.' as u16
}

fn find_body_open(
    masked: &[u16],
    keyword: &str,
    start: usize,
    pairs: &PowerShellPairs,
) -> Option<usize> {
    let mut cursor = skip_whitespace(masked, start);
    if matches!(keyword, "function" | "filter" | "workflow") {
        if unit_at(masked, cursor) == Some(b'(' as u16) {
            let close = *pairs.paren.forward.get(&cursor)?;
            cursor = skip_whitespace(masked, close + 1);
        }
        return (unit_at(masked, cursor) == Some(b'{' as u16)).then_some(cursor);
    }
    if keyword == "class" {
        if unit_at(masked, cursor) == Some(b':' as u16) {
            cursor = skip_whitespace(masked, cursor + 1);
            let list_start = cursor;
            while cursor < masked.len() && is_class_header_unit(masked[cursor]) {
                cursor += 1;
            }
            if !masked[list_start..cursor]
                .iter()
                .any(|&unit| is_ascii_alnum_or_underscore(unit))
            {
                return None;
            }
            cursor = skip_whitespace(masked, cursor);
        }
        return (unit_at(masked, cursor) == Some(b'{' as u16)).then_some(cursor);
    }
    if keyword == "enum" {
        if unit_at(masked, cursor) == Some(b':' as u16) {
            cursor = skip_whitespace(masked, cursor + 1);
            let type_start = cursor;
            while cursor < masked.len() && is_enum_type_unit(masked[cursor]) {
                cursor += 1;
            }
            if cursor == type_start {
                return None;
            }
            cursor = skip_whitespace(masked, cursor);
        }
        return (unit_at(masked, cursor) == Some(b'{' as u16)).then_some(cursor);
    }
    None
}

fn is_method_name_unit(unit: u16) -> bool {
    is_ascii_alnum(unit) || unit == b'_' as u16 || unit == b'-' as u16
}

fn is_keyword(lower: &str) -> bool {
    KEYWORDS.contains(&lower)
}

fn method_at_brace(
    masked: &[u16],
    brace_index: usize,
    pairs: &PowerShellPairs,
) -> Option<(String, usize)> {
    let mut before = brace_index as isize - 1;
    while before >= 0 && is_js_whitespace(masked[before as usize]) {
        before -= 1;
    }
    while before >= 0 && masked[before as usize] == b')' as u16 {
        let open_paren = *pairs.paren.backward.get(&(before as usize))?;
        let mut cursor = open_paren as isize - 1;
        while cursor >= 0 && is_js_whitespace(masked[cursor as usize]) {
            cursor -= 1;
        }
        let name_end = cursor + 1;
        while cursor >= 0 && is_method_name_unit(masked[cursor as usize]) {
            cursor -= 1;
        }
        let name_offset = cursor + 1;
        if name_offset >= name_end {
            return None;
        }
        let name_units = &masked[name_offset as usize..name_end as usize];
        let name = units_to_string(name_units);
        let mut colon = name_offset - 1;
        while colon >= 0 && is_js_whitespace(masked[colon as usize]) {
            colon -= 1;
        }
        if colon >= 0 && masked[colon as usize] == b':' as u16 && name.eq_ignore_ascii_case("base")
        {
            before = colon - 1;
            while before >= 0 && is_js_whitespace(masked[before as usize]) {
                before -= 1;
            }
            continue;
        }
        let valid_start = !name_units.is_empty()
            && (is_ascii_letter(name_units[0]) || name_units[0] == b'_' as u16);
        if !valid_start || !name_units.iter().all(|&unit| is_method_name_unit(unit)) {
            return None;
        }
        if is_keyword(&name.to_ascii_lowercase()) {
            return None;
        }
        return Some((name, name_offset as usize));
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn collect_class_methods(
    masked: &[u16],
    starts: &[usize],
    last_line: usize,
    from: usize,
    limit: usize,
    pairs: &PowerShellPairs,
    declarations: &mut Vec<Declaration>,
    raw_limit: usize,
    name_max: usize,
) {
    let mut cursor = from;
    while cursor < limit && declarations.len() < raw_limit {
        let unit = masked[cursor];
        if unit == b'{' as u16 {
            let method = method_at_brace(masked, cursor, pairs);
            let close = pairs.brace.forward.get(&cursor).copied();
            if let Some((raw_name, name_offset)) = method {
                let name = clean_name(&raw_name, name_max);
                if !name.is_empty() {
                    let position = position_at(starts, name_offset);
                    let end_line = match close {
                        Some(close_index) => position_at(starts, close_index).line,
                        None => last_line,
                    };
                    let end_offset = match close {
                        Some(close_index) => close_index,
                        None => name_offset.max(masked.len().saturating_sub(1)),
                    };
                    declarations.push(Declaration {
                        name,
                        kind: "method",
                        line: position.line,
                        column: position.column,
                        start_line: position.line,
                        end_line: position.line.max(end_line),
                        start_offset: name_offset,
                        end_offset,
                        open_index: cursor,
                        close_index: close,
                        parent: None,
                        qualified: String::new(),
                        container: None,
                    });
                }
            }
            cursor = match close {
                Some(close_index) => close_index + 1,
                None => limit,
            };
            continue;
        }
        cursor += 1;
    }
}

fn starts_with_keyword(units: &[u16], pos: usize, keyword: &str) -> bool {
    if pos + keyword.len() > units.len() {
        return false;
    }
    keyword.bytes().enumerate().all(|(offset, byte)| {
        let unit = units[pos + offset];
        unit < 128 && (unit as u8).eq_ignore_ascii_case(&byte)
    })
}

fn is_lookbehind_forbidden(unit: u16) -> bool {
    is_ascii_alnum_or_underscore(unit)
        || unit == b'$' as u16
        || unit == b'.' as u16
        || unit == b':' as u16
        || unit == b'-' as u16
}

fn is_declaration_whitespace(unit: u16) -> bool {
    unit == b' ' as u16 || unit == b'\t' as u16 || unit == b'\r' as u16 || unit == b'\n' as u16
}

fn scope_prefix_end(units: &[u16], cursor: usize) -> Option<usize> {
    for scope in ["global", "script", "local", "private", "using"] {
        if starts_with_keyword(units, cursor, scope)
            && unit_at(units, cursor + scope.len()) == Some(b':' as u16)
        {
            return Some(cursor + scope.len() + 1);
        }
    }
    None
}

fn match_declaration_name(units: &[u16], start: usize, dotted: bool) -> Option<usize> {
    let first = unit_at(units, start)?;
    if !is_word_start_unit(first) {
        return None;
    }
    let mut cursor = start + 1;
    while cursor < units.len() && is_word_part_unit(units[cursor]) {
        cursor += 1;
    }
    if dotted {
        loop {
            if unit_at(units, cursor) != Some(b'.' as u16) {
                break;
            }
            let next = cursor + 1;
            if next >= units.len() || !is_word_part_unit(units[next]) {
                break;
            }
            cursor = next + 1;
            while cursor < units.len() && is_word_part_unit(units[cursor]) {
                cursor += 1;
            }
        }
    }
    Some(cursor)
}

fn match_keyword_declaration(
    units: &[u16],
    pos: usize,
    keyword: &'static str,
    dotted: bool,
) -> Option<DeclarationMatch> {
    if !starts_with_keyword(units, pos, keyword) {
        return None;
    }
    let mut cursor = pos + keyword.len();
    let whitespace_start = cursor;
    while cursor < units.len() && is_declaration_whitespace(units[cursor]) {
        cursor += 1;
    }
    if cursor == whitespace_start {
        return None;
    }
    let after_whitespace = cursor;
    let mut name_range: Option<(usize, usize)> = None;
    if let Some(scope_end) = scope_prefix_end(units, after_whitespace)
        && let Some(end) = match_declaration_name(units, scope_end, dotted)
    {
        name_range = Some((scope_end, end));
    }
    if name_range.is_none()
        && let Some(end) = match_declaration_name(units, after_whitespace, dotted)
    {
        name_range = Some((after_whitespace, end));
    }
    let (name_start, name_end) = name_range?;
    Some(DeclarationMatch {
        keyword,
        raw_name: units_to_string(&units[name_start..name_end]),
        match_index: pos,
        match_end: name_end,
        name_offset: name_start,
    })
}

fn next_declaration_match(units: &[u16], from: usize) -> Option<DeclarationMatch> {
    let mut pos = from;
    while pos < units.len() {
        if pos == 0 || !is_lookbehind_forbidden(units[pos - 1]) {
            for (keyword, dotted) in [
                ("function", true),
                ("filter", true),
                ("workflow", true),
                ("class", false),
                ("enum", false),
            ] {
                if starts_with_keyword(units, pos, keyword)
                    && let Some(found) = match_keyword_declaration(units, pos, keyword, dotted)
                {
                    return Some(found);
                }
            }
        }
        pos += 1;
    }
    None
}

fn collect_declarations(
    masked: &[u16],
    starts: &[usize],
    last_line: usize,
    pairs: &PowerShellPairs,
    limits: &AstLimits,
) -> Vec<Declaration> {
    let resolved = limit_values(limits);
    let name_max = resolved.max_name_length;
    let raw_limit = resolved.max_symbols_per_file.saturating_mul(2);
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut search_pos = 0usize;
    while candidates.len() < raw_limit {
        let Some(found) = next_declaration_match(masked, search_pos) else {
            break;
        };
        search_pos = found.match_end;
        if !in_command_position(masked, found.match_index) {
            continue;
        }
        let name = clean_name(&found.raw_name, name_max);
        if name.is_empty() {
            continue;
        }
        candidates.push(Candidate {
            keyword: found.keyword,
            name,
            raw_name_len: found.match_end - found.name_offset,
            match_index: found.match_index,
            name_offset: found.name_offset,
        });
    }
    let mut declarations: Vec<Declaration> = Vec::new();
    for candidate in &candidates {
        if declarations.len() >= raw_limit {
            break;
        }
        let header_start = candidate.name_offset + candidate.raw_name_len;
        let Some(open_index) = find_body_open(masked, candidate.keyword, header_start, pairs)
        else {
            continue;
        };
        let close_index = pairs.brace.forward.get(&open_index).copied();
        let name_position = position_at(starts, candidate.name_offset);
        let start_line = position_at(starts, candidate.match_index).line;
        let (end_line, end_offset) = match close_index {
            Some(close_index) => (position_at(starts, close_index).line, close_index),
            None => (
                last_line,
                candidate.name_offset.max(masked.len().saturating_sub(1)),
            ),
        };
        declarations.push(Declaration {
            name: candidate.name.clone(),
            kind: declaration_kind(candidate.keyword),
            line: name_position.line,
            column: name_position.column,
            start_line: start_line.min(name_position.line),
            end_line: name_position.line.max(end_line),
            start_offset: candidate.match_index,
            end_offset,
            open_index,
            close_index,
            parent: None,
            qualified: String::new(),
            container: None,
        });
    }
    let class_indices: Vec<usize> = declarations
        .iter()
        .enumerate()
        .filter(|(_, declaration)| declaration.kind == "class")
        .map(|(index, _)| index)
        .collect();
    for index in class_indices {
        if declarations.len() >= raw_limit {
            break;
        }
        let open_index = declarations[index].open_index;
        let close_index = declarations[index].close_index;
        let body_limit = close_index.unwrap_or(masked.len());
        collect_class_methods(
            masked,
            starts,
            last_line,
            open_index + 1,
            body_limit,
            pairs,
            &mut declarations,
            raw_limit,
            name_max,
        );
    }
    declarations
}

fn locale_compare(left: &str, right: &str) -> Ordering {
    let left_lower = left.to_lowercase();
    let right_lower = right.to_lowercase();
    let primary = left_lower.cmp(&right_lower);
    if primary != Ordering::Equal {
        return primary;
    }
    for (left_char, right_char) in left.chars().zip(right.chars()) {
        if left_char != right_char {
            return if left_char.is_lowercase() {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
    }
    left.chars().count().cmp(&right.chars().count())
}

fn order_declarations(mut declarations: Vec<Declaration>, limits: &AstLimits) -> Vec<Declaration> {
    let resolved = limit_values(limits);
    let raw_limit = resolved.max_symbols_per_file.saturating_mul(2);
    if declarations.len() > raw_limit {
        declarations.truncate(raw_limit);
    }
    declarations.sort_by(|left, right| {
        left.start_offset
            .cmp(&right.start_offset)
            .then_with(|| right.end_offset.cmp(&left.end_offset))
            .then_with(|| locale_compare(left.kind, right.kind))
            .then_with(|| locale_compare(&left.name, &right.name))
    });
    let mut stack: Vec<usize> = Vec::new();
    let mut qualified_names: Vec<String> = Vec::with_capacity(declarations.len());
    for index in 0..declarations.len() {
        let start_offset = declarations[index].start_offset;
        let end_offset = declarations[index].end_offset;
        while let Some(&top_index) = stack.last() {
            let top = &declarations[top_index];
            if top.start_offset <= start_offset
                && end_offset <= top.end_offset
                && top_index != index
            {
                break;
            }
            stack.pop();
        }
        let parent = stack.last().copied();
        let name = declarations[index].name.clone();
        let qualified = match parent {
            Some(parent_index) => {
                let parent_qualified = &qualified_names[parent_index];
                format!("{parent_qualified}.{name}")
            }
            None => name,
        };
        let container = parent.map(|parent_index| declarations[parent_index].name.clone());
        qualified_names.push(qualified.clone());
        declarations[index].parent = parent;
        declarations[index].qualified = qualified;
        declarations[index].container = container;
        stack.push(index);
    }
    declarations
}

fn finalize_symbols(raw_symbols: Vec<SymbolRecord>, max_symbols: usize) -> Vec<AstSymbol> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut unique: Vec<SymbolRecord> = Vec::new();
    for symbol in raw_symbols {
        let line = symbol.line;
        let column = symbol.column;
        let container = symbol.container.as_deref().unwrap_or("");
        let name = &symbol.name;
        let key = format!("{line}:{column}:{container}:{name}");
        if seen.insert(key) {
            unique.push(symbol);
        }
    }
    unique.sort_by(|left, right| {
        left.line
            .cmp(&right.line)
            .then_with(|| left.column.cmp(&right.column))
            .then_with(|| locale_compare(&left.kind, &right.kind))
            .then_with(|| locale_compare(&left.name, &right.name))
    });
    unique.truncate(max_symbols);
    unique
        .into_iter()
        .map(|symbol| AstSymbol {
            name: symbol.name,
            kind: symbol.kind,
            line: symbol.line as u32,
            column: symbol.column as u32,
            start_line: symbol.start_line as u32,
            end_line: symbol.end_line as u32,
            container: symbol.container,
        })
        .collect()
}

fn build_output(ordered: &[Declaration], limits: &AstLimits) -> (Vec<AstSymbol>, Vec<RootBlock>) {
    let resolved = limit_values(limits);
    let mut children_by_parent: Vec<Vec<usize>> = vec![Vec::new(); ordered.len()];
    let mut root_indices: Vec<usize> = Vec::new();
    for (index, declaration) in ordered.iter().enumerate() {
        match declaration.parent {
            Some(parent) if parent < ordered.len() && parent != index => {
                children_by_parent[parent].push(index);
            }
            _ => root_indices.push(index),
        }
    }
    let mut built: Vec<Option<RootBlock>> = (0..ordered.len()).map(|_| None).collect();
    let mut stack: Vec<(usize, bool)> = Vec::new();
    let root_blocks: Vec<RootBlock> = root_indices
        .into_iter()
        .map(|index| build_root_block(index, ordered, &children_by_parent, &mut built, &mut stack))
        .collect();
    let raw_symbols: Vec<SymbolRecord> = ordered
        .iter()
        .map(|declaration| SymbolRecord {
            name: declaration.name.clone(),
            kind: declaration.kind.to_string(),
            line: declaration.line,
            column: declaration.column,
            start_line: declaration.start_line.min(declaration.line),
            end_line: declaration.line.max(declaration.end_line),
            container: declaration.container.clone(),
        })
        .collect();
    let symbols = finalize_symbols(raw_symbols, resolved.max_symbols_per_file);
    (symbols, root_blocks)
}

fn build_root_block(
    index: usize,
    ordered: &[Declaration],
    children_by_parent: &[Vec<usize>],
    built: &mut [Option<RootBlock>],
    stack: &mut Vec<(usize, bool)>,
) -> RootBlock {
    stack.push((index, false));
    while let Some((current, children_built)) = stack.pop() {
        if children_built {
            let declaration = &ordered[current];
            let children = children_by_parent[current]
                .iter()
                .filter_map(|&child| built[child].take())
                .collect();
            built[current] = Some(RootBlock {
                start_line: declaration.start_line as u32,
                end_line: declaration.end_line as u32,
                symbol_name: Some(declaration.name.clone()),
                kind: Some(declaration.kind.to_string()),
                children,
            });
        } else {
            stack.push((current, true));
            for &child in children_by_parent[current].iter().rev() {
                stack.push((child, false));
            }
        }
    }
    built[index].take().expect("root block was built")
}

fn word_end(masked: &[u16], start: usize) -> usize {
    let mut cursor = start;
    while cursor < masked.len() {
        if is_word_part_unit(masked[cursor]) {
            cursor += 1;
            continue;
        }
        if masked[cursor] == b'.' as u16
            && unit_at(masked, cursor + 1).is_some_and(is_word_part_unit)
        {
            cursor += 1;
            continue;
        }
        break;
    }
    cursor
}

fn skip_variable_token(masked: &[u16], index: usize) -> usize {
    let mut cursor = index + 1;
    if cursor >= masked.len() {
        return cursor;
    }
    let unit = masked[cursor];
    if unit == b'?' as u16 || unit == b'$' as u16 || unit == b'^' as u16 {
        return cursor + 1;
    }
    while cursor < masked.len()
        && (is_ascii_alnum(masked[cursor])
            || masked[cursor] == b'_' as u16
            || masked[cursor] == b':' as u16)
    {
        cursor += 1;
    }
    cursor
}

fn skip_parameter_token(masked: &[u16], index: usize) -> usize {
    let mut cursor = index + 1;
    while cursor < masked.len() && is_method_name_unit(masked[cursor]) {
        cursor += 1;
    }
    cursor
}

fn skip_number_token(masked: &[u16], index: usize) -> usize {
    let mut cursor = index + 1;
    while cursor < masked.len()
        && (is_ascii_alnum(masked[cursor])
            || masked[cursor] == b'_' as u16
            || masked[cursor] == b'.' as u16)
    {
        cursor += 1;
    }
    cursor
}

fn caller_at(declarations: &[Declaration], offset: usize) -> Option<&Declaration> {
    let mut best: Option<&Declaration> = None;
    for declaration in declarations {
        if declaration.start_offset > offset {
            break;
        }
        if offset <= declaration.end_offset
            && best.is_none_or(|current| declaration.start_offset >= current.start_offset)
        {
            best = Some(declaration);
        }
    }
    best
}

fn is_verb_noun(word: &str) -> bool {
    let bytes = word.as_bytes();
    let Some(dash) = bytes.iter().position(|&byte| byte == b'-') else {
        return false;
    };
    if dash == 0 || dash + 1 >= bytes.len() {
        return false;
    }
    let left = &bytes[..dash];
    let right = &bytes[dash + 1..];
    is_ascii_letter(left[0] as u16)
        && left[1..].iter().all(|byte| byte.is_ascii_alphanumeric())
        && is_ascii_letter(right[0] as u16)
        && right[1..].iter().all(|byte| byte.is_ascii_alphanumeric())
}

/// What a command is given: "text", 'text', (Join-Path $PSScriptRoot 'text') or plain text.
fn import_argument_pattern() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(concat!(
            r#"(?i)^[ \t]+(?:-(?:Scope|Prefix|ErrorAction|WarningAction)[ \t]+[0-9A-Za-z_]+[ \t]+"#,
            r#"|-(?:Name|Path|Force|Global|DisableNameChecking|PassThru|NoClobber|SkipEditionCheck|Verbose)[ \t]+)*"#,
            r#"(?:"([^"]*)"|'([^']*)'"#,
            r#"|\([ \t]*Join-Path[ \t]+(?:-Path[ \t]+)?(\$[A-Za-z0-9_:]+)[ \t]+(?:-ChildPath[ \t]+)?["']?([^"' \t)]+)["']?[ \t]*\)"#,
            r#"|([^ \t"'(),;|&{}]+))"#
        ))
        .expect("import argument pattern must compile")
    })
}

/// Whether a file or module is named: only the start of the path may be a variable, such as $PSScriptRoot,
/// with up to two more pairs of brackets in it. A comment or an option is no name.
fn import_target_pattern() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(concat!(
            r"^(?:(?:\$[A-Za-z0-9_:]+|\$\{[^}]*\}|\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))[\\/])?",
            r"[^$*?`#<-][^$*?`]*$"
        ))
        .expect("import target pattern must compile")
    })
}

/// The file or module that a command at this place loads, or "" when the text does not say which.
fn import_target_at(source: &[u16], offset: usize, max_length: usize) -> String {
    let start = offset.min(source.len());
    let rest = &source[start..source.len().min(start + 2 * max_length)];
    let line = rest
        .split(|&unit| unit == b'\r' as u16 || unit == b'\n' as u16)
        .next()
        .unwrap_or_default();
    let line = units_to_string(line);
    let Some(found) = import_argument_pattern().captures(&line) else {
        return String::new();
    };
    let target = match (found.get(3), found.get(4)) {
        (Some(folder), Some(rest)) => format!("{}/{}", folder.as_str(), rest.as_str()),
        _ => [1, 2, 5]
            .iter()
            .find_map(|&group| found.get(group))
            .map_or_else(String::new, |text| text.as_str().to_string()),
    };
    if import_target_pattern().is_match(&target) {
        clean_name(&target, max_length)
    } else {
        String::new()
    }
}

fn is_script_path(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    target.contains(['/', '\\'])
        || [".ps1", ".psm1", ".psd1"]
            .iter()
            .any(|ending| lower.ends_with(ending))
}

/// The end of `module` in `using module NAME`, for the place after `using`.
fn using_module_end(masked: &[u16], offset: usize) -> Option<usize> {
    let is_blank = |unit: Option<u16>| unit == Some(b' ' as u16) || unit == Some(b'\t' as u16);
    let mut start = offset;
    while is_blank(unit_at(masked, start)) {
        start += 1;
    }
    let end = start + "module".len();
    let is_module = start > offset
        && end - offset < 40
        && is_blank(unit_at(masked, end))
        && units_to_string(&masked[start..end]).eq_ignore_ascii_case("module");
    is_module.then_some(end)
}

fn extract_calls(
    source: &[u16],
    masked: &[u16],
    starts: &[usize],
    declarations: &[Declaration],
    limits: &AstLimits,
) -> Vec<AstRelation> {
    let resolved = limit_values(limits);
    let max_relations = resolved.max_relations_per_file;
    let name_max = resolved.max_name_length;
    let caller_max = resolved.max_caller_length;
    let length = masked.len();
    let mut declared_by_lower: HashMap<String, String> = HashMap::new();
    let mut method_offsets: HashSet<usize> = HashSet::new();
    let mut enum_ranges: Vec<(usize, usize)> = Vec::new();
    for declaration in declarations {
        if declaration.kind == "function" {
            let key = declaration.name.to_ascii_lowercase();
            declared_by_lower
                .entry(key)
                .or_insert_with(|| declaration.name.clone());
        } else if declaration.kind == "method" {
            method_offsets.insert(declaration.start_offset);
        } else if declaration.kind == "enum" {
            enum_ranges.push((
                declaration.open_index,
                declaration.close_index.unwrap_or(length),
            ));
        }
    }
    let inside_enum = |offset: usize| {
        enum_ranges
            .iter()
            .any(|&(open, close)| open < offset && offset < close)
    };
    let import_max = resolved.max_import_target_length;
    let mut relations: Vec<AstRelation> = Vec::new();
    let add_relation =
        |relations: &mut Vec<AstRelation>, kind: &str, target: String, offset: usize| {
            if target.is_empty() || relations.len() >= max_relations {
                return;
            }
            let caller = caller_at(declarations, offset)
                .map(|declaration| clean_name(&declaration.qualified, caller_max))
                .filter(|caller| !caller.is_empty());
            let position = position_at(starts, offset);
            relations.push(AstRelation {
                kind: kind.to_string(),
                target,
                via: None,
                caller,
                line: position.line as u32,
                column: position.column as u32,
            });
        };
    let mut expect_command = true;
    let mut cursor = 0usize;
    while cursor < length && relations.len() < max_relations {
        let unit = masked[cursor];
        if unit == b'\n' as u16 || unit == b'\r' as u16 {
            expect_command = true;
            cursor += 1;
            continue;
        }
        if unit == b' ' as u16 || unit == b'\t' as u16 || unit == 0x0C || unit == 0x0B {
            cursor += 1;
            continue;
        }
        if unit == b';' as u16
            || unit == b'|' as u16
            || unit == b'(' as u16
            || unit == b'=' as u16
            || unit == b'&' as u16
        {
            expect_command = true;
            cursor += 1;
            continue;
        }
        if unit == b'{' as u16 {
            expect_command = cursor == 0 || masked[cursor - 1] != b'@' as u16;
            cursor += 1;
            continue;
        }
        if unit == b'$' as u16 {
            cursor = skip_variable_token(masked, cursor);
            expect_command = false;
            continue;
        }
        if unit == b'-' as u16 {
            cursor = skip_parameter_token(masked, cursor);
            expect_command = false;
            continue;
        }
        if (b'0' as u16..=b'9' as u16).contains(&unit) {
            cursor = skip_number_token(masked, cursor);
            expect_command = false;
            continue;
        }
        if unit == b'.' as u16 && expect_command {
            // `. ./other.ps1` runs another script in this one
            let target = import_target_at(source, cursor + 1, import_max);
            if is_script_path(&target) {
                add_relation(&mut relations, "import", target, cursor);
            }
        }
        if is_word_start_unit(unit) {
            let start = cursor;
            cursor = word_end(masked, start);
            let word = units_to_string(&masked[start..cursor]);
            if expect_command {
                let lower = word.to_ascii_lowercase();
                if lower == "return" {
                    expect_command = true;
                    continue;
                }
                if is_keyword(&lower) {
                    if lower == "using"
                        && let Some(end) = using_module_end(masked, cursor)
                    {
                        let target = import_target_at(source, end, import_max);
                        add_relation(&mut relations, "import", target, start);
                    }
                    expect_command = false;
                    continue;
                }
                if method_offsets.contains(&start)
                    || inside_enum(start)
                    || unit_at(masked, skip_whitespace(masked, cursor)) == Some(b'=' as u16)
                {
                    expect_command = false;
                    continue;
                }
                let declared = declared_by_lower.get(&lower).cloned();
                if lower == "import-module" && declared.is_none() {
                    let target = import_target_at(source, cursor, import_max);
                    add_relation(&mut relations, "import", target, start);
                    expect_command = false;
                    continue;
                }
                let target = match declared {
                    Some(name) => name,
                    None => {
                        if is_verb_noun(&word) {
                            word.clone()
                        } else {
                            String::new()
                        }
                    }
                };
                add_relation(&mut relations, "call", clean_name(&target, name_max), start);
                expect_command = false;
                continue;
            }
            expect_command = false;
            continue;
        }
        expect_command = false;
        cursor += 1;
    }
    relations
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_limits() -> AstLimits {
        AstLimits::default()
    }

    fn find_symbol<'a>(
        result: &'a PowerShellResult,
        name: &str,
        kind: Option<&str>,
    ) -> Option<&'a AstSymbol> {
        result
            .symbols
            .iter()
            .find(|symbol| symbol.name == name && kind.is_none_or(|kind| symbol.kind == kind))
    }

    #[test]
    fn declarations_handle_names_scopes_nesting_and_parameter_styles() {
        let text = [
            "& {",
            "    Function Expand-Download {",
            "        return 1",
            "    }",
            "    FUNCTION global:Get-Sha256([string]$Path,",
            "        [string]$Other) {",
            "        $x = @{ A = 1 }",
            "        return $x",
            "    }",
            "    function script:Plain-Name {",
            "        function Nested {",
            "            return '}'",
            "        }",
            "        return Nested",
            "    }",
            "    function Next-Line",
            "    {",
            "        param([string]$Value)",
            "        return $Value",
            "    }",
            "    filter Only-Odd {",
            "        $_ % 2",
            "    }",
            "    workflow Build-Thing {",
            "        Write-Output 'x'",
            "    }",
            "}",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let expand = find_symbol(&result, "Expand-Download", None).expect("Expand-Download");
        assert_eq!(expand.kind, "function");
        assert_eq!(expand.line, 2);
        assert_eq!(expand.column, 14);
        assert_eq!(expand.start_line, 2);
        assert_eq!(expand.end_line, 4);
        let sha = find_symbol(&result, "Get-Sha256", None).expect("Get-Sha256");
        assert_eq!(sha.kind, "function");
        assert_eq!(sha.line, 5);
        assert_eq!(sha.start_line, 5);
        assert_eq!(sha.end_line, 9);
        assert_eq!(sha.container, None);
        let plain = find_symbol(&result, "Plain-Name", None).expect("Plain-Name");
        assert_eq!(plain.line, 10);
        assert_eq!(plain.start_line, 10);
        assert_eq!(plain.end_line, 15);
        let nested = find_symbol(&result, "Nested", None).expect("Nested");
        assert_eq!(nested.kind, "function");
        assert_eq!(nested.container.as_deref(), Some("Plain-Name"));
        assert_eq!(nested.line, 11);
        assert_eq!(nested.start_line, 11);
        assert_eq!(nested.end_line, 13);
        let next_line = find_symbol(&result, "Next-Line", None).expect("Next-Line");
        assert_eq!(next_line.start_line, 16);
        assert_eq!(next_line.end_line, 20);
        let only_odd = find_symbol(&result, "Only-Odd", None).expect("Only-Odd");
        assert_eq!(only_odd.kind, "function");
        assert_eq!(only_odd.line, 21);
        assert_eq!(only_odd.end_line, 23);
        let workflow = find_symbol(&result, "Build-Thing", None).expect("Build-Thing");
        assert_eq!(workflow.kind, "function");
        assert_eq!(workflow.line, 24);
        assert_eq!(workflow.end_line, 26);
        assert!(
            !result
                .symbols
                .iter()
                .any(|symbol| symbol.name == "global" || symbol.name == "script")
        );
        let document = extract_powershell_document(&text, "tools/build.ps1", &default_limits());
        assert!(
            document
                .chunks
                .iter()
                .any(
                    |chunk| chunk.symbol_name.as_deref() == Some("Expand-Download")
                        && chunk.start_line == 2
                        && chunk.end_line == 4
                )
        );
    }

    #[test]
    fn options_before_a_module_are_skipped_and_comments_are_no_module() {
        let text = [
            "Import-Module -Force ./one.psm1",
            "Import-Module -Scope Global -Name ./two.psm1 -Force",
            "Import-Module -Prefix My './three.psm1'",
            "Import-Module # note",
            "using module # note",
            ". #./no.ps1",
            "Import-Module -Unknown ./no.psm1",
            ". <# x #> ./no.ps1",
            ". \"$(Split-Path $x)/a/$y)/no.ps1\"",
            ". \"$(Split-Path (Get-Item (One)))/four.ps1\"",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let imports: Vec<(&str, u32)> = result
            .relations
            .iter()
            .filter(|relation| relation.kind == "import")
            .map(|relation| (relation.target.as_str(), relation.line))
            .collect();
        assert_eq!(
            imports,
            [
                ("./one.psm1", 1),
                ("./two.psm1", 2),
                ("./three.psm1", 3),
                ("$(Split-Path (Get-Item (One)))/four.ps1", 10)
            ]
        );
    }

    #[test]
    fn dot_sourcing_and_modules_are_imports_when_the_text_names_the_file() {
        let text = [
            "using module ./Types.psm1",
            "using namespace System.IO",
            ". ./plain.ps1",
            ". \"$PSScriptRoot\\lib\\quoted.ps1\" -Quiet",
            ". (Join-Path $PSScriptRoot 'joined.ps1')",
            "Import-Module -Name Pester; Import-Module $env:MODULE",
            ". $file; . Get-Thing; . './*.ps1'",
            "function Start-All { . ./inner.ps1 }",
            "# . ./comment.ps1",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let imports: Vec<(&str, Option<&str>, u32, u32)> = result
            .relations
            .iter()
            .filter(|relation| relation.kind == "import")
            .map(|relation| {
                (
                    relation.target.as_str(),
                    relation.caller.as_deref(),
                    relation.line,
                    relation.column,
                )
            })
            .collect();
        assert_eq!(
            imports,
            [
                ("./Types.psm1", None, 1, 1),
                ("./plain.ps1", None, 3, 1),
                ("$PSScriptRoot\\lib\\quoted.ps1", None, 4, 1),
                ("$PSScriptRoot/joined.ps1", None, 5, 1),
                ("Pester", None, 6, 1),
                ("./inner.ps1", Some("Start-All"), 8, 22),
            ]
        );
    }

    #[test]
    fn masking_ignores_comments_strings_here_strings_and_subexpressions() {
        let text = [
            "function Complex {",
            "    $single = 'function Hidden-Single { }'",
            "    $double = \"close } and `\" function Hidden-Double { }\"",
            "    $quote = \"say \"\"hi\"\" } still string\"",
            "    $sub = \"value $(if ($x) { '}' }) tail }\"",
            "    $hash = a#b # function Hidden-Comment { }",
            "    <# function Hidden-Block {",
            "       } #>",
            "    $here = @'",
            "function Hidden-Here1 {",
            "}",
            "'@",
            "    $here2 = @\"",
            "} function Hidden-Here2 {",
            "\"@",
            "    if ($true) {",
            "        return 1",
            "    }",
            "}",
            "function After {",
            "    return 2",
            "}",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let names: Vec<&str> = result
            .symbols
            .iter()
            .map(|symbol| symbol.name.as_str())
            .collect();
        assert_eq!(names, vec!["Complex", "After"]);
        let complex = find_symbol(&result, "Complex", None).expect("Complex");
        assert_eq!(complex.start_line, 1);
        assert_eq!(complex.end_line, 19);
        let after = find_symbol(&result, "After", None).expect("After");
        assert_eq!(after.start_line, 20);
        assert_eq!(after.end_line, 22);
        let document = extract_powershell_document(&text, "tools/complex.ps1", &default_limits());
        let chunk = document
            .chunks
            .iter()
            .find(|chunk| chunk.symbol_name.as_deref() == Some("Complex"))
            .expect("Complex chunk");
        assert_eq!(chunk.end_line, 19);
    }

    #[test]
    fn class_methods_and_enums_stay_nested_under_their_class() {
        let text = [
            "class Greeter {",
            "    [string]$Name",
            "    Greeter([string]$Name) {",
            "        $this.Name = $Name",
            "    }",
            "    hidden static [void] Run([string]$Who) {",
            "        return",
            "    }",
            "    [int] Get()",
            "    {",
            "        return 1",
            "    }",
            "}",
            "enum Color {",
            "    Red",
            "    Blue",
            "}",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let greeter = find_symbol(&result, "Greeter", Some("class")).expect("Greeter class");
        assert_eq!(greeter.line, 1);
        assert_eq!(greeter.start_line, 1);
        assert_eq!(greeter.end_line, 13);
        let constructor = result
            .symbols
            .iter()
            .find(|symbol| symbol.kind == "method" && symbol.line == 3)
            .expect("constructor");
        assert_eq!(constructor.name, "Greeter");
        assert_eq!(constructor.container.as_deref(), Some("Greeter"));
        assert_eq!(constructor.start_line, 3);
        assert_eq!(constructor.end_line, 5);
        let run = find_symbol(&result, "Run", Some("method")).expect("Run");
        assert_eq!(run.container.as_deref(), Some("Greeter"));
        assert_eq!(run.line, 6);
        assert_eq!(run.end_line, 8);
        assert_eq!(run.column, 26);
        let get = find_symbol(&result, "Get", Some("method")).expect("Get");
        assert_eq!(get.container.as_deref(), Some("Greeter"));
        assert_eq!(get.line, 9);
        assert_eq!(get.start_line, 9);
        assert_eq!(get.end_line, 12);
        let color = find_symbol(&result, "Color", Some("enum")).expect("Color");
        assert_eq!(color.line, 14);
        assert_eq!(color.start_line, 14);
        assert_eq!(color.end_line, 17);
        assert_eq!(
            result
                .symbols
                .iter()
                .filter(|symbol| symbol.name == "Greeter")
                .count(),
            2
        );
        let class_block = result
            .root_blocks
            .iter()
            .find(|block| block.symbol_name.as_deref() == Some("Greeter"))
            .expect("Greeter block");
        assert_eq!(class_block.start_line, 1);
        assert_eq!(class_block.end_line, 13);
        assert!(
            !result
                .root_blocks
                .iter()
                .any(|block| block.symbol_name.as_deref() == Some("Run"))
        );
    }

    #[test]
    fn declarations_need_command_position_direct_body_and_base_constructors() {
        let text = [
            "New-Item -Type class Foo",
            "if ($x) {",
            "    return 1",
            "}",
            "Show-Help function Foo",
            "function Real {",
            "    return 1",
            "}",
            "function NoBody",
            "class NoBodyClass",
            "class Dog : Animal {",
            "    Dog([string]$n) : base($n) {",
            "        $this.Name = $n",
            "    }",
            "    [void] Run() {",
            "        return",
            "    }",
            "}",
            "enum Size : byte {",
            "    Small",
            "}",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        assert!(find_symbol(&result, "Foo", None).is_none());
        assert!(find_symbol(&result, "NoBody", None).is_none());
        assert!(find_symbol(&result, "NoBodyClass", None).is_none());
        assert!(find_symbol(&result, "base", None).is_none());
        let real = find_symbol(&result, "Real", Some("function")).expect("Real");
        assert_eq!(real.start_line, 6);
        assert_eq!(real.end_line, 8);
        let dog = find_symbol(&result, "Dog", Some("class")).expect("Dog");
        assert_eq!(dog.start_line, 11);
        assert_eq!(dog.end_line, 18);
        let constructor = result
            .symbols
            .iter()
            .find(|symbol| symbol.kind == "method" && symbol.line == 12)
            .expect("constructor");
        assert_eq!(constructor.name, "Dog");
        assert_eq!(constructor.column, 5);
        assert_eq!(constructor.container.as_deref(), Some("Dog"));
        assert_eq!(constructor.start_line, 12);
        assert_eq!(constructor.end_line, 14);
        let run = find_symbol(&result, "Run", Some("method")).expect("Run");
        assert_eq!(run.container.as_deref(), Some("Dog"));
        assert_eq!(run.end_line, 17);
        let size = find_symbol(&result, "Size", Some("enum")).expect("Size");
        assert_eq!(size.start_line, 19);
        assert_eq!(size.end_line, 21);
    }

    #[test]
    fn unclosed_braces_and_malformed_input_end_at_file_end_without_panicking() {
        let broken = extract_powershell(
            "function Broken {\n  if ($true) {\n    Write-Note 'x'",
            &default_limits(),
        );
        let symbol = find_symbol(&broken, "Broken", None).expect("Broken");
        assert_eq!(symbol.start_line, 1);
        assert_eq!(symbol.end_line, 3);
        let broken_document = extract_powershell_document(
            "function Broken {\n  if ($true) {\n    Write-Note 'x'",
            "tools/broken.ps1",
            &default_limits(),
        );
        assert!(
            broken_document
                .chunks
                .iter()
                .all(|chunk| chunk.end_line <= 3)
        );

        let unclosed_class = extract_powershell(
            "class Broken {\n  [void] Run() {\n    return\n",
            &default_limits(),
        );
        let run = find_symbol(&unclosed_class, "Run", Some("method")).expect("Run");
        assert_eq!(run.container.as_deref(), Some("Broken"));
        assert_eq!(run.end_line, 3);

        for text in [
            "function A {}\n  $s = \"unterminated\n  x",
            "function A {}\n  <# unclosed comment\nfunction Hidden {}",
            "function A {}\n  $h = @'\nfunction Hidden {}\n",
            "function A {}\n  $v = \"$(if ($x) {\n",
        ] {
            let document =
                extract_powershell_document(text, "tools/malformed.ps1", &default_limits());
            assert!(document.symbols.len() <= 1000);
            assert!(document.chunks.len() <= 40);
            assert!(document.relations.len() <= 2000);
        }
        let comment_only = extract_powershell("<# unclosed\nfunction Hidden {}", &default_limits());
        assert!(comment_only.symbols.is_empty());
    }

    #[test]
    fn calls_use_declared_spelling_sender_callers_and_ignore_comments_and_strings() {
        let text = [
            "function Write-Note([string]$Message) { }",
            "function Expand-Download { }",
            "function Get-Sha256 { }",
            "function Run-All {",
            "    Expand-Download",
            "    get-sha256 x",
            "    Write-Note 'x'",
            "    $value = Test-Path x",
            "    if (Test-Link x) { Write-Note 'y' }",
            "    Expand-Download | Write-Note",
            "    & { Expand-Download }",
            "    $this.Name = 'Test-Path'",
            "    return Expand-Download",
            "}",
            "Test-Link x",
            "Import-Module ./module.psm1",
            "& ./module.psm1",
            "# Expand-Download",
            "$s = 'Write-Note'",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let (calls, imports): (Vec<_>, Vec<_>) = result
            .relations
            .iter()
            .partition(|relation| relation.kind == "call");
        assert_eq!(imports.len(), 1);
        assert_eq!((imports[0].kind.as_str(), imports[0].line), ("import", 16));
        assert!(calls.iter().all(|relation| relation.via.is_none()));
        assert!(calls.iter().all(|relation| {
            !relation
                .target
                .chars()
                .any(|ch| (ch as u32) <= 0x1F || ch as u32 == 0x7F)
        }));
        let at = |line: usize, target: &str| {
            calls
                .iter()
                .find(|relation| relation.line as usize == line && relation.target == target)
        };
        let expand = at(5, "Expand-Download").expect("Expand-Download call");
        assert_eq!(expand.caller.as_deref(), Some("Run-All"));
        assert_eq!(expand.column, 5);
        assert_eq!(
            at(6, "Get-Sha256").and_then(|relation| relation.caller.as_deref()),
            Some("Run-All")
        );
        assert_eq!(
            at(7, "Write-Note").and_then(|relation| relation.caller.as_deref()),
            Some("Run-All")
        );
        assert_eq!(
            at(8, "Test-Path").and_then(|relation| relation.caller.as_deref()),
            Some("Run-All")
        );
        assert!(at(9, "Test-Link").is_some());
        assert!(at(9, "Write-Note").is_some());
        assert!(at(10, "Expand-Download").is_some());
        assert!(at(10, "Write-Note").is_some());
        assert!(at(11, "Expand-Download").is_some());
        assert!(at(13, "Expand-Download").is_some());
        assert!(
            at(15, "Test-Link")
                .and_then(|relation| relation.caller.as_deref())
                .is_none()
        );
        assert!(!calls.iter().any(|relation| relation.target == "Name"));
        assert!(
            !calls
                .iter()
                .any(|relation| relation.target == "Import-Module")
        );
        assert!(
            !calls
                .iter()
                .any(|relation| matches!(relation.line as usize, 16..=19))
        );
        assert_eq!(
            calls
                .iter()
                .filter(|relation| relation.line as usize == 6)
                .count(),
            1
        );

        let mut limits = default_limits();
        limits.max_relations_per_file = 3;
        let mut many_lines = vec!["function Run {".to_string()];
        for index in 0..30 {
            many_lines.push(format!("    Test-Path x{index}"));
        }
        many_lines.push("}".to_string());
        let capped = extract_powershell(&many_lines.join("\n"), &limits);
        assert_eq!(capped.relations.len(), 3);
    }

    #[test]
    fn calls_in_subexpressions_of_strings_are_found_and_the_text_around_them_is_not() {
        let text = [
            "function Get-Name { }",
            "function Show-All {",
            "    Write-Host \"Hi $(Get-Name x) and $((Get-Date).Year), Get-Hidden\"",
            "    $deep = \"a $(if ($x) { \"b $(Get-Inner \"}\") c\" } else { 'Get-Quoted' }) } d\"",
            "    $text = @\"",
            "} Get-Hidden \"quoted\" $(Get-Here",
            ") `$(Get-Escaped) }",
            "\"@",
            "    $plain = \"`$(Get-Escaped) \"\"$(Get-Doubled)\"\" \"",
            "    $raw = '$(Get-Single)'",
            "}",
            "Get-Name",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let calls: Vec<_> = result
            .relations
            .iter()
            .map(|relation| (relation.line, relation.column, relation.target.as_str()))
            .collect();
        assert_eq!(
            calls,
            [
                (3, 5, "Write-Host"),
                (3, 22, "Get-Name"),
                (3, 41, "Get-Date"),
                (4, 33, "Get-Inner"),
                (6, 25, "Get-Here"),
                (9, 35, "Get-Doubled"),
                (12, 1, "Get-Name"),
            ]
        );
        let cut = extract_powershell(
            "Get-First\n$a = \"x $(Get-Second) \nGet-Third",
            &default_limits(),
        );
        assert_eq!(cut.relations.len(), 1);
    }

    #[test]
    fn non_calls_in_hashtables_method_headers_and_enum_bodies_are_skipped() {
        let text = [
            "function Reset { }",
            "class Box {",
            "  Reset() { }",
            "}",
            "enum Mode {",
            "  Reset = 1",
            "}",
            "enum Plain {",
            "  Reset",
            "}",
            "function Caller {",
            "  $x = Reset",
            "  Reset -Force",
            "  Q = @{",
            "    Reset = 'a'",
            "  }",
            "}",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let line_targets = |line: usize| -> Vec<String> {
            result
                .relations
                .iter()
                .filter(|relation| relation.line as usize == line)
                .map(|relation| relation.target.clone())
                .collect()
        };
        assert_eq!(line_targets(12), vec!["Reset"]);
        assert_eq!(line_targets(13), vec!["Reset"]);
        for line in [3, 6, 9, 15] {
            assert!(
                result
                    .relations
                    .iter()
                    .all(|relation| relation.line as usize != line),
                "line {line}"
            );
        }
        assert!(!result.relations.iter().any(|relation| {
            relation.target == "Box" || relation.target == "Mode" || relation.target == "Plain"
        }));
    }

    #[test]
    fn dotted_function_filter_and_workflow_names_and_calls_work() {
        let text = [
            "function Db.Connect { }",
            "filter Db.Odd { }",
            "workflow Db.Build { }",
            "function Caller {",
            "  Db.Connect -Force",
            "  Db.Odd",
            "  Db.Build",
            "}",
        ]
        .join("\n");
        let result = extract_powershell(&text, &default_limits());
        let function_names: Vec<&str> = result
            .symbols
            .iter()
            .filter(|symbol| symbol.kind == "function")
            .map(|symbol| symbol.name.as_str())
            .collect();
        assert_eq!(
            function_names,
            vec!["Db.Connect", "Db.Odd", "Db.Build", "Caller"]
        );
        let targets: Vec<&str> = result
            .relations
            .iter()
            .map(|relation| relation.target.as_str())
            .collect();
        assert_eq!(targets, vec!["Db.Connect", "Db.Odd", "Db.Build"]);
        assert!(
            result
                .relations
                .iter()
                .all(|relation| relation.caller.as_deref() == Some("Caller"))
        );
    }

    #[test]
    fn scanner_stays_bounded_on_large_input() {
        let mut lines: Vec<String> = (0..1500)
            .map(|index| format!("function Fn-{index:04} {{ return {index} }}"))
            .collect();
        lines.extend([
            "$big = \"".to_string(),
            "function Hidden-Function { }".to_string(),
            "} \"".to_string(),
            "@'".to_string(),
            "function Hidden-Here {".to_string(),
            "'@".to_string(),
        ]);
        let text = lines.join("\n");
        let mut limits = default_limits();
        limits.max_chunks_per_file = 40;
        limits.max_relations_per_file = 2000;
        let document = extract_powershell_document(&text, "tools/large.ps1", &limits);
        assert_eq!(
            document.symbols.len(),
            limits.max_symbols_per_file.min(1000)
        );
        assert!(document.chunks.len() <= limits.max_chunks_per_file);
        assert!(document.relations.len() <= limits.max_relations_per_file);
        assert!(
            !document
                .symbols
                .iter()
                .any(|symbol| symbol.name.starts_with("Hidden"))
        );
    }

    #[test]
    fn utf16_columns_and_lines_match_javascript_indices() {
        let text = "😀\nfunction Emoji-Caller {\n  Write-Emoji '😀'\n}";
        let result = extract_powershell(text, &default_limits());
        let caller = find_symbol(&result, "Emoji-Caller", None).expect("Emoji-Caller");
        assert_eq!(caller.line, 2);
        assert_eq!(caller.column, 10);
        let call = result
            .relations
            .iter()
            .find(|relation| relation.target == "Write-Emoji")
            .expect("Write-Emoji call");
        assert_eq!(call.line, 3);
        assert_eq!(call.column, 3);
    }

    #[test]
    fn class_and_enum_type_lists_accept_underscores() {
        let text = "class Foo : Bar_Baz { }\nenum E : byte_X { A }";
        let result = extract_powershell(text, &default_limits());
        assert!(find_symbol(&result, "Foo", Some("class")).is_some());
        let size = find_symbol(&result, "E", Some("enum")).expect("E");
        assert_eq!(size.end_line, 2);
    }

    #[test]
    fn oversized_classes_split_into_method_chunks_through_nested_root_blocks() {
        let mut lines = vec!["class Big {".to_string()];
        for method_index in 0..3usize {
            lines.push(format!("    [void] Method{method_index}() {{"));
            for line_index in 0..25usize {
                lines.push(format!("        $x{line_index} = {line_index}"));
            }
            lines.push("    }".to_string());
        }
        lines.push("}".to_string());
        let text = lines.join("\n");
        let result = extract_powershell(&text, &default_limits());
        let class_block = result
            .root_blocks
            .iter()
            .find(|block| block.symbol_name.as_deref() == Some("Big"))
            .expect("Big block");
        assert_eq!(class_block.children.len(), 3);
        assert!(
            class_block
                .children
                .iter()
                .any(|child| child.symbol_name.as_deref() == Some("Method0"))
        );

        let document = extract_powershell_document(&text, "tools/big.ps1", &default_limits());
        assert!(
            document
                .chunks
                .iter()
                .all(|chunk| chunk.end_line - chunk.start_line < 60)
        );
        let method_names: HashSet<&str> = document
            .chunks
            .iter()
            .filter_map(|chunk| chunk.symbol_name.as_deref())
            .collect();
        for method_index in 0..3usize {
            let expected = format!("Method{method_index}");
            assert!(
                method_names.contains(expected.as_str()),
                "missing chunk for {expected}: {method_names:?}"
            );
        }
    }

    #[test]
    fn deeply_nested_strings_and_declarations_do_not_overflow() {
        let mut nested_string = "\"end\"".to_string();
        for _ in 0..500 {
            nested_string = format!("\"$({nested_string})\"");
        }
        let units: Vec<u16> = nested_string.encode_utf16().collect();
        let masked = mask_powershell(&units);
        // Only the marks of the subexpressions are left.
        assert_eq!(
            String::from_utf16(&masked).unwrap().replace(' ', ""),
            "$(".repeat(500) + &")".repeat(500)
        );
        let string_result = extract_powershell(&nested_string, &default_limits());
        assert!(string_result.symbols.is_empty());
        assert!(string_result.root_blocks.is_empty());

        let depth = 300usize;
        let mut text = String::new();
        for index in 0..depth {
            text.push_str(&format!("function F{index} {{\n"));
        }
        text.push_str("return 1\n");
        for _ in 0..depth {
            text.push_str("}\n");
        }
        let result = extract_powershell(&text, &default_limits());
        assert_eq!(result.symbols.len(), depth);
        for index in 0..depth {
            assert!(find_symbol(&result, &format!("F{index}"), Some("function")).is_some());
        }
        let root = &result.root_blocks[0];
        assert_eq!(root.symbol_name.as_deref(), Some("F0"));
        assert_eq!(root.kind.as_deref(), Some("function"));
        let mut block = root;
        let mut block_depth = 0usize;
        while let Some(child) = block.children.first() {
            block = child;
            block_depth += 1;
        }
        assert_eq!(block_depth, depth - 1);
        let deepest = format!("F{}", depth - 1);
        assert_eq!(block.symbol_name.as_deref(), Some(deepest.as_str()));
        let document = extract_powershell_document(&text, "tools/deep.ps1", &default_limits());
        assert_eq!(document.symbols.len(), depth);
    }
}
