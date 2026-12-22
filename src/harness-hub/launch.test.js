import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WINDOW_VERSION, readWindowRecord, windowPaths, writeWindowRecord } from "./protocol.js";
import { saveSettings } from "./settings.js";
import { ensureWindow, sendReport, showWindow } from "./launch.js";

const CONFIG = { harnessHub: { enabled: true } };

for (const key of [
  "AGENT_HUB_DEPTH", "AGENT_HUB_WINDOW", "AGENT_HUB_CONFIG", "AGENT_HUB_STATE_DIR", "AGENT_HUB_READ_ONLY",
]) delete process.env[key];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "harness-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  return { ...env, ...extra };
}

function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === "function") return result.finally(restore);
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

async function waitUntil(predicate, timeout = 5000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function fakeServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      const entry = { method: req.method, url: req.url, headers: req.headers, body, raw };
      requests.push(entry);
      if (handler && handler({ req, res, entry, requests }) === true) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, port: server.address().port, requests, token: "launch-token" };
}

function readyRecord(port, token, extra = {}) {
  return { v: 2, id: randomUUID(), state: "ready", pid: process.pid, port, token, at: Date.now(), ...extra };
}

function fakeChild(pid = process.pid) {
  const child = {
    pid,
    stdinData: [],
    unrefCount: 0,
    unref() { this.unrefCount += 1; },
    on() {},
    once() {},
    kill() {},
    stdin: null,
  };
  child.stdin = {
    on() {},
    end(data, done) { child.stdinData.push(data); done?.(); },
  };
  return child;
}

const report = (extra = {}) => ({
  harness: "claude", id: "session-1", pid: 123, event: "prompt", folder: "repo/app", prompt: "hello", at: 1000, ...extra,
});

test("sendReport posts to a ready window and respects its answer", async (t) => {
  const dir = tempDir(t);
  const server = await fakeServer(t, ({ res, requests }) => {
    if (requests.length === 2) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end("{}");
      return true;
    }
    return false;
  });
  writeWindowRecord(dir, readyRecord(server.port, server.token));
  const options = { config: CONFIG };
  assert.equal(await sendReport(dir, report(), options), true);
  assert.equal(server.requests.length, 1);
  const entry = server.requests[0];
  assert.equal(entry.method, "POST");
  assert.equal(entry.url, "/session");
  assert.equal(entry.headers.authorization, `Bearer ${server.token}`);
  assert.equal(entry.headers.origin, undefined);
  assert.deepEqual(entry.body, {
    v: 2,
    session: { harness: "claude", id: "session-1", pid: 123, event: "prompt", folder: "repo/app", prompt: "hello", at: 1000 },
  });
  let spawns = 0;
  const spawnImpl = () => { spawns += 1; return fakeChild(); };
  assert.equal(await sendReport(dir, report(), { config: CONFIG, spawnImpl }), false, "403 is not retried");
  assert.equal(spawns, 0);
  assert.equal(await sendReport(dir, report({ event: "stop", prompt: undefined }), options), true);
  assert.equal(server.requests.at(-1).body.session.event, "stop");
});

