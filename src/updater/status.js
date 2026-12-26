// Observational status for the hub and the manager GUI. Reads existing state files only:
// never takes locks, creates directories, deletes stale files or starts a browser/window.
import fs from "node:fs";
import { join, resolve } from "node:path";
import { isAlive as defaultIsAlive, LOCK_MAX_AGE_MS } from "../locks.js";
import { readAnyRecord, windowPaths } from "../harness-hub/protocol.js";
import { managerHome, root as defaultRoot } from "./platform.js";
import { runtimeModeStatus } from "./runtime-status.js";
import { installedVersion, packageMarker } from "./source.js";
import { activeServers } from "./runtime.js";
import { readManagerPresence } from "./presence.js";
import { commandAvailable, expandedExecutablePath } from "../executable-lookup.js";
import { autostartStatus } from "./autostart.js";
import { processStartedAt } from "./process-start.js";

export const HUB_STATUS_SCHEMA = "agent-hub.status";
export const HUB_STATUS_VERSION = 1;
export const GUI_STATUS_SCHEMA = "agent-hub.gui-status";
export const GUI_STATUS_VERSION = 1;
export const HARNESS_WINDOW_STARTING_STALE_MS = 20000;
const DEFAULT_MAX_IN_FLIGHT = 3;
const START_TIME_TOLERANCE_MS = 5000;
const MAX_CONFIG_BYTES = 1024 * 1024;
const WINDOW_RECORD_STATES = new Set(["starting", "ready", "closed", "none"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}

function resolveNow(value) {
  let now;
  if (typeof value === "function") {
    try {
      now = Number(value());
    } catch {
      now = NaN;
    }
  } else if (value instanceof Date) {
    now = value.getTime();
  } else {
    now = typeof value === "number" ? value : NaN;
  }
  return isTimestamp(now) ? now : Date.now();
}

function resolveStateBase(options, env, baseRoot) {
  if (typeof options.stateBase === "string" && options.stateBase.trim()) {
    return resolve(options.stateBase.trim());
  }
  const fromEnv =
    typeof env?.AGENT_HUB_STATE_DIR === "string" && env.AGENT_HUB_STATE_DIR.trim()
      ? env.AGENT_HUB_STATE_DIR.trim()
      : "";
  return resolve(fromEnv || baseRoot);
}

function readAgentsConfig(baseRoot, env) {
  const configured =
    typeof env?.AGENT_HUB_CONFIG === "string" && env.AGENT_HUB_CONFIG.trim()
      ? env.AGENT_HUB_CONFIG.trim()
      : "";
  const path = configured ? resolve(configured) : join(baseRoot, "agents.config.json");
  try {
    const stat = fs.statSync(path);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return undefined;
    const parsed = JSON.parse(fs.readFileSync(path, "utf8"));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function summarizeAgents(config, { env, platform, commandExists }) {
  const unavailableSummary = {
    state: "unavailable",
    configured: 0,
    enabled: [],
    available: [],
    unavailable: [],
    api: [],
    disabled: [],
  };
  if (!isPlainObject(config) || !isPlainObject(config.agents)) return unavailableSummary;
  const names = Object.keys(config.agents)
    .filter((name) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(name))
    .sort();
  const enabled = [];
  const available = [];
  const unavailable = [];
  const api = [];
  const disabled = [];
  const cache = new Map();
  const expandedPath = typeof commandExists === "function" ? undefined : expandedExecutablePath({ env, platform });
  const exists =
    typeof commandExists === "function"
      ? commandExists
      : (command) => commandAvailable(command, { env, platform, path: expandedPath });
  for (const name of names) {
    const agent = config.agents[name];
    if (!isPlainObject(agent) || agent.enabled !== true) {
      disabled.push(name);
      continue;
    }
    enabled.push(name);
    const command = typeof agent.command === "string" ? agent.command.trim() : "";
    if (!command) {
      if (agent.provider === "gemini") api.push(name);
      else unavailable.push(name);
      continue;
    }
    let found = cache.get(command);
    if (found === undefined) {
      try {
        found = Boolean(exists(command));
      } catch {
        found = false;
      }
      cache.set(command, found);
    }
    if (found) available.push(name);
    else unavailable.push(name);
  }
  return { state: "ready", configured: names.length, enabled, available, unavailable, api, disabled };
}

function maxInFlightFrom(config) {
  const value = config?.maxInFlight;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : DEFAULT_MAX_IN_FLIGHT;
}

function serversStatus(managerDir, { now, isAlive, addWarning }) {
  let list;
  try {
    list = activeServers(managerDir, { now, isAlive });
  } catch {
    addWarning("MCP server heartbeats could not be read.");
    return { state: "unavailable", count: 0, byCaller: {}, instances: [] };
  }
  const full = list.filter((server) => server?.mode === "full");
  const counts = {};
  const instances = [];
  for (const server of full) {
    const caller =
      typeof server.caller === "string" && /^[a-z-]{1,32}$/.test(server.caller)
        ? server.caller
        : "unknown";
    counts[caller] = (counts[caller] ?? 0) + 1;
    const instance = { caller };
    if (Number.isSafeInteger(server.pid) && server.pid > 0) instance.pid = server.pid;
    if (isTimestamp(server.started)) instance.startedAt = new Date(server.started).toISOString();
    instances.push(instance);
  }
  instances.sort((a, b) => a.caller.localeCompare(b.caller) || (a.pid ?? 0) - (b.pid ?? 0));
  const byCaller = {};
  for (const caller of Object.keys(counts).sort()) byCaller[caller] = counts[caller];
  return {
    state: full.length > 0 ? "running" : "stopped",
    count: full.length,
    byCaller,
    instances,
  };
}

/**
 * Whether the process that wrote a record still runs. A process with its id that started after the record was written is
 * another one. `known`: ids that the hub's own heartbeat vouches for, because asking Windows takes half a second.
 */
function writerCheck({ isAlive, startedAt, known }) {
  const asked = new Map();
  return (pid, writtenAt) => {
    try {
      if (!isAlive(pid)) return false;
    } catch {
      return false;
    }
    if (known.has(pid) || writtenAt === undefined) return true;
    if (!asked.has(pid)) asked.set(pid, startedAt(pid));
    return !(asked.get(pid) > writtenAt + START_TIME_TOLERANCE_MS);
  };
}

function windowStatus(stateBase, { now, isWriterAlive, addWarning }) {
  const recordPath = windowPaths(stateBase).record;
  const record = readAnyRecord(stateBase);
  if (record === undefined) {
    let exists = false;
    try {
      exists = fs.existsSync(recordPath);
    } catch {}
    if (!exists) return { state: "stopped" };
    addWarning("The Harness Hub window record could not be read.");
    return {
      state: "unavailable",
      reason: "The Harness Hub window record could not be read.",
    };
  }
  const rawState = typeof record.state === "string" ? record.state : "";
  const at = isTimestamp(record.at) ? record.at : undefined;
  const pid = Number.isSafeInteger(record.pid) && record.pid > 0 ? record.pid : undefined;
  const output = {};
  if (WINDOW_RECORD_STATES.has(rawState)) output.recordState = rawState;
  if (pid !== undefined) output.pid = pid;
  if (at !== undefined) {
    output.startedAt = new Date(at).toISOString();
    output.ageMs = Math.max(0, now - at);
  }
  if (rawState === "closed") {
    return { ...output, state: "stopped", reason: "The Harness Hub window was closed." };
  }
  if (rawState === "none") {
    return {
      ...output,
      state: "unavailable",
      reason: "The Harness Hub window is not available on this system.",
    };
  }
  if (rawState === "starting") {
    if (pid !== undefined && !isWriterAlive(pid, at)) {
      return {
        ...output,
        state: "stale",
        reason: "The Harness Hub window process is not running.",
      };
    }
    if (at === undefined || now - at > HARNESS_WINDOW_STARTING_STALE_MS) {
      return {
        ...output,
        state: "stale",
        reason: "The Harness Hub window did not finish starting.",
      };
    }
    return { ...output, state: "starting" };
  }
  if (rawState === "ready") {
    if (pid === undefined || !isWriterAlive(pid, at)) {
      return {
        ...output,
        state: "stale",
        reason: "The Harness Hub window process is not running.",
      };
    }
    return { ...output, state: "running" };
  }
  addWarning("The Harness Hub window record has an unknown state.");
  return {
    ...output,
    state: "unavailable",
    reason: "The Harness Hub window record has an unknown state.",
  };
}

function inFlightStatus(stateBase, { now, isWriterAlive, max, addWarning }) {
  const dir = join(stateBase, "run");
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        state: "stopped",
        count: 0,
        active: 0,
        stale: 0,
        max,
        remaining: max,
      };
    }
    addWarning("In-flight call status could not be read.");
    return {
      state: "unavailable",
      count: 0,
      active: 0,
      stale: 0,
      max,
      remaining: null,
    };
  }
  let active = 0;
  let stale = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^(\d+)-.+\.json$/.exec(entry.name);
    if (!match) continue;
    const path = join(dir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const pid = Number.parseInt(match[1], 10);
    if (now - stat.mtimeMs <= LOCK_MAX_AGE_MS && isWriterAlive(pid, stat.mtimeMs)) active++;
    else stale++;
  }
  return {
    state: active > 0 ? "running" : stale > 0 ? "stale" : "stopped",
    count: active,
    active,
    stale,
    max,
    remaining: Math.max(0, max - active),
  };
}

