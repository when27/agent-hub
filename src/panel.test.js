import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askBlindBillboard, askPanel, formatBlindBillboardStatus, formatPanel, panelMembers } from "./panel.js";
import { initRun, compileRun } from "./pipeline/run.js";
import { readBillboardNotes, submitBillboardNote } from "./pipeline/billboard.js";
import { HubRefusal } from "./runner.js";
import { saveSettings } from "./harness-hub/settings.js";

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

test("the caller is recognised whatever the letter case of the agent name", async (t) => {
  const cased = { ...config, agents: { ...config.agents, Claude: cli() } };
  assert.deepEqual(panelMembers(cased, "claude", ["Claude"]), [{ name: "Claude", problem: "that is you" }]);
  await assert.rejects(
    askPanel(cased, { prompt: "q", caller: "claude", agents: ["Claude"], ask: async () => "ok" }),
    /No panel member can answer: Claude \(that is you\)/,
  );
  const base = mkdtempSync(join(tmpdir(), "hub-billboard-case-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectDir = join(base, "project"), stateDir = join(base, "state");
  const boardConfig = {
    maxInFlight: 4, defaultTimeoutSec: 60,
    agents: { glm: cli(), qwen: cli(), claude: cli(), antigravity: cli(), codex: cli() },
  };
  initRun(projectDir, {
    runId: "run_01", preset: "high", taskSpec: "Add feature Z",
    assignments: [{ workerId: "worker_01", paths: ["src/z"], task: "Implement Z" }],
  });
  await compileRun(projectDir, "run_01", {
    compiledBrief: "Compiled brief for Z",
    diffText: "diff --git a/src/z/index.js b/src/z/index.js\n+export const z = 1;\n",
  });
  const called = [];
  const report = await askBlindBillboard(boardConfig, {
    projectRoot: projectDir, runId: "run_01", caller: "Claude", stateDir,
    ask: async (cfg, name) => { called.push(name); return JSON.stringify({ summary: "clean", findings: [] }); },
  });
  assert.equal(called.includes("claude"), false);
  const opus = report.slots.find((slot) => slot.slot === "opus");
  assert.match(opus.error, /caller is Claude; submit your own blind note/);
  assert.equal(report.attemptedCount, 3, "the caller's own slot is not counted as attempted");
});

test("a panel refuses a time limit that is no usable number before any member starts", async () => {
  let calls = 0;
  const ask = async () => { calls += 1; return "ok"; };
  for (const timeoutSec of [NaN, Infinity, 0, -1, 5401, "60"]) {
    await assert.rejects(askPanel(config, { prompt: "q", caller: "claude", timeoutSec, ask }), (error) => {
      assert.ok(error instanceof HubRefusal);
      assert.match(error.message, /timeoutSec must be a positive finite number of seconds up to 5400/);
      return true;
    }, String(timeoutSec));
  }
  assert.equal(calls, 0);
  await askPanel(config, { prompt: "q", caller: "claude", timeoutSec: 5400, ask });
  assert.equal(calls, 3);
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
  assert.ok(text.indexOf("] antigravity") < text.indexOf("] deepseek"), "answers before failures");
  assert.match(text, /\] deepseek \(\d+s\) ---\nNo answer: deepseek exited/);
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

test("askPanel forwards per-member model and effort overrides", async () => {
  const seen = new Map();
  await askPanel(config, {
    prompt: "audit",
    caller: "codex",
    agents: ["claude", "antigravity"],
    memberOptions: {
      claude: { model: "opus", effort: "xhigh" },
      antigravity: { model: "gemini-4-neon-high", effort: "high" },
    },
    ask: async (cfg, name, options) => {
      seen.set(name, { model: options.model, effort: options.effort });
      return "ok";
    },
  });
  assert.deepEqual(seen.get("claude"), { model: "opus", effort: "xhigh" });
  assert.deepEqual(seen.get("antigravity"), { model: "gemini-4-neon-high", effort: "high" });
});

test("askBlindBillboard enforces diff-over-prose, runs 4 families blind, and locks slots without leaking notes", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "hub-billboard-panel-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectDir = join(base, "project");
  const stateDir = join(base, "state"); // no saved settings, so this computer's own preset cannot change the reviewers

  const boardConfig = {
    maxInFlight: 4,
    defaultTimeoutSec: 60,
    agents: {
      glm: cli({ efforts: ["low", "medium", "high", "max"] }),
      qwen: cli({ efforts: ["low", "medium", "high", "max"] }),
      claude: cli({ modelArgs: ["--model", "{model}"], efforts: ["low", "medium", "high", "xhigh", "max"] }),
      antigravity: cli({ modelArgs: ["--model", "{model}"], efforts: ["low", "medium", "high", "xhigh", "max"] }),
      codex: cli(),
    },
  };

  initRun(projectDir, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Add feature Z",
    assignments: [{ workerId: "worker_01", paths: ["src/z"], task: "Implement Z" }],
  });

  // Diff-over-prose: refuses before compile writes combined.diff & compiled_brief.md
  await assert.rejects(
    askBlindBillboard(boardConfig, { projectRoot: projectDir, runId: "run_01", caller: "codex", stateDir, ask: async () => "{}" }),
    (err) => err instanceof HubRefusal,
  );

  await compileRun(projectDir, "run_01", {
    compiledBrief: "Compiled brief for Z",
    diffText: "diff --git a/src/z/index.js b/src/z/index.js\n+export const z = 1;\n",
  });

  // Run as caller "claude": glm, qwen, antigravity run blind; opus slot stays pending until caller submits its own note.
  const promptsSeen = new Map();
  const blindFlags = new Map();
  const report = await askBlindBillboard(boardConfig, {
    projectRoot: projectDir,
    runId: "run_01",
    caller: "claude",
    stateDir,
    ask: async (cfg, name, options) => {
      promptsSeen.set(name, options.prompt);
      blindFlags.set(name, options.blind);
      return JSON.stringify({
        summary: `SECRET_${name.toUpperCase()}_SUMMARY`,
        findings: [{
          location: "src/z/index.js:1",
          issue: `Issue from ${name}`,
          severity: "minor",
          evidence: `Calling z() from ${name} fails when input is null.`,
        }],
      });
    },
  });

  assert.equal(report.completedCount, 3);
  assert.equal(report.unlocked, false);
  for (const name of ["glm", "qwen", "antigravity"]) {
    assert.equal(blindFlags.get(name), true, "blind billboard calls must pass blind: true");
    assert.match(promptsSeen.get(name), /Combined Diff \(Ground Truth\)/);
    assert.match(promptsSeen.get(name), /\+export const z = 1;/);
  }
  const formatted = formatBlindBillboardStatus(report);
  assert.doesNotMatch(formatted, /SECRET_GLM_SUMMARY|SECRET_QWEN_SUMMARY|SECRET_ANTIGRAVITY_SUMMARY/);
  assert.match(formatted, /BLIND — notes stay hidden/);

  // Retrying skips already-locked slots and preserves completedCount (3/4), never resetting to 0/4
  const retriedAgents = [];
  const retryReport = await askBlindBillboard(boardConfig, {
    projectRoot: projectDir,
    runId: "run_01",
    caller: "claude",
    stateDir,
    ask: async (cfg, name) => {
      retriedAgents.push(name);
      return "{}";
    },
  });
  assert.deepEqual(retriedAgents, []);
  assert.equal(retryReport.completedCount, 3);
  assert.equal(retryReport.unlocked, false);

  // Reading billboard before opus submits MUST still be refused.
  const runDir = join(projectDir, "temporary", "run_01");
  assert.throws(() => readBillboardNotes(runDir, { stateDir }), /opus/);

  // Once opus submits its own blind note, all 4 lock and unlock for reconciliation.
  submitBillboardNote(runDir, { slot: "opus", model: "Opus (xhigh)", summary: "Clean", findings: [], stateDir });
  const unlocked = readBillboardNotes(runDir, { stateDir });
  assert.ok(unlocked.notes.glm && unlocked.notes.qwen && unlocked.notes.neon && unlocked.notes.opus);
});

test("askBlindBillboard passes a saved Gemini model on to the Gemini reader", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "hub-billboard-gemini-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectDir = join(base, "project");
  const stateDir = join(base, "state");
  saveSettings(stateDir, { presetBillboardNeon: { agent: "gemini", model: "gemini-3.1-flash-lite" } });
  initRun(projectDir, {
    runId: "run_01", preset: "high", taskSpec: "Add feature G",
    assignments: [{ workerId: "worker_01", paths: ["src/g"], task: "Implement G" }],
  });
  await compileRun(projectDir, "run_01", {
    compiledBrief: "Compiled brief for G",
    diffText: "diff --git a/src/g.js b/src/g.js\n+export const g = 1;\n",
  });
  const models = {};
  await askBlindBillboard({
    maxInFlight: 4,
    defaultTimeoutSec: 60,
    agents: {
      glm: cli(), qwen: cli(), claude: cli(), antigravity: cli(), codex: cli(),
      gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite" },
    },
  }, {
    projectRoot: projectDir, runId: "run_01", caller: "codex", stateDir,
    ask: async (cfg, name, options) => {
      models[name] = options.model;
      return JSON.stringify({ summary: name, findings: [] });
    },
  });
  assert.equal(models.gemini, "gemini-3.1-flash-lite");
});

