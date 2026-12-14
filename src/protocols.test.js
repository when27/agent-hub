import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createProtocol } from "./protocols.js";
import { loadConfig } from "./config.js";

function harness(name, sessionId, readOnly = false) {
  const sent = [], replies = [], failures = [];
  const protocol = createProtocol({
    agent: loadConfig().agents[name], cwd: process.cwd(), sessionId, readOnly,
    model: name === "deepseek" ? undefined : "manual-model",
    send: event => sent.push(event), done: reply => replies.push(reply), fail: error => failures.push(error),
  });
  protocol.start();
  protocol.prompt("first");
  return { protocol, sent, replies, failures,
    reply(result) { protocol.receive({ id: sent.at(-1).id, result, jsonrpc: "2.0" }); },
  };
}

for (const name of ["claude", "antigravity"]) {
  test(name + " sends one message per prompt and ignores intermediate events", () => {
    const { protocol, sent, replies, failures } = harness(name, "old-id");
    assert.ok(protocol.args.includes("manual-model"));
    assert.ok(protocol.args.includes("old-id"));
    assert.ok(!protocol.args.includes("--dangerously-skip-permissions"));
    for (const text of ["first", "second"]) {
      if (text === "second") protocol.prompt(text);
      assert.equal(sent.at(-1).message.content, text);
      protocol.receive({ type: "assistant", event: "step_update" });
      protocol.receive(name === "claude"
        ? { type: "result", subtype: "success", session_id: "old-id", result: text }
        : { event: "result", result: { status: "SUCCESS", conversation_id: "old-id", response: text } });
    }
    assert.deepEqual(replies.map(r => r.text), ["first", "second"]);
    assert.equal(failures.length, 0);
  });
}

test("Codex forwards the requested model and waits for turn completion", () => {
  const { protocol, sent, replies, failures, reply } = harness("codex");
  assert.equal(sent[0].method, "initialize");
  reply({});
  const start = sent.at(-1);
  assert.equal(start.method, "thread/start");
  assert.equal(start.params.sandbox, "workspace-write");
  assert.equal(start.params.model, "manual-model");
  reply({ thread: { id: "thread" } });
  for (const id of ["first", "second"]) {
    if (id === "second") protocol.prompt(id);
    assert.equal(sent.at(-1).method, "turn/start");
    reply({ turn: { id } });
    const params = { threadId: "thread", turnId: id };
    protocol.receive({ method: "item/completed", params: { ...params, item: { type: "agentMessage", text: id, phase: "final_answer" } } });
    protocol.receive({ method: "turn/completed", params: { ...params, turn: { id, status: "completed" } } });
  }
  assert.deepEqual(replies.map(r => r.text), ["first", "second"]);
  assert.equal(failures.length, 0);
});

test("DeepSeek assembles just the current turn and ignores thoughts", () => {
  const { protocol, sent, replies, failures, reply } = harness("deepseek");
  reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  assert.equal(sent.at(-1).method, "session/new");
  reply({ sessionId: "session" });
  for (const text of ["first", "second"]) {
    if (text === "second") protocol.prompt(text);
    assert.equal(sent.at(-1).method, "session/prompt");
    for (const sessionUpdate of ["agent_thought_chunk", "agent_message_chunk"]) {
      protocol.receive({ method: "session/update", params: { sessionId: "session",
        update: { sessionUpdate, content: { type: "text", text } } } });
    }
    reply({ stopReason: "end_turn" });
  }
  assert.deepEqual(replies.map(r => r.text), ["first", "second"]);
  assert.equal(failures.length, 0);
});

test("DeepSeek resumes via ACP and declines permission requests", () => {
  const { protocol, sent, reply, failures } = harness("deepseek", "existing");
  assert.ok(!protocol.args.includes("--permission-mode"));
  reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  assert.equal(sent.at(-1).method, "session/resume");
  assert.equal(sent.at(-1).params.sessionId, "existing");
  reply({});
  const request = sent.at(-1);
  protocol.receive({ method: "session/request_permission", id: 99, params: {
    options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }],
  } });
  assert.equal(sent.at(-1).result.outcome.optionId, "no");
  protocol.receive({ id: request.id, result: { stopReason: "cancelled" } });
  assert.equal(failures.length, 1);
});

test("Codex ignores events from other threads and fails an interrupted turn", () => {
  const { protocol, sent, reply, failures, replies } = harness("codex", "old");
  reply({});
  assert.equal(sent.at(-1).method, "thread/resume");
  assert.equal(sent.at(-1).params.approvalsReviewer, "auto_review");
  reply({ thread: { id: "old" } });
  reply({ turn: { id: "turn" } });
  protocol.receive({ method: "turn/completed", params: { threadId: "other", turn: { id: "turn" } } });
  assert.equal(replies.length, 0);
  protocol.receive({ method: "turn/completed", params: { threadId: "old", turn: { id: "turn", status: "interrupted" } } });
  assert.equal(failures.length, 1);
});

