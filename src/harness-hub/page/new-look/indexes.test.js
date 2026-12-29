import test from "node:test";
import assert from "node:assert/strict";
import {
  FakeElement,
  allWithClass,
  dispatch,
  until,
  useFakePage,
  walk,
  withClass,
} from "../../../../dev/new-look/fake-page.js";
import { IndexesPage } from "./indexes.js";

const elements = useFakePage();
const NOW = 1_700_000_000_000;
const idA = "a".repeat(32);
const idB = "b".repeat(32);

const indexRow = (parts = {}) => ({
  id: idA,
  name: "small",
  root: "C:\\Code\\small",
  state: "ready",
  files: 2,
  symbols: 3,
  vectors: 10,
  pieces: 3,
  sizeBytes: 1_000_000,
  refreshedAt: NOW - 60_000,
  ...parts,
});

const indexB = (parts = {}) => indexRow({ id: idB, name: "big", root: "C:\\Code\\big", vectors: 4000, sizeBytes: 3_000_000, ...parts });

const makeList = (indexes = [indexRow(), indexB()]) => ({ indexes, readAt: NOW });

const makeMap = (id = idA, parts = {}) => ({
  id,
  total: 3,
  groups: [
    { name: "src/cart", count: 2, group: 0 },
    { name: "src/pay", count: 1, group: 1 },
  ],
  files: [
    { path: "src/cart/a.js", group: 0 },
    { path: "src/cart/b.js", group: 0 },
    { path: "src/pay/c.js", group: 1 },
  ],
  file: [0, 1, 2],
  first: [1, 10, 20],
  last: [5, 15, 30],
  name: ["addToCart", "removeFromCart", "payOrder"],
  places: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  near: [1, 2, 0, 2, 0, 1],
  nearCount: 2,
  ...parts,
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function setupPage({ list = makeList(), load, loadMap } = {}) {
  const root = new FakeElement("main");
  root.id = "indexes-page";
  elements.set("indexes-page", root);
  let listLoads = 0;
  const mapLoads = [];
  let renders = 0;
  let page;
  const onChange = () => {
    renders += 1;
    page.render(NOW);
  };
  page = new IndexesPage({
    load: async () => {
      listLoads += 1;
      return load ? load() : list;
    },
    loadMap: async (id) => {
      mapLoads.push(id);
      return loadMap ? loadMap(id) : makeMap(id);
    },
    onChange,
  });
  return { page, root, listLoads: () => listLoads, mapLoads, renders: () => renders };
}

async function loadedPage(options = {}) {
  const setup = setupPage(options);
  await setup.page.refresh();
  return setup;
}

const overviewRow = (root, id) => allWithClass(root, "board-row").find((el) => el.dataset.key === id);
const canvasOf = (root) => withClass(root, "index-map-canvas");
const shown = (page) => page.map.data !== null && !page.map.isLoading;

function clickMap(canvas, x = 10, y = 10) {
  dispatch(canvas, "pointerdown", { clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true });
  dispatch(canvas, "pointerup", { clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true });
}

async function openIndex(root, page, id = idA) {
  dispatch(overviewRow(root, id), "click");
  if (page.map.data === null && !page.map.error) {
    // The map may still be asked for; wait for it unless the test checks the waiting state itself.
    await until(() => page.map.data !== null || page.map.error !== "", "the map");
  }
}

/** With the map of the only index on the screen. */
async function openedPage(options = {}) {
  const setup = await loadedPage({ list: makeList([indexRow()]), ...options });
  setup.page.render(NOW);
  await openIndex(setup.root, setup.page, idA);
  return { ...setup, canvas: canvasOf(setup.root) };
}

test("the overview lists indexes by vectors and a click opens one", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  assert.equal(withClass(root, "index-overview").querySelector("h2").textContent, "All indexes");
  const lead = withClass(root, "index-overview").querySelector(".section-lead").textContent;
  assert.match(lead, /^2 indexes on this computer, 4 MB in all\. The bars compare how many vectors each one has\.$/);
  const rows = allWithClass(root, "board-row");
  assert.deepEqual(rows.map((row) => row.dataset.key), [idB, idA]);
  assert.deepEqual(rows.map((row) => withClass(row, "board-count").textContent), ["4,000", "10"]);
  assert.deepEqual(rows.map((row) => withClass(row, "board-rank").textContent), ["1", "2"]);
  assert.equal(withClass(rows[0], "board-bar").style.width, "100%");
  assert.equal(withClass(rows[1], "board-bar").style.width, "1%");
  dispatch(rows[0], "click");
  assert.equal(page.openId, idB);
  assert.equal(withClass(root, "index-view").querySelector("h2").textContent, "big");
  await until(() => shown(page), "the map");
});

test("opening an index asks for the map once and shows the waiting text until it arrives", async () => {
  const answer = deferred();
  const { page, root, mapLoads } = await loadedPage({ list: makeList([indexRow()]), loadMap: () => answer.promise });
  page.render(NOW);
  dispatch(overviewRow(root, idA), "click");
  assert.deepEqual(mapLoads, [idA]);
  const waiting = withClass(root, "index-map-waiting");
  assert.equal(waiting.classList.contains("hidden"), false);
  assert.equal(waiting.textContent, "Placing 3 pieces… A large index takes a few seconds.");
  page.render(NOW);
  assert.equal(mapLoads.length, 1);
  assert.equal(withClass(root, "index-map-waiting").classList.contains("hidden"), false);
  const map = makeMap();
  answer.resolve(map);
  await until(() => shown(page), "the map after waiting");
  assert.equal(withClass(root, "index-map-waiting").classList.contains("hidden"), true);
  assert.equal(page.map.data, map);
  assert.equal(page.mapView.map, map);
  assert.equal(canvasOf(root).getAttribute("aria-label"), "Map of small");
  assert.equal(canvasOf(root).getAttribute("aria-describedby"), "index-map-lead index-map-hint");
  assert.equal(withClass(root, "index-info-idle").classList.contains("hidden"), false);
  assert.match(withClass(root, "index-map-lead").textContent, /^3 pieces of files\./);
});

test("a late answer for an index that is no longer open is ignored", async () => {
  const answers = new Map([[idA, deferred()], [idB, deferred()]]);
  const list = makeList([indexRow({ pieces: 3 }), indexB({ pieces: 4 })]);
  const { page, root, mapLoads } = await loadedPage({
    list,
    loadMap: (id) => answers.get(id).promise,
  });
  page.render(NOW);
  dispatch(overviewRow(root, idA), "click");
  dispatch(allWithClass(root, "library-row").find((el) => el.dataset.key === idB), "click");
  assert.deepEqual(mapLoads, [idA, idB]);
  const mapA = makeMap(idA);
  answers.get(idA).resolve(mapA);
  await settle();
  assert.equal(page.map.data, null);
  assert.equal(page.mapView.map, null);
  assert.equal(withClass(root, "index-map-waiting").classList.contains("hidden"), false);
  assert.equal(withClass(root, "index-map-waiting").textContent, "Placing 4 pieces… A large index takes a few seconds.");
  const mapB = makeMap(idB);
  answers.get(idB).resolve(mapB);
  await until(() => shown(page), "the map of the second index");
  assert.equal(page.map.data, mapB);
  assert.equal(page.mapView.map, mapB);
  assert.equal(withClass(root, "index-view").querySelector("h2").textContent, "big");
});

test("a map error shows with Try again, and Try again asks for it again", async () => {
  let fail = true;
  const { page, root, mapLoads } = await loadedPage({
    list: makeList([indexRow()]),
    loadMap: async (id) => {
      if (fail) throw new Error("The hub did not answer.");
      return makeMap(id);
    },
  });
  page.render(NOW);
  dispatch(overviewRow(root, idA), "click");
  await until(() => page.map.error === "The hub did not answer.", "the map error");
  const box = withClass(root, "index-map-box");
  const note = withClass(box, "section-note");
  assert.equal(note.textContent, "Could not read the map: The hub did not answer.");
  assert.equal(note.classList.contains("is-error"), true);
  assert.equal(withClass(root, "index-map-waiting").classList.contains("hidden"), true);
  const retry = () => walk(box).find((el) => el.tag === "button" && el.textContent === "Try again");
  assert.ok(retry());
  assert.equal(retry().classList.contains("hidden"), false);
  assert.equal(mapLoads.length, 1);
  fail = false;
  dispatch(retry(), "click");
  await until(() => shown(page), "the map after Try again");
  assert.equal(mapLoads.length, 2);
  assert.equal(page.map.error, "");
  assert.equal(retry().classList.contains("hidden"), true);
  assert.equal(withClass(box, "list-note").classList.contains("is-empty"), true);
});

test("an index without vectors shows why there is no map and asks for none", async () => {
  const empty = indexRow({ name: "handbook", vectors: 0, pieces: 0 });
  const { page, root, mapLoads } = await loadedPage({ list: makeList([empty]) });
  page.render(NOW);
  dispatch(overviewRow(root, empty.id), "click");
  await settle();
  assert.equal(mapLoads.length, 0);
  const note = withClass(root, "index-no-map");
  assert.equal(note.classList.contains("hidden"), false);
  assert.equal(note.textContent, "This index has no vectors, so there is nothing to draw. Ask an agent to index the project with meaning search.");
  assert.equal(withClass(root, "index-map-area").classList.contains("hidden"), true);
  assert.equal(page.mapView.map, null);
});

test("choosing a piece shows its place and closest pieces, and a click on one of those chooses it", async () => {
  const { page, root, canvas } = await openedPage();
  clickMap(canvas, 10, 10);
  assert.equal(page.mapView.chosen, 0);
  const chosen = withClass(root, "index-info-chosen");
  assert.equal(chosen.classList.contains("hidden"), false);
  assert.equal(withClass(root, "index-chosen-place").textContent, "src/cart/a.js:1-5");
  assert.equal(withClass(root, "index-chosen-name").textContent, "addToCart");
  assert.equal(chosen.querySelector("h3").textContent, "Closest in meaning");
  const near = () => allWithClass(root, "index-near");
  assert.deepEqual(near().map((button) => button.dataset.key), ["1", "2"]);
  assert.equal(withClass(near()[0], "index-near-place").textContent, "src/cart/b.js:10-15");
  assert.equal(withClass(near()[0], "index-near-name").textContent, "removeFromCart");
  assert.deepEqual(allWithClass(near()[0], "index-group-colour").map((dot) => dot.dataset.group), ["0"]);
  dispatch(near().find((button) => button.dataset.key === "2"), "click");
  assert.equal(page.mapView.chosen, 2);
  assert.equal(withClass(root, "index-chosen-place").textContent, "src/pay/c.js:20-30");
  assert.equal(withClass(root, "index-chosen-name").textContent, "payOrder");
  assert.deepEqual(near().map((button) => button.dataset.key), ["0", "1"]);
});

test("a click on the legend toggles aria-pressed and the pressed folder", async () => {
  const { page, root } = await openedPage();
  const buttons = allWithClass(root, "index-legend-item");
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "false"]);
  dispatch(buttons[0], "click");
  assert.equal(buttons[0].getAttribute("aria-pressed"), "true");
  assert.equal(buttons[1].getAttribute("aria-pressed"), "false");
  assert.equal(page.mapView.pressed, 0);
  dispatch(buttons[0], "click");
  assert.equal(buttons[0].getAttribute("aria-pressed"), "false");
  assert.equal(page.mapView.pressed, null);
});

