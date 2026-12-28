// Pure PATH construction shared by config.js and filesystem-only lookups. This module
// deliberately imports no config or updater code so small installed utilities can load it alone.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export function pathKey(env = process.env, platform = process.platform) {
  // Elsewhere PATH and path are two different variables; only Windows ignores the case.
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
}

export function envValue(env, name, platform = process.platform) {
  if (!env) return undefined;
  const wanted = platform === "win32" ? name.toUpperCase() : name;
  const key = Object.keys(env).find((item) => (platform === "win32" ? item.toUpperCase() : item) === wanted);
  return key === undefined ? undefined : env[key];
}

export function buildHubPath({
  current = "",
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execPath = process.execPath,
  exists = existsSync,
  saved = [],
} = {}) {
  const delimiter = platform === "win32" ? ";" : ":";
  const paths = platform === "win32" ? win32 : posix;
  const normalize = (value) => {
    const trimmed = String(value).replace(/[\\/]+$/, "");
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const output = [];
  const seen = new Set();
  const append = (value, { onlyIfExists = true } = {}) => {
    if (typeof value !== "string" || value === "") return;
    const key = normalize(value);
    if (!key || seen.has(key)) return;
    if (onlyIfExists && !exists(value)) return;
    seen.add(key);
    output.push(value);
  };
  for (const entry of String(current).split(delimiter)) {
    if (entry) append(entry, { onlyIfExists: false });
  }
  for (const raw of saved) {
    for (const piece of String(raw ?? "").split(delimiter)) {
      const expanded = piece.trim().replace(/%([^%]+)%/g, (all, name) => envValue(env, name, platform) ?? all);
      if (expanded) append(expanded, { onlyIfExists: false });
    }
  }
  if (platform === "win32") {
    const localAppData = envValue(env, "LOCALAPPDATA", platform);
    const userProfile = envValue(env, "USERPROFILE", platform);
    if (localAppData) {
      append(paths.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"));
      append(paths.join(localAppData, "Microsoft", "WinGet", "Links"));
      append(paths.join(localAppData, "agy", "bin"));
    }
    if (userProfile) append(paths.join(userProfile, ".local", "bin"));
  } else {
    append(paths.join(home, ".local", "bin"));
    append("/opt/homebrew/bin");
    append("/usr/local/bin");
    append(paths.join(home, ".agent-hub", "bin"));
  }
  if (execPath) append(paths.dirname(execPath), { onlyIfExists: false });
  return output.join(delimiter);
}
