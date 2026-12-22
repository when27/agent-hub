import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delayPromise } from "node:timers/promises";
import { isAlive } from "../locks.js";
import { writeJsonFile } from "../harness-hub/protocol.js";
import {
  FINISHED_STATES,
  MAX_ANSWER_CHARS,
  MAX_TASK_CHARS,
  WORK_STATES,
  WorkError,
  createWorkQueue,
  isWorkId,
  sanitizeErrorText,
  truncateAnswer,
} from "./store.js";
import { forRounds } from "../../dev/generated-input.js";

function fakeDelay(ms) {
  return delayPromise(Math.min(ms, 2));
}

async function freshQueue(limits = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-wq-"));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const queue = createWorkQueue({ stateDir: dir, now, limits: { pollMs: 2, delay: fakeDelay, ...limits } });
  return {
    dir,
    queue,
    workDir: join(dir, "local", "work"),
    now,
    advance(ms = 1) { clock += ms; },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

async function makeCtx(t, limits = {}) {
  const ctx = await freshQueue(limits);
  t.after(() => ctx.cleanup());
  return ctx;
}

function fileOf(ctx, id) {
  return join(ctx.workDir, `${id}.json`);
}

async function jobInState(queue, state, { by = "alice" } = {}) {
  const request = state === "queued" || state === "running"
    ? { task: `task in ${state}`, agent: "codex" }
    : { task: `task in ${state}` };
  const job = await queue.submit(request);
  if (state === "open") return job;
  if (state === "queued") return job;
  if (state === "taken") return queue.take({ id: job.id, by });
  if (state === "running") {
    const claimed = await queue.claimQueued();
    assert.equal(claimed.id, job.id);
    return claimed;
  }
  await queue.take({ id: job.id, by });
  if (state === "done") return queue.finish(job.id, { by, answer: "answer text" });
  if (state === "failed") return queue.finish(job.id, { by, error: { code: "bad", message: "boom" } });
  if (state === "cancelled") return queue.cancel(job.id);
  throw new Error(`unknown state ${state}`);
}

async function expectWorkError(promise, code, label) {
  await assert.rejects(async () => (typeof promise === "function" ? promise() : await promise), (err) => {
    assert.ok(err instanceof WorkError, `${label}: expected WorkError, got ${err}`);
    assert.equal(err.code, code, label);
    return true;
  });
}

function deadPid() {
  for (let pid = 2_000_000; pid < 2_100_000; pid += 1) {
    if (!isAlive(pid)) return pid;
  }
  throw new Error("Could not find a dead pid.");
}

test("submit creates open jobs by default and queued jobs with an agent", async (t) => {
  const ctx = await makeCtx(t);
  const open = await ctx.queue.submit({ task: "first line\nsecond line" });
  assert.equal(open.v, 1);
  assert.ok(isWorkId(open.id));
  assert.equal(open.state, "open");
  assert.equal(open.title, "first line");
  assert.equal(open.source, "unknown");
  assert.equal(open.createdAt, ctx.now());
  assert.equal(open.task, "first line\nsecond line");
  assert.equal(open.owner, undefined);

  ctx.advance(5);
  const queued = await ctx.queue.submit({
    task: "do the thing",
    title: "Named",
    source: "other-app",
    agent: "codex",
    model: "gpt-x",
    effort: "high",
    role: "auditor",
    alibaba: true,
    timeoutSec: 120,
  });
  assert.equal(queued.state, "queued");
  assert.equal(queued.title, "Named");
  assert.equal(queued.source, "other-app");
  assert.equal(queued.agent, "codex");
  assert.equal(queued.model, "gpt-x");
  assert.equal(queued.effort, "high");
  assert.equal(queued.role, "auditor");
  assert.equal(queued.alibaba, true);
  assert.equal(queued.timeoutSec, 120);

  const got = await ctx.queue.get(open.id);
  assert.deepEqual(got, open);

  const listed = await ctx.queue.list();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, queued.id);
  assert.equal(listed[1].id, open.id);
  for (const summary of listed) {
    assert.equal(Object.hasOwn(summary, "task"), false);
    assert.equal(Object.hasOwn(summary, "answer"), false);
    assert.equal(Object.hasOwn(summary, "owner"), false);
    assert.equal(summary.taskChars, listed[0].id === summary.id ? queued.task.length : open.task.length);
    assert.equal(summary.answerChars, 0);
  }
});

test("submit validates fields and boundaries", async (t) => {
  const ctx = await makeCtx(t);
  const invalid = [
    ["not an object", "task"],
    [{}, "task"],
    [{ task: "" }, "task"],
    [{ task: "   \n\t " }, "task"],
    [{ task: "x".repeat(MAX_TASK_CHARS + 1) }, "task"],
    [{ task: "ok", extra: 1 }, "extra"],
    [{ task: "ok", title: "x".repeat(201) }, "title"],
    [{ task: "ok", title: "two\nlines" }, "title"],
    [{ task: "ok", title: "tab\there" }, "title"],
    [{ task: "ok", source: "x".repeat(101) }, "source"],
    [{ task: "ok", source: "a\nb" }, "source"],
    [{ task: "ok", agent: "" }, "agent"],
    [{ task: "ok", agent: "bad agent" }, "agent"],
    [{ task: "ok", agent: "__proto__" }, "agent"],
    [{ task: "ok", model: "m" }, "agent"],
    [{ task: "ok", effort: "high" }, "agent"],
    [{ task: "ok", alibaba: false }, "agent"],
    [{ task: "ok", agent: "codex", alibaba: "yes" }, "alibaba"],
    [{ task: "ok", timeoutSec: 0 }, "timeoutSec"],
    [{ task: "ok", timeoutSec: 5401 }, "timeoutSec"],
    [{ task: "ok", timeoutSec: 1.5 }, "timeoutSec"],
    [{ task: "ok", timeoutSec: "10" }, "timeoutSec"],
    [{ task: "ok", role: "boss" }, "role"],
    [{ task: "ok", agent: "codex", effort: "x".repeat(41) }, "effort"],
    [{ task: "ok", agent: "codex", model: "x".repeat(201) }, "model"],
  ];
  for (const [request, label] of invalid) {
    await expectWorkError(ctx.queue.submit(request), "invalid", `submit ${label}`);
  }
  assert.equal((await ctx.queue.list()).length, 0);

  const maxTask = await ctx.queue.submit({ task: "x".repeat(MAX_TASK_CHARS) });
  assert.equal(maxTask.task.length, MAX_TASK_CHARS);
  const atEdges = await ctx.queue.submit({
    task: "ok",
    title: "t".repeat(200),
    source: "s".repeat(100),
    agent: "codex",
    model: "m".repeat(200),
    effort: "e".repeat(40),
    timeoutSec: 5400,
  });
  assert.equal(atEdges.title.length, 200);
  assert.equal(atEdges.source.length, 100);
  assert.equal(atEdges.timeoutSec, 5400);
  const minEdge = await ctx.queue.submit({ task: "x", timeoutSec: 1, agent: "codex" });
  assert.equal(minEdge.timeoutSec, 1);
});

test("maxWaiting is refused at the limit and allowed one below", async (t) => {
  const ctx = await makeCtx(t, { maxWaiting: 2 });
  const first = await ctx.queue.submit({ task: "one" });
  await ctx.queue.submit({ task: "two", agent: "codex" });
  await expectWorkError(ctx.queue.submit({ task: "three" }), "full", "third unfinished job");
  await ctx.queue.cancel(first.id);
  const third = await ctx.queue.submit({ task: "three" });
  assert.equal(third.state, "open");
  await ctx.queue.cancel(third.id);
  const fourth = await ctx.queue.submit({ task: "four" });
  assert.equal(fourth.state, "open");
});

test("state changes: every state times every operation", async () => {
  const operations = [
    { name: "take", allowed: ["open"], next: "taken", run: (queue, job) => queue.take({ id: job.id, by: "bob" }) },
    { name: "finish answer", allowed: ["taken"], next: "done", run: (queue, job) => queue.finish(job.id, { by: "alice", answer: "ok" }) },
    { name: "finish error", allowed: ["taken"], next: "failed", run: (queue, job) => queue.finish(job.id, { by: "alice", error: { code: "x", message: "bad" } }) },
    { name: "finish wrong by", allowed: [], run: (queue, job) => queue.finish(job.id, { by: "bob", answer: "ok" }) },
    { name: "release", allowed: ["taken"], next: "open", run: (queue, job) => queue.release(job.id, { by: "alice" }) },
    { name: "release wrong by", allowed: [], run: (queue, job) => queue.release(job.id, { by: "bob" }) },
    { name: "cancel", allowed: ["open", "taken", "queued", "running"], next: "cancelled", run: (queue, job) => queue.cancel(job.id) },
    { name: "remove", allowed: ["done", "failed", "cancelled"], removed: true, run: (queue, job) => queue.remove(job.id) },
    { name: "complete", allowed: ["running"], next: "done", run: (queue, job) => queue.complete(job.id, { answer: "late" }) },
  ];
  for (const state of WORK_STATES) {
    for (const operation of operations) {
      const ctx = await freshQueue();
      try {
        const job = await jobInState(ctx.queue, state);
        if (operation.name === "complete" && state === "cancelled") {
          const result = await ctx.queue.complete(job.id, { answer: "late" });
          assert.equal(result.state, "cancelled", "complete keeps cancelled");
          assert.equal(result.answer, undefined);
          assert.equal((await ctx.queue.get(job.id)).state, "cancelled");
          continue;
        }
        if (operation.allowed.includes(state)) {
          const result = await operation.run(ctx.queue, job);
          if (operation.removed) {
            assert.equal(await ctx.queue.get(job.id), undefined, `${state} + ${operation.name} removes the file`);
          } else {
            assert.equal(result.state, operation.next, `${state} + ${operation.name} returns next state`);
            const stored = await ctx.queue.get(job.id);
            assert.equal(stored.state, operation.next, `${state} + ${operation.name} persists next state`);
            if (operation.name === "take") {
              assert.equal(stored.takenBy, "bob");
              assert.equal(typeof stored.startedAt, "number");
            }
            if (operation.name === "finish answer") assert.equal(stored.error, undefined);
            if (operation.name === "finish error") {
              assert.equal(stored.error.code, "x");
              assert.equal(stored.answer, undefined);
            }
            if (operation.name === "cancel") assert.equal(stored.owner, undefined);
          }
        } else {
          await expectWorkError(operation.run(ctx.queue, job), "conflict", `${state} + ${operation.name}`);
          assert.equal((await ctx.queue.get(job.id)).state, state, `${state} + ${operation.name} leaves state`);
        }
      } finally {
        ctx.cleanup();
      }
    }
    const ctx = await freshQueue();
    try {
      const job = await jobInState(ctx.queue, state);
      const claimed = await ctx.queue.claimQueued();
      if (state === "queued") {
        assert.equal(claimed.id, job.id);
        assert.equal(claimed.state, "running");
        assert.equal(claimed.owner.pid, process.pid);
        assert.equal(typeof claimed.startedAt, "number");
      } else {
        assert.equal(claimed, undefined, `claimQueued ignores ${state}`);
        assert.equal((await ctx.queue.get(job.id)).state, state);
      }
    } finally {
      ctx.cleanup();
    }
  }
  for (const state of FINISHED_STATES) assert.ok(WORK_STATES.includes(state));
});

test("missing ids and bad request options are refused", async (t) => {
  const ctx = await makeCtx(t);
  const missing = "work_0000000000000000";
  assert.equal(await ctx.queue.get(missing), undefined);
  await expectWorkError(ctx.queue.take({ id: missing, by: "a" }), "not_found", "take missing");
  await expectWorkError(ctx.queue.finish(missing, { by: "a", answer: "x" }), "not_found", "finish missing");
  await expectWorkError(ctx.queue.release(missing, { by: "a" }), "not_found", "release missing");
  await expectWorkError(ctx.queue.cancel(missing), "not_found", "cancel missing");
  await expectWorkError(ctx.queue.remove(missing), "not_found", "remove missing");
  await expectWorkError(ctx.queue.complete(missing, { answer: "x" }), "not_found", "complete missing");

  const job = await ctx.queue.submit({ task: "x" });
  await expectWorkError(ctx.queue.take({ by: "" }), "invalid", "empty by");
  await expectWorkError(ctx.queue.take({ by: "a", extra: true }), "invalid", "take extra field");
  await expectWorkError(ctx.queue.take({ by: "a\nb" }), "invalid", "by newline");
  await expectWorkError(ctx.queue.finish(job.id, { by: "a" }), "invalid", "finish without answer or error");
  await expectWorkError(ctx.queue.finish(job.id, { by: "a", answer: "x", error: { message: "y" } }), "invalid", "finish with both");
  await expectWorkError(ctx.queue.finish(job.id, { by: "a", answer: 3 }), "invalid", "finish non-string answer");
  await expectWorkError(ctx.queue.finish(job.id, { by: "a", error: { message: 7 } }), "invalid", "finish bad error message");
  await expectWorkError(ctx.queue.finish(job.id, { by: "a", error: { message: "x", extra: 1 } }), "invalid", "finish error extra field");
  await expectWorkError(ctx.queue.release(job.id, { by: "a", x: 1 }), "invalid", "release extra field");
  await expectWorkError(ctx.queue.complete(job.id, {}), "invalid", "complete without outcome");
  await expectWorkError(ctx.queue.complete(job.id, { answer: "a", error: { message: "b" } }), "invalid", "complete both");
  await expectWorkError(() => ctx.queue.list({ state: "nope" }), "invalid", "bad state");
  await expectWorkError(() => ctx.queue.list({ limit: 0 }), "invalid", "limit 0");
  await expectWorkError(() => ctx.queue.list({ limit: 501 }), "invalid", "limit 501");
  await expectWorkError(() => ctx.queue.list({ limit: 1.5 }), "invalid", "fractional limit");
  await expectWorkError(() => ctx.queue.list({ extra: 1 }), "invalid", "list extra");
});

test("take claims the oldest open job or a named one", async (t) => {
  const ctx = await makeCtx(t);
  assert.equal(await ctx.queue.take({ by: "alice" }), undefined);

  const first = await ctx.queue.submit({ task: "first" });
  ctx.advance();
  const second = await ctx.queue.submit({ task: "second" });
  ctx.advance();
  await ctx.queue.submit({ task: "queued", agent: "codex" });

  const taken = await ctx.queue.take({ by: "alice" });
  assert.equal(taken.id, first.id);
  assert.equal(taken.takenBy, "alice");
  const named = await ctx.queue.take({ id: second.id, by: "bob" });
  assert.equal(named.id, second.id);
  assert.equal(named.takenBy, "bob");
  assert.equal(await ctx.queue.take({ by: "carol" }), undefined);
});

test("two queues on one folder: only one takes the same job, over many parallel rounds", async (t) => {
  const ctx = await makeCtx(t);
  const other = createWorkQueue({ stateDir: ctx.dir, now: ctx.now });
  for (let round = 0; round < 25; round += 1) {
    ctx.advance();
    const job = await ctx.queue.submit({ task: `race ${round}` });
    const results = await Promise.allSettled([
      ctx.queue.take({ id: job.id, by: "one" }),
      other.take({ id: job.id, by: "two" }),
      ctx.queue.take({ id: job.id, by: "three" }),
      other.take({ id: job.id, by: "four" }),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    const losers = results.filter((result) => result.status === "rejected");
    assert.equal(winners.length, 1, `round ${round}: exactly one winner`);
    assert.equal(losers.length, 3, `round ${round}: three conflicts`);
    for (const loser of losers) {
      assert.ok(loser.reason instanceof WorkError);
      assert.equal(loser.reason.code, "conflict");
    }
    const stored = await ctx.queue.get(job.id);
    assert.equal(stored.state, "taken");
    assert.equal(stored.takenBy, winners[0].value.takenBy);
  }
  // Taking without an id races too: exactly one wins and the rest see no open job.
  for (let round = 0; round < 10; round += 1) {
    ctx.advance();
    const job = await ctx.queue.submit({ task: `open race ${round}` });
    const results = await Promise.all([ctx.queue.take({ by: "a" }), other.take({ by: "b" }), ctx.queue.take({ by: "c" })]);
    const winners = results.filter(Boolean);
    assert.equal(winners.length, 1);
    assert.equal(winners[0].id, job.id);
  }
});

test("finish cuts long answers and sanitizes error text", async (t) => {
  const ctx = await makeCtx(t);
  const longJob = await ctx.queue.submit({ task: "long" });
  await ctx.queue.take({ id: longJob.id, by: "alice" });
  const longAnswer = "a".repeat(MAX_ANSWER_CHARS + 1);
  const done = await ctx.queue.finish(longJob.id, { by: "alice", answer: longAnswer });
  assert.equal(done.state, "done");
  assert.ok(done.answer.startsWith("a".repeat(MAX_ANSWER_CHARS)));
  assert.ok(done.answer.includes("cut at 200000 characters"));
  assert.ok(done.answer.length > MAX_ANSWER_CHARS);
  assert.equal(done.answer.length, MAX_ANSWER_CHARS + done.answer.slice(MAX_ANSWER_CHARS).length);

  const exactJob = await ctx.queue.submit({ task: "exact" });
  await ctx.queue.take({ id: exactJob.id, by: "alice" });
  const exact = await ctx.queue.finish(exactJob.id, { by: "alice", answer: "b".repeat(MAX_ANSWER_CHARS) });
  assert.equal(exact.answer.length, MAX_ANSWER_CHARS);
  assert.equal(truncateAnswer("short"), "short");

  const failedJob = await ctx.queue.submit({ task: "fail" });
  await ctx.queue.take({ id: failedJob.id, by: "alice" });
  const failed = await ctx.queue.finish(failedJob.id, {
    by: "alice",
    error: {
      code: "bad_code",
      message: `Something broke\r\n    at foo (file:///x.js:1:2)\n    at bar\nfile:///y.js:9\nNode.js v24\n${"z".repeat(600)}`,
    },
  });
  assert.equal(failed.state, "failed");
  assert.equal(failed.error.code, "bad_code");
  assert.equal(failed.error.message.length <= 500, true);
  assert.equal(/[\r\n\u0000-\u001f]/.test(failed.error.message), false);
  assert.equal(failed.error.message.includes(" at "), false);
  assert.equal(failed.error.message.startsWith("Something broke"), true);
  assert.equal(sanitizeErrorText("\n at x\n"), "The job failed.");
});

test("requeue returns a running job to queued, but a cancelled job stays cancelled", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "busy", agent: "codex" });
  const running = await ctx.queue.claimQueued();
  assert.equal(running.state, "running");
  const requeued = await ctx.queue.requeue(job.id);
  assert.equal(requeued.state, "queued");
  assert.equal(requeued.owner, undefined);
  assert.equal(requeued.startedAt, undefined);

  await ctx.queue.claimQueued();
  const cancelled = await ctx.queue.cancel(job.id);
  assert.equal(cancelled.state, "cancelled");
  const after = await ctx.queue.requeue(job.id);
  assert.equal(after.state, "cancelled");
});

