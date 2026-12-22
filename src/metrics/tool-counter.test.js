import test from "node:test";
import assert from "node:assert/strict";
import {
  TOOL_COUNTER_LIMITS,
  classifyAntigravityCall,
  classifyToolName,
  createToolCounter,
} from "./tool-counter.js";

test("classifies explicit hub namespaces, ordinary coding tools and ambiguous bare names", () => {
  const hub = [
    "mcp__agent-hub__find_files",
    "mcp__agent-hub__ask_codex",
    "mcp__agent_hub__pipeline",
    "mcp__agenthub__wait_jobs",
    "agent-hub/find_files",
    "agent_hub__get_skills",
    "agent-hub:list_agents",
    "agent-hub.list_models",
    "mcp(agent-hub/get_skills)",
    "  MCP__AGENT-HUB__Find_Files  ",
  ];
  for (const name of hub) assert.equal(classifyToolName(name), "hub", name);

  const other = [
    "Bash", "Read", "Edit", "Write", "Grep", "Glob", "MultiEdit", "NotebookEdit",
    "WebFetch", "WebSearch", "run_command", "read_file", "write_file", "edit_file",
    "view_file", "replace_file_content", "command_execution", "commandExecution",
    "fileChange", "web_search", "todo_write", "apply_patch",
    "mcp__github__create_issue", "mcp(github/create_issue)", "github/create_issue",
    "mcp__other__find_files", "hub/search",
  ];
  for (const name of other) assert.equal(classifyToolName(name), "other", name);

  const unknown = [
    "find_files", "find_symbol", "hybrid_search", "project_index", "pipeline",
    "wait_jobs", "ask_codex", "ask_panel", "get_skills", "delegate_search",
    "list_agents", "some_custom_tool", "", "   ", "mcp__agent-hub__", "agent-hub",
    null, undefined, 42, {}, ["Bash"], Symbol("Bash"),
  ];
  for (const name of unknown) {
    assert.equal(classifyToolName(name), "unknown", typeof name === "symbol" ? "Symbol" : JSON.stringify(name));
  }
});

test("Claude stream-json counts every tool_use block once, deduped by stable id when present", () => {
  const counter = createToolCounter();
  const event = {
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "secret text" },
        { type: "thinking", thinking: "secret thought" },
        { type: "tool_use", id: "tu1", name: "mcp__agent-hub__find_files", input: { query: "TOP SECRET", token: "sk-secret" } },
        { type: "tool_use", id: "tu2", name: "Bash", input: { command: "echo TOP SECRET" } },
        { type: "tool_use", id: "tu3", name: "find_files", input: { query: "ambiguous" } },
      ],
    },
  };
  counter.observe("claude", event);
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 1, unknown: 1 });

  // Replayed assistant events with the same tool_use ids are not counted again.
  counter.observe("claude", event);
  counter.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "Read" }] } });
  counter.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "tu4", name: "Read" }] } });
  counter.observe("claude", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "result" }] } });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 2, unknown: 1 });

  // Without an id each tool_use block is still counted once per occurrence.
  counter.observe("claude", {
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Grep" }, { type: "tool_use", id: 0, name: "Glob" }] },
  });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 4, unknown: 1 });
});

