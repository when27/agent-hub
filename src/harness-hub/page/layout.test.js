import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NODE_H,
  NODE_W,
  computeBounds,
  computeEdges,
  computeFitTransform,
  computeLayout,
  revealTransform,
  splitRows,
  roundedOrthPath,
  segmentIntersectsRect,
  zoomAtPoint,
} from "./layout.js";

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
  const segmentsOf = (d) => {
    const numbers = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
    return numbers.slice(1).map((point, i) => [numbers[i], point]);
  };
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
    assert.deepEqual(splitRows([]), []);
    assert.deepEqual(splitRows([1, 2, 3, 4, 5, 6]).map((row) => row.length), [6]);
    assert.deepEqual(splitRows([1, 2, 3, 4, 5, 6, 7]).map((row) => row.length), [4, 3]);
    for (const count of [7, 8, 13, 30, 80]) {
      const rows = splitRows(Array.from({ length: count }, (_, i) => i));
      assert.equal(rows.flat().length, count);
      assert.ok(rows.slice(0, -1).every((row) => row.length % 2 === 0), `${count}`);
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
