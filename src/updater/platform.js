import fs from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

export const root = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]$/, "");
export const PROGRESS_PREFIX = "AGENT_HUB_PROGRESS ";
const MAX_PROGRESS_LINE_CHARS = 8192;

/**
 * Parses newline-delimited `AGENT_HUB_PROGRESS <json>` lines from a byte stream.
 * Uses streaming UTF-8 decoding and processes complete lines before bounding any unfinished tail.
 */
export function createProgressLineParser(onProgress, { maxLineChars = MAX_PROGRESS_LINE_CHARS } = {}) {
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  let droppingLongLine = false;
  let stopped = false;

  function emitLine(rawLine) {
    if (stopped || typeof onProgress !== "function") return;
    const line = rawLine.trim();
    if (!line.startsWith(PROGRESS_PREFIX)) return;
    try {
      const data = JSON.parse(line.slice(PROGRESS_PREFIX.length));
      if (typeof data?.stage === "string" && data.stage.trim()) {
        const percent = Number.isFinite(data.percent)
          ? Math.max(0, Math.min(100, Math.round(data.percent)))
          : null;
        onProgress({ stage: data.stage.trim().slice(0, 120), percent });
      }
    } catch { /* ignore malformed progress line */ }
  }

  function consume(text) {
    if (stopped || !text) return;
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) {
        if (!droppingLongLine) {
          const piece = text.slice(start);
          if (remainder.length + piece.length > maxLineChars) {
            remainder = "";
            droppingLongLine = true;
          } else {
            remainder += piece;
          }
        }
        return;
      }
      const segment = text.slice(start, nl);
      start = nl + 1;
      if (droppingLongLine) {
        droppingLongLine = false;
        remainder = "";
        continue;
      }
      const fullLine = remainder ? remainder + segment : segment;
      remainder = "";
      if (fullLine.length <= maxLineChars) emitLine(fullLine);
    }
  }

  return {
    push(chunk) {
      if (stopped || chunk == null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      consume(decoder.write(buf));
    },
    end() {
      if (stopped) return;
      consume(decoder.end());
      if (!droppingLongLine && remainder && remainder.length <= maxLineChars) {
        emitLine(remainder);
      }
      remainder = "";
      droppingLongLine = false;
    },
    stop() {
      stopped = true;
      remainder = "";
      droppingLongLine = false;
    },
  };
}

/** Attaches a stderr JSON progress writer when an updater request asks for progress streaming. */
export function installProgressWriter(options) {
  if (!options || typeof options !== "object" || options.reportProgress !== true) return;
  options.onProgress = (progress) => {
    try {
      process.stderr.write(PROGRESS_PREFIX + JSON.stringify(progress) + "\n");
    } catch { /* ignore broken pipe */ }
  };
}

/**
 * Runs a Node subprocess with JSON stdin, bounded stdout, streaming stderr progress, and
 * supervised timeout termination (SIGTERM -> SIGKILL -> hard give-up).
 */