test("Codex exec and app-server items count once across started/completed, completion-only and anonymous pairs", () => {
  const counter = createToolCounter();
  // exec started + completed share an id.
  counter.observe("codex", { type: "item.started", item: { id: "c1", type: "command_execution", command: "TOP SECRET" } });
  counter.observe("codex", { type: "item.completed", item: { id: "c1", type: "command_execution", exit_code: 0, aggregated_output: "TOP SECRET" } });
  counter.observe("codex", { type: "item.completed", item: { id: "c1", type: "command_execution", exit_code: 0 } });
  // app-server camelCase aliases.
  counter.observe("codex", { method: "item/started", params: { item: { id: "c2", type: "commandExecution", command: "TOP SECRET" } } });
  counter.observe("codex", { method: "item/completed", params: { item: { id: "c2", type: "commandExecution", exitCode: 0 } } });
  // Completion-only web search and camelCase file change.
  counter.observe("codex", { type: "item.completed", item: { id: "w1", type: "web_search", query: "TOP SECRET" } });
  counter.observe("codex", { method: "item/completed", params: { item: { id: "f1", type: "fileChange", changes: [{ path: "TOP SECRET" }] } } });
  // Agent Hub MCP tool through an explicit server name is hub; another MCP server is other.
  counter.observe("codex", { type: "item.started", item: { id: "m1", type: "mcp_tool_call", server: "agent-hub", tool: "find_files", arguments: { query: "TOP SECRET" } } });
  counter.observe("codex", { type: "item.completed", item: { id: "m1", type: "mcp_tool_call", server: "agent-hub", tool: "find_files", result: "TOP SECRET" } });
  counter.observe("codex", { method: "item/completed", params: { item: { id: "m2", type: "mcpToolCall", server: "github", tool: "create_issue" } } });
  // Missing server and bare ambiguous tool name cannot be guessed as hub.
  counter.observe("codex", { type: "item.completed", item: { id: "m3", type: "mcp_tool_call", tool: "pipeline" } });
  // Non-tool items are ignored.
  counter.observe("codex", { type: "item.completed", item: { id: "r1", type: "reasoning", text: "TOP SECRET" } });
  counter.observe("codex", { type: "item.completed", item: { id: "a1", type: "agent_message", text: "TOP SECRET" } });
  // Anonymous started + completed pairs and completion-only anonymous items count once.
  counter.observe("codex", { type: "item.started", item: { type: "command_execution", command: "TOP SECRET" } });
  counter.observe("codex", { type: "item.completed", item: { type: "command_execution", exit_code: 0 } });
  counter.observe("codex", { type: "item.completed", item: { type: "file_change", changes: [] } });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 7, unknown: 1 });

  const lateId = createToolCounter();
  lateId.observe("codex", { type: "item.started", item: { type: "web_search" } });
  lateId.observe("codex", { type: "item.completed", item: { id: "w9", type: "web_search" } });
  lateId.observe("codex", { type: "item.completed", item: { id: "w9", type: "web_search" } });
  assert.deepEqual(lateId.snapshot(), { hub: 0, other: 1, unknown: 0 });
});

test("a Codex item of any other kind counts as a tool, unless it is only text", () => {
  const counter = createToolCounter();
  const done = (item) => counter.observe("codex", { type: "item.completed", item });
  const doneInApp = (item) => counter.observe("codex", { method: "item/completed", params: { item } });
  for (const type of ["agent_message", "reasoning", "todo_list", "error"]) done({ id: type, type });
  for (const type of ["userMessage", "hookPrompt", "agentMessage", "plan", "reasoning", "contextCompaction", "enteredReviewMode", "exitedReviewMode"]) doneInApp({ id: type, type });
  done({ id: "x" });
  done({ id: "x", type: 5 });
  assert.deepEqual(counter.snapshot(), { hub: 0, other: 0, unknown: 0 });
  counter.observe("codex", { type: "item.started", item: { id: "c1", type: "collab_tool_call" } });
  done({ id: "c1", type: "collab_tool_call" });
  doneInApp({ id: "c2", type: "collabAgentToolCall" });
  doneInApp({ id: "c3", type: "dynamicToolCall" });
  done({ id: "c4", type: "a_kind_of_next_year" });
  done({ type: "a_kind_of_next_year" });
  assert.deepEqual(counter.snapshot(), { hub: 0, other: 3, unknown: 2 });
});

