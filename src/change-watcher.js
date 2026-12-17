import fs from "node:fs";
import path from "node:path";
import { isBlockedDirName, isBlockedSegment } from "./gemini-files.js";

const DEFAULT_BACKSTOP_MS = 30000;

function normalizeEventPath(root, filename) {
  if (Buffer.isBuffer(filename)) filename = filename.toString("utf8");
  let text = String(filename).replace(/\\/g, "/");
  while (text.startsWith("./")) text = text.slice(2);
  if (path.isAbsolute(text) || /^[A-Za-z]:\//.test(text)) {
    const relative = path.relative(root, text).replace(/\\/g, "/");
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return "";
    text = relative;
  }
  return text.replace(/^\/+/, "");
}

// Windows recursive fs.watch reports a directory's access-time update from our own scan as a
// "change" event. Ignore those directory-only access updates, not real content or metadata edits.
function isDirectoryAccessOnly(root, relative) {
  try {
    const stat = fs.lstatSync(path.join(root, ...relative.split("/")), { bigint: true });
    return stat.isDirectory() && stat.atimeNs > stat.ctimeNs && stat.atimeNs > stat.mtimeNs;
  } catch {
    return false;
  }
}

/**
 * Watch a Windows project folder for changes, ignoring events the scanner would never visit.
 * Returns a disabled watcher on other platforms or on any watcher error.
 */
export function start(root, {
  ignore,
  watch,
  now = Date.now,
  platform = process.platform,
  immediate = setImmediate,
  backstopMs = DEFAULT_BACKSTOP_MS,
} = {}) {
  if (platform !== "win32") {
    return {
      enabled: false,
      markScanStart() {},
      markDirty() {},
      async isClean() { return false; },
      close() {},
    };
  }
  let handle = null;
  let closed = false;
  let disabled = false;
  let dirty = false;
  let scanStartedAt = null;

  let watchRoot = root;
  if (!watch) {
    try {
      watchRoot = fs.realpathSync.native(root);
    } catch {
      watchRoot = root;
    }
  }
  const closeHandle = () => {
    const current = handle;
    handle = null;
    if (!current) return;
    try {
      current.close();
    } catch {
      // ignore close failures
    }
  };
  const disable = () => {
    if (disabled) return;
    disabled = true;
    closeHandle();
  };
  const onChange = (eventType, filename) => {
    if (closed || disabled) return;
    try {
      if (filename === null || filename === undefined) {
        dirty = true;
        return;
      }
      const relative = normalizeEventPath(watchRoot, filename);
      if (!relative) {
        dirty = true;
        return;
      }
      if (relative === "." || relative.endsWith("/.")) {
        dirty = true;
        return;
      }
      const segments = relative.split("/").filter(Boolean);
      if (!segments.length) {
        dirty = true;
        return;
      }
      for (let i = 0; i < segments.length - 1; i++) {
        if (isBlockedSegment(segments[i]) || isBlockedDirName(segments[i])) return;
      }
      const last = segments[segments.length - 1];
      if (last.toLowerCase() !== ".gitignore" &&
          (isBlockedSegment(last) || isBlockedDirName(last))) return;
      if (ignore && ignore(segments.join("/"))) return;
      if (eventType === "change" && isDirectoryAccessOnly(watchRoot, relative)) return;
      dirty = true;
    } catch {
      disable();
    }
  };

  try {
    handle = (watch ?? fs.watch)(watchRoot, { recursive: true, persistent: false }, onChange);
    if (handle && typeof handle.on === "function") handle.on("error", disable);
  } catch {
    disable();
  }

  return {
    get enabled() {
      return !disabled && !closed;
    },
    markScanStart() {
      if (closed || disabled) return;
      dirty = false;
      scanStartedAt = now();
    },
    markDirty() {
      if (closed || disabled) return;
      dirty = true;
    },
    async isClean() {
      if (closed || disabled) return false;
      await new Promise(resolve => immediate(resolve));
      await new Promise(resolve => immediate(resolve));
      if (closed || disabled || dirty) return false;
      if (scanStartedAt === null) return false;
      const elapsed = now() - scanStartedAt;
      return elapsed >= 0 && elapsed < backstopMs;
    },
    close() {
      if (closed) return;
      closed = true;
      closeHandle();
    },
  };
}
