// Hub side of the live window: one transcript per running call, batched localhost updates,
// and recovery by sending fresh snapshots.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HUB_ROOT, currentDepth, harnessHubSettings } from "./config.js";
import { isAlive as defaultIsAlive } from "./locks.js";
import { clip, describeEvent, maskKeys, redact } from "./progress.js";
import { LIMITS, applyItem, createLiveTranscript, cut, normalizeEnd, normalizeInfo } from "./live-transcript.js";
import { WINDOW_VERSION, folderLabel, readWindowRecord } from "./harness-hub/protocol.js";
import { ensureWindow } from "./harness-hub/launch.js";

const KEEP_CALLS = LIMITS.calls;
const SNAPSHOT_CHARS = 1200000; // item text in one snapshot request, shared by its calls
const ITEM_KINDS = new Set(["text", "thinking", "tool", "error"]);
const ITEM_STATES = new Set(["running", "done", "failed"]);

const DEFAULT_OPTIONS = {
  batchMs: 250,
  heartbeatMs: 10000,
  fetchTimeoutMs: 1500,
  retryMs: 150,
  retryCap: 2,
  isAlive: defaultIsAlive,
  fetchImpl: (...args) => globalThis.fetch(...args),
};

const feeds = new Map();

function stateDirOf(options) {
  return options.stateDir || process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
}

function getFeed(stateDir, options) {
  let feed = feeds.get(stateDir);
  if (!feed) {
    feed = {
      stateDir,
      hubId: randomUUID(),
      options: { ...DEFAULT_OPTIONS, ...options },
      calls: new Map(),
      lastFailedId: null,
      needSnapshot: false,
      servedId: null, // the window that has this hub's calls
      pendingHeartbeat: false,
      immediate: false,
      inFlight: false,
      flushAgain: false,
      batchTimer: null,
      retryTimer: null,
      retryCount: 0,
      giveUp: false,
      paused: false, // closed by hand: wait for another ready window
      heartbeatTimer: null,
    };
    feeds.set(stateDir, feed);
  }
  return feed;
}

function readyUsable(record, feed) {
  return Boolean(record && record.state === "ready"
    && record.id !== feed.lastFailedId
    && Number.isInteger(record.port) && record.port > 0
    && typeof record.token === "string" && record.token
    && feed.options.isAlive(record.pid));
}

function currentOrigin(feed) {
  let origin;
  for (const call of feed.calls.values()) origin = call.info.origin ?? origin;
  return origin;
}

/** Without a window to send to, a hub only looks at the state file on its heartbeat. */
function checkForWindow(feed) {
  try {
    const record = readWindowRecord(feed.stateDir);
    if (!readyUsable(record, feed)) return;
    feed.paused = false;
    // After giving up, one try per look is enough: it may still be the window that did not answer.
    feed.retryCount = feed.giveUp ? feed.options.retryCap : 0;
    feed.giveUp = false;
    feed.needSnapshot = feed.calls.size > 0;
    feed.pendingHeartbeat = true;
    feed.servedId = null;
    wake(feed, true);
  } catch {
    // The heartbeat must never throw into the app.
  }
}

