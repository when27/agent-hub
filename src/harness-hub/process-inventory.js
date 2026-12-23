// Pure per-instance process inventory. Raw process entries only carry sanitized fields
// (pid, parents, name, path, window); nothing here reads command lines or prompts. A process is
// labelled "mcp" only with live evidence: a hub session or running call with its pid, a hub MCP
// server it started, or being a helper the hub started. The same evidence says which chats and
// helper calls a process runs, so that the window can join their cards.
import { isAlive as defaultIsAlive } from "../locks.js";
import { HARNESSES } from "./protocol.js";
import { baseName, countsAsOpen, harnessOf, hasAiName, withoutExe } from "./harness-watch.js";

export const INVENTORY_LIMIT = 64;
export const RESTORED_MAX_AGE_MS = 30 * 60 * 1000;

const MAX_ID = 160;
const MAX_HARNESS = 32;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 200;
const MAX_DOING = 120;
const MAX_LINKS = 30;
const HARNESS_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SOURCES = new Set(["mcp", "foreign", "unknown"]);
const STATUSES = new Set(["working", "idle", "unknown"]);
const SOURCE_RANK = { mcp: 0, foreign: 1, unknown: 2 };
const HARNESS_ORDER = Object.keys(HARNESSES);

// External AI apps are reported as foreign unless live hub evidence ties them to the hub.
const EXTERNAL_APPS = new Map([
  ["ollama", { harness: "ollama", name: "Ollama", gui: false }],
  ["ollama app", { harness: "ollama", name: "Ollama", gui: false }],
  ["lm studio", { harness: "lmstudio", name: "LM Studio", gui: true }],
  ["lmstudio", { harness: "lmstudio", name: "LM Studio", gui: true }],
  ["lm-studio", { harness: "lmstudio", name: "LM Studio", gui: true }],
  ["cursor", { harness: "cursor", name: "Cursor", gui: true }],
  ["cursor-agent", { harness: "cursor", name: "Cursor", gui: false }],
  ["windsurf", { harness: "windsurf", name: "Windsurf", gui: true }],
  ["copilot", { harness: "copilot", name: "GitHub Copilot", gui: true }],
  ["github copilot", { harness: "copilot", name: "GitHub Copilot", gui: true }],
  ["chatgpt", { harness: "chatgpt", name: "ChatGPT", gui: true }],
  ["opencode", { harness: "opencode", name: "OpenCode", gui: false }],
  ["aider", { harness: "aider", name: "Aider", gui: false }],
  ["gemini", { harness: "gemini", name: "Gemini", gui: true }],
]);
const EXTERNAL_ORDER = [...new Set([...EXTERNAL_APPS.values()].map((entry) => entry.harness))];
const HARNESS_RANK = new Map([...HARNESS_ORDER, ...EXTERNAL_ORDER, "other"].map((harness, index) => [harness, index]));
const FOREIGN_DESCRIPTION = "Running externally · activity unavailable";
const CONNECTED_DESCRIPTION = "Connected to Hub · its chats appear once they get a prompt";
const CHATS_CLOSED_DESCRIPTION = "Open · its chats are closed right now";
const OTHER_CHATS_CLOSED_DESCRIPTION = "Open · its other chats are closed right now";
const HELPER_DESCRIPTION = "Helper started by the Hub";
// Parts of an app that are not an AI instance of their own.
const COMPONENT_NAME = /helper|sandbox|service|crashpad|renderer|gpu-process|utility|updater|launcher|installer/;

function rawBaseName(value) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const at = clean.lastIndexOf("/");
  return (at >= 0 ? clean.slice(at + 1) : clean).trim();
}

