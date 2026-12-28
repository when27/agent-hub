import test from "node:test";
import assert from "node:assert/strict";
import {
  compareRuns, formatComparison, formatRun, formatRuns, formatTree,
} from "./compare.js";

function makeRun(id, overrides = {}) {
  return {
    v: 1, id, parent: null, panel: null, at: "2026-12-23T10:00:00.000Z", ms: 100, caller: "claude",
    agent: "codex", model: "gpt", effort: "high", role: null, readOnly: false, alibaba: false, provider: null,
    profile: null, skills: ["testing"], timeoutSec: 60, folder: "/work/proj", prompt: "hello", status: "done",
    answer: "world", error: null, handoff: null, steps: [], checkpoint: null, ...overrides, id,
  };
}

const finding = (location, issue, severity = "major") => ({ location, severity, issue, action: "fix", evidence: "proof" });

test("compareRuns reports settings, status, duration, answers, findings and files", () => {
  const a = makeRun("aaaaaaaa-1111-4111-8111-111111111111", {
    agent: "codex", model: "gpt", ms: 100, status: "done", answer: "short",
    handoff: { version: 1, requestedRole: "none", findings: [finding("a.js:1", "same"), finding("only-a.js:2", "a only")] },
    checkpoint: {
      state: "ready", notCovered: [], reason: null,
      files: [
        { path: "same.txt", kind: "changed", before: "1".repeat(64), after: "2".repeat(64), sizeBefore: 1, sizeAfter: 1, mode: 420 },
        { path: "diff.txt", kind: "changed", before: "1".repeat(64), after: "2".repeat(64), sizeBefore: 1, sizeAfter: 1, mode: 420 },
        { path: "only-a.txt", kind: "added", before: null, after: "3".repeat(64), sizeBefore: 0, sizeAfter: 1, mode: 420 },
      ],
    },
  });
  const b = makeRun("bbbbbbbb-2222-4222-8222-222222222222", {
    agent: "claude", model: "opus", ms: 250, status: "failed", answer: "a longer answer",
    handoff: { version: 1, requestedRole: "none", findings: [finding("a.js:1", "same"), finding("only-b.js:3", "b only")] },
    checkpoint: {
      state: "ready", notCovered: [], reason: null,
      files: [
        { path: "same.txt", kind: "changed", before: "1".repeat(64), after: "2".repeat(64), sizeBefore: 1, sizeAfter: 1, mode: 420 },
        { path: "diff.txt", kind: "changed", before: "1".repeat(64), after: "9".repeat(64), sizeBefore: 1, sizeAfter: 1, mode: 420 },
        { path: "only-b.txt", kind: "deleted", before: "4".repeat(64), after: null, sizeBefore: 1, sizeAfter: 0, mode: 420 },
      ],
    },
  });
  const result = compareRuns(a, b);
  const keys = result.settings.map((setting) => setting.key);
  assert.ok(keys.includes("agent"));
  assert.ok(keys.includes("model"));
  assert.equal(keys.includes("caller"), false);
  assert.deepEqual(result.status, { a: "done", b: "failed", same: false });
  assert.equal(result.duration.a, 100);
  assert.equal(result.duration.b, 250);
  assert.equal(result.duration.delta, 150);
  assert.deepEqual(result.answers, { a: 5, b: 15 });
  assert.deepEqual(result.findings.onlyA.map((item) => item.location), ["only-a.js:2"]);
  assert.deepEqual(result.findings.onlyB.map((item) => item.location), ["only-b.js:3"]);
  assert.equal(result.findings.both.length, 1);
  assert.equal(result.findings.both[0].location, "a.js:1");
  assert.equal(result.findings.both[0].identical, true);
  assert.deepEqual(result.files.onlyA.map((change) => change.path), ["only-a.txt"]);
  assert.deepEqual(result.files.onlyB.map((change) => change.path), ["only-b.txt"]);
  assert.equal(result.files.both.length, 2);
  const sameFile = result.files.both.find((file) => file.path === "same.txt");
  const diffFile = result.files.both.find((file) => file.path === "diff.txt");
  assert.equal(sameFile.identical, true);
  assert.equal(sameFile.sameResult, true);
  assert.equal(diffFile.identical, false);
  assert.equal(diffFile.sameResult, false);
});

test("compareRuns handles runs without handoff or checkpoint", () => {
  const result = compareRuns(makeRun("id-a"), makeRun("id-b"));
  assert.deepEqual(result.settings, []);
  assert.deepEqual(result.findings, { both: [], onlyA: [], onlyB: [] });
  assert.deepEqual(result.files, { both: [], onlyA: [], onlyB: [] });
  assert.equal(result.answers.a, 5);
  assert.equal(compareRuns(null, undefined).status.same, true);
});

