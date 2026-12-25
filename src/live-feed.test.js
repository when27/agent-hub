import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { flushLiveFeed, openLiveCall } from "./live-feed.js";

const CONFIG = { harnessHub: { enabled: true } };
const LIVE_FEED_URL = new URL("./live-feed.js", import.meta.url).href;

// A helper process running the tests may itself carry hub depth and parent variables.
delete process.env.AGENT_HUB_DEPTH;
delete process.env.AGENT_HUB_PARENT_CALL;
delete process.env.AGENT_HUB_WINDOW;
delete process.env.AGENT_HUB_READ_ONLY;

function stateFolder(t, prefix = "hub-feed-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function writeRecord(stateDir, record) {
  const dir = join(stateDir, "run", "harness-hub");
  mkdirSync(dir, { recursive: true });
  const full = { v: 2, state: "ready", port: 0, token: "", pid: process.pid, at: Date.now(), ...record };
  writeFileSync(join(dir, "window.json"), JSON.stringify(full));
}

async function fakeWindow(t, { handler } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = undefined; }
      const entry = { at: Date.now(), method: req.method, url: req.url, headers: req.headers, body };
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
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, port, requests, token: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "") };
}

function optionsFor(stateDir, extra = {}) {
  return {
    stateDir,
    batchMs: 25,
    heartbeatMs: 100000,
    pollMs: 10,
    pollTimeoutMs: 1000,
    startingStaleMs: 5000,
    retryMs: 20,
    retryCap: 3,
    isAlive: () => true,
    spawnImpl: () => { throw new Error("unexpected window start"); },
    ...extra,
  };
}

const info = (extra = {}) => ({
  callId: randomUUID(),
  caller: "claude",
  agent: "codex",
  title: "OpenAI Codex",
  model: "gpt-test",
  effort: "high",
  readOnly: true,
  folder: "C:\\w\\GitHub\\agent-hub\\sub",
  parent: null,
  panel: null,
  started: 123,
  resumed: false,
  prompt: "secret sk-abcdefghijklmnop prompt",
  ...extra,
});

async function waitUntil(predicate, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) break;
    await delay(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("a call sends one reset snapshot, then deltas, and the end record at once", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  const recordId = randomUUID();
  writeRecord(stateDir, { id: recordId, port: hubWindow.port, token: hubWindow.token });
  const callId = randomUUID();
  const live = openLiveCall(CONFIG, info({ callId }), optionsFor(stateDir));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } });
  live.event("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "src/a.js" } }] } });
  live.item({ key: "g1", kind: "tool", text: "listing files", state: "running" });
  await waitUntil(() => hubWindow.requests.length >= 1, "the reset snapshot");
  assert.equal(hubWindow.requests.length, 1);
  const first = hubWindow.requests[0];
  assert.equal(first.method, "POST");
  assert.equal(first.url, "/feed");
  assert.equal(first.headers.authorization, `Bearer ${hubWindow.token}`);
  assert.equal(first.headers.origin, undefined);
  assert.equal(first.body.v, 2);
  assert.equal(typeof first.body.hub, "string");
  assert.equal(first.body.pid, process.pid);
  assert.equal(first.body.calls.length, 1);
  const snapshot = first.body.calls[0];
  assert.equal(snapshot.id, callId);
  assert.equal(snapshot.reset, true);
  assert.equal(snapshot.info.caller, "claude");
  assert.equal(snapshot.info.agent, "codex");
  assert.equal(snapshot.info.title, "OpenAI Codex");
  assert.equal(snapshot.info.model, "gpt-test");
  assert.equal(snapshot.info.effort, "high");
  assert.equal(snapshot.info.readOnly, true);
  assert.equal(snapshot.info.folder, "agent-hub/sub");
  assert.equal(snapshot.info.parent, null);
  assert.equal(snapshot.info.panel, null);
  assert.equal(snapshot.info.started, 123);
  assert.equal(snapshot.info.resumed, false);
  assert.equal(snapshot.info.prompt, "secret *** prompt");
  assert.deepEqual(snapshot.items.map((item) => item.text), ["hello", "reading src/a.js", "listing files"]);
  assert.equal(snapshot.items[1].state, "running");
  assert.equal(snapshot.doing, "listing files", "the newest running step");

  live.event("claude", { type: "assistant", message: { content: [{ type: "thinking", thinking: "more" }] } });
  await waitUntil(() => hubWindow.requests.length >= 2, "the delta request");
  const delta = hubWindow.requests[1].body.calls[0];
  assert.equal(delta.id, callId);
  assert.equal(Object.hasOwn(delta, "reset"), false);
  assert.equal(Object.hasOwn(delta, "info"), false);
  assert.equal(delta.items[0].kind, "thinking");
  assert.equal(delta.items[0].text, "more");

  live.end({ status: "done", answer: "the answer sk-abcdefghijklmnop", at: 456 });
  await waitUntil(() => hubWindow.requests.some((entry) => entry.body.calls[0]?.end), "the end request");
  const ended = hubWindow.requests.find((entry) => entry.body.calls[0]?.end);
  assert.deepEqual(ended.body.calls[0].end, { status: "done", at: 456, answer: "the answer ***" });
  assert.equal(ended.body.calls[0].id, callId);
  await flushLiveFeed(200);
});

