import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyMessage, createState } from "./model.js";
import { InspectorController } from "./inspector.js";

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
});
