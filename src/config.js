// Loads agents.config.json and answers questions about the agents in it.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agySettingsPath } from "./agy-settings.js";
import { DSH_READ_TOOLS, dshAllowedTools, parseActions } from "./delegation/action-gates.js";
import { dshRoutePath, dshToolsPatch, parseRoutePlaceholder, writeDshPatch } from "./dsh-route.js";
import { isPlainObject } from "./harness-hub/protocol.js";
import { roleOverrideError } from "./pipeline/presets.js";
import { envValue, pathKey } from "./hub-path.js";
import { hubPath } from "./program-path.js";
export { commandExists } from "./program-path.js";

export const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WORKSPACE_ROOT_ENV = "AGENT_HUB_WORKSPACE_ROOT";
export const SUB_HELPER_ENV = "AGENT_HUB_SUB_HELPER";
export const LEAN_PATCH_ARG = "{hubRoot}/dsh/lean.patch.yml";
export const LEAN_PATCH_PATH = join(HUB_ROOT, "dsh", "lean.patch.yml");

/** Args that add the lean patch layer, only when this agent's args still configure it. */
export function leanPatchArgs(agent) {
  const args = Array.isArray(agent?.args) ? agent.args : [];
  const configured = [LEAN_PATCH_ARG, LEAN_PATCH_PATH, LEAN_PATCH_PATH.replaceAll("\\", "/")];
  const listed = args.some((arg, index) => arg === "--patch" && configured.includes(args[index + 1]));
  return listed ? ["--patch", LEAN_PATCH_PATH] : [];
}

const MAX_FALLBACK_AGENTS = 3;

export const LOOKUP_TOOL_NAMES = Object.freeze([
  "find_files", "find_symbol", "hybrid_search", "keyword_search", "semantic_search", "text_search",
  "file_outline", "symbol_context", "get_symbol_source", "find_references", "find_callers",
  "find_dependencies", "impact_analysis", "lsp_lookup", "changed_symbols", "inspect_file",
]);

export const DEFAULT_HELPER_TOOLS = Object.freeze([
  "hybrid_search", "text_search", "find_files", "get_symbol_source", "find_callers",
]);

/** Why helperTools is invalid, or undefined when it is valid. */
export function helperToolsError(config) {
  const value = config?.helperTools;
  if (value === undefined || value === "all") return undefined;
  if (!Array.isArray(value) || !value.length) {
    return 'helperTools in agents.config.json must be "all" or a non-empty list of lookup tool names.';
  }
  const invalid = value.find((name) => typeof name !== "string" || !LOOKUP_TOOL_NAMES.includes(name));
  if (invalid !== undefined) {
    return `helperTools in agents.config.json has ${JSON.stringify(invalid)}, which is not a lookup tool. ` +
      `Use "all" or any of: ${LOOKUP_TOOL_NAMES.join(", ")}.`;
  }
  return undefined;
}

/** Valid lookup tools for helpers; broken or missing values use the shipped defaults. */
export function helperSettings(config) {
  const value = config?.helperTools;
  return helperToolsError(config) || value === undefined
    ? [...DEFAULT_HELPER_TOOLS]
    : value === "all" ? "all" : [...new Set(value)];
}

/** Read the config for helper hooks or a server that was not given one; never throws. */
export function readHelperSettings(config) {
  if (config !== undefined) return helperSettings(config);
  try {
    return helperSettings(loadConfig());
  } catch {
    return helperSettings(null);
  }
}

/** Where generated DSH route patches live. Names are content hashes, never model or provider names. */
export function dshPatchDir() {
  return join(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, "local", "dsh");
}

