import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

test("extract only final replies and native conversation IDs", () => {
  const expected = { id: "chat-1", text: "answer" };
  assert.deepEqual(readReply("claude", '{"session_id":"chat-1","result":"answer"}'), expected);
  assert.deepEqual(readReply("agy", '{"conversation_id":"chat-1","response":"answer"}'), expected);
  assert.deepEqual(readReply("dsh", '{"type":"thinking","text":"skip"}\n{"type":"final","sessionId":"chat-1","text":"answer"}'), expected);
  assert.deepEqual(readReply("codex", '{"type":"thread.started","thread_id":"chat-1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}'), expected);
  assert.throws(() => readReply("codex", '{"type":"turn.failed"}'));
  assert.throws(() => readReply("claude", '{"is_error":true}'));
});
