import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRecording } from "./recorder.js";
import { saveHistorySettings } from "./settings.js";
import { createHistory } from "./store.js";

function setup(t, settings = { enabled: true }) {
  const base = mkdtempSync(join(tmpdir(), "agent-hub-history-recorder-"));
  const stateDir = join(base, "state");
  const folder = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(folder, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  saveHistorySettings(stateDir, settings);
  return { base, stateDir, folder };
}

function makeCall(folder, overrides = {}) {
  return {
    id: randomUUID(), parent: null, panel: null, at: "2026-12-23T10:00:00.000Z", ms: 0, caller: "claude",
    agent: "codex", model: "gpt", effort: "high", role: null, readOnly: false, alibaba: false, provider: null,
    profile: null, skills: ["testing"], timeoutSec: 60, folder, prompt: "do the task", ...overrides,
  };
}

const HANDOFF_TEXT = [
  "Done.",
  "```json",
  JSON.stringify({
    version: 1, requestedRole: "none",
    findings: [{ location: "src/a.js:12", severity: "major", issue: "broken", action: "fix it", evidence: "test fails" }],
  }),
  "```",
].join("\n");

test("nothing is recorded while history is off", (t) => {
  const { stateDir, folder } = setup(t, {});
  const call = makeCall(folder);
  assert.equal(startRecording({ stateDir, call }), undefined);
});

test("recording collects bounded steps, saves the run with handoff and checkpoint", async (t) => {
  const { stateDir, folder } = setup(t);
  writeFileSync(join(folder, "a.txt"), "before", "utf8");
  const call = makeCall(folder, { id: randomUUID(), prompt: "edit a.txt" });
  const recording = startRecording({ stateDir, call, now: () => Date.parse("2026-12-23T10:00:00.000Z") });
  assert.ok(recording);
  recording.item({ key: "t1", kind: "tool", text: "read a.txt", state: "running" });
  recording.item({ key: "t1", kind: "tool", text: "read a.txt", state: "done" });
  recording.item({ key: "x", kind: "thinking", text: "hidden" });
  recording.item({ key: "x", kind: "text", text: "z".repeat(400), state: "done" });
  for (let i = 0; i < 600; i += 1) recording.item({ key: `n${i}`, kind: "text", text: `step ${i}`, state: "done" });
  writeFileSync(join(folder, "a.txt"), "after", "utf8");
  const run = await recording.finish({ status: "done", answer: HANDOFF_TEXT, ms: 123 });
  assert.equal(run.v, 1);
  assert.equal(run.id, call.id);
  assert.equal(run.agent, "codex");
  assert.equal(run.model, "gpt");
  assert.equal(run.prompt, "edit a.txt");
  assert.equal(run.status, "done");
  assert.equal(run.ms, 123);
  assert.equal(run.answer, HANDOFF_TEXT);
  assert.equal(run.handoff.findings[0].location, "src/a.js:12");
  assert.equal(run.steps.length, 500);
  assert.deepEqual(run.steps[0], { kind: "tool", text: "read a.txt", state: "done" });
  assert.equal(run.steps[1].kind, "text");
  assert.equal(run.steps[1].text.length, 300);
  assert.ok(run.steps.every((step) => step.kind !== "thinking"));
  assert.equal(run.checkpoint.state, "ready");
  assert.equal(run.checkpoint.files.length, 1);
  assert.equal(run.checkpoint.files[0].path, "a.txt");
  assert.equal(run.checkpoint.files[0].kind, "changed");
  const stored = createHistory({ stateDir }).readRun(call.id);
  assert.deepEqual(stored, run);
  // Finishing twice returns the same promise/result and later items are ignored.
  recording.item({ key: "late", kind: "text", text: "ignored", state: "done" });
  assert.deepEqual(await recording.finish({ status: "failed" }), run);
});

test("prompt and answer are cut at 200000 characters and a missing id becomes a UUID", async (t) => {
  const { stateDir, folder } = setup(t);
  const call = makeCall(folder, { id: "../../escape", prompt: "p".repeat(250000), readOnly: true });
  const recording = startRecording({ stateDir, call, now: () => 1000 });
  assert.ok(recording);
  const run = await recording.finish({ status: "weird", answer: "a".repeat(250000), error: "boom" });
  assert.match(run.id, /^[0-9a-f-]{36}$/);
  assert.notEqual(run.id, call.id);
  assert.equal(run.prompt.length, 200000);
  assert.equal(run.answer.length, 200000);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "boom");
  assert.equal(run.checkpoint, null);
  const stored = createHistory({ stateDir }).readRun(run.id);
  assert.equal(stored.id, run.id);
});