function positivePid(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampLimit(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return INVENTORY_LIMIT;
  return Math.min(value, 256);
}

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  const clean = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function safeAlive(isAlive, pid) {
  try { return Boolean(isAlive(pid)); } catch { return false; }
}

function sanitizeRawEntry(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const pid = positivePid(raw.pid);
  if (!pid) return undefined;
  const name = typeof raw.name === "string" ? raw.name.slice(0, 260) : "";
  const path = typeof raw.path === "string" ? raw.path.slice(0, 1024) : "";
  const parents = Array.isArray(raw.parents) ? raw.parents.slice(0, 16).filter(positivePid) : [];
  return { pid, name, path, parents, window: typeof raw.window === "boolean" ? raw.window : undefined };
}

function identifyProcess(entry) {
  const known = harnessOf(entry);
  if (known) {
    return { harness: known, name: HARNESSES[known], external: false, gui: false };
  }
  for (const value of [entry.path, entry.name]) {
    const base = withoutExe(baseName(value));
    if (!base) continue;
    const external = EXTERNAL_APPS.get(base);
    if (external) {
      return { harness: external.harness, name: external.name, external: true, gui: external.gui };
    }
  }
  return undefined;
}

function looksLikeAiProcess(entry) {
  return hasAiName(entry) && !COMPONENT_NAME.test(`${entry.name} ${baseName(entry.path)}`.toLowerCase());
}

/**
 * Follow the parents of hub processes: which app runs each hub MCP server (`appOf`), and which
 * listed processes are helpers that a hub started.
 */
function linkHubProcesses(rawByPid, servers, calls) {
  const hubPids = new Set();
  for (const hub of [...servers, ...calls.map((call) => ({ pid: call.hubPid }))]) {
    if (positivePid(hub?.pid)) hubPids.add(hub.pid);
  }
  const helpers = new Set();
  for (const entry of rawByPid.values()) {
    if (entry.parents.some((pid) => hubPids.has(pid))) helpers.add(entry.pid);
  }
  const appOf = new Map();
  for (const server of servers) {
    if (!positivePid(server?.pid)) continue;
    const isApp = (entry) => entry && !helpers.has(entry.pid) && harnessOf(entry) === server.harness;
    const starter = rawByPid.get(server.ppid);
    const owners = [starter, ...(starter?.parents ?? []).map((pid) => rawByPid.get(pid))].filter(isApp);
    let app = owners.findLast(countsAsOpen); // the app itself, not a program it runs for its chats
    if (!starter) {
      // Started through a process that is not listed: only a single open app leaves no doubt.
      const open = [...rawByPid.values()].filter((entry) => isApp(entry) && countsAsOpen(entry));
      if (open.length === 1) app = open[0];
    }
    if (app) appOf.set(server.pid, app.pid);
  }
  return { appOf, helpers };
}

/** One raw entry per pid; the entry that shows a window wins. */
function entriesByPid(processes) {
  const byPid = new Map();
  for (const raw of Array.isArray(processes) ? processes : []) {
    const entry = sanitizeRawEntry(raw);
    if (!entry) continue;
    const existing = byPid.get(entry.pid);
    if (!existing || (entry.window === true && existing.window !== true)) byPid.set(entry.pid, entry);
  }
  return byPid;
}

/** The pid of the app that runs one hub server { pid, ppid, harness }, or undefined. */
export function appOfServer(processes, server) {
  return linkHubProcesses(entriesByPid(processes), [server], []).appOf.get(server?.pid);
}

/**
 * The desktop app behind each chat that runs in a program of its own, as chat key to pid. Such a program
 * ends when its chat goes quiet, and then only this tells which app the chat belongs to.
 */
export function appsOfChats(processes, sessions) {
  const rawByPid = entriesByPid(processes);
  const apps = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const own = rawByPid.get(session?.pid);
    if (!own || harnessOf(own) !== session.harness) continue;
    const app = own.parents.map((pid) => rawByPid.get(pid))
      .filter((entry) => entry && harnessOf(entry) === session.harness)
      .findLast(countsAsOpen);
    if (app) apps.set(session.key, app.pid);
  }
  return apps;
}

/** The listed programs that count as an open app, as pid to harness. */
export function openApps(processes) {
  const open = [...entriesByPid(processes).values()].filter((entry) => harnessOf(entry) && countsAsOpen(entry));
  return new Map(open.map((entry) => [entry.pid, harnessOf(entry)]));
}

function normalizeSessionEvidence(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const harness = typeof raw.harness === "string" ? raw.harness.toLowerCase() : "";
  if (!Object.hasOwn(HARNESSES, harness)) return undefined;
  if (raw.status !== "working" && raw.status !== "idle") return undefined;
  const id = typeof raw.id === "string" && raw.id ? raw.id.slice(0, 128) : null;
  let key = typeof raw.key === "string" && raw.key ? raw.key.slice(0, MAX_ID) : `${harness}:${id ?? ""}`;
  if (!key.startsWith(`${harness}:`)) key = `${harness}:${id ?? ""}`;
  return {
    key,
    harness,
    id,
    pid: positivePid(raw.pid) ?? null,
    status: raw.status,
  };
}

