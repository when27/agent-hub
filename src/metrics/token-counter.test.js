import test from "node:test";
import assert from "node:assert/strict";
import { damageJson, forRounds } from "../../dev/generated-input.js";
import { TOKEN_COUNTER_LIMITS, createTokenCounter } from "./token-counter.js";

function count(kind, events, options) {
  const counter = createTokenCounter();
  for (const event of events) counter.observe(kind, event);
  return counter.snapshot(options);
}

const claudeResult = (usage) => ({ type: "result", subtype: "success", session_id: "c", result: "x", usage });
const agyStep = (step_index, usage, more = {}) => ({
  event: "step_update", step_update: { step_index, step_type: "agent_response", state: "DONE", usage, ...more },
});
const dshStep = (usage) => ({ type: "status", phase: "step_end", usage });
const turnStarted = (id, threadId = "main") => ({ method: "turn/started", params: { threadId, turn: { id } } });
const threadUsage = (turnId, last, totalTokens, threadId = "main") => ({
  method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last, total: { totalTokens } } },
});
const codexLast = { inputTokens: 1000, cachedInputTokens: 700, outputTokens: 50, reasoningOutputTokens: 20, totalTokens: 1050 };

test("Claude: the final result covers the turn, and cache writes are new input", () => {
  const usage = { input_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 90_000, output_tokens: 20 };
  assert.deepEqual(count("claude", [
    // The numbers of a message are not final: its output is only a placeholder.
    { type: "assistant", message: { id: "m", usage: { input_tokens: 10, output_tokens: 1 }, content: [] } },
    claudeResult(usage),
  ]), { newInput: 510, cached: 90_000, generated: 20 });
  assert.deepEqual(count("claude", [{ ...claudeResult({ input_tokens: 1, output_tokens: 2 }), subtype: "error_max_turns", is_error: true }]),
    { newInput: 1, cached: 0, generated: 2 }, "a turn that ended with an error used tokens too");
});

test("Claude: subagents count, when the running total says what this call used", () => {
  const usage = { input_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 90_000, output_tokens: 20 };
  const own = { newInput: 510, cached: 90_000, generated: 20 };
  const models = (times) => ({
    big: { inputTokens: 10 * times, cacheCreationInputTokens: 500 * times, cacheReadInputTokens: 90_000 * times, outputTokens: 20 * times, costUSD: 1 },
    small: { inputTokens: 7 * times, cacheReadInputTokens: 1000 * times, outputTokens: 3 * times },
  });
  const all = { newInput: 517, cached: 91_000, generated: 23 };
  const result = (modelUsage, modelUsageBefore) => ({ ...claudeResult(usage), modelUsage, modelUsageBefore });

  assert.deepEqual(count("claude", [result(models(1))]), all, "a new conversation");
  assert.deepEqual(count("claude", [result(models(4), models(3))], { isResumed: true }), all, "a later turn of a worker");
  assert.deepEqual(count("claude", [result(models(2), models(1)), result(models(3), models(2))], { isResumed: true }),
    { newInput: 1034, cached: 182_000, generated: 46 }, "two results in one call");
  assert.deepEqual(count("claude", [result(models(4))], { isResumed: true }), own, "the total may hold turns from before");
  assert.deepEqual(count("claude", [result(models(1), models(3))], { isResumed: true }), own, "the total was started again");
  assert.deepEqual(count("claude", [result({ big: { inputTokens: 0, outputTokens: 0 } })]), own, "a crashed run can report zero");
  for (const damaged of [{}, [], "x", { big: null }, { big: { inputTokens: "5", outputTokens: 1 } }]) {
    assert.deepEqual(count("claude", [result(damaged)]), own, JSON.stringify(damaged));
  }
});

test("Codex worker: requests of this call add up, cached input is taken out of the input", () => {
  assert.deepEqual(count("codex", [
    turnStarted("t1"),
    threadUsage("t1", codexLast, 50_000),
    threadUsage("t1", codexLast, 50_000), // the same report again
    threadUsage("t1", { ...codexLast, inputTokens: 2000, cachedInputTokens: 1900, outputTokens: 5 }, 52_005),
    { method: "turn/completed", params: { threadId: "main", turn: { id: "t1", status: "completed" } } },
  ]), { newInput: 400, cached: 2600, generated: 55 });
});

