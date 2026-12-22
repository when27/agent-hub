// Bounded readers for the chat logs kept by the four agent apps on this computer.
//
// Only tool names and opaque hashed ids are looked at. Nothing read here is returned or
// logged: results contain integer counters and coverage notes only. Every file read is
// bounded by file, app, line and time limits, symbolic links are skipped and errors never
// escape as paths or messages.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { zstdDecompressSync } from "node:zlib";
import { classifyAntigravityCall, classifyCodexMcp, classifyToolName } from "./tool-counter.js";

export const HARNESS_DEFINITIONS = Object.freeze([
  Object.freeze({ id: "claude", title: "Claude Code" }),
  Object.freeze({ id: "codex", title: "Codex" }),
  Object.freeze({ id: "antigravity", title: "Antigravity" }),
  Object.freeze({ id: "deepseek", title: "DeepSeek Harness" }),
]);

export const DEFAULT_COMPUTER_LIMITS = Object.freeze({
  filesPerApp: 1000,
  bytesPerApp: 384 * 1024 * 1024,
  bytesPerFile: 128 * 1024 * 1024,
  decompressedBytesPerFile: 128 * 1024 * 1024,
  maxLineBytes: 1024 * 1024,
  totalTimeMs: 30_000,
  dedupeIds: 65_536,
});

const LIMIT_NAMES = Object.freeze(Object.keys(DEFAULT_COMPUTER_LIMITS));
const CHUNK_BYTES = 256 * 1024;
const MAX_WALK_DEPTH = 12;
const MAX_ID_CHARS = 256;
const LINE_STOP_CHECK = 512;

/**
 * Validate and merge per-run limits. Every limit is a non-negative integer; unknown keys
 * are rejected so a typo cannot silently leave a default in place.
 */
export function resolveComputerLimits(limits) {
  if (limits === undefined || limits === null) return { ...DEFAULT_COMPUTER_LIMITS };
  if (typeof limits !== "object" || Array.isArray(limits)) throw new Error("limits must be an object.");
  const resolved = { ...DEFAULT_COMPUTER_LIMITS };
  for (const key of Object.keys(limits)) {
    if (!LIMIT_NAMES.includes(key)) {
      throw new Error(`Unknown limits key "${key}". Allowed limits: ${LIMIT_NAMES.join(", ")}.`);
    }
    const value = limits[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`limits.${key} must be a non-negative integer.`);
    resolved[key] = value;
  }
  return resolved;
}

/** Scan the four apps in their fixed order. Returns harness entries with integer counters only. */
export function collectHarnessLogs(context) {
  return [scanClaude(context), scanCodex(context), scanAntigravity(context), scanDeepSeek(context)];
}

/** Monotonic-deadline context shared by the four scanners. */
export function createScanContext({ home, env, sinceMs, now, limits }) {
  const startedAt = performance.now();
  const deadline = startedAt + limits.totalTimeMs;
  return {
    home,
    env,
    sinceMs,
    now,
    limits,
    isExpired: () => performance.now() >= deadline,
  };
}

function digest(value) {
  return createHash("sha256").update(value).digest("base64url").slice(0, 22);
}

// Node's lstat does not mark a Windows junction as a symbolic link, so also ask the parent
// directory's directory entry, which does.
function isLinkedPath(filePath, stat = null) {
  let pathStat = stat;
  if (!pathStat) {
    try {
      pathStat = lstatSync(filePath);
    } catch {
      return false;
    }
  }
  if (pathStat.isSymbolicLink()) return true;
  if (process.platform !== "win32") return false;
  try {
    const parent = dirname(filePath);
    const name = basename(filePath).toLowerCase();
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === name) return entry.isSymbolicLink();
    }
  } catch {
    // lstat already succeeded; without a readable parent the lstat result is the best check.
  }
  return false;
}

