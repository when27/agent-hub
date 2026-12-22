import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BILLBOARD_FILES,
  BILLBOARD_SLOTS,
  LOCATION_PATTERN,
  MAX_PATCH_CYCLES,
  SEVERITIES,
  VERDICT_DECISIONS,
  formatBillboardNote,
  readBillboardContext,
  readBillboardNotes,
  startPatchCycle,
  submitBillboardNote,
  submitFinalVerdict,
  validateFinding,
  vaultDirForRun,
} from "./billboard.js";

function pendingSlots() {
  return Object.fromEntries(BILLBOARD_SLOTS.map(slot => [slot, {
    status: "pending",
    model: "",
    submittedAt: null,
  }]));
}

function createRun(t, {
  billboard,
  patchCycle = 0,
  preset = "high",
  stage = "billboard",
  status = "active",
  compiled,
  workers,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-billboard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const runDir = path.join(root, "run_01");
  const stateDir = path.join(root, "state");
  const vaultDir = vaultDirForRun(runDir, stateDir);
  fs.mkdirSync(path.join(runDir, "billboard"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "task_spec.md"), "Implement the widget.\n");
  fs.writeFileSync(path.join(runDir, "compiled_brief.md"), "Compiled brief.\n");
  fs.writeFileSync(path.join(runDir, "combined.diff"), "diff --git a/src/a.js b/src/a.js\n+const a = 1;\n");
  const run = {
    version: 1,
    runId: "run_01",
    preset,
    stage,
    status,
    patchCycle,
    maxPatchCycles: 2,
    workers: workers ?? {
      worker_01: { workerId: "worker_01", status: "reported", paths: ["src/a"] },
    },
    compiled: compiled === undefined
      ? {
        at: 1,
        cycle: patchCycle,
        baseRef: "HEAD",
        diffBytes: 43,
        diffSha256: "a".repeat(64),
        discrepancyCount: 0,
        hasTestOutput: false,
      }
      : compiled,
    billboard: billboard ?? {
      cycle: patchCycle,
      unlocked: false,
      unlockedAt: null,
      slots: pendingSlots(),
    },
    verdict: null,
  };
  fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  return { root, runDir, vaultDir, stateDir, readRun: () => JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")) };
}

const validFinding = (overrides = {}) => ({
  location: "src/a.js:12",
  issue: "The new branch skips validation.",
  severity: "blocking",
  evidence: "src/a.js:12 throws TypeError when input is null in failing test 'rejects null'.",
  ...overrides,
});

const submitSlot = (runDir, vaultDir, {
  slot,
  model = `${slot}-model`,
  summary = `${slot} summary`,
  findings = [],
  now = () => 5000,
}) => submitBillboardNote(runDir, { slot, model, summary, findings, now, vaultDir });

const submitAll = (runDir, { vaultDir, now = () => 5000, findingsBySlot = {} } = {}) => {
  for (const slot of BILLBOARD_SLOTS) {
    submitSlot(runDir, vaultDir, { slot, findings: findingsBySlot[slot] ?? [], now });
  }
};

test("exports frozen slot, severity and decision constants", () => {
  assert.deepEqual([...BILLBOARD_SLOTS], ["glm", "qwen", "neon", "opus"]);
  assert.deepEqual(BILLBOARD_FILES, {
    glm: "note_glm.md",
    qwen: "note_qwen.md",
    neon: "note_neon.md",
    opus: "note_opus.md",
  });
  assert.deepEqual([...SEVERITIES], ["blocking", "major", "minor", "nit"]);
  assert.deepEqual([...VERDICT_DECISIONS], ["accept", "reject", "defer"]);
  assert.equal(MAX_PATCH_CYCLES, 2);
  assert.ok(Object.isFrozen(BILLBOARD_SLOTS));
  assert.ok(Object.isFrozen(BILLBOARD_FILES));
  assert.ok(Object.isFrozen(SEVERITIES));
  assert.ok(Object.isFrozen(VERDICT_DECISIONS));
});

test("LOCATION_PATTERN accepts file-line forms with lines >= 1 and rejects vague or unsafe locations", () => {
  for (const value of [
    "src/foo.js:12",
    "src/foo.js:12-24",
    "src/foo.js#L12",
    "src/foo.js#L12-L24",
    "src/foo.js#L12-24",
    "foo.js:1",
  ]) {
    assert.equal(LOCATION_PATTERN.test(value), true, value);
  }
  for (const value of [
    "",
    "   ",
    "src/foo.js",
    "foo.js",
    "src/../foo.js:12",
    "../foo.js:12",
    "/abs/foo.js:12",
    "C:/foo.js:12",
    "C:foo.js:12",
    "src\\foo.js:12",
    "src/foo.js:abc",
    "src/foo.js:0",
    "src/foo.js:0-4",
    "src/foo.js#L0",
    "src/foo.js#L0-L4",
    "src/foo.js#L12-0",
    "src/foo.js:12-",
    "src/foo bar.js:12",
  ]) {
    assert.equal(LOCATION_PATTERN.test(value), false, value);
  }
});

test("validateFinding enforces evidence, severity, concrete locations and increasing line ranges", () => {
  const normalized = validateFinding(validFinding({ location: "  src/a.js#L10-L20  ", issue: "  bad  ", evidence: "  1234567890  " }));
  assert.deepEqual(normalized, {
    location: "src/a.js#L10-L20",
    issue: "bad",
    severity: "blocking",
    evidence: "1234567890",
  });

  const invalidFindings = [
    null,
    {},
    validFinding({ location: "src/a.js" }),
    validFinding({ location: "src/../a.js:12" }),
    validFinding({ location: "/abs/a.js:12" }),
    validFinding({ location: "C:/a.js:12" }),
    validFinding({ location: "src/a.js:0" }),
    validFinding({ location: "src/a.js:0-5" }),
    validFinding({ location: "src/a.js#L0" }),
    validFinding({ location: "src/a.js:24-12" }),
    validFinding({ location: "src/a.js#L24-L12" }),
    validFinding({ location: "src/a.js#L24-12" }),
    validFinding({ location: "   " }),
    validFinding({ issue: "   " }),
    validFinding({ issue: "x".repeat(1001) }),
    validFinding({ severity: "critical" }),
    validFinding({ evidence: "" }),
    validFinding({ evidence: "too short" }),
    validFinding({ evidence: "x".repeat(2001) }),
  ];
  for (const finding of invalidFindings) {
    assert.throws(() => validateFinding(finding), error => error.code === "EVIDENCE_REQUIRED");
  }
});

test("formatBillboardNote writes compact structured Markdown", () => {
  const note = formatBillboardNote({
    slot: "qwen",
    model: "qwen4-max",
    cycle: 1,
    summary: "One blocker found.",
    findings: [validFinding()],
  });
  assert.match(note, /qwen/);
  assert.match(note, /qwen4-max/);
  assert.match(note, /cycle: 1/);
  assert.match(note, /One blocker found\./);
  assert.match(note, /location: src\/a\.js:12/);
  assert.match(note, /issue: The new branch skips validation\./);
  assert.match(note, /severity: blocking/);
  assert.match(note, /evidence: src\/a\.js:12 throws TypeError/);
  assert.match(formatBillboardNote({ slot: "glm", model: "glm-5.4", cycle: 0, summary: "ok", findings: [] }), /No findings\./);
  assert.throws(
    () => formatBillboardNote({ slot: "unknown", model: "x", cycle: 0, summary: "", findings: [] }),
    error => error.code === "INVALID_SLOT",
  );
});

test("readBillboardContext requires high preset, fresh compile and both compiled brief and raw diff", (t) => {
  const { runDir } = createRun(t);
  fs.writeFileSync(path.join(runDir, "billboard", "note_glm.md"), "SECRET NOTE TEXT\n");
  const context = readBillboardContext(runDir);
  assert.equal(context.taskSpec, "Implement the widget.\n");
  assert.equal(context.compiledBrief, "Compiled brief.\n");
  assert.match(context.combinedDiff, /diff --git/);
  assert.equal(Object.hasOwn(context, "notes"), false);
  assert.equal(JSON.stringify(context).includes("SECRET NOTE TEXT"), false);

  fs.writeFileSync(path.join(runDir, "combined.diff"), "   \n");
  assert.throws(() => readBillboardContext(runDir), error => error.code === "DIFF_REQUIRED");
  fs.rmSync(path.join(runDir, "combined.diff"));
  assert.throws(() => readBillboardContext(runDir), error => error.code === "DIFF_REQUIRED");
  fs.writeFileSync(path.join(runDir, "combined.diff"), "diff --git a/a b/a\n");
  fs.writeFileSync(path.join(runDir, "compiled_brief.md"), " \n");
  assert.throws(() => readBillboardContext(runDir), error => error.code === "DIFF_REQUIRED");
  fs.rmSync(path.join(runDir, "compiled_brief.md"));
  assert.throws(() => readBillboardContext(runDir), error => error.code === "DIFF_REQUIRED");
});

test("readBillboardContext enforces high preset, non-escalated run and cycle-bound compile", (t) => {
  const low = createRun(t, { preset: "low" });
  assert.throws(() => readBillboardContext(low.runDir), error => error.code === "PRESET_UNSUPPORTED");
  assert.throws(
    () => submitBillboardNote(low.runDir, { slot: "glm", findings: [], vaultDir: low.vaultDir }),
    error => error.code === "PRESET_UNSUPPORTED",
  );

  const escalated = createRun(t, { status: "escalated" });
  assert.throws(() => readBillboardContext(escalated.runDir), error => error.code === "PATCH_CAP_REACHED");
  assert.throws(
    () => submitBillboardNote(escalated.runDir, { slot: "glm", findings: [], vaultDir: escalated.vaultDir }),
    error => error.code === "PATCH_CAP_REACHED",
  );

  const uncompiled = createRun(t, { compiled: null, stage: "implement" });
  assert.throws(() => readBillboardContext(uncompiled.runDir), error => error.code === "STALE_COMPILE");
  assert.throws(
    () => submitBillboardNote(uncompiled.runDir, { slot: "glm", findings: [], vaultDir: uncompiled.vaultDir }),
    error => error.code === "STALE_COMPILE",
  );

  const stale = createRun(t, { patchCycle: 1, compiled: {
    at: 1,
    cycle: 0,
    baseRef: "HEAD",
    diffBytes: 10,
    diffSha256: "b".repeat(64),
    discrepancyCount: 0,
    hasTestOutput: false,
  } });
  assert.throws(() => readBillboardContext(stale.runDir), error => error.code === "STALE_COMPILE");

  const wrongStage = createRun(t, { stage: "reconcile" });
  assert.throws(() => readBillboardContext(wrongStage.runDir), error => error.code === "STALE_COMPILE");
});

test("submitBillboardNote keeps notes and counts blind in the vault until all four slots lock", (t) => {
  const { runDir, vaultDir, readRun } = createRun(t);
  let clock = 1000;
  const now = () => {
    clock += 100;
    return clock;
  };
  const findingOne = validFinding();
  const findingTwo = validFinding({ location: "src/a.js:20", severity: "nit", issue: "Naming" });
  const first = submitSlot(runDir, vaultDir, {
    slot: "glm",
    model: "glm-5.4",
    summary: "glm review",
    findings: [findingOne, findingTwo],
    now,
  });
  assert.deepEqual(first, {
    slot: "glm",
    locked: true,
    completedCount: 1,
    totalSlots: 4,
    allLocked: false,
    unlocked: false,
  });
  assert.equal(JSON.stringify(first).includes("glm review"), false);
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "note_glm.md")), false);
  assert.match(fs.readFileSync(path.join(vaultDir, "note_glm.md"), "utf8"), /glm review/);
  const slotJson = JSON.parse(fs.readFileSync(path.join(vaultDir, "slot_glm.json"), "utf8"));
  assert.deepEqual(slotJson.findings, [
    { id: "glm-1", sourceSlot: "glm", ...findingOne },
    { id: "glm-2", sourceSlot: "glm", ...findingTwo },
  ]);
  let run = readRun();
  assert.deepEqual(run.billboard.slots.glm, { status: "locked", model: "glm-5.4", submittedAt: 1100 });
  assert.equal(Object.hasOwn(run.billboard.slots.glm, "findingCount"), false);
  assert.equal(Object.hasOwn(run.billboard.slots.glm, "blockingCount"), false);
  assert.equal(Object.hasOwn(run.billboard.slots.glm, "file"), false);
  assert.equal(run.stage, "billboard");

  for (const slot of ["qwen", "neon"]) {
    const result = submitSlot(runDir, vaultDir, {
      slot,
      model: `${slot}-model`,
      summary: `${slot} review`,
      findings: [],
      now,
    });
    assert.equal(result.allLocked, false);
    assert.equal(fs.existsSync(path.join(runDir, "billboard", `note_${slot}.md`)), false);
  }
  const opus = submitSlot(runDir, vaultDir, {
    slot: "opus",
    model: "opus-model",
    summary: "opus review",
    findings: [],
    now,
  });
  assert.equal(opus.allLocked, true);
  assert.equal(opus.unlocked, true);
  for (const slot of BILLBOARD_SLOTS) {
    assert.equal(fs.existsSync(path.join(runDir, "billboard", `note_${slot}.md`)), true);
  }
  run = readRun();
  assert.equal(run.billboard.unlocked, true);
  assert.equal(run.stage, "reconcile");
  assert.ok(run.billboard.unlockedAt > 0);
  assert.equal(run.billboard.slots.glm.file, "billboard/note_glm.md");
  assert.equal(run.billboard.slots.glm.findingCount, 2);
  assert.equal(run.billboard.slots.glm.blockingCount, 1);
  assert.throws(
    () => submitSlot(runDir, vaultDir, { slot: "glm", model: "x", summary: "again", findings: [], now }),
    error => error.code === "SLOT_LOCKED",
  );
});

