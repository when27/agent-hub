import test from "node:test";
import assert from "node:assert/strict";
import { createProtocol } from "./protocols.js";
import { loadConfig } from "./config.js";

function harness(name, sessionId) {
  const sent = [], replies = [], failures = [];
  const protocol = createProtocol({
    agent: loadConfig().agents[name], cwd: process.cwd(), sessionId,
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
