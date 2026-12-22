import test from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { damageJson, damageText, forRounds } from "../../dev/generated-input.js";
import { collectComputerStats, formatComputerStats } from "./computer.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (offsetMs) => new Date(NOW - offsetMs).toISOString();

const MARKERS = Object.freeze({
  prompt: "PRIV_PROMPT_5d1a",
  arg: "PRIV_ARG_6e2b",
  path: "PRIV_PATH_7f3c",
  answer: "PRIV_ANSWER_8a4d",
  id: "PRIV_ID_9b5e",
  session: "PRIV_SESSION_0c6f",
  tool: "PRIV_TOOL_1d70",
});
const FORBIDDEN_TEXT = [
  ...Object.values(MARKERS),
  ".claude",
  ".codex",
  ".gemini",
  ".dsh",
  "transcript",
  "rollout",
  "session.v4",
];
const DAMAGE_KINDS = ["text", "json", "cut", "long", "empty", "utf16", "folder", "binary"];
const MAX_BASE_LINE_BYTES = 1000;

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "agent-hub-chat-logs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function linesText(lines) {
  return lines.length === 0 ? "" : lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
}

function writeLog(filePath, content, mtimeMs) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  const date = new Date(mtimeMs);
  utimesSync(filePath, date, date);
}

function snapshotTree(root) {
  const entries = [];
  const visit = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const full = join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        entries.push(`d ${relative}`);
        visit(full, relative);
      } else if (stat.isFile()) {
        entries.push(`f ${relative} ${stat.size} ${stat.mtimeMs} ${readFileSync(full).toString("base64")}`);
      } else {
        entries.push(`o ${relative}`);
      }
    }
  };
  visit(root, "");
  return entries;
}

function baseModels() {
  const M = MARKERS;
  const claudeLines = [
    JSON.stringify({
      type: "user",
      timestamp: iso(2 * HOUR),
      message: { content: [{ type: "tool_result", tool_use_id: `c1-${M.id}`, content: `answer ${M.answer}` }] },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: iso(2 * HOUR),
      message: {
        content: [
          { type: "text", text: `prompt ${M.prompt}` },
          { type: "thinking", thinking: `answer ${M.answer}` },
          { type: "tool_use", id: `c1-${M.id}`, name: "mcp__agent-hub__find_files", input: { query: `arg ${M.arg}`, path: M.path } },
          { type: "tool_use", id: `c2-${M.id}`, name: "Bash", input: { command: `arg ${M.arg}` } },
          { type: "tool_use", id: `c3-${M.id}`, name: `mystery_${M.tool}`, input: {} },
        ],
      },
    }),
  ];
  const codexLines = [
    JSON.stringify({
      timestamp: iso(2 * HOUR),
      type: "response_item",
      payload: {
        type: "function_call",
        name: "mcp__agent-hub__find_files",
        call_id: `k1-${M.id}`,
        arguments: JSON.stringify({ query: `arg ${M.arg}`, path: M.path }),
      },
    }),
    JSON.stringify({
      timestamp: iso(2 * HOUR),
      type: "response_item",
      payload: { type: "function_call", name: "Bash", call_id: `k2-${M.id}`, arguments: JSON.stringify({ command: `arg ${M.arg}` }) },
    }),
    JSON.stringify({
      timestamp: iso(2 * HOUR),
      type: "response_item",
      payload: { type: "function_call", name: `mystery_${M.tool}`, call_id: `k3-${M.id}` },
    }),
    JSON.stringify({ timestamp: iso(2 * HOUR), type: "response_item", payload: { type: "reasoning", summary: `answer ${M.answer}` } }),
  ];
  const antigravityLines = [
    JSON.stringify({
      step_index: 0,
      type: "agent_response",
      created_at: iso(2 * HOUR),
      text: `prompt ${M.prompt} answer ${M.answer}`,
    }),
    JSON.stringify({
      step_index: 1,
      type: "tool_call",
      created_at: iso(2 * HOUR),
      tool_calls: [
        { name: "mcp__agent-hub__find_files", args: { query: `arg ${M.arg}`, path: M.path } },
        { name: "Read", args: { path: `path ${M.path}` } },
        { name: `mystery_${M.tool}`, args: {} },
      ],
    }),
  ];
  const deepseekFrames = [
    [
      JSON.stringify({ type: "thinking", seq: 0, time: NOW - 2 * HOUR, data: { text: `prompt ${M.prompt} answer ${M.answer}` } }),
      JSON.stringify({
        type: "tool/call",
        seq: 1,
        time: NOW - 2 * HOUR,
        data: { callId: `d1-${M.id}`, name: "mcp__agent-hub__hybrid_search", args: { query: `arg ${M.arg}`, session: M.session } },
      }),
    ],
    [
      JSON.stringify({
        type: "tool/call",
        seq: 2,
        time: NOW - 2 * HOUR,
        data: { callId: `d2-${M.id}`, name: "Read", args: { path: `path ${M.path}` } },
      }),
      JSON.stringify({ type: "tool/call", seq: 3, time: NOW - 2 * HOUR, data: { callId: `d3-${M.id}`, name: `mystery_${M.tool}`, args: {} } }),
    ],
  ];
  return [
    {
      app: "claude",
      kind: "text",
      mtimeMs: NOW - 10 * 60 * 1000,
      lines: claudeLines,
      pathFor: (home) => join(home, ".claude", "projects", `proj-${M.path}`, `chat-${M.path}.jsonl`),
    },
    {
      app: "codex",
      kind: "text",
      mtimeMs: NOW - 10 * 60 * 1000,
      lines: codexLines,
      pathFor: (home) => join(home, ".codex", "sessions", "2026", "12", "22", `rollout-${M.path}.jsonl`),
    },
    {
      app: "antigravity",
      kind: "text",
      mtimeMs: NOW - 10 * 60 * 1000,
      lines: antigravityLines,
      pathFor: (home) =>
        join(home, ".gemini", "antigravity-cli", "brain", `brain-${M.path}`, ".system_generated", "logs", "transcript.jsonl"),
    },
    {
      app: "deepseek",
      kind: "zstd",
      mtimeMs: NOW - 10 * 60 * 1000,
      frames: deepseekFrames,
      pathFor: (home) => join(home, ".dsh", "sessions", `folder-${M.session}`, `session-${M.session}`, "session.v4.jsonl.zstd"),
    },
  ];
}

