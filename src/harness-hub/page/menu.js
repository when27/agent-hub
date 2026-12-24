// The right-click menu: what it offers for a card, a program in the sidebar and the empty canvas, and the menu itself.
import { CARD_COLORS } from "./cards.js";
import { HARNESS_LABELS, ROLES, harnessLabel, roleLabel } from "./model.js";

const EDGE_GAP_PX = 8;

/** The items to update an app, when the hub can. */
const updateItems = (harness) => (Object.hasOwn(HARNESS_LABELS, harness ?? "")
  ? [{ id: "update", label: `Update ${harnessLabel(harness)}`, value: harness }]
  : []);

const pidItems = (pid) => (pid ? [{ id: "copy-text", label: "Copy process ID", value: String(pid) }] : []);

const CLOSE_HINTS = {
  session: "The chat goes on. Its card returns with the next prompt.",
  call: "Hides this helper and the ones below it. They keep running.",
};

/** The menu for a card, in groups. An item is { id, label } and may have a `hint`, `value` or `colors` with the `color` in use. */
export function nodeMenu(node, { color = null, isPinned = false, isMoved = false, isCollapsed = false, hasChildren = false } = {}) {
  return [
    [
      { id: "open", label: "Open details" },
      (hasChildren || isCollapsed) && { id: "collapse", label: isCollapsed ? "Show helpers" : "Hide helpers" },
    ],
    [
      { id: "pin", label: isPinned ? "Unpin" : "Pin here" },
      isMoved && !isPinned && { id: "reset", label: "Reset position" },
      { id: "highlight", label: "Highlight", colors: CARD_COLORS, color },
    ],
    [
      { id: "copy", label: "Copy summary" },
      node.folderFull && { id: "copy-text", label: "Copy folder path", value: node.folderFull },
      ...pidItems(node.runsIn?.pid),
    ],
    updateItems(node.kind === "session" ? node.session.harness : node.call.info.agent),
    [{ id: "close", label: "Close card", hint: CLOSE_HINTS[node.kind] }],
  ].map((group) => group.filter(Boolean)).filter((group) => group.length > 0);
}

/** The menu for a row of `otherPrograms`. */
export function programMenu({ pid, harness }) {
  return [[{ id: "open", label: "Open details" }], pidItems(pid), updateItems(harness)].filter((group) => group.length > 0);
}

/** The menu for the empty canvas, from `canvasMenuOptions`. */
export function canvasMenu({ closedCount = 0, finishedRoles = [], hasClosedChats = false, canCloseAll = false } = {}) {
  return [
    [closedCount > 0 && { id: "reopen", label: closedCount === 1 ? "Show the closed card" : `Show ${closedCount} closed cards` }],
    [{ id: "arrange", label: "Auto-arrange" }, { id: "fit", label: "Fit to view" }],
    [
      { id: "clear", label: "Clear finished helpers" },
      ...ROLES.filter((role) => finishedRoles.includes(role))
        .map((role) => ({ id: "clear-role", label: `Clear finished ${roleLabel(role).toLowerCase()}s`, value: role })),
      hasClosedChats && { id: "clear-chats", label: "Clear closed chats", hint: "They return with their next prompt." },
    ],
    [canCloseAll && { id: "close-all", label: "Close all cards", hint: "Pinned cards stay. Chats and helpers keep running." }],
  ].map((group) => group.filter(Boolean)).filter((group) => group.length > 0);
}

function menuButton(role, className, choose) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.tabIndex = -1;
  button.setAttribute("role", role);
  button.addEventListener("click", choose);
  return button;
}

/** One menu at a time, in the page's own window. Keys that it handles never reach the page's shortcuts. */
export class ContextMenu {
  constructor() {
    this.el = null;
    this.listeners = null;
  }

  /**
   * Returns the menu's element. `onChoose(item)` gets the chosen item; for a color, `value` is the color or null to
   * remove it. `returnFocus()` names the element that gets the keyboard back.
   */
  open(groups, { x, y, label, onChoose, returnFocus, byKeyboard = false }) {
    this.close();
    const el = document.createElement("div");
    el.className = "card-menu";
    el.setAttribute("role", "menu");
    el.setAttribute("aria-label", label);
    const choose = (item) => () => {
      this.close();
      returnFocus()?.focus({ preventScroll: true });
      onChoose(item);
    };
    for (const group of groups) {
      const groupEl = document.createElement("div");
      groupEl.className = "card-menu-group";
      groupEl.setAttribute("role", "group");
      for (const item of group) groupEl.appendChild(item.colors ? this.colorRow(item, choose) : this.itemButton(item, choose));
      el.appendChild(groupEl);
    }
    document.body.appendChild(el);
    el.style.left = `${Math.max(EDGE_GAP_PX, Math.min(x, window.innerWidth - el.offsetWidth - EDGE_GAP_PX))}px`;
    el.style.top = `${Math.max(EDGE_GAP_PX, Math.min(y, window.innerHeight - el.offsetHeight - EDGE_GAP_PX))}px`;
    this.el = el;

    this.listeners = new AbortController();
    const { signal } = this.listeners;
    const closeOutside = (event) => { if (!el.contains(event.target)) this.close(); };
    document.addEventListener("pointerdown", closeOutside, { capture: true, signal });
    document.addEventListener("wheel", closeOutside, { capture: true, passive: true, signal });
    window.addEventListener("blur", () => this.close(), { signal });
    window.addEventListener("resize", () => this.close(), { signal });
    el.addEventListener("contextmenu", (event) => event.preventDefault());
    el.addEventListener("mousedown", (event) => event.preventDefault()); // a click beside a button keeps the focus here
    el.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        this.close();
        returnFocus()?.focus({ preventScroll: true });
      } else {
        this.moveFocus(event);
      }
    });
    if (byKeyboard) {
      el.querySelector("button")?.focus({ preventScroll: true });
    } else {
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
    }
    return el;
  }

  itemButton(item, choose) {
    const button = menuButton("menuitem", "card-menu-item", choose(item));
    button.textContent = item.label;
    if (item.hint) {
      const hint = document.createElement("span");
      hint.className = "card-menu-hint";
      hint.textContent = item.hint;
      button.appendChild(hint);
    }
    return button;
  }

  colorRow(item, choose) {
    const row = document.createElement("div");
    row.className = "card-menu-colors";
    const label = document.createElement("span");
    label.textContent = item.label;
    row.appendChild(label);
    for (const color of item.colors) {
      const isOn = color === item.color;
      const button = menuButton("menuitemradio", "card-menu-color", choose({ id: item.id, value: isOn ? null : color }));
      button.dataset.mark = color;
      button.setAttribute("aria-checked", String(isOn));
      button.title = isOn ? "Remove highlight" : `Highlight ${color}`;
      button.setAttribute("aria-label", button.title);
      row.appendChild(button);
    }
    return row;
  }

  moveFocus(event) {
    const buttons = [...this.el.querySelectorAll("button")];
    const at = buttons.indexOf(document.activeElement);
    const count = buttons.length;
    const next = {
      ArrowDown: at < 0 ? 0 : at + 1,
      ArrowRight: at < 0 ? 0 : at + 1,
      ArrowUp: at < 0 ? count - 1 : at - 1,
      ArrowLeft: at < 0 ? count - 1 : at - 1,
      Home: 0,
      End: count - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons.at(next % count).focus();
  }

  close() {
    this.listeners?.abort();
    this.listeners = null;
    this.el?.remove();
    this.el = null;
  }
}