test("Antigravity tool steps count once per step index or id, including completion-only steps", () => {
  const counter = createToolCounter();
  const step = (fields) => ({ event: "step_update", step_update: { step_type: "tool", ...fields } });
  counter.observe("agy", step({ step_index: 1, state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "TOP SECRET" } } }));
  counter.observe("agy", step({ step_index: 1, state: "DONE", tool_name: "read_file", tool_info: { output: "TOP SECRET" } }));
  counter.observe("agy", { event: "step_update", step_update: { step_id: "s2", step_type: "tool", state: "ACTIVE", tool_name: "mcp__agent-hub__find_files" } });
  counter.observe("antigravity", { event: "step_update", step_update: { step_id: "s2", step_type: "tool", state: "ERROR", tool_name: "mcp__agent-hub__find_files" } });
  counter.observe("antigravity", step({ step_index: 0, state: "ACTIVE", tool_name: "run_command" }));
  counter.observe("agy", step({ step_index: 3, state: "DONE", tool_name: "pipeline" }));
  // Anonymous steps pair by tool name; completion-only anonymous steps still count.
  counter.observe("agy", step({ state: "ACTIVE", tool_name: "glob" }));
  counter.observe("agy", step({ state: "DONE", tool_name: "glob" }));
  counter.observe("agy", step({ state: "ERROR", tool_name: "write_file" }));
  // Non-tool steps and results are ignored.
  counter.observe("agy", { event: "step_update", step_update: { step_index: 4, step_type: "agent_response", state: "ACTIVE" } });
  counter.observe("agy", { event: "result", result: { status: "SUCCESS", response: "TOP SECRET" } });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 4, unknown: 1 });
});

test("DeepSeek headless tool_call events dedupe by call id and count id-less calls once each", () => {
  const counter = createToolCounter();
  counter.observe("dsh", { type: "tool_call", callId: "c1", tool: "read", input: { file_path: "TOP SECRET", content: "sk-secret" } });
  counter.observe("dsh", { type: "tool_result", callId: "c1", result: "TOP SECRET" });
  counter.observe("dsh", { type: "tool_call", callId: "c1", tool: "read", input: {} });
  counter.observe("deepseek", { type: "tool_call", callId: "c2", tool: "mcp__agent-hub__pipeline" });
  counter.observe("deepseek", { type: "tool_call", tool: "Bash", input: { command: "TOP SECRET" } });
  counter.observe("dsh", { type: "thinking", text: "TOP SECRET" });
  counter.observe("dsh", { type: "text", content: "TOP SECRET" });
  counter.observe("dsh", { type: "status", phase: "step_end" });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 2, unknown: 0 });
});

test("ACP tool_call and tool_call_update share one call id and completion-only updates count once", () => {
  const counter = createToolCounter();
  const update = (value) => ({ method: "session/update", params: { update: value } });
  counter.observe("dsh", update({ sessionUpdate: "tool_call", toolCallId: "tc1", title: "read", rawInput: { file_path: "TOP SECRET", content: "sk-secret" } }));
  counter.observe("dsh", update({ sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "completed", content: [{ type: "content", content: { type: "text", text: "TOP SECRET" } }] }));
  counter.observe("dsh", update({ sessionUpdate: "tool_call", toolCallId: "tc1", title: "read", rawInput: {} }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call", toolCallId: "tc2", title: "mcp__agent-hub__hybrid_search", rawInput: {} }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", toolCallId: "tc2", status: "completed" }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", toolCallId: "tc3", title: "write", status: "completed" }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", toolCallId: "tc4", status: "completed" }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", toolCallId: "tc5", title: "mcp__agent-hub__wait_jobs" }));
  // Anonymous tool_call followed by its update counts once; an unmatched update counts when named.
  counter.observe("deepseek", update({ sessionUpdate: "tool_call", title: "read" }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", title: "read", status: "completed" }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", status: "failed" }));
  counter.observe("deepseek", update({ sessionUpdate: "tool_call_update", title: "find_files", status: "completed" }));
  counter.observe("deepseek", update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TOP SECRET" } }));
  counter.observe("deepseek", update({ sessionUpdate: "plan", entries: [] }));
  assert.deepEqual(counter.snapshot(), { hub: 2, other: 3, unknown: 2 });
});

