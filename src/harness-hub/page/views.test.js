import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdownToDom } from "./views.js";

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
      ["h2", "1.2.0 (today)"],
      ["ul", ["li", "c"]],
      ["pre", ["code", "- raw"]],
    ]);
  });
});
