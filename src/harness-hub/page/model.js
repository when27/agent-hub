// Pure state model for the Harness Hub page.
// No DOM access so it runs directly in node --test.

export const HARNESS_LABELS = Object.freeze({
  claude: "Claude Code",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  deepseek: "DeepSeek Harness",
});

export const ROLES = Object.freeze(["reader", "planner", "implementor", "auditor"]);

export const STATUS_LABELS = Object.freeze({
  working: "working",
  running: "working",
  done: "done",
  failed: "failed",
  timeout: "timed out",
  cancelled: "cancelled",
  stopped: "stopped",
  idle: "idle",
  closed: "closed",
});

export const DEFAULT_SETTINGS = Object.freeze({
  open: "prompt",
  reopen: "new-chat",
  theme: "system",
  show: "task",
  closeWithHarnesses: true,
  alwaysOnTop: false,
  minimap: true,
});

const SETTING_CHOICES = Object.freeze({
  open: ["prompt", "helpers", "never"],
  reopen: ["new-chat", "prompt"],
  theme: ["system", "light", "dark"],
  show: ["task", "active", "all"],
  closeWithHarnesses: [true, false],
  alwaysOnTop: [true, false],
  minimap: [true, false],
});

const END_STATUSES = new Set(["done", "failed", "timeout", "cancelled", "stopped"]);
const SESSION_STATUSES = new Set(["working", "idle", "closed"]);
const ITEM_KINDS = new Set(["text", "thinking", "tool", "error"]);
const ITEM_STATES = new Set(["running", "done", "failed"]);
const MAX_ITEMS = 400;
const ORPHAN_SESSION_PREFIX = "orphan:";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createState() {
  return {
    connected: false,
    closed: false,
    hello: null,
    settings: { ...DEFAULT_SETTINGS },
    openHarnesses: null,
    sessions: new Map(),
    calls: new Map(),
    callSeq: 0,
    lastEventAt: 0,
  };
}

export function mergeSettings(target, incoming) {
  if (!isPlainObject(incoming)) return false;
  let changed = false;
  for (const [key, allowed] of Object.entries(SETTING_CHOICES)) {
    if (!Object.hasOwn(incoming, key)) continue;
    const value = incoming[key];
    if (!allowed.includes(value)) continue;
    if (target[key] !== value) {
      target[key] = value;
      changed = true;
    }
  }
  return changed;
}

export function harnessLabel(harness) {
  if (typeof harness !== "string" || !harness) return "Unknown harness";
  return Object.hasOwn(HARNESS_LABELS, harness) ? HARNESS_LABELS[harness] : harness;
}

export function statusLabel(status) {
  if (typeof status !== "string") return "idle";
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : status;
}

export function folderShort(folder) {
  if (typeof folder !== "string" || !folder.trim()) return "";
  const parts = folder.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return parts.join("/");
  return parts.slice(-2).join("/");
}

