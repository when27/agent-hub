import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatch, FakeElement, useFakePage } from "../../../dev/new-look/fake-page.js";
import { applyMessage, createState } from "./model.js";
import { OtherProgramsList } from "./programs.js";
import { ContextMenu } from "./menu.js";

useFakePage();
let pageDocument;
let pageWindow;
beforeEach(() => {
  pageDocument = globalThis.document;
  pageWindow = globalThis.window;
});

const processRecord = (id, parts = {}) => ({
  id, pid: 5204, harness: "unknown", name: "app", source: "mcp", status: "working", description: "Working", ...parts,
});

function stateWith(processes, processesState = "ready") {
  const state = createState();
  applyMessage(state, { type: "processes", state: processesState, processes });
  return state;
}

const alpha = processRecord("mcp:1", { name: "Alpha" });
const beta = processRecord("foreign:2", { pid: 5205, name: "Beta", source: "foreign" });

function createList() {
  const countEl = pageDocument.createElement("span");
  const noteEl = pageDocument.createElement("span");
  const listEl = pageDocument.createElement("ul");
  pageDocument.body.append(countEl, noteEl, listEl);
  const menu = new ContextMenu();
  const opened = [];
  const choices = [];
  const list = new OtherProgramsList({
    countEl,
    noteEl,
    listEl,
    menu,
    onOpen: (id) => opened.push(id),
    onMenuChoice: (item) => choices.push(item),
  });
  return { countEl, noteEl, listEl, menu, list, opened, choices };
}

const spansOf = (button) => button.children.map((span) => [span.className, span.textContent]);