test("recover marks running jobs with a dead or missing owner as interrupted", async (t) => {
  const ctx = await makeCtx(t);
  const alive = await ctx.queue.submit({ task: "alive", agent: "codex" });
  await ctx.queue.claimQueued();
  ctx.advance();
  const dead = await ctx.queue.submit({ task: "dead", agent: "codex" });
  await ctx.queue.claimQueued();
  ctx.advance();
  const noOwner = await ctx.queue.submit({ task: "no owner", agent: "codex" });
  await ctx.queue.claimQueued();
  ctx.advance();
  const queued = await ctx.queue.submit({ task: "queued", agent: "codex" });
  ctx.advance();
  const taken = await ctx.queue.submit({ task: "taken" });
  await ctx.queue.take({ id: taken.id, by: "alice" });

  const deadFile = fileOf(ctx, dead.id);
  const deadJob = JSON.parse(readFileSync(deadFile, "utf8"));
  deadJob.owner = { pid: deadPid() };
  writeJsonFile(deadFile, deadJob);
  const noOwnerFile = fileOf(ctx, noOwner.id);
  const noOwnerJob = JSON.parse(readFileSync(noOwnerFile, "utf8"));
  delete noOwnerJob.owner;
  writeJsonFile(noOwnerFile, noOwnerJob);

  const recovered = await ctx.queue.recover();
  assert.deepEqual(recovered.map((job) => job.id).sort(), [dead.id, noOwner.id].sort());
  for (const id of [dead.id, noOwner.id]) {
    const job = await ctx.queue.get(id);
    assert.equal(job.state, "failed");
    assert.equal(job.error.code, "interrupted");
    assert.equal(job.owner, undefined);
    assert.equal(typeof job.finishedAt, "number");
  }
  assert.equal((await ctx.queue.get(alive.id)).state, "running");
  assert.equal((await ctx.queue.get(queued.id)).state, "queued");
  assert.equal((await ctx.queue.get(taken.id)).state, "taken");
  assert.equal((await ctx.queue.recover()).length, 0);
});