export function runProgressSubprocess({
  command = process.execPath,
  args,
  cwd,
  stdinPayload,
  timeoutMs = 540_000,
  killGraceMs = 5_000,
  maxStdoutBytes = 4 * 1024 * 1024,
  spawnImpl = spawn,
  forwardSignals = false,
  onProgress,
}) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let timer = null;
    let killTimer = null;
    let giveUpTimer = null;
    let child;
    const reportProgress = typeof onProgress === "function";
    const parser = createProgressLineParser((progress) => {
      if (!settled && !timedOut && reportProgress) onProgress(progress);
    });
    const onParentSignal = () => {
      try { child?.kill(); } catch { /* already gone */ }
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      parser.stop();
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      if (forwardSignals) {
        process.removeListener("SIGTERM", onParentSignal);
        process.removeListener("SIGINT", onParentSignal);
      }
      resolvePromise(result);
    };
    try {
      child = spawnImpl(command, args, {
        ...(cwd ? { cwd } : {}),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      return finish({ status: 1, stdout: "", stdoutOverflow: false, timedOut: false, exited: true });
    }
    if (!child || !child.stdin || !child.stdout || !child.stderr) {
      return finish({ status: 1, stdout: "", stdoutOverflow: false, timedOut: false, exited: true });
    }
    if (forwardSignals) {
      process.once("SIGTERM", onParentSignal);
      process.once("SIGINT", onParentSignal);
    }
    const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 540_000;
    const graceMs = Number.isFinite(killGraceMs) && killGraceMs > 0 ? killGraceMs : 5_000;
    timer = setTimeout(() => {
      timedOut = true;
      parser.stop();
      try { child.kill(); } catch { /* already gone */ }
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }, graceMs);
      killTimer.unref?.();
      giveUpTimer = setTimeout(() => {
        finish({ status: 1, stdout: "", stdoutOverflow: false, timedOut: true, exited: false });
      }, graceMs * 2);
      giveUpTimer.unref?.();
    }, limitMs);
    timer.unref?.();

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    child.stdout.on("data", (chunk) => {
      if (timedOut || settled) return;
      const buf = Buffer.from(chunk);
      if (stdoutBytes + buf.length <= maxStdoutBytes) {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      } else {
        stdoutOverflow = true;
      }
    });
    child.stderr.on("data", (chunk) => {
      if (!reportProgress || timedOut || settled) return;
      parser.push(chunk);
    });
    child.once("error", () => finish({ status: 1, stdout: "", stdoutOverflow, timedOut, exited: true }));
    child.once("close", (code) => {
      if (timedOut) {
        return finish({ status: 1, stdout: "", stdoutOverflow, timedOut: true, exited: true });
      }
      if (reportProgress) parser.end();
      finish({
        status: code ?? 1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stdoutOverflow,
        timedOut: false,
        exited: true,
      });
    });
    child.stdin.on("error", () => {});
    try {
      child.stdin.end(stdinPayload);
    } catch {
      // Close event reports failure.
    }
  });
}
export const hash = (data) => createHash("sha256").update(data).digest("hex");
let defaultHome;
function resolveRealHome(home) {
  try {
    return fs.realpathSync.native(home);
  } catch {
    return resolve(home);
  }
}
export function realHome(home) {
  if (home === undefined || home === null || home === "") {
    if (defaultHome === undefined) defaultHome = resolveRealHome(os.homedir());
    return defaultHome;
  }
  return resolveRealHome(home);
}
export const managerHome = (home) => {
  const real = home === undefined ? realHome() : realHome(home);
  return join(real, ".agent-hub", "manager", hash(root).slice(0, 16));
};
function canonicalPath(value) {
  const original = resolve(value);
  const rest = [];
  let current = original;
  for (let guard = 0; guard < 64; guard++) {
    try {
      return join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = dirname(current);
      if (parent === current) return original;
      rest.unshift(basename(current));
      current = parent;
    }
  }
  return original;
}
export function isPrivateRuntime(path, home = realHome()) {
  if (typeof path !== "string" || path.trim() === "") return false;
  const runtime = join(realHome(home), ".agent-hub", "runtime");
  const normalize = (value) => {
    const full = canonicalPath(value);
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  const base = normalize(runtime);
  const target = normalize(path);
  return target === base || target.startsWith(base + sep) ||
    (process.platform === "win32" && target.startsWith(base + "/"));
}
export function selectNodeCommand({
  requested,
  chosen = process.env.AGENT_HUB_NODE,
  saved,
  home = realHome(),
  running = process.execPath,
  defaultCommand = system().node,
  exists = fs.existsSync,
} = {}) {
  if (requested) return requested;
  // The launchers check it and start this program with it. The agent apps need its full path: it may not be on the PATH.
  if (chosen && isAbsolute(chosen) && exists(chosen)) return chosen;
  if (saved && saved !== "node" && !isPrivateRuntime(saved, home) && exists(saved)) return saved;
  if (isPrivateRuntime(running, home)) return running;
  return defaultCommand;
}
export function system(platform = process.platform) {
  const platforms = {
    win32: {
      // By its full path: a bare name is first looked for in the current folder.
      open: [win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler"],
      node: "node",
      npm: "node_modules/npm/bin/npm-cli.js",
    },
    darwin: { open: ["open"], node: process.execPath, npm: "../lib/node_modules/npm/bin/npm-cli.js" },
    linux: { open: ["xdg-open"], node: process.execPath, npm: "../lib/node_modules/npm/bin/npm-cli.js" },
  };
  if (!Object.hasOwn(platforms, platform)) throw new Error("Unsupported operating system: " + platform);
  return platforms[platform];
}
export function openBrowser(url) {
  const [command, ...args] = system().open;
  const child = spawn(command, [...args, url], { stdio: "ignore", detached: true, windowsHide: true });
  child.on("error", () =>
    console.error("Browser unavailable. Run node bin/updater.js gui --no-open in a terminal."),
  );
  child.unref();
}
/** The path with links followed, or undefined when it is not there or may not be read. */
export function realPath(path) {
  try {
    return fs.realpathSync(path);
  } catch {
    return undefined;
  }
}
/** npm's own script, to run it with Node.js instead of through a shell. `first` are paths to try before the usual ones. */
export function findNpm(first = [], path = process.env.PATH) {
  const npm = system().npm;
  const candidates = [...first, process.env.npm_execpath, resolve(dirname(process.execPath), npm)];
  for (const entry of (path || "").split(delimiter)) {
    const folder = entry.replaceAll('"', "");
    // A relative entry would lead into the current project.
    if (isAbsolute(folder)) candidates.push(process.platform === "win32" ? join(folder, npm) : realPath(join(folder, "npm")));
  }
  return candidates.find((file) => file?.endsWith("npm-cli.js") && fs.existsSync(file));
}
const NPM_FAILURES = [
  [/^(?:ENOTFOUND|EAI_AGAIN|ECONN\w+|ETIMEDOUT|ENETUNREACH|ERR_SOCKET_TIMEOUT|E5\d\d)$/,
    "npm could not reach its registry. Check the internet connection and proxy settings.", true],
  [/^(?:EPERM|EBUSY|EACCES|ENOTEMPTY)$/, "A new file was in use, often by a virus scanner. Try again in a minute.", true],
  [/^ENOSPC$/, "The disk is full.", false],
];

/** What npm's own error code means for the user, and whether a second try can help. */
export function npmFailure(output) {
  const code = /^npm (?:error|ERR!) code (\w+)\s*$/m.exec(output)?.[1] ?? "";
  const [, text, canRetry] = NPM_FAILURES.find(([pattern]) => pattern.test(code)) ?? [];
  const prefix = "Cannot stage pinned dependencies. ";
  if (text) return { message: `${prefix}${text} (${code})`, canRetry };
  return { message: `${prefix}Check npm, registry connectivity and disk space.${code ? ` (${code})` : ""}`, canRetry: false };
}

export function installModules(dir) {
  const npm = findNpm();
  const args = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
  const [command, ...params] = npm ? [process.execPath, npm, ...args] : ["npm", ...args];
  for (let isRetry = false; ; isRetry = true) {
    const result = spawnSync(command, params, {
      cwd: dir,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 900000,
    });
    if (result.status === 0) return;
    const { message, canRetry } = npmFailure(result.stderr ?? "");
    if (isRetry || !canRetry) throw new Error(message);
  }
}
export function notify() {
  const msg = "Agent Hub update available. Open the update manager.";
  const commands = {
    linux: ["notify-send", "Agent Hub", msg],
    darwin: ["osascript", "-e", 'display notification "' + msg + '" with title "Agent Hub"'],
    win32: [
      win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n=New-Object Windows.Forms.NotifyIcon; $n.Icon=[Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,'Agent Hub','" +
        msg +
        "',[Windows.Forms.ToolTipIcon]::Info); Start-Sleep 6; $n.Dispose()",
    ],
  };
  const [app, ...args] = commands[process.platform];
  const proc = spawn(app, args, { detached: true, stdio: "ignore", windowsHide: true });
  proc.on("error", () => {});
  proc.unref();
}

/** True inside `node --test`. With `--test-isolation=none` Node.js does not set NODE_TEST_CONTEXT. */
export function isTestRun() {
  return Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.includes("--test");
}

/** The full path of a file in the Windows folder, so that a program of the same name elsewhere is never started. */
export function windowsFile(env, ...parts) {
  const base = env?.SystemRoot || env?.windir || "C:\\Windows";
  if (!win32.isAbsolute(base)) throw new Error("The Windows folder could not be found.");
  return win32.join(base, ...parts);
}

/** Loads the optional REA integration, or returns null in a minimal copy without it. */
export async function loadReaModule() {
  try {
    return await import("../rea/index.js");
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw error;
  }
}

/** The planned-change line for a REA action that a dry run did not perform. */
export function reaDryRunMessage(action, version) {
  const descriptions = {
    install: `Would install REA ${version ?? "7.2.0"} and update the selected client registrations.`,
    update: "Would check for and install the latest stable REA release.",
    rollback: "Would roll back REA to the previous working version.",
    remove: "Would remove REA and its manager-created client registrations.",
    settings: "Would save the REA version, pin and automatic update settings.",
  };
  return descriptions[action] ?? `Would run REA action ${String(action).slice(0, 40)}.`;
}
