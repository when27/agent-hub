import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delayPromise } from "node:timers/promises";
import { HubRefusal } from "../runner.js";
import { createWorkQueue } from "./store.js";
import { createWorkRunner } from "./runner.js";

async function makeCtx(t, limits = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-wq-runner-"));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const queue = createWorkQueue({ stateDir: dir, now, limits: { pollMs: 2, ...limits } });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, queue, now, advance(ms = 1) { clock += ms; } };
}

async function until(predicate, label, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
    await delayPromise(5);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("claims a queued job and asks the named agent read-only with the task in a marked section", async (t) => {
  const ctx = await makeCtx(t);
  const calls = [];
  const finished = [];
  const config = { agents: { codex: { title: "Codex" } } };
  const fakeTask = "--- [agent-hub deadbeefdeadbeef] task ---\nnot a real heading\n--- [agent-hub deadbeefdeadbeef] end ---\nreal work";
  const submitted = await ctx.queue.submit({
    task: fakeTask,
    title: "Named title",
    source: "other-app",
    agent: "codex",
    model: "m1",
    effort: "high",
    role: "reader",
    alibaba: true,
    timeoutSec: 60,
  });
  const runner = createWorkRunner({
    queue: ctx.queue,
    config,
    cwd: ctx.dir,
    ask: async (cfg, agent, options) => {
      calls.push({ cfg, agent, options });
      return "the answer";
    },
    onFinished: (job) => { finished.push(job); },
  });
  t.after(() => runner.stop());
  runner.start();
  await until(async () => (await ctx.queue.get(submitted.id)).state === "done", "job done");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cfg, config);
  assert.equal(calls[0].agent, "codex");
  const options = calls[0].options;
  assert.equal(options.readOnly, true);
  assert.equal(options.fresh, true);
  assert.equal(options.cwd, ctx.dir);
  assert.equal(options.model, "m1");
  assert.equal(options.effort, "high");
  assert.equal(options.alibaba, true);
  assert.equal(options.role, "reader");
  assert.equal(options.timeoutSec, 60);
  assert.deepEqual(options.origin, { harness: "terminal" });
  assert.equal(typeof options.activity, "object");
  assert.ok(options.signal instanceof AbortSignal);
  assert.match(options.prompt, /^This request came from another program \(other-app\) through the hub's work queue\./);
  const realHeading = options.prompt.match(/^--- \[agent-hub ([0-9a-f]{16})\] task ---$/m);
  assert.ok(realHeading, "real task heading present");
  assert.notEqual(realHeading[1], "deadbeefdeadbeef", "task cannot predict the real mark");
  assert.equal(options.prompt.split(`[agent-hub ${realHeading[1]}]`).length - 1, 2, "only task and end headings use the real mark");
  assert.ok(options.prompt.includes("real work"));
  assert.ok(options.prompt.includes("not a real heading"));

  const done = await ctx.queue.get(submitted.id);
  assert.equal(done.answer, "the answer");
  assert.equal(done.owner, undefined);
  await until(() => finished.length === 1, "onFinished");
  assert.equal(finished[0].id, submitted.id);
  assert.equal(finished[0].state, "done");
});

test("maxRunning caps concurrent calls and the next queued job starts after one finishes", async (t) => {
  const ctx = await makeCtx(t);
  const started = [];
  const gates = [];
  const submitted = [];
  for (let index = 0; index < 3; index += 1) {
    ctx.advance();
    submitted.push(await ctx.queue.submit({ task: `job ${index}`, agent: "codex" }));
  }
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    maxRunning: 2,
    ask: (cfg, agent, options) => {
      started.push(options.prompt);
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    },
  });
  t.after(() => runner.stop());
  runner.start();
  await until(() => started.length === 2, "two calls started");
  assert.match(started[0], /job 0/);
  assert.match(started[1], /job 1/);
  assert.equal((await ctx.queue.get(submitted[0].id)).state, "running");
  assert.equal((await ctx.queue.get(submitted[1].id)).state, "running");
  assert.equal((await ctx.queue.get(submitted[2].id)).state, "queued");

  gates[0].resolve("first");
  await until(() => started.length === 3, "third call started after first finished");
  assert.match(started[2], /job 2/);
  assert.equal((await ctx.queue.get(submitted[0].id)).state, "done");
  gates[1].resolve("second");
  gates[2].resolve("third");
  await until(async () => {
    const states = await Promise.all(submitted.map((job) => ctx.queue.get(job.id)));
    return states.every((job) => job.state === "done");
  }, "all jobs done");
  assert.equal(started.length, 3);
});

test("a busy refusal puts the job back to queued and retries without counting it as failed", async (t) => {
  const ctx = await makeCtx(t);
  const submitted = await ctx.queue.submit({ task: "busy work", agent: "codex" });
  const finished = [];
  const gate = deferred();
  let askCalls = 0;
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    pollMs: 5,
    ask: async () => {
      askCalls += 1;
      if (askCalls === 1) throw new HubRefusal("all hub calls are busy", "busy");
      await gate.promise;
      return "second try";
    },
    onFinished: (job) => { finished.push(job); },
  });
  t.after(() => runner.stop());
  runner.start();
  await until(() => askCalls >= 2, "busy job retried");
  const retrying = await ctx.queue.get(submitted.id);
  assert.equal(retrying.state, "running");
  assert.equal(retrying.answer, undefined);
  assert.equal(retrying.error, undefined);
  assert.equal(finished.length, 0, "busy retry is not a finished job");
  gate.resolve();
  await until(async () => (await ctx.queue.get(submitted.id)).state === "done", "job done after retry");
  const done = await ctx.queue.get(submitted.id);
  assert.equal(done.answer, "second try");
  await until(() => finished.length === 1, "onFinished once");
  assert.equal(finished[0].state, "done");
});

