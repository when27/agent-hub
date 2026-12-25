import test from "node:test";
import assert from "node:assert/strict";
import { maskKeys } from "./progress.js";
import {
  LIMITS, applyItem, createLiveTranscript, cut, normalizeEnd, normalizeInfo,
} from "./live-transcript.js";

function collect(kind, events, transcript = createLiveTranscript()) {
  const items = [];
  for (const event of events) {
    for (const op of transcript.event(kind, event)) applyItem(items, op);
  }
  return items;
}

test("claude stream-json: assistant blocks become text, thinking and tool items and tool results update them", () => {
  const items = collect("claude", [
    { type: "assistant", message: { content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "Let me look" },
      { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "C:\\w\\src\\a.js" } },
      { type: "tool_use", id: "tu2", name: "Bash", input: { command: "npm test --token abc123secret" } },
    ] } },
    { type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: "file body" }] },
      { type: "tool_result", tool_use_id: "tu2", is_error: true, content: "exit 1" },
    ] } },
    { type: "assistant", message: { content: [{ type: "text", text: "Done" }] } },
    { type: "result", subtype: "success", result: "Done" },
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["thinking", "text", "tool", "tool", "text"]);
  assert.equal(items[0].text, "hmm");
  assert.equal(items[1].text, "Let me look");
  assert.equal(items[2].text, "reading src/a.js");
  assert.equal(items[2].state, "done");
  assert.equal(items[2].detail, "file body");
  assert.equal(items[3].text, "running: npm test --token ***");
  assert.equal(items[3].state, "failed");
  assert.equal(items[3].detail, "exit 1");
  assert.equal(items[4].text, "Done");
});

test("agy step_update: tool steps update by index, agent_response adds no item, errors are shown", () => {
  const items = collect("agy", [
    { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file",
      tool_info: { parameters: { Path: "C:\\w\\a.js" } } } },
    { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file",
      tool_info: { parameters: { Path: "C:\\w\\a.js" }, output: "583 lines, 27721 bytes" } } },
    { event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command",
      tool_info: { parameters: { CommandLine: "dir" } } } },
    { event: "step_update", step_update: { step_index: 2, state: "ERROR", step_type: "tool", tool_name: "run_command",
      tool_info: { parameters: { CommandLine: "dir" }, error: { message: "denied\nsecond line" } } } },
    { event: "step_update", step_update: { step_index: 3, state: "ACTIVE", step_type: "agent_response" } },
    { event: "error", error: { message: "bad turn" } },
    { event: "result", result: { status: "SUCCESS", response: "answer" } },
  ]);
  assert.equal(items.length, 3);
  assert.equal(items[0].kind, "tool");
  assert.equal(items[0].text, "reading w/a.js");
  assert.equal(items[0].state, "done");
  assert.equal(items[0].detail, "583 lines, 27721 bytes");
  assert.equal(items[1].state, "failed");
  assert.equal(items[1].detail, "denied second line");
  assert.equal(items[2].kind, "error");
  assert.equal(items[2].text, "bad turn");
});

