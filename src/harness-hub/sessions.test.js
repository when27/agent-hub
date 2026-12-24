import test from "node:test";
import assert from "node:assert/strict";
import { createSessions, sanitizeRestoredSession, sessionSnapshot, snapshotSessionRecord } from "./sessions.js";

function harness(options = {}) {
  let clock = options.start ?? 1_000_000;
  const alive = new Set(options.alive ?? []);
  const store = createSessions({
    now: () => clock,
    isAlive: (pid) => alive.has(pid),
    limits: options.limits,
  });
  return {
    store,
    alive,
    now: () => clock,
    setClock: (value) => { clock = value; },
    advance: (ms) => { clock += ms; },
  };
}

const report = (overrides = {}) => ({
  harness: "claude",
  id: "s1",
  event: "prompt",
  pid: 100,
  folder: "C:\\work\\alpha",
  model: "claude-sonnet",
  effort: "high",
  prompt: "do the thing",
  at: 900_000,
  ...overrides,
});

const call = (overrides = {}) => ({
  id: "c1",
  hubId: "hub-1",
  hubPid: 500,
  info: {
    origin: { harness: "claude", id: "s1", pid: 100 },
    parent: null,
    folder: "C:\\work\\alpha",
    started: 1_000_000,
    caller: "claude",
  },
  ...overrides,
});

const sessionEvents = (result) => result.events.filter((event) => event.type === "session");
const sessionGone = (result) => result.events.filter((event) => event.type === "session-gone");
const moveEvents = (result) => result.events.filter((event) => event.type === "change" && event.change.info?.session);

test("restored helper-only sessions do not invent an active turn and go idle after their last helper ends", () => {
  const alive = new Set([100]);
  const original = createSessions({ now: () => 10_000, isAlive: (pid) => alive.has(pid) });
  const rawCall = {
    id: "c1", hubId: "hub-1", hubPid: 100,
    info: { origin: { harness: "codex", id: "s1", pid: 100 }, caller: "codex", started: 10_000 },
  };
  original.addCall(rawCall);
  const snapshots = original.snapshotSessions();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, "working");
  assert.equal(snapshots[0].activeTurn, false, "the session is working only because a helper call runs");
  const restored = createSessions({ now: () => 10_100, isAlive: (pid) => alive.has(pid) });
  restored.restoreSessions(snapshots, { at: 10_100 });
  assert.equal(restored.sessions()[0].status, "idle", "without replayed calls or an active turn it is idle");
  restored.addCall(rawCall);
  assert.equal(restored.sessions()[0].status, "working");
  restored.endCall("c1", { status: "done", at: 10_200 });
  assert.equal(restored.sessions()[0].status, "idle", "ending the last helper leaves no stuck working status");
});

test("a generated implicit session key stays recoverable after the session learns its origin id", () => {
  const alive = new Set([100]);
  const original = createSessions({ now: () => 20_000, isAlive: (pid) => alive.has(pid) });
  original.addCall({
    id: "c1", hubId: "hub-2", hubPid: 100,
    info: { origin: { harness: "codex", pid: 100 }, caller: "codex", started: 20_000 },
  });
  original.addCall({
    id: "c2", hubId: "hub-2", hubPid: 100,
    info: { origin: { harness: "codex", id: "sess", pid: 100 }, caller: "codex", started: 20_001 },
  });
  const snapshots = original.snapshotSessions();
  assert.equal(snapshots.length, 1, "delayed origin metadata still describes one session");
  assert.equal(snapshots[0].key, "codex:~1");
  assert.equal(snapshots[0].id, "sess");
  const restored = createSessions({ now: () => 20_100, isAlive: (pid) => alive.has(pid) });
  restored.restoreSessions(snapshots, { at: 20_100 });
  assert.equal(restored.sessions().length, 1);
  assert.equal(restored.sessions()[0].key, "codex:~1");
  assert.equal(restored.snapshotSessions()[0].id, "sess");
  restored.addCall({
    id: "c3", hubId: "hub-2", hubPid: 100,
    info: { origin: { harness: "codex", id: "sess", pid: 100 }, caller: "codex", started: 20_200 },
  });
  assert.equal(restored.sessions().length, 1, "the recovered session is matched by its id, not duplicated");
});

test("reports create and update a chat with turns and snapshot fields", () => {
  const h = harness({ alive: [100] });
  const created = h.store.report(report({ harness: "codex", id: "c1", model: "gpt-5", effort: undefined }));
  const session = sessionEvents(created).at(-1).session;
  assert.deepEqual(session, {
    key: "codex:c1",
    harness: "codex",
    title: "OpenAI Codex",
    model: "gpt-5",
    effort: null,
    folder: "work/alpha",
    status: "working",
    turn: 1,
    turnAt: 900_000,
    prompt: "do the thing",
    startedAt: 1_000_000,
    updatedAt: 1_000_000,
    implicit: false,
    review: null,
  });

  h.advance(1000);
  const active = h.store.report(report({
    harness: "codex", id: "c1", event: "active", model: "gpt-6", effort: "max", at: 950_000,
  }));
  const afterActive = sessionEvents(active).at(-1).session;
  assert.equal(afterActive.turn, 1, "active does not add a turn");
  assert.equal(afterActive.turnAt, 900_000, "active keeps turnAt");
  assert.equal(afterActive.model, "gpt-6");
  assert.equal(afterActive.effort, "max");
  assert.equal(afterActive.status, "working");

  const stopped = h.store.report(report({ harness: "codex", id: "c1", event: "stop", at: 960_000 }));
  const afterStop = sessionEvents(stopped).at(-1).session;
  assert.equal(afterStop.status, "idle");
  assert.equal(afterStop.turn, 1);

  const nextPrompt = h.store.report(report({ harness: "codex", id: "c1", event: "prompt", prompt: "again", at: 970_000 }));
  const afterPrompt = sessionEvents(nextPrompt).at(-1).session;
  assert.equal(afterPrompt.turn, 2);
  assert.equal(afterPrompt.turnAt, 970_000);
  assert.equal(afterPrompt.prompt, "again");
  assert.equal(afterPrompt.status, "working");
});

