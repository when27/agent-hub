import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { forRounds } from "../../../dev/generated-input.js";
import {
  COL_GAP,
  FIT_MIN_SCALE,
  NODE_H,
  NODE_W,
  PADDING,
  PROCESS_LANE,
  PROCESS_LANE_DEFAULT_WIDTH,
  PROCESS_LANE_MAX_WIDTH,
  PROCESS_LANE_STATE_H,
  PROCESS_LANE_STATE_W,
  ROW_GAP,
  TREE_GAP,
  computeAlignmentGuides,
  computeBounds,
  computeEdges,
  computeFitTransform,
  fitAroundCovers,
  computeLayout,
  layoutProcessLane,
  revealTransform,
  splitRows,
  roundedOrthPath,
  segmentIntersectsRect,
  zoomAtPoint,
} from "./layout.js";

/** The straight pieces of a line, with its rounded corners cut off. */
function segmentsOf(d) {
  const numbers = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
  return numbers.slice(1).map((point, i) => [numbers[i], point]);
}

function sampleTree() {
  return [
    {
      key: "s1",
      rootId: "session:s1",
      nodes: [
        { id: "session:s1", parentId: null, running: true },
        { id: "call:a", parentId: "session:s1", running: false },
        { id: "call:b", parentId: "session:s1", running: true },
        { id: "call:c", parentId: "call:b", running: true },
      ],
    },
  ];
}

