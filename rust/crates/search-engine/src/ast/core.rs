//! Incremental, bounded Tree-sitter cache matching the `AstIndex` class in `src/ast-index.js`.

use std::collections::HashSet;
use tree_sitter::{InputEdit, Parser, Point, Tree};

use super::text::utf16_len;
use super::{
    AstAnalysisResult, AstLimits, AstStats, ast_language_for_path, extract_document,
    family_for_language, parse_tree_sitter_tree, tree_sitter_language,
};

struct CacheEntry {
    key: String,
    tree: Tree,
    text: String,
    language_id: &'static str,
}

enum BatchParse {
    TreeSitter {
        tree: Tree,
        language_id: &'static str,
        text_len: usize,
        result: AstAnalysisResult,
    },
    PowerShell(AstAnalysisResult),
}

/// Native stateful analyzer with an LRU tree cache and incremental parsing.
pub struct NativeAstIndexCore {
    limits: AstLimits,
    cache: Vec<CacheEntry>,
    cached_chars: usize,
    languages: HashSet<&'static str>,
    parser: Option<Parser>,
    closed: bool,
    parses: u32,
    full_parses: u32,
    incremental_parses: u32,
    unchanged_reuses: u32,
    edits: u32,
    evictions: u32,
    disposals: u32,
}

impl NativeAstIndexCore {
    pub fn new(limits: AstLimits) -> Self {
        Self {
            limits: limits.or_defaults(),
            cache: Vec::new(),
            cached_chars: 0,
            languages: HashSet::new(),
            parser: None,
            closed: false,
            parses: 0,
            full_parses: 0,
            incremental_parses: 0,
            unchanged_reuses: 0,
            edits: 0,
            evictions: 0,
            disposals: 0,
        }
    }

    pub fn stats(&self) -> AstStats {
        AstStats {
            closed: self.closed,
            cached_trees: u32::try_from(self.cache.len()).unwrap_or(u32::MAX),
            cached_chars: u32::try_from(self.cached_chars).unwrap_or(u32::MAX),
            languages: u32::try_from(self.languages.len()).unwrap_or(u32::MAX),
            parses: self.parses,
            full_parses: self.full_parses,
            incremental_parses: self.incremental_parses,
            unchanged_reuses: self.unchanged_reuses,
            edits: self.edits,
            evictions: self.evictions,
            disposals: self.disposals,
        }
    }

    fn remove_cached_entry(&mut self, key: &str) {
        let Some(index) = self.cache.iter().position(|entry| entry.key == key) else {
            return;
        };
        let entry = self.cache.remove(index);
        self.cached_chars = self.cached_chars.saturating_sub(utf16_len(&entry.text));
        drop(entry.tree);
        self.disposals = self.disposals.saturating_add(1);
    }

    fn evict_overflow(&mut self) {
        while self.cache.len() > self.limits.max_cached_trees
            || self.cached_chars > self.limits.max_cache_chars
        {
            let Some(oldest) = self.cache.first() else {
                break;
            };
            let oldest_key = oldest.key.clone();
            self.remove_cached_entry(&oldest_key);
            self.evictions = self.evictions.saturating_add(1);
        }
    }

    /// Analyze one file, reusing a cached tree for the same path when possible.
    ///
    /// Returns `Ok(None)` for unsupported paths or text longer than `max_text_chars`, and
    /// `Err("AstIndex is closed.")` after [`NativeAstIndexCore::close`] or a Tree-sitter parse
    /// failure.
    pub fn analyze(
        &mut self,
        rel_path: &str,
        text: &str,
    ) -> Result<Option<AstAnalysisResult>, String> {
        if self.closed {
            return Err("AstIndex is closed.".to_string());
        }
        let language_id = ast_language_for_path(rel_path);
        self.analyze_locked(rel_path, text, language_id)
    }

