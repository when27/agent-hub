import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSession, readReply } from "./sessions.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "hub-session-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = Date.now();
  const open = overrides => openSession({
    dir, scope: "client", caller: "a", agentName: "b", cwd: dir, model: "m",
    policy: { maxCalls: 3, idleMinutes: 20, maxMinutes: 30 },
    now: () => time, ...overrides,
  });
  return { open, advance(minutes) { time += minutes * 60000; } };
}

test("reuse is isolated and parallel calls cannot overwrite it", t => {
  const { open } = fixture(t);
  const first = open();
  first.finish("first");
  const second = open();
  assert.equal(second.id, "first");
  assert.equal(second.scope, first.scope);
  const parallel = open();
  assert.equal(parallel.id, undefined);
  parallel.finish("parallel");
  second.finish("first");
  for (const key of ["caller", "agentName", "scope", "model", "cwd"]) {
    const other = open({ [key]: "other" });
    assert.equal(other.id, undefined);
    other.finish("another");
  }
  assert.equal(open({ sessionId: "manual" }).id, "manual");
  const third = open();
  assert.equal(third.id, "first");
  third.finish("first");
  assert.equal(open().id, undefined);
});

test("rotate after idle timeout, lifetime, failure or fresh request", t => {
  const { open, advance } = fixture(t);
  open().finish("one");
  advance(20);
  const idle = open();
  assert.equal(idle.id, undefined);
  idle.finish("two");
  advance(15);
  const mid = open();
  assert.equal(mid.id, "two");
  mid.finish("two");
  advance(15);
  const expired = open();
  assert.equal(expired.id, undefined);
  expired.finish("three");
  const fresh = open({ fresh: true });
  assert.equal(fresh.id, undefined);
  fresh.finish("four");
  const failed = open();
  assert.equal(failed.id, "four");
  failed.finish();
  assert.equal(open().id, undefined);
});

test("rotate on a reported context snapshot, replacing rather than adding it", t => {
  const { open } = fixture(t);
  const policy = { maxCalls: 10, idleMinutes: 20, maxMinutes: 30, maxContextTokens: 1000, fallbackTokenBudget: 100 };
  open({ policy }).finish("one", { contextTokens: 600, chars: 30000 });
  const second = open({ policy });
  assert.equal(second.id, "one"); // 600 < 1000; the fallback budget does not apply to measured sessions.
  second.finish("one", { contextTokens: 900 });
  const third = open({ policy });
  assert.equal(third.id, "one"); // 900 replaces 600 instead of summing to 1500.
  third.finish("one", { contextTokens: 1000 });
  assert.equal(open({ policy }).id, undefined);
});

test("conservative fallback budget accumulates estimates when no snapshot exists", t => {
  const { open } = fixture(t);
  const policy = { maxCalls: 10, idleMinutes: 20, maxMinutes: 30, fallbackTokenBudget: 1000, fallbackTokensPerCall: 100 };
  open({ policy }).finish("one", { chars: 900 }); // 300 + 100 = 400
  const second = open({ policy });
  assert.equal(second.id, "one");
  second.finish("one", { chars: 900 }); // 800
  const third = open({ policy });
  assert.equal(third.id, "one");
  third.finish("one", { chars: 900 }); // 1200
  const rotated = open({ policy });
  assert.equal(rotated.id, undefined);
  // A snapshot is preferred over the running estimate once a helper reports one.
  rotated.finish("two", { contextTokens: 5000, chars: 10 ** 6 });
  assert.equal(open({ policy }).id, "two"); // Measured against maxContextTokens (default), not the budget.
});

test("context limits respect 0, explicit IDs, failures and new conversation IDs", t => {
  const { open } = fixture(t);
  const off = { maxCalls: 10, idleMinutes: 20, maxMinutes: 30, maxContextTokens: 0, fallbackTokenBudget: 0 };
  open({ policy: off }).finish("one", { contextTokens: 10 ** 9 });
  const kept = open({ policy: off });
  assert.equal(kept.id, "one"); // Limits disabled.
  kept.finish("one", { contextTokens: 10 ** 9 });
  const tight = { ...off, fallbackTokenBudget: 10, fallbackTokensPerCall: 5 };
  const manual = open({ policy: tight, sessionId: "manual" });
  assert.equal(manual.id, "manual");
  manual.finish("manual", { chars: 10 ** 6 }); // Explicit sessions never touch automatic metadata.
  const reused = open({ policy: { ...tight, maxContextTokens: 10 ** 10 } });
  assert.equal(reused.id, "one");
  reused.finish("renamed", { chars: 0 }); // New id: size restarts from 5 instead of adding to 10^9.
  const after = open({ policy: tight });
  assert.equal(after.id, "renamed");
  after.finish(); // Failure clears the pointer.
  assert.equal(open({ policy: tight }).id, undefined);
});

