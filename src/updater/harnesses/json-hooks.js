import { spawnSync } from "node:child_process";
import { join, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  deepClone, isAbsolutePathLike, isPlainObject, looksLikeHubRoot, parseJsonObject,
  sameRootPath, sameUnmanaged, slashPath, stringifyJson,
} from "./utils.js";

export const HOOK_MARKER = "--agent-hub-managed";
// Searches, reads and hub calls, which the reminder counts (src/lookup-reminder.js). Other tools start no hook.
const LOOKUP_TOOLS = "^(Read|Grep|Glob|Bash|PowerShell|mcp__agent[-_]hub__.*)$";
const MANAGED_EVENTS = Object.freeze(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"]);

function rootList(knownRoots) {
  if (knownRoots instanceof Set) return [...knownRoots];
  return Array.isArray(knownRoots) ? knownRoots : [];
}

function validateHookToken(value, label, platform) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Invalid ${label} for hook command`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Unsafe characters in ${label} for hook command`);
  }
  if (platform === "win32" && /["%!$`]/.test(value)) {
    throw new Error(`Unsafe characters in ${label} for hook command`);
  }
}

export function validateHookInputs({ root, nodeCommand, platform = process.platform }) {
  validateHookToken(root, "root path", platform);
  validateHookToken(nodeCommand, "nodeCommand", platform);
}

function shellQuote(value, platform) {
  if (platform === "win32") return `"${value}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// cmd, PowerShell and Git Bash all accept these without quotes, letters of every language included.
const WINDOWS_SAFE_PATH = /^[\p{L}\p{M}\p{N}_.:/~-]+$/u;
const shortPathCache = new Map();

export function windowsShortPath(path) {
  if (process.platform !== "win32") return null;
  if (shortPathCache.has(path)) return shortPathCache.get(path);
  let result = null;
  try {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const command = win32.join(systemRoot, "System32", "cmd.exe");
    const child = spawnSync(command, ["/u", "/d", "/c", `for %I in ("${path}") do @echo %~sI`], {
      encoding: "utf16le",
      windowsHide: true,
      timeout: 5000,
      windowsVerbatimArguments: true,
    });
    if (child.status === 0 && typeof child.stdout === "string") {
      const lines = child.stdout
        .replace(/^\uFEFF/, "")
        .replace(/\r/g, "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const candidate = lines.at(-1);
      if (candidate) result = candidate;
    }
  } catch {
    // Fall back to the quoted form below.
  }
  shortPathCache.set(path, result);
  return result;
}

function hookExecutable({ nodeCommand, platform, shortPath }) {
  if (/^[A-Za-z0-9_.-]+$/.test(nodeCommand)) return nodeCommand;
  if (platform !== "win32") return shellQuote(nodeCommand, platform);
  const slashed = slashPath(nodeCommand);
  const absolute = win32.isAbsolute(slashed) || /^[A-Za-z]:\//.test(slashed) || slashed.startsWith("//");
  if (absolute && WINDOWS_SAFE_PATH.test(slashed)) return slashed;
  if (absolute) {
    const resolved = typeof shortPath === "function" ? shortPath(nodeCommand) : null;
    const candidate = typeof resolved === "string" ? slashPath(resolved) : "";
    const candidateAbsolute = candidate && (
      win32.isAbsolute(candidate) || /^[A-Za-z]:\//.test(candidate) || candidate.startsWith("//"));
    if (candidateAbsolute && WINDOWS_SAFE_PATH.test(candidate)) return candidate;
  }
  return null; // Windows fallback where a quoted executable does not work.
}

// Characters tested in cmd and Windows PowerShell with the WINDOWS_CALL line:
// ^ is doubled by call, & can lose its PowerShell quotes, and these Unicode
// double quotes end a PowerShell string. % ! $ ` " are already refused on Windows.
const CURLY_QUOTES = /[\u201c-\u201e]/;
const WINDOWS_FALLBACK_UNSAFE = /[&^\u201c-\u201e]/;
// Windows PowerShell drops the quotes of a path without a space, and cmd then ends the program's name at one of these.
const CUTS_PROGRAM_NAME = /[;,=(]/;
// A bare name is safe here: cmd and PowerShell both start the real one, also when the opened project has a cmd.bat.
const WINDOWS_CALL = "cmd /d /c call";

const POWERSHELL_CALL = /^\S+\/powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/i;
// Every quote inside is doubled, also the curly ones that PowerShell takes for the same.
const QUOTED = "'((?:[^'\\u2018-\\u201b]|(?:['\\u2018-\\u201b]){2})+)'";
const ENCODED_SCRIPT = new RegExp(`^& ${QUOTED} ${QUOTED} ${HOOK_MARKER}; exit \\$LASTEXITCODE$`);

function needsPowerShell(nodeCommand, script) {
  return WINDOWS_FALLBACK_UNSAFE.test(nodeCommand + script) || (!nodeCommand.includes(" ") && CUTS_PROGRAM_NAME.test(nodeCommand));
}

/** The command as Base64, which no shell can misread. It takes half a second longer to start, so only other paths need it. */
function powerShellCommand(nodeCommand, script) {
  const quote = (value) => `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  const text = `& ${quote(nodeCommand)} ${quote(script)} ${HOOK_MARKER}; exit $LASTEXITCODE`;
  const windows = slashPath(process.env.SystemRoot || "C:\\Windows");
  return `${windows}/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(text, "utf16le").toString("base64")}`;
}

export function buildHookHandler({
  root, nodeCommand, client = "codex", platform = process.platform, shortPath,
}) {
  validateHookInputs({ root, nodeCommand, platform });
  const script = slashPath(join(root, "bin", "skill-hook.js"));
  const executable = hookExecutable({
    nodeCommand,
    platform,
    shortPath: shortPath ?? windowsShortPath,
  });
  if (executable !== null && (platform !== "win32" || !CURLY_QUOTES.test(script))) {
    return {
      type: "command",
      command: `${executable} ${shellQuote(script, platform)} ${HOOK_MARKER}`,
      timeout: 10,
    };
  }
  if (client === "claude") {
    return { type: "command", command: nodeCommand, args: [script, HOOK_MARKER], timeout: 10 };
  }
  const command = needsPowerShell(nodeCommand, script)
    ? powerShellCommand(nodeCommand, script)
    : `${WINDOWS_CALL} ${shellQuote(nodeCommand, "win32")} ${shellQuote(script, "win32")} ${HOOK_MARKER}`;
  return { type: "command", command, timeout: 10 };
}

function tokenizeCommand(command) {
  if (typeof command !== "string" || /[\r\n]/.test(command)) return null;
  const tokens = [];
  let token = "";
  let started = false;
  let quote = null;
  let index = 0;
  while (index < command.length) {
    const ch = command[index];
    if (quote === null) {
      if (ch === " " || ch === "\t") {
        if (started) {
          tokens.push(token);
          token = "";
          started = false;
        }
        index++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        started = true;
        index++;
        continue;
      }
      if (ch === "\\") {
        if (index + 1 >= command.length) return null;
        token += command[index + 1];
        started = true;
        index += 2;
        continue;
      }
      if (/[;&|<>()`$]/.test(ch)) return null;
      token += ch;
      started = true;
      index++;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        index++;
        continue;
      }
      token += ch;
      index++;
      continue;
    }
    if (ch === '"') {
      quote = null;
      index++;
      continue;
    }
    if (ch === "$" || ch === "`") return null;
    if (ch === "\\") {
      if (command[index + 1] === '"') {
        token += '"';
        index += 2;
        continue;
      }
      token += ch;
      index++;
      continue;
    }
    token += ch;
    index++;
  }
  if (quote !== null) return null;
  if (started) tokens.push(token);
  return tokens;
}