test("a report without at uses arrival time and an invalid report changes nothing", () => {
  const h = harness({ alive: [100] });
  const result = h.store.report({ ...report(), at: undefined });
  assert.equal(sessionEvents(result).at(-1).session.turnAt, 1_000_000);
  assert.deepEqual(h.store.report({ harness: "nope", id: "x", event: "prompt" }).events, []);
  assert.equal(h.store.sessions().length, 1);
});

test("Claude calls follow the newest chat of the same pid, even when the call carries an outdated id", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "old", pid: 100, at: 900_000 }));
  h.store.report(report({ id: "new", pid: 100, at: 950_000 }));

  h.store.addCall(call({
    id: "c-old-id",
    info: { origin: { harness: "claude", id: "old", pid: 100 }, folder: "C:\\work\\alpha", started: 960_000 },
  }));
  assert.equal(h.store.sessionOfCall("c-old-id"), "claude:new", "the pid wins over the outdated id");

  h.store.addCall(call({
    id: "c-by-id",
    info: { origin: { harness: "claude", id: "old", pid: 999 }, folder: "C:\\work\\alpha", started: 970_000 },
  }));
  assert.equal(h.store.sessionOfCall("c-by-id"), "claude:old", "without a matching pid the id is used");
});

test("other harnesses match an explicit id first, and an unknown id does not fall back to pid", () => {
  const h = harness({ alive: [200] });
  h.store.report(report({ harness: "codex", id: "s1", pid: 200, at: 900_000 }));
  h.store.report(report({ harness: "codex", id: "s2", pid: 200, at: 950_000 }));

  h.store.addCall(call({
    id: "with-id",
    info: { origin: { harness: "codex", id: "s1", pid: 200 }, folder: "C:\\work\\alpha", started: 960_000 },
  }));
  assert.equal(h.store.sessionOfCall("with-id"), "codex:s1");

  const unknownId = h.store.addCall(call({
    id: "unknown-id",
    info: { origin: { harness: "codex", id: "other", pid: 200 }, folder: "C:\\work\\alpha", started: 965_000 },
  }));
  assert.notEqual(h.store.sessionOfCall("unknown-id"), "codex:s2", "an explicit unknown id never matches by pid");
  assert.equal(h.store.sessionOfCall("unknown-id"), "codex:other", "it becomes an implicit chat of its own");

  h.store.report(report({ harness: "codex", id: "s3", pid: 201, at: 970_000 }));
  const noId = h.store.addCall(call({
    id: "no-id",
    info: { origin: { harness: "codex", pid: 201 }, folder: "C:\\work\\alpha", started: 975_000 },
  }));
  assert.equal(h.store.sessionOfCall("no-id"), "codex:s3", "without an id the newest chat of the pid is used");
  void noId;
});

test("a call without id prefers working in the same folder, same folder, working, then any", () => {
  const h = harness({ alive: [300] });
  h.store.report(report({ harness: "antigravity", id: "older-other", pid: 301, folder: "C:\\work\\other", at: 900_000 }));
  h.store.report(report({ harness: "antigravity", id: "working-other", pid: 302, folder: "C:\\work\\other", at: 910_000 }));
  h.store.report(report({ harness: "antigravity", id: "folder-idle", pid: 303, folder: "C:\\work\\target", at: 920_000 }));
  h.store.report(report({ harness: "antigravity", id: "folder-working", pid: 304, folder: "C:\\work\\target", at: 930_000 }));
  h.store.report(report({ harness: "antigravity", id: "newer-other", pid: 305, folder: "C:\\work\\other", at: 940_000 }));
  h.store.report(report({ harness: "antigravity", id: "older-other", pid: 301, event: "stop", at: 901_000 }));
  h.store.report(report({ harness: "antigravity", id: "folder-idle", pid: 303, event: "stop", at: 921_000 }));

  const callFor = (id, folder) => h.store.addCall(call({
    id,
    info: { origin: { harness: "antigravity" }, folder, started: 1_000_000 },
  })).events;

  callFor("pick-folder-working", "C:\\work\\target");
  assert.equal(h.store.sessionOfCall("pick-folder-working"), "antigravity:folder-working");

  callFor("pick-same-folder", "C:\\work\\target");
  assert.equal(h.store.sessionOfCall("pick-same-folder"), "antigravity:folder-working",
    "working in the same folder beats another chat in the same folder");

  callFor("pick-working-other", "C:\\work\\nowhere");
  assert.equal(h.store.sessionOfCall("pick-working-other"), "antigravity:newer-other", "working chat wins over newer idle");

  h.store.report(report({ harness: "antigravity", id: "folder-working", pid: 304, event: "stop", at: 931_000 }));
  h.store.report(report({ harness: "antigravity", id: "newer-other", pid: 305, event: "stop", at: 941_000 }));
  callFor("pick-any", "C:\\work\\nowhere");
  assert.equal(h.store.sessionOfCall("pick-any"), "antigravity:newer-other", "most recently prompted of any");
});