test("malformed and hostile events never throw and never leave partial counts", () => {
  const odd = [
    null, undefined, 42, "text", [], {},
    { type: "assistant", message: null },
    { type: "assistant", message: { content: "not an array" } },
    { type: "assistant", message: { content: [null, 5, "x", { type: "tool_use" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: {}, name: null, input: [] }] } },
    { type: "item.started", item: null },
    { type: "item.completed", item: { type: "file_change", changes: "nope" } },
    { type: "item.completed", item: { type: "command_execution", id: {}, exit_code: 1 } },
    { method: "item/completed", params: null },
    { event: "step_update", step_update: null },
    { event: "step_update", step_update: { step_type: "tool" } },
    { event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: null } },
    { event: "step_update", step_update: { step_type: "tool", state: "DONE", tool_info: { parameters: null } } },
    { type: "tool_call", tool: null, input: [] },
    { method: "session/update", params: { update: null } },
    { method: "session/update", params: null },
    { method: "session/update", params: { update: { sessionUpdate: "tool_call", title: null, rawInput: [] } } },
  ];
  const kinds = ["claude", "agy", "antigravity", "codex", "dsh", "deepseek", "constructor", "__proto__", undefined, null, 42];
  for (const kind of kinds) {
    for (const event of odd) {
      const counter = createToolCounter();
      assert.doesNotThrow(() => counter.observe(kind, event));
      const snapshot = counter.snapshot();
      for (const key of ["hub", "other", "unknown"]) {
        assert.ok(Number.isInteger(snapshot[key]) && snapshot[key] >= 0, `${String(kind)} ${key}`);
      }
    }
  }

  const hostileType = {};
  Object.defineProperty(hostileType, "type", { get() { throw new Error("boom"); } });
  const hostileMessage = { type: "assistant" };
  Object.defineProperty(hostileMessage, "message", { get() { throw new Error("boom"); } });
  for (const [kind, event] of [["claude", hostileType], ["claude", hostileMessage], [undefined, hostileType]]) {
    const counter = createToolCounter();
    assert.doesNotThrow(() => counter.observe(kind, event));
    assert.deepEqual(counter.snapshot(), { hub: 0, other: 0, unknown: 0 });
  }
});

test("counters keep no sensitive event fields and snapshots are fresh plain count objects", () => {
  const counter = createToolCounter();
  const secrets = ["sk-TOPSECRET123456", "C:\\private\\secret.txt", "rm -rf /secret", "TOP_SECRET_PROMPT", "TOP_SECRET_OUTPUT"];
  counter.observe("claude", {
    type: "assistant",
    message: { content: [{ type: "tool_use", id: `id-${secrets[0]}`, name: "mcp__agent-hub__find_files", input: { path: secrets[1], command: secrets[2], prompt: secrets[3] } }] },
  });
  counter.observe("codex", {
    type: "item.completed",
    item: { id: "c1", type: "mcp_tool_call", server: "agent-hub", tool: "ask_panel", arguments: { prompt: secrets[3] }, result: secrets[4], output: secrets[1], command: secrets[2] },
  });
  counter.observe("agy", {
    event: "step_update",
    step_update: { step_index: 1, step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { parameters: { CommandLine: secrets[2] }, output: secrets[4], error: { message: secrets[3] } } },
  });
  counter.observe("dsh", { type: "tool_call", callId: "c2", tool: "Bash", input: { command: secrets[2] } });
  const snapshot = counter.snapshot();
  assert.deepEqual(snapshot, { hub: 2, other: 2, unknown: 0 });
  assert.deepEqual(Object.keys(snapshot).sort(), ["hub", "other", "unknown"]);
  const serialized = JSON.stringify(snapshot);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, secret);
  assert.equal(JSON.stringify(counter), "{}");
  snapshot.hub = 999;
  assert.equal(counter.snapshot().hub, 2);
});

