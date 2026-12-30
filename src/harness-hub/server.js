// HTTP server and window state of the Harness Hub. Process, browser and file cleanup live elsewhere.
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isAlive } from "../locks.js";
import { LIMITS, applyItem, cut, normalizeEnd, normalizeInfo } from "../live-transcript.js";
import {
  HARNESSES, ITEM_KINDS, ITEM_STATES, WINDOW_VERSION, folderLabel, isPlainObject, normalizeSession,
} from "./protocol.js";
import { DEFAULT_SETTINGS, readSettings, settingsError, updateSettings } from "./settings.js";
import { readUses } from "../metrics/use-counter.js";
import { loadConfig } from "../config.js";
import { readRequestBody } from "../limited-body.js";
import { listRuns, readProjectRoots } from "../pipeline/run.js";
import { listPresetTemplates } from "../pipeline/templates.js";
import { pluginPresets } from "../plugins/extensions.js";
import { repairPlugins } from "../plugins/store.js";
import { PRESETS, PRESET_OVERRIDE_SETTING_KEYS, presetOverridesFromSettings, resolvePreset } from "../pipeline/presets.js";
import { discoverSelectableModels } from "../pipeline/models-catalog.js";
import { readModel as probeModel } from "./model-probe.js";
import { listHubPlugins, readAppPlugins as readRealAppPlugins } from "./plugin-list.js";
import { createSessions, rememberRecent } from "./sessions.js";
import { INVENTORY_LIMIT, appsOfChats, buildProcessInventory, mergeProcessInventory, openApps } from "./process-inventory.js";
import { SNAPSHOT_TTL_MS, buildSnapshot, readSnapshot, removeSnapshot, writeSnapshot } from "./snapshot.js";
import { createSkillRoutes } from "./skill-routes.js";
import { createReaRoutes } from "./rea-routes.js";
import { createIndexRoutes } from "./index-routes.js";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const FEED_LIMIT = 8 * 1024 * 1024;
const SESSION_LIMIT = 64 * 1024;
const PAGE_LIMIT = 2048;
// Twelve role overrides at their largest valid fields are about 13 KiB as JSON, with escapes.
const SETTINGS_LIMIT = 16 * 1024;
const CLOSE_WAIT_MS = 300;

