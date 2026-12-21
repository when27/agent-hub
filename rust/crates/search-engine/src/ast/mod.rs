#![forbid(unsafe_code)]
//! Native Tree-sitter AST symbol, chunk, and relation extraction.
//!
//! This module mirrors `src/ast-index.js` for JavaScript, TypeScript, TSX, and Python;
//! PowerShell files are delegated to `crate::powershell`. It exposes plain Rust data
//! structures so the napi layer in `lib.rs` can wrap them in `#[napi(object)]` types.

mod chunks;
mod core;
mod relations;
mod symbols;
#[cfg(test)]
mod tests;
mod text;

use std::cell::RefCell;
use std::collections::HashMap;
use tree_sitter::{Language, Parser, Tree};

pub use chunks::build_ast_chunks;
pub use core::NativeAstIndexCore;
pub(crate) use text::{clean_kind, clean_name, js_trim};

use text::{LineIndex, utf16_len};

/// Extraction limits matching `AST_LIMITS` in `src/ast-index.js`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstLimits {
    pub max_cached_trees: usize,
    pub max_cache_chars: usize,
    pub max_text_chars: usize,
    pub max_symbols_per_file: usize,
    pub max_name_length: usize,
    pub max_chunk_lines: usize,
    pub max_chunk_chars: usize,
    pub max_chunks_per_file: usize,
    pub max_relations_per_file: usize,
    pub max_caller_length: usize,
    pub max_import_target_length: usize,
}

impl Default for AstLimits {
    fn default() -> Self {
        Self {
            max_cached_trees: 32,
            max_cache_chars: 4 * 1024 * 1024,
            max_text_chars: 512 * 1024,
            max_symbols_per_file: 1000,
            max_name_length: 200,
            max_chunk_lines: 60,
            max_chunk_chars: 4000,
            max_chunks_per_file: 40,
            max_relations_per_file: 2000,
            max_caller_length: 300,
            max_import_target_length: 300,
        }
    }
}

impl AstLimits {
    /// Mirrors the JavaScript `buildLimits` option filtering: invalid zero limits fall back to
    /// their defaults. Limits are never zero through the public `AstIndex` constructor.
    fn or_defaults(self) -> Self {
        let defaults = Self::default();
        Self {
            max_cached_trees: if self.max_cached_trees == 0 {
                defaults.max_cached_trees
            } else {
                self.max_cached_trees
            },
            max_cache_chars: if self.max_cache_chars == 0 {
                defaults.max_cache_chars
            } else {
                self.max_cache_chars
            },
            max_text_chars: if self.max_text_chars == 0 {
                defaults.max_text_chars
            } else {
                self.max_text_chars
            },
            max_symbols_per_file: if self.max_symbols_per_file == 0 {
                defaults.max_symbols_per_file
            } else {
                self.max_symbols_per_file
            },
            max_name_length: if self.max_name_length == 0 {
                defaults.max_name_length
            } else {
                self.max_name_length
            },
            max_chunk_lines: if self.max_chunk_lines == 0 {
                defaults.max_chunk_lines
            } else {
                self.max_chunk_lines
            },
            max_chunk_chars: if self.max_chunk_chars == 0 {
                defaults.max_chunk_chars
            } else {
                self.max_chunk_chars
            },
            max_chunks_per_file: if self.max_chunks_per_file == 0 {
                defaults.max_chunks_per_file
            } else {
                self.max_chunks_per_file
            },
            max_relations_per_file: if self.max_relations_per_file == 0 {
                defaults.max_relations_per_file
            } else {
                self.max_relations_per_file
            },
            max_caller_length: if self.max_caller_length == 0 {
                defaults.max_caller_length
            } else {
                self.max_caller_length
            },
            max_import_target_length: if self.max_import_target_length == 0 {
                defaults.max_import_target_length
            } else {
                self.max_import_target_length
            },
        }
    }
}

/// A symbol declaration found in a parsed file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstSymbol {
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub column: u32,
    pub start_line: u32,
    pub end_line: u32,
    pub container: Option<String>,
}

/// A bounded, AST-aligned text chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstChunk {
    pub start_line: u32,
    pub end_line: u32,
    pub symbol_name: Option<String>,
    pub text: String,
}

/// A lightweight import, call, or reference relation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstRelation {
    pub kind: String,
    pub target: String,
    pub via: Option<String>,
    pub caller: Option<String>,
    pub line: u32,
    pub column: u32,
}

