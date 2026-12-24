import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { closeCard, createCardMarks, hideClosedCards, refreshCardMarks } from "./cards.js";
import { nodeMarkdown } from "./inspector.js";
import { canvasMenu, nodeMenu, programMenu } from "./menu.js";
import { applyMessage, createState, getCanvasTrees, otherPrograms, syncCardMarks } from "./model.js";

const session = (id, parts = {}) => ({ id: `session:${id}`, kind: "session", parentId: null, session: { harness: "claude", turn: 1, ...parts } });
const call = (id, parentId, agent = "deepseek") => ({ id: `call:${id}`, kind: "call", parentId, call: { info: { agent } } });
const tree = (...nodes) => ({ key: nodes[0].id, rootId: nodes[0].id, nodes });
const shownIds = (trees) => trees.flatMap(({ nodes }) => nodes.map(({ id }) => id));
const itemsOf = (groups) => groups.flat().map(({ id }) => id);
const labelsOf = (groups) => groups.flat().map(({ label }) => label);
const runsIn = (parts = {}) => ({ text: "OpenAI Codex · 5204", hint: "MCP native · PID 5204", shared: "", source: "mcp", pid: 5204, ...parts });

describe("closed cards", () => {
  it("a helper goes with everything below it, whatever the order, and a chat goes whole", () => {
    const marks = createCardMarks();
    const trees = [
      tree(session("a"), call("deep", "call:under"), call("under", "call:top"), call("top", "session:a"), call("other", "session:a")),
      tree(session("b"), call("x", "session:b")),
    ];
    assert.equal(hideClosedCards(trees, marks.closed), trees);
    closeCard(marks, trees[0].nodes[3]);
    assert.deepEqual(shownIds(hideClosedCards(trees, marks.closed)), ["session:a", "call:other", "session:b", "call:x"]);
    closeCard(marks, trees[1].nodes[0]);
    assert.deepEqual(shownIds(hideClosedCards(trees, marks.closed)), ["session:a", "call:other"]);
  });

  it("nodes that name each other as parent do not hang", () => {
    const loop = [tree(session("a"), call("x", "call:y"), call("y", "call:x"))];
    assert.equal(shownIds(hideClosedCards(loop, new Map([["call:gone", 0]]))).length, 3);
  });

  it("closing unpins, a new prompt brings the chat back, and marks of missing cards go", () => {
    const marks = createCardMarks();
    marks.pinned.add("session:a").add("call:gone").add("process:p");
    marks.colors.set("call:gone", "blue").set("process:p", "pink").set("call:b", "green");
    closeCard(marks, session("a"));
    assert.equal(marks.pinned.has("session:a"), false);
    assert.equal(marks.closed.get("session:a"), 1);

    refreshCardMarks(marks, [session("a"), call("b", "session:a")]);
    assert.deepEqual([...marks.closed.keys()], ["session:a"], "still closed without a new prompt");
    assert.deepEqual([...marks.pinned], [], "marks of cards that are gone are forgotten");
    assert.deepEqual([...marks.colors], [["call:b", "green"]], "marks of cards that exist stay");
    refreshCardMarks(marks, [session("a", { turn: 2 }), call("b", "session:a")]);
    assert.deepEqual([marks.closed.size, marks.pinned.size, marks.colors.size], [0, 0, 1]);
    assert.deepEqual([...marks.colors], [["call:b", "green"]]);
  });
});