function sameToken(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function cookieValue(header, name) {
  if (typeof header !== "string") return undefined;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

function normalizeItemOp(op) {
  if (!isPlainObject(op) || typeof op.key !== "string" || !op.key) return undefined;
  const out = { key: cut(op.key, LIMITS.key) };
  if (ITEM_KINDS.has(op.kind)) out.kind = op.kind;
  if (typeof op.text === "string") out.text = cut(op.text, LIMITS.text);
  if (op.append === true) out.append = true;
  if (ITEM_STATES.has(op.state)) out.state = op.state;
  if (typeof op.detail === "string") out.detail = cut(op.detail, LIMITS.detail);
  return out;
}

function readPackageVersion(hubRoot) {
  try {
    const pkg = JSON.parse(readFileSync(join(hubRoot, "package.json"), "utf8"));
    return pkg && typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

const PAGE_TYPES = new Map([[".js", "text/javascript; charset=utf-8"], [".css", "text/css; charset=utf-8"], [".ttf", "font/ttf"], [".png", "image/png"]]);
/** The page folder itself and the folders in it that are served, by their path in it. */
const PAGE_FOLDERS = ["", "fonts/", "new-look/", "providers/"];

/** The page folder is read once so an update that replaces files cannot mix versions. */
export function loadPageFiles(pageDir) {
  const index = readFileSync(join(pageDir, "index.html"), "utf8");
  const files = new Map();
  for (const folder of PAGE_FOLDERS) {
    if (!existsSync(join(pageDir, folder))) continue;
    for (const entry of readdirSync(join(pageDir, folder), { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
      const type = PAGE_TYPES.get(extname(name).toLowerCase());
      if (!type || /\.test\.js$/i.test(name)) continue;
      files.set(folder + name, { body: readFileSync(join(pageDir, folder, name)), type });
    }
  }
  return { index, files };
}

function defaultTranscriptMtime(path) {
  try {
    if (typeof path !== "string" || !path || !isAbsolute(path) || !/\.jsonl$/i.test(path)) return undefined;
    const link = lstatSync(path);
    if (link.isSymbolicLink() || !link.isFile()) return undefined;
    const stat = statSync(path);
    return stat.isFile() ? stat.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

function callChars(call) {
  let total = 0;
  for (const item of call.items) {
    total += typeof item.text === "string" ? item.text.length : 0;
    total += typeof item.detail === "string" ? item.detail.length : 0;
  }
  return total;
}

function publicInfo(info, sessionKey) {
  const out = {};
  if (isPlainObject(info)) {
    for (const key of Object.keys(info)) {
      if (key === "origin" || key === "transcript" || key === "pid") continue;
      out[key] = info[key];
    }
  }
  if (sessionKey) out.session = sessionKey;
  return out;
}

export function createWindowServer({
  pageDir,
  pages,
  hubRoot = HUB_ROOT,
  skillsRoot = join(hubRoot, "skills"),
  stateDir,
  hubToken = randomBytes(32).toString("hex"),
  viewToken = randomBytes(32).toString("hex"),
  version,
  platform = process.platform,
  now = Date.now,
  isAlive: alive = isAlive,
  checkMs = 1000,
  pingMs = 10000,
  probeMs = 5000,
  serversMs = 5000,
  feedStaleMs = 45000,
  windowCloseMs = 3000,
  harnessQuietMs = 10000,
  quietMs = 4 * 60 * 60 * 1000,
  sleepJumpMs,
  openTtlMs = 30000,
  readModel = probeModel,
  transcriptMtime = defaultTranscriptMtime,
  onOpenUsed,
  onBounds,
  onShow,
  onSettings,
  onExitRequest,
  onExit,
  onPageConnected,
  onCheck,
  readServers = () => [],
  projectRoots,
  discoverModels,
  modelsCacheTtlMs = 5 * 60 * 1000,
  listTools = async () => (await import("./tool-list.js")).listHubTools({ config: loadConfig(), stateDir }),
  toolsCacheTtlMs = 5 * 60 * 1000,
  indexSources, // tests and the demo have made-up indexes
  readAppPlugins,
  pluginsCacheTtlMs = 5 * 60 * 1000,
  rea,
  checkUpdate,
  checkUpdateOnLaunch = false,
  onRestart,
  onUpdate,
  onClientUpdate,
  onManager,
  snapshotDebounceMs = 750,
  snapshotTtlMs = SNAPSHOT_TTL_MS,
  processLimit = INVENTORY_LIMIT,
} = {}) {
  const loadedPages = pages ?? loadPageFiles(pageDir);
  let settings = stateDir ? readSettings(stateDir) : { ...DEFAULT_SETTINGS };
  let settingsRev = 0;
  const observedVersion = typeof version === "string" ? version : readPackageVersion(hubRoot);
  const canPin = platform === "win32";
  const store = createSessions({ now, isAlive: alive });
  const calls = [];
  const callMap = new Map();
  // Restart recovery: restore fresh sanitized session metadata and process inventory.
  let restoredSnapshot;
  if (stateDir) {
    try { restoredSnapshot = readSnapshot(stateDir, { now: now(), maxAgeMs: snapshotTtlMs }); } catch { restoredSnapshot = undefined; }
  }
  if (restoredSnapshot?.sessions?.length) {
    try { store.restoreSessions(restoredSnapshot.sessions, { at: now(), maxAgeMs: snapshotTtlMs }); } catch { /* snapshot never breaks the window */ }
  }
  let mcpServers = []; // running hub MCP servers: { pid, ppid, harness }
  let mcpServersAt = -Infinity;
  let restoredProcesses = Array.isArray(restoredSnapshot?.processes) ? restoredSnapshot.processes : [];
  let rawProcesses; // undefined: loading, null: unavailable, array: ready raw process list
  let lastRawProcessesJson;
  let processesObservedAt = now();
  let evidenceStamp = now();
  let processesPayload = { state: "loading", processes: [] };
  const appOfChat = new Map(); // chat key to the pid of the desktop app that started the chat's own program
  let processesJson = "";
  let snapshotTimer = null;
  const hubs = new Map();
  const knownHubs = new Set();
  const streams = new Set();
  const lastProbeByKey = new Map();
  const lastMtimeByKey = new Map();
  let openCode = null;
  let openCodeExpiresAt = 0;
  let windowsOpened = 0;
  const newestWrites = new Map();
  let checkTimer = null;
  let exiting = false;
  let closeSent = false;
  let serverClosing = false;
  let pageConnected = false;
  let windowClosed = false;
  let streamEmptySince = null;
  let harnessesOpen = null;
  let sawHarness = false;
  let harnessQuietSince = null;
  let lastActivityAt = now();
  let lastTickAt = 0;
  let lastPingAt = now();
  let lastProbeRun = 0;
  let exitHookRunning = false;
  let bounds;
  let cachedModels = null;
  let cachedModelsAt = 0;
  let cachedModelsSeq = 0;
  let modelsDiscoverySeq = 0;
  let modelsPending = null;
  let modelsPendingForced = false;
  let toolList = null; // the last look at the tools: { at, groups }, with a promise of the groups
  let cachedPluginApps = null;
  let cachedPluginAppsAt = 0;
  let pluginAppsPending = null;
  let updateStatus = null;
  let updateProgress = null;
  let agentApps = "";
  let updateCheckPending = null;
  let updateCheckPendingForced = false;
  let updateCheckSeq = 0;
  let updateStatusSeq = 0;
  let updateInFlight = false;
  let clientUpdateInFlight = false;
  let restarting = false;

  function defaultUpdateStatus(overrides = {}) {
    return {
      checkedAt: null,
      currentVersion: observedVersion,
      latestVersion: null,
      latestTag: null,
      available: false,
      packaged: false,
      releaseUrl: null,
      message: "Update checks are unavailable.",
      warning: null,
      ...overrides,
    };
  }

  async function runUpdateCheck(force = false) {
    if (typeof checkUpdate !== "function") return defaultUpdateStatus();
    if (!force && updateStatus && !updateStatus.warning) return updateStatus;
    if (updateCheckPending && (!force || updateCheckPendingForced)) return updateCheckPending;
    const seq = ++updateCheckSeq;
    const pending = Promise.resolve()
      .then(() => checkUpdate({ force }))
      .then((result) => (isPlainObject(result)
        ? result
        : defaultUpdateStatus({ checkedAt: now(), message: "Up to date", warning: "Could not check for updates." })))
      .catch(() => defaultUpdateStatus({
        checkedAt: now(),
        message: "Up to date",
        warning: "Could not check for updates.",
      }))
      .then((nextStatus) => {
        if (seq >= updateStatusSeq) {
          updateStatus = nextStatus;
          updateStatusSeq = seq;
          if (!serverClosing && !exiting) broadcast({ type: "update", update: updateStatus });
        }
        return nextStatus;
      })
      .finally(() => {
        if (updateCheckPending === pending) {
          updateCheckPending = null;
          updateCheckPendingForced = false;
        }
      });
    updateCheckPending = pending;
    updateCheckPendingForced = Boolean(force);
    return pending;
  }

  function headers(res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", CSP);
  }

  function reply(res, status, body = "") {
    if (!res.headersSent) res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
    else res.statusCode = status;
    res.end(body);
  }

  function json(res, status, value) {
    if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    else res.statusCode = status;
    res.end(JSON.stringify(value));
  }

  function sendPage(res, status, body, type, extraHeaders = {}) {
    res.writeHead(status, { "Content-Type": type, ...extraHeaders });
    res.end(body);
  }

  function writeLine(res, value) {
    if (res.destroyed || res.writableEnded) return false;
    try {
      res.write(JSON.stringify(value) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  function broadcast(value) {
    for (const res of [...streams]) {
      if (!writeLine(res, value)) streams.delete(res);
    }
  }

  function broadcastAll(outbox) {
    for (const message of outbox) broadcast(message);
  }

  function removeCallObject(id) {
    callMap.delete(id);
    const index = calls.findIndex((call) => call.id === id);
    if (index >= 0) calls.splice(index, 1);
  }

  function appendResult(result, outbox) {
    if (!result) return;
    for (const event of result.events ?? []) {
      outbox.push(event);
      if (event.type !== "session-gone") continue;
      lastProbeByKey.delete(event.key);
      lastMtimeByKey.delete(event.key);
    }
    for (const id of result.emptyIds ?? []) {
      const call = callMap.get(id);
      if (!call) continue;
      call.items = [];
      outbox.push({ type: "change", change: snapshot(call) });
    }
    const dropIds = [];
    for (const id of result.dropIds ?? []) {
      if (!callMap.has(id)) continue;
      dropIds.push(id);
      removeCallObject(id);
    }
    if (dropIds.length) outbox.push({ type: "drop", ids: dropIds });
  }

  function snapshot(call) {
    const change = { id: call.id, reset: true };
    const info = publicInfo(call.info, store.sessionOfCall(call.id));
    if (Object.keys(info).length) change.info = info;
    if (call.doing !== undefined) change.doing = call.doing;
    change.items = call.items.map((item) => {
      const out = { key: item.key, kind: item.kind, text: item.text };
      if (item.state !== undefined) out.state = item.state;
      if (item.detail !== undefined) out.detail = item.detail;
      return out;
    });
    if (call.end) change.end = { ...call.end };
    return change;
  }

  function probeSession(key, transcript, outbox) {
    if (typeof transcript !== "string" || !transcript) return;
    let model = null;
    let effort = null;
    try {
      const probed = readModel(transcript);
      if (probed) {
        model = probed.model ?? null;
        effort = probed.effort ?? null;
      }
    } catch { /* a transcript probe never breaks the window */ }
    let mtime;
    try { mtime = transcriptMtime(transcript); } catch { mtime = undefined; }
    let observed;
    const t = now();
    if (typeof mtime === "number" && Number.isFinite(mtime)) {
      if (!lastMtimeByKey.has(key) || lastMtimeByKey.get(key) !== mtime) {
        lastMtimeByKey.set(key, mtime);
        observed = t;
      }
    }
    const result = store.updateTranscript(key, { at: t, mtimeMs: observed, model, effort });
    appendResult(result, outbox);
    lastProbeByKey.set(key, t);
  }

  function applySessionReport(raw, outbox = []) {
    const normalized = normalizeSession(raw);
    if (!normalized) return false;
    const result = store.report(normalized);
    appendResult(result, outbox);
    sawHarness = true;
    lastActivityAt = now();
    const key = `${normalized.harness}:${normalized.id}`;
    if (normalized.event === "stop") {
      const transcript = normalized.transcript ?? store.transcriptOf(key);
      if (transcript) probeSession(key, transcript, outbox);
    } else {
      lastProbeByKey.delete(key);
      lastMtimeByKey.delete(key);
    }
    evidenceStamp = now();
    publishProcesses(outbox);
    scheduleSnapshot();
    return true;
  }

  function applyChange(record, hubId, hubPid, outbox) {
    const id = cut(record.id, LIMITS.key);
    let call = callMap.get(id);
    const change = { id };
    let created = false;
    let revived = false;
    if (record.reset === true) {
      change.reset = true;
      if (!call) {
        call = { id, hubId, hubPid, info: {}, doing: undefined, items: [], end: undefined };
        calls.push(call);
        callMap.set(id, call);
        created = true;
      } else {
        call.items = [];
        call.doing = undefined;
        if (call.end) {
          call.end = undefined;
          revived = true;
        }
        call.hubId = hubId;
        call.hubPid = hubPid;
      }
    } else {
      if (!call) return;
      if (call.end?.status === "stopped" && !Object.hasOwn(record, "end")) {
        call.end = undefined;
        revived = true;
      }
      call.hubId = hubId;
      call.hubPid = hubPid;
    }
    let infoDelta;
    if (record.info !== undefined) {
      const info = normalizeInfo(record.info);
      if (info) {
        call.info = { ...(call.info ?? {}), ...info };
        infoDelta = info;
        if (info.origin) sawHarness = true;
      }
    }
    if (typeof record.doing === "string") {
      call.doing = cut(record.doing, LIMITS.doing);
      change.doing = call.doing;
    }
    if (Array.isArray(record.items)) {
      const applied = [];
      for (const rawOp of record.items) {
        const op = normalizeItemOp(rawOp);
        if (!op) continue;
        if (!applyItem(call.items, op)) continue;
        applied.push(op);
      }
      if (applied.length) change.items = applied;
    }
    let end;
    if (record.end !== undefined) {
      end = normalizeEnd(record.end);
      if (end) {
        call.end = end;
        change.end = end;
      }
    }
    if (created) {
      appendResult(store.addCall({ id, hubId, hubPid: call.hubPid, info: call.info }), outbox);
    } else {
      appendResult(store.updateCall({ id, hubId, hubPid: call.hubPid, info: call.info }), outbox);
    }
    if (revived) appendResult(store.reviveCall(id), outbox);
    if (end) appendResult(store.endCall(id, end), outbox);
    if (!callMap.has(id)) return;
    if (infoDelta) change.info = publicInfo(infoDelta, store.sessionOfCall(id));
    // Only a reset takes back the "stopped" that the page already shows.
    outbox.push({ type: "change", change: revived ? snapshot(call) : change });
    const charsResult = store.setCallChars(id, callChars(call));
    appendResult(charsResult, outbox);
  }

  function knownInfo() {
    return {
      sessions: store.knownChats(),
      hubs: [...new Set([...knownHubs, ...store.hubIds()])],
    };
  }

  function canCloseHarnesses() {
    return settings.closeWithHarnesses === true
      && harnessesOpen !== null
      && sawHarness === true
      && harnessesOpen.length === 0
      && store.runningCallCount() === 0
      && store.workingCount() === 0;
  }

  function canCloseQuiet() {
    return now() - lastActivityAt >= quietMs && (harnessesOpen === null || !sawHarness);
  }

  function canEnd(reason) {
    // A restart ends this window itself, after its replacement has started.
    if (updateInFlight || restarting) return false;
    if (reason === "window-closed") {
      if (windowClosed) return true;
      return pageConnected && streams.size === 0 && streamEmptySince !== null && now() - streamEmptySince >= windowCloseMs;
    }
    if (reason === "harnesses") return canCloseHarnesses();
    if (reason === "quiet") return canCloseQuiet();
    return false;
  }

  function markExiting() {
    if (!exiting) {
      exiting = true;
      if (checkTimer) clearInterval(checkTimer);
      checkTimer = null;
      cancelSnapshotTimer();
    }
    sendClose();
  }

  function sendClose() {
    if (!closeSent) {
      closeSent = true;
      broadcast({ type: "close" });
    }
  }

  async function requestExit(reason) {
    if (exiting || exitHookRunning) return;
    exitHookRunning = true;
    let allow = false;
    try {
      allow = onExitRequest ? await onExitRequest(reason) : true;
    } catch {
      allow = false;
    }
    exitHookRunning = false;
    if (!allow) return;
    if (!exiting && !canEnd(reason)) return;
    markExiting();
    try { onExit?.(reason); } catch { /* the window process still exits */ }
  }

  /** What the last automatic update of the agent apps did, as one line. */
  function setAgentApps(text) {
    if (text === agentApps) return;
    agentApps = text;
    broadcast({ type: "agentApps", text });
  }

  function setHarnesses(open) {
    let next = null;
    if (Array.isArray(open)) {
      const seen = new Set();
      next = [];
      for (const harness of open) {
        if (typeof harness === "string" && Object.hasOwn(HARNESSES, harness) && !seen.has(harness)) {
          seen.add(harness);
          next.push(harness);
        }
      }
    }
    if (next !== null && next.length > 0) {
      sawHarness = true;
      harnessQuietSince = null;
    }
    if (JSON.stringify(next) === JSON.stringify(harnessesOpen)) return;
    harnessesOpen = next;
    broadcast({ type: "harnesses", open: harnessesOpen });
  }

  function inventoryCalls() {
    const out = [];
    for (const call of calls) {
      const origin = call.info && typeof call.info === "object" ? call.info.origin : undefined;
      out.push({
        id: call.id,
        doing: call.doing,
        running: !call.end,
        hubPid: call.hubPid,
        pid: call.info?.pid,
        origin,
        sessionKey: store.sessionOfCall(call.id),
      });
    }
    return out;
  }

  /** True while any helper call is live, so background REA activation waits until sessions are idle. */
  function isLiveCallRunning() {
    return calls.some((call) => !call.end) || store.runningCallCount() > 0;
  }

  function refreshServers() {
    if (now() - mcpServersAt < serversMs) return;
    mcpServersAt = now();
    try { mcpServers = readServers(); } catch { mcpServers = []; }
  }

  /** The closed chats whose app is still open. An app is remembered while its chat runs, and forgotten with either. */
  function closedChatsOfApps(processes, sessions) {
    for (const [key, pid] of appsOfChats(processes, sessions)) appOfChat.set(key, pid);
    const chats = new Map(store.sessions().map((session) => [session.key, session]));
    const open = openApps(processes);
    // Another program may get the pid of an app that closed: the harness must still be the chat's.
    for (const [key, pid] of appOfChat) {
      if (!chats.has(key) || open.get(pid) !== chats.get(key).harness) appOfChat.delete(key);
    }
    return [...appOfChat].filter(([key]) => chats.get(key).status === "closed").map(([key, pid]) => ({ key, pid }));
  }

  function computeProcesses() {
    if (rawProcesses === null) return { state: "unavailable", processes: [] };
    refreshServers();
    const processes = Array.isArray(rawProcesses) ? rawProcesses : [];
    const sessions = store.inventorySessions();
    const live = buildProcessInventory({
      processes,
      sessions,
      closedChats: closedChatsOfApps(processes, sessions),
      calls: inventoryCalls(),
      servers: mcpServers,
      isAlive: alive,
      now: evidenceStamp,
      processSeenAt: processesObservedAt,
      limit: processLimit,
    });
    if (Array.isArray(rawProcesses)) {
      return { state: live.length ? "ready" : "empty", processes: live };
    }
    let merged = live;
    try {
      merged = mergeProcessInventory(live, restoredProcesses, {
        isAlive: alive,
        now: now(),
        maxAgeMs: snapshotTtlMs,
        limit: processLimit,
      });
    } catch { merged = live; }
    return { state: "loading", processes: merged };
  }

  function publishProcesses(outbox) {
    let next;
    try { next = computeProcesses(); } catch { next = { state: "unavailable", processes: [] }; }
    const json = JSON.stringify(next);
    if (json === processesJson) return false;
    processesJson = json;
    processesPayload = next;
    const event = { type: "processes", state: next.state, processes: next.processes };
    if (outbox) outbox.push(event);
    else broadcast(event);
    return true;
  }

  function setProcesses(value) {
    if (Array.isArray(value)) {
      let json;
      try { json = JSON.stringify(value); } catch { json = undefined; }
      if (rawProcesses !== null && Array.isArray(rawProcesses) && json !== undefined && json === lastRawProcessesJson) return;
      lastRawProcessesJson = json;
      rawProcesses = value;
      restoredProcesses = [];
      processesObservedAt = now();
    } else {
      lastRawProcessesJson = undefined;
      rawProcesses = null;
    }
    const changed = publishProcesses();
    if (changed) scheduleSnapshot();
  }

  function cancelSnapshotTimer() {
    if (snapshotTimer) clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }

  function writeSnapshotNow() {
    if (!stateDir) return false;
    try {
      const savedAt = now();
      // The watcher reports only changes, so its current list is still true now, however old it is.
      const processes = Array.isArray(rawProcesses)
        ? processesPayload.processes.map((process) => ({ ...process, lastSeenAt: savedAt }))
        : processesPayload.processes;
      const snapshot = buildSnapshot({ sessions: store.snapshotSessions(), processes, now: savedAt });
      if (!snapshot.sessions.length && !snapshot.processes.length) {
        removeSnapshot(stateDir);
        return true;
      }
      writeSnapshot(stateDir, snapshot);
      return true;
    } catch {
      return false;
    }
  }

  function flushSnapshot() {
    cancelSnapshotTimer();
    return writeSnapshotNow();
  }

  function clearSnapshot() {
    cancelSnapshotTimer();
    removeSnapshot(stateDir);
  }

  function scheduleSnapshot() {
    if (!stateDir || snapshotTimer || exiting || serverClosing) return;
    const wait = Number.isFinite(snapshotDebounceMs) && snapshotDebounceMs >= 0 ? snapshotDebounceMs : 750;
    try {
      snapshotTimer = setTimeout(() => {
        snapshotTimer = null;
        if (!exiting && !serverClosing) writeSnapshotNow();
      }, wait);
      snapshotTimer.unref?.();
    } catch { snapshotTimer = null; }
  }

  processesPayload = computeProcesses();
  processesJson = JSON.stringify(processesPayload);

  function noteBrowserExited() {
    if (exiting) return;
    if (streams.size > 0) return;
    windowClosed = true;
    void requestExit("window-closed");
  }

  /**
   * A window that connected but never showed anything: wait for the next one as at startup. Its stream may
   * not have closed yet when its process is reported gone; when it closes, it no longer counts.
   */
  function forgetPage() {
    pageConnected = false;
    streamEmptySince = null;
  }

  function noteStreamClosed() {
    if (streams.size > 0 || !pageConnected || exiting || serverClosing) return;
    streamEmptySince = now();
  }

  function probeWorkingSessions(outbox) {
    const t = now();
    if (probeMs > 0 && t - lastProbeRun < probeMs) return;
    lastProbeRun = t;
    for (const session of store.transcriptSessions()) {
      if (session.status !== "working") continue;
      const last = lastProbeByKey.get(session.key);
      if (last !== undefined && t - last < probeMs) continue;
      probeSession(session.key, session.transcript, outbox);
    }
  }

  function checkHubs(outbox) {
    const t = now();
    for (const [hubId, hub] of [...hubs]) {
      const dead = !alive(hub.pid);
      const stale = t - hub.lastAt > feedStaleMs;
      if (!dead && !stale) continue;
      hubs.delete(hubId);
      for (const call of calls) {
        if (call.hubId !== hubId || call.end) continue;
        call.end = { status: "stopped", at: t };
        outbox.push({ type: "change", change: { id: call.id, end: { ...call.end } } });
        appendResult(store.endCall(call.id, call.end), outbox);
      }
    }
  }

  function evaluateExits() {
    if (exiting) return;
    if (canEnd("window-closed")) {
      void requestExit("window-closed");
      return;
    }
    const t = now();
    if (canCloseHarnesses()) {
      if (harnessQuietSince === null) harnessQuietSince = t;
      if (t - harnessQuietSince >= harnessQuietMs) {
        void requestExit("harnesses");
        return;
      }
    } else {
      harnessQuietSince = null;
    }
    if (canCloseQuiet()) void requestExit("quiet");
  }

  function check() {
    if (exiting) return;
    const t = now();
    const last = lastTickAt;
    lastTickAt = t;
    if (last > 0) {
      const threshold = sleepJumpMs ?? Math.max(10_000, checkMs * 5);
      if (t - last > threshold) {
        // The computer slept: restart every waiting time instead of closing on wake.
        if (pageConnected && streams.size === 0) streamEmptySince = t;
        if (harnessQuietSince !== null) harnessQuietSince = t;
        lastActivityAt = t;
        for (const hub of hubs.values()) hub.lastAt = t;
        store.restartWaits(t);
        return;
      }
    }
    const outbox = [];
    appendResult(store.sweep(harnessesOpen), outbox);
    checkHubs(outbox);
    probeWorkingSessions(outbox);
    if (pingMs > 0 && t - lastPingAt >= pingMs) {
      lastPingAt = t;
      outbox.push({ type: "ping" });
    }
    syncSettingsFromDisk(outbox);
    try { onCheck?.(); } catch { /* an extra look never breaks the window */ }
    const processesChanged = publishProcesses(outbox);
    if (processesChanged || outbox.some((event) =>
      event.type === "session" || event.type === "session-gone" || event.type === "change" || event.type === "drop")) {
      scheduleSnapshot();
    }
    broadcastAll(outbox);
    evaluateExits();
  }

  function armOpen() {
    openCode = randomBytes(16).toString("hex");
    openCodeExpiresAt = now() + openTtlMs;
    return openCode;
  }

  function hubAuthorized(req, res) {
    if (req.method !== "POST") {
      reply(res, 403);
      return false;
    }
    const authorization = req.headers.authorization;
    const token = typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice(7) : undefined;
    if (!sameToken(token, hubToken)) {
      reply(res, 403);
      return false;
    }
    if ("origin" in req.headers) {
      reply(res, 403);
      return false;
    }
    if (exiting) {
      req.resume();
      json(res, 410, { exiting: true });
      return false;
    }
    return true;
  }

  function feed(res, req) {
    if (!hubAuthorized(req, res)) return;
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) return reply(res, 400);
    return readRequestBody(req, FEED_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      if (exiting) return json(res, 410, { exiting: true });
      let body;
      try { body = JSON.parse(text); } catch { return reply(res, 400); }
      if (!isPlainObject(body)) return reply(res, 400);
      if (body.v !== WINDOW_VERSION) return json(res, 410, { exiting: true });
      if (typeof body.hub !== "string" || !body.hub || body.hub.length > 128
          || !Number.isSafeInteger(body.pid) || body.pid <= 0
          || !Array.isArray(body.calls)) {
        return reply(res, 400);
      }
      for (const record of body.calls) {
        if (!isPlainObject(record) || typeof record.id !== "string" || !record.id) return reply(res, 400);
        if (Object.hasOwn(record, "end") && normalizeEnd(record.end) === undefined) return reply(res, 400);
        const id = cut(record.id, LIMITS.key);
        if (!callMap.has(id) && record.reset !== true) return json(res, 409, { resync: true });
      }
      const t = now();
      hubs.set(body.hub, { pid: body.pid, lastAt: t });
      rememberRecent(knownHubs, body.hub);
      lastActivityAt = t;
      const own = calls.filter((call) => call.hubId === body.hub);
      if (!body.calls.length && own.some((call) => call.end?.status === "stopped") && own.every((call) => call.end)) {
        return json(res, 409, { resync: true });
      }
      const outbox = [];
      for (const record of body.calls) applyChange(record, body.hub, body.pid, outbox);
      if (body.calls.length) {
        evidenceStamp = now();
        publishProcesses(outbox);
        scheduleSnapshot();
      }
      broadcastAll(outbox);
      return json(res, 200, { ok: true });
    });
  }

  function sessionRoute(res, req) {
    if (!hubAuthorized(req, res)) return;
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) return reply(res, 400);
    return readRequestBody(req, SESSION_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      if (exiting) return json(res, 410, { exiting: true });
      let body;
      try { body = JSON.parse(text); } catch { return reply(res, 400); }
      if (!isPlainObject(body)) return reply(res, 400);
      if (body.v !== WINDOW_VERSION) return json(res, 410, { exiting: true });
      if (!normalizeSession(body.session)) return reply(res, 400);
      const outbox = [];
      applySessionReport(body.session, outbox);
      broadcastAll(outbox);
      return json(res, 200, { ok: true });
    });
  }

  function showRoute(res, req) {
    if (!hubAuthorized(req, res)) return;
    return readRequestBody(req, PAGE_LIMIT).then(({ tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      if (exiting) return json(res, 410, { exiting: true });
      try { if (onShow?.() === true) broadcast({ type: "focus" }); } catch { /* the page still gets 200 */ }
      return json(res, 200, { ok: true, open: pageConnected });
    });
  }

  function openRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "null") return reply(res, 403);
    return readRequestBody(req, PAGE_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let code;
      try { code = new URLSearchParams(text).get("code"); } catch { code = null; }
      if (typeof code !== "string" || !openCode || now() > openCodeExpiresAt || !sameToken(code, openCode)) {
        return reply(res, 403);
      }
      openCode = null;
      openCodeExpiresAt = 0;
      windowsOpened += 1;
      try { onOpenUsed?.(); } catch { /* the page still loads */ }
      return sendPage(res, 200, loadedPages.index, "text/html; charset=utf-8", {
        "Set-Cookie": `ah_view=${viewToken}; HttpOnly; SameSite=Strict; Path=/`,
        "X-Hub-Window": String(windowsOpened),
      });
    });
  }

  // The native window numbers its settings and bounds writes "<window>-<write>", where <window> is
  // the X-Hub-Window number /open gave it. When it closes it sends its last writes at once, so an
  // older one can arrive second: it is skipped. The page sends no number and is always applied.
  function writeNumber(req) {
    const header = req.headers["x-hub-write"];
    if (header === undefined) return null;
    const match = /^(\d{1,15})-(\d{1,15})$/.exec(header);
    return match ? [Number(match[1]), Number(match[2])] : undefined;
  }

  function isOlderWrite(route, number) {
    const newest = newestWrites.get(route);
    return Boolean(number && newest && (number[0] < newest[0] || (number[0] === newest[0] && number[1] <= newest[1])));
  }

  function cookieOk(req) {
    const cookie = cookieValue(req.headers.cookie, "ah_view");
    return sameToken(cookie, viewToken);
  }

  function rootRoute(res, req) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    return sendPage(res, 200, loadedPages.index, "text/html; charset=utf-8");
  }

  function pageRoute(res, req, name) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const file = loadedPages.files.get(name);
    if (!file) return reply(res, 404);
    return sendPage(res, 200, file.body, file.type);
  }

  function billboardSlotLabels() {
    const billboard = resolvePreset("high", presetOverridesFromSettings(settings))?.billboard ?? PRESETS.high.billboard;
    return Object.fromEntries(billboard.map((entry) => [entry.slot, entry.label]));
  }

  function syncSettingsFromDisk(outbox) {
    if (!stateDir) return;
    const disk = readSettings(stateDir);
    if (JSON.stringify(disk) === JSON.stringify(settings)) return;
    settings = disk;
    settingsRev += 1;
    if (!settings.closeWithHarnesses) harnessQuietSince = null;
    if (outbox) outbox.push({ type: "settings", settings, settingsRev });
    else broadcast({ type: "settings", settings, settingsRev });
  }

  function collectPipelineRoots() {
    const roots = new Set();
    if (Array.isArray(projectRoots)) {
      for (const root of projectRoots) {
        if (typeof root === "string" && isAbsolute(root)) roots.add(root);
      }
    }
    if (stateDir) {
      for (const root of readProjectRoots(stateDir)) {
        if (typeof root === "string" && isAbsolute(root)) roots.add(root);
      }
    }
    for (const session of store.sessions()) {
      if (typeof session.folder === "string" && isAbsolute(session.folder)) roots.add(session.folder);
    }
    for (const call of calls) {
      if (typeof call.info?.folder === "string" && isAbsolute(call.info.folder)) roots.add(call.info.folder);
    }
    if (typeof hubRoot === "string" && isAbsolute(hubRoot)) roots.add(hubRoot);
    return [...roots];
  }

  function formatRunForPage(run, root, slotLabels) {
    const activeLocks = Array.isArray(run?.locks?.active) ? run.locks.active : [];
    const expiredLocks = Array.isArray(run?.locks?.expired) ? run.locks.expired : [];
    const locks = [
      ...activeLocks.map((lock) => ({
        worker: lock.workerId,
        paths: Array.isArray(lock.paths) ? lock.paths : [],
        expiresAt: lock.expiresAt,
        expired: false,
      })),
      ...expiredLocks.map((lock) => ({
        worker: lock.workerId,
        paths: Array.isArray(lock.paths) ? lock.paths : [],
        expiresAt: lock.expiresAt,
        expired: true,
      })),
    ];
    const unlocked = Boolean(run?.billboard?.unlocked);
    const rawSlots = run?.billboard?.slots ?? {};
    const slots = slotLabels.map(([slotKey, label]) => {
      const entry = rawSlots[slotKey] ?? {};
      return {
        slot: slotKey,
        model: label,
        status: entry.status ?? "pending",
        locked: entry.status === "locked",
        findingCount: unlocked ? Number(entry.findingCount ?? 0) : null,
        blockingCount: unlocked ? Number(entry.blockingCount ?? 0) : null,
      };
    });
    const folder = folderLabel(root);
    return {
      key: `${folder}:${run.runId}`,
      id: run.runId,
      runId: run.runId,
      folder,
      preset: run.preset,
      stage: run.stage,
      status: run.status,
      patchCycle: run.patchCycle ?? 0,
      maxPatchCycles: run.maxPatchCycles ?? 0,
      escalated: run.status === "escalated" || run.stage === "escalated",
      locks,
      billboard: {
        unlocked,
        lockedCount: Number(run?.billboard?.completedCount ?? 0),
        slots,
      },
      verdict: run.verdict ?? null,
      debloat: run.debloat?.status ?? null, // null for a run from before that step
    };
  }

  function pipelineRoute(res, req) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    syncSettingsFromDisk();
    const slotLabels = Object.entries(billboardSlotLabels());
    const runs = [];
    const seen = new Set();
    for (const root of collectPipelineRoots()) {
      let found = [];
      try { found = listRuns(root, { now }); } catch { found = []; }
      for (const run of found) {
        const key = `${root}:${run.runId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        runs.push(formatRunForPage(run, root, slotLabels));
      }
    }
    const overrides = Object.fromEntries(
      PRESET_OVERRIDE_SETTING_KEYS.map((key) => [key, settings[key] ?? null]),
    );
    return json(res, 200, {
      preset: settings.preset ?? null,
      ...overrides,
      templates: listPresetTemplates(pluginPresets(stateDir)),
      runs,
      activeRunId: runs[0]?.key ?? runs[0]?.id ?? null,
    });
  }

  function hasDiscoveredModels(catalog) {
    return (Array.isArray(catalog?.workers) && catalog.workers.length > 0)
      || (Array.isArray(catalog?.auditors) && catalog.auditors.length > 0);
  }

  async function loadAvailableModels(force = false) {
    const t = now();
    if (!force && cachedModels && t - cachedModelsAt < modelsCacheTtlMs) return cachedModels;
    if (modelsPending && (!force || modelsPendingForced)) return modelsPending;
    const seq = ++modelsDiscoverySeq;
    const runner = typeof discoverModels === "function"
      ? () => discoverModels({ now })
      : () => discoverSelectableModels(loadConfig(), { now });
    const pending = Promise.resolve()
      .then(() => runner())
      .then((catalog) => {
        if (hasDiscoveredModels(catalog) && seq >= cachedModelsSeq) {
          cachedModels = catalog;
          cachedModelsAt = now();
          cachedModelsSeq = seq;
        }
        return catalog;
      })
      .finally(() => {
        if (modelsPending === pending) {
          modelsPending = null;
          modelsPendingForced = false;
        }
      });
    modelsPending = pending;
    modelsPendingForced = Boolean(force);
    return pending;
  }

  function modelsRoute(res, req, url) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    return loadAvailableModels(force)
      .then((catalog) => json(res, 200, catalog))
      .catch(() => json(res, 500, { error: "Could not list models." }));
  }

  function loadToolGroups() {
    if (!toolList || now() - toolList.at >= toolsCacheTtlMs) {
      const look = { at: now(), groups: listTools().then(({ groups }) => groups) };
      look.groups.catch(() => {
        if (toolList === look) toolList = null;
      });
      toolList = look;
    }
    return toolList.groups;
  }

  function toolsRoute(res, req) {
    if (req.method !== "GET" || !cookieOk(req)) return reply(res, 403);
    return loadToolGroups()
      .then((groups) => json(res, 200, { groups, uses: readUses(stateDir, { now }), readAt: now() }))
      .catch(() => json(res, 500, { error: "Could not list the tools." }));
  }

  async function loadPluginApps(force = false) {
    const t = now();
    if (!force && cachedPluginApps && t - cachedPluginAppsAt < pluginsCacheTtlMs) return cachedPluginApps;
    if (pluginAppsPending) return pluginAppsPending;
    const reader = typeof readAppPlugins === "function" ? readAppPlugins : readRealAppPlugins;
    const pending = Promise.resolve()
      .then(() => reader())
      .then((apps) => {
        const readAt = now();
        const entry = { apps: Array.isArray(apps) ? apps : [], readAt };
        cachedPluginApps = entry;
        cachedPluginAppsAt = readAt;
        return entry;
      })
      .finally(() => {
        if (pluginAppsPending === pending) pluginAppsPending = null;
      });
    pluginAppsPending = pending;
    return pending;
  }

  function pluginsRoute(res, req, url) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const hub = listHubPlugins(stateDir);
    return loadPluginApps(force)
      .then((entry) => json(res, 200, { hub, apps: entry.apps, readAt: entry.readAt }))
      .catch(() => json(res, 500, { error: "Could not list plugins." }));
  }

  function changelogRoute(res, req) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    let markdown = "";
    try { markdown = readFileSync(join(hubRoot, "CHANGELOG.md"), "utf8"); } catch { /* missing changelog gives empty text */ }
    return json(res, 200, { version: observedVersion, markdown });
  }

  function normalizeProgress(raw) {
    if (!raw || typeof raw !== "object") return null;
    const stage = typeof raw.stage === "string" ? raw.stage.trim().slice(0, 120) : "";
    if (!stage) return null;
    const percent = Number.isFinite(raw.percent)
      ? Math.max(0, Math.min(100, Math.round(raw.percent)))
      : null;
    return { stage, percent };
  }

  function setUpdateProgress(raw) {
    const next = normalizeProgress(raw);
    if (JSON.stringify(next) === JSON.stringify(updateProgress)) return;
    updateProgress = next;
    broadcast({ type: "updateProgress", progress: next });
  }

  function streamRoute(res, req) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    if (exiting) {
      req.resume();
      return json(res, 410, { exiting: true });
    }
    streamEmptySince = null;
    pageConnected = true;
    try { onPageConnected?.(); } catch { /* the stream still opens */ }
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    });
    streams.add(res);
    writeLine(res, {
      type: "hello",
      v: WINDOW_VERSION,
      version: observedVersion,
      platform,
      settings,
      settingsRev,
      canPin,
      ...(updateStatus ? { update: updateStatus } : {}),
      ...(updateProgress ? { updateProgress } : {}),
    });
    writeLine(res, { type: "harnesses", open: harnessesOpen });
    writeLine(res, { type: "agentApps", text: agentApps });
    writeLine(res, { type: "processes", ...processesPayload });
    for (const session of store.sessions()) writeLine(res, { type: "session", session });
    for (const call of calls) writeLine(res, { type: "change", change: snapshot(call) });
    writeLine(res, { type: "synced" });
    const cleanup = () => {
      if (!streams.delete(res)) return;
      noteStreamClosed();
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  function windowRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const port = server.address()?.port;
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
    return readRequestBody(req, PAGE_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let body;
      try { body = JSON.parse(text); } catch { return reply(res, 400); }
      if (!isPlainObject(body)) return reply(res, 400);
      if (!Object.hasOwn(body, "bounds")) return reply(res, 400);
      const b = body.bounds;
      if (!isPlainObject(b) || !["x", "y", "w", "h"].every((key) => typeof b[key] === "number" && Number.isFinite(b[key]))) {
        return reply(res, 400);
      }
      const number = writeNumber(req);
      if (number === undefined) return reply(res, 400);
      if (isOlderWrite("window", number)) return json(res, 200, { ok: true });
      if (number) newestWrites.set("window", number);
      bounds = { x: b.x, y: b.y, w: b.w, h: b.h };
      try { onBounds?.(bounds); } catch { /* the page keeps working */ }
      return json(res, 200, { ok: true });
    });
  }

  function settingsRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const port = server.address()?.port;
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
    return readRequestBody(req, SETTINGS_LIMIT).then(async ({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let body;
      try { body = JSON.parse(text); } catch { return reply(res, 400); }
      const invalid = settingsError(body);
      if (invalid) return json(res, 400, { error: invalid });
      const number = writeNumber(req);
      if (number === undefined) return json(res, 400, { error: "Invalid write number." });
      let next;
      try {
        // Under the lock, because a newer change of this window may be saved while an older one waits for it.
        next = await updateSettings(stateDir, body, () => !isOlderWrite("settings", number));
      } catch (err) {
        return json(res, 400, { error: err?.message || "Could not save settings." });
      }
      if (!next) return json(res, 200, { ok: true, settings, settingsRev });
      if (number) newestWrites.set("settings", number); // no other request gets a turn between the save and this line
      const previous = settings;
      settings = next;
      settingsRev += 1;
      if (!next.closeWithHarnesses) harnessQuietSince = null;
      broadcast({ type: "settings", settings, settingsRev });
      try { onSettings?.(next, body, previous); } catch { /* the page still gets the settings */ }
      return json(res, 200, { ok: true, settings, settingsRev });
    });
  }

  function clearRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const port = server.address()?.port;
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
    return readRequestBody(req, SESSION_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let keep = []; // finished calls that the user pinned
      let only = null; // the only finished calls to remove, or all
      if (text.trim()) {
        try {
          const body = JSON.parse(text);
          if (!isPlainObject(body)) return reply(res, 400);
          keep = body.keep ?? [];
          only = body.only ?? null;
        } catch {
          return reply(res, 400);
        }
      }
      const isIdList = (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string");
      if (!isIdList(keep) || !(only === null || isIdList(only))) return reply(res, 400);
      const outbox = [];
      appendResult(store.clearFinished(keep, only), outbox);
      publishProcesses(outbox);
      if (outbox.length) scheduleSnapshot();
      broadcastAll(outbox);
      return json(res, 200, { ok: true });
    });
  }

  /** Updates one agent app. The answer comes when the updater is done, which can take minutes. */
  function clientUpdateRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const port = server.address()?.port;
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
    return readRequestBody(req, PAGE_LIMIT).then(async ({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let id;
      try { id = JSON.parse(text)?.id; } catch { return reply(res, 400); }
      if (typeof id !== "string" || !Object.hasOwn(HARNESSES, id)) return json(res, 400, { ok: false, error: "Unknown agent app." });
      if (exiting) return json(res, 410, { exiting: true });
      if (typeof onClientUpdate !== "function") return json(res, 501, { ok: false, error: "Updates are not available." });
      if (clientUpdateInFlight) return json(res, 409, { ok: false, error: "Another update is running." });
      clientUpdateInFlight = true;
      try {
        const { ok, message } = await onClientUpdate(id);
        return json(res, 200, ok ? { ok, message } : { ok: false, error: message });
      } catch (err) {
        return json(res, 500, { ok: false, error: err?.message || "The update failed." });
      } finally {
        clientUpdateInFlight = false;
      }
    });
  }

  function updateRoute(res, req, url) {
    if (req.method === "GET") {
      if (!cookieOk(req)) return reply(res, 403);
      const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      return runUpdateCheck(force).then((status) => json(res, 200, status));
    }
    if (req.method === "POST") {
      if (!cookieOk(req)) return reply(res, 403);
      const port = server.address()?.port;
      if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
      return readRequestBody(req, PAGE_LIMIT).then(async ({ text, tooLarge, error }) => {
        if (error) return reply(res, 400);
        if (tooLarge) return reply(res, 413);
        if (text.trim()) {
          try {
            const body = JSON.parse(text);
            if (!isPlainObject(body)) return reply(res, 400);
          } catch {
            return reply(res, 400);
          }
        }
        if (exiting) return json(res, 410, { exiting: true });
        if (typeof onUpdate !== "function") return json(res, 501, { ok: false, error: "Updates are not available." });
        if (updateInFlight || restarting) {
          return json(res, 409, { ok: false, error: "An update or restart is already in progress." });
        }
        updateInFlight = true;
        let callbackActive = true;
        setUpdateProgress({ stage: "Starting update…", percent: 5 });
        try {
          const result = await onUpdate((progress) => {
            if (callbackActive) setUpdateProgress(progress);
          });
          callbackActive = false;
          if (result && result.ok === true) {
            if (result.restarting) restarting = true;
            else setUpdateProgress(null);
            return json(res, 200, { ok: true, restarting: Boolean(result.restarting) });
          }
          setUpdateProgress(null);
          const message = typeof result?.error === "string" && result.error ? result.error : "Update failed.";
          return json(res, 500, { ok: false, error: message });
        } catch (err) {
          callbackActive = false;
          setUpdateProgress(null);
          return json(res, 500, { ok: false, error: err?.message || "Update failed." });
        } finally {
          callbackActive = false;
          updateInFlight = false;
          if (!restarting) setUpdateProgress(null);
        }
      });
    }
    return reply(res, 403);
  }

  function restartRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const port = server.address()?.port;
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
    return readRequestBody(req, PAGE_LIMIT).then(async ({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      if (text.trim()) {
        try {
          const body = JSON.parse(text);
          if (!isPlainObject(body)) return reply(res, 400);
        } catch {
          return reply(res, 400);
        }
      }
      if (exiting) return json(res, 410, { exiting: true });
      if (typeof onRestart !== "function") return json(res, 501, { ok: false, error: "Restart is not available." });
      if (restarting || updateInFlight) {
        return json(res, 409, { ok: false, error: "A restart or update is already in progress." });
      }
      restarting = true;
      try {
        const ok = await onRestart();
        if (ok === false) {
          restarting = false;
          return json(res, 500, { ok: false, error: "Could not restart Harness Hub." });
        }
        return json(res, 200, { ok: true, restarting: true });
      } catch (err) {
        restarting = false;
        return json(res, 500, { ok: false, error: err?.message || "Could not restart Harness Hub." });
      }
    });
  }

  /** Opens the manager window, where Agent Hub is set up, updated and repaired. */
  async function managerRoute(res, req) {
    if (req.method !== "POST" || !cookieOk(req)) return reply(res, 403);
    if (req.headers.origin !== `http://127.0.0.1:${server.address()?.port}`) return reply(res, 403);
    req.resume();
    if (exiting) return json(res, 410, { exiting: true });
    if (typeof onManager !== "function") return json(res, 501, { ok: false, error: "The manager is not available." });
    let opened = false;
    try { opened = await onManager(); } catch { /* reported below */ }
    if (!opened) return json(res, 500, { ok: false, error: "Could not open the manager. Run agent-hub gui." });
    return json(res, 200, { ok: true });
  }

  const skillRoutes = createSkillRoutes({
    places: { stateDir, skillsRoot },
    json,
    reply,
    cookieOk,
    origin: () => `http://127.0.0.1:${server.address()?.port}`,
    isExiting: () => exiting,
    now,
  });
  const indexRoutes = createIndexRoutes({ stateDir, json, reply, cookieOk, now, ...indexSources });
  const reaRoutes = createReaRoutes({
    places: { stateDir, hubRoot },
    json,
    reply,
    cookieOk,
    origin: () => `http://127.0.0.1:${server.address()?.port}`,
    isExiting: () => exiting,
    rea,
    isBusy: isLiveCallRunning,
    now,
  });

  const server = http.createServer((req, res) => {
    headers(res);
    const port = server.address()?.port;
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(res, 403);
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      return reply(res, 403);
    }
    const pathname = url.pathname;
    let pending;
    try {
      if (pathname === "/feed") pending = feed(res, req);
      else if (pathname === "/session") pending = sessionRoute(res, req);
      else if (pathname === "/show") pending = showRoute(res, req);
      else if (pathname === "/open") pending = openRoute(res, req);
      else if (pathname === "/") pending = rootRoute(res, req);
      else if (pathname.startsWith("/page/")) pending = pageRoute(res, req, pathname.slice("/page/".length));
      else if (pathname === "/stream") pending = streamRoute(res, req);
      else if (pathname === "/window") pending = windowRoute(res, req);
      else if (pathname === "/settings") pending = settingsRoute(res, req);
      else if (pathname === "/clear") pending = clearRoute(res, req);
      else if (pathname === "/client-update") pending = clientUpdateRoute(res, req);
      else if (pathname === "/changelog") pending = changelogRoute(res, req);
      else if (pathname === "/pipeline") pending = pipelineRoute(res, req);
      else if (pathname === "/models") pending = modelsRoute(res, req, url);
      else if (pathname === "/tools") pending = toolsRoute(res, req);
      else if (pathname === "/plugins") pending = pluginsRoute(res, req, url);
      else if (pathname === "/skills") pending = skillRoutes.skillsRoute(res, req);
      else if (pathname === "/skills/text") pending = skillRoutes.skillTextRoute(res, req, url);
      else if (pathname === "/skills/save") pending = skillRoutes.skillsSaveRoute(res, req);
      else if (pathname === "/skills/remove") pending = skillRoutes.skillsRemoveRoute(res, req);
      else if (pathname === "/indexes") pending = indexRoutes.indexesRoute(res, req);
      else if (pathname === "/indexes/map") pending = indexRoutes.indexMapRoute(res, req, url);
      else if (pathname === "/rea") pending = reaRoutes.reaRoute(res, req, url);
      else if (pathname === "/rea/action") pending = reaRoutes.reaActionRoute(res, req);
      else if (pathname === "/rea/identify") pending = reaRoutes.reaIdentifyRoute(res, req);
      else if (pathname === "/update") pending = updateRoute(res, req, url);
      else if (pathname === "/restart") pending = restartRoute(res, req);
      else if (pathname === "/manager") pending = managerRoute(res, req);
      else pending = reply(res, 404);
    } catch {
      if (!res.headersSent) reply(res, 400);
      else if (!res.writableEnded) res.end();
      return;
    }
    if (pending && typeof pending.then === "function") {
      pending.catch(() => {
        if (!res.headersSent) reply(res, 400);
        else if (!res.writableEnded) res.end();
      });
    }
  });

  function listen() {
    return new Promise((resolvePromise, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        lastTickAt = now();
        lastPingAt = now();
        lastActivityAt = now();
        repairPlugins(stateDir).catch(() => {}); // the next save tries again
        if (checkMs > 0) {
          checkTimer = setInterval(() => {
            try { check(); } catch { /* one failed check never stops the clock */ }
          }, checkMs);
          checkTimer.unref?.();
        }
        if (checkUpdateOnLaunch && typeof checkUpdate === "function") {
          void runUpdateCheck(false);
        }
        resolvePromise(server.address());
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
  }

  async function close() {
    serverClosing = true;
    if (checkTimer) clearInterval(checkTimer);
    checkTimer = null;
    cancelSnapshotTimer();
    for (const res of [...streams]) {
      try { res.end(); } catch { /* already gone */ }
    }
    streams.clear();
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
      const timer = setTimeout(() => server.closeAllConnections(), CLOSE_WAIT_MS);
      timer.unref?.();
    });
  }

  return {
    server,
    listen,
    close,
    armOpen,
    markExiting,
    sendClose,
    noteBrowserExited,
    forgetPage,
    setAgentApps,
    refreshUpdate: () => runUpdateCheck(true),
    setHarnesses,
    setProcesses,
    flushSnapshot,
    clearSnapshot,
    processes: () => processesPayload,
    check,
    canEnd,
    applySessionReport,
    knownInfo,
    openChats: () => store.openChats(),
    isPageConnected: () => pageConnected,
    bounds: () => bounds,
    exiting: () => exiting,
    settings: () => settings,
    sessions: () => store.sessions(),
    runningCount: () => store.runningCallCount(),
    isBusy: isLiveCallRunning,
    streamCount: () => streams.size,
    hubToken,
    viewToken,
  };
}
