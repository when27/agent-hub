import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { windowPaths, writeWindowRecord } from "./harness-hub/protocol.js";
import { apply } from "../dsh/skills.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-skills-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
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

async function withEnv(values, fn) {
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
    const result = await fn();
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

async function fakeWindow(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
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
  return { requests, port: server.address().port, token: "dsh-token" };
}

function setup(t, server) {
  const dir = tempDir(t);
  const configPath = join(dir, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({ harnessHub: { enabled: true } }));
  writeWindowRecord(dir, {
    v: 2, id: randomUUID(), state: "ready", pid: process.pid, port: server.port, token: server.token, at: Date.now(),
  });
  const env = {
    AGENT_HUB_STATE_DIR: dir, AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_DEPTH: undefined, AGENT_HUB_MODE: undefined, AGENT_HUB_WINDOW: undefined,
  };
  const listeners = new Map();
  let provider;
  const ctx = {
    systemPrompt: { context(entry) { provider = entry; } },
    on(name, listener) { listeners.set(name, listener); },
  };
  return { env, listeners, ctx, provider: () => provider };
}

test("apply works without events and when registering listeners throws", () => {
  let provider;
  apply({ systemPrompt: { context(entry) { provider = entry; } } });
  assert.equal(provider.required, true);
  assert.equal(provider.interpolate, false);
  assert.equal(typeof provider.text(), "string");

  let provider2;
  apply({
    systemPrompt: { context(entry) { provider2 = entry; } },
    on() { throw new Error("this app has no events"); },
  });
  assert.equal(provider2.required, true);
  assert.equal(typeof provider2.text(), "string");
});

test("user messages become prompt reports and subagent prompts are skipped", async (t) => {
  const server = await fakeWindow(t);
  const { env, listeners, ctx } = setup(t, server);
  await withEnv(env, async () => {
    apply(ctx);
    const emit = listeners.get("session/event");
    assert.equal(typeof emit, "function");
    emit(
      { id: "deep-1", header: { cwd: "C:\\work\\repo" } },
      { type: "user/message", data: { source: { kind: "user" }, content: [{ text: "hello sk-abcdefghijklmnop" }] } },
    );
    await waitUntil(() => server.requests.length >= 1, 5000, "the prompt report");
    const report = server.requests[0].body.session;
    assert.equal(server.requests[0].body.v, 2);
    assert.equal(report.harness, "deepseek");
    assert.equal(report.id, "deep-1");
    assert.equal(report.pid, process.pid);
    assert.equal(report.event, "prompt");
    assert.equal(report.folder, "work/repo");
    assert.equal(report.prompt, "hello ***");
    assert.equal(typeof report.at, "number");

    emit(
      { id: "deep-sub", header: { cwd: "/work/repo", origin: "subagent" } },
      { type: "user/message", data: { source: { kind: "user" }, content: "subagent prompt" } },
    );
    emit(
      { id: "deep-1", header: { cwd: "/work/repo" } },
      { type: "user/message", data: { source: { kind: "system" }, content: "not a prompt" } },
    );
    emit(
      { id: "deep-2", header: { cwd: "/work/repo" } },
      { type: "user/message", data: { source: { kind: "user" }, content: "plain string prompt" } },
    );
    await waitUntil(() => server.requests.length >= 2, 5000, "the string prompt");
    await delay(80);
    assert.equal(server.requests.length, 2, "subagent and non-user messages are ignored");
    assert.equal(server.requests[1].body.session.prompt, "plain string prompt");
  });
});

test("a changed model selection sends active reports once per change", async (t) => {
  const server = await fakeWindow(t);
  const { env, ctx, provider } = setup(t, server);
  await withEnv(env, async () => {
    apply(ctx);
    const text = provider();
    const context = { session: { id: "deep-models", header: { cwd: "/work/repo" } }, modelSelection: { provider: "p", model: "m", reasoningEffort: "high" } };
    const first = text.text(context);
    assert.equal(typeof first, "string");
    await waitUntil(() => server.requests.length >= 1, 5000, "the first active report");
    text.text(context);
    text.text({ ...context, modelSelection: { provider: "p", model: "m", reasoningEffort: "high" } });
    await delay(80);
    assert.equal(server.requests.length, 1, "the same model selection is not sent again");
    const active = server.requests[0].body.session;
    assert.equal(active.event, "active");
    assert.equal(active.id, "deep-models");
    assert.equal(active.model, "m");
    assert.equal(active.effort, "high");
    assert.equal(active.folder, "work/repo");

    text.text({ ...context, modelSelection: { provider: "p", model: "other", reasoningEffort: "low" } });
    await waitUntil(() => server.requests.length >= 2, 5000, "the changed active report");
    assert.equal(server.requests[1].body.session.model, "other");
    assert.equal(server.requests[1].body.session.effort, "low");
  });
});

test("idle status sends stop for its session even without a prompt", async (t) => {
  const server = await fakeWindow(t);
  const { env, listeners, ctx } = setup(t, server);
  await withEnv(env, async () => {
    apply(ctx);
    const status = listeners.get("agent/status");
    assert.equal(typeof status, "function");
    status({ agent: { session: { id: "deep-idle" } }, status: "running" });
    await delay(50);
    assert.equal(server.requests.length, 0);
    status({ agent: { session: { id: "deep-idle", header: { cwd: "/work/repo" } } }, status: "idle" });
    await waitUntil(() => server.requests.length >= 1, 5000, "the stop report");
    const stop = server.requests[0].body.session;
    assert.equal(stop.event, "stop");
    assert.equal(stop.harness, "deepseek");
    assert.equal(stop.id, "deep-idle");
    assert.equal(stop.folder, "work/repo");
    status({ agent: { session: { id: "deep-sub", header: { origin: "subagent" } } }, status: "idle" });
    await delay(80);
    assert.equal(server.requests.length, 1);
  });
});
test("subagents send no model, and a model nobody heard is sent again", async (t) => {
  const server = await fakeWindow(t);
  const { env, ctx, provider } = setup(t, server);
  await withEnv(env, async () => {
    apply(ctx);
    const text = provider();
    const modelSelection = { provider: "p", model: "m", reasoningEffort: "high" };
    text.text({ session: { id: "deep-sub", header: { cwd: "/w", origin: "subagent" } }, modelSelection });

    const main = { session: { id: "deep-retry", header: { cwd: "/w" } }, modelSelection };
    const ready = readFileSync(windowPaths(env.AGENT_HUB_STATE_DIR).record, "utf8");
    writeWindowRecord(env.AGENT_HUB_STATE_DIR, { v: 2, id: randomUUID(), state: "starting", pid: process.pid, at: Date.now() });
    text.text(main);
    await delay(60);
    assert.equal(server.requests.length, 0, "the window is still opening");
    writeFileSync(windowPaths(env.AGENT_HUB_STATE_DIR).record, ready);
    text.text(main);
    await waitUntil(() => server.requests.length >= 1, 5000, "the repeated report");
    await delay(60);
    assert.deepEqual(server.requests.map((request) => request.body.session.id), ["deep-retry"]);
  });
});
