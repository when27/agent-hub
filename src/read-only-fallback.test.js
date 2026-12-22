import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readOnlyFallbackError } from "./config.js";
import { askWithFallback, unavailableReason } from "./read-only-fallback.js";
import { AgentFailure, askAgent, HubRefusal } from "./runner.js";

for (const name of ["AGENT_HUB_READ_ONLY", "AGENT_HUB_MODE", "AGENT_HUB_DEPTH"]) delete process.env[name];

const agents = { claude: {}, codex: {}, deepseek: {}, gemini: { provider: "gemini" } };
const config = {
  agents,
  readOnlyFallback: {
    claude: [{ agent: "codex", model: "gpt-x", effort: "high" }, { agent: "deepseek", alibaba: true }, { agent: "gemini" }],
    gemini: [{ agent: "codex" }],
  },
};
const LIMIT = "claude exited with code 1.\nYou have hit your usage limit";
const limitReached = () => new AgentFailure(LIMIT);

/** An ask that answers per agent (a string) or fails (an Error), and keeps its calls. */
function fakeAsk(outcomes) {
  const calls = [];
  const ask = async (_, agent, options) => {
    calls.push({ agent, options });
    if (outcomes[agent] instanceof Error) throw outcomes[agent];
    return outcomes[agent];
  };
  return { ask, calls, asked: () => calls.map((call) => call.agent) };
}

test("only failures that mean the agent itself is unavailable count", () => {
  for (const [message, reason] of [
    ["Gemini quota or rate limit reached (HTTP 429). No automatic fallback.", /usage limit/],
    ["codex exited with code 1.\nerror: 429 Too Many Requests", /usage limit/],
    ["claude exited with code 1.\nstatus code: 429", /usage limit/],
    ["Monthly Gemini budget cap exceeded", /usage limit/],
    ["agy exited with code 1.\nRESOURCE_EXHAUSTED", /usage limit/],
    ["claude exited with code 1.\nAPI Error: 529 overloaded_error", /overloaded/],
    ["Gemini API request failed (HTTP 503)", /overloaded/],
    ["codex exited with code 1.\nNot logged in", /not signed in/],
    ["claude exited with code 1.\ninsufficient_quota", /usage limit/],
    ["agy exited with code 1.\nIndividual quota reached. Resets in 3h.", /usage limit/],
  ]) assert.match(unavailableReason(new AgentFailure(message)) ?? "", reason, message);
  for (const message of [
    "claude exited with code 1.\nTypeError at src/a.js:429:12",
    "claude exited with code 1.\nread 503 lines",
    "claude exited with code 1.\nInspect quota.js",
    "Gemini API request failed (HTTP 400)",
  ]) assert.equal(unavailableReason(new AgentFailure(message)), undefined, message);
  assert.equal(unavailableReason(new AgentFailure(LIMIT, { wasStopped: true })), undefined, "a timeout or a cancelled call");
  assert.equal(unavailableReason(new Error(LIMIT)), undefined, "an error of the hub itself");
  for (const code of [undefined, "busy", "approval_denied", "self_call", "constructor"]) {
    assert.equal(unavailableReason(new HubRefusal('claude does not take effort "usage limit".', code)), undefined, code);
  }
});

test("a refusal of the real runner counts only when the agent is not installed or disabled", async () => {
  const agent = { enabled: true, title: "X", command: "agent-hub-no-such-program", args: ["{mode}", "{effort}"], modeArgs: { edit: ["a"], read: ["b"] },
    effortArgs: ["{effort}"], efforts: ["high"] };
  const real = { agents: { x: agent, off: { ...agent, enabled: false } }, maxDepth: 2 };
  const reason = async (name, options) => {
    const error = await askAgent(real, name, { prompt: "q", readOnly: true, ...options }).then(() => undefined, (thrown) => thrown);
    assert.ok(error instanceof HubRefusal, String(error?.stack));
    return unavailableReason(error);
  };
  assert.equal(await reason("x"), "it is not installed");
  assert.equal(await reason("off"), "it is disabled");
  assert.equal(await reason("x", { prompt: " " }), undefined);
  assert.equal(await reason("x", { model: "rate limit" }), undefined);
});

test("a read-only question moves to the configured agent, which gets its own route and a new conversation", async () => {
  const { ask, calls } = fakeAsk({ claude: limitReached(), codex: "the answer" });
  const answer = await askWithFallback(config, "claude", {
    prompt: "why?", readOnly: true, model: "opus", effort: "max", skills: ["testing"], cwd: "C:/x",
  }, ask);
  assert.equal(answer, "[agent-hub fallback] claude could not answer because its usage limit is reached. This answer is from codex.\n\nthe answer");
  assert.deepEqual(calls.map((call) => call.agent), ["claude", "codex"]);
  assert.deepEqual(calls[1].options, {
    prompt: "why?", cwd: "C:/x", skills: ["testing"], readOnly: true, fresh: true,
    model: "gpt-x", effort: "high", alibaba: undefined, provider: undefined, profile: undefined,
  });
});

