import fs from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const root = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]$/, "");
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
  saved,
  home = realHome(),
  running = process.execPath,
  defaultCommand = system().node,
  exists = fs.existsSync,
} = {}) {
  if (requested) return requested;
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
export function installModules(dir) {
  const npm = findNpm();
  const args = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
  const [command, ...params] = npm ? [process.execPath, npm, ...args] : ["npm", ...args];
  const result = spawnSync(command, params, {
    cwd: dir,
    windowsHide: true,
    stdio: "ignore",
    timeout: 900000,
  });
  if (result.status !== 0)
    throw new Error("Cannot stage pinned dependencies. Check npm, registry connectivity and disk space.");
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