test("submitBillboardNote refuses invalid slots, missing context and invalid findings without touching disk", (t) => {
  const { runDir, vaultDir, readRun } = createRun(t);
  assert.throws(
    () => submitBillboardNote(runDir, { slot: "nope", model: "x", summary: "", findings: [], vaultDir }),
    error => error.code === "INVALID_SLOT",
  );
  assert.throws(
    () => submitBillboardNote(runDir, {
      slot: "glm",
      model: "glm-5.4",
      summary: "bad finding",
      findings: [validFinding({ evidence: "short" })],
      vaultDir,
    }),
    error => error.code === "EVIDENCE_REQUIRED",
  );
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "note_glm.md")), false);
  assert.equal(fs.existsSync(path.join(vaultDir, "note_glm.md")), false);
  assert.equal(readRun().billboard.slots.glm.status, "pending");

  fs.writeFileSync(path.join(runDir, "combined.diff"), " \n");
  assert.throws(
    () => submitBillboardNote(runDir, { slot: "glm", model: "glm-5.4", summary: "", findings: [], vaultDir }),
    error => error.code === "DIFF_REQUIRED",
  );
});

test("readBillboardNotes stays blind until all four slots are locked and materialized", (t) => {
  const { runDir, vaultDir, readRun } = createRun(t);
  submitSlot(runDir, vaultDir, {
    slot: "glm",
    model: "glm-5.4",
    summary: "only glm",
    findings: [],
    now: () => 1000,
  });
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "note_glm.md")), false);
  assert.equal(fs.existsSync(path.join(vaultDir, "note_glm.md")), true);
  assert.throws(
    () => readBillboardNotes(runDir, { vaultDir }),
    error => {
      assert.equal(error.code, "BILLBOARD_BLIND");
      assert.deepEqual(error.pendingSlots, ["qwen", "neon", "opus"]);
      assert.match(error.message, /qwen, neon, opus/);
      assert.equal(error.message.includes("glm"), false);
      return true;
    },
  );
  fs.writeFileSync(path.join(runDir, "billboard", "note_qwen.md"), "early secret");
  assert.throws(() => readBillboardNotes(runDir, { vaultDir }), error => error.code === "BILLBOARD_BLIND");

  for (const slot of ["qwen", "neon", "opus"]) {
    submitSlot(runDir, vaultDir, {
      slot,
      model: `${slot}-model`,
      summary: `${slot} summary`,
      findings: [],
      now: () => 5000,
    });
  }
  fs.rmSync(path.join(runDir, "billboard", "note_neon.md"));
  assert.throws(
    () => readBillboardNotes(runDir, { vaultDir }),
    error => {
      assert.equal(error.code, "BILLBOARD_BLIND");
      assert.deepEqual(error.pendingSlots, ["neon"]);
      return true;
    },
  );

  const current = readRun();
  assert.equal(current.billboard.unlocked, true);
  assert.throws(() => readBillboardNotes(runDir, { vaultDir }), error => error.code === "BILLBOARD_BLIND");
});