export function formatElapsed(startedAt, endedAt, nowMs = Date.now()) {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return "0s";
  const end = Number.isFinite(endedAt) && endedAt > 0 ? endedAt : nowMs;
  const totalSec = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function callStatus(call) {
  if (!call || !call.end) return "working";
  return END_STATUSES.has(call.end.status) ? call.end.status : "done";
}

export function isCallRunning(call) {
  return Boolean(call && !call.end);
}

export function roleForCall(call) {
  const role = call?.info?.role;
  if (typeof role === "string" && ROLES.includes(role)) return role;
  return call?.info?.readOnly === false ? "implementor" : "reader";
}

export function accessLabel(readOnly) {
  if (readOnly === true) return "read only";
  if (readOnly === false) return "can edit";
  return "";
}

export function formatCallTitle(call) {
  const info = call?.info;
  if (!info) return "Helper";
  return info.title || info.agent || roleForCall(call);
}

export function countRunningHelpers(state) {
  let count = 0;
  for (const call of state.calls.values()) {
    if (!call.end) count += 1;
  }
  return count;
}

export function countRunningForSession(state, sessionKey) {
  let count = 0;
  for (const call of state.calls.values()) {
    if (!call.end && resolveSessionKey(state, call) === sessionKey) count += 1;
  }
  return count;
}

export function countTotalForSession(state, sessionKey) {
  let count = 0;
  for (const call of state.calls.values()) {
    if (resolveSessionKey(state, call) === sessionKey) count += 1;
  }
  return count;
}

function normalizeSessionPayload(raw) {
  if (!isPlainObject(raw) || typeof raw.key !== "string" || !raw.key) return null;
  const harness = typeof raw.harness === "string" && raw.harness ? raw.harness : "unknown";
  const status = SESSION_STATUSES.has(raw.status) ? raw.status : "idle";
  return {
    key: raw.key,
    harness,
    title: typeof raw.title === "string" && raw.title ? raw.title : harnessLabel(harness),
    model: typeof raw.model === "string" && raw.model ? raw.model : null,
    effort: typeof raw.effort === "string" && raw.effort ? raw.effort : null,
    folder: typeof raw.folder === "string" ? raw.folder : "",
    status,
    turn: Number.isFinite(raw.turn) && raw.turn >= 0 ? raw.turn : 0,
    turnAt: Number.isFinite(raw.turnAt) ? raw.turnAt : null,
    prompt: typeof raw.prompt === "string" && raw.prompt ? raw.prompt : null,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    implicit: Boolean(raw.implicit),
  };
}

function ensureCall(state, id) {
  let call = state.calls.get(id);
  if (call) return call;
  state.callSeq += 1;
  const now = Date.now();
  call = {
    id,
    order: state.callSeq,
    info: {
      caller: "",
      agent: "",
      title: "",
      model: null,
      effort: null,
      readOnly: null,
      folder: "",
      parent: null,
      panel: null,
      role: null,
      session: null,
      started: now,
      resumed: false,
      prompt: "",
    },
    doing: "",
    items: [],
    itemMap: new Map(),
    end: null,
    rev: 0,
    promptRev: 0,
    itemsRev: 0,
    endRev: 0,
  };
  state.calls.set(id, call);
  return call;
}

function mergeCallInfo(call, info) {
  if (!isPlainObject(info)) return false;
  let changed = false;

  const setString = (key) => {
    if (!Object.hasOwn(info, key) || typeof info[key] !== "string") return;
    if (call.info[key] !== info[key]) {
      call.info[key] = info[key];
      changed = true;
      if (key === "prompt") call.promptRev += 1;
    }
  };

  const setNullableString = (key) => {
    if (!Object.hasOwn(info, key) || info[key] === undefined) return;
    if (info[key] !== null && typeof info[key] !== "string") return;
    if (call.info[key] !== info[key]) {
      call.info[key] = info[key];
      changed = true;
    }
  };

  setString("caller");
  setString("agent");
  setString("title");
  setString("folder");
  setString("prompt");

  setNullableString("model");
  setNullableString("effort");
  setNullableString("parent");
  setNullableString("panel");
  setNullableString("session");

  if (Object.hasOwn(info, "role")) {
    if (info.role === null || ROLES.includes(info.role)) {
      if (call.info.role !== info.role) {
        call.info.role = info.role;
        changed = true;
      }
    }
  }

  if (typeof info.readOnly === "boolean" && call.info.readOnly !== info.readOnly) {
    call.info.readOnly = info.readOnly;
    changed = true;
  }
  if (typeof info.resumed === "boolean" && call.info.resumed !== info.resumed) {
    call.info.resumed = info.resumed;
    changed = true;
  }
  if (typeof info.started === "number" && Number.isFinite(info.started) && call.info.started !== info.started) {
    call.info.started = info.started;
    changed = true;
  }
  return changed;
}

function applyItemOps(call, ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  let changed = false;
  for (const op of ops) {
    if (!isPlainObject(op) || typeof op.key !== "string" || !op.key) continue;
    const existing = call.itemMap.get(op.key);
    if (!existing) {
      const kind = ITEM_KINDS.has(op.kind) ? op.kind : undefined;
      if (!kind) continue;
      const item = {
        key: op.key,
        kind,
        text: typeof op.text === "string" ? op.text : "",
        state: ITEM_STATES.has(op.state) ? op.state : undefined,
        detail: typeof op.detail === "string" ? op.detail : "",
        rev: 1,
      };
      call.items.push(item);
      call.itemMap.set(item.key, item);
      if (call.items.length > MAX_ITEMS) {
        const dropped = call.items.splice(0, call.items.length - MAX_ITEMS);
        for (const old of dropped) call.itemMap.delete(old.key);
      }
      changed = true;
    } else {
      let itemChanged = false;
      if (ITEM_KINDS.has(op.kind) && existing.kind !== op.kind) {
        existing.kind = op.kind;
        itemChanged = true;
      }
      if (typeof op.text === "string") {
        const nextText = op.append === true ? (existing.text ?? "") + op.text : op.text;
        if (nextText !== existing.text) {
          existing.text = nextText;
          itemChanged = true;
        }
      }
      if (ITEM_STATES.has(op.state) && existing.state !== op.state) {
        existing.state = op.state;
        itemChanged = true;
      }
      if (typeof op.detail === "string" && existing.detail !== op.detail) {
        existing.detail = op.detail;
        itemChanged = true;
      }
      if (itemChanged) {
        existing.rev += 1;
        changed = true;
      }
    }
  }
  if (changed) call.itemsRev += 1;
  return changed;
}

export function applyChange(state, change) {
  if (!isPlainObject(change) || typeof change.id !== "string" || !change.id) {
    return { changed: false, kind: "change" };
  }
  const existed = state.calls.has(change.id);
  const call = ensureCall(state, change.id);
  let changed = !existed;

  if (change.reset === true) {
    call.items = [];
    call.itemMap.clear();
    call.end = null;
    call.doing = "";
    call.itemsRev += 1;
    call.endRev += 1;
    changed = true;
  }

  if (change.info && mergeCallInfo(call, change.info)) {
    changed = true;
  }

  if (typeof change.doing === "string" && call.doing !== change.doing) {
    call.doing = change.doing;
    changed = true;
  }

  if (applyItemOps(call, change.items)) {
    changed = true;
  }

  if (isPlainObject(change.end) && END_STATUSES.has(change.end.status)) {
    const nextEnd = {
      status: change.end.status,
      at: Number.isFinite(change.end.at) ? change.end.at : Date.now(),
      answer: typeof change.end.answer === "string" ? change.end.answer : "",
      error: typeof change.end.error === "string" ? change.end.error : "",
    };
    call.end = nextEnd;
    call.endRev += 1;
    call.itemsRev += 1;
    changed = true;
  }

  if (changed) call.rev += 1;
  return { changed, kind: "change", id: call.id };
}

export function applyMessage(state, msg, nowMs = Date.now()) {
  if (!isPlainObject(msg) || typeof msg.type !== "string") {
    return { changed: false, kind: "ignored" };
  }
  state.lastEventAt = nowMs;

  switch (msg.type) {
    case "hello": {
      state.hello = {
        v: Number.isFinite(msg.v) ? msg.v : 2,
        version: typeof msg.version === "string" ? msg.version : "",
        platform: typeof msg.platform === "string" ? msg.platform : "",
        canPin: Boolean(msg.canPin),
      };
      mergeSettings(state.settings, msg.settings);
      // Every chat and call follows: what is not sent again after a reconnect no longer exists.
      state.sessions.clear();
      state.calls.clear();
      return { changed: true, kind: "hello" };
    }
    case "harnesses": {
      if (msg.open === null) {
        state.openHarnesses = null;
      } else if (Array.isArray(msg.open)) {
        state.openHarnesses = msg.open.filter((h) => typeof h === "string" && h);
      } else {
        return { changed: false, kind: "harnesses" };
      }
      return { changed: true, kind: "harnesses" };
    }
    case "session": {
      const session = normalizeSessionPayload(msg.session);
      if (!session) return { changed: false, kind: "session" };
      state.sessions.set(session.key, session);
      return { changed: true, kind: "session", key: session.key };
    }
    case "session-gone": {
      if (typeof msg.key !== "string" || !msg.key) return { changed: false, kind: "session-gone" };
      const deleted = state.sessions.delete(msg.key);
      return { changed: deleted, kind: "session-gone", key: msg.key };
    }
    case "change":
      return applyChange(state, msg.change);
    case "drop": {
      if (!Array.isArray(msg.ids)) return { changed: false, kind: "drop" };
      let dropped = false;
      const ids = [];
      for (const id of msg.ids) {
        if (typeof id === "string" && state.calls.delete(id)) {
          dropped = true;
          ids.push(id);
        }
      }
      return { changed: dropped, kind: "drop", ids };
    }
    case "settings": {
      const changed = mergeSettings(state.settings, msg.settings);
      return { changed, kind: "settings" };
    }
    case "synced":
      return { changed: true, kind: "synced" };
    case "ping":
      return { changed: false, kind: "ping" };
    case "close":
      state.closed = true;
      return { changed: true, kind: "close" };
    default:
      return { changed: false, kind: "ignored" };
  }
}

/** Safe parent id inside state.calls that cannot participate in a cycle. */
export function safeParentId(calls, call) {
  const direct = call?.info?.parent;
  if (!direct || typeof direct !== "string" || direct === call.id) return null;
  if (!calls.has(direct)) return null;
  const seen = new Set([call.id]);
  let cursor = calls.get(direct);
  while (cursor) {
    if (seen.has(cursor.id)) return null;
    seen.add(cursor.id);
    const next = cursor.info?.parent;
    cursor = next && typeof next === "string" ? calls.get(next) : null;
  }
  return direct;
}

/** Resolve which session key a call belongs to, walking safe ancestors first. */
export function resolveSessionKey(state, call) {
  if (!call) return ORPHAN_SESSION_PREFIX + "unknown";
  if (call.info.session) return call.info.session;
  const seen = new Set([call.id]);
  let parentId = call.info.parent;
  while (parentId && typeof parentId === "string" && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = state.calls.get(parentId);
    if (!parent) break;
    if (parent.info.session) return parent.info.session;
    parentId = parent.info.parent;
  }
  const caller = call.info.caller || "unknown";
  return ORPHAN_SESSION_PREFIX + caller;
}

export function sessionNodeId(sessionKey) {
  return `session:${sessionKey}`;
}

export function callNodeId(callId) {
  return `call:${callId}`;
}

function isCallInFilter(call, session, showMode) {
  if (showMode === "all") return true;
  if (!call.end) return true;
  if (showMode === "active") return false;
  // "task": helpers started since the chat's last prompt plus all running ones.
  if (!session || !Number.isFinite(session.turnAt)) return true;
  const started = Number.isFinite(call.info.started) ? call.info.started : 0;
  return started >= session.turnAt;
}

export function effectiveSessionStatus(session, callsForSession) {
  if (callsForSession.some((c) => !c.end)) return "working";
  if (session.status === "closed") return "closed";
  if (session.status === "working") return "working";
  return "idle";
}

export function buildSessionNode(session, callsForSession) {
  const runningCount = callsForSession.filter((c) => !c.end).length;
  const status = effectiveSessionStatus(session, callsForSession);
  const stepText = runningCount > 0
    ? `${runningCount} ${runningCount === 1 ? "helper" : "helpers"} running`
    : status === "working"
      ? "Working on prompt"
      : status === "closed"
        ? "Process closed"
        : "Waiting for prompt";

  return {
    id: sessionNodeId(session.key),
    kind: "session",
    sessionKey: session.key,
    parentId: null,
    role: "architect",
    title: "The Architect",
    subtitle: session.title || harnessLabel(session.harness),
    model: session.model || "",
    effort: session.effort || "",
    access: "",
    folder: folderShort(session.folder),
    folderFull: session.folder || "",
    doing: stepText,
    steps: session.turn > 0 ? session.turn : 0,
    stepsLabel: session.turn === 1 ? "1 task" : `${session.turn} tasks`,
    startedAt: session.turnAt || session.startedAt || 0,
    endedAt: status === "working" ? null : session.updatedAt || null,
    status,
    statusText: statusLabel(status),
    running: status === "working",
    order: session.startedAt || 0,
    session,
  };
}

export function buildCallNode(call, parentNodeId, sessionKey) {
  const status = callStatus(call);
  const role = roleForCall(call);
  const running = !call.end;
  const stepCount = call.items.length;
  let doing = call.doing;
  if (!doing) {
    if (running) {
      doing = "Working…";
    } else if (call.end?.error) {
      doing = call.end.error.split("\n")[0];
    } else {
      doing = statusLabel(status);
    }
  }
  return {
    id: callNodeId(call.id),
    kind: "call",
    callId: call.id,
    sessionKey,
    parentId: parentNodeId,
    role,
    title: formatCallTitle(call),
    subtitle: call.info.panel ? "panel" : "",
    model: call.info.model || "",
    effort: call.info.effort || "",
    access: accessLabel(call.info.readOnly),
    folder: folderShort(call.info.folder),
    folderFull: call.info.folder || "",
    doing,
    steps: stepCount,
    stepsLabel: stepCount === 1 ? "1 step" : `${stepCount} steps`,
    startedAt: call.info.started || 0,
    endedAt: call.end?.at ?? null,
    status,
    statusText: statusLabel(status),
    running,
    order: call.order,
    call,
  };
}

export function getVisibleTrees(state, showMode = state.settings.show) {
  const sessionList = Array.from(state.sessions.values());
  const sessionMap = new Map(sessionList.map((s) => [s.key, s]));
  const callsBySession = new Map();

  for (const call of state.calls.values()) {
    const key = resolveSessionKey(state, call);
    let list = callsBySession.get(key);
    if (!list) {
      list = [];
      callsBySession.set(key, list);
    }
    list.push(call);
    if (!sessionMap.has(key)) {
      const isOrphan = key.startsWith(ORPHAN_SESSION_PREFIX);
      const harness = isOrphan ? key.slice(ORPHAN_SESSION_PREFIX.length) : (call.info.caller || "unknown");
      const synthetic = {
        key,
        harness,
        title: harnessLabel(harness),
        model: null,
        effort: null,
        folder: call.info.folder || "",
        status: "idle",
        turn: 0,
        turnAt: null,
        prompt: null,
        startedAt: call.info.started || Date.now(),
        updatedAt: call.info.started || Date.now(),
        implicit: true,
        synthetic: true,
      };
      sessionMap.set(key, synthetic);
      sessionList.push(synthetic);
    }
  }

  // Oldest first whatever the status, so trees and list entries never swap places.
  sessionList.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || a.key.localeCompare(b.key));

  const trees = [];
  for (const session of sessionList) {
    const allCalls = (callsBySession.get(session.key) ?? []).slice().sort((a, b) => a.order - b.order);
    const keepIds = new Set();
    for (const call of allCalls) {
      if (isCallInFilter(call, session, showMode)) {
        keepIds.add(call.id);
        // Keep visible ancestors so nested helpers never dangle.
        let pId = safeParentId(state.calls, call);
        const guard = new Set([call.id]);
        while (pId && !guard.has(pId)) {
          guard.add(pId);
          keepIds.add(pId);
          const parentCall = state.calls.get(pId);
          if (!parentCall || resolveSessionKey(state, parentCall) !== session.key) break;
          pId = safeParentId(state.calls, parentCall);
        }
      }
    }

    const rootNode = buildSessionNode(session, allCalls);
    const nodes = [rootNode];
    const visibleCalls = allCalls.filter((c) => keepIds.has(c.id));
    const visibleSet = new Set(visibleCalls.map((c) => c.id));

    for (const call of visibleCalls) {
      const parentId = safeParentId(state.calls, call);
      const parentInTree = parentId && visibleSet.has(parentId) && resolveSessionKey(state, state.calls.get(parentId)) === session.key;
      const parentNodeId = parentInTree ? callNodeId(parentId) : rootNode.id;
      nodes.push(buildCallNode(call, parentNodeId, session.key));
    }

    trees.push({
      key: session.key,
      session,
      rootId: rootNode.id,
      nodes,
    });
  }

  return trees;
}