test("prune removes old finished jobs and all but the newest maxFinished", async (t) => {
  const ctx = await makeCtx(t, { maxFinished: 3, pruneAgeMs: 10_000 });
  const old = [];
  for (let index = 0; index < 2; index += 1) {
    const job = await ctx.queue.submit({ task: `old ${index}` });
    await ctx.queue.take({ id: job.id, by: "alice" });
    old.push(await ctx.queue.finish(job.id, { by: "alice", answer: "old" }));
    ctx.advance();
  }
  await ctx.queue.submit({ task: "old unfinished" });
  ctx.advance(20_000);
  const recent = [];
  for (let index = 0; index < 4; index += 1) {
    const job = await ctx.queue.submit({ task: `recent ${index}` });
    await ctx.queue.take({ id: job.id, by: "alice" });
    recent.push(await ctx.queue.finish(job.id, { by: "alice", answer: "new" }));
    ctx.advance();
  }
  const damagedFile = join(ctx.workDir, "work_aaaaaaaaaaaaaaaa.json");
  writeFileSync(damagedFile, "{ broken");

  const removed = await ctx.queue.prune();
  assert.equal(removed, 3);
  for (const job of old) assert.equal(await ctx.queue.get(job.id), undefined);
  assert.equal(await ctx.queue.get(recent[0].id), undefined);
  for (const job of recent.slice(1)) assert.notEqual(await ctx.queue.get(job.id), undefined);
  const unfinished = (await ctx.queue.list({ state: "open" })).length;
  assert.equal(unfinished, 1);
  assert.equal(existsSync(damagedFile), true);
  assert.equal(readFileSync(damagedFile, "utf8"), "{ broken");
  assert.equal(await ctx.queue.prune(), 0);
});

