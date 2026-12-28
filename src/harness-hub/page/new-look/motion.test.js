import test from "node:test";
import assert from "node:assert/strict";
import { FakeElement, useFakePage } from "../../../../dev/new-look/fake-page.js";
import { DONE_MS, JOIN_LINE_MS, JOIN_MS } from "./motion.js";
import { TeamCanvas } from "./team-canvas.js";

useFakePage();

const CHAT = "session:a";
const card = (id, status, rest) => ({
  id, status, statusText: status, running: status === "working", parentId: null, title: id, subtitle: "", ownFolder: "",
  folderFull: "", model: "", effort: "", access: "", doing: "", reviewLabel: "", steps: 0, stepsLabel: "", endedAt: null,
  runsIn: null, ...rest,
});
const chat = (status, startedAt, rest) =>
  card(CHAT, status, { kind: "session", role: "architect", steps: 1, startedAt, ...rest });
const helper = (id, status, startedAt) => card(id, status, { kind: "call", role: "reader", parentId: CHAT, startedAt });

/** A canvas with these cards, drawn the way `CanvasController.update` does it, but not arranged. */
function canvasOf(...nodes) {
  const canvas = Object.assign(Object.create(TeamCanvas.prototype), {
    childCounts: new Map(), crewByNode: new Map(), nodeEls: new Map(), edgeEls: new Map(), nodeMap: new Map(), selectedId: null,
    viewport: { dataset: { zoom: "near" } },
  });
  draw(canvas, ...nodes);
  return canvas;
}

function draw(canvas, ...nodes) {
  canvas.nodeMap = new Map(nodes.map((node) => [node.id, node]));
  canvas.crewByNode.set(CHAT, nodes.filter((node) => node.id !== CHAT));
  for (const node of nodes) {
    if (!canvas.nodeEls.has(node.id)) {
      canvas.nodeEls.set(node.id, canvas.createNodeEntry(node.id));
      if (node.parentId) canvas.edgeEls.set(`${node.parentId}->${node.id}`, { path: new FakeElement("path") });
    }
    canvas.updateNodeEntry(canvas.nodeEls.get(node.id), node);
  }
}

const badgesOf = ({ badge, middleBadge, farBadge }) => [badge, middleBadge, farBadge];
const sparksOf = ({ spark, middleSpark, farSpark }) => [spark, middleSpark, farSpark];
const isShown = (element) => !element.classList.contains("hidden");

test("a helper that joins gets its line, then its badge", (t) => {
  const now = 100_000;
  t.mock.method(Date, "now", () => now);
  const canvas = canvasOf(chat("working", 0), helper("call:old", "working", now - 60_000), helper("call:new", "working", now));
  canvas.showJoined(new Set([CHAT]));

  const [line] = canvas.edgeEls.get(`${CHAT}->call:new`).path.moves;
  assert.deepEqual(line.frames.map((frame) => frame.strokeDasharray), ["0 120", "120 0"]);
  assert.deepEqual([line.options.delay, line.options.duration], [0, JOIN_LINE_MS]);
  for (const badge of badgesOf(canvas.nodeEls.get("call:new"))) {
    const [{ frames, options }] = badge.moves;
    assert.deepEqual(frames, [{ transform: "scale(0)" }, { transform: "none" }]);
    assert.deepEqual([options.delay, options.delay + options.duration], [JOIN_LINE_MS, JOIN_MS]);
  }
  assert.equal(canvas.edgeEls.get(`${CHAT}->call:old`).path.moves.length, 0);
  assert.deepEqual(badgesOf(canvas.nodeEls.get("call:old")).flatMap((badge) => badge.moves), []);
});

test("a helper that was there before does not move, and nothing does with less motion", (t) => {
  const now = 100_000;
  t.mock.method(Date, "now", () => now);
  const canvas = canvasOf(chat("working", 0), helper("call:new", "working", now));
  const { path } = canvas.edgeEls.get(`${CHAT}->call:new`);
  canvas.showJoined(new Set([CHAT, "call:new"]));
  assert.equal(path.moves.length, 0);
  window.matchMedia = (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" });
  canvas.showJoined(new Set([CHAT]));
  assert.equal(path.moves.length, 0);
});

test("when everybody is done, the checks come one after another, then the spark, once", () => {
  const canvas = canvasOf(chat("working", 100), helper("call:x", "working", 200), helper("call:y", "done", 210));
  const entry = canvas.nodeEls.get(CHAT);
  const sparks = sparksOf(entry);
  const finished = [chat("idle", 100), helper("call:x", "done", 200), helper("call:y", "done", 210)];
  assert.ok(!sparks.some(isShown));
  draw(canvas, ...finished);
  draw(canvas, ...finished);

  assert.ok(sparks.every(isShown));
  const checks = entry.crew.querySelectorAll("button").map((button) => button.lastElementChild);
  assert.deepEqual(checks.map((check) => check.moves.map(({ options }) => options.delay)), [[0], [70]]);
  for (const { moves } of sparks) {
    assert.equal(moves.length, 1);
    assert.deepEqual([moves[0].options.delay, moves[0].options.delay + moves[0].options.duration], [150, DONE_MS]);
  }
  assert.ok(!sparksOf(canvas.nodeEls.get("call:x")).some(isShown), "only a chat gets a spark");

  draw(canvas, chat("working", 5000), ...finished.slice(1));
  assert.ok(!sparks.some(isShown), "the next prompt takes it away");
});

test("a team that is done already has its spark on the first drawing, without a movement", () => {
  const canvas = canvasOf(chat("idle", 100), helper("call:x", "done", 200));
  const sparks = sparksOf(canvas.nodeEls.get(CHAT));
  assert.ok(sparks.every(isShown));
  assert.deepEqual(sparks.flatMap((spark) => spark.moves), []);
});

test("a failed helper from an earlier prompt stays in the crew strip and gets no movement, while the done ones do", () => {
  const canvas = canvasOf(
    chat("working", 100),
    helper("call:old", "failed", 50),
    helper("call:x", "working", 200),
    helper("call:y", "done", 210),
  );
  const entry = canvas.nodeEls.get(CHAT);
  const sparks = sparksOf(entry);
  assert.ok(!sparks.some(isShown));

  const finished = [
    chat("idle", 100),
    helper("call:old", "failed", 50),
    helper("call:x", "done", 200),
    helper("call:y", "done", 210),
  ];
  draw(canvas, ...finished);

  const buttons = entry.crew.querySelectorAll("button");
  assert.deepEqual(buttons.map((button) => button.dataset.nodeId), ["call:old", "call:x", "call:y"]);
  const [old, ...done] = buttons;
  assert.deepEqual(old.children.flatMap((child) => child.moves), []);
  assert.deepEqual(done.map((button) => button.lastElementChild.moves.map(({ options }) => options.delay)), [[0], [70]]);
  assert.ok(sparks.every(isShown), "the earlier failure does not keep the team from being done");
});

test("a closed chat has no spark, and neither has one without a known prompt", () => {
  for (const node of [chat("closed", 100), chat("idle", 100, { steps: 0 })]) {
    const canvas = canvasOf(node, helper("call:x", "done", 200));
    assert.ok(!sparksOf(canvas.nodeEls.get(CHAT)).some(isShown), node.status);
  }
});
