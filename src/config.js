// Loads agents.config.json and answers questions about the agents in it.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agySettingsPath } from "./agy-settings.js";

export const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WORKSPACE_ROOT_ENV = "AGENT_HUB_WORKSPACE_ROOT";

export function hubArgument(value, { helperEnv } = {}) {
  if (value === "{skillsMcp}") {
    const env = { AGENT_HUB_MODE: "skills-only", AGENT_HUB_CALLER: "claude" };
    // Keep non-secret helper context explicit in the inline MCP config, since some MCP clients
    // start servers with only that env; tokens stay in the inherited process environment.
    if (helperEnv?.AGENT_HUB_DEPTH) env.AGENT_HUB_DEPTH = helperEnv.AGENT_HUB_DEPTH;
    if (helperEnv?.[WORKSPACE_ROOT_ENV]) env[WORKSPACE_ROOT_ENV] = helperEnv[WORKSPACE_ROOT_ENV];
    if (helperEnv?.AGENT_HUB_STATE_DIR) env.AGENT_HUB_STATE_DIR = helperEnv.AGENT_HUB_STATE_DIR;
    return JSON.stringify({ mcpServers: { "agent-hub": {
      command: process.execPath, args: [join(HUB_ROOT, "src", "server.js")],
      env,
    } } });
  }
  if (value.includes("{agySettings")) {
    // Fail closed: a typo here would otherwise start agy with a settings path that does not exist.
    const agy = /^\{agySettings:([a-z-]+)\}$/.exec(value);
    if (!agy) throw new Error(`Malformed agy settings placeholder "${value}". Use {agySettings:edit} or {agySettings:read-only}.`);
    return agySettingsPath(agy[1], { hubRoot: HUB_ROOT, outDir: join(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, "local", "agy") });
  }
  return value.replaceAll("{hubRoot}", HUB_ROOT);
}

/** The CLI arguments that set reasoning effort, from agents.config.json effortArgs. Validate the value first. */
export function effortArgs(agent, effort) {
  // hubArgument expands {hubRoot}, for agents that take effort as a file (DeepSeek's patch layers).
  return (agent.effortArgs || []).map((arg) => hubArgument(arg.replaceAll("{effort}", () => effort)));
}

export function loadConfig(path = process.env.AGENT_HUB_CONFIG || join(HUB_ROOT, "agents.config.json")) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.maxDepth ??= 2;
  config.maxInFlight ??= 3;
  config.editLocks ??= true;
  config.defaultTimeoutSec ??= 600;
  config.maxOutputChars ??= 60000;
  config.agents ??= {};
  return config;
}

/** Which agent is running this hub process (set in each agent's MCP config), so it never calls itself. */
export function currentCaller() {
  return (process.env.AGENT_HUB_CALLER || "unknown").toLowerCase();
}

/** How many hub hops deep this process is. 0 = started directly by an agent the user is talking to. */
export function currentDepth(env = process.env) {
  const n = Number.parseInt(env?.AGENT_HUB_DEPTH || "0", 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// --- PATH ---
// Agents start the hub with the PATH they were started with. A CLI installed afterwards (winget adds it
// to the user PATH) stays invisible until every app restarts. On Windows, add the PATH entries saved in
// the registry, so a fresh install works at once.

let cachedPath;

function pathKey(env = process.env) {
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
}

export function hubPath() {
  if (cachedPath !== undefined) return cachedPath;
  const current = process.env[pathKey()] || "";
  if (process.platform !== "win32") return (cachedPath = current);

  const norm = (p) => p.replace(/[\\/]+$/, "").toLowerCase();
  const seen = new Set(current.split(";").filter(Boolean).map(norm));
  const extra = [];
  const saved = [
    readRegistryPath("HKCU\\Environment"),
    readRegistryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
  ].join(";");
  for (const raw of saved.split(";")) {
    const entry = raw.trim().replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all);
    if (entry && !seen.has(norm(entry))) {
      seen.add(norm(entry));
      extra.push(entry);
    }
  }
  return (cachedPath = [current, ...extra].filter(Boolean).join(";"));
}

function readRegistryPath(key) {
  const r = spawnSync("reg", ["query", key, "/v", "Path"], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return "";
  const m = r.stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im);
  return m ? m[1].trim() : "";
}

/** process.env with the hub's PATH, plus `extra`. Keeps a single PATH key (Windows spells it Path). */
export function hubEnv(extra = {}) {
  const env = { ...process.env };
  const key = pathKey(env);
  for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
  env[key] = hubPath();
  delete env.AGENT_HUB_TRACE; // a debugging switch for this hub only, not for the helpers it starts
  return { ...env, ...extra };
}

const commandCache = new Map();

/** True when `command` resolves on the hub's PATH (where on Windows, which elsewhere). */
export function commandExists(command) {
  if (commandCache.has(command)) return commandCache.get(command);
  const finder = process.platform === "win32" ? "where" : "which";
  const found = spawnSync(finder, [command], { stdio: "ignore", windowsHide: true, env: hubEnv() }).status === 0;
  commandCache.set(command, found);
  return found;
}

/** Agents this process may call: enabled, and not the caller itself. */
export function callableAgents(config, caller = currentCaller()) {
  return Object.entries(config.agents).filter(([name, agent]) => agent.enabled && name !== caller);
}