test("text that ends inside a key held back by the masker is sent masked when the call ends", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const key = "s" + "k-" + "a".repeat(40);
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5 }));
  live.event("deepseek", { type: "text", text: "before " + key.slice(0, 20) });
  live.end({ status: "done", answer: "ok" });
  await waitUntil(() => hubWindow.requests.some((entry) => entry.body?.calls?.[0]?.end), "the end request");
  const calls = hubWindow.requests.flatMap((entry) => entry.body?.calls ?? []);
  let text = "";
  for (const call of calls) {
    if (call.reset) text = "";
    for (const item of call.items ?? []) {
      if (item.kind !== "text") continue;
      if (item.append) text += item.text;
      else text = item.text;
    }
  }
  assert.equal(text, "before ***");
  const raw = hubWindow.requests.map((entry) => JSON.stringify(entry.body)).join("\n");
  assert.equal(raw.includes(key), false, "the key is not sent");
  assert.equal(raw.includes(key.slice(0, 12)), false, "no start of the key is sent");
  assert.equal(raw.includes(key.slice(2)), false, "no long piece of the key is sent");
  assert.equal(raw.includes("a".repeat(12)), false, "no run of key characters is sent");
  await flushLiveFeed(200);
});

test("the program of a call reaches the window with the first snapshot or as a small change later", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const early = openLiveCall(CONFIG, info({ callId: "early" }), optionsFor(stateDir));
  const late = openLiveCall(CONFIG, info({ callId: "late" }), optionsFor(stateDir));
  early.process(4200);
  await waitUntil(() => hubWindow.requests.length >= 1, "the snapshots");
  const first = Object.fromEntries(hubWindow.requests[0].body.calls.map((call) => [call.id, call.info.pid]));
  assert.deepEqual(first, { early: 4200, late: undefined });

  for (const wrong of [undefined, 0, -1, 1.5, "4300"]) late.process(wrong);
  late.process(4300);
  await waitUntil(() => hubWindow.requests.length >= 2, "the change");
  const changes = hubWindow.requests[1].body.calls;
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].id, changes[0].reset, changes[0].info.pid, changes[0].info.agent], ["late", undefined, 4300, "codex"]);

  late.process(4300);
  late.end({ status: "done", at: 456 });
  late.process(4400);
  early.end({ status: "done", at: 456 });
  await flushLiveFeed(1000);
  const rest = hubWindow.requests.slice(2).flatMap((entry) => entry.body.calls);
  assert.ok(rest.length >= 2);
  assert.equal(rest.some((call) => call.info), false, "the same pid again, or one after the end, sends nothing");
});

