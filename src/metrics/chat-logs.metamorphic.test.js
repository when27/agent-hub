import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { damageJson, damageText, forRounds } from "../../dev/generated-input.js";
import { collectComputerStats } from "./computer.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (offsetMs) => new Date(NOW - offsetMs).toISOString();
const APPS = ["claude", "codex", "antigravity", "deepseek"];
const TOOL_NAMES = Object.freeze({
  hub: "mcp__agent-hub__find_files",
  other: "Bash",
  unknown: "mystery_tool",
});

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "agent-hub-chat-logs-meta-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFreshDir(root, name) {
  const dir = join(root, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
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

function appPath(home, app) {
  if (app === "claude") return join(home, ".claude", "projects", "p", "chat.jsonl");
  if (app === "codex") return join(home, ".codex", "sessions", "2026", "12", "22", "rollout-p.jsonl");
  if (app === "antigravity") {
    return join(home, ".gemini", "antigravity-cli", "brain", "conv", ".system_generated", "logs", "transcript.jsonl");
  }
  return join(home, ".dsh", "sessions", "f", "s", "session.v4.jsonl.zstd");
}

function writeLines(home, app, lines, mtimeMs = NOW - HOUR) {
  const text = linesText(lines);
  const buffer = app === "deepseek" ? zstdCompressSync(Buffer.from(text, "utf8")) : Buffer.from(text, "utf8");
  writeLog(appPath(home, app), buffer, mtimeMs);
}

function collect(home, options = {}) {
  return collectComputerStats({ home, env: {}, since: "7d", now: NOW, ...options });
}

function harnessById(report, id) {
  return report.harnesses.find((harness) => harness.id === id);
}

function callTotal(harness) {
  return harness.toolCalls.hub + harness.toolCalls.other + harness.toolCalls.unknown;
}

function totalsTotal(totals) {
  return totals.hub + totals.other + totals.unknown;
}

function buildLine(app, spec) {
  const {
    id = `id-${spec.seq ?? 0}`,
    name = TOOL_NAMES.other,
    padding = 0,
    offsetMs = HOUR,
    omitTime = false,
    stepIndex = spec.seq ?? 0,
    seq = spec.seq ?? 0,
  } = spec;
  const input = padding > 0 ? { query: "x".repeat(padding) } : {};
  if (app === "claude") {
    const entry = { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } };
    if (!omitTime) entry.timestamp = iso(offsetMs);
    return JSON.stringify(entry);
  }
  if (app === "codex") {
    const payload = { type: "function_call", name, call_id: id };
    if (padding > 0) payload.arguments = JSON.stringify({ command: "x".repeat(padding) });
    const entry = { type: "response_item", payload };
    if (!omitTime) entry.timestamp = iso(offsetMs);
    return JSON.stringify(entry);
  }
  if (app === "antigravity") {
    const entry = { step_index: stepIndex, type: "tool_call", tool_calls: [{ name, args: input }] };
    if (!omitTime) entry.created_at = iso(offsetMs);
    return JSON.stringify(entry);
  }
  const entry = { type: "tool/call", seq, data: { callId: id, name, args: input } };
  if (!omitTime) entry.time = NOW - offsetMs;
  return JSON.stringify(entry);
}

function codexMcpEndLine(callId, offsetMs = HOUR) {
  return JSON.stringify({
    timestamp: iso(offsetMs),
    type: "event_msg",
    payload: {
      type: "mcp_tool_call_end",
      call_id: callId,
      invocation: { server: "agent-hub", tool: "find_files" },
    },
  });
}

