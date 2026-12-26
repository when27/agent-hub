// Force-stops a program on Windows together with everything it started. Free of npm packages: src/helper-guard-main.js
// loads it as well.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

/** A program of Windows itself by its full path: a bare name is first looked for in the current folder. */
export function windowsProgram(...parts) {
  return join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", ...parts);
}

/**
 * PowerShell that turns a date into milliseconds since 1970. Plain arithmetic: when Windows allows only signed programs (Smart App
 * Control), PowerShell refuses types such as DateTimeOffset.
 */
export const unixMsOf = (date) => `((${date}.ToUniversalTime().Ticks - ${date}.ToUniversalTime().Ticks % 10000 - 621355968000000000) / 10000)`;

/** Needs the program itself alive, because Windows finds the rest through it. */
export function stopWindowsTree(pid) {
  spawnSync(windowsProgram("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}