test("a call without id chooses the same folder even when another chat is working and newer", () => {
  const h = harness({ alive: [310, 311] });
  h.store.report(report({ harness: "codex", id: "target-folder", pid: 311, folder: "C:\\work\\target", at: 900_000 }));
  h.store.report(report({ harness: "codex", id: "other-working", pid: 310, folder: "C:\\work\\other", at: 950_000 }));
  h.store.addCall(call({
    id: "folder-call",
    info: { origin: { harness: "codex" }, folder: "C:\\work\\target", started: 1_000_000 },
  }));
  assert.equal(h.store.sessionOfCall("folder-call"), "codex:target-folder");
});

test("two chats of one Codex process keep their own ids and ids are not confused", () => {
  const h = harness({ alive: [400] });
  h.store.report(report({ harness: "codex", id: "one", pid: 400, at: 900_000 }));
  h.store.report(report({ harness: "codex", id: "two", pid: 400, at: 910_000 }));
  h.store.addCall(call({
    id: "a",
    info: { origin: { harness: "codex", id: "one", pid: 400 }, folder: "C:\\work\\one", started: 920_000 },
  }));
  h.store.addCall(call({
    id: "b",
    info: { origin: { harness: "codex", id: "two", pid: 400 }, folder: "C:\\work\\two", started: 930_000 },
  }));
  assert.equal(h.store.sessionOfCall("a"), "codex:one");
  assert.equal(h.store.sessionOfCall("b"), "codex:two");
});

test("an implicit chat is created for a hub and taken over by a report with the same id", () => {
  const h = harness({ alive: [100] });
  const added = h.store.addCall(call({
    id: "c1",
    info: { origin: { harness: "claude", id: "fresh", pid: 100 }, folder: "C:\\work\\alpha", started: 1_000_000, caller: "claude" },
  }));
  assert.equal(h.store.sessionOfCall("c1"), "claude:fresh");
  const implicit = sessionEvents(added).at(-1).session;
  assert.equal(implicit.implicit, true);
  assert.equal(implicit.title, "Claude Code");

  h.advance(500);
  const taken = h.store.report(report({ harness: "claude", id: "fresh", pid: 100, at: 999_000 }));
  const events = taken.events;
  assert.equal(sessionEvents(taken).at(-1).session.implicit, false);
  assert.equal(sessionGone(taken).length, 0, "same key is converted in place");
  assert.equal(h.store.sessionOfCall("c1"), "claude:fresh");
  assert.equal(events.some((event) => event.type === "session-gone"), false);
});

test("an implicit chat without id and with the same pid is taken over, moving calls before session-gone", () => {
  const h = harness({ alive: [100] });
  h.store.addCall(call({
    id: "c1",
    info: { origin: { harness: "claude", pid: 100 }, folder: "C:\\work\\alpha", started: 1_000_000, caller: "terminal" },
  }));
  const implicitKey = h.store.sessionOfCall("c1");
  assert.match(implicitKey, /^claude:/);
  const taken = h.store.report(report({ harness: "claude", id: "real", pid: 100, at: 999_000 }));
  assert.equal(h.store.sessionOfCall("c1"), "claude:real");
  const moveAt = taken.events.findIndex((event) => event.type === "change" && event.change.id === "c1");
  const goneAt = taken.events.findIndex((event) => event.type === "session-gone" && event.key === implicitKey);
  assert.ok(moveAt >= 0, "the call change is sent");
  assert.ok(goneAt >= 0, "the implicit chat is gone");
  assert.ok(moveAt < goneAt, "moving a call comes before session-gone");
  assert.deepEqual(taken.events[moveAt].change, { id: "c1", info: { session: "claude:real" } });
  assert.equal(h.store.sessions().some((session) => session.key === implicitKey), false);
});

test("an implicit chat with another id is not taken over by pid alone", () => {
  const h = harness({ alive: [100] });
  h.store.addCall(call({
    id: "c1",
    info: { origin: { harness: "claude", id: "stale-id", pid: 100 }, folder: "C:\\work\\alpha", started: 1_000_000 },
  }));
  const key = h.store.sessionOfCall("c1");
  h.store.report(report({ harness: "claude", id: "real", pid: 100, at: 1_000_100 }));
  assert.notEqual(h.store.sessionOfCall("c1"), "claude:real");
  assert.equal(h.store.sessionOfCall("c1"), key);
  assert.ok(h.store.sessions().some((session) => session.key === "claude:real"));
});

test("a new Claude prompt moves calls of the same pid that started at or after its time", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "before", pid: 100, at: 800_000 }));
  // A call of the old MCP server starts after the user prompted the new chat, but the new report has not arrived yet.
  h.store.addCall(call({
    id: "late-call",
    info: { origin: { harness: "claude", id: "before", pid: 100 }, folder: "C:\\work\\alpha", started: 900_000 },
  }));
  h.store.addCall(call({
    id: "early-call",
    info: { origin: { harness: "claude", id: "before", pid: 100 }, folder: "C:\\work\\alpha", started: 899_999 },
  }));
  assert.equal(h.store.sessionOfCall("late-call"), "claude:before");

  const result = h.store.report(report({ id: "after-clear", pid: 100, at: 900_000 }));
  assert.equal(h.store.sessionOfCall("late-call"), "claude:after-clear");
  assert.equal(h.store.sessionOfCall("early-call"), "claude:before", "a call before the hook time stays");
  const moveAt = result.events.findIndex((event) => event.type === "change" && event.change.id === "late-call");
  assert.ok(moveAt >= 0);
  assert.equal(result.events[moveAt].change.info.session, "claude:after-clear");
});

