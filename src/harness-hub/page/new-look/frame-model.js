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

/** The sidebar when the window gets narrow or wide: the full one folds, and a folded one opens again. */
export function sidebarFor(current, isNarrow) {
  if (isNarrow) return current === "expanded" ? "icons" : current;
  return current === "icons" ? "expanded" : current;
}