function managedScriptRoot(script, marker, { root, knownRoots = [] }) {
  const normalized = slashPath(script);
  const match = /^(.*)\/bin\/skill-hook\.js$/.exec(normalized);
  if (!match || !isAbsolutePathLike(match[1])) return null;
  const candidateRoot = match[1];
  if (!marker &&
      !sameRootPath(candidateRoot, root) &&
      !rootList(knownRoots).some(item => sameRootPath(candidateRoot, item)) &&
      !looksLikeHubRoot(candidateRoot)) {
    return null;
  }
  return { root: candidateRoot, marker };
}

function parseManagedHookCommand(command, context) {
  const encoded = POWERSHELL_CALL.exec(command)?.[1];
  if (encoded) {
    const script = ENCODED_SCRIPT.exec(Buffer.from(encoded, "base64").toString("utf16le"))?.[2];
    return script ? managedScriptRoot(script.replace(/(['\u2018-\u201b])\1/g, "$1"), true, context) : null;
  }
  let tokens = tokenizeCommand(command);
  if (!tokens) return null;
  if (tokens.slice(0, 4).join(" ").toLowerCase() === WINDOWS_CALL) {
    tokens = tokens.slice(4);
  } else if (tokens[0]?.toLowerCase() === "call") {
    tokens = tokens.slice(1);
  }
  if (tokens.length < 2 || tokens[0] === "" || tokens[1] === "") return null;
  let marker = false;
  if (tokens.length === 3) {
    if (tokens[2] !== HOOK_MARKER) return null;
    marker = true;
  } else if (tokens.length !== 2) {
    return null;
  }
  return managedScriptRoot(tokens[1], marker, context);
}

function parseManagedHandler(handler, context) {
  if (!isPlainObject(handler) || handler.type !== "command" ||
      typeof handler.command !== "string" || handler.command.trim() === "") return null;
  if (handler.args === undefined) return parseManagedHookCommand(handler.command, context);
  if (!Array.isArray(handler.args) || !handler.args.every(arg => typeof arg === "string")) return null;
  let args = handler.args;
  let marker = false;
  if (args.length === 2 && args[1] === HOOK_MARKER) {
    marker = true;
    args = [args[0]];
  } else if (args.length !== 1) {
    return null;
  }
  if (args[0].trim() === "") return null;
  return managedScriptRoot(args[0], marker, context);
}

export function collectMarkedHookRoots(text, path) {
  let config;
  try {
    config = parseJsonObject(text, path);
  } catch {
    return [];
  }
  const roots = [];
  const visitHandler = handler => {
    const parsed = parseManagedHandler(handler, {});
    if (parsed?.marker) roots.push(parsed.root);
  };
  const visitGroups = groups => {
    if (!Array.isArray(groups)) return;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      group.hooks.forEach(visitHandler);
    }
  };
  if (isPlainObject(config.hooks)) {
    for (const groups of Object.values(config.hooks)) visitGroups(groups);
  }
  const antigravity = config["agent-hub-skills"];
  if (isPlainObject(antigravity)) {
    for (const handlers of Object.values(antigravity)) {
      if (Array.isArray(handlers)) handlers.forEach(visitHandler);
    }
  }
  return roots;
}

function isManagedHandler(handler, context) {
  return parseManagedHandler(handler, context) !== null;
}

function managedCountForEvent(config, event, context) {
  const groups = config?.hooks?.[event];
  if (!Array.isArray(groups)) return 0;
  let count = 0;
  for (const group of groups) {
    if (isPlainObject(group) && Array.isArray(group.hooks)) {
      count += group.hooks.filter(handler => isManagedHandler(handler, context)).length;
    }
  }
  return count;
}

function countManagedHooks(config, context) {
  return MANAGED_EVENTS.reduce((total, event) => total + managedCountForEvent(config, event, context), 0);
}

function normalizeHooks(config, context) {
  const copy = deepClone(config);
  if (!isPlainObject(copy.hooks)) return copy;
  for (const event of MANAGED_EVENTS) {
    if (!Array.isArray(copy.hooks[event])) continue;
    const groups = [];
    for (const group of copy.hooks[event]) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        groups.push(group);
        continue;
      }
      const foreign = group.hooks.filter(handler => !isManagedHandler(handler, context));
      if (foreign.length === group.hooks.length) {
        groups.push(group);
        continue;
      }
      if (foreign.length === 0) continue;
      const { hooks: _managed, ...rest } = group;
      groups.push({ ...rest, hooks: foreign });
    }
    if (groups.length === 0) delete copy.hooks[event];
    else copy.hooks[event] = groups;
  }
  if (Object.keys(copy.hooks).length === 0) delete copy.hooks;
  return copy;
}

function groupsWithHandler(groups, handler, uninstall, context, matcher) {
  const own = { ...(matcher ? { matcher } : {}), hooks: [deepClone(handler)] };
  const output = [];
  let inserted = false;
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      output.push(group);
      continue;
    }
    const foreign = group.hooks.filter(entry => !isManagedHandler(entry, context));
    const hadManaged = foreign.length !== group.hooks.length;
    if (!hadManaged) {
      output.push(group);
      continue;
    }
    const { hooks: _old, ...rest } = group;
    if (foreign.length > 0) output.push({ ...group, hooks: foreign });
    if (uninstall) continue;
    if (!inserted) {
      if (foreign.length === 0) {
        const { matcher: _matcher, ...unrestricted } = rest;
        output.push({ ...unrestricted, ...own });
      } else {
        output.push(own);
      }
      inserted = true;
    }
  }
  if (!uninstall && !inserted) output.push(own);
  return output;
}

