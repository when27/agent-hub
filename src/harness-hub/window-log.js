// What the native window says while it runs. Without this, a window that flickers or fails on one computer can't be explained.
import { closeSync, lstatSync, mkdirSync, openSync, readSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { windowPaths } from "./protocol.js";

const READ_LIMIT = 64 * 1024;
const LINE_LIMIT = 300;
const DRAWN = "graphics: ";
const FAILED = "graphics failed with ";

/** Opens an empty log for the window that starts now. Returns undefined when that is impossible: the window works without. */
export function openWindowLog(stateDir) {
  try {
    const file = windowPaths(stateDir).log;
    mkdirSync(dirname(file), { recursive: true });
    rmSync(file, { force: true });
    return openSync(file, "wx", 0o600); // a new file, never one that a link leads to
  } catch {
    return undefined;
  }
}

export function closeWindowLog(fd) {
  try { if (fd !== undefined) closeSync(fd); } catch { /* already closed */ }
}

function readStart(file) {
  let fd;
  try {
    if (!lstatSync(file).isFile()) return "";
    fd = openSync(file, "r");
    const bytes = Buffer.alloc(READ_LIMIT);
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, READ_LIMIT, 0));
  } catch {
    return "";
  } finally {
    closeWindowLog(fd);
  }
}

/**
 * What the last native window said about its graphics: `drawnBy` is the card, interface and driver, `failures` are the
 * attempts before it. Undefined when no window has said anything. The names come from drivers, so they are cleaned.
 */
export function readWindowGraphics(stateDir) {
  const lines = readStart(windowPaths(stateDir).log).split(/\r?\n/).map((line) => line.replace(/\p{C}+/gu, " ").trim().slice(0, LINE_LIMIT));
  const drawnBy = lines.findLast((line) => line.startsWith(DRAWN))?.slice(DRAWN.length);
  const failures = lines.filter((line) => line.startsWith(FAILED)).map((line) => line.slice(FAILED.length));
  return drawnBy || failures.length ? { drawnBy, failures } : undefined;
}
