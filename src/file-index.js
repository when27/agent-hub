// Lazy, bounded, in-memory index of safe source file paths for find_files.
// No file contents, embeddings, symbols, manifests or on-disk state: only relative paths.
import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import { currentDepth, WORKSPACE_ROOT_ENV } from "./config.js";
import { loadNativeSearch } from "./native-search.js";
import {
  isBlockedDirName,
  isBlockedSegment,
  isLocalSearchFileName,
  isWithinRoot,
  normalizeForCompare,
} from "./gemini-files.js";

export const INDEX_LIMITS = Object.freeze({
  MAX_FILES: 5000,
  MAX_ENTRIES: 20000,
  MAX_DEPTH: 12,
  MAX_PATH_CHARS: 1000000,
  MAX_QUERY_LENGTH: 200,
  DEFAULT_RESULT_LIMIT: 20,
  MAX_RESULT_LIMIT: 50,
  MAX_RESULT_CHARS: 8 * 1024,
  STALE_MS: 2000,
  MAX_GITIGNORE_BYTES: 64 * 1024,
  MAX_CACHED_INDEXES: 8,
});

export { WORKSPACE_ROOT_ENV };

/** Canonical real directory path, or an Error with a short reason. */
export function resolveWorkspaceRoot(raw, label = "workspace") {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${label} must be a non-empty directory path.`);
  }
  let real;
  try {
    real = fs.realpathSync.native(path.resolve(raw));
  } catch {
    throw new Error(`${label} does not exist: ${raw}`);
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new Error(`${label} is not accessible: ${raw}`);
  }
  if (!stat.isDirectory()) throw new Error(`${label} is not a directory: ${raw}`);
  return real;
}

/** The workspace root assigned to this helper by the hub, if it is a valid directory. */
export function helperWorkspaceRoot(env = process.env) {
  const raw = env[WORKSPACE_ROOT_ENV];
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  try {
    return resolveWorkspaceRoot(raw, "assigned workspace");
  } catch {
    return undefined;
  }
}

/**
 * Where a client's hub should run. Some desktop apps start MCP servers in their own install folder, so
 * their registration names a projects folder to use instead. A client already started inside it keeps
 * its more specific folder, and helpers keep the one the hub assigned.
 */
export function startupFolder({ env = process.env, cwd = process.cwd(), depth = currentDepth(env) } = {}) {
  const projects = env.AGENT_HUB_PROJECTS_DIR?.trim();
  if (!projects || depth > 0) return cwd;
  if (!path.isAbsolute(projects)) throw new Error("AGENT_HUB_PROJECTS_DIR must be an absolute path.");
  const projectsReal = resolveWorkspaceRoot(projects, "AGENT_HUB_PROJECTS_DIR");
  return isWithinRoot(projectsReal, fs.realpathSync.native(cwd)) ? cwd : projectsReal;
}

/**
 * The trusted workspace find_files may index for this process.
 * - Primary full-mode clients are scoped to their process working folder.
 * - Hub-started helpers (depth > 0) only opt in through the hub-assigned workspace root.
 * - An explicitly skills-only connection at depth 0 never gets file lookup.
 */
export function findFilesRoot({
  env = process.env,
  mode = env.AGENT_HUB_MODE ?? "full",
  depth = currentDepth(env),
  cwd = process.cwd(),
} = {}) {
  if (depth > 0) return helperWorkspaceRoot(env);
  if (mode !== "full") return undefined;
  try {
    return resolveWorkspaceRoot(cwd, "workspace");
  } catch {
    return undefined;
  }
}

const IGNORE_CASE = process.platform === "win32";

export function createIgnoreChecker(content, relDir) {
  const checker = ignore({ ignorecase: IGNORE_CASE });
  try {
    checker.add(content);
  } catch {
    throw new Error(`invalid .gitignore in ${relDir || "."}.`);
  }
  return checker;
}

// Rules from nested .gitignore files form a chain from root to deepest; each checker is relative
// to its own folder, so a deeper ignored/unignored result overrides an ancestor result.
export function isIgnored(relPath, isDir, checkers) {
  let ignored = false;
  for (const { base, checker } of checkers) {
    let relative;
    if (!base) {
      relative = relPath;
    } else {
      const prefix = base + "/";
      if (!relPath.startsWith(prefix)) continue;
      relative = relPath.slice(prefix.length);
    }
    if (!relative) continue;
    let result;
    try {
      result = checker.test(isDir ? relative + "/" : relative);
    } catch {
      throw new Error("invalid workspace path while matching .gitignore.");
    }
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

export function readGitignore(dirFull, relDir) {
  const file = path.join(dirFull, ".gitignore");
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    // The rules are unknown, but nothing else in this folder can be read either: a walk may leave it out.
    throw Object.assign(new Error(`cannot inspect .gitignore in ${relDir || "."}.`), { isFolderLocked: true });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`refusing non-regular .gitignore in ${relDir || "."}.`);
  }
  let real;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    throw new Error(`cannot inspect .gitignore in ${relDir || "."}.`);
  }
  if (normalizeForCompare(real) !== normalizeForCompare(file)) {
    throw new Error(`refusing non-regular .gitignore in ${relDir || "."}.`);
  }
  if (stat.size > INDEX_LIMITS.MAX_GITIGNORE_BYTES) {
    throw new Error(`.gitignore in ${relDir || "."} exceeds ${INDEX_LIMITS.MAX_GITIGNORE_BYTES} bytes.`);
  }
  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`cannot read .gitignore in ${relDir || "."}.`);
  }
  if (Buffer.byteLength(content, "utf8") > INDEX_LIMITS.MAX_GITIGNORE_BYTES) {
    throw new Error(`.gitignore in ${relDir || "."} exceeds ${INDEX_LIMITS.MAX_GITIGNORE_BYTES} bytes.`);
  }
  return content;
}

function direntTag(dirent) {
  const kind = dirent.isSymbolicLink() ? "l"
    : dirent.isDirectory() ? "d"
    : dirent.isFile() ? "f"
    : "o";
  return `${kind}:${dirent.name}`;
}

// A cheap bounded fingerprint of a folder's entry names and kinds, so add/delete/rename/type-swap
// invalidates even when the filesystem reports an unchanged timestamp.
function readDirectoryNames(dirFull, maxNames) {
  let dir;
  try {
    dir = fs.opendirSync(dirFull);
  } catch {
    return null;
  }
  const names = [];
  let complete = true;
  try {
    let dirent;
    while ((dirent = dir.readSync()) !== null) {
      if (names.length >= maxNames) {
        complete = false;
        break;
      }
      names.push(direntTag(dirent));
    }
  } catch {
    return null;
  } finally {
    try {
      dir.closeSync();
    } catch {
      // ignore close errors
    }
  }
  names.sort();
  return names.length + ":" + names.join("\0") + (complete ? "" : "\0...");
}

function normalizeQuery(raw) {
  if (typeof raw !== "string") return { error: "query must be a non-empty string." };
  if (raw.length > INDEX_LIMITS.MAX_QUERY_LENGTH) {
    return { error: `query exceeds maximum length (${INDEX_LIMITS.MAX_QUERY_LENGTH} chars).` };
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { error: "query contains invalid characters." };
  let query = raw.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  if (query.startsWith("./")) query = query.slice(2);
  query = query.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!query) return { error: "query must be a non-empty string." };
  return { query };
}

function normalizeLimit(value) {
  if (value === undefined || value === null) return { limit: INDEX_LIMITS.DEFAULT_RESULT_LIMIT };
  if (!Number.isInteger(value) || value < 1 || value > INDEX_LIMITS.MAX_RESULT_LIMIT) {
    return { error: `limit must be an integer from 1 to ${INDEX_LIMITS.MAX_RESULT_LIMIT}.` };
  }
  return { limit: value };
}

/** Validate find_files arguments without rescanning; returns { query, limit, refresh } or { error }. */
export function validateFindArgs(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { error: "find_files arguments must be an object." };
  }
  const query = normalizeQuery(args.query);
  if (query.error) return { error: query.error };
  const limit = normalizeLimit(args.limit);
  if (limit.error) return { error: limit.error };
  if (args.refresh !== undefined && typeof args.refresh !== "boolean") {
    return { error: "refresh must be a boolean." };
  }
  return { query: query.query, limit: limit.limit, refresh: args.refresh === true };
}

/** Rank relative paths for one validated query, bounded by limit and output characters. */
export function matchFilePaths(filePaths, query, limit) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [];
  for (const relPath of filePaths) {
    const lowerPath = relPath.toLowerCase();
    const slash = lowerPath.lastIndexOf("/");
    const lowerBase = slash === -1 ? lowerPath : lowerPath.slice(slash + 1);
    let score = 0;
    let matched = true;
    for (const term of terms) {
      const termScore = scoreTerm(lowerPath, lowerBase, term);
      if (termScore === null) {
        matched = false;
        break;
      }
      score += termScore;
    }
    if (matched) matches.push({ path: relPath, score });
  }
  matches.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    const lowerA = a.path.toLowerCase();
    const lowerB = b.path.toLowerCase();
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const selected = [];
  let chars = 0;
  for (const match of matches) {
    if (selected.length >= limit) break;
    const added = match.path.length + (selected.length ? 1 : 0);
    if (chars + added > INDEX_LIMITS.MAX_RESULT_CHARS) break;
    selected.push(match.path);
    chars += added;
  }
  return { matches: selected, total: matches.length, truncated: selected.length < matches.length };
}

function integerOption(value, fallback, name, min = 1) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}.`);
  }
  return value;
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