test("metamorphic: a damaged or oversized line never changes the counts of the other lines", async (t) => {
  const root = makeRoot(t);
  const variants = ["text", "json", "oversize"];
  let rounds = 0;
  let deepRounds = 0;
  await forRounds(12, async (random, round) => {
    rounds += 1;
    const app = APPS[round % APPS.length];
    const variant = variants[Math.floor(round / APPS.length) % variants.length];
    const prefix = `r${round}`;
    const otherSpecs = [
      { id: `other-hub-${prefix}`, stepIndex: 1, seq: 1, name: TOOL_NAMES.hub },
      { id: `other-other-${prefix}`, stepIndex: 2, seq: 2, name: "Read" },
      { id: `other-unknown-${prefix}`, stepIndex: 3, seq: 3, name: "mystery_tool" },
    ];
    const otherLines = otherSpecs.map((spec) => buildLine(app, spec));
    const targetSpec = { id: `target-${prefix}`, stepIndex: 900 + round, seq: 900 + round, name: "Grep" };
    const targetOriginal = buildLine(app, targetSpec);
    let targetLine = targetOriginal;
    let limits = {};
    if (variant === "text") {
      targetLine = damageText(random, targetOriginal);
    } else if (variant === "json") {
      targetLine = JSON.stringify(damageJson(random, JSON.parse(targetOriginal)));
    } else {
      const maxOtherBytes = Math.max(...otherLines.map((line) => Buffer.byteLength(line)));
      limits = { maxLineBytes: maxOtherBytes + 5 };
      targetLine = buildLine(app, { ...targetSpec, padding: 1000 });
      assert.ok(Buffer.byteLength(targetLine) > limits.maxLineBytes, `round ${round}: target line is oversized`);
    }

    const insertAt = random.int(otherLines.length + 1);
    const combinedLines = [...otherLines];
    combinedLines.splice(insertAt, 0, targetLine);
    const otherHome = makeFreshDir(root, "other");
    const targetHome = makeFreshDir(root, "target");
    const combinedHome = makeFreshDir(root, "combined");
    writeLines(otherHome, app, otherLines);
    writeLines(targetHome, app, [targetLine]);
    writeLines(combinedHome, app, combinedLines);

    const other = harnessById(await collect(otherHome, { limits }), app);
    const target = harnessById(await collect(targetHome, { limits }), app);
    const combined = harnessById(await collect(combinedHome, { limits }), app);
    const otherTotal = callTotal(other);
    assert.ok(otherTotal > 0, `round ${round}: the valid lines are counted`);
    for (const bucket of ["hub", "other", "unknown"]) {
      assert.equal(
        combined.toolCalls[bucket],
        other.toolCalls[bucket] + target.toolCalls[bucket],
        `round ${round} (${app}, ${variant}): other lines keep their ${bucket} count`,
      );
      assert.ok(combined.toolCalls[bucket] >= other.toolCalls[bucket], `round ${round}: ${bucket} count of other lines does not drop`);
    }
    if (variant === "oversize") {
      assert.deepEqual(target.toolCalls, { hub: 0, other: 0, unknown: 0 }, `round ${round}: the oversized line is not counted`);
      assert.equal(target.skipped.tooLarge, 1, `round ${round}: the oversized line is skipped once`);
      assert.deepEqual(combined.toolCalls, other.toolCalls, `round ${round}: the oversized line leaves other counts unchanged`);
      assert.equal(combined.skipped.tooLarge, 1, `round ${round}: the oversized line is skipped once in the combined file`);
    }
    if (callTotal(combined) > 0) deepRounds += 1;
  });
  assert.equal(deepRounds, rounds, "every generated round counted the valid lines");
  assert.ok(rounds === 0 || deepRounds >= 1, "at least one generated input reached deep counting");
});

test("metamorphic: repeating a chat or reordering its lines with IDs never changes the call count", async (t) => {
  const root = makeRoot(t);
  let rounds = 0;
  let deepRounds = 0;
  await forRounds(12, async (random, round) => {
    rounds += 1;
    const app = APPS[round % APPS.length];
    const callCount = 2 + random.int(3);
    const prefix = `r${round}`;
    const lines = [];
    for (let index = 0; index < callCount; index += 1) {
      const name = random.pick([TOOL_NAMES.hub, TOOL_NAMES.other, TOOL_NAMES.unknown]);
      const spec = { id: `call-${prefix}-${index}`, stepIndex: round * 10 + index + 1, seq: index + 1, name };
      lines.push(buildLine(app, spec));
      if (app === "codex" && index === 0) lines.push(codexMcpEndLine(spec.id));
    }
    const duplicatedLines = [...lines, ...lines];
    const shuffledLines = [...lines];
    for (let index = shuffledLines.length - 1; index > 0; index -= 1) {
      const swap = random.int(index + 1);
      [shuffledLines[index], shuffledLines[swap]] = [shuffledLines[swap], shuffledLines[index]];
    }
    const baseHome = makeFreshDir(root, "base");
    const duplicatedHome = makeFreshDir(root, "duplicated");
    const shuffledHome = makeFreshDir(root, "shuffled");
    writeLines(baseHome, app, lines);
    writeLines(duplicatedHome, app, duplicatedLines);
    writeLines(shuffledHome, app, shuffledLines);

    const baseTotal = callTotal(harnessById(await collect(baseHome), app));
    const duplicatedTotal = callTotal(harnessById(await collect(duplicatedHome), app));
    const shuffledTotal = callTotal(harnessById(await collect(shuffledHome), app));
    assert.equal(baseTotal, callCount, `round ${round} (${app}): every call with an id is counted once`);
    assert.equal(duplicatedTotal, baseTotal, `round ${round} (${app}): repeating the chat never raises or loses calls`);
    assert.equal(shuffledTotal, baseTotal, `round ${round} (${app}): reordering lines never raises or loses calls`);
    if (baseTotal > 0) deepRounds += 1;
  });
  assert.equal(deepRounds, rounds, "every generated round counted calls with IDs");
  assert.ok(rounds === 0 || deepRounds >= 1, "at least one generated input reached deep counting");
});