function scalarId(value) {
  if (typeof value === "string") return value.trim() ? value.trim().slice(0, MAX_ID_CHARS) : "";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function parseTime(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function envDirectory(env, name, fallback) {
  const value = env?.[name];
  if (typeof value === "string" && value.trim() !== "") return resolve(value);
  return fallback;
}

function createBoundedSet(maxSize) {
  const values = new Set();
  return {
    add(key) {
      if (values.has(key)) return false;
      if (maxSize <= 0) return true;
      if (values.size >= maxSize) values.delete(values.values().next().value);
      values.add(key);
      return true;
    },
  };
}

function createBoundedMap(maxSize) {
  const values = new Map();
  return {
    get(key) {
      return values.get(key);
    },
    set(key, value) {
      if (maxSize <= 0) return;
      if (values.has(key)) {
        values.set(key, value);
        return;
      }
      if (values.size >= maxSize) values.delete(values.keys().next().value);
      values.set(key, value);
    },
  };
}

// Returns "missing" for absent, non-directory and linked paths so links are never followed.
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function directoryState(dirPath) {
  let stat;
  try {
    stat = lstatSync(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "missing";
    return "unreadable";
  }
  if (isLinkedPath(dirPath, stat) || !stat.isDirectory()) return "missing";
  return "directory";
}

function walkRegularFiles(rootDir, { maxDepth = MAX_WALK_DEPTH, match }) {
  const files = [];
  let unreadable = 0;
  const pending = [{ dir: rootDir, depth: 0 }];
  while (pending.length > 0) {
    const { dir, depth } = pending.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable += 1;
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        unreadable += 1;
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth < maxDepth) pending.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!stat.isFile() || !match(entry.name)) continue;
      files.push({
        path: full,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        relativePath: relative(rootDir, full).split(sep).join("/"),
      });
    }
  }
  return { files, unreadable };
}

// Newest first, with a stable tie-break so listings never depend on directory order.
function selectCandidates(files, sinceMs, makeCandidate) {
  return files
    .filter((file) => sinceMs === null || file.mtimeMs >= sinceMs)
    .sort((left, right) => {
      if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
      if (left.relativePath < right.relativePath) return -1;
      if (left.relativePath > right.relativePath) return 1;
      return 0;
    })
    .map(makeCandidate);
}

function createHarnessResult(id, title) {
  return {
    id,
    title,
    status: "ok",
    // chats: distinct chats opened and read; files: matching log files found in the window.
    chats: 0,
    files: 0,
    toolCalls: { hub: 0, other: 0, unknown: 0 },
    // tooLarge counts oversized files and oversized lines; notReached counts files left out by limits.
    skipped: { tooLarge: 0, unreadable: 0, notReached: 0 },
  };
}

function finalizeResult(result) {
  if (result.status === "missing") return result;
  const { tooLarge, unreadable, notReached } = result.skipped;
  result.status = tooLarge + unreadable + notReached > 0 ? "partial" : "ok";
  return result;
}

function createLineState() {
  return { parts: [], length: 0, tooLong: false, lineNumber: 0 };
}

function resetLine(state) {
  state.parts = [];
  state.length = 0;
  state.tooLong = false;
}

function finishLine(state, options) {
  state.lineNumber += 1;
  if (state.tooLong) {
    options.onOversized();
    resetLine(state);
    return;
  }
  if (state.length === 0) {
    resetLine(state);
    return;
  }
  const buffer = state.parts.length === 1 ? state.parts[0] : Buffer.concat(state.parts, state.length);
  let end = buffer.length;
  if (end > 0 && buffer[end - 1] === 0x0d) end -= 1;
  if (end > 0) {
    const view = end === buffer.length ? buffer : buffer.subarray(0, end);
    if (!options.marker || view.indexOf(options.marker) !== -1) {
      options.onLine(view.toString("utf8"), state.lineNumber);
    }
  }
  resetLine(state);
}

// Splits a byte chunk into lines with a cap. Returns true when the deadline was reached.
function scanChunk(chunk, state, options, shouldStop) {
  let position = 0;
  let linesScanned = 0;
  while (position < chunk.length) {
    const newline = chunk.indexOf(0x0a, position);
    const end = newline === -1 ? chunk.length : newline;
    const partLength = end - position;
    if (partLength > 0 && !state.tooLong) {
      if (state.length + partLength > options.maxLineBytes) {
        state.tooLong = true;
        state.parts = [];
        state.length = 0;
      } else {
        const slice = chunk.subarray(position, end);
        // A line finished in this chunk is decoded before the buffer is reused; a line that
        // continues into the next read must be copied.
        if (newline !== -1) state.parts.push(slice);
        else state.parts.push(Buffer.from(slice));
        state.length += partLength;
      }
    }
    if (newline === -1) break;
    finishLine(state, options);
    position = newline + 1;
    linesScanned += 1;
    if (linesScanned >= LINE_STOP_CHECK) {
      linesScanned = 0;
      if (shouldStop()) return true;
    }
  }
  return false;
}