test("kind aliases and shape detection work, and dedupe memory and per-event work stay bounded", () => {
  const alias = createToolCounter();
  const step = { event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "read_file" } };
  alias.observe("agy", step);
  alias.observe("antigravity", { ...step, step_update: { ...step.step_update, state: "DONE" } });
  assert.deepEqual(alias.snapshot(), { hub: 0, other: 1, unknown: 0 });

  const detected = createToolCounter();
  detected.observe(undefined, { type: "tool_call", callId: "x", tool: "Read" });
  detected.observe("unknown-kind", { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "y", title: "Bash" } } });
  assert.deepEqual(detected.snapshot(), { hub: 0, other: 2, unknown: 0 });

  const bounded = createToolCounter();
  const limit = TOOL_COUNTER_LIMITS.seenIds;
  for (let index = 0; index < limit; index += 1) {
    bounded.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: `id-${index}`, name: "Read" }] } });
  }
  assert.equal(bounded.snapshot().other, limit);
  bounded.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: `id-${limit - 1}`, name: "Read" }] } });
  assert.equal(bounded.snapshot().other, limit);
  bounded.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "id-new", name: "Read" }] } });
  assert.equal(bounded.snapshot().other, limit + 1);
  bounded.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "id-new", name: "Read" }] } });
  assert.equal(bounded.snapshot().other, limit + 1);
  bounded.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "id-0", name: "Read" }] } });
  assert.equal(bounded.snapshot().other, limit + 2, "oldest dedupe id was evicted by the bounded window");

  const capped = createToolCounter();
  const blocks = Array.from({ length: TOOL_COUNTER_LIMITS.callsPerEvent + 20 }, (_, index) => ({ type: "tool_use", id: `b${index}`, name: "Read" }));
  capped.observe("claude", { type: "assistant", message: { content: blocks } });
  assert.equal(capped.snapshot().other, TOOL_COUNTER_LIMITS.callsPerEvent);
});

test("interleaved anonymous and identified Codex MCP calls stay in their own buckets", () => {
  const counter = createToolCounter();
  counter.observe("codex", {
    type: "item.started",
    item: { type: "mcp_tool_call", server: "other-server", tool: "search" },
  });
  counter.observe("codex", {
    type: "item.completed",
    item: { type: "mcp_tool_call", id: "hub-1", server: "agent-hub", tool: "find_files" },
  });
  counter.observe("codex", {
    type: "item.completed",
    item: { type: "mcp_tool_call", server: "other-server", tool: "search" },
  });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 1, unknown: 0 });
});

test("an Antigravity MCP call counts for the server it names", () => {
  for (const [args, bucket] of [
    [{ ServerName: '"agent-hub"', ToolName: '"find_files"' }, "hub"], [{ ServerName: "agent-hub", ToolName: "x" }, "hub"],
    [{ ServerName: '"github"', ToolName: '"search"' }, "other"], [{}, "unknown"], [undefined, "unknown"], [{ ServerName: 5 }, "unknown"],
  ]) assert.equal(classifyAntigravityCall("call_mcp_tool", args), bucket, JSON.stringify(args));
  assert.equal(classifyAntigravityCall("run_command", { ServerName: "agent-hub" }), "other", "only MCP calls name a server");
  const counter = createToolCounter();
  counter.observe("agy", { event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "call_mcp_tool", tool_info: { parameters: { ServerName: "agent-hub" } } } });
  assert.deepEqual(counter.snapshot(), { hub: 1, other: 0, unknown: 0 });
});

test("public limits, explicit kinds and shape detection cover every format", () => {
  assert.deepEqual(TOOL_COUNTER_LIMITS, { seenIds: 2048, pendingKeys: 64, callsPerEvent: 256 });

  const overridden = createToolCounter();
  overridden.observe("claude", { type: "tool_call", callId: "x", tool: "Read" });
  overridden.observe("codex", { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Read" }] } });
  overridden.observe("agy", { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "y", title: "Bash" } } });
  overridden.observe("dsh", { event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "read_file" } });
  assert.deepEqual(overridden.snapshot(), { hub: 0, other: 0, unknown: 0 }, "an explicit kind must override event shape detection");

  const detected = createToolCounter();
  detected.observe(undefined, { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Read" }] } });
  detected.observe(undefined, { type: "item.started", item: { id: "g", type: "command_execution" } });
  detected.observe(undefined, { type: "item.completed", item: { id: "h", type: "web_search" } });
  detected.observe(undefined, { method: "item/started", params: { item: { id: "b", type: "command_execution" } } });
  detected.observe(undefined, { method: "item/completed", params: { item: { id: "c", type: "web_search" } } });
  detected.observe(undefined, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "d", title: "Bash" } } });
  detected.observe(undefined, { type: "tool_call", callId: "e", tool: "Read" });
  detected.observe(undefined, { event: "step_update", step_update: { step_id: "f", step_type: "tool", state: "DONE", tool_name: "read_file" } });
  assert.deepEqual(detected.snapshot(), { hub: 0, other: 8, unknown: 0 }, "all four formats are detected without an explicit kind");
});