test("the agents are tried in order, and the Gemini reader gets no skills", async () => {
  const down = new AgentFailure("service unavailable");
  const { ask, calls, asked } = fakeAsk({
    claude: down, codex: new HubRefusal("codex cannot call itself through the hub.", "self_call"), deepseek: down, gemini: "read it",
  });
  assert.match(await askWithFallback(config, "claude", { prompt: "q", readOnly: true, skills: ["testing"] }, ask), /from gemini\.\n\nread it$/);
  assert.deepEqual(asked(), ["claude", "codex", "deepseek", "gemini"]);
  assert.equal(calls[2].options.alibaba, true);
  assert.equal(calls[2].options.model, undefined, "the first agent's model is not passed on");
  assert.equal(calls[3].options.skills, undefined);
});

test("the Gemini reader is always read-only, so its questions may move without read_only", async () => {
  const { ask, calls } = fakeAsk({ gemini: new AgentFailure("(HTTP 429)"), codex: "ok" });
  assert.match(await askWithFallback(config, "gemini", { prompt: "q" }, ask), /from codex/);
  assert.equal(calls[1].options.readOnly, true, "the replacement must not get edit access");
});

test("nothing moves for edits, continued sessions, cancelled calls, other failures or without the setting", async () => {
  const cancelled = new AbortController();
  cancelled.abort();
  const limit = limitReached();
  for (const [label, options, error, setup] of [
    ["an editing call", { prompt: "q" }, limit, config],
    ["a session", { prompt: "q", readOnly: true, sessionId: "s1" }, limit, config],
    ["a cancelled call", { prompt: "q", readOnly: true, signal: cancelled.signal }, limit, config],
    ["another failure", { prompt: "q", readOnly: true }, new AgentFailure("claude exited with code 1.\nboom"), config],
    ["a busy hub", { prompt: "q", readOnly: true }, new HubRefusal("usage limit", "busy"), config],
    ["no setting", { prompt: "q", readOnly: true }, limit, { agents }],
    ["no entry for this agent", { prompt: "q", readOnly: true }, limit, { agents, readOnlyFallback: { codex: [{ agent: "claude" }] } }],
  ]) {
    const { ask, asked } = fakeAsk({ claude: error, codex: "no" });
    await assert.rejects(askWithFallback(setup, "claude", options, ask), (thrown) => thrown === error, label);
    assert.deepEqual(asked(), ["claude"], label);
  }
});

test("cancelling while a replacement works stops there", async () => {
  const stop = new AbortController();
  const asked = [];
  const ask = async (_, agent) => {
    asked.push(agent);
    if (agent === "claude") throw limitReached();
    stop.abort();
    throw new Error("codex was cancelled");
  };
  await assert.rejects(askWithFallback(config, "claude", { prompt: "q", readOnly: true, signal: stop.signal }, ask), /codex was cancelled/);
  assert.deepEqual(asked, ["claude", "codex"]);
});

test("when nobody can answer, the first error leads and each replacement is named", async () => {
  const { ask } = fakeAsk({
    claude: limitReached(), codex: new HubRefusal('"codex" is not on PATH, so Codex cannot be called yet.', "not_installed"),
    deepseek: new HubRefusal("deepseek cannot call itself through the hub.", "self_call"), gemini: new AgentFailure("Gemini API request failed (HTTP 503)"),
  });
  await assert.rejects(askWithFallback(config, "claude", { prompt: "q", readOnly: true }, ask), (error) => {
    assert.equal(error.message, `${LIMIT}\nThe fallback agents could not answer either. codex: it is not installed; ` +
      "deepseek: it is the one asking; gemini: its service is overloaded");
    return true;
  });
});

test("a replacement that fails for another reason ends the search", async () => {
  for (const [failure, shown] of [
    [new HubRefusal("approval_denied: no", "approval_denied"), "approval_denied: no"],
    [new AgentFailure("codex timed out after 600s.\nrate limit", { wasStopped: true }), "codex timed out after 600s."],
    [new AgentFailure("codex exited with code 3.\nstack"), "codex exited with code 3."],
  ]) {
    const { ask, asked } = fakeAsk({ claude: limitReached(), codex: failure, deepseek: "no", gemini: "no" });
    await assert.rejects(askWithFallback(config, "claude", { prompt: "q", readOnly: true }, ask), (error) => {
      assert.equal(error.message, `${LIMIT}\nThe fallback agents could not answer either. codex: ${shown}`);
      return true;
    });
    assert.deepEqual(asked(), ["claude", "codex"]);
  }
});

