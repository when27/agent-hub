import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./config.js";
import { WorkerPool } from "./workers.js";

function fixture(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "hub-worker-"));
  const script = join(cwd, "fake.cjs");
  writeFileSync(script, `#!/usr/bin/env node
const input = require("node:readline").createInterface({ input: process.stdin });
const id = "chat-" + process.pid;
input.on("line", line => {
  const prompt = JSON.parse(line).message.content;
  if (prompt === "crash") process.exit(1);
  if (prompt === "hang") return;
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: id, result: prompt }));
});
`, { mode: 0o755 });
  const command = process.platform === "win32" ? join(cwd, "fake.cmd") : script;
  if (command !== script) writeFileSync(command, '@echo off\r\nnode "%~dp0fake.cjs"\r\n');
  const pool = new WorkerPool({ idleMs: 5000, maxWorkers: 2, ...options });
  const agent = { ...loadConfig().agents.claude, command };
  t.after(async () => {
    pool.close();
    await delay(250);
    rmSync(cwd, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); // Windows frees a dead worker's cwd slowly
  });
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
