//! Native workspace walker and text search engine for Agent Hub.

mod ast;
mod filters;
mod fts_tokens;
mod hnsw;
mod line_symbols;
mod powershell;
mod process_job;
mod text_search;
mod walker;

use napi::bindgen_prelude::{AsyncTask, Float32Array};
use napi_derive::napi;
use rayon::prelude::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// Must be raised together with `NATIVE_API_VERSION` in `src/native-files.js`
/// whenever an export changes incompatibly; the JavaScript loader refuses an
/// addon with another number.
pub const NATIVE_API_VERSION: u32 = 5;

#[napi(catch_unwind)]
pub fn native_api_version() -> u32 {
    NATIVE_API_VERSION
}

/// Windows: holds a program and all that it starts from now on, until `endHeldProcess` or the end of this process
/// stops them. Gives a number for `endHeldProcess`, or 0 when it cannot be held, and on other systems.
#[napi(catch_unwind)]
pub fn hold_process(pid: u32) -> u32 {
    process_job::hold(pid)
}

/// Ends the program that `holdProcess` gave this number, with everything that it started.
#[napi(catch_unwind)]
pub fn end_held_process(number: u32) -> bool {
    process_job::end(number)
}

#[napi(object)]
pub struct ParentIgnore {
    pub prefix: String,
    pub content: String,
}

#[napi(object)]
pub struct ScanOptions {
    pub root: String,
    pub max_files: Option<u32>,
    pub max_entries: Option<u32>,
    pub max_depth: Option<u32>,
    pub max_path_chars: Option<u32>,
    pub exclude_base: Option<String>,
    pub parent_ignores: Option<Vec<ParentIgnore>>,
}

#[derive(Debug)]
#[napi(object)]
pub struct ScannedFile {
    pub rel_path: String,
    pub size: f64,
    pub mtime_ms: f64,
}

#[derive(Debug)]
#[napi(object)]
pub struct ScanResult {
    pub files: Vec<ScannedFile>,
    pub truncated: bool,
    pub capped: bool,
    pub unreadable_folders: u32,
}

#[napi(object)]
pub struct TextSearchOptions {
    pub root: String,
    pub rel_paths: Vec<String>,
    pub pattern: String,
    pub is_regex: bool,
    pub ignore_case: bool,
    pub max_file_bytes: Option<u32>,
    pub snippet_max_chars: Option<u32>,
    pub deadline_ms: Option<u32>,
    pub limit: Option<u32>,
}

#[derive(Debug)]
#[napi(object)]
pub struct TextSearchHit {
    pub line_no: u32,
    pub count: u32,
    pub first_col: u32,
    pub snippet: String,
}

#[derive(Debug)]
#[napi(object)]
pub struct TextSearchFileResult {
    pub rel_path: String,
    pub hits: Vec<TextSearchHit>,
    pub total_matches: u32,
}

#[derive(Debug)]
#[napi(object)]
pub struct TextSearchResult {
    pub unsupported_regex: bool,
    pub searched_files: u32,
    pub too_large_count: u32,
    pub files: Vec<TextSearchFileResult>,
    pub stopped_early: bool,
    pub fallback_rel_paths: Vec<String>,
}