test("refresh asks for the map again only when refreshedAt or sizeBytes changed", async () => {
  let list = makeList([indexRow()]);
  const { page, mapLoads } = await openedPage({ load: () => list });
  assert.deepEqual(mapLoads, [idA]);
  await page.refresh();
  assert.equal(mapLoads.length, 1);
  list = makeList([indexRow({ refreshedAt: NOW - 10_000 })]);
  await page.refresh();
  assert.equal(mapLoads.length, 2);
  await until(() => !page.map.isLoading, "the map read again");
  list = makeList([indexRow({ refreshedAt: NOW - 10_000, sizeBytes: 1_000_500 })]);
  await page.refresh();
  assert.equal(mapLoads.length, 3);
  await until(() => !page.map.isLoading, "the map read after the size changed");
});

test("refresh asks for a failed map again even when the index did not change", async () => {
  let fail = true;
  const list = makeList([indexRow()]);
  const { page, root, mapLoads } = await loadedPage({
    load: () => list,
    loadMap: async (id) => {
      if (fail) throw new Error("The hub did not answer.");
      return makeMap(id);
    },
  });
  page.render(NOW);
  dispatch(overviewRow(root, idA), "click");
  await until(() => page.map.error === "The hub did not answer.", "the map error");
  assert.equal(mapLoads.length, 1);
  fail = false;
  await page.refresh();
  assert.equal(mapLoads.length, 2);
  await until(() => shown(page), "the map after refresh");
});

