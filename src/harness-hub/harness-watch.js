// Decides which harnesses are open from the process list that watch.ps1 (Windows) or ps
// (macOS, Linux) reports. The classification itself is pure and testable on every system.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isAlive as defaultIsAlive } from "../locks.js";
import { HARNESSES } from "./protocol.js";

const HARNESS_ORDER = Object.keys(HARNESSES);
const NAMES = new Map([
  ["claude", "claude"],
  ["codex", "codex"],
  ["agy", "antigravity"],
  ["antigravity", "antigravity"],
  ["dsh", "deepseek"],
  ["deepseek harness", "deepseek"],
  ["deepseek harnes", "deepseek"], // Linux cuts process names after 15 characters
]);

function normalized(value) {
  return typeof value === "string" ? value.replace(/\\/g, "/").toLowerCase() : "";
}

function baseName(value) {
  const clean = normalized(value).replace(/\/+$/, "");
  const at = clean.lastIndexOf("/");
  return at >= 0 ? clean.slice(at + 1) : clean;
}

function withoutExe(name) {
  return name.endsWith(".exe") ? name.slice(0, -4) : name;
}

function harnessOf(entry) {
  for (const value of [entry?.path, entry?.name]) {
    const base = withoutExe(baseName(value));
    const harness = NAMES.get(base);
    if (harness) return harness;
  }
  return undefined;
}

function windowsPath(value) {
  const raw = typeof value === "string" ? value : "";
  return /^[a-z]:[\\/]/i.test(raw) || raw.includes("\\") || /\.exe$/i.test(baseName(raw));
}

function isDesktopApp(entry) {
  const path = normalized(entry?.path);
  const name = normalized(entry?.name);
  const base = withoutExe(baseName(entry?.path || entry?.name));
  const segments = path.split("/").filter(Boolean);
  if (segments.includes("windowsapps")) return true;
  if (segments.includes("deepseek harness")) return true;
  if (base === "antigravity") return true;
  // Claude Code started by the Claude desktop app belongs to that app.
  if (segments.includes("claude-data") && segments.includes("claude-code")) return true;
  if (name.includes("deepseek harness") && base === "deepseek harness") return true;
  return false;
}

function counts(entry) {
  if (!isDesktopApp(entry)) return true;
  if (typeof entry?.window === "boolean") return entry.window;
  // ps output has no window information; a running desktop app process means it is open.
  return !windowsPath(entry?.path) && !windowsPath(entry?.name);
}

/** Canonical harness names that the process list shows as open. */
export function classifyProcesses(processes) {
  const open = new Set();
  if (!Array.isArray(processes)) return [];
  for (const entry of processes) {
    if (!entry || typeof entry !== "object") continue;
    const harness = harnessOf(entry);
    if (!harness || !counts(entry)) continue;
    open.add(harness);
  }
  return HARNESS_ORDER.filter((harness) => open.has(harness));
}

/** Turn the lines of `ps -axo comm=` (or a pid comma format) into process entries. */
export function parsePsOutput(output) {
  if (typeof output !== "string") return [];
  const out = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const withPid = /^(\d+)\s+(.+)$/.exec(line);
    if (withPid) {
      out.push({ pid: Number(withPid[1]), name: withPid[2], path: withPid[2], window: undefined });
    } else {
      out.push({ pid: undefined, name: line, path: line, window: undefined });
    }
  }
  return out;
}

/**
 * The classification plus the chats whose process lives but is not in the process list
 * (for example a harness started through a tool running as node).
 */
export function openHarnesses({ processes = [], chats = [], isAlive = defaultIsAlive } = {}) {
  const open = new Set(classifyProcesses(processes));
  const listed = new Set();
  if (Array.isArray(processes)) {
    for (const entry of processes) {
      if (!entry || typeof entry !== "object" || !harnessOf(entry)) continue;
      if (Number.isSafeInteger(entry.pid) && entry.pid > 0) listed.add(entry.pid);
    }
  }
  if (Array.isArray(chats)) {
    for (const chat of chats) {
      if (!chat || typeof chat !== "object" || !Object.hasOwn(HARNESSES, chat.harness)) continue;
      const pid = chat.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || listed.has(pid)) continue;
      let alive = false;
      try { alive = Boolean(isAlive(pid)); } catch { alive = false; }
      if (alive) open.add(chat.harness);
    }
  }
  return HARNESS_ORDER.filter((harness) => open.has(harness));
}