describe("OtherProgramsList", () => {
  it("renders each program with its dot, name, pid, note and hint", () => {
    const view = createList();
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "closed", startedAt: 1 },
    });
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        {
          id: "mcp:1", pid: 5204, harness: "claude", name: "Claude Code", source: "mcp", status: "working",
          description: "Working", chats: ["claude:s1"], calls: [],
        },
        {
          id: "foreign:2", pid: null, harness: "unknown", name: "Other app", source: "foreign", status: "idle",
          description: "Idle", chats: [], calls: [],
        },
      ],
    });

    view.list.render(state, null);
    const claude = view.list.button("process:mcp:1");
    const other = view.list.button("process:foreign:2");
    assert.ok(claude);
    assert.ok(other);
    assert.equal(claude.type, "button");
    assert.equal(claude.title, "MCP native · PID 5204 · Working");
    assert.deepEqual(spansOf(claude), [
      ["program-dot", ""],
      ["program-name", "Claude Code"],
      ["program-pid", "5204"],
      ["program-note", "Open, no active chat"],
    ]);
    assert.equal(other.title, "Foreign AI · Session · no PID · Idle");
    assert.deepEqual(spansOf(other), [
      ["program-dot", ""],
      ["program-name", "Other app"],
    ]);
  });

  it("shows the count and note and updates them as the state changes", () => {
    const view = createList();
    const state = createState();
    view.list.render(state, null);
    assert.equal(view.countEl.textContent, "0");
    assert.equal(view.countEl.title, "0 other AI programs");
    assert.equal(view.countEl.classList.contains("hidden"), true);
    assert.equal(view.listEl.classList.contains("hidden"), true);
    assert.equal(view.noteEl.textContent, "Looking for AI programs…");
    assert.equal(view.noteEl.classList.contains("hidden"), false);

    applyMessage(state, { type: "processes", state: "ready", processes: [] });
    view.list.render(state, null);
    assert.equal(view.noteEl.textContent, "No other AI programs open.");
    assert.equal(view.noteEl.classList.contains("hidden"), false);

    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        { id: "mcp:1", pid: 5204, harness: "claude", name: "Claude Code", source: "mcp", status: "working", description: "Working" },
      ],
    });
    view.list.render(state, null);
    assert.equal(view.countEl.textContent, "1");
    assert.equal(view.countEl.title, "1 other AI program");
    assert.equal(view.countEl.classList.contains("hidden"), false);
    assert.equal(view.listEl.classList.contains("hidden"), false);
    assert.equal(view.noteEl.textContent, "");
    assert.equal(view.noteEl.classList.contains("hidden"), true);
    assert.equal(view.list.buttons().length, 1);
  });

  it("redraws the rows only when the list changes", () => {
    const view = createList();
    const state = stateWith([alpha, beta]);
    view.list.render(state, null);
    const alphaButton = view.list.button("process:mcp:1");
    const betaButton = view.list.button("process:foreign:2");

    view.list.render(state, null);
    assert.equal(view.list.button("process:mcp:1"), alphaButton, "same state keeps the same button");
    assert.equal(view.list.button("process:foreign:2"), betaButton, "same state keeps the same button");

    view.list.render(state, "process:mcp:1");
    assert.equal(view.list.button("process:mcp:1"), alphaButton, "an active change does not redraw");

    applyMessage(state, {
      type: "processes", state: "ready", processes: state.processes.map((proc) => ({ ...proc, description: "Changed" })),
    });
    view.list.render(state, null);
    const newAlpha = view.list.button("process:mcp:1");
    assert.notEqual(newAlpha, alphaButton, "changed rows are drawn again");
    assert.match(newAlpha.title, /Changed$/);
  });

  it("keeps the keyboard focus on the same program after a redraw and drops it when the program leaves", () => {
    const view = createList();
    const records = [alpha, beta];
    const state = stateWith(records);
    view.list.render(state, null);
    const oldBeta = view.list.button("process:foreign:2");
    oldBeta.focus();
    assert.equal(pageDocument.activeElement, oldBeta);

    applyMessage(state, {
      type: "processes", state: "ready", processes: records.map((proc) => ({ ...proc, description: "Changed" })),
    });
    view.list.render(state, null);
    const newBeta = view.list.button("process:foreign:2");
    assert.notEqual(newBeta, oldBeta);
    assert.equal(pageDocument.activeElement, newBeta);

    applyMessage(state, { type: "processes", state: "ready", processes: records.filter((proc) => proc.id !== "foreign:2") });
    view.list.render(state, null);
    assert.equal(view.list.button("process:foreign:2"), undefined);
    assert.equal(pageDocument.activeElement, pageDocument.body);
  });

  it("marks the active row with is-active and aria-current", () => {
    const view = createList();
    const state = stateWith([alpha, beta]);
    view.list.render(state, "process:mcp:1");
    const alphaButton = view.list.button("process:mcp:1");
    const betaButton = view.list.button("process:foreign:2");
    assert.equal(alphaButton.classList.contains("is-active"), true);
    assert.equal(alphaButton.getAttribute("aria-current"), "true");
    assert.equal(betaButton.classList.contains("is-active"), false);
    assert.equal(betaButton.getAttribute("aria-current"), "false");

    view.list.render(state, "process:foreign:2");
    assert.equal(view.list.button("process:mcp:1"), alphaButton, "marking the active row does not redraw it");
    assert.equal(alphaButton.classList.contains("is-active"), false);
    assert.equal(alphaButton.getAttribute("aria-current"), "false");
    assert.equal(betaButton.classList.contains("is-active"), true);
    assert.equal(betaButton.getAttribute("aria-current"), "true");
  });

  it("closes its own open menu when that program leaves the list", () => {
    const view = createList();
    const records = [alpha, beta];
    const state = stateWith(records);
    view.list.render(state, null);
    dispatch(view.list.button("process:mcp:1"), "contextmenu", { button: 2, clientX: 10, clientY: 10 });
    const menuEl = view.menu.el;
    assert.ok(menuEl);
    assert.equal(view.list.openMenu.id, "process:mcp:1");

    applyMessage(state, {
      type: "processes", state: "ready", processes: records.map((proc) => ({ ...proc, description: "Changed" })),
    });
    view.list.render(state, null);
    assert.equal(view.menu.el, menuEl, "the menu stays while the program is still listed");
    assert.equal(menuEl.parent, pageDocument.body);

    applyMessage(state, { type: "processes", state: "ready", processes: records.filter((proc) => proc.id !== "mcp:1") });
    view.list.render(state, null);
    assert.equal(view.menu.el, null);
    assert.equal(menuEl.parent, null);
  });

  it("leaves a menu opened elsewhere alone when one of its programs leaves", () => {
    const view = createList();
    const records = [alpha, beta];
    const state = stateWith(records);
    view.list.render(state, null);
    dispatch(view.list.button("process:mcp:1"), "contextmenu", { button: 2, clientX: 10, clientY: 10 });

    const otherEl = view.menu.open([[{ id: "arrange", label: "Auto-arrange" }]], {
      x: 50, y: 60, label: "Canvas menu", onChoose() {}, returnFocus: () => null,
    });
    applyMessage(state, { type: "processes", state: "ready", processes: records.filter((proc) => proc.id !== "mcp:1") });
    view.list.render(state, null);
    assert.equal(view.menu.el, otherEl);
    assert.equal(otherEl.parent, pageDocument.body);
  });

  it("focuses the current row button when its menu closes after a redraw", () => {
    const view = createList();
    const records = [alpha, beta];
    const state = stateWith(records);
    view.list.render(state, null);
    const oldAlpha = view.list.button("process:mcp:1");
    oldAlpha.focus();
    dispatch(oldAlpha, "contextmenu", { button: 2, clientX: 10, clientY: 10 });
    const menuEl = view.menu.el;

    applyMessage(state, {
      type: "processes", state: "ready", processes: records.map((proc) => ({ ...proc, description: "Changed" })),
    });
    view.list.render(state, null);
    const newAlpha = view.list.button("process:mcp:1");
    assert.notEqual(newAlpha, oldAlpha);
    assert.equal(menuEl.parent, pageDocument.body);

    dispatch(menuEl.querySelector("button"), "keydown", { key: "Escape" });
    assert.equal(view.menu.el, null);
    assert.equal(pageDocument.activeElement, newAlpha);
  });

  it("opens at the pointer on right-click and beside the row from the keyboard", () => {
    const view = createList();
    const state = stateWith([alpha]);
    view.list.render(state, null);
    const button = view.list.button("process:mcp:1");
    button.rect = { left: 10, top: 20, right: 200, bottom: 50, width: 190, height: 30 };

    const rightClick = dispatch(button, "contextmenu", { button: 2, clientX: 300, clientY: 400 });
    assert.equal(rightClick.defaultPrevented, true);
    assert.equal(view.menu.el.style.left, "300px");
    assert.equal(view.menu.el.style.top, "400px");

    const byKey = dispatch(button, "contextmenu", { button: 0, ctrlKey: false, clientX: 700, clientY: 600 });
    assert.equal(byKey.defaultPrevented, true);
    assert.equal(view.menu.el.style.left, "34px");
    assert.equal(view.menu.el.style.top, "50px");

    const withCtrl = dispatch(button, "contextmenu", { button: 0, ctrlKey: true, clientX: 300, clientY: 400 });
    assert.equal(withCtrl.defaultPrevented, true);
    assert.equal(view.menu.el.style.left, "300px");
    assert.equal(view.menu.el.style.top, "400px");
  });

  it("opens beside the row on Shift+F10 and ignores plain F10", () => {
    const view = createList();
    const state = stateWith([alpha]);
    view.list.render(state, null);
    const button = view.list.button("process:mcp:1");
    button.rect = { left: 10, top: 20, right: 200, bottom: 50, width: 190, height: 30 };

    const plain = dispatch(button, "keydown", { key: "F10", shiftKey: false });
    assert.equal(plain.defaultPrevented, false);
    assert.equal(view.menu.el, null);

    const byKey = dispatch(button, "keydown", { key: "F10", shiftKey: true });
    assert.equal(byKey.defaultPrevented, true);
    assert.equal(view.menu.el.style.left, "34px");
    assert.equal(view.menu.el.style.top, "50px");
  });

  it("sends a row click and Open details to onOpen and other items to onMenuChoice", () => {
    const view = createList();
    const state = stateWith([processRecord("foreign:1", { pid: 5204, name: "Alpha", source: "foreign" })]);
    view.list.render(state, null);
    const button = view.list.button("process:foreign:1");

    dispatch(button, "click");
    assert.deepEqual(view.opened, ["process:foreign:1"]);
    assert.deepEqual(view.choices, []);

    dispatch(button, "contextmenu", { button: 2, clientX: 10, clientY: 10 });
    const openItem = view.menu.el.querySelectorAll("button").find((item) => item.textContent === "Open details");
    assert.ok(openItem);
    dispatch(openItem, "click");
    assert.deepEqual(view.opened, ["process:foreign:1", "process:foreign:1"]);
    assert.deepEqual(view.choices, []);
    assert.equal(view.menu.el, null);

    dispatch(button, "contextmenu", { button: 2, clientX: 10, clientY: 10 });
    const copyItem = view.menu.el.querySelectorAll("button").find((item) => item.textContent === "Copy process ID");
    assert.ok(copyItem);
    dispatch(copyItem, "click");
    assert.deepEqual(view.opened, ["process:foreign:1", "process:foreign:1"]);
    assert.deepEqual(view.choices, [{ id: "copy-text", label: "Copy process ID", value: "5204" }]);
    assert.equal(view.menu.el, null);
    assert.equal(pageDocument.activeElement, button);
  });
});