test("readBillboardNotes returns all notes, context and authoritative findings after unlock", (t) => {
  const { runDir, vaultDir } = createRun(t);
  const glmFinding = validFinding();
  const opusFinding = validFinding({ location: "src/a.js:30", severity: "minor", issue: "Minor issue" });
  submitAll(runDir, {
    vaultDir,
    now: () => 5000,
    findingsBySlot: {
      glm: [glmFinding],
      opus: [opusFinding],
    },
  });
  fs.writeFileSync(path.join(runDir, "billboard", "note_glm.md"), "GLM note body\n");
  const bundle = readBillboardNotes(runDir, { vaultDir });
  assert.equal(bundle.cycle, 0);
  assert.equal(typeof bundle.unlockedAt, "number");
  assert.deepEqual(Object.keys(bundle.notes).sort(), [...BILLBOARD_SLOTS].sort());
  assert.equal(bundle.notes.glm, "GLM note body\n");
  assert.match(bundle.notes.qwen, /qwen summary/);
  assert.match(bundle.context.combinedDiff, /diff --git/);
  assert.deepEqual(bundle.findings, [
    { id: "glm-1", sourceSlot: "glm", ...glmFinding },
    { id: "opus-1", sourceSlot: "opus", ...opusFinding },
  ]);
});

