import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ROLE_OVERRIDE_SETTINGS } from "../model.js";
import { PresetsPage } from "./presets.js";

// Only what PresetsPage, its lists and its template menu touch on a page, kept small.
class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.parent = null;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this._classes = new Set();
    this._value = "";
    this.style = {};
    this.title = "";
    this.type = "";
    this.disabled = false;
    this.tabIndex = -1;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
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
  get value() { return this._value; }
  set value(next) { this._value = next === null || next === undefined ? "" : String(next); }
  get selectedOptions() {
    const options = [];
    const visit = (node) => {
      if (node.tag === "option") options.push(node);
      else for (const child of node.children) if (typeof child === "object") visit(child);
    };
    visit(this);
    return options.filter((option) => option.value === this._value);
  }
  appendChild(child) {
    if (child && typeof child === "object") child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  prepend(child) {
    if (child && typeof child === "object") child.parent = this;
    this.children.unshift(child);
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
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
  focus() { document.activeElement = this; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 }; }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (typeof child !== "object") continue;
        if (child.tag === selector) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

function dispatch(target, type, props = {}) {
  const event = {
    type,
    target,
    currentTarget: null,
    detail: 1,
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
let realWindow;
let doc;
let elements;
beforeEach(() => {
  realDocument = globalThis.document;
  realWindow = globalThis.window;
  elements = new Map();
  doc = {
    activeElement: null,
    body: new FakeElement("body"),
    addEventListener() {},
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => elements.get(id) ?? null,
  };
  globalThis.document = doc;
  globalThis.window = { innerWidth: 1000, innerHeight: 800, addEventListener() {} };
});
afterEach(() => {
  if (realDocument === undefined) delete globalThis.document;
  else globalThis.document = realDocument;
  if (realWindow === undefined) delete globalThis.window;
  else globalThis.window = realWindow;
});

const models = (parts = {}) => ({
  loading: false,
  error: null,
  workers: [{ agent: "deepseek", model: "deepseek-v3", label: "DeepSeek V3", efforts: ["high", "low"] }],
  auditors: [{ agent: "claude", model: "opus", label: "Opus 5.5", efforts: ["low"] }],
  agents: [],
  generatedAt: 1,
  ...parts,
});

const facts = (settings = {}, parts = {}) => ({
  settings: { preset: "low", ...settings },
  models: models(),
  pipeline: { runs: [], activeRunId: null },
  templates: [],
  ...parts,
});

function setupPage({ onPreset = () => {}, onSave = () => {}, onRefreshModels = () => {}, onRefreshRuns = () => {} } = {}) {
  const root = new FakeElement("div");
  root.id = "presets-page";
  const templatesButton = new FakeElement("button");
  templatesButton.id = "templates-btn";
  elements.set("presets-page", root);
  elements.set("templates-btn", templatesButton);
  const page = new PresetsPage({ onPreset, onSave, onRefreshModels, onRefreshRuns });
  return { page, root, templatesButton };
}

function walk(root) {
  const found = [];
  const visit = (node) => {
    for (const child of node.children) {
      if (typeof child !== "object") continue;
      found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

const byLabel = (root, label) => walk(root).find((el) => el.getAttribute("aria-label") === label);
const optionByText = (root, text) => walk(root).find((el) => el.tag === "option" && el.textContent === text);

test("render leaves the lists alone while one is open and shows the new settings after blur", () => {
  for (const opening of ["pointerdown", "keydown"]) {
    const sent = [];
    const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
    page.render(facts());
    const select = byLabel(root, "Implementor: model");
    assert.ok(select, `${opening}: the model list is drawn`);
    const before = select.children.slice();
    const valueBefore = select.value;
    dispatch(select, opening);

    const saved = { agent: "claude", model: "not-offered", effort: "max", label: "Saved model" };
    page.render(facts({ presetWorker: saved }));
    assert.equal(select.children.length, before.length, `${opening}: the open list is not rebuilt`);
    assert.equal(select.children.every((child, index) => child === before[index]), true, `${opening}: the same options stay`);
    assert.equal(select.value, valueBefore, `${opening}: the selection stays`);
    assert.deepEqual(sent, [], `${opening}: no choice was saved`);

    dispatch(select, "blur");
    const unknown = optionByText(select, "Saved model");
    assert.ok(unknown, `${opening}: the saved model is shown after the blur`);
    assert.equal(select.value, unknown.value);
    assert.notEqual(select.value, valueBefore);
    assert.equal(select.children.length, before.length + 1);
  }
});

test("choosing a model saves exactly that one setting", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const select = byLabel(root, "Implementor: model");
  const option = optionByText(select, "DeepSeek V3");
  assert.ok(option, "the offered model is in the list");
  select.value = option.value;
  dispatch(select, "change");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { presetWorker: { agent: "deepseek", model: "deepseek-v3" } });
  assert.deepEqual(Object.keys(sent[0]), ["presetWorker"]);
});

test("the reset button saves null for its setting", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({ presetWorker: { agent: "claude", model: "opus", effort: "high" } }));
  const reset = byLabel(root, "Implementor: back to the default");
  assert.ok(reset, "the reset button is drawn");
  assert.equal(reset.classList.contains("hidden"), false);
  dispatch(reset, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { presetWorker: null });
  assert.deepEqual(Object.keys(sent[0]), ["presetWorker"]);
});

test("Reset all saves null for all twelve role settings", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const resetAll = walk(root).find((el) => el.tag === "button" && el.textContent === "Reset all");
  assert.ok(resetAll, "the Reset all button is drawn");
  dispatch(resetAll, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), [...ROLE_OVERRIDE_SETTINGS].sort());
  assert.equal(ROLE_OVERRIDE_SETTINGS.every((key) => sent[0][key] === null), true);
});

test("choosing a template saves its settings", () => {
  const sent = [];
  const templateSettings = { preset: "medium", presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high" } };
  const { page, templatesButton } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({}, {
    templates: [{ title: "Team A", summary: "A ready-made team", settings: templateSettings }],
  }));
  assert.equal(templatesButton.classList.contains("hidden"), false);
  dispatch(templatesButton, "click");
  const item = walk(doc.body).find((el) => el.tag === "button" && el.textContent.includes("Team A"));
  assert.ok(item, "the template menu is open");
  dispatch(item, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], templateSettings);
  assert.equal(doc.body.children.length, 0, "choosing closes the menu");
});

test("no templates hides the template button", () => {
  const { page, templatesButton } = setupPage();
  page.render(facts());
  assert.equal(templatesButton.classList.contains("hidden"), true);
  page.render(facts({}, { templates: [{ title: "Team A", summary: "", settings: { preset: "low" } }] }));
  assert.equal(templatesButton.classList.contains("hidden"), false);
});