test("only per-request context fields become snapshots", () => {
  const aggregate = { input_tokens: 10, cache_read_input_tokens: 90000, cache_creation_input_tokens: 500, output_tokens: 20 };
  assert.equal(readReply("claude", JSON.stringify({ session_id: "c", result: "x", usage: aggregate })).contextTokens, undefined);
  assert.equal(readReply("claude", JSON.stringify({
    session_id: "c", result: "x",
    usage: { ...aggregate, iterations: [
      { input_tokens: 5, cache_read_input_tokens: 40000, cache_creation_input_tokens: 300, output_tokens: 10 },
      { input_tokens: 3, cache_read_input_tokens: 50000, cache_creation_input_tokens: 200, output_tokens: 7 },
    ] },
  })).contextTokens, 50210);

  const dsh = [
    { type: "status", phase: "step_end", usage: { totalTokens: 5000 } },
    { type: "status", phase: "step_end", usage: { totalTokens: 6999 } },
    { type: "final", sessionId: "d", text: "x" },
  ].map(e => JSON.stringify(e)).join("\n");
  assert.equal(readReply("dsh", dsh).contextTokens, 6999); // Last step, not 11999.

  const agy = [
    { event: "step_update", step_update: { state: "DONE", step_type: "agent_response", usage: { total_tokens: 9000 } } },
    { event: "step_update", step_update: { state: "RUNNING", step_type: "agent_response", usage: { total_tokens: 99999 } } },
    { event: "step_update", step_update: { state: "DONE", step_type: "agent_response", usage: { total_tokens: 10884 } } },
    { event: "step_update", step_update: { state: "DONE", step_type: "checkpoint", usage: { total_tokens: 77777 } } },
    { event: "result", result: { conversation_id: "a", status: "SUCCESS", response: "answer", usage: { total_tokens: 30000 } } },
  ].map(e => JSON.stringify(e)).join("\n");
  assert.deepEqual(readReply("agy", agy), { id: "a", text: "answer", contextTokens: 10884 });
  const agyStep = usage => readReply("agy", [
    { event: "step_update", step_update: { state: "DONE", step_type: "agent_response", usage } },
    { event: "result", result: { conversation_id: "a", status: "SUCCESS", response: "x" } },
  ].map(e => JSON.stringify(e)).join("\n")).contextTokens;
  // Resumed request: the cache read is larger than the input, so it is not part of total_tokens.
  assert.equal(agyStep({ input_tokens: 2300, output_tokens: 31, cache_read_tokens: 9963, total_tokens: 2331 }), 12294);
  // Ambiguous: the cache read may be part of the input, so it is not added.
  assert.equal(agyStep({ input_tokens: 12000, output_tokens: 42, cache_read_tokens: 9000, total_tokens: 12042 }), 12042);
  assert.deepEqual(readReply("agy", JSON.stringify({ conversation_id: "a", response: "old" }, null, 2)), { id: "a", text: "old" });
  assert.throws(() => readReply("agy", '{"event":"result","result":{"status":"ERROR","response":"x"}}'));
  assert.throws(() => readReply("agy", '{"event":"step_update","step_update":{"state":"DONE"}}'));
  const codex = [
    { type: "thread.started", thread_id: "t" },
    { type: "token_count", info: { last_token_usage: { input_tokens: 800, cached_input_tokens: 700, output_tokens: 50, reasoning_output_tokens: 20 },
      total_token_usage: { input_tokens: 99999 } } },
    { type: "token_count", info: { last_token_usage: { input_tokens: 900, cached_input_tokens: 800, output_tokens: 40 } } },
    { type: "item.completed", item: { type: "agent_message", text: "x" } },
    { type: "turn.completed", usage: { input_tokens: 1700, cached_input_tokens: 1500, output_tokens: 90 } },
  ].map(e => JSON.stringify(e)).join("\n");
  assert.equal(readReply("codex", codex).contextTokens, 940);
  const tools = [
    { type: "item.started", item: { id: "c1", type: "command_execution", aggregated_output: "" } },
    { type: "item.completed", item: { id: "c1", type: "command_execution", aggregated_output: "12345" } },
    { type: "item.completed", item: { id: "c1", type: "command_execution", aggregated_output: "12345" } },
    { type: "item.completed", item: { id: "c2", type: "command_execution", aggregated_output: "abc" } },
    { type: "item.completed", item: { type: "agent_message", text: "x" } },
    { type: "turn.completed", usage: { input_tokens: 1700, cached_input_tokens: 1500, output_tokens: 90 } },
  ].map(e => JSON.stringify(e)).join("\n");
  assert.deepEqual(readReply("codex", tools), { id: undefined, text: "x", toolChars: 8 }); // No snapshot from usage.
  assert.equal(readReply("dsh", '{"type":"final","sessionId":"d","text":"x","contextTokens":1234}').contextTokens, 1234);
  assert.equal(readReply("agy", '{"conversation_id":"a","response":"x","context_tokens":-5}').contextTokens, undefined);
});

