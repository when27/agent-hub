// Judging tests for four.md. The number in front of each name is the part it belongs to.
process.env.TZ = "Europe/Berlin";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { call, fromProject, saveJson, stateFolder, triggersAt } from "./judge-kit.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date(2026, 5, 10, 12, 0, 0).getTime();

const triggersFile = (stateDir) => join(stateDir, "local", "triggers.json");
const statesFile = (stateDir) => join(stateDir, "local", "triggers-state.json");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Four triggers of different kinds, one switched off, and what the hub remembers about two of them. */
function saveFour(stateDir, { states = {}, extra = {} } = {}) {
  const folder = join(stateDir, "project");
  mkdirSync(folder, { recursive: true });
  const triggers = {
    night: { enabled: true, when: { schedule: "0 2 * * *" }, task: "Look at \"notes\"", agent: "gemini", model: "some-model", timeoutSec: 90 },
    code: { enabled: true, when: { files: ["src/**"], settleSec: 9 }, task: "Review", folder },
    moved: { enabled: false, when: { git: "branch", branch: "main" }, task: "Summarize", folder },
    hook: { enabled: false, when: { webhook: { secretEnv: "HOOK_NAME" } }, task: "Answer" },
    ...extra,
  };
  saveJson(triggersFile(stateDir), { version: 1, triggers });
  saveJson(statesFile(stateDir), { version: 1, triggers: { night: { lastFiredAt: 5, lastKey: "k", lastJobId: "work_1", lastError: "late" }, code: { watched: "w" }, ...states } });
  return { triggers, folder };
}

const triggers = triggersAt(NOW);

test("1 rename keeps the trigger and moves what is remembered", async (t) => {
  const stateDir = stateFolder(t);
  const { triggers: saved } = saveFour(stateDir, { states: { late: { lastKey: "stale", watched: "stale" } } });
  const { renameTrigger } = await fromProject("src/triggers/store.js");
  assert.deepEqual(await renameTrigger(stateDir, "night", "late"), saved.night);
  const { night, ...others } = saved;
  assert.deepEqual(readJson(triggersFile(stateDir)), { version: 1, triggers: { ...others, late: night } });
  assert.deepEqual(readJson(statesFile(stateDir)).triggers, {
    code: { watched: "w" }, late: { lastFiredAt: 5, lastKey: "k", lastJobId: "work_1", lastError: "late" },
  });
});

test("1 nothing stale is left under the new name", async (t) => {
  const stateDir = stateFolder(t);
  saveFour(stateDir, { states: { fresh: { lastKey: "stale", lastFiredAt: 1 } } });
  const { renameTrigger, readTriggerStates } = await fromProject("src/triggers/store.js");
  await renameTrigger(stateDir, "hook", "fresh");
  const { states } = readTriggerStates(stateDir);
  assert.deepEqual(states.fresh ?? {}, {});
  assert.deepEqual(states.code, { watched: "w" });
  rmSync(statesFile(stateDir));
  await renameTrigger(stateDir, "fresh", "fresher");
  assert.ok(readJson(triggersFile(stateDir)).triggers.fresher);
});

test("1 a refused rename changes nothing", async (t) => {
  const stateDir = stateFolder(t);
  saveFour(stateDir);
  const { renameTrigger } = await fromProject("src/triggers/store.js");
  assert.equal(typeof renameTrigger, "function");
  const before = [readFileSync(triggersFile(stateDir), "utf8"), readFileSync(statesFile(stateDir), "utf8")];
  for (const [from, to] of [["missing", "new"], ["night", "code"], ["night", "Not Valid"], ["night", ""], ["night", "x".repeat(41)], ["night", "night"],
    ["constructor", "new"], ["night", undefined], [undefined, "new"]]) {
    await assert.rejects(async () => renameTrigger(stateDir, from, to), Error, `${from} to ${to}`);
  }
  assert.deepEqual([readFileSync(triggersFile(stateDir), "utf8"), readFileSync(statesFile(stateDir), "utf8")], before);
});

test("1 a trigger whose folder is gone can be renamed", async (t) => {
  const stateDir = stateFolder(t);
  const { folder, triggers: saved } = saveFour(stateDir);
  rmSync(folder, { recursive: true });
  const { renameTrigger } = await fromProject("src/triggers/store.js");
  assert.deepEqual(await renameTrigger(stateDir, "code", "source"), saved.code);
  const after = readJson(triggersFile(stateDir)).triggers;
  assert.deepEqual(after.source, saved.code);
  assert.ok(!Object.hasOwn(after, "code"));
  assert.deepEqual(readJson(statesFile(stateDir)).triggers.source, { watched: "w" });
});