test("waitFor returns finished jobs, times out, wakes after finish and honours abort", async (t) => {
  const ctx = await makeCtx(t, { pollMs: 2 });
  const doneJob = await ctx.queue.submit({ task: "done" });
  await ctx.queue.take({ id: doneJob.id, by: "alice" });
  await ctx.queue.finish(doneJob.id, { by: "alice", answer: "yes" });
  const immediate = await ctx.queue.waitFor(doneJob.id, { timeoutMs: 1000 });
  assert.equal(immediate.state, "done");

  const openJob = await ctx.queue.submit({ task: "open" });
  const start = performance.now();
  const timedOut = await ctx.queue.waitFor(openJob.id, { timeoutMs: 30 });
  const elapsed = performance.now() - start;
  assert.equal(timedOut.state, "open");
  assert.ok(elapsed >= 20, `waitFor should use the timeout, took ${elapsed}ms`);

  const finishing = await ctx.queue.submit({ task: "finishing" });
  await ctx.queue.take({ id: finishing.id, by: "alice" });
  const waiting = ctx.queue.waitFor(finishing.id, { timeoutMs: 2000 });
  const timer = setTimeout(() => { ctx.advance(); void ctx.queue.finish(finishing.id, { by: "alice", answer: "woke" }); }, 10);
  timer.unref?.();
  const woke = await waiting;
  clearTimeout(timer);
  assert.equal(woke.state, "done");
  assert.equal(woke.answer, "woke");

  const abortJob = await ctx.queue.submit({ task: "abort me" });
  const controller = new AbortController();
  const abortStart = performance.now();
  const pending = ctx.queue.waitFor(abortJob.id, { timeoutMs: 10_000, signal: controller.signal });
  const abortTimer = setTimeout(() => controller.abort(), 10);
  abortTimer.unref?.();
  const aborted = await Promise.race([
    pending,
    delayPromise(1000).then(() => { throw new Error("waitFor did not resolve after abort"); }),
  ]);
  clearTimeout(abortTimer);
  const abortElapsed = performance.now() - abortStart;
  assert.equal(aborted.id, abortJob.id);
  assert.equal(aborted.state, "open");
  assert.ok(abortElapsed < 1000, `abort should wake waitFor, took ${abortElapsed}ms`);

  const preAborted = new AbortController();
  preAborted.abort();
  const already = await ctx.queue.waitFor(openJob.id, { timeoutMs: 10_000, signal: preAborted.signal });
  assert.equal(already.state, "open");

  assert.equal(await ctx.queue.waitFor("work_0000000000000000", { timeoutMs: 10 }), undefined);
  await expectWorkError(ctx.queue.waitFor("../../x", { timeoutMs: 1 }), "invalid", "waitFor bad id");
  await expectWorkError(ctx.queue.waitFor(openJob.id, { timeoutMs: -1 }), "invalid", "waitFor negative timeout");
});