test("updates are batched into one request", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const batchMs = 100;
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, { batchMs }));
  const started = Date.now();
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "one" }] } });
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "two" }] } });
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "three" }] } });
  assert.equal(hubWindow.requests.length, 0, "nothing is sent synchronously");
  await waitUntil(() => hubWindow.requests.length === 1, "the batched request");
  const first = hubWindow.requests[0];
  assert.ok(first.at - started >= batchMs - 10, `the batch window was skipped after ${first.at - started}ms`);
  const record = first.body.calls[0];
  assert.equal(record.reset, true);
  assert.equal(record.items.length, 3);
  assert.deepEqual(record.items.map((item) => item.text), ["one", "two", "three"]);
  live.end({ status: "done", answer: "ok" });
  await waitUntil(() => hubWindow.requests.length >= 2, "the end request");
  await flushLiveFeed(200);
});

test("heartbeat sends an empty call list while a call runs", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, {
    heartbeatMs: 50, batchMs: 10, retryMs: 10,
  }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  await waitUntil(() => hubWindow.requests.some((entry) => entry.body.calls.length === 0), "a heartbeat");
  const heartbeat = hubWindow.requests.find((entry) => entry.body.calls.length === 0);
  assert.equal(heartbeat.body.v, 2);
  assert.equal(heartbeat.body.pid, process.pid);
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
});

test("409 answers are recovered by sending a fresh snapshot, then deltas continue", async (t) => {
  const stateDir = stateFolder(t);
  let first = true;
  const hubWindow = await fakeWindow(t, {
    handler({ res, entry }) {
      if (first) {
        first = false;
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end('{"resync":true}');
        return true;
      }
      return false;
    },
  });
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, { batchMs: 10, retryMs: 15 }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "alpha" }] } });
  await waitUntil(() => hubWindow.requests.length >= 2, "the retried snapshot");
  const retried = hubWindow.requests[1].body.calls[0];
  assert.equal(retried.reset, true);
  assert.equal(retried.info.agent, "codex");
  assert.equal(retried.items[0].text, "alpha");
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "beta" }] } });
  await waitUntil(() => hubWindow.requests.length >= 3, "the following delta");
  const delta = hubWindow.requests[2].body.calls[0];
  assert.equal(Object.hasOwn(delta, "reset"), false);
  assert.equal(delta.items[0].text, "beta");
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(300);
});

test("410 answers start one new window and resend snapshots to it", async (t) => {
  const stateDir = stateFolder(t);
  const oldWindow = await fakeWindow(t, {
    handler({ res }) {
      res.writeHead(410, { "Content-Type": "application/json" });
      res.end('{"exiting":true}');
      return true;
    },
  });
  const newWindow = await fakeWindow(t);
  const oldId = randomUUID();
  writeRecord(stateDir, { id: oldId, port: oldWindow.port, token: oldWindow.token });
  const spawned = [];
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, {
    batchMs: 10, retryMs: 10,
    spawnImpl(command, args) {
      spawned.push({ command, args });
      const state = args[args.indexOf("--state") + 1];
      const id = args[args.indexOf("--id") + 1];
      setTimeout(() => {
        writeRecord(state, { id, pid: process.pid, port: newWindow.port, token: newWindow.token });
      }, 15);
      return { pid: process.pid, unref() {}, once() {} };
    },
  }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "before" }] } });
  await waitUntil(() => newWindow.requests.length >= 1, "the snapshot on the new window");
  assert.equal(oldWindow.requests.length, 1);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, process.execPath);
  assert.equal(spawned[0].args[1], "--state");
  assert.equal(spawned[0].args[2], stateDir);
  assert.equal(spawned[0].args[3], "--id");
  assert.equal(spawned[0].args.includes("--linger"), false);
  const retried = newWindow.requests[0];
  assert.equal(retried.headers.authorization, `Bearer ${newWindow.token}`);
  assert.equal(retried.body.calls[0].reset, true);
  assert.equal(retried.body.calls[0].items[0].text, "before");
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(300);
});

