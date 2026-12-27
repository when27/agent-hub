import test from "node:test";
import assert from "node:assert/strict";
import { ROLES } from "../model.js";
import { canvasMenu, nodeMenu, programMenu } from "../menu.js";
import {
  countText,
  crewShown,
  filterChoices,
  MENU_SIGNS,
  menuSigns,
  ROLE_ICONS,
  sidebarFor,
  SIDEBAR_STATES,
  stepMarks,
  zoomStep,
} from "./frame-model.js";

const helper = (id, status, rest) => ({ id, role: "reader", status, running: status === "working", ...rest });
const ids = (nodes) => nodes.map((node) => node.id).join(" ");

test("every role has an icon", () => {
  assert.deepEqual(Object.keys(ROLE_ICONS).sort(), ["architect", ...ROLES, "orchestrator", "compiler", "judge"].sort());
});

test("a crew strip gives places to the selected helper, then failed ones, those at work and the newest", () => {
  const crew = [
    helper("old", "done"), helper("late", "timeout"), helper("busy", "working"), helper("bad", "failed"),
    helper("new", "done"), helper("newest", "stopped"),
  ];
  const shown = (most, selected) => ids(crewShown(crew, most, selected));
  assert.equal(shown(0, "old"), "");
  assert.equal(shown(1, "old"), "old");
  assert.equal(shown(1), "bad");
  assert.equal(shown(2), "late bad");
  assert.equal(shown(3), "late busy bad");
  assert.equal(shown(4), "late busy bad newest");
  assert.equal(shown(4, "old"), "old late busy bad");
  assert.equal(shown(6), ids(crew));
  assert.equal(shown(50), ids(crew));
  assert.equal(shown(2, "of another chat"), "late bad");
  assert.deepEqual(crewShown([], 5), []);
});

test("the filter bar offers only what is on the canvas, and what is chosen", () => {
  const texts = (nodes, chosen) => filterChoices(nodes, chosen).map((choice) => `${choice.id} ${choice.count}`);
  assert.deepEqual(texts([], "all"), ["all 0"]);
  assert.deepEqual(texts([], "failed"), ["all 0", "failed 0"]);
  const nodes = [
    helper("chat", "working", { role: "architect" }), helper("a", "timeout", { role: "debloater" }),
    helper("b", "failed"), helper("c", "done"), helper("d", "done", { subtitle: "panel" }),
  ];
  assert.deepEqual(texts(nodes, "planner"), ["all 5", "reader 3", "planner 0", "debloater 1", "panel 1", "failed 2"]);
  assert.deepEqual(filterChoices(nodes, "all").map((choice) => choice.label), ["All", "Reader", "Debloater", "Panel", "Failed"]);
});

test("one card is not cards", () => {
  assert.deepEqual([0, 1, 2].map(countText), ["0 cards", "1 card", "2 cards"]);
});

test("step marks keep the six newest and mark only the last one as current while running", () => {
  assert.deepEqual(stepMarks(0, true), []);
  assert.deepEqual(stepMarks(1, true), [true]);
  assert.deepEqual(stepMarks(1, false), [false]);
  assert.deepEqual(stepMarks(6, true), [false, false, false, false, false, true]);
  assert.deepEqual(stepMarks(6, false), [false, false, false, false, false, false]);
  assert.deepEqual(stepMarks(40, true), [false, false, false, false, false, true]);
  assert.deepEqual(stepMarks(40, false), [false, false, false, false, false, false]);
  assert.deepEqual(stepMarks(-2, true), []);
  assert.deepEqual(stepMarks(Number.NaN, true), []);
  assert.deepEqual(stepMarks(undefined, true), []);
  assert.deepEqual(stepMarks(Number.POSITIVE_INFINITY, true), []);
  assert.deepEqual(stepMarks(5.9, true), [false, false, false, false, true]);
  assert.deepEqual(stepMarks(1, undefined), [false]);
});

test("zoom detail changes at 0.7 and 0.4", () => {
  assert.equal(zoomStep(1), "near");
  assert.equal(zoomStep(0.7), "near");
  assert.equal(zoomStep(0.6999), "middle");
  assert.equal(zoomStep(0.4), "middle");
  assert.equal(zoomStep(0.3999), "far");
  assert.equal(zoomStep(0), "far");
  assert.equal(zoomStep(Number.NaN), "far");
  assert.equal(zoomStep(-0.4), "far");
  assert.equal(zoomStep(undefined), "far");
  assert.equal(zoomStep(null), "far");
  assert.equal(zoomStep(Number.POSITIVE_INFINITY), "near");
});

test("a narrow window folds the full sidebar, a wide one unfolds it, and a hidden one stays hidden", () => {
  assert.deepEqual(SIDEBAR_STATES.map((state) => sidebarFor(state, true)), ["icons", "icons", "hidden"]);
  assert.deepEqual(SIDEBAR_STATES.map((state) => sidebarFor(state, false)), ["expanded", "expanded", "hidden"]);
});

test("every menu entry the page produces has an icon, and only Show gets a plus", () => {
  const session = { id: "session:a", kind: "session", folderFull: "/repo", session: { harness: "claude" } };
  const call = { id: "call:x", kind: "call", folderFull: "/repo", call: { info: { agent: "codex" } } };
  const entries = [
    ...nodeMenu({ ...session, runsIn: { pid: 42 } }, { hasChildren: true, isMoved: true, color: "yellow" }),
    ...nodeMenu(session, { isCollapsed: true, hasChildren: true, isPinned: true }),
    ...nodeMenu(call),
    ...programMenu({ pid: 42, harness: "codex" }),
    ...canvasMenu({
      closedCount: 2,
      finishedRoles: [...ROLES],
      hasClosedChats: true,
      canCloseAll: true,
    }),
  ].flat();
  assert.deepEqual([...new Set(entries.map((entry) => entry.id))].sort(), Object.keys(MENU_SIGNS).sort());
  for (const entry of entries) {
    const sign = menuSigns(entry);
    assert.equal(typeof sign.icon, "string", `${entry.id} needs an icon`);
    assert.ok(sign.icon.length > 0, `${entry.id} has an empty icon`);
    assert.equal(typeof sign.key, "string", `${entry.id} needs a key string`);
  }
  assert.deepEqual(menuSigns({ id: "collapse", label: "Show helpers" }), { icon: "plus", key: "" });
  assert.deepEqual(menuSigns({ id: "collapse", label: "Hide helpers" }), { icon: "minus", key: "" });
  assert.deepEqual(menuSigns({ id: "reopen", label: "Show closed card" }), { icon: "refresh", key: "" });
});