function isRunningCall(call) {
  if (!call || typeof call !== "object") return false;
  if (call.running === false) return false;
  if (call.running === true) return true;
  return call.end === undefined;
}

function normalizeCallEvidence(raw) {
  if (!isRunningCall(raw)) return undefined;
  const origin = raw.origin ?? raw.info?.origin;
  if (!origin || typeof origin !== "object") return undefined;
  const harness = typeof origin.harness === "string" ? origin.harness.toLowerCase() : "";
  if (!Object.hasOwn(HARNESSES, harness)) return undefined;
  return {
    id: typeof raw.id === "string" ? raw.id.slice(0, MAX_ID) : "",
    harness,
    originId: typeof origin.id === "string" && origin.id ? origin.id.slice(0, 128) : null,
    originPid: positivePid(origin.pid) ?? null,
    hubPid: positivePid(raw.hubPid) ?? null,
    pid: positivePid(raw.pid) ?? null,
    sessionKey: typeof raw.sessionKey === "string" && raw.sessionKey ? raw.sessionKey.slice(0, MAX_ID) : null,
    doing: cleanText(raw.doing, MAX_DOING),
  };
}

function describeConnected({ status, doing, helpers }) {
  if (status !== "working") return "Idle · connected to Hub";
  const parts = [];
  if (doing) parts.push(`Working · ${doing}`);
  else if (helpers > 0) parts.push(`Working · ${helpers} helper${helpers === 1 ? "" : "s"}`);
  else parts.push("Working · connected to Hub");
  if (doing && helpers > 0) parts.push(`${helpers} helper${helpers === 1 ? "" : "s"}`);
  return cleanText(parts.join(" · "), MAX_DESCRIPTION);
}

function doingFromCalls(calls) {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    if (calls[index].doing) return calls[index].doing;
  }
  return "";
}

function displayName(harness, fallback) {
  if (Object.hasOwn(HARNESSES, harness)) return HARNESSES[harness];
  const clean = cleanText(fallback, MAX_NAME);
  return clean || harness;
}

function cleanLinks(value) {
  if (!Array.isArray(value)) return [];
  const clean = value.filter((id) => typeof id === "string" && id && id.length <= MAX_ID && cleanText(id, MAX_ID) === id);
  return [...new Set(clean)].slice(0, MAX_LINKS);
}

function compareRecords(a, b) {
  const source = (SOURCE_RANK[a.source] ?? 9) - (SOURCE_RANK[b.source] ?? 9);
  if (source) return source;
  const rank = (HARNESS_RANK.get(a.harness) ?? 999) - (HARNESS_RANK.get(b.harness) ?? 999);
  if (rank) return rank;
  const harness = String(a.harness).localeCompare(String(b.harness));
  if (harness) return harness;
  const aPid = a.pid ?? Number.MAX_SAFE_INTEGER;
  const bPid = b.pid ?? Number.MAX_SAFE_INTEGER;
  if (aPid !== bPid) return aPid - bPid;
  return String(a.id).localeCompare(String(b.id));
}

/** Turn one record (for example from a snapshot) into the exact public shape, or undefined. */
export function sanitizeInventoryRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (!SOURCES.has(raw.source) || !STATUSES.has(raw.status)) return undefined;
  const id = cleanText(raw.id, MAX_ID);
  if (!id) return undefined;
  const harness = typeof raw.harness === "string" && HARNESS_PATTERN.test(raw.harness) ? raw.harness : undefined;
  if (!harness) return undefined;
  const name = cleanText(raw.name, MAX_NAME) || harness;
  const description = cleanText(raw.description, MAX_DESCRIPTION)
    || (raw.source === "mcp" ? "Connected to Hub" : FOREIGN_DESCRIPTION);
  const out = {
    id,
    pid: positivePid(raw.pid) ?? null,
    harness,
    name,
    source: raw.source,
    status: raw.status,
    description,
  };
  const lastSeenAt = finiteNumber(raw.lastSeenAt);
  if (lastSeenAt !== undefined) out.lastSeenAt = lastSeenAt;
  for (const key of raw.source === "mcp" ? ["chats", "calls"] : []) { // only the hub's own evidence links cards
    const links = cleanLinks(raw[key]);
    if (links.length) out[key] = links;
  }
  return out;
}

