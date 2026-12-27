import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { TeamMenu } from "./team-menu.js";

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.dataset = {};
    this.attributes = new Map();
  }
  get textContent() {
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(value) {
    const text = String(value ?? "");
    this.children = text === "" ? [] : [text];
  }
  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { for (const node of nodes) this.children.push(node); }
  prepend(child) { this.children.unshift(child); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  addEventListener() {}
}

let realDocument;
beforeEach(() => {
  realDocument = globalThis.document;
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
});
afterEach(() => {
  if (realDocument === undefined) delete globalThis.document;
  else globalThis.document = realDocument;
});

test("a menu item gets its icon before the words and its key after them", () => {
  const menu = new TeamMenu();
  const open = menu.itemButton({ id: "open", label: "Open details" }, () => {});
  assert.deepEqual(open.children.map((child) => (typeof child === "string" ? "text" : child.tag)), ["i", "text", "span"]);
  assert.equal(open.children[0].className, "icon icon-eye");
  assert.equal(open.children[1], "Open details");
  assert.equal(open.children[2].className, "card-menu-key");
  assert.equal(open.children[2].textContent, "Enter");
  assert.equal(open.getAttribute("aria-keyshortcuts"), "Enter");
  assert.equal(open.getAttribute("role"), "menuitem");

  const pin = menu.itemButton({ id: "pin", label: "Pin here" }, () => {});
  assert.equal(pin.children[0].className, "icon icon-pin");
  assert.equal(pin.children.some((child) => typeof child === "object" && child.className === "card-menu-key"), false);
  assert.equal(pin.getAttribute("aria-keyshortcuts"), null);
});

test("a color row gets the highlight icon before its label", () => {
  const menu = new TeamMenu();
  const row = menu.colorRow({ id: "highlight", label: "Highlight", colors: ["yellow", "blue"], color: "blue" }, () => {});
  assert.equal(row.children[0].tag, "i");
  assert.equal(row.children[0].className, "icon icon-highlight");
  assert.equal(row.children[1].textContent, "Highlight");
  assert.equal(row.children.length, 4);
});