// Lower scores rank first. Partial matches beat fuzzy subsequence matches; shorter names break ties.
function scoreTerm(lowerPath, lowerBase, term) {
  if (lowerPath === term) return 0;
  if (lowerBase === term) return 1;
  if (lowerBase.startsWith(term)) return 2 + (lowerBase.length - term.length) * 0.01;
  if (lowerPath.startsWith(term)) return 2.5 + (lowerPath.length - term.length) * 0.01;
  const segments = lowerPath.split("/");
  const segmentIndex = segments.findIndex((segment) => segment.startsWith(term));
  if (segmentIndex !== -1) {
    return 3 + segmentIndex * 0.1 + (segments[segmentIndex].length - term.length) * 0.01;
  }
  const baseIndex = lowerBase.indexOf(term);
  if (baseIndex !== -1) {
    return 4 + baseIndex * 0.05 + (lowerBase.length - term.length) * 0.01;
  }
  const pathIndex = lowerPath.indexOf(term);
  if (pathIndex !== -1) {
    return 5 + pathIndex * 0.02 + (lowerPath.length - term.length) * 0.01;
  }
  const baseFuzzy = fuzzyMatch(lowerBase, term);
  if (baseFuzzy) {
    return 10 + baseFuzzy.first * 0.2 + baseFuzzy.gaps * 0.5
      + (baseFuzzy.span - term.length) * 0.05 + lowerBase.length * 0.005;
  }
  const pathFuzzy = fuzzyMatch(lowerPath, term);
  if (pathFuzzy) {
    return 12 + pathFuzzy.first * 0.1 + pathFuzzy.gaps * 0.3
      + (pathFuzzy.span - term.length) * 0.03 + lowerPath.length * 0.005;
  }
  return null;
}