test("1 the rename command", async (t) => {
  const stateDir = stateFolder(t);
  saveFour(stateDir);
  const done = await triggers(stateDir, "rename", "night", "late");
  assert.deepEqual([done.code, done.stdout, done.stderr], [0, 'Renamed trigger "night" to "late".\n', ""]);
  const missing = await triggers(stateDir, "rename", "night", "later");
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.trim());
  assert.equal(missing.stdout, "");
  for (const args of [[], ["late"], ["late", "a", "b"]]) {
    const wrong = await triggers(stateDir, "rename", ...args);
    assert.equal(wrong.code, 2, JSON.stringify(args));
    assert.match(wrong.stderr, /Usage: agent-hub triggers rename/);
  }
  assert.match((await triggers(stateDir, "help")).stderr, /triggers rename OLD NEW/);
});

test("2 list shows only what the filters ask for", async (t) => {
  const stateDir = stateFolder(t);
  saveFour(stateDir);
  const names = async (...args) => {
    const json = await triggers(stateDir, "list", "--json", ...args);
    assert.equal(json.code, 0, json.stderr);
    const listed = Object.keys(JSON.parse(json.stdout).triggers).sort();
    const plain = await triggers(stateDir, "list", ...args);
    assert.equal(plain.code, 0, plain.stderr);
    assert.deepEqual(plain.lines.filter((line) => !line.startsWith(" ")).map((line) => line.split(" ")[0]), listed.length ? listed : ["No"], args.join(" "));
    return listed;
  };
  assert.deepEqual(await names(), ["code", "hook", "moved", "night"]);
  assert.deepEqual(await names("--kind", "schedule"), ["night"]);
  assert.deepEqual(await names("--kind", "files"), ["code"]);
  assert.deepEqual(await names("--kind", "git"), ["moved"]);
  assert.deepEqual(await names("--kind", "webhook"), ["hook"]);
  assert.deepEqual(await names("--enabled"), ["code", "night"]);
  assert.deepEqual(await names("--disabled"), ["hook", "moved"]);
  assert.deepEqual(await names("--disabled", "--kind", "git"), ["moved"]);
  assert.deepEqual(await names("--kind", "git", "--enabled"), []);
  assert.equal((await triggers(stateDir, "list", "--kind", "git", "--enabled")).stdout, "No trigger matches.\n");
  assert.equal((await triggers(stateFolder(t), "list", "--kind", "git")).stdout, "No triggers configured.\n");
});

test("2 list: wrong filters are wrong usage", async (t) => {
  const stateDir = stateFolder(t);
  saveFour(stateDir);
  for (const args of [["--kind"], ["--kind", "cron"], ["--kind", "constructor"], ["--kind", ""], ["--kind", "git", "--kind", "files"], ["--kind", "git", "--kind", "git"],
    ["--enabled", "--disabled"], ["--kind", "--json"], ["--bogus"], ["night"]]) {
    const wrong = await triggers(stateDir, "list", ...args);
    assert.equal(wrong.code, 2, JSON.stringify(args));
    assert.match(wrong.stderr, /Usage: agent-hub triggers list/, JSON.stringify(args));
    assert.equal(wrong.stdout, "", JSON.stringify(args));
  }
});

test("2 list reports problems whatever the filter", async (t) => {
  const stateDir = stateFolder(t);
  saveFour(stateDir, { extra: { broken: { enabled: true, when: { schedule: "nonsense" }, task: "x" } } });
  for (const args of [[], ["--kind", "git"], ["--kind", "git", "--enabled"]]) {
    const plain = await triggers(stateDir, "list", ...args);
    assert.equal(plain.code, 1, JSON.stringify(args));
    assert.match(plain.stderr, /broken/, JSON.stringify(args));
    const json = await triggers(stateDir, "list", "--json", ...args);
    assert.equal(json.code, 1, JSON.stringify(args));
    assert.equal(JSON.parse(json.stdout).problems.length, 1, JSON.stringify(args));
  }
});

const jobOf = (index, overrides = {}) => ({
  v: 1, id: `work_${index.toString(16).padStart(16, "0")}`, state: "done", title: `Job ${index}`, task: "Do it", source: "terminal", createdAt: NOW - HOUR, ...overrides,
});