function bufferFor(model) {
  if (model.kind === "zstd") {
    return Buffer.concat(model.frames.map((lines) => zstdCompressSync(Buffer.from(linesText(lines), "utf8"))));
  }
  return Buffer.from(linesText(model.lines), "utf8");
}

function cloneModel(model) {
  const copy = { ...model };
  if (model.kind === "zstd") copy.frames = model.frames.map((lines) => [...lines]);
  else copy.lines = [...model.lines];
  return copy;
}

function pickLines(random, model) {
  return model.kind === "zstd" ? model.frames[random.int(model.frames.length)] : model.lines;
}

function randomLimits(random) {
  return {
    filesPerApp: random.pick([1, 2, 10]),
    bytesPerApp: random.pick([32 * 1024, 1024 * 1024]),
    bytesPerFile: random.pick([16 * 1024, 256 * 1024, 1024 * 1024]),
    decompressedBytesPerFile: random.pick([1024, 4096, 1024 * 1024]),
    maxLineBytes: random.pick([1024, 4096]),
    totalTimeMs: 30_000,
    dedupeIds: random.pick([1, 2, 16, 65_536]),
  };
}

function makeDamagePlan(random, model, damageKind, limits) {
  const basePlan = { pathFor: model.pathFor, mtimeMs: model.mtimeMs };
  if (damageKind === "folder") return { ...basePlan, kind: "folder" };
  if (damageKind === "empty") return { ...basePlan, kind: "bytes", buffer: Buffer.alloc(0) };
  if (damageKind === "utf16") {
    // A UTF-16 file is not valid UTF-8 JSON or zstd input.
    return { ...basePlan, kind: "bytes", buffer: Buffer.from(`\ufeffprompt ${MARKERS.prompt} answer ${MARKERS.answer}`, "utf16le") };
  }
  const copy = cloneModel(model);
  if (damageKind === "text") {
    const lines = pickLines(random, copy);
    const index = random.int(lines.length);
    lines[index] = damageText(random, lines[index]);
  } else if (damageKind === "json") {
    const lines = pickLines(random, copy);
    const index = random.int(lines.length);
    let value;
    try {
      value = JSON.parse(lines[index]);
    } catch {
      value = { value: lines[index] };
    }
    const damaged = JSON.stringify(damageJson(random, value));
    lines[index] = damaged === undefined ? "null" : damaged;
  } else if (damageKind === "long") {
    const padLength = limits.maxLineBytes + 10 + random.int(200);
    const longLine = JSON.stringify({
      type: "assistant",
      timestamp: iso(HOUR),
      message: {
        content: [
          {
            type: "tool_use",
            id: `long-${MARKERS.id}`,
            name: "Bash",
            input: { query: `${MARKERS.arg}${"x".repeat(padLength)}` },
          },
        ],
      },
    });
    if (copy.kind === "zstd") copy.frames.push([longLine]);
    else copy.lines.push(longLine);
  } else if (damageKind === "cut") {
    const bytes = bufferFor(copy);
    const cut = bytes.length === 0 ? 0 : random.int(bytes.length + 1);
    return { ...basePlan, kind: "bytes", buffer: bytes.subarray(0, cut) };
  } else if (damageKind === "binary") {
    const bytes = bufferFor(copy);
    if (copy.kind === "zstd" && bytes.length > 0) {
      const corrupted = Buffer.from(bytes);
      for (let step = 0; step < 1 + random.int(3); step += 1) {
        corrupted[random.int(corrupted.length)] ^= 1 + random.int(255);
      }
      return { ...basePlan, kind: "bytes", buffer: corrupted };
    }
    const noise = Buffer.alloc(16 + random.int(200));
    for (let index = 0; index < noise.length; index += 1) noise[index] = random.int(256);
    return { ...basePlan, kind: "bytes", buffer: noise };
  } else {
    throw new Error(`Unknown damage kind ${damageKind}`);
  }
  return { ...basePlan, kind: "bytes", buffer: bufferFor(copy) };
}