test("dsh headless: tool calls, tool results, joined thinking and text chunks", () => {
  const items = collect("dsh", [
    { type: "tool_call", callId: "c1", tool: "read", input: { file_path: "a.js" } },
    { type: "tool_result", callId: "c1", result: "ok" },
    { type: "thinking", delta: "I " },
    { type: "thinking", text: "think" },
    { type: "text", content: "Hel" },
    { type: "text", delta: "lo" },
    { type: "status", phase: "step_end" },
    { type: "final", text: "Hello" },
    { type: "tool_call", callId: "c2", tool: "write", input: { file_path: "b.js" } },
    { type: "tool_result", callId: "c2", error: "read-only" },
    { type: "error", message: "broken" },
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["tool", "thinking", "text", "tool", "error"]);
  assert.equal(items[0].text, "reading a.js");
  assert.equal(items[0].state, "done");
  assert.equal(items[0].detail, "ok");
  assert.equal(items[1].text, "I think");
  assert.equal(items[2].text, "Hello");
  assert.equal(items[3].state, "failed");
  assert.equal(items[3].detail, "read-only");
  assert.equal(items[4].text, "broken");
});

test("codex exec: command, file, MCP, web search, reasoning and message items", () => {
  const items = collect("codex", [
    { type: "item.started", item: { id: "c1", type: "command_execution", command: "\"C:\\\\WINDOWS\\\\powershell.exe\" -Command 'npm test'" } },
    { type: "item.completed", item: { id: "c1", type: "command_execution", exit_code: 1, aggregated_output: "failed output" } },
    { type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "/w/src/a.js" }, { path: "/w/b.js" }] } },
    { type: "item.completed", item: { id: "m1", type: "mcp_tool_call", server: "hub", tool: "search", status: "completed", result: "found" } },
    { type: "item.completed", item: { id: "w1", type: "web_search", query: "docs", output: "ok" } },
    { type: "item.started", item: { id: "r1", type: "reasoning", text: "weighing options" } },
    { type: "item.completed", item: { id: "a1", type: "agent_message", phase: "commentary", text: "Checking now" } },
    { type: "turn.failed", error: { message: "turn broke" } },
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["tool", "tool", "tool", "tool", "thinking", "text", "error"]);
  assert.equal(items[0].text, "running: npm test");
  assert.equal(items[0].state, "failed");
  assert.equal(items[0].detail, "failed output");
  assert.equal(items[1].text, "editing src/a.js, w/b.js");
  assert.equal(items[1].state, "done");
  assert.equal(items[2].text, "using hub/search");
  assert.equal(items[2].detail, "found");
  assert.equal(items[3].text, "searching the web: docs");
  assert.equal(items[4].text, "weighing options");
  assert.equal(items[5].text, "Checking now");
  assert.equal(items[6].text, "turn broke");
});

test("codex app-server: item deltas join into one message and completion replaces it", () => {
  const transcript = createLiveTranscript();
  const items = collect("codex", [
    { method: "item/agentMessage/delta", params: { itemId: "m1", delta: "Hel" } },
    { method: "item/agentMessage/delta", params: { itemId: "m1", delta: "lo" } },
    { method: "item/completed", params: { item: { id: "m1", type: "agentMessage", text: "Hello!" } } },
    { method: "item/started", params: { item: { id: "c1", type: "commandExecution", command: "/bin/bash -lc 'npm test'" } } },
    { method: "item/completed", params: { item: { id: "c1", type: "commandExecution", exitCode: 0, aggregatedOutput: "all good" } } },
    { method: "item/completed", params: { item: { id: "c2", type: "commandExecution", command: "npm test", exitCode: 1, aggregatedOutput: "1 failed" } } },
    { method: "item/completed", params: { item: { id: "f1", type: "fileChange", changes: [{ path: "/w/a.js" }], status: "declined" } } },
    { method: "item/completed", params: { item: { id: "r1", type: "reasoning", summary: ["First", "Then"], content: [] } } },
  ], transcript);
  assert.deepEqual(items.map((item) => item.kind), ["text", "tool", "tool", "tool", "thinking"]);
  assert.deepEqual([items[2].state, items[2].detail], ["failed", "1 failed"]);
  assert.equal(items[3].state, "failed");
  assert.equal(items[4].text, "First\n\nThen");
  assert.equal(items[0].text, "Hello!");
  assert.equal(items[1].text, "running: npm test");
  assert.equal(items[1].state, "done");
  assert.equal(items[1].detail, "all good");
});

