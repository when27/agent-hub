// Central per-project persisted path, symbol and embedding index backed by SQLite.
// node:sqlite is imported lazily so existing find_files/find_symbol tools remain usable on Node 20.
// Only metadata, symbols, chunk locations and embedding vectors are stored; never raw source text.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { HUB_ROOT } from "./config.js";
import {
  INDEX_LIMITS,
  createIgnoreChecker,
  createFileIndex,
  isIgnored,
  isUnreadable,
  matchFilePaths,
  readGitignore,
  resolveWorkspaceRoot,
  unreadableNote,
  validateFindArgs,
} from "./file-index.js";
import {
  isBlockedDirName,
  isBlockedSegment,
  isLocalSearchFileName,
  isWithinRoot,
  normalizeForCompare,
} from "./gemini-files.js";
import { SYMBOL_LIMITS, extractSymbols, languageForPath } from "./symbols.js";

import { projectFeatures, searchSchema, storeAnalysis } from "./search-store.js";
import { vectorGraph } from "./hnsw.js";
import { runSearch, createFileLabeler, createRangeKindFilter, renderHitSource } from "./advanced-search.js";
import { buildFilters, checkIndexedKind, hasMatchingFile, unknownKindMessage } from "./symbol-map.js";
import { start as startChangeWatcher } from "./change-watcher.js";
import { loadNativeSearch } from "./native-search.js";

const sessions = new WeakMap();
function resources(db) {
  if (!sessions.has(db)) sessions.set(db, {});
  return sessions.get(db);
}

const SCHEMA_VERSION = "1";
export const SYMBOL_VERSION = "9";
export const EMBEDDINGS_ENV = "AGENT_HUB_LOCAL_EMBEDDINGS";

export const LARGE_PROJECT_FILE_THRESHOLD = 10000;
const LARGE_PROJECT_APPROVAL_KEY = "allow_large";

export const PROJECT_INDEX_LIMITS = Object.freeze({
  LARGE_PROJECT_FILE_THRESHOLD,
  // Project-wide ceilings default to no limit; explicit custom limits still apply.
  MAX_FILES: Infinity,
  MAX_ENTRIES: Infinity,
  MAX_DEPTH: 12,
  MAX_PATH_CHARS: Infinity,
  MAX_SOURCE_BYTES: 256 * 1024,
  MAX_DB_FILES: Infinity,
  MAX_SYMBOL_QUERY_ROWS: Infinity,
  DEFAULT_SYMBOL_LIMIT: 20,
  MAX_SYMBOL_RESULT_LIMIT: 50,
  MAX_SYMBOL_NAME_CHARS: 200,
  MAX_SEMANTIC_QUERY_CHARS: 1000,
  DEFAULT_SEMANTIC_LIMIT: 10,
  MAX_SEMANTIC_LIMIT: 50,
  MAX_LOADED_VECTORS: Infinity,
  MAX_VECTOR_DIM: 4096,
  MAX_FILE_EMBED_CHARS: 8000,
  MAX_CHUNK_LINES: 60,
  MAX_CHUNK_CHARS: 4000,
  MAX_CHUNKS_PER_FILE: 256,
  MAX_STAGED_POSTING_BYTES: 128 * 1024 * 1024,
  MAX_TOTAL_CHUNKS: Infinity,
  MAX_TOTAL_VECTORS: Infinity,
  MAX_EMBED_BATCH: 32,
  MAX_LIST_PROJECTS: 200,
  MAX_LIST_INDEX_DIRS: 500,
  STALE_MS: 2000,
  MAX_RESPONSE_CHARS: 16384,
  MAX_DRIFT_PATHS: 5,
});

const UNBOUNDED_FILE_INDEX_OPTIONS = Object.freeze({
  maxFiles: Number.MAX_SAFE_INTEGER,
  maxEntries: Number.MAX_SAFE_INTEGER,
  maxPathChars: Number.MAX_SAFE_INTEGER,
});

const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const DEFAULT_OPENDIR_SYNC = fs.opendirSync;
const MAX_TEXT_CACHE_CHARS = 32_000_000;
const ANALYSIS_BATCH_SIZE = 64;
const IMMUTABLE_VECTOR_ITEMS = new WeakSet();
const MAX_PACKED_VECTOR_BYTES = 128 * 1024 * 1024;

function mergeLimits(custom) {
  const merged = { ...PROJECT_INDEX_LIMITS };
  if (!custom || typeof custom !== "object") return merged;
  const aliases = {
    maxFiles: "MAX_FILES",
    maxEntries: "MAX_ENTRIES",
    maxDepth: "MAX_DEPTH",
    maxPathChars: "MAX_PATH_CHARS",
    maxSourceBytes: "MAX_SOURCE_BYTES",
    maxDbFiles: "MAX_DB_FILES",
    maxLoadedVectors: "MAX_LOADED_VECTORS",
    maxSymbolQueryRows: "MAX_SYMBOL_QUERY_ROWS",
    maxTotalChunks: "MAX_TOTAL_CHUNKS",
    maxTotalVectors: "MAX_TOTAL_VECTORS",
    staleMs: "STALE_MS",
  };
  for (const [key, value] of Object.entries(custom)) {
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0) throw new Error(`limits.${key} must be a non-negative integer.`);
    const target = aliases[key] ?? key;
    if (!(target in merged)) throw new Error(`unknown limit: ${key}`);
    merged[target] = value;
  }
  if (merged.MAX_FILES < 1) merged.MAX_FILES = 1;
  if (merged.MAX_ENTRIES < 1) merged.MAX_ENTRIES = 1;
  if (merged.MAX_DEPTH < 0) merged.MAX_DEPTH = 0;
  if (merged.MAX_PATH_CHARS < 1) merged.MAX_PATH_CHARS = 1;
  if (merged.MAX_SOURCE_BYTES < 1) merged.MAX_SOURCE_BYTES = 1;
  return merged;
}

function finiteLimit(value) {
  return Number.isFinite(value) ? value : null;
}

function isLargeProjectApprovedMeta(meta) {
  return metaValue(meta, LARGE_PROJECT_APPROVAL_KEY) === "1";
}

function scanLimitsForApproval(limits, approved) {
  if (approved) return limits;
  const threshold = Number.isInteger(limits.LARGE_PROJECT_FILE_THRESHOLD)
    ? limits.LARGE_PROJECT_FILE_THRESHOLD
    : LARGE_PROJECT_FILE_THRESHOLD;
  const maxFiles = Number.isFinite(limits.MAX_FILES) ? limits.MAX_FILES : Infinity;
  const probeMax = Math.min(maxFiles, threshold + 1);
  return probeMax === limits.MAX_FILES ? limits : { ...limits, MAX_FILES: probeMax };
}

function largeProjectPauseMessage(limits) {
  const threshold = Number.isInteger(limits?.LARGE_PROJECT_FILE_THRESHOLD)
    ? limits.LARGE_PROJECT_FILE_THRESHOLD
    : LARGE_PROJECT_FILE_THRESHOLD;
  const label = value => value.toLocaleString("en-US");
  return `Warning: this project has more than ${label(threshold)} eligible files (at least ${label(threshold + 1)}). ` +
    "Indexing is paused. Ask the user: Do you want to proceed? Only after approval, retry project_index activate or refresh with allow_large:true. " +
    "For a search, approve via project_index refresh first. The saved index is unchanged.";
}

function envOptIn(env) {
  const raw = env && env[EMBEDDINGS_ENV] !== undefined ? env[EMBEDDINGS_ENV] : process.env[EMBEDDINGS_ENV];
  return /^(1|true|yes|on)$/i.test(String(raw ?? "").trim());
}

/** Base directory holding the deterministic per-root SQLite index folders. */
export function stateIndexBase({ env, stateBase } = {}) {
  let base = stateBase;
  if (!base) {
    const fromEnv = env && typeof env.AGENT_HUB_STATE_DIR === "string" && env.AGENT_HUB_STATE_DIR.trim()
      ? env.AGENT_HUB_STATE_DIR
      : process.env.AGENT_HUB_STATE_DIR;
    base = fromEnv && fromEnv.trim() ? fromEnv : HUB_ROOT;
  }
  return path.join(path.resolve(base), "local", "indexes");
}

/** Stable directory name derived from the canonical project root. */
export function canonicalRootHash(rootReal) {
  let canonicalPath = path.resolve(String(rootReal));
  try {
    canonicalPath = fs.realpathSync.native(canonicalPath);
  } catch {
    // fall back to the resolved path for a missing or invalid root
  }
  const canonical = normalizeForCompare(canonicalPath).split(path.sep).join("/");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export function indexDirectoryForRoot(rootReal, options = {}) {
  return path.join(stateIndexBase(options), canonicalRootHash(rootReal));
}

export function indexDatabasePath(rootReal, options = {}) {
  return path.join(indexDirectoryForRoot(rootReal, options), "index.sqlite");
}

function readRootInfo(rootReal) {
  let stat;
  try {
    stat = fs.lstatSync(rootReal, { bigint: true });
  } catch {
    throw new Error("project folder is no longer available.");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("project folder is no longer available.");
  let real;
  try {
    real = fs.realpathSync.native(rootReal);
  } catch {
    throw new Error("project folder is no longer available.");
  }
  if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(rootReal)) {
    throw new Error("project folder is no longer available.");
  }
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}

function sameIdentity(info, identity) {
  return Boolean(info && identity && info.dev === identity.dev && info.ino === identity.ino);
}

function isSafeRelativeFilePath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 2048) return false;
  if (/[\u0000-\u001f\u007f]/.test(relPath)) return false;
  if (relPath.includes("\\") || relPath.startsWith("/")) return false;
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) return false;
  const parts = relPath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  for (let i = 0; i < parts.length - 1; i++) {
    if (isBlockedSegment(parts[i]) || isBlockedDirName(parts[i])) return false;
  }
  return isLocalSearchFileName(parts[parts.length - 1]);
}

/**
 * Resolve a project subfolder relative to the trusted startup folder.
 * Rejects absolute paths, traversal, blocked/private folders, symlinks and junctions.
 */
export function resolveProjectSubpath(trustedRoot, rawPath, options = {}) {
  const rootReal = resolveWorkspaceRoot(trustedRoot, "startup");
  let raw = rawPath === undefined || rawPath === null ? "." : rawPath;
  if (typeof raw !== "string") throw new Error("path must be a string.");
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error("path contains invalid characters.");
  if (raw === "") raw = ".";
  if (
    raw.startsWith("/") || raw.startsWith("\\") || path.isAbsolute(raw) ||
    path.win32.isAbsolute(raw) || path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)
  ) {
    throw new Error("path must be relative to the startup folder.");
  }
  let normalized = raw.replaceAll("\\", "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/, "");
  if (normalized === "" || normalized === ".") {
    return { root: rootReal, relPath: "." };
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("path must be a relative subfolder without . or .. segments.");
  }
  for (const part of parts) {
    if (isBlockedSegment(part) || isBlockedDirName(part)) {
      throw new Error(`disallowed project path segment: ${part}`);
    }
  }
  let current = rootReal;
  for (const part of parts) {
    current = path.join(current, part);
    let lst;
    try {
      lst = fs.lstatSync(current);
    } catch {
      throw new Error(`project folder not found: ${normalized}`);
    }
    if (lst.isSymbolicLink()) throw new Error("project folder must not be or contain symlinks or junctions.");
    let real;
    try {
      real = fs.realpathSync.native(current);
    } catch {
      throw new Error(`project folder not accessible: ${normalized}`);
    }
    if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(current)) {
      throw new Error("symlinks, junctions and path aliases are not allowed in the project path.");
    }
    if (!lst.isDirectory()) throw new Error(`project path is not a directory: ${normalized}`);
  }
  if (options.stateIndexBase && isWithinRoot(normalizeForCompare(options.stateIndexBase), current)) {
    throw new Error("project folder cannot be inside the index cache directory.");
  }
  return { root: current, relPath: parts.join("/") };
}

/** Whether .gitignore rules leave a path in, sharing each folder's rules for the duration of one query. */
function ignoreFilter(rootReal, inherited = []) {
  const rulesByDir = new Map();
  return relPath => {
    let dir = "";
    let rules = inherited;
    for (const part of relPath.split("/")) {
      if (!rulesByDir.has(dir)) {
        const text = readGitignore(path.join(rootReal, dir), dir);
        rulesByDir.set(dir, text === null ? rules : rules.concat({ base: dir, checker: createIgnoreChecker(text, dir) }));
      }
      rules = rulesByDir.get(dir);
      dir = dir ? dir + "/" + part : part;
      if (isIgnored(dir, dir !== relPath, rules)) return false;
    }
    return true;
  };
}

// A persisted row may predate a nested ignore rule, so only result candidates are checked again.
function resultFilter(rootReal) {
  const unignored = ignoreFilter(rootReal);
  return relPath => Boolean(verifySafeFile(rootReal, relPath)) && unignored(relPath);
}

/** The same rules by name alone (private, ignored, unsupported), so it also answers for files that are gone. */
function nameFilter(rootReal, inherited) {
  const unignored = ignoreFilter(rootReal, inherited);
  return relPath => isSafeRelativeFilePath(relPath) && unignored(relPath);
}

function verifySafeFile(rootReal, relPath) {
  if (!isSafeRelativeFilePath(relPath)) return null;
  const fullPath = path.join(rootReal, ...relPath.split("/"));
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  let real;
  try {
    real = fs.realpathSync.native(fullPath);
  } catch {
    return null;
  }
  if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(fullPath)) return null;
  return { fullPath, stat };
}

// Rebase parent patterns on the selected folder. Never give a helper access
// above its assigned root or copy parent .gitignore contents into SQLite.
function parentScope(trustedRoot, rootReal) {
  const rules = [];
  const parentIgnores = [];
  const ancestors = [];
  const hash = createHash("sha256");
  const relative = path.relative(trustedRoot, rootReal);
  if (!relative) return { rules, digest: "", parentIgnores };
  if (!isWithinRoot(trustedRoot, rootReal)) throw new Error("Project outside startup folder.");
  const parts = relative.split(path.sep);
  let dir = trustedRoot;
  for (let i = 0; i < parts.length; i++) {
    const text = readGitignore(dir, parts.slice(0, i).join("/"));
    if (text) {
      const prefix = parts.slice(i).join("/") + "/";
      const checker = createIgnoreChecker(text, "");
      ancestors.push({ base: parts.slice(0, i).join("/"), checker });
      hash.update(JSON.stringify([prefix, text]));
      rules.push({ base: "", checker: { test: file => checker.test(prefix + file) } });
      parentIgnores.push({ prefix, content: text });
    }
    dir = path.join(dir, parts[i]);
    if (isIgnored(parts.slice(0, i + 1).join("/"), true, ancestors)) {
      throw new Error("Project is ignored by a parent .gitignore.");
    }
  }
  return { rules, digest: rules.length ? hash.digest("hex") : "", parentIgnores };
}

/** Whether a scanned file still has the size, times and identity stored in its files row. */
function matchesRow(file, row) {
  return Number(row.size) === file.size && row.mtime_ns === file.mtimeNs && row.ctime_ns === file.ctimeNs &&
    row.dev === file.dev && row.ino === file.ino;
}

/**
 * List the safe source files under a root. `known` maps paths to files rows: an unchanged known file
 * skips the costly realpath call, so pass it only when unchanged files are not going to be read.
 * `truncated` means something was left out; `capped` means the walk itself stopped early; `unreadable` counts folders
 * that may not be read.
 */
