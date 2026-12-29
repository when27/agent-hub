// A made-up page for the tests of page/new-look, with only what those files touch. Where it matters it is as strict as a
// browser: an element that is moved or removed loses the keyboard.
import { afterEach, beforeEach } from "node:test";

function makeStyle() {
  const values = new Map();
  return {
    setProperty(name, value) { values.set(name, String(value)); },
    getPropertyValue(name) { return values.get(name) ?? ""; },
    removeProperty(name) { values.delete(name); },
  };
}

function addListener(target, type, listener, options = {}) {
  if (options?.signal?.aborted) return;
  if (!target.listeners.has(type)) target.listeners.set(type, []);
  target.listeners.get(type).push(listener);
  options?.signal?.addEventListener("abort", () => removeListener(target, type, listener), { once: true });
}

function removeListener(target, type, listener) {
  const list = target.listeners.get(type);
  if (!list) return;
  const index = list.indexOf(listener);
  if (index >= 0) list.splice(index, 1);
  if (list.length === 0) target.listeners.delete(type);
}

function withListeners(target) {
  target.listeners = new Map();
  target.addEventListener = (type, listener, options) => addListener(target, type, listener, options);
  target.removeEventListener = (type, listener) => removeListener(target, type, listener);
  target.listenerCount = (type) => target.listeners.get(type)?.length ?? 0;
  return target;
}

const nothing = () => {};

/** Enough of a 2D context for the map of an index. */
const makeContext = () => ({
  createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
  ...Object.fromEntries(["setTransform", "putImageData", "beginPath", "arc", "fill", "stroke", "moveTo", "lineTo"].map((name) => [name, nothing])),
});

class FakeObserver {
  observe() {}
}

/** What a browser has and Node.js doesn't. Nothing is drawn by itself: a test that wants the next picture sets its own. */
const PAGE_GLOBALS = {
  getComputedStyle: () => ({ color: "rgb(0, 0, 0)", backgroundColor: "rgb(0, 0, 0)" }),
  requestAnimationFrame: () => 1,
  MutationObserver: FakeObserver,
  ResizeObserver: FakeObserver,
};