test("a drag turns the map without choosing, and a click chooses", async () => {
  const { page, root, canvas } = await openedPage();
  dispatch(canvas, "pointerdown", { clientX: 10, clientY: 10, button: 0, pointerId: 1, isPrimary: true });
  dispatch(canvas, "pointermove", { clientX: 18, clientY: 18, pointerId: 1, isPrimary: true });
  dispatch(canvas, "pointerup", { clientX: 18, clientY: 18, button: 0, pointerId: 1, isPrimary: true });
  assert.equal(page.mapView.chosen, -1);
  clickMap(canvas, 10, 10);
  assert.equal(page.mapView.chosen, 0);
});

test("Escape on the map clears only the choice, and does nothing without one", async () => {
  const { page, root, canvas } = await openedPage();
  clickMap(canvas, 10, 10);
  dispatch(allWithClass(root, "index-legend-item")[0], "click");
  assert.equal(page.mapView.chosen, 0);
  assert.equal(page.mapView.pressed, 0);
  const event = dispatch(canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.stopped, true);
  assert.equal(page.mapView.chosen, -1);
  assert.equal(page.mapView.pressed, 0);
  assert.equal(page.openId, idA);
  assert.equal(page.map.data !== null, true);
  assert.equal(withClass(root, "index-info-idle").classList.contains("hidden"), false);
  assert.equal(withClass(root, "index-info-chosen").classList.contains("hidden"), true);
  assert.equal(allWithClass(root, "index-legend-item")[0].getAttribute("aria-pressed"), "true");
  const second = dispatch(canvas, "keydown", { key: "Escape" });
  assert.equal(second.defaultPrevented, false);
  assert.equal(second.stopped, false);
});

