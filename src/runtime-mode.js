// Saved runtime variant: auto (native when available), js (browser window and JS search),
// or rust (request native window and search, falling back to JS/browser when unavailable).
// Precedence for components:
//   AGENT_HUB_NATIVE=0 (always JS/browser) > explicit AGENT_HUB_NATIVE_SEARCH/UI path >
//   saved mode > harnessHub.renderer config (window only) > auto.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const RUNTIME_MODES = Object.freeze(["auto", "js", "rust"]);
export const DEFAULT_RUNTIME_MODE = "auto";

export function isRuntimeMode(value) {
  return typeof value === "string" && RUNTIME_MODES.includes(value);
}

export function normalizeRuntimeMode(value) {
  return isRuntimeMode(value) ? value : DEFAULT_RUNTIME_MODE;
}

function defaultStateDir() {
  const configured = process.env.AGENT_HUB_STATE_DIR;
  if (typeof configured === "string" && configured.trim()) return resolve(configured.trim());
  return HUB_ROOT;
}

function resolveStateDir(stateDir) {
  if (typeof stateDir === "string" && stateDir.trim()) return resolve(stateDir.trim());
  return defaultStateDir();
}

/** Where the saved variant lives inside the hub state directory. */
export function runtimeModePath(stateDir = defaultStateDir()) {
  return join(resolveStateDir(stateDir), "local", "runtime-mode.json");
}

/** The saved variant. Never throws; a missing or invalid file means auto. */
export function readRuntimeMode(stateDir = defaultStateDir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(runtimeModePath(stateDir), "utf8"));
    if (isRuntimeMode(parsed)) return parsed;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalizeRuntimeMode(parsed.mode);
    }
  } catch {
    // Missing, unreadable or malformed preferences mean auto.
  }
  return DEFAULT_RUNTIME_MODE;
}

/** The mode for one component: explicit option, then saved preference; env/root pick the state folder. */
export function effectiveRuntimeMode({ mode, env = process.env, hubRoot = HUB_ROOT, stateDir } = {}) {
  if (isRuntimeMode(mode)) return mode;
  const configured =
    typeof stateDir === "string" && stateDir.trim()
      ? stateDir
      : typeof env?.AGENT_HUB_STATE_DIR === "string" && env.AGENT_HUB_STATE_DIR.trim()
        ? env.AGENT_HUB_STATE_DIR
        : hubRoot;
  return readRuntimeMode(configured);
}

function atomicWrite(file, data) {
  const directory = dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (error) {
        if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
      }
    }
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // The temporary file was already moved or is gone.
    }
  }
}

/**
 * Save an explicit variant. Accepts (stateDir, mode), or just (mode) for the default
 * state directory. Invalid values throw and never overwrite the saved value.
 */
export function writeRuntimeMode(stateDir, mode) {
  if (mode === undefined) {
    mode = stateDir;
    stateDir = undefined;
  }
  if (!isRuntimeMode(mode)) throw new Error("Use auto, js or rust for the runtime mode.");
  atomicWrite(runtimeModePath(stateDir), JSON.stringify({ mode }) + "\n");
  return mode;
}
