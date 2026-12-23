// Interactive SVG/HTML canvas for the Harness Hub UML node trees.
// Uses incremental DOM updates, transform positioning, pointer capture, and requestAnimationFrame.
import {
  NODE_H,
  NODE_W,
  PADDING,
  PROCESS_LANE,
  clampScale,
  computeAlignmentGuides,
  computeBounds,
  computeEdges,
  fitAroundCovers,
  computeLayout,
  revealTransform,
  zoomAtPoint,
} from "./layout.js";
import { formatElapsed, roleLabel } from "./model.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const DRAG_THRESHOLD_PX = 5;
const GRID_STEP = 20;

export function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export function createIcon(name) {
  const svg = createSvgEl("svg", {
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  });
  const add = (tag, attrs) => svg.appendChild(createSvgEl(tag, attrs));
  switch (name) {
    case "logo":
      add("rect", { x: 2, y: 2, width: 12, height: 4, rx: 1 });
      add("rect", { x: 2, y: 10, width: 5, height: 4, rx: 1 });
      add("rect", { x: 9, y: 10, width: 5, height: 4, rx: 1 });
      add("path", { d: "M8 6v2M4.5 10V8h7v2" });
      break;
    case "canvas":
      add("rect", { x: 2, y: 2, width: 5, height: 4, rx: 0.8 });
      add("rect", { x: 9, y: 10, width: 5, height: 4, rx: 0.8 });
      add("path", { d: "M4.5 6v4.5a1.5 1.5 0 0 0 1.5 1.5h3" });
      break;
    case "changelog":
      add("path", { d: "M3 3h10M3 7h10M3 11h6" });
      break;
    case "settings":
      add("circle", { cx: 8, cy: 8, r: 2.3 });
      add("path", { d: "M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" });
      break;
    case "presets":
      add("path", { d: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11" });
      add("circle", { cx: 5.5, cy: 4.5, r: 1.4, fill: "currentColor", stroke: "none" });
      add("circle", { cx: 10.5, cy: 8, r: 1.4, fill: "currentColor", stroke: "none" });
      add("circle", { cx: 6.5, cy: 11.5, r: 1.4, fill: "currentColor", stroke: "none" });
      break;
    case "open":
      add("path", { d: "M6.5 3.5h-3v9h9v-3M9.5 3h3.5v3.5M13 3L7.5 8.5" });
      break;
    case "help":
      add("circle", { cx: 8, cy: 8, r: 6 });
      add("path", { d: "M6.2 6.2a1.9 1.9 0 1 1 3 1.5c-.7.5-1.2.9-1.2 1.8" });
      add("circle", { cx: 8, cy: 11.4, r: 0.6, fill: "currentColor", stroke: "none" });
      break;
    case "sidebar":
      add("rect", { x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 });
      add("path", { d: "M5.8 2.5v11" });
      break;
    case "close":
      add("path", { d: "M4 4l8 8M12 4l-8 8" });
      break;
    case "plus":
      add("path", { d: "M8 3.5v9M3.5 8h9" });
      break;
    case "minus":
      add("path", { d: "M3.5 8h9" });
      break;
    case "empty":
      add("rect", { x: 4, y: 2, width: 8, height: 3.5, rx: 0.8 });
      add("rect", { x: 1.5, y: 10.5, width: 5.5, height: 3.5, rx: 0.8 });
      add("rect", { x: 9, y: 10.5, width: 5.5, height: 3.5, rx: 0.8 });
      add("path", { d: "M8 5.5V8M4.25 10.5V8h7.5v2.5" });
      break;
    case "status-working":
      add("circle", { cx: 8, cy: 8, r: 4, fill: "currentColor", stroke: "none" });
      break;
    case "status-done":
      add("path", { d: "M3.5 8.5l3 3 6-6.5" });
      break;
    case "status-failed":
    case "status-timeout":
      add("path", { d: "M4 4l8 8M12 4l-8 8" });
      break;
    case "status-idle":
      add("circle", { cx: 8, cy: 8, r: 3.5 });
      break;
    case "status-unknown":
      add("circle", { cx: 8, cy: 8, r: 3.5, "stroke-dasharray": "1.8 1.8" });
      break;
    case "status-stopped":
    case "status-cancelled":
    case "status-closed":
      add("rect", { x: 4.5, y: 4.5, width: 7, height: 7, rx: 1 });
      break;
    default:
      add("circle", { cx: 8, cy: 8, r: 3 });
      break;
  }
  return svg;
}

function makeAttrRow(key) {
  const row = document.createElement("div");
  row.className = "uml-attr-row";
  const k = document.createElement("span");
  k.className = "uml-attr-key";
  k.textContent = key + ":";
  const v = document.createElement("span");
  v.className = "uml-attr-val";
  row.appendChild(k);
  row.appendChild(v);
  return { row, val: v };
}

export class CanvasController {
  constructor({
    viewport,
    gridSvg,
    worldEl,
    edgesSvg,
    nodesEl,
    guidesSvg,
    emptyEl,
    filterBar,
    minimapEl,
    minimapSvg,
    hudEl,
    zoomLabel,
    onSelectNode,
    onTransformChange,
    onResetPosition,
    onDoubleClickNode,
    onToggleCollapse,
    onFollowChange,
  }) {
    this.viewport = viewport;
    this.gridSvg = gridSvg;
    this.worldEl = worldEl;
    this.linkLayer = createSvgEl("g"); // below the lines between helpers
    this.edgeLayer = createSvgEl("g");
    edgesSvg.append(this.linkLayer, this.edgeLayer);
    this.nodesEl = nodesEl;
    this.emptyEl = emptyEl;
    this.filterBar = filterBar;
    this.minimapEl = minimapEl;
    this.minimapSvg = minimapSvg;
    this.hudEl = hudEl;
    this.zoomLabel = zoomLabel;
    this.onSelectNode = onSelectNode;
    this.onTransformChange = onTransformChange;
    this.onResetPosition = onResetPosition;
    this.onDoubleClickNode = onDoubleClickNode;
    this.onToggleCollapse = onToggleCollapse;
    this.onFollowChange = onFollowChange;
    this.guidesSvg = guidesSvg ?? viewport?.querySelector("#canvas-guides") ?? null;

    this.trees = [];
    this.nodeMap = new Map();
    this.nodeEls = new Map();
    this.edgeEls = new Map();
    this.childCounts = new Map();
    this.filterMatch = null;
    this.placed = new Map();
    this.sizes = new Map();
    this.positions = new Map();
    this.anchors = new Map();
    this.edges = [];
    this.bounds = { x: 0, y: 0, w: 0, h: 0, minX: 0, minY: 0, maxX: 0, maxY: 0 };
    this.lanes = {};
    this.laneStateEl = null;
    this.laneStateTitle = null;
    this.laneStateMessage = null;
    this.laneStateVisible = false;
    this.lastView = undefined;

    this.selectedId = null;
    this.following = true; // keep the whole tree in view until the user moves the view
    this.fittedBounds = "";
    this.pendingFit = false;
    this.needsRemeasure = false;
    this.lastNodeKeySig = "";
    this.guideHideTimer = null;
    this.showMinimap = true;
    this.transform = { x: 0, y: 0, scale: 1 };

    this.rafEdges = null;
    this.rafMinimap = null;
    this.dragState = null;
    this.panState = null;

    this.createProcessLaneState();
    this.initGrid();
    this.bindEvents();
    this.applyTransform();
    new ResizeObserver(() => {
      if (!this.isViewportVisible()) return;
      const view = this.currentView();
      const hasLayout = this.positions.size > 0 || Boolean(this.lanes?.[PROCESS_LANE]);
      if (this.needsRemeasure && hasLayout) {
        this.needsRemeasure = false;
        this.layOut();
      } else if (!this.dragState && hasLayout && (view?.w !== this.lastView?.w || view?.h !== this.lastView?.h)) {
        this.layOut();
      }
      const hasContent = this.nodeMap.size > 0 || Boolean(this.lanes?.[PROCESS_LANE]?.empty);
      if (this.dragState) {
        this.scheduleMinimap();
      } else if (this.pendingFit && this.following && !this.selectedId && hasContent) {
        this.pendingFit = false;
        this.fit();
      } else if (this.selectedId) {
        this.reveal(this.selectedId); // the inspector opened next to it
      } else if (this.following && hasContent) {
        this.fit();
      } else {
        this.scheduleMinimap();
      }
    }).observe(this.viewport);
    // The minimap can be switched on and off, and the status bar grows with its text.
    const corners = new ResizeObserver(() => {
      const hasContent = this.nodeMap.size > 0 || Boolean(this.lanes?.[PROCESS_LANE]?.empty);
      if (this.following && !this.selectedId && !this.dragState && hasContent && this.isViewportVisible()) this.fit();
    });
    corners.observe(this.minimapEl);
    corners.observe(this.hudEl);
  }

  createProcessLaneState() {
    const el = document.createElement("div");
    el.className = "process-lane-state hidden";
    el.dataset.state = "empty";
    const title = document.createElement("div");
    title.className = "process-lane-state-title";
    title.textContent = "AI Processes";
    const message = document.createElement("div");
    message.className = "process-lane-state-message";
    el.append(title, message);
    this.nodesEl.appendChild(el);
    this.laneStateEl = el;
    this.laneStateTitle = title;
    this.laneStateMessage = message;
  }

  initGrid() {
    this.gridSvg.textContent = "";
    const defs = createSvgEl("defs");
    this.gridPattern = createSvgEl("pattern", {
      id: "hub-dot-grid",
      width: GRID_STEP,
      height: GRID_STEP,
      patternUnits: "userSpaceOnUse",
    });
    const dot = createSvgEl("circle", {
      cx: 1.5,
      cy: 1.5,
      r: 1,
      fill: "var(--dot)",
    });
    this.gridPattern.appendChild(dot);
    defs.appendChild(this.gridPattern);
    this.gridSvg.appendChild(defs);
    this.gridSvg.appendChild(createSvgEl("rect", {
      width: "100%",
      height: "100%",
      fill: "url(#hub-dot-grid)",
    }));
  }

  bindEvents() {
    // Wheel: non-passive so preventDefault works for pan and Ctrl+wheel zoom.
    this.viewport.addEventListener("wheel", (e) => {
      if (this.dragState || this.positions.size === 0) return;
      if (e.target.closest(".canvas-overlay, #empty-presets")) return;
      e.preventDefault();
      const deltaScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (this.viewport.clientHeight || 600) : 1;
      const deltaX = e.deltaX * deltaScale;
      const deltaY = e.deltaY * deltaScale;
      if (e.ctrlKey || e.metaKey) {
        if (deltaY === 0) return;
        this.setFollowing(false);
        const rect = this.viewport.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const factor = Math.min(1.18, Math.max(0.85, Math.exp(-deltaY * 0.002)));
        this.transform = zoomAtPoint(this.transform, this.transform.scale * factor, px, py);
      } else {
        this.setFollowing(false);
        this.transform = {
          x: this.transform.x - deltaX,
          y: this.transform.y - deltaY,
          scale: this.transform.scale,
        };
      }
      this.applyTransform();
      this.scheduleMinimap();
    }, { passive: false });

    // Background pan
    this.viewport.addEventListener("pointerdown", (e) => {
      if (this.panState || this.dragState || this.positions.size === 0) return;
      if (e.button !== 0 && e.button !== 1) return;
      if (e.target.closest(".uml-node, .minimap, .canvas-overlay, #empty-presets")) return;
      e.preventDefault();
      this.panState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: this.transform.x,
        originY: this.transform.y,
        moved: false,
      };
      try { this.viewport.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    this.viewport.addEventListener("pointermove", (e) => {
      if (this.panState && e.pointerId === this.panState.pointerId) {
        const dx = e.clientX - this.panState.startX;
        const dy = e.clientY - this.panState.startY;
        if (!this.panState.moved) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
          this.panState.moved = true;
          this.setFollowing(false);
          this.viewport.classList.add("is-panning");
        }
        this.transform = {
          x: this.panState.originX + dx,
          y: this.panState.originY + dy,
          scale: this.transform.scale,
        };
        this.applyTransform();
        this.scheduleMinimap();
      }
    });

    const endPan = (e) => {
      if (!this.panState || e.pointerId !== this.panState.pointerId) return;
      this.panState = null;
      this.viewport.classList.remove("is-panning");
    };
    this.viewport.addEventListener("pointerup", endPan);
    this.viewport.addEventListener("pointercancel", endPan);
    this.viewport.addEventListener("lostpointercapture", endPan);

    // Minimap click / drag to navigate
    this.minimapEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      this.panFromMinimap(e);
      try { this.minimapEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    this.minimapEl.addEventListener("pointermove", (e) => {
      if (e.buttons !== 1) return;
      this.panFromMinimap(e);
    });
  }

  panFromMinimap(e) {
    if (!this.minimapMeta) return;
    this.setFollowing(false);
    const rect = this.minimapEl.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const { minX, minY, mapScale, offsetX, offsetY } = this.minimapMeta;
    const worldX = (mx - offsetX) / mapScale + minX;
    const worldY = (my - offsetY) / mapScale + minY;
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    this.transform = {
      x: viewW / 2 - worldX * this.transform.scale,
      y: viewH / 2 - worldY * this.transform.scale,
      scale: this.transform.scale,
    };
    this.applyTransform();
    this.scheduleMinimap();
  }

  applyTransform() {
    const { x, y, scale } = this.transform;
    const px = Math.round(x);
    const py = Math.round(y);
    this.worldEl.style.transform = `translate3d(${px}px, ${py}px, 0) scale(${scale})`;
    // Thin dotted lines would vanish among the dots of the background when zoomed out.
    const linkZoom = String(Math.max(1, 1 / scale));
    if (linkZoom !== this.linkZoom) {
      this.linkZoom = linkZoom;
      this.linkLayer.style.setProperty("--link-zoom", linkZoom);
    }
    const step = Math.max(8, GRID_STEP * scale);
    this.gridPattern.setAttribute("width", String(step));
    this.gridPattern.setAttribute("height", String(step));
    this.gridPattern.setAttribute("x", String(((px % step) + step) % step));
    this.gridPattern.setAttribute("y", String(((py % step) + step) % step));
    this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    if (this.onTransformChange) this.onTransformChange(this.transform);
  }

  setMinimapVisible(visible) {
    this.showMinimap = Boolean(visible);
    this.minimapEl.classList.toggle("hidden", !this.showMinimap || this.nodeMap.size === 0);
    if (this.showMinimap) this.scheduleMinimap();
  }

  setFollowing(value) {
    const next = Boolean(value);
    if (this.following === next) return;
    this.following = next;
    if (this.onFollowChange) this.onFollowChange(next);
  }

  isFollowing() {
    return this.following;
  }

  isViewportVisible() {
    return this.viewport.clientWidth > 0 && this.viewport.clientHeight > 0;
  }

  clearGuides() {
    if (this.guideHideTimer !== null) {
      clearTimeout(this.guideHideTimer);
      this.guideHideTimer = null;
    }
    if (this.guidesSvg) this.guidesSvg.textContent = "";
  }

  renderGuides(guides) {
    if (!this.guidesSvg) return;
    if (this.guideHideTimer !== null) {
      clearTimeout(this.guideHideTimer);
      this.guideHideTimer = null;
    }
    this.guidesSvg.textContent = "";
    for (const guide of guides ?? []) {
      const vertical = guide.orientation === "x";
      this.guidesSvg.appendChild(createSvgEl("line", {
        class: `guide-line${guide.kind === "center" ? " is-center" : ""}`,
        x1: vertical ? guide.pos : guide.start,
        y1: vertical ? guide.start : guide.pos,
        x2: vertical ? guide.pos : guide.end,
        y2: vertical ? guide.end : guide.pos,
      }));
      for (const mark of guide.marks ?? []) {
        const cx = vertical ? guide.pos : mark;
        const cy = vertical ? mark : guide.pos;
        this.guidesSvg.appendChild(createSvgEl("path", {
          class: "guide-mark",
          d: `M ${cx - 3.5} ${cy - 3.5} L ${cx + 3.5} ${cy + 3.5} M ${cx + 3.5} ${cy - 3.5} L ${cx - 3.5} ${cy + 3.5}`,
        }));
      }
    }
  }

  /** Highlight matches and dim every other box; pass null to clear the filter. */
  setFilterMatch(matchingIds) {
    if (matchingIds instanceof Set) this.filterMatch = new Set(matchingIds);
    else if (Array.isArray(matchingIds)) this.filterMatch = new Set(matchingIds);
    else this.filterMatch = null;
    this.applyFilterMatch();
  }

  applyFilterMatch() {
    const active = this.filterMatch instanceof Set;
    for (const [id, entry] of this.nodeEls.entries()) {
      const match = !active || this.filterMatch.has(id);
      entry.el.classList.toggle("is-match", active && match);
      entry.el.classList.toggle("is-dimmed", active && !match);
    }
  }

  setSelected(nodeId) {
    if (this.selectedId === nodeId) return;
    const prev = this.selectedId ? this.nodeEls.get(this.selectedId) : null;
    if (prev) prev.el.classList.remove("is-selected");
    this.selectedId = nodeId;
    this.renderEdges(); // the lines to the processes of the selected card stand out
    const next = this.selectedId ? this.nodeEls.get(this.selectedId) : null;
    if (!next) return;
    next.el.classList.add("is-selected");
    this.reveal(nodeId);
  }

  reveal(nodeId) {
    if (!this.isViewportVisible()) return;
    const rect = this.positions.get(nodeId);
    if (!rect) return;
    this.transform = revealTransform(this.transform, rect, this.viewport.clientWidth, this.viewport.clientHeight);
    this.applyTransform();
    this.scheduleMinimap();
  }

  update(trees) {
    if (!this.isViewportVisible()) this.needsRemeasure = true;
    this.trees = Array.isArray(trees) ? trees : [];
    const nextNodes = new Map();
    const childCounts = new Map();
    for (const tree of this.trees) {
      for (const node of tree.nodes) {
        nextNodes.set(node.id, node);
      }
    }
    // Nodes can arrive before their parent in a tree list: count children after the map is complete.
    childCounts.clear();
    for (const node of nextNodes.values()) {
      if (node.parentId && nextNodes.has(node.parentId) && node.parentId !== node.id) {
        childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1);
      }
    }
    this.childCounts = childCounts;

    // Remove DOM entries for vanished nodes
    for (const [id, entry] of this.nodeEls.entries()) {
      if (!nextNodes.has(id)) {
        entry.el.remove();
        this.nodeEls.delete(id);
        this.sizes.delete(id);
      }
    }
    // A vanished process must not leave a stale manual placement behind, unless the lane is
    // temporarily filtered by source tabs and the card may come back with the same id.
    const laneFiltered = Boolean(this.trees.find((tree) => tree?.lane === PROCESS_LANE)?.filtered);
    for (const id of [...this.placed.keys()]) {
      if (id.startsWith("process:") && !nextNodes.has(id) && !laneFiltered) this.placed.delete(id);
    }

    this.nodeMap = nextNodes;
    if (this.selectedId && !this.nodeMap.has(this.selectedId)) this.selectedId = null;

    // Keep anchors only for current nodes so a removed tree leaves no permanent gap.
    for (const key of [...this.anchors.keys()]) {
      if (!nextNodes.has(key)) this.anchors.delete(key);
    }

    // A drag owns its node while the tree streams in: keep its live spot and never fit mid-drag.
    if (this.dragState) {
      if (!nextNodes.has(this.dragState.nodeId)) {
        this.dragState = null;
        this.clearGuides();
      } else if (this.dragState.moved) {
        const liveRect = this.positions.get(this.dragState.nodeId);
        if (liveRect) this.placed.set(this.dragState.nodeId, { x: liveRect.x, y: liveRect.y });
      }
    }

    // Create or update UML node boxes
    for (const node of nextNodes.values()) {
      let entry = this.nodeEls.get(node.id);
      if (!entry) {
        entry = this.createNodeEntry(node.id, node);
        this.nodeEls.set(node.id, entry);
        this.nodesEl.appendChild(entry.el);
      }
      this.updateNodeEntry(entry, node);
    }

    // Measure actual heights after content updates (fallback to NODE_W/NODE_H)
    for (const [id, entry] of this.nodeEls.entries()) {
      const h = entry.el.offsetHeight;
      const w = entry.el.offsetWidth;
      if (w > 0 && h > 0) this.sizes.set(id, { w, h });
      else if (!this.sizes.has(id)) this.sizes.set(id, { w: NODE_W, h: NODE_H });
    }

    this.layOut();
    this.applyFilterMatch();

    // Not while the user reads a node in the inspector: closing it catches up.
    const hasNodes = nextNodes.size > 0;
    const lane = this.lanes?.[PROCESS_LANE];
    const hasContent = hasNodes || Boolean(lane);
    const nodeKeySig = [...nextNodes.keys()].sort().join(",")
      + (!hasNodes && lane ? `|lane:${lane.state}` : "");
    const visibleNodesChanged = nodeKeySig !== this.lastNodeKeySig;
    const shouldFit = hasContent && this.following && !this.selectedId && !this.dragState
      && (visibleNodesChanged || this.pendingFit || this.isBoundsOutsideViewport());
    this.lastNodeKeySig = nodeKeySig;
    if (shouldFit) this.fit();
  }

  /**
   * The room for nodes at normal size, or undefined while the canvas is hidden. The inspector next to a selected
   * node does not count, so that a click on a node never rearranges the chats.
   */
  currentView() {
    if (this.selectedId && this.lastView) return this.lastView;
    if (!this.isViewportVisible()) return undefined;
    return {
      w: Math.max(NODE_W, this.viewport.clientWidth - PADDING * 2),
      h: Math.max(NODE_H, this.viewport.clientHeight - PADDING * 2),
    };
  }

  layOut() {
    if (!this.isViewportVisible()) this.needsRemeasure = true;
    const view = this.currentView();
    this.lastView = view;
    const laid = computeLayout(
      this.trees,
      this.placed,
      this.sizes,
      this.anchors,
      { view }
    );
    this.positions = laid.positions;
    this.edges = laid.edges;
    this.bounds = laid.bounds;
    this.anchors = laid.anchors;
    this.lanes = laid.lanes ?? {};
    for (const [id, rect] of this.positions.entries()) {
      const entry = this.nodeEls.get(id);
      if (entry) entry.el.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
    }
    this.renderEdges();
    this.renderProcessLaneState();
    this.updateEmptyVisibility();
    this.scheduleMinimap();
  }

  renderProcessLaneState() {
    if (!this.laneStateEl) return;
    const laneTree = this.trees.find((tree) => tree?.lane === PROCESS_LANE);
    const lane = this.lanes?.[PROCESS_LANE];
    const hasSessions = this.trees.some((tree) => (
      tree?.lane !== PROCESS_LANE && Array.isArray(tree?.nodes) && tree.nodes.length > 0
    ));
    // With no sessions and no processes, keep the original empty-canvas panel and its quick presets.
    // A source-filtered lane always shows its own state card instead.
    const show = Boolean(laneTree && lane && lane.empty && (hasSessions || laneTree.filtered));
    this.laneStateVisible = show;
    if (!show) {
      this.laneStateEl.classList.add("hidden");
      return;
    }
    const state = lane.state || laneTree.state || "empty";
    const fallbackMessage = state === "loading"
      ? "Looking for AI processes…"
      : state === "unavailable"
        ? "AI process detection is unavailable right now."
        : "No AI processes detected.";
    this.laneStateEl.dataset.state = state;
    this.laneStateTitle.textContent = state === "loading" ? "AI Processes · refreshing…" : "AI Processes";
    this.laneStateMessage.textContent = laneTree.message || fallbackMessage;
    this.laneStateEl.style.transform = `translate3d(${lane.x}px, ${lane.y}px, 0)`;
    this.laneStateEl.style.width = `${lane.w}px`;
    this.laneStateEl.style.height = `${lane.h}px`;
    this.laneStateEl.classList.remove("hidden");
  }

  updateEmptyVisibility() {
    const hasNodes = this.nodeMap.size > 0;
    this.emptyEl.classList.toggle("hidden", hasNodes || this.laneStateVisible);
    this.minimapEl.classList.toggle("hidden", !this.showMinimap || !hasNodes);
  }

  createNodeEntry(nodeId, node = null) {
    if (node?.kind === "process") return this.createProcessNodeEntry(nodeId);
    const el = document.createElement("div");
    el.setAttribute("role", "button");
    el.tabIndex = 0;
    el.className = "uml-node";
    el.dataset.nodeId = nodeId;

    // Compartment 1: name
    const nameSec = document.createElement("div");
    nameSec.className = "uml-section uml-name";
    const nameTop = document.createElement("div");
    nameTop.className = "uml-name-top";
    const stereotype = document.createElement("div");
    stereotype.className = "uml-stereotype";
    const panelBadge = document.createElement("span");
    panelBadge.className = "uml-panel-badge hidden";
    panelBadge.textContent = "panel";
    const collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.className = "uml-collapse-btn hidden";
    const title = document.createElement("div");
    title.className = "uml-title";
    const subtitle = document.createElement("div");
    subtitle.className = "uml-subtitle hidden";
    nameTop.appendChild(stereotype);
    nameTop.appendChild(panelBadge);
    nameTop.appendChild(collapseBtn);
    const subRow = document.createElement("div");
    subRow.className = "uml-subtitle-row";
    const review = document.createElement("span");
    review.className = "uml-review hidden";
    subRow.appendChild(subtitle);
    subRow.appendChild(review);
    nameSec.appendChild(nameTop);
    nameSec.appendChild(title);
    nameSec.appendChild(subRow);

    // Compartment 2: attributes
    const attrsSec = document.createElement("div");
    attrsSec.className = "uml-section uml-attrs";
    const modelRow = makeAttrRow("model");
    const effortRow = makeAttrRow("effort");
    const accessRow = makeAttrRow("access");
    const folderRow = makeAttrRow("folder");
    attrsSec.appendChild(modelRow.row);
    attrsSec.appendChild(effortRow.row);
    attrsSec.appendChild(accessRow.row);
    attrsSec.appendChild(folderRow.row);

    // Compartment 3: activity
    const actSec = document.createElement("div");
    actSec.className = "uml-section uml-activity";
    const stepLine = document.createElement("div");
    stepLine.className = "uml-step-line";
    const foot = document.createElement("div");
    foot.className = "uml-activity-foot";
    const metrics = document.createElement("span");
    metrics.className = "uml-metrics";
    const status = document.createElement("span");
    status.className = "uml-status";
    const statusIconSlot = document.createElement("span");
    statusIconSlot.className = "icon-slot";
    const statusText = document.createElement("span");
    status.appendChild(statusIconSlot);
    status.appendChild(statusText);
    foot.appendChild(metrics);
    foot.appendChild(status);
    actSec.appendChild(stepLine);
    actSec.appendChild(foot);

    el.appendChild(nameSec);
    el.appendChild(attrsSec);
    el.appendChild(actSec);

    this.bindNodeElement(el, nodeId, collapseBtn);

    return {
      el,
      stereotype,
      title,
      subtitle,
      subRow,
      review,
      modelRow,
      effortRow,
      accessRow,
      folderRow,
      stepLine,
      metrics,
      status,
      statusIconSlot,
      statusText,
      panelBadge,
      collapseBtn,
      lastStatusKey: "",
    };
  }

  /** Pointer, drag, selection, and keyboard behavior shared by session/helper and process cards. */
  bindNodeElement(el, nodeId, collapseBtn = null) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (this.dragState || this.panState) return;
      if (e.target.closest(".uml-collapse-btn")) return;
      e.stopPropagation();
      const rect = this.positions.get(nodeId);
      if (!rect) return;
      this.dragState = {
        nodeId,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        originX: rect.x,
        originY: rect.y,
        moved: false,
      };
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    el.addEventListener("pointermove", (e) => {
      const ds = this.dragState;
      if (!ds || ds.nodeId !== nodeId || e.pointerId !== ds.pointerId) return;
      const dx = e.clientX - ds.startClientX;
      const dy = e.clientY - ds.startClientY;
      if (!ds.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      if (!ds.moved) {
        ds.moved = true;
        this.setFollowing(false);
        el.classList.add("is-dragging");
      }
      let nextX = ds.originX + dx / this.transform.scale;
      let nextY = ds.originY + dy / this.transform.scale;
      if (e.shiftKey) {
        nextX = Math.round(nextX / GRID_STEP) * GRID_STEP;
        nextY = Math.round(nextY / GRID_STEP) * GRID_STEP;
      } else {
        nextX = Math.round(nextX);
        nextY = Math.round(nextY);
      }
      const current = this.positions.get(nodeId);
      const curW = current?.w ?? NODE_W;
      const curH = current?.h ?? NODE_H;
      const aligned = computeAlignmentGuides(
        nodeId,
        { x: nextX, y: nextY, w: curW, h: curH },
        this.positions,
        { threshold: Math.max(4, 7 / this.transform.scale), snap: !e.altKey && !e.shiftKey },
      );
      nextX = aligned.x;
      nextY = aligned.y;
      if (current) {
        current.x = nextX;
        current.y = nextY;
      }
      this.placed.set(nodeId, { x: nextX, y: nextY });
      el.style.transform = `translate3d(${nextX}px, ${nextY}px, 0)`;
      this.renderGuides(aligned.guides);
      this.scheduleEdges();
    });

    const endDrag = (e) => {
      const ds = this.dragState;
      if (!ds || ds.nodeId !== nodeId || e.pointerId !== ds.pointerId) return;
      this.dragState = null;
      this.clearGuides();
      el.classList.remove("is-dragging");
      if (!ds.moved) {
        this.setSelected(nodeId);
        if (this.onSelectNode) this.onSelectNode(nodeId);
      } else {
        this.bounds = computeBounds(this.positions);
        this.scheduleMinimap();
      }
    };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);
    el.addEventListener("lostpointercapture", endDrag);
    el.addEventListener("blur", () => this.clearGuides());

    el.addEventListener("focus", () => {
      if (el.matches(":focus-visible")) this.reveal(nodeId); // reached with the Tab key
    });

    el.addEventListener("dblclick", (e) => {
      if (e.target.closest(".uml-collapse-btn")) return;
      e.preventDefault();
      e.stopPropagation();
      this.setSelected(nodeId);
      this.focusNode(nodeId);
      if (this.onDoubleClickNode) this.onDoubleClickNode(nodeId);
    });

    if (collapseBtn) {
      collapseBtn.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
      });
      collapseBtn.addEventListener("dblclick", (e) => {
        e.stopPropagation();
      });
      collapseBtn.addEventListener("keydown", (e) => {
        // Keep Enter/Space from bubbling to the node selection handler; the button's
        // native activation still fires its click handler and toggles collapse.
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      });
      collapseBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.onToggleCollapse) this.onToggleCollapse(nodeId);
      });
    }

    // Keyboard: arrows move focused node, Enter opens inspector
    el.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 50 : 10;
        const rect = this.positions.get(nodeId);
        if (!rect) return;
        this.setFollowing(false);
        if (e.key === "ArrowLeft") rect.x -= step;
        if (e.key === "ArrowRight") rect.x += step;
        if (e.key === "ArrowUp") rect.y -= step;
        if (e.key === "ArrowDown") rect.y += step;
        this.placed.set(nodeId, { x: rect.x, y: rect.y });
        el.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
        this.bounds = computeBounds(this.positions);
        this.scheduleEdges();
        this.scheduleMinimap();
        const aligned = computeAlignmentGuides(nodeId, rect, this.positions, { threshold: 2, snap: false });
        this.renderGuides(aligned.guides);
        this.guideHideTimer = setTimeout(() => this.clearGuides(), 800);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.setSelected(nodeId);
        if (this.onSelectNode) this.onSelectNode(nodeId);
      }
    });
  }

  createProcessNodeEntry(nodeId) {
    const el = document.createElement("div");
    el.setAttribute("role", "button");
    el.tabIndex = 0;
    el.className = "uml-node uml-process-node";
    el.dataset.nodeId = nodeId;
    el.dataset.kind = "process";

    const nameSec = document.createElement("div");
    nameSec.className = "uml-section uml-name";
    const nameTop = document.createElement("div");
    nameTop.className = "uml-name-top";
    const stereotype = document.createElement("div");
    stereotype.className = "uml-stereotype";
    const provenance = document.createElement("span");
    provenance.className = "uml-provenance";
    nameTop.appendChild(stereotype);
    nameTop.appendChild(provenance);
    const title = document.createElement("div");
    title.className = "uml-title";
    const subtitle = document.createElement("div");
    subtitle.className = "uml-subtitle";
    nameSec.appendChild(nameTop);
    nameSec.appendChild(title);
    nameSec.appendChild(subtitle);

    const actSec = document.createElement("div");
    actSec.className = "uml-section uml-activity";
    const stepLine = document.createElement("div");
    stepLine.className = "uml-step-line uml-process-desc";
    const foot = document.createElement("div");
    foot.className = "uml-activity-foot";
    const metrics = document.createElement("span");
    metrics.className = "uml-metrics";
    const status = document.createElement("span");
    status.className = "uml-status";
    const statusIconSlot = document.createElement("span");
    statusIconSlot.className = "icon-slot";
    const statusText = document.createElement("span");
    status.appendChild(statusIconSlot);
    status.appendChild(statusText);
    foot.appendChild(metrics);
    foot.appendChild(status);
    actSec.appendChild(stepLine);
    actSec.appendChild(foot);

    el.appendChild(nameSec);
    el.appendChild(actSec);
    this.bindNodeElement(el, nodeId);
    return {
      el,
      stereotype,
      provenance,
      title,
      subtitle,
      stepLine,
      metrics,
      status,
      statusIconSlot,
      statusText,
      lastStatusKey: "",
    };
  }

  updateNodeEntry(entry, node) {
    if (node.kind === "process") {
      this.updateProcessNodeEntry(entry, node);
      return;
    }
    entry.el.dataset.role = node.role;
    entry.el.classList.toggle("is-selected", node.id === this.selectedId);
    entry.el.classList.toggle("is-finished", !node.running && node.kind === "call");
    entry.el.classList.toggle("is-failed", node.status === "failed");
    entry.el.classList.toggle("is-timeout", node.status === "timeout");
    const review = node.reviewLabel || "";
    entry.el.setAttribute("aria-label", `${roleLabel(node.role)} ${node.title}, ${node.statusText}${review ? `, ${review}` : ""}`);
    if (entry.review.textContent !== review) {
      entry.review.textContent = review;
      entry.review.title = review;
    }
    entry.review.classList.toggle("hidden", !review);
    entry.review.classList.toggle("is-warning", /missing|skipped/.test(review));

    const stereo = `«${roleLabel(node.role)}»`;
    if (entry.stereotype.textContent !== stereo) entry.stereotype.textContent = stereo;
    if (entry.title.textContent !== node.title) {
      entry.title.textContent = node.title;
      entry.title.title = node.title;
    }

    const isPanel = node.subtitle === "panel";
    entry.panelBadge.classList.toggle("hidden", !isPanel);
    if (node.subtitle && !isPanel) {
      entry.subtitle.classList.remove("hidden");
      const subtitle = [node.subtitle, node.program].filter(Boolean).join(" · ");
      if (entry.subtitle.textContent !== subtitle) {
        entry.subtitle.textContent = subtitle;
        entry.subtitle.title = subtitle;
      }
    } else {
      entry.subtitle.classList.add("hidden");
    }
    entry.subRow.classList.toggle("hidden", !review && (isPanel || !node.subtitle));

    const childCount = this.childCounts.get(node.id) ?? 0;
    const collapsed = Boolean(node.collapsed);
    const hasChildren = collapsed || childCount > 0;
    entry.collapseBtn.classList.toggle("hidden", !hasChildren);
    if (hasChildren) {
      const label = collapsed ? `▸ +${node.hiddenChildrenCount ?? 0}` : "▾";
      if (entry.collapseBtn.textContent !== label) entry.collapseBtn.textContent = label;
      const title = collapsed
        ? `Expand ${node.hiddenChildrenCount ?? 0} hidden ${(node.hiddenChildrenCount ?? 0) === 1 ? "helper" : "helpers"}`
        : `Collapse ${childCount} ${childCount === 1 ? "helper" : "helpers"}`;
      entry.collapseBtn.title = title;
      entry.collapseBtn.setAttribute("aria-label", title);
      entry.collapseBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    }

    const setRow = (rowObj, value, tooltip) => {
      if (value) {
        rowObj.row.classList.remove("hidden");
        if (rowObj.val.textContent !== value) rowObj.val.textContent = value;
        rowObj.val.title = tooltip || value;
      } else {
        rowObj.row.classList.add("hidden");
      }
    };
    setRow(entry.modelRow, node.model);
    setRow(entry.effortRow, node.effort);
    setRow(entry.accessRow, node.access);
    setRow(entry.folderRow, node.folder, node.folderFull || node.folder);

    if (entry.stepLine.textContent !== node.doing) {
      entry.stepLine.textContent = node.doing;
      entry.stepLine.title = node.doing;
    }

    const elapsed = node.startedAt ? formatElapsed(node.startedAt, node.endedAt) : "";
    const metricText = elapsed ? `${node.stepsLabel} · ${elapsed}` : node.stepsLabel;
    if (entry.metrics.textContent !== metricText) entry.metrics.textContent = metricText;

    const statusCls = `uml-status is-${node.status}`;
    if (entry.status.className !== statusCls) entry.status.className = statusCls;
    if (entry.statusText.textContent !== node.statusText) entry.statusText.textContent = node.statusText;
    if (entry.lastStatusKey !== node.status) {
      entry.lastStatusKey = node.status;
      entry.statusIconSlot.textContent = "";
      entry.statusIconSlot.appendChild(createIcon(`status-${node.status}`));
    }
  }

  updateProcessNodeEntry(entry, node) {
    entry.el.dataset.role = node.role;
    entry.el.dataset.kind = "process";
    entry.el.dataset.source = node.source || "unknown";
    entry.el.classList.toggle("is-selected", node.id === this.selectedId);
    entry.el.classList.toggle("is-finished", false);
    entry.el.classList.toggle("is-failed", false);
    entry.el.classList.toggle("is-timeout", false);
    entry.el.classList.toggle("is-refreshing", Boolean(node.refreshing));
    const provenance = node.provenance || "";
    const subtitle = node.subtitle || "";
    const linkText = node.linkText || "";
    entry.el.setAttribute(
      "aria-label",
      [`${roleLabel(node.role)} ${node.title}`, provenance, subtitle, linkText, node.statusText].filter(Boolean).join(", ")
    );

    const stereo = `«${roleLabel(node.role)}»`;
    if (entry.stereotype.textContent !== stereo) entry.stereotype.textContent = stereo;
    const provenanceClass = `uml-provenance is-${node.source || "unknown"}`;
    if (entry.provenance.className !== provenanceClass) entry.provenance.className = provenanceClass;
    if (entry.provenance.textContent !== provenance) entry.provenance.textContent = provenance;
    if (entry.title.textContent !== node.title) {
      entry.title.textContent = node.title;
      entry.title.title = node.title;
    }
    if (entry.subtitle.textContent !== subtitle) {
      entry.subtitle.textContent = subtitle;
      entry.subtitle.title = subtitle;
    }
    const description = node.description || "";
    if (entry.stepLine.textContent !== description) {
      entry.stepLine.textContent = description;
      entry.stepLine.title = description;
    }
    const metricText = node.refreshing ? "Refreshing…" : linkText;
    if (entry.metrics.textContent !== metricText) {
      entry.metrics.textContent = metricText;
      entry.metrics.title = metricText;
    }
    entry.metrics.classList.toggle("is-refreshing", Boolean(node.refreshing));

    const statusCls = `uml-status is-${node.status}`;
    if (entry.status.className !== statusCls) entry.status.className = statusCls;
    if (entry.statusText.textContent !== node.statusText) entry.statusText.textContent = node.statusText;
    if (entry.lastStatusKey !== node.status) {
      entry.lastStatusKey = node.status;
      entry.statusIconSlot.textContent = "";
      entry.statusIconSlot.appendChild(createIcon(`status-${node.status}`));
    }
  }

  tickTimers() {
    for (const [id, entry] of this.nodeEls.entries()) {
      const node = this.nodeMap.get(id);
      if (!node || !node.running || !node.startedAt) continue;
      const elapsed = formatElapsed(node.startedAt, null);
      const metricText = `${node.stepsLabel} · ${elapsed}`;
      if (entry.metrics.textContent !== metricText) entry.metrics.textContent = metricText;
    }
  }

  scheduleEdges() {
    if (this.rafEdges !== null) return;
    this.rafEdges = requestAnimationFrame(() => {
      this.rafEdges = null;
      this.edges = computeEdges(this.trees, this.positions);
      this.renderEdges();
    });
  }

  renderEdges() {
    const activeKeys = new Set();
    for (const edge of this.edges) {
      activeKeys.add(edge.key);
      let entry = this.edgeEls.get(edge.key);
      if (!entry) {
        const isLink = edge.kind === "link";
        const path = createSvgEl("path", { class: isLink ? "edge-path is-link" : "edge-path" });
        const arrow = createSvgEl("path", { class: "edge-arrow" });
        (isLink ? this.linkLayer : this.edgeLayer).append(path, arrow);
        entry = { path, arrow };
        this.edgeEls.set(edge.key, entry);
      }
      entry.path.setAttribute("d", edge.d);
      entry.arrow.setAttribute("d", edge.arrow);
      if (edge.kind === "link") {
        entry.path.classList.toggle("is-selected", [edge.parentId, edge.childId].includes(this.selectedId));
        continue;
      }
      if (entry.running !== edge.running) {
        entry.running = edge.running;
        entry.path.classList.toggle("is-running", edge.running);
        entry.arrow.classList.toggle("is-running", edge.running);
        // Lines share the trunk: running ones are drawn last so that they stay visible there.
        if (edge.running) {
          this.edgeLayer.append(entry.path, entry.arrow);
          // The same start time keeps the dashes of all lines on one trunk together.
          for (const animation of entry.path.getAnimations()) animation.startTime = 0;
        } else {
          this.edgeLayer.prepend(entry.path, entry.arrow);
        }
      }
    }
    for (const [key, entry] of this.edgeEls.entries()) {
      if (!activeKeys.has(key)) {
        entry.path.remove();
        entry.arrow.remove();
        this.edgeEls.delete(key);
      }
    }
  }

  scheduleMinimap() {
    if (!this.showMinimap || this.rafMinimap !== null) return;
    this.rafMinimap = requestAnimationFrame(() => {
      this.rafMinimap = null;
      this.renderMinimap();
    });
  }

  renderMinimap() {
    if (!this.showMinimap || this.positions.size === 0) return;
    const mapW = 168;
    const mapH = 112;
    const pad = 10;
    const b = this.getFitBounds();
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    const vLeft = -this.transform.x / this.transform.scale;
    const vTop = -this.transform.y / this.transform.scale;
    const vRight = vLeft + viewW / this.transform.scale;
    const vBottom = vTop + viewH / this.transform.scale;

    const minX = Math.min(b.minX, vLeft) - 40;
    const minY = Math.min(b.minY, vTop) - 40;
    const maxX = Math.max(b.maxX, vRight) + 40;
    const maxY = Math.max(b.maxY, vBottom) + 40;
    const worldW = Math.max(1, maxX - minX);
    const worldH = Math.max(1, maxY - minY);
    const mapScale = Math.min((mapW - pad * 2) / worldW, (mapH - pad * 2) / worldH);
    const offsetX = (mapW - worldW * mapScale) / 2;
    const offsetY = (mapH - worldH * mapScale) / 2;

    this.minimapMeta = { minX, minY, mapScale, offsetX, offsetY };
    this.minimapSvg.setAttribute("viewBox", `0 0 ${mapW} ${mapH}`);
    this.minimapSvg.textContent = "";

    for (const [id, rect] of this.positions.entries()) {
      const node = this.nodeMap.get(id);
      const minimapClass = [
        "minimap-node",
        node?.running ? "is-running" : "",
        node?.kind === "process" ? "is-process" : "",
        node?.kind === "process" && node?.source ? `is-${node.source}` : "",
      ].filter(Boolean).join(" ");
      const rEl = createSvgEl("rect", {
        x: offsetX + (rect.x - minX) * mapScale,
        y: offsetY + (rect.y - minY) * mapScale,
        width: Math.max(3, rect.w * mapScale),
        height: Math.max(2, rect.h * mapScale),
        rx: 1.5,
        class: minimapClass,
      });
      this.minimapSvg.appendChild(rEl);
    }

    const vpEl = createSvgEl("rect", {
      x: offsetX + (vLeft - minX) * mapScale,
      y: offsetY + (vTop - minY) * mapScale,
      width: Math.max(6, (vRight - vLeft) * mapScale),
      height: Math.max(6, (vBottom - vTop) * mapScale),
      rx: 1.5,
      class: "minimap-viewport",
    });
    this.minimapSvg.appendChild(vpEl);
  }

  fit() {
    this.setFollowing(true);
    if (!this.isViewportVisible()) {
      this.pendingFit = true;
      return;
    }
    this.pendingFit = false;
    const fitBounds = this.getFitBounds();
    this.fittedBounds = JSON.stringify(fitBounds);
    this.fitTo(fitBounds);
  }

  /** Show these bounds in the part of the view that the filter bar, the minimap and the status bar leave free. */
  fitTo(bounds) {
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    const top = this.filterBar ? Math.min(this.filterBar.offsetTop + this.filterBar.offsetHeight, viewH / 2) : 0;
    const nodes = [...this.positions.values()];
    const lane = this.lanes?.[PROCESS_LANE];
    if (lane?.empty) nodes.push(lane);
    const covers = [this.minimapEl, this.hudEl]
      .filter((el) => el.offsetWidth > 0)
      .map((el) => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight }));
    this.transform = fitAroundCovers(bounds, nodes, viewW, viewH, top, covers);
    this.applyTransform();
    this.scheduleMinimap();
  }

  /** Node bounds plus the empty lane state card, so fit and the minimap show loading/empty lanes. */
  getFitBounds() {
    const nodeBounds = this.bounds;
    const lane = this.lanes?.[PROCESS_LANE];
    if (!lane || !lane.empty || !(lane.w > 0) || !(lane.h > 0)) return nodeBounds;
    if (!(nodeBounds.w > 0) || !(nodeBounds.h > 0)) {
      return {
        x: lane.x,
        y: lane.y,
        w: lane.w,
        h: lane.h,
        minX: lane.x,
        minY: lane.y,
        maxX: lane.x + lane.w,
        maxY: lane.y + lane.h,
      };
    }
    const minX = Math.min(nodeBounds.minX, lane.x);
    const minY = Math.min(nodeBounds.minY, lane.y);
    const maxX = Math.max(nodeBounds.maxX, lane.x + lane.w);
    const maxY = Math.max(nodeBounds.maxY, lane.y + lane.h);
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, minX, minY, maxX, maxY };
  }

  centerOnTree(sessionKey) {
    if (!this.isViewportVisible()) return;
    const tree = this.trees.find((t) => t.key === sessionKey);
    if (!tree) return;
    const subset = new Map();
    for (const node of tree.nodes) {
      const r = this.positions.get(node.id);
      if (r) subset.set(node.id, r);
    }
    if (subset.size === 0) return;
    this.setFollowing(false);
    const b = computeBounds(subset);
    this.fitTo(b);
  }

  /** Fit the whole process lane, including its empty-state card when no processes exist. */
  focusProcessLane() {
    if (!this.isViewportVisible()) return false;
    const laneTree = this.trees.find((tree) => tree?.lane === PROCESS_LANE);
    if (!laneTree) return false;
    const subset = new Map();
    for (const node of laneTree.nodes ?? []) {
      const rect = this.positions.get(node.id);
      if (rect) subset.set(node.id, rect);
    }
    let laneBounds;
    if (subset.size > 0) {
      laneBounds = computeBounds(subset);
    } else {
      const lane = this.lanes?.[PROCESS_LANE];
      if (!lane || !(lane.w > 0) || !(lane.h > 0)) return false;
      laneBounds = {
        x: lane.x,
        y: lane.y,
        w: lane.w,
        h: lane.h,
        minX: lane.x,
        minY: lane.y,
        maxX: lane.x + lane.w,
        maxY: lane.y + lane.h,
      };
    }
    this.setFollowing(false);
    this.fitTo(laneBounds);
    return true;
  }

  autoArrange() {
    this.placed.clear();
    this.anchors.clear();
    this.clearGuides();
    this.layOut();
    this.fit();
  }

  zoomBy(factor) {
    if (!this.isViewportVisible()) return;
    this.setFollowing(false);
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    const next = clampScale(this.transform.scale * factor);
    this.transform = zoomAtPoint(this.transform, next, viewW / 2, viewH / 2);
    this.applyTransform();
    this.scheduleMinimap();
  }

  /** Reset zoom to 100% around the center of the viewport. */
  resetZoom() {
    if (!this.isViewportVisible()) return;
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    this.setFollowing(false);
    this.transform = zoomAtPoint(this.transform, 1, viewW / 2, viewH / 2);
    this.applyTransform();
    this.scheduleMinimap();
  }

  /** Forget a dragged position and put the node back where the layout wants it. */
  resetNodePosition(nodeId) {
    this.clearGuides();
    const hadPlacement = this.placed.delete(nodeId);
    this.layOut();
    if (this.onResetPosition) this.onResetPosition(nodeId);
    return hadPlacement;
  }

  /** Center the viewport on one node without changing the zoom level. */
  focusNode(nodeId) {
    if (!this.isViewportVisible()) return;
    const rect = this.positions.get(nodeId);
    if (!rect) return;
    this.setFollowing(false);
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    this.transform = {
      x: viewW / 2 - (rect.x + rect.w / 2) * this.transform.scale,
      y: viewH / 2 - (rect.y + rect.h / 2) * this.transform.scale,
      scale: this.transform.scale,
    };
    this.applyTransform();
    this.scheduleMinimap();
  }

  /** Move keyboard focus to a node's DOM element. */
  focusNodeElement(nodeId) {
    const entry = this.nodeEls.get(nodeId);
    if (!entry) return false;
    entry.el.focus();
    return true;
  }

  isBoundsOutsideViewport() {
    if (!this.isViewportVisible()) return false;
    const viewW = this.viewport.clientWidth;
    const viewH = this.viewport.clientHeight;
    const { x, y, scale } = this.transform;
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    const margin = 16 / safeScale;
    const left = -x / safeScale;
    const top = -y / safeScale;
    const right = left + viewW / safeScale;
    const bottom = top + viewH / safeScale;
    const b = this.getFitBounds();
    if (!(b.w > 0) || !(b.h > 0)) return false;
    return b.minX < left + margin
      || b.minY < top + margin
      || b.maxX > right - margin
      || b.maxY > bottom - margin;
  }
}