test("a child call takes its parent's chat and moves when the parent arrives later", () => {
  const h = harness({ alive: [100, 101] });
  h.store.report(report({ id: "parent-chat", pid: 100, at: 900_000 }));
  h.store.report(report({ harness: "codex", id: "existing", pid: 101, at: 910_000 }));
  // The child arrives before its parent and falls back to the recent chat of its harness.
  h.store.addCall(call({
    id: "child",
    info: { origin: { harness: "claude", id: "x", pid: 100 }, parent: "parent-call", folder: "C:\\work\\alpha", started: 950_000 },
  }));
  assert.equal(h.store.sessionOfCall("child"), "claude:parent-chat");
  // Make the child fall back to an implicit chat by using a fresh process id.
  h.store.addCall(call({
    id: "parent-call",
    info: { origin: { harness: "claude", id: "parent-chat", pid: 100 }, folder: "C:\\work\\alpha", started: 960_000 },
  }));
  assert.equal(h.store.sessionOfCall("parent-call"), "claude:parent-chat");

  // Now a real case: a harness with no prompted chat gives the child an implicit chat of its own.
  h.store.addCall(call({
    id: "child2",
    info: { origin: { harness: "antigravity", pid: 777 }, parent: "parent2", folder: "C:\\work\\beta", started: 970_000 },
  }));
  const childKey = h.store.sessionOfCall("child2");
  assert.notEqual(childKey, "claude:parent-chat");
  const parentResult = h.store.addCall(call({
    id: "parent2",
    info: { origin: { harness: "antigravity", id: "real2", pid: 100 }, folder: "C:\\work\\beta", started: 980_000 },
  }));
  assert.equal(h.store.sessionOfCall("child2"), "antigravity:real2", "the child moved with its parent");
  assert.ok(moveEvents(parentResult).some((event) => event.change.id === "child2"));
  const moveAt = parentResult.events.findIndex((event) => event.type === "change" && event.change.id === "child2");
  const goneAt = parentResult.events.findIndex((event) => event.type === "session-gone" && event.key === childKey);
  assert.ok(moveAt >= 0 && (goneAt === -1 || moveAt < goneAt));
});

test("a parent that moves later carries its children along", () => {
  const h = harness({ alive: [100] });
  h.store.addCall(call({
    id: "p",
    info: { origin: { harness: "claude", pid: 100 }, folder: "C:\\work\\alpha", started: 1_000_000 },
  }));
  h.store.addCall(call({
    id: "ch",
    info: { origin: { harness: "codex", id: "helper", pid: 200 }, parent: "p", folder: "C:\\work\\alpha", started: 1_000_100 },
  }));
  const oldKey = h.store.sessionOfCall("p");
  const result = h.store.report(report({ harness: "claude", id: "new", pid: 100, at: 999_000 }));
  assert.equal(h.store.sessionOfCall("p"), "claude:new");
  assert.equal(h.store.sessionOfCall("ch"), "claude:new", "the child followed its parent");
  assert.ok(result.events.some((event) => event.type === "change" && event.change.id === "ch"));
  assert.notEqual(oldKey, "claude:new");
});

test("updateCall moves a call when its origin or parent becomes known", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 900_000 }));
  h.store.addCall({ id: "early", hubId: "hub", hubPid: 500, info: { folder: "C:\\work\\alpha" } });
  assert.equal(h.store.sessionOfCall("early"), undefined);
  const result = h.store.updateCall({
    id: "early", hubId: "hub", hubPid: 500,
    info: { origin: { harness: "claude", id: "s1", pid: 100 }, folder: "C:\\work\\alpha", started: 1_000_000 },
  });
  assert.equal(h.store.sessionOfCall("early"), "claude:s1");
  assert.ok(moveEvents(result).some((event) => event.change.id === "early"));
});

test("a chat is working while a call runs, idle at stop, and closed when its process is gone", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 900_000 }));
  h.store.addCall(call({ id: "c1", info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 1_000_000 } }));
  h.store.report(report({ id: "s1", pid: 100, event: "stop", at: 950_000 }));
  assert.equal(h.store.sessions()[0].status, "working", "a running call keeps the chat working");
  h.store.endCall("c1", { status: "done", at: 1_000_500 });
  assert.equal(h.store.sessions()[0].status, "idle");

  h.store.report(report({ id: "s1", pid: 100, event: "prompt", at: 1_001_000 }));
  assert.equal(h.store.sessions()[0].status, "working");
  h.alive.delete(100);
  const closed = h.store.sweep();
  assert.equal(h.store.sessions()[0].status, "closed");
  assert.ok(sessionEvents(closed).some((event) => event.session.status === "closed"));
});

