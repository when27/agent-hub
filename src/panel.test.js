import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { askPanel, formatPanel, panelMembers } from "./panel.js";
import { HubRefusal } from "./runner.js";

const cli = (extra = {}) => ({ enabled: true, command: "x", args: ["{mode}"], modeArgs: { edit: ["--rw"], read: ["--ro"] }, ...extra });
const config = {
  maxInFlight: 2, defaultTimeoutSec: 60,
  agents: {
    claude: cli(), codex: cli(), deepseek: cli(), antigravity: cli(),
    gemini: { enabled: true, provider: "gemini" },
    qwen: cli({ defaultPanel: false }),
    oldcli: cli({ modeArgs: { edit: ["--rw"] } }), // no read-only mode
    off: cli({ enabled: false }),
  },
};

delete process.env.AGENT_HUB_DEPTH;

test("default panel: other subscription agents with a read-only mode, never the paid API reader", () => {
  assert.deepEqual(panelMembers(config, "claude").map((m) => m.name), ["codex", "deepseek", "antigravity"]);
  assert.ok(!panelMembers(config, "claude").some((m) => m.name === "qwen"), "defaultPanel false is left out");
  assert.deepEqual(panelMembers(config, "claude", ["qwen"]), [{ name: "qwen" }]);
  assert.deepEqual(panelMembers(config, "claude", ["gemini", "codex", "codex", "claude", "oldcli", "off", "nobody"]), [
    { name: "gemini" }, { name: "codex" },
    { name: "claude", problem: "that is you" }, { name: "oldcli", problem: "has no read-only mode" },
    { name: "off", problem: "disabled in agents.config.json" }, { name: "nobody", problem: "unknown agent" },
  ]);
});

test("panel skills go only to CLI members and invalid selections fail before dispatch", async () => {
  const cfg = { ...config, includeSharedSkills: true };
  const calls = new Map();
  const options = {
    caller: "claude", agents: ["codex", "gemini"], prompt: "review",
    ask: async (_, name, args) => { calls.set(name, args); return "ok"; },
  };
  await assert.rejects(askPanel(cfg, { ...options, skills: ["../outside"] }), /unknown skill/);
  await assert.rejects(askPanel(cfg, { ...options, agents: ["gemini"], skills: ["testing"] }), /Gemini API/);
  await assert.rejects(askPanel(config, { ...options, skills: ["testing"] }), /disabled/);
  assert.equal(calls.size, 0);
  await askPanel(cfg, { ...options, skills: ["programming-principles"] });
  assert.deepEqual(calls.get("codex").skills, ["programming-principles"]);
  assert.equal("skills" in calls.get("gemini"), false);
});

test("a bad helperSkills floor stops a mixed panel before the paid reader runs", async () => {
  const calls = [];
  const options = {
    caller: "claude", agents: ["gemini", "codex"], prompt: "review",
    ask: async (_, name) => { calls.push(name); return "ok"; },
  };
  for (const helperSkills of [{ read: ["no-such-skill"] }, { reads: [] }, ["programming-principles"], { read: "programming-principles" }]) {
    await assert.rejects(askPanel({ ...config, includeSharedSkills: true, helperSkills }, options),
      err => err instanceof HubRefusal && /helperSkills|unknown skill/.test(err.message), JSON.stringify(helperSkills));
  }
  // With shared skills off the floor is never read, so the panel runs.
  await askPanel({ ...config, includeSharedSkills: false, helperSkills: { read: ["no-such-skill"] } }, options);
  assert.deepEqual(calls.sort(), ["codex", "gemini"]);
});

