import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createWorkQueue } from "./store.js";
import { workCommand } from "./cli.js";

function capture() {
  const chunks = [];
  return {
    write(text) { chunks.push(String(text)); },
    get text() { return chunks.join(""); },
  };
}

async function makeCtx(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-wq-cli-"));
  let clock = 1_700_000_000_000;
  const now = () => { clock += 1; return clock; };
  const queue = createWorkQueue({ stateDir: dir, now });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, queue, now };
}

async function run(ctx, args, { stdin = "" } = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await workCommand(args, {
    config: { agents: {} },
    stateDir: ctx.dir,
    stdout,
    stderr,
    stdin,
    now: ctx.now,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function idFrom(text) {
  const match = text.match(/work_[0-9a-f]{16}/);
  assert.ok(match, `no work id in ${text}`);
  return match[0];
}

function hasUsage(stderr, command) {
  return stderr.split(/\r?\n/).some((line) => line.startsWith(`Usage: agent-hub work ${command}`));
}

test("usage errors return 2 and every usage line starts with agent-hub work", async (t) => {
  const ctx = await makeCtx(t);
  const noArgs = await run(ctx, []);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stderr, /Usage: agent-hub work <command>/);
  const help = await run(ctx, ["help"]);
  assert.equal(help.code, 2);
  assert.ok(help.stderr.includes("Usage: agent-hub work list"));
  for (const line of help.stderr.split(/\r?\n/).filter((item) => item.includes("Usage:"))) {
    assert.equal(line.startsWith("Usage: agent-hub work "), true, `bad usage line: ${line}`);
  }
  const unknown = await run(ctx, ["nope"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command/);
  assert.ok(hasUsage(unknown.stderr, "<command>"));

  const cases = [
    [["list", "--bogus"], "list"],
    [["show"], "show"],
    [["show", "a", "b"], "show"],
    [["add"], "add"],
    [["add", "task", "--bogus"], "add"],
    [["add", "task", "--title"], "add"],
    [["take", "a", "b"], "take"],
    [["finish", "work_0123456789abcdef"], "finish"],
    [["finish", "work_0123456789abcdef", "--answer"], "finish"],
    [["release"], "release"],
    [["cancel"], "cancel"],
    [["clear", "extra"], "clear"],
  ];
  for (const [args, command] of cases) {
    const result = await run(ctx, args);
    assert.equal(result.code, 2, `${args.join(" ")} should be wrong usage`);
    assert.ok(hasUsage(result.stderr, command), `${args.join(" ")} should print its usage`);
  }
});

test("add creates open jobs, reads stdin and names agent-hub serve for queued jobs", async (t) => {
  const ctx = await makeCtx(t);
  const first = await run(ctx, ["add", "first line\nsecond line"]);
  assert.equal(first.code, 0);
  const firstId = idFrom(first.stdout);
  const firstJob = await ctx.queue.get(firstId);
  assert.equal(firstJob.state, "open");
  assert.equal(firstJob.title, "first line");
  assert.equal(firstJob.task, "first line\nsecond line");
  assert.equal(firstJob.source, "unknown");

  const fromString = await run(ctx, ["add", "-"], { stdin: "task from a string" });
  assert.equal(fromString.code, 0);
  assert.equal((await ctx.queue.get(idFrom(fromString.stdout))).task, "task from a string");

  const fromStream = await run(ctx, ["add", "-"], { stdin: Readable.from(["stream ", "task"]) });
  assert.equal(fromStream.code, 0);
  assert.equal((await ctx.queue.get(idFrom(fromStream.stdout))).task, "stream task");

  const queued = await run(ctx, [
    "add", "agent task", "--agent", "codex", "--model", "m1", "--effort", "high", "--title", "Named", "--source", "cli",
  ]);
  assert.equal(queued.code, 0);
  assert.match(queued.stdout, /agent-hub serve/);
  const queuedJob = await ctx.queue.get(idFrom(queued.stdout));
  assert.equal(queuedJob.state, "queued");
  assert.equal(queuedJob.agent, "codex");
  assert.equal(queuedJob.model, "m1");
  assert.equal(queuedJob.effort, "high");
  assert.equal(queuedJob.title, "Named");
  assert.equal(queuedJob.source, "cli");

  const missingAgent = await run(ctx, ["add", "task", "--model", "m1"]);
  assert.equal(missingAgent.code, 2);
  assert.match(missingAgent.stderr, /agent/);
  const tooLong = await run(ctx, ["add", "x".repeat(100001)]);
  assert.equal(tooLong.code, 2);
});

test("list shows newest first, filters by state and supports --json", async (t) => {
  const ctx = await makeCtx(t);
  const first = idFrom((await run(ctx, ["add", "first task"])).stdout);
  const second = idFrom((await run(ctx, ["add", "second task"])).stdout);
  const queued = idFrom((await run(ctx, ["add", "queued task", "--agent", "codex"])).stdout);

  const listed = await run(ctx, ["list"]);
  assert.equal(listed.code, 0);
  assert.ok(listed.stdout.includes(first));
  assert.ok(listed.stdout.includes(second));
  assert.ok(listed.stdout.includes(queued));
  assert.ok(listed.stdout.indexOf(queued) < listed.stdout.indexOf(second));
  assert.ok(listed.stdout.indexOf(second) < listed.stdout.indexOf(first));

  const openOnly = await run(ctx, ["list", "--state", "open"]);
  assert.equal(openOnly.code, 0);
  assert.ok(openOnly.stdout.includes(first));
  assert.equal(openOnly.stdout.includes(queued), false);
  const queuedOnly = await run(ctx, ["list", "--state", "queued"]);
  assert.ok(queuedOnly.stdout.includes(queued));
  assert.equal(queuedOnly.stdout.includes(first), false);

  const asJson = await run(ctx, ["list", "--json"]);
  assert.equal(asJson.code, 0);
  const jobs = JSON.parse(asJson.stdout);
  assert.deepEqual(jobs.map((job) => job.id), [queued, second, first]);
  for (const job of jobs) {
    assert.equal(Object.hasOwn(job, "task"), false);
    assert.equal(Object.hasOwn(job, "answer"), false);
    assert.equal(typeof job.taskChars, "number");
  }

  const bad = await run(ctx, ["list", "--state", "nope"]);
  assert.equal(bad.code, 2);
  assert.ok(hasUsage(bad.stderr, "list"));
  const badJsonValue = await run(ctx, ["list", "--json=1"]);
  assert.equal(badJsonValue.code, 2);
});

test("show prints a job, supports --json, strips owner and refuses bad ids", async (t) => {
  const ctx = await makeCtx(t);
  const added = await run(ctx, ["add", "visible task", "--agent", "codex"]);
  const id = idFrom(added.stdout);
  const shown = await run(ctx, ["show", id]);
  assert.equal(shown.code, 0);
  assert.ok(shown.stdout.includes(id));
  assert.ok(shown.stdout.includes("visible task"));
  assert.ok(shown.stdout.includes("agent: codex"));

  await ctx.queue.claimQueued();
  const asJson = await run(ctx, ["show", id, "--json"]);
  assert.equal(asJson.code, 0);
  const job = JSON.parse(asJson.stdout);
  assert.equal(job.id, id);
  assert.equal(job.state, "running");
  assert.equal(job.owner, undefined);
  assert.equal(Object.hasOwn(job, "owner"), false);

  const missing = await run(ctx, ["show", "work_0000000000000000"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /not found/i);

  const traversal = await run(ctx, ["show", "../../x"]);
  assert.equal(traversal.code, 2);
  assert.equal(existsSync(join(ctx.dir, "local", "x.json")), false);
  assert.equal(existsSync(join(ctx.dir, "x.json")), false);
});

test("take prints the work prompt and records who took the job", async (t) => {
  const ctx = await makeCtx(t);
  const first = idFrom((await run(ctx, ["add", "oldest open"])).stdout);
  const second = idFrom((await run(ctx, ["add", "newer open"])).stdout);

  const taken = await run(ctx, ["take"]);
  assert.equal(taken.code, 0);
  assert.ok(taken.stdout.includes("This request came from another program"));
  assert.ok(taken.stdout.includes(first));
  assert.ok(taken.stdout.includes("oldest open"));
  const firstJob = await ctx.queue.get(first);
  assert.equal(firstJob.state, "taken");
  assert.equal(firstJob.takenBy, "terminal");

  const named = await run(ctx, ["take", second, "--by", "bob"]);
  assert.equal(named.code, 0);
  assert.ok(named.stdout.includes(second));
  const secondJob = await ctx.queue.get(second);
  assert.equal(secondJob.state, "taken");
  assert.equal(secondJob.takenBy, "bob");

  const none = await run(ctx, ["take"]);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /No open work jobs/);

  const badId = await run(ctx, ["take", "../../x"]);
  assert.equal(badId.code, 2);
});

test("take cleans control characters from the task but the stored job stays as sent", async (t) => {
  const ctx = await makeCtx(t);
  const task = "first\r\nsecond\u001b[2J\rlast\tcell";
  const job = await ctx.queue.submit({ task });
  const taken = await run(ctx, ["take", job.id]);
  assert.equal(taken.code, 0);
  assert.equal(taken.stdout.includes("\u001b"), false);
  assert.equal(taken.stdout.includes("\r"), false);
  assert.match(taken.stdout, /first\nsecond\[2J\nlast\tcell/);
  assert.equal((await ctx.queue.get(job.id)).task, task);
});

test("finish needs the same by, accepts text or stdin and reports conflicts", async (t) => {
  const ctx = await makeCtx(t);
  const id = idFrom((await run(ctx, ["add", "finish task"])).stdout);
  assert.equal((await run(ctx, ["take", id, "--by", "bob"])).code, 0);
  const wrong = await run(ctx, ["finish", id, "--answer", "nope"]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /taken by someone else/);
  assert.equal((await ctx.queue.get(id)).state, "taken");

  const finished = await run(ctx, ["finish", id, "--by", "bob", "--answer", "all done"]);
  assert.equal(finished.code, 0);
  assert.ok(finished.stdout.includes("Finished"));
  const done = await ctx.queue.get(id);
  assert.equal(done.state, "done");
  assert.equal(done.answer, "all done");

  const secondId = idFrom((await run(ctx, ["add", "stdin answer task"])).stdout);
  assert.equal((await run(ctx, ["take", secondId])).code, 0);
  const fromStdin = await run(ctx, ["finish", secondId, "--answer", "-"], { stdin: "answer from stdin" });
  assert.equal(fromStdin.code, 0);
  assert.equal((await ctx.queue.get(secondId)).answer, "answer from stdin");

  const missing = await run(ctx, ["finish", "work_0000000000000000", "--answer", "x"]);
  assert.equal(missing.code, 1);
  const usage = await run(ctx, ["finish", id]);
  assert.equal(usage.code, 2);
  assert.ok(hasUsage(usage.stderr, "finish"));
});

test("release returns a job to open and cancel closes unfinished jobs", async (t) => {
  const ctx = await makeCtx(t);
  const id = idFrom((await run(ctx, ["add", "release task"])).stdout);
  assert.equal((await run(ctx, ["take", id, "--by", "bob"])).code, 0);
  const wrong = await run(ctx, ["release", id]);
  assert.equal(wrong.code, 1);
  const released = await run(ctx, ["release", id, "--by", "bob"]);
  assert.equal(released.code, 0);
  const open = await ctx.queue.get(id);
  assert.equal(open.state, "open");
  assert.equal(open.takenBy, undefined);
  assert.equal((await run(ctx, ["release", id, "--by", "bob"])).code, 1);

  const cancelled = await run(ctx, ["cancel", id]);
  assert.equal(cancelled.code, 0);
  assert.ok(cancelled.stdout.includes("Cancelled"));
  assert.equal((await ctx.queue.get(id)).state, "cancelled");
  assert.equal((await run(ctx, ["cancel", id])).code, 1);
  assert.equal((await run(ctx, ["cancel", "../../x"])).code, 2);
});

test("clear removes only finished jobs", async (t) => {
  const ctx = await makeCtx(t);
  const doneId = idFrom((await run(ctx, ["add", "done job"])).stdout);
  await ctx.queue.take({ id: doneId, by: "terminal" });
  await ctx.queue.finish(doneId, { by: "terminal", answer: "ok" });

  const failedId = idFrom((await run(ctx, ["add", "failed job"])).stdout);
  await ctx.queue.take({ id: failedId, by: "terminal" });
  await ctx.queue.finish(failedId, { by: "terminal", error: { code: "bad", message: "boom" } });

  const cancelledId = idFrom((await run(ctx, ["add", "cancelled job"])).stdout);
  await ctx.queue.cancel(cancelledId);

  const openId = idFrom((await run(ctx, ["add", "still open"])).stdout);

  const cleared = await run(ctx, ["clear"]);
  assert.equal(cleared.code, 0);
  assert.match(cleared.stdout, /Cleared 3 finished jobs/);
  for (const id of [doneId, failedId, cancelledId]) assert.equal(await ctx.queue.get(id), undefined);
  assert.equal((await ctx.queue.get(openId)).state, "open");

  const again = await run(ctx, ["clear"]);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /Cleared 0 finished jobs/);
});