test("Codex worker: numbers repeated from an earlier turn are not counted, those of its own sub-agents are", () => {
  const events = [
    threadUsage("old", codexLast, 50_000), // sent when a thread is resumed
    turnStarted("t1"),
    turnStarted("sub1", "child"),
    threadUsage("sub1", codexLast, 1050, "child"),
    threadUsage("t1", codexLast, 1050),
  ];
  assert.deepEqual(count("codex", events.slice(0, 2)), undefined);
  assert.deepEqual(count("codex", events), { newInput: 600, cached: 1400, generated: 100 });
});

test("single runs: a conversation total counts only when the conversation is new", () => {
  const total = { input_tokens: 1700, cached_input_tokens: 1500, output_tokens: 90 };
  const codexRun = [{ type: "turn.completed", usage: total }];
  assert.deepEqual(count("codex", codexRun), { newInput: 200, cached: 1500, generated: 90 });
  assert.equal(count("codex", codexRun, { isResumed: true }), undefined);
  const request = { type: "token_count", info: { last_token_usage: { input_tokens: 900, cached_input_tokens: 800, output_tokens: 40 } } };
  assert.deepEqual(count("codex", [request, ...codexRun], { isResumed: true }), { newInput: 100, cached: 800, generated: 40 }, "requests are exact");

  const agyRun = [{ event: "result", result: { status: "SUCCESS", usage: { input_tokens: 7, output_tokens: 3 } } }];
  assert.deepEqual(count("agy", agyRun), { newInput: 7, cached: 0, generated: 3 });
  assert.equal(count("agy", agyRun, { isResumed: true }), undefined);
});

test("Codex worker: a very long turn is counted to its end", () => {
  const events = Array.from({ length: 5000 }, (_, i) => threadUsage("t1", { inputTokens: 2, cachedInputTokens: 1, outputTokens: 1 }, i));
  assert.deepEqual(count("codex", [turnStarted("t1"), ...events]), { newInput: 5000, cached: 5000, generated: 5000 });
});

test("Antigravity: finished steps add up once each, and the result's own sum is not added again", () => {
  assert.deepEqual(count("agy", [agyStep(undefined, { input_tokens: 1, output_tokens: 1 }), agyStep(undefined, { input_tokens: 2, output_tokens: 1 })]),
    { newInput: 3, cached: 0, generated: 2 }, "steps without a number are told apart by nothing, so all count");
  // Real numbers of three requests in a row: each reads from the cache what the one before had in total, also when
  // the cached part is the smaller one. So the input never includes it.
  assert.deepEqual(count("agy", [
    agyStep(1, { input_tokens: 7203, cache_read_tokens: 0, output_tokens: 358 }),
    agyStep(7, { input_tokens: 12_383, cache_read_tokens: 7204, output_tokens: 203 }),
    agyStep(9, { input_tokens: 2474, cache_read_tokens: 17_538, output_tokens: 394 }),
  ]), { newInput: 22_060, cached: 24_742, generated: 955 });
  assert.deepEqual(count("agy", [
    agyStep(1, { input_tokens: 9999, output_tokens: 9999 }, { state: "RUNNING" }),
    agyStep(1, { input_tokens: 2300, cache_read_tokens: 9963, output_tokens: 31, total_tokens: 2331 }),
    agyStep(1, { input_tokens: 2300, cache_read_tokens: 9963, output_tokens: 31, total_tokens: 2331 }),
    agyStep(3, { input_tokens: 100, output_tokens: 4 }, { step_type: "checkpoint" }),
    { event: "result", result: { status: "SUCCESS", usage: { input_tokens: 5000, cache_read_tokens: 5000, output_tokens: 5000 } } },
  ]), { newInput: 2400, cached: 9963, generated: 35 });
});

test("DeepSeek Harness: the requests of a single run add up, the worker mode reports nothing", () => {
  assert.deepEqual(count("dsh", [
    dshStep({ inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 8, outputTokens: 10, totalTokens: 168 }),
    dshStep({ inputTokens: 20, outputTokens: 5 }),
    { type: "status", phase: "step_end" },
    { type: "final", sessionId: "d", text: "x" },
  ]), { newInput: 128, cached: 50, generated: 15 });
  const occupancy = { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 53_000, size: 128_000 } } };
  assert.equal(count("dsh", [occupancy]), undefined, "how full the context is says nothing about use");
});

