import { parse as parseToml } from "smol-toml";
import { isDeepStrictEqual } from "node:util";
import {
  deepClone, eolOf, hasAgentHubEnvMarker, isPlainObject,
  looksLikeHubRoot, sameRootPath, serverRootFromArgs, serverPath, sameUnmanaged,
} from "./utils.js";

const REQUIRED_ENV_VARS = [
  "AGENT_HUB_DEPTH",
  "AGENT_HUB_SCOPE",
  "AGENT_HUB_PARENT_CALL",
  "AGENT_HUB_READ_ONLY",
  "AGENT_HUB_EDIT_TOKEN",
  "AGENT_HUB_WORKSPACE_ROOT",
  "AGENT_HUB_STATE_DIR",
  "AGENT_HUB_CONFIG",
  "AGENT_HUB_SUB_HELPER",
];
const MANAGED_PATH = ["mcp_servers", "agent-hub"];
const ENV_PATH = [...MANAGED_PATH, "env"];

function plainTomlValue(value) {
  if (Array.isArray(value)) return value.map(plainTomlValue);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === null || prototype === Object.prototype) {
      const output = {};
      for (const [key, item] of Object.entries(value)) output[key] = plainTomlValue(item);
      return output;
    }
  }
  return value;
}

function parseSafe(text, path) {
  let value;
  try {
    value = text.trim() === "" ? {} : parseToml(text);
  } catch {
    // Keep parser snippets out of errors because they can quote private values.
    throw new Error(`Invalid TOML in ${path}`);
  }
  if (!isPlainObject(value)) throw new Error(`Expected a TOML table in ${path}`);
  return plainTomlValue(value);
}

function pathStartsWith(path, prefix) {
  return path.length >= prefix.length && prefix.every((part, index) => path[index] === part);
}

function pathEquals(path, expected) {
  return path.length === expected.length && expected.every((part, index) => path[index] === part);
}

function isManagedEntry(entry, context) {
  if (!isPlainObject(entry) || typeof entry.command !== "string" || entry.command.trim() === "") {
    return false;
  }
  if (entry.env !== undefined && !isPlainObject(entry.env)) return false;
  const argsRoot = serverRootFromArgs(entry.args);
  if (argsRoot === null) return false;
  const env = isPlainObject(entry.env) ? entry.env : {};
  if (env.AGENT_HUB_CALLER !== undefined && env.AGENT_HUB_CALLER !== "codex") return false;
  if (hasAgentHubEnvMarker(env, "codex")) return true;
  if (sameRootPath(argsRoot, context.root)) return true;
  const knownRoots = Array.isArray(context.knownRoots) ? context.knownRoots : [];
  if (knownRoots.some(candidate => sameRootPath(argsRoot, candidate))) return true;
  return looksLikeHubRoot(argsRoot);
}

function normalizeConfig(config, context) {
  const copy = deepClone(config);
  if (!isPlainObject(copy.mcp_servers)) return copy;
  if (Object.hasOwn(copy.mcp_servers, "agent-hub") &&
      isManagedEntry(copy.mcp_servers["agent-hub"], context)) {
    delete copy.mcp_servers["agent-hub"];
  }
  if (Object.keys(copy.mcp_servers).length === 0) delete copy.mcp_servers;
  return copy;
}

function tomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function tomlValue(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Unsupported non-finite TOML number");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    return `{ ${entries.map(([key, item]) => `${tomlKey(key)} = ${tomlValue(item)}`).join(", ")} }`;
  }
  throw new Error("Unsupported TOML value");
}

function buildEntry({ existing, root, nodeCommand, projectsDir }) {
  const desired = isPlainObject(existing) ? deepClone(existing) : {};
  desired.command = nodeCommand;
  desired.args = [serverPath(root)];
  const env = isPlainObject(desired.env) ? deepClone(desired.env) : {};
  env.AGENT_HUB_CALLER = "codex";
  if (projectsDir !== undefined) env.AGENT_HUB_PROJECTS_DIR = projectsDir;
  desired.env = env;
  const existingVars = Array.isArray(desired.env_vars)
    ? desired.env_vars.filter(value => typeof value === "string")
    : [];
  desired.env_vars = [...existingVars];
  for (const name of REQUIRED_ENV_VARS) {
    if (!desired.env_vars.includes(name)) desired.env_vars.push(name);
  }
  desired.tool_timeout_sec = 900;
  return desired;
}