test("sendReport starts a --report window on prompts only when the settings allow it", async (t) => {
  const dir = tempDir(t);
  const spawned = [];
  const spawnImpl = (command, args, opts) => {
    const child = fakeChild(4242);
    spawned.push({ command, args, opts, child });
    return child;
  };
  const options = { config: CONFIG, spawnImpl, script: "fake-window.js" };
  const sent = report({ prompt: "secret sk-abcdefghijklmnop" });
  assert.equal(await sendReport(dir, sent, options), true);
  assert.equal(spawned.length, 1);
  const [spawn] = spawned;
  assert.equal(spawn.command, process.execPath);
  assert.equal(spawn.args[0], "fake-window.js");
  assert.equal(spawn.args[1], "--state");
  assert.equal(spawn.args[2], dir);
  assert.equal(spawn.args[3], "--id");
  assert.equal(spawn.args[5], "--report");
  assert.equal(spawn.args.includes("--linger"), false);
  assert.equal(spawn.args.includes("--force"), false);
  assert.equal(spawn.opts.detached, true);
  assert.equal(spawn.opts.windowsHide, true);
  assert.equal(spawn.opts.cwd, tmpdir());
  assert.deepEqual(spawn.opts.stdio, ["pipe", "ignore", "ignore"]);
  assert.equal(spawn.child.unrefCount >= 1, true);
  assert.equal(spawn.child.stdinData.length, 1);
  assert.equal(JSON.parse(spawn.child.stdinData[0]).prompt, "secret sk-abcdefghijklmnop");
  const starting = readWindowRecord(dir);
  assert.equal(starting.v, 2);
  assert.equal(starting.state, "starting");
  assert.equal(starting.id, spawn.args[4]);
  assert.equal(starting.pid, 4242);

  for (const event of ["stop", "active"]) {
    const other = tempDir(t);
    let count = 0;
    assert.equal(await sendReport(other, report({ event, prompt: undefined }), {
      config: CONFIG, spawnImpl: () => { count += 1; return fakeChild(); }, script: "fake-window.js",
    }), false);
    assert.equal(count, 0, `${event} never starts a window`);
  }
});

test("a started window keeps home and config env vars but strips secrets", async (t) => {
  const dir = tempDir(t);
  const captured = [];
  const spawnImpl = (command, args, opts) => {
    captured.push(opts.env);
    return fakeChild();
  };
  const options = { config: CONFIG, spawnImpl, script: "fake-window.js" };
  await withEnv({
    DSH_HOME: "C:\\dsh-home",
    CODEX_HOME: "C:\\codex-home",
    CLAUDE_CONFIG_DIR: "C:\\claude-config",
    AGENT_HUB_CONFIG: "C:\\hub\\agents.config.json",
    AGENT_HUB_STATE_DIR: dir,
    AGENT_HUB_NATIVE: "0",
    AGENT_HUB_NATIVE_UI: "C:\\hub\\native\\harness-hub-ui.exe",
    GEMINI_API_KEY: "secret-gemini-key",
    OPENAI_API_KEY: "secret-openai-key",
  }, () => sendReport(dir, report(), options));
  assert.equal(captured.length, 1);
  assert.equal(captured[0].DSH_HOME, "C:\\dsh-home");
  assert.equal(captured[0].CODEX_HOME, "C:\\codex-home");
  assert.equal(captured[0].CLAUDE_CONFIG_DIR, "C:\\claude-config");
  assert.equal(captured[0].AGENT_HUB_CONFIG, "C:\\hub\\agents.config.json");
  assert.equal(captured[0].AGENT_HUB_STATE_DIR, dir);
  assert.equal(captured[0].AGENT_HUB_NATIVE, "0");
  assert.equal(captured[0].AGENT_HUB_NATIVE_UI, "C:\\hub\\native\\harness-hub-ui.exe");
  assert.equal(captured[0].GEMINI_API_KEY, undefined);
  assert.equal(captured[0].OPENAI_API_KEY, undefined);
});

test("the window launch accepts a valid renderer and refuses an invalid one", async (t) => {
  const enabled = tempDir(t);
  let spawns = 0;
  const spawnImpl = () => { spawns += 1; return fakeChild(); };
  assert.equal(await sendReport(enabled, report(), {
    config: { harnessHub: { enabled: true, renderer: "native" } },
    spawnImpl,
    script: "fake-window.js",
  }), true);
  const invalid = tempDir(t);
  assert.equal(await sendReport(invalid, report(), {
    config: { harnessHub: { enabled: true, renderer: "webkit" } },
    spawnImpl,
    script: "fake-window.js",
  }), false);
  assert.equal(spawns, 1);
});

