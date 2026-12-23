import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdownToDom, renderPresetsView, renderSettingsView } from "./views.js";

/** Just enough of a page to read back what was put into it, as nested [tag, ...content]. */
class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.dataset = {};
    this.attributes = new Map();
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  set textContent(text) { this.children = [String(text)]; }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener() {}
  contains() { return false; }
  querySelectorAll() { return []; }
  read() {
    const content = [];
    for (const child of this.children) {
      const value = child instanceof FakeElement ? child.read() : child;
      if (typeof value === "string" && typeof content.at(-1) === "string") content.push(content.pop() + value);
      else content.push(value);
    }
    return [this.tag, ...content];
  }
}

describe("changelog Markdown", () => {
  let realDocument;
  beforeEach(() => {
    realDocument = globalThis.document;
    globalThis.document = { createElement: (tag) => new FakeElement(tag), createTextNode: (text) => text };
  });
  afterEach(() => { globalThis.document = realDocument; });
  const render = (lines) => renderMarkdownToDom(lines.join("\n"), "1.2.0").container.read().slice(1);

  it("keeps a bullet that is wrapped over several lines in one piece", () => {
    assert.deepEqual(render([
      "- First point that", "  goes on with `code", "  words` here.", "- Second", "1. One", "   more", "2. Two",
    ]), [
      ["ul", ["li", "First point that goes on with ", ["code", "code words"], " here."], ["li", "Second"]],
      ["ol", ["li", "One more"], ["li", "Two"]],
    ]);
  });

  it("ends a bullet at an empty line, a heading or a code block", () => {
    assert.deepEqual(render(["- a", "", "Text on", "two lines", "- b", "## 1.2.0 (today)", "- c", "```", "- raw", "```"]), [
      ["ul", ["li", "a"]],
      ["p", "Text on two lines"],
      ["ul", ["li", "b"]],
      ["h2", "1.2.0 (today)", ["span", "installed"]],
      ["ul", ["li", "c"]],
      ["pre", ["code", "- raw"]],
    ]);
  });
});

describe("presets page", () => {
  let realDocument;
  beforeEach(() => {
    realDocument = globalThis.document;
    globalThis.document = {
      activeElement: null,
      createElement: (tag) => new FakeElement(tag),
      createTextNode: (text) => text,
      getElementById: () => null,
    };
  });
  afterEach(() => { globalThis.document = realDocument; });

  it("says in the settings what the last update of the agent apps did", () => {
    const status = (options) => {
      const root = new FakeElement("div");
      renderSettingsView(root, { settings: {}, ...options });
      const all = (node) => (node instanceof FakeElement ? [node, ...node.children.flatMap(all)] : []);
      return all(root).find((node) => node.id === "setting-agent-apps-status").read();
    };
    assert.deepEqual(status({}), ["div", "Not checked yet"]);
    assert.deepEqual(status({ agentApps: "Last check: done." }), ["div", "Last check: done."]);
  });

  it("shows the note of a model agent in a model-pref-note element", () => {
    const root = new FakeElement("div");
    renderPresetsView(root, {
      settings: {},
      pipeline: { runs: [], activeRunId: null },
      models: {
        generatedAt: 1000,
        workers: [],
        auditors: [],
        agents: [{ agent: "claude", note: "Newer Claude models come from the Claude app." }],
      },
    });
    const notes = [];
    const visit = (node) => {
      if (!(node instanceof FakeElement)) return;
      if (node.className.split(/\s+/).includes("model-pref-note")) notes.push(node.read());
      for (const child of node.children) visit(child);
    };
    visit(root);
    assert.deepEqual(notes, [["div", "Newer Claude models come from the Claude app."]]);
  });
});