test("3 summarizeWork counts, finds the oldest and the median", async () => {
  const { summarizeWork } = await fromProject("src/work-queue/summary.js");
  const zero = { open: 0, taken: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  assert.deepEqual(summarizeWork([], NOW), { total: 0, states: zero, oldestWaiting: null, medianRunMs: null, sources: [] });
  const ran = (ms) => ({ startedAt: NOW - HOUR, finishedAt: NOW - HOUR + ms });
  const jobs = [
    jobOf(1, { state: "open", createdAt: NOW - 5 * MINUTE, source: "b" }),
    jobOf(2, { state: "queued", createdAt: NOW - 7 * MINUTE, source: "a" }),
    jobOf(3, { state: "taken", createdAt: NOW - 90 * MINUTE, startedAt: NOW - 80 * MINUTE, source: "b" }),
    jobOf(4, { state: "running", createdAt: NOW - 99 * MINUTE, startedAt: NOW - 80 * MINUTE, source: "a" }),
    jobOf(5, { ...ran(1000), source: "c" }), jobOf(6, { state: "failed", ...ran(10), source: "c" }), jobOf(7, { ...ran(201), source: "c" }), jobOf(8, { ...ran(100), source: "d" }),
    jobOf(9, { state: "cancelled", ...ran(5), source: "e" }), jobOf(10, { finishedAt: NOW, source: "f" }), jobOf(11, { state: "failed", source: "g" }),
  ];
  const before = JSON.stringify(jobs);
  assert.deepEqual(summarizeWork(jobs, NOW), {
    total: 11, states: { ...zero, open: 1, queued: 1, taken: 1, running: 1, done: 4, failed: 2, cancelled: 1 },
    oldestWaiting: { id: jobs[1].id, title: "Job 2", state: "queued", waitingMs: 7 * MINUTE }, medianRunMs: 151,
    sources: [{ source: "c", count: 3 }, { source: "a", count: 2 }, { source: "b", count: 2 }, { source: "d", count: 1 }, { source: "e", count: 1 }],
  });
  assert.equal(JSON.stringify(jobs), before);
  assert.equal(summarizeWork([jobOf(1, { state: "open", createdAt: NOW + HOUR })], NOW).oldestWaiting.waitingMs, 0);
  assert.equal(summarizeWork(jobs.slice(4, 7), NOW).medianRunMs, 201);
});

async function work(stateDir, ...args) {
  const { workCommand } = await fromProject("src/work-queue/cli.js");
  return call(workCommand, args, { stateDir, now: () => NOW });
}

test("3 work summary counts every job", async (t) => {
  const stateDir = stateFolder(t);
  mkdirSync(join(stateDir, "local", "work"));
  for (let index = 1; index <= 620; index += 1) {
    const state = index <= 610 ? "done" : "open";
    const job = jobOf(index, state === "done" ? { startedAt: NOW - HOUR, finishedAt: NOW - HOUR + 45_000 } : { state, createdAt: NOW - (125 + index - 611) * MINUTE });
    saveJson(join(stateDir, "local", "work", `${job.id}.json`), job);
  }
  const json = await work(stateDir, "summary", "--json");
  assert.equal(json.code, 0, json.stderr);
  const summary = JSON.parse(json.stdout);
  assert.deepEqual([summary.total, summary.states.done, summary.states.open, summary.medianRunMs], [620, 610, 10, 45_000]);
  assert.deepEqual(summary.oldestWaiting, { id: jobOf(620).id, title: "Job 620", state: "open", waitingMs: 134 * MINUTE });
  assert.deepEqual(summary.sources, [{ source: "terminal", count: 620 }]);
  const plain = await work(stateDir, "summary");
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.lines[0], /620/);
  assert.ok(plain.lines.some((line) => /done/.test(line) && /610/.test(line)), plain.stdout);
  assert.ok(plain.lines.some((line) => /open/.test(line) && /\b10\b/.test(line)), plain.stdout);
  assert.doesNotMatch(plain.stdout, /cancelled|running|queued/);
  assert.match(plain.stdout, /\b2 ?h(ours?)? ?14 ?m(in(utes)?)?\b/);
  assert.match(plain.stdout, /\b45 ?s(ec(onds)?)?\b/);
  assert.match(plain.stdout, /Job 620/);
  assert.match(plain.stdout, /terminal/);
});

