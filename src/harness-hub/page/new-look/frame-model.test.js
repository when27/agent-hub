import test from "node:test";
import assert from "node:assert/strict";
import { ROLES } from "../model.js";
import { countText, crewShown, filterChoices, ROLE_ICONS, sidebarFor, SIDEBAR_STATES } from "./frame-model.js";

const helper = (id, status, rest) => ({ id, role: "reader", status, running: status === "working", ...rest });
const ids = (nodes) => nodes.map((node) => node.id).join(" ");

test("every role has an icon", () => {
  assert.deepEqual(Object.keys(ROLE_ICONS).sort(), ["architect", ...ROLES].sort());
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

test("a narrow window folds the full sidebar, a wide one unfolds it, and a hidden one stays hidden", () => {
  assert.deepEqual(SIDEBAR_STATES.map((state) => sidebarFor(state, true)), ["icons", "icons", "hidden"]);
  assert.deepEqual(SIDEBAR_STATES.map((state) => sidebarFor(state, false)), ["expanded", "expanded", "hidden"]);
});
