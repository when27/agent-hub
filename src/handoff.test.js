import test from "node:test";
import assert from "node:assert/strict";
import {
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_FINDINGS,
  handoffError,
  parseHandoff,
} from "./handoff.js";

const finding = (overrides = {}) => ({
  location: "src/example.js:42",
  severity: "major",
  issue: "A restored session is duplicated.",
  evidence: "Restart followed by a prompt creates two entries.",
  action: "Add a regression test for session reconciliation.",
  ...overrides,
});
const valid = (overrides = {}) => ({ version: 1, requestedRole: "test-writer", findings: [finding()], ...overrides });

test("accepts the compact handoff shape and extracts a fenced JSON block", () => {
  assert.equal(handoffError(valid()), undefined);
  assert.equal(handoffError(valid({ requestedRole: "none", findings: [] })), undefined);
  for (const severity of ["blocking", "major", "minor", "nit"]) {
    assert.equal(handoffError(valid({ findings: [finding({ severity })] })), undefined, severity);
  }
  const answer = `Audit complete.\n\n\`\`\`json\n${JSON.stringify(valid())}\n\`\`\`\n`;
  const parsed = parseHandoff(answer);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, valid());
  assert.equal(parseHandoff(JSON.stringify(valid())).ok, true);
  const mixed = "Example:\n\n```js\nconst x = 1;\n```\n\nFinal handoff:\n\n```json\n" + JSON.stringify(valid()) + "\n```\n";
  assert.equal(parseHandoff(mixed).ok, true, "an earlier non-JSON fence does not hide the final JSON block");
  assert.deepEqual(parseHandoff(mixed).value, valid());
  const plain = "```\nnot example\n```\n\n```json\n" + JSON.stringify(valid()) + "\n```\n\n```text\ntrailing\n```\n";
  assert.equal(parseHandoff(plain).ok, true, "an explicit JSON handoff is preferred over a trailing plain code block");
  assert.equal(parseHandoff("```js\nconst x = 1;\n```\n").ok, false);
});

test("rejects malformed, oversized, executable or unexpected handoff content", () => {
  assert.match(handoffError(null), /object/);
  assert.match(handoffError(valid({ version: 2 })), /version/);
  assert.match(handoffError(valid({ requestedRole: "root" })), /requestedRole/);
  assert.match(handoffError(valid({ findings: "none" })), /array/);
  assert.match(handoffError(valid({ command: "rm -rf" })), /unknown key/);
  assert.match(handoffError(valid({ findings: [finding({ location: "/etc/passwd:1" })] })), /relative path/);
  assert.match(handoffError(valid({ findings: [finding({ location: "../secret.js:1" })] })), /relative path/);
  assert.match(handoffError(valid({ findings: [finding({ location: "src/example.js" })] })), /line/);
  assert.match(handoffError(valid({ findings: [finding({ severity: "critical" })] })), /severity/);
  assert.match(handoffError(valid({ findings: [finding({ issue: "" })] })), /issue/);
  assert.match(handoffError(valid({ findings: [finding({ evidence: "bad\ntext" })] })), /evidence/);
  assert.match(handoffError(valid({ findings: [finding({ issue: "first\u2028second" })] })), /issue/);
  assert.match(handoffError(valid({ findings: [finding({ action: "first\u2029second" })] })), /action/);
  assert.match(handoffError(valid({ findings: [finding({ approved: true })] })), /unknown key/);
  assert.match(handoffError(valid({ findings: Array.from({ length: HANDOFF_MAX_FINDINGS + 1 }, () => finding()) })), /limit/);
  assert.match(handoffError(valid({ findings: [finding({ evidence: "x".repeat(HANDOFF_MAX_BYTES) })] })), /bytes/);
  assert.equal(parseHandoff("not json").ok, false);
  assert.equal(parseHandoff("").ok, false);
  assert.equal(parseHandoff("```json\n" + JSON.stringify(valid({ version: 9 })) + "\n```").ok, false);
});