test("3 work summary: empty queue and wrong usage", async (t) => {
  const stateDir = stateFolder(t);
  const empty = await work(stateDir, "summary");
  assert.deepEqual([empty.code, empty.stdout], [0, "No work jobs.\n"]);
  const json = await work(stateDir, "summary", "--json");
  assert.equal(json.code, 0);
  assert.equal(JSON.parse(json.stdout).total, 0);
  for (const args of [["extra"], ["--bogus"]]) {
    const wrong = await work(stateDir, "summary", ...args);
    assert.equal(wrong.code, 2, JSON.stringify(args));
    assert.match(wrong.stderr, /Usage: agent-hub work summary/);
  }
  assert.match((await work(stateDir, "help")).stderr, /work summary/);
});

const runOf = (index, overrides = {}) => ({
  v: 1, id: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`, at: new Date(NOW - index * HOUR).toISOString(), ms: 5, agent: "codex",
  status: "done", folder: "C:\\elsewhere", prompt: "hello", answer: "world", error: null, handoff: null, checkpoint: null, steps: [], parent: null, ...overrides,
});

test("4 history list filters by status and time before it cuts the list", async (t) => {
  const stateDir = stateFolder(t);
  const { historyCommand } = await fromProject("src/history/cli.js");
  const { createHistory } = await fromProject("src/history/store.js");
  const history = createHistory({ stateDir });
  for (let index = 1; index <= 80; index += 1) {
    await history.saveRun(runOf(index, { status: index > 70 || index === 3 ? "failed" : "done", agent: index % 2 ? "codex" : "claude", folder: index === 3 ? stateDir : "C:\\elsewhere", parent: index === 3 ? runOf(71).id : null }));
  }
  await history.saveRun(runOf(90, { at: "yesterday", status: "failed" }));
  const list = (...args) => call(historyCommand, ["list", ...args], { stateDir, cwd: stateDir, config: { agents: {} }, now: () => NOW });
  const ids = async (...args) => {
    const result = await list("--json", ...args);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout).map(({ id }) => Number(id.slice(0, 8)));
  };
  const failed = [3, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80];
  assert.deepEqual(await ids("--status", "failed"), [...failed, 90]);
  assert.deepEqual(await ids("--status", "failed", "--since", "all"), [...failed, 90]);
  assert.deepEqual(await ids("--status", "failed", "--since", "3d"), [3, 71, 72]);
  assert.deepEqual(await ids("--since", "5h"), [1, 2, 3, 4, 5]);
  assert.deepEqual(await ids("--since", "5H", "--agent", "codex"), [1, 3, 5]);
  assert.deepEqual(await ids("--since", "24h", "--here"), [3]);
  assert.equal((await ids("--since", "7d")).length, 50);
  assert.deepEqual(await ids("--status", "unknown"), []);
  const none = await list("--status", "unknown");
  assert.deepEqual([none.code, none.stdout], [0, "No recorded runs.\n"]);
  const tree = await list("--status", "failed", "--since", "3d", "--tree");
  assert.deepEqual(tree.lines.map((line) => line.match(/^ */)[0].length), [0, 0, 2], tree.stdout);
  assert.deepEqual(history.listRuns({ sinceMs: NOW - 2 * HOUR }).map(({ id }) => id), [runOf(1).id, runOf(2).id]);
  assert.deepEqual(history.listRuns({ sinceMs: NOW - 80 * HOUR, status: "failed", limit: 2 }).map(({ id }) => id), [runOf(3).id, runOf(71).id]);
  assert.equal(history.listRuns({ status: "failed", limit: 100 }).length, 12);
});

test("4 history list: wrong usage says what was wrong", async (t) => {
  const stateDir = stateFolder(t);
  const { historyCommand } = await fromProject("src/history/cli.js");
  const context = { stateDir, cwd: stateDir, config: { agents: {} }, now: () => NOW };
  for (const range of ["soon", "0h", "5", "-1h", "1w"]) {
    const wrong = await call(historyCommand, ["list", "--since", range], context);
    assert.equal(wrong.code, 2, range);
    assert.match(wrong.stderr, /Usage: agent-hub history list/, range);
    assert.ok(wrong.stderr.split("\n").some((line) => line.trim() && !line.startsWith("Usage:")), wrong.stderr);
    assert.equal(wrong.stdout, "", range);
  }
  for (const args of [["--since"], ["--status"]]) assert.equal((await call(historyCommand, ["list", ...args], context)).code, 2, args[0]);
  assert.match((await call(historyCommand, [], context)).stderr, /--since/);
  const { now, ...withoutClock } = context;
  assert.equal((await call(historyCommand, ["list", "--since", "1h"], withoutClock)).code, 0);
});
