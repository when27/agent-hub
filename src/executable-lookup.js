// Filesystem-only executable lookup shared by side-effect-free previews and status.
// It builds the same expanded PATH the runner uses, without spawning reg/where.
import fs from "node:fs";
import { posix, win32 } from "node:path";
import { buildHubPath } from "./hub-path.js";
import { realHome } from "./updater/platform.js";
import { envValue } from "./hub-path.js";

function executableFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsNames(command, env) {
  const extensions = String(envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const names = [command];
  const lower = command.toLowerCase();
  if (!extensions.some((extension) => lower.endsWith(extension.toLowerCase()))) {
    for (const extension of extensions) {
      names.push(command + extension, command + extension.toLowerCase());
    }
  }
  return [...new Set(names)];
}

/** Build the pure, filesystem-only PATH used by executable lookups. */
export function expandedExecutablePath({ env = process.env, platform = process.platform, home = realHome(), execPath = process.execPath } = {}) {
  const currentPath = String(envValue(env, "PATH") || "");
  return buildHubPath({ current: currentPath, platform, env, home, execPath, saved: [] });
}

/** True when `command` is a runnable file on the hub-expanded PATH. Never starts a process. */
export function commandAvailable(command, {
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  path: pathOverride,
  home = realHome(),
  execPath = process.execPath,
} = {}) {
  try {
    const trimmed = typeof command === "string" ? command.trim() : "";
    if (!trimmed || trimmed.length > 1000 || trimmed.includes("\0")) return false;
    const paths = platform === "win32" ? win32 : posix;
    const names = platform === "win32" ? windowsNames(trimmed, env) : [trimmed];
    if (trimmed.includes("/") || trimmed.includes("\\")) {
      const base = paths.isAbsolute(trimmed) ? trimmed : paths.resolve(cwd, trimmed);
      const baseName = paths.basename(base);
      const localNames = platform === "win32" ? windowsNames(baseName, env) : [baseName];
      return localNames.some((name) => executableFile(paths.join(paths.dirname(base), name), platform));
    }
    const searchPath = typeof pathOverride === "string"
      ? pathOverride
      : expandedExecutablePath({ env, platform, home, execPath });
    const separator = platform === "win32" ? ";" : ":";
    for (const rawFolder of searchPath.split(separator)) {
      const folder = rawFolder.trim().replace(/^"|"$/g, "");
      if (!folder) continue;
      for (const name of names) {
        if (executableFile(paths.join(folder, name), platform)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