function scanTextFile(candidate, { limits, shouldStop, marker, onLine, onOversized }) {
  let fd;
  try {
    fd = openSync(candidate.path, "r");
  } catch {
    return { ok: false, stopped: false, bytesRead: 0, tooLarge: false, unreadableTail: false };
  }
  const state = createLineState();
  const options = { marker, onLine, onOversized, maxLineBytes: limits.maxLineBytes };
  const maxBytes = Math.min(candidate.size, limits.bytesPerFile);
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, maxBytes)));
  let bytesRead = 0;
  let stopped = false;
  let ok = true;
  try {
    while (bytesRead < maxBytes) {
      if (shouldStop()) {
        stopped = true;
        break;
      }
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, maxBytes - bytesRead), bytesRead);
      if (count <= 0) break;
      bytesRead += count;
      if (scanChunk(buffer.subarray(0, count), state, options, shouldStop)) {
        stopped = true;
        break;
      }
    }
    if (!stopped && (state.tooLong || state.length > 0)) finishLine(state, options);
  } catch {
    ok = false;
  } finally {
    closeSync(fd);
  }
  return { ok, stopped, bytesRead, tooLarge: false, unreadableTail: false };
}

function scanZstdFile(candidate, { limits, shouldStop, marker, onLine, onOversized }) {
  const maxBytes = Math.min(candidate.size, limits.bytesPerFile);
  let fd;
  try {
    fd = openSync(candidate.path, "r");
  } catch {
    return { ok: false, stopped: false, bytesRead: 0, tooLarge: false, unreadableTail: false };
  }
  let raw;
  let bytesRead = 0;
  let stopped = false;
  try {
    raw = Buffer.allocUnsafe(maxBytes);
    while (bytesRead < maxBytes) {
      if (shouldStop()) {
        stopped = true;
        break;
      }
      const count = readSync(fd, raw, bytesRead, Math.min(CHUNK_BYTES, maxBytes - bytesRead), bytesRead);
      if (count <= 0) break;
      bytesRead += count;
    }
  } catch {
    return { ok: false, stopped, bytesRead, tooLarge: false, unreadableTail: false };
  } finally {
    closeSync(fd);
  }
  if (stopped) return { ok: true, stopped: true, bytesRead, tooLarge: false, unreadableTail: false };
  if (bytesRead === 0) return { ok: true, stopped: false, bytesRead, tooLarge: false, unreadableTail: false };

  const compressed = raw.subarray(0, bytesRead);
  const state = createLineState();
  const options = { marker, onLine, onOversized, maxLineBytes: limits.maxLineBytes };
  let at = 0;
  let totalOut = 0;
  let tooLarge = false;
  let unreadableTail = false;
  while (at < compressed.length) {
    if (shouldStop()) {
      stopped = true;
      break;
    }
    const remaining = limits.decompressedBytesPerFile - totalOut;
    if (remaining <= 0) {
      tooLarge = true;
      break;
    }
    let result;
    try {
      result = zstdDecompressSync(compressed.subarray(at), { info: true, maxOutputLength: remaining });
    } catch (error) {
      if (error?.code === "ERR_BUFFER_TOO_LARGE") tooLarge = true;
      else unreadableTail = true;
      break;
    }
    const consumed = result?.engine?.bytesWritten;
    if (!Number.isSafeInteger(consumed) || consumed <= 0) {
      unreadableTail = true;
      break;
    }
    const output = result.buffer;
    if (output && output.length > 0) {
      totalOut += output.length;
      if (scanChunk(output, state, options, shouldStop)) {
        stopped = true;
        break;
      }
    }
    at += consumed;
  }
  // An unfinished or corrupt last frame keeps the lines already decoded from earlier frames.
  if (!stopped && !tooLarge && !unreadableTail && (state.tooLong || state.length > 0)) {
    finishLine(state, options);
  }
  return { ok: true, stopped, bytesRead, tooLarge, unreadableTail };
}