test("Claude blocks without usable ids count on every occurrence and only assistant events count", () => {
  const noIds = createToolCounter();
  noIds.observe("claude", {
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", name: "Read" },
        { type: "tool_use", name: "Read" },
        { type: "tool_use", id: "   ", name: "Bash" },
      ],
    },
  });
  assert.deepEqual(noIds.snapshot(), { hub: 0, other: 3, unknown: 0 }, "id-less Claude blocks count once per occurrence");

  const whitespaceIds = createToolCounter();
  for (const name of ["Read", "Bash"]) {
    whitespaceIds.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "   ", name }] } });
  }
  assert.deepEqual(whitespaceIds.snapshot(), { hub: 0, other: 2, unknown: 0 }, "whitespace-only ids are not dedupe identities");

  const notAssistant = createToolCounter();
  notAssistant.observe("claude", { type: "user", message: { content: [{ type: "tool_use", id: "u1", name: "Read" }] } });
  assert.deepEqual(notAssistant.snapshot(), { hub: 0, other: 0, unknown: 0 }, "only assistant events are Claude tool calls");
});

test("malformed Claude content blocks are skipped while valid blocks in the same event still count", () => {
  const counter = createToolCounter();
  counter.observe("claude", {
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "b1", name: "Read" },
        null,
        5,
        "x",
        [],
        {},
        { type: "text", text: "not a tool" },
        { type: "tool_use", id: "b2", name: "Bash" },
      ],
    },
  });
  assert.deepEqual(counter.snapshot(), { hub: 0, other: 2, unknown: 0 });
});

test("Codex and ACP identities and fallback ids keep distinct calls apart", () => {
  const serverOther = createToolCounter();
  serverOther.observe("codex", { type: "item.completed", item: { id: "h1", type: "mcp_tool_call", server: "other", tool: "mcp__agent-hub__find_files" } });
  assert.deepEqual(serverOther.snapshot(), { hub: 1, other: 0, unknown: 0 }, "an explicit hub tool name is hub even on another server");

  const distinctMcp = createToolCounter();
  distinctMcp.observe("codex", { type: "item.started", item: { type: "mcp_tool_call", server: "github", tool: "aread" } });
  distinctMcp.observe("codex", { type: "item.completed", item: { type: "mcp_tool_call", server: "github", tool: "bread" } });
  assert.deepEqual(distinctMcp.snapshot(), { hub: 0, other: 2, unknown: 0 }, "mcp tool names differing in the first character must not pair");

  const distinctServer = createToolCounter();
  distinctServer.observe("codex", { type: "item.started", item: { type: "mcp_tool_call", server: "xgithub", tool: "search" } });
  distinctServer.observe("codex", { type: "item.completed", item: { type: "mcp_tool_call", server: "ygithub", tool: "search" } });
  assert.deepEqual(distinctServer.snapshot(), { hub: 0, other: 2, unknown: 0 }, "mcp server names differing in the first character must not pair");

  const missingTool = createToolCounter();
  missingTool.observe("codex", { type: "item.started", item: { type: "mcp_tool_call", server: "github" } });
  missingTool.observe("codex", { type: "item.completed", item: { type: "mcp_tool_call", server: "github" } });
  assert.deepEqual(missingTool.snapshot(), { hub: 0, other: 1, unknown: 0 }, "a missing mcp tool name does not throw and still pairs");

  const nonMcp = createToolCounter();
  nonMcp.observe("codex", { type: "item.started", item: { type: "command_execution", server: "a", tool: "one" } });
  nonMcp.observe("codex", { type: "item.completed", item: { type: "command_execution", server: "b", tool: "two" } });
  assert.deepEqual(nonMcp.snapshot(), { hub: 0, other: 1, unknown: 0 }, "non-mcp anonymous items pair by type and bucket only");

  const fallback = createToolCounter();
  fallback.observe("dsh", { type: "tool_call", call_id: "id-1", tool: "Read" });
  fallback.observe("dsh", { type: "tool_call", call_id: "id-1", tool: "Read" });
  fallback.observe("dsh", { type: "tool_call", callId: "", call_id: "id-1", tool: "Bash" });
  assert.deepEqual(fallback.snapshot(), { hub: 0, other: 1, unknown: 0 }, "the call_id fallback is used and deduped");

  const duplicateStart = createToolCounter();
  duplicateStart.observe("codex", { type: "item.started", item: { id: "dup", type: "command_execution" } });
  duplicateStart.observe("codex", { type: "item.started", item: { id: "dup", type: "command_execution" } });
  assert.deepEqual(duplicateStart.snapshot(), { hub: 0, other: 1, unknown: 0 }, "a repeated identified start counts once");

  const acp = createToolCounter();
  const update = (value) => ({ method: "session/update", params: { update: value } });
  acp.observe("dsh", update({ sessionUpdate: "tool_call_update", toolCallId: "t1", tool: "mcp__agent-hub__find_files" }));
  acp.observe("dsh", update({ sessionUpdate: "tool_call_update", toolCallId: "t2", tool: null, name: "Read" }));
  acp.observe("dsh", update({ sessionUpdate: "tool_call_update", toolCallId: "t3", title: "Bash" }));
  assert.deepEqual(acp.snapshot(), { hub: 1, other: 2, unknown: 0 }, "ACP uses tool, then name, then title");
});