test("Gemini API: thinking counts as output and cached input is taken out of the prompt", () => {
  assert.deepEqual(count("gemini", [
    { promptTokenCount: 200, cachedContentTokenCount: 150, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 250 },
    { promptTokenCount: 300, totalTokenCount: 301 },
  ]), { newInput: 350, cached: 150, generated: 51 });
});

test("odd numbers are left out and never become a count", () => {
  for (const usage of [
    { input_tokens: -1, output_tokens: 5 }, { input_tokens: 1.5, output_tokens: 5 }, { input_tokens: "7", output_tokens: 5 },
    { output_tokens: 5 }, { input_tokens: 5 }, { input_tokens: 2 ** 53, output_tokens: 1 }, { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: -3 },
  ]) assert.equal(count("claude", [claudeResult(usage)]), undefined, JSON.stringify(usage));
  const cacheAboveInput = { input_tokens: 10, cached_input_tokens: 11, output_tokens: 1 };
  assert.equal(count("codex", [{ type: "turn.completed", usage: cacheAboveInput }]), undefined);
  assert.equal(count("gemini", [{ promptTokenCount: 10, totalTokenCount: 5 }]), undefined);
  for (const event of [null, undefined, 1, "x", [], {}]) for (const kind of ["claude", "codex", "agy", "dsh", "gemini", undefined]) {
    assert.equal(count(kind, [event]), undefined);
  }
  assert.deepEqual(count("claude", [claudeResult({ input_tokens: 0, output_tokens: 0 })]), { newInput: 0, cached: 0, generated: 0 }, "zero is a count");
});

test("other events of the same agent are not mistaken for a report", () => {
  const usage = { input_tokens: 5, output_tokens: 5, inputTokens: 5, outputTokens: 5 };
  for (const [kind, event] of [
    ["claude", { type: "assistant", usage }],
    ["codex", { type: "other", info: { last_token_usage: usage }, usage }],
    ["codex", { type: "token_count", info: null }],
    ["codex", { ...threadUsage("t1", usage, 10), method: "thread/other" }],
    ["agy", { event: "other", result: { usage }, step_update: { state: "DONE", usage } }],
    ["dsh", { type: "status", phase: "turn_end", usage }],
    ["dsh", { type: "final", phase: "step_end", usage }],
  ]) assert.equal(count(kind, [turnStarted("t1"), event]), undefined, JSON.stringify(event));
  assert.equal(count(undefined, [{ promptTokenCount: 5, totalTokenCount: 9 }]), undefined, "an agent of an unknown kind");
});

test("a snapshot is a copy", () => {
  const counter = createTokenCounter();
  counter.observe("dsh", dshStep({ inputTokens: 1, outputTokens: 1 }));
  counter.snapshot().newInput = 99;
  assert.equal(counter.snapshot().newInput, 1);
});

test("worker kind names give the same count as their response formats", () => {
  const steps = [
    agyStep(1, { input_tokens: 12, cache_read_tokens: 5, output_tokens: 3 }),
    agyStep(2, { input_tokens: 8, output_tokens: 4 }),
  ];
  assert.deepEqual(count("antigravity", steps), count("agy", steps));
});

test("text, null and contradictory numbers are never turned into a count by subtraction", () => {
  assert.equal(count("codex", [{ type: "turn.completed", usage: { input_tokens: "11", cached_input_tokens: 1, output_tokens: 2 } }]), undefined);
  assert.equal(count("codex", [{ type: "turn.completed", usage: { input_tokens: 11, cached_input_tokens: "1", output_tokens: 2 } }]), undefined);
  assert.equal(count("codex", [turnStarted("t1"), threadUsage("t1", { inputTokens: "11", cachedInputTokens: 1, outputTokens: 2 }, 13)]), undefined);
  assert.equal(count("codex", [turnStarted("t1"), threadUsage("t1", { inputTokens: 11, cachedInputTokens: "1", outputTokens: 2 }, 13)]), undefined);
  assert.equal(count("gemini", [{ promptTokenCount: null, totalTokenCount: 10 }]), undefined);
  assert.equal(count("gemini", [{ promptTokenCount: 50, candidatesTokenCount: 6, thoughtsTokenCount: 2, totalTokenCount: 56 }]), undefined);
});