test("damaged and foreign files are skipped, never deleted and never crash", async (t) => {
  const ctx = await makeCtx(t);
  const good = await ctx.queue.submit({ task: "good job" });
  const cut = await ctx.queue.submit({ task: "will be cut in half" });
  const raw = readFileSync(fileOf(ctx, cut.id), "utf8");
  const cutFile = fileOf(ctx, cut.id);
  writeFileSync(cutFile, raw.slice(0, Math.floor(raw.length / 2)));
  const foreign = join(ctx.workDir, "readme.txt");
  writeFileSync(foreign, "not a job");
  const badShape = join(ctx.workDir, "work_bbbbbbbbbbbbbbbb.json");
  const badShapeText = JSON.stringify({ v: 1, id: "work_cccccccccccccccc", state: "open", title: "x", task: "x", source: "x", createdAt: 1 });
  writeFileSync(badShape, badShapeText);
  const badState = join(ctx.workDir, "work_dddddddddddddddd.json");
  const badStateText = JSON.stringify({ v: 1, id: "work_dddddddddddddddd", state: "weird", title: "x", task: "x", source: "x", createdAt: 1 });
  writeFileSync(badState, badStateText);
  const dotFile = join(ctx.workDir, ".work_eeeeeeeeeeeeeeee.json.tmp");
  writeFileSync(dotFile, "{");

  assert.equal(await ctx.queue.get(cut.id), undefined);
  const ids = (await ctx.queue.list()).map((job) => job.id);
  assert.deepEqual(ids, [good.id]);
  const taken = await ctx.queue.take({ by: "alice" });
  assert.equal(taken.id, good.id);
  assert.equal(taken.state, "taken");

  await ctx.queue.recover();
  await ctx.queue.prune();
  await ctx.queue.submit({ task: "another" });
  assert.equal(readFileSync(cutFile, "utf8"), raw.slice(0, Math.floor(raw.length / 2)));
  assert.equal(readFileSync(foreign, "utf8"), "not a job");
  assert.equal(readFileSync(badShape, "utf8"), badShapeText);
  assert.equal(readFileSync(badState, "utf8"), badStateText);
  assert.equal(existsSync(dotFile), true);
});