async function fetchWithTimeout(feed, hubWindow, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), feed.options.fetchTimeoutMs);
  timer.unref?.();
  try {
    const response = await feed.options.fetchImpl(`http://127.0.0.1:${hubWindow.port}/feed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hubWindow.token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { ok: Boolean(response?.ok), status: Number(response?.status ?? 0) };
  } finally {
    clearTimeout(timer);
  }
}

function stripItem(item) {
  const out = { key: item.key, kind: item.kind, text: item.text };
  if (item.state !== undefined) out.state = item.state;
  if (item.detail !== undefined) out.detail = item.detail;
  return out;
}

/** The newest items that fit the budget, always at least one. */
function recentItems(items, budget) {
  let used = 0;
  let from = items.length;
  while (from > 0) {
    const item = items[from - 1];
    used += (item.text?.length ?? 0) + (item.detail?.length ?? 0);
    if (used > budget && from < items.length) break;
    from -= 1;
  }
  return items.slice(from).map(stripItem);
}

function snapshotRecord(call, budget) {
  const record = { id: call.id, reset: true, info: call.info };
  if (call.doing !== undefined) record.doing = call.doing;
  record.items = recentItems(call.items, budget);
  if (call.end) record.end = call.end;
  return record;
}

function buildSnapshots(feed) {
  const records = [];
  const sent = [];
  const budget = Math.floor(SNAPSHOT_CHARS / Math.max(1, feed.calls.size));
  for (const call of feed.calls.values()) {
    records.push(snapshotRecord(call, budget));
    sent.push(call);
  }
  return { records, sent, snapshot: true };
}

function buildDeltas(feed) {
  const records = [];
  const sent = [];
  for (const call of feed.calls.values()) {
    if (!call.dirty) continue;
    const pending = call.pending;
    const record = { id: call.id };
    if (!call.sent) {
      record.reset = true;
      record.info = call.info;
    } else if (pending.reset) {
      record.reset = true;
      if (pending.info) record.info = pending.info;
    } else if (pending.info) {
      record.info = pending.info;
    }
    if (pending.doingSet) record.doing = pending.doing;
    if (pending.items.length) record.items = pending.items;
    if (pending.endSet) record.end = call.end;
    if (record.reset || record.info || record.items || record.doing !== undefined || record.end) {
      records.push(record);
      sent.push(call);
    }
  }
  return { records, sent, snapshot: false };
}

function clearPending(call) {
  call.dirty = false;
  call.pending = { items: [], reset: false, info: undefined, doingSet: false, doing: undefined, endSet: false };
}

function dropPending(feed) {
  for (const call of feed.calls.values()) clearPending(call);
  feed.pendingHeartbeat = false;
}

function dropAfterFailure(feed) {
  dropPending(feed);
  feed.needSnapshot = true;
  for (const call of feed.calls.values()) call.sent = false;
}

function hasWork(feed) {
  if (feed.giveUp || feed.paused) return false;
  if (feed.pendingHeartbeat) return true;
  if (feed.needSnapshot && feed.calls.size > 0) return true;
  for (const call of feed.calls.values()) if (call.dirty) return true;
  return false;
}

function updateHeartbeat(feed) {
  const running = [...feed.calls.values()].some((call) => !call.ended);
  if (running && !feed.heartbeatTimer && feed.options.heartbeatMs > 0) {
    feed.heartbeatTimer = setInterval(() => {
      if (feed.paused || feed.giveUp) {
        checkForWindow(feed);
        return;
      }
      feed.pendingHeartbeat = true;
      wake(feed, true);
    }, feed.options.heartbeatMs);
    feed.heartbeatTimer.unref?.();
  } else if (!running && feed.heartbeatTimer) {
    clearInterval(feed.heartbeatTimer);
    feed.heartbeatTimer = null;
  }
}

function scheduleRetry(feed) {
  const cap = feed.options.retryCap;
  if (feed.retryCount >= cap) {
    dropPending(feed);
    feed.needSnapshot = feed.calls.size > 0;
    feed.giveUp = true;
    return;
  }
  feed.retryCount += 1;
  if (feed.retryTimer) return;
  feed.retryTimer = setTimeout(() => {
    feed.retryTimer = null;
    feed.immediate = true;
    wake(feed, true);
  }, feed.options.retryMs);
  feed.retryTimer.unref?.();
}

async function flushNow(feed) {
  if (feed.inFlight) {
    feed.flushAgain = true;
    return;
  }
  if (!hasWork(feed)) {
    feed.immediate = false;
    return;
  }
  if (feed.batchTimer) {
    clearTimeout(feed.batchTimer);
    feed.batchTimer = null;
  }
  feed.inFlight = true;
  try {
    const hubWindow = await ensureWindow({
      stateDir: feed.stateDir,
      hub: feed.hubId,
      origin: currentOrigin(feed),
      depth: currentDepth(),
      options: feed.options,
    });
    if (!hubWindow || hubWindow.blocked || hubWindow.closed) {
      if (hubWindow?.closed) {
        dropPending(feed);
        feed.needSnapshot = feed.calls.size > 0;
        feed.pendingHeartbeat = false;
        feed.paused = true;
        return;
      }
      if (hubWindow?.blocked) dropPending(feed);
      feed.needSnapshot = feed.calls.size > 0;
      feed.pendingHeartbeat = false;
      feed.giveUp = true;
      return;
    }
    // Another window than before does not know the calls that are already running.
    if (feed.servedId && feed.servedId !== hubWindow.id) feed.needSnapshot = true;
    const snapshotMode = feed.needSnapshot && feed.calls.size > 0;
    feed.needSnapshot = false; // set again on failure, or by updates that pile up meanwhile
    const built = snapshotMode ? buildSnapshots(feed) : buildDeltas(feed);
    if (!built.records.length && !feed.pendingHeartbeat) return;
    // Clear only what this request carries; updates that arrive while it is in flight stay queued.
    const finished = [];
    for (const call of built.sent) {
      let includesEnd = false;
      if (built.snapshot) {
        includesEnd = Boolean(call.end);
      } else {
        includesEnd = Boolean(call.pending.endSet && call.end);
      }
      clearPending(call);
      call.sent = true;
      if (includesEnd) finished.push(call);
    }
    const body = { v: WINDOW_VERSION, hub: feed.hubId, pid: process.pid, calls: built.records };
    let response;
    try {
      response = await fetchWithTimeout(feed, hubWindow, body);
    } catch {
      dropAfterFailure(feed);
      scheduleRetry(feed);
      return;
    }
    if (response.ok) {
      feed.retryCount = 0;
      feed.pendingHeartbeat = false;
      feed.paused = false;
      feed.servedId = hubWindow.id;
      for (const call of finished) feed.calls.delete(call.id);
      updateHeartbeat(feed);
      return;
    }
    if (response.status === 409) {
      dropAfterFailure(feed);
      scheduleRetry(feed);
      return;
    }
    if (response.status === 410 || response.status === 403) {
      feed.lastFailedId = hubWindow.id;
      feed.options.lastFailedId = hubWindow.id;
      dropAfterFailure(feed);
      scheduleRetry(feed);
      return;
    }
    if (response.status === 400 || response.status === 413) {
      // Sending the same thing again would fail the same way. Later updates of a call the window
      // does not know are answered with 409, and the retry cap ends that.
      dropPending(feed);
      // A snapshot holds the newest items only and always fits, so it brings back what was too much at once.
      if (response.status === 413 && !built.snapshot) feed.needSnapshot = true;
      return;
    }
    dropAfterFailure(feed);
    scheduleRetry(feed);
  } catch {
    // Disk, mutex or spawn errors must never escape into a helper call.
    dropAfterFailure(feed);
    scheduleRetry(feed);
  } finally {
    feed.inFlight = false;
    const more = feed.flushAgain || hasWork(feed);
    feed.flushAgain = false;
    if (more) {
      if (feed.retryTimer) return;
      if (feed.immediate) wake(feed, true);
      else wake(feed, false);
    }
  }
}

function wake(feed, immediate = false) {
  if (immediate) feed.immediate = true;
  if (feed.inFlight) {
    feed.flushAgain = true;
    return;
  }
  if (!hasWork(feed)) {
    feed.immediate = false;
    return;
  }
  if (feed.retryTimer) return;
  if (feed.immediate) {
    if (feed.batchTimer) {
      clearTimeout(feed.batchTimer);
      feed.batchTimer = null;
    }
    feed.immediate = false;
    void flushNow(feed);
    return;
  }
  if (!feed.batchTimer) {
    feed.batchTimer = setTimeout(() => {
      feed.batchTimer = null;
      if (feed.retryTimer) return;
      feed.immediate = false;
      void flushNow(feed);
    }, feed.options.batchMs);
    feed.batchTimer.unref?.();
  }
}

function prepareOp(op, fallbackKey) {
  if (!op || typeof op !== "object") return undefined;
  const key = typeof op.key === "string" && op.key ? cut(op.key, LIMITS.key) : cut(fallbackKey, LIMITS.key);
  if (!key) return undefined;
  const kind = ITEM_KINDS.has(op.kind) ? op.kind : undefined;
  if (!kind) return undefined;
  const out = { key, kind };
  if (typeof op.text === "string") {
    out.text = kind === "tool" ? redact(op.text) : maskKeys(op.text);
  }
  if (op.append === true) out.append = true;
  if (ITEM_STATES.has(op.state)) out.state = op.state;
  if (typeof op.detail === "string") out.detail = kind === "tool" ? redact(op.detail) : maskKeys(op.detail);
  return out;
}

function applyOps(call, ops) {
  let changed = false;
  for (const op of ops) {
    if (!op) continue;
    const prepared = prepareOp(op, `i${call.seq + 1}`);
    if (!prepared) continue;
    if (!applyItem(call.items, prepared)) continue;
    pushPending(call, prepared);
    changed = true;
    if (!op.key) call.seq += 1;
  }
  if (changed) {
    call.dirty = true;
    wake(call.feed, false);
  }
}

function pushPending(call, prepared) {
  call.pending.items.push(prepared);
  if (call.pending.items.length > LIMITS.items * 2) {
    // Too many updates piled up while the window was busy: a snapshot is shorter and bounded.
    call.pending.items.length = 0;
    call.feed.needSnapshot = true;
  }
}

function setDoing(call, value) {
  const doing = cut(value, LIMITS.doing);
  if (call.doing === doing && call.pending.doingSet) return;
  call.doing = doing;
  call.pending.doingSet = true;
  call.pending.doing = doing;
  call.dirty = true;
  wake(call.feed, false);
}

function makeCall(feed, callId, info) {
  const normalized = normalizeInfo(info) ?? {};
  const call = {
    id: cut(callId, LIMITS.key),
    feed,
    info: normalized,
    doing: undefined,
    items: [],
    end: undefined,
    ended: false,
    sent: false,
    dirty: true,
    seq: 0,
    pending: { items: [], reset: true, info: normalized, doingSet: false, doing: undefined, endSet: false },
    translator: createLiveTranscript(),
  };
  feed.calls.set(call.id, call);
  evictCalls(feed, call.id);
  feed.retryCount = 0;
  feed.giveUp = false;
  feed.paused = false;
  updateHeartbeat(feed);
  wake(feed, false);
  return call;
}

function evictCalls(feed, keepId) {
  while (feed.calls.size > KEEP_CALLS) {
    let finished, oldest;
    for (const existing of feed.calls.values()) {
      if (existing.id === keepId) continue;
      if (!oldest) oldest = existing;
      if (existing.end && (!finished || (existing.end.at ?? 0) < (finished.end.at ?? 0))) finished = existing;
    }
    const victim = finished ?? oldest;
    if (!victim) break;
    feed.calls.delete(victim.id);
  }
}

export function openLiveCall(config, info = {}, options = {}) {
  const noop = { event() {}, item() {}, doing() {}, process() {}, end() {} };
  try {
    if (process.env.AGENT_HUB_WINDOW === "0") return noop;
    if (config === undefined || config === null) return noop;
    const settings = harnessHubSettings(config);
    if (!settings.enabled) return noop;
    const stateDir = resolve(stateDirOf(options));
    const feed = getFeed(stateDir, options);
    const parent = Object.hasOwn(info, "parent") ? info.parent : (process.env.AGENT_HUB_PARENT_CALL || null);
    const raw = {
      caller: info.caller,
      agent: info.agent,
      title: info.title ?? info.agent,
      model: info.model ?? null,
      effort: info.effort ?? null,
      readOnly: Boolean(info.readOnly),
      folder: folderLabel(info.folder),
      parent,
      panel: info.panel ?? null,
      started: info.started ?? Date.now(),
      resumed: Boolean(info.resumed),
      prompt: maskKeys(String(info.prompt ?? "")),
      role: info.role,
      origin: info.origin,
    };
    const normalized = normalizeInfo(raw) ?? {};
    const callId = typeof info.callId === "string" && info.callId ? info.callId : randomUUID();
    const call = makeCall(feed, callId, normalized);
    return {
      event(kind, event) {
        try {
          if (call.ended) return;
          const ops = call.translator.event(kind, event);
          if (ops.length) applyOps(call, ops);
          const doing = describeEvent(kind, event);
          if (doing) setDoing(call, clip(redact(String(doing).slice(0, LIMITS.doing * 4))));
        } catch { /* the window must never break a call */ }
      },
      item(item) {
        try {
          if (call.ended) return;
          const prepared = prepareOp(item, `i${call.seq + 1}`);
          if (!prepared) return;
          if (!applyItem(call.items, prepared)) return;
          if (!item.key) call.seq += 1;
          pushPending(call, prepared);
          call.dirty = true;
          if (prepared.kind === "tool" && prepared.state === "running" && prepared.text) setDoing(call, clip(prepared.text));
          wake(call.feed, false);
        } catch { /* the window must never break a call */ }
      },
      doing(text) {
        try {
          if (call.ended) return;
          setDoing(call, clip(redact(String(text ?? ""))));
        } catch { /* the window must never break a call */ }
      },
      /** The program that does this call, so that the window can join the call with its process card. */
      process(pid) {
        try {
          if (call.ended || call.info.pid === pid || !normalizeInfo({ pid })?.pid) return;
          call.info = { ...call.info, pid };
          call.pending.info = call.info;
          call.dirty = true;
          wake(call.feed, false);
        } catch { /* the window must never break a call */ }
      },
      end(end) {
        try {
          if (call.ended) return;
          applyOps(call, call.translator.finish());
          call.ended = true;
          const source = typeof end === "object" && end ? end : { status: "done" };
          const normalizedEnd = normalizeEnd({
            status: source.status ?? "done",
            at: source.at ?? Date.now(),
            answer: typeof source.answer === "string" ? maskKeys(source.answer) : undefined,
            error: typeof source.error === "string" ? maskKeys(source.error) : undefined,
          }) ?? { status: "failed", at: Date.now(), error: "call ended" };
          call.end = normalizedEnd;
          call.pending.endSet = true;
          call.dirty = true;
          // Without a running call nobody looks for a window any more, so this is the last chance to report the end.
          if (feed.giveUp || feed.paused) checkForWindow(feed);
          updateHeartbeat(feed);
          wake(feed, true);
        } catch { /* the window must never break a call */ }
      },
    };
  } catch {
    return noop;
  }
}

export async function flushLiveFeed(ms = 1500) {
  const limit = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 1500;
  const active = [...feeds.values()];
  if (!active.length) return;
  for (const feed of active) {
    if (feed.batchTimer) {
      clearTimeout(feed.batchTimer);
      feed.batchTimer = null;
    }
    wake(feed, true);
  }
  const deadline = Date.now() + limit;
  const drained = () => active.every((feed) => !hasWork(feed) && !feed.inFlight);
  // Give the started flush a turn to leave the event loop before checking.
  await delay(0);
  while (!drained() && Date.now() < deadline) {
    await delay(Math.min(20, Math.max(1, deadline - Date.now())));
  }
}