function writePlan(home, plan) {
  const filePath = plan.pathFor(home);
  if (plan.kind === "folder") {
    rmSync(filePath, { recursive: true, force: true });
    mkdirSync(filePath, { recursive: true });
    return;
  }
  writeLog(filePath, plan.buffer, plan.mtimeMs);
}

function assertCount(value, label) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, `${label} must be a non-negative whole number, got ${String(value)}`);
}

function checkReport(report, limits, home) {
  assert.equal(report.version, 1);
  assert.equal(report.since, "7d");
  assert.equal(report.sinceMs, NOW - 7 * DAY);
  assert.equal(report.generatedAt, new Date(NOW).toISOString());
  assert.deepEqual(
    report.harnesses.map((harness) => harness.id),
    ["claude", "codex", "antigravity", "deepseek"],
  );
  const sum = { hub: 0, other: 0, unknown: 0 };
  for (const harness of report.harnesses) {
    assert.ok(["ok", "partial", "missing"].includes(harness.status));
    assertCount(harness.chats, `${harness.id}.chats`);
    assertCount(harness.files, `${harness.id}.files`);
    assert.ok(harness.chats <= harness.files, `${harness.id}: chats must not exceed files`);
    assert.ok(harness.chats <= Math.min(harness.files, limits.filesPerApp), `${harness.id}: filesPerApp limit kept`);
    for (const key of ["hub", "other", "unknown"]) {
      assertCount(harness.toolCalls[key], `${harness.id}.toolCalls.${key}`);
      sum[key] += harness.toolCalls[key];
    }
    assert.deepEqual(Object.keys(harness.toolCalls).sort(), ["hub", "other", "unknown"]);
    for (const key of ["tooLarge", "unreadable", "notReached"]) assertCount(harness.skipped[key], `${harness.id}.skipped.${key}`);
    assert.notEqual(harness.status, "missing", `${harness.id}: base folders exist in every fuzz round`);
    const skipped = harness.skipped.tooLarge + harness.skipped.unreadable + harness.skipped.notReached;
    assert.equal(harness.status, skipped > 0 ? "partial" : "ok", `${harness.id}: status from skipped counters`);
  }
  assert.deepEqual(report.totals, sum);
  assert.equal(
    report.limited,
    report.harnesses.some((harness) => harness.skipped.tooLarge > 0 || harness.skipped.notReached > 0),
    "limited is true exactly when tooLarge or notReached is positive",
  );
  const serialized = JSON.stringify(report);
  const text = formatComputerStats(report);
  for (const forbidden of [...FORBIDDEN_TEXT, home]) {
    assert.equal(serialized.includes(forbidden), false, `report leaked ${forbidden}`);
    assert.equal(text.includes(forbidden), false, `formatted text leaked ${forbidden}`);
  }
}

