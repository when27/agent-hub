// The chats in the sidebar of the new look, each with its crew.
import { listChats, getVisibleTrees, sessionNodeId } from "../model.js";
import { crewShown, ROLE_ICONS } from "./frame-model.js";

const CREW_MOST = 5;

export const byId = (id) => document.getElementById(id);

export function make(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function makeIcon(name) {
  const icon = make("i", `icon icon-${name}`);
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

export function makeBadge(role, size = "is-small") {
  const badge = make("span", `badge ${size}`.trim());
  badge.dataset.role = role;
  badge.append(makeIcon(ROLE_ICONS[role] ?? "unknown"));
  return badge;
}

/** A small badge with the state in its corner. */
export function fillCrewBadge(el, role, status, isPicked, size) {
  el.classList.add("crew");
  el.classList.toggle("is-picked", isPicked);
  el.dataset.status = status;
  el.append(makeBadge(role, size), makeIcon(status));
  return el;
}

/** A click on a chat or on the badge of a helper calls `onSelect(nodeId)`. */
export class ChatList {
  constructor({ listEl, countEl, onSelect }) {
    this.listEl = listEl;
    this.countEl = countEl;
    this.onSelect = onSelect;
    this.drawn = "";
    listEl.addEventListener("click", (event) => {
      const id = event.target.closest("button")?.dataset.nodeId;
      if (id) this.onSelect(id);
    });
  }

  render(state, selectedId) {
    const trees = new Map(getVisibleTrees(state, "all").map((tree) => [tree.key, tree]));
    const chats = listChats(state).map((chat) => {
      const id = sessionNodeId(chat.key);
      const nodes = trees.get(chat.key)?.nodes ?? [];
      const crew = nodes.filter((node) => node.id !== id);
      return {
        id,
        title: nodes.find((node) => node.id === id)?.title || chat.harnessName,
        line: [chat.harnessName, chat.folder, chat.status === "working" ? "" : chat.statusText.toLowerCase()].filter(Boolean).join(" · "),
        folder: chat.folderFull,
        status: chat.status,
        isRunning: chat.running > 0,
        crew: crewShown(crew, CREW_MOST, selectedId)
          .map(({ id: nodeId, role, title, status, statusText }) => ({ id: nodeId, role, status, name: `${title}, ${statusText}` })),
        hidden: Math.max(0, crew.length - CREW_MOST),
      };
    });
    // Live output redraws several times a second: rebuilding the buttons then would swallow clicks.
    const drawing = JSON.stringify([selectedId, chats]);
    if (drawing === this.drawn) return;
    this.drawn = drawing;
    this.countEl.textContent = String(chats.length);
    const focusedId = this.listEl.contains(document.activeElement) ? document.activeElement.dataset.nodeId : null;
    this.listEl.replaceChildren(...chats.map((chat) => this.row(chat, selectedId)));
    if (focusedId) {
      [...this.listEl.querySelectorAll("button")].find((button) => button.dataset.nodeId === focusedId)?.focus({ preventScroll: true });
    }
  }

  row(chat, selectedId) {
    const row = make("li", "chat");
    row.classList.toggle("is-running", chat.isRunning);
    row.classList.toggle("is-selected", chat.id === selectedId);
    const open = row.appendChild(make("button", "chat-open"));
    open.type = "button";
    open.dataset.nodeId = chat.id;
    open.title = [chat.title, chat.line, chat.folder].filter(Boolean).join("\n");
    open.setAttribute("aria-label", `${chat.title}, ${chat.line}`);
    open.setAttribute("aria-pressed", String(chat.id === selectedId));
    open.append(
      fillCrewBadge(make("span"), "architect", chat.status, chat.id === selectedId), // for the folded sidebar
      make("span", "chat-title", chat.title),
      make("span", "chat-line", chat.line),
    );
    if (chat.crew.length === 0) return row;
    const strip = row.appendChild(make("div", "crew-strip"));
    for (const helper of chat.crew) {
      const button = strip.appendChild(make("button"));
      button.type = "button";
      button.dataset.nodeId = helper.id;
      button.title = helper.name;
      button.setAttribute("aria-label", helper.name);
      button.setAttribute("aria-pressed", String(helper.id === selectedId));
      fillCrewBadge(button, helper.role, helper.status, helper.id === selectedId);
    }
    if (chat.hidden > 0) {
      const more = strip.appendChild(make("span", "crew-more", `+${chat.hidden}`));
      more.title = `${chat.hidden} more ${chat.hidden === 1 ? "helper" : "helpers"}`;
    }
    return row;
  }
}