describe("ContextMenu", () => {
  function openMenu(menu, options = {}) {
    const target = pageDocument.createElement("button");
    pageDocument.body.appendChild(target);
    const chosen = [];
    const el = menu.open([[{ id: "one", label: "One" }, { id: "two", label: "Two" }]], {
      x: 100, y: 120,
      label: "Test menu",
      returnFocus: () => target,
      onChoose: (item) => chosen.push({ item, active: pageDocument.activeElement }),
      byKeyboard: true,
      ...options,
    });
    return { el, target, chosen };
  }

  it("returns the menu element, labels it and focuses the first item", () => {
    const menu = new ContextMenu();
    const { el } = openMenu(menu);
    assert.ok(el instanceof FakeElement);
    assert.equal(el, menu.el);
    assert.equal(el.getAttribute("role"), "menu");
    assert.equal(el.getAttribute("aria-label"), "Test menu");
    assert.equal(el.parent, pageDocument.body);
    const first = el.querySelector("button");
    assert.equal(first.textContent, "One");
    assert.equal(pageDocument.activeElement, first);
  });

  it("closes on Escape and Tab, stops the key and gives the focus back", () => {
    const menu = new ContextMenu();
    for (const key of ["Escape", "Tab"]) {
      const { el, target } = openMenu(menu);
      const reachedDocument = [];
      const listener = () => reachedDocument.push(true);
      pageDocument.addEventListener("keydown", listener);
      const event = dispatch(el.querySelector("button"), "keydown", { key });
      pageDocument.removeEventListener("keydown", listener);
      assert.equal(event.defaultPrevented, true, key);
      assert.equal(menu.el, null, key);
      assert.equal(el.parent, null, key);
      assert.equal(pageDocument.activeElement, target, key);
      assert.equal(reachedDocument.length, 0, `${key} does not reach the page`);
    }
  });

  it("closes when an item is chosen, gives focus back first and passes the item", () => {
    const menu = new ContextMenu();
    const { el, target, chosen } = openMenu(menu);
    const two = el.querySelectorAll("button").find((button) => button.textContent === "Two");
    dispatch(two, "click");
    assert.equal(menu.el, null);
    assert.equal(el.parent, null);
    assert.equal(pageDocument.activeElement, target);
    assert.deepEqual(chosen, [{ item: { id: "two", label: "Two" }, active: target }]);
  });

  it("prevents mousedown default inside the menu", () => {
    const menu = new ContextMenu();
    const { el } = openMenu(menu);
    const first = el.querySelector("button");
    const event = dispatch(first, "mousedown", { button: 0 });
    assert.equal(event.defaultPrevented, true);
    assert.equal(menu.el, el);
    assert.equal(pageDocument.activeElement, first);
  });

  it("closes on a pointerdown outside but not inside", () => {
    const menu = new ContextMenu();
    const outside = pageDocument.createElement("button");
    pageDocument.body.appendChild(outside);
    const { el } = openMenu(menu);
    const first = el.querySelector("button");
    dispatch(first, "pointerdown");
    assert.equal(menu.el, el);
    dispatch(outside, "pointerdown");
    assert.equal(menu.el, null);
    assert.equal(el.parent, null);
    assert.equal(pageDocument.activeElement, pageDocument.body);
  });

  it("closes on window blur and resize", () => {
    const menu = new ContextMenu();
    for (const type of ["blur", "resize"]) {
      const { el } = openMenu(menu);
      dispatch(pageWindow, type);
      assert.equal(menu.el, null, type);
      assert.equal(el.parent, null, type);
    }
  });

  it("releases its document and window listeners when it closes", () => {
    const menu = new ContextMenu();
    const documentPointerdown = pageDocument.listenerCount("pointerdown");
    const windowBlur = pageWindow.listenerCount("blur");
    const { el } = openMenu(menu);
    assert.equal(pageDocument.listenerCount("pointerdown"), documentPointerdown + 1);
    assert.equal(pageWindow.listenerCount("blur"), windowBlur + 1);
    dispatch(el.querySelector("button"), "keydown", { key: "Escape" });
    assert.equal(pageDocument.listenerCount("pointerdown"), documentPointerdown);
    assert.equal(pageWindow.listenerCount("blur"), windowBlur);
  });

  it("closes the first menu when a second one opens", () => {
    const menu = new ContextMenu();
    const first = openMenu(menu, { label: "First" });
    const secondTarget = pageDocument.createElement("button");
    pageDocument.body.appendChild(secondTarget);
    const secondEl = menu.open([[{ id: "three", label: "Three" }]], {
      x: 10, y: 10, label: "Second", onChoose() {}, returnFocus: () => secondTarget, byKeyboard: true,
    });
    assert.equal(menu.el, secondEl);
    assert.equal(first.el.parent, null);
    assert.equal(pageDocument.activeElement, secondEl.querySelector("button"));
    const menus = pageDocument.body.children.filter((child) => child.className === "card-menu");
    assert.equal(menus.length, 1);
  });

  it("clamps the menu inside the window", () => {
    const menu = new ContextMenu();
    const bottomRight = openMenu(menu, { x: 990, y: 5 });
    assert.equal(bottomRight.el.style.left, "792px");
    assert.equal(bottomRight.el.style.top, "8px");
    const topLeft = openMenu(menu, { x: -20, y: 900 });
    assert.equal(topLeft.el.style.left, "8px");
    assert.equal(topLeft.el.style.top, "672px");
  });
});