test("members run read-only, in parallel up to the cap, and failures stay per member", async () => {
  let running = 0, peak = 0;
  const calls = [];
  const ask = async (cfg, name, options) => {
    calls.push({ name, readOnly: options.readOnly });
    running++;
    peak = Math.max(peak, running);
    options.activity.doing = "reading";
    await delay(30);
    running--;
    if (name === "deepseek") throw new Error("deepseek exited with code 1.");
    return `${name} says hi`;
  };
  const activity = {};
  const answered = [];
  const results = await askPanel(config, { prompt: "q", caller: "claude", ask, activity, onAnswer: (r) => answered.push(r.name) });
  assert.equal(peak, 2, "never more than maxInFlight at once");
  assert.ok(calls.every((c) => c.readOnly === true));
  assert.deepEqual(results.map((r) => [r.name, r.answer ?? r.error]), [
    ["codex", "codex says hi"], ["deepseek", "deepseek exited with code 1."], ["antigravity", "antigravity says hi"],
  ]);
  assert.equal(answered.length, 3);
  assert.ok(Object.values(activity.members).every((a) => a.finished));
  assert.equal(activity.members.deepseek.failed, true);
  const text = formatPanel(results);
  assert.match(text, /^Panel: 2 of 3 answered\./);
  assert.ok(text.indexOf("## antigravity") < text.indexOf("## deepseek"), "answers before failures");
  assert.match(text, /## deepseek \(\d+s\)\n\nNo answer: deepseek exited/);
});

test("a member refused only because the machine is busy waits and retries", async () => {
  let tries = 0;
  const ask = async (cfg, name, options) => {
    if (name === "codex" && ++tries === 1) {
      assert.equal(options.timeoutSec, 60);
      throw new HubRefusal("Refused: 3 hub calls are already running", "busy");
    }
    if (name === "codex") assert.ok(options.timeoutSec <= 55, "waiting comes out of the time budget");
    assert.equal(options.activity.doing, undefined, "the waiting note is cleared once it runs");
    return "ok";
  };
  const results = await askPanel(config, { prompt: "q", caller: "claude", agents: ["codex"], ask });
  assert.equal(tries, 2);
  assert.equal(results[0].answer, "ok");
});

test("other refusals are reported, not retried", async () => {
  const ask = async () => { throw new HubRefusal("Refused: depth"); };
  const [r] = await askPanel(config, { prompt: "q", caller: "claude", agents: ["codex"], ask });
  assert.equal(r.refused, true);
  assert.match(r.error, /depth/);
});

test("cancelling stops retries and members that have not started", async () => {
  const controller = new AbortController();
  const started = [];
  const ask = async (cfg, name, options) => {
    started.push(name);
    if (options.signal?.aborted) throw new HubRefusal(`The call to ${name} was cancelled before it started.`);
    controller.abort();
    throw new HubRefusal("busy", "busy");
  };
  const t0 = Date.now();
  const results = await askPanel({ ...config, maxInFlight: 1 }, { prompt: "q", caller: "claude", ask, signal: controller.signal });
  assert.ok(Date.now() - t0 < 2000, "did not sit out the 5 s busy wait");
  assert.deepEqual(started, ["codex"]);
  assert.deepEqual(results.map((r) => r.error ?? r.answer), ["busy", "cancelled before it started", "cancelled before it started"]);
});

test("no one to ask, or asked by a helper the hub started: refused", async () => {
  const ask = async () => "x";
  await assert.rejects(askPanel(config, { prompt: "q", caller: "claude", agents: ["claude", "oldcli"], ask }),
    (err) => err instanceof HubRefusal && /claude \(that is you\), oldcli \(has no read-only mode\)/.test(err.message));
  process.env.AGENT_HUB_DEPTH = "1";
  try {
    await assert.rejects(askPanel(config, { prompt: "q", caller: "claude", ask }), (err) => err instanceof HubRefusal && /directly/.test(err.message));
  } finally {
    delete process.env.AGENT_HUB_DEPTH;
  }
});

test("all panel members share one panel id, and each panel gets a new one", async () => {
  const panels = [];
  const ask = async (cfg, name, options) => {
    panels.push({ name, panel: options.panel });
    return "ok";
  };
  const results = await askPanel(config, { prompt: "q", caller: "claude", ask });
  assert.equal(results.length, 3);
  assert.equal(panels.length, 3);
  const ids = new Set(panels.map((entry) => entry.panel));
  assert.equal(ids.size, 1);
  assert.match(panels[0].panel, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const second = [];
  await askPanel(config, {
    prompt: "q", caller: "claude", agents: ["codex"],
    ask: async (cfg, name, options) => { second.push(options.panel); return "ok"; },
  });
  assert.equal(second.length, 1);
  assert.notEqual(second[0], panels[0].panel);
});

test("a panel passes its role and origin to every member", async () => {
  const seen = [];
  const origin = { harness: "codex", id: "turn-1", pid: 12 };
  const results = await askPanel(config, {
    prompt: "q", caller: "claude", role: "planner", origin,
    ask: async (cfg, name, options) => {
      seen.push({ name, role: options.role, origin: options.origin });
      return "ok";
    },
  });
  assert.equal(results.length, 3);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((entry) => entry.role === "planner" && entry.origin === origin));
});