    fn analyze_locked(
        &mut self,
        key: &str,
        source: &str,
        language_id: Option<&'static str>,
    ) -> Result<Option<AstAnalysisResult>, String> {
        if self.closed {
            return Err("AstIndex is closed.".to_string());
        }
        let Some(language_id) = language_id else {
            self.remove_cached_entry(key);
            return Ok(None);
        };
        let text_len = utf16_len(source);
        if text_len > self.limits.max_text_chars {
            self.remove_cached_entry(key);
            return Ok(None);
        }
        if language_id == "powershell" {
            return Ok(Some(crate::powershell::extract_powershell_document(
                source,
                key,
                &self.limits,
            )));
        }

        let Some(language) = tree_sitter_language(language_id) else {
            return Ok(None);
        };
        self.languages.insert(language_id);
        let parser = self.parser.get_or_insert_with(Parser::new);
        if parser.set_language(&language).is_err() {
            return Err("Tree-sitter parse failed.".to_string());
        }

        let existing_index = match self.cache.iter().position(|entry| entry.key == key) {
            Some(index) if self.cache[index].language_id != language_id => {
                self.remove_cached_entry(key);
                None
            }
            other => other,
        };

        if let Some(index) = existing_index
            && self.cache[index].text == source
        {
            self.unchanged_reuses = self.unchanged_reuses.saturating_add(1);
            let entry = self.cache.remove(index);
            self.cache.push(entry);
            let entry = self.cache.last().expect("cache entry was just pushed");
            let result = extract_document(key, source, language_id, &entry.tree, &self.limits);
            return Ok(Some(result));
        }

        let mut tree: Option<Tree> = None;
        if let Some(index) = existing_index {
            let entry = self.cache.remove(index);
            self.cached_chars = self.cached_chars.saturating_sub(utf16_len(&entry.text));
            let edit = compute_text_edit(&entry.text, source);
            let mut old_tree = entry.tree;
            old_tree.edit(&edit);
            self.edits = self.edits.saturating_add(1);
            let parsed = {
                let parser = self.parser.as_mut().expect("parser exists");
                parser.parse(source.as_bytes(), Some(&old_tree))
            };
            drop(old_tree);
            self.disposals = self.disposals.saturating_add(1);
            if let Some(parsed_tree) = parsed {
                self.parses = self.parses.saturating_add(1);
                self.incremental_parses = self.incremental_parses.saturating_add(1);
                tree = Some(parsed_tree);
            }
        }

        if tree.is_none() {
            self.parses = self.parses.saturating_add(1);
            self.full_parses = self.full_parses.saturating_add(1);
            let parsed = {
                let parser = self.parser.as_mut().expect("parser exists");
                parser.parse(source.as_bytes(), None)
            };
            tree = parsed;
        }
        let Some(tree) = tree else {
            return Err("Tree-sitter parse failed.".to_string());
        };

        let result = extract_document(key, source, language_id, &tree, &self.limits);

        if text_len <= self.limits.max_cache_chars {
            self.cache.push(CacheEntry {
                key: key.to_string(),
                tree,
                text: source.to_string(),
                language_id,
            });
            self.cached_chars = self.cached_chars.saturating_add(text_len);
            self.evict_overflow();
        } else {
            drop(tree);
            self.disposals = self.disposals.saturating_add(1);
        }
        Ok(Some(result))
    }

    /// Analyze a batch in input order while parsing fresh Tree-sitter and PowerShell items in
    /// parallel. Results and every counter match sequential [`NativeAstIndexCore::analyze`] calls.
    pub fn analyze_batch(
        &mut self,
        items: &[(String, String)],
    ) -> Result<Vec<Option<AstAnalysisResult>>, String> {
        self.analyze_batch_inputs(items)
    }