test("a lost connection is recovered with a snapshot of the running call", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  let failures = 1;
  const fetchImpl = async (url, init) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("connection lost");
    }
    return fetch(url, init);
  };
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, {
    batchMs: 10, retryMs: 15, fetchImpl,
  }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "kept" }] } });
  await waitUntil(() => hubWindow.requests.length >= 1, "the snapshot after reconnecting");
  const snapshot = hubWindow.requests[0].body.calls[0];
  assert.equal(snapshot.reset, true);
  assert.equal(snapshot.items[0].text, "kept");
  assert.equal(snapshot.info.agent, "codex");
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "later" }] } });
  await waitUntil(() => hubWindow.requests.length >= 2, "the delta after recovery");
  assert.equal(Object.hasOwn(hubWindow.requests[1].body.calls[0], "reset"), false);
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(300);
});

test("two hub processes starting at the same moment spawn only one window", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "hub-two-"));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  const windowScript = join(work, "fake-window.mjs");
  writeFileSync(windowScript, `
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const state = arg("--state");
const id = arg("--id");
appendFileSync(join(state, "start-count.txt"), id + "\\n");
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const dir = join(state, "run", "harness-hub");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "window.json"), JSON.stringify({
  v: 2, id, state: "ready", pid: process.pid, port: server.address().port, token: "token-" + id, at: Date.now(),
}));
writeFileSync(join(state, "window-pid.txt"), String(process.pid));
const timer = setInterval(() => { if (existsSync(join(state, "stop"))) process.exit(0); }, 40);
setTimeout(() => process.exit(0), 30000);
`);
  const hubScript = join(work, "hub.mjs");
  writeFileSync(hubScript, `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const state = process.argv[2];
const script = process.argv[3];
const { openLiveCall, flushLiveFeed } = await import(${JSON.stringify(LIVE_FEED_URL)});
const call = openLiveCall({ harnessHub: { enabled: true } }, {
  callId: crypto.randomUUID(), caller: "claude", agent: "codex", title: "Codex",
  model: null, effort: null, readOnly: true, folder: "a/b", parent: null, panel: null,
  started: Date.now(), resumed: false, prompt: "hi",
}, {
  stateDir: state, script, batchMs: 15, pollMs: 10, heartbeatMs: 100000, retryMs: 20, retryCap: 3,
});
call.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } });
await new Promise((resolve) => setTimeout(resolve, 120));
call.end({ status: "done", at: Date.now(), answer: "done" });
await flushLiveFeed(10000);
writeFileSync(join(state, "hub-done-" + process.pid + ".txt"), "ok");
`);
  const children = [];
  t.after(() => {
    try { writeFileSync(join(stateDir, "stop"), "1"); } catch { /* state may be gone */ }
    for (const child of children) {
      try { child.kill(); } catch { /* already exited */ }
    }
  });
  const spawnHub = () => {
    const child = spawn(process.execPath, [hubScript, stateDir, windowScript], { stdio: "ignore", windowsHide: true });
    children.push(child);
    return child;
  };
  spawnHub();
  spawnHub();
  await waitUntil(() => {
    try {
      return readdirSync(stateDir).filter((name) => name.startsWith("hub-done-")).length >= 2;
    } catch {
      return false;
    }
  }, "both hub processes to finish", 20000);
  const starts = readFileSync(join(stateDir, "start-count.txt"), "utf8").trim().split("\n").filter(Boolean);
  assert.equal(starts.length, 1, "only one window process was started");
  const windowPid = Number(readFileSync(join(stateDir, "window-pid.txt"), "utf8"));
  assert.ok(windowPid > 0);
  writeFileSync(join(stateDir, "stop"), "1");
});

