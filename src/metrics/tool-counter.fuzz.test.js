import test from "node:test";
import assert from "node:assert/strict";
import { damageJson, forRounds } from "../../dev/generated-input.js";
import { TOOL_COUNTER_LIMITS, createToolCounter } from "./tool-counter.js";

const MARKERS = Object.freeze({
  prompt: "TC_PROMPT_1a2b",
  arg: "TC_ARG_3c4d",
  path: "TC_PATH_5e6f",
  answer: "TC_ANSWER_7a8b",
  id: "TC_ID_9c0d",
  tool: "TC_TOOL_1e2f",
});
const HUB_TOOL = `mcp__agent-hub__find_${MARKERS.tool}`;
const UNKNOWN_TOOL = `mystery_${MARKERS.tool}`;
const FORBIDDEN = [
  ...Object.values(MARKERS),
  HUB_TOOL,
  UNKNOWN_TOOL,
  "mcp__agent-hub__find_files",
  "Bash",
  "Read",
  "Grep",
  "run_command",
  "pipeline",
  "command_execution",
  "mcpToolCall",
  "call_mcp_tool",
  "find_files",
  "find_symbol",
];

const SAMPLES = [
  {
    format: "claude",
    kind: "claude",
    event: {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: `prompt ${MARKERS.prompt}` },
          { type: "tool_use", id: `tu-${MARKERS.id}`, name: HUB_TOOL, input: { query: `arg ${MARKERS.arg}`, path: MARKERS.path } },
          { type: "tool_use", id: `tu2-${MARKERS.id}`, name: "Bash", input: { command: `arg ${MARKERS.arg}` } },
          { type: "tool_use", name: UNKNOWN_TOOL, input: {} },
        ],
      },
    },
  },
  {
    format: "codex-exec",
    kind: "codex",
    event: {
      type: "item.started",
      item: { id: `c-${MARKERS.id}`, type: "command_execution", command: `arg ${MARKERS.arg}`, aggregated_output: `answer ${MARKERS.answer}` },
    },
  },
  {
    format: "codex-app",
    kind: "codex",
    event: {
      method: "item/started",
      params: {
        item: {
          id: `c2-${MARKERS.id}`,
          type: "mcpToolCall",
          server: "agent-hub",
          tool: `find_${MARKERS.tool}`,
          arguments: { query: MARKERS.arg },
          result: `answer ${MARKERS.answer}`,
        },
      },
    },
  },
  {
    format: "antigravity",
    kind: "agy",
    event: {
      event: "step_update",
      step_update: {
        step_id: `s-${MARKERS.id}`,
        step_index: 1,
        step_type: "tool",
        state: "ACTIVE",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: MARKERS.arg }, output: MARKERS.answer },
      },
    },
  },
  {
    format: "deepseek-headless",
    kind: "dsh",
    event: {
      type: "tool_call",
      callId: `d-${MARKERS.id}`,
      tool: "Read",
      input: { file_path: `path ${MARKERS.path}`, content: MARKERS.answer },
    },
  },
  {
    format: "deepseek-acp",
    kind: "deepseek",
    event: {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `acp-${MARKERS.id}`,
          title: "Bash",
          rawInput: { command: MARKERS.arg },
          content: [{ type: "text", text: MARKERS.answer }],
        },
      },
    },
  },
];

function checkSnapshot(snapshot, label, maxPerBucket = null) {
  assert.deepEqual(Object.keys(snapshot).sort(), ["hub", "other", "unknown"], `${label}: only hub, other and unknown keys`);
  for (const key of ["hub", "other", "unknown"]) {
    const value = snapshot[key];
    assert.ok(Number.isSafeInteger(value) && value >= 0, `${label}: ${key} is a non-negative whole number, got ${String(value)}`);
    if (maxPerBucket !== null) assert.ok(value <= maxPerBucket, `${label}: ${key} stays within the per-event limit`);
  }
  const serialized = JSON.stringify(snapshot);
  for (const forbidden of FORBIDDEN) {
    assert.equal(serialized.includes(forbidden), false, `${label}: result must not contain ${forbidden}`);
  }
}

test("fuzz: damaged event lines of every format never throw, keep only count keys and never contain tool names", async () => {
  for (const sample of SAMPLES) {
    const counter = createToolCounter();
    assert.doesNotThrow(() => counter.observe(sample.kind, sample.event), `fixture ${sample.format}`);
    const snapshot = counter.snapshot();
    assert.ok(snapshot.hub + snapshot.other + snapshot.unknown > 0, `fixture ${sample.format} reaches deep counting`);
  }

  const streamCounters = SAMPLES.map(() => createToolCounter());
  let rounds = 0;
  let totalInputs = 0;
  let passedFirst = 0;
  let deepInputs = 0;
  await forRounds(24, async (random, round) => {
    rounds += 1;
    for (let index = 0; index < SAMPLES.length; index += 1) {
      const sample = SAMPLES[index];
      const damaged = damageJson(random, sample.event);
      totalInputs += 1;
      if (damaged !== null && typeof damaged === "object" && !Array.isArray(damaged)) passedFirst += 1;
      const kind = random.chance(0.25) ? undefined : sample.kind;

      const counter = createToolCounter();
      assert.doesNotThrow(() => counter.observe(kind, damaged), `${sample.format} round ${round}: observe never throws`);
      const snapshot = counter.snapshot();
      checkSnapshot(snapshot, `${sample.format} round ${round}`, TOOL_COUNTER_LIMITS.callsPerEvent);
      if (snapshot.hub + snapshot.other + snapshot.unknown > 0) deepInputs += 1;

      assert.doesNotThrow(() => streamCounters[index].observe(kind, damaged), `${sample.format} stream round ${round}: observe never throws`);
      checkSnapshot(streamCounters[index].snapshot(), `${sample.format} stream round ${round}`);
    }
  });
  for (const snapshot of streamCounters.map((counter) => counter.snapshot())) checkSnapshot(snapshot, "stream final");
  assert.ok(rounds === 0 || totalInputs === rounds * SAMPLES.length, "every generated input was observed");
  assert.ok(
    passedFirst >= Math.max(1, Math.floor(totalInputs / 2)),
    `${passedFirst} of ${totalInputs} damaged events passed the first object check`,
  );
  assert.ok(
    deepInputs >= Math.max(1, Math.floor(passedFirst / 4)),
    `${deepInputs} passed inputs reached deep counting`,
  );
});