test("ids from outside are checked before touching any path", async (t) => {
  const ctx = await makeCtx(t);
  await ctx.queue.submit({ task: "real" });
  const badIds = ["../../x", "../x", "work_../../x", "", "work_123", "work_0123456789ABCDEF", "work_0123456789abcde", "work_0123456789abcdef0", "/etc/passwd", "C:\\x", null, 7, {}];
  for (const id of badIds) {
    assert.equal(isWorkId(id), false);
    await expectWorkError(() => ctx.queue.get(id), "invalid", `get ${String(id)}`);
    await expectWorkError(ctx.queue.take({ id, by: "a" }), "invalid", `take ${String(id)}`);
    await expectWorkError(ctx.queue.finish(id, { by: "a", answer: "x" }), "invalid", `finish ${String(id)}`);
    await expectWorkError(ctx.queue.release(id, { by: "a" }), "invalid", `release ${String(id)}`);
    await expectWorkError(ctx.queue.cancel(id), "invalid", `cancel ${String(id)}`);
    await expectWorkError(ctx.queue.remove(id), "invalid", `remove ${String(id)}`);
    await expectWorkError(ctx.queue.complete(id, { answer: "x" }), "invalid", `complete ${String(id)}`);
  }
  assert.equal(existsSync(join(ctx.dir, "local", "x.json")), false);
  assert.equal(existsSync(join(ctx.dir, "x.json")), false);
  assert.equal((await ctx.queue.list()).length, 1);
});

