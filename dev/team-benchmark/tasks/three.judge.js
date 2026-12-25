// Judging tests for three.md. The number in front of each name is the part it belongs to.
process.env.TZ = "Europe/Berlin";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, fromProject, localDay, localTime, saveJson, stateFolder, triggersAt } from "./judge-kit.js";

const HOUR = 3_600_000;
const NOW = new Date(2026, 2, 28, 12, 0, 0).getTime(); // the day before the clocks go forward in Berlin

function saveTriggers(stateDir, entries) {
  const triggers = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, { enabled: true, task: "Look", ...entry }]));
  saveJson(join(stateDir, "local", "triggers.json"), { version: 1, triggers });
}

const triggers = triggersAt(NOW);

test("1 nextRuns gives later and later times, also when the clocks change", async () => {
  const { nextRun, nextRuns, parseSchedule } = await fromProject("src/triggers/schedule.js");
  const schedule = parseSchedule("30 2 * * *");
  const runs = nextRuns(schedule, NOW, 4);
  assert.equal(runs.length, 4);
  let after = NOW;
  for (const run of runs) {
    assert.equal(run, nextRun(schedule, after));
    assert.ok(run > after);
    after = run;
  }
  assert.deepEqual(nextRuns(parseSchedule("every 90m"), NOW, 3), [NOW + 1.5 * HOUR, NOW + 3 * HOUR, NOW + 4.5 * HOUR]);
  assert.deepEqual(nextRuns(parseSchedule("0 0 30 2 *"), NOW, 3), []);
});

test("1 shortcuts mean their five fields and keep their text", async () => {
  const { nextRun, parseSchedule } = await fromProject("src/triggers/schedule.js");
  for (const [short, fields] of [
    ["@hourly", "0 * * * *"], ["@daily", "0 0 * * *"], ["@weekly", "0 0 * * 0"], ["@monthly", "0 0 1 * *"], ["@yearly", "0 0 1 1 *"],
    ["@Daily", "0 0 * * *"], ["  @WEEKLY ", "0 0 * * 0"],
  ]) {
    const parsed = parseSchedule(short);
    assert.ok(!(parsed instanceof Error), `${short}: ${parsed.message}`);
    assert.equal(parsed.text, short.trim());
    let after = NOW;
    for (let index = 0; index < 5; index += 1) {
      const expected = nextRun(parseSchedule(fields), after);
      assert.equal(nextRun(parsed, after), expected, short);
      after = expected;
    }
  }
  for (const word of ["@sometimes", "@", "@constructor"]) {
    const parsed = parseSchedule(word);
    assert.ok(parsed instanceof Error, word);
    assert.ok(parsed.message.includes(word), parsed.message);
  }
});

test("1 a saved trigger may use a shortcut", async (t) => {
  const stateDir = stateFolder(t);
  const { saveTrigger, readTriggers } = await fromProject("src/triggers/store.js");
  await saveTrigger(stateDir, "night", { enabled: true, when: { schedule: "@daily" }, task: "Look" });
  assert.equal(readTriggers(stateDir).triggers.night.when.schedule, "@daily");
});

test("1 triggers next prints local times, five unless asked otherwise", async (t) => {
  const stateDir = stateFolder(t);
  saveTriggers(stateDir, { night: { when: { schedule: "30 3 * * *" } } });
  const { nextRuns, parseSchedule } = await fromProject("src/triggers/schedule.js");
  const expected = nextRuns(parseSchedule("30 3 * * *"), NOW, 50).map(localTime);
  const plain = await triggers(stateDir, "next", "night");
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(plain.lines.filter((line) => /\d{4}-/.test(line)).map((line) => line.match(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/)?.[0]), expected.slice(0, 5));
  assert.ok(!plain.stdout.includes("disabled"));
  const most = await triggers(stateDir, "next", "night", "--count", "50");
  assert.equal(most.stdout.match(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g).length, 50);
  const one = await triggers(stateDir, "next", "night", "--count", "1");
  assert.equal(one.stdout.match(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g).length, 1);
});