function autostartSummary(options) {
  const { supported, on, entry } = autostartStatus(options);
  return {
    state: supported ? (on ? "on" : "off") : "unavailable",
    entryPresent: entry.exists, pointsToThisHub: entry.owned, nodeExists: entry.nodeExists,
  };
}

function fallbackVariant() {
  return {
    requested: "auto",
    restartRequired: true,
    env: { nativeDisabled: false, searchOverride: false, uiOverride: false },
    js: { available: true, window: "browser", search: "js" },
    rust: {
      window: { available: false, installed: false, platformSupported: false, override: false },
      search: { available: false, installed: false, platformSupported: false, override: false },
    },
    window: {
      preferred: "browser",
      effective: "browser",
      configRenderer: "auto",
      fallback: false,
      forcedByEnv: false,
    },
    search: {
      preferred: "js",
      effective: "js",
      fallback: false,
      forcedByEnv: false,
    },
  };
}

/** Collect a safe, versioned snapshot of hub and manager status. Never throws or writes state. */
export function collectHubStatus(options = {}) {
  const env = options.env ?? process.env;
  const baseRoot = options.root ?? defaultRoot;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const stateBase = resolveStateBase(options, env, baseRoot);
  const now = resolveNow(options.now);
  const isAlive = typeof options.isAlive === "function" ? options.isAlive : defaultIsAlive;
  const warnings = [];
  const addWarning = (message) => {
    if (typeof message === "string" && message && !warnings.includes(message)) warnings.push(message);
  };
  const config = readAgentsConfig(baseRoot, env);
  if (!config) addWarning("Agents configuration could not be read.");
  let variant;
  try {
    variant = runtimeModeStatus({ baseRoot, stateBase, env, platform, arch });
  } catch {
    addWarning("Runtime variant status could not be determined.");
    variant = fallbackVariant();
  }
  let managerDir;
  try {
    managerDir = managerHome(options.home);
  } catch {
    addWarning("Manager state location could not be resolved.");
    managerDir = join(stateBase, "manager-unavailable");
  }
  const max = maxInFlightFrom(config);
  const servers = serversStatus(managerDir, { now, isAlive, addWarning });
  const isWriterAlive = writerCheck({
    isAlive, startedAt: options.processStartedAt ?? processStartedAt, known: new Set(servers.instances.map((server) => server.pid)),
  });
  const windowInfo = windowStatus(stateBase, { now, isWriterAlive, addWarning });
  const managerInfo = readManagerPresence(options.home, { now, isAlive });
  for (const warning of managerInfo.warnings) addWarning(warning);
  const { state, running, stale, invalid, instances } = managerInfo;
  const manager = { state, running, stale, invalid, instances };
  const inFlight = inFlightStatus(stateBase, { now, isWriterAlive, max, addWarning });
  const autostart = autostartSummary({
    home: options.home, root: baseRoot, platform, env, runner: options.autostartRunner,
  });
  return {
    schema: HUB_STATUS_SCHEMA,
    version: HUB_STATUS_VERSION,
    generatedAt: new Date(now).toISOString(),
    runtime: {
      installedVersion: installedVersion(baseRoot),
      packaged: packageMarker(baseRoot) !== null,
      variant,
      agents: summarizeAgents(config, {
        env,
        platform,
        commandExists: options.commandExists,
      }),
    },
    servers,
    window: windowInfo,
    manager,
    inFlight,
    autostart,
    warnings,
  };
}