function powershellPath(env = process.env) {
  const systemRoot = env.SystemRoot || env.windir || "C:\\Windows";
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function sameOpen(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Runs watch.ps1 or ps and reports the open harness list, or null when it cannot look. */
export function startHarnessWatcher({
  platform = process.platform,
  spawnImpl = spawn,
  scriptPath,
  env = process.env,
  isAlive = defaultIsAlive,
  getChats = () => [],
  onOpen = () => {},
  pollMs = 5000,
  retryMs = 5000,
} = {}) {
  let stopped = false;
  let lastOpen;
  let notified = false;
  let child;
  let unixChild;
  let timer;
  let retryTimer;
  let buffer = "";
  let processes;

  function current() {
    return notified ? lastOpen : null;
  }

  function notify(open) {
    if (stopped) return;
    if (notified && sameOpen(lastOpen, open)) return;
    notified = true;
    lastOpen = open;
    try { onOpen(open); } catch { /* the window process still serves */ }
  }

  function look() {
    try {
      return openHarnesses({ processes: processes ?? [], chats: getChats(), isAlive });
    } catch {
      return null;
    }
  }

  function refresh() {
    if (stopped || !notified || processes === undefined) return;
    notify(look());
  }

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) startWindows();
    }, retryMs);
    retryTimer.unref?.();
  }

  function startWindows() {
    if (stopped) return;
    const powershell = powershellPath(env);
    if (!scriptPath || !existsSync(powershell) || !existsSync(scriptPath)) {
      processes = undefined;
      notify(null);
      return;
    }
    try {
      child = spawnImpl(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env,
      });
    } catch {
      child = undefined;
      processes = undefined;
      notify(null);
      scheduleRetry();
      return;
    }
    if (!child) {
      processes = undefined;
      notify(null);
      scheduleRetry();
      return;
    }
    try { child.unref?.(); } catch { /* test double */ }
    buffer = "";
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stopped) return;
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { parsed = null; }
        if (!Array.isArray(parsed)) {
          processes = undefined;
          notify(null);
          continue;
        }
        processes = parsed;
        notify(look());
      }
    });
    child.stdin?.on("error", () => { /* the script stopped early */ });
    const gone = () => {
      if (stopped || child !== currentChild) return;
      child = undefined;
      processes = undefined;
      notify(null);
      scheduleRetry();
    };
    let currentChild = child;
    child.once?.("error", gone);
    child.once?.("exit", gone);
  }

  function lookUnixOnce() {
    if (stopped) return;
    let done = false;
    let proc;
    try {
      proc = spawnImpl("ps", ["-axo", "comm="], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env });
    } catch {
      processes = undefined;
      notify(null);
      return;
    }
    if (!proc) {
      processes = undefined;
      notify(null);
      return;
    }
    unixChild = proc;
    try { proc.unref?.(); } catch { /* test double */ }
    let text = "";
    proc.stdout?.setEncoding?.("utf8");
    proc.stdout?.on("data", (chunk) => { text += chunk; });
    const finish = (failed) => {
      if (done) return;
      done = true;
      if (unixChild === proc) unixChild = undefined;
      if (stopped) return;
      if (failed) {
        processes = undefined;
        notify(null);
        return;
      }
      try {
        processes = parsePsOutput(text);
        notify(look());
      } catch {
        processes = undefined;
        notify(null);
      }
    };
    proc.once?.("error", () => finish(true));
    proc.once?.("close", (code) => finish(code !== 0)); // "exit" can come before the last output
  }

  function startUnix() {
    lookUnixOnce();
    const tick = () => {
      if (stopped) return;
      lookUnixOnce();
      timer = setTimeout(tick, pollMs);
      timer.unref?.();
    };
    timer = setTimeout(tick, pollMs);
    timer.unref?.();
  }

  function start() {
    if (stopped) return;
    if (platform === "win32") startWindows();
    else startUnix();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimer();
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const active = child;
    child = undefined;
    if (active) {
      try { active.stdin?.end(); } catch { /* already gone */ }
      try { active.kill?.(); } catch { /* already gone */ }
    }
    if (unixChild) {
      try { unixChild.kill?.(); } catch { /* already gone */ }
      unixChild = undefined;
    }
  }

  start();
  return { stop, refresh, current };
}