    pub(crate) fn analyze_batch_inputs<S: AsRef<str> + Sync>(
        &mut self,
        items: &[(S, S)],
    ) -> Result<Vec<Option<AstAnalysisResult>>, String> {
        use rayon::prelude::*;

        if self.closed {
            return Err("AstIndex is closed.".to_string());
        }
        let mut eligible = Vec::new();
        {
            let mut seen: HashSet<&str> =
                self.cache.iter().map(|entry| entry.key.as_str()).collect();
            for (index, (rel_path, text)) in items.iter().enumerate() {
                let rel_path = rel_path.as_ref();
                if !seen.insert(rel_path) {
                    continue;
                }
                let Some(language_id) = ast_language_for_path(rel_path) else {
                    continue;
                };
                let text_len = utf16_len(text.as_ref());
                if text_len > self.limits.max_text_chars {
                    continue;
                }
                if language_id == "powershell" || family_for_language(language_id).is_some() {
                    eligible.push((index, language_id, text_len));
                }
            }
        }

        let parsed: Vec<(usize, Result<BatchParse, String>)> = {
            let limits = &self.limits;
            eligible
                .par_iter()
                .map(|&(index, language_id, text_len)| {
                    let (rel_path, text) = &items[index];
                    let (rel_path, text) = (rel_path.as_ref(), text.as_ref());
                    if language_id == "powershell" {
                        let result =
                            crate::powershell::extract_powershell_document(text, rel_path, limits);
                        return (index, Ok(BatchParse::PowerShell(result)));
                    }
                    let outcome = parse_tree_sitter_tree(language_id, text).map(|tree| {
                        let result = extract_document(rel_path, text, language_id, &tree, limits);
                        BatchParse::TreeSitter {
                            tree,
                            language_id,
                            text_len,
                            result,
                        }
                    });
                    (index, outcome)
                })
                .collect()
        };
        // Indexed parallel collection preserves the input order of eligible files.
        let mut parsed = parsed.into_iter().peekable();

        let mut results: Vec<Option<AstAnalysisResult>> = Vec::with_capacity(items.len());
        for (index, (rel_path, text)) in items.iter().enumerate() {
            let (rel_path, text) = (rel_path.as_ref(), text.as_ref());
            if let Some((_, outcome)) = parsed.next_if(|(i, _)| *i == index) {
                match outcome {
                    Ok(BatchParse::PowerShell(result)) => results.push(Some(result)),
                    Ok(BatchParse::TreeSitter {
                        tree,
                        language_id,
                        text_len,
                        result,
                    }) => {
                        self.languages.insert(language_id);
                        self.parses = self.parses.saturating_add(1);
                        self.full_parses = self.full_parses.saturating_add(1);
                        if text_len <= self.limits.max_cache_chars {
                            self.cache.push(CacheEntry {
                                key: rel_path.to_owned(),
                                tree,
                                text: text.to_owned(),
                                language_id,
                            });
                            self.cached_chars = self.cached_chars.saturating_add(text_len);
                            self.evict_overflow();
                        } else {
                            drop(tree);
                            self.disposals = self.disposals.saturating_add(1);
                        }
                        results.push(Some(result));
                    }
                    Err(error) => {
                        if let Some(language_id) = ast_language_for_path(rel_path)
                            && language_id != "powershell"
                        {
                            self.languages.insert(language_id);
                            self.parses = self.parses.saturating_add(1);
                            self.full_parses = self.full_parses.saturating_add(1);
                        }
                        return Err(error);
                    }
                }
            } else {
                results.push(self.analyze(rel_path, text)?);
            }
        }
        Ok(results)
    }

    /// Drop every cached tree and reset loaded-language state. Idempotent.
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        let cached_trees = u32::try_from(self.cache.len()).unwrap_or(u32::MAX);
        self.disposals = self.disposals.saturating_add(cached_trees);
        self.cache.clear();
        self.cached_chars = 0;
        self.languages.clear();
        self.parser = None;
    }
}

/// Point at a UTF-8 byte offset, using byte columns to match Tree-sitter's `InputEdit`.
fn point_at_text(text: &str, byte_index: usize) -> Point {
    let limit = byte_index.min(text.len());
    let mut row = 0usize;
    let mut line_start = 0usize;
    for (index, byte) in text.bytes().enumerate().take(limit) {
        if byte == b'\n' {
            row += 1;
            line_start = index + 1;
        }
    }
    Point {
        row,
        column: limit - line_start,
    }
}

/// Port of `computeTextEdit`, expressed in UTF-8 bytes and byte-column points.
fn compute_text_edit(old_text: &str, new_text: &str) -> InputEdit {
    let old_bytes = old_text.as_bytes();
    let new_bytes = new_text.as_bytes();
    let min_length = old_bytes.len().min(new_bytes.len());

    let mut prefix = 0usize;
    while prefix < min_length && old_bytes[prefix] == new_bytes[prefix] {
        prefix += 1;
    }
    while prefix > 0 && !(old_text.is_char_boundary(prefix) && new_text.is_char_boundary(prefix)) {
        prefix -= 1;
    }

    let mut suffix = 0usize;
    let max_suffix = min_length - prefix;
    while suffix < max_suffix
        && old_bytes[old_bytes.len() - 1 - suffix] == new_bytes[new_bytes.len() - 1 - suffix]
    {
        suffix += 1;
    }
    while suffix > 0
        && !(old_text.is_char_boundary(old_bytes.len() - suffix)
            && new_text.is_char_boundary(new_bytes.len() - suffix))
    {
        suffix -= 1;
    }

    let start_byte = prefix;
    let old_end_byte = old_bytes.len() - suffix;
    let new_end_byte = new_bytes.len() - suffix;
    InputEdit {
        start_byte,
        old_end_byte,
        new_end_byte,
        start_position: point_at_text(old_text, start_byte),
        old_end_position: point_at_text(old_text, old_end_byte),
        new_end_position: point_at_text(new_text, new_end_byte),
    }
}