/** Manager GUI status only, for `agent-hub gui status`. */
export function collectGuiStatus(options = {}) {
  const now = resolveNow(options.now);
  const isAlive = typeof options.isAlive === "function" ? options.isAlive : defaultIsAlive;
  const managerInfo = readManagerPresence(options.home, { now, isAlive });
  const { warnings, ...manager } = managerInfo;
  return {
    schema: GUI_STATUS_SCHEMA,
    version: GUI_STATUS_VERSION,
    generatedAt: new Date(now).toISOString(),
    ...manager,
    warnings,
  };
}

function formatManagerLines(manager) {
  if (!manager) return ["Manager GUI: unavailable"];
  if (manager.state === "unavailable") return ["Manager GUI: unavailable"];
  if (manager.state === "stopped" && !(manager.instances?.length > 0) && !manager.invalid) {
    return ["Manager GUI: stopped"];
  }
  const counts = [`${manager.running ?? 0} running`, `${manager.stale ?? 0} stale`];
  if (manager.invalid) counts.push(`${manager.invalid} unreadable`);
  const lines = [`Manager GUI: ${manager.state} (${counts.join(", ")})`];
  for (const instance of manager.instances ?? []) {
    let line = `  pid ${instance.pid}: ${instance.state}, started ${instance.startedAt}, heartbeat ${instance.heartbeatAt}`;
    if (instance.version) line += `, version ${instance.version}`;
    if (instance.reason) line += ` (${instance.reason})`;
    lines.push(line);
  }
  return lines;
}

