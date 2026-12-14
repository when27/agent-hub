import test from "node:test";
import assert from "node:assert/strict";
import { outcome, render, toRows } from "./dashboard.js";

const log = [
  { at: "2026-12-13T10:00:00Z", caller: "claude", agent: "codex", ms: 9000, readOnly: true, prompt: "secret plan", cwd: "C:\\a\\b\\c" },
  { at: "2026-12-13T10:01:00Z", caller: "claude", agent: "codex", ms: 5, refused: "Refused: busy" },
  { at: "2026-12-13T10:02:00Z", caller: "codex", agent: "claude", ms: 25000, timedOut: true, failed: true },
  { at: "2026-12-13T10:03:00Z", caller: "codex", agent: "claude", ms: 8000, failed: true, cancelled: true, error: "</script><script>alert(1)</script>" },
  { at: "2026-12-13T10:04:00Z", caller: "codex", agent: "claude", ms: 100, exitCode: 1 },
].map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n{\"at\":\"never\"}\n";

test("each call gets one outcome, and bad log lines are skipped", () => {
  const rows = toRows(log);
  assert.deepEqual(rows.map((r) => r.out), ["answered", "refused", "timeout", "cancelled", "failed"]);
  assert.equal(rows[0].folder, "b/c", "folders show their last two parts only");
  assert.equal(outcome({}), "answered");
});

test("prompts stay out unless asked for", () => {
  assert.ok(!JSON.stringify(toRows(log)).includes("secret plan"));
  assert.equal(toRows(log, { prompts: true })[0].prompt, "secret plan");
});

test("log text cannot break out of the page's data block", () => {
  const html = render(toRows(log), ["claude", "codex"], { prompts: false });
  assert.ok(!html.includes("</script><script>alert(1)"), "a closing script tag in an error message is escaped");
  const data = html.match(/<script type="application\/json" id="hub-data">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(data).rows[3].why, "</script><script>alert(1)</script>");
  assert.match(html, /Content-Security-Policy/);
});