export function hubArgument(value, { helperEnv } = {}) {
  if (value === "{skillsMcp}") {
    const env = { AGENT_HUB_MODE: "skills-only", AGENT_HUB_CALLER: "claude" };
    // Keep non-secret helper context explicit in the inline MCP config, since some MCP clients
    // start servers with only that env; tokens stay in the inherited process environment.
    if (helperEnv?.AGENT_HUB_DEPTH) env.AGENT_HUB_DEPTH = helperEnv.AGENT_HUB_DEPTH;
    if (helperEnv?.[WORKSPACE_ROOT_ENV]) env[WORKSPACE_ROOT_ENV] = helperEnv[WORKSPACE_ROOT_ENV];
    if (helperEnv?.AGENT_HUB_STATE_DIR) env.AGENT_HUB_STATE_DIR = helperEnv.AGENT_HUB_STATE_DIR;
    if (helperEnv?.AGENT_HUB_CONFIG) env.AGENT_HUB_CONFIG = helperEnv.AGENT_HUB_CONFIG;
    // Always explicit: a nested hub uses it to indent its calls under the call that started the helper.
    env.AGENT_HUB_PARENT_CALL = helperEnv?.AGENT_HUB_PARENT_CALL ?? "";
    // Always explicit: an empty value keeps a nested process from inheriting an enabled signal.
    env[SUB_HELPER_ENV] = helperEnv?.[SUB_HELPER_ENV] ?? "";
    return JSON.stringify({ mcpServers: { "agent-hub": {
      command: process.execPath, args: [join(HUB_ROOT, "src", "server.js")],
      env,
    } } });
  }
  if (value.includes("{agySettings")) {
    // Fail closed: a typo here would otherwise start agy with a settings path that does not exist.
    const agy = /^\{agySettings:([a-z-]+)(?::([a-z,]+))?\}$/.exec(value);
    if (!agy) throw new Error(`Malformed agy settings placeholder "${value}". Use {agySettings:edit} or {agySettings:read-only}.`);
    return agySettingsPath(agy[1], {
      hubRoot: HUB_ROOT, outDir: join(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, "local", "agy"),
      blocked: agy[2] ? parseActions(agy[2]) : [], folder: helperEnv?.[WORKSPACE_ROOT_ENV],
    });
  }
  if (value.startsWith("{dshTools")) {
    const tools = /^\{dshTools:([a-z,-]+)\}$/.exec(value);
    if (!tools) throw new Error(`Malformed dsh tools placeholder "${value}".`);
    const own = tools[1] === "read-only" ? DSH_READ_TOOLS : dshAllowedTools(parseActions(tools[1]));
    const hubTools = ["get_skills", ...LOOKUP_TOOL_NAMES].map((name) => `mcp__agent-hub__${name}`);
    return writeDshPatch(dshToolsPatch([...own, ...hubTools]), dshPatchDir());
  }
  if (value.startsWith("{dshRoute")) {
    // Fail closed: a typo would otherwise start dsh with no model layer and run its native default.
    const route = parseRoutePlaceholder(value);
    if (!route) throw new Error(`Malformed dsh route placeholder "${value}". Use {dshRoute:<model>} or {dshRoute:<model>:<effort>}.`);
    return dshRoutePath(route.model, route.effort, dshPatchDir());
  }
  return value.replaceAll("{hubRoot}", HUB_ROOT);
}

const WINDOW_KEYS = Object.freeze(["enabled", "renderer"]);
const WINDOW_RENDERERS = Object.freeze(["auto", "native", "browser"]);

function shortValue(value) {
  let text;
  try {
    text = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value);
  } catch {
    text = "?";
  }
  return text.length > 40 ? text.slice(0, 40) + "…" : text;
}

/** Why a fallback setting is invalid, or undefined when it is missing or valid. `key`: readOnlyFallback or editFallback. */
export function fallbackError(config, key) {
  const setting = config?.[key];
  if (setting === undefined) return undefined;
  const name = `${key} in agents.config.json`;
  if (!setting || typeof setting !== "object" || Array.isArray(setting)) return `${name} must be an object of agent names.`;
  for (const [agent, routes] of Object.entries(setting)) {
    if (!Object.hasOwn(config.agents ?? {}, agent)) return `${name} names an unknown agent.`;
    if (!Array.isArray(routes) || routes.length > MAX_FALLBACK_AGENTS) return `${name}: ${agent} needs a list of at most ${MAX_FALLBACK_AGENTS} agents.`;
    for (const route of routes) {
      const problem = route ? roleOverrideError(route, "an entry") : "an entry is empty.";
      if (problem) return `${name}: ${agent}: ${problem}`;
      if (!Object.hasOwn(config.agents, route.agent)) return `${name}: ${agent} lists an unknown agent.`;
      if (route.agent === agent) return `${name}: ${agent} cannot replace itself.`;
      if (key === "editFallback" && config.agents[route.agent].provider === "gemini") return `${name}: ${agent} lists ${route.agent}, which cannot edit files.`;
    }
  }
  return undefined;
}

/** Why the harnessHub setting is invalid, or undefined when it is missing or valid. Never throws. */
export function harnessHubError(config) {
  try {
    const setting = config?.harnessHub;
    if (setting === undefined) return undefined;
    if (!isPlainObject(setting)) {
      return "harnessHub in agents.config.json must be an object whose keys are enabled and renderer.";
    }
    const unknown = Object.keys(setting).find((key) => !WINDOW_KEYS.includes(key));
    if (unknown !== undefined) {
      return `harnessHub in agents.config.json has unknown key ${shortValue(unknown)}. Allowed keys: enabled, renderer.`;
    }
    if (Object.hasOwn(setting, "enabled") && typeof setting.enabled !== "boolean") {
      return `harnessHub in agents.config.json has invalid enabled ${shortValue(setting.enabled)}. Use true or false.`;
    }
    if (Object.hasOwn(setting, "renderer") && !WINDOW_RENDERERS.includes(setting.renderer)) {
      return `harnessHub in agents.config.json has invalid renderer ${shortValue(setting.renderer)}. ` +
        `Use "auto", "native" or "browser".`;
    }
    return undefined;
  } catch {
    return "harnessHub in agents.config.json could not be read.";
  }
}

/** Valid harnessHub settings; a missing, invalid or disabled setting is simply off. */
export function harnessHubSettings(config) {
  const setting = harnessHubError(config) === undefined ? config?.harnessHub : undefined;
  if (!setting) return { enabled: false, renderer: "auto" };
  return { enabled: setting.enabled === true, renderer: setting.renderer ?? "auto" };
}

