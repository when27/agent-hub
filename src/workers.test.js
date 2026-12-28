import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SUB_HELPER_ENV, WORKSPACE_ROOT_ENV, loadConfig } from "./config.js";
import { createTokenCounter } from "./metrics/token-counter.js";
import { WorkerPool, liveChildCount } from "./workers.js";

function cleanUpPool(t, pool, cwd, checkWorkers = true) {
  t.after(async () => {
    pool.close();
    // A closed worker gets a grace period before its tree is force-killed, and Windows will not
    // delete a folder a live process still uses as its cwd. Wait for every worker (including ones
    // retired earlier in the test) to actually exit, then retry briefly while handles are released.
    const deadline = Date.now() + 15000;
    while (liveChildCount() > 0 && Date.now() < deadline) await delay(50);
    if (checkWorkers) assert.equal(liveChildCount(), 0, "a worker outlived its grace period and forced kill");
    rmSync(cwd, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
}

function fixture(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "hub-worker-"));
  const script = join(cwd, "fake.cjs");
  writeFileSync(script, `#!/usr/bin/env node
const input = require("node:readline").createInterface({ input: process.stdin });
const id = "chat-" + process.pid;
let turns = 0, letters = 0;
input.on("line", line => {
  const prompt = JSON.parse(line).message.content;
  if (prompt === "crash") process.exit(1);
  if (prompt === "hang") return;
  if (prompt === "garble") console.log('{"type":"assist');
  // Ignores stdin EOF, so the pool has to wait out the grace period and kill it.
  if (prompt === "linger") setInterval(() => {}, 1000);
  const usage = { input_tokens: prompt.length, cache_read_input_tokens: 100, output_tokens: 1 };
  turns++;
  const modelUsage = { main: { inputTokens: letters += prompt.length, cacheReadInputTokens: 100 * turns, outputTokens: turns }, subagent: { inputTokens: 0, outputTokens: 10 * turns } };
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: id, result: prompt, usage, modelUsage }));
});
`, { mode: 0o755 });
  const command = process.platform === "win32" ? join(cwd, "fake.cmd") : script;
  if (command !== script) writeFileSync(command, '@echo off\r\nnode "%~dp0fake.cjs"\r\n');
  const pool = new WorkerPool({ idleMs: 5000, maxWorkers: 2, ...options });
  const agent = { ...loadConfig().agents.claude, command };
  cleanUpPool(t, pool, cwd);
  return { pool, run: (prompt, args = {}) => pool.run({
    agent, prompt, scope: "client", cwd, env: process.env, timeoutMs: 5000, ...args,
  }) };
}

test("reuse requires a matching chat and resets after an idle eviction", async t => {
  const { run } = fixture(t, { idleMs: 200 });
  const first = await run("one");
  const second = await run("two", { sessionId: first.id });
  assert.equal(second.text, "two");
  assert.equal(second.pid, first.pid);
  assert.equal(second.reused, true);
  await delay(500);
  const resumed = await run("three", { sessionId: first.id });
  assert.equal(resumed.reused, false);
  const separate = await run("four", { scope: "other" });
  assert.notEqual(separate.pid, resumed.pid);
});

test("a reused worker reports the tokens of each turn to the call that asked for it", async t => {
  const { run } = fixture(t);
  const first = { tokenCounter: createTokenCounter() }, second = { tokenCounter: createTokenCounter() };
  const { id } = await run("one", { activity: first });
  assert.equal((await run("three", { sessionId: id, activity: second })).reused, true);
  assert.deepEqual(first.tokenCounter.snapshot(), { newInput: 3, cached: 100, generated: 11 });
  assert.deepEqual(second.tokenCounter.snapshot({ isResumed: true }), { newInput: 5, cached: 100, generated: 11 });
});

test("a line that cannot be read is remembered for the call", async t => {
  const { run } = fixture(t);
  const clean = {}, damaged = {};
  const { id } = await run("one", { activity: clean });
  await run("garble", { sessionId: id, activity: damaged });
  assert.deepEqual([Boolean(clean.hasUnreadEvents), damaged.hasUnreadEvents], [false, true]);
});

test("crashes and timeouts settle once and leave capacity for another task", async t => {
  const { run } = fixture(t, { maxWorkers: 1 });
  await assert.rejects(run("crash"));
  await assert.rejects(run("hang", { timeoutMs: 350 }));
  const recovered = await run("after");
  assert.equal(recovered.text, "after");
  assert.equal(recovered.reused, false);
});

test("fresh sessions, model changes and LRU eviction cannot reuse stale processes", async t => {
  const { run } = fixture(t, { maxWorkers: 1 });
  const first = await run("one");
  const fresh = await run("fresh");
  assert.notEqual(fresh.pid, first.pid);
  const changed = await run("new model", { model: "other", sessionId: fresh.id });
  assert.notEqual(changed.pid, fresh.pid);
  await run("separate", { scope: "other" });
  const resumed = await run("resume", { sessionId: changed.id, model: "other" });
  assert.equal(resumed.reused, false);
});

test("pool closure rejects an outstanding turn and prevents new work", async t => {
  const { run, pool } = fixture(t, { maxWorkers: 1 });
  const pending = run("hang");
  await assert.rejects(run("parallel", { scope: "other" }), /full/);
  pool.close();
  await assert.rejects(pending, /stopped/);
  await assert.rejects(run("later"), /closed/);
});

test("cancelling a worker turn stops the worker and frees its slot", async t => {
  const { run } = fixture(t);
  const controller = new AbortController();
  const turn = run("hang", { signal: controller.signal });
  await delay(300);
  controller.abort();
  await assert.rejects(turn, err => err.cancelled === true && /cancelled/.test(err.message));
  assert.equal((await run("after")).text, "after");
  await assert.rejects(run("never", { signal: AbortSignal.abort() }), err => err.cancelled === true);
});

test("a new effort restarts the worker, and the old process is gone before the session resumes", async t => {
  const graceMs = 400;
  const { run } = fixture(t, { graceMs });
  const first = await run("linger", { effort: "low" });
  const resumed = await run("linger", { effort: "low", sessionId: first.id });
  assert.equal(resumed.reused, true, "same effort reuses the worker");
  const started = Date.now();
  const changed = await run("again", { effort: "high", sessionId: first.id });
  assert.equal(changed.reused, false);
  assert.notEqual(changed.pid, first.pid);
  // Two processes on one session could both write its rollout: the old one must be dead first.
  assert.equal(isAlive(first.pid), false, "the old worker was still running when the new one resumed");
  assert.ok(Date.now() - started >= graceMs - 50, "the new worker did not wait for the old one");
});

test("waiting for an old worker honours the caller's signal", async t => {
  const graceMs = 4000;
  const { run } = fixture(t, { graceMs });
  const first = await run("linger");
  const controller = new AbortController();
  const started = Date.now();
  const next = run("again", { sessionId: first.id, effort: "high", signal: controller.signal });
  await delay(200);
  controller.abort();
  await assert.rejects(next, err => err.cancelled === true && /cancelled/.test(err.message));
  assert.ok(Date.now() - started < 1500, "kept waiting for the old worker after cancellation");
});

test("a server that is switched off or a variable that is hidden by now restarts the worker", async t => {
  const { run } = fixture(t);
  const env = { ...process.env, MY_TOKEN_NAME: "x" };
  const first = await run("one", { env });
  assert.equal((await run("two", { sessionId: first.id, env })).reused, true);
  const { MY_TOKEN_NAME: _, ...hidden } = env;
  const second = await run("three", { sessionId: first.id, env: hidden });
  assert.equal(second.reused, false, "the old process still has the variable");
  assert.equal((await run("four", { sessionId: second.id, env: hidden, switchedOff: ["-c", "x=false"] })).reused, false);
});

test("a changed assigned workspace root in helper env restarts the worker instead of reusing it", async t => {
  const { run } = fixture(t);
  const first = await run("one", { env: { ...process.env, [WORKSPACE_ROOT_ENV]: "/workspace/a" } });
  const same = await run("two", { sessionId: first.id, env: { ...process.env, [WORKSPACE_ROOT_ENV]: "/workspace/a" } });
  assert.equal(same.reused, true);
  const changed = await run("three", { sessionId: first.id, env: { ...process.env, [WORKSPACE_ROOT_ENV]: "/workspace/b" } });
  assert.equal(changed.reused, false);
  assert.notEqual(changed.pid, first.pid);
});

test("a changed sub-helper signal in helper env restarts the worker in either direction", async t => {
  const { run } = fixture(t);
  const first = await run("one", { env: { ...process.env, [SUB_HELPER_ENV]: "" } });
  const same = await run("two", { sessionId: first.id, env: { ...process.env, [SUB_HELPER_ENV]: "" } });
  assert.equal(same.reused, true);
  const changed = await run("three", { sessionId: first.id, env: { ...process.env, [SUB_HELPER_ENV]: "claude" } });
  assert.equal(changed.reused, false);
  assert.notEqual(changed.pid, first.pid);
  const sameOn = await run("four", { sessionId: changed.id, env: { ...process.env, [SUB_HELPER_ENV]: "claude" } });
  assert.equal(sameOn.reused, true);
  const off = await run("five", { sessionId: changed.id, env: { ...process.env, [SUB_HELPER_ENV]: "" } });
  assert.equal(off.reused, false);
  assert.notEqual(off.pid, changed.pid);
});

test("a stop signal runs every shutdown callback once and then ends the process", () => {
  // Emitted inside the child because Windows cannot deliver these signals. The interval stands for an
  // MCP connection that stays open; the shortened timer only saves the test ten seconds.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...args) => realSetTimeout(run, Math.min(ms, 200), ...args);
    const { onShutdown } = await import(${JSON.stringify(new URL("./workers.js", import.meta.url).href)});
    onShutdown(() => { console.log("first"); throw new Error("ignored"); });
    onShutdown(() => console.log("second"));
    setInterval(() => {}, 1000);
    process.emit("SIGTERM");
    process.emit("SIGINT");
  `], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(child.status, 0, child.stderr || String(child.error ?? child.signal));
  assert.equal(child.stdout, "first\nsecond\n");
});

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("history that dsh replays while loading a session is not reported as the new call's work", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "hub-worker-acp-"));
  const script = join(cwd, "fake.cjs");
  writeFileSync(script, `#!/usr/bin/env node
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const say = (text) => send({ method: "session/update", params: { sessionId: "old", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/load") say("an old answer");
  if (method === "session/prompt") say("the new answer");
  if (id !== undefined) send({ id, result: method === "session/prompt" ? { stopReason: "end_turn" } : {} });
});
`, { mode: 0o755 });
  const command = process.platform === "win32" ? join(cwd, "fake.cmd") : script;
  if (command !== script) writeFileSync(command, '@echo off\r\nnode "%~dp0fake.cjs"\r\n');
  const pool = new WorkerPool({ idleMs: 5000, maxWorkers: 1 });
  cleanUpPool(t, pool, cwd, false);
  const seen = [];
  const activity = { live: { event: (kind, event) => seen.push(event.params?.update?.content?.text) } };
  const reply = await pool.run({
    agent: { ...loadConfig().agents.deepseek, command, model: undefined }, prompt: "go", scope: "client", cwd,
    env: process.env, timeoutMs: 10000, sessionId: "old", activity,
  });
  assert.equal(reply.text, "the new answer");
  assert.deepEqual(seen.filter(Boolean), ["the new answer"]);
});

test("a persistent Antigravity worker delivers its step usage to activity.tokenCounter", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "hub-worker-agy-"));
  const script = join(cwd, "fake.cjs");
  writeFileSync(script, `#!/usr/bin/env node
const id = "conv-" + process.pid;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const prompt = JSON.parse(line).message.content;
  console.log(JSON.stringify({
    event: "step_update",
    conversation_id: id,
    step_update: { step_index: 1, step_type: "agent_response", state: "DONE", usage: { input_tokens: prompt.length, cache_read_tokens: 10, output_tokens: 2 } },
  }));
  console.log(JSON.stringify({
    event: "result",
    conversation_id: id,
    result: { status: "SUCCESS", response: prompt, usage: { input_tokens: 999, cache_read_tokens: 999, output_tokens: 999 } },
  }));
});
`, { mode: 0o755 });
  const command = process.platform === "win32" ? join(cwd, "fake.cmd") : script;
  if (command !== script) writeFileSync(command, '@echo off\r\nnode "%~dp0fake.cjs"\r\n');
  const pool = new WorkerPool({ idleMs: 5000, maxWorkers: 1 });
  cleanUpPool(t, pool, cwd);
  const activity = { tokenCounter: createTokenCounter() };
  const reply = await pool.run({
    agent: { ...loadConfig().agents.antigravity, command }, prompt: "hello", scope: "client", cwd,
    env: process.env, timeoutMs: 10000, activity,
  });
  assert.equal(reply.text, "hello");
  assert.deepEqual(activity.tokenCounter.snapshot(), { newInput: 5, cached: 10, generated: 2 });
});
