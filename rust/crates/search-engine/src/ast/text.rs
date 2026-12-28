//! UTF-16 text helpers and Tree-sitter position conversion.

use tree_sitter::Node;

pub(crate) fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

pub(crate) fn is_js_whitespace_unit(unit: u16) -> bool {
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

pub(crate) fn is_js_whitespace(ch: char) -> bool {
    u16::try_from(u32::from(ch)).is_ok_and(is_js_whitespace_unit)
}

/// JavaScript `String.prototype.trim` removes the same Unicode whitespace minus U+0085 and plus U+FEFF.
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

pub(crate) fn has_control_char(value: &str) -> bool {
    value.chars().any(|ch| ch <= '\u{001F}' || ch == '\u{007F}')
}

/// Truncate to at most `max_chars` UTF-16 code units without splitting a character.
pub(crate) fn truncate_utf16(value: &str, max_chars: usize) -> &str {
    let mut units = 0usize;
    for (index, ch) in value.char_indices() {
        let width = ch.len_utf16();
        if units + width > max_chars {
            return &value[..index];
        }
        units += width;
    }
    value
}

/// Port of `cleanName` from `src/ast-index.js`.
pub(crate) fn clean_name(value: &str, max_length: usize) -> String {
    let trimmed = js_trim(value);
    if trimmed.is_empty() || utf16_len(trimmed) > max_length || has_control_char(trimmed) {
        return String::new();
    }
    trimmed.to_string()
}

/// Port of `cleanKind` from `src/ast-index.js`.
pub(crate) fn clean_kind(value: &str) -> String {
    let valid = !value.is_empty()
        && utf16_len(value) <= 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte == b'_');
    if valid {
        value.to_string()
    } else {
        "symbol".to_string()
    }
}

/// Port of `cleanRelationTarget` from `src/ast-index.js`.
pub(crate) fn clean_relation_target(value: &str, max_length: usize) -> String {
    let trimmed = js_trim(value);
    if trimmed.is_empty() || utf16_len(trimmed) > max_length || has_control_char(trimmed) {
        return String::new();
    }
    trimmed.to_string()
}

/// The exact source slice covered by a node, or `""` if the boundaries are unusable.
pub(crate) fn node_text<'a>(source: &'a str, node: Node<'_>) -> &'a str {
    let start = node.start_byte().min(source.len());
    let end = node.end_byte().min(source.len()).max(start);
    source.get(start..end).unwrap_or("")
}

/// Port of `nodeEndLine` from `src/ast-index.js`.
pub(crate) fn node_end_line(node: Node<'_>) -> u32 {
    let start = node.start_position();
    let end = node.end_position();
    if node.end_byte() <= node.start_byte() {
        return end.row as u32 + 1;
    }
    if end.column == 0 && end.row > start.row {
        return end.row as u32;
    }
    end.row as u32 + 1
}

/// Byte offsets of every line start in a document.
pub(crate) struct LineIndex {
    line_starts: Vec<usize>,
}

impl LineIndex {
    pub(crate) fn new(text: &str) -> Self {
        let mut line_starts = vec![0usize];
        for (index, byte) in text.bytes().enumerate() {
            if byte == b'\n' {
                line_starts.push(index + 1);
            }
        }
        Self { line_starts }
    }

    /// Convert a Tree-sitter byte column (0-based) into a 1-based UTF-16 code unit column.
    pub(crate) fn utf16_column(&self, text: &str, row: usize, byte_column: usize) -> u32 {
        let line_start = self.line_starts.get(row).copied().unwrap_or(text.len());
        let mut line_end = line_start.saturating_add(byte_column).min(text.len());
        while line_end > line_start && !text.is_char_boundary(line_end) {
            line_end -= 1;
        }
        let prefix = text.get(line_start..line_end).unwrap_or("");
        (prefix.encode_utf16().count() + 1) as u32
    }

    /// 1-based `(line, column)` of a node start, with the column counted in UTF-16 code units.
    pub(crate) fn start_line_column(&self, source: &str, node: Node<'_>) -> (u32, u32) {
        let point = node.start_position();
        (
            point.row as u32 + 1,
            self.utf16_column(source, point.row, point.column),
        )
    }
}