test("CLI worker settings allow skill reads without approving other MCP tools", () => {
  for (const readOnly of [true, false]) {
    const claude = harness("claude", undefined, readOnly).protocol.args;
    const config = JSON.parse(claude[claude.indexOf("--mcp-config") + 1]);
    assert.equal(config.mcpServers["agent-hub"].env.AGENT_HUB_MODE, "skills-only");
    assert.equal(claude[claude.indexOf("--allowedTools") + 1], "mcp__agent-hub__get_skills");
    const agy = harness("antigravity", undefined, readOnly).protocol.args;
    const settings = JSON.parse(readFileSync(agy[agy.indexOf("--settings") + 1], "utf8"));
    assert.deepEqual(settings.permissions.allow, ["mcp(agent-hub/get_skills)"]);
  }
});

test("read-only workers start each agent in its no-edit mode", () => {
  const claude = harness("claude", undefined, true).protocol.args;
  assert.equal(claude[claude.indexOf("--permission-mode") + 1], "plan");
  assert.ok(claude.includes("--permission-prompts"));
  const agy = harness("antigravity", undefined, true).protocol.args;
  assert.equal(agy[agy.indexOf("--mode") + 1], "plan");
  assert.ok(!agy.includes("accept-edits"));
  const settings = agy[agy.indexOf("--settings") + 1];
  assert.ok(JSON.parse(readFileSync(settings, "utf8")).permissions.deny.includes("write_file"), "deny rules are what stop agy writing");
  const claudeRead = claude[claude.indexOf("--disallowedTools") + 1];
  assert.match(claudeRead, /Edit/);
  assert.ok(claude.includes("--strict-mcp-config"));

  const codex = harness("codex", undefined, true);
  codex.reply({});
  const start = codex.sent.at(-1);
  assert.equal(start.params.sandbox, "read-only");
  assert.equal(start.params.approvalPolicy, "never");
  assert.equal(start.params.approvalsReviewer, undefined);
});

test("read-only DeepSeek switches to read-only or refuses to run", () => {
  const ok = harness("deepseek", undefined, true);
  ok.reply({ protocolVersion: 1 });
  ok.reply({ sessionId: "s", modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write" }, { id: "read-only" }] } });
  assert.equal(ok.sent.at(-1).method, "session/set_mode");
  assert.equal(ok.sent.at(-1).params.modeId, "read-only");
  assert.equal(ok.failures.length, 0);

  const missing = harness("deepseek", undefined, true);
  missing.reply({ protocolVersion: 1 });
  missing.reply({ sessionId: "s", modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write" }] } });
  assert.equal(missing.failures.length, 1);
  assert.ok(!missing.sent.some(m => m.method === "session/prompt"), "no prompt sent without read-only");
});

test("an agy turn cancelled by a denied tool is a failure, not an empty answer", () => {
  for (const result of [
    { conversation_id: "c", status: "CANCELLED_BY_TOOL_DENIAL", response: "" },
    { conversation_id: "c", status: "SUCCESS", response: "  " },
    { conversation_id: "c", status: "SOMETHING_NEW", response: "partial" },
  ]) {
    const { protocol, replies, failures } = harness("antigravity");
    protocol.receive({ event: "result", result });
    assert.equal(replies.length, 0, JSON.stringify(result));
    assert.equal(failures.length, 1);
  }
  const ok = harness("antigravity");
  ok.protocol.receive({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "fine" } });
  assert.deepEqual(ok.replies.map(r => r.text), ["fine"]);
});

test("an agy worker turn that stops after a refused tool fails; each turn is judged on its own", () => {
  const step = (step_index, step_type, state, tool_name) => ({ event: "step_update", step_update: { step_index, step_type, state, tool_name } });
  const result = response => ({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response } });

  const denied = harness("antigravity", undefined, true);
  for (const e of [step(1, "agent_response", "DONE"), step(2, "tool", "ERROR", "run_command"), step(3, "tool", "DONE", "read_file"), result("I'll start by listing.")]) {
    denied.protocol.receive(e);
  }
  assert.equal(denied.replies.length, 0);
  assert.match(denied.failures[0].message, /run_command was refused/);

  const good = harness("antigravity", undefined, true);
  for (const e of [step(1, "tool", "DONE", "read_file"), step(2, "agent_response", "DONE"), result("one")]) good.protocol.receive(e);
  good.protocol.prompt("second"); // tool steps from the first turn do not count against it
  for (const e of [step(0, "agent_response", "DONE"), result("two")]) good.protocol.receive(e);
  assert.deepEqual(good.replies.map(r => r.text), ["one", "two"]);
  assert.equal(good.failures.length, 0);
});