test("ACP updates: joined chunks, tool call and tool call updates", () => {
  const items = collect("deepseek", [
    { method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } } } },
    { method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "m" } } } },
    { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } } } },
    { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "!" } } } },
    { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "read", rawInput: { file_path: "x/y.js" } } } },
    { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "done!" } }] } } },
    { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc2", title: "write", rawInput: { file_path: "z.js" } } } },
    { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc2", status: "failed", rawOutput: "denied" } } },
    { method: "session/update", params: { update: { sessionUpdate: "plan", entries: [] } } },
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["thinking", "text", "tool", "tool"]);
  assert.equal(items[0].text, "hmm");
  assert.equal(items[1].text, "Hi!");
  assert.equal(items[2].text, "reading x/y.js");
  assert.equal(items[2].state, "done");
  assert.equal(items[2].detail, "done!");
  assert.equal(items[3].state, "failed");
  assert.equal(items[3].detail, "denied");
});

test("a key split over two stream pieces is never shown, and the rest of a text is not lost", () => {
  const transcript = createLiveTranscript();
  const ops = [
    { type: "thinking", text: "key sk-abcdef" },
    { type: "thinking", text: "ghijklmnop" },
    { type: "text", text: "It is sk-abcdefghijklmnop" },
    { type: "text", text: "qrstuv" },
    { type: "tool_call", callId: "c1", tool: "read", input: { file_path: "a.js" } },
    { type: "text", text: "See https" },
  ].flatMap((event) => transcript.event("dsh", event));
  ops.push(...transcript.finish());
  assert.deepEqual(transcript.finish(), []);
  assert.doesNotMatch(JSON.stringify(ops), /sk-|ghijkl|qrstuv/);
  const items = [];
  for (const op of ops) applyItem(items, op);
  assert.deepEqual(items.map((item) => item.text), ["key ***", "It is ***", "reading a.js", "See https"]);
});

test("codex deltas hold back a split key, and the finished message replaces them", () => {
  const delta = (text) => ({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: text } });
  const cutOff = createLiveTranscript();
  const items = collect("codex", [delta("use ghp_abcdef"), delta("ghijklmnopqrstuv")], cutOff);
  assert.equal(items[0].text, "use ");
  for (const op of cutOff.finish()) applyItem(items, op);
  assert.equal(items[0].text, "use ***", "a message that never got its end");

  const whole = createLiveTranscript();
  const done = collect("codex", [
    delta("use s"), { method: "item/completed", params: { item: { id: "m1", type: "agentMessage", text: "use spaces" } } },
  ], whole);
  assert.deepEqual([done[0].text, whole.finish()], ["use spaces", []]);
});

test("prose is not mangled by redact; tokens and URL logins are masked", () => {
  assert.equal(maskKeys("more tokens than expected, keep key=value prose"), "more tokens than expected, keep key=value prose");
  assert.equal(maskKeys("use sk-abcdefghijklmnop and ghp_abcdefghijklmnopqrstuv"), "use *** and ***");
  assert.equal(maskKeys("https://user:pw@example.com/x"), "https://example.com/x");
  assert.equal(maskKeys("AIzaSyABCDEFGHIJKLMNOPQRSTUV"), "***");
  const items = collect("claude", [
    { type: "assistant", message: { content: [{ type: "text", text: "more tokens than a key goes through sk-abcdefghijklmnop" }] } },
  ]);
  assert.equal(items[0].text, "more tokens than a key goes through ***");
});

test("caps cut item text and detail, sample snapshots stay within limits, and item lists drop the oldest", () => {
  const items = collect("codex", [
    { type: "item.completed", item: { id: "c1", type: "command_execution", command: "run", exit_code: 0, aggregated_output: "x".repeat(1000) } },
    { type: "item.completed", item: { id: "a1", type: "agent_message", text: "y".repeat(LIMITS.text + 100) } },
  ]);
  assert.equal(items[0].detail.length, LIMITS.detail);
  assert.ok(items[0].detail.endsWith("…"));
  assert.equal(items[1].text.length, LIMITS.text);
  assert.ok(items[1].text.endsWith("…"));

  const transcript = createLiveTranscript();
  const joined = [];
  for (let i = 0; i < 100; i += 1) {
    for (const op of transcript.event("dsh", { type: "text", delta: "z".repeat(300) })) applyItem(joined, op);
  }
  assert.equal(joined.length, 1);
  assert.equal(joined[0].text.length, LIMITS.text);
  assert.ok(joined[0].text.endsWith("…"));

  const many = [];
  for (let i = 0; i < LIMITS.items + 5; i += 1) {
    applyItem(many, { key: `k${i}`, kind: "text", text: `t${i}` });
  }
  assert.equal(many.length, LIMITS.items);
  assert.equal(many[0].key, "k5");
});