test("extract only final replies and native conversation IDs", () => {
  const expected = { id: "chat-1", text: "answer" };
  assert.deepEqual(readReply("claude", '{"session_id":"chat-1","result":"answer"}'), expected);
  assert.deepEqual(readReply("agy", '{"conversation_id":"chat-1","response":"answer"}'), expected);
  assert.deepEqual(readReply("dsh", '{"type":"thinking","text":"skip"}\n{"type":"final","sessionId":"chat-1","text":"answer"}'), expected);
  assert.deepEqual(readReply("codex", '{"type":"thread.started","thread_id":"chat-1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}\n{"type":"turn.completed"}'), expected);
  assert.throws(() => readReply("codex", '{"type":"turn.failed"}'));
  assert.throws(() => readReply("claude", '{"is_error":true}'));
});

test("claude stream-json: the result event is the reply, other events are skipped", () => {
  const stream = [
    { type: "system", subtype: "init", session_id: "chat-1" },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "a.txt" } }] } },
    { type: "result", subtype: "success", session_id: "chat-1", result: "answer" },
  ].map(e => JSON.stringify(e)).join("\n");
  assert.deepEqual(readReply("claude", stream), { id: "chat-1", text: "answer" });
  assert.deepEqual(readReply("claude", "a warning on stdout\nnull\n" + stream), { id: "chat-1", text: "answer" }, "stray lines are skipped");
  assert.throws(() => readReply("claude", stream.split("\n").slice(0, 2).join("\n")), /Missing final reply/);
  assert.throws(() => readReply("claude", '{"type":"result","subtype":"error_max_turns","is_error":false,"result":"half"}'), /error_max_turns/);
});

test("codex: a cut-short stream or commentary is never the answer", () => {
  const lines = [
    { type: "thread.started", thread_id: "t" },
    { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "I'll look first." } },
    { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "answer" } },
    { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "late note" } },
    { type: "turn.completed" },
  ].map(e => JSON.stringify(e));
  assert.equal(readReply("codex", lines.join("\n")).text, "answer");
  assert.throws(() => readReply("codex", lines.slice(0, 2).join("\n") + "\n{\"type\":\"item.compl"), /did not finish/);
  assert.throws(() => readReply("codex", lines.slice(0, 2).join("\n") + '\n{"type":"error","message":"stream broke"}'), /stream broke/);
});

test("agy: a turn that stops after tool steps fails instead of returning its opening line", () => {
  const step = (step_index, step_type, state, extra = {}) => ({ event: "step_update", step_update: { step_index, step_type, state, ...extra } });
  const result = (response) => ({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response } });
  const ndjson = (events) => events.map(e => JSON.stringify(e)).join("\n");
  // Captured shape: a denied shell command, then a read, then the turn ends.
  const denied = ndjson([
    step(1, "agent_response", "DONE"), step(2, "tool", "ACTIVE", { tool_name: "run_command" }),
    step(2, "tool", "ERROR", { tool_name: "run_command" }), step(3, "tool", "DONE", { tool_name: "read_file" }),
    result("I'll start by listing the files."),
  ]);
  assert.throws(() => readReply("agy", denied), /run_command was refused/);
  const cut = ndjson([step(1, "agent_response", "DONE"), step(2, "tool", "DONE", { tool_name: "read_file" }), result("I'll look.")]);
  assert.throws(() => readReply("agy", cut), /without writing a final answer/);
  // Captured shape of a good turn: tools, then the answer as the last step.
  const good = ndjson([
    step(1, "agent_response", "DONE"), step(2, "tool", "DONE", { tool_name: "read_file" }),
    step(3, "agent_response", "ACTIVE"), step(3, "agent_response", "DONE"), result("The answer."),
  ]);
  assert.equal(readReply("agy", good).text, "The answer.");
  // A refused tool agy recovered from is fine.
  const recovered = ndjson([
    step(1, "tool", "ERROR", { tool_name: "run_command" }), step(2, "tool", "DONE", { tool_name: "read_file" }),
    step(3, "agent_response", "DONE"), result("Recovered."),
  ]);
  assert.equal(readReply("agy", recovered).text, "Recovered.");
});