test("a working chat with no running call goes idle after ten minutes, using transcript activity", () => {
  const h = harness({ alive: [100, 101] });
  h.store.report(report({ id: "plain", pid: 100, event: "prompt", at: 1_000_000 }));
  h.store.report(report({
    id: "with-transcript", pid: 101, event: "prompt", at: 1_000_000, transcript: "/tmp/t.jsonl",
  }));
  h.advance(9 * 60 * 1000 + 59_000);
  h.store.sweep();
  assert.equal(h.store.sessions().find((s) => s.key === "claude:plain").status, "working");
  assert.equal(h.store.sessions().find((s) => s.key === "claude:with-transcript").status, "working");

  // The transcript of one chat changed just now, the other did not.
  const changed = h.store.updateTranscript("claude:with-transcript", {
    mtimeMs: h.now() - 1000, model: "new-model", effort: "low",
  });
  assert.ok(sessionEvents(changed).some((event) => event.session.model === "new-model"));
  h.advance(2_000);
  h.store.sweep();
  assert.equal(h.store.sessions().find((s) => s.key === "claude:plain").status, "idle");
  assert.equal(h.store.sessions().find((s) => s.key === "claude:with-transcript").status, "working");

  h.advance(10 * 60 * 1000);
  h.store.sweep();
  assert.equal(h.store.sessions().find((s) => s.key === "claude:with-transcript").status, "idle");
});

test("a running call stops the ten minute idle rule", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 1_000_000 }));
  h.store.addCall(call({ id: "c1", info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 1_000_000 } }));
  h.advance(11 * 60 * 1000);
  h.store.sweep();
  assert.equal(h.store.sessions()[0].status, "working");
});

test("reused process ids do not revive or match a closed chat", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "old", pid: 100, at: 900_000 }));
  h.alive.delete(100);
  h.store.sweep();
  assert.equal(h.store.sessions().find((s) => s.key === "claude:old").status, "closed");

  // A new process gets the same pid. Its chat id is new, so the old chat is not matched.
  h.alive.add(100);
  const added = h.store.addCall(call({
    id: "fresh-call",
    info: { origin: { harness: "claude", id: "fresh", pid: 100 }, folder: "C:\\work\\alpha", started: 1_100_000 },
  }));
  assert.notEqual(h.store.sessionOfCall("fresh-call"), "claude:old");
  assert.equal(h.store.sessionOfCall("fresh-call"), "claude:fresh");
  assert.equal(sessionEvents(added).at(-1).session.implicit, true);
  // A report for the new chat takes over its implicit chat, not the closed one.
  h.store.report(report({ id: "fresh", pid: 100, at: 1_099_000 }));
  assert.equal(h.store.sessionOfCall("fresh-call"), "claude:fresh");
  assert.equal(h.store.sessions().find((s) => s.key === "claude:old").status, "closed");
});

test("at most 30 chats are kept, dropping closed and idle ones before working ones", () => {
  const h = harness({ alive: Array.from({ length: 40 }, (_, i) => 1000 + i), limits: { chats: 3 } });
  h.store.report(report({ harness: "codex", id: "closed-1", pid: 1000, at: 1 }));
  h.alive.delete(1000);
  h.store.sweep();
  h.store.report(report({ harness: "codex", id: "idle-1", pid: 1001, at: 2 }));
  h.store.report(report({ harness: "codex", id: "idle-1", pid: 1001, event: "stop", at: 3 }));
  h.store.report(report({ harness: "codex", id: "working-1", pid: 1003, at: 4 }));
  assert.equal(h.store.sessions().length, 3);
  assert.equal(h.store.sessions().some((s) => s.key === "codex:closed-1"), true, "still three chats");
  h.store.report(report({ harness: "codex", id: "working-2", pid: 1004, at: 5 }));
  assert.equal(h.store.sessions().length, 3);
  assert.equal(h.store.sessions().some((s) => s.key === "codex:closed-1"), false, "closed chat dropped first");
  assert.equal(h.store.sessions().some((s) => s.key === "codex:working-1"), true);
  assert.equal(h.store.sessions().some((s) => s.key === "codex:working-2"), true);
  h.store.report(report({ harness: "codex", id: "working-3", pid: 1005, at: 6 }));
  assert.equal(h.store.sessions().some((s) => s.key === "codex:idle-1"), false, "idle dropped before working");
});

test("a working chat is kept while a closed one exists, and only dropped when all are working", () => {
  const h = harness({ alive: [1, 2, 3], limits: { chats: 2 } });
  h.store.report(report({ harness: "codex", id: "w1", pid: 1, at: 10 }));
  h.store.report(report({ harness: "codex", id: "w2", pid: 2, at: 20 }));
  h.store.addCall(call({ id: "c-w1", hubId: "hub", info: { origin: { harness: "codex", id: "w1", pid: 1 }, started: 30 } }));
  h.store.report(report({ harness: "codex", id: "w3", pid: 3, at: 40 }));
  assert.equal(h.store.sessions().length, 2);
  assert.equal(h.store.sessions().some((s) => s.key === "codex:w2"), false, "the chat without a running call was dropped");
  assert.equal(h.store.sessions().some((s) => s.key === "codex:w1"), true);
  assert.equal(h.store.sessionOfCall("c-w1"), "codex:w1");
});