describe("the menu", () => {
  it("offers what fits the card", () => {
    assert.deepEqual(itemsOf(nodeMenu(session("a"))), ["open", "pin", "highlight", "copy", "update", "close"]);
    const withPid = { ...session("a"), folderFull: "/repo", runsIn: runsIn() };
    const groups = nodeMenu(withPid, { hasChildren: true, isMoved: true });
    assert.deepEqual(labelsOf(groups), [
      "Open details", "Hide helpers", "Pin here", "Reset position", "Highlight",
      "Copy summary", "Copy folder path", "Copy process ID", "Update Claude Code", "Close card",
    ]);
    assert.equal(groups.flat().find(({ label }) => label === "Copy folder path").value, "/repo");
    assert.equal(groups.flat().find(({ label }) => label === "Copy process ID").value, "5204");
    assert.equal(itemsOf(nodeMenu(session("a"), { isMoved: true, isPinned: true })).includes("reset"), false);
    assert.match(nodeMenu(call("x", null)).flat().at(-1).hint, /keep running/);
    assert.match(nodeMenu(session("a")).flat().at(-1).hint, /returns with the next prompt/);
  });

  it("offers Copy process ID only with a pid", () => {
    assert.equal(labelsOf(nodeMenu({ ...session("a"), runsIn: runsIn() })).includes("Copy process ID"), true);
    const noPid = runsIn({ text: "Claude Code", hint: "", pid: null });
    assert.equal(labelsOf(nodeMenu({ ...session("a"), runsIn: noPid })).includes("Copy process ID"), false);
    assert.equal(labelsOf(nodeMenu(session("a"))).includes("Copy process ID"), false);
    const helper = { ...call("h", null), runsIn: runsIn({ text: "OpenAI Codex · 77", hint: "Foreign AI · PID 77", source: "foreign", pid: 77 }) };
    assert.equal(nodeMenu(helper).flat().find(({ label }) => label === "Copy process ID").value, "77");
  });

  it("names the app that would be updated, and leaves it out for others", () => {
    assert.equal(nodeMenu(call("x", null, "antigravity")).flat().find(({ id }) => id === "update").label, "Update Google Antigravity");
    assert.equal(nodeMenu(call("x", null, "deepseek")).flat().find(({ id }) => id === "update").label, "Update DeepSeek Harness");
    assert.equal(nodeMenu(session("a")).flat().find(({ id }) => id === "update").label, "Update Claude Code");
    for (const agent of ["gemini", "glm", "constructor", ""]) {
      assert.equal(itemsOf(nodeMenu(call("x", null, agent))).includes("update"), false, agent);
    }
  });

  it("the program menu groups by pid and known harness", () => {
    assert.deepEqual(programMenu({ pid: 42, harness: "codex" }), [
      [{ id: "open", label: "Open details" }],
      [{ id: "copy-text", label: "Copy process ID", value: "42" }],
      [{ id: "update", label: "Update OpenAI Codex", value: "codex" }],
    ]);
    assert.deepEqual(programMenu({ pid: null, harness: "gemini" }), [[{ id: "open", label: "Open details" }]]);
    assert.deepEqual(programMenu({ pid: 42 }), [
      [{ id: "open", label: "Open details" }],
      [{ id: "copy-text", label: "Copy process ID", value: "42" }],
    ]);
    assert.deepEqual(programMenu({ harness: "claude" }), [
      [{ id: "open", label: "Open details" }],
      [{ id: "update", label: "Update Claude Code", value: "claude" }],
    ]);
    for (const pid of [0, null, undefined]) {
      assert.deepEqual(itemsOf(programMenu({ pid, harness: "claude" })), ["open", "update"], String(pid));
    }
    assert.deepEqual(programMenu({}), [[{ id: "open", label: "Open details" }]]);
  });

  it("the empty canvas offers closed cards only when there are some", () => {
    assert.deepEqual(itemsOf(canvasMenu()), ["arrange", "fit", "clear"]);
    assert.equal(canvasMenu({ closedCount: 1 })[0][0].label, "Show the closed card");
    assert.equal(canvasMenu({ closedCount: 3 })[0][0].label, "Show 3 closed cards");
  });
});

describe("marks on the real state", () => {
  const stateWith = () => {
    const state = createState();
    applyMessage(state, { type: "session", session: { key: "s", harness: "claude", title: "Claude Code", status: "idle", turn: 1, turnAt: 5000, startedAt: 1, updatedAt: 5000, folder: "/repo" } });
    applyMessage(state, { type: "change", change: { id: "old", info: { agent: "deepseek", started: 1000, session: "s" }, end: { status: "done", at: 2000 } } });
    applyMessage(state, { type: "processes", state: "ready", processes: [{ id: "p", pid: 7, name: "codex", harness: "codex", source: "foreign", status: "unknown" }] });
    return state;
  };

  it("a pinned helper of an earlier task stays in the current one", () => {
    const state = stateWith();
    const marks = createCardMarks();
    assert.equal(shownIds(getCanvasTrees(state, "task", null, marks)).includes("call:old"), false);
    marks.pinned.add("call:old");
    assert.equal(shownIds(getCanvasTrees(state, "task", null, marks)).includes("call:old"), true);
    assert.equal(shownIds(getCanvasTrees(state, "active", null, marks)).includes("call:old"), true);
    syncCardMarks(state, marks);
    assert.equal(marks.pinned.size, 1);
    applyMessage(state, { type: "drop", ids: ["old"] });
    syncCardMarks(state, marks);
    assert.equal(marks.pinned.size, 0);
  });

  it("a closed chat leaves the canvas and returns with its next prompt", () => {
    const state = stateWith();
    const marks = createCardMarks();
    closeCard(marks, getCanvasTrees(state, "all")[0].nodes[0]);
    syncCardMarks(state, marks);
    assert.deepEqual(shownIds(getCanvasTrees(state, "all", null, marks)), []);
    applyMessage(state, { type: "session", session: { ...state.sessions.get("s"), turn: 2 } });
    syncCardMarks(state, marks);
    assert.deepEqual(shownIds(getCanvasTrees(state, "all", null, marks)), ["session:s", "call:old"]);
  });

  it("a chat still names the open app that runs it, and old program marks are forgotten", () => {
    const state = stateWith();
    applyMessage(state, { type: "processes", state: "ready", processes: [
      { id: "p", pid: 7, name: "claude", harness: "claude", source: "mcp", status: "idle", chats: ["s"] },
    ] });
    const marks = createCardMarks();
    marks.closed.set("process:p", 0);
    syncCardMarks(state, marks);
    assert.equal(marks.closed.has("process:p"), false, "a program is not a card any more");
    const [tree] = getCanvasTrees(state, "all", null, marks);
    assert.equal(tree.nodes[0].runsIn.text, "Claude Code · 7");
    assert.equal(tree.nodes[0].runsIn.source, "mcp");
    assert.equal(tree.nodes[0].runsIn.pid, 7);
    assert.deepEqual(otherPrograms(state), []);
  });

  it("copies a chat or helper as Markdown, and nothing for a card that is gone", () => {
    const state = stateWith();
    assert.match(nodeMarkdown(state, "session:s"), /^# repo\n/);
    assert.match(nodeMarkdown(state, "call:old"), /- Role: /);
    for (const id of ["call:gone", "session:gone", "process:p", null]) assert.equal(nodeMarkdown(state, id), "", String(id));
  });
});
