import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delayPromise } from "node:timers/promises";
import { createWorkQueue, WorkError } from "./store.js";
import { createWorkRoutes } from "./routes.js";

async function makeCtx(t, { queueLimits = {}, limits = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-wq-routes-"));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const queue = createWorkQueue({ stateDir: dir, now, limits: { pollMs: 2, ...queueLimits } });
  let pokes = 0;
  const runner = { poke() { pokes += 1; } };
  const routes = createWorkRoutes({ queue, runner, limits });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, queue, routes, now, advance(ms = 1) { clock += ms; }, pokes: () => pokes };
}

async function call(routes, {
  method = "GET",
  pathname = "/v1/work",
  query = "",
  body,
  readJson,
  signal,
} = {}) {
  const searchParams = new URLSearchParams(query);
  const reader = readJson ?? (async () => body);
  return routes.handle({ method, pathname, searchParams, readJson: reader, signal });
}

function assertErrorBody(result, status, code, type) {
  assert.equal(result.status, status);
  assert.ok(result.body && typeof result.body === "object");
  assert.deepEqual(Object.keys(result.body), ["error"]);
  const error = result.body.error;
  assert.deepEqual(Object.keys(error).sort(), ["code", "message", "type"]);
  assert.equal(error.code, code);
  assert.equal(typeof error.message, "string");
  assert.ok(error.message.length > 0);
  if (type) assert.equal(error.type, type);
}

function assertNoOwner(value, path = "body") {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    assert.notEqual(key, "owner", `${path} must not expose owner`);
    assertNoOwner(item, `${path}.${key}`);
  }
}

test("POST /v1/work creates jobs and pokes the runner only for queued ones", async (t) => {
  const ctx = await makeCtx(t);
  const open = await call(ctx.routes, { method: "POST", body: { task: "hello\nworld", source: "cli" } });
  assert.equal(open.status, 201);
  assert.match(open.body.id, /^work_[0-9a-f]{16}$/);
  assert.equal(open.body.state, "open");
  assert.equal(open.body.title, "hello");
  assert.equal(open.body.source, "cli");
  assert.equal(open.body.task, "hello\nworld");
  assert.equal(ctx.pokes(), 0);

  ctx.advance();
  const queued = await call(ctx.routes, { method: "POST", body: { task: "run", agent: "codex" } });
  assert.equal(queued.status, 201);
  assert.equal(queued.body.state, "queued");
  assert.equal(ctx.pokes(), 1);
  assertNoOwner(open.body);
  assertNoOwner(queued.body);

  assertErrorBody(await call(ctx.routes, { method: "POST", body: { task: "x", unknown: 1 } }), 400, "invalid", "invalid_request_error");
  assertErrorBody(await call(ctx.routes, { method: "POST", body: { task: "" } }), 400, "invalid", "invalid_request_error");
  assertErrorBody(await call(ctx.routes, { method: "POST", body: { task: "x".repeat(100001) } }), 400, "invalid", "invalid_request_error");
  assertErrorBody(await call(ctx.routes, { method: "POST", body: "not an object" }), 400, "invalid", "invalid_request_error");
  const broken = await call(ctx.routes, {
    method: "POST",
    readJson: async () => { throw new SyntaxError("Unexpected token } in JSON"); },
  });
  assertErrorBody(broken, 400, "invalid", "invalid_request_error");
  assert.match(broken.body.error.message, /JSON/);
});