test("a picture is painted again only when something in it changed", async () => {
  const { page, root, canvas } = await openedPage();
  let pictures = 0;
  canvas.getContext("2d").putImageData = () => { pictures += 1; };
  dispatch(canvas, "keydown", { key: "ArrowLeft" });
  assert.equal(pictures, 1);
  page.render(NOW);
  page.render(NOW);
  assert.equal(pictures, 1);
  dispatch(allWithClass(root, "index-legend-item")[0], "click");
  assert.equal(pictures, 2);
});

test("the map turns by itself until somebody touches it or the page is left", async () => {
  const frames = [];
  globalThis.requestAnimationFrame = (draw) => frames.push(draw);
  const { page, canvas } = await openedPage();
  assert.equal(frames.length, 1);
  frames.at(-1)();
  assert.equal(frames.length, 2);
  const { rect } = canvas;
  canvas.rect = { ...rect, width: 0, height: 0 };
  frames.at(-1)();
  assert.equal(frames.length, 2, "a hidden page draws nothing");
  canvas.rect = rect;
  page.render(NOW);
  assert.equal(frames.length, 3, "and goes on when it is back");
  dispatch(canvas, "keydown", { key: "ArrowLeft" });
  const { turn } = page.mapView.view;
  frames.at(-1)();
  assert.equal(frames.length, 3);
  assert.equal(page.mapView.view.turn, turn);
});

test("the label follows what is under the pointer while the map turns, and a drag hides it", async () => {
  const frames = [];
  globalThis.requestAnimationFrame = (draw) => frames.push(draw);
  const { page, root, canvas } = await openedPage({ loadMap: (id) => makeMap(id, { places: [0, 0, 0, 900, 0, 0, -900, 0, 0] }) });
  const label = withClass(root, "index-map-label");
  canvas.rect = { left: 30, top: 40, width: 800, height: 500 };
  page.render(NOW);
  const [x, y] = page.mapView.points.slice(4, 6);
  const { left, top } = canvas.rect;
  const pointer = { clientX: left + x, clientY: top + y, button: 0, pointerId: 1, isPrimary: true };
  dispatch(canvas, "pointermove", pointer);
  assert.equal(label.classList.contains("hidden"), false);
  assert.equal(withClass(label, "index-map-label-name").textContent, "removeFromCart");
  page.mapView.motion.since -= 5000; // more than a quarter of the turn later
  frames.at(-1)();
  assert.equal(label.classList.contains("hidden"), true, "the piece has turned away");
  page.mapView.showAll();
  assert.equal(label.classList.contains("hidden"), false);
  dispatch(canvas, "pointerdown", pointer);
  assert.equal(label.classList.contains("hidden"), true);
  dispatch(canvas, "pointerdown", { ...pointer, pointerId: 2, isPrimary: false });
  dispatch(canvas, "pointerup", { ...pointer, pointerId: 2, isPrimary: false });
  assert.notEqual(page.mapView.dragging, null, "a second finger doesn't end the drag");
  dispatch(canvas, "lostpointercapture", { pointerId: 1 });
  assert.equal(page.mapView.dragging, null);
});

test("the map takes the keyboard when the button that was used goes away", async () => {
  const { root, canvas } = await openedPage();
  dispatch(canvas, "keydown", { key: "Enter" });
  for (const find of [() => allWithClass(root, "index-near")[0], () => withClass(root, "index-chosen-head").querySelector("button")]) {
    const button = find();
    button.focus();
    dispatch(button, "click");
    assert.equal(document.activeElement, canvas);
  }
});