test("sendReport respects open, none, closedFor, enabled, window off and depth", async (t) => {
  for (const open of ["helpers", "never"]) {
    const dir = tempDir(t);
    saveSettings(dir, { open });
    let spawns = 0;
    assert.equal(await sendReport(dir, report(), {
      config: CONFIG, spawnImpl: () => { spawns += 1; return fakeChild(); }, script: "fake-window.js",
    }), false, open);
    assert.equal(spawns, 0, open);
  }

  const noneDir = tempDir(t);
  writeWindowRecord(noneDir, { v: 2, id: "n", state: "none", at: Date.now() });
  let noneSpawns = 0;
  assert.equal(await sendReport(noneDir, report(), {
    config: CONFIG, spawnImpl: () => { noneSpawns += 1; return fakeChild(); }, script: "fake-window.js",
  }), false);
  assert.equal(noneSpawns, 0, "a fresh none record blocks prompts");
  const oldNone = tempDir(t);
  writeWindowRecord(oldNone, { v: 2, id: "n", state: "none", at: Date.now() - 60 * 60 * 1000 });
  let oldSpons = 0;
  await sendReport(oldNone, report(), {
    config: CONFIG, spawnImpl: () => { oldSpons += 1; return fakeChild(); }, script: "fake-window.js",
  });
  assert.equal(oldSpons, 1, "an old none record may be replaced");

  const closedDir = tempDir(t);
  writeWindowRecord(closedDir, {
    v: 2, id: "c", state: "closed", at: Date.now(), hubs: ["h"], sessions: [{ harness: "claude", id: "session-1", pid: 123 }],
  });
  let closedSpawns = 0;
  const spawn = () => { closedSpawns += 1; return fakeChild(); };
  assert.equal(await sendReport(closedDir, report(), { config: CONFIG, spawnImpl: spawn, script: "fake-window.js" }), false);
  assert.equal(closedSpawns, 0);
  await sendReport(closedDir, report({ id: "new-session" }), { config: CONFIG, spawnImpl: spawn, script: "fake-window.js" });
  assert.equal(closedSpawns, 1, "a new chat reopens it");
  saveSettings(closedDir, { reopen: "prompt" });
  closedSpawns = 0;
  await sendReport(closedDir, report(), { config: CONFIG, spawnImpl: spawn, script: "fake-window.js" });
  assert.equal(closedSpawns, 1, "reopen prompt reopens the same chat");

  const disabledDir = tempDir(t);
  let disabledSpawns = 0;
  for (const options of [
    { config: { harnessHub: { enabled: false } }, spawnImpl: () => { disabledSpawns += 1; return fakeChild(); }, script: "fake-window.js" },
    { config: CONFIG, spawnImpl: () => { disabledSpawns += 1; return fakeChild(); }, script: "fake-window.js" },
  ]) {
    if (options.config === CONFIG) {
      await withEnv({ AGENT_HUB_WINDOW: "0" }, () => sendReport(disabledDir, report(), options));
      continue;
    }
    await sendReport(disabledDir, report(), options);
  }
  assert.equal(disabledSpawns, 0);
  await withEnv({ AGENT_HUB_DEPTH: "1" }, () => sendReport(disabledDir, report(), {
    config: CONFIG, spawnImpl: () => { disabledSpawns += 1; return fakeChild(); }, script: "fake-window.js",
  }));
  assert.equal(disabledSpawns, 0, "nothing at depth > 0");

  const testDir = tempDir(t);
  let testSpawns = 0;
  assert.equal(await withEnv({ NODE_TEST_CONTEXT: "child-v8" }, () => sendReport(testDir, report(), {
    config: CONFIG,
  })), false, "no explicit spawn function or script in tests");
  assert.equal(existsSync(windowPaths(testDir).record), false, "no window was claimed");
  await withEnv({ NODE_TEST_CONTEXT: "child-v8" }, () => sendReport(testDir, report(), {
    config: CONFIG, spawnImpl: () => { testSpawns += 1; return fakeChild(); }, script: "fake-window.js",
  }));
  assert.equal(testSpawns, 1, "a test script is allowed");
});