function buildBlock(entry) {
  const lines = ["[mcp_servers.agent-hub]"];
  for (const [key, value] of Object.entries(entry)) {
    lines.push(`${tomlKey(key)} = ${tomlValue(value)}`);
  }
  return lines.join("\n") + "\n";
}

function parseKeyComponent(text, start, end) {
  let index = start;
  const first = text[index];
  if (first === '"') {
    index++;
    let value = "";
    let closed = false;
    while (index < end) {
      const ch = text[index];
      if (ch === "\\") {
        index++;
        if (index >= end) return null;
        const esc = text[index++];
        const simple = {
          b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\",
        };
        if (Object.hasOwn(simple, esc)) value += simple[esc];
        else if (esc === "u" || esc === "U") {
          const length = esc === "u" ? 4 : 8;
          const hex = text.slice(index, index + length);
          if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(hex)) return null;
          const codePoint = Number.parseInt(hex, 16);
          if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) return null;
          value += String.fromCodePoint(codePoint);
          index += length;
        } else {
          return null;
        }
      } else if (ch === '"') {
        index++;
        closed = true;
        break;
      } else {
        value += ch;
        index++;
      }
    }
    if (!closed) return null;
    return { value, end: index };
  }
  if (first === "'") {
    const close = text.indexOf("'", start + 1);
    if (close < 0 || close >= end) return null;
    return { value: text.slice(start + 1, close), end: close + 1 };
  }
  const match = /^[A-Za-z0-9_-]+/.exec(text.slice(start, end));
  if (!match) return null;
  return { value: match[0], end: start + match[0].length };
}

function parseKeyPath(text, start, end) {
  const parts = [];
  let index = start;
  while (index < end) {
    while (index < end && (text[index] === " " || text[index] === "\t")) index++;
    if (index >= end) return null;
    const component = parseKeyComponent(text, index, end);
    if (!component) return null;
    parts.push(component.value);
    index = component.end;
    while (index < end && (text[index] === " " || text[index] === "\t")) index++;
    if (index >= end) break;
    if (text[index] !== ".") return null;
    index++;
  }
  return parts.length > 0 ? parts : null;
}