test("fuzz: damaged logs of all four apps keep counters valid, limits kept, no markers leaked and files unchanged", async (t) => {
  const root = makeRoot(t);
  const models = baseModels();
  const home = join(root, "home");

  // The fixture itself must be valid and contain every marker before it is damaged.
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  for (const model of models) writeLog(model.pathFor(home), bufferFor(model), model.mtimeMs);
  const fixtureText = JSON.stringify(
    models.map((model) => ({ lines: model.lines, frames: model.frames })),
  );
  for (const marker of Object.values(MARKERS)) assert.ok(fixtureText.includes(marker), `fixture contains ${marker}`);
  for (const model of models) {
    const lines = model.kind === "zstd" ? model.frames.flat() : model.lines;
    for (const line of lines) {
      assert.ok(Buffer.byteLength(line) < MAX_BASE_LINE_BYTES, `${model.app} base line must stay below ${MAX_BASE_LINE_BYTES} bytes`);
    }
  }
  const baseReport = await collectComputerStats({ home, env: {}, since: "7d", now: NOW });
  assert.deepEqual(baseReport.totals, { hub: 4, other: 4, unknown: 4 });
  for (const harness of baseReport.harnesses) {
    assert.deepEqual(harness.toolCalls, { hub: 1, other: 1, unknown: 1 });
    assert.equal(harness.chats, 1);
    assert.equal(harness.files, 1);
    assert.equal(harness.status, "ok");
  }

  let rounds = 0;
  let deepRounds = 0;
  await forRounds(8, async (random, round) => {
    rounds += 1;
    // Two different apps are damaged per round with a different damage kind each round;
    // every app and every damage kind is covered in the default run.
    const damageKind = DAMAGE_KINDS[round % DAMAGE_KINDS.length];
    const targets = [0, 1].map((offset) => ({
      model: models[(round + offset) % models.length],
      damageKind,
    }));
    const limits = randomLimits(random);

    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const damagedApps = new Set(targets.map((target) => target.model.app));
    for (const other of models) {
      if (!damagedApps.has(other.app)) writeLog(other.pathFor(home), bufferFor(other), other.mtimeMs);
    }
    const plans = targets.map((target) => ({
      ...target,
      plan: makeDamagePlan(random, target.model, target.damageKind, limits),
    }));
    for (const target of plans) writePlan(home, target.plan);

    const before = snapshotTree(home);
    const report = await collectComputerStats({ home, env: {}, since: "7d", now: NOW, limits });
    assert.deepEqual(
      snapshotTree(home),
      before,
      `round ${round} (${plans.map((target) => `${target.model.app}/${target.damageKind}`).join(", ")}) changed the log files`,
    );
    checkReport(report, limits, home);

    for (const { model, damageKind } of plans) {
      const target = report.harnesses.find((harness) => harness.id === model.app);
      assert.ok(target, `round ${round}: harness ${model.app} is present`);
      if (damageKind === "long") {
        assert.ok(target.skipped.tooLarge >= 1, `round ${round}: the oversized line is counted in skipped.tooLarge`);
        assert.deepEqual(target.toolCalls, { hub: 1, other: 1, unknown: 1 }, `round ${round}: lines around the oversized line still count`);
      } else if (damageKind === "empty") {
        assert.equal(target.files, 1);
        assert.equal(target.chats, 1);
        assert.deepEqual(target.toolCalls, { hub: 0, other: 0, unknown: 0 });
        assert.deepEqual(target.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
        assert.equal(target.status, "ok");
      } else if (damageKind === "folder") {
        assert.equal(target.files, 0);
        assert.equal(target.chats, 0);
        assert.deepEqual(target.toolCalls, { hub: 0, other: 0, unknown: 0 });
        assert.deepEqual(target.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
        assert.equal(target.status, "ok");
      }
    }

    const total = report.totals.hub + report.totals.other + report.totals.unknown;
    if (total > 0) deepRounds += 1;
  });
  // Every generated round has three untouched valid logs, so every round reached the counting code.
  assert.equal(deepRounds, rounds, "all generated rounds reached deep log parsing and counting");
  assert.ok(rounds === 0 || deepRounds >= 1, "at least one generated input reached the counting code");
});