/** The CLI arguments that set reasoning effort, from agents.config.json effortArgs. Validate the value first. */
export function effortArgs(agent, effort) {
  // hubArgument expands {hubRoot}, for agents that take effort as a file (DeepSeek's patch layers).
  return (agent.effortArgs || []).map((arg) => hubArgument(arg.replaceAll("{effort}", () => effort)));
}

function routeEfforts(candidate) {
  return Array.isArray(candidate?.effortArgs) && candidate.effortArgs.length
    && candidate.args?.includes("{effort}") && Array.isArray(candidate.efforts)
    ? candidate.efforts.filter((value) => typeof value === "string" && value) : [];
}

/** The effort values of exactly this route. For Alibaba, pass the agent with its alibaba block laid over it. */
export function effortOptionsFor(agent) {
  const values = routeEfforts(agent);
  return values.length ? values : undefined;
}

/** The effort values a tool offers for this agent, or undefined when it has no effort setting. */
export function effortOptions(agent) {
  // The Alibaba route may take more levels than the native one; the runner checks the one in use.
  const values = [...new Set([
    ...routeEfforts(agent),
    ...(agent?.alibaba ? routeEfforts({ ...agent, ...agent.alibaba }) : []),
  ])];
  return values.length ? values : undefined;
}

/** True when this agent can be started in a no-edit mode. Gemini is always read-only. */
export function supportsReadOnly(agent) {
  if (agent?.provider === "gemini") return true;
  const read = agent?.modeArgs?.read;
  return Boolean(agent?.args?.includes("{mode}") && Array.isArray(read) && read.length);
}

/** Model aliases from agents.config.json, e.g. { opus: { id: "claude-opus-5-5", name: "Opus 5.5" } }. Invalid entries are ignored. */
export function modelAliasEntries(agent) {
  const aliases = agent?.modelAliases;
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) return [];
  return Object.entries(aliases).flatMap(([alias, value]) => {
    if (typeof alias !== "string" || !alias) return [];
    const id = typeof value === "string" ? value : value?.id;
    if (typeof id !== "string" || !id) return [];
    const name = value && typeof value === "object" && typeof value.name === "string" && value.name ? value.name : undefined;
    return [{ alias, id, name }];
  });
}

export function loadConfig(path = process.env.AGENT_HUB_CONFIG || join(HUB_ROOT, "agents.config.json")) {
  const config = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); // some Windows editors add a byte order mark
  config.maxDepth ??= 2;
  config.maxInFlight ??= 3;
  config.editLocks ??= true;
  config.defaultTimeoutSec ??= 600;
  config.maxOutputChars ??= 60000;
  config.agents ??= {};
  return config;
}

/** Whether chats may start runs of parts (src/parts). `load` reads the settings, and without readable ones it is off. */
export function hasWorkerChain(load = loadConfig) {
  try {
    return load().workerChain?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * What a preset guide for `caller` has to know: whether runs of parts are on, and which agents can be called at all.
 * Without readable settings `agents` is undefined, and the guide names the usual ones.
 */
export function presetGuideOptions(caller = currentCaller(), load = loadConfig) {
  try {
    const config = load();
    return { caller, hasChain: hasWorkerChain(() => config), agents: callableAgents(config, caller).map(([name]) => name) };
  } catch {
    return { caller, hasChain: false };
  }
}

/** Which agent is running this hub process (set in each agent's MCP config), so it never calls itself. */
export function currentCaller() {
  return (process.env.AGENT_HUB_CALLER || "unknown").toLowerCase();
}

/** True when two agent names mean the same agent, whatever the letter case of the key in agents.config.json. */
export function sameAgentName(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

/** How many hub hops deep this process is. 0 = started directly by an agent the user is talking to. */
export function currentDepth(env = process.env) {
  const n = Number.parseInt(env?.AGENT_HUB_DEPTH || "0", 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const NO_CURRENT_FOLDER = "NoDefaultCurrentDirectoryInExePath";

/**
 * process.env with the hub's PATH, plus `extra`, minus the variables named in `without`. Keeps a single PATH key
 * (Windows spells it Path).
 */
export function hubEnv(extra = {}, without = []) {
  const env = { ...process.env };
  const key = pathKey(env);
  const removed = new Set(without.map((name) => name.toUpperCase()));
  for (const k of Object.keys(env)) {
    // On Linux and macOS PATH and path are different variables; only Windows ignores the case.
    if (k === key || (process.platform === "win32" && k.toUpperCase() === "PATH") || removed.has(k.toUpperCase())) delete env[k];
  }
  env[key] = hubPath();
  delete env.AGENT_HUB_TRACE; // a debugging switch for this hub only, not for the helpers it starts
  // npm's .cmd files start a bare "node", which cmd.exe would first look for in the project folder.
  if (process.platform === "win32" && !envValue(env, NO_CURRENT_FOLDER)) env[NO_CURRENT_FOLDER] = "1";
  return { ...env, ...extra };
}

/** Agents this process may call: enabled, and not the caller itself. */
export function callableAgents(config, caller = currentCaller()) {
  return Object.entries(config.agents).filter(([name, agent]) => agent.enabled && !sameAgentName(name, caller));
}