/** Concise human-readable hub status. Contains no paths, commands, URLs or secrets. */
export function formatHubStatus(status) {
  const lines = [];
  const runtime = status?.runtime;
  lines.push(
    `Agent Hub ${runtime?.installedVersion ?? "unknown"}${runtime?.packaged ? " (installed package)" : ""}`,
  );
  const variant = runtime?.variant;
  if (variant) {
    lines.push(
      `Runtime variant: ${variant.requested} (window: ${variant.window?.effective ?? "unknown"}, search: ${variant.search?.effective ?? "unknown"})`,
    );
  }
  const agents = runtime?.agents;
  if (agents?.state === "ready") {
    const parts = [`${agents.available.length} CLI available`];
    if (agents.unavailable.length) parts.push(`${agents.unavailable.length} unavailable`);
    if (agents.api.length) parts.push(`${agents.api.length} API`);
    if (agents.disabled.length) parts.push(`${agents.disabled.length} disabled`);
    lines.push(`Agents: ${agents.enabled.length} enabled (${parts.join(", ")})`);
    if (agents.unavailable.length) lines.push(`  Unavailable: ${agents.unavailable.join(", ")}`);
  } else if (agents) {
    lines.push("Agents: unavailable");
  }
  const servers = status?.servers;
  if (servers?.state === "unavailable") lines.push("MCP servers: unavailable");
  else if (servers?.count > 0) {
    const callers = Object.entries(servers.byCaller)
      .map(([name, count]) => `${name}: ${count}`)
      .join(", ");
    lines.push(`MCP servers: ${servers.count} active (${callers})`);
  } else if (servers) lines.push("MCP servers: none active");
  const windowInfo = status?.window;
  if (windowInfo) {
    let line = `Harness Hub window: ${windowInfo.state}`;
    if (windowInfo.pid !== undefined) line += ` (pid ${windowInfo.pid})`;
    if (windowInfo.reason) line += ` - ${windowInfo.reason}`;
    lines.push(line);
  }
  if (status?.manager) lines.push(...formatManagerLines(status.manager));
  const inFlight = status?.inFlight;
  if (inFlight) {
    if (inFlight.state === "unavailable") lines.push("In-flight calls: unavailable");
    else {
      lines.push(
        `In-flight calls: ${inFlight.active} active, ${inFlight.stale} stale (max ${inFlight.max}, ${inFlight.remaining} free)`,
      );
    }
  }
  if (status?.autostart) {
    let line = `Serve autostart: ${status.autostart.state}`;
    if (status.autostart.state === "on") {
      if (!status.autostart.nodeExists) line += " (Node.js missing)";
    } else if (status.autostart.entryPresent) {
      line += status.autostart.pointsToThisHub ? " (startup entry switched off)" : " (startup entry belongs to another hub)";
    }
    lines.push(line);
  }
  if (status?.warnings?.length) {
    lines.push("Warnings:");
    for (const warning of status.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join("\n");
}

/** Human-readable manager GUI status, for `agent-hub gui status`. */
export function formatGuiStatus(report) {
  const manager = report?.manager ?? report;
  const lines = formatManagerLines(manager);
  const warnings = report?.warnings;
  if (Array.isArray(warnings) && warnings.length) {
    lines.push("Warnings:");
    for (const warning of warnings) lines.push(`  - ${warning}`);
  }
  return lines.join("\n");
}