test("sendReport falls back for a 410 or silent ready window only on prompts", async (t) => {
  const dir = tempDir(t);
  const closing = await fakeServer(t, ({ res }) => {
    res.writeHead(410, { "Content-Type": "application/json" });
    res.end('{"exiting":true}');
    return true;
  });
  writeWindowRecord(dir, readyRecord(closing.port, closing.token));
  let spawns = 0;
  const spawnImpl = () => { spawns += 1; return fakeChild(); };
  assert.equal(await sendReport(dir, report({ event: "stop", prompt: undefined }), {
    config: CONFIG, spawnImpl, script: "fake-window.js",
  }), false);
  assert.equal(spawns, 0, "a stop never starts a window");
  assert.equal(await sendReport(dir, report(), { config: CONFIG, spawnImpl, script: "fake-window.js" }), true);
  assert.equal(closing.requests.length, 2);
  assert.equal(spawns, 1, "a prompt starts one after a 410");

  const hanging = tempDir(t);
  const hangServer = await fakeServer(t, () => true); // never answers
  writeWindowRecord(hanging, readyRecord(hangServer.port, hangServer.token));
  let hangSpawns = 0;
  const started = Date.now();
  assert.equal(await sendReport(hanging, report(), {
    config: CONFIG, spawnImpl: () => { hangSpawns += 1; return fakeChild(); }, script: "fake-window.js", reportTimeoutMs: 60,
  }), true);
  assert.ok(Date.now() - started < 1500);
  assert.equal(hangSpawns, 1);
  assert.equal(readWindowRecord(hanging).state, "ready", "a window that is only slow keeps its record");
});

test("ensureWindow finds a ready window or starts one under the lock", async (t) => {
  const dir = tempDir(t);
  const ready = readyRecord(4321, "token");
  writeWindowRecord(dir, ready);
  let spawns = 0;
  const found = await ensureWindow({
    stateDir: dir, hub: "hub-1", origin: { harness: "claude", id: "s1" }, depth: 0,
    options: { isAlive: () => true, spawnImpl: () => { spawns += 1; return fakeChild(); }, script: "fake-window.js" },
  });
  assert.equal(found.id, ready.id);
  assert.equal(spawns, 0);

  const startDir = tempDir(t);
  const spawned = [];
  const result = await ensureWindow({
    stateDir: startDir, hub: "hub-1", origin: { harness: "claude", id: "s1" }, depth: 0,
    options: {
      isAlive: () => true,
      pollMs: 5,
      pollTimeoutMs: 1000,
      script: "fake-window.js",
      spawnImpl(command, args, opts) {
        const child = fakeChild(777);
        spawned.push({ command, args, opts, child });
        const id = args[args.indexOf("--id") + 1];
        setTimeout(() => writeWindowRecord(startDir, readyRecord(5555, "new-token", { id, pid: 777 })), 15);
        return child;
      },
    },
  });
  assert.equal(result.state, "ready");
  assert.equal(result.id, spawned[0].args[spawned[0].args.indexOf("--id") + 1]);
  assert.equal(result.port, 5555);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, process.execPath);
  assert.equal(spawned[0].args.includes("--report"), false);
  assert.equal(spawned[0].args.includes("--force"), false);
  assert.equal(spawned[0].args.includes("--linger"), false);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.windowsHide, true);
  assert.equal(spawned[0].opts.cwd, tmpdir());
  assert.equal(spawned[0].opts.stdio, "ignore");
});

test("two ensureWindow calls start only one window at a time", async (t) => {
  const dir = tempDir(t);
  let spawns = 0;
  const options = {
    isAlive: () => true,
    pollMs: 5,
    pollTimeoutMs: 1000,
    script: "fake-window.js",
    spawnImpl(command, args) {
      spawns += 1;
      const id = args[args.indexOf("--id") + 1];
      setTimeout(() => writeWindowRecord(dir, readyRecord(4444, "t", { id, pid: process.pid })), 25);
      return fakeChild();
    },
  };
  const args = { stateDir: dir, hub: "hub", origin: { harness: "claude" }, depth: 0, options };
  const [a, b] = await Promise.all([ensureWindow(args), ensureWindow(args)]);
  assert.equal(a.state, "ready");
  assert.equal(b.state, "ready");
  assert.equal(spawns, 1);
});

