// Relative glob patterns and a debounced folder watcher for file triggers.
import fs from "node:fs";
import path from "node:path";
import { isBlockedDirName, isBlockedSegment, isWithinRoot } from "../gemini-files.js";

const MAX_PATTERN_CHARS = 512;
const MAX_PATH_CHARS = 4096;
const DEFAULT_SETTLE_MS = 5000;
const MAX_PENDING_REPORTED = 50;
const MAX_PENDING = 10000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60000;

const forwardSlashes = (value) => value.replaceAll("\\", "/");

/** A relative path or pattern with forward slashes and no dot segments, or undefined when it is not one. */
function normalizeRelative(value, maxChars) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) return undefined;
  let text = forwardSlashes(value);
  if (/[\u0000-\u001f\u007f]/.test(text) || text.startsWith("/") || /^[A-Za-z]:\//.test(text)) return undefined;
  while (text.startsWith("./")) text = text.slice(2);
  return text.split("/").some((segment) => ["", ".", ".."].includes(segment)) ? undefined : text;
}

/** A problem with a configured file pattern, or undefined when it is a usable relative glob. */
export function patternError(pattern) {
  if (typeof pattern !== "string") return "must be text.";
  if (!pattern) return "must not be empty.";
  if (pattern.length > MAX_PATTERN_CHARS) return `must be at most ${MAX_PATTERN_CHARS} characters.`;
  if (!normalizeRelative(pattern, MAX_PATTERN_CHARS)) return "must be a relative path with *, ** and ? wildcards and no dot segments.";
  return undefined;
}

function tokenizePattern(pattern) {
  const tokens = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        while (pattern[index + 1] === "*") index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          tokens.push({ type: "gdir" });
        } else {
          tokens.push({ type: "gstar" });
        }
      } else {
        tokens.push({ type: "star" });
      }
    } else if (char === "?") {
      tokens.push({ type: "any" });
    } else {
      tokens.push({ type: "lit", char });
    }
  }
  return tokens;
}

function boolSet(size) {
  return new Uint8Array(size);
}

function advanceToken(token, positions, pathText, out) {
  const length = pathText.length;
  if (token.type === "lit") {
    for (let position = 0; position <= length; position += 1) {
      if (!positions[position]) continue;
      if (position < length && pathText[position] === token.char) out[position + 1] = 1;
    }
    return;
  }
  if (token.type === "any") {
    for (let position = 0; position <= length; position += 1) {
      if (!positions[position]) continue;
      if (position < length && pathText[position] !== "/") out[position + 1] = 1;
    }
    return;
  }
  if (token.type === "star") {
    let active = false;
    for (let position = 0; position <= length; position += 1) {
      if (positions[position]) active = true;
      if (active) out[position] = 1;
      if (position < length && pathText[position] === "/") active = false;
    }
    return;
  }
  if (token.type === "gstar") {
    let active = false;
    for (let position = 0; position <= length; position += 1) {
      if (positions[position]) active = true;
      if (active) out[position] = 1;
    }
    return;
  }
  // gdir matches zero or more complete directory segments: (?:[^/]+/)*
  const reachable = boolSet(length + 1);
  for (let position = 0; position <= length; position += 1) if (positions[position]) reachable[position] = 1;
  let consuming = false;
  for (let position = 0; position < length; position += 1) {
    const char = pathText[position];
    if (char === "/") {
      if (consuming) reachable[position + 1] = 1;
      consuming = false;
    } else {
      if (reachable[position]) consuming = true;
    }
  }
  for (let position = 0; position <= length; position += 1) if (reachable[position]) out[position] = 1;
}

/**
 * Match one normalized pattern against a relative path using a linear-time NFA simulation.
 * * and ? stay inside one segment, ** crosses segments, and a trailing double-star slash may match zero directories.
 */
export function matchesPattern(pattern, relativePath) {
  const normalizedPattern = normalizeRelative(pattern, MAX_PATTERN_CHARS);
  const normalizedPath = normalizeRelative(relativePath, MAX_PATH_CHARS);
  if (!normalizedPattern || !normalizedPath) return false;
  const tokens = tokenizePattern(normalizedPattern);
  let current = new Uint8Array(normalizedPath.length + 1);
  current[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(normalizedPath.length + 1);
    advanceToken(token, current, normalizedPath, next);
    current = next;
    let any = false;
    for (const value of current) if (value) { any = true; break; }
    if (!any) return false;
  }
  return current[normalizedPath.length] === 1;
}

