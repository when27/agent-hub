// Decides which harnesses are open from the process list that watch.ps1 (Windows) or ps
// (macOS, Linux) reports. The classification itself is pure and testable on every system.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isAlive as defaultIsAlive } from "../locks.js";
import { HARNESSES } from "./protocol.js";

const HARNESS_ORDER = Object.keys(HARNESSES);
const LIST_TIMEOUT_MS = 15_000;
const NAMES = new Map([
  ["claude", "claude"],
  ["codex", "codex"],
  ["agy", "antigravity"],
  ["antigravity", "antigravity"],
  ["dsh", "deepseek"],
  ["deepseek harness", "deepseek"],
  ["deepseek harnes", "deepseek"], // Linux cuts process names after 15 characters
]);
// The Codex desktop app runs as ChatGPT.exe inside its own Store package.
const CODEX_APP = /\/openai\.codex_[^/]*\/(?:.*\/)?chatgpt\.exe$/;

/**
 * Lowercase names that may belong to an AI program. watch.ps1 gets the same pattern, so both sides
 * agree; keep it to syntax that JavaScript and .NET read alike.
 */
export const AI_NAME_PATTERN = "claude|codex|antigravity|(?:^|[^a-z])agy(?:[^a-z]|$)|deepseek|(?:^|[^a-z])dsh(?:[^a-z]|$)"
  + "|ollama|lm[ -]?studio|cursor|windsurf|copilot|chatgpt|openai|opencode|aider|gemini|qwen|grok|perplexity|mistral"
  + "|llama|anthropic|cline|cody|(?:^|[^a-z])(?:ai|llm)(?:[^a-z]|$)|ai[-_ ]?(?:app|assistant|tool|agent)";
const AI_NAME = new RegExp(AI_NAME_PATTERN);
const MAX_PARENTS = 8;
const WATCH_SCRIPT = fileURLToPath(new URL("./watch.ps1", import.meta.url));

function normalized(value) {
  return typeof value === "string" ? value.replace(/\\/g, "/").toLowerCase() : "";
}

/** The lowercase file name at the end of a path. */
export function baseName(value) {
  const clean = normalized(value).replace(/\/+$/, "");
  const at = clean.lastIndexOf("/");
  return at >= 0 ? clean.slice(at + 1) : clean;
}

export function withoutExe(name) {
  return name.endsWith(".exe") ? name.slice(0, -4) : name;
}

/** Whether a process name or executable name looks like an AI program at all. */
export function hasAiName(entry) {
  return AI_NAME.test(baseName(entry?.name)) || AI_NAME.test(baseName(entry?.path));
}

export function harnessOf(entry) {
  if (CODEX_APP.test(normalized(entry?.path))) return "codex";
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

export function isDesktopApp(entry) {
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

/** The same open-counting rule as the lifecycle harness list, exported for inventory filtering. */
export function countsAsOpen(entry) {
  return counts(entry);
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

/** Turn the lines of `ps -axo pid=,ppid=,comm=` (or without the ids) into process entries. */
export function parsePsOutput(output) {
  if (typeof output !== "string") return [];
  const out = [];
  const parentOf = new Map();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [, pid, ppid, name] = /^(?:(\d+)\s+(?:(\d+)\s+)?)?(.+)$/.exec(line);
    if (ppid) parentOf.set(Number(pid), Number(ppid));
    out.push({ pid: pid ? Number(pid) : undefined, name, path: name, window: undefined });
  }
  for (const entry of out) {
    if (!parentOf.has(entry.pid) || !hasAiName(entry)) continue;
    const parents = [];
    let parent = parentOf.get(entry.pid);
    while (parent > 0 && parents.length < MAX_PARENTS && !parents.includes(parent)) {
      parents.push(parent);
      parent = parentOf.get(parent);
    }
    entry.parents = parents;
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

/** One reading of the AI processes, or null when the system does not give it in time. `unref`: it keeps no program open. */
export function listProcessesOnce({ env, watch = startHarnessWatcher, unref = false } = {}) {
  return new Promise((done) => {
    let watcher;
    const finish = (list) => {
      clearTimeout(timer);
      queueMicrotask(() => watcher?.stop());
      done(list);
    };
    const timer = setTimeout(finish, LIST_TIMEOUT_MS, null);
    if (unref) timer.unref();
    watcher = watch({ env, getChats: () => [], onOpen() {}, onProcesses: finish });
  });
}

/** Runs watch.ps1 or ps and reports the open harness list, or null when it cannot look. */
export function startHarnessWatcher({
  platform = process.platform,
  spawnImpl = spawn,
  scriptPath = WATCH_SCRIPT,
  env = process.env,
  isAlive = defaultIsAlive,
  getChats = () => [],
  onOpen = () => {},
  onProcesses = () => {},
  powershell = powershellPath(env),
  exists = existsSync,
  pollMs = 5000,
  retryMs = 5000,
} = {}) {
  let stopped = false;
  let lastOpen;
  let notified = false;
  let lastProcesses;
  let lastProcessesJson;
  let notifiedProcesses = false;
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

  function notifyProcesses(value) {
    if (stopped) return;
    const json = value === null ? "null" : JSON.stringify(value);
    if (notifiedProcesses && json === lastProcessesJson) return;
    notifiedProcesses = true;
    lastProcesses = value;
    lastProcessesJson = json;
    try { onProcesses(value === null ? null : value); } catch { /* the window process still serves */ }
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
    if (!scriptPath || !exists(powershell) || !exists(scriptPath)) {
      processes = undefined;
      notify(null);
      notifyProcesses(null);
      return;
    }
    try {
      child = spawnImpl(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Match", AI_NAME_PATTERN], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env,
      });
    } catch {
      child = undefined;
      processes = undefined;
      notify(null);
      notifyProcesses(null);
      scheduleRetry();
      return;
    }
    if (!child) {
      processes = undefined;
      notify(null);
      notifyProcesses(null);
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
          notifyProcesses(null);
          continue;
        }
        processes = parsed;
        notify(look());
        notifyProcesses(parsed);
      }
    });
    child.stdin?.on("error", () => { /* the script stopped early */ });
    const gone = () => {
      if (stopped || child !== currentChild) return;
      child = undefined;
      processes = undefined;
      notify(null);
      notifyProcesses(null);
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
      proc = spawnImpl("ps", ["-axo", "pid=,ppid=,comm="], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env });
    } catch {
      processes = undefined;
      notify(null);
      notifyProcesses(null);
      return;
    }
    if (!proc) {
      processes = undefined;
      notify(null);
      notifyProcesses(null);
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
        notifyProcesses(null);
        return;
      }
      try {
        processes = parsePsOutput(text).filter(hasAiName); // the other processes change all the time
        notify(look());
        notifyProcesses(processes);
      } catch {
        processes = undefined;
        notify(null);
        notifyProcesses(null);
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
  return { stop, refresh, current, currentProcesses: () => (notifiedProcesses ? lastProcesses : null) };
}