test("a nested hub never starts a window but feeds one that is already there", async (t) => {
  const saved = process.env.AGENT_HUB_DEPTH;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HUB_DEPTH;
    else process.env.AGENT_HUB_DEPTH = saved;
  });
  process.env.AGENT_HUB_DEPTH = "1";
  const stateDir = stateFolder(t);
  let spawns = 0;
  const options = optionsFor(stateDir, { spawnImpl: () => { spawns += 1; throw new Error("must not spawn"); } });
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), options);
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "nested" }] } });
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
  assert.equal(spawns, 0);
  assert.equal(existsSync(join(stateDir, "run", "harness-hub", "window.json")), false);

  const stateDir2 = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir2, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const nested = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi", parent: "parent-call" }), optionsFor(stateDir2));
  nested.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "fed" }] } });
  nested.end({ status: "done", answer: "ok" });
  await waitUntil(() => hubWindow.requests.length >= 1, "the nested hub feed");
  assert.equal(hubWindow.requests[0].body.calls[0].info.parent, "parent-call");
});

test("the window is off when the setting is missing, disabled, invalid, or AGENT_HUB_WINDOW=0", async (t) => {
  const saved = process.env.AGENT_HUB_WINDOW;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HUB_WINDOW;
    else process.env.AGENT_HUB_WINDOW = saved;
  });
  const configs = [
    {},
    { harnessHub: { enabled: false } },
    { harnessHub: { enabled: "yes" } },
    { harnessHub: { enabled: true, lingerSec: 10 } },
    { harnessHub: { enabled: true, extra: 1 } },
  ];
  for (const config of configs) {
    const stateDir = stateFolder(t);
    const hubWindow = await fakeWindow(t);
    writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
    let spawns = 0;
    const live = openLiveCall(config, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, {
      spawnImpl: () => { spawns += 1; throw new Error("must not spawn"); },
    }));
    live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "off" }] } });
    live.item({ key: "x", kind: "text", text: "off" });
    live.end({ status: "done", answer: "ok" });
    await flushLiveFeed(80);
    assert.equal(spawns, 0, JSON.stringify(config));
    assert.equal(hubWindow.requests.length, 0, JSON.stringify(config));
  }
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  process.env.AGENT_HUB_WINDOW = "0";
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "off" }] } });
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(80);
  assert.equal(hubWindow.requests.length, 0);
});

test("flushLiveFeed waits for queued updates at most the given time even when the window hangs", async (t) => {
  const stateDir = stateFolder(t);
  const hanging = http.createServer((req, res) => {
    req.resume(); // accept the request and never answer
  });
  await new Promise((resolve, reject) => {
    hanging.once("error", reject);
    hanging.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    hanging.closeAllConnections?.();
    await new Promise((resolve) => hanging.close(() => resolve()));
  });
  writeRecord(stateDir, { id: randomUUID(), port: hanging.address().port, token: "token" });
  let fetches = 0;
  let answered = false;
  const fetchImpl = (url, init) => {
    fetches += 1;
    return fetch(url, init).then((response) => {
      answered = true;
      return response;
    });
  };
  const live = openLiveCall(CONFIG, info({ folder: "/a/b", prompt: "hi" }), optionsFor(stateDir, {
    batchMs: 10, fetchTimeoutMs: 60000, retryMs: 100000, fetchImpl,
  }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "slow" }] } });
  live.end({ status: "done", answer: "ok" });
  assert.equal(fetches, 0, "openLiveCall and end never wait for the feed");
  const flushStarted = Date.now();
  await flushLiveFeed(120);
  const elapsed = Date.now() - flushStarted;
  assert.ok(fetches > 0, "the queued update was sent before flush gave up");
  // Far below the 60 s fetch timeout, with room for a busy computer: flush stopped waiting for the window.
  assert.ok(elapsed < 10000, `flush took ${elapsed}ms`);
  assert.ok(elapsed >= 80, `flush returned too early after ${elapsed}ms`);
  assert.equal(answered, false, "the hanging window never answered");
});