test("keys with Ctrl stay with the browser", async () => {
  const { page, canvas } = await openedPage();
  const { zoom } = page.mapView.view;
  assert.equal(dispatch(canvas, "keydown", { key: "+", ctrlKey: true }).defaultPrevented, false);
  assert.equal(page.mapView.view.zoom, zoom);
});

test("the wheel on the map calls preventDefault and zooms", async () => {
  const { page, root, canvas } = await openedPage();
  const before = page.mapView.view.zoom;
  const event = dispatch(canvas, "wheel", { deltaY: -100 });
  assert.equal(event.defaultPrevented, true);
  assert.ok(page.mapView.view.zoom > before);
});

test("Enter chooses the piece nearest to the middle", async () => {
  const places = [900, 900, 900, 0, 0, 0, -900, -900, -900];
  const { page, root, canvas } = await openedPage({ loadMap: (id) => makeMap(id, { places }) });
  const enter = dispatch(canvas, "keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, true);
  assert.equal(page.mapView.chosen, 1);
  assert.equal(withClass(root, "index-chosen-place").textContent, "src/cart/b.js:10-15");
  assert.equal(withClass(root, "index-chosen-name").textContent, "removeFromCart");
});

test("opening another index while the list is read again keeps it open and never asks for the old map", async () => {
  const nextLists = [
    [indexRow({ refreshedAt: NOW - 10_000 }), indexB()],
    [indexB()],
  ];
  for (const next of nextLists) {
    let answer = null;
    const { page, root, mapLoads } = await loadedPage({
      load: () => (answer ? answer.promise : makeList([indexRow(), indexB()])),
    });
    page.render(NOW);
    await openIndex(root, page, idA);
    assert.deepEqual(mapLoads, [idA]);
    answer = deferred();
    const refreshing = page.refresh();
    dispatch(allWithClass(root, "library-row").find((el) => el.dataset.key === idB), "click");
    await until(() => page.map.data?.id === idB, "the map of the new index");
    answer.resolve(makeList(next));
    await refreshing;
    assert.equal(page.openId, idB);
    assert.deepEqual(mapLoads, [idA, idB], "the old map was not asked for again");
      assert.equal(page.map.data.id, idB);
    page.render(NOW);
    assert.equal(withClass(root, "index-view").querySelector("h2").textContent, "big");
  }
});

test("reading the map again clears the chosen piece and the pressed folder", async () => {
  let list = makeList([indexRow()]);
  const { page, root, canvas, mapLoads } = await openedPage({ load: () => list });
  clickMap(canvas, 10, 10);
  dispatch(allWithClass(root, "index-legend-item")[0], "click");
  assert.equal(page.mapView.chosen, 0);
  assert.equal(page.mapView.pressed, 0);
  list = makeList([indexRow({ refreshedAt: NOW - 10_000 })]);
  await page.refresh();
  await until(() => mapLoads.length === 2 && !page.map.isLoading, "the map read again");
  assert.equal(page.mapView.chosen, -1);
  assert.equal(page.mapView.pressed, null);
  assert.deepEqual(
    allWithClass(root, "index-legend-item").map((button) => button.getAttribute("aria-pressed")),
    ["false", "false"],
  );
  assert.equal(withClass(root, "index-info-idle").classList.contains("hidden"), false);
  assert.equal(withClass(root, "index-info-chosen").classList.contains("hidden"), true);
});

test("an unreadable index asks for no map and shows no empty map", async () => {
  const broken = indexRow({
    name: "broken",
    root: "",
    state: "unreadable",
    files: 0,
    symbols: 0,
    vectors: 0,
    pieces: 0,
    refreshedAt: null,
  });
  const { page, root, mapLoads } = await loadedPage({ list: makeList([broken]) });
  page.render(NOW);
  dispatch(overviewRow(root, broken.id), "click");
  await settle();
  assert.equal(mapLoads.length, 0);
  assert.equal(page.map.data, null);
  assert.equal(page.mapView.map, null);
  assert.equal(withClass(root, "index-map-area").classList.contains("hidden"), true);
  assert.equal(withClass(root, "index-no-map").classList.contains("hidden"), true);
  const notice = withClass(root, "notice");
  assert.equal(notice.classList.contains("hidden"), false);
  assert.equal(notice.textContent, "This index can't be read. An agent makes a new one when it indexes the project again.");
});
