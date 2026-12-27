import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { TeamCanvas } from "./team-canvas.js";

// Everything TeamCanvas touches on a page, kept small: text is only ever a string child, as textContent makes it.
class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.parent = null;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this._classes = new Set();
    const element = this;
    this.classList = {
      add(...names) { for (const name of names) element._classes.add(name); },
      remove(...names) { for (const name of names) element._classes.delete(name); },
      toggle(name, force) {
        const on = force === undefined ? !element._classes.has(name) : Boolean(force);
        if (on) element._classes.add(name);
        else element._classes.delete(name);
        return on;
      },
      contains(name) { return element._classes.has(name); },
    };
  }
  get className() { return [...this._classes].join(" "); }
  set className(value) {
    this._classes = new Set(String(value ?? "").split(/\s+/).filter(Boolean));
  }
  get textContent() {
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(value) {
    const text = String(value ?? "");
    this.children = text === "" ? [] : [text];
  }
  appendChild(child) {
    if (child && typeof child === "object") child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  contains(node) {
    for (let current = node; current; current = current.parent) if (current === this) return true;
    return false;
  }
}

function dispatch(target, type, props = {}) {
  const event = {
    type,
    target,
    currentTarget: null,
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
    ...props,
  };
  for (let node = target; node; node = node.parent ?? null) {
    event.currentTarget = node;
    for (const fn of [...(node.listeners.get(type) ?? [])]) fn.call(node, event);
    if (event.stopped) break;
  }
  return event;
}

let realDocument;
beforeEach(() => {
  realDocument = globalThis.document;
  globalThis.document = { activeElement: null, createElement: (tag) => new FakeElement(tag) };
});
afterEach(() => {
  if (realDocument === undefined) delete globalThis.document;
  else globalThis.document = realDocument;
});

const chat = (id, rest = {}) => ({
  id, kind: "session", role: "architect", title: "A chat", subtitle: "C:/work/repo", folderFull: "C:/work/repo",
  status: "working", statusText: "working", running: true, model: "Opus", effort: "high", access: "",
  doing: "", reviewLabel: "", steps: 1, stepsLabel: "1 step", startedAt: 0, endedAt: null, runsIn: null,
  collapsed: false, hiddenChildrenCount: 0, session: { harness: "claude" }, ...rest,
});
const helper = (id, rest = {}) => ({
  id, kind: "call", role: "reader", title: "A helper", subtitle: "", ownFolder: "", folderFull: "",
  status: "done", statusText: "done", running: false, model: "", effort: "", access: "",
  doing: "", reviewLabel: "", steps: 0, stepsLabel: "", startedAt: 0, endedAt: null, runsIn: null,
  call: { info: { agent: "deepseek" } }, ...rest,
});

function canvasWith(onSelectCrew) {
  return Object.assign(Object.create(TeamCanvas.prototype), {
    selectedId: null,
    marks: { pinned: new Set(), colors: new Map() },
    childCounts: new Map(),
    crewByNode: new Map(),
    nodeEls: new Map(),
    nodeMap: new Map(),
    sizes: new Map(),
    positions: new Map(),
    placed: new Map(),
    viewport: { dataset: { zoom: "near" } },
    onSelectCrew,
  });
}

const buttonsIn = (element) => element.children.filter((child) => child.tag === "button");

test("a card with helpers is a group and one without is a button", () => {
  const canvas = canvasWith(null);
  const entry = canvas.createNodeEntry("session:a");
  const node = chat("session:a");
  canvas.updateNodeEntry(entry, node);
  assert.equal(entry.el.getAttribute("role"), "button");
  assert.equal(entry.el.getAttribute("aria-roledescription"), null);
  assert.equal(entry.collapseBtn.classList.contains("hidden"), true);

  canvas.childCounts.set(node.id, 2);
  canvas.updateNodeEntry(entry, node);
  assert.equal(entry.el.getAttribute("role"), "group");
  assert.equal(entry.el.getAttribute("aria-roledescription"), "card");
  assert.equal(entry.collapseBtn.classList.contains("hidden"), false);

  canvas.childCounts.delete(node.id);
  canvas.updateNodeEntry(entry, node);
  assert.equal(entry.el.getAttribute("role"), "button");
  assert.equal(entry.collapseBtn.classList.contains("hidden"), true);
});

test("the crew strip keeps showing helpers that are folded away", () => {
  const canvas = canvasWith(null);
  const entry = canvas.createNodeEntry("session:a");
  canvas.crewByNode.set("session:a", [helper("call:x"), helper("call:y")]);
  canvas.updateNodeEntry(entry, chat("session:a", { collapsed: true, hiddenChildrenCount: 2 }));
  assert.equal(entry.crew.classList.contains("hidden"), false);
  assert.deepEqual(buttonsIn(entry.crew).map((button) => button.dataset.nodeId), ["call:x", "call:y"]);
  assert.equal(entry.el.getAttribute("role"), "group");
});

test("the crew strip shows at most eight badges plus the hidden count and keeps the selected helper", () => {
  const canvas = canvasWith(null);
  const entry = canvas.createNodeEntry("session:a");
  const crew = Array.from({ length: 12 }, (_, index) => helper(`call:${index}`));
  canvas.crewByNode.set("session:a", crew);
  canvas.childCounts.set("session:a", crew.length);
  const node = chat("session:a");
  const shownIds = () => buttonsIn(entry.crew).map((button) => button.dataset.nodeId);
  const more = () => entry.crew.children.find((child) => child.tag === "span" && child.className.includes("card-crew-more"));

  canvas.selectedId = "call:0";
  canvas.updateNodeEntry(entry, node);
  assert.equal(shownIds().length, 8);
  assert.ok(shownIds().includes("call:0"), "the selected oldest helper keeps its place");
  assert.equal(more()?.textContent, "+4");
  assert.equal(entry.crew.getAttribute("aria-label").split(", ").length, 12);

  canvas.selectedId = "call:5";
  canvas.updateNodeEntry(entry, node);
  assert.equal(shownIds().length, 8);
  assert.ok(shownIds().includes("call:5"));
  assert.equal(more()?.textContent, "+4");
});

test("a click on a crew badge selects that helper and does not bubble to the card", () => {
  const chosen = [];
  const canvas = canvasWith((id) => chosen.push(id));
  const entry = canvas.createNodeEntry("session:a");
  canvas.crewByNode.set("session:a", [helper("call:x"), helper("call:y")]);
  canvas.updateNodeEntry(entry, chat("session:a", { collapsed: true, hiddenChildrenCount: 2 }));
  let cardClicks = 0;
  entry.el.addEventListener("click", () => { cardClicks += 1; });
  const badge = buttonsIn(entry.crew).find((button) => button.dataset.nodeId === "call:y");

  const event = dispatch(badge, "click");
  assert.deepEqual(chosen, ["call:y"]);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.stopped, true);
  assert.equal(cardClicks, 0);
});