test("submitFinalVerdict requires unlock and rejects unknown, duplicate or malformed decisions", (t) => {
  const { runDir, vaultDir, readRun } = createRun(t);
  assert.throws(
    () => submitFinalVerdict(runDir, { summary: "no", decisions: [], approvePush: false, vaultDir }),
    error => error.code === "BILLBOARD_BLIND",
  );
  submitAll(runDir, {
    vaultDir,
    findingsBySlot: { glm: [validFinding()] },
  });
  assert.throws(
    () => submitFinalVerdict(runDir, { summary: "bad shape", decisions: "nope", vaultDir }),
    error => error.code === "INVALID_DECISION",
  );
  assert.throws(
    () => submitFinalVerdict(runDir, {
      summary: "bad decision",
      decisions: [{ id: "glm-1", decision: "maybe", rationale: "x", hasEvidence: true }],
      vaultDir,
    }),
    error => error.code === "INVALID_DECISION",
  );
  assert.throws(
    () => submitFinalVerdict(runDir, {
      summary: "unknown id",
      decisions: [{ id: "f1", severity: "blocking", decision: "reject", rationale: "no", hasEvidence: true }],
      vaultDir,
    }),
    error => error.code === "INVALID_DECISION",
  );
  assert.throws(
    () => submitFinalVerdict(runDir, {
      summary: "duplicate id",
      decisions: [
        { id: "glm-1", decision: "reject", rationale: "no", hasEvidence: true },
        { id: "glm-1", decision: "reject", rationale: "again", hasEvidence: true },
      ],
      vaultDir,
    }),
    error => error.code === "INVALID_DECISION",
  );
  assert.throws(
    () => submitFinalVerdict(runDir, {
      summary: "no id",
      decisions: [{ decision: "reject", rationale: "no", hasEvidence: true }],
      vaultDir,
    }),
    error => error.code === "INVALID_DECISION",
  );
  assert.equal(readRun().verdict, null);

  readRun();
  const runFile = path.join(runDir, "run.json");
  const escalated = JSON.parse(fs.readFileSync(runFile, "utf8"));
  escalated.status = "escalated";
  escalated.stage = "escalated";
  fs.writeFileSync(runFile, `${JSON.stringify(escalated, null, 2)}\n`);
  assert.throws(
    () => submitFinalVerdict(runDir, { summary: "escalated", decisions: [], approvePush: false, vaultDir }),
    error => error.code === "PATCH_CAP_REACHED",
  );
});