function updateEvent(config, event, handler, uninstall, context, matcher) {
  const groups = config.hooks?.[event] ?? [];
  if (uninstall && managedCountForEvent(config, event, context) === 0) return;
  if (!uninstall && isDeepStrictEqual(groups, groupsWithHandler(groups, legacyHandler(handler), false, context, matcher))) return;
  const output = groupsWithHandler(groups, handler, uninstall, context, matcher);
  if (output.length === 0) {
    if (config.hooks !== undefined) delete config.hooks[event];
  } else {
    config.hooks ??= {};
    config.hooks[event] = output;
  }
}

function validateHookShape(config, path) {
  if (config.hooks !== undefined && !isPlainObject(config.hooks)) {
    throw new Error(`Expected a hooks object in ${path}`);
  }
  for (const event of MANAGED_EVENTS) {
    if (config.hooks?.[event] !== undefined && !Array.isArray(config.hooks[event])) {
      throw new Error(`Expected hooks.${event} to be an array in ${path}`);
    }
  }
}

// Changing even an equivalent command can invalidate a client's trust decision.
// Keep legacy spelling only when the event's whole registration is already correct.
function legacyHandler(handler) {
  if (Array.isArray(handler.args)) {
    return { ...handler, args: handler.args.slice(0, -1) };
  }
  return { ...handler, command: handler.command.slice(0, -HOOK_MARKER.length - 1) };
}

