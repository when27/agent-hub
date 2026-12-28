// Filesystem-only executable lookup for calls, side-effect-free previews and status.
// It builds the same expanded PATH the runner uses, without starting reg.exe.
import fs from "node:fs";
import { posix, win32 } from "node:path";
import { buildHubPath, envValue } from "./hub-path.js";
import { realHome } from "./updater/platform.js";

function executableFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The file names Windows would start for a command. The bare name comes last: next to codex.cmd, npm's codex is a shell script. */
function windowsNames(command, env, platform = "win32") {
  const extensions = String(envValue(env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const lower = command.toLowerCase();
  if (extensions.some((extension) => lower.endsWith(extension.toLowerCase()))) return [command];
  return [...extensions.map((extension) => command + extension.toLowerCase()), command];
}

/** Build the pure, filesystem-only PATH used by executable lookups. */
export function expandedExecutablePath({ env = process.env, platform = process.platform, home = realHome(), execPath = process.execPath } = {}) {
  const currentPath = String(envValue(env, "PATH", platform) || "");
  return buildHubPath({ current: currentPath, platform, env, home, execPath, saved: [] });
}

/**
 * The runnable file behind `command` on the hub-expanded PATH, or undefined. Never starts a process, and never
 * looks for a bare name in the current folder, which can be a project that brings its own codex.cmd.
 */
export function findCommand(command, {
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  path: pathOverride,
  home = realHome(),
  execPath = process.execPath,
} = {}) {
  try {
    const trimmed = typeof command === "string" ? command.trim() : "";
    if (!trimmed || trimmed.length > 1000 || trimmed.includes("\0")) return undefined;
    const paths = platform === "win32" ? win32 : posix;
    const namesOf = (name) => (platform === "win32" ? windowsNames(name, env, platform) : [name]);
    if (trimmed.includes("/") || trimmed.includes("\\")) {
      const base = paths.isAbsolute(trimmed) ? trimmed : paths.resolve(cwd, trimmed);
      return namesOf(paths.basename(base)).map((name) => paths.join(paths.dirname(base), name))
        .find((file) => executableFile(file, platform));
    }
    const names = namesOf(trimmed);
    const searchPath = typeof pathOverride === "string"
      ? pathOverride
      : expandedExecutablePath({ env, platform, home, execPath });
    const separator = platform === "win32" ? ";" : ":";
    const folders = searchPath.split(separator).map((folder) => folder.trim().replace(/^"|"$/g, ""))
      .filter((folder) => folder && (platform !== "win32" || paths.isAbsolute(folder)));
    // A bare name counts only when no folder has the command with an extension.
    const bareName = platform === "win32" && names.length > 1 ? names.pop() : undefined;
    for (const tried of bareName ? [names, [bareName]] : [names]) {
      for (const folder of folders) {
        for (const name of tried) {
          const file = paths.join(folder, name);
          if (executableFile(file, platform)) return file;
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** True when `command` is a runnable file on the hub-expanded PATH. Never starts a process. */
export function commandAvailable(command, options) {
  return findCommand(command, options) !== undefined;
}

/**
 * What to hand to spawn for `command`. Windows first looks for a bare name in the folder the program starts in,
 * so there it has to be the full path, or a project could bring its own program.
 */
export function programFile(command, env = process.env, platform = process.platform) {
  if (platform !== "win32" || /[\\/]/.test(command)) return command;
  const file = findCommand(command, { env, platform, path: envValue(env, "PATH", platform) ?? envValue(process.env, "PATH", platform) });
  if (!file) throw Object.assign(new Error(`"${command}" was not found on PATH`), { code: "ENOENT" });
  return file;
}
