// Every failure kind crossed with read-only/editing, a session or not, and cancellation or not.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "hub-fallback-combos-"));
process.env.AGENT_HUB_STATE_DIR = state;
const { askWithFallback } = await import("./fallback.js");
const { AgentFailure, HubRefusal } = await import("./runner.js");
test.after(() => rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const agents = { a: {}, b: {}, c: {} };
const config = {
  agents,
  readOnlyFallback: { a: [{ agent: "b" }] },
  editFallback: { a: [{ agent: "c" }] },
};

const kinds = [
  ["not installed", () => new HubRefusal("missing", "not_installed"), { read: true, edit: true }],
  ["disabled", () => new HubRefusal("off", "disabled"), { read: true, edit: true }],
  ["limit after no tool", () => new AgentFailure("status code: 429", { usedTools: false }), { read: true, edit: true }],
  ["limit after a tool", () => new AgentFailure("status code: 429", { usedTools: true }), { read: true, edit: false }],
  ["limit with unknown tools", () => new AgentFailure("status code: 429"), { read: true, edit: false }],
  ["overloaded after no tool", () => new AgentFailure("HTTP 503", { usedTools: false }), { read: true, edit: true }],
  ["signed out after no tool", () => new AgentFailure("Not logged in", { usedTools: false }), { read: true, edit: true }],
  ["resumed after no tool", () => new AgentFailure("HTTP 429", { usedTools: false, wasResumed: true }), { read: true, edit: false }],
  ["stopped by timeout", () => new AgentFailure("HTTP 429", { wasStopped: true, usedTools: false }), { read: false, edit: false }],
  ["ordinary agent failure", () => new AgentFailure("exited 1", { usedTools: false }), { read: false, edit: false }],
  ["hub error mentioning 429", () => new Error("HTTP 429"), { read: false, edit: false }],
  ["busy hub", () => new HubRefusal("usage limit", "busy"), { read: false, edit: false }],
  ["approval denied", () => new HubRefusal("HTTP 429", "approval_denied"), { read: false, edit: false }],
  ["self call", () => new HubRefusal("429", "self_call"), { read: false, edit: false }],
];

test("a fallback moves exactly when the combination allows it and gives the replacement its own route", async () => {
  let moved = 0;
  for (const [kind, makeError, expected] of kinds) {
    for (const readOnly of [false, true]) {
      for (const sessionId of [undefined, "session-1"]) {
        for (const aborted of [false, true]) {
          const label = `${kind}; readOnly=${readOnly}; session=${Boolean(sessionId)}; aborted=${aborted}`;
          const error = makeError();
          const controller = new AbortController();
          if (aborted) controller.abort();
          const calls = [];
          const ask = async (_, agent, options) => {
            calls.push({ agent, options });
            if (agent === "a") throw error;
            return `answer from ${agent}`;
          };
          const options = {
            prompt: "question", skills: ["testing"], approval: { approved: true },
            readOnly, sessionId, signal: controller.signal,
          };
          const shouldMove = expected[readOnly ? "read" : "edit"] && !sessionId && !aborted;
          if (!shouldMove) {
            await assert.rejects(askWithFallback(config, "a", options, ask), (thrown) => thrown === error, label);
            assert.deepEqual(calls.map((call) => call.agent), ["a"], label);
            continue;
          }
          const answer = await askWithFallback(config, "a", options, ask);
          const replacement = readOnly ? "b" : "c";
          const resumed = kind.startsWith("resumed");
          assert.deepEqual(calls.map((call) => call.agent), ["a", replacement], label);
          const note = readOnly
            ? `from ${replacement}${resumed ? ", which did not see the earlier conversation with a" : ""}\\.\\n\\nanswer from ${replacement}$`
            : `${replacement} did the work instead\\.\\n\\nanswer from ${replacement}$`;
          assert.match(answer, new RegExp(note), label);
          assert.equal(calls[1].options.readOnly, readOnly, label);
          assert.equal(calls[1].options.fresh, true, label);
          assert.equal(calls[1].options.approval, undefined, label);
          assert.equal(calls[1].options.prompt, "question", label);
          assert.equal(calls[1].options.sessionId, undefined, label);
          assert.deepEqual(calls[1].options.skills, ["testing"], label);
          moved += 1;
        }
      }
    }
  }
  assert.ok(moved > 0, "at least one combination moved");
});

test("a Gemini first agent is always read-only and moves even for an editing call", async () => {
  const geminiConfig = { agents: { g: { provider: "gemini" }, b: {} }, readOnlyFallback: { g: [{ agent: "b" }] } };
  const calls = [];
  const ask = async (_, agent, options) => {
    calls.push({ agent, options });
    if (agent === "g") throw new AgentFailure("HTTP 429", { usedTools: true });
    return "ok";
  };
  const answer = await askWithFallback(geminiConfig, "g", { prompt: "q", skills: ["testing"], approval: { approved: true } }, ask);
  assert.deepEqual(calls.map((call) => call.agent), ["g", "b"]);
  assert.equal(calls[1].options.readOnly, true);
  assert.equal(calls[1].options.approval, undefined);
  assert.match(answer, /g could not answer because its usage limit is reached\. This answer is from b\./);

  const geminiReplacement = { agents: { g: {}, b: { provider: "gemini" } }, readOnlyFallback: { g: [{ agent: "b" }] } };
  const geminiCalls = [];
  const askGemini = async (_, agent, options) => {
    geminiCalls.push({ agent, options });
    if (agent === "g") throw new AgentFailure("HTTP 429", { usedTools: false });
    return "gemini answer";
  };
  await askWithFallback(geminiReplacement, "g", { prompt: "q", readOnly: true, skills: ["testing"] }, askGemini);
  assert.equal(geminiCalls[1].options.skills, undefined, "a Gemini replacement is not given skills");
});

test("an inherited read-only environment turns an editing request into a read-only fallback", async () => {
  const previous = process.env.AGENT_HUB_READ_ONLY;
  process.env.AGENT_HUB_READ_ONLY = "1";
  try {
    const calls = [];
    const ask = async (_, agent, options) => {
      calls.push({ agent, options });
      if (agent === "a") throw new AgentFailure("status code: 429", { usedTools: true });
      return "ok";
    };
    const answer = await askWithFallback(config, "a", { prompt: "q" }, ask);
    assert.deepEqual(calls.map((call) => call.agent), ["a", "b"]);
    assert.equal(calls[1].options.readOnly, true);
    assert.match(answer, /could not answer because/);
  } finally {
    if (previous === undefined) delete process.env.AGENT_HUB_READ_ONLY;
    else process.env.AGENT_HUB_READ_ONLY = previous;
  }
});

const routes = {
  agents,
  readOnlyFallback: { a: [{ agent: "b" }, { agent: "c" }] },
  editFallback: { a: [{ agent: "b" }, { agent: "c" }] },
};

test("replacement failures continue, stop or report the same way for questions and edits", async () => {
  const first = () => new AgentFailure("status code: 429", { usedTools: false });
  for (const readOnly of [false, true]) {
    const cases = [
      ["self call", () => new HubRefusal("b calls itself", "self_call"), true, /from c|did the work instead/],
      ["not installed", () => new HubRefusal("no binary", "not_installed"), true, /from c|did the work instead/],
      ["limit before a tool", () => new AgentFailure("HTTP 503", { usedTools: false }), true, /from c|did the work instead/],
      ["limit after a tool", () => new AgentFailure("HTTP 429", { usedTools: true }), readOnly,
        readOnly ? /from b, which did not see|from b\./ : /may have changed files already/],
      ["other failure", () => new AgentFailure("b exited 3.\nstack", { usedTools: false }), false, /b: b exited 3\./],
      ["a long first line", () => new AgentFailure("e".repeat(205) + "\nmore", { usedTools: false }), false, new RegExp(`b: ${"e".repeat(200)}$`)],
    ];
    for (const [kind, makeFailure, continues, expected] of cases) {
      const calls = [];
      const ask = async (_, agent) => {
        calls.push(agent);
        if (agent === "a") throw first();
        if (agent === "b") throw makeFailure();
        return "answer from c";
      };
      const label = `${kind}; readOnly=${readOnly}`;
      if (continues) {
        const answer = await askWithFallback(routes, "a", { prompt: "q", readOnly }, ask);
        assert.deepEqual(calls, ["a", "b", "c"], label);
        assert.match(answer, readOnly ? /This answer is from c\./ : /c did the work instead/, label);
      } else {
        await assert.rejects(askWithFallback(routes, "a", { prompt: "q", readOnly }, ask), (error) => {
          assert.match(error.message, expected, label);
          return true;
        }, label);
        assert.deepEqual(calls, ["a", "b"], label);
      }
    }
  }
});

test("an empty route list, an invalid setting or a cancelled replacement behaves as documented", async () => {
  const first = new AgentFailure("status code: 429", { usedTools: false });
  for (const setup of [{ agents }, { agents, readOnlyFallback: { a: [] } }]) {
    const ask = async () => { throw first; };
    await assert.rejects(askWithFallback(setup, "a", { prompt: "q", readOnly: true }, ask), (thrown) => thrown === first);
  }
  const unknownRoute = { agents, readOnlyFallback: { a: [{ agent: "nobody" }] }, editFallback: { a: [{ agent: "c" }] } };
  const readCalls = [], readAsk = async (_, agent) => { readCalls.push(agent); if (agent === "a") throw first; return "c"; };
  await assert.rejects(askWithFallback(unknownRoute, "a", { prompt: "q", readOnly: true }, readAsk), (error) => {
    assert.match(error.message, /names an unknown agent|lists an unknown agent/);
    return true;
  });
  assert.deepEqual(readCalls, ["a"]);
  const editCalls = [], editAsk = async (_, agent) => { editCalls.push(agent); if (agent === "a") throw first; return "c"; };
  assert.match(await askWithFallback(unknownRoute, "a", { prompt: "q" }, editAsk), /c did the work instead/);
  assert.deepEqual(editCalls, ["a", "c"]);
  const stop = new AbortController();
  const cancelledCalls = [];
  const cancelAsk = async (_, agent) => {
    cancelledCalls.push(agent);
    if (agent === "a") throw first;
    stop.abort();
    throw new HubRefusal("no binary", "not_installed");
  };
  await assert.rejects(askWithFallback(routes, "a", { prompt: "q", readOnly: true, signal: stop.signal }, cancelAsk), /no binary/);
  assert.deepEqual(cancelledCalls, ["a", "b"]);
});
