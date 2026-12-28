// Interactive SVG/HTML canvas for the Harness Hub UML node trees.
// Uses incremental DOM updates, transform positioning, pointer capture, and requestAnimationFrame.
import {
  FIT_MIN_SCALE,
  NODE_H,
  NODE_W,
  PADDING,
  clampScale,
  computeAlignmentGuides,
  computeEdges,
  computeFitTransform,
  computeLayout,
  revealTransform,
  zoomAtPoint,
} from "./layout.js";
import { CLOSED_CARDS_TEXT, createCardMarks } from "./cards.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const DRAG_THRESHOLD_PX = 5;
const GRID_STEP = 20;
const OVERLAYS = ".minimap, #empty-presets"; // on top of the canvas, with controls of their own

export function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/**
 * A subclass must supply createNodeEntry(nodeId), updateNodeEntry(entry, node) and showMarks(entry, nodeId) to build,
 * fill and mark the card DOM that update() manages.
 */
export class CanvasController {
  constructor({
    viewport,
    worldEl,
    edgesSvg,
    nodesEl,
    guidesSvg,
    emptyEl,
    minimapEl,
    minimapSvg,
    zoomLabel,
    onSelectNode,
    onResetPosition,
    onDoubleClickNode,
    onToggleCollapse,
    onFollowChange,
    onOpenMenu,
    marks = createCardMarks(),
  }) {
    this.viewport = viewport;
    this.worldEl = worldEl;
    this.edgesSvg = edgesSvg;
    this.nodesEl = nodesEl;
    this.emptyEl = emptyEl;
    this.emptyTitleEl = emptyEl.querySelector(".empty-title");
    this.emptyBodyEl = emptyEl.querySelector(".empty-body");
    this.emptyText = { title: this.emptyTitleEl.textContent, body: this.emptyBodyEl.textContent };
    this.minimapEl = minimapEl;
    this.minimapSvg = minimapSvg;
    this.zoomLabel = zoomLabel;
    this.onSelectNode = onSelectNode;
    this.onResetPosition = onResetPosition;
    this.onDoubleClickNode = onDoubleClickNode;
    this.onToggleCollapse = onToggleCollapse;
    this.onFollowChange = onFollowChange;
    this.onOpenMenu = onOpenMenu;
    this.marks = marks;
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
    this.lastView = undefined;

    this.selectedId = null;
    this.following = true; // keep the whole tree in view until the user moves the view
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

    this.bindEvents();
    this.applyTransform();
    new ResizeObserver(() => {
      if (!this.isViewportVisible()) return;
      const view = this.currentView();
      const hasContent = this.nodeMap.size > 0;
      if (this.needsRemeasure && hasContent) {
        this.needsRemeasure = false;
        this.layOut();
      } else if (!this.dragState && hasContent && (view?.w !== this.lastView?.w || view?.h !== this.lastView?.h)) {
        this.layOut();
      }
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
      if (this.following && !this.selectedId && !this.dragState && this.nodeMap.size > 0 && this.isViewportVisible()) this.fit();
    });
    corners.observe(this.minimapEl);
  }