function answer(res, status) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end("{}");
  return true;
}

test("a snapshot the window finds too large is not sent again and again", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t, { handler: ({ res, requests }) => answer(res, requests.length === 1 ? 409 : 413) });
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5, retryMs: 5 }));
  await waitUntil(() => hubWindow.requests.length >= 2, "the snapshot");
  await delay(200);
  assert.equal(hubWindow.requests.length, 2);
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("calls carry their origin and role to the window", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info({
    folder: "/a/b", prompt: "review it",
    origin: { harness: "claude", id: "chat-1", pid: 1234 },
    role: "auditor",
  }), optionsFor(stateDir));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  await waitUntil(() => hubWindow.requests.length >= 1, "the snapshot");
  const sent = hubWindow.requests[0].body.calls[0].info;
  assert.deepEqual(sent.origin, { harness: "claude", id: "chat-1", pid: 1234 });
  assert.equal(sent.role, "auditor");
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
});

test("a window closed by hand pauses sending until another ready window appears", async (t) => {
  const stateDir = stateFolder(t);
  const first = await fakeWindow(t, {
    handler({ entry, requests }) {
      if (requests.length === 1) {
        writeRecord(stateDir, {
          id: randomUUID(), state: "closed", at: Date.now(),
          hubs: [entry.body.hub], sessions: [{ harness: "claude", id: "chat-1", pid: 1234 }],
        });
      }
      return false;
    },
  });
  const second = await fakeWindow(t);
  const firstId = randomUUID();
  writeRecord(stateDir, { id: firstId, port: first.port, token: first.token });
  let spawns = 0;
  const live = openLiveCall(CONFIG, info({
    folder: "/a/b", prompt: "hi",
    origin: { harness: "claude", id: "chat-1", pid: 1234 },
    role: "implementor",
  }), optionsFor(stateDir, {
    batchMs: 5, heartbeatMs: 30, spawnImpl: () => { spawns += 1; throw new Error("must not spawn"); },
  }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "one" }] } });
  await waitUntil(() => first.requests.length >= 1, "the first snapshot");
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "two" }] } });
  await delay(140);
  assert.equal(first.requests.length, 1, "a closed window gets no more updates");
  assert.equal(spawns, 0, "a hub closed by hand does not start a window");

  const secondId = randomUUID();
  writeRecord(stateDir, { id: secondId, port: second.port, token: second.token });
  await waitUntil(() => second.requests.length >= 1, "the snapshot after reopening");
  const snapshot = second.requests[0].body.calls[0];
  assert.equal(snapshot.reset, true, "the new window gets a full snapshot");
  assert.equal(snapshot.info.origin.harness, "claude");
  assert.equal(snapshot.info.role, "implementor");
  assert.deepEqual(snapshot.items.map((item) => item.text), ["one", "two"]);
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
});