test("ensureWindow handles none, closed, stale or dead starts, open settings and failures", async (t) => {
  const noneDir = tempDir(t);
  writeWindowRecord(noneDir, { v: 2, id: "n", state: "none", at: Date.now() });
  let spawns = 0;
  const baseOptions = (extra = {}) => ({
    isAlive: () => true, pollMs: 5, pollTimeoutMs: 200, script: "fake-window.js",
    spawnImpl: () => { spawns += 1; throw new Error("boom"); }, ...extra,
  });
  assert.deepEqual(await ensureWindow({
    stateDir: noneDir, hub: "h", origin: { harness: "claude" }, depth: 0, options: baseOptions(),
  }), { blocked: true });
  assert.equal(spawns, 0);

  const closedDir = tempDir(t);
  writeWindowRecord(closedDir, {
    v: 2, id: "c", state: "closed", at: Date.now(), hubs: ["h"], sessions: [{ harness: "claude", id: "s1", pid: 1 }],
  });
  assert.deepEqual(await ensureWindow({
    stateDir: closedDir, hub: "h", origin: { harness: "claude", id: "s1" }, depth: 0, options: baseOptions(),
  }), { closed: true });
  assert.equal(spawns, 0);

  for (const open of ["prompt", "helpers"]) {
    const dir = tempDir(t);
    saveSettings(dir, { open });
    let started = 0;
    const result = await ensureWindow({
      stateDir: dir, hub: "h", origin: { harness: "claude" }, depth: 0,
      options: {
        isAlive: () => true, pollMs: 5, pollTimeoutMs: 1000, script: "fake-window.js",
        spawnImpl(command, args) {
          started += 1;
          const id = args[args.indexOf("--id") + 1];
          setTimeout(() => writeWindowRecord(dir, readyRecord(5555, "t", { id })), 15);
          return fakeChild();
        },
      },
    });
    assert.equal(result.state, "ready", open);
    assert.equal(started, 1, open);
  }
  const neverDir = tempDir(t);
  saveSettings(neverDir, { open: "never" });
  let neverStarted = 0;
  assert.deepEqual(await ensureWindow({
    stateDir: neverDir, hub: "h", origin: { harness: "claude" }, depth: 0,
    options: { ...baseOptions(), spawnImpl: () => { neverStarted += 1; return fakeChild(); } },
  }), { blocked: true });
  assert.equal(neverStarted, 0);

  const staleDir = tempDir(t);
  writeWindowRecord(staleDir, { v: 2, id: "old", state: "starting", pid: process.pid, at: Date.now() - 60000 });
  let staleStarted = 0;
  await ensureWindow({
    stateDir: staleDir, hub: "h", origin: { harness: "claude" }, depth: 0,
    options: {
      isAlive: () => true, pollMs: 5, pollTimeoutMs: 1000, script: "fake-window.js",
      spawnImpl(command, args) {
        staleStarted += 1;
        const id = args[args.indexOf("--id") + 1];
        setTimeout(() => writeWindowRecord(staleDir, readyRecord(5555, "t", { id })), 10);
        return fakeChild();
      },
    },
  });
  assert.equal(staleStarted, 1);

  const deadDir = tempDir(t);
  writeWindowRecord(deadDir, { v: 2, id: "dead", state: "starting", pid: 999999, at: Date.now() });
  let deadStarted = 0;
  await ensureWindow({
    stateDir: deadDir, hub: "h", origin: { harness: "claude" }, depth: 0,
    options: {
      isAlive: (pid) => pid === process.pid, pollMs: 5, pollTimeoutMs: 1000, script: "fake-window.js",
      spawnImpl(command, args) {
        deadStarted += 1;
        const id = args[args.indexOf("--id") + 1];
        setTimeout(() => writeWindowRecord(deadDir, readyRecord(5555, "t", { id, pid: process.pid })), 10);
        return fakeChild();
      },
    },
  });
  assert.equal(deadStarted, 1);

  const failDir = tempDir(t);
  let failures = 0;
  const failed = await ensureWindow({
    stateDir: failDir, hub: "h", origin: { harness: "claude" }, depth: 0,
    options: {
      isAlive: () => true, pollMs: 5, pollTimeoutMs: 100, script: "fake-window.js",
      spawnImpl: () => { failures += 1; throw new Error("no window"); },
    },
  });
  assert.equal(failed, undefined);
  assert.equal(failures, 2, "gives up after two start failures");

  const lastDir = tempDir(t);
  writeWindowRecord(lastDir, readyRecord(5555, "t", { id: "bad-id" }));
  let restarted = 0;
  await ensureWindow({
    stateDir: lastDir, hub: "h", origin: { harness: "claude" }, depth: 0,
    options: {
      isAlive: () => true, pollMs: 5, pollTimeoutMs: 1000, script: "fake-window.js", lastFailedId: "bad-id",
      spawnImpl(command, args) {
        restarted += 1;
        const id = args[args.indexOf("--id") + 1];
        setTimeout(() => writeWindowRecord(lastDir, readyRecord(5555, "t", { id })), 10);
        return fakeChild();
      },
    },
  });
  assert.equal(restarted, 1, "a failed window id is replaced");
});