test("submitFinalVerdict uses authoritative severity, refuses unresolved blockers and allows clean push", (t) => {
  const { runDir, vaultDir, readRun } = createRun(t);
  submitAll(runDir, {
    vaultDir,
    findingsBySlot: {
      glm: [validFinding({ severity: "blocking" })],
      qwen: [validFinding({ location: "src/a.js:14", severity: "blocking" })],
      opus: [validFinding({ location: "src/a.js:16", severity: "minor" })],
    },
  });

  // Caller tries to downgrade a blocking finding to minor and accept it.
  assert.throws(
    () => submitFinalVerdict(runDir, {
      summary: "ship?",
      decisions: [
        { id: "glm-1", severity: "minor", decision: "accept", rationale: "minor really", hasEvidence: true },
        { id: "qwen-1", decision: "reject", rationale: "not real", hasEvidence: true },
      ],
      approvePush: true,
      vaultDir,
      now: () => 9000,
    }),
    error => {
      assert.equal(error.code, "BLOCKERS_REMAIN");
      return true;
    },
  );
  assert.equal(readRun().verdict, null);

  // Omitting a blocking finding is refused.
  assert.throws(
    () => submitFinalVerdict(runDir, {
      summary: "omitted blocker",
      decisions: [{ id: "glm-1", decision: "reject", rationale: "fixed", hasEvidence: true }],
      approvePush: true,
      vaultDir,
    }),
    error => {
      assert.equal(error.code, "BLOCKERS_REMAIN");
      assert.deepEqual(error.unresolvedBlockers, ["qwen-1"]);
      return true;
    },
  );

  // Deferring or rejecting with an empty rationale still leaves a blocker.
  for (const qwenDecision of [
    { id: "qwen-1", decision: "defer", rationale: "later", hasEvidence: true },
    { id: "qwen-1", decision: "reject", rationale: "   ", hasEvidence: true },
  ]) {
    assert.throws(
      () => submitFinalVerdict(runDir, {
        summary: "still blocked",
        decisions: [
          { id: "glm-1", decision: "reject", rationale: "fixed", hasEvidence: true },
          qwenDecision,
        ],
        approvePush: true,
        vaultDir,
      }),
      error => error.code === "BLOCKERS_REMAIN",
    );
  }

  const verdict = submitFinalVerdict(runDir, {
    summary: "Fix the blocker first.",
    decisions: [
      { id: "glm-1", severity: "minor", decision: "accept", rationale: "confirmed", hasEvidence: true },
      { id: "qwen-1", decision: "reject", rationale: "not real", hasEvidence: true },
      { id: "opus-1", decision: "accept", rationale: "ok", hasEvidence: true },
    ],
    approvePush: false,
    vaultDir,
    now: () => 9000,
  });
  assert.equal(verdict.summary, "Fix the blocker first.");
  assert.equal(verdict.approvePush, false);
  assert.equal(verdict.acceptedBlockers, 1);
  assert.equal(verdict.autoDroppedNits, 0);
  assert.deepEqual(verdict.counts, { accept: 2, reject: 1, defer: 0 });
  assert.equal(verdict.submittedAt, 9000);
  const run = readRun();
  assert.equal(run.stage, "reconcile");
  assert.equal(run.status, "active");
  assert.deepEqual(run.verdict, verdict);
  const markdown = fs.readFileSync(path.join(runDir, "billboard", "final_verdict.md"), "utf8");
  const glmBlock = markdown.slice(markdown.indexOf("id: glm-1"), markdown.indexOf("id: qwen-1"));
  assert.match(glmBlock, /severity: blocking/);
  assert.doesNotMatch(glmBlock, /severity: minor/);

  const approved = submitFinalVerdict(runDir, {
    summary: "All clear.",
    decisions: [
      { id: "glm-1", decision: "reject", rationale: "verified fixed", hasEvidence: true },
      { id: "qwen-1", decision: "reject", rationale: "false alarm", hasEvidence: true },
      { id: "opus-1", decision: "accept", rationale: "fine", hasEvidence: true },
    ],
    approvePush: true,
    vaultDir,
    now: () => 12000,
  });
  assert.equal(approved.acceptedBlockers, 0);
  assert.equal(approved.approvePush, true);
  assert.deepEqual(approved.counts, { accept: 1, reject: 2, defer: 0 });
  const finalRun = readRun();
  assert.equal(finalRun.stage, "ready_to_push");
  assert.equal(finalRun.status, "completed");
});