test("a long transcript is cut to its newest items in a snapshot", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t, { handler: ({ res, requests }) => (requests.length === 1 ? answer(res, 409) : false) });
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5, retryMs: 5, fetchTimeoutMs: 5000 }));
  for (let i = 0; i < 100; i += 1) live.item({ key: `k${i}`, kind: "text", text: "x".repeat(16000) });
  await waitUntil(() => hubWindow.requests.length >= 2, "the snapshot");
  const { items } = hubWindow.requests[1].body.calls[0];
  assert.ok(items.length > 10 && items.length < 100, `${items.length} items`);
  assert.equal(items.at(-1).key, "k99");
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("an update that is too large at once arrives as a snapshot instead", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t, { handler: ({ res, requests }) => (requests.length === 2 ? answer(res, 413) : false) });
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5 }));
  await waitUntil(() => hubWindow.requests.length >= 1, "the new call");
  live.item({ key: "big", kind: "text", text: "kept" });
  await waitUntil(() => hubWindow.requests.length >= 3, "a second try");
  const [call] = hubWindow.requests[2].body.calls;
  assert.equal(call.reset, true);
  assert.deepEqual(call.items.map((item) => item.text), ["kept"]);
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("a nested hub waits for a window that is still opening", async (t) => {
  process.env.AGENT_HUB_DEPTH = "1";
  t.after(() => { delete process.env.AGENT_HUB_DEPTH; });
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  const id = randomUUID();
  writeRecord(stateDir, { id, state: "starting", port: null, token: null });
  const live = openLiveCall(CONFIG, info({ parent: "parent-call" }), optionsFor(stateDir));
  await delay(80);
  assert.equal(hubWindow.requests.length, 0);
  writeRecord(stateDir, { id, port: hubWindow.port, token: hubWindow.token });
  await waitUntil(() => hubWindow.requests.length >= 1, "the nested hub feed");
  assert.equal(hubWindow.requests[0].body.calls[0].info.parent, "parent-call");
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("a window whose browser did not work is not replaced by another one", async (t) => {
  const stateDir = stateFolder(t);
  const id = randomUUID();
  const hubWindow = await fakeWindow(t, {
    handler({ res }) {
      writeRecord(stateDir, { id, state: "none", port: null, token: null });
      return answer(res, 410);
    },
  });
  writeRecord(stateDir, { id, port: hubWindow.port, token: hubWindow.token });
  let spawns = 0;
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, {
    batchMs: 5, retryMs: 5, spawnImpl: () => { spawns += 1; throw new Error("must not spawn"); },
  }));
  await waitUntil(() => hubWindow.requests.length >= 1, "the refused request");
  await delay(150);
  live.end({ status: "done" });
  await flushLiveFeed(300);
  assert.equal(spawns, 0);
});

test("a replacement window gets the running calls again, even from a quiet hub", async (t) => {
  const stateDir = stateFolder(t);
  const first = await fakeWindow(t);
  const second = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: first.port, token: first.token });
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5, heartbeatMs: 30 }));
  await waitUntil(() => first.requests.length >= 1, "the first window");
  writeRecord(stateDir, { id: randomUUID(), port: second.port, token: second.token });
  await waitUntil(() => second.requests.length >= 1, "the second window");
  assert.equal(second.requests[0].body.calls[0]?.reset, true, "not just an empty heartbeat");
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("a hub starts its own window when the one it waits for is already gone", async (t) => {
  const stateDir = stateFolder(t);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), state: "starting", port: null, token: null });
  let spawns = 0;
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, {
    batchMs: 5, pollTimeoutMs: 20000,
    spawnImpl(command, args) {
      spawns += 1;
      writeRecord(stateDir, { id: args[args.indexOf("--id") + 1], port: hubWindow.port, token: hubWindow.token });
      return { pid: process.pid, unref() {}, once() {} };
    },
  }));
  await delay(60);
  rmSync(join(stateDir, "run", "harness-hub", "window.json"));
  // The fake start writes its record before the hub does, so write the ready one again afterwards.
  await waitUntil(() => spawns === 1, "its own window");
  const id = JSON.parse(readFileSync(join(stateDir, "run", "harness-hub", "window.json"), "utf8")).id;
  writeRecord(stateDir, { id, port: hubWindow.port, token: hubWindow.token });
  await waitUntil(() => hubWindow.requests.length >= 1, "the feed");
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("updates that pile up during a request are sent as a snapshot after it", async (t) => {
  const stateDir = stateFolder(t);
  let release;
  const hubWindow = await fakeWindow(t, {
    handler({ res, requests }) {
      if (requests.length !== 1) return false;
      release = () => answer(res, 200);
      return true;
    },
  });
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5, fetchTimeoutMs: 5000 }));
  await waitUntil(() => release, "the first request");
  for (let i = 0; i < 801; i += 1) live.item({ key: "k" + i, kind: "text", text: "t" + i });
  release();
  await waitUntil(() => hubWindow.requests.length >= 2, "the snapshot");
  const call = hubWindow.requests[1].body.calls[0];
  assert.equal(call.reset, true);
  assert.equal(call.items.at(-1).text, "t800");
  live.end({ status: "done" });
  await flushLiveFeed(300);
});