#[derive(Debug)]
#[napi(object)]
pub struct LineRange {
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct Passage {
    pub start_line: u32,
    pub end_line: u32,
    pub words: String,
}

#[derive(Debug)]
#[napi(object)]
pub struct PassageTokensResult {
    pub passages: Vec<Passage>,
    pub limited: bool,
}

#[derive(Debug)]
#[napi(object)]
pub struct PassageTokensInput {
    pub name: String,
    pub text: String,
    pub sections: Option<Vec<LineRange>>,
}

#[derive(Debug)]
#[napi(object)]
pub struct ScoredIndex {
    pub index: u32,
    pub score: f64,
}

#[napi(object)]
pub struct AstLimitsOptions {
    pub max_cached_trees: Option<u32>,
    pub max_cache_chars: Option<u32>,
    pub max_text_chars: Option<u32>,
    pub max_symbols_per_file: Option<u32>,
    pub max_name_length: Option<u32>,
    pub max_chunk_lines: Option<u32>,
    pub max_chunk_chars: Option<u32>,
    pub max_chunks_per_file: Option<u32>,
    pub max_relations_per_file: Option<u32>,
    pub max_caller_length: Option<u32>,
    pub max_import_target_length: Option<u32>,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct AstSymbolJs {
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub column: u32,
    pub start_line: u32,
    pub end_line: u32,
    pub container: Option<String>,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct AstChunkJs {
    pub start_line: u32,
    pub end_line: u32,
    pub symbol_name: Option<String>,
    pub text: String,
}

#[derive(Debug)]
#[napi(object)]
pub struct AstRelationJs {
    pub kind: String,
    pub target: String,
    pub via: Option<String>,
    pub caller: Option<String>,
    pub line: u32,
    pub column: u32,
}

#[derive(Debug)]
#[napi(object)]
pub struct RootBlockJs {
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub end_line: u32,
    pub children: Vec<RootBlockJs>,
}

#[derive(Debug)]
#[napi(object)]
pub struct AstAnalysisResultJs {
    pub symbols: Vec<AstSymbolJs>,
    pub chunks: Vec<AstChunkJs>,
    pub relations: Vec<AstRelationJs>,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct AstEncodedAnalysisResultJs {
    pub symbols: Vec<AstSymbolJs>,
    pub chunks: Vec<AstChunkJs>,
    pub relations_encoded: String,
    pub relation_count: u32,
}

#[derive(Debug, Clone)]
#[napi(object)]
pub struct AstBatchInput {
    pub rel_path: String,
    pub text: String,
}

#[derive(Debug, Clone)]
#[napi(object)]
pub struct AstFullBatchInput {
    pub rel_path: String,
    pub text: String,
    pub parse_ast: bool,
    pub line_symbols: bool,
    pub passages: bool,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct LineSymbolJs {
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub column: u32,
    pub container: Option<String>,
    pub end_line: Option<u32>,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct AstFullBatchResultJs {
    pub ast: Option<AstEncodedAnalysisResultJs>,
    pub line_symbols: Option<Vec<LineSymbolJs>>,
    pub passages: Option<Vec<Passage>>,
    pub passages_limited: bool,
}

#[derive(Debug, PartialEq)]
#[napi(object)]
pub struct AstStatsJs {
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

#[derive(Debug)]
#[napi(object)]
pub struct PowerShellResultJs {
    pub symbols: Vec<AstSymbolJs>,
    pub root_blocks: Vec<RootBlockJs>,
    pub relations: Vec<AstRelationJs>,
}

fn limit_or_default(value: Option<u32>, fallback: usize) -> usize {
    value
        .map(|value| value as usize)
        .filter(|value| *value >= 1)
        .unwrap_or(fallback)
}

fn ast_limits_from_options(options: Option<AstLimitsOptions>) -> ast::AstLimits {
    let defaults = ast::AstLimits::default();
    let Some(options) = options else {
        return defaults;
    };
    ast::AstLimits {
        max_cached_trees: limit_or_default(options.max_cached_trees, defaults.max_cached_trees),
        max_cache_chars: limit_or_default(options.max_cache_chars, defaults.max_cache_chars),
        max_text_chars: limit_or_default(options.max_text_chars, defaults.max_text_chars),
        max_symbols_per_file: limit_or_default(
            options.max_symbols_per_file,
            defaults.max_symbols_per_file,
        ),
        max_name_length: limit_or_default(options.max_name_length, defaults.max_name_length),
        max_chunk_lines: limit_or_default(options.max_chunk_lines, defaults.max_chunk_lines),
        max_chunk_chars: limit_or_default(options.max_chunk_chars, defaults.max_chunk_chars),
        max_chunks_per_file: limit_or_default(
            options.max_chunks_per_file,
            defaults.max_chunks_per_file,
        ),
        max_relations_per_file: limit_or_default(
            options.max_relations_per_file,
            defaults.max_relations_per_file,
        ),
        max_caller_length: limit_or_default(options.max_caller_length, defaults.max_caller_length),
        max_import_target_length: limit_or_default(
            options.max_import_target_length,
            defaults.max_import_target_length,
        ),
    }
}

fn ast_symbol_to_js(symbol: ast::AstSymbol) -> AstSymbolJs {
    AstSymbolJs {
        name: symbol.name,
        kind: symbol.kind,
        line: symbol.line,
        column: symbol.column,
        start_line: symbol.start_line,
        end_line: symbol.end_line,
        container: symbol.container,
    }
}

fn ast_chunk_to_js(chunk: ast::AstChunk) -> AstChunkJs {
    AstChunkJs {
        start_line: chunk.start_line,
        end_line: chunk.end_line,
        symbol_name: chunk.symbol_name,
        text: chunk.text,
    }
}

fn ast_relation_to_js(relation: ast::AstRelation) -> AstRelationJs {
    AstRelationJs {
        kind: relation.kind,
        target: relation.target,
        via: relation.via,
        caller: relation.caller,
        line: relation.line,
        column: relation.column,
    }
}

fn root_block_to_js(block: ast::RootBlock) -> RootBlockJs {
    struct Frame {
        name: String,
        kind: String,
        start_line: u32,
        end_line: u32,
        children: Vec<RootBlockJs>,
        pending: std::vec::IntoIter<ast::RootBlock>,
    }
    fn frame_from(block: ast::RootBlock) -> Frame {
        Frame {
            name: block.symbol_name.unwrap_or_default(),
            kind: block.kind.unwrap_or_default(),
            start_line: block.start_line,
            end_line: block.end_line,
            children: Vec::new(),
            pending: block.children.into_iter(),
        }
    }
    let mut stack = vec![frame_from(block)];
    loop {
        let next_child = stack.last_mut().and_then(|frame| frame.pending.next());
        if let Some(child) = next_child {
            stack.push(frame_from(child));
            continue;
        }
        let finished = stack.pop().expect("root block stack is not empty");
        let js = RootBlockJs {
            name: finished.name,
            kind: finished.kind,
            start_line: finished.start_line,
            end_line: finished.end_line,
            children: finished.children,
        };
        match stack.last_mut() {
            Some(parent) => parent.children.push(js),
            None => return js,
        }
    }
}

fn ast_analysis_to_js(result: ast::AstAnalysisResult) -> AstAnalysisResultJs {
    AstAnalysisResultJs {
        symbols: result.symbols.into_iter().map(ast_symbol_to_js).collect(),
        chunks: result.chunks.into_iter().map(ast_chunk_to_js).collect(),
        relations: result
            .relations
            .into_iter()
            .map(ast_relation_to_js)
            .collect(),
    }
}

fn ast_analysis_to_encoded_js(result: ast::AstAnalysisResult) -> AstEncodedAnalysisResultJs {
    let relations_encoded = ast::encode_relations_json(&result.relations);
    let relation_count = u32::try_from(result.relations.len()).unwrap_or(u32::MAX);
    AstEncodedAnalysisResultJs {
        symbols: result.symbols.into_iter().map(ast_symbol_to_js).collect(),
        chunks: result.chunks.into_iter().map(ast_chunk_to_js).collect(),
        relations_encoded,
        relation_count,
    }
}

fn ast_stats_to_js(stats: ast::AstStats) -> AstStatsJs {
    AstStatsJs {
        closed: stats.closed,
        cached_trees: stats.cached_trees,
        cached_chars: stats.cached_chars,
        languages: stats.languages,
        parses: stats.parses,
        full_parses: stats.full_parses,
        incremental_parses: stats.incremental_parses,
        unchanged_reuses: stats.unchanged_reuses,
        edits: stats.edits,
        evictions: stats.evictions,
        disposals: stats.disposals,
    }
}

const AST_INDEX_CLOSED_REASON: &str = "AstIndex is closed.";

fn ast_closed_error() -> napi::Error {
    napi::Error::from_reason(AST_INDEX_CLOSED_REASON)
}

fn lock_ast_core(
    inner: &Mutex<ast::NativeAstIndexCore>,
) -> MutexGuard<'_, ast::NativeAstIndexCore> {
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn try_lock_ast_core(
    inner: &Mutex<ast::NativeAstIndexCore>,
) -> Option<MutexGuard<'_, ast::NativeAstIndexCore>> {
    match inner.try_lock() {
        Ok(core) => Some(core),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}

fn close_ast_core_if_available(inner: &Mutex<ast::NativeAstIndexCore>) {
    if let Some(mut core) = try_lock_ast_core(inner) {
        core.close();
    }
}

fn check_ast_open(inner: &Mutex<ast::NativeAstIndexCore>, closed: &AtomicBool) -> napi::Result<()> {
    if closed.load(Ordering::Acquire) {
        close_ast_core_if_available(inner);
        return Err(ast_closed_error());
    }
    Ok(())
}

fn parse_ast_batch<S: AsRef<str> + Sync>(
    inner: &Mutex<ast::NativeAstIndexCore>,
    closed: &AtomicBool,
    pairs: &[(S, S)],
) -> napi::Result<Vec<Option<ast::AstAnalysisResult>>> {
    let mut core = lock_ast_core(inner);
    if closed.load(Ordering::Acquire) {
        core.close();
        return Err(ast_closed_error());
    }
    let results = match core.analyze_batch_inputs(pairs) {
        Ok(results) => results,
        Err(error) => {
            if closed.load(Ordering::Acquire) {
                core.close();
                return Err(ast_closed_error());
            }
            return Err(napi::Error::from_reason(error));
        }
    };
    if closed.load(Ordering::Acquire) {
        core.close();
        return Err(ast_closed_error());
    }
    Ok(results)
}

fn guarded_compute<T>(compute: impl FnOnce() -> napi::Result<T>) -> napi::Result<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(compute)) {
        Ok(result) => result,
        Err(_) => Err(napi::Error::from_reason("AST analysis task panicked.")),
    }
}

pub struct AnalyzeBatchEncodedTask {
    core: Arc<Mutex<ast::NativeAstIndexCore>>,
    closed: Arc<AtomicBool>,
    pairs: Vec<(String, String)>,
}

impl AnalyzeBatchEncodedTask {
    fn compute_inner(&self) -> napi::Result<Vec<Option<AstEncodedAnalysisResultJs>>> {
        let results = parse_ast_batch(&self.core, &self.closed, &self.pairs)?;
        let encoded: Vec<Option<AstEncodedAnalysisResultJs>> = results
            .into_par_iter()
            .map(|result| result.map(ast_analysis_to_encoded_js))
            .collect();
        check_ast_open(&self.core, &self.closed)?;
        Ok(encoded)
    }
}

impl napi::Task for AnalyzeBatchEncodedTask {
    type Output = Vec<Option<AstEncodedAnalysisResultJs>>;
    type JsValue = Vec<Option<AstEncodedAnalysisResultJs>>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        guarded_compute(|| self.compute_inner())
    }

    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        check_ast_open(&self.core, &self.closed)?;
        Ok(output)
    }
}

pub struct AnalyzeBatchFullTask {
    core: Arc<Mutex<ast::NativeAstIndexCore>>,
    closed: Arc<AtomicBool>,
    items: Vec<AstFullBatchInput>,
}

fn line_symbol_to_js(symbol: crate::line_symbols::LineSymbol) -> LineSymbolJs {
    LineSymbolJs {
        name: symbol.name,
        kind: symbol.kind,
        line: symbol.line,
        column: symbol.column,
        container: symbol.container,
        end_line: symbol.end_line,
    }
}

fn full_batch_result_js(
    item: AstFullBatchInput,
    ast_result: Option<ast::AstAnalysisResult>,
) -> AstFullBatchResultJs {
    let ast = ast_result.map(ast_analysis_to_encoded_js);
    let line_symbols = if item.line_symbols && ast.is_none() {
        Some(
            crate::line_symbols::extract_line_symbols(&item.rel_path, &item.text)
                .into_iter()
                .map(line_symbol_to_js)
                .collect(),
        )
    } else {
        None
    };
    let (passages, passages_limited) = if item.passages {
        let chunks = ast
            .as_ref()
            .map_or(&[][..], |result| result.chunks.as_slice());
        let sections: Vec<LineRange> = chunks
            .iter()
            .map(|chunk| LineRange {
                start_line: chunk.start_line,
                end_line: chunk.end_line,
            })
            .collect();
        let sections = (!sections.is_empty()).then_some(sections.as_slice());
        let result = crate::fts_tokens::passage_tokens(&item.rel_path, &item.text, sections);
        (Some(result.passages), result.limited)
    } else {
        (None, false)
    };
    AstFullBatchResultJs {
        ast,
        line_symbols,
        passages,
        passages_limited,
    }
}

impl AnalyzeBatchFullTask {
    fn compute_inner(&mut self) -> napi::Result<Vec<AstFullBatchResultJs>> {
        let items = std::mem::take(&mut self.items);
        check_ast_open(&self.core, &self.closed)?;
        let ast_pairs: Vec<_> = items
            .iter()
            .filter(|item| item.parse_ast)
            .map(|item| (item.rel_path.as_str(), item.text.as_str()))
            .collect();
        let parsed = if ast_pairs.is_empty() {
            Vec::new()
        } else {
            parse_ast_batch(&self.core, &self.closed, &ast_pairs)?
        };
        let ast_results = if parsed.len() == items.len() {
            parsed
        } else {
            let mut parsed = parsed.into_iter();
            items
                .iter()
                .map(|item| {
                    if item.parse_ast {
                        parsed.next().expect("one result per AST input")
                    } else {
                        None
                    }
                })
                .collect()
        };
        let results: Vec<AstFullBatchResultJs> = items
            .into_par_iter()
            .zip(ast_results.into_par_iter())
            .map(|(item, ast_result)| full_batch_result_js(item, ast_result))
            .collect();
        check_ast_open(&self.core, &self.closed)?;
        Ok(results)
    }
}

impl napi::Task for AnalyzeBatchFullTask {
    type Output = Vec<AstFullBatchResultJs>;
    type JsValue = Vec<AstFullBatchResultJs>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        guarded_compute(|| self.compute_inner())
    }

    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        check_ast_open(&self.core, &self.closed)?;
        Ok(output)
    }
}

#[napi]
pub struct NativeAstIndex {
    inner: Arc<Mutex<ast::NativeAstIndexCore>>,
    closed: Arc<AtomicBool>,
}

#[napi]
impl NativeAstIndex {
    #[napi(constructor, catch_unwind)]
    pub fn new(options: Option<AstLimitsOptions>) -> Self {
        let limits = ast_limits_from_options(options);
        Self {
            inner: Arc::new(Mutex::new(ast::NativeAstIndexCore::new(limits))),
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    #[napi(catch_unwind)]
    pub fn analyze(
        &self,
        rel_path: String,
        text: String,
    ) -> napi::Result<Option<AstAnalysisResultJs>> {
        if self.closed.load(Ordering::Acquire) {
            return Err(ast_closed_error());
        }
        let mut core = lock_ast_core(&self.inner);
        if self.closed.load(Ordering::Acquire) {
            return Err(ast_closed_error());
        }
        core.analyze(&rel_path, &text)
            .map(|result| result.map(ast_analysis_to_js))
            .map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn analyze_batch(
        &self,
        items: Vec<AstBatchInput>,
    ) -> napi::Result<Vec<Option<AstAnalysisResultJs>>> {
        if self.closed.load(Ordering::Acquire) {
            return Err(ast_closed_error());
        }
        let pairs: Vec<(String, String)> = items
            .into_iter()
            .map(|item| (item.rel_path, item.text))
            .collect();
        let mut core = lock_ast_core(&self.inner);
        if self.closed.load(Ordering::Acquire) {
            return Err(ast_closed_error());
        }
        core.analyze_batch(&pairs)
            .map(|results| {
                results
                    .into_iter()
                    .map(|result| result.map(ast_analysis_to_js))
                    .collect()
            })
            .map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn analyze_batch_encoded(
        &self,
        items: Vec<AstBatchInput>,
    ) -> AsyncTask<AnalyzeBatchEncodedTask> {
        AsyncTask::new(AnalyzeBatchEncodedTask {
            core: Arc::clone(&self.inner),
            closed: Arc::clone(&self.closed),
            pairs: items
                .into_iter()
                .map(|item| (item.rel_path, item.text))
                .collect(),
        })
    }

    #[napi(catch_unwind)]
    pub fn analyze_batch_full(
        &self,
        items: Vec<AstFullBatchInput>,
    ) -> AsyncTask<AnalyzeBatchFullTask> {
        AsyncTask::new(AnalyzeBatchFullTask {
            core: Arc::clone(&self.inner),
            closed: Arc::clone(&self.closed),
            items,
        })
    }

    #[napi(catch_unwind)]
    pub fn stats(&self) -> AstStatsJs {
        let closed = self.closed.load(Ordering::Acquire);
        match try_lock_ast_core(&self.inner) {
            Some(mut core) => {
                if closed {
                    core.close();
                }
                ast_stats_to_js(core.stats())
            }
            None => ast_stats_to_js(ast::AstStats {
                closed,
                cached_trees: 0,
                cached_chars: 0,
                languages: 0,
                parses: 0,
                full_parses: 0,
                incremental_parses: 0,
                unchanged_reuses: 0,
                edits: 0,
                evictions: 0,
                disposals: 0,
            }),
        }
    }

    #[napi(catch_unwind)]
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        close_ast_core_if_available(&self.inner);
    }
}

#[napi(catch_unwind)]
pub fn analyze_file(
    rel_path: String,
    text: String,
    options: Option<AstLimitsOptions>,
) -> napi::Result<Option<AstAnalysisResultJs>> {
    let limits = ast_limits_from_options(options);
    ast::analyze_file(&rel_path, &text, &limits)
        .map(|result| result.map(ast_analysis_to_js))
        .map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn analyze_files_batch(
    items: Vec<AstBatchInput>,
    options: Option<AstLimitsOptions>,
) -> napi::Result<Vec<Option<AstAnalysisResultJs>>> {
    let limits = ast_limits_from_options(options);
    let pairs: Vec<(String, String)> = items
        .into_iter()
        .map(|item| (item.rel_path, item.text))
        .collect();
    ast::analyze_files_batch(&pairs, &limits)
        .map(|results| {
            results
                .into_iter()
                .map(|result| result.map(ast_analysis_to_js))
                .collect()
        })
        .map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn extract_powershell(text: String, options: Option<AstLimitsOptions>) -> PowerShellResultJs {
    let limits = ast_limits_from_options(options);
    let result = powershell::extract_powershell(&text, &limits);
    PowerShellResultJs {
        symbols: result.symbols.into_iter().map(ast_symbol_to_js).collect(),
        root_blocks: result
            .root_blocks
            .into_iter()
            .map(root_block_to_js)
            .collect(),
        relations: result
            .relations
            .into_iter()
            .map(ast_relation_to_js)
            .collect(),
    }
}

#[napi(catch_unwind)]
pub fn scan_workspace(options: ScanOptions) -> napi::Result<ScanResult> {
    walker::scan_workspace(&options).map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn text_search(options: TextSearchOptions) -> napi::Result<TextSearchResult> {
    text_search::text_search(&options).map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn passage_tokens(
    name: String,
    text: String,
    sections: Option<Vec<LineRange>>,
) -> PassageTokensResult {
    fts_tokens::passage_tokens(&name, &text, sections.as_deref())
}

#[napi(catch_unwind)]
pub fn passage_tokens_batch(inputs: Vec<PassageTokensInput>) -> Vec<PassageTokensResult> {
    fts_tokens::passage_tokens_batch(&inputs)
}

#[napi(catch_unwind)]
pub fn build_hnsw_graph(vectors: Float32Array, dim: u32) -> napi::Result<String> {
    hnsw::build_hnsw_graph(vectors.as_ref(), dim).map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn query_hnsw(
    vectors: Float32Array,
    dim: u32,
    layers_json: String,
    query: Float32Array,
    limit: u32,
) -> napi::Result<Vec<u32>> {
    hnsw::query_hnsw(vectors.as_ref(), dim, &layers_json, query.as_ref(), limit)
        .map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn cosine_top_k(
    vectors: Float32Array,
    dim: u32,
    query: Float32Array,
    limit: u32,
) -> napi::Result<Vec<ScoredIndex>> {
    hnsw::cosine_top_k(vectors.as_ref(), dim, query.as_ref(), limit)
        .map_err(napi::Error::from_reason)
}

#[napi]
pub struct NativeHnsw {
    inner: hnsw::NativeHnswIndex,
}

#[napi]
impl NativeHnsw {
    #[napi(constructor, catch_unwind)]
    pub fn new(vectors: Float32Array, dim: u32, layers_json: Option<String>) -> napi::Result<Self> {
        let inner = hnsw::NativeHnswIndex::new(vectors.as_ref(), dim, layers_json.as_deref())
            .map_err(napi::Error::from_reason)?;
        Ok(Self { inner })
    }

    #[napi(catch_unwind)]
    pub fn layers_json(&self) -> napi::Result<String> {
        self.inner.layers_json().map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn query(&mut self, query: Float32Array, limit: u32) -> napi::Result<Vec<u32>> {
        self.inner
            .query(query.as_ref(), limit)
            .map_err(napi::Error::from_reason)
    }
}

#[cfg(windows)]
pub(crate) fn verify_windows_opened_file(
    file: &std::fs::File,
    canonical_root: &std::path::Path,
    full_path: &std::path::Path,
) -> bool {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::PathBuf;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_NAME_NORMALIZED, GetFileInformationByHandle, GetFinalPathNameByHandleW,
    };

    let handle: HANDLE = file.as_raw_handle();
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return false;
    }
    if info.nNumberOfLinks > 1 {
        return false;
    }
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 {
        return false;
    }

    let required =
        unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED) };
    if required == 0 || required > 32_768 {
        return false;
    }
    let mut buf = vec![0u16; required as usize];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            handle,
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || written as usize >= buf.len() {
        return false;
    }
    let final_path = PathBuf::from(OsString::from_wide(&buf[..written as usize]));
    walker::is_within_root(canonical_root, &final_path)
        && walker::normalize_for_compare(&final_path) == walker::normalize_for_compare(full_path)
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    fn strip_verbatim(path: PathBuf) -> PathBuf {
        #[cfg(windows)]
        {
            if let Some(raw) = path.to_str() {
                if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
                    return PathBuf::from(format!(r"\\{rest}"));
                }
                if let Some(rest) = raw.strip_prefix(r"\\?\") {
                    return PathBuf::from(rest);
                }
            }
        }
        path
    }

    pub(crate) struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        pub(crate) fn new(label: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let raw_base = std::env::var_os("TEMP")
                .or_else(|| std::env::var_os("TMP"))
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir);
            let base = strip_verbatim(fs::canonicalize(&raw_base).unwrap_or(raw_base));
            let name = format!(
                "agent-hub-search-engine-{label}-{}-{id}",
                std::process::id()
            );
            let path = base.join(&name);
            let _ = fs::remove_dir_all(&path);
            match fs::create_dir(&path) {
                Ok(()) => Self { path },
                Err(_) => {
                    let fallback_base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                        .join("../../target/search-engine-tests");
                    let _ = fs::create_dir_all(&fallback_base);
                    let fallback_base =
                        strip_verbatim(fs::canonicalize(&fallback_base).unwrap_or(fallback_base));
                    let fallback = fallback_base.join(&name);
                    let _ = fs::remove_dir_all(&fallback);
                    fs::create_dir(&fallback).unwrap_or_else(|err| {
                        panic!("create test temp directory {fallback:?}: {err}")
                    });
                    Self { path: fallback }
                }
            }
        }

        pub(crate) fn path(&self) -> &Path {
            &self.path
        }

        pub(crate) fn write(&self, rel_path: &str, content: &str) {
            let path = self.path.join(rel_path);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create parent directory");
            }
            fs::write(path, content).expect("write test file");
        }

        pub(crate) fn try_symlink_file(&self, link: &str, target: &str) -> bool {
            let link_path = self.path.join(link);
            let target_path = self.path.join(target);
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(target_path, link_path).is_ok()
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(target_path, link_path).is_ok()
            }
            #[cfg(not(any(unix, windows)))]
            {
                let _ = (link_path, target_path);
                false
            }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use napi::Task;

    #[test]
    fn exported_functions_use_catch_unwind() {
        let source = include_str!("lib.rs");
        let lines: Vec<&str> = source.lines().collect();
        let mut checked = 0usize;
        let mut missing = Vec::new();
        for (index, line) in lines.iter().enumerate() {
            let trimmed = line.trim();
            if !trimmed.starts_with("#[napi") {
                continue;
            }
            let Some(next) = lines.get(index + 1) else {
                continue;
            };
            if !next.trim().starts_with("pub fn ") {
                continue;
            }
            checked += 1;
            if !trimmed.contains("catch_unwind") {
                missing.push(index + 1);
            }
        }
        assert!(checked > 0, "no exported functions found in lib.rs");
        assert!(
            missing.is_empty(),
            "#[napi] on pub fn missing catch_unwind at lines: {missing:?}"
        );
    }

    fn batch_input(rel_path: &str, text: &str) -> AstBatchInput {
        AstBatchInput {
            rel_path: rel_path.to_string(),
            text: text.to_string(),
        }
    }

    fn full_input(
        rel_path: &str,
        text: &str,
        parse_ast: bool,
        line_symbols: bool,
        passages: bool,
    ) -> AstFullBatchInput {
        AstFullBatchInput {
            rel_path: rel_path.to_string(),
            text: text.to_string(),
            parse_ast,
            line_symbols,
            passages,
        }
    }

    fn encoded_task(index: &NativeAstIndex, items: Vec<AstBatchInput>) -> AnalyzeBatchEncodedTask {
        AnalyzeBatchEncodedTask {
            core: Arc::clone(&index.inner),
            closed: Arc::clone(&index.closed),
            pairs: items
                .into_iter()
                .map(|item| (item.rel_path, item.text))
                .collect(),
        }
    }

    fn full_task(index: &NativeAstIndex, items: Vec<AstFullBatchInput>) -> AnalyzeBatchFullTask {
        AnalyzeBatchFullTask {
            core: Arc::clone(&index.inner),
            closed: Arc::clone(&index.closed),
            items,
        }
    }

    #[test]
    fn analyze_batch_encoded_task_matches_sync_batch_and_stats() {
        let items = vec![
            batch_input("src/a.ts", "export function a() { return helper(); }"),
            batch_input("pkg/b.py", "def b():\n    return helper()\n"),
            batch_input("src/App.tsx", "export const App = () => <div />;"),
            batch_input("README.md", "not code"),
            batch_input("tools/run.ps1", "function Get-Thing { return 1 }"),
            batch_input("src/dup.js", "function one() {}"),
            batch_input("src/dup.js", "function one() { return two(); }"),
        ];
        let sync_index = NativeAstIndex::new(None);
        let sync_results = sync_index
            .analyze_batch(items.clone())
            .expect("sync batch succeeds");
        let pairs: Vec<(String, String)> = items
            .iter()
            .map(|item| (item.rel_path.clone(), item.text.clone()))
            .collect();
        let mut fresh_core = ast::NativeAstIndexCore::new(ast::AstLimits::default());
        let expected: Vec<Option<AstEncodedAnalysisResultJs>> = fresh_core
            .analyze_batch(&pairs)
            .expect("core batch succeeds")
            .into_iter()
            .map(|result| result.map(ast_analysis_to_encoded_js))
            .collect();

        let task_index = NativeAstIndex::new(None);
        let mut task = encoded_task(&task_index, items);
        let actual = task.compute().expect("encoded task succeeds");
        assert_eq!(actual, expected);
        for (sync_item, encoded_item) in sync_results.iter().zip(actual.iter()) {
            match (sync_item, encoded_item) {
                (Some(sync), Some(encoded)) => {
                    assert_eq!(sync.symbols, encoded.symbols);
                    assert_eq!(sync.chunks, encoded.chunks);
                }
                (None, None) => {}
                other => panic!("sync/encoded mismatch: {other:?}"),
            }
        }
        assert_eq!(task_index.stats(), sync_index.stats());
    }

    #[test]
    fn analyze_batch_full_task_combines_ast_line_symbols_and_passages() {
        let js_text = "function alpha() {\n  return helper();\n}\n";
        let py_text = "def beta():\n    return helper()\n";
        let go_text = "package main\nfunc main() {\n}\n";
        let ts_text = "export function gamma() { return 1; }";
        let items = vec![
            full_input("src/a.js", js_text, true, true, true),
            full_input("src/b.py", py_text, true, false, true),
            full_input("main.go", go_text, true, true, true),
            full_input("src/c.ts", ts_text, false, true, false),
            full_input("README.md", "hello world", false, true, true),
            full_input("", "", false, false, true),
        ];
        let index = NativeAstIndex::new(None);
        let mut task = full_task(&index, items);
        let results = task.compute().expect("full task succeeds");
        assert_eq!(results.len(), 6);

        let first = &results[0];
        let first_ast = first.ast.as_ref().expect("a.js parsed");
        assert!(!first_ast.chunks.is_empty());
        assert!(first.line_symbols.is_none());
        let sections: Vec<LineRange> = first_ast
            .chunks
            .iter()
            .map(|chunk| LineRange {
                start_line: chunk.start_line,
                end_line: chunk.end_line,
            })
            .collect();
        let expected_first_passages =
            crate::fts_tokens::passage_tokens("src/a.js", js_text, Some(&sections));
        assert_eq!(
            first.passages.as_ref(),
            Some(&expected_first_passages.passages)
        );
        assert_eq!(first.passages_limited, expected_first_passages.limited);

        let second = &results[1];
        assert!(second.ast.is_some());
        assert!(second.line_symbols.is_none());
        assert!(second.passages.is_some());

        let third = &results[2];
        assert!(third.ast.is_none());
        let expected_go_symbols: Vec<LineSymbolJs> =
            crate::line_symbols::extract_line_symbols("main.go", go_text)
                .into_iter()
                .map(line_symbol_to_js)
                .collect();
        assert_eq!(third.line_symbols.as_ref(), Some(&expected_go_symbols));
        let expected_go_passages = crate::fts_tokens::passage_tokens("main.go", go_text, None);
        assert_eq!(
            third.passages.as_ref(),
            Some(&expected_go_passages.passages)
        );
        assert_eq!(third.passages_limited, expected_go_passages.limited);

        let fourth = &results[3];
        assert!(fourth.ast.is_none());
        assert!(fourth.line_symbols.is_some());
        assert!(fourth.passages.is_none());
        assert!(!fourth.passages_limited);
        let expected_ts_symbols: Vec<LineSymbolJs> =
            crate::line_symbols::extract_line_symbols("src/c.ts", ts_text)
                .into_iter()
                .map(line_symbol_to_js)
                .collect();
        assert_eq!(fourth.line_symbols.as_ref(), Some(&expected_ts_symbols));

        let fifth = &results[4];
        assert!(fifth.ast.is_none());
        assert!(fifth.line_symbols.is_some());
        assert!(fifth.passages.is_some());
        assert!(!fifth.passages_limited);

        let sixth = &results[5];
        assert!(sixth.ast.is_none());
        assert!(sixth.line_symbols.is_none());
        assert_eq!(sixth.passages.as_ref(), Some(&Vec::new()));
        assert!(!sixth.passages_limited);

        let stats = index.stats();
        assert_eq!(stats.parses, 2);
        assert_eq!(stats.languages, 2);
    }

    #[test]
    fn async_tasks_reject_after_close_and_close_unlocked_core() {
        let index = NativeAstIndex::new(None);
        index.close();
        let mut encoded = encoded_task(&index, vec![batch_input("src/a.js", "function a() {}")]);
        let error = encoded.compute().expect_err("closed encoded task rejects");
        assert_eq!(error.reason, AST_INDEX_CLOSED_REASON);
        let mut full = full_task(
            &index,
            vec![full_input("src/a.js", "function a() {}", true, true, true)],
        );
        let error = full.compute().expect_err("closed full task rejects");
        assert_eq!(error.reason, AST_INDEX_CLOSED_REASON);

        let racing_index = NativeAstIndex::new(None);
        racing_index.closed.store(true, Ordering::Release);
        let mut racing = encoded_task(
            &racing_index,
            vec![batch_input("src/a.js", "function a() {}")],
        );
        let error = racing.compute().expect_err("racing task rejects");
        assert_eq!(error.reason, AST_INDEX_CLOSED_REASON);
        let core = lock_ast_core(&racing_index.inner);
        assert!(core.stats().closed);
    }

    #[test]
    fn stats_while_locked_reports_open_without_blocking() {
        let index = NativeAstIndex::new(None);
        let _guard = lock_ast_core(&index.inner);
        let stats = index.stats();
        assert!(!stats.closed);
    }

    #[test]
    fn stats_with_closed_flag_closes_core_and_reports_closed() {
        let index = NativeAstIndex::new(None);
        let parsed = index
            .analyze(
                "src/a.js".to_string(),
                "function a() { return 1; }".to_string(),
            )
            .expect("analyze succeeds")
            .expect("JavaScript is supported");
        assert!(!parsed.symbols.is_empty());
        let before = index.stats();
        assert!(!before.closed);
        assert_eq!(before.cached_trees, 1);
        assert_eq!(before.disposals, 0);

        index.closed.store(true, Ordering::Release);
        let stats = index.stats();
        assert!(stats.closed);
        assert_eq!(stats.cached_trees, 0);
        assert_eq!(stats.disposals, 1);
        assert!(lock_ast_core(&index.inner).stats().closed);
    }

    #[test]
    fn guarded_compute_turns_panics_into_napi_errors() {
        let result: napi::Result<()> = guarded_compute(|| panic!("boom"));
        let error = result.expect_err("panic becomes error");
        assert_eq!(error.reason, "AST analysis task panicked.");
    }
}
