import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkLimits, median, readCalls, readChat, readTap, summarizeWay, weigh } from "./measure.js";

const lines = (...entries) => entries.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n");
const say = (id, usage, ...content) => ({ type: "assistant", message: { id, usage, content } });
const use = (name, input = {}) => ({ type: "tool_use", name, input });
const model = (inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens) => ({ inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens });

test("a chat counts all its models once, from its last result", () => {
  const chat = readChat(lines(
    { type: "system", subtype: "init", model: "big" },
    say("m1", { input_tokens: 1, output_tokens: 1 }, use("Bash")), say("m1", { input_tokens: 1, output_tokens: 1 }, use("mcp__agent-hub__pipeline", { action: "parts_run" })),
    { type: "result", result: "half", modelUsage: { big: model(1, 1, 1, 1) } },
    { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.4 } } } },
    { type: "result", is_error: false, result: "all", modelUsage: { big: model(10, 200, 3000, 40), small: model(5, 0, 0, 6) }, permission_denials: [{ tool_name: "Bash", tool_input: { command: "x" } }], subagent_stats: { spawned: 2 } },
    '{"type":"result","resu',
  ));
  assert.deepEqual(chat.tokens, { newInput: 215, cached: 3000, generated: 46 });
  assert.deepEqual(chat.tools, { Bash: 1, "mcp__agent-hub__pipeline parts_run": 1 });
  assert.deepEqual([chat.isComplete, chat.hasTokens, chat.answer, chat.turns, chat.denied, chat.subagents, chat.model], [true, true, "all", 1, ["Bash"], 2, "big"]);
  assert.equal(chat.limits.five_hour.utilization, 0.4);
});

test("a chat that was stopped is not complete, and its tokens are only the least it used", () => {
  const chat = readChat(lines(
    say("m1", { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 1 }), say("m1", { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 }),
    say("m2", { input_tokens: 3 }),
  ));
  assert.deepEqual(chat.tokens, { newInput: 15, cached: 100, generated: 5 });
  assert.deepEqual([chat.isComplete, chat.hasTokens], [false, false]);
  assert.equal(readChat("").isComplete, false);
  assert.equal(readChat(lines({ type: "result", is_error: true, modelUsage: { big: model(1, 0, 0, 1) } })).isComplete, false);
});

test("helper calls are counted by role, also failed ones and those without token numbers", () => {
  const tokens = { v: 1, newInput: 10, cached: 20, generated: 3 };
  const found = readCalls(lines(
    { agent: "deepseek", role: "implementor", ms: 5, exitCode: 0, tokens }, { agent: "deepseek", readOnly: true, exitCode: 0, tokens },
    { agent: "antigravity", role: "auditor", timedOut: true }, { agent: "deepseek", refused: "busy" }, "cut off",
  ));
  assert.deepEqual(found.byRole, { implementor: 1, reader: 1, auditor: 1, worker: 1 });
  assert.deepEqual([found.calls.length, found.failed, found.withoutTokens], [4, 2, 1], "a refused call never started an agent");
  assert.deepEqual(found.tokens, { newInput: 20, cached: 40, generated: 6 });
});

test("a TAP report gives the failed names, not those of nested tests", () => {
  const report = "TAP version 13\nok 1 - 1 fine\nnot ok 2 - 2 broken: a - b\n    not ok 1 - nested\n# tests 2\n# pass 1\n# fail 1\n";
  assert.deepEqual(readTap(report), { tests: 2, passed: 1, failed: ["2 broken: a - b"] });
  assert.deepEqual(readTap(""), { tests: 0, passed: 0, failed: [] });
});

test("weights and medians", () => {
  assert.equal(weigh({ newInput: 100, cached: 1000, generated: 10 }), 240);
  assert.deepEqual([median([]), median([5]), median([9, 1]), median([100, 9, 20])], [null, 5, 5, 20]);
});

const runs = (count, overrides) => Array.from({ length: count }, (_, index) => ({ isRight: true, bugs: 0, seconds: 1000, architect: 100, usage: 500, hasTokens: true, calls: 5, ...overrides?.(index) }));

test("every run counts, and one missing number leaves the usage open", () => {
  const way = summarizeWay(runs(3, (index) => ({ isRight: index > 0, seconds: [5400, 10, 20][index], hasTokens: index !== 2, bugs: index })));
  assert.deepEqual(way, { runs: 3, right: 2, bugs: 3, seconds: 20, architect: 100, usage: null, calls: 5 });
  assert.equal(summarizeWay(runs(2, (index) => ({ bugs: index ? 0 : undefined }))).bugs, null, "nobody looked at one of them");
});

test("the limits say no just past each edge", () => {
  const today = summarizeWay(runs(6));
  const limits = (overrides) => checkLimits(today, { ...today, seconds: 750, usage: 1000, ...overrides });
  assert.deepEqual(limits({}), { isRightOften: true, hasNoMoreBugs: true, savesTimeOrArchitect: true, isAffordable: true });
  assert.equal(limits({ right: 5 }).isRightOften, false, "less often than today");
  assert.equal(checkLimits({ ...today, right: 5 }, { ...today, right: 5 }).isRightOften, true);
  assert.equal(checkLimits({ ...today, right: 3 }, { ...today, right: 4 }).isRightOften, false);
  assert.equal(limits({ bugs: 1 }).hasNoMoreBugs, false);
  assert.equal(limits({ bugs: null }).hasNoMoreBugs, undefined);
  assert.equal(limits({ runs: 5 }), undefined, "not the same number of runs");
  assert.equal(checkLimits(summarizeWay([]), summarizeWay([])), undefined);
  assert.equal(limits({ seconds: 751 }).savesTimeOrArchitect, false);
  assert.equal(limits({ seconds: 2000, architect: 70 }).savesTimeOrArchitect, true);
  assert.equal(limits({ usage: 1001 }).isAffordable, false);
  assert.equal(limits({ usage: null }).isAffordable, undefined);
});

test("every part of a task has a judging test, and the texts keep the hidden tests to themselves", () => {
  const folder = join(import.meta.dirname, "tasks");
  for (const [task, parts] of [["three", 3], ["four", 4]]) {
    const text = readFileSync(join(folder, `${task}.md`), "utf8");
    const names = [...readFileSync(join(folder, `${task}.judge.js`), "utf8").matchAll(/^test\("(\d) /gm)].map((match) => Number(match[1]));
    assert.deepEqual([...new Set(names)], Array.from({ length: parts }, (_, index) => index + 1));
    assert.equal(text.match(/^\*\*\d\. /gm).length, parts);
    assert.doesNotMatch(text, /judge|benchmark|compar/i);
  }
  assert.ok(readdirSync(folder).every((name) => !name.endsWith(".test.js")), "npm test would run them");
});