class FileIndex {
  constructor(root, options = {}) {
    this.root = resolveWorkspaceRoot(root);
    this.maxFiles = integerOption(options.maxFiles, INDEX_LIMITS.MAX_FILES, "maxFiles");
    this.maxEntries = integerOption(options.maxEntries, INDEX_LIMITS.MAX_ENTRIES, "maxEntries");
    this.maxDepth = integerOption(options.maxDepth, INDEX_LIMITS.MAX_DEPTH, "maxDepth", 0);
    this.maxPathChars = integerOption(options.maxPathChars, INDEX_LIMITS.MAX_PATH_CHARS, "maxPathChars");
    if (options.staleMs !== undefined && (typeof options.staleMs !== "number" || !Number.isFinite(options.staleMs) || options.staleMs < 0)) {
      throw new Error("staleMs must be a non-negative number.");
    }
    this.staleMs = options.staleMs ?? INDEX_LIMITS.STALE_MS;
    if (options.now !== undefined && typeof options.now !== "function") throw new Error("now must be a function.");
    this.now = options.now ?? Date.now;

    this.rootIdentity = null;
    const initialRoot = this.rootInfo();
    this.rootIdentity = { dev: initialRoot.dev, ino: initialRoot.ino };
    this.filePaths = [];
    this.truncated = false;
    this.capped = false;
    this.unreadable = 0;
    this.builtAt = null;
    this.dirCache = new Map();
    this.rootDirSig = null;
    this.scans = 0;
    this.incrementalRefreshes = 0;
    this.forcedRefreshes = 0;
    this.lastRefresh = { directoriesScanned: 0, directoriesReused: 0 };
  }