test("a window the user opens by hand gets the calls that are already running", async (t) => {
  const stateDir = stateFolder(t);
  mkdirSync(join(stateDir, "local"), { recursive: true });
  writeFileSync(join(stateDir, "local", "harness-hub.json"), JSON.stringify({ open: "never" }));
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, { batchMs: 5, heartbeatMs: 30 }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "early" }] } });
  await delay(100);
  const hubWindow = await fakeWindow(t);
  writeRecord(stateDir, { id: randomUUID(), port: hubWindow.port, token: hubWindow.token });
  await waitUntil(() => hubWindow.requests.length >= 1, "the running call");
  const [call] = hubWindow.requests[0].body.calls;
  assert.equal(call.reset, true);
  assert.deepEqual(call.items.map((item) => item.text), ["early"]);
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
});

async function failingWindow(t, heartbeatMs) {
  const stateDir = stateFolder(t);
  let broken = true;
  const tries = [];
  const server = await fakeWindow(t);
  const fetchImpl = (url, options) => {
    tries.push(Date.now());
    return broken ? Promise.resolve({ ok: false, status: 500 }) : fetch(url, options);
  };
  writeRecord(stateDir, { id: randomUUID(), port: server.port, token: server.token });
  const retryCap = 2;
  const burst = 1 + retryCap;
  const started = Date.now();
  const live = openLiveCall(CONFIG, info(), optionsFor(stateDir, {
    batchMs: 5, retryMs: 5, retryCap, heartbeatMs, fetchImpl,
  }));
  live.event("claude", { type: "assistant", message: { content: [{ type: "text", text: "kept" }] } });
  return { live, server, tries, burst, started, recover() { broken = false; } };
}

test("a window that keeps failing is tried once per look, and served again when it recovers", async (t) => {
  const heartbeatMs = 100;
  const { live, server, tries, burst, started, recover } = await failingWindow(t, heartbeatMs);
  await waitUntil(() => tries.length >= burst + 2, "at least two heartbeat looks");
  // Timers count from the event loop's clock, which can trail Date.now() by a few milliseconds on a busy
  // machine. A look that came from a retry instead of the heartbeat would be about 90 ms early.
  const clockSlackMs = heartbeatMs / 10;
  const offsets = tries.map((at) => at - started);
  for (let i = 0; i < tries.length - burst; i += 1) {
    assert.ok(offsets[burst + i] >= (i + 1) * heartbeatMs - clockSlackMs,
      `look ${i + 1} was tried before heartbeat ${i + 1}: tries at ${offsets.join(", ")} ms`);
  }
  recover();
  await waitUntil(() => server.requests.length >= 1, "the snapshot once it answers");
  assert.deepEqual(server.requests[0].body.calls[0].items.map((item) => item.text), ["kept"]);
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
});

test("a window that recovers before the last call ends still hears how it ended", async (t) => {
  const { live, server, tries, burst, recover } = await failingWindow(t, 100000);
  await waitUntil(() => tries.length >= burst, "the hub gives up");
  await delay(50);
  recover();
  live.end({ status: "done", answer: "ok" });
  await waitUntil(() => server.requests.length >= 1, "the end of the call");
  assert.equal(server.requests[0].body.calls[0].end.status, "done");
});

test("a window that keeps failing retries only up to the retry cap", async (t) => {
  const { live, tries, burst } = await failingWindow(t, 100000);
  await waitUntil(() => tries.length >= burst, "the first burst of tries");
  assert.equal(tries.length, burst, "the first try and retryCap more");
  await delay(400);
  assert.equal(tries.length, burst, "no more tries before the next look");
  live.end({ status: "done", answer: "ok" });
  await flushLiveFeed(200);
});
