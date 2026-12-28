// Finding or starting the Harness Hub window process, sending reports and raising the window.
// None of the exported functions ever throws into its caller.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, posix, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive as defaultIsAlive, withMutex } from "../locks.js";
import {
  WINDOW_TIMING, WINDOW_VERSION, closedFor, newerWindowRuns, normalizeSession, readWindowRecord, windowPaths, writeWindowRecord,
} from "./protocol.js";
import { isTestRun } from "../updater/platform.js";
import { readSettings } from "./settings.js";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const DEFAULT_OPTIONS = {
  fetchTimeoutMs: 1500,
  reportTimeoutMs: 500,
  showTimeoutMs: 1000,
  pollMs: WINDOW_TIMING.pollMs,
  pollTimeoutMs: WINDOW_TIMING.waitMs,
  startingStaleMs: WINDOW_TIMING.startingStaleMs,
  noneCooldownMs: WINDOW_TIMING.noneCooldownMs,
  openTimeoutMs: 40_000, // below LAUNCH_TIMEOUT of the native program, which opens the manager instead
  script: resolve(HUB_ROOT, "bin", "harness-hub.js"),
  isAlive: defaultIsAlive,
  spawnImpl: spawn,
  fetchImpl: (...args) => globalThis.fetch(...args),
};

function currentDepth(env = process.env) {
  const value = Number.parseInt(env?.AGENT_HUB_DEPTH || "0", 10);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

const KEEP_ENV = new Set([
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR",
  "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
  "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "LANG",
  "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS", "NODE_TEST_CONTEXT",
  "DSH_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "AGENT_HUB_CONFIG",
  "AGENT_HUB_STATE_DIR", "AGENT_HUB_NATIVE", "AGENT_HUB_NATIVE_UI",
  "HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
]);

function windowEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper === "PATH" || KEEP_ENV.has(upper) || key.startsWith("AGENT_HUB_WINDOW")) out[key] = value;
  }
  return out;
}

function isNodeExecutable(path) {
  return typeof path === "string" && /^node(?:\.exe)?$/i.test(basename(path));
}

