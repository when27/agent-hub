import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function slashPath(value) {
  return String(value).replaceAll("\\", "/");
}

export function serverPath(root) {
  return slashPath(join(root, "src", "server.js"));
}

export function deepClone(value) {
  return structuredClone(value);
}

export function eolOf(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function parseJsonObject(text, path) {
  let value;
  try {
    value = JSON.parse(text.trim() || "{}"); // trim also removes a byte order mark, which Windows programs like to add
  } catch {
    // Do not repeat parser messages, which can quote private configuration values.
    throw new Error(`Invalid JSON in ${path}`);
  }
  if (!isPlainObject(value)) throw new Error(`Expected a JSON object in ${path}`);
  return value;
}

export function stringifyJson(value) {
  return JSON.stringify(value, null, 2) + "\n";
}

export function sameUnmanaged(before, after, normalize, path) {
  if (!isDeepStrictEqual(normalize(before), normalize(after))) {
    throw new Error(`Refusing to change unrelated settings in ${path}`);
  }
}

export function normalizeRootPath(value) {
  let normalized = slashPath(value).replace(/\/+$/, "");
  if (normalized === "") normalized = "/";
  return normalized;
}

export function sameRootPath(left, right) {
  const a = normalizeRootPath(left);
  const b = normalizeRootPath(right);
  if (a === b) return true;
  const windowsPath = value => /^[A-Za-z]:\//.test(value) || value.startsWith("//");
  return windowsPath(a) && windowsPath(b) && a.toLowerCase() === b.toLowerCase();
}

export function isAbsolutePathLike(value) {
  if (typeof value !== "string") return false;
  const normalized = slashPath(value);
  return normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
}

export function serverRootFromArgs(args) {
  if (!Array.isArray(args)) return null;
  let found = null;
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    const normalized = slashPath(arg);
    const match = /^(.*)\/src\/server\.js$/.exec(normalized);
    if (!match) continue;
    if (!match[1] || !isAbsolutePathLike(match[1])) return null;
    if (found !== null) return null;
    found = match[1];
  }
  return found;
}

export function hasAgentHubEnvMarker(env, caller) {
  if (!isPlainObject(env)) return false;
  if (env.AGENT_HUB_CALLER !== undefined) return env.AGENT_HUB_CALLER === caller;
  return Object.keys(env).some(key => key.startsWith("AGENT_HUB_"));
}

export function looksLikeHubRoot(rootPath) {
  if (typeof rootPath !== "string" || rootPath === "" || rootPath.includes("\0")) return false;
  try {
    const file = join(rootPath, "package.json");
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (isPlainObject(parsed) && parsed.name === "agent-hub") return true;
    }
  } catch {
    // Fall through to checking the hub files.
  }
  try {
    const isFile = path => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    };
    if (!isFile(join(rootPath, "bin", "skill-hook.js"))) return false;
    if (isFile(join(rootPath, "src", "skill-hooks.js"))) return true;
    return isFile(join(rootPath, "src", "server.js")) &&
      (isFile(join(rootPath, "dsh", "skills.js")) ||
       isFile(join(rootPath, "dsh", "helper-skills.js")));
  } catch {
    return false;
  }
}

export function isManagedMcpEntry(entry, { caller, root, knownRoots = [] }) {
  if (!isPlainObject(entry) || typeof entry.command !== "string" || entry.command.trim() === "") {
    return false;
  }
  if (entry.env !== undefined && !isPlainObject(entry.env)) return false;
  const argsRoot = serverRootFromArgs(entry.args);
  if (argsRoot === null) return false;
  const env = isPlainObject(entry.env) ? entry.env : {};
  if (env.AGENT_HUB_CALLER !== undefined && env.AGENT_HUB_CALLER !== caller) return false;
  if (hasAgentHubEnvMarker(env, caller)) return true;
  if (sameRootPath(argsRoot, root)) return true;
  if (knownRoots.some(candidate => sameRootPath(argsRoot, candidate))) return true;
  return looksLikeHubRoot(argsRoot);
}

export function removeSpan(text, span) {
  const eol = eolOf(text);
  let left = text.slice(0, span.start);
  let right = text.slice(span.end);
  if (!left && !right) return "";
  if (!right) return left.replace(/(?:\r?\n)+$/, left ? eol : "");
  const leftMatch = left.match(/(?:\r?\n)+$/)?.[0] ?? "";
  const rightMatch = right.match(/^(?:\r?\n)+/)?.[0] ?? "";
  const leftCount = (leftMatch.match(/\n/g) ?? []).length;
  const rightCount = (rightMatch.match(/\n/g) ?? []).length;
  if (leftCount + rightCount > 2) {
    left = left.slice(0, left.length - leftMatch.length);
    right = right.slice(rightMatch.length);
    if (!left) return right;
    if (!right) return left + eol;
    return left + eol.repeat(2) + right;
  }
  return left + right;
}

export function applyMods(text, mods, label) {
  const ordered = [...mods].sort((a, b) => b.start - a.start || b.end - a.end);
  let next = text;
  let previousStart = Infinity;
  for (const mod of ordered) {
    if (mod.end > previousStart) throw new Error(`Unsupported overlapping ${label} edits`);
    if (mod.replacement === "") next = removeSpan(next, mod);
    else next = next.slice(0, mod.start) + mod.replacement + next.slice(mod.end);
    previousStart = mod.start;
  }
  return next;
}

export function appendBlock(text, block) {
  const eol = eolOf(text);
  const converted = block.replaceAll("\n", eol);
  if (text === "") return converted;
  if (/(?:\r?\n){2}$/.test(text)) return text + converted;
  if (/(?:\r?\n)$/.test(text)) return text + eol + converted;
  return text + eol.repeat(2) + converted;
}
