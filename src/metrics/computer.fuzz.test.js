import test from "node:test";
import assert from "node:assert/strict";
import { damageJson, forRounds } from "../../dev/generated-input.js";
import { formatComputerStats } from "./computer.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const BASE_REPORT = Object.freeze({
  version: 1,
  since: "7d",
  sinceMs: NOW - 7 * 24 * 60 * 60 * 1000,
  generatedAt: new Date(NOW).toISOString(),
  harnesses: [
    {
      id: "claude",
      title: "Claude Code",
      status: "ok",
      chats: 2,
      files: 2,
      toolCalls: { hub: 1, other: 2, unknown: 0 },
      skipped: { tooLarge: 0, unreadable: 0, notReached: 0 },
    },
    {
      id: "codex",
      title: "Codex",
      status: "partial",
      chats: 1,
      files: 3,
      toolCalls: { hub: 0, other: 1, unknown: 1 },
      skipped: { tooLarge: 1, unreadable: 0, notReached: 2 },
    },
    {
      id: "antigravity",
      title: "Antigravity",
      status: "missing",
      chats: 0,
      files: 0,
      toolCalls: { hub: 0, other: 0, unknown: 0 },
      skipped: { tooLarge: 0, unreadable: 0, notReached: 0 },
    },
    {
      id: "deepseek",
      title: "DeepSeek Harness",
      status: "ok",
      chats: 1,
      files: 1,
      toolCalls: { hub: 2, other: 0, unknown: 0 },
      skipped: { tooLarge: 0, unreadable: 0, notReached: 0 },
    },
  ],
  totals: { hub: 3, other: 3, unknown: 1 },
  limited: true,
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

test("fuzz: damaged report values never make formatComputerStats throw or print non-numeric counters", async () => {
  let rounds = 0;
  let totalInputs = 0;
  let passedFirst = 0;
  let deepInputs = 0;
  await forRounds(40, async (random, round) => {
    rounds += 1;
    for (let copy = 0; copy < 2; copy += 1) {
      const damaged = damageJson(random, BASE_REPORT);
      totalInputs += 1;
      if (!isPlainObject(damaged)) {
        assert.throws(
          () => formatComputerStats(damaged),
          /expects a report object/,
          `round ${round}: a non-object report must be rejected`,
        );
        continue;
      }
      passedFirst += 1;
      let text;
      assert.doesNotThrow(() => {
        text = formatComputerStats(damaged);
      }, `round ${round}: an object report must format`);
      assert.equal(typeof text, "string");
      assert.ok(text.length > 0, `round ${round}: the summary is not empty`);
      assert.ok(text.startsWith("Computer-wide tool statistics from chat logs (range: "), `round ${round}: summary starts with the header`);
      const totalMatch = /^Total: hub (\d+), other (\d+), unknown (\d+) \((\d+) tool calls\)$/m.exec(text);
      assert.ok(totalMatch, `round ${round}: the total line has whole-number counters`);
      const [hub, other, unknown, all] = totalMatch.slice(1).map(Number);
      for (const value of [hub, other, unknown, all]) {
        assert.ok(Number.isSafeInteger(value) && value >= 0, `round ${round}: ${value} is a non-negative whole number`);
      }
      assert.equal(all, hub + other + unknown, `round ${round}: total equals the sum of buckets`);
      assert.match(text, /^Hub share: (?:0%|\d+\.\d+%) of all counted tool calls$/m, `round ${round}: hub share is a valid percentage`);
      assert.equal(text.includes("NaN"), false, `round ${round}: NaN must not appear`);
      assert.equal(text.includes("Infinity"), false, `round ${round}: Infinity must not appear`);
      deepInputs += 1;
    }
  });
  assert.ok(totalInputs > 0 || rounds === 0);
  assert.ok(
    passedFirst >= Math.max(1, Math.floor(totalInputs / 2)),
    `${passedFirst} of ${totalInputs} damaged reports passed the first object check`,
  );
  assert.ok(
    deepInputs >= Math.max(1, Math.floor(passedFirst / 2)),
    `${deepInputs} damaged object reports reached the full formatting path`,
  );
});