test("a malformed report does not block a later valid report for the same request", () => {
  assert.deepEqual(count("agy", [
    agyStep(4, {}),
    agyStep(4, { input_tokens: 10, cache_read_tokens: 2, output_tokens: 3 }),
  ]), { newInput: 10, cached: 2, generated: 3 });
  assert.deepEqual(count("codex", [
    turnStarted("t1"),
    threadUsage("t1", {}, 100),
    threadUsage("t1", { inputTokens: 20, cachedInputTokens: 5, outputTokens: 3 }, 100),
  ]), { newInput: 15, cached: 5, generated: 3 });
});

test("a Codex turn counts only in its own thread", () => {
  assert.equal(count("codex", [
    turnStarted("t", "a"),
    threadUsage("t", { inputTokens: 20, cachedInputTokens: 5, outputTokens: 3 }, 23, "b"),
  ]), undefined);
});

test("Codex single runs and Claude results deduplicate by total or uuid", () => {
  const usage = { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 };
  const tokenCount = (totalTokens) => ({
    type: "token_count",
    info: { last_token_usage: usage, ...(totalTokens === undefined ? {} : { total_token_usage: { total_tokens: totalTokens } }) },
  });
  assert.deepEqual(count("codex", [tokenCount(12), tokenCount(12)]), { newInput: 6, cached: 4, generated: 2 });
  assert.deepEqual(count("codex", [tokenCount(12), tokenCount(24)]), { newInput: 12, cached: 8, generated: 4 });
  assert.deepEqual(count("codex", [tokenCount(), tokenCount()]), { newInput: 12, cached: 8, generated: 4 });

  const claude = (uuid) => ({ ...claudeResult({ input_tokens: 5, output_tokens: 3 }), uuid });
  assert.deepEqual(count("claude", [claude("u1"), claude("u1")]), { newInput: 5, cached: 0, generated: 3 });
  assert.deepEqual(count("claude", [claude("u1"), claude("u2")]), { newInput: 10, cached: 0, generated: 6 });
});

test("token counter enforces key count and key length limits", () => {
  const atLimit = createTokenCounter();
  for (let i = 0; i < TOKEN_COUNTER_LIMITS.keys; i++) {
    atLimit.observe("agy", agyStep(i, { input_tokens: 1, output_tokens: 0 }));
  }
  assert.deepEqual(atLimit.snapshot(), { newInput: TOKEN_COUNTER_LIMITS.keys, cached: 0, generated: 0 });
  atLimit.observe("agy", agyStep(TOKEN_COUNTER_LIMITS.keys, { input_tokens: 1, output_tokens: 0 }));
  assert.equal(atLimit.snapshot(), undefined);

  const longId = "x".repeat(TOKEN_COUNTER_LIMITS.keyChars + 1);
  assert.equal(count("claude", [{ ...claudeResult({ input_tokens: 1, output_tokens: 1 }), uuid: longId }]), undefined);
});

test("damaged events never throw, and the count stays whole numbers without text", async () => {
  const samples = [
    ["claude", claudeResult({ input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 20 })],
    ["codex", threadUsage("t1", codexLast, 1050)],
    ["codex", { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 1 } }],
    ["agy", agyStep(1, { input_tokens: 5, output_tokens: 5 })],
    ["dsh", dshStep({ inputTokens: 5, outputTokens: 5 })],
    ["gemini", { promptTokenCount: 5, totalTokenCount: 9 }],
  ];
  let counted = 0;
  await forRounds(400, (random) => {
    const [kind, event] = random.pick(samples);
    const counter = createTokenCounter();
    counter.observe("codex", turnStarted("t1"));
    counter.observe(kind, damageJson(random, event));
    const used = counter.snapshot();
    if (used === undefined) return;
    counted += 1;
    assert.deepEqual(Object.keys(used), ["newInput", "cached", "generated"]);
    for (const value of Object.values(used)) assert.ok(Number.isSafeInteger(value) && value >= 0, JSON.stringify(used));
  });
  if (!process.env.FUZZ_ROUNDS) assert.ok(counted > 20, `only ${counted} damaged events still had a count`);
});
