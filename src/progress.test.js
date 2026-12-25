import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createRandom, forRounds } from "../dev/generated-input.js";
import { agentStatus, createKeyMasker, describeEvent, maskKeys, noteEvent, panelStatus, redact, startProgress, toolPhrase } from "./progress.js";
import { lineSplitter } from "./workers.js";

// Event shapes trimmed from real runs of each CLI (December 2026 versions).
test("describes what each agent is doing, one-shot and worker formats", () => {
  const cases = [
    ["claude", { type: "assistant", message: { content: [{ type: "tool_use", name: "Glob", input: { pattern: "*" } }] } }, "listing files (*)"],
    ["claude", { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "C:\\w\\src\\app.js" } }] } }, "reading src/app.js"],
    ["claude", { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }] } }, "running: npm test"],
    ["claude", { type: "system", subtype: "task_summary", detail: "Reading hello.txt" }, "Reading hello.txt"],
    ["claude", { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }, "writing a reply"],
    ["agy", { event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "Get-ChildItem -Force" } } } }, "running: Get-ChildItem -Force"],
    ["agy", { event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "C:\\w\\work\\hello.txt" } } } }, "reading work/hello.txt"],
    ["agy", { event: "step_update", step_update: { step_type: "tool", state: "ERROR", tool_name: "run_command" } }, "run_command was refused or failed"],
    ["codex", { type: "item.started", item: { type: "command_execution", command: "\"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command 'Get-ChildItem -Force -File -Name'" } }, "running: Get-ChildItem -Force -File -Name"],
    ["codex", { method: "item/started", params: { item: { type: "commandExecution", command: "/bin/bash -lc 'npm test'" } } }, "running: npm test"],
    ["codex", { type: "item.completed", item: { type: "file_change", changes: [{ path: "/w/src/a.js" }, { path: "/w/README.md" }] } }, "editing src/a.js, w/README.md"],
    ["codex", { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "I'll list the files first." } }, "\"I'll list the files first.\""],
    ["codex", { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "The answer" } }, undefined],
    ["dsh", { type: "tool_call", tool: "glob", input: { pattern: "*" } }, "listing files (*)"],
    ["dsh", { type: "tool_call", tool: "read", input: { file_path: "hello.txt" } }, "reading hello.txt"],
    ["deepseek", { method: "session/update", params: { update: { sessionUpdate: "tool_call", title: "write", rawInput: { file_path: "probe.txt", content: "hi" } } } }, "writing probe.txt"],
    ["deepseek", { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } }, "writing a reply"],
  ];
  for (const [kind, event, expected] of cases) assert.equal(describeEvent(kind, event), expected, JSON.stringify(event));
});

test("odd events never throw and never crash a call", () => {
  const odd = [
    null, 42, "text", [], {}, { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: null }] } },
    { type: "item.started", item: { type: "file_change", changes: "nope" } }, { type: "item.started", item: null },
    { event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_info: { parameters: null } } },
    { type: "tool_call", tool: null, input: [] },
  ];
  for (const kind of ["claude", "agy", "codex", "dsh", "constructor", "__proto__", undefined]) {
    for (const event of odd) {
      const activity = {};
      assert.doesNotThrow(() => noteEvent(activity, kind, event));
      assert.ok(activity.last);
    }
  }
  assert.doesNotThrow(() => noteEvent(undefined, "claude", {}));
});

test("progress text is short and masks obvious credentials", () => {
  const activity = {};
  noteEvent(activity, "claude", { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "x".repeat(5000) } }] } });
  assert.ok(activity.doing.length <= 120);
  assert.equal(redact("curl -H 'Authorization: Bearer abc.def' https://user:pw@api.example.com/v1?key=123"), "curl -H 'Authorization: Bearer *** https://api.example.com/v1?…");
  assert.equal(redact("set OPENAI_API_KEY=sk-abcdefghijklmnop && node x"), "set OPENAI_API_KEY=*** && node x");
  assert.equal(redact("gh auth login --with-token ghp_abcdefghijklmnopqrstuv"), "gh auth login --with-token ***");
  assert.equal(redact("reading src/tokens.js"), "reading src/tokens.js");
});

