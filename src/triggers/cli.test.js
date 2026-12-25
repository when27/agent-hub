import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { triggersCommand } from "./cli.js";
import { readTriggers, settingsFile } from "./store.js";
import { createWorkQueue } from "../work-queue/store.js";

const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);

function capture() {
  const chunks = [];
  return {
    write(text) { chunks.push(String(text)); },
    get text() { return chunks.join(""); },
  };
}

function makeCtx(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "agent-hub-triggers-cli-"));
  const project = join(stateDir, "project");
  mkdirSync(project, { recursive: true });
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return { stateDir, project, now: () => NOW, env: {}, config: {} };
}

async function run(ctx, args, { stdin = "", signal } = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await triggersCommand(args, {
    config: ctx.config,
    stateDir: ctx.stateDir,
    stdout,
    stderr,
    stdin,
    now: ctx.now,
    env: ctx.env,
    signal,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test("usage errors return 2 and every usage line names agent-hub triggers", async (t) => {
  const ctx = makeCtx(t);
  const noArgs = await run(ctx, []);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stderr, /Usage: agent-hub triggers/);
  const help = await run(ctx, ["help"]);
  assert.equal(help.code, 2);
  for (const line of help.stderr.split(/\r?\n/).filter((line) => line.includes("Usage:"))) {
    assert.ok(line.startsWith("Usage: agent-hub triggers "), line);
  }
  assert.match(help.stderr, /--catch-up/);
  const unknown = await run(ctx, ["nope"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command/);
  const cases = [
    [["list", "--bogus"], "list"],
    [["add"], "add"],
    [["add", "x", "--task", "t"], "add"],
    [["add", "x", "--task", "t", "--schedule", "every 5m", "--files", "*.js"], "add"],
    [["add", "x", "--task", "t", "--files", "*.js"], "add"],
    [["add", "x", "--task", "t", "--schedule", "60 * * * *"], "add"],
    [["add", "x", "--task", "t", "--schedule", "every 5m", "--settle", "5"], "add"],
    [["add", "x", "--task", "t", "--events", "push", "--schedule", "every 5m"], "add"],
    [["remove"], "remove"],
    [["enable", "a", "b"], "enable"],
    [["disable"], "disable"],
    [["test"], "test"],
  ];
  for (const [args, command] of cases) {
    const result = await run(ctx, args);
    assert.equal(result.code, 2, `${args.join(" ")} should be wrong usage`);
    assert.ok(result.stderr.includes(`Usage: agent-hub triggers ${command}`), args.join(" "));
  }
});

test("add saves all trigger kinds, reads stdin, lists next/last runs and problems", async (t) => {
  const ctx = makeCtx(t);
  const added = await run(ctx, [
    "add", "nightly", "--task", "Review the logs", "--schedule", "every 1h",
    "--agent", "gemini", "--model", "m", "--effort", "high", "--role", "auditor", "--timeout", "600",
  ]);
  assert.equal(added.code, 0);
  assert.match(added.stdout, /nightly/);
  assert.deepEqual(readTriggers(ctx.stateDir).triggers.nightly, {
    enabled: true,
    when: { schedule: "every 1h" },
    task: "Review the logs",
    agent: "gemini",
    model: "m",
    effort: "high",
    role: "auditor",
    timeoutSec: 600,
  });

  const fromString = await run(ctx, ["add", "files1", "--task", "-", "--files", "src/**/*.js", "docs/*.md", "--folder", ctx.project, "--settle", "15"], { stdin: "Watcher task" });
  assert.equal(fromString.code, 0);
  assert.deepEqual(readTriggers(ctx.stateDir).triggers.files1.when, { files: ["src/**/*.js", "docs/*.md"], settleSec: 15 });
  assert.equal(readTriggers(ctx.stateDir).triggers.files1.task, "Watcher task");
  const fromStream = await run(ctx, ["add", "streamed", "--task", "-", "--schedule", "every 2m"], { stdin: Readable.from(["stream ", "task"]) });
  assert.equal(fromStream.code, 0);
  assert.equal(readTriggers(ctx.stateDir).triggers.streamed.task, "stream task");
  const gitAdded = await run(ctx, ["add", "branch", "--task", "Review branch", "--branch", "main", "--folder", ctx.project]);
  assert.equal(gitAdded.code, 0);
  assert.deepEqual(readTriggers(ctx.stateDir).triggers.branch.when, { git: "branch", branch: "main" });
  const hookAdded = await run(ctx, ["add", "hook", "--task", "Handle push", "--webhook", "HOOK_SECRET", "--events", "push,release"]);
  assert.equal(hookAdded.code, 0);
  assert.deepEqual(readTriggers(ctx.stateDir).triggers.hook.when, { webhook: { secretEnv: "HOOK_SECRET", events: ["push", "release"] } });

  const list = await run(ctx, ["list"]);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /nightly \[enabled\]/);
  const next = new Date(NOW + 60 * 60 * 1000);
  assert.match(list.stdout, /next run: \d{4}-\d\d-\d\d \d\d:\d\d:00/);
  assert.equal(new Date(/next run: (\d\S+ \S+)/.exec(list.stdout)[1]).getTime(), next.getTime(), "local time, as in a schedule");
  assert.match(list.stdout, /last run: never/);
  assert.match(list.stdout, /on file change/);
  assert.match(list.stdout, /on branch move/);
  assert.match(list.stdout, /on webhook/);
  const json = await run(ctx, ["list", "--json"]);
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.triggers.nightly.nextRun, NOW + 60 * 60 * 1000);
  assert.equal(parsed.triggers.nightly.lastRun, null);
  assert.deepEqual(parsed.problems, []);
});

test("--catch-up is refused with a value, for every schedules and for other trigger kinds", async (t) => {
  const ctx = makeCtx(t);
  const added = await run(ctx, ["add", "nightly", "--task", "Catch up", "--schedule", "0 2 * * *", "--catch-up"]);
  assert.equal(added.code, 0, added.stderr);
  assert.deepEqual(readTriggers(ctx.stateDir).triggers.nightly, {
    enabled: true,
    when: { schedule: "0 2 * * *" },
    task: "Catch up",
    catchUp: true,
  });
  const list = await run(ctx, ["list"]);
  assert.match(list.stdout, /nightly \[enabled\] schedule 0 2 \* \* \* \(catch up missed times\)/);
  const json = await run(ctx, ["list", "--json"]);
  assert.equal(JSON.parse(json.stdout).triggers.nightly.catchUp, true);

  const every = await run(ctx, ["add", "each", "--task", "t", "--schedule", "every 5m", "--catch-up"]);
  assert.equal(every.code, 2);
  assert.match(every.stderr, /catch.?up|cron/i);
  const hook = await run(ctx, ["add", "hook", "--task", "t", "--webhook", "HOOK_SECRET", "--catch-up"]);
  assert.equal(hook.code, 2);
  const files = await run(ctx, ["add", "review", "--task", "t", "--files", "*.js", "--folder", ctx.project, "--catch-up"]);
  assert.equal(files.code, 2);
  const branch = await run(ctx, ["add", "moved", "--task", "t", "--branch", "main", "--folder", ctx.project, "--catch-up"]);
  assert.equal(branch.code, 2);
  const withValue = await run(ctx, ["add", "val", "--task", "t", "--schedule", "0 2 * * *", "--catch-up=yes"]);
  assert.equal(withValue.code, 2);
  assert.match(withValue.stderr, /does not take a value/i);
});

test("enable, disable, remove and test work and report missing names", async (t) => {
  const ctx = makeCtx(t);
  assert.equal((await run(ctx, ["add", "tick", "--task", "Do it", "--schedule", "every 1m"])).code, 0);
  const disabled = await run(ctx, ["disable", "tick"]);
  assert.equal(disabled.code, 0);
  assert.equal(readTriggers(ctx.stateDir).triggers.tick.enabled, false);
  assert.equal((await run(ctx, ["enable", "tick"])).code, 0);
  assert.equal(readTriggers(ctx.stateDir).triggers.tick.enabled, true);
  assert.equal((await run(ctx, ["enable", "missing"])).code, 1);
  assert.equal((await run(ctx, ["remove", "missing"])).code, 1);

  const tested = await run(ctx, ["test", "tick"]);
  assert.equal(tested.code, 0, tested.stderr);
  const id = tested.stdout.match(/work_[0-9a-f]{16}/)?.[0];
  assert.ok(id, tested.stdout);
  const queue = createWorkQueue({ stateDir: ctx.stateDir, now: ctx.now });
  const job = queue.get(id);
  assert.equal(job.source, "trigger:tick");
  assert.equal(job.title, "tick: test");
  assert.match(job.task, /test run/i);
  assert.equal((await run(ctx, ["test", "missing"])).code, 1);
  assert.equal((await run(ctx, ["disable", "tick"])).code, 0);
  assert.equal((await run(ctx, ["test", "tick"])).code, 1, "a disabled trigger is not fired by test");
  assert.equal((await run(ctx, ["remove", "tick"])).code, 0);
  assert.equal(readTriggers(ctx.stateDir).triggers.tick, undefined);
});

test("a broken settings file makes changes fail without overwriting it", async (t) => {
  const ctx = makeCtx(t);
  mkdirSync(join(ctx.stateDir, "local"), { recursive: true });
  const file = settingsFile(ctx.stateDir);
  const broken = "{ broken";
  writeFileSync(file, broken);
  assert.equal((await run(ctx, ["add", "x", "--task", "t", "--schedule", "every 1m"])).code, 1);
  assert.equal((await run(ctx, ["remove", "x"])).code, 1);
  assert.equal((await run(ctx, ["enable", "x"])).code, 1);
  assert.equal(readFileSync(file, "utf8"), broken);
  const listed = await run(ctx, ["list", "--json"]);
  assert.equal(listed.code, 1);
  const parsed = JSON.parse(listed.stdout);
  assert.equal(parsed.problems.length, 1);
});
