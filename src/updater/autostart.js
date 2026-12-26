// The startup entry for `agent-hub serve`: one per user, in the startup place of the current system.
// This file uses only Node.js built-ins and updater helpers, because the manager loads it before npm packages exist.
import fs from "node:fs";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isAlive as isProcessAlive } from "../locks.js";
import { isTestRun, realHome, root as defaultRoot, windowsFile } from "./platform.js";
import { atomic, checkPath, read } from "./transaction.js";
import { LOOKUP_TIMEOUT_MS, processStartTime } from "./process-start.js";
import { SHORTCUT_FUNCTIONS, shortcutArguments } from "./windows-shortcut.js";

export const AUTOSTART_ENV = "AGENT_HUB_SERVE_AUTOSTART";
export const LAUNCHD_LABEL = "com.agent-hub.serve";
export const SYSTEMD_UNIT = "agent-hub-serve.service";
export const DESKTOP_FILE = "agent-hub-serve.desktop";
export const WINDOWS_SHORTCUT = "Agent Hub serve.lnk";
export const SERVE_LOG_LIMIT_BYTES = 1024 * 1024;
const DESCRIPTION = "Run the local Agent Hub endpoint, work queue and triggers";
const COMMAND_TIMEOUT_MS = 20_000;
const START_TIMEOUT_MS = LOOKUP_TIMEOUT_MS + 15_000; // serve looks up its start time before it writes its record
const STOP_TIMEOUT_MS = 15_000;
const LOAD_TRIES = 10;
const POLL_MS = 100;

export const serveLogPath = (root = defaultRoot) => join(root, "logs", "serve.log");
export const serveRecordPath = (root = defaultRoot) => join(root, "local", "serve-autostart.json");

/** Whether both name the same file or folder, also through a link or, on a disk that ignores it, in another case. */
function samePath(a, b, platform) {
  const [left, right] = [resolve(a), resolve(b)];
  if (platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right) return true;
  try {
    const [one, two] = [left, right].map((path) => fs.statSync(path, { bigint: true }));
    return one.ino !== 0n && one.ino === two.ino && one.dev === two.dev;
  } catch {
    return false; // one of them is not there
  }
}

// Where the entry lies.

