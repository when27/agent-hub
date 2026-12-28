import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyMessage, createState } from "./model.js";
import { nodeMarkdown } from "./inspector.js";

describe("inspector markdown", () => {
  it("titles a chat from its last prompt or its folder, never The Architect", () => {
    const state = createState();
    const base = { key: "claude:s1", harness: "claude", title: "Claude Code", status: "idle", folder: "/home/me/app", startedAt: 1 };
    applyMessage(state, { type: "session", session: base });
    assert.match(nodeMarkdown(state, "session:claude:s1"), /^# me\/app\n/);

    applyMessage(state, { type: "session", session: { ...state.sessions.get("claude:s1"), prompt: "  Fix the login bug\nsecond line" } });
    const markdown = nodeMarkdown(state, "session:claude:s1");
    assert.match(markdown, /^# Fix the login bug\n/);
    assert.doesNotMatch(markdown, /^# The Architect\n/);
  });
});