test("metamorphic: a later since cutoff never counts more calls than an earlier one", async (t) => {
  const root = makeRoot(t);
  const ranges = ["1h", "24h", "7d", "30d", "all"];
  const offsets = [30 * 60 * 1000, 3 * HOUR, 12 * HOUR, 2 * DAY, 10 * DAY, 45 * DAY];
  let rounds = 0;
  let deepRounds = 0;
  await forRounds(5, async (random, round) => {
    rounds += 1;
    const home = makeFreshDir(root, "home");
    for (const app of APPS) {
      const lineCount = 2 + random.int(4);
      const lines = [];
      for (let index = 0; index < lineCount; index += 1) {
        const name = random.pick([TOOL_NAMES.hub, TOOL_NAMES.other, TOOL_NAMES.unknown]);
        lines.push(
          buildLine(app, {
            id: `call-${round}-${app}-${index}`,
            stepIndex: index + 1,
            seq: index + 1,
            name,
            offsetMs: random.pick(offsets),
            omitTime: random.chance(0.15),
          }),
        );
      }
      writeLines(home, app, lines, NOW - random.pick(offsets));
    }
    const reports = [];
    for (const since of ranges) reports.push(await collect(home, { since }));
    for (let index = 1; index < ranges.length; index += 1) {
      const later = reports[index - 1];
      const earlier = reports[index];
      for (let appIndex = 0; appIndex < APPS.length; appIndex += 1) {
        const laterCalls = callTotal(later.harnesses[appIndex]);
        const earlierCalls = callTotal(earlier.harnesses[appIndex]);
        assert.ok(
          laterCalls <= earlierCalls,
          `round ${round}: ${APPS[appIndex]} with later cutoff ${ranges[index - 1]} (${laterCalls}) > earlier cutoff ${ranges[index]} (${earlierCalls})`,
        );
      }
      assert.ok(
        totalsTotal(later.totals) <= totalsTotal(earlier.totals),
        `round ${round}: total with later cutoff ${ranges[index - 1]} > earlier cutoff ${ranges[index]}`,
      );
    }
    assert.ok(totalsTotal(reports[reports.length - 1].totals) > 0, `round ${round}: all range counts the generated lines`);
    deepRounds += 1;
  });
  assert.equal(deepRounds, rounds, "every generated round reached deep counting");
});

test("metamorphic: all four apps together equal the sum of the four apps alone", async (t) => {
  const root = makeRoot(t);
  let rounds = 0;
  let deepRounds = 0;
  await forRounds(4, async (random, round) => {
    rounds += 1;
    const scenarios = new Map();
    for (const app of APPS) {
      const lineCount = 1 + random.int(3);
      const lines = [];
      for (let index = 0; index < lineCount; index += 1) {
        const name = random.pick([TOOL_NAMES.hub, TOOL_NAMES.other, TOOL_NAMES.unknown]);
        lines.push(buildLine(app, { id: `call-${round}-${app}-${index}`, stepIndex: index + 1, seq: index + 1, name }));
      }
      scenarios.set(app, { lines, mtimeMs: NOW - random.pick([HOUR, 2 * HOUR, 2 * DAY]) });
    }
    if (random.chance(0.5)) {
      const app = random.pick(APPS);
      const scenario = scenarios.get(app);
      const index = random.int(scenario.lines.length);
      scenario.lines[index] = random.chance(0.5)
        ? damageText(random, scenario.lines[index])
        : JSON.stringify(damageJson(random, JSON.parse(scenario.lines[index])));
    }

    const combinedHome = makeFreshDir(root, "combined");
    for (const app of APPS) {
      const scenario = scenarios.get(app);
      writeLines(combinedHome, app, scenario.lines, scenario.mtimeMs);
    }
    const aloneReports = [];
    for (const app of APPS) {
      const aloneHome = makeFreshDir(root, `alone-${app}`);
      const scenario = scenarios.get(app);
      writeLines(aloneHome, app, scenario.lines, scenario.mtimeMs);
      aloneReports.push(await collect(aloneHome));
    }
    const combinedReport = await collect(combinedHome);
    const summed = { hub: 0, other: 0, unknown: 0 };
    for (const report of aloneReports) {
      for (const bucket of ["hub", "other", "unknown"]) summed[bucket] += report.totals[bucket];
    }
    assert.deepEqual(combinedReport.totals, summed, `round ${round}: combined totals equal the sum of the four alone`);
    for (let index = 0; index < APPS.length; index += 1) {
      const app = APPS[index];
      assert.deepEqual(
        harnessById(combinedReport, app),
        harnessById(aloneReports[index], app),
        `round ${round}: ${app} harness is independent of the other apps`,
      );
    }
    const total = totalsTotal(combinedReport.totals);
    assert.ok(total > 0, `round ${round}: at least one valid app is counted`);
    if (total > 0) deepRounds += 1;
  });
  assert.equal(deepRounds, rounds, "every generated round reached deep counting");
});