export function createJsonHooksTransform({
  path, root, nodeCommand, knownRoots, uninstall, id, report, platform, shortPath,
}) {
  const sessionHandler = buildHookHandler({ root, nodeCommand, client: id, platform, shortPath });
  const stopHandler = sessionHandler; // only a hook the harness waits for can ask the agent to go on
  // Claude Code hands over the text of a background hook one prompt late, so it has to wait for this one. Codex adds the
  // text to the running turn, and every changed hook there has to be trusted again.
  const promptHandler = id === "claude" ? sessionHandler : { ...sessionHandler, async: true };
  const context = { root, knownRoots };
  return text => {
    const before = parseJsonObject(text, path);
    validateHookShape(before, path);
    if (uninstall && countManagedHooks(before, context) === 0) return text;
    const parsed = deepClone(before);
    updateEvent(parsed, "SessionStart", sessionHandler, uninstall, context);
    updateEvent(parsed, "UserPromptSubmit", promptHandler, uninstall, context);
    updateEvent(parsed, "PostToolUse", promptHandler, uninstall, context, LOOKUP_TOOLS);
    updateEvent(parsed, "Stop", stopHandler, uninstall, context);
    if (isPlainObject(parsed.hooks) && Object.keys(parsed.hooks).length === 0) delete parsed.hooks;
    if (isDeepStrictEqual(before, parsed)) return text;
    sameUnmanaged(before, parsed, value => normalizeHooks(value, context), path);
    for (const event of MANAGED_EVENTS) {
      const count = managedCountForEvent(parsed, event, context);
      if (uninstall ? count !== 0 : count !== 1) {
        throw new Error(`Unexpected managed hook count in ${path}`);
      }
    }
    return stringifyJson(parsed);
  };
}

function antigravityValue(handler) {
  return {
    SessionStart: [deepClone(handler)],
    PreInvocation: [deepClone(handler)],
    Stop: [deepClone(handler)],
  };
}

function isManagedAntigravityValue(value, context) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  if (!keys.every(key => key === "SessionStart" || key === "PreInvocation" || key === "Stop")) return false;
  let count = 0;
  for (const key of keys) {
    const handlers = value[key];
    if (!Array.isArray(handlers)) return false;
    for (const handler of handlers) {
      if (!isManagedHandler(handler, context)) return false;
      count++;
    }
  }
  return count > 0;
}

function normalizeAntigravity(config) {
  const copy = deepClone(config);
  delete copy["agent-hub-skills"];
  return copy;
}

export function createAntigravityHooksTransform({
  path, root, nodeCommand, knownRoots, uninstall, id, report, platform, shortPath,
}) {
  const handler = buildHookHandler({ root, nodeCommand, client: id, platform, shortPath });
  const managedValue = antigravityValue(handler);
  const context = { root, knownRoots };
  return text => {
    const before = parseJsonObject(text, path);
    const hasKey = Object.hasOwn(before, "agent-hub-skills");
    if (hasKey && !isManagedAntigravityValue(before["agent-hub-skills"], context)) {
      report?.(id, 'skipped Antigravity hooks "agent-hub-skills": not managed by agent-hub');
      return text;
    }
    if (uninstall && !hasKey) return text;
    if (!uninstall && hasKey && (
      isDeepStrictEqual(before["agent-hub-skills"], managedValue) ||
      isDeepStrictEqual(before["agent-hub-skills"], antigravityValue(legacyHandler(handler)))
    )) return text;
    const parsed = deepClone(before);
    if (uninstall) delete parsed["agent-hub-skills"];
    else parsed["agent-hub-skills"] = managedValue;
    if (isDeepStrictEqual(before, parsed)) return text;
    sameUnmanaged(before, parsed, normalizeAntigravity, path);
    if (uninstall && Object.hasOwn(parsed, "agent-hub-skills")) {
      throw new Error(`Failed to remove managed hooks in ${path}`);
    }
    if (!uninstall && !isDeepStrictEqual(parsed["agent-hub-skills"], managedValue)) {
      throw new Error(`Failed to install managed hooks in ${path}`);
    }
    return stringifyJson(parsed);
  };
}
