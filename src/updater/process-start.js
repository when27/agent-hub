// The start time of a running process, as a string token that a saved record can compare later.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";

export const LOOKUP_TIMEOUT_MS = 30_000; // serve asks right after login, when a computer is busiest

function defaultRun(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: LOOKUP_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
  return result.status === 0 ? result.stdout : "";
}

/**
 * PowerShell that turns a date into milliseconds since 1970. Plain arithmetic: when Windows allows only signed programs (Smart App
 * Control), PowerShell refuses types such as DateTimeOffset.
 */
export const unixMsOf = (date) => `((${date}.ToUniversalTime().Ticks - ${date}.ToUniversalTime().Ticks % 10000 - 621355968000000000) / 10000)`;

function windowsStartTime(pid, run) {
  const base = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const powershell = win32.join(base, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // With its module named, PowerShell doesn't search every installed module for the command.
  const script = `$p = CimCmdlets\\Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object -First 1; `
    + `if ($p -and $p.CreationDate) { ${unixMsOf("$p.CreationDate")} }`;
  let output;
  try {
    output = run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script]);
  } catch {
    return null;
  }
  const token = String(output ?? "").trim();
  return /^\d+$/.test(token) ? token : null;
}

// /proc/<pid>/stat puts the command name in parentheses, so the fields after the last ')' are the reliable ones.
function linuxStartTime(pid, readFile) {
  let text;
  try {
    text = readFile(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  if (typeof text !== "string" && !Buffer.isBuffer(text)) return null;
  const content = String(text);
  const close = content.lastIndexOf(")");
  if (close === -1) return null;
  const fields = content.slice(close + 1).trim().split(/\s+/);
  const ticks = fields[19];
  if (!/^\d+$/.test(ticks ?? "")) return null;
  try {
    return `${ticks} ${String(readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()}`; // the ticks count from the boot
  } catch {
    return null;
  }
}

function darwinStartTime(pid, run) {
  try {
    const token = String(run("/bin/ps", ["-o", "lstart=", "-p", String(pid)])).trim();
    return Date.parse(token) ? token : null;
  } catch {
    return null;
  }
}

/** A string token that stays the same while the process lives and changes when its id is used again, or null. */
export function processStartTime(pid, { platform = process.platform, run = defaultRun, readFile = fs.readFileSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (platform === "win32") return windowsStartTime(pid, run);
  if (platform === "linux") return linuxStartTime(pid, readFile);
  if (platform === "darwin") return darwinStartTime(pid, run);
  return null;
}

/** When a running process was started, in milliseconds since 1970, or null when the system does not say. */
export function processStartedAt(pid, options = {}) {
  const token = processStartTime(pid, options);
  const { platform = process.platform, readFile = fs.readFileSync } = options;
  if (token === null) return null;
  if (platform === "win32") return Number(token);
  if (platform === "darwin") return Date.parse(token) || null;
  try {
    const bootSeconds = /^btime (\d+)$/m.exec(String(readFile("/proc/stat", "utf8")))?.[1];
    return bootSeconds ? Number(bootSeconds) * 1000 + parseInt(token, 10) * 10 : null; // Linux counts hundredths since the boot
  } catch {
    return null;
  }
}
