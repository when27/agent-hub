// What the sidebar and the bars of the new look show, as plain data. The native window has the same rules in
// rust/crates/harness-hub-ui/src/new_look/badge.rs and bars/.
import { isPanelMember, roleLabel, ROLES } from "../model.js";

export const SIDEBAR_STATES = ["expanded", "icons", "hidden"];

export const ROLE_ICONS = Object.freeze({
  architect: "crown",
  reader: "book",
  planner: "route",
  implementor: "hammer",
  auditor: "magnifier",
  "test-writer": "flask",
  merger: "merge",
  debloater: "broom",
  orchestrator: "compass", // the last three only work in the pipeline
  compiler: "checklist",
  judge: "gavel",
});

const hasFailed = (node) => node.status === "failed" || node.status === "timeout";

/**
 * The helpers that a strip with room for `most` shows, in their own order. The selected one gets a place first, then
 * failed ones, then those at work, then the newest.
 */
export function crewShown(crew, most, selectedId) {
  const importance = (node) => (node.id === selectedId ? 4 : 0) + (hasFailed(node) ? 2 : 0) + (node.running ? 1 : 0);
  const places = crew.map((node, place) => ({ place, importance: importance(node) }));
  places.sort((a, b) => b.importance - a.importance || b.place - a.place);
  return places.slice(0, most).map(({ place }) => place).sort((a, b) => a - b).map((place) => crew[place]);
}

/** Whether this helper has only just started, so that its line and badge may come in. An older one was merely out of sight. */
export const hasJustJoined = (node, nowMs) => node.kind !== "session" && nowMs - node.startedAt < 5000;

/**
 * Whether everybody is done: the chat rests, and each helper since your last prompt finished without a failure. A chat's
 * node starts with that prompt. Without a prompt, its steps are 0: then nobody knows whether the chat still works.
 */
export function isTeamDone(chat, crew) {
  const team = crew.filter((helper) => helper.startedAt >= chat.startedAt);
  return chat.status === "idle" && chat.steps > 0 && team.length > 0 && team.every((helper) => helper.status === "done");
}

/** The choices of the filter bar with their number of cards: all, each role and state that is there, and the chosen one. */
export function filterChoices(nodes, chosen) {
  const count = (isIt) => nodes.filter(isIt).length;
  return [
    { id: "all", label: "All", count: nodes.length },
    ...ROLES.map((role) => ({ id: role, label: roleLabel(role), count: count((node) => node.role === role) })),
    { id: "panel", label: "Panel", count: count(isPanelMember) },
    { id: "failed", label: "Failed", count: count(hasFailed) },
  ].filter((choice) => choice.id === "all" || choice.id === chosen || choice.count > 0);
}

export const countText = (count) => `${count} ${count === 1 ? "card" : "cards"}`;

/** The step marks of a card: at most the six newest, with the last one marked current while the node runs. */
export function stepMarks(steps, isRunning) {
  const count = Number.isFinite(steps) ? Math.min(6, Math.max(0, Math.floor(steps))) : 0;
  return Array.from({ length: count }, (_, index) => Boolean(isRunning) && index === count - 1);
}

/** How much detail a card shows at this zoom: near from 0.7, middle from 0.4 up to 0.7, far below 0.4. */
export function zoomStep(scale) {
  if (!(scale >= 0.4)) return "far";
  return scale >= 0.7 ? "near" : "middle";
}

/** The icon of each entry of the right-click menu, and the key that does the same. */
export const MENU_SIGNS = Object.freeze({
  open: ["eye", "Enter"],
  collapse: ["minus", ""],
  pin: ["pin", ""],
  reset: ["reset", ""],
  highlight: ["highlight", ""],
  copy: ["copy", ""],
  "copy-text": ["copy", ""],
  update: ["update", ""],
  close: ["close", ""],
  reopen: ["refresh", ""],
  arrange: ["arrange", "A"],
  fit: ["fit", "F"],
  clear: ["clear", ""],
  "clear-role": ["clear", ""],
  "clear-chats": ["clear", ""],
  "close-all": ["close", ""],
});

export function menuSigns({ id, label }) {
  const [icon, key] = MENU_SIGNS[id];
  return { icon: id === "collapse" && label.startsWith("Show") ? "plus" : icon, key };
}

/** The sidebar when the window gets narrow or wide: the full one folds, and a folded one opens again. */
export function sidebarFor(current, isNarrow) {
  if (isNarrow) return current === "expanded" ? "icons" : current;
  return current === "icons" ? "expanded" : current;
}