  bindEvents() {
    // Wheel: non-passive so preventDefault works for pan and Ctrl+wheel zoom.
    this.viewport.addEventListener("wheel", (e) => {
      if (this.dragState || this.positions.size === 0) return;
      if (e.target.closest("#empty-presets")) return;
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
      if (e.target.closest(`.uml-node, ${OVERLAYS}`)) return;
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

    this.viewport.addEventListener("contextmenu", (e) => {
      if (!this.onOpenMenu || e.target.closest(OVERLAYS)) return;
      e.preventDefault();
      if (this.dragState?.moved || this.panState?.moved) return;
      this.dragState = null; // on a Mac, Ctrl and a click open the menu and also press the card
      this.panState = null;
      if (e.button !== 2 && !e.ctrlKey) this.openMenuBeside(e.target); // the menu key, wherever the pointer is
      else this.onOpenMenu(e.target.closest(".uml-node")?.dataset.nodeId ?? null, { x: e.clientX, y: e.clientY }, false);
    });
    this.viewport.addEventListener("keydown", (e) => {
      if (e.key !== "F10" || !e.shiftKey || !this.onOpenMenu || e.target.closest(OVERLAYS)) return;
      e.preventDefault();
      this.openMenuBeside(e.target);
    });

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
    this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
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

  openMenuBeside(target) {
    const el = target.closest(".uml-node");
    const rect = (el ?? this.viewport).getBoundingClientRect();
    this.onOpenMenu(el?.dataset.nodeId ?? null, { x: rect.left + 24, y: rect.top + 24 }, true);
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

  /** Highlight this Set of ids and dim every other box; pass null to clear the filter. */
  setFilterMatch(matchingIds) {
    this.filterMatch = matchingIds;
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

    this.nodeMap = nextNodes;
    // A program from the sidebar has no card, but the Inspector is open next to the canvas all the same.
    if (this.selectedId && !this.nodeMap.has(this.selectedId) && !this.selectedId.startsWith("process:")) this.selectedId = null;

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
        entry = this.createNodeEntry(node.id);
        this.nodeEls.set(node.id, entry);
        this.nodesEl.appendChild(entry.el);
      }
      this.updateNodeEntry(entry, node);
      this.showMarks(entry, node.id);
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
    const nodeKeySig = [...nextNodes.keys()].sort().join(",");
    const visibleNodesChanged = nodeKeySig !== this.lastNodeKeySig;
    const shouldFit = nextNodes.size > 0 && this.following && !this.selectedId && !this.dragState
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
    const laid = computeLayout(this.trees, this.placed, this.sizes, this.anchors, { view });
    this.positions = laid.positions;
    this.edges = laid.edges;
    this.bounds = laid.bounds;
    this.anchors = laid.anchors;
    for (const [id, rect] of this.positions.entries()) {
      const entry = this.nodeEls.get(id);
      if (entry) entry.el.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
    }
    this.renderEdges();
    this.updateEmptyVisibility();
    this.scheduleMinimap();
  }

  updateEmptyVisibility() {
    const hasNodes = this.nodeMap.size > 0;
    this.emptyEl.classList.toggle("hidden", hasNodes);
    const hasClosedCards = this.marks.closed.size > 0;
    const { title, body } = hasClosedCards ? CLOSED_CARDS_TEXT : this.emptyText;
    this.emptyTitleEl.textContent = title;
    this.emptyBodyEl.textContent = body;
    this.emptyEl.querySelector("#empty-presets").classList.toggle("hidden", hasClosedCards);
    this.minimapEl.classList.toggle("hidden", !this.showMinimap || !hasNodes);
  }

  /** Pointer, drag, selection, and keyboard behavior of a card. */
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
        this.layOut();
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
        this.layOut();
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
        const path = createSvgEl("path", { class: "edge-path" });
        this.edgesSvg.append(path);
        entry = { path };
        this.edgeEls.set(edge.key, entry);
      }
      entry.path.setAttribute("d", edge.d);
      if (entry.running !== edge.running) {
        entry.running = edge.running;
        entry.path.classList.toggle("is-running", edge.running);
        // Lines share the trunk: running ones are drawn last so that they stay visible there.
        if (edge.running) {
          this.edgesSvg.append(entry.path);
          // The same start time keeps the dashes of all lines on one trunk together.
          for (const animation of entry.path.getAnimations()) animation.startTime = 0;
        } else {
          this.edgesSvg.prepend(entry.path);
        }
      }
    }
    for (const [key, entry] of this.edgeEls.entries()) {
      if (!activeKeys.has(key)) {
        entry.path.remove();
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
    const b = this.bounds;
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
      const rEl = createSvgEl("rect", {
        x: offsetX + (rect.x - minX) * mapScale,
        y: offsetY + (rect.y - minY) * mapScale,
        width: Math.max(3, rect.w * mapScale),
        height: Math.max(2, rect.h * mapScale),
        rx: 1.5,
        class: this.nodeMap.get(id)?.running ? "minimap-node is-running" : "minimap-node",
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
    const viewW = this.viewport.clientWidth || 800;
    const viewH = this.viewport.clientHeight || 600;
    this.transform = computeFitTransform(this.bounds, viewW, viewH, { minScale: FIT_MIN_SCALE });
    this.applyTransform();
    this.scheduleMinimap();
  }

  autoArrange() {
    for (const id of [...this.placed.keys()]) if (!this.marks.pinned.has(id)) this.placed.delete(id);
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

  /** Holds a node where it is now, as if the user had dragged it there. */
  holdNode(nodeId) {
    const rect = this.positions.get(nodeId);
    if (rect) this.placed.set(nodeId, { x: rect.x, y: rect.y });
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
    const b = this.bounds;
    if (!(b.w > 0) || !(b.h > 0)) return false;
    return b.minX < left + margin
      || b.minY < top + margin
      || b.maxX > right - margin
      || b.maxY > bottom - margin;
  }
}