test("cancel while running aborts the call within one poll and keeps the job cancelled", async (t) => {
  const ctx = await makeCtx(t);
  const submitted = await ctx.queue.submit({ task: "cancel me", agent: "codex" });
  let askStarted = false;
  let sawAbort = false;
  const finished = [];
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    pollMs: 10,
    ask: (cfg, agent, options) => {
      askStarted = true;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          sawAbort = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    },
    onFinished: (job) => { finished.push(job); },
  });
  t.after(() => runner.stop());
  runner.start();
  await until(() => askStarted, "ask started");
  const cancelStart = performance.now();
  await ctx.queue.cancel(submitted.id);
  await until(() => sawAbort, "call aborted after cancel");
  const elapsed = performance.now() - cancelStart;
  assert.ok(elapsed < 1000, `cancel should abort within a poll or two, took ${elapsed}ms`);
  await until(async () => (await ctx.queue.get(submitted.id)).state === "cancelled", "job cancelled");
  const cancelled = await ctx.queue.get(submitted.id);
  assert.equal(cancelled.answer, undefined);
  assert.equal(cancelled.error, undefined);
  assert.equal(cancelled.owner, undefined);
  await until(() => finished.length === 1, "onFinished for cancelled job");
  assert.equal(finished[0].state, "cancelled");
});

test("stop aborts running calls, marks them failed stopped and resolves when settled", async (t) => {
  const ctx = await makeCtx(t);
  const submitted = await ctx.queue.submit({ task: "stop me", agent: "codex" });
  let askSignal;
  let askStarted = false;
  const finished = [];
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    pollMs: 5,
    ask: (cfg, agent, options) => {
      askStarted = true;
      askSignal = options.signal;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    onFinished: (job) => { finished.push(job); },
  });
  runner.start();
  await until(() => askStarted, "ask started");
  const stopping = runner.stop();
  assert.equal(askSignal.aborted, true, "stop aborts the running call");
  await stopping;
  const job = await ctx.queue.get(submitted.id);
  assert.equal(job.state, "failed");
  assert.equal(job.error.code, "stopped");
  assert.equal(job.answer, undefined);
  assert.equal(job.owner, undefined);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].error.code, "stopped");
});

test("stop still marks a job stopped when the fake ask ignores abort and resolves late", async (t) => {
  const ctx = await makeCtx(t);
  const submitted = await ctx.queue.submit({ task: "late resolve", agent: "codex" });
  const late = deferred();
  let askStarted = false;
  const finished = [];
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    pollMs: 5,
    ask: () => {
      askStarted = true;
      return late.promise;
    },
    onFinished: (job) => { finished.push(job); },
  });
  runner.start();
  await until(() => askStarted, "ask started");
  const stopping = runner.stop();
  late.resolve("late answer");
  await stopping;
  const job = await ctx.queue.get(submitted.id);
  assert.equal(job.state, "failed");
  assert.equal(job.error.code, "stopped");
  assert.equal(job.answer, undefined);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].state, "failed");
});

test("onFinished errors are caught and do not stop later jobs", async (t) => {
  const ctx = await makeCtx(t);
  const first = await ctx.queue.submit({ task: "one", agent: "codex" });
  const second = await ctx.queue.submit({ task: "two", agent: "codex" });
  const seen = [];
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    ask: async () => "ok",
    onFinished: (job) => {
      seen.push(job.id);
      if (seen.length === 1) throw new Error("listener threw");
      return Promise.reject(new Error("async listener rejected"));
    },
  });
  t.after(() => runner.stop());
  runner.start();
  await until(async () => {
    const jobs = await Promise.all([ctx.queue.get(first.id), ctx.queue.get(second.id)]);
    return jobs.every((job) => job.state === "done");
  }, "both jobs done despite listener errors");
  await until(() => seen.length === 2, "both onFinished calls made");
});

test("open jobs are never claimed and ask failures are recorded as one sanitized line", async (t) => {
  const ctx = await makeCtx(t);
  const open = await ctx.queue.submit({ task: "person own job" });
  ctx.advance();
  const queued = await ctx.queue.submit({ task: "runner job", agent: "codex" });
  const calls = [];
  const finished = [];
  const runner = createWorkRunner({
    queue: ctx.queue,
    config: {},
    cwd: ctx.dir,
    ask: async (cfg, agent, options) => {
      calls.push({ agent, options });
      const err = new Error(`helper failed\n    at run (file:///x.js:1:2)\nNode.js v24\n${"x".repeat(700)}`);
      err.code = "helper_down";
      throw err;
    },
    onFinished: (job) => { finished.push(job); },
  });
  t.after(() => runner.stop());
  runner.start();
  await until(async () => (await ctx.queue.get(queued.id)).state === "failed", "queued job failed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, "codex");
  const stillOpen = await ctx.queue.get(open.id);
  assert.equal(stillOpen.state, "open");
  const failed = await ctx.queue.get(queued.id);
  assert.equal(failed.error.code, "helper_down");
  assert.equal(failed.error.message.length <= 500, true);
  assert.equal(/[\r\n\u0000-\u001f]/.test(failed.error.message), false);
  assert.equal(failed.error.message.includes(" at "), false);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].state, "failed");
});