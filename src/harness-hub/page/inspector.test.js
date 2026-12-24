import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyMessage, createState } from "./model.js";
import { InspectorController, nodeMarkdown } from "./inspector.js";

/** Just enough of a page for the inspector to build and read back its panel. */
class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.className = "";
    this.children = [];
    this._textContent = "";
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  get textContent() { return this._textContent; }
  set textContent(value) { this._textContent = String(value); this.children = []; }
  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  click() {
    for (const fn of this.listeners.get("click") ?? []) fn({ target: this });
  }
}

function fakeElements(root) {
  const out = [];
  const visit = (node) => {
    if (!(node instanceof FakeElement)) return;
    out.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}

describe("inspector call programs", () => {
  let realDocument;
  beforeEach(() => {
    realDocument = globalThis.document;
    globalThis.document = {
      createElement: (tag) => new FakeElement(tag),
      createTextNode: (text) => text,
    };
  });
  afterEach(() => { globalThis.document = realDocument; });

  it("shows the program of a helper and follows state.processes without a call change", () => {
    const state = createState();
    applyMessage(state, { type: "session", session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", startedAt: 1 } });
    applyMessage(state, { type: "change", change: { id: "c1", reset: true, info: { session: "claude:s1", title: "Fix bug", started: 1000 } } });
    const selected = [];
    const scrollEl = new FakeElement("div");
    const controller = new InspectorController({
      panelEl: new FakeElement("aside"),
      roleEl: new FakeElement("span"),
      titleEl: new FakeElement("h2"),
      scrollEl,
      jumpBtn: new FakeElement("button"),
      closeBtn: new FakeElement("button"),
      toolbarEl: new FakeElement("div"),
      resizeHandleEl: null,
      onSelectNode: (id) => selected.push(id),
    });
    const labels = () => fakeElements(scrollEl)
      .filter((node) => node.className === "insp-section-label")
      .map((node) => node.textContent);

    controller.open("call:c1", state);
    assert.equal(labels().includes("Runs in this program"), false);

    const rev = state.calls.get("c1").rev;
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [{
        id: "pid:4200", pid: 4200, harness: "claude", name: "Claude Code", source: "mcp",
        status: "working", description: "Working", chats: ["claude:s1"], calls: ["c1"],
      }],
    });
    assert.equal(state.calls.get("c1").rev, rev, "only state.processes changed");
    controller.open("call:c1", state);
    assert.equal(labels().includes("Runs in this program"), true);
    const button = fakeElements(scrollEl).find((node) => node.tag === "button" && node.className === "helper-link");
    assert.ok(button, "the program is a button");
    assert.equal(fakeElements(button).some((node) => node.textContent === "Claude Code"), true);
    button.click();
    assert.deepEqual(selected, ["process:pid:4200"]);

    applyMessage(state, { type: "processes", state: "ready", processes: [] });
    assert.equal(state.calls.get("c1").rev, rev);
    controller.open("call:c1", state);
    assert.equal(labels().includes("Runs in this program"), false);
  });

  it("calls onChange as the inspector opens and closes", () => {
    const state = createState();
    applyMessage(state, { type: "session", session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", startedAt: 1 } });
    let changes = 0;
    const controller = new InspectorController({
      panelEl: new FakeElement("aside"),
      roleEl: new FakeElement("span"),
      titleEl: new FakeElement("h2"),
      scrollEl: new FakeElement("div"),
      jumpBtn: new FakeElement("button"),
      closeBtn: new FakeElement("button"),
      toolbarEl: new FakeElement("div"),
      resizeHandleEl: null,
      onChange: () => { changes++; },
    });
    controller.open("session:claude:s1", state);
    assert.equal(changes, 1);
    controller.close();
    assert.equal(changes, 2);
  });

  it("disables Locate, Reset position and Copy for a program but not for a chat", () => {
    const state = createState();
    applyMessage(state, { type: "session", session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", startedAt: 1 } });
    applyMessage(state, {
      type: "processes", state: "ready", processes: [{
        id: "pid:4200", pid: 4200, harness: "claude", name: "Claude Code", source: "mcp",
        status: "working", description: "Working", chats: ["claude:s1"], calls: [],
      }],
    });
    const buttons = ["locate", "reset-pos", "copy-md"].map((action) => {
      const button = new FakeElement("button");
      button.dataset.inspectorAction = action;
      return button;
    });
    const toolbarEl = new FakeElement("div");
    toolbarEl.querySelectorAll = (selector) => (selector === "button[data-inspector-action]" ? buttons : []);
    const controller = new InspectorController({
      panelEl: new FakeElement("aside"),
      roleEl: new FakeElement("span"),
      titleEl: new FakeElement("h2"),
      scrollEl: new FakeElement("div"),
      jumpBtn: new FakeElement("button"),
      closeBtn: new FakeElement("button"),
      toolbarEl,
      resizeHandleEl: null,
    });
    const disabled = () => buttons.map((button) => button.disabled);
    controller.open("session:claude:s1", state);
    assert.deepEqual(disabled(), [false, false, false]);
    controller.open("process:pid:4200", state);
    assert.deepEqual(disabled(), [true, true, true]);
    controller.open("session:claude:s1", state);
    assert.deepEqual(disabled(), [false, false, false]);
  });
});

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
