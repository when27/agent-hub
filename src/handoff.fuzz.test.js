import test from "node:test";
import assert from "node:assert/strict";
import {
  HANDOFF_FINDING_KEYS,
  HANDOFF_KEYS,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_FINDINGS,
  handoffError,
  parseHandoff,
} from "./handoff.js";
import { damageJson, damageText, forRounds, randomJson } from "../dev/generated-input.js";

const DEFAULT_ROUNDS = 400;
const finding = (overrides = {}) => ({
  location: "src/example.js:42",
  severity: "major",
  issue: "A restored session is duplicated.",
  evidence: "Restart followed by a prompt creates two entries.",
  action: "Add a regression test for session reconciliation.",
  ...overrides,
});
const valid = (overrides = {}) => ({ version: 1, requestedRole: "test-writer", findings: [finding()], ...overrides });

test("the byte limit holds exactly at 32 KiB and one byte past it", () => {
  const findings = Array.from({ length: HANDOFF_MAX_FINDINGS }, () => finding());
  let value = valid({ findings });
  assert.equal(handoffError(value), undefined);
  let sizeBytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  for (const item of findings) {
    if (sizeBytes >= HANDOFF_MAX_BYTES) break;
    const add = Math.min(2000 - item.evidence.length, HANDOFF_MAX_BYTES - sizeBytes);
    item.evidence += "x".repeat(add);
    sizeBytes += add;
  }
  assert.equal(sizeBytes, HANDOFF_MAX_BYTES);
  assert.equal(handoffError(value), undefined, "exactly 32 KiB is accepted");
  findings.find((item) => item.evidence.length < 2000).evidence += "x";
  assert.match(handoffError(value) ?? "", new RegExp(`above the ${HANDOFF_MAX_BYTES}-byte limit`));
});

test("the findings count and field limits hold at the limit and one past it", () => {
  const many = (count) => valid({ findings: Array.from({ length: count }, () => finding()) });
  assert.equal(handoffError(many(HANDOFF_MAX_FINDINGS)), undefined, "100 findings are accepted");
  assert.match(handoffError(many(HANDOFF_MAX_FINDINGS + 1)) ?? "", /limit is 100/);
  for (const [field, max] of [["issue", 1000], ["action", 1000], ["evidence", 2000]]) {
    const atLimit = finding({ [field]: "x".repeat(max) });
    assert.equal(handoffError(valid({ findings: [atLimit] })), undefined, `${field} at ${max}`);
    const tooLong = finding({ [field]: "x".repeat(max + 1) });
    assert.match(handoffError(valid({ findings: [tooLong] })) ?? "", new RegExp(field), `${field} at ${max + 1}`);
  }
  const locationAtLimit = "a".repeat(398) + ":1";
  assert.equal(locationAtLimit.length, 400);
  assert.equal(handoffError(valid({ findings: [finding({ location: locationAtLimit })] })), undefined);
  const locationTooLong = "a".repeat(399) + ":1";
  assert.match(handoffError(valid({ findings: [finding({ location: locationTooLong })] })) ?? "", /relative path/);
});

test("control characters are refused in every free-text field and ordinary text stays allowed", () => {
  for (const field of ["issue", "action", "evidence"]) {
    for (const bad of ["\t", "\n", "\r", "\u0000", "\u001f", "\u007f", "\u0080", "\u009f", "\u2028", "\u2029"]) {
      const value = valid({ findings: [finding({ [field]: `a${bad}b` })] });
      assert.match(handoffError(value) ?? "", new RegExp(field), `${field} with U+${bad.codePointAt(0).toString(16)}`);
    }
    for (const good of ["a b", "a\u00a0b", "café 日本 😀", "   x   "]) {
      const value = valid({ findings: [finding({ [field]: good })] });
      assert.equal(handoffError(value), undefined, `${field}: ${JSON.stringify(good)}`);
    }
  }
});

test("validating and parsing never change their input", () => {
  const input = valid({ findings: [finding({ issue: "café 😀" })] });
  const copy = structuredClone(input);
  assert.equal(handoffError(input), undefined);
  assert.deepEqual(input, copy);
  const frozen = JSON.parse(JSON.stringify(input));
  Object.freeze(frozen);
  frozen.findings.forEach(Object.freeze);
  assert.equal(handoffError(frozen), undefined, "a frozen handoff is accepted without writes");
  const text = "Answer:\n\n```json\n" + JSON.stringify(input) + "\n```\n";
  const before = String(text);
  parseHandoff(text);
  assert.equal(text, before);
});

test("the documented limits are exported, and non-text or oversized input never throws", () => {
  assert.equal(HANDOFF_MAX_BYTES, 32768);
  assert.equal(HANDOFF_MAX_FINDINGS, 100);
  for (const value of [undefined, null, 42, true, {}, [], Symbol("x")]) {
    const result = parseHandoff(value);
    assert.equal(result.ok, false);
    assert.match(result.error, /empty/);
  }
  const limit = HANDOFF_MAX_BYTES * 2;
  assert.match(parseHandoff("x".repeat(limit)).error, /not valid JSON/);
  const oversized = parseHandoff("x".repeat(limit + 1));
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /too large/);
});

test("damaged and random text never makes parseHandoff throw or return unknown keys", async () => {
  const validText = JSON.stringify(valid());
  const deepErrors = /missing|unknown key|relative path|severity|non-empty text|limit|version|requestedRole/;
  let okCount = 0;
  let deepCount = 0;
  const rounds = await forRounds(DEFAULT_ROUNDS, (random) => {
    let text;
    if (random.chance(0.4)) {
      const base = valid({
        requestedRole: random.pick(["none", "test-writer", "debloater"]),
        findings: Array.from({ length: random.int(4) }, () => finding({ severity: random.pick(["blocking", "major", "minor", "nit"]) })),
      });
      const json = JSON.stringify(base);
      text = random.pick([
        json,
        `\`\`\`json\n${json}\n\`\`\``,
        `Before\n\n\`\`\`json\n${json}\n\`\`\`\nAfter`,
        `\`\`\`\n${json}\n\`\`\`\n`,
      ]);
    } else if (random.chance(0.5)) {
      text = damageText(random, `Answer\n\n\`\`\`json\n${validText}\n\`\`\`\n`);
    } else {
      const changed = damageJson(random, valid());
      text = random.chance(0.5) ? JSON.stringify(changed) : `\`\`\`json\n${JSON.stringify(changed)}\n\`\`\``;
    }
    const result = parseHandoff(text);
    assert.equal(typeof result.ok, "boolean");
    if (result.ok) {
      okCount += 1;
      assert.deepEqual(Object.keys(result.value).filter((key) => !HANDOFF_KEYS.includes(key)), []);
      assert.equal(handoffError(result.value), undefined);
      for (const item of result.value.findings) {
        assert.deepEqual(Object.keys(item).filter((key) => !HANDOFF_FINDING_KEYS.includes(key)), []);
      }
    } else {
      assert.equal(typeof result.error, "string");
      if (deepErrors.test(result.error)) deepCount += 1;
    }
    const randomValue = randomJson(random);
    const randomResult = parseHandoff(JSON.stringify(randomValue));
    if (randomResult.ok) assert.equal(handoffError(randomResult.value), undefined);
  });
  if (rounds >= DEFAULT_ROUNDS) {
    assert.ok(okCount > 0, "some generated handoffs were accepted");
    assert.ok(deepCount > 0, "some generated handoffs reached field validation");
  }
});