test("read-only calls keep a conversation apart from editing calls", t => {
  const dir = mkdtempSync(join(tmpdir(), "hub-ro-session-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = { idleMinutes: 20, maxCalls: 12, maxMinutes: 90 };
  const base = { policy, caller: "claude", agentName: "codex", cwd: dir, scope: "s", dir };
  const edit = openSession(base);
  edit.finish("edit-chat");
  const read = openSession({ ...base, readOnly: true });
  assert.notEqual(read.slot, edit.slot);
  assert.equal(read.id, undefined, "does not resume the editing chat");
  read.finish(undefined); // a failed read-only call
  const again = openSession(base);
  assert.equal(again.id, "edit-chat", "the editing chat survives");
  again.abandon();
  assert.equal(openSession(base).id, "edit-chat", "abandon gives the chat back untouched");
});

test("session bookkeeping and lock cleanup never fail an answered call", t => {
  const dir = mkdtempSync(join(tmpdir(), "hub-session-finish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => openSession({
    dir, scope: "client", caller: "a", agentName: "b", cwd: dir, model: "m",
    policy: { maxCalls: 3, idleMinutes: 20, maxMinutes: 30 },
  });
  const first = open();
  const realWrite = fs.writeFileSync;
  let writeFailed = false;
  t.mock.method(fs, "writeFileSync", (file, ...rest) => {
    if (!writeFailed && String(file).endsWith(".json")) {
      writeFailed = true;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return realWrite(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.doesNotThrow(() => first.finish("chat-1", { chars: 10 }));
  assert.equal(writeFailed, true);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".lock")), [], "the session lock was left behind");
  const afterFailure = open();
  assert.equal(afterFailure.id, undefined, "no metadata was saved");
  afterFailure.abandon();

  t.mock.restoreAll();
  syncBuiltinESMExports();
  const second = open();
  const realUnlink = fs.unlinkSync;
  let unlinkFailed = false;
  t.mock.method(fs, "unlinkSync", (file) => {
    if (!unlinkFailed && String(file).endsWith(".lock")) {
      unlinkFailed = true;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return realUnlink(file);
  });
  syncBuiltinESMExports();
  assert.doesNotThrow(() => second.finish("chat-2", { chars: 10 }));
  assert.equal(unlinkFailed, true);
  assert.equal(open().id, undefined, "a held lock still keeps the conversation exclusive");
});

test("finish and abandon settle a conversation once, so a late abandon never frees a later call's lock", t => {
  const { open } = fixture(t);
  const first = open();
  first.finish("chat-1", { chars: 10 });
  const second = open();
  assert.equal(second.id, "chat-1");
  first.abandon(); // the runner always calls this on the way out
  first.finish("chat-x");
  // The second call still holds the conversation: a third call must not resume it in parallel.
  assert.equal(open().id, undefined);
  second.abandon();
  assert.equal(open().id, "chat-1");
});

test("each effort level is its own conversation, and no effort keeps the old key", t => {
  const { open } = fixture(t);
  const plain = open();
  plain.finish("chat-default", { chars: 1 });
  const high = open({ effort: "high" });
  assert.equal(high.id, undefined, "a high-effort call resumed the default-effort conversation");
  high.finish("chat-high", { chars: 1 });
  assert.equal(open().id, "chat-default", "dropping the effort must not resume the high-effort thread");
  assert.equal(open({ effort: "high" }).id, "chat-high");
});

test("a saved DSH endpoint keeps an equal model ID on another provider apart", t => {
  const { open } = fixture(t);
  const native = open();
  native.finish("chat-native", { chars: 1 });
  const desktop = open({ endpoint: "route-desktop" });
  assert.equal(desktop.id, undefined, "a saved route must not resume the native conversation");
  desktop.finish("chat-desktop", { chars: 1 });
  const headless = open({ endpoint: "route-headless" });
  assert.equal(headless.id, undefined, "two endpoints must not share a conversation");
  headless.finish("chat-headless", { chars: 1 });
  assert.equal(open().id, "chat-native");
  assert.equal(open({ endpoint: "route-desktop" }).id, "chat-desktop");
  assert.equal(open({ endpoint: "route-headless" }).id, "chat-headless");
});
