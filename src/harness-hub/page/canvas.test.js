import { it } from "node:test";
import assert from "node:assert/strict";
import { CanvasController } from "./canvas.js";

it("keeps lines to AI processes as thick as at 100% when zoomed out", () => {
  const written = [];
  const canvas = Object.assign(Object.create(CanvasController.prototype), {
    worldEl: { style: {} },
    gridPattern: { setAttribute() {} },
    linkLayer: { style: { setProperty: (...entry) => written.push(entry) } },
    zoomLabel: {},
  });
  for (const scale of [0.25, 0.25, 1, 2]) {
    canvas.transform = { x: 0, y: 0, scale };
    canvas.applyTransform();
  }
  assert.deepEqual(written, [["--link-zoom", "4"], ["--link-zoom", "1"]]); // written only when it changes
});