test("read-only calls, disabled checkpoints and calls without a folder have no checkpoint", async (t) => {
  const { stateDir, folder } = setup(t, { enabled: true, checkpoints: true });
  const readOnly = startRecording({ stateDir, call: makeCall(folder, { readOnly: true }) });
  assert.equal((await readOnly.finish({ status: "done", answer: "ok" })).checkpoint, null);
  const off = setup(t, { enabled: true, checkpoints: false });
  const noCheckpoints = startRecording({ stateDir: off.stateDir, call: makeCall(off.folder) });
  assert.equal((await noCheckpoints.finish({ status: "done", answer: "ok" })).checkpoint, null);
  const noFolder = startRecording({ stateDir, call: makeCall(folder, { folder: null }) });
  assert.equal((await noFolder.finish({ status: "done", answer: "ok" })).checkpoint, null);
});

test("a failing checkpoint copy still lets finish save the run normally", async (t) => {
  const { stateDir, folder } = setup(t);
  writeFileSync(join(folder, "a.txt"), "before", "utf8");
  let calls = 0;
  const failing = {
    writeFileSync(...args) {
      calls += 1;
      if (calls === 1) {
        const error = new Error("disk full");
        error.code = "ENOSPC";
        throw error;
      }
      return fs.writeFileSync(...args);
    },
  };
  const recording = startRecording({ stateDir, call: makeCall(folder), fs: failing });
  writeFileSync(join(folder, "a.txt"), "after", "utf8");
  const run = await recording.finish({ status: "done", answer: "done" });
  assert.ok(run);
  assert.ok(calls >= 1, "the injected failure must have been called");
  assert.ok(["ready", "failed", "too_large"].includes(run.checkpoint.state));
  assert.equal(createHistory({ stateDir }).readRun(run.id).id, run.id);
});

test("finish prunes older runs to the maxRuns setting", async (t) => {
  const { stateDir, folder } = setup(t, { enabled: true, maxRuns: 1 });
  const first = startRecording({ stateDir, call: makeCall(folder, { at: "2026-12-20T10:00:00.000Z", readOnly: true }) });
  await first.finish({ status: "done", answer: "one" });
  const second = startRecording({ stateDir, call: makeCall(folder, { at: "2026-12-21T10:00:00.000Z", readOnly: true }) });
  const run = await second.finish({ status: "done", answer: "two" });
  const runs = createHistory({ stateDir }).listRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, run.id);
});
test("steps come from raw program events too: a later event updates a step, and keys never reach the file", async (t) => {
  const { stateDir, folder } = setup(t, { enabled: true, checkpoints: false });
  const key = `sk-${"a1B2".repeat(12)}`;
  const call = makeCall(folder, { prompt: `use ${key} please`, asked: { model: "sol" } });
  const recording = startRecording({ stateDir, call });
  recording.event("codex", { type: "item.started", item: { id: "i1", type: "command_execution", command: "npm test", status: "in_progress" } });
  recording.event("codex", { type: "item.completed", item: { id: "i1", type: "command_execution", command: "npm test", status: "completed", exit_code: 0 } });
  recording.event("codex", null);
  recording.item({ key: "t", kind: "text", text: "Hello " });
  recording.item({ key: "t", text: "world", append: true });
  recording.item({ key: "t", state: "done" });
  recording.item({ key: "new", state: "done" });
  for (const delta of ["the key ", key.slice(0, 9), key.slice(9)]) {
    recording.event("codex", { method: "item/agentMessage/delta", params: { itemId: "m1", delta } });
  }
  const run = await recording.finish({ status: "done", answer: `the key is ${key}` });
  assert.deepEqual(run.steps.map((step) => [step.kind, step.state]), [["tool", "done"], ["text", "done"], ["text", ""]]);
  assert.equal(run.steps[2].text, "the key ***");
  assert.match(run.steps[0].text, /npm test/);
  assert.equal(run.steps[1].text, "Hello world");
  assert.deepEqual(run.asked, { model: "sol", effort: null });
  const text = fs.readFileSync(join(stateDir, "local", "history", "runs", `${call.id}.json`), "utf8");
  assert.equal(text.includes(key), false);
  assert.match(text, /use .* please/);
});