test("80 calls: finished calls are dropped before running ones, oldest finished first", () => {
  const h = harness({ alive: [100], limits: { calls: 3 } });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  for (const id of ["c0", "c1", "c2"]) {
    h.store.addCall(call({
      id,
      info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 100 + Number(id.slice(1)) },
    }));
  }
  h.store.endCall("c0", { status: "done", at: 200 });
  h.store.endCall("c1", { status: "done", at: 201 });
  const result = h.store.addCall(call({
    id: "c3",
    info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 300 },
  }));
  assert.ok(result.dropIds.includes("c0"), "the oldest finished call was dropped");
  assert.equal(result.dropIds.includes("c1"), false);
  assert.equal(result.dropIds.includes("c2"), false, "a running call is never dropped while finished calls exist");
  assert.equal(h.store.sessionOfCall("c2"), "claude:s1");
  assert.equal(h.store.sessionOfCall("c3"), "claude:s1");
});

test("when every call runs the oldest running call is dropped", () => {
  const h = harness({ alive: [100], limits: { calls: 2 } });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  h.store.addCall(call({ id: "r1", info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 100 } }));
  h.store.addCall(call({ id: "r2", info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 200 } }));
  const result = h.store.addCall(call({ id: "r3", info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: 300 } }));
  assert.deepEqual(result.dropIds, ["r1"]);
  assert.equal(h.store.sessionOfCall("r1"), undefined);
});

test("transcript characters over the limit empty the oldest finished calls only", () => {
  const h = harness({ alive: [100], limits: { calls: 10, transcriptChars: 100 } });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  for (const id of ["c1", "c2", "c3"]) {
    h.store.addCall(call({ id, info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: Number(id.slice(1)) } }));
  }
  h.store.endCall("c1", { status: "done", at: 10 });
  h.store.endCall("c2", { status: "done", at: 20 });
  const result1 = h.store.setCallChars("c1", 60);
  assert.deepEqual(result1.emptyIds, [], "60 is under the limit");
  const result2 = h.store.setCallChars("c2", 60);
  assert.deepEqual(result2.emptyIds, ["c1"], "the oldest finished call is emptied");
  const result3 = h.store.setCallChars("c3", 200);
  assert.deepEqual(result3.emptyIds, ["c2"], "only finished calls are emptied, never a running one");
});

test("clearFinished keeps running calls and the parents of running calls", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  const origin = { harness: "claude", id: "s1", pid: 100 };
  h.store.addCall(call({ id: "grand", info: { origin, started: 1 } }));
  h.store.addCall(call({ id: "parent", info: { origin, parent: "grand", started: 2 } }));
  h.store.addCall(call({ id: "running", info: { origin, parent: "parent", started: 3 } }));
  h.store.addCall(call({ id: "unrelated", info: { origin, started: 4 } }));
  h.store.endCall("grand", { status: "done", at: 5 });
  h.store.endCall("parent", { status: "done", at: 6 });
  h.store.endCall("unrelated", { status: "done", at: 7 });
  const result = h.store.clearFinished();
  assert.deepEqual([...result.dropIds].sort(), ["unrelated"]);
  assert.equal(h.store.sessionOfCall("running"), "claude:s1");
  assert.equal(h.store.sessionOfCall("parent"), "claude:s1");
  assert.equal(h.store.sessionOfCall("grand"), "claude:s1");
  assert.equal(h.store.sessionOfCall("unrelated"), undefined);
});

test("clearFinished keeps finished calls that the user pinned, with their parents", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  const origin = { harness: "claude", id: "s1", pid: 100 };
  for (const [id, parent] of [["parent"], ["pinned", "parent"], ["below", "pinned"], ["other"]]) {
    h.store.addCall(call({ id, info: { origin, parent, started: 1 } }));
  }
  for (const id of ["below", "pinned", "parent", "other"]) h.store.endCall(id, { status: "done", at: 5 });
  assert.deepEqual([...h.store.clearFinished(["pinned", "unknown"]).dropIds].sort(), ["below", "other"]);
  assert.equal(h.store.sessionOfCall("pinned"), "claude:s1");
  assert.deepEqual([...h.store.clearFinished().dropIds].sort(), ["parent", "pinned"]);
});

test("clearFinished with a list removes only finished calls from it, and none that another call belongs to", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  const origin = { harness: "claude", id: "s1", pid: 100 };
  for (const [id, parent] of [["reader"], ["above-unknown"], ["unknown", "above-unknown"], ["above-running"], ["running", "above-running"], ["pinned"], ["other"]]) {
    h.store.addCall(call({ id, info: { origin, parent, started: 1 } }));
  }
  for (const id of ["reader", "above-unknown", "unknown", "above-running", "pinned", "other"]) h.store.endCall(id, { status: "done", at: 5 });
  assert.deepEqual(h.store.clearFinished([], []).dropIds, [], "an empty list removes nothing");
  const asked = ["reader", "above-unknown", "above-running", "running", "pinned", "gone"];
  assert.deepEqual(h.store.clearFinished(["pinned"], asked).dropIds, ["reader"]);
  assert.deepEqual([...h.store.clearFinished().dropIds].sort(), ["above-unknown", "other", "pinned", "unknown"], "all others were still there");
});

test("titles and folder labels are ready for the page; other callers get a readable name", () => {
  const h = harness({ alive: [100] });
  h.store.addCall(call({
    id: "term",
    hubId: "hub-term",
    info: { origin: { harness: "terminal" }, caller: "terminal", folder: "C:\\Users\\me\\code\\hub", started: 1 },
  }));
  const session = h.store.sessions().find((s) => s.key === h.store.sessionOfCall("term"));
  assert.equal(session.title, "Terminal");
  assert.equal(session.folder, "code/hub");
  assert.equal(session.model, null);
  assert.equal(session.effort, null);
  assert.equal(session.prompt, null);
});