test("formatRun and formatRuns strip control characters from printed fields", () => {
  const run = makeRun("aaaaaaaa-1111-4111-8111-111111111111", {
    prompt: "hi\u0000there\u001b[31m red\u0007\tnow",
    answer: "\u0000answer",
    error: "bad\u001b[0m",
    folder: "/work/\u0001proj",
    agent: "code\u0007x",
    steps: [{ kind: "text", text: "step\u0000one", state: "do\u001bne" }],
  });
  const text = formatRun(run);
  assert.match(text, /Run aaaaaaaa-1111-4111-8111-111111111111/);
  assert.match(text, /hi there \[31m red now/);
  assert.match(text, /step one/);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
  assert.equal(formatRuns([]), "No recorded runs.");
  const list = formatRuns([run, makeRun("bbbbbbbb-2222-4222-8222-222222222222")]);
  assert.equal(list.split("\n").length, 2);
  assert.doesNotMatch(list, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
});

test("formatRun lists changed files, at most fifty, and says how many more", () => {
  const files = Array.from({ length: 53 }, (_, index) => ({
    path: index === 0 ? "first\u0000.txt" : `file-${index}.txt`,
    kind: index === 0 ? "changed" : "added",
    ...(index === 0 ? { from: "Old\u0001.txt" } : {}),
  }));
  const run = makeRun("aaaaaaaa-1111-4111-8111-111111111111", {
    checkpoint: { state: "ready", files, notCovered: [], reason: null },
  });
  const text = formatRun(run);
  assert.match(text, /checkpoint: ready\s+files: 53/);
  assert.match(text, /changed first\.txt  \(was named Old\.txt\)/);
  assert.match(text, /added file-49\.txt/);
  assert.doesNotMatch(text, /file-50\.txt/);
  assert.match(text, /and 3 more file\(s\)/);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
});

test("formatTree indents runs under their parent and handles missing parents and loops", () => {
  const parent = makeRun("11111111-1111-4111-8111-111111111111", { at: "2026-12-23T10:00:00.000Z" });
  const child = makeRun("22222222-2222-4222-8222-222222222222", { parent: parent.id, at: "2026-12-23T10:01:00.000Z" });
  const grandchild = makeRun("33333333-3333-4333-8333-333333333333", { parent: child.id, at: "2026-12-23T10:02:00.000Z" });
  const orphan = makeRun("44444444-4444-4444-8444-444444444444", { parent: "99999999-9999-4999-8999-999999999999" });
  const lines = formatTree([grandchild, child, orphan, parent]).split("\n");
  assert.equal(lines.length, 4);
  assert.ok(lines[0].startsWith(parent.id));
  assert.ok(lines[1].startsWith(`  ${child.id}`));
  assert.ok(lines[2].startsWith(`    ${grandchild.id}`));
  assert.ok(lines[3].startsWith(orphan.id));
  assert.equal(formatTree([]), "No recorded runs.");
  const loopA = makeRun("55555555-5555-4555-8555-555555555555", { parent: "66666666-6666-4666-8666-666666666666" });
  const loopB = makeRun("66666666-6666-4666-8666-666666666666", { parent: loopA.id });
  const loopLines = formatTree([loopA, loopB]).split("\n");
  assert.equal(loopLines.length, 2);
});

test("formatComparison prints every section and strips control characters", () => {
  const a = makeRun("aaaaaaaa-1111-4111-8111-111111111111", {
    handoff: { version: 1, requestedRole: "none", findings: [finding("a.js:1", "bad\u0000issue")] },
    checkpoint: { state: "ready", files: [{ path: "x\u001b.txt", kind: "added", before: null, after: "a".repeat(64) }], notCovered: [], reason: null },
  });
  const b = makeRun("bbbbbbbb-2222-4222-8222-222222222222", { agent: "claude", status: "failed" });
  const result = compareRuns(a, b);
  const text = formatComparison(result);
  assert.match(text, /Settings that differ:/);
  assert.match(text, /agent: codex -> claude/);
  assert.match(text, /Status: done -> failed/);
  assert.match(text, /Duration: 100 ms -> 100 ms \(\+0 ms\)/);
  assert.match(text, /Findings:/);
  assert.match(text, /only a a.js:1/);
  assert.match(text, /Files changed:/);
  assert.match(text, /only a x\.txt/);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
  assert.equal(formatComparison(null), "No comparison.");
});