export function windowsStartupDirectory({ home, env = process.env } = {}) {
  const userHome = realHome(home);
  const isOwnProfile = !isAbsolute(env?.USERPROFILE ?? "") || samePath(env.USERPROFILE, userHome, "win32");
  const appData = isOwnProfile && isAbsolute(env?.APPDATA ?? "") ? env.APPDATA : join(userHome, "AppData", "Roaming");
  return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

function entryPaths({ platform, home, env }) {
  if (platform === "win32") return { shortcut: join(windowsStartupDirectory({ home, env }), WINDOWS_SHORTCUT) };
  if (platform === "darwin") return { launchd: join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`) };
  const config = isAbsolute(env?.XDG_CONFIG_HOME ?? "") ? env.XDG_CONFIG_HOME : join(home, ".config");
  return { systemd: join(config, "systemd", "user", SYSTEMD_UNIT), desktop: join(config, "autostart", DESKTOP_FILE) };
}

// What it says.

// PowerShell ends a quoted text at any of these, and reads two of them as one.
const POWERSHELL_QUOTES = "'\u2018\u2019\u201a\u201b";
const powershellQuote = (value) => `'${value.replace(new RegExp(`[${POWERSHELL_QUOTES}]`, "g"), "$&$&")}'`;
const XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const xmlEscape = (value) => value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
const xmlUnescape = (value) => value.replace(/&\w+;/g, (name) => Object.keys(XML_ESCAPES).find((char) => XML_ESCAPES[char] === name) ?? name);
const quotedWords = (line) => [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, word]) => word.replace(/\\(.)/g, "$1").replaceAll("%%", "%"));
const serveArgs = ({ node, bin, port, cwd }) => [node, bin, "serve", "--port", String(port), "--cwd", cwd];

function plistText(options) {
  const root = dirname(dirname(options.bin));
  const log = xmlEscape(serveLogPath(root));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${serveArgs(options).map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(root)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>${AUTOSTART_ENV}</key>
    <string>1</string>
  </dict>
</dict>
</plist>
`;
}

function unitText(options) {
  const quote = (value) => `"${value.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%")}"`;
  // systemd replaces variables in every word but the program itself.
  const words = serveArgs(options).map((arg, index) => quote(index ? arg.replaceAll("$", "$$$$") : arg));
  return `[Unit]
Description=Agent Hub serve (local endpoint, work queue and triggers)

[Service]
Type=simple
Environment=${AUTOSTART_ENV}=1
ExecStart=${words.join(" ")}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function desktopText(options) {
  const quote = (value) => `"${value.replace(/[\\"`$]/g, "\\$&").replaceAll("%", "%%")}"`;
  const words = ["/usr/bin/env", `${AUTOSTART_ENV}=1`, ...serveArgs(options)].map(quote);
  return `[Desktop Entry]
Type=Application
Name=Agent Hub serve
Comment=${DESCRIPTION}
Exec=${words.join(" ").replaceAll("\\", "\\\\")}
Terminal=false
Hidden=false
X-GNOME-Autostart-enabled=true
`;
}

/** How each kind of entry is written, and how the words of its command are found again. */
const FORMATS = {
  shortcut: {
    // PowerShell hides its console with -WindowStyle Hidden, so no extra program or script file is needed.
    write: (options) => `-NoProfile -NonInteractive -WindowStyle Hidden -Command "$env:${AUTOSTART_ENV}='1'; & ${serveArgs(options).map(powershellQuote).join(" ")}"`,
    words: (text) => [...text.matchAll(new RegExp(`'((?:[^${POWERSHELL_QUOTES}]|([${POWERSHELL_QUOTES}])\\2)*)'`, "g"))].slice(1)
      .map(([, word]) => word.replace(new RegExp(`([${POWERSHELL_QUOTES}])\\1`, "g"), "$1")),
  },
  launchd: {
    write: plistText,
    words: (text) => [...text.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map(([, word]) => xmlUnescape(word)),
  },
  systemd: {
    write: unitText,
    words: (text) => quotedWords(/^ExecStart=(.*)$/m.exec(text)?.[1] ?? "").map((word) => word.replaceAll("$$", "$")),
  },
  desktop: {
    write: desktopText,
    words: (text) => quotedWords((/^Exec=(.*)$/m.exec(text)?.[1] ?? "").replaceAll("\\\\", "\\")).slice(2),
  },
};

/** The options of an entry, or null when it isn't exactly what the hub writes: somebody changed it, or it isn't the hub's. */
function parseEntry(kind, text) {
  const { write, words } = FORMATS[kind];
  const [node, bin, , , port, , cwd] = words(text);
  if (cwd === undefined) return null;
  const options = { node, bin, port: Number(port), cwd };
  return write(options) === text ? options : null;
}

// Reading it.

function defaultRunner(command, args, { env }) {
  if (isTestRun()) throw new Error("Autostart cannot start a program in a test without its own runner.");
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: COMMAND_TIMEOUT_MS, env });
  if (result.error) throw result.error;
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function run({ runner, env }, command, args, extraEnv) {
  try {
    const { code, stdout, stderr } = (runner ?? defaultRunner)(command, args, { env: { ...env, ...extraEnv } });
    return { code, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (error) {
    return { code: -1, stdout: "", stderr: error.message };
  }
}

function detail({ stdout, stderr }) {
  const line = (stderr || stdout).trim().split(/\r?\n/)[0];
  return line ? ` ${line.slice(0, 200)}` : "";
}

/** What an entry says, "" when it can't be read, or null when there is none. */
function readText(kind, path) {
  try {
    if (kind !== "shortcut") return read(path);
    checkPath(path);
    return shortcutArguments(fs.readFileSync(path));
  } catch (error) {
    return error.code === "ENOENT" ? null : "";
  }
}

/**
 * Every place where an entry can be. `isOwn`: it starts this hub. `isFree`: this hub may replace or remove it, also when
 * it starts a hub whose folder is gone, because nobody else can remove that one.
 */
function readEntries(context) {
  return Object.entries(entryPaths(context)).map(([kind, path]) => {
    const text = readText(kind, path);
    const options = text === null ? null : parseEntry(kind, text);
    const isOwn = options !== null && samePath(options.bin, context.bin, context.platform);
    const isFree = text === null || isOwn || (options !== null && !fs.existsSync(options.bin));
    return { kind, path, text, options, isOwn, isFree };
  });
}

function refuseForeign(entries) {
  const foreign = entries.find((entry) => !entry.isFree);
  if (foreign) {
    throw new Error(`${foreign.path} belongs to another hub or program, or was changed by hand, so it was left alone. Delete it yourself if you no longer need it.`);
  }
}

const APPROVED_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder";

/** Whether the system was told not to start an entry that is there. Unknown counts as no. */
function isSwitchedOff(context, entry) {
  if (entry.kind === "systemd") {
    return /^(?:disabled|masked)/.test(run(context, "systemctl", ["--user", "is-enabled", SYSTEMD_UNIT]).stdout);
  }
  if (entry.kind === "launchd") {
    const { stdout } = run(context, LAUNCHCTL, ["print-disabled", launchdDomain(context)]);
    return new RegExp(`"${LAUNCHD_LABEL.replaceAll(".", "\\.")}" => (?:disabled|true)`).test(stdout);
  }
  if (entry.kind === "shortcut") {
    const { stdout } = run(context, windowsFile(context.env, "System32", "reg.exe"), ["query", APPROVED_KEY, "/v", WINDOWS_SHORTCUT]);
    return parseInt(/REG_BINARY\s+([0-9a-f]{2})/i.exec(stdout)?.[1], 16) % 2 === 1; // Task Manager makes the first byte odd
  }
  return false;
}

function createContext({
  platform = process.platform, home, env = process.env, root = defaultRoot, runner, spawnImpl, uid,
  getStartTime = (pid) => processStartTime(pid, { platform }), isAlive = isProcessAlive,
  kill = (pid, signal) => process.kill(pid, signal), isListening = portListens,
  startMs = START_TIMEOUT_MS, stopMs = STOP_TIMEOUT_MS, pollMs = POLL_MS,
} = {}) {
  const hub = resolve(root);
  return {
    platform, home: realHome(home), env, root: hub, bin: join(hub, "bin", "agent-hub.js"), runner, spawnImpl, uid,
    getStartTime, isAlive, kill, isListening, startMs, stopMs, pollMs,
  };
}

const isSupported = (platform) => ["win32", "darwin", "linux"].includes(platform);

/** Read-only: never writes, creates or deletes anything, and never throws. */
export function autostartStatus(options) {
  const context = createContext(options);
  const log = serveLogPath(context.root);
  const none = { path: "", kind: "unknown", exists: false, owned: false, node: null, bin: null, nodeExists: false, hubExists: false };
  if (!isSupported(context.platform)) {
    return { supported: false, on: false, options: null, log, entry: none, warnings: ["Autostart is not supported on this system."] };
  }
  try {
    const entries = readEntries(context);
    const present = entries.filter((entry) => entry.text !== null);
    const usual = context.platform === "linux" && !fs.existsSync("/run/systemd/system") ? 1 : 0;
    const entry = present.find((item) => item.isOwn) ?? present[0] ?? entries[usual];
    const node = entry.options?.node ?? null;
    const bin = entry.options?.bin ?? null;
    const nodeExists = node !== null && fs.existsSync(node);
    const hubExists = bin !== null && fs.existsSync(bin);
    const warnings = [];
    if (present.length > 1) warnings.push("Both a systemd unit and a desktop entry start agent-hub serve. Run agent-hub serve autostart on to keep one.");
    if (entry.text !== null && !entry.options) {
      warnings.push("The startup entry for agent-hub serve was changed by hand or belongs to another program, so the hub leaves it alone.");
    } else if (entry.options && !(nodeExists && hubExists)) {
      warnings.push("The startup entry for agent-hub serve points to a Node.js or hub folder that no longer exists. Run agent-hub serve autostart on again, or agent-hub serve autostart off to remove it.");
    }
    const isOff = entry.isOwn && isSwitchedOff(context, entry);
    if (isOff) {
      warnings.push(entry.kind === "shortcut"
        ? "Windows does not start agent-hub serve at login, because it is switched off in Task Manager under Startup apps. Switch it on there."
        : "agent-hub serve does not start at login, because its startup entry was switched off. Run agent-hub serve autostart on again.");
    }
    return {
      supported: true,
      on: entry.isOwn && !isOff,
      options: entry.options && { port: entry.options.port, cwd: entry.options.cwd },
      log,
      entry: { path: entry.path, kind: entry.kind, exists: entry.text !== null, owned: entry.isOwn, node, bin, nodeExists, hubExists },
      warnings,
    };
  } catch (error) {
    return { supported: true, on: false, options: null, log, entry: none, warnings: [error.message] };
  }
}

// The running serve, which leaves a record when the entry started it.

function readRecordFile(root) {
  try {
    const text = read(serveRecordPath(root));
    return { text, record: text === null ? null : JSON.parse(text) };
  } catch {
    return { text: null, record: null };
  }
}

export function writeServeRecord(root, record) {
  atomic(serveRecordPath(root), JSON.stringify(record) + "\n");
}

function removeFile(path, text, kind) {
  if (readText(kind, path) !== text) throw new Error(`${path} was changed in the meantime.`);
  fs.rmSync(path, { force: true });
}

function forgetServe(root, text) {
  try {
    removeFile(serveRecordPath(root), text);
  } catch {
    // A newer serve has written its own record, or the file can't be read. Neither may stop the caller.
  }
}

export function removeServeRecord(root, pid) {
  const { text, record } = readRecordFile(root);
  if (record?.pid === pid) forgetServe(root, text);
}

/** The serve of the last start: "running", "gone", "unknown" when the system does not say whose process it is, or "none". */
function recordedServe(context) {
  const { text, record } = readRecordFile(context.root);
  if (!record) return { state: "none", text };
  const { pid, startTime } = record;
  let state = "gone";
  if (Number.isSafeInteger(pid) && pid > 0 && typeof startTime === "string" && startTime && context.isAlive(pid)) {
    const now = context.getStartTime(pid);
    if (now === null) state = "unknown";
    else if (now === startTime) state = "running";
  }
  return { ...record, state, text };
}

async function stopServe(context, { pid, startTime, text }) {
  try {
    // Unloading the entry can have ended it already, and then its number may belong to another program.
    const now = context.getStartTime(pid);
    if (now === null && context.isAlive(pid)) throw new Error("the system does not say whether it is still serve. Try again in a moment.");
    if (now !== startTime) return forgetServe(context.root, text);
    context.kill(pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw new Error(`Could not stop serve (process ${pid}): ${error.message}`);
  }
  const deadline = performance.now() + context.stopMs;
  while (context.isAlive(pid)) {
    if (performance.now() > deadline) {
      if (![startTime, null].includes(context.getStartTime(pid))) break; // it has ended, and another program has its number
      throw new Error(`serve (process ${pid}) is still finishing its work. Try again in a moment.`);
    }
    await delay(context.pollMs);
  }
  forgetServe(context.root, text);
}

function portListens(port) {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (isOpen) => {
      socket.destroy();
      done(isOpen);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function spawnServe({ spawnImpl, root, env }, options) {
  if (isTestRun() && !spawnImpl) throw new Error("A test has to bring its own starter.");
  const [command, ...args] = serveArgs(options);
  const child = (spawnImpl ?? spawn)(command, args, {
    cwd: root, detached: true, stdio: "ignore", windowsHide: true, env: { ...env, [AUTOSTART_ENV]: "1" },
  });
  const state = { problem: null };
  child.once("error", (error) => { state.problem = error.message; });
  child.once("exit", () => { state.problem ??= `It ended at once. See ${serveLogPath(root)}.`; });
  child.unref();
  return state;
}

/** Waits until a serve has opened its port and written its record. Returns what went wrong, or null. */
async function waitForServe(context, before, child) {
  const deadline = performance.now() + context.startMs;
  while (performance.now() < deadline) {
    const { text, record } = readRecordFile(context.root);
    if (record && text !== before && context.isAlive(record.pid)) return null;
    if (child?.problem) return child.problem;
    await delay(context.pollMs);
  }
  return `It has not answered yet. See ${serveLogPath(context.root)}.`;
}

// macOS and systemd: the entry is a file that the system also has to load.

const LAUNCHCTL = "/bin/launchctl";

function launchdDomain({ uid = process.getuid?.() }) {
  if (!Number.isInteger(uid)) throw new Error("Cannot tell which logged-in user the startup entry is for.");
  return `gui/${uid}`;
}

function launchdService(context, path) {
  const domain = launchdDomain(context);
  const service = `${domain}/${LAUNCHD_LABEL}`;
  const unload = () => {
    const result = run(context, LAUNCHCTL, ["bootout", service]);
    if (result.code !== 0 && !/could not find|no such process|in progress/i.test(result.stdout + result.stderr)) {
      throw new Error(`launchctl could not unload the startup entry.${detail(result)}`);
    }
  };
  const load = async (start) => {
    run(context, LAUNCHCTL, ["enable", service]); // one that was switched off can't be loaded
    if (!start) return; // loading would start it, and the next login loads it anyway
    unload();
    for (let tries = 1; ; tries += 1) {
      const result = run(context, LAUNCHCTL, ["bootstrap", domain, path]);
      if (result.code === 0) return;
      if (tries === LOAD_TRIES) throw new Error(`launchctl could not load the startup entry.${detail(result)}`);
      await delay(context.pollMs * 5); // the old one may still be stopping
    }
  };
  return { load, unload };
}

function systemdService(context) {
  const control = (...args) => {
    const result = run(context, "systemctl", ["--user", ...args]);
    if (result.code !== 0) throw new Error(`systemctl --user ${args[0]} did not work.${detail(result)}`);
  };
  return {
    load: async (start) => {
      control("daemon-reload");
      control("enable", SYSTEMD_UNIT);
      if (start) control("restart", SYSTEMD_UNIT);
    },
    unload: () => control("disable", "--now", SYSTEMD_UNIT),
  };
}

function hasUserSystemd(context) {
  return Boolean(context.env?.XDG_RUNTIME_DIR) && run(context, "systemctl", ["--user", "show-environment"]).code === 0;
}

function requireSystemd(context, unit) {
  if (!hasUserSystemd(context)) {
    throw new Error(`serve starts through systemd (${unit.path}), and systemctl --user does not answer here. Try again in a terminal of your normal login.`);
  }
}

/**
 * Replaces the file, stops the old serve and loads the new entry. When that fails, the entry from before is back and
 * loaded (`wasRunning`: its serve as well), or the new one is gone again and `startOld` starts the serve that ran without it.
 */
async function replaceService(entry, text, service, { start, wasRunning, stopOld, startOld }) {
  const putBack = () => {
    if (entry.text === null) removeFile(entry.path, text);
    else atomic(entry.path, entry.text, text);
  };
  atomic(entry.path, text, entry.text);
  try {
    await stopOld();
  } catch (error) {
    putBack();
    throw error;
  }
  try {
    await service.load(start);
  } catch (error) {
    try {
      if (entry.text === null) {
        try {
          service.unload();
        } finally {
          putBack();
          if (start && wasRunning) startOld();
        }
      } else {
        putBack();
        await service.load(start && wasRunning);
      }
    } catch (undoError) {
      throw new Error(`${error.message} The entry from before could not be put back either: ${undoError.message}`);
    }
    throw error;
  }
}

// Switching it on and off.

function checkOptions({ node, bin, port, cwd }, platform) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid --port value. Use a whole number from 0 to 65535.");
  for (const path of [node, bin, cwd]) {
    // Windows would fill in a %NAME% in the shortcut.
    if (!isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path) || (platform === "win32" && /"|%.+%/.test(path))) {
      throw new Error(`The startup entry cannot use this path: ${JSON.stringify(path)}`);
    }
  }
  if (!fs.existsSync(bin)) throw new Error(`The hub file ${bin} was not found.`);
}

function requireOwnRunner(runner) {
  if (isTestRun() && !runner) throw new Error("Autostart changes need their own runner in a test.");
}

// The script gets every path through the environment, never as command text.
const SAVE_LINK = SHORTCUT_FUNCTIONS + "Save-Link $env:AGENT_HUB_AUTOSTART_LINK $env:AGENT_HUB_AUTOSTART_TARGET "
  + `$env:AGENT_HUB_AUTOSTART_ARGS $env:AGENT_HUB_AUTOSTART_FOLDER '${DESCRIPTION}'`;

function saveShortcut(context, { path, text: before }, text) {
  const powershell = windowsFile(context.env, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (readText("shortcut", path) !== before) throw new Error(`${path} was changed in the meantime.`);
  fs.mkdirSync(dirname(path), { recursive: true });
  const result = run(context, powershell, ["-NoProfile", "-NonInteractive", "-Command", SAVE_LINK], {
    AGENT_HUB_AUTOSTART_LINK: path, AGENT_HUB_AUTOSTART_TARGET: powershell, AGENT_HUB_AUTOSTART_ARGS: text,
    AGENT_HUB_AUTOSTART_FOLDER: context.root,
  });
  if (result.code !== 0 || readText("shortcut", path) !== text) throw new Error(`Could not add the startup shortcut.${detail(result)}`);
}

/**
 * Adds or replaces the startup entry and, unless `start` is false, starts serve now or restarts it with new options.
 * Returns `{ entry, serve, problem }`, where `serve` is "started", "running" (with these options already), "taken" (something
 * else uses the port), "left" (`start` is false) or "failed" with the `problem`.
 */
export async function enableAutostart({ port, cwd, nodeCommand = process.execPath, start = true, ...rest } = {}) {
  const context = createContext(rest);
  if (!isSupported(context.platform)) throw new Error("Autostart is not supported on this system.");
  requireOwnRunner(context.runner);
  const options = { node: nodeCommand, bin: context.bin, port, cwd: resolve(cwd) };
  checkOptions(options, context.platform);
  const entries = readEntries(context);
  refuseForeign(entries);

  const old = recordedServe(context);
  let serve = "left";
  if (start) {
    // The entry can have got other options since that serve started (`start` false).
    const isSame = entries.some((entry) => entry.text === FORMATS[entry.kind].write(options))
      && (port === 0 || old.port === port) && old.cwd === options.cwd;
    if (old.state === "running") serve = isSame ? "running" : "started";
    else serve = port > 0 && await context.isListening(port) ? "taken" : "started";
  }
  const isStarting = serve === "started";
  const stopOld = async () => {
    if (isStarting && old.state === "running") await stopServe(context, old);
  };

  let [entry, desktop] = entries;
  let isService = entry.kind !== "shortcut";
  if (entry.kind === "systemd" && !hasUserSystemd(context)) {
    if (entry.text !== null) requireSystemd(context, entry);
    entry = desktop;
    isService = false;
  }
  const text = FORMATS[entry.kind].write(options);
  if (isService) {
    const service = entry.kind === "launchd" ? launchdService(context, entry.path) : systemdService(context);
    await replaceService(entry, text, service, { start: isStarting, wasRunning: old.state === "running", stopOld,
      startOld: () => spawnServe(context, { ...options, port: old.port, cwd: old.cwd }),
    });
    if (desktop?.text) removeFile(desktop.path, desktop.text);
  } else if (entry.kind === "shortcut") {
    saveShortcut(context, entry, text);
  } else {
    atomic(entry.path, text, entry.text);
  }

  let problem = null;
  if (isStarting) {
    try {
      if (!isService) await stopOld();
      problem = await waitForServe(context, old.text, isService ? null : spawnServe(context, options));
    } catch (error) {
      problem = error.message;
    }
    if (problem) serve = "failed";
  }
  return { entry: { path: entry.path, kind: entry.kind }, serve, problem };
}

/**
 * Removes the startup entry of this hub and stops the serve that it started. Returns the `removed` paths and `serve`:
 * "stopped", "gone", "none" or "unknown" when a process with its number runs that could not be checked, always with its `pid`.
 */
export async function disableAutostart(rest) {
  const context = createContext(rest);
  if (!isSupported(context.platform)) throw new Error("Autostart is not supported on this system.");
  if (Object.values(entryPaths(context)).some((path) => fs.existsSync(path))) requireOwnRunner(context.runner);
  const entries = readEntries(context).filter((entry) => entry.text !== null);
  refuseForeign(entries);
  const old = recordedServe(context);
  for (const entry of entries) {
    if (entry.kind === "launchd") launchdService(context, entry.path).unload();
    if (entry.kind === "systemd") {
      requireSystemd(context, entry);
      systemdService(context).unload();
    }
    removeFile(entry.path, entry.text, entry.kind);
    if (entry.kind === "systemd") run(context, "systemctl", ["--user", "daemon-reload"]);
  }
  let serve = old.state;
  if (serve === "running") {
    await stopServe(context, old);
    serve = "stopped";
  } else if (serve === "unknown" && entries.length && !context.isAlive(old.pid)) {
    serve = "stopped"; // by the system, with its entry
  }
  if (serve !== "unknown" && serve !== "none") forgetServe(context.root, old.text);
  return { removed: entries.map((entry) => entry.path), serve, pid: old.pid };
}

// The log of a serve that has no console.

/** Starts a new log when the old one is larger than 1 MiB, and keeps one older file. */
export function rotateServeLog(root = defaultRoot, { maxBytes = SERVE_LOG_LIMIT_BYTES } = {}) {
  const path = serveLogPath(root);
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  if (!stat || stat.size <= maxBytes) return false;
  checkPath(path);
  fs.copyFileSync(path, `${path}.1`);
  fs.truncateSync(path, 0); // not renamed, because launchd has it open
  return true;
}

/** Streams for the output of the started program. */
export function serveLogStreams(root = defaultRoot) {
  const path = serveLogPath(root);
  const write = (chunk) => {
    try {
      fs.mkdirSync(dirname(path), { recursive: true });
      fs.appendFileSync(path, String(chunk));
    } catch {
      // A log that cannot be written must not stop the endpoint.
    }
  };
  return { path, stdout: { write }, stderr: { write } };
}