test("submitFinalVerdict auto-drops nits whenever hasEvidence is omitted or rationale is empty", (t) => {
  const { runDir, vaultDir } = createRun(t);
  submitAll(runDir, {
    vaultDir,
    findingsBySlot: {
      glm: [
        validFinding({ severity: "nit", issue: "Naming one" }),
        validFinding({ location: "src/a.js:14", severity: "nit", issue: "Naming two" }),
        validFinding({ location: "src/a.js:16", severity: "nit", issue: "Proven nit" }),
      ],
    },
  });
  const verdict = submitFinalVerdict(runDir, {
    summary: "Nits handled.",
    decisions: [
      { id: "glm-1", decision: "accept", rationale: "looks fine" },
      { id: "glm-2", decision: "accept", rationale: "   ", hasEvidence: true },
      { id: "glm-3", decision: "accept", rationale: "proven", hasEvidence: true },
    ],
    approvePush: false,
    vaultDir,
    now: () => 9500,
  });
  assert.equal(verdict.autoDroppedNits, 2);
  assert.deepEqual(verdict.counts, { accept: 1, reject: 2, defer: 0 });
  const markdown = fs.readFileSync(path.join(runDir, "billboard", "final_verdict.md"), "utf8");
  assert.match(markdown, /autoDropped: true/);
  assert.match(markdown, /autoDropped: false/);
  assert.match(markdown, /decision: reject/);
  assert.match(markdown, /decision: accept/);
});

