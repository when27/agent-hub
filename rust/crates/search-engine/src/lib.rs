//! Native workspace walker and text search engine for Agent Hub.

mod ast;
mod filters;
mod fts_tokens;
mod hnsw;
mod powershell;
mod text_search;
mod walker;

use napi::bindgen_prelude::Float32Array;
use napi_derive::napi;

/// Must be raised together with `NATIVE_API_VERSION` in `src/native-files.js`
/// whenever an export changes incompatibly; the JavaScript loader refuses an
/// addon with another number.
pub const NATIVE_API_VERSION: u32 = 1;

#[napi(catch_unwind)]
pub fn native_api_version() -> u32 {
    NATIVE_API_VERSION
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
    pub admitted: Option<Vec<String>>,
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

#[derive(Debug)]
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

#[derive(Debug)]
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

#[derive(Debug)]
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

#[derive(Debug)]
#[napi(object)]
pub struct AstBatchInput {
    pub rel_path: String,
    pub text: String,
}

#[derive(Debug)]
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

#[napi]
pub struct NativeAstIndex {
    inner: ast::NativeAstIndexCore,
}

#[napi]
impl NativeAstIndex {
    #[napi(constructor, catch_unwind)]
    pub fn new(options: Option<AstLimitsOptions>) -> Self {
        let limits = ast_limits_from_options(options);
        Self {
            inner: ast::NativeAstIndexCore::new(limits),
        }
    }

    #[napi(catch_unwind)]
    pub fn analyze(
        &mut self,
        rel_path: String,
        text: String,
    ) -> napi::Result<Option<AstAnalysisResultJs>> {
        self.inner
            .analyze(&rel_path, &text)
            .map(|result| result.map(ast_analysis_to_js))
            .map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn analyze_batch(
        &mut self,
        items: Vec<AstBatchInput>,
    ) -> napi::Result<Vec<Option<AstAnalysisResultJs>>> {
        let pairs: Vec<(String, String)> = items
            .into_iter()
            .map(|item| (item.rel_path, item.text))
            .collect();
        self.inner
            .analyze_batch(&pairs)
            .map(|results| {
                results
                    .into_iter()
                    .map(|result| result.map(ast_analysis_to_js))
                    .collect()
            })
            .map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn stats(&self) -> AstStatsJs {
        ast_stats_to_js(self.inner.stats())
    }

    #[napi(catch_unwind)]
    pub fn close(&mut self) {
        self.inner.close();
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
}
