// Opens an allowlisted terminal window in an existing folder. No command text, shell, PTY or history.
import fs from "node:fs";
import { spawn } from "node:child_process";
import { posix, resolve, win32 } from "node:path";

export const MAX_TERMINAL_PATH = 1000;

// `detached` gives a Windows child no console at all, and an interactive PowerShell without one ends at once.
// Start-Process opens a real window instead. The folder is only this launcher's working folder, never command text.
const WINDOWS_OPEN_COMMAND = "$ErrorActionPreference = 'Stop'; Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoExit'";

const LAUNCHER_TIMEOUT_MS = 20_000;

export const LINUX_TERMINALS = Object.freeze([
  { name: "x-terminal-emulator", args: () => [] },
  { name: "gnome-terminal", args: (dir) => ["--working-directory", dir] },
  { name: "konsole", args: (dir) => ["--workdir", dir] },
  { name: "xfce4-terminal", args: (dir) => ["--working-directory", dir] },
  { name: "xterm", args: () => [] },
]);

/** Validate and resolve a folder for the terminal. Throws a friendly error when unusable. */
export function validateTerminalDirectory(value, { statSync = fs.statSync, resolvePath = resolve } = {}) {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("Expected a valid folder for the terminal.");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TERMINAL_PATH) {
    throw new Error("Expected a valid folder for the terminal.");
  }
  // Windows paths need win32 resolution; the host resolver handles POSIX-looking paths.
  const windowsPath = /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
  const full = windowsPath ? win32.resolve(trimmed) : resolvePath(trimmed);
  let stat;
  try {
    stat = statSync(full);
  } catch {
    throw new Error("Terminal folder was not found.");
  }
  if (!stat.isDirectory()) throw new Error("Terminal folder is not a directory.");
  return full;
}

function findOnPath(command, { env, platform, exists }) {
  const pathValue =
    typeof env?.PATH === "string" && env.PATH
      ? env.PATH
      : typeof env?.Path === "string" && env.Path
        ? env.Path
        : platform === "linux"
          ? "/usr/local/bin:/usr/bin:/bin"
          : "";
  const paths = platform === "win32" ? win32 : posix;
  const separator = platform === "win32" ? ";" : ":";
  for (const entry of pathValue.split(separator)) {
    const folder = entry.trim().replace(/^"|"$/g, "");
    if (!folder || !paths.isAbsolute(folder)) continue;
    const candidate = paths.join(folder, command);
    let found = false;
    try {
      found = Boolean(exists(candidate));
    } catch {
      found = false;
    }
    if (found) return candidate;
  }
  return undefined;
}

/** Work out the allowlisted terminal command without starting anything. */
export function planTerminal({
  dir,
  root,
  platform = process.platform,
  env = process.env,
  exists = fs.existsSync,
  statSync = fs.statSync,
} = {}) {
  const requested = dir === undefined || dir === null || dir === "" ? root : dir;
  const full = validateTerminalDirectory(requested, { statSync });
  if (platform === "win32") {
    const systemRoot = typeof env?.SystemRoot === "string" && env.SystemRoot.trim()
      ? env.SystemRoot.trim()
      : (typeof env?.windir === "string" && env.windir.trim() ? env.windir.trim() : "C:\\Windows");
    if (!win32.isAbsolute(systemRoot)) throw new Error("Could not open a terminal window.");
    const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (!exists(powershell)) throw new Error("Could not open a terminal window.");
    const args = ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_OPEN_COMMAND];
    return { command: powershell, args, cwd: full, dir: full, viaLauncher: true };
  }
  if (platform === "darwin") {
    return { command: "open", args: ["-a", "Terminal", full], cwd: full, dir: full };
  }
  if (platform === "linux") {
    for (const terminal of LINUX_TERMINALS) {
      const command = findOnPath(terminal.name, { env, platform, exists });
      if (command) return { command, args: terminal.args(full), cwd: full, dir: full };
    }
    throw new Error(
      "No supported terminal was found. Install one of: " +
        LINUX_TERMINALS.map((terminal) => terminal.name).join(", ") +
        ".",
    );
  }
  throw new Error("Opening a terminal is not supported on this system.");
}

/** Open the allowlisted terminal. Resolves once it started; on Windows, once the launcher opened the window. */
export async function launchTerminal({
  dir,
  root,
  platform = process.platform,
  env = process.env,
  exists = fs.existsSync,
  statSync = fs.statSync,
  spawnImpl = spawn,
  dryRun = false,
} = {}) {
  const plan = planTerminal({ dir, root, platform, env, exists, statSync });
  if (dryRun) return { ...plan, launched: false };
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawnImpl(plan.command, plan.args, {
        cwd: plan.cwd,
        detached: !plan.viaLauncher,
        stdio: "ignore",
        windowsHide: plan.viaLauncher === true,
        timeout: plan.viaLauncher ? LAUNCHER_TIMEOUT_MS : undefined,
        shell: false,
      });
    } catch {
      rejectPromise(new Error("Could not open a terminal window."));
      return;
    }
    if (!child) {
      rejectPromise(new Error("Could not open a terminal window."));
      return;
    }
    let settled = false;
    const cleanup = () => {
      try { child.removeListener?.("spawn", spawned); } catch { /* test double */ }
      try { child.removeListener?.("exit", exited); } catch { /* test double */ }
      try { child.removeListener?.("error", failed); } catch { /* test double */ }
    };
    const spawned = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.on?.("error", () => {}); } catch { /* test double */ }
      try { child.unref?.(); } catch { /* test double */ }
      resolvePromise({ ...plan, launched: true, pid: child.pid });
    };
    const failed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new Error("Could not open a terminal window."));
    };
    const exited = (code) => (code === 0 ? spawned() : failed());
    if (typeof child.once !== "function") {
      if (child.pid) spawned();
      else failed();
      return;
    }
    if (plan.viaLauncher) child.once("exit", exited);
    else child.once("spawn", spawned);
    child.once("error", failed);
  });
}