function runCandidateLoop(context, result, candidates, readCandidate) {
  const { limits } = context;
  result.files = candidates.length;
  if (candidates.length === 0) return;
  const chatKeys = new Set();
  let attempted = 0;
  let appBytes = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (attempted >= limits.filesPerApp) {
      result.skipped.notReached += candidates.length - index;
      return;
    }
    if (context.isExpired()) {
      result.skipped.notReached += candidates.length - index;
      return;
    }
    attempted += 1;
    if (candidate.size > limits.bytesPerFile) {
      result.skipped.tooLarge += 1;
      continue;
    }
    if (appBytes + candidate.size > limits.bytesPerApp) {
      result.skipped.notReached += candidates.length - index;
      return;
    }
    const outcome = readCandidate(candidate, context);
    appBytes += outcome.bytesRead ?? 0;
    if (!outcome.ok) {
      result.skipped.unreadable += 1;
      continue;
    }
    if (outcome.unreadableTail) result.skipped.unreadable += 1;
    if (outcome.tooLarge) result.skipped.tooLarge += 1;
    if (outcome.stopped) {
      result.skipped.notReached += candidates.length - index;
      return;
    }
    if (!chatKeys.has(candidate.chatKey)) {
      chatKeys.add(candidate.chatKey);
      result.chats = chatKeys.size;
    }
  }
}

/** Reads the candidates and hands over each JSON line that is an object from the chosen time. */
function readEntries(context, result, candidates, { scanFile = scanTextFile, marker, timeField, onEntry }) {
  runCandidateLoop(context, result, candidates, (candidate) => scanFile(candidate, {
    limits: context.limits,
    shouldStop: context.isExpired,
    marker,
    onOversized: () => {
      result.skipped.tooLarge += 1;
    },
    onLine: (line, lineNumber) => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      if (!isPlainObject(entry)) return;
      const time = parseTime(entry[timeField]) ?? candidate.mtimeMs;
      if (context.sinceMs === null || time >= context.sinceMs) onEntry(entry, candidate, lineNumber);
    },
  }));
}

/** The state of the last of these nested folders, or of the first one that cannot be opened. */
function openFolders(folders, result) {
  for (const folder of folders) {
    const state = directoryState(folder);
    if (state === "unreadable") result.skipped.unreadable += 1;
    if (state !== "directory") return state;
  }
  return "directory";
}

/** openFolders for the folders without which an app has no logs here. */
function openLogs(folders, result) {
  const state = openFolders(folders, result);
  if (state === "missing") result.status = "missing";
  return state;
}

function scanClaude(context) {
  const result = createHarnessResult("claude", "Claude Code");
  const base = envDirectory(context.env, "CLAUDE_CONFIG_DIR", join(context.home, ".claude"));
  const projectsDir = join(base, "projects");
  if (openLogs([base, projectsDir], result) !== "directory") return finalizeResult(result);

  const walked = walkRegularFiles(projectsDir, {
    match: (name) => name.toLowerCase().endsWith(".jsonl"),
  });
  result.skipped.unreadable += walked.unreadable;
  const candidates = selectCandidates(walked.files, context.sinceMs, (file) => ({
    ...file,
    chatKey: digest(`claude:chat:${file.relativePath}`),
  }));
  const seen = createBoundedSet(context.limits.dedupeIds);
  readEntries(context, result, candidates, {
    marker: '"tool_use"',
    timeField: "timestamp",
    onEntry: (entry) => {
      if (entry.type !== "assistant" || !Array.isArray(entry.message?.content)) return;
      for (const block of entry.message.content) {
        if (!isPlainObject(block) || block.type !== "tool_use") continue;
        const bucket = classifyToolName(block.name);
        const id = scalarId(block.id);
        if (id && !seen.add(digest(`claude:tool_use:${id}`))) continue;
        result.toolCalls[bucket] += 1;
      }
    },
  });
  return finalizeResult(result);
}