test("restartWaits restarts the ten minute idle waits after sleep", () => {
  const h = harness({ alive: [100, 101] });
  h.store.report(report({ id: "plain", pid: 100, at: 1_000_000 }));
  h.store.report(report({ id: "t", pid: 101, at: 1_000_000, transcript: "/tmp/t.jsonl" }));
  h.store.updateTranscript("claude:t", { mtimeMs: 1_000_000, model: "m", effort: "low" });
  h.advance(9 * 60 * 1000);
  h.store.restartWaits(1_540_000);
  h.advance(5 * 60 * 1000);
  h.store.sweep();
  assert.equal(h.store.sessions().find((s) => s.key === "claude:plain").status, "working");
  assert.equal(h.store.sessions().find((s) => s.key === "claude:t").status, "working");
  h.advance(5 * 60 * 1000);
  h.store.sweep();
  assert.equal(h.store.sessions().find((s) => s.key === "claude:plain").status, "idle");
  assert.equal(h.store.sessions().find((s) => s.key === "claude:t").status, "idle");
});

test("updateTranscript limits model and effort and emits only on change", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ id: "s1", pid: 100, at: 1 }));
  const long = "m".repeat(300);
  const first = h.store.updateTranscript("claude:s1", { mtimeMs: 5, model: long, effort: "e".repeat(100) });
  const session = sessionEvents(first).at(-1).session;
  assert.equal(session.model.length, 120);
  assert.equal(session.effort.length, 40);
  const again = h.store.updateTranscript("claude:s1", { mtimeMs: 6, model: long, effort: "e".repeat(100) });
  assert.deepEqual(again.events, []);
});
test("a chat without a process id closes when its harness is no longer open", () => {
  const h = harness();
  h.store.report(report({ harness: "codex", id: "x1", pid: undefined }));
  const status = () => h.store.sessions()[0].status;
  h.store.sweep(["claude"]);
  assert.equal(status(), "working", "the list can be a few seconds older than the prompt");
  h.advance(21_000);
  h.store.sweep(null);
  assert.equal(status(), "working", "an unknown list closes nothing");
  h.store.sweep(["claude", "codex"]);
  assert.equal(status(), "working");
  h.store.addCall(call({ info: { origin: { harness: "codex", id: "x1" } } }));
  h.store.sweep(["claude"]);
  assert.equal(status(), "working", "a running helper keeps the chat open");
  h.store.endCall("c1", { status: "done", at: h.now() });
  h.store.sweep(["claude"]);
  assert.equal(status(), "closed");
  h.store.report(report({ harness: "codex", id: "x1", pid: undefined }));
  assert.equal(status(), "working", "the next prompt opens it again");
});

test("snapshotSessions exports only active/idle public metadata, and restore reconciles with reports without duplicates", () => {
  const h = harness({ start: 1_000_000, alive: [100, 200] });
  h.store.report(report({
    id: "s1", pid: 100, prompt: "SECRET PROMPT", transcript: "C:\\private\\transcript.jsonl", at: 990_000,
  }));
  h.store.report(report({
    harness: "codex", id: "s2", pid: 200, event: "prompt", prompt: "SECRET STOP", at: 980_000,
  }));
  h.store.report(report({
    harness: "codex", id: "s2", pid: 200, event: "stop", at: 985_000,
  }));
  h.store.report(report({ harness: "codex", id: "dead", pid: 999, at: 970_000 }));
  h.store.sweep(null);
  const exported = h.store.snapshotSessions();
  assert.deepEqual(exported.map((entry) => entry.key), ["claude:s1", "codex:s2"]);
  assert.equal(exported.find((entry) => entry.key === "claude:s1").status, "working");
  assert.equal(exported.find((entry) => entry.key === "codex:s2").status, "idle");
  assert.equal(exported.some((entry) => entry.key === "codex:dead"), false, "closed sessions are not snapshotted");
  const text = JSON.stringify(exported);
  for (const secret of ["SECRET", "private", "transcript", "prompt"]) {
    assert.equal(text.includes(secret), false, secret);
  }

  const alive = new Set([100, 200]);
  const restored = createSessions({ now: () => 1_000_000, isAlive: (pid) => alive.has(pid) });
  const result = restored.restoreSessions(exported, { at: 1_000_000, maxAgeMs: 60_000 });
  assert.equal(sessionEvents(result).length, 2);
  assert.equal(restored.sessions().length, 2);
  const s1 = restored.sessions().find((entry) => entry.key === "claude:s1");
  assert.equal(s1.prompt, null);
  assert.equal(s1.status, "working");
  assert.equal(restored.sessions().find((entry) => entry.key === "codex:s2").status, "idle");

  const again = restored.restoreSessions(exported, { at: 1_000_000, maxAgeMs: 60_000 });
  assert.deepEqual(again.events, []);
  assert.equal(restored.sessions().length, 2, "restoring twice never duplicates a session");

  restored.report(report({ id: "s1", pid: 100, event: "active", model: "claude-opus", at: 1_000_100 }));
  restored.report(report({
    harness: "codex", id: "s2", pid: 200, event: "prompt", prompt: "again", at: 1_000_200,
  }));
  assert.equal(restored.sessions().length, 2, "incoming reports update restored sessions in place");
  const after = restored.sessions().find((entry) => entry.key === "claude:s1");
  assert.equal(after.turn, 1);
  assert.equal(after.model, "claude-opus");
  assert.equal(restored.sessions().find((entry) => entry.key === "codex:s2").turn, 2);
});

