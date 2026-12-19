// HTTP server and window state of the Harness Hub. Process, browser and file cleanup live elsewhere.
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isAlive } from "../locks.js";
import { LIMITS, applyItem, cut, normalizeEnd, normalizeInfo } from "../live-transcript.js";
import { HARNESSES, WINDOW_VERSION, normalizeSession } from "./protocol.js";
import { DEFAULT_SETTINGS, readSettings, saveSettings, settingsError } from "./settings.js";
import { readModel as probeModel } from "./model-probe.js";
import { createSessions, rememberRecent } from "./sessions.js";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const FEED_LIMIT = 8 * 1024 * 1024;
const SESSION_LIMIT = 64 * 1024;
const PAGE_LIMIT = 2048;
const CLOSE_WAIT_MS = 300;
const ITEM_KINDS = new Set(["text", "thinking", "tool", "error"]);
const ITEM_STATES = new Set(["running", "done", "failed"]);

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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(buf);
      }
    }
  } catch {
    return { error: true };
  }
  if (tooLarge) return { tooLarge: true };
  return { text: Buffer.concat(chunks).toString("utf8") };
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

/** The page folder is read once so an update that replaces files cannot mix versions. */
export function loadPageFiles(pageDir) {
  const index = readFileSync(join(pageDir, "index.html"), "utf8");
  const files = new Map();
  for (const entry of readdirSync(pageDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
    if (!/\.(?:js|css)$/i.test(name)) continue;
    if (/\.test\.js$/i.test(name)) continue;
    const body = readFileSync(join(pageDir, name), "utf8");
    const type = name.toLowerCase().endsWith(".css")
      ? "text/css; charset=utf-8"
      : "text/javascript; charset=utf-8";
    files.set(name, { body, type });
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
      if (key === "origin" || key === "transcript") continue;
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
} = {}) {
  const loadedPages = pages ?? loadPageFiles(pageDir);
  let settings = stateDir ? readSettings(stateDir) : { ...DEFAULT_SETTINGS };
  const observedVersion = typeof version === "string" ? version : readPackageVersion(hubRoot);
  const canPin = platform === "win32";
  const store = createSessions({ now, isAlive: alive });
  const calls = [];
  const callMap = new Map();
  const hubs = new Map();
  const knownHubs = new Set();
  const streams = new Set();
  const lastProbeByKey = new Map();
  const lastMtimeByKey = new Map();
  let openCode = null;
  let openCodeExpiresAt = 0;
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
      if (!call) return undefined;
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
    if (!callMap.has(id)) return undefined;
    if (infoDelta) change.info = publicInfo(infoDelta, store.sessionOfCall(id));
    outbox.push({ type: "change", change });
    const charsResult = store.setCallChars(id, callChars(call));
    appendResult(charsResult, outbox);
    return change;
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
    if (reason === "window-closed") {
      if (windowClosed) return true;
      return pageConnected && streams.size === 0 && streamEmptySince !== null && now() - streamEmptySince >= windowCloseMs;
    }
    if (reason === "harnesses") return canCloseHarnesses();
    if (reason === "quiet") return canCloseQuiet();
    return false;
  }

  function markExiting({ sendClose = true } = {}) {
    if (!exiting) {
      exiting = true;
      if (checkTimer) clearInterval(checkTimer);
      checkTimer = null;
    }
    if (sendClose && !closeSent) {
      closeSent = true;
      broadcast({ type: "close" });
    }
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

  function noteBrowserExited() {
    if (exiting) return;
    if (streams.size > 0) return;
    windowClosed = true;
    void requestExit("window-closed");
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
    try { onCheck?.(); } catch { /* an extra look never breaks the window */ }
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
    return readBody(req, FEED_LIMIT).then(({ text, tooLarge, error }) => {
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
      broadcastAll(outbox);
      return json(res, 200, { ok: true });
    });
  }

  function sessionRoute(res, req) {
    if (!hubAuthorized(req, res)) return;
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) return reply(res, 400);
    return readBody(req, SESSION_LIMIT).then(({ text, tooLarge, error }) => {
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
    return readBody(req, PAGE_LIMIT).then(({ tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      if (exiting) return json(res, 410, { exiting: true });
      try { onShow?.(); } catch { /* the page still gets 200 */ }
      return json(res, 200, { ok: true });
    });
  }

  function openRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "null") return reply(res, 403);
    return readBody(req, PAGE_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let code;
      try { code = new URLSearchParams(text).get("code"); } catch { code = null; }
      if (typeof code !== "string" || !openCode || now() > openCodeExpiresAt || !sameToken(code, openCode)) {
        return reply(res, 403);
      }
      openCode = null;
      openCodeExpiresAt = 0;
      try { onOpenUsed?.(); } catch { /* the page still loads */ }
      return sendPage(res, 200, loadedPages.index, "text/html; charset=utf-8", {
        "Set-Cookie": `ah_view=${viewToken}; HttpOnly; SameSite=Strict; Path=/`,
      });
    });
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

  function changelogRoute(res, req) {
    if (req.method !== "GET") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    let versionText = "";
    let markdown = "";
    try {
      const pkg = JSON.parse(readFileSync(join(hubRoot, "package.json"), "utf8"));
      if (pkg && typeof pkg.version === "string") versionText = pkg.version;
    } catch { /* missing package.json gives empty text */ }
    try { markdown = readFileSync(join(hubRoot, "CHANGELOG.md"), "utf8"); } catch { /* missing changelog gives empty text */ }
    return json(res, 200, { version: versionText, markdown });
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
      canPin,
    });
    writeLine(res, { type: "harnesses", open: harnessesOpen });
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
    return readBody(req, PAGE_LIMIT).then(({ text, tooLarge, error }) => {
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
    return readBody(req, PAGE_LIMIT).then(({ text, tooLarge, error }) => {
      if (error) return reply(res, 400);
      if (tooLarge) return reply(res, 413);
      let body;
      try { body = JSON.parse(text); } catch { return reply(res, 400); }
      const invalid = settingsError(body);
      if (invalid) return json(res, 400, { error: invalid });
      let next;
      try {
        next = saveSettings(stateDir, body);
      } catch (err) {
        return json(res, 400, { error: err?.message || "Could not save settings." });
      }
      const previous = settings;
      settings = next;
      if (!next.closeWithHarnesses) harnessQuietSince = null;
      broadcast({ type: "settings", settings });
      try { onSettings?.(next, body, previous); } catch { /* the page still gets the settings */ }
      return json(res, 200, { ok: true, settings });
    });
  }

  function clearRoute(res, req) {
    if (req.method !== "POST") return reply(res, 403);
    if (!cookieOk(req)) return reply(res, 403);
    const port = server.address()?.port;
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return reply(res, 403);
    return readBody(req, PAGE_LIMIT).then(({ text, tooLarge, error }) => {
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
      const outbox = [];
      appendResult(store.clearFinished(), outbox);
      broadcastAll(outbox);
      return json(res, 200, { ok: true });
    });
  }

  const server = http.createServer((req, res) => {
    headers(res);
    const port = server.address()?.port;
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(res, 403);
    let pathname;
    try {
      pathname = new URL(req.url, "http://127.0.0.1").pathname;
    } catch {
      return reply(res, 403);
    }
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
      else if (pathname === "/changelog") pending = changelogRoute(res, req);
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
        if (checkMs > 0) {
          checkTimer = setInterval(() => {
            try { check(); } catch { /* one failed check never stops the clock */ }
          }, checkMs);
          checkTimer.unref?.();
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
    setHarnesses,
    check,
    canEnd,
    canCloseHarnesses,
    canCloseQuiet,
    applySessionReport,
    knownInfo,
    openChats: () => store.openChats(),
    isPageConnected: () => pageConnected,
    bounds: () => bounds,
    exiting: () => exiting,
    settings: () => settings,
    harnesses: () => harnessesOpen,
    sessions: () => store.sessions(),
    runningCount: () => store.runningCallCount(),
    workingCount: () => store.workingCount(),
    streamCount: () => streams.size,
    hubToken,
    viewToken,
  };
}