// Field order and interning order must match JSON.stringify(encodeRelations(...)).
#[derive(serde::Serialize)]
struct EncodedRelations<'a> {
    strings: Vec<&'a str>,
    tuples: Vec<i64>,
    width: usize,
}

pub fn encode_relations_json<'a>(relations: &'a [AstRelation]) -> String {
    const WIDTH: usize = 6;
    let mut strings = Vec::with_capacity(relations.len());
    let mut indices = HashMap::with_capacity(relations.len());
    let mut intern = |value: &'a str| {
        *indices.entry(value).or_insert_with(|| {
            let index = strings.len() as i64;
            strings.push(value);
            index
        })
    };
    let mut tuples = Vec::with_capacity(relations.len() * WIDTH);
    for relation in relations {
        if relation.kind.is_empty()
            || relation.target.is_empty()
            || relation.line == 0
            || relation.column == 0
        {
            continue;
        }
        // Empty callers are absent, but an empty via is a real string.
        let caller = relation
            .caller
            .as_deref()
            .filter(|s| !s.is_empty())
            .map_or(-1, &mut intern);
        let via = relation.via.as_deref().map_or(-1, &mut intern);
        tuples.extend([
            intern(&relation.kind),
            intern(&relation.target),
            caller,
            i64::from(relation.line),
            i64::from(relation.column),
            via,
        ]);
    }
    serde_json::to_string(&EncodedRelations {
        strings,
        tuples,
        width: WIDTH,
    })
    .expect("strings and integer tuples are JSON serializable")
}

/// A top-level declaration range used when building chunks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootBlock {
    pub start_line: u32,
    pub end_line: u32,
    pub symbol_name: Option<String>,
    pub kind: Option<String>,
    pub children: Vec<RootBlock>,
}

/// Symbols, chunks, and relations for one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstAnalysisResult {
    pub symbols: Vec<AstSymbol>,
    pub chunks: Vec<AstChunk>,
    pub relations: Vec<AstRelation>,
}

/// Counters for a [`NativeAstIndexCore`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AstStats {
    pub closed: bool,
    pub cached_trees: u32,
    pub cached_chars: u32,
    pub languages: u32,
    pub parses: u32,
    pub full_parses: u32,
    pub incremental_parses: u32,
    pub unchanged_reuses: u32,
    pub edits: u32,
    pub evictions: u32,
    pub disposals: u32,
}

/// Tree-sitter language id for a path, or `None` when this analyzer does not support it.
///
/// The extension mapping matches `EXTENSION_LANGUAGES` in `src/ast-index.js`: `.jsx` maps to
/// `"javascript"`, while `.tsx` maps to `"tsx"`.
pub fn ast_language_for_path(rel_path: &str) -> Option<&'static str> {
    let extension = path_extension(rel_path).to_ascii_lowercase();
    match extension.as_str() {
        ".js" | ".mjs" | ".cjs" | ".jsx" => Some("javascript"),
        ".ts" | ".mts" | ".cts" => Some("typescript"),
        ".tsx" => Some("tsx"),
        ".py" | ".pyi" => Some("python"),
        ".ps1" | ".psm1" => Some("powershell"),
        _ => None,
    }
}