test("arrow keys on a crew badge or the fold button do not reach the card", () => {
  const canvas = canvasWith(null);
  const entry = canvas.createNodeEntry("session:a");
  canvas.crewByNode.set("session:a", [helper("call:x")]);
  canvas.updateNodeEntry(entry, chat("session:a", { collapsed: true, hiddenChildrenCount: 1 }));
  let cardKeys = 0;
  entry.el.addEventListener("keydown", () => { cardKeys += 1; });
  const badge = buttonsIn(entry.crew)[0];

  for (const target of [badge, entry.collapseBtn]) {
    for (const key of ["ArrowLeft", "ArrowDown"]) {
      const event = dispatch(target, "keydown", { key });
      assert.equal(event.stopped, true, `${key} on ${target.className}`);
    }
  }
  assert.equal(cardKeys, 0);
});

test("markup in a title ends up as text only", () => {
  const canvas = canvasWith(null);
  const entry = canvas.createNodeEntry("session:a");
  const markup = "<img src=x onerror=1>";
  canvas.updateNodeEntry(entry, chat("session:a", { title: markup }));
  assert.equal(entry.title.textContent, markup);
  assert.equal(entry.middleTitle.textContent, markup);
  assert.equal(entry.title.title, markup);
  assert.equal(entry.title.children.every((child) => typeof child === "string"), true);
  assert.equal(entry.el.getAttribute("aria-label").includes(markup), true);
  assert.equal(entry.el.children.some((child) => child.tag === "img"), false);
});