test("a nested hub feeds an opening window but never starts one", async (t) => {
  const dir = tempDir(t);
  let spawns = 0;
  const options = { isAlive: () => true, pollMs: 5, pollTimeoutMs: 100, script: "fake-window.js", spawnImpl: () => { spawns += 1; return fakeChild(); } };
  assert.equal(await ensureWindow({
    stateDir: dir, hub: "h", origin: { harness: "claude" }, depth: 1, options,
  }), undefined);
  assert.equal(spawns, 0);

  const openingDir = tempDir(t);
  writeWindowRecord(openingDir, { v: 2, id: "opening", state: "starting", pid: process.pid, at: Date.now() });
  const pending = ensureWindow({
    stateDir: openingDir, hub: "h", origin: { harness: "claude" }, depth: 1,
    options: { ...options, pollTimeoutMs: 1000, spawnImpl: () => { spawns += 1; throw new Error("no spawn"); } },
  });
  await delay(20);
  writeWindowRecord(openingDir, readyRecord(5555, "t", { id: "opening" }));
  const nested = await pending;
  assert.equal(nested.state, "ready");
  assert.equal(spawns, 0);
});

test("showWindow raises a ready window or starts one with --force whatever the records say", async (t) => {
  const dir = tempDir(t);
  const server = await fakeServer(t);
  writeWindowRecord(dir, readyRecord(server.port, server.token));
  let spawns = 0;
  assert.equal(await showWindow(dir, { spawnImpl: () => { spawns += 1; return fakeChild(); }, script: "fake-window.js" }), true);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].url, "/show");
  assert.equal(server.requests[0].method, "POST");
  assert.equal(server.requests[0].headers.authorization, `Bearer ${server.token}`);
  assert.equal(server.requests[0].raw, "");
  assert.equal(spawns, 0);

  const closedDir = tempDir(t);
  saveSettings(closedDir, { open: "never" });
  writeWindowRecord(closedDir, { v: 2, id: "closed", state: "closed", at: Date.now(), sessions: [], hubs: [] });
  const spawned = [];
  const states = [];
  const page = { open: false };
  const started = await fakeServer(t, ({ res, requests }) => {
    page.open = requests.length > 2;
    res.end(JSON.stringify({ ok: true, open: page.open }));
    return true;
  });
  assert.equal(await showWindow(closedDir, {
    script: "fake-window.js", isAlive: () => true, pollMs: 5,
    spawnImpl(command, args, opts) {
      spawned.push({ command, args, opts });
      setTimeout(() => {
        states.push(readWindowRecord(closedDir).state);
        writeWindowRecord(closedDir, readyRecord(started.port, started.token, { id: args[args.indexOf("--id") + 1] }));
      }, 20);
      return fakeChild(888);
    },
  }), true);
  assert.equal(page.open, true, "a window counts only once its page is there");
  assert.deepEqual(states, ["starting"]);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args.includes("--force"), true);
  assert.equal(spawned[0].args.includes("--report"), false);
  assert.equal(spawned[0].args.includes("--linger"), false);
  assert.equal(spawned[0].opts.stdio, "ignore");

  const refused = tempDir(t);
  const refusing = await fakeServer(t, ({ res }) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end("{}");
    return true;
  });
  writeWindowRecord(refused, readyRecord(refusing.port, refusing.token));
  let forced = 0;
  assert.equal(await showWindow(refused, {
    script: "fake-window.js", pollMs: 5,
    spawnImpl: () => {
      forced += 1;
      setTimeout(() => writeWindowRecord(refused, readyRecord(server.port, server.token)), 20);
      return fakeChild();
    },
  }), true);
  assert.equal(forced, 1, "an unresponsive ready window is replaced");

  const openingDir = tempDir(t);
  writeWindowRecord(openingDir, { v: 2, id: "opening", state: "starting", pid: process.pid, at: Date.now() });
  let openingSpawns = 0;
  const opening = showWindow(openingDir, {
    isAlive: () => true, pollMs: 5, pollTimeoutMs: 1000, script: "fake-window.js",
    spawnImpl: () => { openingSpawns += 1; return fakeChild(); },
  });
  await delay(20);
  const openingServer = await fakeServer(t);
  writeWindowRecord(openingDir, readyRecord(openingServer.port, openingServer.token, { id: "opening" }));
  assert.equal(await opening, true);
  assert.equal(openingSpawns, 0);
  assert.equal(openingServer.requests.some((entry) => entry.url === "/show"), true);

  const testDir = tempDir(t);
  await withEnv({ NODE_TEST_CONTEXT: "child-v8" }, async () => {
    assert.equal(await showWindow(testDir, {}), false);
  });
});