function stripMcpNamespace(namespace) {
  let value = namespace.trim();
  if (/^mcp__/i.test(value)) value = value.slice(5);
  return value.replace(/_+$/g, "");
}

function joinCodexNamespace(namespace, name) {
  const server = namespace.trim();
  const tool = name.trim();
  if (!server) return tool;
  if (!tool) return server;
  if (tool === server || tool.startsWith(`${server}__`) || /^mcp__/i.test(tool)) return tool;
  return `${server}__${tool}`;
}

function classifyCodexFunctionCall(payload) {
  const name = typeof payload.name === "string" ? payload.name : "";
  const namespace = typeof payload.namespace === "string" ? payload.namespace : "";
  if (namespace.trim()) {
    const joined = classifyToolName(joinCodexNamespace(namespace, name));
    if (joined !== "unknown") return joined;
    return classifyCodexMcp({ server: stripMcpNamespace(namespace), tool: name });
  }
  return classifyToolName(name);
}

function scanCodex(context) {
  const result = createHarnessResult("codex", "Codex");
  const base = envDirectory(context.env, "CODEX_HOME", join(context.home, ".codex"));
  const sessionsDir = join(base, "sessions");
  if (openLogs([base, sessionsDir], result) !== "directory") return finalizeResult(result);

  const walked = walkRegularFiles(sessionsDir, {
    match: (name) => {
      const lower = name.toLowerCase();
      return lower.startsWith("rollout-") && lower.endsWith(".jsonl");
    },
  });
  result.skipped.unreadable += walked.unreadable;
  const candidates = selectCandidates(walked.files, context.sinceMs, (file) => ({
    ...file,
    chatKey: digest(`codex:chat:${file.relativePath}`),
  }));

  const counts = result.toolCalls;
  const seen = createBoundedSet(context.limits.dedupeIds);
  const callMeta = createBoundedMap(context.limits.dedupeIds);
  const countCall = (bucket, callId) => {
    if (!callId) {
      counts[bucket] += 1;
      return;
    }
    const key = digest(`codex:call:${callId}`);
    if (!seen.add(key)) return;
    const meta = callMeta.get(key);
    const finalBucket = meta?.endedBucket ?? bucket;
    counts[finalBucket] += 1;
    callMeta.set(key, { endedBucket: meta?.endedBucket ?? null, countedBucket: finalBucket });
  };
  const recordMcpEnd = (callId, bucket) => {
    const key = digest(`codex:call:${callId}`);
    const meta = callMeta.get(key);
    if (!meta) {
      callMeta.set(key, { endedBucket: bucket, countedBucket: null });
      return;
    }
    if (meta.countedBucket && meta.countedBucket !== bucket) {
      counts[meta.countedBucket] -= 1;
      counts[bucket] += 1;
      meta.countedBucket = bucket;
    }
    meta.endedBucket = bucket;
    callMeta.set(key, meta);
  };

  readEntries(context, result, candidates, {
    marker: "_call",
    timeField: "timestamp",
    onEntry: ({ type, payload }) => {
      if (!isPlainObject(payload)) return;
      if (type === "response_item") {
        let bucket;
        if (payload.type === "function_call" || payload.type === "custom_tool_call") {
          bucket = classifyCodexFunctionCall(payload);
        } else if (payload.type === "local_shell_call" || payload.type === "web_search_call") {
          bucket = "other";
        } else {
          return;
        }
        countCall(bucket, scalarId(payload.call_id ?? payload.callId));
        return;
      }
      if (type !== "event_msg" || payload.type !== "mcp_tool_call_end") return;
      const invocation = payload.invocation;
      if (!isPlainObject(invocation)) return;
      const callId = scalarId(payload.call_id ?? payload.callId ?? invocation.call_id ?? invocation.callId);
      if (callId) recordMcpEnd(callId, classifyCodexMcp(invocation));
    },
  });
  return finalizeResult(result);
}

