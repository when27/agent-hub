// Finds the Claude Code that the Claude desktop app keeps for itself. It is often newer than the `claude` command,
// and every Claude Code only knows the models of its own release, so the model list asks both.
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

const VERSION = /^\d+\.\d+\.\d+$/;
const MAX_FOLDERS = 50; // per level; an app keeps two or three versions

/** Whether version `a` ("2.1.355") is newer than `b`. */
export function isNewerVersion(a, b) {
  return a.localeCompare(b, "en", { numeric: true }) > 0;
}

function folders(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).slice(0, MAX_FOLDERS).map((entry) => entry.name);
  } catch {
    return []; // no such app here
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The folders that hold one folder per version. A relative path would lead into the current project, so it counts as none. */
function versionRoots(platform, env, home) {
  const inside = (base, ...parts) => (typeof base === "string" && isAbsolute(base) ? [join(base, ...parts)] : []);
  if (platform === "win32") {
    return [
      ...inside(env.LOCALAPPDATA, "Claude-Data").flatMap((store) => folders(store).map((name) => join(store, name, "claude-code"))),
      ...inside(env.APPDATA, "Claude", "claude-code"),
    ];
  }
  if (platform === "darwin") return inside(home ?? homeFolder(), "Library", "Application Support", "Claude", "claude-code");
  return [];
}

function homeFolder() {
  try {
    return homedir();
  } catch {
    return ""; // an account without a home folder
  }
}

/** The newest Claude Code of the Claude app as a full path, or null. */
export function findClaudeAppCommand({ platform = process.platform, env = process.env, home } = {}) {
  const program = platform === "win32" ? "claude.exe" : "claude";
  const found = [];
  for (const root of versionRoots(platform, env, home)) {
    for (const version of folders(root).filter((name) => VERSION.test(name))) {
      const base = join(root, version);
      const places = [base, ...folders(base).map((name) => join(base, name)), join(base, "claude.app", "Contents", "MacOS")];
      const path = places.map((place) => join(place, program)).find(isFile);
      if (path) found.push({ version, path });
    }
  }
  // Set by Claude Code for the programs it starts. It helps where the app keeps its copy in another folder.
  const own = env.CLAUDE_CODE_EXECPATH;
  if (typeof own === "string" && isAbsolute(own) && basename(own).toLowerCase() === program) {
    const version = own.split(/[\\/]/).findLast((part) => VERSION.test(part));
    if (version && isFile(own)) found.push({ version, path: own });
  }
  return found.reduce((best, one) => (best && !isNewerVersion(one.version, best.version) ? best : one), null)?.path ?? null;
}