test("long answer truncation keeps a visible note and exact boundary", () => {
  assert.equal(truncateAnswer("x".repeat(MAX_ANSWER_CHARS)).length, MAX_ANSWER_CHARS);
  const cut = truncateAnswer("x".repeat(MAX_ANSWER_CHARS + 10));
  assert.equal(cut.startsWith("x".repeat(MAX_ANSWER_CHARS)), true);
  assert.equal(cut.includes("[agent-hub: answer cut at 200000 characters]"), true);
});

test("model-based random operations match a tiny in-memory model", async () => {
  const rounds = await forRounds(10, async (random) => {
    const dir = mkdtempSync(join(tmpdir(), "agent-hub-wq-model-"));
    let tick = 1_700_000_000_000;
    try {
      const queue = createWorkQueue({ stateDir: dir, now: () => { tick += 1; return tick; } });
      const model = new Map();
      const order = [];
      const finished = new Set(FINISHED_STATES);
      const pickId = () => (order.length && random.chance(0.85) ? random.pick(order) : "work_ffffffffffffffff");
      const oldestOpen = () => order.map((id) => model.get(id)).find((job) => job && job.state === "open");
      const oldestQueuedId = () => order.find((id) => model.get(id)?.state === "queued");
      const sync = async (id) => {
        const expected = model.get(id);
        const actual = await queue.get(id);
        if (!expected) {
          assert.equal(actual, undefined, `removed job ${id}`);
          return;
        }
        assert.ok(actual, `job ${id} exists`);
        assert.equal(actual.state, expected.state, `state of ${id}`);
        assert.equal(actual.takenBy, expected.takenBy, `takenBy of ${id}`);
        if (expected.state === "done") {
          assert.equal(actual.answer, expected.answer ?? "answer");
          assert.equal(actual.error, undefined);
        } else if (expected.state === "failed") {
          assert.equal(actual.error?.code, expected.errorCode);
          assert.equal(actual.answer, undefined);
        } else {
          assert.equal(actual.answer, undefined);
          assert.equal(actual.error, undefined);
        }
      };
      const outcomeCall = (id, by, kind) => (kind === "answer"
        ? queue.finish(id, { by, answer: "answer" })
        : queue.finish(id, { by, error: { code: "model_failed", message: "failed" } }));

      for (let step = 0; step < 24; step += 1) {
        const op = random.pick(["submit", "submit", "take", "finish", "release", "cancel", "remove", "claim", "complete", "get", "list"]);
        if (op === "submit") {
          const agent = random.chance(0.5) ? random.pick(["codex", "claude"]) : undefined;
          const request = { task: `model task ${step}`, source: random.pick(["cli", "other", "unknown"]) };
          if (agent) request.agent = agent;
          const job = await queue.submit(request);
          assert.match(job.id, /^work_[0-9a-f]{16}$/);
          assert.equal(job.state, agent ? "queued" : "open");
          model.set(job.id, { state: agent ? "queued" : "open", takenBy: undefined });
          order.push(job.id);
        } else if (op === "take") {
          const id = random.chance(0.6) ? pickId() : undefined;
          const by = random.pick(["alice", "bob"]);
          const target = id === undefined ? oldestOpen() : model.get(id);
          const targetId = id === undefined ? order.find((candidate) => model.get(candidate) === target) : id;
          if (!target) {
            if (id === undefined) assert.equal(await queue.take({ by }), undefined, "take from empty queue");
            else await expectWorkError(queue.take({ id, by }), "not_found", "take missing in model");
          } else if (target.state !== "open") {
            await expectWorkError(queue.take({ id: targetId, by }), "conflict", "take non-open in model");
          } else {
            const result = await queue.take({ id: targetId, by });
            target.state = "taken";
            target.takenBy = by;
            assert.equal(result.state, "taken");
            assert.equal(result.takenBy, by);
            await sync(targetId);
          }
        } else if (op === "finish") {
          const id = pickId();
          const by = random.pick(["alice", "bob"]);
          const kind = random.pick(["answer", "error"]);
          const target = model.get(id);
          if (!target) await expectWorkError(outcomeCall(id, by, kind), "not_found", "finish missing in model");
          else if (target.state !== "taken" || target.takenBy !== by) {
            await expectWorkError(outcomeCall(id, by, kind), "conflict", "finish refused in model");
          } else if (kind === "answer") {
            target.state = "done";
            target.answer = "answer";
            await outcomeCall(id, by, kind);
            await sync(id);
          } else {
            target.state = "failed";
            target.errorCode = "model_failed";
            await outcomeCall(id, by, kind);
            await sync(id);
          }
        } else if (op === "release") {
          const id = pickId();
          const by = random.pick(["alice", "bob"]);
          const target = model.get(id);
          if (!target) await expectWorkError(queue.release(id, { by }), "not_found", "release missing in model");
          else if (target.state !== "taken" || target.takenBy !== by) {
            await expectWorkError(queue.release(id, { by }), "conflict", "release refused in model");
          } else {
            target.state = "open";
            target.takenBy = undefined;
            await queue.release(id, { by });
            await sync(id);
          }
        } else if (op === "cancel") {
          const id = pickId();
          const target = model.get(id);
          if (!target) await expectWorkError(queue.cancel(id), "not_found", "cancel missing in model");
          else if (finished.has(target.state)) await expectWorkError(queue.cancel(id), "conflict", "cancel finished in model");
          else {
            target.state = "cancelled";
            target.takenBy = undefined;
            await queue.cancel(id);
            await sync(id);
          }
        } else if (op === "remove") {
          const id = pickId();
          const target = model.get(id);
          if (!target) await expectWorkError(queue.remove(id), "not_found", "remove missing in model");
          else if (!finished.has(target.state)) await expectWorkError(queue.remove(id), "conflict", "remove unfinished in model");
          else {
            model.delete(id);
            await queue.remove(id);
            await sync(id);
          }
        } else if (op === "claim") {
          const expectedId = oldestQueuedId();
          const claimed = await queue.claimQueued();
          if (!expectedId) assert.equal(claimed, undefined, "claim when nothing is queued");
          else {
            assert.equal(claimed.id, expectedId);
            assert.equal(claimed.owner?.pid, process.pid);
            model.get(expectedId).state = "running";
            await sync(expectedId);
          }
        } else if (op === "complete") {
          const id = pickId();
          const kind = random.pick(["answer", "error"]);
          const target = model.get(id);
          if (!target) await expectWorkError(queue.complete(id, { answer: "answer" }), "not_found", "complete missing in model");
          else if (target.state === "cancelled") {
            const result = await queue.complete(id, { answer: "answer" });
            assert.equal(result.state, "cancelled");
          } else if (target.state !== "running") {
            await expectWorkError(queue.complete(id, { answer: "answer" }), "conflict", "complete non-running in model");
          } else if (kind === "answer") {
            target.state = "done";
            target.answer = "answer";
            await queue.complete(id, { answer: "answer" });
            await sync(id);
          } else {
            target.state = "failed";
            target.errorCode = "model_failed";
            await queue.complete(id, { error: { code: "model_failed", message: "failed" } });
            await sync(id);
          }
        } else if (op === "get") {
          const id = pickId();
          await sync(id);
        } else if (op === "list") {
          const state = random.chance(0.5) ? random.pick(WORK_STATES) : undefined;
          const listed = await queue.list({ state, limit: 500 });
          const expected = [...order].reverse().filter((id) => {
            const job = model.get(id);
            return job && (state === undefined || job.state === state);
          });
          assert.deepEqual(listed.map((job) => job.id), expected, "list order and filter");
          for (const summary of listed) {
            assert.equal(Object.hasOwn(summary, "task"), false);
            assert.equal(Object.hasOwn(summary, "answer"), false);
          }
        }
      }
      for (const id of order) await sync(id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  assert.ok(rounds >= 10);
});

test("a job of an earlier process is interrupted even when its process number is in use again", async (t) => {
  const ctx = await makeCtx(t);
  const jobs = [];
  for (const task of ["own", "same number", "no process id", "other program"]) {
    jobs.push(await ctx.queue.submit({ task, agent: "codex" }));
    await ctx.queue.claimQueued();
    ctx.advance();
  }
  const [own, sameNumber, noProcess, otherProgram] = jobs;
  const change = (job, patch) => writeJsonFile(fileOf(ctx, job.id), { ...JSON.parse(readFileSync(fileOf(ctx, job.id), "utf8")), ...patch });
  change(sameNumber, { owner: { pid: process.pid, process: "an earlier start" } });
  change(noProcess, { owner: { pid: process.pid } });
  // Alive, but no call runs for that long.
  change(otherProgram, { owner: { pid: process.ppid, process: "x" }, startedAt: 1 });
  const recovered = await ctx.queue.recover();
  assert.deepEqual(recovered.map((job) => job.id).sort(), [sameNumber.id, noProcess.id, otherProgram.id].sort());
  assert.equal(ctx.queue.get(own.id).state, "running");
});