test("1 triggers next --json, switched off and never running", async (t) => {
  const stateDir = stateFolder(t);
  saveTriggers(stateDir, {
    off: { enabled: false, when: { schedule: "@hourly" } }, never: { when: { schedule: "0 0 30 2 *" } },
  });
  const json = await triggers(stateDir, "next", "off", "--count", "2", "--json");
  assert.equal(json.code, 0, json.stderr);
  const at = [NOW + HOUR, NOW + 2 * HOUR];
  assert.deepEqual(JSON.parse(json.stdout), {
    name: "off", schedule: "@hourly", enabled: false, runs: at.map((ms) => ({ at: ms, local: localTime(ms) })),
  });
  const off = await triggers(stateDir, "next", "off");
  assert.equal(off.code, 0);
  assert.match(off.stdout, /disabled/);
  assert.ok(off.stdout.includes(localTime(at[0])));
  const never = await triggers(stateDir, "next", "never");
  assert.equal(never.code, 0, never.stderr);
  assert.match(never.stdout, /No run in the next five years\./);
  const neverJson = await triggers(stateDir, "next", "never", "--json");
  assert.equal(neverJson.code, 0);
  assert.deepEqual(JSON.parse(neverJson.stdout), { name: "never", schedule: "0 0 30 2 *", enabled: true, runs: [] });
});

