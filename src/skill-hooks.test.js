import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../dsh/skills.js";
import { hookOutput } from "./skill-hooks.js";
import { HUB_ROOT } from "./config.js";
import { getSkills } from "./skills.js";

const index = getSkills();
// Lifecycle context carries the index only; skill text is loaded on demand.
function assertIndexOnly(text) {
  assert.ok(text.includes(index), "index missing");
  assert.doesNotMatch(text, /^## programming-principles\//m, "skill text was injected");
}

// Hooks run with the client's environment; keep the test runner's hub variables out.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_HUB_")));
function runHook(event, env = {}) {
  const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], {
    input: JSON.stringify({ hook_event_name: "SessionStart", ...event }), encoding: "utf8", env: { ...cleanEnv, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
  }
}

test("a helper's own hooks stay quiet at startup and resume but still give the reload notice after compaction", () => {
  const helper = { AGENT_HUB_DEPTH: "1", AGENT_HUB_MODE: "skills-only", AGENT_HUB_SHARED_SKILLS: "1" };
  for (const source of ["startup", "resume", "clear"]) assert.deepEqual(runHook({ source }, helper), {});
  const compact = runHook({ source: "compact" }, helper).hookSpecificOutput.additionalContext;
  assertIndexOnly(compact);
  assert.match(compact, /Context was compacted/);
  assert.match(compact, /Use this hub for skills only\./);
  assert.doesNotMatch(compact, /skills array/);
  // Shared skills off for this helper: nothing, even after compaction.
  assert.deepEqual(runHook({ source: "compact" }, { ...helper, AGENT_HUB_SHARED_SKILLS: "0" }), {});
  // Antigravity helper startup is quiet too.
  withEnv(helper, () => assert.deepEqual(hookOutput({ hookEventName: "SessionStart" }), {}));
});

test("a resumed session is told skill text may still be there", () => {
  const text = runHook({ source: "resume" }).hookSpecificOutput.additionalContext;
  assertIndexOnly(text);
  assert.match(text, /^\[agent-hub skills\] Session resumed\./);
});

test("Codex and Claude get the index on startup and a reload notice after compaction, over stdio", () => {
  const run = event => {
    const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], {
      input: JSON.stringify({ hook_event_name: "SessionStart", ...event }), encoding: "utf8", env: cleanEnv,
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(output.hookEventName, "SessionStart");
    assertIndexOnly(output.additionalContext);
    assert.match(output.additionalContext, /skills array.*ask_gemini/);
    assert.match(output.additionalContext, /Keep a line naming the agent-hub skills you have loaded/);
    return output.additionalContext;
  };
  for (const source of ["startup", "clear", undefined]) {
    const text = run({ source });
    assert.match(text, /^\[agent-hub skills\] Core rules and skill index\./);
    assert.doesNotMatch(text, /compacted/);
  }
  assert.match(run({ source: "compact" }), /^\[agent-hub skills\] Context was compacted\..*reload the skills your summary lists/);
});

test("a hook that cannot read the catalog fails loudly instead of injecting nothing", () => {
  const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], { input: "not json", encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not load shared skills/);
});

test("Antigravity gets the index at startup and a reload notice once per completed checkpoint", t => {
  const state = mkdtempSync(join(tmpdir(), "hub-checkpoint-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const transcriptPath = join(state, "transcript.jsonl");
  const invoke = (path = transcriptPath) => hookOutput({ hookEventName: "PreInvocation", transcriptPath: path }, state);
  const message = result => result.injectSteps[0].systemMessage.systemMessage;
  const start = message(hookOutput({ hookEventName: "SessionStart" }));
  assertIndexOnly(start);
  assert.doesNotMatch(start, /compacted/);
  assert.deepEqual(invoke(), {});

  const otherPath = join(state, "other.jsonl");
  writeFileSync(otherPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 1 }) + "\n");
  assert.deepEqual(invoke(otherPath), {});

  // Steps that must not trigger: incomplete/failed checkpoints, non-checkpoint steps
  // (even when their text mentions CHECKPOINT), bad/missing step_index, and malformed JSON.
  const ignored = [
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "RUNNING", step_index: 1 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "ERROR", step_index: 2 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", step_index: 3 }),
    JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", step_index: 4, content: "CHECKPOINT" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 5 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE" }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: "6" }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 6.5 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: -1 }),
    '{"type":"CHECKPOINT","status":"DONE","step_index":7',
  ];
  writeFileSync(transcriptPath, ignored.join("\n") + "\n");
  assert.deepEqual(invoke(), {});

  // Any completed CHECKPOINT triggers once regardless of source, without echoing transcript text.
  const completed = [
    { type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 0, content: "PRIVATE_SUMMARY_TEXT" },
    { type: "CHECKPOINT", source: "USER_EXPLICIT", status: "DONE", step_index: 6, content: "PRIVATE_SUMMARY_TEXT" },
    { type: "CHECKPOINT", status: "DONE", step_index: 9, content: "PRIVATE_SUMMARY_TEXT" },
  ];
  for (const step of completed) {
    appendFileSync(transcriptPath, JSON.stringify(step) + "\n");
    const text = message(invoke());
    assertIndexOnly(text);
    assert.match(text, /Context was compacted/);
    assert.ok(!text.includes("PRIVATE_SUMMARY_TEXT"), "transcript text was echoed");
    assert.deepEqual(invoke(), {});
  }

  // An in-progress checkpoint after a claimed one stays quiet until it completes.
  appendFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "RUNNING", step_index: 15 }) + "\n");
  assert.deepEqual(invoke(), {});
  appendFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 15 }) + "\n");
  assert.match(message(invoke()), /Context was compacted/);
  assert.deepEqual(invoke(), {});
});

test("DeepSeek registers a required runtime provider with the literal index", () => {
  let provider;
  apply({ systemPrompt: { context(entry) { provider = entry; } } });
  assert.equal(provider.required, true);
  assert.equal(provider.interpolate, false);
  const text = provider.text();
  assertIndexOnly(text);
  assert.match(text, /refreshed on every request/);
  // Inside a hub helper the prompt already has the index: repeat only the reload rule, or nothing when skills are off.
  const helper = withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_SHARED_SKILLS: "1" }, () => provider.text());
  assert.match(helper, /in the prompt.*reload them by name/s);
  assert.ok(!helper.includes(index));
  assert.equal(withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_SHARED_SKILLS: "0" }, () => provider.text()), "");
});