function parseHeaderLine(line) {
  let index = 0;
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index++;
  if (line[index] !== "[") return null;
  const isArray = line[index + 1] === "[";
  index += isArray ? 2 : 1;
  const contentStart = index;
  let quote = null;
  for (; index < line.length; index++) {
    const ch = line[index];
    if (quote === '"') {
      if (ch === "\\") {
        index++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "]" && (!isArray || line[index + 1] === "]")) {
      const closeLength = isArray ? 2 : 1;
      if (!/^[ \t]*(?:#.*)?$/.test(line.slice(index + closeLength))) return null;
      const path = parseKeyPath(line, contentStart, index);
      if (!path) return null;
      return { path, isArray };
    }
  }
  return null;
}

function scanTomlString(text, start) {
  const quote = text[start];
  if (quote === '"') {
    if (text.startsWith('"""', start)) {
      let index = start + 3;
      while (index < text.length) {
        if (text[index] === "\\") {
          index += 2;
          continue;
        }
        if (text.startsWith('"""', index)) {
          index += 3;
          while (text[index] === '"') index++;
          return index;
        }
        index++;
      }
      return -1;
    }
    let index = start + 1;
    while (index < text.length) {
      if (text[index] === "\\") {
        index += 2;
        continue;
      }
      if (text[index] === '"') return index + 1;
      if (text[index] === "\n" || text[index] === "\r") return -1;
      index++;
    }
    return -1;
  }
  if (text.startsWith("'''", start)) {
    const close = text.indexOf("'''", start + 3);
    return close < 0 ? -1 : close + 3;
  }
  const close = text.indexOf("'", start + 1);
  if (close < 0) return -1;
  if (/[\r\n]/.test(text.slice(start + 1, close))) return -1;
  return close + 1;
}

function scanTomlValue(text, start) {
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      index++;
      continue;
    }
    if (ch === "#") {
      while (index < text.length && text[index] !== "\n") index++;
      continue;
    }
    break;
  }
  const valueStart = index;
  if (index >= text.length) return { valueStart, valueEnd: index, nextOffset: text.length };
  const first = text[index];
  if (first === '"' || first === "'") {
    const end = scanTomlString(text, index);
    if (end < 0) return null;
    index = end;
  } else if (first === "[" || first === "{") {
    const stack = [first === "[" ? "]" : "}"];
    index++;
    while (index < text.length && stack.length > 0) {
      const ch = text[index];
      if (ch === '"' || ch === "'") {
        const end = scanTomlString(text, index);
        if (end < 0) return null;
        index = end;
        continue;
      }
      if (ch === "#") {
        while (index < text.length && text[index] !== "\n") index++;
        continue;
      }
      if (ch === "[" || ch === "{") {
        stack.push(ch === "[" ? "]" : "}");
        index++;
        continue;
      }
      if (ch === "]" || ch === "}") {
        if (stack[stack.length - 1] !== ch) return null;
        stack.pop();
        index++;
        continue;
      }
      index++;
    }
    if (stack.length > 0) return null;
  } else {
    while (index < text.length && !/[ \t\r\n#,\]}]/.test(text[index])) index++;
  }
  const valueEnd = index;
  let next = index;
  while (next < text.length && (text[next] === " " || text[next] === "\t" || text[next] === "\r")) next++;
  if (text[next] === "#") {
    while (next < text.length && text[next] !== "\n") next++;
  }
  if (next < text.length && text[next] !== "\n") {
    while (next < text.length && text[next] !== "\n") next++;
  }
  if (text[next] === "\n") next++;
  return { valueStart, valueEnd, nextOffset: next };
}

function findTopLevelEquals(line, start) {
  let quote = null;
  for (let index = start; index < line.length; index++) {
    const ch = line[index];
    if (quote === '"') {
      if (ch === "\\") {
        index++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return -1;
    if (ch === "=") return index;
  }
  return -1;
}

function scanToml(text) {
  const headers = [];
  const statements = [];
  let current = null;
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const lineLimit = newline < 0 ? text.length : newline;
    let line = text.slice(offset, lineLimit);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const nextOffset = newline < 0 ? text.length : newline + 1;
    let start = 0;
    while (start < line.length && (line[start] === " " || line[start] === "\t")) start++;
    if (start === line.length || line[start] === "#") {
      offset = nextOffset;
      continue;
    }
    if (line[start] === "[") {
      const header = parseHeaderLine(line);
      if (header) {
        if (current) current.rawEnd = offset;
        current = { ...header, start: offset, bodyStart: nextOffset, rawEnd: text.length, contentEnd: nextOffset };
        headers.push(current);
        offset = nextOffset;
        continue;
      }
    }
    const equals = findTopLevelEquals(line, start);
    if (equals < 0) {
      offset = nextOffset;
      continue;
    }
    const keyPath = parseKeyPath(line, start, equals);
    if (!keyPath) {
      offset = nextOffset;
      continue;
    }
    const value = scanTomlValue(text, offset + equals + 1);
    if (!value) throw new Error("Unsupported TOML value layout");
    const statement = {
      header: current,
      keyPath,
      start: offset,
      end: value.nextOffset,
      valueStart: value.valueStart,
      valueEnd: value.valueEnd,
    };
    statements.push(statement);
    if (current) current.contentEnd = value.nextOffset;
    offset = value.nextOffset;
  }
  if (current) current.rawEnd = text.length;
  for (const header of headers) {
    if (header.contentEnd < header.bodyStart) header.contentEnd = header.bodyStart;
    if (header.contentEnd > header.rawEnd) header.contentEnd = header.rawEnd;
  }
  return { headers, statements };
}

function statementFor(statements, header, keyPath) {
  return statements.find(statement =>
    statement.header === header && isDeepStrictEqual(statement.keyPath, keyPath)) ?? null;
}

function addReplacement(mods, statement, value) {
  mods.push({
    start: statement.valueStart,
    end: statement.valueEnd,
    replacement: tomlValue(value),
  });
}

function applyMods(text, mods) {
  const ordered = [...mods].sort((a, b) => b.start - a.start || b.end - a.end);
  let next = text;
  let previousStart = Infinity;
  for (const mod of ordered) {
    if (mod.end > previousStart) throw new Error("Unsupported overlapping TOML edits");
    next = next.slice(0, mod.start) + mod.replacement + next.slice(mod.end);
    previousStart = mod.start;
  }
  return next;
}

function addInsertion(insertions, header, line, eol) {
  if (!insertions.has(header)) insertions.set(header, []);
  insertions.get(header).push(line);
}

function appendTable(text, block, eol) {
  const converted = block.replaceAll("\n", eol);
  if (text === "") return converted;
  if (/(?:\r?\n){2}$/.test(text)) return text + converted;
  if (/(?:\r?\n)$/.test(text)) return text + eol + converted;
  return text + eol + eol + converted;
}

function removeTable(text, span) {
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

function patchBaseTable(text, existing, desired, structure, eol) {
  const { headers, statements } = structure;
  const base = headers.find(header => pathEquals(header.path, MANAGED_PATH));
  if (!base) throw new Error("Unsupported TOML layout for mcp_servers.agent-hub");
  const mods = [];
  const insertions = new Map();
  const baseStatements = statements.filter(statement => statement.header === base);
  for (const key of ["command", "args", "tool_timeout_sec"]) {
    const statement = statementFor(statements, base, [key]);
    const unchanged = isDeepStrictEqual(existing[key], desired[key]);
    if (statement) {
      if (!unchanged) addReplacement(mods, statement, desired[key]);
    } else {
      addInsertion(insertions, base, `${tomlKey(key)} = ${tomlValue(desired[key])}`, eol);
    }
  }
  const envVarsStatement = statementFor(statements, base, ["env_vars"]);
  const envVarsUnchanged = isDeepStrictEqual(existing.env_vars, desired.env_vars);
  if (envVarsStatement) {
    if (!envVarsUnchanged) addReplacement(mods, envVarsStatement, desired.env_vars);
  } else {
    addInsertion(insertions, base, `env_vars = ${tomlValue(desired.env_vars)}`, eol);
  }
  const envSection = headers.find(header => pathEquals(header.path, ENV_PATH));
  const inlineEnv = statementFor(statements, base, ["env"]);
  const dottedEnv = baseStatements.filter(statement =>
    statement.keyPath.length > 1 && statement.keyPath[0] === "env");
  const existingEnv = isPlainObject(existing.env) ? existing.env : {};
  if (envSection) {
    const envStatements = statements.filter(statement => statement.header === envSection);
    for (const [key, value] of Object.entries(desired.env)) {
      const unchanged = isDeepStrictEqual(existingEnv[key], value);
      if (unchanged) continue;
      const statement = statementFor(statements, envSection, [key]);
      if (statement) {
        addReplacement(mods, statement, value);
      } else {
        addInsertion(insertions, envSection, `${tomlKey(key)} = ${tomlValue(value)}`, eol);
      }
    }
    if (dottedEnv.length > 0 || inlineEnv) {
      throw new Error("Unsupported TOML layout for mcp_servers.agent-hub");
    }
  } else if (inlineEnv && dottedEnv.length === 0) {
    const unchanged = isDeepStrictEqual(existing.env, desired.env);
    if (!unchanged) addReplacement(mods, inlineEnv, desired.env);
  } else if (dottedEnv.length > 0) {
    for (const [key, value] of Object.entries(desired.env)) {
      const unchanged = isDeepStrictEqual(existingEnv[key], value);
      if (unchanged) continue;
      const statement = statementFor(statements, base, ["env", key]);
      if (statement) {
        addReplacement(mods, statement, value);
      } else {
        addInsertion(insertions, base, `env.${tomlKey(key)} = ${tomlValue(value)}`, eol);
      }
    }
  } else {
    addInsertion(insertions, base, `env = ${tomlValue(desired.env)}`, eol);
  }
  const allMods = [...mods];
  for (const [header, lines] of insertions) {
    if (lines.length === 0) continue;
    const offset = header.contentEnd;
    const prefix = offset > 0 && text[offset - 1] !== "\n" ? eol : "";
    allMods.push({
      start: offset,
      end: offset,
      replacement: prefix + lines.join(eol) + eol,
    });
  }
  return { text: applyMods(text, allMods) };
}

export function collectManagedCodexRoots(text, { path, root, knownRoots = [] }) {
  let config;
  try {
    config = parseSafe(text, path);
  } catch {
    return [];
  }
  if (!isPlainObject(config.mcp_servers)) return [];
  const entry = config.mcp_servers["agent-hub"];
  if (!isManagedEntry(entry, { root, knownRoots })) return [];
  const argsRoot = serverRootFromArgs(entry.args);
  return argsRoot ? [argsRoot] : [];
}

export function createTomlCodexTransform({
  path, root, knownRoots, nodeCommand, projectsDir, uninstall, id, report,
}) {
  const context = { root, knownRoots };
  const transform = text => {
    const before = parseSafe(text, path);
    if (before.mcp_servers !== undefined && !isPlainObject(before.mcp_servers)) {
      throw new Error(`Expected an mcp_servers table in ${path}`);
    }
    const exists = before.mcp_servers !== undefined && Object.hasOwn(before.mcp_servers, "agent-hub");
    const existing = exists ? before.mcp_servers["agent-hub"] : undefined;
    if (exists && !isManagedEntry(existing, context)) {
      report?.(id, `skipped MCP registration "agent-hub": not managed by agent-hub`);
      return text;
    }
    if (uninstall && !exists) return text;
    if (uninstall) {
      const structure = scanToml(text);
      const managedSections = structure.headers
        .filter(header => pathStartsWith(header.path, MANAGED_PATH))
        .map(header => ({ start: header.start, end: header.contentEnd }));
      const rootStatements = structure.statements
        .filter(statement => !statement.header && pathStartsWith(statement.keyPath, MANAGED_PATH))
        .map(statement => ({ start: statement.start, end: statement.end }));
      const spans = [...managedSections, ...rootStatements].sort((a, b) => b.start - a.start);
      if (spans.length === 0) {
        throw new Error(`Unsupported TOML layout for mcp_servers.agent-hub in ${path}`);
      }
      let next = text;
      for (const span of spans) {
        next = removeTable(next, span);
      }
      const after = parseSafe(next, path);
      if (isPlainObject(after.mcp_servers) && Object.hasOwn(after.mcp_servers, "agent-hub")) {
        throw new Error(`Failed to remove managed MCP registration in ${path}`);
      }
      sameUnmanaged(before, after, config => normalizeConfig(config, context), path);
      return next;
    }
    const desired = buildEntry({ existing, root, nodeCommand, projectsDir });
    if (exists && isDeepStrictEqual(existing, desired)) return text;
    const eol = eolOf(text);
    let next;
    if (!exists) {
      next = appendTable(text, buildBlock(desired), eol);
    } else {
      const structure = scanToml(text);
      next = patchBaseTable(text, existing, desired, structure, eol).text;
    }
    const after = parseSafe(next, path);
    const entry = after.mcp_servers?.["agent-hub"];
    if (!isManagedEntry(entry, context) ||
        !isDeepStrictEqual(entry, desired) ||
        entry.command !== nodeCommand ||
        !isDeepStrictEqual(entry.args, [serverPath(root)]) ||
        entry.env.AGENT_HUB_CALLER !== "codex" ||
        !REQUIRED_ENV_VARS.every(name => entry.env_vars.includes(name)) ||
        (projectsDir !== undefined && entry.env.AGENT_HUB_PROJECTS_DIR !== projectsDir)) {
      throw new Error(`Failed to install managed MCP registration in ${path}`);
    }
    sameUnmanaged(before, after, config => normalizeConfig(config, context), path);
    return next;
  };
  // A byte order mark would hide the first line from the scanner.
  return text => (text.startsWith("\uFEFF") ? "\uFEFF" + transform(text.slice(1)) : transform(text));
}