test("GET /v1/work returns summaries and validates state and limit", async (t) => {
  const ctx = await makeCtx(t, { limits: { listLimit: 2, maxListLimit: 3 } });
  const first = await ctx.queue.submit({ task: "first task" });
  ctx.advance();
  const second = await ctx.queue.submit({ task: "second\nlines" });
  ctx.advance();
  const third = await ctx.queue.submit({ task: "third", agent: "codex" });

  const all = await call(ctx.routes);
  assert.equal(all.status, 200);
  assert.equal(all.body.jobs.length, 2, "default limit from limits");
  assert.equal(all.body.jobs[0].id, third.id);
  assert.equal(all.body.jobs[1].id, second.id);
  for (const summary of all.body.jobs) {
    assert.equal(Object.hasOwn(summary, "task"), false);
    assert.equal(Object.hasOwn(summary, "answer"), false);
    assert.equal(Object.hasOwn(summary, "owner"), false);
    assert.equal(typeof summary.taskChars, "number");
    assert.equal(typeof summary.answerChars, "number");
  }
  const openOnly = await call(ctx.routes, { query: "state=open&limit=3" });
  assert.deepEqual(openOnly.body.jobs.map((job) => job.id), [second.id, first.id]);
  assertErrorBody(await call(ctx.routes, { query: "state=bogus" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { query: "limit=0" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { query: "limit=4" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { query: "limit=abc" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { query: "limit=-1" }), 400, "invalid");
});

test("GET /v1/work/ID returns the full job and checks the id before any path access", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "full task" });
  const result = await call(ctx.routes, { pathname: `/v1/work/${job.id}` });
  assert.equal(result.status, 200);
  assert.equal(result.body.id, job.id);
  assert.equal(result.body.task, "full task");
  assertNoOwner(result.body);

  const missing = "work_0000000000000000";
  assertErrorBody(await call(ctx.routes, { pathname: `/v1/work/${missing}` }), 404, "not_found");
  assertErrorBody(await call(ctx.routes, { pathname: "/v1/work/not-an-id" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { pathname: `/v1/work/${encodeURIComponent("../../x")}` }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { pathname: "/v1/work/work_..%2F..%2Fx" }), 400, "invalid");
  const traversal = await call(ctx.routes, { pathname: "/v1/work/../../x" });
  assert.equal(traversal, undefined, "a normalized traversal path is not a work route");
  assert.equal(existsSync(join(ctx.dir, "local", "x.json")), false);
  assert.equal(existsSync(join(ctx.dir, "x.json")), false);
});

test("GET ?wait= waits for finish or times out, and validates 0 to 55 seconds", async (t) => {
  const ctx = await makeCtx(t);
  const open = await ctx.queue.submit({ task: "open wait" });
  const zero = await call(ctx.routes, { pathname: `/v1/work/${open.id}`, query: "wait=0" });
  assert.equal(zero.status, 200);
  assert.equal(zero.body.state, "open");

  const start = performance.now();
  const timedOut = await call(ctx.routes, { pathname: `/v1/work/${open.id}`, query: "wait=0.05" });
  const elapsed = performance.now() - start;
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.body.state, "open");
  assert.ok(elapsed >= 30, `wait=0.05 should wait, took ${elapsed}ms`);

  const finishing = await ctx.queue.submit({ task: "finish during wait" });
  await ctx.queue.take({ id: finishing.id, by: "alice" });
  const pending = call(ctx.routes, { pathname: `/v1/work/${finishing.id}`, query: "wait=1" });
  const timer = setTimeout(() => { void ctx.queue.finish(finishing.id, { by: "alice", answer: "waited answer" }); }, 15);
  timer.unref?.();
  const finished = await pending;
  clearTimeout(timer);
  assert.equal(finished.status, 200);
  assert.equal(finished.body.state, "done");
  assert.equal(finished.body.answer, "waited answer");
  assertNoOwner(finished.body);

  const alreadyDoneWithMaxWait = await call(ctx.routes, { pathname: `/v1/work/${finishing.id}`, query: "wait=55" });
  assert.equal(alreadyDoneWithMaxWait.status, 200);
  assert.equal(alreadyDoneWithMaxWait.body.state, "done");

  const controller = new AbortController();
  const abortStart = performance.now();
  const waiting = call(ctx.routes, { pathname: `/v1/work/${open.id}`, query: "wait=5", signal: controller.signal });
  const abortTimer = setTimeout(() => controller.abort(), 10);
  abortTimer.unref?.();
  const abortedResult = await Promise.race([
    waiting,
    delayPromise(2000).then(() => { throw new Error("wait request did not settle on abort"); }),
  ]);
  clearTimeout(abortTimer);
  const abortElapsed = performance.now() - abortStart;
  assert.equal(abortedResult.status, 200);
  assert.equal(abortedResult.body.state, "open");
  assert.ok(abortElapsed < 1000, `abort should settle the request, took ${abortElapsed}ms`);

  assertErrorBody(await call(ctx.routes, { pathname: `/v1/work/${open.id}`, query: "wait=56" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { pathname: `/v1/work/${open.id}`, query: "wait=-1" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { pathname: `/v1/work/${open.id}`, query: "wait=abc" }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { pathname: `/v1/work/${missingId()}`, query: "wait=1" }), 404, "not_found");
});

function missingId() {
  return "work_0000000000000000";
}

test("DELETE /v1/work/ID cancels unfinished jobs and refuses finished ones", async (t) => {
  const ctx = await makeCtx(t);
  const open = await ctx.queue.submit({ task: "cancel me" });
  const cancelled = await call(ctx.routes, { method: "DELETE", pathname: `/v1/work/${open.id}` });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.state, "cancelled");
  assert.equal(typeof cancelled.body.finishedAt, "number");
  assert.ok(ctx.pokes() >= 1, "cancel pokes the runner");
  assertErrorBody(await call(ctx.routes, { method: "DELETE", pathname: `/v1/work/${open.id}` }), 409, "conflict");
  assertErrorBody(await call(ctx.routes, { method: "DELETE", pathname: `/v1/work/${missingId()}` }), 404, "not_found");
  assertErrorBody(await call(ctx.routes, { method: "DELETE", pathname: "/v1/work/bad" }), 400, "invalid");
});

test("POST /v1/work/take returns 200 with a job or 204 when nothing is open", async (t) => {
  const ctx = await makeCtx(t);
  const empty = await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: { by: "mcp-chat" } });
  assert.equal(empty.status, 204);
  assert.equal(empty.body, undefined);

  const job = await ctx.queue.submit({ task: "take me" });
  const taken = await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: { by: "mcp-chat" } });
  assert.equal(taken.status, 200);
  assert.equal(taken.body.id, job.id);
  assert.equal(taken.body.state, "taken");
  assert.equal(taken.body.takenBy, "mcp-chat");
  assertNoOwner(taken.body);
  assert.equal((await ctx.queue.get(job.id)).state, "taken");

  const noneLeft = await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: { by: "mcp-chat" } });
  assert.equal(noneLeft.status, 204);
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: { by: "mcp-chat", id: job.id } }), 409, "conflict");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: { by: "mcp-chat", id: missingId() } }), 404, "not_found");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: {} }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: { by: "x", extra: 1 } }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: "/v1/work/take", body: "nope" }), 400, "invalid");
});