test("restoreSessions skips stale, dead and malformed records and strips sensitive extra fields", () => {
  const record = (overrides = {}) => snapshotSessionRecord({
    key: "claude:s1", harness: "claude", id: "s1", pid: 100, hubId: null, title: "Claude Code",
    model: null, effort: null, folder: "work/alpha", status: "working", turn: 1,
    turnAt: 1_990_000, startedAt: 1_990_000, updatedAt: 1_990_000, lastReportAt: 1_990_000, implicit: false,
    ...overrides,
  });
  const base = record();
  const stale = { ...base, key: "claude:stale", id: "stale", updatedAt: 1_900_000 };
  const dead = { ...base, key: "claude:dead", id: "dead", pid: 999 };
  const mismatch = { ...base, key: "claude:other", id: "different" };
  const sensitive = {
    ...base, key: "claude:s2", id: "s2", pid: null, prompt: "SECRET PROMPT",
    transcript: "C:\\private\\s2.jsonl", commandLine: "SECRET",
  };
  const clean = sanitizeRestoredSession(sensitive, { at: 2_000_000, maxAgeMs: 60_000 });
  assert.equal(clean.key, "claude:s2");
  assert.equal(JSON.stringify(clean).includes("SECRET"), false);
  assert.equal(Object.hasOwn(clean, "prompt"), false);
  assert.equal(Object.hasOwn(clean, "transcript"), false);

  const alive = new Set([100]);
  const store = createSessions({ now: () => 2_000_000, isAlive: (pid) => alive.has(pid) });
  const result = store.restoreSessions([stale, dead, mismatch, null, 5, { ...base, status: "closed" }, base, base, sensitive], {
    at: 2_000_000, maxAgeMs: 60_000,
  });
  assert.deepEqual(store.sessions().map((entry) => entry.key).sort(), ["claude:s1", "claude:s2"]);
  assert.equal(sessionEvents(result).length, 2);
  assert.equal(JSON.stringify(store.sessions()).includes("SECRET"), false);
  assert.deepEqual(store.inventorySessions().map((entry) => Object.keys(entry).sort()), [
    ["harness", "id", "key", "pid", "status", "updatedAt"],
    ["harness", "id", "key", "pid", "status", "updatedAt"],
  ]);
});

test("snapshotSessions is bounded by the chat limit and inventorySessions excludes closed chats", () => {
  const h = harness({ alive: [100, 101], limits: { chats: 2 } });
  h.store.report(report({ id: "s1", pid: 100, at: 1_000_000 }));
  h.store.report(report({ id: "s2", pid: 100, at: 1_001_000 }));
  h.store.report(report({ id: "s3", pid: 100, at: 1_002_000 }));
  assert.equal(h.store.snapshotSessions().length, 2);
  assert.equal(h.store.inventorySessions().length, 2);
  h.alive.delete(100);
  h.store.sweep(null);
  assert.equal(h.store.inventorySessions().length, 0);
  assert.equal(h.store.snapshotSessions().length, 0);
});

test("review follows prompt, active and stop reports", () => {
  const h = harness({ alive: [100] });
  const send = (event, review) => {
    h.advance(1);
    h.store.report({ harness: "codex", id: "r1", pid: 100, event, ...(review === undefined ? {} : { review }) });
    return h.store.sessions()[0].review;
  };
  assert.deepEqual(send("stop", { audit: "done" }), { audit: "done" }, "a first report creates the chat with it");
  assert.equal(send("prompt"), null);
  assert.deepEqual(send("prompt", { debloat: "skipped" }), { debloat: "skipped" });
  assert.deepEqual(send("active"), { debloat: "skipped" }, "active without a review keeps it");
  assert.deepEqual(send("active", { audit: "bogus" }), { debloat: "skipped" });
  assert.deepEqual(send("active", { audit: "missing" }), { audit: "missing" });
  assert.equal(h.store.sessions()[0].status, "working");
  assert.deepEqual(send("stop", { audit: "done", debloat: "done" }), { audit: "done", debloat: "done" });
  assert.equal(send("stop"), null);
});

test("a change of review alone is sent to the page", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ event: "stop" }));
  const result = h.store.report(report({ event: "stop", review: { audit: "missing" } }));
  assert.deepEqual(sessionEvents(result).at(-1).session.review, { audit: "missing" });
});

test("review survives the restart snapshot, is validated there, and is null in older snapshots", () => {
  const h = harness({ alive: [100] });
  h.store.report(report({ event: "stop", review: { audit: "done", debloat: "missing" } }));
  const [record] = h.store.snapshotSessions();
  assert.deepEqual(record.review, { audit: "done", debloat: "missing" });
  const restore = (entry) => {
    const store = createSessions({ now: () => 1_000_000, isAlive: () => true });
    store.restoreSessions([entry], { at: 1_000_000 });
    return store.sessions()[0].review;
  };
  assert.deepEqual(restore(record), { audit: "done", debloat: "missing" });
  assert.deepEqual(restore({ ...record, review: { audit: "done", debloat: "nope", more: "done" } }), { audit: "done" });
  assert.equal(restore({ ...record, review: "done" }), null);
  const { review, ...old } = record;
  assert.equal(restore(old), null);
});