test("startPatchCycle archives cycle artifacts, resets state, enforces high preset and is irreversible", (t) => {
  const { runDir, vaultDir, readRun } = createRun(t, {
    workers: {
      worker_01: { workerId: "worker_01", status: "reported", paths: ["src/a"] },
      worker_02: { workerId: "worker_02", status: "reported", paths: ["src/b"] },
      worker_03: { workerId: "worker_03", status: "unassigned", paths: [] },
    },
  });
  submitAll(runDir, {
    vaultDir,
    now: () => 5000,
    findingsBySlot: { glm: [validFinding({ severity: "blocking" })] },
  });
  submitFinalVerdict(runDir, {
    summary: "Patch needed",
    decisions: [{ id: "glm-1", decision: "accept", rationale: "fix it", hasEvidence: true }],
    approvePush: false,
    vaultDir,
    now: () => 6000,
  });

  const first = startPatchCycle(runDir, {
    reason: "blocking fixes",
    blockers: ["src/a.js:12"],
    now: () => 7000,
  });
  assert.equal(first.patchCycle, 1);
  assert.equal(first.stage, "implement");
  assert.equal(first.status, "active");
  assert.equal(first.archivedTo, "billboard/cycle_0");
  for (const name of ["combined.diff", "compiled_brief.md", "note_glm.md", "note_qwen.md", "note_neon.md", "note_opus.md", "final_verdict.md"]) {
    assert.ok(first.archivedFiles.includes(name), name);
    assert.equal(fs.existsSync(path.join(runDir, "billboard", "cycle_0", name)), true);
  }
  assert.equal(fs.existsSync(path.join(runDir, "combined.diff")), false);
  assert.equal(fs.existsSync(path.join(runDir, "compiled_brief.md")), false);
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "note_glm.md")), false);
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "final_verdict.md")), false);
  let run = readRun();
  assert.equal(run.patchCycle, 1);
  assert.equal(run.stage, "implement");
  assert.equal(run.compiled, null);
  assert.equal(run.verdict, null);
  assert.equal(run.billboard.unlocked, false);
  assert.deepEqual(run.billboard.slots.glm, { status: "pending", model: "", submittedAt: null });
  assert.equal(run.workers.worker_01.status, "pending");
  assert.equal(run.workers.worker_02.status, "pending");
  assert.equal(run.workers.worker_03.status, "unassigned", "a slot the plan never used stays unused");
  assert.throws(() => readBillboardContext(runDir), error => error.code === "STALE_COMPILE");
  assert.throws(
    () => submitBillboardNote(runDir, { slot: "glm", findings: [], vaultDir }),
    error => error.code === "STALE_COMPILE",
  );

  const second = startPatchCycle(runDir, { reason: "second pass", blockers: [], now: () => 8000 });
  assert.equal(second.patchCycle, 2);
  assert.equal(second.archivedTo, "billboard/cycle_1");

  assert.throws(
    () => startPatchCycle(runDir, {
      reason: "still broken",
      blockers: ["src/a.js:12", "src/b.js:3"],
      now: () => 9000,
    }),
    error => {
      assert.equal(error.code, "PATCH_CAP_REACHED");
      assert.deepEqual(error.remainingBlockers, ["src/a.js:12", "src/b.js:3"]);
      return true;
    },
  );
  run = readRun();
  assert.equal(run.patchCycle, 2);
  assert.equal(run.status, "escalated");
  assert.equal(run.stage, "escalated");
  assert.equal(run.escalatedAt, 9000);
  assert.equal(run.escalationReason, "still broken");
  assert.deepEqual(run.remainingBlockers, ["src/a.js:12", "src/b.js:3"]);

  // A second call after escalation is refused and preserves the original escalation record.
  assert.throws(
    () => startPatchCycle(runDir, {
      reason: "overwrite attempt",
      blockers: ["src/other.js:1"],
      now: () => 9999,
    }),
    error => error.code === "PATCH_CAP_REACHED",
  );
  const after = readRun();
  assert.equal(after.status, "escalated");
  assert.equal(after.escalatedAt, 9000);
  assert.equal(after.escalationReason, "still broken");
  assert.deepEqual(after.remainingBlockers, ["src/a.js:12", "src/b.js:3"]);

  const low = createRun(t, { preset: "low" });
  assert.throws(
    () => startPatchCycle(low.runDir, { reason: "low", now: () => 1000 }),
    error => error.code === "PRESET_UNSUPPORTED",
  );
});