test("updated items replace text and state but keep what the update leaves out", () => {
  const items = [];
  applyItem(items, { key: "k1", kind: "tool", text: "reading a.js", state: "running" });
  applyItem(items, { key: "k1", kind: "tool", state: "done", detail: "ok" });
  assert.deepEqual(items[0], { key: "k1", kind: "tool", text: "reading a.js", state: "done", detail: "ok" });
  applyItem(items, { key: "k2", kind: "text", text: "Hello", append: true });
  applyItem(items, { key: "k2", kind: "text", text: " world", append: true });
  assert.equal(items[1].text, "Hello world");
  applyItem(items, { key: "k2", kind: "text", text: "Replaced" });
  assert.equal(items[1].text, "Replaced");
});

test("odd events never throw and info and end fields follow the contract", () => {
  const transcript = createLiveTranscript();
  const odd = [
    null, 42, "text", [], {}, { event: "step_update" }, { event: "step_update", step_update: null },
    { type: "assistant", message: { content: [null, 5, { type: "tool_use", id: {}, name: null, input: [] }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "missing", content: null }] } },
    { type: "item.started", item: { type: "file_change", changes: "nope" } },
    { type: "tool_call", tool: null, input: [] },
    { method: "session/update", params: { update: null } },
    { method: "item/agentMessage/delta", params: { delta: null } },
    { event: "error", error: { toString() { throw new Error("bad"); } } },
  ];
  for (const kind of ["claude", "agy", "codex", "dsh", "deepseek", "constructor", "__proto__", undefined]) {
    for (const event of odd) assert.doesNotThrow(() => transcript.event(kind, event));
  }
  assert.equal(createLiveTranscript().event("claude", { type: "assistant", message: { content: [{ type: "text", text: "" }] } }).length, 0);

  const info = normalizeInfo({
    caller: "c".repeat(100), agent: "a", title: "t", model: null, effort: null, readOnly: true,
    folder: "f".repeat(200), parent: "p", panel: null, started: 12, resumed: false, prompt: "q".repeat(LIMITS.prompt + 10), extra: "drop",
  });
  assert.equal(info.caller.length, 64);
  assert.equal(info.folder.length, LIMITS.folder);
  assert.equal(info.prompt.length, LIMITS.prompt);
  assert.equal(info.prompt.endsWith("…"), true);
  assert.equal(Object.hasOwn(info, "extra"), false);
  assert.equal(info.model, null);
  assert.equal(normalizeInfo(null), undefined);

  const end = normalizeEnd({ status: "failed", at: 5, answer: "a".repeat(LIMITS.answer + 5), error: "e".repeat(LIMITS.error + 5) });
  assert.equal(end.answer.length, LIMITS.answer);
  assert.equal(end.error.length, LIMITS.error);
  assert.equal(normalizeEnd({ status: "unknown" }), undefined);
  assert.equal(cut("abcdef", 4), "abc…");
});

test("agy steps that were denied, cancelled or rejected are shown as failed", () => {
  for (const state of ["DENIED", "CANCELLED", "FAILED", "REJECTED"]) {
    const step = (value) => ({ event: "step_update", step_update: { state: value, step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "dir" } } } });
    const items = collect("agy", [step("ACTIVE"), step(state)]);
    assert.deepEqual(items.map((item) => item.state), ["failed"], state);
  }
});