export function clearTimerHandle(handle) {
  if (!handle) return;
  try {
    if (typeof handle === "function") handle();
    else if (typeof handle.cancel === "function") handle.cancel();
    else if (typeof handle.clear === "function") handle.clear();
    else if (typeof handle.close === "function") handle.close();
    else clearTimeout(handle);
  } catch {
    // A fake or already-closed timer must not break watcher cleanup.
  }
}

export function unrefHandle(handle) {
  try {
    handle?.unref?.();
  } catch {
    // Ignore timer handles without unref.
  }
}

function eventRelativePath(folder, filename) {
  if (filename === undefined || filename === null) return undefined;
  let raw = Buffer.isBuffer(filename) ? filename.toString("utf8") : String(filename);
  raw = forwardSlashes(raw);
  if (!raw || raw === "." || raw === "./") return undefined;
  const root = path.resolve(folder);
  if (path.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw) || raw.startsWith("//")) {
    const full = path.resolve(raw);
    if (!isWithinRoot(root, full)) return undefined;
    const relative = path.relative(root, full);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    raw = forwardSlashes(relative);
  }
  while (raw.startsWith("./")) raw = raw.slice(2);
  if (!raw) return undefined;
  const full = path.resolve(root, ...raw.split("/"));
  if (!isWithinRoot(root, full)) return undefined;
  const relative = forwardSlashes(path.relative(root, full));
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
  const segments = relative.split("/");
  if (segments.some((segment) => isBlockedSegment(segment) || isBlockedDirName(segment))) return undefined;
  return relative;
}

/**
 * Watch a folder and call onChange with sorted changed relative paths after a quiet settle period.
 * The report waits at most ten settle periods, and a failed watcher retries with growing delay.
 */
export function watchFiles({
  folder,
  patterns,
  settleMs = DEFAULT_SETTLE_MS,
  onChange,
  watch,
  setTimer = setTimeout,
  onError,
}) {
  const root = path.resolve(folder);
  const cleanPatterns = Array.isArray(patterns) ? patterns.filter((pattern) => normalizeRelative(pattern, MAX_PATTERN_CHARS)) : [];
  const quietMs = Number.isFinite(settleMs) && settleMs > 0 ? settleMs : DEFAULT_SETTLE_MS;
  const report = (error) => {
    try {
      if (typeof onError === "function") onError(error);
      else console.error(`Trigger file watcher failed: ${error?.message ?? error}`);
    } catch {
      // Reporting must never stop the watcher.
    }
  };
  const schedule = (callback, ms) => {
    const handle = setTimer(callback, ms);
    unrefHandle(handle);
    return handle;
  };

  let closed = false;
  let handle;
  let retryTimer;
  let quietTimer;
  let maxTimer;
  let failures = 0;
  const pending = new Set();

  const clearTimers = () => {
    clearTimerHandle(quietTimer);
    clearTimerHandle(maxTimer);
    quietTimer = undefined;
    maxTimer = undefined;
  };

  const flush = () => {
    if (closed) return;
    clearTimers();
    if (pending.size === 0) return;
    const all = Array.from(pending).sort();
    pending.clear();
    try {
      onChange(all.slice(0, MAX_PENDING_REPORTED), all.length);
    } catch (error) {
      report(error);
    }
  };

  const onEvent = (_type, filename) => {
    if (closed) return;
    failures = 0;
    const relative = eventRelativePath(root, filename);
    if (!relative) return;
    if (!cleanPatterns.some((pattern) => matchesPattern(pattern, relative))) return;
    if (pending.size < MAX_PENDING) pending.add(relative);
    if (!maxTimer) maxTimer = schedule(flush, quietMs * 10);
    clearTimerHandle(quietTimer);
    quietTimer = schedule(flush, quietMs);
  };

  const fail = (error) => {
    if (closed) return;
    const current = handle;
    handle = undefined;
    clearTimerHandle(current);
    report(error instanceof Error ? error : new Error(String(error)));
    failures += 1;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(failures - 1, 10));
    clearTimerHandle(retryTimer);
    retryTimer = schedule(start, delay);
  };

  const start = () => {
    if (closed) return;
    retryTimer = undefined;
    try {
      const current = (watch ?? fs.watch)(root, { recursive: true, persistent: false }, onEvent);
      handle = current;
      if (current && typeof current.on === "function") {
        current.on("error", (error) => {
          if (handle === current) fail(error);
        });
      }
    } catch (error) {
      fail(error);
    }
  };

  start();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearTimerHandle(retryTimer);
      retryTimer = undefined;
      clearTimers();
      pending.clear();
      const current = handle;
      handle = undefined;
      clearTimerHandle(current);
    },
  };
}