test("a setting that names wrong agents or options is explained and never used", async () => {
  assert.equal(readOnlyFallbackError({ agents }), undefined);
  assert.equal(readOnlyFallbackError(config), undefined);
  assert.equal(readOnlyFallbackError({ agents, readOnlyFallback: { claude: [] } }), undefined);
  for (const [setting, expected] of [
    [null, /must be an object/], [["codex"], /must be an object/], ["codex", /must be an object/],
    [{ nobody: [{ agent: "codex" }] }, /names an unknown agent/],
    [{ claude: { agent: "codex" } }, /list of at most 3/],
    [{ claude: Array(4).fill({ agent: "codex" }) }, /list of at most 3/],
    [{ claude: ["codex"] }, /must be null or a plain object/],
    [{ claude: [null] }, /an entry is empty/],
    [{ claude: [{ agent: "nobody" }] }, /lists an unknown agent/],
    [{ claude: [{ agent: "constructor" }] }, /lists an unknown agent/],
    [{ claude: [{ agent: "claude" }] }, /cannot replace itself/],
    [{ claude: [{ agent: "codex", readOnly: false }] }, /unknown key "readOnly"/],
  ]) {
    const broken = { agents, readOnlyFallback: setting };
    assert.match(readOnlyFallbackError(broken) ?? "", expected, JSON.stringify(setting));
    const { ask, asked } = fakeAsk({ claude: limitReached(), codex: "no" });
    await assert.rejects(askWithFallback(broken, "claude", { prompt: "q", readOnly: true }, ask), (error) => {
      assert.ok(error.message.startsWith(LIMIT));
      assert.match(error.message, expected);
      return true;
    });
    assert.deepEqual(asked(), ["claude"]);
  }
});

test("through the hub: the answer names the agent that gave it, and an edit stays with its agent", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "hub-fallback-"));
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    await client.close(); // the server's working folder is inside base
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const work = join(base, "work");
  mkdirSync(work);
  const ran = join(base, "second-ran.txt");
  const agent = (title, code) => {
    const script = join(base, `${title}.cjs`);
    writeFileSync(script, code);
    return {
      enabled: true, title, command: "node", args: [script, "{mode}"], promptVia: "stdin",
      modeArgs: { edit: ["--rw"], read: ["--ro"] },
    };
  };
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({
    harnessHub: { enabled: false },
    agents: {
      first: agent("First", 'console.error("status code: 429"); process.exit(1);'),
      second: agent("Second", `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "x"); console.log("mode " + process.argv[2]);`),
    },
    readOnlyFallback: { first: [{ agent: "second" }] },
  }));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("./server.js", import.meta.url))], cwd: work, stderr: "ignore",
    env: {
      ...process.env, AGENT_HUB_CONFIG: configPath, AGENT_HUB_CALLER: "unknown", AGENT_HUB_STATE_DIR: join(base, "state"),
      AGENT_HUB_WINDOW: "0", AGENT_HUB_MANAGER_PROBE: "1",
    },
  }));
  const text = (result) => result.content.map((item) => item.text).join("\n");
  assert.match(text(await client.callTool({ name: "list_agents", arguments: {} })), /- first .*; read-only fallback: second/);

  const edit = await client.callTool({ name: "ask_first", arguments: { prompt: "change it", cwd: work } });
  assert.equal(edit.isError, true);
  assert.match(text(edit), /429/);
  assert.equal(existsSync(ran), false, "no other agent may continue an edit");

  // The command line reaches the replacement too when the first agent is not installed or switched off.
  const settings = JSON.parse(readFileSync(configPath, "utf8"));
  const askFirst = (change, ...flags) => {
    const path = join(base, "cli.config.json");
    writeFileSync(path, JSON.stringify({ ...settings, agents: { ...settings.agents, first: { ...settings.agents.first, ...change } } }));
    return spawnSync(process.execPath, [fileURLToPath(new URL("../bin/hub.js", import.meta.url)), "ask", "first", "why?", ...flags], {
      cwd: work, encoding: "utf8", env: { ...process.env, AGENT_HUB_CONFIG: path, AGENT_HUB_STATE_DIR: join(base, "state"), AGENT_HUB_WINDOW: "0" }, input: "",
    });
  };
  for (const [change, reason, refusal] of [
    [{ command: "agent-hub-no-such-program" }, "not installed", /"agent-hub-no-such-program" is not on PATH/],
    [{ enabled: false }, "disabled", /First is disabled/],
  ]) {
    const answered = askFirst(change, "--read-only");
    assert.equal(answered.status, 0, answered.stderr);
    assert.match(answered.stdout, new RegExp(`^\\[agent-hub fallback\\] first could not answer because it is ${reason}\\. This answer is from second\\.\\s+mode --ro`));
    rmSync(ran);
    for (const flags of [[], ["--read-only", "--dry-run"]]) {
      const refused = askFirst(change, ...flags);
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, refusal, "the reason is the agent's own");
      assert.equal(existsSync(ran), false, "an edit and a preview never move");
    }
  }

  const read = await client.callTool({ name: "ask_first", arguments: { prompt: "why?", cwd: work, read_only: true } });
  assert.notEqual(read.isError, true, text(read));
  assert.match(text(read), /^\[agent-hub fallback\] first could not answer because its usage limit is reached\. This answer is from second\.\n\nmode --ro/);
});
