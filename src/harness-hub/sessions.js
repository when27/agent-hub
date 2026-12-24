// Chats (architects), matching helper calls to them, and the limits of the window state.
// Pure state: no timers and no I/O; the clock and process checks are injected.
import { isAlive as defaultIsAlive } from "../locks.js";
import { HARNESSES, folderLabel, normalizeOrigin, normalizeReview, normalizeSession } from "./protocol.js";

export const WINDOW_LIMITS = Object.freeze({
  chats: 30,
  calls: 80,
  transcriptChars: 40_000_000,
});

const HUBS_KEPT = 100;
const IDLE_MS = 10 * 60 * 1000;
const GONE_MS = 20 * 1000;
const MODEL_MAX = 120;
const EFFORT_MAX = 40;
const HUB_ID_MAX = 128;
const TITLE_MAX = 120;
const KEY_MAX = 160;
const ID_MAX = 128;
const RESTORE_MAX_AGE_MS = 30 * 60 * 1000;
const RESTORE_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Add to a set that keeps only the latest entries: every terminal call is a hub of its own. */
export function rememberRecent(set, value) {
  set.delete(value);
  set.add(value);
  if (set.size > HUBS_KEPT) set.delete(set.values().next().value);
}

function clamp(value, max) {
  if (typeof value !== "string" || !value) return null;
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function folderOf(value) {
  return typeof value === "string" && value ? folderLabel(value) : "";
}

function titleFor(harness, caller) {
  if (Object.hasOwn(HARNESSES, harness)) return HARNESSES[harness];
  const raw = typeof caller === "string" && caller.trim() && caller.trim().toLowerCase() !== "unknown"
    ? caller.trim()
    : harness;
  if (!raw) return harness;
  return raw[0].toUpperCase() + raw.slice(1);
}

function newResult() {
  return { events: [], dropIds: [], emptyIds: [] };
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function callMeta(call) {
  const info = call?.info && typeof call.info === "object" && !Array.isArray(call.info) ? call.info : {};
  return {
    hubId: typeof call?.hubId === "string" && call.hubId ? call.hubId : "",
    hubPid: positiveId(call?.hubPid),
    origin: normalizeOrigin(info.origin),
    parent: typeof info.parent === "string" && info.parent ? info.parent : undefined,
    folder: folderOf(info.folder),
    started: typeof info.started === "number" && Number.isFinite(info.started) ? info.started : undefined,
    caller: typeof info.caller === "string" ? info.caller : undefined,
  };
}

function originKey(origin) {
  return origin ? `${origin.harness}|${origin.id ?? ""}|${origin.pid ?? ""}` : "";
}

/** Page copy of one chat. */
export function sessionSnapshot(session) {
  return {
    key: session.key,
    harness: session.harness,
    title: session.title,
    model: session.model ?? null,
    effort: session.effort ?? null,
    folder: session.folder ?? "",
    status: session.status,
    turn: session.turn,
    turnAt: session.turnAt,
    prompt: session.prompt ?? null,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    implicit: Boolean(session.implicit),
    review: session.review ?? null,
  };
}

function finiteTime(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function aliveCheck(isAlive, pid) {
  try { return Boolean(isAlive(pid)); } catch { return false; }
}

/**
 * Sanitized session metadata for a restart snapshot: never prompts, transcripts or paths.
 * Only active and idle sessions belong in a snapshot.
 */
export function snapshotSessionRecord(session) {
  return {
    key: session.key,
    harness: session.harness,
    id: session.id ?? null,
    pid: positiveId(session.pid) ?? null,
    hubId: typeof session.hubId === "string" && session.hubId ? clamp(session.hubId, HUB_ID_MAX) : null,
    title: clamp(session.title, TITLE_MAX) ?? titleFor(session.harness, ""),
    model: session.model ?? null,
    effort: session.effort ?? null,
    folder: typeof session.folder === "string" ? session.folder : "",
    status: session.status === "working" ? "working" : "idle",
    activeTurn: session.activeTurn === true,
    turn: Number.isSafeInteger(session.turn) && session.turn >= 0 ? session.turn : 0,
    turnAt: finiteTime(session.turnAt),
    startedAt: finiteTime(session.startedAt),
    updatedAt: finiteTime(session.updatedAt),
    lastReportAt: finiteTime(session.lastReportAt),
    implicit: Boolean(session.implicit),
    review: session.review ?? null,
  };
}

/** Validate one persisted session record and keep only its public metadata fields. */
export function sanitizeSessionSnapshot(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const harness = typeof raw.harness === "string" ? raw.harness.toLowerCase() : "";
  if (!Object.hasOwn(HARNESSES, harness)) return undefined;
  if (raw.status !== "working" && raw.status !== "idle") return undefined;
  let id = null;
  if (raw.id !== undefined && raw.id !== null) {
    if (typeof raw.id !== "string" || !raw.id || raw.id.length > ID_MAX) return undefined;
    id = raw.id;
  }
  const key = typeof raw.key === "string" && raw.key && raw.key.length <= KEY_MAX
    ? raw.key
    : (id ? `${harness}:${id}` : "");
  if (!key || !key.startsWith(`${harness}:`)) return undefined;
  const canonical = id ? key === `${harness}:${id}` : true;
  const generated = id && key.startsWith(`${harness}:~`) && /^[a-z][a-z0-9_-]*:~[1-9]\d*$/.test(key);
  if (!canonical && !generated) return undefined;
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return undefined;
  const updatedAt = raw.updatedAt;
  let pid = null;
  if (raw.pid !== undefined && raw.pid !== null) {
    if (!Number.isSafeInteger(raw.pid) || raw.pid <= 0) return undefined;
    pid = raw.pid;
  }
  return {
    key,
    harness,
    id,
    pid,
    hubId: typeof raw.hubId === "string" && raw.hubId ? clamp(raw.hubId, HUB_ID_MAX) : null,
    title: clamp(raw.title, TITLE_MAX) ?? titleFor(harness, ""),
    model: clamp(raw.model, MODEL_MAX),
    effort: clamp(raw.effort, EFFORT_MAX),
    folder: folderOf(raw.folder),
    status: raw.status,
    activeTurn: raw.activeTurn === true,
    turn: Number.isSafeInteger(raw.turn) && raw.turn >= 0 ? raw.turn : 0,
    turnAt: finiteTime(raw.turnAt, updatedAt),
    startedAt: finiteTime(raw.startedAt, updatedAt),
    updatedAt,
    lastReportAt: finiteTime(raw.lastReportAt, updatedAt),
    implicit: raw.implicit === true,
    review: normalizeReview(raw.review) ?? null,
    // When the chat's program was last seen running. A quiet chat keeps an old updatedAt.
    ...(typeof raw.seenAt === "number" && Number.isFinite(raw.seenAt) && raw.seenAt >= updatedAt ? { seenAt: raw.seenAt } : {}),
  };
}

/** Validate a persisted session for restoration at `at`, rejecting stale or future entries. */
export function sanitizeRestoredSession(raw, { at = Date.now(), maxAgeMs = RESTORE_MAX_AGE_MS } = {}) {
  const clean = sanitizeSessionSnapshot(raw);
  if (!clean) return undefined;
  const t = Number.isFinite(at) ? at : Date.now();
  const maxAge = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : RESTORE_MAX_AGE_MS;
  const seenAt = clean.seenAt ?? clean.updatedAt;
  if (t - seenAt > maxAge || seenAt > t + RESTORE_FUTURE_SKEW_MS) return undefined;
  return clean;
}

export function createSessions({
  now = Date.now,
  isAlive = defaultIsAlive,
  limits: limitOverrides = {},
} = {}) {
  const limits = { ...WINDOW_LIMITS, ...limitOverrides };
  const sessions = new Map();
  const calls = new Map();
  const hubIds = new Set();
  let keySeq = 0;

  function runningCountOf(key) {
    let count = 0;
    for (const call of calls.values()) if (call.sessionKey === key && call.running) count += 1;
    return count;
  }

  function callCountOf(key) {
    let count = 0;
    for (const call of calls.values()) if (call.sessionKey === key) count += 1;
    return count;
  }

  function emitSession(session, result) {
    const snap = sessionSnapshot(session);
    const json = JSON.stringify(snap);
    if (session.sent === json) return false;
    session.sent = json;
    result.events.push({ type: "session", session: snap });
    return true;
  }

  function computeStatus(session) {
    if (session.closed) return "closed";
    if (runningCountOf(session.key) > 0) return "working";
    if (session.activeTurn) return "working";
    return "idle";
  }

  function reconcile(session, result) {
    if (!session) return;
    const next = computeStatus(session);
    if (next !== session.status) {
      session.status = next;
      session.updatedAt = now();
    }
    emitSession(session, result);
  }

  function removeSession(session, result) {
    sessions.delete(session.key);
    result.events.push({ type: "session-gone", key: session.key });
  }

  function cleanupEmptyImplicit(keys, result) {
    for (const key of keys) {
      const session = sessions.get(key);
      if (session && session.implicit && callCountOf(key) === 0) removeSession(session, result);
    }
  }

  function newKey(harness, id) {
    if (id) {
      const key = `${harness}:${id}`;
      if (!sessions.has(key)) return key;
    }
    for (;;) {
      keySeq += 1;
      const key = `${harness}:~${keySeq}`;
      if (!sessions.has(key)) return key;
    }
  }

  function newer(a, b) {
    if (a.turnAt !== b.turnAt) return a.turnAt > b.turnAt;
    if (a.startedAt !== b.startedAt) return a.startedAt > b.startedAt;
    return a.updatedAt > b.updatedAt;
  }

  function newestByPrompt(chats) {
    let best;
    for (const session of chats) if (!best || newer(session, best)) best = session;
    return best;
  }

  function activeOfHarness(harness) {
    return [...sessions.values()].filter((session) => session.harness === harness && !session.closed);
  }

  function matchExisting(call) {
    const origin = call.origin;
    if (!origin) return undefined;
    const chats = activeOfHarness(origin.harness);
    if (origin.harness === "claude") {
      if (origin.pid) {
        const newest = newestByPrompt(chats.filter((session) => session.pid === origin.pid));
        if (newest) return newest;
      }
      if (origin.id) {
        const byId = chats.find((session) => session.id === origin.id);
        if (byId) return byId;
      }
    } else if (origin.id) {
      const byId = chats.find((session) => session.id === origin.id);
      if (byId) return byId;
    } else if (origin.pid) {
      const newest = newestByPrompt(chats.filter((session) => session.pid === origin.pid));
      if (newest) return newest;
    }
    if (!origin.id) {
      const prompted = chats.filter((session) => session.turn > 0);
      if (prompted.length) {
        const sameFolder = call.folder ? (session) => session.folder === call.folder : () => false;
        const working = (session) => session.status === "working";
        const groups = [
          prompted.filter((session) => working(session) && sameFolder(session)),
          prompted.filter(sameFolder),
          prompted.filter(working),
          prompted,
        ];
        for (const group of groups) if (group.length) return newestByPrompt(group);
      }
    }
    return undefined;
  }

  function implicitFor(call) {
    const origin = call.origin;
    const candidates = activeOfHarness(origin.harness)
      .filter((session) => session.implicit)
      .filter((session) => {
        if (call.hubId && session.hubId && call.hubId !== session.hubId) return false;
        if (!call.hubId && session.hubId) return false;
        if (session.id && origin.id && session.id !== origin.id) return false;
        if (session.pid && origin.pid && session.pid !== origin.pid) return false;
        return true;
      });
    if (!candidates.length) return undefined;
    const exactId = origin.id ? candidates.find((session) => session.id === origin.id) : undefined;
    return exactId ?? candidates.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }

  function createImplicit(call) {
    const origin = call.origin;
    const t = now();
    const key = newKey(origin.harness, origin.id);
    const session = {
      key,
      harness: origin.harness,
      id: origin.id ?? null,
      pid: origin.pid ?? call.hubPid ?? null,
      hubId: call.hubId || null,
      title: titleFor(origin.harness, call.caller),
      model: null,
      effort: null,
      folder: call.folder,
      prompt: null,
      status: "working",
      turn: 0,
      turnAt: call.started ?? t,
      startedAt: t,
      updatedAt: t,
      implicit: true,
      activeTurn: false,
      closed: false,
      transcript: null,
      transcriptAt: null,
      lastReportAt: t,
      review: null,
    };
    sessions.set(key, session);
    if (call.hubId) rememberRecent(hubIds, call.hubId);
    return session;
  }

  function resolveSession(call) {
    if (call.parent) {
      const parent = calls.get(call.parent);
      if (parent && parent.sessionKey) return sessions.get(parent.sessionKey);
    }
    const origin = call.origin;
    if (!origin) return undefined;
    const matched = matchExisting(call);
    if (matched) return matched;
    const implicit = implicitFor(call);
    if (implicit) {
      if (!implicit.id && origin.id) implicit.id = origin.id;
      if (!implicit.pid && origin.pid) implicit.pid = origin.pid;
      if (!implicit.folder && call.folder) implicit.folder = call.folder;
      return implicit;
    }
    return createImplicit(call);
  }

  function moveCallTree(callId, targetKey, moveEvents, affected, visited = new Set()) {
    if (visited.has(callId)) return;
    visited.add(callId);
    const call = calls.get(callId);
    if (!call) return;
    if (call.sessionKey !== targetKey) {
      if (call.sessionKey) affected.add(call.sessionKey);
      call.sessionKey = targetKey;
      affected.add(targetKey);
      moveEvents.push({ type: "change", change: { id: call.id, info: { session: targetKey } } });
    }
    for (const child of calls.values()) {
      if (child.parent === callId) moveCallTree(child.id, targetKey, moveEvents, affected, visited);
    }
  }

  function moveChildren(call, moveEvents, affected) {
    for (const child of calls.values()) {
      if (child.parent === call.id) moveCallTree(child.id, call.sessionKey, moveEvents, affected);
    }
  }

  function flush(result, { primary = [], moveEvents = [], others = [], gone = [] } = {}) {
    for (const key of primary) {
      const session = sessions.get(key);
      if (session) reconcile(session, result);
    }
    result.events.push(...moveEvents);
    const goneKeys = new Set(gone);
    for (const key of others) {
      if (primary.includes(key)) continue;
      const session = sessions.get(key);
      if (!session) continue;
      if (session.implicit && callCountOf(key) === 0) goneKeys.add(key);
      else reconcile(session, result);
    }
    for (const key of goneKeys) {
      const session = sessions.get(key);
      if (session && session.implicit && callCountOf(key) === 0) removeSession(session, result);
    }
    enforceLimits(result);
  }

  function existingKey(call) {
    if (!call.origin) return undefined;
    const matched = matchExisting(call);
    if (matched) return matched.key;
    const implicit = implicitFor(call);
    if (implicit) {
      if (!implicit.id && call.origin.id) implicit.id = call.origin.id;
      if (!implicit.pid && call.origin.pid) implicit.pid = call.origin.pid;
      if (!implicit.folder && call.folder) implicit.folder = call.folder;
      return implicit.key;
    }
    return createImplicit(call).key;
  }

  function addCall(rawCall) {
    const result = newResult();
    const id = typeof rawCall?.id === "string" && rawCall.id ? rawCall.id : undefined;
    if (!id) return result;
    if (calls.has(id)) return updateCall(rawCall);
    const meta = callMeta(rawCall);
    const t = now();
    const call = {
      id,
      hubId: meta.hubId,
      hubPid: meta.hubPid,
      origin: meta.origin,
      parent: meta.parent,
      folder: meta.folder,
      started: meta.started ?? t,
      caller: meta.caller,
      arrival: t,
      running: true,
      endAt: undefined,
      chars: 0,
      sessionKey: undefined,
    };
    calls.set(id, call);
    if (call.hubId) rememberRecent(hubIds, call.hubId);
    let targetKey;
    if (call.parent) {
      const parent = calls.get(call.parent);
      if (parent && parent.sessionKey) targetKey = parent.sessionKey;
    }
    if (!targetKey) targetKey = existingKey(call);
    if (!targetKey) return result;
    call.sessionKey = targetKey;
    const moveEvents = [];
    const affected = new Set([targetKey]);
    moveChildren(call, moveEvents, affected);
    const others = [...affected].filter((key) => key !== targetKey);
    flush(result, { primary: [targetKey], moveEvents, others, gone: others });
    return result;
  }

  function updateCall(rawCall) {
    const result = newResult();
    const id = typeof rawCall?.id === "string" && rawCall.id ? rawCall.id : undefined;
    const call = id ? calls.get(id) : undefined;
    if (!call) return result;
    const meta = callMeta(rawCall);
    const previousOrigin = originKey(call.origin);
    const previousParent = call.parent;
    call.hubId = meta.hubId || call.hubId;
    call.hubPid = meta.hubPid ?? call.hubPid;
    if (meta.origin || !call.origin) call.origin = meta.origin;
    call.parent = meta.parent;
    call.folder = meta.folder;
    if (meta.started !== undefined) call.started = meta.started;
    call.caller = meta.caller ?? call.caller;
    if (call.hubId) rememberRecent(hubIds, call.hubId);
    const changed = !call.sessionKey || previousOrigin !== originKey(call.origin) || previousParent !== call.parent;
    if (!changed) return result;
    const previousKey = call.sessionKey;
    const moveEvents = [];
    const affected = new Set();
    let targetKey;
    if (call.parent) {
      const parent = calls.get(call.parent);
      if (parent && parent.sessionKey) targetKey = parent.sessionKey;
    }
    if (!targetKey) targetKey = existingKey(call);
    if (!targetKey) return result;
    if (previousKey) affected.add(previousKey);
    if (targetKey !== previousKey) {
      call.sessionKey = targetKey;
      affected.add(targetKey);
      moveEvents.push({ type: "change", change: { id: call.id, info: { session: targetKey } } });
    }
    moveChildren(call, moveEvents, affected);
    const others = [...affected].filter((key) => key !== targetKey);
    flush(result, { primary: [targetKey], moveEvents, others, gone: others });
    return result;
  }

  function endCall(id, end) {
    const result = newResult();
    const call = calls.get(id);
    if (!call || !call.running) return result;
    call.running = false;
    call.endAt = typeof end?.at === "number" && Number.isFinite(end.at) ? end.at : now();
    const session = call.sessionKey ? sessions.get(call.sessionKey) : undefined;
    if (session) reconcile(session, result);
    return result;
  }

  function reviveCall(id) {
    const result = newResult();
    const call = calls.get(id);
    if (!call || call.running) return result;
    call.running = true;
    call.endAt = undefined;
    const session = call.sessionKey ? sessions.get(call.sessionKey) : undefined;
    if (session) reconcile(session, result);
    return result;
  }

  function removeCall(id) {
    const result = newResult();
    const call = calls.get(id);
    if (!call) return result;
    calls.delete(id);
    const affected = call.sessionKey ? [call.sessionKey] : [];
    for (const key of affected) {
      const session = sessions.get(key);
      if (session) reconcile(session, result);
    }
    cleanupEmptyImplicit(affected, result);
    enforceLimits(result);
    return result;
  }

  function report(rawReport) {
    const result = newResult();
    const normalized = normalizeSession(rawReport);
    if (!normalized) return result;
    const arrival = now();
    const targetKey = `${normalized.harness}:${normalized.id}`;
    const existing = sessions.get(targetKey);
    const isNewTarget = !existing;
    const turnAt = typeof normalized.at === "number" && Number.isFinite(normalized.at) ? normalized.at : arrival;

    const takeoverKeys = [];
    for (const session of sessions.values()) {
      if (!session.implicit || session.closed || session.harness !== normalized.harness) continue;
      if (session.key === targetKey) continue;
      if (session.id && session.id === normalized.id) takeoverKeys.push(session.key);
      else if (!session.id && normalized.pid && session.pid === normalized.pid) takeoverKeys.push(session.key);
    }

    let target;
    if (existing) {
      target = existing;
      if (target.closed) target.closed = false;
      target.implicit = false;
      if (normalized.pid) target.pid = normalized.pid;
      if (normalized.folder !== undefined) target.folder = folderOf(normalized.folder);
      if (normalized.model !== undefined) target.model = clamp(normalized.model, MODEL_MAX);
      if (normalized.effort !== undefined) target.effort = clamp(normalized.effort, EFFORT_MAX);
      if (normalized.transcript !== undefined) target.transcript = normalized.transcript;
      if (normalized.event === "prompt") {
        target.turn += 1;
        target.turnAt = turnAt;
        target.prompt = normalized.prompt ?? null;
        target.activeTurn = true;
        target.transcriptAt = null;
        target.review = normalized.review ?? null;
      } else if (normalized.event === "active") {
        if (normalized.review) target.review = normalized.review;
        target.activeTurn = true;
        target.transcriptAt = null;
      } else {
        target.activeTurn = false;
        target.review = normalized.review ?? null;
      }
      target.lastReportAt = arrival;
      target.updatedAt = arrival;
    } else {
      target = {
        key: targetKey,
        harness: normalized.harness,
        id: normalized.id,
        pid: normalized.pid ?? null,
        hubId: null,
        title: titleFor(normalized.harness, ""),
        model: normalized.model !== undefined ? clamp(normalized.model, MODEL_MAX) : null,
        effort: normalized.effort !== undefined ? clamp(normalized.effort, EFFORT_MAX) : null,
        folder: normalized.folder !== undefined ? folderOf(normalized.folder) : "",
        prompt: normalized.event === "prompt" ? (normalized.prompt ?? null) : null,
        status: normalized.event === "stop" ? "idle" : "working",
        turn: normalized.event === "prompt" ? 1 : 0,
        turnAt,
        startedAt: arrival,
        updatedAt: arrival,
        implicit: false,
        activeTurn: normalized.event !== "stop",
        closed: false,
        transcript: normalized.transcript ?? null,
        transcriptAt: null,
        lastReportAt: arrival,
        review: normalized.review ?? null,
      };
      sessions.set(targetKey, target);
    }

    const moveEvents = [];
    const affected = new Set([targetKey]);
    for (const oldKey of takeoverKeys) {
      const oldCalls = [...calls.values()].filter((call) => call.sessionKey === oldKey);
      for (const call of oldCalls) moveCallTree(call.id, targetKey, moveEvents, affected);
    }
    if (normalized.event === "prompt" && normalized.harness === "claude" && normalized.pid && isNewTarget) {
      const startedAt = normalized.at ?? arrival;
      const samePid = [...calls.values()].filter((call) =>
        call.origin?.harness === "claude"
        && call.origin.pid === normalized.pid
        && call.started >= startedAt
        && call.sessionKey !== targetKey);
      for (const call of samePid) moveCallTree(call.id, targetKey, moveEvents, affected);
    }

    const others = [...affected].filter((key) => key !== targetKey);
    flush(result, { primary: [targetKey], moveEvents, others, gone: takeoverKeys });
    return result;
  }

  /**
   * Removes finished calls, or with `onlyIds` just those of them. The ones in `keepIds` stay, and so do those that a
   * running or staying call belongs to.
   */
  function clearFinished(keepIds = [], onlyIds = null) {
    const result = newResult();
    const wanted = new Set(keepIds);
    const asked = onlyIds && new Set(onlyIds);
    const keep = new Set();
    for (const call of calls.values()) {
      if (!call.running && !wanted.has(call.id) && (!asked || asked.has(call.id))) continue;
      keep.add(call.id);
      let parentId = call.parent;
      const seen = new Set();
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        keep.add(parentId);
        parentId = calls.get(parentId)?.parent;
      }
    }
    const affected = new Set();
    for (const call of [...calls.values()]) {
      if (call.running || keep.has(call.id)) continue;
      calls.delete(call.id);
      result.dropIds.push(call.id);
      if (call.sessionKey) affected.add(call.sessionKey);
    }
    for (const key of affected) {
      const session = sessions.get(key);
      if (session) reconcile(session, result);
    }
    cleanupEmptyImplicit(affected, result);
    result.dropIds = [...new Set(result.dropIds)];
    return result;
  }

  function updateTranscript(key, { at, mtimeMs, model, effort } = {}) {
    const result = newResult();
    const session = sessions.get(key);
    if (!session) return result;
    let changed = false;
    if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs >= 0) session.transcriptAt = mtimeMs;
    const nextModel = clamp(model, MODEL_MAX);
    const nextEffort = clamp(effort, EFFORT_MAX);
    if (nextModel && nextModel !== session.model) {
      session.model = nextModel;
      changed = true;
    }
    if (nextEffort && nextEffort !== session.effort) {
      session.effort = nextEffort;
      changed = true;
    }
    if (changed) {
      session.updatedAt = typeof at === "number" && Number.isFinite(at) ? at : now();
      emitSession(session, result);
    }
    return result;
  }

  /** Sanitized active/idle session metadata for the restart snapshot, newest first and bounded. */
  function snapshotSessions() {
    return [...sessions.values()]
      .filter((session) => !session.closed && (session.status === "working" || session.status === "idle"))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .slice(0, limits.chats)
      .map((session) => ({
        ...snapshotSessionRecord(session),
        ...(session.pid && aliveCheck(isAlive, session.pid) ? { seenAt: Math.max(now(), session.updatedAt ?? 0) } : {}),
      }));
  }

  /** Metadata needed to tie live processes to hub sessions, without prompts or transcripts. */
  function inventorySessions() {
    return [...sessions.values()]
      .filter((session) => !session.closed && (session.status === "working" || session.status === "idle"))
      .map((session) => ({
        key: session.key,
        harness: session.harness,
        id: session.id ?? null,
        pid: session.pid ?? null,
        status: session.status,
        updatedAt: session.updatedAt,
      }));
  }

  /** Restore fresh sanitized sessions; existing keys are never duplicated. */
  function restoreSessions(rawList, { at = now(), maxAgeMs = RESTORE_MAX_AGE_MS } = {}) {
    const result = newResult();
    if (!Array.isArray(rawList)) return result;
    const t = Number.isFinite(at) ? at : now();
    for (const raw of rawList) {
      if (sessions.size >= limits.chats) break;
      const clean = sanitizeRestoredSession(raw, { at: t, maxAgeMs });
      if (!clean || sessions.has(clean.key)) continue;
      if (clean.pid && !aliveCheck(isAlive, clean.pid)) continue;
      const session = {
        key: clean.key,
        harness: clean.harness,
        id: clean.id,
        pid: clean.pid,
        hubId: clean.hubId,
        title: clean.title,
        model: clean.model,
        effort: clean.effort,
        folder: clean.folder,
        prompt: null,
        status: clean.activeTurn ? "working" : "idle",
        turn: clean.turn,
        turnAt: clean.turnAt,
        startedAt: clean.startedAt,
        updatedAt: clean.updatedAt,
        implicit: clean.implicit,
        activeTurn: clean.activeTurn,
        closed: false,
        transcript: null,
        transcriptAt: null,
        lastReportAt: clean.lastReportAt,
        review: clean.review,
      };
      sessions.set(session.key, session);
      emitSession(session, result);
    }
    return result;
  }

  /** Is the program of this chat gone? Without a process id only the list of open harnesses tells. */
  function programGone(session, openHarnesses, t) {
    if (session.pid) return !isAlive(session.pid);
    return Array.isArray(openHarnesses)
      && Object.hasOwn(HARNESSES, session.harness)
      && !openHarnesses.includes(session.harness)
      && runningCountOf(session.key) === 0
      && t - session.lastReportAt >= GONE_MS; // the list is a few seconds old
  }

  /** `openHarnesses` is the watcher's list, or null when it cannot look. */
  function sweep(openHarnesses = null) {
    const result = newResult();
    const t = now();
    for (const session of [...sessions.values()]) {
      if (session.closed) continue;
      if (programGone(session, openHarnesses, t)) {
        session.closed = true;
        session.activeTurn = false;
        session.status = "closed";
        session.updatedAt = t;
        emitSession(session, result);
        continue;
      }
      if (session.status !== "working" || runningCountOf(session.key) > 0 || !session.activeTurn) continue;
      const base = session.transcript && session.transcriptAt !== null ? session.transcriptAt : session.lastReportAt;
      if (t - base >= IDLE_MS) {
        session.activeTurn = false;
        session.status = "idle";
        session.updatedAt = t;
        emitSession(session, result);
      }
    }
    enforceLimits(result);
    return result;
  }

  /** After the computer slept, waiting times start again instead of expiring on wake. */
  function restartWaits(t = now()) {
    for (const session of sessions.values()) {
      if (session.closed) continue;
      session.lastReportAt = t;
      if (session.transcriptAt !== null) session.transcriptAt = t;
    }
  }

  function pickChatVictim() {
    const rank = (session) => {
      if (session.closed) return 0;
      if (session.status === "idle") return 1;
      if (runningCountOf(session.key) === 0) return 2;
      return 3;
    };
    const list = [...sessions.values()];
    list.sort((a, b) => rank(a) - rank(b)
      || (a.updatedAt ?? 0) - (b.updatedAt ?? 0)
      || (a.startedAt ?? 0) - (b.startedAt ?? 0));
    return list[0];
  }

  function pickCallVictim() {
    const list = [...calls.values()];
    list.sort((a, b) => {
      if (a.running !== b.running) return a.running ? 1 : -1;
      const aTime = a.endAt ?? a.started ?? a.arrival;
      const bTime = b.endAt ?? b.started ?? b.arrival;
      return aTime - bTime || a.arrival - b.arrival;
    });
    return list[0];
  }

  function enforceLimits(result) {
    while (sessions.size > limits.chats) {
      const victim = pickChatVictim();
      if (!victim) break;
      sessions.delete(victim.key);
      result.events.push({ type: "session-gone", key: victim.key });
      for (const call of [...calls.values()]) {
        if (call.sessionKey !== victim.key) continue;
        calls.delete(call.id);
        result.dropIds.push(call.id);
      }
    }
    while (calls.size > limits.calls) {
      const victim = pickCallVictim();
      if (!victim) break;
      calls.delete(victim.id);
      result.dropIds.push(victim.id);
      if (victim.sessionKey) {
        const session = sessions.get(victim.sessionKey);
        if (session) reconcile(session, result);
        cleanupEmptyImplicit([victim.sessionKey], result);
      }
    }
    let total = 0;
    for (const call of calls.values()) total += call.chars > 0 ? call.chars : 0;
    if (total > limits.transcriptChars) {
      const finished = [...calls.values()].filter((call) => !call.running && call.chars > 0)
        .sort((a, b) => (a.endAt ?? a.started ?? a.arrival) - (b.endAt ?? b.started ?? b.arrival));
      for (const call of finished) {
        if (total <= limits.transcriptChars) break;
        total -= call.chars;
        call.chars = 0;
        if (!result.emptyIds.includes(call.id)) result.emptyIds.push(call.id);
      }
    }
    result.dropIds = [...new Set(result.dropIds)];
    result.emptyIds = [...new Set(result.emptyIds)];
  }

  function setCallChars(id, chars) {
    const result = newResult();
    const call = calls.get(id);
    if (!call) return result;
    call.chars = typeof chars === "number" && Number.isFinite(chars) && chars > 0 ? chars : 0;
    enforceLimits(result);
    return result;
  }

  return {
    report,
    addCall,
    updateCall,
    endCall,
    reviveCall,
    removeCall,
    setCallChars,
    updateTranscript,
    snapshotSessions,
    inventorySessions,
    restoreSessions,
    sweep,
    restartWaits,
    clearFinished,
    sessionOfCall: (id) => calls.get(id)?.sessionKey,
    sessions: () => [...sessions.values()].map(sessionSnapshot),
    knownChats: () => [...sessions.values()].map((session) => {
      const out = { harness: session.harness };
      if (session.id) out.id = session.id;
      if (session.pid) out.pid = session.pid;
      return out;
    }),
    hubIds: () => [...hubIds],
    openChats: () => [...sessions.values()]
      .filter((session) => !session.closed)
      .map((session) => ({ harness: session.harness, id: session.id ?? undefined, pid: session.pid ?? undefined })),
    workingCount: () => [...sessions.values()].filter((session) => session.status === "working").length,
    runningCallCount: () => {
      let count = 0;
      for (const call of calls.values()) if (call.running) count += 1;
      return count;
    },
    transcriptOf: (key) => sessions.get(key)?.transcript ?? undefined,
    transcriptSessions: () => [...sessions.values()]
      .filter((session) => !session.closed && session.transcript)
      .map((session) => ({ key: session.key, transcript: session.transcript, status: session.status })),
  };
}