describe("layout", () => {
  it("places root above children and nested helpers below their parent", () => {
    const trees = sampleTree();
    const { positions, edges, bounds } = computeLayout(trees);
    const root = positions.get("session:s1");
    const a = positions.get("call:a");
    const b = positions.get("call:b");
    const c = positions.get("call:c");

    assert.ok(root && a && b && c);
    assert.ok(a.y > root.y + root.h);
    assert.ok(b.y > root.y + root.h);
    assert.equal(a.y, b.y);
    assert.ok(a.x + a.w < b.x);
    assert.ok(c.y > b.y + b.h);
    assert.ok(bounds.w > NODE_W);
    assert.ok(bounds.h > NODE_H * 2);

    // Both helpers of the root leave it through the same trunk.
    assert.equal(edges.filter((e) => e.kind === "branch").length, 3);
    const trunk = `M ${root.x + root.w / 2} ${root.y + root.h} L ${root.x + root.w / 2} `;
    assert.equal(edges.filter((e) => e.parentId === "session:s1" && e.d.startsWith(trunk)).length, 2);
    const bc = edges.find((e) => e.key === "call:b->call:c");
    assert.ok(bc && bc.running);
  });

  it("uses a straight line for a single aligned child", () => {
    const trees = [
      {
        key: "s1",
        rootId: "session:s1",
        nodes: [
          { id: "session:s1", parentId: null, running: true },
          { id: "call:only", parentId: "session:s1", running: true },
        ],
      },
    ];
    const { edges } = computeLayout(trees);
    assert.equal(edges.length, 1);
    assert.equal(edges[0].kind, "branch");
    assert.doesNotMatch(edges[0].d, /Q /);
  });

  it("preserves user-placed nodes when the tree grows", () => {
    const trees = sampleTree();
    const placed = new Map([["call:a", { x: 900, y: 400 }]]);
    const first = computeLayout(trees, placed);
    assert.equal(first.positions.get("call:a").x, 900);
    assert.equal(first.positions.get("call:a").y, 400);

    // Add a new sibling; call:a must stay at (900, 400)
    trees[0].nodes.push({ id: "call:d", parentId: "session:s1", running: true });
    const second = computeLayout(trees, placed);
    assert.equal(second.positions.get("call:a").x, 900);
    assert.equal(second.positions.get("call:a").y, 400);
  });

  it("routes edges around both nodes when a helper is dragged beside or above its parent", () => {
    const trees = [
      {
        key: "s1",
        rootId: "session:s1",
        nodes: [
          { id: "session:s1", parentId: null, running: true },
          { id: "call:side", parentId: "session:s1", running: true },
        ],
      },
    ];
    const positions = new Map([
      ["session:s1", { x: 200, y: 200, w: NODE_W, h: NODE_H }],
      ["call:side", { x: 560, y: 120, w: NODE_W, h: NODE_H }],
    ]);
    const edges = computeEdges(trees, positions);
    assert.equal(edges.length, 1);
    assert.equal(edges[0].kind, "free");
    assert.ok(edges[0].arrow.startsWith("M "));
    const segments = segmentsOf(edges[0].d);
    assert.ok(segments.length >= 1);
    for (const [id, rect] of positions) {
      for (const [a, b] of segments) assert.equal(segmentIntersectsRect(a, b, rect), false, `the line runs through ${id}`);
    }
    const [end] = segments.at(-1).slice(1);
    const child = positions.get("call:side");
    const gap = Math.max(child.x - end.x, end.x - child.x - child.w, child.y - end.y, end.y - child.y - child.h);
    assert.ok(Math.abs(gap) <= 12, `the line ends at the helper, not ${gap} away`);
  });

  const wide = (count, extra = []) => [{
    key: "w",
    rootId: "root",
    nodes: [
      { id: "root", parentId: null, running: true },
      ...Array.from({ length: count }, (_, i) => ({ id: `h${i}`, parentId: "root", running: true })),
      ...extra,
    ],
  }];
  const assertClear = ({ edges, positions }) => {
    for (const edge of edges) {
      for (const [id, rect] of positions) {
        if (id === edge.parentId || id === edge.childId) continue;
        for (const [a, b] of segmentsOf(edge.d)) {
          assert.equal(segmentIntersectsRect(a, b, rect), false, `${edge.key} runs through ${id}`);
        }
      }
    }
  };
  const assertApart = (positions) => {
    const rects = [...positions.entries()];
    for (const [id, a] of rects) {
      for (const [other, b] of rects) {
        if (id >= other) continue;
        assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${id} overlaps ${other}`);
      }
    }
  };

  it("wraps many helpers into rows that keep the trunk free", () => {
    assert.deepEqual(splitRows([], 1), []);
    assert.deepEqual(splitRows([1, 2, 3, 4, 5, 6], 1).map((row) => row.length), [6]);
    assert.deepEqual(splitRows([1, 2, 3, 4, 5, 6, 7], 2).map((row) => row.length), [4, 3]);
    for (const count of [7, 8, 13, 30, 80]) {
      const ids = Array.from({ length: count }, (_, i) => i);
      for (const wanted of [1, 2, 3, count]) {
        const rows = splitRows(ids, wanted);
        assert.deepEqual(rows.flat(), ids);
        assert.ok(rows.length <= wanted);
        assert.ok(rows.slice(0, -1).every((row) => row.length % 2 === 0), `${count} in ${wanted}`);
      }
      // Some helpers have helpers of their own, which makes their column wider and their row higher.
      const laid = computeLayout(wide(count, [
        { id: "n1", parentId: "h1", running: true }, { id: "n2", parentId: "h1", running: true }, { id: "n3", parentId: "h5", running: true },
      ]));
      assertApart(laid.positions);
      assertClear(laid);
    }
  });

  it("leads the line to a dragged helper around the nodes in between", () => {
    const trees = wide(3);
    const start = computeLayout(trees).positions;
    const above = start.get("h0");
    const placed = new Map([["h1", { x: above.x + 20, y: above.y + 400 }]]);
    const laid = computeLayout(trees, placed);
    assertClear(laid);
    assert.deepEqual(laid.positions.get("h2"), start.get("h2"), "the others stay where they are");
  });

  it("keeps the architects in place while a tree grows", () => {
    const second = { key: "s2", rootId: "r2", nodes: [{ id: "r2", parentId: null, running: true }] };
    const before = computeLayout([...wide(1), second]);
    const after = computeLayout([...wide(2), second], null, null, before.anchors);
    assert.equal(after.positions.get("root").x, before.positions.get("root").x);
    assertApart(after.positions);
    const wider = computeLayout([...wide(5), second], null, null, after.anchors);
    assert.equal(wider.positions.get("root").x, before.positions.get("root").x);
    assert.ok(wider.positions.get("r2").x > before.positions.get("r2").x, "a neighbour makes room");
    assertApart(wider.positions);
  });

  const rowsOf = ({ positions }, count) => {
    const tops = Array.from({ length: count }, (_, i) => positions.get(`h${i}`).y);
    return [...new Set(tops)].map((top) => tops.filter((y) => y === top).length);
  };
  const chats = (sizes) => sizes.map((helpers, t) => ({
    key: `t${t}`,
    rootId: `t${t}`,
    nodes: [
      { id: `t${t}`, parentId: null, running: true },
      ...Array.from({ length: helpers }, (_, i) => ({ id: `t${t}h${i}`, parentId: `t${t}`, running: true })),
    ],
  }));
  const shelvesOf = ({ positions }, trees) => trees.map(({ rootId }) => positions.get(rootId).y);

  it("gives helpers as many rows as the window needs to show them largest", () => {
    const rowsIn = (count, w, h) => rowsOf(computeLayout(wide(count), null, null, null, { view: { w, h } }), count);
    assert.deepEqual(rowsIn(6, 1700, 900), [6], "one row when it fits");
    assert.deepEqual(rowsIn(6, 820, 900), [2, 2, 2], "a narrow window gets narrow rows");
    assert.deepEqual(rowsIn(8, 2300, 500), [8], "a wide, low window keeps one row");
    assert.deepEqual(rowsIn(8, 1200, 900), [4, 4]);
    assert.deepEqual(rowsIn(6, 1600, 700), [4, 2], "the first arrangement is the best one, also when one row is nearly as good");
    assert.deepEqual(rowsIn(2, 300, 900), [2], "a pair is never split, so its trunk stays free");
  });

  it("puts chats on shelves when one row of them would be too wide for the window", () => {
    const trees = chats([2, 0, 3, 1]);
    const wideView = computeLayout(trees, null, null, null, { view: { w: 5000, h: 900 } });
    assert.equal(new Set(shelvesOf(wideView, trees)).size, 1);
    const narrow = computeLayout(trees, null, null, null, { view: { w: 1000, h: 1200 } });
    const tops = shelvesOf(narrow, trees);
    assert.ok(new Set(tops).size > 1);
    assert.deepEqual(tops, [...tops].sort((a, b) => a - b), "chats keep their order");
    assertApart(narrow.positions);
    assertClear(narrow);
    assert.ok(narrow.bounds.w < wideView.bounds.w);
  });

  it("keeps the arrangement while the window or a chat changes a little, and rearranges when it pays", () => {
    const trees = chats([1, 1, 1]);
    const first = computeLayout(trees, null, null, null, { view: { w: 1010, h: 1200 } });
    assert.deepEqual(new Set(shelvesOf(first, trees)).size, 1);
    const nudged = computeLayout(trees, null, null, first.anchors, { view: { w: 900, h: 1200 } });
    assert.deepEqual([...nudged.positions], [...first.positions], "a slightly narrower window moves nothing");
    const fresh = computeLayout(trees, null, null, null, { view: { w: 900, h: 1200 } });
    assert.ok(new Set(shelvesOf(fresh, trees)).size > 1, "without a picture to keep it would use shelves");
    const half = computeLayout(trees, null, null, first.anchors, { view: { w: 560, h: 1200 } });
    assert.ok(new Set(shelvesOf(half, trees)).size > 1, "a much narrower one does");
    assertApart(half.positions);

    const rows = computeLayout(wide(6), null, null, null, { view: { w: 1700, h: 900 } });
    const keptRows = computeLayout(wide(6), null, null, rows.anchors, { view: { w: 1500, h: 900 } });
    assert.deepEqual(rowsOf(keptRows, 6), [6]);
    assert.deepEqual(rowsOf(computeLayout(wide(6), null, null, rows.anchors, { view: { w: 800, h: 900 } }), 6), [2, 2, 2]);
  });

  it("lets a new chat join the last shelf and closes the gap a finished shelf leaves", () => {
    const view = { w: 700, h: 1200 };
    const trees = chats([1, 1, 1, 1]);
    const before = computeLayout(trees.slice(0, 3), null, null, null, { view });
    assert.deepEqual([...before.anchors.values()].map((anchor) => anchor.shelf), [0, 0, 1]);
    const joined = computeLayout(trees, null, null, before.anchors, { view });
    assert.deepEqual([...joined.anchors.values()].map((anchor) => anchor.shelf), [0, 0, 1, 1]);
    for (const [id, rect] of before.positions) assert.deepEqual(joined.positions.get(id), rect, `${id} stays`);
    const closed = computeLayout(trees.slice(2), null, null, joined.anchors, { view });
    assert.deepEqual([...closed.anchors.values()].map((anchor) => anchor.shelf), [0, 0]);
    assert.equal(closed.positions.get("t2").y, before.positions.get("t0").y, "the rest moves up");
  });

  it("never overlaps, crosses a node or shows less than one long row, whatever the chats and the window", () => {
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const zoom = ({ bounds }, view) => Math.max(bounds.w / view.w, bounds.h / view.h, 1);
    for (let round = 0; round < 60; round += 1) {
      const trees = chats(Array.from({ length: 1 + Math.floor(random() * 6) }, () => Math.floor(random() * 9)));
      for (const { nodes } of trees) {
        for (const node of nodes.slice(2)) if (random() < 0.3) node.parentId = nodes[1].id;
      }
      const view = { w: 300 + random() * 2500, h: 250 + random() * 1300 };
      const laid = computeLayout(trees, null, null, null, { view });
      assertApart(laid.positions);
      assertClear(laid);
      const flat = computeLayout(trees, null, null, null, { view: { w: 1e6, h: 250 } });
      assert.ok(zoom(laid, view) <= zoom(flat, view) + 0.01, `round ${round}`);

      // Then a chat closes and the window changes: still apart, and laying out the same again moves nothing.
      const left = trees.filter((_, index) => index !== 1);
      const next = { w: 300 + random() * 2500, h: 250 + random() * 1300 };
      const moved = computeLayout(left, null, null, laid.anchors, { view: next });
      assertApart(moved.positions);
      const again = computeLayout(left, null, null, moved.anchors, { view: next });
      assert.deepEqual([...again.positions], [...moved.positions], `round ${round}`);
    }
  });

  it("ignores a view that is no size", () => {
    const usual = computeLayout(wide(9));
    for (const view of [null, {}, { w: 0, h: 500 }, { w: NaN, h: 500 }, { w: 500, h: Infinity }, { w: -1, h: -1 }]) {
      assert.deepEqual([...computeLayout(wide(9), null, null, null, { view }).positions], [...usual.positions]);
    }
  });

  it("lays out multiple trees side by side without overlap", () => {
    const trees = [
      {
        key: "s1",
        rootId: "session:s1",
        nodes: [{ id: "session:s1", parentId: null, running: true }],
      },
      {
        key: "s2",
        rootId: "session:s2",
        nodes: [{ id: "session:s2", parentId: null, running: false }],
      },
    ];
    const { positions } = computeLayout(trees);
    const r1 = positions.get("session:s1");
    const r2 = positions.get("session:s2");
    assert.ok(r2.x > r1.x + r1.w);
  });

  it("handles parent cycles safely without looping forever", () => {
    const trees = [
      {
        key: "cyc",
        rootId: "a",
        nodes: [
          { id: "a", parentId: "b", running: false },
          { id: "b", parentId: "a", running: false },
        ],
      },
    ];
    const result = computeLayout(trees);
    assert.ok(result.positions.has("a"));
    assert.ok(result.positions.has("b"));
  });

  it("keeps the rows of helpers in a window that grows until one row fits as well", () => {
    const trees = chats([4]);
    let anchors = computeLayout(trees, null, null, null, { view: { w: 650, h: 600 } }).anchors;
    const rows = (w) => {
      anchors = computeLayout(trees, null, null, anchors, { view: { w, h: 600 } }).anchors;
      return anchors.get(trees[0].rootId).rows;
    };
    assert.deepEqual([650, 1087, 1088, 3000].map(rows), [2, 2, 2, 2], "both show everything at full size");
    assert.equal(computeLayout(trees, null, null, null, { view: { w: 1088, h: 600 } }).anchors.get(trees[0].rootId).rows, 1);
  });

  it("closes the gap of chats that went away once it makes everything much smaller", () => {
    const all = chats([0, 0, 0, 0, 0]);
    const wide = { w: 1600, h: 900 };
    const { anchors } = computeLayout(all, null, null, null, { view: wide });
    const left = [all[0], all[4]];
    const xs = (view) => [...computeLayout(left, null, null, anchors, { view }).positions.values()].map(({ x }) => x);
    const before = [anchors.get(all[0].rootId).x, anchors.get(all[4].rootId).x].map((x) => x - NODE_W / 2);
    assert.deepEqual(xs(wide), before, "while there is room nothing moves");
    assert.deepEqual(xs({ w: 600, h: 900 }), [PADDING, PADDING + NODE_W + TREE_GAP]);
  });

  it("gives a node that is listed twice one place and keeps its helpers", () => {
    const nodes = [["r", null], ["a", "r"], ["a", "r"], ["b", "a"], ["r", null]].map(([id, parentId]) => ({ id, parentId, running: false }));
    const { positions } = computeLayout([{ key: "d", rootId: "r", nodes }]);
    assert.deepEqual([...positions.keys()], ["r", "a", "b"]);
    assert.deepEqual([...positions.values()].map(({ x }) => x), [48, 48, 48]);
    assertApart(positions);
  });

  it("moves the view only as far as a node needs to be seen, and never zooms", () => {
    const view = { x: 0, y: 0, scale: 0.5 };
    assert.deepEqual(revealTransform(view, { x: 100, y: 100, w: 200, h: 100 }, 600, 400), view, "already visible");
    const right = revealTransform(view, { x: 1200, y: 100, w: 200, h: 100 }, 600, 400);
    assert.deepEqual(right, { x: 600 - 24 - 700, y: 0, scale: 0.5 });
    const above = revealTransform(view, { x: 100, y: -300, w: 200, h: 100 }, 600, 400);
    assert.deepEqual(above, { x: 0, y: 24 + 150, scale: 0.5 });
    const large = revealTransform({ x: 0, y: 0, scale: 2 }, { x: 0, y: 0, w: 900, h: 900 }, 600, 400);
    assert.deepEqual(large, { x: 24, y: 24, scale: 2 }, "the top left of a node that does not fit");
  });

  it("computes fit transform and zoom-at-point clamped to [0.25, 2.0]", () => {
    const bounds = computeBounds(
      new Map([
        ["a", { x: 100, y: 50, w: 200, h: 100 }],
        ["b", { x: 500, y: 250, w: 200, h: 100 }],
      ])
    );
    const fit = computeFitTransform(bounds, 1000, 600);
    assert.ok(fit.scale > 0.25 && fit.scale <= 1.0);
    const centerScreenX = fit.x + (bounds.x + bounds.w / 2) * fit.scale;
    const centerScreenY = fit.y + (bounds.y + bounds.h / 2) * fit.scale;
    assert.ok(Math.abs(centerScreenX - 500) < 1);
    assert.ok(Math.abs(centerScreenY - 300) < 1);

    const zIn = zoomAtPoint({ x: 0, y: 0, scale: 1 }, 5, 400, 300);
    assert.equal(zIn.scale, 2.0);
    const zOut = zoomAtPoint({ x: 0, y: 0, scale: 1 }, 0.05, 400, 300);
    assert.equal(zOut.scale, 0.25);

    // Keeps world point under pointer stationary
    const start = { x: 120, y: 80, scale: 1.0 };
    const worldX = (300 - start.x) / start.scale;
    const worldY = (200 - start.y) / start.scale;
    const zoomed = zoomAtPoint(start, 1.5, 300, 200);
    const nextWorldX = (300 - zoomed.x) / zoomed.scale;
    const nextWorldY = (200 - zoomed.y) / zoomed.scale;
    assert.ok(Math.abs(nextWorldX - worldX) < 0.001);
    assert.ok(Math.abs(nextWorldY - worldY) < 0.001);
  });

  describe("the automatic fit and the boxes in the lower corners", () => {
    const viewW = 880;
    const viewH = 712;
    const top = 100;
    const map = { x: 14, y: viewH - 126, w: 168, h: 112 };
    const status = { x: viewW - 500, y: viewH - 58, w: 486, h: 44 };
    const covers = [map, status];
    const onScreen = ({ x, y, w, h }, t) => ({ x: x * t.scale + t.x, y: y * t.scale + t.y, w: w * t.scale, h: h * t.scale });
    const isBehind = (node, box, t) => {
      const seen = onScreen(node, t);
      return seen.x < box.x + box.w && box.x < seen.x + seen.w && seen.y < box.y + box.h && box.y < seen.y + seen.h;
    };
    const nodeAt = (column, row) => ({ x: column * (NODE_W + COL_GAP), y: row * (NODE_H + ROW_GAP), w: NODE_W, h: NODE_H });
    const boundsOf = (nodes) => computeBounds(new Map(nodes.map((node, index) => [index, node])));
    const plainFit = (bounds) => {
      const fitted = computeFitTransform(bounds, viewW, viewH - top, { minScale: FIT_MIN_SCALE });
      return { ...fitted, y: fitted.y + top };
    };

    it("moves a helper out from behind the minimap", () => {
      const nodes = [nodeAt(1, 0), nodeAt(3, 0), nodeAt(0, 1), nodeAt(1, 1), nodeAt(2, 1), nodeAt(0, 2)];
      const bounds = boundsOf(nodes);
      assert.ok(isBehind(nodes[5], map, plainFit(bounds)), "without room for the minimap the last helper is behind it");
      const fitted = fitAroundCovers(bounds, nodes, viewW, viewH, top, covers);
      for (const box of covers) assert.deepEqual(nodes.filter((node) => isBehind(node, box, fitted)), []);
      const all = onScreen(bounds, fitted);
      assert.ok(all.x >= 0 && all.y >= top && all.x + all.w <= viewW && all.y + all.h <= viewH, JSON.stringify(all));
    });

    it("changes nothing when no node would be behind a box, or when there is none", () => {
      const open = [nodeAt(1, 0), nodeAt(0, 1), nodeAt(1, 1)];
      const bounds = boundsOf(open);
      assert.deepEqual(fitAroundCovers(bounds, open, viewW, viewH, top, covers), plainFit(bounds));
      const tall = [nodeAt(1, 0), nodeAt(0, 1), nodeAt(0, 2), nodeAt(0, 3)];
      assert.deepEqual(fitAroundCovers(boundsOf(tall), tall, viewW, viewH, top, []), plainFit(boundsOf(tall)));
    });

    it("takes the room where the nodes stay largest: beside or above a box, 12 pixels from it", () => {
      const fitIn = (bounds, left, right, bottom) => {
        const fitted = computeFitTransform(bounds, viewW - left - right, viewH - top - bottom, { minScale: FIT_MIN_SCALE });
        return { x: fitted.x + left, y: fitted.y + top, scale: fitted.scale };
      };
      const smallStatus = { x: viewW - 134, y: viewH - 58, w: 120, h: 44 };
      const tallStatus = { ...smallStatus, y: viewH - 126, h: 112 };
      const at = (x, y) => ({ x, y, w: NODE_W, h: NODE_H });
      const cases = [
        // The margin of 48 pixels counts: 14 + 168 + 12 - 48 beside the minimap, 14 + 112 + 12 - 48 above it.
        ["beside the minimap", [at(0, 0), at(560, 0), at(0, 424)], [map], [146, 0, 0]],
        ["above the minimap", [at(0, 0), at(840, 0), at(0, 424)], [map], [0, 0, 90]],
        ["beside the status bar", [at(0, 0), at(952, 812)], [smallStatus], [0, 98, 0]],
        ["beside one box and above the other", [at(0, 0), at(0, 852), at(952, 852)], [map, smallStatus], [146, 0, 22]],
        ["between two boxes", [at(0, 0), at(0, 852), at(952, 852)], [map, tallStatus], [146, 98, 0]],
        ["above a box as wide as the window", [at(0, 0), at(0, 424)], [{ x: 14, y: viewH - 58, w: viewW - 28, h: 44 }], [0, 0, 22]],
      ];
      for (const [name, nodes, boxes, [left, right, bottom]] of cases) {
        const bounds = boundsOf(nodes);
        assert.ok(nodes.some((node) => boxes.some((box) => isBehind(node, box, plainFit(bounds)))), `${name}: a node is behind a box at first`);
        assert.deepEqual(fitAroundCovers(bounds, nodes, viewW, viewH, top, boxes), fitIn(bounds, left, right, bottom), name);
      }
    });

    it("stays at the plain fit in a window so small that making room would halve the nodes", () => {
      const nodes = [nodeAt(2, 2), nodeAt(1, 2), nodeAt(0, 1)];
      const boxes = [{ x: 14, y: 123, w: 168, h: 112 }, { x: 81, y: 191, w: 236, h: 44 }];
      const plain = computeFitTransform(boundsOf(nodes), 331, 219, { minScale: FIT_MIN_SCALE });
      const fitted = fitAroundCovers(boundsOf(nodes), nodes, 331, 249, 30, boxes);
      assert.deepEqual(fitted, { ...plain, y: plain.y + 30 });
      assert.ok(nodes.some((node) => boxes.some((box) => isBehind(node, box, fitted))));
    });

    it("ignores nodes outside the part that is shown", () => {
      const tree = [nodeAt(0, 0), nodeAt(1, 0)];
      const elsewhere = Array.from({ length: 40 }, (_, index) => nodeAt((index % 8) - 3, 2 + Math.floor(index / 8)));
      const bounds = boundsOf(tree);
      assert.deepEqual(fitAroundCovers(bounds, [...tree, ...elsewhere], viewW, viewH, top, covers), plainFit(bounds));
    });

    it("keeps every node free in random trees and windows, or stays at the plain fit when that would halve the nodes", async () => {
      let moved = 0;
      let kept = 0;
      await forRounds(3000, (random) => {
        const w = 340 + random.int(1500);
        const h = 300 + random.int(1000);
        const boxes = [{ x: 14, y: h - 126, w: 168, h: 112 }, { x: w - 314, y: h - 58, w: 300, h: 44 }];
        const nodes = Array.from({ length: 1 + random.int(12) }, () => nodeAt(random.int(8), random.int(6)));
        const bounds = boundsOf(nodes);
        const plain = computeFitTransform(bounds, w, h - top, { minScale: FIT_MIN_SCALE });
        const fitted = fitAroundCovers(bounds, nodes, w, h, top, boxes);
        const isHidden = (t) => nodes.some((node) => boxes.some((box) => isBehind(node, box, t)));
        const isPlain = fitted.x === plain.x && fitted.y === plain.y + top && fitted.scale === plain.scale;
        if (!isHidden({ ...plain, y: plain.y + top })) assert.ok(isPlain, "nothing was hidden, so nothing may move");
        else if (isPlain) kept += 1;
        else {
          moved += 1;
          assert.ok(!isHidden(fitted), "a node is behind a box");
          assert.ok(fitted.scale > plain.scale / 2 && fitted.scale <= 1, String(fitted.scale));
        }
      });
      // A few rounds, as when a failure is repeated, need not cover everything.
      if (!process.env.FUZZ_ROUNDS) assert.ok(moved > 400 && kept <= moved / 10, `moved ${moved}, kept ${kept}`);
    });
  });

  it("automatic fit shows a large process lane on a narrow viewport while manual zoom stays clamped", () => {
    const nodes = Array.from({ length: 64 }, (_, index) => ({ id: `process:p${index}` }));
    const lane = layoutProcessLane(nodes, { x: PADDING, y: PADDING, maxWidth: 752 });
    assert.equal(lane.rowCount, 32);
    assert.ok(lane.bounds.h > 6720 - 1);
    const viewW = 800;
    const viewH = 600;
    const fit = computeFitTransform(lane.bounds, viewW, viewH, { padding: 48, maxScale: 1, minScale: FIT_MIN_SCALE });
    assert.ok(fit.scale < 0.25, "a 64-card lane needs zoom below the manual minimum to fit");
    assert.ok(fit.scale >= FIT_MIN_SCALE);
    const left = fit.x + lane.bounds.minX * fit.scale;
    const top = fit.y + lane.bounds.minY * fit.scale;
    const right = fit.x + lane.bounds.maxX * fit.scale;
    const bottom = fit.y + lane.bounds.maxY * fit.scale;
    assert.ok(left >= -0.5 && top >= -0.5 && right <= viewW + 0.5 && bottom <= viewH + 0.5,
      `fit bounds on screen: ${left},${top} -> ${right},${bottom}`);
    assert.equal(computeFitTransform(lane.bounds, viewW, viewH).scale, 0.25, "default fit keeps the manual clamp");
    assert.equal(zoomAtPoint({ x: 0, y: 0, scale: fit.scale }, fit.scale * 0.5, 400, 300).scale, 0.25);
  });

  it("detects segment/rect intersection and builds rounded orthogonal paths", () => {
    const rect = { x: 100, y: 100, w: 100, h: 100 };
    assert.equal(segmentIntersectsRect({ x: 0, y: 150 }, { x: 300, y: 150 }, rect), true);
    assert.equal(segmentIntersectsRect({ x: 0, y: 50 }, { x: 300, y: 50 }, rect), false);

    const d = roundedOrthPath([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ]);
    assert.match(d, /Q 100 0/);
  });
});

describe("alignment guides", () => {
  const other = { x: 100, y: 100, w: 100, h: 100 };
  const positionsOf = (...rects) => new Map(rects.map((rect, index) => [`n${index}`, rect]));

  it("snaps left, right, and center edges along X", () => {
    const left = computeAlignmentGuides("moving", { x: 104, y: 300, w: 60, h: 100 }, positionsOf(other));
    assert.deepEqual(left, {
      x: 100,
      y: 300,
      snappedX: true,
      snappedY: false,
      guides: [{ orientation: "x", pos: 100, kind: "edge", start: 84, end: 416, marks: [350, 150] }],
    });

    const center = computeAlignmentGuides("moving", { x: 112, y: 300, w: 80, h: 100 }, positionsOf(other));
    assert.equal(center.x, 110, "centre aligns with the other node's centre");
    assert.equal(center.snappedX, true);
    assert.equal(center.y, 300);
    assert.equal(center.guides.length, 1);
    assert.equal(center.guides[0].orientation, "x");
    assert.equal(center.guides[0].pos, 150);
    assert.equal(center.guides[0].kind, "center");

    const rightRight = computeAlignmentGuides("moving", { x: 136, y: 300, w: 60, h: 100 }, positionsOf(other));
    assert.equal(rightRight.x, 140);
    assert.equal(rightRight.snappedX, true);
    assert.equal(rightRight.guides[0].pos, 200);

    const leftToRight = computeAlignmentGuides("moving", { x: 204, y: 300, w: 60, h: 100 }, positionsOf(other));
    assert.equal(leftToRight.x, 200);
    assert.equal(leftToRight.snappedX, true);
    assert.equal(leftToRight.guides[0].pos, 200);

    const rightToLeft = computeAlignmentGuides("moving", { x: 36, y: 300, w: 60, h: 100 }, positionsOf(other));
    assert.equal(rightToLeft.x, 40);
    assert.equal(rightToLeft.snappedX, true);
    assert.equal(rightToLeft.guides[0].pos, 100);
  });

  it("snaps top, middle, and bottom edges along Y", () => {
    const otherY = { x: 500, y: 100, w: 100, h: 100 };
    const top = computeAlignmentGuides("moving", { x: 1000, y: 104, w: 100, h: 60 }, positionsOf(otherY));
    assert.equal(top.y, 100);
    assert.equal(top.x, 1000);
    assert.equal(top.snappedY, true);
    assert.equal(top.snappedX, false);
    assert.equal(top.guides.length, 1);
    assert.deepEqual(top.guides[0], { orientation: "y", pos: 100, kind: "edge", start: 484, end: 1116, marks: [1050, 550] });

    const middle = computeAlignmentGuides("moving", { x: 1000, y: 120, w: 100, h: 60 }, positionsOf(otherY));
    assert.equal(middle.y, 120);
    assert.equal(middle.snappedY, true);
    assert.equal(middle.guides[0].pos, 150);
    assert.equal(middle.guides[0].kind, "center");

    const bottom = computeAlignmentGuides("moving", { x: 1000, y: 136, w: 100, h: 60 }, positionsOf(otherY));
    assert.equal(bottom.y, 140);
    assert.equal(bottom.snappedY, true);
    assert.equal(bottom.guides[0].pos, 200);

    const topToBottom = computeAlignmentGuides("moving", { x: 1000, y: 204, w: 100, h: 60 }, positionsOf(otherY));
    assert.equal(topToBottom.y, 200);
    assert.equal(topToBottom.snappedY, true);
    assert.equal(topToBottom.guides[0].pos, 200);

    const bottomToTop = computeAlignmentGuides("moving", { x: 1000, y: 36, w: 100, h: 60 }, positionsOf(otherY));
    assert.equal(bottomToTop.y, 40);
    assert.equal(bottomToTop.snappedY, true);
    assert.equal(bottomToTop.guides[0].pos, 100);
  });

  it("returns guides without moving the rect when snap is false", () => {
    const result = computeAlignmentGuides(
      "moving",
      { x: 104, y: 300, w: 60, h: 100 },
      positionsOf(other),
      { snap: false }
    );
    assert.equal(result.x, 104);
    assert.equal(result.y, 300);
    assert.equal(result.snappedX, false);
    assert.equal(result.snappedY, false);
    assert.equal(result.guides.length, 1);
    assert.equal(result.guides[0].orientation, "x");
    assert.equal(result.guides[0].pos, 100);
    assert.equal(result.guides[0].kind, "edge");
  });

  it("does not snap or show guides when nothing is within the threshold", () => {
    const far = computeAlignmentGuides("moving", { x: 110, y: 300, w: 60, h: 100 }, positionsOf(other));
    assert.deepEqual(far, { x: 110, y: 300, snappedX: false, snappedY: false, guides: [] });

    const tight = computeAlignmentGuides(
      "moving",
      { x: 104, y: 300, w: 60, h: 100 },
      positionsOf(other),
      { threshold: 3 }
    );
    assert.deepEqual(tight, { x: 104, y: 300, snappedX: false, snappedY: false, guides: [] });
  });

  it("merges the span and marks of several nodes on the same guide", () => {
    const top = { x: 100, y: 100, w: 100, h: 100 };
    const bottom = { x: 100, y: 400, w: 100, h: 100 };
    const result = computeAlignmentGuides(
      "moving",
      { x: 104, y: 250, w: 60, h: 100 },
      positionsOf(top, bottom)
    );
    assert.equal(result.x, 100);
    assert.equal(result.y, 250);
    assert.equal(result.snappedX, true);
    assert.equal(result.snappedY, false);
    assert.deepEqual(result.guides, [
      { orientation: "x", pos: 100, kind: "edge", start: 84, end: 516, marks: [300, 150, 450] },
    ]);
  });

  it("ignores the moving node itself and accepts a plain object of positions", () => {
    const positions = new Map([
      ["moving", { x: 100, y: 100, w: 100, h: 100 }],
      ["far", { x: 1000, y: 1000, w: 100, h: 100 }],
    ]);
    const result = computeAlignmentGuides("moving", { x: 100, y: 100, w: 100, h: 100 }, positions);
    assert.deepEqual(result, { x: 100, y: 100, snappedX: false, snappedY: false, guides: [] });

    const plain = computeAlignmentGuides("moving", { x: 104, y: 300, w: 60, h: 100 }, { target: other, moving: other });
    assert.equal(plain.x, 100);
    assert.equal(plain.snappedX, true);
    assert.equal(plain.guides[0].pos, 100);
  });

  it("handles malformed inputs safely", () => {
    assert.deepEqual(computeAlignmentGuides("moving", null, null), {
      x: 0, y: 0, snappedX: false, snappedY: false, guides: [],
    });
    assert.deepEqual(computeAlignmentGuides("moving", { x: 50, y: 60, w: 10, h: 10 }, null), {
      x: 50, y: 60, snappedX: false, snappedY: false, guides: [],
    });
    assert.deepEqual(computeAlignmentGuides("moving", { x: 50, y: 60, w: 10, h: 10 }, new Map()), {
      x: 50, y: 60, snappedX: false, snappedY: false, guides: [],
    });
    assert.deepEqual(computeAlignmentGuides("moving", { x: 50, y: 60, w: 10, h: 10 }, {}), {
      x: 50, y: 60, snappedX: false, snappedY: false, guides: [],
    });
    assert.deepEqual(computeAlignmentGuides("moving", { x: 50, y: 60 }, {}), {
      x: 50, y: 60, snappedX: false, snappedY: false, guides: [],
    });
    assert.deepEqual(computeAlignmentGuides("moving", { x: NaN, y: 5, w: 10, h: 10 }, positionsOf(other)), {
      x: 0, y: 5, snappedX: false, snappedY: false, guides: [],
    });
    const badPositions = new Map([
      ["null", null],
      ["nan", { x: NaN, y: 0, w: 10, h: 10 }],
      ["partial", { x: 0, y: 0 }],
      ["infinite", { x: Infinity, y: 0, w: 10, h: 10 }],
      ["moving", { x: 0, y: 0, w: 10, h: 10 }],
    ]);
    assert.deepEqual(computeAlignmentGuides("moving", { x: 0, y: 0, w: 10, h: 10 }, badPositions), {
      x: 0, y: 0, snappedX: false, snappedY: false, guides: [],
    });
    const nullOptions = computeAlignmentGuides("moving", { x: 104, y: 300, w: 60, h: 100 }, positionsOf(other), null);
    assert.equal(nullOptions.x, 100);
    assert.equal(nullOptions.snappedX, true);
  });
});

describe("process lane layout", () => {
  const laneTree = (count, extra = {}) => ({
    key: "lane:processes",
    lane: PROCESS_LANE,
    rootId: null,
    state: "ready",
    refreshing: false,
    message: "",
    nodes: Array.from({ length: count }, (_, index) => ({
      id: `process:p${String(index).padStart(2, "0")}`,
      kind: "process",
      parentId: null,
      role: "process",
    })),
    ...extra,
  });

  const assertApart = (positions) => {
    const entries = [...positions.entries()];
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const [idA, a] = entries[i];
        const [idB, b] = entries[j];
        assert.ok(
          a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y,
          `${idA} overlaps ${idB}`
        );
      }
    }
  };

  it("places the process lane beneath session bounds without changing session geometry", () => {
    const sessions = sampleTree();
    const bare = computeLayout(sessions);
    const mixed = computeLayout([...sessions, laneTree(3)]);

    for (const id of bare.positions.keys()) {
      assert.deepEqual(mixed.positions.get(id), bare.positions.get(id), id);
    }
    assert.deepEqual(mixed.sessionBounds, bare.bounds);
    assert.deepEqual(mixed.edges, bare.edges);
    assert.deepEqual(mixed.anchors, bare.anchors);
    const lane = mixed.lanes[PROCESS_LANE];
    assert.equal(lane.lane, PROCESS_LANE);
    assert.equal(lane.key, "lane:processes");
    assert.equal(lane.x, bare.bounds.minX);
    assert.equal(lane.y, bare.bounds.maxY + TREE_GAP);
    assert.equal(lane.count, 3);
    assert.equal(lane.rows, 1);
    assert.equal(lane.empty, false);
    assert.equal(lane.w, NODE_W * 3 + COL_GAP * 2);
    assert.equal(lane.h, NODE_H);
    for (const index of [0, 1, 2]) {
      const rect = mixed.positions.get(`process:p0${index}`);
      assert.equal(rect.y, lane.y);
      assert.equal(rect.x, lane.x + index * (NODE_W + COL_GAP));
      assert.equal(rect.w, NODE_W);
      assert.equal(rect.h, NODE_H);
    }
    assert.equal(mixed.edges.length, bare.edges.length, "processes add no tree edges");
    for (const edge of mixed.edges) {
      assert.equal(edge.parentId.startsWith("process:"), false);
      assert.equal(edge.childId.startsWith("process:"), false);
    }
    assert.equal(mixed.bounds.maxY, lane.y + lane.h);
  });

  it("keeps session geometry unchanged when no processes exist and exposes the empty lane", () => {
    const sessions = sampleTree();
    const bare = computeLayout(sessions);
    const emptyLane = laneTree(0, {
      state: "loading",
      refreshing: true,
      message: "Looking for AI processes…",
    });
    const laid = computeLayout([...sessions, emptyLane]);

    for (const id of bare.positions.keys()) {
      assert.deepEqual(laid.positions.get(id), bare.positions.get(id), id);
    }
    assert.deepEqual(laid.sessionBounds, bare.bounds);
    assert.deepEqual(laid.edges, bare.edges);
    assert.deepEqual(laid.anchors, bare.anchors);
    const lane = laid.lanes[PROCESS_LANE];
    assert.deepEqual(lane, {
      key: "lane:processes",
      lane: PROCESS_LANE,
      state: "loading",
      refreshing: true,
      x: bare.bounds.minX,
      y: bare.bounds.maxY + TREE_GAP,
      w: PROCESS_LANE_STATE_W,
      h: PROCESS_LANE_STATE_H,
      rows: 0,
      count: 0,
      empty: true,
    });
    // Even the overall node bounds stay unchanged until an actual process card exists.
    assert.deepEqual(laid.bounds, bare.bounds);

    // A malformed parent link in a lane tree never draws an edge between process cards.
    const linked = laneTree(2);
    linked.nodes[1].parentId = linked.nodes[0].id;
    assert.deepEqual(computeLayout([linked]).edges, []);
  });

  it("joins process cards with the chats and helpers they run, without moving anything", () => {
    const sessions = sampleTree();
    const plain = laneTree(3);
    const linked = laneTree(3);
    linked.nodes[0].links = ["session:s1", "missing"];
    linked.nodes[2].links = ["call:c"];
    const before = computeLayout([...sessions, plain]);
    const after = computeLayout([...sessions, linked]);
    assert.deepEqual(after.positions, before.positions);
    assert.deepEqual(after.bounds, before.bounds);

    const links = after.edges.filter((edge) => edge.kind === "link");
    assert.deepEqual(after.edges.filter((edge) => edge.kind !== "link"), before.edges);
    assert.deepEqual(links.map((edge) => [edge.key, edge.parentId, edge.childId, edge.arrow, edge.running]), [
      ["session:s1~>process:p00", "session:s1", "process:p00", "", false],
      ["call:c~>process:p02", "call:c", "process:p02", "", false],
    ]);
    for (const edge of links) {
      const from = after.positions.get(edge.parentId);
      const to = after.positions.get(edge.childId);
      assert.ok(edge.d.startsWith(`M ${from.x + 24} ${from.y + from.h} `), edge.d);
      assert.ok(edge.d.endsWith(` ${to.x + 24} ${to.y}`), edge.d);
      for (const [id, rect] of after.positions) {
        if (id === edge.parentId || id === edge.childId) continue;
        for (const [a, b] of segmentsOf(edge.d)) {
          assert.equal(segmentIntersectsRect(a, b, rect), false, `${edge.key} runs through ${id}`);
        }
      }
    }
  });

  it("leads a process line around the cards when the process was dragged beside its chat", () => {
    const sessions = sampleTree();
    const linked = laneTree(1);
    linked.nodes[0].links = ["session:s1"];
    const placed = new Map([["process:p00", { x: 900, y: 40 }]]);
    const { edges, positions } = computeLayout([...sessions, linked], placed);
    const link = edges.find((edge) => edge.kind === "link");
    for (const [id, rect] of positions) {
      for (const [a, b] of segmentsOf(link.d)) {
        assert.equal(segmentIntersectsRect(a, b, rect), false, `the line runs through ${id}`);
      }
    }
    const [, end] = segmentsOf(link.d).at(-1);
    const to = positions.get("process:p00");
    const gap = Math.max(to.x - end.x, end.x - to.x - to.w, to.y - end.y, end.y - to.y - to.h);
    assert.ok(Math.abs(gap) <= 12, `the line ends at the process, not ${gap} away`);
  });

  it("lays out a process-only lane at canvas padding and bounds 64 cards into a grid", () => {
    const laid = computeLayout([laneTree(64)]);
    const lane = laid.lanes[PROCESS_LANE];
    assert.equal(lane.x, PADDING);
    assert.equal(lane.y, PADDING);
    assert.equal(lane.count, 64);
    assert.equal(lane.rows, 16, "four default cards per row");
    assert.equal(lane.w, PROCESS_LANE_DEFAULT_WIDTH);
    assert.equal(lane.h, 16 * NODE_H + 15 * ROW_GAP);
    assert.ok(lane.h < 64 * NODE_H / 2, "not a single tall column");
    assert.equal(laid.bounds.w, lane.w);
    assert.equal(laid.bounds.h, lane.h);
    assert.equal(laid.bounds.x, PADDING);
    assert.equal(laid.bounds.y, PADDING);
    assert.deepEqual(laid.sessionBounds, { x: 0, y: 0, w: 0, h: 0, minX: 0, minY: 0, maxX: 0, maxY: 0 });
    assert.deepEqual(laid.edges, []);
    assert.equal(laid.positions.size, 64);
    for (let index = 0; index < 64; index += 1) {
      const id = `process:p${String(index).padStart(2, "0")}`;
      const rect = laid.positions.get(id);
      const row = Math.floor(index / 4);
      const column = index % 4;
      assert.equal(rect.x, PADDING + column * (NODE_W + COL_GAP), id);
      assert.equal(rect.y, PADDING + row * (NODE_H + ROW_GAP), id);
      assert.ok(rect.x + rect.w <= lane.x + lane.w);
      assert.ok(rect.y + rect.h <= lane.y + lane.h);
    }
    assertApart(laid.positions);
  });

  it("wraps rows from measured widths and heights and caps the lane width", () => {
    const nodes = Array.from({ length: 5 }, (_, index) => ({
      id: `process:m${index}`,
      kind: "process",
      parentId: null,
    }));
    const sizes = new Map([
      ["process:m0", { w: 300, h: 100 }],
      ["process:m1", { w: 100, h: 80 }],
      ["process:m2", { w: 100, h: 160 }],
      ["process:m3", { w: 100, h: 80 }],
      ["process:m4", { w: 100, h: 80 }],
    ]);
    const laid = layoutProcessLane(nodes, { x: 10, y: 20, maxWidth: 464, sizes });
    assert.deepEqual(laid.rows, [
      ["process:m0", "process:m1"],
      ["process:m2", "process:m3", "process:m4"],
    ]);
    assert.equal(laid.rowCount, 2);
    assert.deepEqual(laid.positions.get("process:m0"), { x: 10, y: 20, w: 300, h: 100 });
    assert.deepEqual(laid.positions.get("process:m1"), { x: 10 + 300 + COL_GAP, y: 20, w: 100, h: 80 });
    // The second row starts below the tallest card of the first row.
    assert.deepEqual(laid.positions.get("process:m2"), { x: 10, y: 20 + 100 + ROW_GAP, w: 100, h: 160 });
    assert.deepEqual(laid.positions.get("process:m3"), { x: 10 + 100 + COL_GAP, y: 20 + 100 + ROW_GAP, w: 100, h: 80 });
    assert.deepEqual(
      laid.positions.get("process:m4"),
      { x: 10 + 2 * (100 + COL_GAP), y: 20 + 100 + ROW_GAP, w: 100, h: 80 }
    );
    assert.deepEqual(laid.bounds, {
      x: 10,
      y: 20,
      w: 300 + COL_GAP + 100,
      h: 100 + ROW_GAP + 160,
      minX: 10,
      minY: 20,
      maxX: 10 + 300 + COL_GAP + 100,
      maxY: 20 + 100 + ROW_GAP + 160,
    });

    // Even an oversized requested width is capped at six cards per row.
    const capped = computeLayout([laneTree(7)], null, null, null, { view: { w: 100000, h: 900 } });
    assert.equal(capped.lanes[PROCESS_LANE].w, PROCESS_LANE_MAX_WIDTH);
    assert.equal(capped.lanes[PROCESS_LANE].rows, 2);
    assert.equal(capped.lanes[PROCESS_LANE].h, NODE_H * 2 + ROW_GAP);

    // An explicit viewport-derived row width wraps three cards per row.
    const threePerRow = NODE_W * 3 + COL_GAP * 2;
    const viewport = computeLayout([laneTree(7)], null, null, null, { view: { w: threePerRow, h: 900 } });
    assert.equal(viewport.lanes[PROCESS_LANE].w, threePerRow);
    assert.equal(viewport.lanes[PROCESS_LANE].rows, 3);
  });

  it("keeps manual process placements pinned in mixed trees and includes them in bounds", () => {
    const sessions = sampleTree();
    const trees = [...sessions, laneTree(4)];
    const placed = new Map([
      ["call:a", { x: 900, y: 400 }],
      ["process:p02", { x: 1200, y: 40 }],
    ]);
    const baseline = computeLayout(trees, new Map([["call:a", { x: 900, y: 400 }]]));
    const laid = computeLayout(trees, placed);
    const sessionBare = computeLayout(sessions, placed);
    assert.deepEqual(laid.positions.get("call:a"), sessionBare.positions.get("call:a"));
    assert.deepEqual(laid.positions.get("process:p02"), { x: 1200, y: 40, w: NODE_W, h: NODE_H });
    assert.deepEqual(laid.positions.get("process:p00"), baseline.positions.get("process:p00"));
    assert.deepEqual(laid.positions.get("process:p03"), baseline.positions.get("process:p03"));
    assert.ok(laid.bounds.maxX >= 1200 + NODE_W);
    assert.ok(laid.bounds.minY <= 40);
    assert.equal(laid.lanes[PROCESS_LANE].count, 4);
    assertApart(laid.positions);
  });

  it("handles empty process-only lanes and malformed lane nodes safely", () => {
    const laid = computeLayout([laneTree(0, { state: "unavailable", message: "AI process detection is unavailable right now." })]);
    assert.equal(laid.positions.size, 0);
    assert.equal(laid.edges.length, 0);
    assert.equal(laid.lanes[PROCESS_LANE].state, "unavailable");
    assert.equal(laid.lanes[PROCESS_LANE].empty, true);
    assert.deepEqual(laid.lanes[PROCESS_LANE], {
      key: "lane:processes",
      lane: PROCESS_LANE,
      state: "unavailable",
      refreshing: false,
      x: PADDING,
      y: PADDING,
      w: PROCESS_LANE_STATE_W,
      h: PROCESS_LANE_STATE_H,
      rows: 0,
      count: 0,
      empty: true,
    });
    assert.deepEqual(laid.bounds, { x: 0, y: 0, w: 0, h: 0, minX: 0, minY: 0, maxX: 0, maxY: 0 });
    const narrow = layoutProcessLane([], { x: 5, y: 6, maxWidth: 100 });
    assert.equal(narrow.bounds.w, 100);
    assert.equal(narrow.bounds.h, PROCESS_LANE_STATE_H);
    assert.deepEqual(
      layoutProcessLane([null, "bad", {}, { id: "" }, { id: "process:a" }, { id: "process:a" }]).rows,
      [["process:a"]]
    );
    assert.equal(layoutProcessLane(null).bounds.w, PROCESS_LANE_STATE_W);
  });
});