test("showWindow is false when the started window finds no way to show itself, or never answers", async (t) => {
  const start = (dir, onSpawn, extra = {}) => showWindow(dir, {
    script: "fake-window.js", isAlive: () => true, pollMs: 5,
    spawnImpl: (command, args) => { onSpawn(args[args.indexOf("--id") + 1]); return fakeChild(888); }, ...extra,
  });
  const failed = tempDir(t);
  const began = performance.now();
  assert.equal(await start(failed, (id) => {
    setTimeout(() => writeWindowRecord(failed, { v: WINDOW_VERSION, id, state: "none", at: Date.now() }), 20);
  }), false);
  assert.ok(performance.now() - began < 10_000, "it does not wait for the whole time limit");

  const gone = tempDir(t);
  assert.equal(await start(gone, () => setTimeout(() => rmSync(windowPaths(gone).record), 20)), false);

  const silent = tempDir(t);
  const noPage = await fakeServer(t, ({ res }) => { res.end('{"ok":true,"open":false}'); return true; });
  assert.equal(await start(silent, (id) => {
    setTimeout(() => writeWindowRecord(silent, readyRecord(noPage.port, noPage.token, { id })), 20);
  }, { openTimeoutMs: 200 }), false);
  assert.ok(noPage.requests.length > 1);
});

test("finding Node searches PATH once and remembers the full path", async (t) => {
  const captured = [];
  const spawnImpl = (command) => { captured.push(command); return fakeChild(); };
  const dir = tempDir(t);
  saveSettings(dir, { open: "helpers" });
  const first = await withEnv({ PATH: "" }, () => ensureWindow({
    stateDir: dir, hub: "h", origin: { harness: "claude" }, depth: 0,
    options: {
      isAlive: () => true, pollMs: 5, pollTimeoutMs: 20, spawnImpl,
      script: "fake-window.js",
    },
  }));
  assert.ok(first === undefined || first.state !== "ready");
  assert.equal(captured[0], process.execPath, "Node itself is used without a PATH search");

  const pathDir = tempDir(t);
  const name = process.platform === "win32" ? "node.exe" : "node";
  const fakeNode = join(pathDir, name);
  writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(fakeNode, 0o755);
  const savedExec = process.execPath;
  const savedPath = process.env.PATH;
  const savedPathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH");
  try {
    process.execPath = join(pathDir, "DeepSeek Harness");
    if (savedPathKey && savedPathKey !== "PATH") delete process.env[savedPathKey];
    process.env.PATH = pathDir;
    captured.length = 0;
    const appDir = tempDir(t);
    saveSettings(appDir, { open: "helpers" });
    await ensureWindow({
      stateDir: appDir, hub: "h", origin: { harness: "claude" }, depth: 0,
      options: { isAlive: () => true, pollMs: 5, pollTimeoutMs: 20, spawnImpl, script: "fake-window.js" },
    });
    assert.equal(captured[0], fakeNode);
    process.env.PATH = tempDir(t);
    captured.length = 0;
    const secondDir = tempDir(t);
    saveSettings(secondDir, { open: "helpers" });
    await ensureWindow({
      stateDir: secondDir, hub: "h", origin: { harness: "claude" }, depth: 0,
      options: { isAlive: () => true, pollMs: 5, pollTimeoutMs: 20, spawnImpl, script: "fake-window.js" },
    });
    assert.equal(captured[0], fakeNode, "the PATH search result is remembered");
  } finally {
    process.execPath = savedExec;
    if (savedPathKey && savedPathKey !== "PATH") {
      delete process.env.PATH;
      process.env[savedPathKey] = savedPath;
    } else {
      process.env.PATH = savedPath;
    }
  }
});

