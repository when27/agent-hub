// The PATH the hub starts programs with, and which programs are on it. The manager needs this before npm packages are
// installed, so nothing here may import config.js.
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { findCommand } from "./executable-lookup.js";
import { buildHubPath, envValue, pathKey } from "./hub-path.js";
import { realHome } from "./updater/platform.js";

// Agents start the hub with the PATH they were started with. A CLI installed afterwards (winget adds it
// to the user PATH) stays invisible until every app restarts. On Windows, add the PATH entries saved in
// the registry, so a fresh install works at once.

let cachedPath;

export function hubPath() {
  cachedPath ??= buildHubPath({
    current: process.env[pathKey()] || "",
    home: realHome(),
    saved: process.platform === "win32"
      ? [
          readRegistryPath("HKCU\\Environment"),
          readRegistryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
        ]
      : [],
  });
  return cachedPath;
}

function readRegistryPath(key) {
  // By its full path: a bare name is first looked for in the current folder, which can be any project.
  const reg = win32.join(envValue(process.env, "SystemRoot") || "C:\\Windows", "System32", "reg.exe");
  const r = spawnSync(reg, ["query", key, "/v", "Path"], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return "";
  const m = r.stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im);
  return m ? m[1].trim() : "";
}

const commandCache = new Map();

export function clearCommandCache() {
  commandCache.clear();
  cachedPath = undefined;
}

/** True when `command` resolves on the hub's PATH. */
export function commandExists(command, options) {
  if (!options && commandCache.has(command)) return commandCache.get(command);
  const platform = options?.platform ?? process.platform;
  const env = { ...process.env, ...(options?.env ?? {}) };
  let path = options?.path;
  if (path === undefined) {
    if (!options || (platform !== "win32" && !options.env)) path = hubPath();
    else if (platform === "win32") path = env[pathKey(env, platform)] || "";
    else path = buildHubPath({ current: options.env.PATH || "", platform, env: options.env });
  }
  const found = findCommand(command, { env, platform, path }) !== undefined;
  if (!options) commandCache.set(command, found);
  return found;
}