test("noteEvent forwards each parsed event to a live window call without letting it break progress", () => {
  const seen = [];
  const activity = { live: { event(kind, event) { seen.push([kind, event]); } } };
  const event = { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test --token abc123secret" } }] } };
  noteEvent(activity, "claude", event);
  assert.deepEqual(seen, [["claude", event]]);
  assert.equal(activity.doing, "running: npm test --token ***");

  const breaking = { live: { event() { throw new Error("window bug"); } } };
  assert.doesNotThrow(() => noteEvent(breaking, "claude", event));
  assert.equal(breaking.doing, "running: npm test --token ***");
  assert.ok(breaking.last);
});

test("maskKeys leaves prose alone but still masks tokens and URL logins", () => {
  assert.equal(maskKeys("more tokens than a key=value prose"), "more tokens than a key=value prose");
  assert.equal(maskKeys("sk-abcdefghijklmnop ghp_abcdefghijklmnopqrstuv AIzaSyABCDEFGHIJKLMNOPQRSTUV"),
    "*** *** ***");
  assert.equal(maskKeys("https://user:pw@example.com/a"), "https://example.com/a");
});

const inPieces = (pieces) => {
  const masker = createKeyMasker();
  return [...pieces.map((piece) => masker.add(piece)), masker.end()];
};

test("a key split over two pieces is masked, wherever it is split", () => {
  const keys = ["sk-abcdefghijklmnop", "ghp_abcdefghijklmnopqrstuv", "github_pat_abcdefghijklmnop", "AIzaSyABCDEFGHIJKLMNOPQRSTUV", "xoxb-123456789012-abc"];
  for (const key of keys) {
    const text = `use ${key} here`;
    for (let at = 0; at <= text.length; at += 1) {
      assert.equal(inPieces([text.slice(0, at), text.slice(at)]).join(""), "use *** here", `${key} split at ${at}`);
    }
  }
  const login = "see https://user:pw@example.com/x now";
  for (let at = 0; at <= login.length; at += 1) {
    assert.equal(inPieces([login.slice(0, at), login.slice(at)]).join(""), "see https://example.com/x now", `split at ${at}`);
  }
});

test("ordinary text is shown at once, and only a possible beginning of a key waits", () => {
  assert.deepEqual(inPieces(["Hello wor", "ld, this is a ", "task-", "force."]), ["Hello wor", "ld, this is a ", "task-", "force.", ""]);
  assert.deepEqual(inPieces(["a sk", "ill"]), ["a ", "", "skill"]);
  assert.deepEqual(inPieces(["wait", " for it"]), ["wait", " for it", ""]);
});

test("a key that never ends stays masked and does not pile up", () => {
  const masker = createKeyMasker();
  const shown = [masker.add("key sk-"), ...Array.from({ length: 5000 }, () => masker.add("a1B2c3D4e5"))];
  assert.equal(shown.join(""), "key ");
  assert.equal(masker.end(), "***");
  assert.equal(masker.end(), "");
});

test("text in pieces is masked like the whole text", async () => {
  const parts = ["sk-", "ghp_", "gh", "s", "AI", "za", "AIza", "xoxb-", "https://", "http:/", "/", "@", ":", " ", "\n", "-", "_", "é",
    "user", "abcdefghijkl", "0123456789AB", ".", "h", "task-", "https", "github_", "pat_"];
  let masked = 0;
  await forRounds(3000, (random) => {
    const pieces = Array.from({ length: 1 + random.int(14) }, () => random.pick(parts));
    const whole = pieces.join("");
    const expected = maskKeys(whole);
    if (expected !== whole) masked += 1;
    assert.equal(inPieces(pieces).join(""), expected, JSON.stringify(pieces));
    const letters = createRandom(random.int(1e9));
    const others = [];
    for (let at = 0; at < whole.length;) { const next = at + 1 + letters.int(6); others.push(whole.slice(at, next)); at = next; }
    assert.equal(inPieces(others).join(""), expected, JSON.stringify(others));
  });
  if (!process.env.FUZZ_ROUNDS) assert.ok(masked > 300, `${masked} texts had something to mask`);
});

test("toolPhrase covers new helper tool names and multi-file edits", () => {
  assert.equal(toolPhrase("command_execution", { command: "\"C:\\\\WINDOWS\\\\powershell.exe\" -Command 'npm test'" }), "running: npm test");
  assert.equal(toolPhrase("list_files", {}), "listing files");
  assert.equal(toolPhrase("search_code", { query: "needle" }), "searching for needle");
  assert.equal(toolPhrase("edit", { paths: ["/w/src/a.js", "/w/b.js"] }), "editing src/a.js, w/b.js");
});

test("status lines for one agent and for a panel", () => {
  const now = 100000;
  assert.equal(agentStatus("codex", { started: now - 45000, doing: "running: npm test", last: now - 3000 }, { now }),
    "codex is working: 45s so far, running: npm test, last output 3s ago.");
  assert.equal(agentStatus("codex", { started: now - 5000 }, { now }), "codex is working: 5s so far, no output yet.");
  assert.equal(agentStatus("gemini", { started: now - 30000 }, { now, cli: false }), "gemini is working: 30s so far.");
  assert.equal(agentStatus("deepseek", { started: now - 7200000, doing: "running: node --test", deadline: now + 1800000, last: now - 3000 }, { now }),
    "deepseek is working: 7200s so far, running: node --test, 1800s remaining, last output 3s ago.");
  const members = {
    claude: { started: 1, finished: true },
    codex: { started: 1, finished: true, failed: true },
    deepseek: { started: now - 9000, doing: "reading src/x.js", deadline: now + 1710000, last: now - 2000 },
    antigravity: {},
  };
  assert.equal(panelStatus({ members }, now),
    "Panel: 2 of 4 done (1 failed). Waiting on deepseek (reading src/x.js, 1710s remaining, last output 2s ago), antigravity (queued).");
});

test("progress notifications go out only when the client asked for them", async () => {
  const sent = [];
  const extra = { _meta: { progressToken: 0 }, sendNotification: async (n) => { sent.push(n); } };
  const stop = startProgress(extra, (elapsed) => `working ${elapsed}`, 20);
  await delay(90);
  stop();
  const count = sent.length;
  assert.ok(count >= 2, `expected several notifications, got ${count}`);
  assert.equal(sent[0].method, "notifications/progress");
  assert.equal(sent[0].params.progressToken, 0, "a token of 0 is still a token");
  assert.match(sent[0].params.message, /^working \d+$/);
  await delay(60);
  assert.equal(sent.length, count, "stopped");
  assert.doesNotThrow(() => startProgress({}, () => "x", 20)());
  const failing = { _meta: { progressToken: "t" }, sendNotification: async () => { throw new Error("client gone"); } };
  const stopFailing = startProgress(failing, () => "x", 20);
  await delay(50);
  stopFailing(); // a client that went away does not throw into the hub
});

test("the line splitter handles split chunks, CRLF, overlong lines and a last line without a newline", () => {
  const lines = [];
  const push = lineSplitter((line) => lines.push(line), 10);
  push("ab");
  push("c\r\nde\n\n  f");
  push("g\n");
  push("x".repeat(8));
  push("y".repeat(8)); // over the limit: dropped up to its newline
  push("zz\nafter\nlast");
  push.flush();
  assert.deepEqual(lines, ["abc", "de", "fg", "after", "last"]);
  const all = [];
  const unlimited = lineSplitter((line) => all.push(line));
  const big = "{" + "q".repeat(200000) + "}";
  for (let i = 0; i < big.length; i += 1000) unlimited(big.slice(i, i + 1000));
  unlimited("\n");
  assert.deepEqual(all, [big]);
});
