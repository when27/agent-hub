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

test("Codex and Claude receive current principles on startup and compaction over stdio", () => {
  for (const source of ["startup", "compact"]) {
    const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], {
      input: JSON.stringify({ hook_event_name: "SessionStart", source }), encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(output.hookEventName, "SessionStart");
    assert.match(output.additionalContext, /skills array.*ask_gemini/);
    assert.ok(output.additionalContext.includes(getSkills()));
  }
});

test("Antigravity injects at startup and once per completed system checkpoint", t => {
  const state = mkdtempSync(join(tmpdir(), "hub-checkpoint-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const transcriptPath = join(state, "transcript.jsonl");
  const invoke = () => hookOutput({ hookEventName: "PreInvocation", transcriptPath }, state);
  const check = result => assert.ok(result.injectSteps[0].systemMessage.systemMessage.includes(getSkills()));
  check(hookOutput({ hookEventName: "SessionStart" }));
  assert.deepEqual(invoke(), {});
  const step = { type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 5 };
  writeFileSync(transcriptPath, JSON.stringify({ ...step, source: "USER" }) + "\n");
  assert.deepEqual(invoke(), {});
  for (const step_index of [6, 9]) {
    appendFileSync(transcriptPath, JSON.stringify({ ...step, step_index }) + "\n");
    check(invoke());
    assert.deepEqual(invoke(), {});
  }
});

test("DeepSeek registers a required runtime provider with literal Markdown", () => {
  let provider;
  apply({ systemPrompt: { context(entry) { provider = entry; } } });
  assert.equal(provider.required, true);
  assert.equal(provider.interpolate, false);
  assert.ok(provider.text().includes(getSkills()));
});