test("POST finish and release only accept the caller that took the job", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "finish me" });
  await ctx.queue.take({ id: job.id, by: "alice" });

  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${job.id}/finish`, body: { by: "bob", answer: "x" } }), 409, "conflict");
  const done = await call(ctx.routes, { method: "POST", pathname: `/v1/work/${job.id}/finish`, body: { by: "alice", answer: "final" } });
  assert.equal(done.status, 200);
  assert.equal(done.body.state, "done");
  assert.equal(done.body.answer, "final");
  assertNoOwner(done.body);
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${job.id}/finish`, body: { by: "alice", answer: "again" } }), 409, "conflict");

  const failing = await ctx.queue.submit({ task: "fail me" });
  await ctx.queue.take({ id: failing.id, by: "alice" });
  const failed = await call(ctx.routes, {
    method: "POST",
    pathname: `/v1/work/${failing.id}/finish`,
    body: { by: "alice", error: { code: "bad", message: "broken\n    at x (file:///x.js:1:2)" } },
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.state, "failed");
  assert.equal(failed.body.error.code, "bad");
  assert.equal(failed.body.error.message, "broken");

  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${missingId()}/finish`, body: { by: "alice", answer: "x" } }), 404, "not_found");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: "/v1/work/bad/finish", body: { by: "alice", answer: "x" } }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${job.id}/finish`, body: { by: "alice" } }), 400, "invalid");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${job.id}/finish`, body: { by: "alice", answer: "x", error: { message: "y" } } }), 400, "invalid");

  const releasing = await ctx.queue.submit({ task: "release me" });
  await ctx.queue.take({ id: releasing.id, by: "alice" });
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${releasing.id}/release`, body: { by: "bob" } }), 409, "conflict");
  const released = await call(ctx.routes, { method: "POST", pathname: `/v1/work/${releasing.id}/release`, body: { by: "alice" } });
  assert.equal(released.status, 200);
  assert.equal(released.body.state, "open");
  assert.equal(released.body.takenBy, undefined);
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${releasing.id}/release`, body: { by: "alice" } }), 409, "conflict");
  assertErrorBody(await call(ctx.routes, { method: "POST", pathname: `/v1/work/${releasing.id}/release`, body: { by: "alice", x: 1 } }), 400, "invalid");
});

test("other paths are not ours and wrong methods answer 405", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "methods" });
  for (const pathname of ["/v1/chat/completions", "/", "/v1/workfoo", "/v1/work/a/b/c", "/v1/models"]) {
    assert.equal(await call(ctx.routes, { pathname }), undefined, `${pathname} is not a work route`);
  }
  const wrongMethods = [
    { method: "PUT", pathname: "/v1/work" },
    { method: "DELETE", pathname: "/v1/work" },
    { method: "GET", pathname: "/v1/work/take" },
    { method: "PUT", pathname: `/v1/work/${job.id}` },
    { method: "POST", pathname: `/v1/work/${job.id}` },
    { method: "GET", pathname: `/v1/work/${job.id}/finish` },
    { method: "DELETE", pathname: `/v1/work/${job.id}/release` },
  ];
  for (const request of wrongMethods) {
    const result = await call(ctx.routes, request);
    assertErrorBody(result, 405, "method_not_allowed", "invalid_request_error");
  }
});

test("WorkError codes map to 400, 404, 409 and 429 with the agreed error body", async (t) => {
  const ctx = await makeCtx(t, { queueLimits: { maxWaiting: 1 } });
  const first = await ctx.queue.submit({ task: "fills the queue" });
  const full = await call(ctx.routes, { method: "POST", body: { task: "one too many" } });
  assertErrorBody(full, 429, "full", "rate_limit_error");

  const invalid = await call(ctx.routes, { method: "POST", body: { task: "" } });
  assertErrorBody(invalid, 400, "invalid", "invalid_request_error");
  const missing = await call(ctx.routes, { pathname: `/v1/work/${missingId()}` });
  assertErrorBody(missing, 404, "not_found", "invalid_request_error");

  await ctx.queue.cancel(first.id);
  const fullAgain = await call(ctx.routes, { method: "POST", body: { task: "now fits" } });
  assert.equal(fullAgain.status, 201);
  const openJob = fullAgain.body;
  await ctx.queue.take({ id: openJob.id, by: "alice" });
  await ctx.queue.finish(openJob.id, { by: "alice", answer: "x" });
  assertErrorBody(await call(ctx.routes, { method: "DELETE", pathname: `/v1/work/${openJob.id}` }), 409, "conflict");
});

test("owner.pid never leaves the process in any response", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "running job", agent: "codex" });
  const running = await ctx.queue.claimQueued();
  assert.equal(running.state, "running");
  assert.equal(running.owner.pid, process.pid);

  const fetched = await call(ctx.routes, { pathname: `/v1/work/${job.id}` });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.state, "running");
  assertNoOwner(fetched.body);
  assert.equal(JSON.stringify(fetched.body).includes('"owner"'), false);

  const listed = await call(ctx.routes);
  assert.equal(listed.status, 200);
  assertNoOwner(listed.body);
  assert.equal(JSON.stringify(listed.body).includes('"owner"'), false);

  const cancelled = await call(ctx.routes, { method: "DELETE", pathname: `/v1/work/${job.id}` });
  assert.equal(cancelled.status, 200);
  assertNoOwner(cancelled.body);
  assert.equal(JSON.stringify(cancelled.body).includes('"owner"'), false);
});