export class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.id = "";
    this.parent = null;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    withListeners(this);
    this.classes = new Set();
    this.moves = [];
    this.chosen = "";
    this.style = makeStyle();
    this.title = "";
    this.type = "";
    this.checked = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.scrollTop = this.scrollHeight = this.clientHeight = 0;
    this.offsetWidth = 200;
    this.offsetHeight = 120;
    this.width = 0;
    this.height = 0;
    this.rect = { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 };
    const { classes } = this;
    this.classList = {
      add(...names) { for (const name of names) classes.add(name); },
      remove(...names) { for (const name of names) classes.delete(name); },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      contains(name) { return classes.has(name); },
    };
  }

  get lastElementChild() { return this.children.findLast((child) => typeof child === "object") ?? null; }
  get firstChild() { return this.children[0] ?? null; }
  get parentElement() { return this.parent; }
  get tagName() { return this.tag.toUpperCase(); }
  get parentNode() { return this.parent; }
  get className() { return [...this.classes].join(" "); }
  set className(value) {
    this.classes.clear();
    this.classList.add(...String(value ?? "").split(/\s+/).filter(Boolean));
  }
  get textContent() {
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(value) {
    const text = String(value ?? "");
    this.replaceChildren(...(text === "" ? [] : [text]));
  }
  get value() { return this.chosen; }
  set value(next) { this.chosen = String(next ?? ""); }
  get selectedOptions() { return this.querySelectorAll("option").filter((option) => option.value === this.chosen); }

  insertAt(index, node) {
    if (typeof node === "object") node.parent = this;
    this.children.splice(index, 0, node);
  }
  appendChild(node) {
    if (typeof node === "object") node.remove();
    this.insertAt(this.children.length, node);
    return node;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  prepend(node) { this.insertBefore(node, this.children[0]); }
  insertBefore(node, reference) {
    if (node === reference) return node;
    if (typeof node === "object") node.remove();
    const index = this.children.indexOf(reference);
    this.insertAt(index < 0 ? this.children.length : index, node);
    return node;
  }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) if (typeof child === "object") child.remove();
    this.children = [];
    this.append(...nodes);
  }
  replaceWith(next) {
    this.parent.insertBefore(next, this);
    this.remove();
  }
  remove() {
    if (!this.parent) return;
    if (this.contains(document.activeElement)) document.activeElement = document.body;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }

  setAttribute(name, value) {
    const text = String(value);
    this.attributes.set(name, text);
    if (name === "class") this.className = text;
    else if (name === "id") this.id = text;
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  /** What was asked to move is in `moves`. */
  animate(frames, options) { this.moves.push({ frames, options }); }
  getTotalLength() { return 120; }
  setPointerCapture() {}
  getContext() {
    this.context ??= makeContext();
    return this.context;
  }
  getBoundingClientRect() { return this.rect; }
  focus() { document.activeElement = this; }

  contains(node) {
    for (let current = node; current; current = current.parent) if (current === this) return true;
    return false;
  }
  /** Only `tag` and `.class`. */
  matches(selector) {
    return selector.startsWith(".") ? this.classes.has(selector.slice(1)) : this.tag === selector;
  }
  closest(selector) {
    for (let current = this; current; current = current.parent) if (current.matches(selector)) return current;
    return null;
  }
  querySelectorAll(selector) { return walk(this).filter((element) => element.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

/** Every element inside `root`, in the order of the page. */
export function walk(root) {
  const inside = root.children.filter((child) => typeof child === "object");
  return inside.flatMap((child) => [child, ...walk(child)]);
}

export const allWithClass = (root, className) => walk(root).filter((el) => el.classList?.contains(className));
export const withClass = (root, className) => allWithClass(root, className)[0] ?? null;

export async function until(check, label = "condition") {
  const deadline = Date.now() + 1000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Sends an event to `target` and from there up, as a browser does. */
export function dispatch(target, type, props = {}) {
  const event = {
    type,
    target,
    currentTarget: null,
    detail: 1,
    button: 0,
    pointerId: 1,
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
    ...props,
  };
  for (let node = target; node && !event.stopped; node = node.parent) {
    event.currentTarget = node;
    for (const listener of [...(node.listeners?.get(type) ?? [])]) listener.call(node, event);
  }
  return event;
}

/** Gives each test of a file an empty page. Returns what `getElementById` finds, by id. */
const sharedElements = new Map();
let realDocument;
let realWindow;
let captured = false;
let registered = false;

export function useFakePage() {
  if (!registered) {
    registered = true;
    beforeEach(() => {
      sharedElements.clear();
      if (!captured) {
        realDocument = globalThis.document;
        realWindow = globalThis.window;
        captured = true;
      }
      globalThis.document = withListeners({
        activeElement: null,
        body: new FakeElement("body"),
        documentElement: new FakeElement("html"),
        createElement: (tag) => new FakeElement(tag),
        createElementNS: (_namespace, tag) => new FakeElement(tag),
        createTextNode: (text) => text,
        getElementById: (id) => sharedElements.get(id) ?? null,
      });
      globalThis.document.body.parent = globalThis.document;
      globalThis.window = withListeners({
        innerWidth: 1000, innerHeight: 800, matchMedia: () => withListeners({ matches: false }),
      });
      Object.assign(globalThis, PAGE_GLOBALS);
    });
    afterEach(() => {
      if (realDocument === undefined) delete globalThis.document;
      else globalThis.document = realDocument;
      if (realWindow === undefined) delete globalThis.window;
      else globalThis.window = realWindow;
      for (const name of Object.keys(PAGE_GLOBALS)) delete globalThis[name];
      captured = false;
    });
  }
  return sharedElements;
}