function scanAntigravity(context) {
  const result = createHarnessResult("antigravity", "Antigravity");
  const geminiDir = join(context.home, ".gemini");
  if (openLogs([geminiDir], result) !== "directory") return finalizeResult(result);
  const rootDefs = [
    { rootDir: join(geminiDir, "antigravity-cli"), label: "cli" },
    { rootDir: join(geminiDir, "antigravity"), label: "app" },
  ];
  let foundRoot = false;
  const rawCandidates = [];
  for (const { rootDir, label } of rootDefs) {
    if (openFolders([rootDir], result) !== "directory") continue;
    foundRoot = true;
    const brainDir = join(rootDir, "brain");
    if (openFolders([brainDir], result) !== "directory") continue;
    let brainEntries;
    try {
      brainEntries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      result.skipped.unreadable += 1;
      continue;
    }
    for (const entry of brainEntries) {
      const chatId = entry.name;
      if (!chatId || chatId === "." || chatId === "..") continue;
      if (entry.isSymbolicLink()) continue;
      const idDir = join(brainDir, chatId);
      const generatedDir = join(idDir, ".system_generated");
      const logsDir = join(generatedDir, "logs");
      const folders = entry.isDirectory() ? [generatedDir, logsDir] : [idDir, generatedDir, logsDir];
      if (openFolders(folders, result) !== "directory") continue;
      const transcript = join(logsDir, "transcript.jsonl");
      let stat;
      try {
        stat = lstatSync(transcript);
      } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") result.skipped.unreadable += 1;
        continue;
      }
      if (isLinkedPath(transcript, stat) || !stat.isFile()) continue;
      rawCandidates.push({
        path: transcript,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        relativePath: `${label}/${chatId}`,
        chatId,
      });
    }
  }
  if (!foundRoot) {
    result.status = "missing";
    return result;
  }

  const candidates = selectCandidates(rawCandidates, context.sinceMs, (file) => ({
    ...file,
    chatKey: digest(`antigravity:chat:${file.chatId}`),
  }));

  const seen = createBoundedSet(context.limits.dedupeIds);
  readEntries(context, result, candidates, {
    marker: "tool_calls",
    timeField: "created_at",
    onEntry: (entry, candidate, lineNumber) => {
      if (!Array.isArray(entry.tool_calls)) return;
      const stepKey = scalarId(entry.step_index) || `line:${lineNumber}`;
      for (const [position, call] of entry.tool_calls.entries()) {
        if (!isPlainObject(call)) continue;
        const bucket = classifyAntigravityCall(call.name, call.args);
        if (!seen.add(digest(`antigravity:step:${candidate.chatId}:${stepKey}:${position}`))) continue;
        result.toolCalls[bucket] += 1;
      }
    },
  });
  return finalizeResult(result);
}

function scanDeepSeek(context) {
  const result = createHarnessResult("deepseek", "DeepSeek Harness");
  const base = envDirectory(context.env, "DSH_HOME", join(context.home, ".dsh"));
  const sessionsDir = join(base, "sessions");
  if (openLogs([base, sessionsDir], result) !== "directory") return finalizeResult(result);

  const walked = walkRegularFiles(sessionsDir, {
    match: (name) => name === "session.v4.jsonl.zstd",
  });
  result.skipped.unreadable += walked.unreadable;
  const candidates = selectCandidates(walked.files, context.sinceMs, (file) => {
    const slash = file.relativePath.lastIndexOf("/");
    const sessionPath = slash === -1 ? file.relativePath : file.relativePath.slice(0, slash);
    const sessionHash = digest(`deepseek:session:${sessionPath}`);
    return { ...file, chatKey: sessionHash, sessionHash };
  });

  const seen = createBoundedSet(context.limits.dedupeIds);
  readEntries(context, result, candidates, {
    scanFile: scanZstdFile,
    marker: "tool/call",
    timeField: "time",
    onEntry: (entry, candidate) => {
      if (entry.type !== "tool/call") return;
      const data = isPlainObject(entry.data) ? entry.data : {};
      const callId = scalarId(data.callId ?? data.call_id ?? entry.callId);
      if (callId && !seen.add(digest(`deepseek:call:${candidate.sessionHash}:${callId}`))) return;
      result.toolCalls[classifyToolName(data.name)] += 1;
    },
  });
  return finalizeResult(result);
}