function scanSafeProjectFiles(rootReal, {
  limits,
  excludeBase,
  inherited = [],
  parentIgnores,
  admitted,
  known,
} = {}) {
  const maxFiles = limits?.MAX_FILES ?? PROJECT_INDEX_LIMITS.MAX_FILES;
  const maxEntries = limits?.MAX_ENTRIES ?? PROJECT_INDEX_LIMITS.MAX_ENTRIES;
  const maxDepth = limits?.MAX_DEPTH ?? PROJECT_INDEX_LIMITS.MAX_DEPTH;
  const maxPathChars = limits?.MAX_PATH_CHARS ?? PROJECT_INDEX_LIMITS.MAX_PATH_CHARS;
  const excluded = excludeBase ? normalizeForCompare(excludeBase) : null;
  const native = fs.opendirSync === DEFAULT_OPENDIR_SYNC ? loadNativeSearch() : null;
  let nativeResult = null;
  if (native?.scanWorkspace && !(inherited.length && !parentIgnores?.length)) {
    const nativeLimit = (value) => {
      if (!Number.isFinite(value)) return undefined;
      return Math.min(Math.max(0, Math.trunc(value)), 0xffffffff);
    };
    try {
      nativeResult = native.scanWorkspace({
        root: rootReal,
        maxFiles: nativeLimit(maxFiles),
        maxEntries: nativeLimit(maxEntries),
        maxDepth: nativeLimit(maxDepth),
        maxPathChars: nativeLimit(maxPathChars),
        excludeBase: excludeBase || undefined,
        parentIgnores: parentIgnores?.length ? parentIgnores : undefined,
        admitted: admitted ? [...admitted] : undefined,
      });
    } catch {
      // A failing addon gives no answer. The JavaScript walker below decides, refusals included.
      nativeResult = null;
    }
  }
  if (nativeResult) {
    const files = [];
    const seen = new Set();
    for (const entry of nativeResult.files ?? []) {
      const relPath = entry?.relPath;
      if (typeof relPath !== "string" || !isSafeRelativeFilePath(relPath) || seen.has(relPath)) continue;
      const fullPath = path.join(rootReal, ...relPath.split("/"));
      let lst;
      try {
        lst = fs.lstatSync(fullPath, { bigint: true });
      } catch {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const file = {
        relPath,
        size: Number(lst.size),
        mtimeNs: lst.mtimeNs.toString(),
        ctimeNs: lst.ctimeNs.toString(),
        dev: lst.dev.toString(),
        ino: lst.ino.toString(),
      };
      const row = known?.get(relPath);
      if (!(row && matchesRow(file, row))) {
        try {
          const real = fs.realpathSync.native(fullPath);
          if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(fullPath)) continue;
        } catch {
          continue;
        }
      }
      seen.add(relPath);
      files.push(file);
    }
    files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return {
      files,
      truncated: Boolean(nativeResult.truncated),
      capped: Boolean(nativeResult.capped),
      unreadable: nativeResult.unreadableFolders,
    };
  }
  const files = [];
  let visitedEntries = 0;
  let pathChars = 0;
  let truncated = false;
  let capped = false;
  let unreadable = 0;
  let stop = false;

  try {
    const rootStat = fs.lstatSync(rootReal, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("not a directory");
    const rootRealPath = fs.realpathSync.native(rootReal);
    if (!isWithinRoot(rootReal, rootRealPath) || normalizeForCompare(rootRealPath) !== normalizeForCompare(rootReal)) {
      throw new Error("alias");
    }
  } catch {
    throw new Error("workspace folder is no longer available.");
  }

  const visit = (dirFull, relDir, depth, inheritedRules) => {
    if (stop) return;
    const isRoot = !relDir; // checked above, like every other folder just before its visit
    let ignoreContent;
    try {
      ignoreContent = readGitignore(dirFull, relDir);
    } catch (error) {
      if (isRoot || !error.isFolderLocked) throw error;
      unreadable += 1;
      return;
    }
    const checker = ignoreContent === null ? null : createIgnoreChecker(ignoreContent, relDir);
    const rules = checker ? inheritedRules.concat([{ base: relDir, checker }]) : inheritedRules;

    const remaining = maxEntries - visitedEntries;
    let dir;
    try {
      dir = fs.opendirSync(dirFull);
    } catch (error) {
      if (isRoot) throw new Error("workspace folder is not readable.");
      if (isUnreadable(error)) unreadable += 1;
      return;
    }
    const names = [];
    let seen = 0;
    let complete = true;
    let readFailed = false;
    try {
      for (;;) {
        let dirent;
        try {
          dirent = dir.readSync();
        } catch {
          if (isRoot) throw new Error("workspace folder is not readable.");
          readFailed = true;
          break;
        }
        if (dirent === null) break;
        if (seen >= remaining) {
          complete = false;
          break;
        }
        seen += 1;
        names.push(dirent.name);
      }
    } finally {
      try {
        dir.closeSync();
      } catch {
        // ignore close errors
      }
    }
    if (readFailed) {
      names.length = 0;
      unreadable += 1;
    }
    visitedEntries += seen;
    if (!complete) truncated = capped = true;
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of names) {
      if (stop) break;
      if (isBlockedSegment(name)) continue;
      const entryFull = path.join(dirFull, name);
      if (excluded && isWithinRoot(excluded, entryFull)) continue;
      let lst;
      try {
        lst = fs.lstatSync(entryFull, { bigint: true });
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      const relPath = relDir ? `${relDir}/${name}` : name;
      const resolvesInPlace = () => {
        try {
          const real = fs.realpathSync.native(entryFull);
          return isWithinRoot(rootReal, real) && normalizeForCompare(real) === normalizeForCompare(entryFull);
        } catch (error) {
          if (lst.isDirectory() && isUnreadable(error)) unreadable += 1;
          return false;
        }
      };
      if (lst.isDirectory()) {
        if (isBlockedDirName(name)) continue;
        if (isIgnored(relPath, true, rules)) continue;
        if (!resolvesInPlace()) continue;
        if (depth >= maxDepth) {
          truncated = true;
          continue;
        }
        visit(entryFull, relPath, depth + 1, rules);
      } else if (lst.isFile()) {
        if (!isLocalSearchFileName(name)) continue;
        if (admitted && !admitted.has(relPath)) continue;
        if (isIgnored(relPath, false, rules)) continue;
        const file = {
          relPath,
          size: Number(lst.size),
          mtimeNs: lst.mtimeNs.toString(),
          ctimeNs: lst.ctimeNs.toString(),
          dev: lst.dev.toString(),
          ino: lst.ino.toString(),
        };
        const row = known?.get(relPath);
        if (!(row && matchesRow(file, row)) && !resolvesInPlace()) continue;
        if (files.length >= maxFiles || pathChars + relPath.length > maxPathChars) {
          truncated = capped = true;
          stop = true;
          break;
        }
        files.push(file);
        pathChars += relPath.length;
      }
    }
    if (!complete) stop = true;
  };

  visit(rootReal, "", 0, inherited);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { files, truncated, capped, unreadable };
}

const MAX_DRIFT_CHARS = 600;

/** One line naming files that differ from the index, or "" when it is current. */
function formatDrift({ changed, added, deletedCount }, maxPaths) {
  const counts = [[changed.length, "changed"], [added.length, "new"], [deletedCount, "deleted"]]
    .filter(([count]) => count).map(([count, label]) => `${count} ${label}`);
  if (!counts.length) return "";
  const paths = [...changed, ...added];
  const named = paths.slice(0, maxPaths).join(", ");
  const shown = named.length > MAX_DRIFT_CHARS ? named.slice(0, MAX_DRIFT_CHARS) + "..."
    : named + (paths.length > maxPaths ? ", ..." : "");
  return `[agent-hub: files differ from the index (${counts.join(", ")}), so results may be incomplete` +
    (shown ? `; check directly: ${shown}]` : "]");
}

const CUT_NOTE = "\n[agent-hub: output cut at the response limit; lower limit or narrow with path]";

/** Fit an answer and its closing notes in the response limit. A cut falls between lines and is always announced. */
function fitResponse(text, notes = "") {
  const ending = notes ? "\n" + notes : "";
  const room = PROJECT_INDEX_LIMITS.MAX_RESPONSE_CHARS - ending.length;
  if (text.length <= room) return text + ending;
  const lastLineEnd = text.lastIndexOf("\n", room - CUT_NOTE.length);
  return text.slice(0, lastLineEnd > 0 ? lastLineEnd : room - CUT_NOTE.length) + CUT_NOTE + ending;
}

function safeReadText(rootReal, relPath, metadata, maxBytes) {
  if (metadata && metadata.size > maxBytes) return { ok: false, reason: "too large", permanent: true };
  const verified = verifySafeFile(rootReal, relPath);
  if (!verified) return { ok: false, reason: "not a regular safe file", permanent: true };
  let fd;
  try {
    fd = fs.openSync(verified.fullPath, OPEN_READ_FLAGS);
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile()) return { ok: false, reason: "not a regular file", permanent: true };
    if (fst.nlink > 1n) return { ok: false, reason: "hard-linked files are not indexed", permanent: true };
    const fstSize = Number(fst.size);
    if (metadata && (fstSize !== metadata.size || fst.mtimeNs.toString() !== metadata.mtimeNs ||
        fst.ctimeNs.toString() !== metadata.ctimeNs || fst.dev.toString() !== metadata.dev || fst.ino.toString() !== metadata.ino)) {
      return { ok: false, reason: "file changed during refresh", permanent: false };
    }
    if (fstSize > maxBytes) return { ok: false, reason: "too large", permanent: true };
    const size = fstSize;
    const stamp = `${fstSize}:${fst.mtimeNs}:${fst.ctimeNs}:${fst.dev}:${fst.ino}`;
    if (size === 0) return { ok: true, text: "", stamp };
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const slice = buffer.subarray(0, offset);
    if (slice.includes(0)) return { ok: false, reason: "binary", permanent: true };
    return { ok: true, text: slice.toString("utf8"), stamp };
  } catch (err) {
    if (err && (err.code === "ELOOP" || err.code === "EMLINK")) {
      return { ok: false, reason: "symlinks and junctions are not allowed", permanent: true };
    }
    return { ok: false, reason: "unreadable", permanent: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

let sqlitePromise;
async function loadSqlite() {
  if (!sqlitePromise) {
    sqlitePromise = import("node:sqlite").catch((err) => {
      sqlitePromise = undefined;
      throw new Error(`Persistent project indexes require Node.js 24+ with node:sqlite (${err?.message || err}).`);
    });
    return sqlitePromise;
  }
  return sqlitePromise;
}

// State roots are configured by the host. Their local/indexes subtree must never
// redirect SQLite or its journal files through a link inside a checkout.
function checkDatabasePath(dbPath, readOnly) {
  const projectDir = path.dirname(dbPath);
  const indexes = path.dirname(projectDir);
  const local = path.dirname(indexes);
  const stateBase = path.dirname(local);
  if (!readOnly) fs.mkdirSync(stateBase, { recursive: true });
  let parentReal;
  try {
    parentReal = fs.realpathSync.native(stateBase);
  } catch {
    throw new Error("Unsafe index directory.");
  }
  for (const [dir, expectedName] of [
    [local, "local"],
    [indexes, "indexes"],
    [projectDir, path.basename(projectDir)],
  ]) {
    if (!readOnly && !fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe index directory.");
    const expected = path.join(parentReal, expectedName);
    const real = fs.realpathSync.native(dir);
    if (normalizeForCompare(real) !== normalizeForCompare(expected)) {
      throw new Error("Unsafe index directory: project index folder is redirected.");
    }
    parentReal = real;
  }
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = fs.lstatSync(dbPath + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) {
      throw new Error("Unsafe index database or journal file.");
    }
  }
}

async function openDatabase(dbPath, { readOnly = false } = {}) {
  const { DatabaseSync } = await loadSqlite();
  checkDatabasePath(dbPath, readOnly);
  if (readOnly) {
    let stat;
    try {
      stat = fs.lstatSync(dbPath);
    } catch {
      throw new Error("index database does not exist.");
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("index database is not a regular file.");
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    } catch (err) {
      try {
        db?.close();
      } catch {
        // ignore
      }
      throw new Error(`cannot open project index database (${err?.message || err}).`);
    }
    return db;
  }
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    ensureSchema(db);
  } catch (err) {
    try {
      db?.close();
    } catch {
      // ignore
    }
    throw new Error(`cannot open project index database (${err?.message || err}).`);
  }
  return db;
}

function ensureSchema(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        rel_path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime_ns TEXT NOT NULL,
        ctime_ns TEXT NOT NULL,
        dev TEXT NOT NULL,
        ino TEXT NOT NULL,
        symbols_state INTEGER NOT NULL DEFAULT 0,
        embed_state INTEGER NOT NULL DEFAULT 0,
        embed_model TEXT,
        truncated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS symbols (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rel_path TEXT NOT NULL REFERENCES files(rel_path) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        line INTEGER NOT NULL,
        column INTEGER NOT NULL,
        end_line INTEGER,
        container TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_symbols_name_nocase ON symbols(name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_symbols_path ON symbols(rel_path);
      CREATE TABLE IF NOT EXISTS vectors (
        rel_path TEXT NOT NULL REFERENCES files(rel_path) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        symbol_name TEXT,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        text_hash TEXT,
        PRIMARY KEY (rel_path, kind, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS idx_vectors_path ON vectors(rel_path);
    `);
    const vectorColumns = db.prepare("PRAGMA table_info(vectors)").all();
    if (!vectorColumns.some(column => column.name === "text_hash")) {
      db.exec("ALTER TABLE vectors ADD COLUMN text_hash TEXT");
    }
    searchSchema(db);
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version");
    if (row && String(row.value) !== SCHEMA_VERSION) {
      throw new Error(`unsupported project index schema version: ${row.value}.`);
    }
    if (!row) {
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)").run("schema_version", SCHEMA_VERSION);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

function closeDb(db) {
  const state = sessions.get(db);
  state?.ast?.close();
  state?.lsp?.close().catch(() => {});
  sessions.delete(db);
  if (!db) return;
  try {
    db.close();
  } catch {
    // ignore close errors
  }
}

function readMeta(db) {
  const rows = db.prepare("SELECT key, value FROM meta LIMIT 1000").all();
  const meta = new Map();
  for (const row of rows) meta.set(String(row.key), String(row.value));
  return meta;
}

function metaValue(meta, key, fallback = "") {
  return meta.has(key) ? meta.get(key) : fallback;
}

function pathsTruncated(meta) {
  const value = metaValue(meta, "paths_truncated");
  return (value === "0" || value === "1" ? value : metaValue(meta, "truncated")) === "1";
}

/**
 * What the stored index leaves out, by cause, so each tool reports only the limit that affects it:
 * paths (the scan stopped early), partial (files over a per-file limit) and unembedded (no vectors).
 */
function indexGaps(db, meta) {
  const partial = Number(db.prepare("SELECT COUNT(*) AS c FROM files WHERE truncated != 0").get()?.c ?? 0);
  const model = metaValue(meta, "embedding_model");
  let unembedded = 0;
  if (model) {
    unembedded = Number(db.prepare(`
      SELECT COUNT(*) AS c FROM files f
      WHERE f.embed_state != 2
        AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.rel_path = f.rel_path AND v.model = ?)
    `).get(model)?.c ?? 0);
  } else if (metaValue(meta, "embeddings_enabled") === "1") {
    unembedded = Number(db.prepare("SELECT COUNT(*) AS c FROM files WHERE embed_state != 2").get()?.c ?? 0);
  }
  return {
    // An index last written before causes were stored only knows that something was cut.
    paths: pathsTruncated(meta),
    unreadable: Number(metaValue(meta, "unreadable_folders", 0)),
    partial,
    unembedded,
  };
}

const countFiles = count => `${count} ${count === 1 ? "file" : "files"}`;

function unembeddedNote(count) {
  return `${countFiles(count)} ${count === 1 ? "has" : "have"} no vectors, so meaning search cannot find ${count === 1 ? "it" : "them"}`;
}

function partialNote(count) {
  return `${countFiles(count)} over a per-file limit, only partly indexed`;
}

function searchGapNote(tool, db, meta, { semanticRan = false, semanticTruncated = false } = {}) {
  if (tool !== "keyword_search" && tool !== "hybrid_search") return "";
  const gaps = indexGaps(db, meta);
  const notes = [];
  if (tool === "keyword_search") {
    if (gaps.paths) notes.push("keyword index truncated");
    if (gaps.partial) notes.push(partialNote(gaps.partial));
  } else {
    if (gaps.paths || semanticTruncated) notes.push("index truncated");
    if (gaps.partial) notes.push(partialNote(gaps.partial));
    if (semanticRan && gaps.unembedded) notes.push(unembeddedNote(gaps.unembedded));
  }
  if (gaps.unreadable) notes.push(unreadableNote(gaps.unreadable));
  return notes.length ? `[agent-hub: ${notes.join("; ")}]` : "";
}

function metaMatchesRoot(meta, rootReal, rootHash) {
  const current = readRootInfo(rootReal);
  return metaValue(meta, "schema_version") === SCHEMA_VERSION &&
    metaValue(meta, "root_dev") === current.dev && metaValue(meta, "root_ino") === current.ino &&
    metaValue(meta, "root_hash") === rootHash &&
    metaValue(meta, "root_real") !== "" &&
    normalizeForCompare(metaValue(meta, "root_real")) === normalizeForCompare(rootReal);
}

function validateOpenMeta(db, rootReal, rootHash) {
  const meta = readMeta(db);
  if (!metaMatchesRoot(meta, rootReal, rootHash)) {
    throw new Error("project index metadata does not match this project folder; refresh or rebuild the index.");
  }
  return meta;
}

function normalizeEmbeddingVector(vector, maxDim = PROJECT_INDEX_LIMITS.MAX_VECTOR_DIM) {
  if (!(vector instanceof Float32Array) && !Array.isArray(vector)) {
    throw new Error("Local embeddings must return Float32Array vectors.");
  }
  if (vector.length < 1 || vector.length > maxDim) throw new Error("Local embeddings returned an invalid vector dimension.");
  const out = new Float32Array(vector.length);
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    const value = Number(vector[i]);
    if (!Number.isFinite(value)) throw new Error("Local embeddings returned a non-finite vector value.");
    out[i] = value;
    norm += value * value;
  }
  if (!Number.isFinite(norm) || norm <= 0) throw new Error("Local embeddings returned a zero or invalid vector.");
  const inverse = 1 / Math.sqrt(norm);
  for (let i = 0; i < out.length; i++) out[i] *= inverse;
  return out;
}

function vectorToBlob(vector) {
  const buffer = Buffer.allocUnsafe(vector.length * 4);
  for (let i = 0; i < vector.length; i++) buffer.writeFloatLE(vector[i], i * 4);
  return buffer;
}

function blobToVector(blob, dim) {
  if (!blob || !Number.isInteger(dim) || dim < 1 || dim > PROJECT_INDEX_LIMITS.MAX_VECTOR_DIM) return null;
  let buffer;
  try {
    if (Buffer.isBuffer(blob)) buffer = blob;
    else if (blob instanceof ArrayBuffer) buffer = Buffer.from(blob);
    else if (ArrayBuffer.isView(blob)) buffer = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    else return null;
  } catch {
    return null;
  }
  if (buffer.byteLength !== dim * 4) return null;
  const vector = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    const value = buffer.readFloatLE(i * 4);
    if (!Number.isFinite(value)) return null;
    vector[i] = value;
  }
  try {
    return normalizeEmbeddingVector(vector);
  } catch {
    return null;
  }
}

function buildEmbeddingInputs(relPath, text, symbols, limits) {
  const lines = String(text ?? "").split(/\r?\n/);
  const chunks = [];
  let startLine = 1;
  let buffer = [];
  let chars = 0;
  let limited = false;
  const flush = (endLine) => {
    if (!buffer.length) {
      startLine = endLine + 1;
      return;
    }
    const body = buffer.join("\n").trim();
    if (body) {
      let symbolName = null;
      if (symbols?.length) {
        const match = symbols.find((symbol) => symbol.line >= startLine && symbol.line <= endLine);
        if (match) symbolName = match.name;
      }
      chunks.push({
        startLine,
        endLine,
        symbolName,
        text: `${relPath}${symbolName ? " " + symbolName : ""}\n${body}`,
      });
    }
    buffer = [];
    chars = 0;
    startLine = endLine + 1;
  };
  for (let i = 0; i < lines.length; i++) {
    if (chunks.length >= limits.MAX_CHUNKS_PER_FILE) {
      if (lines.slice(i).some((line) => line.trim())) limited = true;
      break;
    }
    let line = lines[i];
    if (line.length > limits.MAX_CHUNK_CHARS) line = line.slice(0, limits.MAX_CHUNK_CHARS);
    const cost = line.length + 1;
    if (buffer.length && (buffer.length >= limits.MAX_CHUNK_LINES || chars + cost > limits.MAX_CHUNK_CHARS)) {
      flush(i);
    }
    if (chunks.length >= limits.MAX_CHUNKS_PER_FILE) {
      if (lines.slice(i).some((line) => line.trim())) limited = true;
      break;
    }
    buffer.push(line);
    chars += cost;
  }
  if (buffer.length) flush(lines.length);
  return {
    fileText: `${relPath}\n${String(text ?? "").slice(0, limits.MAX_FILE_EMBED_CHARS)}`,
    chunks,
    lineCount: Math.max(1, lines.length),
    limited,
  };
}

function embeddingTextHash(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readReusableVectors(db, relPath, model) {
  const reusable = new Map();
  let rows;
  try {
    rows = db.prepare(`
      SELECT kind, chunk_index, start_line, end_line, model, dim, vector, text_hash
      FROM vectors WHERE rel_path = ?
    `).all(relPath);
  } catch {
    return reusable;
  }
  for (const row of rows) {
    const hash = typeof row.text_hash === "string" ? row.text_hash : "";
    if (!hash || reusable.has(hash)) continue;
    if (String(row.model ?? "") !== model) continue;
    if (row.kind !== "file" && row.kind !== "chunk") continue;
    const chunkIndex = Number(row.chunk_index);
    const startLine = Number(row.start_line);
    const endLine = Number(row.end_line);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) continue;
    if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine) continue;
    const dim = Number(row.dim);
    if (!Number.isInteger(dim) || dim < 1 || dim > PROJECT_INDEX_LIMITS.MAX_VECTOR_DIM) continue;
    const vector = blobToVector(row.vector, dim);
    if (!vector) continue;
    reusable.set(hash, { vector, hash });
  }
  return reusable;
}

function normalizeSymbolNameQuery(raw) {
  if (typeof raw !== "string") return { error: "name must be a non-empty string." };
  if (raw.length > PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS) {
    return { error: `name exceeds maximum length (${PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS} chars).` };
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { error: "name contains invalid characters." };
  const name = raw.trim();
  if (!name) return { error: "name must be a non-empty string." };
  return { name };
}

export function validateSymbolArgs(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { error: "find_symbol arguments must be an object." };
  }
  const nameResult = normalizeSymbolNameQuery(args.name ?? args.query);
  if (nameResult.error) return { error: nameResult.error };
  let kind = null;
  if (args.kind !== undefined && args.kind !== null) {
    if (typeof args.kind !== "string" || !/^[a-z_]{1,40}$/i.test(args.kind.trim())) {
      return { error: "kind must be a symbol kind such as function, class or method." };
    }
    kind = args.kind.trim().toLowerCase();
  }
  let limit = PROJECT_INDEX_LIMITS.DEFAULT_SYMBOL_LIMIT;
  if (args.limit !== undefined && args.limit !== null) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > PROJECT_INDEX_LIMITS.MAX_SYMBOL_RESULT_LIMIT) {
      return { error: `limit must be an integer from 1 to ${PROJECT_INDEX_LIMITS.MAX_SYMBOL_RESULT_LIMIT}.` };
    }
    limit = args.limit;
  }
  if (args.refresh !== undefined && typeof args.refresh !== "boolean") {
    return { error: "refresh must be a boolean." };
  }
  return { name: nameResult.name, kind, limit, refresh: args.refresh === true };
}

export function validateSemanticArgs(args, maxLimit = PROJECT_INDEX_LIMITS.MAX_SEMANTIC_LIMIT) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { error: "semantic_search arguments must be an object." };
  }
  if (typeof args.query !== "string") return { error: "query must be a non-empty string." };
  if (args.query.length > PROJECT_INDEX_LIMITS.MAX_SEMANTIC_QUERY_CHARS) {
    return { error: `query exceeds maximum length (${PROJECT_INDEX_LIMITS.MAX_SEMANTIC_QUERY_CHARS} chars).` };
  }
  if (/[\u0000-\u001f\u007f]/.test(args.query)) return { error: "query contains invalid characters." };
  const query = args.query.trim();
  if (!query) return { error: "query must be a non-empty string." };
  let limit = PROJECT_INDEX_LIMITS.DEFAULT_SEMANTIC_LIMIT;
  if (args.limit !== undefined && args.limit !== null) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > maxLimit) {
      return { error: `limit must be an integer from 1 to ${maxLimit}.` };
    }
    limit = args.limit;
  }
  if (args.refresh !== undefined && typeof args.refresh !== "boolean") {
    return { error: "refresh must be a boolean." };
  }
  if (args.skip_tests !== undefined && typeof args.skip_tests !== "boolean") {
    return { error: "skip_tests must be a boolean." };
  }
  if (args.include_source !== undefined && typeof args.include_source !== "boolean") {
    return { error: "include_source must be a boolean." };
  }
  try {
    buildFilters(args);
  } catch (err) {
    return { error: err?.message || "Invalid search filter." };
  }
  return {
    query,
    limit,
    refresh: args.refresh === true,
    path: args.path,
    skip_tests: args.skip_tests === true,
    kind: args.kind,
    include_source: args.include_source === true,
  };
}

function fuzzyMatch(text, term) {
  let from = 0;
  let first = -1;
  let last = -1;
  let gaps = 0;
  for (const ch of term) {
    const found = text.indexOf(ch, from);
    if (found === -1) return null;
    if (first === -1) first = found;
    if (last !== -1) gaps += found - last - 1;
    last = found;
    from = found + 1;
  }
  return { first, gaps, span: last - first + 1 };
}

function scoreSymbolTerm(displayName, plainName, term) {
  if (plainName === term || displayName === term) return 0;
  if (plainName.startsWith(term)) return 1 + (plainName.length - term.length) * 0.01;
  if (displayName.startsWith(term)) return 1.5 + (displayName.length - term.length) * 0.01;
  const plainIndex = plainName.indexOf(term);
  if (plainIndex !== -1) return 2 + plainIndex * 0.05 + (plainName.length - term.length) * 0.01;
  const displayIndex = displayName.indexOf(term);
  if (displayIndex !== -1) return 3 + displayIndex * 0.02 + (displayName.length - term.length) * 0.01;
  const fuzzy = fuzzyMatch(plainName, term) ?? fuzzyMatch(displayName, term);
  if (fuzzy) {
    return 10 + fuzzy.first * 0.1 + fuzzy.gaps * 0.3 + (fuzzy.span - term.length) * 0.03;
  }
  return null;
}

function rankSymbolEntries(entries, validated) {
  const terms = validated.name.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [];
  for (const entry of entries) {
    if (validated.kind && entry.kind !== validated.kind) continue;
    const plainName = String(entry.name).toLowerCase();
    const displayName = (entry.container ? `${entry.container}.${entry.name}` : entry.name).toLowerCase();
    let score = 0;
    let matched = true;
    for (const term of terms) {
      const termScore = scoreSymbolTerm(displayName, plainName, term);
      if (termScore === null) {
        matched = false;
        break;
      }
      score += termScore;
    }
    if (matched) matches.push({ ...entry, score });
  }
  matches.sort((a, b) =>
    a.score - b.score ||
    (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0) ||
    a.line - b.line ||
    a.column - b.column ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return matches;
}

/** Turn stored rows into entries, leaving out unsafe ones. Rows of one file follow each other, so its path is checked once. */
function symbolRowsToEntries(rows) {
  const entries = [];
  let checkedPath;
  let isSafe = false;
  for (const row of rows) {
    if (row.rel_path !== checkedPath) {
      checkedPath = row.rel_path;
      isSafe = isSafeRelativeFilePath(checkedPath);
    }
    const entry = isSafe ? symbolRowToEntry(row) : null;
    if (entry) entries.push(entry);
  }
  return entries;
}

function symbolRowToEntry(row) {
  const name = typeof row.name === "string" ? row.name : "";
  const kind = typeof row.kind === "string" ? row.kind : "";
  const line = Number(row.line);
  const column = Number(row.column);
  const endLine = row.end_line === null || row.end_line === undefined ? undefined : Number(row.end_line);
  const container = typeof row.container === "string" && row.container.trim() ? row.container.trim() : undefined;
  if (!name || name.length > PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS || /[\u0000-\u001f\u007f]/.test(name)) return null;
  if (!/^[a-z_]{1,40}$/.test(kind)) return null;
  if (!Number.isInteger(line) || line < 1 || line > 1e9 || !Number.isInteger(column) || column < 1 || column > 1e9) return null;
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < line || endLine > 1e9)) return null;
  if (container && (container.length > PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS || /[\u0000-\u001f\u007f]/.test(container))) return null;
  return {
    relPath: String(row.rel_path),
    name,
    kind,
    line,
    column,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(container ? { container } : {}),
  };
}

function buildSymbolResult(validated, ranked, rootReal, limit, limits, { indexed = ranked.length, indexTruncated = false, partial = 0, unreadable = 0 } = {}) {
  const allowed = resultFilter(rootReal);
  const selected = [];
  let chars = 0;
  for (const entry of ranked) {
    if (selected.length >= limit) break;
    if (!allowed(entry.relPath)) continue;
    const display = `${entry.relPath}:${entry.line}:${entry.column} ${entry.kind} ${entry.container ? entry.container + "." : ""}${entry.name}`;
    if (chars + display.length + 1 > INDEX_LIMITS.MAX_RESULT_CHARS) break;
    selected.push({
      path: entry.relPath,
      line: entry.line,
      column: entry.column,
      kind: entry.kind,
      name: entry.name,
      ...(entry.container ? { container: entry.container } : {}),
      ...(entry.endLine !== undefined ? { endLine: entry.endLine } : {}),
    });
    chars += display.length + 1;
  }
  return {
    query: validated.name,
    ...(validated.kind ? { kind: validated.kind } : {}),
    matches: selected,
    total: ranked.length,
    truncated: selected.length < ranked.length || ranked.length > limit,
    indexed,
    indexTruncated,
    partial,
    unreadable,
  };
}

export function formatFindSymbolResult(result) {
  if (!result || typeof result !== "object") return "find_symbol failed.";
  if (result.error) return result.error;
  const lines = result.matches.map((match) =>
    `${match.path}:${match.line}:${match.column} ${match.kind} ${match.container ? match.container + "." : ""}${match.name}`);
  if (!lines.length) {
    lines.push(`No workspace symbols matched "${result.query}".`);
  }
  const remaining = result.total - result.matches.length;
  const notes = [];
  if (result.matches.length && remaining > 0) notes.push(`showing ${result.matches.length} of ${result.total} symbols`);
  if (result.indexTruncated) notes.push("symbol index truncated");
  if (result.unreadable) notes.push(unreadableNote(result.unreadable));
  if (result.partial) notes.push(partialNote(result.partial));
  if (notes.length) lines.push(`[agent-hub: ${notes.join("; ")}]`);
  return lines.join("\n");
}

function formatSemanticResult(result) {
  if (!result || typeof result !== "object") return "semantic_search failed.";
  if (result.error) return result.error;
  const lines = result.matches.map((match) =>
    `${match.score.toFixed(4)}  ${match.path}:${match.startLine}-${match.endLine}` +
    (match.label ? `  ${match.label}` : ""));
  if (!lines.length) {
    lines.push(`No semantic search matches for "${result.query}".`);
  }
  const remaining = result.total - result.matches.length;
  const notes = [];
  if (result.matches.length && remaining > 0) notes.push(`showing ${result.matches.length} of ${result.total} matches`);
  if (result.indexTruncated) notes.push("vector index truncated");
  if (result.unreadable) notes.push(unreadableNote(result.unreadable));
  if (result.partial) notes.push(partialNote(result.partial));
  if (result.unembedded) notes.push(unembeddedNote(result.unembedded));
  const noteLines = [];
  if (notes.length) noteLines.push(`[agent-hub: ${notes.join("; ")}]`);
  if (result.note) noteLines.push(result.note);
  let body = lines.join("\n");
  if (result.source) body += "\n\n" + result.source;
  return fitResponse(body, noteLines.join("\n"));
}

function loadVectorsFromDb(db, rootReal, meta, limits) {
  const expectedModel = metaValue(meta, "embedding_model");
  if (!expectedModel) {
    const items = [];
    IMMUTABLE_VECTOR_ITEMS.add(items);
    return { items, truncated: false };
  }
  let rows;
  try {
    const select = `
      SELECT v.rel_path, v.kind, v.chunk_index, v.start_line, v.end_line,
             v.symbol_name, v.model, v.dim, v.vector, f.size, f.mtime_ns, f.ctime_ns, f.dev, f.ino
      FROM vectors v JOIN files f ON f.rel_path = v.rel_path
      ORDER BY v.rel_path, v.kind, v.chunk_index
    `;
    const maxVectors = finiteLimit(limits.MAX_LOADED_VECTORS);
    rows = maxVectors === null
      ? db.prepare(select).all()
      : db.prepare(`${select} LIMIT ?`).all(maxVectors + 1);
  } catch {
    const items = [];
    IMMUTABLE_VECTOR_ITEMS.add(items);
    return { items, truncated: false };
  }
  const maxVectors = finiteLimit(limits.MAX_LOADED_VECTORS);
  const truncated = maxVectors !== null && rows.length > maxVectors;
  if (truncated) rows = rows.slice(0, maxVectors);
  const items = [];
  for (const row of rows) {
    const relPath = String(row.rel_path ?? "");
    if (!isSafeRelativeFilePath(relPath)) continue;
    if (String(row.model ?? "") !== expectedModel) continue;
    const kind = row.kind === "file" || row.kind === "chunk" ? row.kind : null;
    if (!kind) continue;
    const chunkIndex = Number(row.chunk_index);
    const startLine = Number(row.start_line);
    const endLine = Number(row.end_line);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) continue;
    if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine) continue;
    const dim = Number(row.dim);
    const vector = blobToVector(row.vector, dim);
    if (!vector) continue;
    const symbolName = typeof row.symbol_name === "string" && row.symbol_name.trim()
      ? row.symbol_name.trim().slice(0, PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS)
      : null;
    items.push({
      relPath, kind, chunkIndex, startLine, endLine, symbolName,
      stamp: [row.size, row.mtime_ns, row.ctime_ns, row.dev, row.ino].join(":"),
      model: expectedModel, dim: vector.length, vector,
    });
  }
  IMMUTABLE_VECTOR_ITEMS.add(items);
  return { items, truncated };
}

const packedVectorCache = new WeakMap();

function buildPackedVectors(items, chunkRanges) {
  const dim = items[0]?.dim;
  if (!(Number.isInteger(dim) && dim > 0 && dim <= PROJECT_INDEX_LIMITS.MAX_VECTOR_DIM)) return null;
  if (chunkRanges) {
    const chunkItems = [];
    for (const item of items) {
      const vector = item?.vector;
      if (!item || item.dim !== dim || !(vector instanceof Float32Array) || vector.length !== dim) return null;
      for (let i = 0; i < dim; i += 1) {
        if (!Number.isFinite(vector[i])) return null;
      }
      if (item.kind === "chunk") chunkItems.push(item);
    }
    if (chunkItems.length * dim * 4 > MAX_PACKED_VECTOR_BYTES) return null;
    const packedChunks = new Float32Array(chunkItems.length * dim);
    for (let index = 0; index < chunkItems.length; index += 1) {
      packedChunks.set(chunkItems[index].vector, index * dim);
    }
    return { dim, chunkItems, packedChunks };
  }
  if (items.length * dim * 4 > MAX_PACKED_VECTOR_BYTES) return null;
  const packedAll = new Float32Array(items.length * dim);
  const paths = new Set();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const vector = item?.vector;
    if (!item || item.dim !== dim || !(vector instanceof Float32Array) || vector.length !== dim) return null;
    const offset = index * dim;
    for (let i = 0; i < dim; i += 1) {
      const value = vector[i];
      if (!Number.isFinite(value)) return null;
      packedAll[offset + i] = value;
    }
    paths.add(item.relPath);
  }
  return { dim, packedAll, distinctPathCount: paths.size };
}

function packedVectorsFor(items, chunkRanges) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const slot = chunkRanges ? "chunks" : "all";
  const cacheable = IMMUTABLE_VECTOR_ITEMS.has(items);
  let cached = cacheable ? packedVectorCache.get(items) : null;
  if (cached && Object.prototype.hasOwnProperty.call(cached, slot)) return cached[slot];
  const packedInfo = buildPackedVectors(items, chunkRanges);
  if (cacheable) {
    if (!cached) {
      cached = {};
      packedVectorCache.set(items, cached);
    }
    cached[slot] = packedInfo;
  }
  return packedInfo;
}

function finiteFloat32Vector(vector) {
  if (!(vector instanceof Float32Array)) return false;
  for (let i = 0; i < vector.length; i += 1) {
    if (!Number.isFinite(vector[i])) return false;
  }
  return true;
}

function compareChunkMatches(a, b) {
  return b.score - a.score ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    a.startLine - b.startLine ||
    a.endLine - b.endLine;
}

function comparePathMatches(a, b) {
  return b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function nativeScoringSearch({
  native, packedInfo, items, query, queryVector, chunkRanges, limit, truncated, passes,
}) {
  if (!packedInfo || packedInfo.dim !== queryVector.length) return null;
  if (!finiteFloat32Vector(queryVector)) return null;
  const { dim } = packedInfo;
  if (chunkRanges) {
    const { chunkItems, packedChunks } = packedInfo;
    const total = chunkItems.length;
    if (!total) {
      return { query, matches: [], total: 0, truncated: false, indexed: items.length, indexTruncated: truncated };
    }
    const fetchK = Math.min(total, Math.max(limit * 8, 128));
    let scored;
    try {
      scored = native.cosineTopK(packedChunks, dim, queryVector, fetchK);
    } catch {
      return null;
    }
    if (!Array.isArray(scored) || scored.length !== fetchK) return null;
    const matches = [];
    const seen = new Set();
    for (const entry of scored) {
      const index = entry?.index;
      const score = entry?.score;
      if (!Number.isInteger(index) || index < 0 || index >= total || seen.has(index) ||
        typeof score !== "number" || !Number.isFinite(score)) {
        return null;
      }
      seen.add(index);
      const item = chunkItems[index];
      matches.push({
        path: item.relPath,
        score,
        startLine: item.startLine,
        endLine: item.endLine,
        kind: item.kind,
      });
    }
    matches.sort(compareChunkMatches);
    const complete = fetchK === total;
    const minFetchedScore = scored[scored.length - 1].score;
    const selected = [];
    for (const match of matches) {
      if (selected.length >= limit) break;
      if (!complete && !(match.score > minFetchedScore)) break;
      if (!passes(match)) continue;
      selected.push(match);
    }
    if (!complete && limit > 0 &&
      (selected.length < limit || !(selected[selected.length - 1].score > minFetchedScore))) {
      return null;
    }
    return {
      query,
      matches: selected,
      total,
      truncated: selected.length < total || total > limit,
      indexed: items.length,
      indexTruncated: truncated,
    };
  }
  const total = items.length;
  const { packedAll, distinctPathCount } = packedInfo;
  const fetchK = Math.min(total, Math.max(limit * 16, 256));
  let scored;
  try {
    scored = native.cosineTopK(packedAll, dim, queryVector, fetchK);
  } catch {
    return null;
  }
  if (!Array.isArray(scored) || scored.length !== fetchK) return null;
  const bestByPath = new Map();
  const seen = new Set();
  for (const entry of scored) {
    const index = entry?.index;
    const score = entry?.score;
    if (!Number.isInteger(index) || index < 0 || index >= total || seen.has(index) ||
      typeof score !== "number" || !Number.isFinite(score)) {
      return null;
    }
    seen.add(index);
    const item = items[index];
    const current = bestByPath.get(item.relPath);
    if (!current || score > current.match.score || (score === current.match.score && index < current.index)) {
      bestByPath.set(item.relPath, {
        index,
        match: {
          path: item.relPath,
          score,
          startLine: item.startLine,
          endLine: item.endLine,
          kind: item.kind,
        },
      });
    }
  }
  const matches = [...bestByPath.values()].map(entry => entry.match);
  matches.sort(comparePathMatches);
  const complete = fetchK === total;
  const minFetchedScore = scored[scored.length - 1].score;
  const selected = [];
  for (const match of matches) {
    if (selected.length >= limit) break;
    if (!complete && !(match.score > minFetchedScore)) break;
    if (!passes(match)) continue;
    selected.push(match);
  }
  if (!complete && limit > 0 &&
    (selected.length < limit || !(selected[selected.length - 1].score > minFetchedScore))) {
    return null;
  }
  return {
    query,
    matches: selected,
    total: distinctPathCount,
    truncated: selected.length < distinctPathCount || distinctPathCount > limit,
    indexed: items.length,
    indexTruncated: truncated,
  };
}

function scoringPasses({ items, rootReal, verifiedAllowed }) {
  const verified = new Map();
  if (verifiedAllowed) {
    return match => {
      if (verified.has(match.path)) return verified.get(match.path);
      const ok = Boolean(verifiedAllowed(match.path));
      verified.set(match.path, ok);
      return ok;
    };
  }
  const filter = resultFilter(rootReal);
  const stamps = new Map(items.map(item => [item.relPath, item.stamp]));
  return match => {
    if (verified.has(match.path)) return verified.get(match.path);
    let ok = filter(match.path);
    if (ok) {
      const stamp = stamps.get(match.path);
      if (stamp) {
        const stat = fs.lstatSync(path.join(rootReal, match.path), { bigint: true, throwIfNoEntry: false });
        ok = Boolean(stat && [stat.size, stat.mtimeNs, stat.ctimeNs, stat.dev, stat.ino].join(":") === stamp);
      }
    }
    verified.set(match.path, ok);
    return ok;
  };
}

async function scoringSearch({
  items, graph, query, embedder, model, expectedModel, rootReal, limit, truncated, validateQueryVector,
  chunkRanges = false, allowed: verifiedAllowed = null, preFilter = null,
}) {
  if (!items.length) return null;
  if (expectedModel !== model) {
    return { error: `Embeddings were built with model "${expectedModel}" but the local module provides "${model}". Refresh with embeddings: true to rebuild them.` };
  }
  if (chunkRanges && !items.some(item => item.kind === "chunk")) {
    return { query, matches: [], total: 0, truncated: false, indexed: items.length, indexTruncated: truncated };
  }
  const raw = await embedder.embedTexts([query]);
  if (!Array.isArray(raw) || raw.length !== 1) {
    throw new Error("Local embeddings returned an unexpected result count.");
  }
  const queryVector = validateQueryVector(raw[0]);
  const passes = scoringPasses({ items, rootReal, verifiedAllowed });
  if (!preFilter && !graph && items.length >= 64) {
    const native = loadNativeSearch();
    if (typeof native?.cosineTopK === "function") {
      try {
        const packedInfo = packedVectorsFor(items, chunkRanges);
        const nativeResult = nativeScoringSearch({
          native, packedInfo, items, query, queryVector, chunkRanges, limit, truncated, passes,
        });
        if (nativeResult) return nativeResult;
      } catch {
        // Any packing or native failure falls back to the pure-JS scoring loop below.
      }
    }
  }
  let dimMismatch = false;
  const bestByPath = new Map();
  const chunkMatches = [];
  const candidates = preFilter ? items : (graph?.candidates(queryVector, limit) ?? items);
  for (const item of candidates) {
    if (preFilter && !preFilter(item.relPath, item.startLine, item.endLine)) continue;
    if (chunkRanges && item.kind !== "chunk") continue;
    if (item.dim !== queryVector.length) {
      dimMismatch = true;
      continue;
    }
    let score = 0;
    for (let i = 0; i < item.vector.length; i++) score += queryVector[i] * item.vector[i];
    if (!Number.isFinite(score)) continue;
    if (chunkRanges) {
      chunkMatches.push({
        path: item.relPath, score, startLine: item.startLine, endLine: item.endLine, kind: item.kind,
      });
      continue;
    }
    const current = bestByPath.get(item.relPath);
    if (!current || score > current.score) {
      bestByPath.set(item.relPath, {
        path: item.relPath,
        score,
        startLine: item.startLine,
        endLine: item.endLine,
        kind: item.kind,
      });
    }
  }
  if (!(chunkRanges ? chunkMatches.length : bestByPath.size) && dimMismatch) {
    return { error: "Embedding dimension does not match the stored index. Refresh with embeddings: true to rebuild it." };
  }
  const ranked = chunkRanges
    ? chunkMatches.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.startLine - b.startLine || a.endLine - b.endLine)
    : [...bestByPath.values()].sort((a, b) => b.score - a.score ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const selected = [];
  for (const match of ranked) {
    if (selected.length >= limit) break;
    if (!passes(match)) continue;
    selected.push(match);
  }
  return {
    query,
    matches: selected,
    total: ranked.length,
    truncated: selected.length < ranked.length || ranked.length > limit,
    indexed: items.length,
    indexTruncated: truncated,
  };
}

/** Answers whether the folder of a path is a real one inside the project, resolving every folder only once. */
function folderCheck(rootReal) {
  const results = new Map();
  return relPath => {
    const folder = path.posix.dirname(relPath);
    if (!results.has(folder)) {
      const full = path.join(rootReal, folder);
      let isReal = false;
      try {
        isReal = normalizeForCompare(fs.realpathSync.native(full)) === normalizeForCompare(full);
      } catch {
        // gone or unreadable
      }
      results.set(folder, isReal);
    }
    return results.get(folder);
  };
}

/** Whether a path still holds the very file its row describes: the same identity, size and times. */
function isUnchangedFile(rootReal, name, row) {
  let stat;
  try {
    stat = row && fs.lstatSync(path.join(rootReal, name), { bigint: true });
  } catch {
    return false; // gone, or Windows is just deleting it
  }
  return Boolean(stat) && stat.isFile() && stat.nlink === 1n && Number(stat.size) === row.size &&
    String(stat.dev) === row.dev && String(stat.ino) === row.ino &&
    String(stat.mtimeNs) === row.mtime_ns && String(stat.ctimeNs) === row.ctime_ns;
}

function createSnapshotAccess(db, rootReal, maxSourceBytes, trusted = false) {
  const filter = resultFilter(rootReal);
  const unignored = ignoreFilter(rootReal);
  const hasRealFolder = folderCheck(rootReal);
  const isVisible = name => unignored(name) && hasRealFolder(name);
  const lookup = db.prepare("SELECT size, dev, ino, mtime_ns, ctime_ns FROM files WHERE rel_path=?");
  const checked = new Map();
  const allowed = name => {
    if (checked.has(name)) return Boolean(checked.get(name));
    if (!filter(name)) {
      checked.set(name, null);
      return false;
    }
    const row = lookup.get(name);
    const isValid = isUnchangedFile(rootReal, name, row);
    checked.set(name, isValid ? { ...row, mtimeNs: row.mtime_ns, ctimeNs: row.ctime_ns } : null);
    return isValid;
  };
  // For stored data only. Anything that reads the file itself goes through allowed().
  const graphAllowed = name => isSafeRelativeFilePath(name) &&
    (trusted || (isVisible(name) && isUnchangedFile(rootReal, name, lookup.get(name))));
  const read = name => {
    if (!allowed(name)) throw new Error("File outside the current snapshot.");
    const result = safeReadText(rootReal, name, checked.get(name), maxSourceBytes);
    if (!result.ok) throw new Error("Cannot read indexed source: " + result.reason);
    return result.text;
  };
  return { allowed, graphAllowed, isVisible, read };
}

async function runFilteredSemantic(ctx, validated, {
  graph, items, embedder, model, expectedModel, truncated, limits, chunkRanges = false, allowed = null,
}) {
  const filters = buildFilters(validated, matcher => hasMatchingFile(ctx.db, matcher));
  checkIndexedKind(ctx.db, filters.kind);
  const kindAllowed = createRangeKindFilter(ctx.db, filters.kind);
  const preFilter = filters.hasFilter
    ? (relPath, startLine, endLine) => filters.fileAllowed(relPath) && kindAllowed(relPath, startLine, endLine)
    : null;
  const access = !chunkRanges ? createSnapshotAccess(ctx.db, ctx.rootReal, limits.MAX_SOURCE_BYTES) : null;
  const result = await scoringSearch({
    graph,
    items,
    query: validated.query,
    embedder,
    model,
    expectedModel,
    rootReal: ctx.rootReal,
    limit: validated.limit,
    truncated,
    validateQueryVector: makeQueryValidator(limits),
    chunkRanges,
    allowed: allowed ?? access?.allowed ?? null,
    preFilter,
  });
  if (!result || result.error || chunkRanges) return result;
  const labeler = createFileLabeler(ctx.db, access.read);
  const matches = result.matches.map(match => {
    const info = labeler.describe(match.path, match.startLine, match.endLine, validated.query, filters.kind, 80);
    return info.label ? { ...match, label: info.label } : match;
  });
  let source = "";
  if (validated.include_source && matches.length) {
    source = await renderHitSource(matches[0], access.read, resources(ctx.db), labeler);
  }
  return source ? { ...result, matches, source } : { ...result, matches };
}

function makeQueryValidator(limits) {
  return (raw) => normalizeEmbeddingVector(raw, limits.MAX_VECTOR_DIM);
}

/** A cached file in the shape of a files row, for matchesRow. */
function cachedFileRow(file) {
  return file && { size: file.size, mtime_ns: file.mtimeNs, ctime_ns: file.ctimeNs, dev: file.dev, ino: file.ino };
}

class InMemorySymbolIndex {
  constructor(root, { limits, staleMs, now, excludeBase }) {
    this.root = resolveWorkspaceRoot(root, "workspace");
    this.identity = readRootInfo(this.root);
    this.limits = limits;
    this.staleMs = staleMs;
    this.now = now;
    this.excludeBase = excludeBase;
    this.fileCache = new Map();
    this.entries = [];
    this.builtAt = null;
    this.truncated = false;
    this.partial = 0;
    this.unreadable = 0;
    this.scans = 0;
    this.rootSig = null;
  }

  ensureFresh(force, isCurrent) {
    const info = readRootInfo(this.root);
    if (!sameIdentity(info, this.identity)) {
      throw new Error("workspace folder changed identity; restart the hub connection.");
    }
    if (isCurrent && !force && this.builtAt !== null) return;
    const now = this.now();
    const stale = this.builtAt === null || force || now - this.builtAt >= this.staleMs ||
      !this.rootSig || this.rootSig.mtimeNs !== info.mtimeNs || this.rootSig.ctimeNs !== info.ctimeNs;
    if (!stale) return;
    const known = { get: relPath => cachedFileRow(this.fileCache.get(relPath)) };
    const scan = scanSafeProjectFiles(this.root, {
      limits: this.limits, excludeBase: this.excludeBase, admitted: this.admitted, known,
    });
    const nextCache = new Map();
    const entries = [];
    let partialCount = 0;
    for (const file of scan.files) {
      const prev = this.fileCache.get(file.relPath);
      const same = Boolean(prev && prev.size === file.size && prev.mtimeNs === file.mtimeNs &&
        prev.ctimeNs === file.ctimeNs && prev.dev === file.dev && prev.ino === file.ino);
      let symbols;
      let state;
      let partial = false;
      if (same && prev.state !== 0) {
        symbols = prev.symbols;
        state = prev.state;
        partial = Boolean(prev.partial);
      } else {
        const language = languageForPath(file.relPath);
        if (!language) {
          symbols = [];
          state = 2;
        } else if (file.size > this.limits.MAX_SOURCE_BYTES) {
          symbols = [];
          state = 2;
        } else {
          const read = safeReadText(this.root, file.relPath, file, this.limits.MAX_SOURCE_BYTES);
          if (!read.ok) {
            symbols = [];
            state = read.permanent ? 2 : 0;
          } else {
            symbols = extractSymbols(file.relPath, read.text);
            state = 1;
            partial = symbols.length >= SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE;
          }
        }
      }
      if (partial) partialCount += 1;
      nextCache.set(file.relPath, { ...file, symbols, state, partial });
      for (const symbol of symbols) {
        entries.push({
          relPath: file.relPath,
          name: symbol.name,
          kind: symbol.kind,
          line: symbol.line,
          column: symbol.column,
          ...(symbol.endLine !== undefined ? { endLine: symbol.endLine } : {}),
          ...(symbol.container ? { container: symbol.container } : {}),
        });
      }
    }
    this.fileCache = nextCache;
    this.entries = entries;
    this.builtAt = now;
    this.truncated = scan.truncated;
    this.partial = partialCount;
    this.unreadable = scan.unreadable;
    this.rootSig = info;
    this.scans += 1;
  }

  /** `isCurrent`: the caller knows that no file changed since the last call. */
  find(args, { isCurrent = false } = {}) {
    const validated = validateSymbolArgs(args);
    if (validated.error) return { error: validated.error };
    try {
      this.ensureFresh(validated.refresh, isCurrent);
    } catch (err) {
      return { error: err?.message || "symbol index unavailable." };
    }
    const ranked = rankSymbolEntries(this.entries, validated);
    if (validated.kind && !ranked.length) {
      const kinds = new Set(this.entries.map(entry => entry.kind));
      if (kinds.size && !kinds.has(validated.kind)) return { error: unknownKindMessage(validated.kind, [...kinds].sort()) };
    }
    return buildSymbolResult(validated, ranked, this.root, validated.limit, this.limits, {
      indexed: this.entries.length,
      indexTruncated: this.truncated || Boolean(this.admittedTruncated),
      partial: this.partial,
      unreadable: this.unreadable,
    });
  }
}

/** Watch a project, but not the index files that the hub itself may keep inside it. */
function startProjectWatcher(rootReal, stateIndexBase, now) {
  return startChangeWatcher(rootReal, {
    now,
    ignore: relPath => isWithinRoot(stateIndexBase, path.join(rootReal, ...relPath.split("/"))),
  });
}

class IndexContextBase {
  constructor(rootReal, options) {
    this.rootReal = resolveWorkspaceRoot(rootReal, "workspace");
    this.rootHash = canonicalRootHash(this.rootReal);
    this.stateBase = options.stateBase;
    this.stateIndexBase = options.stateIndexBase;
    this.limits = options.limits;
    this.embeddings = options.embeddings;
    this.embeddingsModule = null;
  }

  dbPath() {
    return path.join(this.stateIndexBase, this.rootHash, "index.sqlite");
  }

  async searchSnapshot(ctx, tool, args, semantic, { trusted, notes, freshPaths }) {
    const { db, rootReal, rootHash } = ctx;
    const meta = validateOpenMeta(db, rootReal, rootHash);
    if (!meta.has("features")) throw new Error("Refresh this project with the upgraded hub first.");
    const { allowed, graphAllowed, isVisible, read } = createSnapshotAccess(db, rootReal, this.limits.MAX_SOURCE_BYTES, trusted);
    const filter = resultFilter(rootReal);
    const session = resources(db);
    if (!session.textCache) session.textCache = { map: new Map(), chars: 0 };
    const textCache = session.textCache;
    const refuse = (name, reason) => {
      let isGone = false;
      try {
        isGone = !fs.lstatSync(path.join(rootReal, ...name.split("/")), { throwIfNoEntry: false });
      } catch {
        // There, but not readable: one such file must not end the whole search.
      }
      if (isGone) freshPaths.add(name); // seen to be gone, so the answer does not lack it
      return { ok: false, reason: isGone ? "missing" : reason, stampMatches: false };
    };
    const readLive = (name, storedRow) => {
      if (!isSafeRelativeFilePath(name)) return { ok: false, reason: "unsafe" };
      const storedStamp = storedRow
        ? `${storedRow.size}:${storedRow.mtime_ns}:${storedRow.ctime_ns}:${storedRow.dev}:${storedRow.ino}`
        : null;
      const cached = textCache.map.get(name);
      if (cached) {
        if (cached.stamp !== storedStamp) {
          textCache.chars -= cached.text.length;
          textCache.map.delete(name);
        } else if (trusted) {
          return { ok: true, text: cached.text, stampMatches: true };
        } else if (!isVisible(name)) {
          return refuse(name, "ignored");
        } else if (isUnchangedFile(rootReal, name, storedRow)) {
          return { ok: true, text: cached.text, stampMatches: true };
        } else {
          textCache.chars -= cached.text.length;
          textCache.map.delete(name);
        }
      }
      if (!trusted && !filter(name)) return refuse(name, "ignored");
      const res = safeReadText(rootReal, name, null, this.limits.MAX_SOURCE_BYTES);
      if (!res.ok) return refuse(name, res.reason);
      const stampMatches = Boolean(storedStamp && res.stamp === storedStamp);
      if (!stampMatches) freshPaths.add(name);
      if (stampMatches && textCache.chars + res.text.length <= MAX_TEXT_CACHE_CHARS) {
        textCache.map.set(name, { stamp: storedStamp, text: res.text });
        textCache.chars += res.text.length;
      }
      return { ok: true, text: res.text, stampMatches };
    };
    let semanticRan = false;
    let semanticTruncated = false;
    const trackedSemantic = async (query, isAllowed) => {
      const res = await semantic(query, isAllowed);
      if (res?.matches) {
        semanticRan = true;
        if (res.indexTruncated) semanticTruncated = true;
      }
      return res;
    };
    let isLiveNameAllowed = null;
    const nameAllowed = name => (isLiveNameAllowed ??= this.liveNameFilter(ctx))(name);
    const text = await runSearch({
      db, meta, rootReal, allowed, graphAllowed, read, readLive, nameAllowed, semantic: trackedSemantic, session,
      maxSourceBytes: this.limits.MAX_SOURCE_BYTES, freshPaths, trusted,
    }, tool, args);
    const gapNote = searchGapNote(tool, db, meta, { semanticRan, semanticTruncated });
    if (gapNote) notes.push(gapNote);
    return text;
  }

  /**
   * Say which files differ from the index a query just used. Uses the same safe scan as a refresh,
   * so ignored and private paths are never named. Files the query read fresh from disk are not missing from it.
   */
  driftNote(ctx, { inherited, parentIgnores, admitted, freshPaths, scanFiles = scanSafeProjectFiles } = {}) {
    try {
      validateOpenMeta(ctx.db, ctx.rootReal, ctx.rootHash); // rows of another folder's index mean nothing here
      const selectFiles = "SELECT rel_path, size, mtime_ns, ctime_ns, dev, ino FROM files";
      const maxDbFiles = finiteLimit(this.limits.MAX_DB_FILES);
      const rows = maxDbFiles === null
        ? ctx.db.prepare(selectFiles).all()
        : ctx.db.prepare(`${selectFiles} LIMIT ?`).all(maxDbFiles);
      const indexed = new Map(rows.map(row => [row.rel_path, row]));
      const scan = scanFiles(ctx.rootReal, {
        limits: this.limits, excludeBase: this.stateIndexBase, inherited, parentIgnores, admitted, known: indexed,
      });
      const drift = { changed: [], added: [], deletedCount: 0 };
      for (const file of scan.files) {
        const row = indexed.get(file.relPath);
        indexed.delete(file.relPath);
        if (freshPaths?.has(file.relPath)) continue;
        if (!row) drift.added.push(file.relPath);
        else if (!matchesRow(file, row)) drift.changed.push(file.relPath);
      }
      // Files left over were not in the scan. Count only those no longer there as regular files: the rest
      // were ignored since indexing or lie past a scan limit, and an ignored path must not be named.
      for (const relPath of indexed.keys()) {
        if (freshPaths?.has(relPath)) continue;
        if (isSafeRelativeFilePath(relPath) && !verifySafeFile(ctx.rootReal, relPath)) drift.deletedCount += 1;
      }
      // A capped scan may reach different files than the capped index did, so "new" would be a guess.
      if (scan.capped) drift.added = [];
      return formatDrift(drift, this.limits.MAX_DRIFT_PATHS);
    } catch {
      return ""; // the note is advisory: never lose a good result over it
    }
  }

  /** Run one indexed lookup and append any gap and drift notes to its text, or drift to its error. */
  async searchWithNote(ctx, tool, args, semantic, findNote, { trusted = false } = {}) {
    const gapNotes = [];
    const freshPaths = new Set();
    let text;
    try {
      text = await this.searchSnapshot(ctx, tool, args, semantic, { trusted, notes: gapNotes, freshPaths });
    } catch (err) {
      // A changed file is left out of the snapshot, so "not found" may only mean "edited since".
      const note = findNote(freshPaths);
      throw note ? new Error(`${err?.message || err}\n${note}`) : err;
    }
    return fitResponse(text, [...gapNotes, findNote(freshPaths)].filter(Boolean).join("\n"));
  }

  async getEmbedder() {
    if (!this.embeddingsModule) {
      let mod;
      if (this.embeddings) {
        mod = this.embeddings;
      } else {
        try {
          mod = await import("./local-embeddings.js");
        } catch (err) {
          throw new Error(`Local embeddings are unavailable: ${err?.message || err}`);
        }
      }
      if (!mod || typeof mod.embedTexts !== "function") {
        throw new Error("Local embeddings module must export embedTexts(texts).");
      }
      if (typeof mod.EMBEDDING_MODEL !== "string" || !mod.EMBEDDING_MODEL.trim()) {
        throw new Error("Local embeddings module must export a non-empty EMBEDDING_MODEL.");
      }
      this.embeddingsModule = mod;
    }
    return this.embeddingsModule;
  }

  embeddingModel(mod) {
    const model = typeof mod?.EMBEDDING_MODEL === "string" ? mod.EMBEDDING_MODEL.trim() : "";
    if (!model) throw new Error("Local embeddings module must export a non-empty EMBEDDING_MODEL.");
    return model;
  }

  async releaseEmbedder() {
    const mod = this.embeddingsModule;
    this.embeddingsModule = null;
    if (mod && typeof mod.releaseEmbeddings === "function") {
      try {
        await mod.releaseEmbeddings();
      } catch {
        // releasing the model must never break deactivation
      }
    }
  }
}

class ProjectIndexManager extends IndexContextBase {
  constructor(options = {}) {
    const trustedRoot = resolveWorkspaceRoot(options.root, "startup");
    const stateBase = options.stateBase;
    const stateIndexBase = stateIndexBaseFor(stateBase, options.env);
    super(trustedRoot, {
      stateBase,
      stateIndexBase,
      limits: mergeLimits(options.limits),
      embeddings: options.embeddings,
    });
    this.env = options.env ?? process.env;
    this.trustedRoot = trustedRoot;
    this.trustedIdentity = readRootInfo(trustedRoot);
    this.staleMs = options.staleMs ?? this.limits.STALE_MS;
    if (typeof this.staleMs !== "number" || !Number.isFinite(this.staleMs) || this.staleMs < 0) {
      throw new Error("staleMs must be a non-negative number.");
    }
    this.now = options.now ?? Date.now;
    this.active = null;
    // Reopen the startup folder's index on first use, until the caller picks a project or deactivates.
    this.autoOpen = true;
    this.memorySymbols = null;
    this.fallbackFileIndexInstance = null;
    this.queue = Promise.resolve();
    this.closing = false;
    this.closePromise = null;
    this.watchEnabled = options.watch === true;
    this.watcher = null;
  }

  enqueue(task) {
    if (this.closing) return Promise.resolve({ error: "project index manager is closing." });
    const wrapped = async () => {
      if (this.closing) return { error: "project index manager is closing." };
      return task();
    };
    const run = this.queue.then(wrapped, wrapped);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  assertOpen() {
    if (this.closing) throw new Error("project index manager is closing.");
  }

  /** Whether this index's persisted opt-in should apply when activate/refresh omits embeddings. */
  readStoredOptIn(meta) {
    if (meta.has("embeddings_enabled")) {
      return { known: true, value: meta.get("embeddings_enabled") === "1" };
    }
    if (metaValue(meta, "embedding_model")) return { known: true, value: true };
    return { known: false, value: false };
  }

  async readStoredLargeApproval(dbPath, rootReal, rootHash) {
    if (!fs.existsSync(dbPath)) return false;
    let db;
    try {
      db = await openDatabase(dbPath, { readOnly: true });
      const meta = readMeta(db);
      return isLargeProjectApprovedMeta(meta) && metaMatchesRoot(meta, rootReal, rootHash);
    } catch {
      return false;
    } finally {
      closeDb(db);
    }
  }

  effectiveOptIn(requestedOptIn, previousOptIn, summary) {
    if (!requestedOptIn) return false;
    if (summary?.embeddingError) return previousOptIn;
    return true;
  }

  memorySymbolIndex() {
    if (!this.memorySymbols) {
      this.memorySymbols = new InMemorySymbolIndex(this.trustedRoot, {
        limits: this.limits,
        staleMs: this.staleMs,
        now: this.now,
        excludeBase: this.stateIndexBase,
      });
    }
    return this.memorySymbols;
  }

  fallbackFileIndex() {
    if (!this.fallbackFileIndexInstance) {
      this.fallbackFileIndexInstance = createFileIndex(this.trustedRoot, { ...UNBOUNDED_FILE_INDEX_OPTIONS });
    }
    return this.fallbackFileIndexInstance;
  }

  /** Where a tool that needs no index finds files: relative to the active project, inside the startup folder. */
  fileRoots() {
    this.verifyTrustedRoot();
    return { base: this.active?.rootReal ?? this.trustedRoot, limit: this.trustedRoot };
  }

  verifyTrustedRoot() {
    const info = readRootInfo(this.trustedRoot);
    if (!sameIdentity(info, this.trustedIdentity)) {
      throw new Error("startup workspace folder changed identity; restart the hub connection.");
    }
  }

  startWatcher(rootReal) {
    return this.watchEnabled ? startProjectWatcher(rootReal, this.stateIndexBase, this.now) : null;
  }

  closeWatcher(watcher = this.watcher) {
    watcher?.close();
  }

  ensureWatcher(active) {
    if (this.watchEnabled && !this.watcher && active) this.watcher = this.startWatcher(active.rootReal);
    return this.watcher;
  }

  async refreshContext(ctx, options) {
    // Spill token digests to a connection-local SQLite temp table on large builds.
    // This keeps the main index atomic even if embedding or commit fails.
    const staging = {};
    try {
      return await this.buildIndex(ctx, options, staging);
    } catch (err) {
      this.watcher?.markDirty();
      throw err;
    } finally {
      if (staging.insert) ctx.db.exec("DROP TABLE IF EXISTS temp.hub_postings");
    }
  }

  async buildIndex(ctx, {
    embeddingsRequested,
    rootInfo,
    embeddingsOptIn = false,
    features: overrides,
    embeddingsFallbackOptIn = embeddingsOptIn,
    allowLarge = false,
    preScanned = null,
  } = {}, staging) {
    this.assertOpen();
    const db = ctx.db;
    const rootReal = ctx.rootReal;
    const limits = this.limits;
    const approvalMeta = readMeta(db);
    const largeApproved = allowLarge === true || (isLargeProjectApprovedMeta(approvalMeta) && metaMatchesRoot(approvalMeta, rootReal, ctx.rootHash));
    const scope = preScanned?.scope ?? parentScope(this.trustedRoot, rootReal);
    let scan = preScanned?.scan;
    if (!scan) {
      this.watcher?.markScanStart();
      scan = scanSafeProjectFiles(rootReal, {
        limits: scanLimitsForApproval(limits, largeApproved),
        excludeBase: this.stateIndexBase,
        inherited: scope.rules,
        parentIgnores: scope.parentIgnores,
      });
    }
    const largeThreshold = Number.isInteger(limits.LARGE_PROJECT_FILE_THRESHOLD)
      ? limits.LARGE_PROJECT_FILE_THRESHOLD
      : LARGE_PROJECT_FILE_THRESHOLD;
    if (!largeApproved && scan.files.length > largeThreshold) {
      throw new Error(largeProjectPauseMessage(limits));
    }
    let embedder = null;
    let model = "";
    if (embeddingsRequested) {
      try {
        this.assertOpen();
        embedder = await this.getEmbedder();
        this.assertOpen();
        model = this.embeddingModel(embedder);
      } catch (err) {
        if (this.closing) throw err;
        const summary = await this.refreshContext(ctx, {
          embeddingsRequested: false,
          features: overrides,
          rootInfo,
          embeddingsOptIn: Boolean(embeddingsFallbackOptIn),
          allowLarge,
          preScanned: { scan, scope },
        });
        return { ...summary, embeddingError: err?.message || String(err) };
      }
    }
    const meta = readMeta(db);
    const features = projectFeatures(meta, overrides);
    const previous = projectFeatures(meta);
    const state = resources(db);
    if (!features.ast || !features.graph) delete state.graphCache;
    if (!features.ast && state.ast) {
      state.ast.close();
      state.ast = null;
    }
    if (!features.lsp && state.lsp) {
      await state.lsp.close();
      state.lsp = null;
    }
    const rootMismatch = !metaMatchesRoot(meta, rootReal, ctx.rootHash);
    let prevCount = 0;
    try {
      prevCount = Number(db.prepare("SELECT COUNT(*) AS c FROM files").get()?.c ?? 0);
    } catch (err) {
      throw new Error(`project index database is unreadable (${err?.message || err}).`);
    }
    const maxFilesCeiling = finiteLimit(limits.MAX_FILES);
    const maxDbCeiling = finiteLimit(limits.MAX_DB_FILES);
    const prevCeiling = Math.max(
      maxFilesCeiling === null ? 0 : maxFilesCeiling * 2,
      maxDbCeiling === null ? 0 : maxDbCeiling,
    );
    const tooMany = prevCeiling > 0 && prevCount > prevCeiling;
    const rebuild = rootMismatch || tooMany;
    const prevRows = [];
    const prevFiles = new Map();
    if (!rebuild) {
      const selectFiles = `
        SELECT rel_path, size, mtime_ns, ctime_ns, dev, ino,
               symbols_state, embed_state, embed_model
        FROM files
      `;
      const maxDbFiles = finiteLimit(limits.MAX_DB_FILES);
      const rows = maxDbFiles === null
        ? db.prepare(selectFiles).all()
        : db.prepare(`${selectFiles} LIMIT ?`).all(maxDbFiles);
      for (const row of rows) {
        const relPath = String(row.rel_path ?? "");
        prevRows.push(relPath);
        if (isSafeRelativeFilePath(relPath)) {
          prevFiles.set(relPath, {
            relPath,
            size: Number(row.size),
            mtimeNs: String(row.mtime_ns ?? ""),
            ctimeNs: String(row.ctime_ns ?? ""),
            dev: String(row.dev ?? ""),
            ino: String(row.ino ?? ""),
            symbolsState: Number(row.symbols_state ?? 0),
            embedState: Number(row.embed_state ?? 0),
            embedModel: typeof row.embed_model === "string" && row.embed_model ? row.embed_model : null,
          });
        }
      }
    }
    const vectorCounts = new Map();
    const totalVectorsByPath = new Map();
    if (!rebuild && embeddingsRequested) {
      try {
        const selectVectors = `
          SELECT rel_path, model, COUNT(*) AS c FROM vectors
          GROUP BY rel_path, model
        `;
        const maxDbFiles = finiteLimit(limits.MAX_DB_FILES);
        const rows = maxDbFiles === null
          ? db.prepare(selectVectors).all()
          : db.prepare(`${selectVectors} LIMIT ?`).all(maxDbFiles * 2);
        for (const row of rows) {
          const relPath = String(row.rel_path);
          const count = Number(row.c ?? 0);
          vectorCounts.set(`${relPath}\u0000${String(row.model)}`, count);
          totalVectorsByPath.set(relPath, (totalVectorsByPath.get(relPath) ?? 0) + count);
        }
      } catch {
        // A tampered/missing table will be handled by the rebuild/query paths.
      }
    }

    const currentByPath = new Map(scan.files.map((file) => [file.relPath, file]));
    const symbolVersionOk = !rebuild && meta.has("features") &&
      metaValue(meta, "symbol_version") === SYMBOL_VERSION &&
      ["ast", "graph", "fts"].every(key => features[key] === previous[key]);
    const previousModel = rebuild ? "" : metaValue(meta, "embedding_model");
    const chunkVersion = String(features.ast) + ":5";
    const modelChanged = embeddingsRequested && previousModel !== model;
    const chunksChanged = embeddingsRequested && meta.get("chunk_version") !== chunkVersion;
    const rebuildVectors = modelChanged || chunksChanged;

    const plans = [];
    const embedJobs = [];
    let truncated = scan.truncated;
    let changedCount = 0;
    let reusedCount = 0;
    let removedCount = rebuild ? prevCount : 0;
    let retainedVectorCount = 0;
    if (embeddingsRequested && !rebuildVectors) {
      for (const file of scan.files) {
        const prev = rebuild ? undefined : prevFiles.get(file.relPath);
        if (!prev) continue;
        const sameMeta = prev.size === file.size && prev.mtimeNs === file.mtimeNs &&
          prev.ctimeNs === file.ctimeNs && prev.dev === file.dev && prev.ino === file.ino;
        if (!sameMeta) continue;
        let willRetain = false;
        if (prev.embedState === 2) {
          willRetain = true;
        } else {
          const hasVectors = prev.embedModel === model &&
            (vectorCounts.get(`${file.relPath}\u0000${model}`) ?? 0) > 0;
          if (prev.embedState === 1 && hasVectors) willRetain = true;
        }
        if (willRetain) retainedVectorCount += totalVectorsByPath.get(file.relPath) ?? 0;
      }
    }
    if (embeddingsRequested && Number.isFinite(limits.MAX_TOTAL_VECTORS) &&
        retainedVectorCount > limits.MAX_TOTAL_VECTORS) truncated = true;
    let remainingVectors = Number.isFinite(limits.MAX_TOTAL_VECTORS)
      ? Math.max(0, limits.MAX_TOTAL_VECTORS - retainedVectorCount)
      : Infinity;
    let postingBytes = 0;

    const prepareBatch = async (batchStart) => {
      const entries = [];
      const items = [];
      const batchEnd = Math.min(batchStart + ANALYSIS_BATCH_SIZE, scan.files.length);
      for (let index = batchStart; index < batchEnd; index += 1) {
        const file = scan.files[index];
        const relPath = file.relPath;
        const prev = rebuild ? undefined : prevFiles.get(relPath);
        const sameMeta = Boolean(prev &&
          prev.size === file.size && prev.mtimeNs === file.mtimeNs &&
          prev.ctimeNs === file.ctimeNs && prev.dev === file.dev && prev.ino === file.ino);
        const replace = rebuild || !prev || !sameMeta;
        if (replace) changedCount += 1;
        else reusedCount += 1;

        const language = languageForPath(relPath);
        const needSymbols = replace || !symbolVersionOk || prev.symbolsState === 0 || chunksChanged;
        let symbolState = replace ? 0 : prev.symbolsState;
        let embedState = replace ? 0 : prev.embedState;
        let embedModel = replace ? null : prev.embedModel;
        let needEmbed = false;

        if (embeddingsRequested) {
          if (replace) {
            needEmbed = true;
            embedState = 0;
            embedModel = null;
          } else if (prev.embedState === 2) {
            // Permanently skipped file (binary, too large, empty); keep the marker.
          } else {
            const hasVectors = prev.embedModel === model &&
              (vectorCounts.get(`${relPath}\u0000${model}`) ?? 0) > 0;
            if (!rebuildVectors && prev.embedState === 1 && hasVectors) {
              // Reuse persisted vectors for an unchanged file.
            } else {
              needEmbed = true;
              embedState = 0;
              embedModel = null;
            }
          }
        } else if (replace) {
          embedState = 0;
          embedModel = null;
        }

        let text = null;
        let textRead = false;
        let permanentReadFailure = false;
        const symbolWanted = needSymbols && language !== null;
        if (needSymbols && language === null) symbolState = 2;
        const willNeedRead = symbolWanted || needEmbed || (needSymbols && features.fts);
        if (willNeedRead) {
          if (file.size > limits.MAX_SOURCE_BYTES) {
            if (needSymbols) symbolState = 2;
            if (needEmbed) {
              embedState = 2;
              embedModel = model;
            }
            permanentReadFailure = true;
            textRead = true;
          } else {
            const read = safeReadText(rootReal, relPath, file, limits.MAX_SOURCE_BYTES);
            textRead = true;
            if (!read.ok) {
              permanentReadFailure = Boolean(read.permanent);
              if (needSymbols) symbolState = read.permanent ? 2 : 0;
              if (needEmbed) {
                embedState = read.permanent ? 2 : 0;
                embedModel = read.permanent ? model : null;
              }
            } else {
              text = read.text;
            }
          }
        }

        let analysisIndex = -1;
        if (text !== null) {
          const parseAst = Boolean(features.ast && language);
          const passages = Boolean(features.fts && needSymbols && text);
          if (parseAst || symbolWanted || passages) {
            analysisIndex = items.length;
            items.push({ relPath, text, parseAst, lineSymbols: symbolWanted, passages });
          }
        }
        entries.push({
          file,
          relPath,
          replace,
          needSymbols,
          symbolState,
          embedState,
          embedModel,
          needEmbed,
          text,
          textRead,
          permanentReadFailure,
          symbolWanted,
          analysisIndex,
        });
      }

      let analysis = null;
      if (items.length) {
        if (!state.ast) {
          const { AstIndex } = await import("./ast-index.js");
          state.ast = new AstIndex({ maxChunksPerFile: 256, maxRelationsPerFile: 8000 });
        }
        analysis = state.ast.analyzeBatchFull(items);
        analysis.catch(() => {});
      }
      return { entries, analysis };
    };

    const finishBatch = ({ entries }, results) => {
      for (const entry of entries) {
        const { file, relPath, replace, needSymbols, text, analysisIndex } = entry;
        const result = analysisIndex >= 0 ? results[analysisIndex] : null;
        const ast = result?.ast ?? null;
        const symbols = entry.symbolWanted ? result?.symbols ?? [] : [];
        if (entry.symbolWanted && text !== null) {
          entry.symbolState = 1;
        } else if (needSymbols && entry.symbolState === 1) {
          entry.symbolState = entry.textRead ? (entry.permanentReadFailure ? 2 : 0) : 0;
        }
        let vectors = [];
        let embedUpdate = false;
        let chunksLimited = false;
        if (entry.needEmbed) {
          embedUpdate = true;
          if (text !== null) {
            if (!text.trim()) {
              entry.embedState = 2;
              entry.embedModel = model;
            } else {
              const inputs = buildEmbeddingInputs(relPath, text, symbols.length ? symbols : null, limits);
              chunksLimited = inputs.limited;
              if (ast?.chunks?.length) {
                inputs.chunks = ast.chunks.slice(0, limits.MAX_CHUNKS_PER_FILE).map(chunk => {
                  const nl = chunk.text.indexOf("\n");
                  const body = nl >= 0 ? chunk.text.slice(nl + 1) : chunk.text;
                  const text = `${relPath}${chunk.symbolName ? " " + chunk.symbolName : ""}\n${body}`
                    .slice(0, limits.MAX_CHUNK_CHARS);
                  return { ...chunk, text };
                });
                chunksLimited = inputs.chunks.length < ast.chunks.length;
              }
              const specs = [{
                kind: "file",
                chunkIndex: 0,
                startLine: 1,
                endLine: inputs.lineCount,
                symbolName: null,
                inputText: inputs.fileText,
              }];
              let chunkIndex = 1;
              for (const chunk of inputs.chunks) {
                specs.push({
                  kind: "chunk",
                  chunkIndex,
                  startLine: chunk.startLine,
                  endLine: chunk.endLine,
                  symbolName: chunk.symbolName,
                  inputText: chunk.text,
                });
                chunkIndex += 1;
              }
              const needed = specs.length;
              if (needed > remainingVectors) {
                truncated = true;
                entry.embedState = 0;
                entry.embedModel = null;
              } else {
                if (chunksLimited) truncated = true;
                remainingVectors -= needed;
                entry.embedState = 1;
                entry.embedModel = model;
                const reusable = modelChanged ? new Map() : readReusableVectors(db, relPath, model);
                const pending = new Map();
                for (const spec of specs) {
                  const textHash = embeddingTextHash(spec.inputText);
                  const old = reusable.get(textHash);
                  if (old) {
                    vectors.push({
                      relPath,
                      kind: spec.kind,
                      chunkIndex: spec.chunkIndex,
                      startLine: spec.startLine,
                      endLine: spec.endLine,
                      symbolName: spec.symbolName,
                      model,
                      dim: old.vector.length,
                      vector: old.vector,
                      textHash,
                    });
                    continue;
                  }
                  const existing = pending.get(textHash);
                  if (existing) {
                    existing.duplicates.push({ ...spec });
                    continue;
                  }
                  const job = { plan: null, relPath, ...spec, textHash, duplicates: [] };
                  pending.set(textHash, job);
                  embedJobs.push(job);
                }
              }
            }
          } else if (entry.embedState === 1) {
            entry.embedState = entry.textRead ? (entry.permanentReadFailure ? 2 : 0) : 0;
            entry.embedModel = entry.embedState === 2 ? model : null;
          }
        }

        const plan = {
          relPath,
          file,
          replace,
          symbolsState: entry.symbolState,
          embedState: entry.embedState,
          embedModel: entry.embedModel,
          symbolUpdate: needSymbols,
          parsed: Boolean(ast),
          relations: features.graph ? ast?.relationsEncoded ?? ast?.relations ?? [] : [],
          passages: features.fts && needSymbols && text ? result?.passages ?? [] : [],
          symbols,
          embedUpdate,
          vectors,
          pendingEmbed: entry.embedState === 1 && entry.needEmbed,
        };
        plan.embedLimited = Boolean(entry.needEmbed && entry.embedState === 1 && chunksLimited);
        plan.limited = Boolean(plan.passages.limited || (ast?.relationCount ?? ast?.relations?.length ?? 0) >= 8000 ||
          ast?.chunks.length >= 256 || symbols.length >= SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE ||
          plan.embedLimited);
        for (const passage of plan.passages) postingBytes += passage.words.length;
        if (plan.passages.length && postingBytes > limits.MAX_STAGED_POSTING_BYTES) {
          if (!staging.insert) {
            db.exec("CREATE TEMP TABLE IF NOT EXISTS hub_postings (path TEXT PRIMARY KEY, data TEXT NOT NULL)");
            staging.insert = db.prepare("INSERT OR REPLACE INTO temp.hub_postings VALUES (?, ?)");
            staging.read = db.prepare("SELECT data FROM temp.hub_postings WHERE path = ?");
          }
          staging.insert.run(relPath, JSON.stringify(plan.passages));
          plan.passages = null;
        }
        if (plan.pendingEmbed) {
          for (let i = embedJobs.length - 1; i >= 0 && embedJobs[i].relPath === relPath; i--) {
            embedJobs[i].plan = plan;
          }
        }
        if (replace || needSymbols || embedUpdate) plans.push(plan);
      }
    };

    let pendingBatch = null;
    if (scan.files.length > 0) {
      pendingBatch = await prepareBatch(0);
      this.assertOpen();
    }
    for (let batchStart = 0; batchStart < scan.files.length; batchStart += ANALYSIS_BATCH_SIZE) {
      const currentBatch = pendingBatch;
      const nextStart = batchStart + ANALYSIS_BATCH_SIZE;
      pendingBatch = nextStart < scan.files.length ? await prepareBatch(nextStart) : null;
      this.assertOpen();
      const results = currentBatch.analysis ? await currentBatch.analysis : [];
      this.assertOpen();
      // Let the queued analysis start before synchronous planning takes over.
      await Promise.resolve();
      finishBatch(currentBatch, results);
    }

    if (embedJobs.length) {
      try {
        if (!embedder || !model) throw new Error("Local embeddings module is unavailable.");
        // Stable sort by text length so short texts are not padded to the longest one in their batch.
        embedJobs.sort((a, b) => a.inputText.length - b.inputText.length);
        for (let i = 0; i < embedJobs.length; i += limits.MAX_EMBED_BATCH) {
          this.assertOpen();
          const batch = embedJobs.slice(i, i + limits.MAX_EMBED_BATCH);
          const rawVectors = await embedder.embedTexts(batch.map((job) => job.inputText));
          this.assertOpen();
          if (!Array.isArray(rawVectors) || rawVectors.length !== batch.length) {
            throw new Error("Local embeddings returned an unexpected number of vectors.");
          }
          for (let j = 0; j < batch.length; j++) {
            const vector = normalizeEmbeddingVector(rawVectors[j], limits.MAX_VECTOR_DIM);
            const job = batch[j];
            job.plan.vectors.push({
              relPath: job.relPath,
              kind: job.kind,
              chunkIndex: job.chunkIndex,
              startLine: job.startLine,
              endLine: job.endLine,
              symbolName: job.symbolName,
              model,
              dim: vector.length,
              vector,
              textHash: job.textHash,
            });
            for (const duplicate of job.duplicates ?? []) {
              job.plan.vectors.push({
                relPath: job.relPath,
                kind: duplicate.kind,
                chunkIndex: duplicate.chunkIndex,
                startLine: duplicate.startLine,
                endLine: duplicate.endLine,
                symbolName: duplicate.symbolName,
                model,
                dim: vector.length,
                vector,
                textHash: job.textHash,
              });
            }
          }
        }
      } catch (err) {
        if (this.closing) throw err;
        const summary = await this.refreshContext(ctx, {
          embeddingsRequested: false,
          features: overrides,
          rootInfo,
          embeddingsOptIn: Boolean(embeddingsFallbackOptIn),
          allowLarge,
          preScanned: { scan, scope },
        });
        return { ...summary, embeddingError: err?.message || String(err) };
      }
    }

    let vectorCount = 0;
    let symbolCount = 0;
    const nowIso = new Date(this.now()).toISOString();
    const rootInfoNow = readRootInfo(rootReal);
    if (rootInfo && (rootInfoNow.dev !== rootInfo.dev || rootInfoNow.ino !== rootInfo.ino)) {
      throw new Error("project folder changed identity during refresh; try again.");
    }

    this.assertOpen();
    db.exec("BEGIN IMMEDIATE");
    try {
      const delFile = db.prepare("DELETE FROM files WHERE rel_path = ?");
      const delSymbols = db.prepare("DELETE FROM symbols WHERE rel_path = ?");
      const delVectors = db.prepare("DELETE FROM vectors WHERE rel_path = ?");
      if (rebuild) {
        db.exec("DELETE FROM symbols; DELETE FROM vectors; DELETE FROM files;");
      } else {
        for (const relPath of prevRows) {
          if (currentByPath.has(relPath)) continue;
          delFile.run(relPath);
          delSymbols.run(relPath);
          delVectors.run(relPath);
          removedCount += 1;
        }
      }
      const insFile = db.prepare(`
        INSERT INTO files(rel_path, size, mtime_ns, ctime_ns, dev, ino, symbols_state, embed_state, embed_model, truncated)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updFile = db.prepare(`
        UPDATE files SET symbols_state = ?, embed_state = ?, embed_model = ? WHERE rel_path = ?
      `);
      const insSymbol = db.prepare(`
        INSERT INTO symbols(rel_path, name, kind, line, column, end_line, container)
        VALUES(?, ?, ?, ?, ?, ?, ?)
      `);
      const insVector = db.prepare(`
        INSERT INTO vectors(rel_path, kind, chunk_index, start_line, end_line, symbol_name, model, dim, vector, text_hash)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const plan of plans) {
        if (plan.replace) {
          if (!rebuild) {
            delFile.run(plan.relPath);
            delSymbols.run(plan.relPath);
            delVectors.run(plan.relPath);
          }
          insFile.run(
            plan.relPath, plan.file.size, plan.file.mtimeNs, plan.file.ctimeNs, plan.file.dev, plan.file.ino,
            plan.symbolsState, plan.embedState, plan.embedModel, 0,
          );
          for (const symbol of plan.symbols) {
            insSymbol.run(
              plan.relPath, symbol.name, symbol.kind, symbol.line, symbol.column,
              symbol.endLine ?? null, symbol.container ?? null,
            );
          }
          for (const vector of plan.vectors) {
            insVector.run(
              vector.relPath, vector.kind, vector.chunkIndex, vector.startLine, vector.endLine,
              vector.symbolName ?? null, vector.model, vector.dim, vectorToBlob(vector.vector),
              vector.textHash ?? null,
            );
          }
        } else {
          updFile.run(plan.symbolsState, plan.embedState, plan.embedModel, plan.relPath);
          if (plan.symbolUpdate) {
            delSymbols.run(plan.relPath);
            for (const symbol of plan.symbols) {
              insSymbol.run(
                plan.relPath, symbol.name, symbol.kind, symbol.line, symbol.column,
                symbol.endLine ?? null, symbol.container ?? null,
              );
            }
          }
          if (plan.embedUpdate) {
            delVectors.run(plan.relPath);
            for (const vector of plan.vectors) {
              insVector.run(
                vector.relPath, vector.kind, vector.chunkIndex, vector.startLine, vector.endLine,
                vector.symbolName ?? null, vector.model, vector.dim, vectorToBlob(vector.vector),
                vector.textHash ?? null,
              );
            }
          }
        }
      }
      storeAnalysis(db, plans, name => JSON.parse(staging.read.get(name).data));
      if (rebuild || removedCount || plans.some(p => p.embedUpdate || p.replace) || features.hnsw === "off") {
        db.exec("DELETE FROM vector_graph");
      }
      vectorCount = Number(db.prepare("SELECT COUNT(*) AS c FROM vectors").get()?.c ?? 0);
      symbolCount = Number(db.prepare("SELECT COUNT(*) AS c FROM symbols").get()?.c ?? 0);
      let finalEmbeddingModel = previousModel;
      if (embeddingsRequested) finalEmbeddingModel = vectorCount > 0 ? model : "";
      else if (vectorCount === 0) finalEmbeddingModel = "";
      const setMeta = db.prepare(`
        INSERT INTO meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
      setMeta.run("schema_version", SCHEMA_VERSION);
      setMeta.run("root_hash", ctx.rootHash);
      setMeta.run("root_real", rootReal);
      setMeta.run("features", JSON.stringify(features));
      if (embeddingsRequested) setMeta.run("chunk_version", chunkVersion);
      if (db.prepare("SELECT 1 FROM files WHERE truncated = 1 LIMIT 1").get()) truncated = true;
      setMeta.run("parent_scope", scope.digest);
      setMeta.run("root_dev", rootInfoNow.dev);
      setMeta.run("root_ino", rootInfoNow.ino);
      setMeta.run("root_mtime_ns", rootInfoNow.mtimeNs);
      setMeta.run("root_ctime_ns", rootInfoNow.ctimeNs);
      setMeta.run("symbol_version", SYMBOL_VERSION);
      if (!metaValue(meta, "created_at")) setMeta.run("created_at", nowIso);
      setMeta.run("refreshed_at", nowIso);
      setMeta.run("truncated", truncated ? "1" : "0");
      setMeta.run("paths_truncated", scan.truncated ? "1" : "0");
      setMeta.run("unreadable_folders", String(scan.unreadable));
      setMeta.run("embedding_model", finalEmbeddingModel);
      setMeta.run("embeddings_enabled", embeddingsOptIn ? "1" : "0");
      setMeta.run(LARGE_PROJECT_APPROVAL_KEY, largeApproved ? "1" : "0");
      this.assertOpen();
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback errors on a broken database
      }
      throw err;
    }

    return {
      files: scan.files.length,
      symbols: symbolCount,
      vectors: vectorCount,
      changed: changedCount,
      reused: reusedCount,
      removed: removedCount,
      embeddedFiles: new Set(plans.filter(plan => plan.embedUpdate).map(plan => plan.relPath)).size,
      truncated,
      embeddingModel: embeddingsRequested && vectorCount > 0 ? model : (vectorCount > 0 ? previousModel : ""),
      embeddingError: null,
      rootInfo: rootInfoNow,
    };
  }

  makeActiveContext(db, rootReal, relPath) {
    return {
      db,
      dbPath: path.join(this.stateIndexBase, canonicalRootHash(rootReal), "index.sqlite"),
      rootReal,
      relPath,
      rootHash: canonicalRootHash(rootReal),
    };
  }

  activeContext() {
    const active = this.active;
    if (!active) return null;
    return { db: active.db, vectors: active.vectors, rootReal: active.rootReal, rootHash: active.rootHash, relPath: active.relPath };
  }

  verifyActiveRoot(active) {
    let info;
    try {
      info = readRootInfo(active.rootReal);
    } catch (err) {
      throw new Error(`${err.message} Deactivate and activate the project again.`);
    }
    if (!sameIdentity(info, active.identity)) {
      throw new Error("project folder changed identity; deactivate and activate the project again.");
    }
    return info;
  }

  /** Refresh the active project when it is stale. Returns whether it did. */
  async maybeAutoRefresh(active, { embeddingsRequested = false, force = false } = {}) {
    const info = this.verifyActiveRoot(active);
    active.watchedClean = false;
    const version = active.db.prepare("PRAGMA data_version").get().data_version;
    if (active.dataVersion !== version) {
      active.dataVersion = version;
      this.watcher?.markDirty(); // another process wrote the index, so our last scan no longer vouches for it
      active.vectors = null;
      active.embeddingsEnabled = this.readStoredOptIn(readMeta(active.db)).value;
      embeddingsRequested = active.embeddingsEnabled;
    }
    const now = this.now();
    this.ensureWatcher(active);
    const stale = active.refreshedAt === null || now - active.refreshedAt >= this.staleMs;
    const rootChanged = !active.rootSig || active.rootSig.mtimeNs !== info.mtimeNs ||
      active.rootSig.ctimeNs !== info.ctimeNs || active.rootSig.dev !== info.dev || active.rootSig.ino !== info.ino;
    const parentDigestMatches = parentScope(this.trustedRoot, active.rootReal).digest ===
      metaValue(readMeta(active.db), "parent_scope");
    if (!force && this.watcher && await this.watcher.isClean() && !rootChanged && parentDigestMatches) {
      active.watchedClean = true;
      return false;
    }
    if (!force && !stale && !rootChanged && parentDigestMatches) return false;
    const ctx = this.activeContext();
    const summary = await this.refreshContext(ctx, {
      embeddingsRequested,
      rootInfo: info,
      embeddingsOptIn: Boolean(embeddingsRequested),
      embeddingsFallbackOptIn: Boolean(embeddingsRequested && active.embeddingsEnabled),
    });
    if (summary.changed || summary.removed || summary.embeddedFiles) active.vectors = null;
    active.refreshedAt = now;
    active.rootSig = info;
    active.summary = summary;
    active.embeddingError = summary.embeddingError ?? null;
    return true;
  }

  async readFilesFromActive() {
    const active = this.active;
    const meta = validateOpenMeta(active.db, active.rootReal, active.rootHash);
    let rows;
    const maxDbFiles = finiteLimit(this.limits.MAX_DB_FILES);
    try {
      rows = maxDbFiles === null
        ? active.db.prepare("SELECT rel_path FROM files").all()
        : active.db.prepare("SELECT rel_path FROM files LIMIT ?").all(maxDbFiles + 1);
    } catch (err) {
      throw new Error(`project index database is unreadable (${err?.message || err}).`);
    }
    const dbTruncated = maxDbFiles !== null && rows.length > maxDbFiles;
    if (dbTruncated) rows = rows.slice(0, maxDbFiles);
    const paths = [];
    const seen = new Set();
    for (const row of rows) {
      const relPath = String(row.rel_path ?? "");
      if (!isSafeRelativeFilePath(relPath) || seen.has(relPath)) continue;
      seen.add(relPath);
      paths.push(relPath);
    }
    return { paths, meta, dbTruncated };
  }

  async queryActiveFiles(validated) {
    const active = this.active;
    const { paths, meta, dbTruncated } = await this.readFilesFromActive();
    const allowed = resultFilter(active.rootReal);
    const matched = matchFilePaths(paths, validated.query, INDEX_LIMITS.MAX_RESULT_LIMIT);
    const selected = [];
    for (const candidate of matched.matches) {
      if (selected.length >= validated.limit) break;
      if (!allowed(candidate)) continue;
      selected.push(candidate);
    }
    return {
      query: validated.query,
      matches: selected,
      total: matched.total,
      truncated: selected.length < matched.total,
      indexed: paths.length,
      indexTruncated: pathsTruncated(meta) || dbTruncated,
      unreadable: indexGaps(active.db, meta).unreadable,
    };
  }

  activeSymbolEntries(validated) {
    const active = this.active;
    const meta = validateOpenMeta(active.db, active.rootReal, active.rootHash);
    const gaps = indexGaps(active.db, meta);
    const maxRows = this.limits.MAX_SYMBOL_QUERY_ROWS;
    const select = `
      SELECT s.rel_path, s.name, s.kind, s.line, s.column, s.end_line, s.container
      FROM symbols s JOIN files f ON f.rel_path = s.rel_path
    `;
    const query = validated.name;
    const dot = query.lastIndexOf(".");
    const qualified = dot > 0 && dot < query.length - 1
      ? { name: query.slice(dot + 1), container: query.slice(0, dot) }
      : null;
    const nameCondition = "s.name = ? COLLATE NOCASE";
    const qualifiedCondition = qualified
      ? "(s.name = ? COLLATE NOCASE AND COALESCE(s.container, '') = ? COLLATE NOCASE)" : null;
    const exactCondition = qualified ? `(${nameCondition} OR ${qualifiedCondition})` : nameCondition;
    const compareRows = (a, b) =>
      (a.rel_path < b.rel_path ? -1 : a.rel_path > b.rel_path ? 1 : 0) ||
      a.line - b.line || a.column - b.column;
    const rowKey = row => [row.rel_path, row.name, row.kind, row.line, row.column, row.end_line, row.container]
      .join("\u0000");
    let rows = [];
    let dbTruncated = false;
    try {
      const bounded = finiteLimit(maxRows);
      if (bounded === null) {
        rows = active.db.prepare(`${select} ORDER BY s.rel_path, s.line, s.column`).all();
      } else if (bounded <= 0) {
        dbTruncated = Boolean(active.db.prepare(`${select} LIMIT 1`).get());
      } else {
        const exactRows = new Map();
        const exactLimit = bounded + 1;
        const addExact = list => {
          for (const row of list) exactRows.set(rowKey(row), row);
        };
        addExact(active.db.prepare(`
          ${select} WHERE ${nameCondition}
          ORDER BY s.rel_path, s.line, s.column LIMIT ?
        `).all(query, exactLimit));
        if (qualified) {
          addExact(active.db.prepare(`
            ${select} WHERE ${qualifiedCondition}
            ORDER BY s.rel_path, s.line, s.column LIMIT ?
          `).all(qualified.name, qualified.container, exactLimit));
        }
        const exact = [...exactRows.values()].sort(compareRows);
        if (exact.length > bounded) {
          rows = exact.slice(0, bounded);
          dbTruncated = true;
        } else {
          rows = exact;
          const remaining = bounded - rows.length;
          const restArgs = qualified
            ? [query, qualified.name, qualified.container, remaining + 1]
            : [query, remaining + 1];
          const rest = active.db.prepare(`
            ${select} WHERE NOT ${exactCondition}
            ORDER BY s.rel_path, s.line, s.column LIMIT ?
          `).all(...restArgs);
          if (rest.length > remaining) {
            dbTruncated = true;
            rows = rows.concat(rest.slice(0, remaining));
          } else {
            rows = rows.concat(rest);
          }
        }
      }
    } catch (err) {
      throw new Error(`project index database is unreadable (${err?.message || err}).`);
    }
    return { entries: symbolRowsToEntries(rows), dbTruncated, gaps };
  }

  queryActiveSymbols(validated) {
    const active = this.active;
    checkIndexedKind(active.db, validated.kind);
    const { entries, dbTruncated, gaps } = this.activeSymbolEntries(validated);
    const ranked = rankSymbolEntries(entries, validated);
    const result = buildSymbolResult(validated, ranked, active.rootReal, validated.limit, this.limits, {
      indexed: entries.length,
      indexTruncated: dbTruncated || gaps.paths,
      partial: gaps.partial,
      unreadable: gaps.unreadable,
    });
    if (dbTruncated) result.truncated = true;
    return result;
  }

  async querySemantic(ctx, validated, { chunkRanges = false, allowed = null } = {}) {
    this.assertOpen();
    const meta = validateOpenMeta(ctx.db, ctx.rootReal, ctx.rootHash);
    const expectedModel = metaValue(meta, "embedding_model");
    if (!expectedModel) {
      return {
        error: "No embeddings are stored for this project. Enable opt-in local embeddings with " +
          'project_index {"action":"refresh","embeddings":true}.',
      };
    }
    let loaded = ctx.vectors;
    if (!loaded) {
      loaded = loadVectorsFromDb(ctx.db, ctx.rootReal, meta, this.limits);
      if (this.active && ctx.db === this.active.db) this.active.vectors = loaded;
    }
    if (!loaded.items.length) {
      return {
        error: "No embeddings are stored for this project. Enable opt-in local embeddings with " +
          'project_index {"action":"refresh","embeddings":true}.',
      };
    }
    this.assertOpen();
    const embedder = await this.getEmbedder();
    this.assertOpen();
    const model = this.embeddingModel(embedder);
    const gaps = indexGaps(ctx.db, meta);
    const result = await runFilteredSemantic(ctx, validated, {
      graph: loaded.graph ??= vectorGraph(ctx.db, loaded.items, projectFeatures(meta).hnsw, true),
      items: loaded.items,
      embedder,
      model,
      expectedModel,
      truncated: loaded.truncated || gaps.paths,
      limits: this.limits,
      chunkRanges,
      allowed,
    });
    this.assertOpen();
    return result && !result.error ? { ...result, unreadable: gaps.unreadable, partial: gaps.partial, unembedded: gaps.unembedded } : result;
  }

  /** Tell the caller the exact next step, naming projects directly under the startup folder that have an index. */
  noActiveProject() {
    let indexed = [];
    try {
      indexed = fs.readdirSync(this.trustedRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !isBlockedSegment(entry.name) &&
          fs.existsSync(path.join(this.stateIndexBase, canonicalRootHash(path.join(this.trustedRoot, entry.name)), "index.sqlite")))
        .map(entry => entry.name).slice(0, 20);
    } catch {
      // the list is only a hint
    }
    return "No active project. Activate a project first, with its path relative to " + this.trustedRoot + ": " +
      `project_index {"action":"activate","path":"${indexed[0] ?? "<project folder>"}"}.` +
      (indexed.length ? " Already indexed here: " + indexed.join(", ") + "." : "") +
      ' Use "." only if that folder is itself the project. If yours is not indexed yet, ask the user before indexing it.';
  }

  /** Which files a live comparison may name, including the rules of folders above the project. */
  liveNameFilter(ctx) {
    return nameFilter(ctx.rootReal, parentScope(this.trustedRoot, ctx.rootReal).rules);
  }

  activeDriftNote(ctx, freshPaths) {
    let scope;
    try {
      scope = parentScope(this.trustedRoot, ctx.rootReal);
    } catch {
      return "";
    }
    return this.driftNote(ctx, {
      inherited: scope.rules, parentIgnores: scope.parentIgnores, freshPaths,
    });
  }

  async advanced(tool, args) {
    const result = await this.enqueue(async () => {
      const opened = await this.openExistingIndex();
      if (!this.active) throw new Error(this.noActiveProject());
      // Opening already refreshed, so neither another refresh nor a drift check is due.
      const refreshed = opened ||
        await this.maybeAutoRefresh(this.active, {
          embeddingsRequested: this.active.embeddingsEnabled,
        });
      const ctx = this.activeContext();
      const chunkRanges = tool === "hybrid_search";
      const watchedClean = !refreshed && this.active?.watchedClean === true;
      // Parsing and embedding take time, so only the watcher can say that nothing changed during a refresh.
      const trusted = watchedClean || (refreshed && Boolean(await this.watcher?.isClean()));
      const noteDue = !trusted && (!refreshed || this.watcher?.enabled === true);
      return this.searchWithNote(ctx, tool, args,
        (request, allowed) => this.querySemantic(ctx, request, { chunkRanges, allowed }),
        freshPaths => noteDue ? this.activeDriftNote(ctx, freshPaths) : "",
        { trusted });
    });
    if (typeof result !== "string") throw new Error(result.error); // the queue refuses work once closing
    return result;
  }

  /**
   * Reopen an index that already exists for the startup folder, so a new connection can search
   * without activating first. Never creates an index or rebuilds one that belongs to another folder.
   * Call from inside a queued task. Returns whether it opened (and so refreshed) the index.
   */
  async openExistingIndex(options = {}) {
    if (this.active || !this.autoOpen || !fs.existsSync(this.dbPath())) return false;
    const opened = await this.activateNow(".", { ...options, reuseOnly: true });
    if (opened.error) throw new Error("Could not open the existing project index: " + opened.error);
    return true;
  }

  async projectStatusObject() {
    this.verifyTrustedRoot();
    const active = this.active;
    if (!active) {
      return {
        active: false,
        trustedRoot: this.trustedRoot,
        stateIndexBase: this.stateIndexBase,
        willOpen: this.autoOpen && fs.existsSync(this.dbPath()) &&
          Boolean(await this.readIndexSummary(this.dbPath(), this.trustedRoot, this.rootHash)),
      };
    }
    let rootAvailable = true;
    let rootError = "";
    try {
      this.verifyActiveRoot(active);
    } catch (err) {
      rootAvailable = false;
      rootError = err?.message || String(err);
    }
    let meta = new Map();
    let files = 0;
    let symbols = 0;
    let vectors = 0;
    let gaps = { paths: false, unreadable: 0, partial: 0, unembedded: 0 };
    try {
      meta = readMeta(active.db);
      gaps = indexGaps(active.db, meta);
      files = Number(active.db.prepare("SELECT COUNT(*) AS c FROM files").get()?.c ?? 0);
      symbols = Number(active.db.prepare("SELECT COUNT(*) AS c FROM symbols").get()?.c ?? 0);
      vectors = Number(active.db.prepare("SELECT COUNT(*) AS c FROM vectors").get()?.c ?? 0);
    } catch {
      // report zero counts for an unreadable database; queries will fail closed
    }
    return {
      active: true,
      relPath: active.relPath,
      rootReal: active.rootReal,
      dbPath: active.dbPath,
      rootAvailable,
      rootError,
      files,
      symbols,
      vectors,
      embeddingModel: metaValue(meta, "embedding_model"),
      features: projectFeatures(meta),
      embeddingsEnabled: Boolean(active.embeddingsEnabled),
      largeProjectApproved: isLargeProjectApprovedMeta(meta),
      embeddingError: active.embeddingError ?? null,
      refreshedAt: metaValue(meta, "refreshed_at") || (active.refreshedAt ? new Date(active.refreshedAt).toISOString() : ""),
      gaps,
      summary: active.summary ?? null,
    };
  }

  formatStatus(info) {
    if (!info.active) {
      return [
        "No active project.",
        `Trusted startup folder: ${info.trustedRoot}`,
        ...(info.willOpen ? ["An index for this folder exists; the first indexed search opens it."] : []),
        'Use project_index {"action":"activate","path":"<relative subfolder>"} to select one.',
      ].join("\n");
    }
    const unembeddedReason = info.embeddingError
      ? " (embedding refresh failed)"
      : !info.embeddingsEnabled
        ? " (embeddings opt-in is off)"
        : Number.isFinite(this.limits.MAX_TOTAL_VECTORS)
          ? ` (limit ${this.limits.MAX_TOTAL_VECTORS} vectors per project)`
          : "";
    const gaps = [
      ...(info.gaps.paths ? ["the file scan hit a limit, so some files are missing"] : []),
      ...(info.gaps.unreadable ? [unreadableNote(info.gaps.unreadable)] : []),
      ...(info.gaps.partial ? [partialNote(info.gaps.partial)] : []),
      ...(info.gaps.unembedded ? [`${unembeddedNote(info.gaps.unembedded)}${unembeddedReason}`] : []),
    ];
    const lines = [
      `Active project: ${info.relPath} (${info.rootReal})`,
      `Index database: ${info.dbPath}`,
      `Files: ${info.files}; Symbols: ${info.symbols}; Vectors: ${info.vectors}` +
        (info.embeddingModel ? ` (model ${info.embeddingModel})` : ""),
      "Features: " + JSON.stringify(info.features),
      `Embeddings opt-in: ${info.embeddingsEnabled ? "on" : "off"}`,
      `Large project approval: ${info.largeProjectApproved ? "on" : "off"}`,
      `Last refreshed: ${info.refreshedAt || "unknown"}`,
      `Truncated: ${gaps.length ? "yes: " + gaps.join("; ") : "no"}`,
    ];
    if (!info.rootAvailable) lines.push(`Root unavailable: ${info.rootError}`);
    if (info.embeddingError) lines.push(`Last embedding error: ${info.embeddingError}`);
    if (info.summary) {
      const { files, changed, reused, removed } = info.summary;
      lines.push(`Last refresh: rescanned ${countFiles(files)}: ${changed} new or changed, ${reused} unchanged, ${removed} removed`);
    }
    return lines.join("\n");
  }

  async readIndexSummary(dbPath, expectedRoot, expectedHash) {
    let db;
    try {
      db = await openDatabase(dbPath, { readOnly: true });
      const meta = validateOpenMeta(db, expectedRoot, expectedHash);
      const files = Number(db.prepare("SELECT COUNT(*) AS c FROM files").get()?.c ?? 0);
      const symbols = Number(db.prepare("SELECT COUNT(*) AS c FROM symbols").get()?.c ?? 0);
      const vectors = Number(db.prepare("SELECT COUNT(*) AS c FROM vectors").get()?.c ?? 0);
      return {
        files,
        symbols,
        vectors,
        embeddingModel: metaValue(meta, "embedding_model"),
        refreshedAt: metaValue(meta, "refreshed_at"),
      };
    } catch {
      return null;
    } finally {
      closeDb(db);
    }
  }

  async listProjectsObject() {
    this.verifyTrustedRoot();
    const projects = new Map();
    try {
      const entries = fs.readdirSync(this.trustedRoot, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (projects.size >= this.limits.MAX_LIST_PROJECTS) break;
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        try {
          const parsed = resolveProjectSubpath(this.trustedRoot, entry.name, { stateIndexBase: this.stateIndexBase });
          projects.set(parsed.relPath, { relPath: parsed.relPath, rootReal: parsed.root, indexed: false });
        } catch {
          // blocked, private or linked folders are not projects
        }
      }
    } catch {
      // startup root readability is checked separately
    }
    let indexDirs = [];
    try {
      indexDirs = fs.readdirSync(this.stateIndexBase, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name))
        .slice(0, this.limits.MAX_LIST_INDEX_DIRS);
    } catch {
      indexDirs = [];
    }
    for (const dir of indexDirs) {
      if (projects.size >= this.limits.MAX_LIST_PROJECTS + this.limits.MAX_LIST_INDEX_DIRS) break;
      const dbPath = path.join(this.stateIndexBase, dir.name, "index.sqlite");
      if (!fs.existsSync(dbPath)) continue;
      let db;
      try {
        db = await openDatabase(dbPath, { readOnly: true });
        const meta = readMeta(db);
        const rootReal = metaValue(meta, "root_real");
        if (!rootReal || !isWithinRoot(this.trustedRoot, rootReal)) continue;
        if (canonicalRootHash(rootReal) !== dir.name) continue;
        const rel = path.relative(this.trustedRoot, rootReal);
        let relPath = rel === "" ? "." : rel.split(path.sep).join("/");
        if (relPath !== ".") {
          // Validate the stored root still resolves to this safe subfolder.
          try {
            const parsed = resolveProjectSubpath(this.trustedRoot, relPath, { stateIndexBase: this.stateIndexBase });
            if (normalizeForCompare(parsed.root) !== normalizeForCompare(rootReal)) continue;
          } catch {
            continue;
          }
        }
        const existing = projects.get(relPath) ?? { relPath, rootReal, indexed: false };
        existing.indexed = true;
        existing.dbPath = dbPath;
        projects.set(relPath, existing);
      } catch {
        // skip corrupt or unrelated index databases
      } finally {
        closeDb(db);
      }
    }
    if (this.active && !projects.has(this.active.relPath)) {
      projects.set(this.active.relPath, {
        relPath: this.active.relPath,
        rootReal: this.active.rootReal,
        indexed: true,
        dbPath: this.active.dbPath,
      });
    }
    // Always report the startup folder, so a caller can tell "not indexed" from "not listed".
    if (!projects.has(".")) projects.set(".", { relPath: ".", rootReal: this.trustedRoot, indexed: false });
    const list = [...projects.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    for (const project of list) {
      project.active = Boolean(this.active && this.active.relPath === project.relPath &&
        normalizeForCompare(this.active.rootReal) === normalizeForCompare(project.rootReal));
      if (project.indexed && project.dbPath) {
        const summary = await this.readIndexSummary(project.dbPath, project.rootReal, canonicalRootHash(project.rootReal));
        if (summary) Object.assign(project, summary);
        else project.unreadable = true;
      }
    }
    return { trustedRoot: this.trustedRoot, projects: list, active: this.active ? this.active.relPath : null };
  }

  formatList(info) {
    const lines = [`Projects under ${info.trustedRoot}:`];
    for (const project of info.projects) {
      const flags = [];
      if (project.active) flags.push("active");
      flags.push(project.indexed ? (project.unreadable ? "index unreadable" : "indexed") : "not indexed");
      const suffix = project.indexed && !project.unreadable
        ? `: ${project.files ?? 0} files, ${project.symbols ?? 0} symbols, ${project.vectors ?? 0} vectors`
        : "";
      lines.push(`- ${project.relPath} (${flags.join(", ")})${suffix}`);
    }
    return lines.join("\n");
  }

  async activate(pathValue, options) {
    return this.enqueue(() => {
      // The caller chose a project. If that fails, do not quietly search a different one.
      this.autoOpen = false;
      return this.activateNow(pathValue, options);
    });
  }

  /** The body of activate, for callers already inside a queued task. */
  async activateNow(pathValue, options = {}) {
    const { embeddings, features, reuseOnly = false } = options ?? {};
    const allowLarge = options?.allowLarge === true || options?.allow_large === true;
    try {
      this.verifyTrustedRoot();
      const parsed = resolveProjectSubpath(this.trustedRoot, pathValue, { stateIndexBase: this.stateIndexBase });
      const rootInfo = readRootInfo(parsed.root);
      const existing = this.active;
      if (existing && normalizeForCompare(existing.rootReal) === normalizeForCompare(parsed.root) &&
          sameIdentity(rootInfo, existing.identity)) {
        this.ensureWatcher(existing);
        const previousOptIn = Boolean(existing.embeddingsEnabled);
        const requestedOptIn = embeddings === undefined ? previousOptIn : Boolean(embeddings);
        const summary = await this.refreshContext(this.activeContext(), {
          embeddingsRequested: requestedOptIn, features,
          rootInfo,
          embeddingsOptIn: requestedOptIn,
          embeddingsFallbackOptIn: previousOptIn,
          allowLarge,
        });
        existing.embeddingsEnabled = this.effectiveOptIn(requestedOptIn, previousOptIn, summary);
        existing.vectors = null;
        existing.refreshedAt = this.now();
        existing.rootSig = rootInfo;
        existing.summary = summary;
        existing.embeddingError = summary.embeddingError ?? null;
        existing.watchedClean = false;
        return { text: this.formatStatus(await this.projectStatusObject()) };
      }
      const rootHash = canonicalRootHash(parsed.root);
      const dbPath = path.join(this.stateIndexBase, rootHash, "index.sqlite");
      const storedAllowLarge = allowLarge ? false : await this.readStoredLargeApproval(dbPath, parsed.root, rootHash);
      let db;
      let candidateWatcher = null;
      const previousWatcher = this.watcher;
      try {
        this.assertOpen();
        candidateWatcher = this.startWatcher(parsed.root);
        if (candidateWatcher) this.watcher = candidateWatcher;
        let preScanned = null;
        if (!allowLarge && !storedAllowLarge) {
          const scope = parentScope(this.trustedRoot, parsed.root);
          candidateWatcher?.markScanStart();
          const scan = scanSafeProjectFiles(parsed.root, {
            limits: scanLimitsForApproval(this.limits, false),
            excludeBase: this.stateIndexBase,
            inherited: scope.rules,
            parentIgnores: scope.parentIgnores,
          });
          const threshold = Number.isInteger(this.limits.LARGE_PROJECT_FILE_THRESHOLD)
            ? this.limits.LARGE_PROJECT_FILE_THRESHOLD
            : LARGE_PROJECT_FILE_THRESHOLD;
          if (scan.files.length > threshold) {
            this.closeWatcher(candidateWatcher);
            this.watcher = previousWatcher;
            return { error: largeProjectPauseMessage(this.limits) };
          }
          preScanned = { scan, scope };
        }
        db = await openDatabase(dbPath, { readOnly: false });
        if (reuseOnly && !metaMatchesRoot(readMeta(db), parsed.root, canonicalRootHash(parsed.root))) {
          throw new Error("it was built for a different folder. " +
            'Run project_index {"action":"activate","path":"."} to rebuild it.');
        }
        const storedOptIn = this.readStoredOptIn(readMeta(db));
        const previousOptIn = storedOptIn.known ? storedOptIn.value : false;
        const requestedOptIn = embeddings === undefined
          ? (storedOptIn.known ? storedOptIn.value : envOptIn(this.env))
          : Boolean(embeddings);
        const ctx = {
          db,
          dbPath,
          rootReal: parsed.root,
          rootHash,
          relPath: parsed.relPath,
        };
        const summary = await this.refreshContext(ctx, {
          embeddingsRequested: requestedOptIn, features,
          rootInfo,
          embeddingsOptIn: requestedOptIn,
          embeddingsFallbackOptIn: previousOptIn,
          allowLarge,
          preScanned,
        });
        const old = this.active;
        if (old) {
          closeDb(old.db);
          old.vectors = null;
        }
        if (old) await this.releaseEmbedder();
        if (previousWatcher) this.closeWatcher(previousWatcher);
        this.watcher = candidateWatcher;
        this.active = {
          db,
          dbPath,
          rootReal: parsed.root,
          rootHash: ctx.rootHash,
          relPath: parsed.relPath,
          identity: { dev: rootInfo.dev, ino: rootInfo.ino },
          rootSig: rootInfo,
          embeddingsEnabled: this.effectiveOptIn(requestedOptIn, previousOptIn, summary),
          vectors: null,
          refreshedAt: this.now(),
          summary,
          embeddingError: summary.embeddingError ?? null,
          watchedClean: false,
          dataVersion: db.prepare("PRAGMA data_version").get().data_version,
        };
      } catch (err) {
        if (candidateWatcher) this.closeWatcher(candidateWatcher);
        this.watcher = previousWatcher;
        closeDb(db);
        if (!this.active) await this.releaseEmbedder();
        throw err;
      }
      // Outside the rollback above: the switch is complete, so a status error must not close the new project.
      return { text: this.formatStatus(await this.projectStatusObject()) };
    } catch (err) {
      return { error: err?.message || "could not activate project." };
    }
  }

  async refresh(pathValue, options = {}) {
    const { embeddings, features } = options ?? {};
    const allowLarge = options?.allowLarge === true || options?.allow_large === true;
    return this.enqueue(async () => {
      try {
        const root = pathValue ? resolveProjectSubpath(this.trustedRoot, pathValue, { stateIndexBase: this.stateIndexBase }).root
          : this.trustedRoot;
        // Open with the caller's settings: that is already a full refresh.
        const opened = normalizeForCompare(root) === normalizeForCompare(this.trustedRoot) &&
          await this.openExistingIndex({ embeddings, features, allowLarge });
        const active = this.active;
        if (!active) return { error: this.noActiveProject() };
        if (opened) return this.refreshResult(active);
        if (pathValue !== undefined && pathValue !== null) {
          const parsed = resolveProjectSubpath(this.trustedRoot, pathValue, { stateIndexBase: this.stateIndexBase });
          if (normalizeForCompare(parsed.root) !== normalizeForCompare(active.rootReal)) {
            return { error: "path does not match the active project; activate it first." };
          }
        }
        const rootInfo = this.verifyActiveRoot(active);
        const previousOptIn = Boolean(active.embeddingsEnabled);
        const requestedOptIn = embeddings === undefined ? previousOptIn : Boolean(embeddings);
        const summary = await this.refreshContext(this.activeContext(), {
          embeddingsRequested: requestedOptIn, features,
          rootInfo,
          embeddingsOptIn: requestedOptIn,
          embeddingsFallbackOptIn: previousOptIn,
          allowLarge,
        });
        active.embeddingsEnabled = this.effectiveOptIn(requestedOptIn, previousOptIn, summary);
        active.vectors = null;
        active.refreshedAt = this.now();
        active.rootSig = rootInfo;
        active.summary = summary;
        active.embeddingError = summary.embeddingError ?? null;
        active.watchedClean = false;
        return this.refreshResult(active);
      } catch (err) {
        return { error: err?.message || "could not refresh project index." };
      }
    });
  }

  async refreshResult(active) {
    if (active.embeddingError) {
      return { error: `Paths and symbols were refreshed, but local embeddings failed: ${active.embeddingError}` };
    }
    return { text: this.formatStatus(await this.projectStatusObject()) };
  }

  async deactivate() {
    return this.enqueue(async () => {
      const old = this.active;
      this.active = null;
      this.autoOpen = false;
      if (old) {
        closeDb(old.db);
        old.vectors = null;
        await this.releaseEmbedder();
        this.closeWatcher();
        this.watcher = null;
        return { text: "Project index deactivated. Disk cache kept." };
      }
      this.closeWatcher();
      this.watcher = null;
      await this.releaseEmbedder();
      return { text: "No active project." };
    });
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const cleanup = async () => {
      const old = this.active;
      this.active = null;
      if (old) {
        closeDb(old.db);
        old.vectors = null;
      }
      this.closeWatcher();
      this.watcher = null;
      this.memorySymbols = null;
      try {
        await this.releaseEmbedder();
      } catch {
        // ignore release failures on shutdown
      }
    };
    const run = this.queue.then(cleanup, cleanup);
    this.queue = run.then(() => {}, () => {});
    this.closePromise = run;
    await this.closePromise;
  }

  async status() {
    return this.enqueue(async () => {
      try {
        return { text: this.formatStatus(await this.projectStatusObject()) };
      } catch (err) {
        return { error: err?.message || "could not read project status." };
      }
    });
  }

  async list() {
    return this.enqueue(async () => {
      try {
        return { text: this.formatList(await this.listProjectsObject()) };
      } catch (err) {
        return { error: err?.message || "could not list projects." };
      }
    });
  }

  async findFiles(args) {
    return this.enqueue(async () => {
      try {
        const validated = validateFindArgs(args);
        if (validated.error) return { error: validated.error };
        if (!this.active) {
          return this.fallbackFileIndex().find(args);
        }
        const active = this.active;
        await this.maybeAutoRefresh(active, {
          embeddingsRequested: active.embeddingsEnabled,
          force: validated.refresh,
        });
        return await this.queryActiveFiles(validated);
      } catch (err) {
        return { error: err?.message || "find_files failed." };
      }
    });
  }

  async findSymbol(args) {
    return this.enqueue(async () => {
      try {
        const validated = validateSymbolArgs(args);
        if (validated.error) return { error: validated.error };
        if (!this.active) {
          return this.memorySymbolIndex().find(args);
        }
        const active = this.active;
        await this.maybeAutoRefresh(active, {
          embeddingsRequested: active.embeddingsEnabled,
          force: validated.refresh,
        });
        return await this.queryActiveSymbols(validated);
      } catch (err) {
        return { error: err?.message || "find_symbol failed." };
      }
    });
  }

  async semanticSearch(args) {
    return this.enqueue(async () => {
      try {
        const validated = validateSemanticArgs(args);
        if (validated.error) return { error: validated.error };
        const opened = await this.openExistingIndex();
        const active = this.active;
        if (!active) {
          return { error: this.noActiveProject() + " Semantic search also needs embeddings:true on activate, once per project." };
        }
        const refreshed = opened || await this.maybeAutoRefresh(active, {
          embeddingsRequested: Boolean(active.embeddingsEnabled),
          force: validated.refresh,
        });
        const watchedClean = !refreshed && this.active?.watchedClean === true;
        const ctx = this.activeContext();
        const result = await this.querySemantic(ctx, validated);
        if (!result) return { error: "semantic_search failed." };
        return result.error || refreshed || watchedClean ? result : { ...result, note: this.activeDriftNote(ctx) };
      } catch (err) {
        return { error: err?.message || "semantic_search failed." };
      }
    });
  }
}

function stateIndexBaseFor(stateBase, env) {
  return stateIndexBase({ stateBase, env });
}

export function createProjectIndex(options = {}) {
  return new ProjectIndexManager(options);
}

class HelperIndex extends IndexContextBase {
  advanced(tool, args) {
    const run = async () => {
      this.verifyRoot();
      const { ctx, error } = await this.readOnlyContext();
      if (!ctx) throw new Error(error || "Activate this workspace on a full hub connection first.");
      const chunkRanges = tool === "hybrid_search";
      const folderState = await this.folderState();
      return this.searchWithNote(ctx, tool, args,
        (request, allowed) => this.searchVectors(request, { chunkRanges, allowed }),
        freshPaths => this.helperDriftNote(ctx, folderState, freshPaths));
    };
    this.searchQueue = (this.searchQueue ?? Promise.resolve()).then(run, run);
    return this.searchQueue;
  }

  constructor(options = {}) {
    const rootReal = resolveWorkspaceRoot(options.root, "assigned workspace");
    const stateIndexBase = stateIndexBaseFor(options.stateBase, options.env);
    super(rootReal, {
      stateBase: options.stateBase,
      stateIndexBase,
      limits: mergeLimits(options.limits),
      embeddings: options.embeddings,
    });
    this.root = rootReal;
    this.identity = readRootInfo(rootReal);
    this.env = options.env ?? process.env;
    this.staleMs = options.staleMs ?? this.limits.STALE_MS;
    if (typeof this.staleMs !== "number" || !Number.isFinite(this.staleMs) || this.staleMs < 0) {
      throw new Error("staleMs must be a non-negative number.");
    }
    this.now = options.now ?? Date.now;
    this.memorySymbols = null;
    this.fallbackFileIndexInstance = null;
    this.readOnlyDb = null;
    this.readOnlyMeta = null;
    this.vectors = null;
    this.closed = false;
    this.watchEnabled = options.watch === true;
    this.watcher = null;
    this.folderStateId = 0;
    this.driftScan = null;
  }

  /**
   * A number that stays the same while the watcher vouches that no file changed. Without a watcher every
   * call gets a new one. Ask for it before reading files, so that a change during the read counts for the next call.
   */
  async folderState() {
    if (this.watchEnabled && !this.closed) this.watcher ??= startProjectWatcher(this.root, this.stateIndexBase, this.now);
    if (!(await this.watcher?.isClean())) {
      this.watcher?.markScanStart();
      this.folderStateId += 1;
    }
    return this.folderStateId;
  }

  verifyRoot() {
    const info = readRootInfo(this.root);
    if (!sameIdentity(info, this.identity)) {
      throw new Error("workspace folder changed identity; restart the hub connection.");
    }
    return info;
  }

  fileRoots() {
    this.verifyRoot();
    return { base: this.root, limit: this.root };
  }

  memorySymbolIndex() {
    if (!this.memorySymbols) {
      this.memorySymbols = new InMemorySymbolIndex(this.root, {
        limits: this.limits,
        staleMs: this.staleMs,
        now: this.now,
        excludeBase: this.stateIndexBase,
      });
    }
    return this.memorySymbols;
  }

  fallbackFileIndex() {
    if (!this.fallbackFileIndexInstance) {
      this.fallbackFileIndexInstance = createFileIndex(this.root, { ...UNBOUNDED_FILE_INDEX_OPTIONS });
    }
    return this.fallbackFileIndexInstance;
  }

  async readOnlyContext() {
    if (this.closed) return { error: "helper index is closed." };
    if (this.readOnlyDb) {
      const db = this.readOnlyDb;
      const version = db.prepare("PRAGMA data_version").get().data_version;
      if (version !== this.dataVersion) {
        this.readOnlyMeta = validateOpenMeta(db, this.root, this.rootHash);
        this.vectors = null;
        this.dataVersion = version;
      }
      return { ctx: { db, meta: this.readOnlyMeta, rootReal: this.root, rootHash: this.rootHash, vectors: this.vectors } };
    }
    const dbPath = this.dbPath();
    if (!fs.existsSync(dbPath)) return { missing: true };
    let db;
    try {
      db = await openDatabase(dbPath, { readOnly: true });
      // Closing, or another query opening it first, can happen during the await.
      if (this.closed || this.readOnlyDb) {
        closeDb(db);
        return this.readOnlyContext();
      }
      this.dataVersion = db.prepare("PRAGMA data_version").get().data_version;
      const meta = validateOpenMeta(db, this.root, this.rootHash);
      this.readOnlyDb = db;
      this.readOnlyMeta = meta;
      return { ctx: { db, meta, rootReal: this.root, rootHash: this.rootHash, vectors: this.vectors } };
    } catch (err) {
      closeDb(db);
      return { error: err?.message || "project index database is invalid." };
    }
  }

  // A worker may not inspect parent folders. If the writer applied ancestor
  // rules, restrict it to the last approved path set until the writer refreshes.
  admittedPaths(ctx) {
    if (!ctx || !metaValue(ctx.meta, "parent_scope")) return undefined;
    const maxDbFiles = finiteLimit(this.limits.MAX_DB_FILES);
    let rows = maxDbFiles === null
      ? ctx.db.prepare("SELECT rel_path FROM files").all()
      : ctx.db.prepare("SELECT rel_path FROM files LIMIT ?").all(maxDbFiles + 1);
    const dbTruncated = maxDbFiles !== null && rows.length > maxDbFiles;
    if (dbTruncated) rows = rows.slice(0, maxDbFiles);
    const truncated = dbTruncated || pathsTruncated(ctx.meta);
    const set = new Set(rows.map(row => row.rel_path).filter(isSafeRelativeFilePath));
    set.truncated = truncated;
    return set;
  }

  async findFiles(args) {
    try {
      this.verifyRoot();
      const validated = validateFindArgs(args);
      if (validated.error) return { error: validated.error };
      const { ctx, error } = await this.readOnlyContext();
      if (error) return { error };
      const index = this.fallbackFileIndex();
      index.ensureFresh(validated.refresh);
      const admitted = this.admittedPaths(ctx);
      const paths = index.paths().filter(p => !admitted || admitted.has(p));
      const matched = matchFilePaths(paths, validated.query, INDEX_LIMITS.MAX_RESULT_LIMIT);
      const matches = matched.matches.filter(resultFilter(this.root)).slice(0, validated.limit);
      return { ...matched, query: validated.query, matches, truncated: matches.length < matched.total,
        indexed: paths.length, unreadable: index.unreadable,
        indexTruncated: index.stats().truncated || Boolean(admitted?.truncated) };
    } catch (err) {
      return { error: err?.message || "find_files failed." };
    }
  }

  seedSymbols(index, ctx) {
    if (metaValue(ctx.meta, "symbol_version") !== SYMBOL_VERSION) return;
    const maxDbFiles = finiteLimit(this.limits.MAX_DB_FILES);
    const rows = maxDbFiles === null
      ? ctx.db.prepare("SELECT * FROM files WHERE symbols_state = 1").all()
      : ctx.db.prepare("SELECT * FROM files WHERE symbols_state = 1 LIMIT ?").all(maxDbFiles);
    const maxSymbolRows = finiteLimit(this.limits.MAX_SYMBOL_QUERY_ROWS);
    const symbols = ctx.db.prepare(maxSymbolRows === null
      ? "SELECT * FROM symbols WHERE rel_path = ?"
      : "SELECT * FROM symbols WHERE rel_path = ? LIMIT ?");
    let remaining = maxSymbolRows === null ? Infinity : maxSymbolRows;
    for (const row of rows) {
      if (remaining <= 0 || !isSafeRelativeFilePath(row.rel_path)) continue;
      const stored = maxSymbolRows === null
        ? symbols.all(row.rel_path)
        : symbols.all(row.rel_path, remaining + 1);
      if (stored.length > remaining) break;
      remaining -= stored.length;
      index.fileCache.set(row.rel_path, {
        size: row.size, dev: row.dev, ino: row.ino, mtimeNs: row.mtime_ns, ctimeNs: row.ctime_ns,
        state: 1, partial: Number(row.truncated ?? 0) !== 0, symbols: symbolRowsToEntries(stored),
      });
    }
  }

  async findSymbol(args) {
    try {
      this.verifyRoot();
      const validated = validateSymbolArgs(args);
      if (validated.error) return { error: validated.error };
      const { ctx, error } = await this.readOnlyContext();
      if (error) return { error };
      const index = this.memorySymbolIndex();
      if (ctx && index.version !== this.dataVersion) {
        index.admitted = this.admittedPaths(ctx);
        index.admittedTruncated = Boolean(index.admitted?.truncated);
        this.seedSymbols(index, ctx);
        index.version = this.dataVersion;
        index.builtAt = null;
      }
      const folderState = await this.folderState();
      const isCurrent = index.folderState === folderState;
      const result = index.find({ ...args, refresh: validated.refresh || !isCurrent }, { isCurrent });
      if (!result.error) index.folderState = folderState;
      return result;
    } catch (err) {
      return { error: err?.message || "find_symbol failed." };
    }
  }

  /** A helper cannot read ignore rules above its root, so when there are any it may only name indexed files. */
  liveNameFilter(ctx) {
    const admitted = this.admittedPaths(ctx);
    const isAllowed = nameFilter(ctx.rootReal);
    return admitted ? name => admitted.has(name) && isAllowed(name) : isAllowed;
  }

  helperDriftNote(ctx, folderState, freshPaths) {
    // The admitted paths come from the index, so another version of it needs its own scan.
    const key = `${folderState}:${this.dataVersion}`;
    const scanFiles = (root, options) => {
      if (this.driftScan?.key !== key) this.driftScan = { key, scan: scanSafeProjectFiles(root, options) };
      return this.driftScan.scan;
    };
    return this.driftNote(ctx, { admitted: this.admittedPaths(ctx), freshPaths, scanFiles });
  }

  async semanticSearch(args) {
    return this.searchVectors(args, { withNote: true });
  }

  async searchVectors(args, { withNote = false, chunkRanges = false, allowed = null } = {}) {
    try {
      this.verifyRoot();
      const validated = validateSemanticArgs(args, chunkRanges ? 100 : undefined);
      if (validated.error) return { error: validated.error };
      const opened = await this.readOnlyContext();
      if (opened.missing) {
        return { error: "No persisted project index is available for this workspace. Ask a full hub connection to activate and index it." };
      }
      if (opened.error) return { error: opened.error };
      const ctx = opened.ctx;
      const folderState = withNote ? await this.folderState() : null;
      const meta = ctx.meta;
      const expectedModel = metaValue(meta, "embedding_model");
      if (!expectedModel) {
        return { error: "No embeddings are stored for this workspace. Ask a full hub connection to refresh the index with embeddings: true." };
      }
      if (validated.refresh) this.vectors = null;
      const loaded = this.vectors ??= loadVectorsFromDb(ctx.db, this.root, meta, this.limits);
      if (!loaded.items.length) {
        return { error: "No embeddings are stored for this workspace. Ask a full hub connection to refresh the index with embeddings: true." };
      }
      const embedder = await this.getEmbedder();
      const model = this.embeddingModel(embedder);
      const gaps = indexGaps(ctx.db, meta);
      const result = await runFilteredSemantic(ctx, validated, {
        graph: loaded.graph ??= vectorGraph(ctx.db, loaded.items, projectFeatures(meta).hnsw, false),
        items: loaded.items,
        embedder,
        model,
        expectedModel,
        truncated: loaded.truncated || gaps.paths,
        limits: this.limits,
        chunkRanges,
        allowed,
      });
      if (!result) return { error: "semantic_search failed." };
      return withNote && !result.error
        ? { ...result, unreadable: gaps.unreadable, partial: gaps.partial, unembedded: gaps.unembedded, note: this.helperDriftNote(ctx, folderState) } : result;
    } catch (err) {
      return { error: err?.message || "semantic_search failed." };
    }
  }

  async close() {
    this.closed = true;
    this.watcher?.close();
    this.watcher = null;
    this.driftScan = null;
    closeDb(this.readOnlyDb);
    this.readOnlyDb = null;
    this.readOnlyMeta = null;
    this.vectors = null;
    this.memorySymbols = null;
    if (this.embeddingsModule) {
      try {
        await this.releaseEmbedder();
      } catch {
        // ignore release failures on shutdown
      }
    }
  }
}

export function createHelperIndex(options = {}) {
  return new HelperIndex(options);
}

export { formatSemanticResult };

export { scoringSearch };