/// Node-style `path.extname`: the extension of the final path segment, including its dot.
fn path_extension(rel_path: &str) -> &str {
    let chars: Vec<(usize, char)> = rel_path.char_indices().collect();
    let mut start_dot: Option<usize> = None;
    let mut start_part = 0usize;
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    let mut pre_dot_state: i8 = 0;

    let mut position = chars.len();
    while position > start_part {
        position -= 1;
        let character = chars[position].1;
        if character == '/' || character == '\\' {
            if !matched_slash {
                start_part = position + 1;
                break;
            }
            continue;
        }
        if end.is_none() {
            matched_slash = false;
            end = Some(position + 1);
        }
        if character == '.' {
            if start_dot.is_none() {
                start_dot = Some(position);
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot.is_some() {
            pre_dot_state = -1;
        }
    }

    let (Some(start_dot), Some(end)) = (start_dot, end) else {
        return "";
    };
    if pre_dot_state == 0 {
        return "";
    }
    if pre_dot_state == 1 && start_dot + 1 == end && start_dot == start_part + 1 {
        return "";
    }
    let byte_start = chars[start_dot].0;
    let byte_end = if end < chars.len() {
        chars[end].0
    } else {
        rel_path.len()
    };
    &rel_path[byte_start..byte_end]
}

pub(crate) fn family_for_language(language_id: &str) -> Option<&'static str> {
    match language_id {
        "javascript" | "typescript" | "tsx" => Some("js"),
        "python" => Some("python"),
        _ => None,
    }
}

pub(crate) fn tree_sitter_language(language_id: &str) -> Option<Language> {
    match language_id {
        "javascript" => Some(tree_sitter_javascript::LANGUAGE.into()),
        "typescript" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "python" => Some(tree_sitter_python::LANGUAGE.into()),
        _ => None,
    }
}

thread_local! {
    static THREAD_PARSER: RefCell<Parser> = RefCell::new(Parser::new());
}

fn parse_tree_sitter_tree(language_id: &str, text: &str) -> Result<Tree, String> {
    let Some(language) = tree_sitter_language(language_id) else {
        return Err("Tree-sitter parse failed.".to_string());
    };
    THREAD_PARSER.with(|cell| {
        let mut parser = cell.borrow_mut();
        if parser.set_language(&language).is_err() {
            return Err("Tree-sitter parse failed.".to_string());
        }
        parser
            .parse(text.as_bytes(), None)
            .ok_or_else(|| "Tree-sitter parse failed.".to_string())
    })
}

/// Split text into lines the same way `splitTextLines` in `src/ast-index.js` does.
pub fn split_text_lines(text: &str) -> Vec<&str> {
    chunks::split_text_lines(text)
}

/// Extract symbols, chunks, and relations from one parsed Tree-sitter tree.
pub(crate) fn extract_document(
    rel_path: &str,
    text: &str,
    language_id: &str,
    tree: &Tree,
    limits: &AstLimits,
) -> AstAnalysisResult {
    let family = family_for_language(language_id).unwrap_or("js");
    let root = tree.root_node();
    let index = LineIndex::new(text);
    let (symbols, root_blocks) =
        symbols::extract_symbols_and_blocks(root, text, family, &index, limits);
    let lines = chunks::split_text_lines(text);
    let chunks = chunks::build_chunks(&lines, rel_path, &root_blocks, limits);
    let relations = relations::extract_relations(root, text, family, &index, limits);
    AstAnalysisResult {
        symbols,
        chunks,
        relations,
    }
}

/// Parse and extract a file with a fresh Tree-sitter parse for an explicit language id.
///
/// Returns `Ok(None)` for unsupported language ids (including `"powershell"`) or text longer than
/// `limits.max_text_chars` (measured in UTF-16 code units, like JavaScript), and `Err` when
/// Tree-sitter cannot set the language or parse the text. Uses a thread-local parser so parallel
/// callers do not contend on a shared parser.
pub fn analyze_tree_sitter_file(
    rel_path: &str,
    text: &str,
    language_id: &str,
    limits: &AstLimits,
) -> Result<Option<AstAnalysisResult>, String> {
    if family_for_language(language_id).is_none() {
        return Ok(None);
    }
    if utf16_len(text) > limits.max_text_chars {
        return Ok(None);
    }
    if tree_sitter_language(language_id).is_none() {
        return Ok(None);
    }
    let tree = parse_tree_sitter_tree(language_id, text)?;
    Ok(Some(extract_document(
        rel_path,
        text,
        language_id,
        &tree,
        limits,
    )))
}

/// Analyze one file from supplied text only; no filesystem access is performed.
pub fn analyze_file(
    rel_path: &str,
    text: &str,
    limits: &AstLimits,
) -> Result<Option<AstAnalysisResult>, String> {
    let Some(language_id) = ast_language_for_path(rel_path) else {
        return Ok(None);
    };
    if utf16_len(text) > limits.max_text_chars {
        return Ok(None);
    }
    if language_id == "powershell" {
        return Ok(Some(crate::powershell::extract_powershell_document(
            text, rel_path, limits,
        )));
    }
    analyze_tree_sitter_file(rel_path, text, language_id, limits)
}

/// Analyze many `(rel_path, text)` pairs in parallel, preserving input order.
pub fn analyze_files_batch(
    items: &[(String, String)],
    limits: &AstLimits,
) -> Result<Vec<Option<AstAnalysisResult>>, String> {
    use rayon::prelude::*;
    items
        .par_iter()
        .map(|(rel_path, text)| analyze_file(rel_path, text, limits))
        .collect()
}