export function getSessionHelpers(state, sessionKey) {
  const list = [];
  for (const call of state.calls.values()) {
    if (resolveSessionKey(state, call) === sessionKey) list.push(call);
  }
  return list.sort((a, b) => {
    const aRun = !a.end ? 1 : 0;
    const bRun = !b.end ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    return b.order - a.order;
  });
}

export function getChildCalls(state, callId) {
  const list = [];
  for (const call of state.calls.values()) {
    if (safeParentId(state.calls, call) === callId) list.push(call);
  }
  return list.sort((a, b) => a.order - b.order);
}

export function listChats(state) {
  const trees = getVisibleTrees(state, "all");
  return trees.map((tree) => {
    const allCalls = getSessionHelpers(state, tree.key);
    const running = allCalls.filter((c) => !c.end).length;
    return {
      key: tree.key,
      harness: tree.session.harness,
      harnessName: harnessLabel(tree.session.harness),
      folder: folderShort(tree.session.folder) || "No folder",
      folderFull: tree.session.folder || "",
      status: effectiveSessionStatus(tree.session, allCalls),
      statusText: statusLabel(effectiveSessionStatus(tree.session, allCalls)),
      running,
      total: allCalls.length,
      implicit: Boolean(tree.session.implicit),
    };
  });
}

export function hasHiddenLastText(call) {
  if (!call?.end?.answer || call.items.length === 0) return false;
  const last = call.items[call.items.length - 1];
  if (last.kind !== "text") return false;
  const a = last.text.trim();
  const b = call.end.answer.trim();
  return Boolean(a && a === b);
}