/**
 * Per-instance records for OS processes plus live hub evidence. `servers` are the running hub MCP
 * servers as { pid, ppid, harness }, and `closedChats` the closed chats of an open app as { key, pid }.
 * A record names the chats it runs or ran in `chats`, and the helper calls it runs in `calls`.
 */
export function buildProcessInventory({
  processes = [],
  sessions = [],
  calls = [],
  servers = [],
  closedChats = [],
  isAlive = defaultIsAlive,
  now = Date.now(),
  processSeenAt,
  limit = INVENTORY_LIMIT,
} = {}) {
  const evidenceAt = finiteNumber(now) ?? Date.now();
  const rawSeenAt = finiteNumber(processSeenAt) ?? evidenceAt;
  const maxRecords = clampLimit(limit);

  const rawByPid = entriesByPid(processes);

  const liveCalls = (Array.isArray(calls) ? calls : []).map(normalizeCallEvidence).filter(Boolean);
  const { appOf, helpers } = linkHubProcesses(rawByPid, Array.isArray(servers) ? servers : [], liveCalls);
  const connectedApps = new Set(appOf.values());
  // A chat without its own process id belongs to its app when only one is connected (null: several).
  const onlyApp = new Map();
  for (const pid of connectedApps) {
    const harness = harnessOf(rawByPid.get(pid));
    onlyApp.set(harness, onlyApp.has(harness) ? null : pid);
  }
  const onlyAppOf = (harness) => onlyApp.get(harness) ?? null;
  const closedChatsOf = (pid) => closedChats.filter((chat) => chat.pid === pid).map((chat) => chat.key);

  const activeSessions = new Map();
  const evidenceByPid = new Map();
  const sessionOnly = new Map();
  const bucketFor = (pid) => {
    let bucket = evidenceByPid.get(pid);
    if (!bucket) {
      bucket = { sessions: [], calls: [] };
      evidenceByPid.set(pid, bucket);
    }
    return bucket;
  };
  for (const raw of Array.isArray(sessions) ? sessions : []) {
    const session = normalizeSessionEvidence(raw);
    if (!session || activeSessions.has(session.key)) continue;
    session.pid = appOf.get(session.pid) ?? session.pid ?? onlyAppOf(session.harness);
    if (session.pid && !safeAlive(isAlive, session.pid)) continue;
    activeSessions.set(session.key, session);
    if (session.pid) bucketFor(session.pid).sessions.push(session);
    else sessionOnly.set(session.key, { session, calls: [] });
  }

  const callOnly = new Map();
  for (const call of liveCalls) {
    let session;
    if (call.sessionKey) session = activeSessions.get(call.sessionKey);
    if (!session && call.originId) session = activeSessions.get(`${call.harness}:${call.originId}`);
    const harness = session?.harness ?? call.harness;
    let pid;
    if (session?.pid) {
      pid = session.pid;
    } else if (call.originPid) {
      pid = appOf.get(call.originPid) ?? call.originPid;
      if (!safeAlive(isAlive, pid)) continue;
    }
    if (pid) {
      const bucket = bucketFor(pid);
      if (session && !session.pid) {
        // The call supplied a pid for a previously pid-less session: one merged record, not two.
        sessionOnly.delete(session.key);
        session.pid = pid;
        bucket.sessions.push(session);
      }
      bucket.calls.push({ ...call, harness });
      continue;
    }
    if (session) {
      const entry = sessionOnly.get(session.key);
      if (entry) entry.calls.push(call);
      else callOnly.set(session.key, { harness, calls: [...(callOnly.get(session.key)?.calls ?? []), call] });
      continue;
    }
    // A live call without any pid or matching session is still connection evidence.
    const key = `${call.harness}:${call.originId || call.id || "call"}`;
    let entry = callOnly.get(key);
    if (!entry) {
      entry = { harness: call.harness, calls: [] };
      callOnly.set(key, entry);
    }
    entry.calls.push(call);
  }

  const records = [];
  const usedPids = new Set();
  const usedIds = new Set();
  const addRecord = (record) => {
    if (!record) return false;
    if (record.pid && usedPids.has(record.pid)) return false;
    if (usedIds.has(record.id)) return false;
    if (record.pid) usedPids.add(record.pid);
    usedIds.add(record.id);
    records.push(record);
    return true;
  };

  const connectedRecord = (pid, bucket, fallbackIdentity) => {
    const harness = pickHarness(bucket, fallbackIdentity);
    const callsRunning = bucket.calls.length;
    const anyWorkingSession = bucket.sessions.some((session) => session.status === "working");
    const status = anyWorkingSession || callsRunning > 0 ? "working" : "idle";
    const doing = doingFromCalls(bucket.calls);
    return {
      id: `pid:${pid}`,
      pid,
      harness,
      name: displayName(harness, fallbackIdentity?.name),
      source: "mcp",
      status,
      description: describeConnected({ status, doing, helpers: callsRunning }),
      lastSeenAt: evidenceAt,
      chats: [
        ...bucket.sessions.map((session) => session.key),
        ...bucket.calls.map((call) => call.sessionKey),
        ...closedChatsOf(pid),
      ],
    };
  };

  // A desktop app whose chats run in processes of their own is already shown by those chats,
  // unless it also has closed ones: they need a card that they belong to.
  const shownByChats = new Set();
  for (const pid of evidenceByPid.keys()) {
    const entry = rawByPid.get(pid);
    const harness = entry && harnessOf(entry);
    if (!harness) continue;
    for (const parent of entry.parents) {
      if (harnessOf(rawByPid.get(parent)) === harness) shownByChats.add(parent);
    }
  }
  const plainRecord = (entry, harness, name, source, status, description, links = {}) => ({
    id: `pid:${entry.pid}`, pid: entry.pid, harness, name, source, status, description, lastSeenAt: rawSeenAt, ...links,
  });
  const callsOfHelper = (entry) => liveCalls
    .filter((call) => call.pid && (call.pid === entry.pid || entry.parents.includes(call.pid)))
    .map((call) => call.id);

  // External GUI apps often run several helper processes of the same name. Only processes
  // with a window count, unless none has one (then one representative shows the app running).
  const externalGuiGroups = new Map();
  const hiddenCandidate = (group, entry, identity) => {
    if (!group.chosen || entry.pid < group.chosen.entry.pid) group.chosen = { entry, identity };
  };
  for (const entry of rawByPid.values()) {
    const evidence = evidenceByPid.get(entry.pid);
    evidenceByPid.delete(entry.pid);
    const identity = identifyProcess(entry);
    // A reused PID is not evidence: reject a restored/live session binding when the current
    // executable clearly belongs to a different known harness or external app.
    const bucket = evidence && !(identity && identity.harness !== pickHarness(evidence, identity))
      ? evidence
      : undefined;
    if (bucket) {
      addRecord(connectedRecord(entry.pid, bucket, identity));
      if (identity?.external && identity.gui) {
        const group = externalGuiGroups.get(identity.harness) ?? { shown: true, chosen: null };
        group.shown = true;
        externalGuiGroups.set(identity.harness, group);
      }
      continue;
    }
    const starter = rawByPid.get(entry.parents[0]);
    if (helpers.has(entry.pid)) {
      // A helper may start more processes of its own; the first one stands for all of them.
      if (!identity || entry.parents.some((pid) => helpers.has(pid))) continue;
      addRecord(plainRecord(entry, identity.harness, identity.name, "mcp", "working", HELPER_DESCRIPTION, {
        calls: callsOfHelper(entry),
      }));
      continue;
    }
    if (!identity) {
      // What a listed AI app started itself is a part of that app.
      if (starter || !looksLikeAiProcess(entry)) continue;
      const name = cleanText(rawBaseName(entry.name) || rawBaseName(entry.path), MAX_NAME) || "AI process";
      addRecord(plainRecord(entry, "other", name, "unknown", "unknown", FOREIGN_DESCRIPTION));
      continue;
    }
    const chats = closedChatsOf(entry.pid);
    if (shownByChats.has(entry.pid) && !chats.length) continue;
    const visible = identity.external
      ? (!identity.gui || entry.window !== false)
      : countsAsOpen(entry);
    if (identity.external && identity.gui) {
      const group = externalGuiGroups.get(identity.harness) ?? { shown: false, chosen: null };
      if (visible) group.shown = true;
      else hiddenCandidate(group, entry, identity);
      externalGuiGroups.set(identity.harness, group);
    }
    if (!visible) continue;
    // An app that ran a chat of the hub is no stranger, even when only that chat was connected.
    if (chats.length) {
      const description = shownByChats.has(entry.pid) ? OTHER_CHATS_CLOSED_DESCRIPTION : CHATS_CLOSED_DESCRIPTION;
      addRecord(plainRecord(entry, identity.harness, identity.name, "mcp", "unknown", description, { chats }));
      continue;
    }
    if (connectedApps.has(entry.pid)) {
      addRecord(plainRecord(entry, identity.harness, identity.name, "mcp", "unknown", CONNECTED_DESCRIPTION));
      continue;
    }
    if (starter && !identity.gui && identifyProcess(starter)?.harness === identity.harness && countsAsOpen(starter)) continue;
    addRecord(plainRecord(entry, identity.harness, identity.name, "foreign", "unknown", FOREIGN_DESCRIPTION));
  }
  for (const group of externalGuiGroups.values()) {
    if (group.shown || !group.chosen) continue;
    const { entry, identity } = group.chosen;
    addRecord(plainRecord(entry, identity.harness, identity.name, "foreign", "unknown", FOREIGN_DESCRIPTION));
  }

  // Live sessions whose process is alive but not in the OS list (for example a node-run harness).
  for (const [pid, bucket] of evidenceByPid) {
    addRecord(connectedRecord(pid, bucket));
  }

  // Connected sessions without a pid are still live hub sessions.
  for (const [key, entry] of sessionOnly) {
    const helpers = entry.calls.length;
    const doing = doingFromCalls(entry.calls);
    const status = entry.session.status === "working" || helpers > 0 ? "working" : "idle";
    addRecord({
      id: `session:${key}`,
      pid: null,
      harness: entry.session.harness,
      name: displayName(entry.session.harness),
      source: "mcp",
      status,
      description: describeConnected({ status, doing, helpers }),
      lastSeenAt: evidenceAt,
      chats: [key],
    });
  }
  for (const [key, entry] of callOnly) {
    if (usedIds.has(`session:${key}`)) continue;
    const helpers = entry.calls.length;
    const doing = doingFromCalls(entry.calls);
    addRecord({
      id: `session:${key}`,
      pid: null,
      harness: entry.harness,
      name: displayName(entry.harness),
      source: "mcp",
      status: "working",
      description: describeConnected({ status: "working", doing, helpers }),
      lastSeenAt: evidenceAt,
      chats: entry.calls.map((call) => call.sessionKey),
    });
  }

  records.sort(compareRecords);
  return records.slice(0, maxRecords).map((record) => sanitizeInventoryRecord(record)).filter(Boolean);
}