function searchNode(env = process.env, platform = process.platform) {
  const paths = platform === "win32" ? win32 : posix;
  const separator = platform === "win32" ? ";" : ":";
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  const value = key === undefined ? "" : String(env[key] || "");
  const names = platform === "win32" ? ["node.exe"] : ["node"];
  for (const entry of value.split(separator)) {
    const folder = entry.trim().replace(/^"|"$/g, "");
    if (!folder) continue;
    for (const name of names) {
      const candidate = paths.resolve(folder, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== "win32") accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  return undefined;
}

let nodeSearched = false;
let cachedNode;

/** A full path to Node: process.execPath when it is Node, else one PATH search, remembered. */
function nodeExecutable(env = process.env) {
  if (isNodeExecutable(process.execPath)) return process.execPath;
  if (!nodeSearched) {
    nodeSearched = true;
    cachedNode = searchNode(env);
  }
  return cachedNode;
}

function resolveStateDir(stateDir, options) {
  return resolve(stateDir || options.stateDir || process.env.AGENT_HUB_STATE_DIR || HUB_ROOT);
}

function mergeOptions(options) {
  const raw = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  return { raw, opts: { ...DEFAULT_OPTIONS, ...raw } };
}

function explicitSpawn(raw) {
  return Boolean(raw.script || raw.spawnImpl);
}

function hubEnabled(options) {
  try {
    // Hook processes load this file; read only the setting instead of pulling in config.js and YAML.
    const config = options.config !== undefined
      ? options.config
      : JSON.parse(readFileSync(process.env.AGENT_HUB_CONFIG || resolve(HUB_ROOT, "agents.config.json"), "utf8").replace(/^\uFEFF/, ""));
    const setting = config?.harnessHub;
    if (!setting || typeof setting !== "object" || Array.isArray(setting)) return false;
    if (Object.keys(setting).some((key) => key !== "enabled" && key !== "renderer")) return false;
    if (Object.hasOwn(setting, "renderer") && !["auto", "native", "browser"].includes(setting.renderer)) return false;
    return setting.enabled === true;
  } catch {
    return false;
  }
}

function usableReady(record, lastFailedId, isAlive) {
  return Boolean(record && record.state === "ready"
    && record.id !== lastFailedId
    && Number.isInteger(record.port) && record.port > 0
    && typeof record.token === "string" && record.token
    && isAlive(record.pid));
}

function startingLive(record, lastFailedId, options, now = Date.now()) {
  if (!record || record.state !== "starting" || record.id === lastFailedId) return false;
  if (now - Number(record.at ?? 0) > options.startingStaleMs) return false;
  const pid = record.pid;
  if (Number.isInteger(pid) && pid > 0 && !options.isAlive(pid)) return false;
  return true;
}

function noneBlocked(record, options, now = Date.now()) {
  return record?.state === "none" && now - Number(record.at ?? 0) < options.noneCooldownMs;
}

/**
 * `writeStarting` claims the window for the new process at once. Leave it out while another window
 * may be alive but slow: the new process then checks that itself, with more patience than a hook has,
 * and hands its report over.
 */
function spawnWindowProcess(stateDir, { report = false, force = false }, options, allowSpawn, writeStarting) {
  // In tests only an explicit script or spawn function may start a process.
  if (isTestRun() && !allowSpawn) return undefined;
  if (newerWindowRuns(stateDir, options.isAlive)) return undefined;
  const node = options.nodeCommand || nodeExecutable();
  if (!node) return undefined;
  const id = randomUUID();
  const args = [options.script, "--state", stateDir, "--id", id];
  if (report) args.push("--report");
  if (force) args.push("--force");
  let child;
  try {
    child = options.spawnImpl(node, args, {
      cwd: tmpdir(),
      detached: true,
      stdio: report ? ["pipe", "ignore", "ignore"] : "ignore",
      windowsHide: true,
      env: windowEnv(),
    });
    child?.on?.("error", () => { /* the window process may fail to start */ });
  } catch {
    return undefined;
  }
  if (!child) return undefined;
  const pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
  const started = {
    v: WINDOW_VERSION, id, state: "starting", pid, port: null, token: null, at: Date.now(),
  };
  if (writeStarting) {
    try {
      writeWindowRecord(stateDir, started);
    } catch {
      try { child.kill?.(); } catch { /* already gone */ }
      child?.unref?.();
      return undefined;
    }
  }
  if (!report) child?.unref?.();
  return { id, child, record: started };
}

/** Resolves once the report has left this process: a hook ends right afterwards and would cut it off. */
async function writeReportToChild(child, session, waitMs) {
  try {
    const stdin = child?.stdin;
    if (stdin) {
      await new Promise((done) => {
        const timer = setTimeout(done, waitMs);
        const finish = () => { clearTimeout(timer); done(); };
        stdin.on?.("error", finish); // the window process may have exited
        stdin.end(JSON.stringify(session), finish);
      });
    }
  } catch {
    // The report is best effort; the hook output must not change.
  }
  try { child?.unref?.(); } catch { /* nothing to release */ }
}

async function postJson(options, record, path, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const headers = { Authorization: `Bearer ${record.token}` };
    const init = { method: "POST", headers, signal: controller.signal };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await options.fetchImpl(`http://127.0.0.1:${record.port}${path}`, init);
    const answer = await response?.json?.().catch(() => undefined); // read within the timeout
    return { ok: response?.ok === true, status: Number(response?.status ?? 0), answer };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function postSession(options, record, session) {
  return postJson(options, record, "/session", { v: WINDOW_VERSION, session }, options.reportTimeoutMs);
}

async function postShow(options, record) {
  return postJson(options, record, "/show", undefined, options.showTimeoutMs);
}

/** Send one chat report. Starts a window for a prompt event when none is ready. */
export async function sendReport(stateDir, report, options) {
  try {
    const { raw, opts } = mergeOptions(options);
    const session = normalizeSession(report);
    if (!session) return false;
    if (process.env.AGENT_HUB_WINDOW === "0") return false;
    if (currentDepth() > 0) return false;
    if (!hubEnabled(opts)) return false;
    const dir = resolveStateDir(stateDir, opts);
    const settings = readSettings(dir);
    const allowSpawn = explicitSpawn(raw);

    let failedId;
    const first = readWindowRecord(dir);
    if (usableReady(first, undefined, opts.isAlive)) {
      failedId = first.id;
      const response = await postSession(opts, first, session);
      if (response.ok) return true;
      if (session.event !== "prompt") return false;
      // Only a closing window (410) or no answer falls back to starting one.
      if (response.status !== 0 && response.status !== 410) return false;
    } else if (session.event !== "prompt") {
      return false;
    }
    if (session.event !== "prompt") return false;
    if (settings.open !== "prompt") return false;

    let plan;
    await withMutex(windowPaths(dir).lock, () => {
      const current = readWindowRecord(dir);
      const now = Date.now();
      if (current?.id !== failedId && usableReady(current, undefined, opts.isAlive)) {
        plan = { sendTo: current };
        return;
      }
      if (!usableReady(current, undefined, opts.isAlive) && noneBlocked(current, opts, now)) {
        plan = { blocked: true };
        return;
      }
      if (newerWindowRuns(dir, opts.isAlive)) {
        plan = { blocked: true };
        return;
      }
      const who = { harness: session.harness, id: session.id };
      if (session.pid !== undefined) who.pid = session.pid;
      if (closedFor(current, who, { kind: "prompt", reopen: settings.reopen, now })) {
        plan = { blocked: true };
        return;
      }
      const free = !startingLive(current, undefined, opts, now) && !usableReady(current, undefined, opts.isAlive);
      const spawned = spawnWindowProcess(dir, { report: true }, opts, allowSpawn, free);
      plan = spawned ? { child: spawned } : { failed: true };
    });
    if (plan?.sendTo) {
      const response = await postSession(opts, plan.sendTo, session);
      return response.ok;
    }
    if (plan?.child) {
      await writeReportToChild(plan.child.child, session, opts.reportTimeoutMs);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function decideWindow(options, stateDir, allowSpawn, settings, who, lastFailedId) {
  return withMutex(windowPaths(stateDir).lock, () => {
    const record = readWindowRecord(stateDir);
    const now = Date.now();
    if (usableReady(record, lastFailedId, options.isAlive)) return { ready: true, record };
    if (noneBlocked(record, options, now) || newerWindowRuns(stateDir, options.isAlive)) return { blocked: true };
    if (closedFor(record, who, { kind: "call", reopen: settings.reopen, now })) return { closed: true };
    if (startingLive(record, lastFailedId, options, now)) return { starting: true, record, spawned: false };
    if (settings.open !== "prompt" && settings.open !== "helpers") return { blocked: true };
    const spawned = spawnWindowProcess(stateDir, {}, options, allowSpawn, true);
    if (!spawned) return { failed: true };
    return { starting: true, record: spawned.record, spawned: true, id: spawned.id, child: spawned.child };
  });
}

async function pollWindow(options, stateDir, decision, lastFailedId, who, settings) {
  const deadline = Date.now() + options.pollTimeoutMs;
  let exited = !decision.spawned;
  if (decision.spawned && decision.child) {
    const child = decision.child;
    if (!child.pid) exited = true;
    if (typeof child.once === "function") {
      child.once("exit", () => { exited = true; });
      child.once("error", () => { exited = true; });
    }
  }
  const watchedId = decision.id ?? decision.record?.id;
  let missing = 0;
  while (Date.now() < deadline) {
    const record = readWindowRecord(stateDir);
    const now = Date.now();
    // The window we wait for may already have closed again. Read twice, in case it is being replaced.
    missing = record ? 0 : missing + 1;
    if (missing > 1 && !decision.spawned) return { dead: true };
    if (record) {
      if (record.id === watchedId) {
        if (usableReady(record, lastFailedId, options.isAlive)) return { ready: true, record };
        if (noneBlocked(record, options, now)) return { blocked: true };
        if (closedFor(record, who, { kind: "call", reopen: settings.reopen, now })) return { closed: true };
        if (record.state === "starting" && Number.isInteger(record.pid) && record.pid > 0 && !options.isAlive(record.pid)) {
          return decision.spawned ? { failed: true } : { dead: true };
        }
      } else if (usableReady(record, lastFailedId, options.isAlive)) {
        return { ready: true, record };
      } else if (noneBlocked(record, options, now)) {
        return { blocked: true };
      } else if (closedFor(record, who, { kind: "call", reopen: settings.reopen, now })) {
        return { closed: true };
      }
    }
    if (decision.spawned && exited) return { failed: true };
    await delay(options.pollMs, undefined, { ref: false }); // never keeps a finished hub process alive
  }
  return { failed: true };
}

/** Find or start the window for a hub call. Resolves a ready record, { blocked }, { closed } or undefined. */
export async function ensureWindow(input) {
  try {
    const { stateDir, hub, origin, depth, options } = input && typeof input === "object" ? input : {};
    const { raw, opts } = mergeOptions(options);
    if (process.env.AGENT_HUB_WINDOW === "0") return { blocked: true };
    const dir = resolveStateDir(stateDir, opts);
    const allowSpawn = explicitSpawn(raw);
    const level = Number.isInteger(depth) ? depth : currentDepth();
    const settings = readSettings(dir);
    const who = { ...(origin && typeof origin === "object" ? origin : {}), ...(hub ? { hub } : {}) };
    let lastFailedId = typeof raw.lastFailedId === "string" ? raw.lastFailedId : undefined;

    if (level > 0) {
      // A helper's own hub never starts a window, but it may arrive while one is opening.
      const existing = readWindowRecord(dir);
      if (usableReady(existing, lastFailedId, opts.isAlive)) return existing;
      if (closedFor(existing, who, { kind: "call", reopen: settings.reopen })) return { closed: true };
      if (!startingLive(existing, lastFailedId, opts)) return undefined;
      const polled = await pollWindow(opts, dir, { spawned: false, record: existing }, lastFailedId, who, settings);
      return polled.ready ? polled.record : undefined;
    }

    let failedStarts = 0;
    for (;;) {
      const decision = await decideWindow(opts, dir, allowSpawn, settings, who, lastFailedId);
      if (decision.ready) return decision.record;
      if (decision.blocked) return { blocked: true };
      if (decision.closed) return { closed: true };
      if (decision.failed) {
        failedStarts += 1;
        if (failedStarts >= 2) return undefined;
        continue;
      }
      const polled = await pollWindow(opts, dir, decision, lastFailedId, who, settings);
      if (polled.ready) return polled.record;
      if (polled.blocked) return { blocked: true };
      if (polled.closed) return { closed: true };
      if (!decision.spawned) {
        if (polled.dead) continue;
        return undefined;
      }
      if (decision.id) lastFailedId = decision.id;
      failedStarts += 1;
      if (failedStarts >= 2) return undefined;
    }
  } catch {
    return undefined;
  }
}

/** A window of version 0.8.0 does not say whether its page is there. */
const showsPage = ({ ok, answer }) => ok && answer?.open !== false;

/** Raise the window as soon as its page is there. False when it closes or finds no way to show itself. */
async function raiseWhenOpen(dir, opts) {
  const deadline = performance.now() + opts.openTimeoutMs;
  let missing = 0;
  while (performance.now() < deadline) {
    const record = readWindowRecord(dir);
    if (usableReady(record, undefined, opts.isAlive)) {
      missing = 0;
      if (showsPage(await postShow(opts, record))) return true;
    } else if (startingLive(record, undefined, opts)) {
      missing = 0;
    } else {
      missing += 1; // read twice, in case the window is being replaced
      if (missing > 1) return false;
    }
    await delay(opts.pollMs);
  }
  return false;
}

/**
 * Open the window with --force, or raise it with POST /show, whatever settings and records say. True once it shows its
 * page: a process that was started may still find no way to draw a window.
 */
export async function showWindow(stateDir, options) {
  try {
    const { raw, opts } = mergeOptions(options);
    const dir = resolveStateDir(stateDir, opts);
    const allowSpawn = explicitSpawn(raw);
    let failedId;
    const first = readWindowRecord(dir);
    if (usableReady(first, undefined, opts.isAlive)) {
      const raised = await postShow(opts, first);
      if (raised.ok) return showsPage(raised) || await raiseWhenOpen(dir, opts);
      failedId = first.id;
    }
    let plan;
    await withMutex(windowPaths(dir).lock, () => {
      const current = readWindowRecord(dir);
      if (current?.id !== failedId && usableReady(current, undefined, opts.isAlive)) {
        plan = { sendTo: current };
        return;
      }
      if (startingLive(current, undefined, opts)) {
        plan = { starting: true };
        return;
      }
      const free = !usableReady(current, undefined, opts.isAlive);
      const spawned = spawnWindowProcess(dir, { force: true }, opts, allowSpawn, free);
      plan = spawned ? { child: spawned } : { failed: true };
    });
    if (plan?.sendTo) {
      const raised = await postShow(opts, plan.sendTo);
      if (raised.ok) return showsPage(raised) || await raiseWhenOpen(dir, opts);
      let child;
      await withMutex(windowPaths(dir).lock, () => {
        const free = !usableReady(readWindowRecord(dir), undefined, opts.isAlive);
        child = spawnWindowProcess(dir, { force: true }, opts, allowSpawn, free);
      });
      return Boolean(child) && await raiseWhenOpen(dir, opts);
    }
    return Boolean(plan?.starting || plan?.child) && await raiseWhenOpen(dir, opts);
  } catch {
    return false;
  }
}
