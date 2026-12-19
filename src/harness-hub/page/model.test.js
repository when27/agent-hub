import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyMessage,
  callStatus,
  countRunningForSession,
  countRunningHelpers,
  createState,
  folderShort,
  formatElapsed,
  getVisibleTrees,
  listChats,
  roleForCall,
  safeParentId,
  statusLabel,
} from "./model.js";

describe("model", () => {
  it("ignores unknown message types and malformed inputs without throwing", () => {
    const state = createState();
    assert.deepEqual(applyMessage(state, null), { changed: false, kind: "ignored" });
    assert.deepEqual(applyMessage(state, "text"), { changed: false, kind: "ignored" });
    assert.deepEqual(applyMessage(state, { type: "future-event", foo: 1 }), { changed: false, kind: "ignored" });
    assert.deepEqual(applyMessage(state, { type: "change", change: {} }), { changed: false, kind: "change" });
    assert.deepEqual(applyMessage(state, { type: "session", session: { title: "missing key" } }), { changed: false, kind: "session" });
    assert.equal(state.sessions.size, 0);
    assert.equal(state.calls.size, 0);
  });

  it("handles hello, settings, harnesses, and close", () => {
    const state = createState();
    applyMessage(state, {
      type: "hello",
      v: 2,
      version: "0.6.0",
      platform: "win32",
      canPin: true,
      settings: { theme: "dark", show: "active", minimap: false, bogus: "ignored", open: "invalid" },
    });
    assert.equal(state.hello.version, "0.6.0");
    assert.equal(state.hello.canPin, true);
    assert.equal(state.settings.theme, "dark");
    assert.equal(state.settings.show, "active");
    assert.equal(state.settings.minimap, false);
    assert.equal(state.settings.open, "prompt");

    applyMessage(state, { type: "harnesses", open: ["claude", 42, "codex"] });
    assert.deepEqual(state.openHarnesses, ["claude", "codex"]);

    applyMessage(state, { type: "harnesses", open: null });
    assert.equal(state.openHarnesses, null);

    applyMessage(state, { type: "close" });
    assert.equal(state.closed, true);
  });

  it("merges partial info updates without wiping existing fields", () => {
    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: {
          title: "Search module",
          model: "claude-opus-4",
          effort: "high",
          role: "planner",
          readOnly: true,
          session: "claude:s1",
          folder: "C:\\repo\\agent-hub",
          started: 1000,
        },
        doing: "Reading files",
      },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: { session: "claude:s2" },
      },
    });

    const call = state.calls.get("c1");
    assert.equal(call.info.session, "claude:s2");
    assert.equal(call.info.title, "Search module");
    assert.equal(call.info.model, "claude-opus-4");
    assert.equal(call.info.effort, "high");
    assert.equal(call.info.role, "planner");
    assert.equal(call.info.readOnly, true);
    assert.equal(call.doing, "Reading files");
  });

  it("does not reopen a stopped call on a partial info move", () => {
    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: { title: "Job", session: "claude:s1", started: 1000 },
        end: { status: "stopped", at: 2000 },
      },
    });
    assert.equal(callStatus(state.calls.get("c1")), "stopped");

    applyMessage(state, {
      type: "change",
      change: { id: "c1", info: { session: "claude:s2" } },
    });
    assert.equal(callStatus(state.calls.get("c1")), "stopped");
  });

  it("handles item appends, updates, and end states", () => {
    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: { title: "Worker", started: 1000 },
        items: [
          { key: "t1", kind: "text", text: "Hello " },
          { key: "tool1", kind: "tool", text: "reading file", state: "running" },
        ],
      },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        items: [
          { key: "t1", text: "world", append: true },
          { key: "tool1", kind: "tool", state: "failed", detail: "ENOENT" },
          { key: "orphan-update", text: "no kind" },
        ],
      },
    });
    const call = state.calls.get("c1");
    assert.equal(call.items.length, 2);
    assert.equal(call.items[0].text, "Hello world");
    assert.equal(call.items[1].state, "failed");
    assert.equal(call.items[1].detail, "ENOENT");

    applyMessage(state, {
      type: "change",
      change: { id: "c1", end: { status: "timeout", at: 65000, error: "timed out" } },
    });
    assert.equal(callStatus(call), "timeout");
    assert.equal(statusLabel(callStatus(call)), "timed out");
  });

  it("handles child arriving before parent and session, and breaks cycles", () => {
    const state = createState();
    // Child arrives before parent and session
    applyMessage(state, {
      type: "change",
      change: {
        id: "child",
        info: { parent: "parent", caller: "claude", title: "Sub reader", started: 2000 },
      },
    });

    // While orphan, it still appears in a synthetic tree
    let trees = getVisibleTrees(state, "all");
    assert.equal(trees.length, 1);
    assert.equal(trees[0].nodes.length, 2);

    // Parent and session arrive later
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", turn: 1, turnAt: 1000, startedAt: 500 },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "parent",
        info: { session: "claude:s1", title: "Implementor", role: "implementor", readOnly: false, started: 1500 },
      },
    });

    trees = getVisibleTrees(state, "all");
    assert.equal(trees.length, 1);
    assert.equal(trees[0].key, "claude:s1");
    assert.equal(trees[0].nodes.length, 3);
    const childNode = trees[0].nodes.find((n) => n.callId === "child");
    assert.equal(childNode.parentId, "call:parent");

    // Introduce a parent cycle intentionally
    applyMessage(state, {
      type: "change",
      change: { id: "parent", info: { parent: "child" } },
    });
    assert.equal(safeParentId(state.calls, state.calls.get("parent")), null);
    assert.equal(safeParentId(state.calls, state.calls.get("child")), null);
    assert.doesNotThrow(() => getVisibleTrees(state, "all"));
  });

  it("filters by task, active, and all while keeping ancestors of running nested helpers", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", turn: 2, turnAt: 5000, startedAt: 1000 },
    });
    // Old finished helper
    applyMessage(state, {
      type: "change",
      change: { id: "old", info: { session: "claude:s1", title: "Old", started: 2000 }, end: { status: "done", at: 3000 } },
    });
    // Finished parent from old turn with a still-running nested child
    applyMessage(state, {
      type: "change",
      change: { id: "p-old", info: { session: "claude:s1", title: "Parent", started: 2500 }, end: { status: "done", at: 3500 } },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "c-run", info: { session: "claude:s1", parent: "p-old", title: "Running child", started: 6000 } },
    });
    // Finished helper from current turn
    applyMessage(state, {
      type: "change",
      change: { id: "cur-done", info: { session: "claude:s1", title: "Current done", started: 5500 }, end: { status: "done", at: 5800 } },
    });

    const allIds = getVisibleTrees(state, "all")[0].nodes.map((n) => n.callId).filter(Boolean).sort();
    assert.deepEqual(allIds, ["c-run", "cur-done", "old", "p-old"]);

    const taskIds = getVisibleTrees(state, "task")[0].nodes.map((n) => n.callId).filter(Boolean).sort();
    assert.deepEqual(taskIds, ["c-run", "cur-done", "p-old"]);

    const activeIds = getVisibleTrees(state, "active")[0].nodes.map((n) => n.callId).filter(Boolean).sort();
    assert.deepEqual(activeIds, ["c-run", "p-old"]);

    assert.equal(countRunningHelpers(state), 1);
    assert.equal(countRunningForSession(state, "claude:s1"), 1);
  });

  it("handles session-gone and drop messages", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "codex:1", harness: "codex", status: "idle", startedAt: 100 },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "x1", info: { session: "codex:1", title: "Temp" } },
    });
    assert.equal(listChats(state).length, 1);
    applyMessage(state, { type: "drop", ids: ["x1"] });
    assert.equal(state.calls.size, 0);
    applyMessage(state, { type: "session-gone", key: "codex:1" });
    assert.equal(state.sessions.size, 0);
  });

  it("a reconnect forgets what the window no longer knows", () => {
    const state = createState();
    applyMessage(state, { type: "hello", v: 2, settings: { theme: "dark" } });
    applyMessage(state, { type: "session", session: { key: "codex:1", harness: "codex", status: "working" } });
    applyMessage(state, { type: "change", change: { id: "x1", reset: true, info: { session: "codex:1" } } });
    applyMessage(state, { type: "hello", v: 2 });
    assert.equal(state.sessions.size, 0);
    assert.equal(state.calls.size, 0);
    assert.equal(state.settings.theme, "dark");
  });

  it("formats elapsed time, folders, and infers fallback roles", () => {
    assert.equal(formatElapsed(1000, 1000), "0s");
    assert.equal(formatElapsed(1000, 15000), "14s");
    assert.equal(formatElapsed(0, 65000), "0s");
    assert.equal(formatElapsed(1000, 66000), "1m 05s");
    assert.equal(formatElapsed(1000, 3661000), "1h 01m");
    assert.equal(folderShort("C:\\Users\\me\\proj\\agent-hub"), "proj/agent-hub");
    assert.equal(folderShort("/home/me/app"), "me/app");
    assert.equal(roleForCall({ info: { role: "auditor", readOnly: true } }), "auditor");
    assert.equal(roleForCall({ info: { readOnly: false } }), "implementor");
    assert.equal(roleForCall({ info: { readOnly: true } }), "reader");
  });
});