test("anonymous Antigravity pending tokens match only equal normalized names within the cap", () => {
  const step = (name, state) => ({ event: "step_update", step_update: { step_type: "tool", state, tool_name: name } });

  const firstChar = createToolCounter();
  firstChar.observe("agy", step("glob", "ACTIVE"));
  firstChar.observe("agy", step("xlob", "DONE"));
  assert.deepEqual(firstChar.snapshot(), { hub: 0, other: 1, unknown: 1 }, "names differing in the first character must not pair");

  const rawFallback = createToolCounter();
  rawFallback.observe("agy", step("---", "ACTIVE"));
  rawFallback.observe("agy", step("_--", "DONE"));
  assert.deepEqual(rawFallback.snapshot(), { hub: 0, other: 0, unknown: 2 }, "raw fallback names differing in the first character must not pair");

  const normalizedPair = createToolCounter();
  normalizedPair.observe("agy", step("read_file", "ACTIVE"));
  normalizedPair.observe("agy", step("read-file", "DONE"));
  assert.deepEqual(normalizedPair.snapshot(), { hub: 0, other: 1, unknown: 0 }, "names with the same normalized token pair");

  const capped = createToolCounter();
  capped.observe("agy", step("a".repeat(64) + "x", "ACTIVE"));
  capped.observe("agy", step("a".repeat(64) + "y", "DONE"));
  assert.deepEqual(capped.snapshot(), { hub: 0, other: 0, unknown: 1 }, "normalized names are capped at 64 characters");

  const rawCapped = createToolCounter();
  rawCapped.observe("agy", step("-".repeat(64) + "-", "ACTIVE"));
  rawCapped.observe("agy", step("-".repeat(64) + "_", "DONE"));
  assert.deepEqual(rawCapped.snapshot(), { hub: 0, other: 0, unknown: 1 }, "raw fallback names are capped at 64 characters");
});

test("anonymous pending keys stay bounded and count unmatched completions exactly", () => {
  const step = (name, state) => ({ event: "step_update", step_update: { step_type: "tool", state, tool_name: name } });

  const repeated = createToolCounter();
  repeated.observe("agy", step("glob", "ACTIVE"));
  repeated.observe("agy", step("glob", "ACTIVE"));
  repeated.observe("agy", step("glob", "DONE"));
  repeated.observe("agy", step("glob", "DONE"));
  repeated.observe("agy", step("glob", "DONE"));
  assert.deepEqual(repeated.snapshot(), { hub: 0, other: 3, unknown: 0 }, "two starts pair with two completions; the third completion counts");

  const bounded = createToolCounter();
  for (let index = 0; index < 64; index += 1) bounded.observe("agy", step(`tool_${index}`, "ACTIVE"));
  bounded.observe("agy", step("tool_64", "ACTIVE"));
  bounded.observe("agy", step("tool_64", "DONE"));
  assert.deepEqual(bounded.snapshot(), { hub: 0, other: 0, unknown: 66 }, "a new pending key beyond the limit is not remembered");
});