test("askBlindBillboard uses saved billboard overrides, including two slots sharing an agent", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "hub-billboard-overrides-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectDir = join(base, "project");
  const stateDir = join(base, "state");
  const boardConfig = {
    maxInFlight: 4,
    defaultTimeoutSec: 60,
    agents: {
      glm: cli({ modelArgs: ["--model", "{model}"], efforts: ["low", "medium", "high", "max"] }),
      qwen: cli({ modelArgs: ["--model", "{model}"], efforts: ["low", "medium", "high", "max"] }),
      claude: cli({ modelArgs: ["--model", "{model}"], efforts: ["low", "medium", "high", "xhigh", "max"] }),
      antigravity: cli({ modelArgs: ["--model", "{model}"], efforts: ["low", "medium", "high", "xhigh", "max"] }),
      codex: cli(),
    },
  };
  saveSettings(stateDir, {
    presetBillboardGlm: { agent: "glm", model: "glm-override", effort: "max" },
    presetBillboardOpus: { agent: "antigravity", model: "opus-override", effort: "xhigh" },
    presetBillboardNeon: { agent: "antigravity", model: "neon-override", effort: "high" },
  });

  initRun(projectDir, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Add feature Z",
    assignments: [{ workerId: "worker_01", paths: ["src/z"], task: "Implement Z" }],
  });
  await compileRun(projectDir, "run_01", {
    compiledBrief: "Compiled brief for Z",
    diffText: "diff --git a/src/z/index.js b/src/z/index.js\n+export const z = 1;\n",
  });

  const calls = [];
  const report = await askBlindBillboard(boardConfig, {
    projectRoot: projectDir,
    runId: "run_01",
    caller: "codex",
    stateDir,
    ask: async (cfg, name, options) => {
      calls.push({ name, model: options.model, effort: options.effort });
      return JSON.stringify({ summary: `SUMMARY_${name}_${options.model}`, findings: [] });
    },
  });

  assert.deepEqual(calls.filter((c) => c.name === "glm"), [{ name: "glm", model: "glm-override", effort: "max" }]);
  assert.deepEqual(calls.filter((c) => c.name === "qwen"), [{ name: "qwen", model: "qwen4-max", effort: "high" }]);
  const antigravityCalls = calls.filter((c) => c.name === "antigravity");
  assert.equal(antigravityCalls.length, 2, "both overridden slots sharing antigravity must run");
  assert.deepEqual(antigravityCalls.map((c) => [c.model, c.effort]).sort(), [
    ["neon-override", "high"],
    ["opus-override", "xhigh"],
  ]);
  assert.equal(report.completedCount, 4);
  assert.equal(report.unlocked, true);
  assert.ok(report.slots.every((slot) => slot.status === "locked"));

  // Results map back by slot, so each shared-agent slot stores its own model's note.
  const runDir = join(projectDir, "temporary", "run_01");
  const notes = readBillboardNotes(runDir, { stateDir }).notes;
  assert.match(notes.opus, /SUMMARY_antigravity_opus-override/);
  assert.match(notes.neon, /SUMMARY_antigravity_neon-override/);
  assert.match(notes.glm, /SUMMARY_glm_glm-override/);
});