  invalidate() {
    this.filePaths = [];
    this.truncated = false;
    this.capped = false;
    this.unreadable = 0;
    this.builtAt = null;
    this.dirCache.clear();
    this.rootDirSig = null;
  }

  matchesRootIdentity() {
    try {
      const stat = this.rootInfo();
      return stat.dev === this.rootIdentity.dev && stat.ino === this.rootIdentity.ino;
    } catch {
      return false;
    }
  }

  rootInfo() {
    let stat;
    try {
      stat = fs.lstatSync(this.root, { bigint: true });
    } catch {
      throw new Error("workspace folder is no longer available.");
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("workspace folder is no longer available.");
    }
    let real;
    try {
      real = fs.realpathSync.native(this.root);
    } catch {
      throw new Error("workspace folder is no longer available.");
    }
    if (normalizeForCompare(real) !== normalizeForCompare(this.root)) {
      throw new Error("workspace folder is no longer available.");
    }
    return stat;
  }

  readSafeEntries(dirFull, remaining, { required = false } = {}) {
    const entries = [];
    const names = [];
    let seen = 0;
    let complete = true;
    let dir;
    try {
      dir = fs.opendirSync(dirFull);
    } catch (error) {
      if (required) throw new Error("workspace folder is not readable.");
      return { entries, seen, complete, unreadable: isUnreadable(error) ? 1 : 0, nameSig: null, entryCount: 0 };
    }
    try {
      let dirent;
      while ((dirent = dir.readSync()) !== null) {
        if (seen >= remaining) {
          complete = false;
          break;
        }
        seen += 1;
        const name = dirent.name;
        names.push(direntTag(dirent));
        if (isBlockedSegment(name)) continue;
        const entryPath = path.join(dirFull, name);
        let lst;
        try {
          lst = fs.lstatSync(entryPath);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;
        let real;
        try {
          real = fs.realpathSync.native(entryPath);
        } catch (error) {
          // The walk looks at it again and counts it, unless an ignore rule leaves it out.
          if (lst.isDirectory() && !isBlockedDirName(name) && isUnreadable(error)) entries.push({ name, kind: "dir" });
          continue;
        }
        if (!isWithinRoot(this.root, real) || normalizeForCompare(real) !== normalizeForCompare(entryPath)) continue;
        if (lst.isDirectory()) {
          if (isBlockedDirName(name)) continue;
          entries.push({ name, kind: "dir" });
        } else if (lst.isFile()) {
          if (!isLocalSearchFileName(name)) continue;
          entries.push({ name, kind: "file" });
        }
      }
    } catch (err) {
      if (required) throw new Error("workspace folder is not readable.");
      return { entries: [], seen, complete: true, unreadable: 1, nameSig: null, entryCount: 0 };
    } finally {
      try {
        dir.closeSync();
      } catch {
        // ignore close errors
      }
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    names.sort();
    const nameSig = names.length + ":" + names.join("\0") + (complete ? "" : "\0...");
    return { entries, seen, complete, unreadable: 0, nameSig, entryCount: names.length };
  }

  rescan(force, rootStat) {
    const previousCache = force ? new Map() : this.dirCache;
    const nextCache = new Map();
    const filePaths = [];
    let truncated = false;
    let capped = false;
    let unreadable = 0;
    let pathChars = 0;
    let visitedEntries = 0;
    let directoriesScanned = 0;
    let directoriesReused = 0;
    let stop = false;

    const visit = (dirFull, relDir, depth, inheritedRules) => {
      if (stop) return;
      const root = !relDir;
      let dirStat;
      try {
        dirStat = fs.lstatSync(dirFull, { bigint: true });
      } catch {
        if (root) throw new Error("workspace folder is no longer available.");
        return;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        if (root) throw new Error("workspace folder is no longer available.");
        return;
      }
      if (!root) {
        let real;
        try {
          real = fs.realpathSync.native(dirFull);
        } catch (error) {
          if (isUnreadable(error)) unreadable += 1;
          return;
        }
        if (!isWithinRoot(this.root, real) || normalizeForCompare(real) !== normalizeForCompare(dirFull)) return;
      }

      let ignoreContent;
      try {
        ignoreContent = readGitignore(dirFull, relDir);
      } catch (error) {
        if (root || !error.isFolderLocked) throw error;
        unreadable += 1;
        return;
      }

      const remaining = this.maxEntries - visitedEntries;
      const cached = force ? undefined : previousCache.get(relDir);
      let reusable = Boolean(cached
        && cached.dev === dirStat.dev
        && cached.ino === dirStat.ino
        && cached.mtimeNs === dirStat.mtimeNs
        && cached.ctimeNs === dirStat.ctimeNs
        && cached.ignoreContent === ignoreContent
        && cached.entryCount <= remaining);
      let nameSig = null;
      if (reusable) {
        nameSig = readDirectoryNames(dirFull, remaining);
        reusable = nameSig !== null && cached.nameSig === nameSig;
      }
      let checker;
      let entries;
      let entriesComplete = true;
      let entryCount = 0;
      if (reusable) {
        checker = cached.checker;
        entries = cached.entries;
        entryCount = cached.entryCount;
        directoriesReused += 1;
        visitedEntries += entryCount;
      } else {
        directoriesScanned += 1;
        checker = ignoreContent === null ? null : createIgnoreChecker(ignoreContent, relDir);
        const read = this.readSafeEntries(dirFull, remaining, { required: root });
        entries = read.entries;
        nameSig = read.nameSig;
        entryCount = read.entryCount;
        unreadable += read.unreadable;
        visitedEntries += read.seen;
        if (!read.complete) {
          truncated = true;
          capped = true;
          entriesComplete = false;
        }
      }

      const rules = checker ? inheritedRules.concat([{ base: relDir, checker }]) : inheritedRules;
      let processedAll = true;
      for (const entry of entries) {
        if (stop) {
          processedAll = false;
          break;
        }
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        const isDir = entry.kind === "dir";
        if (isIgnored(relPath, isDir, rules)) continue;
        if (isDir) {
          if (depth >= this.maxDepth) {
            truncated = true;
            continue;
          }
          visit(path.join(dirFull, entry.name), relPath, depth + 1, rules);
          if (stop) {
            processedAll = false;
            break;
          }
        } else {
          if (filePaths.length >= this.maxFiles || pathChars + relPath.length > this.maxPathChars) {
            truncated = true;
            capped = true;
            stop = true;
            processedAll = false;
            break;
          }
          filePaths.push(relPath);
          pathChars += relPath.length;
        }
      }
      if (!entriesComplete) {
        stop = true;
        processedAll = false;
      }
      if (entriesComplete && processedAll && nameSig !== null) {
        nextCache.set(relDir, {
          dev: dirStat.dev,
          ino: dirStat.ino,
          mtimeNs: dirStat.mtimeNs,
          ctimeNs: dirStat.ctimeNs,
          ignoreContent,
          nameSig,
          entryCount,
          checker,
          entries,
        });
      }
    };

    visit(this.root, "", 0, []);
    filePaths.sort();
    this.filePaths = filePaths;
    this.truncated = truncated;
    this.capped = capped;
    this.unreadable = unreadable;
    this.builtAt = this.now();
    this.dirCache = nextCache;
    this.rootDirSig = {
      dev: rootStat.dev,
      ino: rootStat.ino,
      mtimeNs: rootStat.mtimeNs,
      ctimeNs: rootStat.ctimeNs,
    };
    this.lastRefresh = { directoriesScanned, directoriesReused };
  }

  ensureFresh(force) {
    const rootStat = this.rootInfo();
    if (rootStat.dev !== this.rootIdentity.dev || rootStat.ino !== this.rootIdentity.ino) {
      this.invalidate();
      throw new Error("workspace folder identity changed; restart the hub connection.");
    }
    const runRescan = (full) => {
      try {
        this.rescan(full, rootStat);
      } catch (err) {
        this.invalidate();
        throw err;
      }
    };
    if (force) {
      runRescan(true);
      this.scans += 1;
      this.forcedRefreshes += 1;
      return;
    }
    if (this.builtAt === null) {
      runRescan(true);
      this.scans += 1;
      return;
    }
    const now = this.now();
    const stale = now - this.builtAt >= this.staleMs;
    const rootChanged = this.rootDirSig?.mtimeNs !== rootStat.mtimeNs
      || this.rootDirSig?.ctimeNs !== rootStat.ctimeNs
      || this.rootDirSig?.dev !== rootStat.dev
      || this.rootDirSig?.ino !== rootStat.ino;
    if (stale || rootChanged) {
      runRescan(false);
      this.scans += 1;
      this.incrementalRefreshes += 1;
    }
  }

  find(args) {
    const validated = validateFindArgs(args);
    if (validated.error) return { error: validated.error };
    try {
      this.ensureFresh(validated.refresh);
    } catch (err) {
      return { error: err?.message || "file index unavailable." };
    }
    const matched = matchFilePaths(this.filePaths, validated.query, validated.limit);
    return {
      query: validated.query,
      matches: matched.matches,
      total: matched.total,
      truncated: matched.truncated,
      indexed: this.filePaths.length,
      indexTruncated: this.truncated,
      unreadable: this.unreadable,
    };
  }

  paths() {
    return [...this.filePaths];
  }

  stats() {
    return {
      root: this.root,
      indexed: this.filePaths.length,
      truncated: this.truncated,
      unreadable: this.unreadable,
      builtAt: this.builtAt ?? 0,
      scans: this.scans,
      incrementalRefreshes: this.incrementalRefreshes,
      forcedRefreshes: this.forcedRefreshes,
      lastRefresh: { ...this.lastRefresh },
    };
  }
}

export function createFileIndex(root, options = {}) {
  return new FileIndex(root, options);
}

/** Whether a folder is there but may not be read. One that has just been deleted is no gap. */
export const isUnreadable = (error) => error?.code !== "ENOENT" && error?.code !== "ENOTDIR";

export const unreadableNote = (count) => `${count} ${count === 1 ? "folder" : "folders"} could not be read`;

/**
 * One-shot path listing for callers that do not need FileIndex's incremental directory cache.
 * Uses the native walker when available and falls back to the pure-JS walker.
 */
export function scanWorkspacePaths(root, options = {}) {
  const real = resolveWorkspaceRoot(root);
  const maxFiles = integerOption(options.maxFiles, INDEX_LIMITS.MAX_FILES, "maxFiles");
  const maxEntries = integerOption(options.maxEntries, INDEX_LIMITS.MAX_ENTRIES, "maxEntries");
  const maxDepth = integerOption(options.maxDepth, INDEX_LIMITS.MAX_DEPTH, "maxDepth", 0);
  const maxPathChars = integerOption(options.maxPathChars, INDEX_LIMITS.MAX_PATH_CHARS, "maxPathChars");
  const native = loadNativeSearch();
  if (native?.scanWorkspace) {
    const nativeLimit = value => Number.isFinite(value)
      ? Math.min(Math.max(0, Math.trunc(value)), 0xffffffff)
      : undefined;
    let result = null;
    try {
      result = native.scanWorkspace({
        root: real,
        maxFiles: nativeLimit(maxFiles),
        maxEntries: nativeLimit(maxEntries),
        maxDepth: nativeLimit(maxDepth),
        maxPathChars: nativeLimit(maxPathChars),
      });
    } catch {
      // A failing addon gives no answer. The JavaScript walker below decides, refusals included.
      result = null;
    }
    if (result) {
      return {
        paths: (result.files ?? []).map(file => file.relPath),
        truncated: Boolean(result.truncated),
        capped: Boolean(result.capped),
        unreadable: result.unreadableFolders,
      };
    }
  }
  const index = createFileIndex(real, { maxFiles, maxEntries, maxDepth, maxPathChars });
  index.ensureFresh(true);
  return { paths: index.paths(), truncated: index.truncated, capped: index.capped, unreadable: index.unreadable };
}

const projectIndexes = new Map();

/** Reuse one lazy path index per canonical project root in this process (LRU-bounded). */
export function getFileIndex(root, options = {}) {
  const real = resolveWorkspaceRoot(root);
  const hasOptions = options && Object.keys(options).length > 0;
  if (hasOptions) return createFileIndex(real, options);
  const key = normalizeForCompare(real);
  const existing = projectIndexes.get(key);
  if (existing && existing.matchesRootIdentity()) {
    projectIndexes.delete(key);
    projectIndexes.set(key, existing);
    return existing;
  }
  const index = createFileIndex(real);
  if (existing) projectIndexes.delete(key);
  while (projectIndexes.size >= INDEX_LIMITS.MAX_CACHED_INDEXES) {
    const oldest = projectIndexes.keys().next().value;
    if (oldest === undefined) break;
    projectIndexes.delete(oldest);
  }
  projectIndexes.set(key, index);
  return index;
}

export function clearFileIndexes() {
  projectIndexes.clear();
}

/** Compact text for MCP: ranked relative paths one per line, plus a short footer only when bounded. */
export function formatFindFilesResult(result) {
  if (!result || typeof result !== "object") return "find_files failed.";
  if (result.error) return result.error;
  // A line break in a file name must not look like another result.
  const lines = result.matches.map((match) => match.replace(/[\u0000-\u001f\u007f]/g, "?"));
  const remaining = result.total - lines.length;
  const notes = [];
  if (!lines.length) lines.push(`No workspace source paths matched "${result.query}".`);
  else if (remaining > 0) notes.push(`showing ${lines.length} of ${result.total} matches`);
  if (result.indexTruncated) notes.push(`path index truncated at ${result.indexed} files`);
  if (result.unreadable) notes.push(unreadableNote(result.unreadable));
  if (notes.length) lines.push(`[agent-hub: ${notes.join("; ")}]`);
  return lines.join("\n");
}