test("exports never throw on bad arguments", async (t) => {
  const dir = tempDir(t);
  await withEnv({ NODE_TEST_CONTEXT: "child-v8", AGENT_HUB_STATE_DIR: dir }, async () => {
    assert.equal(await sendReport(undefined, null), false);
    assert.equal(await sendReport(dir, null), false);
    assert.equal(await ensureWindow(undefined), undefined);
    assert.equal(await ensureWindow(null), undefined);
    assert.equal(await showWindow(dir, null), false);
  });
});

test("a report for a new window is sent completely before the hook may end", async (t) => {
  const dir = tempDir(t);
  const child = fakeChild();
  let written = false;
  child.stdin.end = (data, done) => { setTimeout(() => { written = true; done(); }, 60); };
  const options = { config: CONFIG, spawnImpl: () => child, script: "fake-window.js" };
  assert.equal(await sendReport(dir, report(), options), true);
  assert.equal(written, true);

  const stuckDir = tempDir(t);
  const stuck = fakeChild();
  stuck.stdin.end = () => {};
  const started = Date.now();
  assert.equal(await sendReport(stuckDir, report(), { ...options, spawnImpl: () => stuck, reportTimeoutMs: 50 }), true);
  assert.ok(Date.now() - started < 1000, "a window that does not read cannot hold up the hook");
});

test("the window of a later version is left alone, unless it is dead", async (t) => {
  const dir = tempDir(t);
  const later = { v: WINDOW_VERSION + 1, id: "later", state: "ready", pid: process.pid, at: Date.now() };
  const file = windowPaths(dir).record;
  writeWindowRecord(dir, later);
  let spawns = 0;
  const options = { config: CONFIG, spawnImpl: () => { spawns += 1; return fakeChild(); }, script: "fake-window.js", isAlive: () => true };
  assert.equal(await sendReport(dir, report(), options), false);
  assert.deepEqual(await ensureWindow({ stateDir: dir, hub: "h", depth: 0, options }), { blocked: true });
  assert.equal(await showWindow(dir, options), false);
  assert.equal(spawns, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).id, "later");

  assert.equal(await sendReport(dir, report(), { ...options, isAlive: () => false }), true);
  assert.equal(spawns, 1, "a dead one is replaced");
});

test("opening by hand does not replace a later window that came while the old one failed", async (t) => {
  const dir = tempDir(t);
  const later = { v: WINDOW_VERSION + 1, id: "later", state: "ready", pid: process.pid, at: Date.now() };
  const second = await fakeServer(t, ({ res }) => {
    writeWindowRecord(dir, later);
    res.writeHead(500);
    res.end();
    return true;
  });
  const first = await fakeServer(t, ({ res }) => {
    writeWindowRecord(dir, readyRecord(second.port, second.token));
    res.writeHead(500);
    res.end();
    return true;
  });
  writeWindowRecord(dir, readyRecord(first.port, first.token));
  let spawns = 0;
  const options = { config: CONFIG, spawnImpl: () => { spawns += 1; return fakeChild(); }, script: "fake-window.js", isAlive: () => true };
  assert.equal(await showWindow(dir, options), false);
  assert.equal(second.requests.length, 1);
  assert.equal(spawns, 0);
  assert.equal(JSON.parse(readFileSync(windowPaths(dir).record, "utf8")).id, "later");
});