function pickHarness(bucket, fallbackIdentity) {
  for (const session of bucket.sessions) {
    if (Object.hasOwn(HARNESSES, session.harness)) return session.harness;
  }
  for (const call of bucket.calls) {
    if (Object.hasOwn(HARNESSES, call.harness)) return call.harness;
  }
  if (fallbackIdentity?.harness) return fallbackIdentity.harness;
  return "other";
}

/**
 * Merge restored (cached) inventory with freshly computed live records while discovery is
 * still loading. Live records win; restored MCP records are regenerated from restored
 * sessions, and stale or dead foreign entries are dropped.
 */
export function mergeProcessInventory(live, cached, {
  isAlive = defaultIsAlive,
  now = Date.now(),
  maxAgeMs = RESTORED_MAX_AGE_MS,
  limit = INVENTORY_LIMIT,
} = {}) {
  const t = finiteNumber(now) ?? Date.now();
  const maxRecords = clampLimit(limit);
  const records = [];
  const usedPids = new Set();
  const usedIds = new Set();
  const add = (raw) => {
    const record = sanitizeInventoryRecord(raw);
    if (!record) return;
    if (record.pid && usedPids.has(record.pid)) return;
    if (usedIds.has(record.id)) return;
    if (record.pid) usedPids.add(record.pid);
    usedIds.add(record.id);
    records.push(record);
  };
  for (const raw of Array.isArray(live) ? live : []) add(raw);
  for (const raw of Array.isArray(cached) ? cached : []) {
    const record = sanitizeInventoryRecord(raw);
    if (!record || record.source === "mcp") continue;
    if (record.lastSeenAt === undefined) continue;
    if (t - record.lastSeenAt > maxAgeMs || record.lastSeenAt > t + 60_000) continue;
    if (record.pid && !safeAlive(isAlive, record.pid)) continue;
    add(record);
  }
  records.sort(compareRecords);
  return records.slice(0, maxRecords);
}