test("1 triggers next refuses what it cannot answer", async (t) => {
  const stateDir = stateFolder(t);
  saveTriggers(stateDir, { night: { when: { schedule: "@daily" } }, hook: { when: { webhook: { secretEnv: "HOOK_NAME" } } } });
  for (const name of ["missing", "hook"]) {
    const result = await triggers(stateDir, "next", name);
    assert.equal(result.code, 1, name);
    assert.ok(result.stderr.trim(), name);
    assert.equal(result.stdout, "", name);
  }
  for (const args of [[], ["night", "other"], ["night", "--count"], ["night", "--count", "0"], ["night", "--count", "51"], ["night", "--count", "2.5"],
    ["night", "--count", "two"], ["night", "--count", "-1"], ["night", "--count", ""], ["night", "--bogus"]]) {
    const result = await triggers(stateDir, "next", ...args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.match(result.stderr, /Usage: agent-hub triggers/, JSON.stringify(args));
  }
  const usage = await triggers(stateDir, "help");
  assert.match(usage.stderr, /triggers next NAME/);
});

function writeCalls(stateDir, calls) {
  mkdirSync(join(stateDir, "logs"), { recursive: true });
  writeFileSync(join(stateDir, "logs", "calls.jsonl"), calls.map((entry) => `${JSON.stringify({ agent: "codex", ...entry })}\n`).join(""));
}

async function metrics(stateDir, options = {}) {
  const { readCallMetrics } = await fromProject("src/metrics/report.js");
  return readCallMetrics({ stateDir, now: NOW, ...options });
}

test("2 durations: median and nearest-rank 95th percentile", async (t) => {
  const stateDir = stateFolder(t);
  assert.deepEqual((await metrics(stateDir)).durations, { count: 0, medianMs: null, p95Ms: null });
  assert.deepEqual((await metrics(stateDir)).byDay, []);
  const at = new Date(NOW - HOUR).toISOString();
  const cases = [
    [[700], { count: 1, medianMs: 700, p95Ms: 700 }],
    [[1000, 9, 200], { count: 3, medianMs: 200, p95Ms: 1000 }],
    [[10, 5, 100, 20], { count: 4, medianMs: 15, p95Ms: 100 }],
    [[4, 1], { count: 2, medianMs: 3, p95Ms: 4 }],
    [Array.from({ length: 20 }, (_, index) => 20 - index), { count: 20, medianMs: 11, p95Ms: 19 }],
    [Array.from({ length: 100 }, (_, index) => index + 1), { count: 100, medianMs: 51, p95Ms: 95 }],
    [[0, 50, -5, "80", null, undefined, true], { count: 2, medianMs: 25, p95Ms: 50 }],
    [["soon", -1], { count: 0, medianMs: null, p95Ms: null }],
  ];
  for (const [times, expected] of cases) {
    writeCalls(stateDir, times.map((ms) => ({ at, ms })));
    assert.deepEqual((await metrics(stateDir)).durations, expected, JSON.stringify(times));
  }
  writeCalls(stateDir, [{ at: new Date(NOW - 30 * HOUR).toISOString(), ms: 5000 }, { at, ms: 10 }]);
  assert.deepEqual((await metrics(stateDir, { since: "24h" })).durations, { count: 1, medianMs: 10, p95Ms: 10 });
});

test("2 byDay uses local days, oldest first", async (t) => {
  const stateDir = stateFolder(t);
  const lateEvening = new Date(2026, 2, 27, 23, 30).getTime();
  const afterMidnight = new Date(2026, 2, 28, 0, 15).getTime(); // still the 27th in UTC
  writeCalls(stateDir, [
    { at: new Date(afterMidnight).toISOString(), ms: 7, exitCode: 1 },
    { at: new Date(lateEvening).toISOString(), ms: 100, exitCode: 0 },
    { at: afterMidnight + 60_000, ms: 3, cancelled: true },
    { at: new Date(afterMidnight + 120_000).toISOString(), ms: 1, timedOut: true },
    { at: new Date(afterMidnight + 180_000).toISOString(), refused: true },
    { at: new Date(afterMidnight + 240_000).toISOString(), ms: 9, exitCode: 0 },
  ]);
  assert.deepEqual((await metrics(stateDir)).byDay, [
    { day: "2026-03-27", calls: 1, notCompleted: 0, totalDurationMs: 100 },
    { day: "2026-03-28", calls: 5, notCompleted: 4, totalDurationMs: 20 },
  ]);
  const today = await metrics(stateDir, { since: new Date(afterMidnight) });
  assert.deepEqual(today.byDay.map(({ day }) => day), ["2026-03-28"]);
});

test("2 byDay keeps the 31 newest days with calls", async (t) => {
  const stateDir = stateFolder(t);
  const days = Array.from({ length: 40 }, (_, index) => new Date(2025, 11, 1 + index * 2, 12).getTime());
  writeCalls(stateDir, days.toReversed().map((at) => ({ at, ms: 1 })));
  const summary = await metrics(stateDir);
  assert.deepEqual(summary.byDay.map(({ day }) => day), days.slice(-31).map(localDay));
  assert.equal(summary.durations.count, 40);
  assert.equal(summary.calls, 40);
});

test("2 the report shows both and still prints older summaries", async (t) => {
  const stateDir = stateFolder(t);
  const { formatStatsReport } = await fromProject("src/metrics/report.js");
  const median = 1234;
  const p95 = 98_765;
  writeCalls(stateDir, [{ at: NOW - 48 * HOUR, ms: median }, { at: NOW - HOUR, ms: p95, exitCode: 1 }, { at: NOW - HOUR, ms: 17 }]);
  const summary = await metrics(stateDir);
  const text = formatStatsReport(summary);
  const line = text.split("\n").find((entry) => /median/i.test(entry));
  assert.ok(line?.includes("1234") && line.includes("98765"), text);
  const heading = text.split("\n").findIndex((entry) => entry.trim() === "By day:");
  assert.notEqual(heading, -1, text);
  const [first, second] = text.split("\n").slice(heading + 1);
  assert.ok(first.includes("2026-03-26") && second.includes("2026-03-28"), text);
  assert.ok(text.includes("By agent:") && text.includes("  codex: calls 3"), text);
  const { durations, byDay, ...older } = summary;
  assert.ok(durations && byDay);
  const olderText = formatStatsReport(older);
  assert.ok(olderText.includes("Calls: 3 total") && !/undefined|NaN/.test(olderText), olderText);
  assert.ok(!/undefined|NaN/.test(formatStatsReport(await metrics(stateFolder(t)))));
});

const runOf = (index, overrides = {}) => ({
  v: 1, id: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`, at: new Date(NOW - index * HOUR).toISOString(), ms: 5, agent: "codex",
  status: "done", folder: "C:\\elsewhere", prompt: "hello", answer: "world", error: null, handoff: null, checkpoint: null, steps: [], ...overrides,
});

test("3 findInRuns looks in every field, plainly and without case", async () => {
  const { findInRuns } = await fromProject("src/history/find.js");
  const finding = (issue, location) => ({ location, severity: "major", issue, action: "Fix a.b", evidence: "a.b" });
  const runs = [
    runOf(5, { prompt: "Look at A.B and a.b", error: "a.b broke" }),
    runOf(1, { answer: "axb only" }),
    runOf(2, { agent: "claude", status: "failed", answer: "1 a.b 2", handoff: { findings: [finding("no A.B here", "src/x.js:1"), finding("clean", "src/a.b:7"), null] } }),
    runOf(3, { prompt: null, answer: undefined, handoff: { findings: "damaged" } }),
  ];
  const before = JSON.stringify(runs);
  const found = findInRuns(runs, "a.B", { limit: 20 });
  assert.equal(JSON.stringify(runs), before);
  assert.deepEqual(found.map(({ id, at, agent, status }) => ({ id, at, agent, status })), [2, 0].map((index) => {
    const { id, at, agent, status } = runs[index];
    return { id, at, agent, status };
  }));
  assert.deepEqual(found.map((run) => run.matches.map(({ field, count }) => [field, count])), [
    [["answer", 1], ["finding", 2]], [["prompt", 2], ["error", 1]],
  ]);
  assert.equal(found[0].matches[0].snippet, "1 a.b 2");
  assert.equal(found[1].matches[0].snippet, "Look at A.B and a.b");
  assert.deepEqual(findInRuns(runs, "a.b", { limit: 1 }).map(({ id }) => id), [runs[2].id]);
  assert.deepEqual(findInRuns(runs, "nowhere", { limit: 5 }), []);
  assert.equal(findInRuns([runOf(1, { prompt: "aaaaa" })], "aa", { limit: 5 })[0].matches[0].count, 2);
});

test("3 spaces and line breaks count as one space, and snippets are short and clean", async () => {
  const { findInRuns } = await fromProject("src/history/find.js");
  const snippetOf = (prompt, text) => findInRuns([runOf(1, { prompt })], text, { limit: 5 })[0]?.matches[0].snippet;
  assert.equal(snippetOf("the lost\r\n\t  file is here", " lost   FILE".trim()), "the lost file is here");
  assert.equal(snippetOf(`${"x".repeat(60)}NEEDLE${"y".repeat(60)}`, "needle"), `…${"x".repeat(40)}NEEDLE${"y".repeat(40)}…`);
  assert.equal(snippetOf(`${"x".repeat(40)}needle${"y".repeat(40)}`, "needle"), `${"x".repeat(40)}needle${"y".repeat(40)}`);
  assert.equal(snippetOf(`${"x".repeat(41)}needle`, "needle"), `…${"x".repeat(40)}needle`);
  assert.equal(snippetOf(`start${" \n".repeat(50)}needle`, "needle"), "start needle");
  const coloured = snippetOf("red \u001b[31mneedle\u001b[0m\u0007 end", "needle");
  assert.ok(coloured.includes("needle") && coloured.startsWith("red") && coloured.endsWith("end"), JSON.stringify(coloured));
  assert.doesNotMatch(coloured, /[\u0000-\u001f\u007f-\u009f]/);
});

test("3 history find searches all runs, newest first, with its options", async (t) => {
  const stateDir = stateFolder(t);
  const { historyCommand } = await fromProject("src/history/cli.js");
  const { createHistory } = await fromProject("src/history/store.js");
  const history = createHistory({ stateDir });
  for (let index = 1; index <= 70; index += 1) {
    await history.saveRun(runOf(index, { prompt: index > 65 ? "old Treasure" : index <= 25 ? "common" : "other", agent: index % 2 ? "codex" : "claude", folder: index === 70 ? stateDir : "C:\\elsewhere" }));
  }
  const find = (...args) => call(historyCommand, ["find", ...args], { stateDir, cwd: stateDir, config: { agents: {} } });
  const ids = (result) => JSON.parse(result.stdout).map(({ id }) => Number(id.slice(0, 8)));
  const old = await find("treasure", "--json");
  assert.equal(old.code, 0, old.stderr);
  assert.deepEqual(ids(old), [66, 67, 68, 69, 70]);
  assert.deepEqual(ids(await find("treasure", "--json", "--agent", "codex")), [67, 69]);
  assert.deepEqual(ids(await find("treasure", "--here", "--json")), [70]);
  assert.deepEqual(ids(await find("treasure", "--limit", "2", "--json")), [66, 67]);
  assert.equal(ids(await find("common", "--json")).length, 20);
  assert.equal(ids(await find("common", "--limit", "200", "--json")).length, 25);
  const plain = await find("treasure", "--limit", "1");
  assert.equal(plain.lines.length, 2, plain.stdout);
  assert.ok(plain.lines[0].startsWith(runOf(66).id), plain.stdout);
  assert.match(plain.lines[1], /^\s+.*prompt.*1.*old Treasure/);
  const nothing = await find("nowhere");
  assert.equal(nothing.code, 0);
  assert.equal(nothing.stdout, "No recorded run contains that text.\n");
  const nothingJson = await find("nowhere", "--json");
  assert.equal(nothingJson.code, 0);
  assert.deepEqual(JSON.parse(nothingJson.stdout), []);
});

test("3 history find: wrong usage", async (t) => {
  const stateDir = stateFolder(t);
  const { historyCommand } = await fromProject("src/history/cli.js");
  const context = { stateDir, cwd: stateDir, config: { agents: {} } };
  for (const args of [[], [""], ["   "], ["x".repeat(201)], ["one", "two"], ["one", "--limit"], ["one", "--limit", "0"], ["one", "--limit", "201"],
    ["one", "--limit", "1.5"], ["one", "--limit", "many"], ["one", "--bogus"]]) {
    const result = await call(historyCommand, ["find", ...args], context);
    assert.equal(result.code, 2, JSON.stringify(args).slice(0, 80));
    assert.match(result.stderr, /Usage: agent-hub history find/, JSON.stringify(args).slice(0, 80));
  }
  assert.equal((await call(historyCommand, ["find", "x".repeat(200)], context)).code, 0);
  assert.match((await call(historyCommand, [], context)).stderr, /find TEXT/);
});
