// Pure tree layout, edge routing, bounds, and zoom/fit math for the Harness Hub canvas.
// No DOM access so it runs directly in node --test.

export const NODE_W = 248;
export const NODE_H = 148;
export const COL_GAP = 32;
export const ROW_GAP = 64;
export const TREE_GAP = 84;
export const PADDING = 48;
export const MIN_SCALE = 0.25;
export const MAX_SCALE = 2.0;
/** Automatic fit may zoom out further than manual zoom for large process lanes. */
export const FIT_MIN_SCALE = 0.04;
export const PROCESS_LANE = "processes";
export const PROCESS_LANE_DEFAULT_WIDTH = NODE_W * 4 + COL_GAP * 3;
export const PROCESS_LANE_MAX_WIDTH = NODE_W * 6 + COL_GAP * 5;
export const PROCESS_LANE_STATE_W = NODE_W * 2 + COL_GAP;
export const PROCESS_LANE_STATE_H = 96;

const CORNER_R = 8;
const BAR_OFFSET = 28;
const BAR_DROP = ROW_GAP - BAR_OFFSET; // from the bar above a helper down to the helper
const ROUTE_CLEAR = COL_GAP / 2; // the middle of the gap between two nodes
const LINK_INSET = 24; // a process line leaves and enters near the left corner, clear of the lines between helpers
const LINK_BAR = 14;
const LINK_STEP = 8; // between the bars of process lines side by side
/** The view to arrange chats and helpers for while the real one is unknown. */
const DEFAULT_VIEW = Object.freeze({ w: NODE_W * 6 + COL_GAP * 5, h: 960 });
/** An arrangement stays until another one shows everything this much larger, so growing chats do not jump around. */
const REARRANGE_GAIN = 1.2;

/** Room between a node and a box in a corner of the canvas. */
const COVER_GAP = 12;
/** A fit never gets smaller than this share of the plain one to keep a node clear of such a box. */
const COVER_MIN_SHARE = 0.5;

function lookup(mapOrObj, key) {
  if (!mapOrObj) return undefined;
  if (typeof mapOrObj.get === "function") return mapOrObj.get(key);
  return Object.hasOwn(mapOrObj, key) ? mapOrObj[key] : undefined;
}

function getSize(sizes, id) {
  const s = lookup(sizes, id);
  const w = Number.isFinite(s?.w) && s.w > 0 ? s.w : NODE_W;
  const h = Number.isFinite(s?.h) && s.h > 0 ? s.h : NODE_H;
  return { w, h };
}

function buildChildrenMap(nodes) {
  const byId = new Map();
  const children = new Map();
  for (const node of nodes) {
    byId.set(node.id, node);
    children.set(node.id, []);
  }
  for (const node of nodes) {
    if (node.parentId && byId.has(node.parentId) && node.parentId !== node.id) {
      children.get(node.parentId).push(node.id);
    }
  }
  return { byId, children };
}

/** Build an SVG path string with rounded quadratic Bezier corners through orthogonal points. */
export function roundedOrthPath(points, radius = CORNER_R) {
  if (!Array.isArray(points) || points.length === 0) return "";
  // Drop consecutive duplicates and collinear mid-points.
  const pts = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.abs(prev.x - p.x) < 0.1 && Math.abs(prev.y - p.y) < 0.1) continue;
    pts.push({ x: p.x, y: p.y });
  }
  if (pts.length === 1) return `M ${r(pts[0].x)} ${r(pts[0].y)}`;
  const clean = [pts[0]];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const a = clean[clean.length - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const sameX = Math.abs(a.x - b.x) < 0.1 && Math.abs(b.x - c.x) < 0.1;
    const sameY = Math.abs(a.y - b.y) < 0.1 && Math.abs(b.y - c.y) < 0.1;
    if (!sameX && !sameY) clean.push(b);
  }
  clean.push(pts[pts.length - 1]);
  if (clean.length === 2) {
    return `M ${r(clean[0].x)} ${r(clean[0].y)} L ${r(clean[1].x)} ${r(clean[1].y)}`;
  }

  let d = `M ${r(clean[0].x)} ${r(clean[0].y)}`;
  for (let i = 1; i < clean.length - 1; i += 1) {
    const prev = clean[i - 1];
    const curr = clean[i];
    const next = clean[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const rad = Math.min(radius, d1 / 2, d2 / 2);
    if (rad < 0.5) {
      d += ` L ${r(curr.x)} ${r(curr.y)}`;
      continue;
    }
    const p1x = curr.x - ((curr.x - prev.x) / d1) * rad;
    const p1y = curr.y - ((curr.y - prev.y) / d1) * rad;
    const p2x = curr.x + ((next.x - curr.x) / d2) * rad;
    const p2y = curr.y + ((next.y - curr.y) / d2) * rad;
    d += ` L ${r(p1x)} ${r(p1y)} Q ${r(curr.x)} ${r(curr.y)} ${r(p2x)} ${r(p2y)}`;
  }
  const last = clean[clean.length - 1];
  d += ` L ${r(last.x)} ${r(last.y)}`;
  return d;
}

function r(n) {
  return Math.round(n * 10) / 10;
}

/** Whether a line segment from p1 to p2 intersects the interior of a rectangle. */
export function segmentIntersectsRect(p1, p2, rect, margin = 1) {
  const left = rect.x + margin;
  const right = rect.x + rect.w - margin;
  const top = rect.y + margin;
  const bottom = rect.y + rect.h - margin;
  if (left >= right || top >= bottom) return false;

  const minX = Math.min(p1.x, p2.x);
  const maxX = Math.max(p1.x, p2.x);
  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);

  if (Math.abs(p1.y - p2.y) < 0.1) {
    // horizontal
    return p1.y > top && p1.y < bottom && maxX > left && minX < right;
  }
  if (Math.abs(p1.x - p2.x) < 0.1) {
    // vertical
    return p1.x > left && p1.x < right && maxY > top && minY < bottom;
  }
  // general AABB fallback (coarse)
  return maxX > left && minX < right && maxY > top && minY < bottom;
}

function pathHitsRect(points, rect) {
  for (let i = 0; i < points.length - 1; i += 1) {
    if (segmentIntersectsRect(points[i], points[i + 1], rect, 1)) return true;
  }
  return false;
}

function hitsAny(points, rects) {
  return rects.some((rect) => pathHitsRect(points, rect));
}

/** Route an edge to a child below its parent, and share the trunk and the bar with its siblings. */
function routeDown(parentRect, childRect, obstacles) {
  const start = { x: parentRect.x + parentRect.w / 2, y: parentRect.y + parentRect.h };
  const end = { x: childRect.x + childRect.w / 2, y: childRect.y };
  return routeBetween(start, end, BAR_OFFSET, BAR_DROP, obstacles);
}

/** Route the line from a chat or helper to the process that runs it. `index` keeps the bars of several lines apart. */
function routeLink(nodeRect, processRect, index, obstacles) {
  if (processRect.y < nodeRect.y + nodeRect.h + 16) return routeFreeEdge(nodeRect, processRect, obstacles);
  const start = { x: nodeRect.x + LINK_INSET, y: nodeRect.y + nodeRect.h };
  const end = { x: processRect.x + LINK_INSET, y: processRect.y };
  return routeBetween(start, end, LINK_BAR, LINK_BAR + (index % 5) * LINK_STEP, obstacles);
}

/**
 * Down from the start, along a bar, down to the end. When another node is in the way, go down through a
 * free gap beside one of the nodes instead.
 */
function routeBetween({ x: px, y: py }, { x: cx, y: cy }, highOffset, lowOffset, obstacles) {
  const half = (cy - py) / 2;
  const highBar = py + Math.min(highOffset, half);
  const lowBar = cy - Math.min(lowOffset, half);
  const via = (barY) => [{ x: px, y: py }, { x: px, y: barY }, { x: cx, y: barY }, { x: cx, y: cy }];

  const direct = via(lowBar);
  if (!hitsAny(direct, obstacles)) return direct;
  const early = via(highBar);
  if (!hitsAny(early, obstacles)) return early;

  const gaps = obstacles.flatMap((rect) => [rect.x - ROUTE_CLEAR, rect.x + rect.w + ROUTE_CLEAR]);
  const detour = (x) => Math.abs(x - px) + Math.abs(x - cx);
  gaps.sort((a, b) => detour(a) - detour(b));
  for (const x of gaps) {
    const points = [
      { x: px, y: py }, { x: px, y: highBar }, { x, y: highBar },
      { x, y: lowBar }, { x: cx, y: lowBar }, { x: cx, y: cy },
    ];
    if (!hitsAny(points, obstacles)) return points;
  }
  return direct;
}

/** Route an edge when a child is dragged beside or above its parent, never cutting through either box. */
function routeFreeEdge(parentRect, childRect, obstacles) {
  const pcx = parentRect.x + parentRect.w / 2;
  const pcy = parentRect.y + parentRect.h / 2;
  const ccx = childRect.x + childRect.w / 2;
  const ccy = childRect.y + childRect.h / 2;

  const childLeftOfParent = childRect.x + childRect.w <= parentRect.x - 16;
  const childRightOfParent = childRect.x >= parentRect.x + parentRect.w + 16;
  const childAboveParent = childRect.y + childRect.h <= parentRect.y - 16;
  const childBelowParent = childRect.y >= parentRect.y + parentRect.h + 16;

  // Candidate orthogonal paths; pick the first that clears both rectangles.
  const candidates = [];

  if (childRightOfParent) {
    const sx = parentRect.x + parentRect.w;
    const sy = pcy;
    const tx = childRect.x;
    const ty = ccy;
    const midX = (sx + tx) / 2;
    candidates.push([{ x: sx, y: sy }, { x: midX, y: sy }, { x: midX, y: ty }, { x: tx, y: ty }]);
  }
  if (childLeftOfParent) {
    const sx = parentRect.x;
    const sy = pcy;
    const tx = childRect.x + childRect.w;
    const ty = ccy;
    const midX = (sx + tx) / 2;
    candidates.push([{ x: sx, y: sy }, { x: midX, y: sy }, { x: midX, y: ty }, { x: tx, y: ty }]);
  }
  if (childAboveParent) {
    const sx = pcx;
    const sy = parentRect.y;
    const tx = ccx;
    const ty = childRect.y + childRect.h;
    const midY = (sy + ty) / 2;
    candidates.push([{ x: sx, y: sy }, { x: sx, y: midY }, { x: tx, y: midY }, { x: tx, y: ty }]);
  }
  if (childBelowParent) {
    const sx = pcx;
    const sy = parentRect.y + parentRect.h;
    const tx = ccx;
    const ty = childRect.y;
    const midY = (sy + ty) / 2;
    candidates.push([{ x: sx, y: sy }, { x: sx, y: midY }, { x: tx, y: midY }, { x: tx, y: ty }]);
  }

  // Side detour fallbacks when boxes overlap horizontally or vertically.
  const goRight = ccx >= pcx;
  const sideX = goRight
    ? Math.max(parentRect.x + parentRect.w, childRect.x + childRect.w) + ROUTE_CLEAR
    : Math.min(parentRect.x, childRect.x) - ROUTE_CLEAR;
  const pExitX = goRight ? parentRect.x + parentRect.w : parentRect.x;
  const cEnterX = goRight ? childRect.x + childRect.w : childRect.x;
  candidates.push([
    { x: pExitX, y: pcy },
    { x: sideX, y: pcy },
    { x: sideX, y: ccy },
    { x: cEnterX, y: ccy },
  ]);

  // Top detour fallback.
  const topY = Math.min(parentRect.y, childRect.y) - ROUTE_CLEAR;
  candidates.push([
    { x: pExitX, y: pcy },
    { x: sideX, y: pcy },
    { x: sideX, y: topY },
    { x: ccx, y: topY },
    { x: ccx, y: childRect.y },
  ]);

  // Bottom detour fallback.
  const bottomY = Math.max(parentRect.y + parentRect.h, childRect.y + childRect.h) + ROUTE_CLEAR;
  candidates.push([
    { x: pcx, y: parentRect.y + parentRect.h },
    { x: pcx, y: bottomY },
    { x: cEnterX + (goRight ? ROUTE_CLEAR : -ROUTE_CLEAR), y: bottomY },
    { x: cEnterX + (goRight ? ROUTE_CLEAR : -ROUTE_CLEAR), y: ccy },
    { x: cEnterX, y: ccy },
  ]);

  const usable = candidates.filter((pts) => !pathHitsRect(pts, parentRect) && !pathHitsRect(pts, childRect));
  return usable.find((pts) => !hitsAny(pts, obstacles)) ?? usable[0] ?? candidates[candidates.length - 1];
}

function arrowFromPoints(points) {
  if (!points || points.length < 2) return "";
  const end = points[points.length - 1];
  const prev = points[points.length - 2];
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const size = 6;
  const half = 4;
  const bx = end.x - ux * size;
  const by = end.y - uy * size;
  const px = -uy * half;
  const py = ux * half;
  return `M ${r(bx + px)} ${r(by + py)} L ${r(end.x)} ${r(end.y)} L ${r(bx - px)} ${r(by - py)}`;
}

/** The lines from chats and helpers to the processes that run them. */
function computeLinks(processes, positions) {
  const links = [];
  for (const { id: processId, links: nodeIds } of processes) {
    const processRect = positions.get(processId);
    for (const nodeId of processRect && Array.isArray(nodeIds) ? nodeIds : []) {
      const nodeRect = positions.get(nodeId);
      if (!nodeRect) continue;
      const obstacles = [];
      for (const [id, rect] of positions) if (id !== nodeId && id !== processId) obstacles.push(rect);
      links.push({
        key: `${nodeId}~>${processId}`,
        parentId: nodeId,
        childId: processId,
        d: roundedOrthPath(routeLink(nodeRect, processRect, links.length, obstacles), CORNER_R),
        arrow: "",
        running: false,
        kind: "link",
      });
    }
  }
  return links;
}

/** Compute edges for all visible trees using current node positions. */
export function computeEdges(trees, positions) {
  const edges = [];
  for (const tree of trees) {
    if (tree?.lane === PROCESS_LANE) {
      edges.push(...computeLinks(tree.nodes ?? [], positions));
      continue;
    }
    const { byId, children } = buildChildrenMap(tree.nodes);
    for (const [parentId, childIds] of children.entries()) {
      const parentRect = positions.get(parentId);
      if (!parentRect) continue;
      for (const childId of childIds) {
        const childRect = positions.get(childId);
        if (!childRect) continue;
        const obstacles = [];
        for (const [id, rect] of positions) if (id !== parentId && id !== childId) obstacles.push(rect);
        const isBelow = childRect.y >= parentRect.y + parentRect.h + 16;
        const pts = isBelow
          ? routeDown(parentRect, childRect, obstacles)
          : routeFreeEdge(parentRect, childRect, obstacles);
        edges.push({
          key: `${parentId}->${childId}`,
          parentId,
          childId,
          d: roundedOrthPath(pts, CORNER_R),
          arrow: arrowFromPoints(pts),
          running: Boolean(byId.get(childId)?.running),
          kind: isBelow ? "branch" : "free",
        });
      }
    }
  }
  return edges;
}

export function computeBounds(positions) {
  if (!positions || positions.size === 0) {
    return { x: 0, y: 0, w: 0, h: 0, minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rect of positions.values()) {
    if (rect.x < minX) minX = rect.x;
    if (rect.y < minY) minY = rect.y;
    if (rect.x + rect.w > maxX) maxX = rect.x + rect.w;
    if (rect.y + rect.h > maxY) maxY = rect.y + rect.h;
  }
  return {
    x: minX,
    y: minY,
    w: Math.max(0, maxX - minX),
    h: Math.max(0, maxY - minY),
    minX,
    minY,
    maxX,
    maxY,
  };
}

/**
 * The helpers of one node in at most `count` rows. Every row but the last has an even number of helpers, so the
 * trunk runs down through the gap in the middle to the rows below.
 */
export function splitRows(ids, count) {
  const perRow = count > 1 ? 2 * Math.ceil(ids.length / count / 2) : ids.length;
  const rows = [];
  for (let at = 0; at < ids.length; at += perRow) rows.push(ids.slice(at, at + perRow));
  return rows;
}

/** How far the view must zoom out to show this area; 1 when it fits. */
function zoomOut(w, h, view) {
  return Math.max(w / view.w, h / view.h, 1);
}

/**
 * Of arrangements in order of preference, the first that shows everything largest. The one that is on the screen
 * now, if any, wins over a slightly larger one.
 */
function pickArrangement(options, current) {
  let best = options[0];
  for (const option of options) if (option.zoom < best.zoom) best = option;
  return current && current.zoom <= best.zoom * REARRANGE_GAIN ? current : best;
}

/** The space a node needs with its helpers below it in rows that suit the view. `spaces` holds the helpers' own. */
function arrangeHelpers(own, kids, spaces, view, currentRows) {
  const widthOf = (ids) => ids.reduce((sum, id) => sum + spaces.get(id).left + spaces.get(id).right, 0)
    + COL_GAP * Math.max(0, ids.length - 1);
  const options = [];
  let fits = false;
  for (let count = 1; count <= Math.max(1, Math.ceil(kids.length / 2)); count += 1) {
    const split = splitRows(kids, count);
    if (count > 1 && split.length !== count) continue; // the same rows as a smaller count
    const space = { left: own.w / 2, right: own.w / 2, h: own.h, rows: [] };
    split.forEach((ids, index) => {
      const isLast = index === split.length - 1;
      const middle = ids.length / 2;
      const left = isLast ? widthOf(ids) / 2 : widthOf(ids.slice(0, middle)) + COL_GAP / 2;
      const right = isLast ? left : widthOf(ids.slice(middle)) + COL_GAP / 2;
      const h = Math.max(...ids.map((id) => spaces.get(id).h));
      space.rows.push({ ids, left, h });
      space.left = Math.max(space.left, left);
      space.right = Math.max(space.right, right);
      space.h += ROW_GAP + h;
    });
    space.zoom = zoomOut(space.left + space.right, space.h, view);
    options.push(space);
    fits ||= space.zoom === 1;
    if (fits && count >= (currentRows ?? 1)) break; // more rows cannot show it larger
  }
  return pickArrangement(options, options.find((option) => option.rows.length === currentRows));
}

/**
 * The shelves the chats are on now, from the saved number of each, or undefined when there are none or chats changed
 * their order. A new chat joins the one before it, and a shelf whose chats all closed is left out.
 */
function currentShelves(saved) {
  const first = saved.find((shelf) => shelf !== undefined);
  if (first === undefined) return undefined;
  const shelves = [];
  let previous = first;
  for (const value of saved) {
    const shelf = value ?? previous;
    if (shelf < previous) return undefined;
    shelves.push(shelves.length === 0 ? 0 : shelves.at(-1) + (shelf > previous ? 1 : 0));
    previous = shelf;
  }
  return shelves;
}

/**
 * The centre of every root of every chat on these shelves, and the zoom that shows them all. With `savedX`, a root
 * stays where it was unless the chat to its left needs the room.
 */
function placeChats(blocks, shelves, view, savedX = () => undefined) {
  const rows = [];
  const centers = blocks.map(({ roots, spaces, h }, index) => {
    const row = rows[shelves[index]] ??= { from: Infinity, to: -Infinity, next: null, h: 0 };
    const xs = roots.map((id) => {
      const { left, right } = spaces.get(id);
      const saved = savedX(id);
      let x = (row.next ?? PADDING) + left;
      if (Number.isFinite(saved)) x = row.next === null ? saved : Math.max(saved, x);
      row.from = Math.min(row.from, x - left);
      row.to = Math.max(row.to, x + right);
      row.next = x + right + COL_GAP;
      return x;
    });
    row.next += TREE_GAP - COL_GAP;
    row.h = Math.max(row.h, h);
    return xs;
  });
  const w = Math.max(...rows.map((row) => row.to)) - Math.min(...rows.map((row) => row.from));
  const h = rows.reduce((sum, row) => sum + row.h, TREE_GAP * (rows.length - 1));
  return { shelves, centers, zoom: zoomOut(w, h, view) };
}

/** Which shelf each chat goes on and where. A shelf is a row of chats side by side. */
function arrangeShelves(blocks, view, currentShelves, savedX) {
  const fill = (limit) => {
    let shelf = 0;
    let used = 0;
    return blocks.map((block, index) => {
      if (index > 0 && used + TREE_GAP + block.w > limit) {
        shelf += 1;
        used = 0;
      }
      used += (used > 0 ? TREE_GAP : 0) + block.w;
      return shelf;
    });
  };
  // As wide as all chats, then as all but the last, and so on: the widest arrangement that fits comes first.
  let limit = blocks.reduce((sum, block) => sum + TREE_GAP + block.w, -TREE_GAP);
  const options = [];
  for (let last = blocks.length - 1; last >= 0; last -= 1) {
    options.push(placeChats(blocks, fill(limit), view));
    limit -= TREE_GAP + blocks[last].w;
  }
  const current = currentShelves && placeChats(blocks, currentShelves, view, savedX);
  return pickArrangement(current ? [...options, current] : options, current);
}

/**
 * Lay out the flat AI process lane below the session trees. Cards wrap into rows using their
 * measured sizes (defaulting to NODE_W/NODE_H in pure Node tests). Manually placed cards keep
 * their pinned position. An empty lane returns the placeholder rectangle for its state card.
 */
export function layoutProcessLane(nodes, {
  x = PADDING,
  y = PADDING,
  maxWidth = PROCESS_LANE_DEFAULT_WIDTH,
  placed = null,
  sizes = null,
} = {}) {
  const baseX = Number.isFinite(x) ? x : PADDING;
  const baseY = Number.isFinite(y) ? y : PADDING;
  const limit = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : PROCESS_LANE_DEFAULT_WIDTH;
  const positions = new Map();
  const valid = [];
  const seen = new Set();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node.id !== "string" || !node.id || seen.has(node.id)) continue;
    seen.add(node.id);
    valid.push(node.id);
  }
  if (valid.length === 0) {
    const w = Math.min(limit, PROCESS_LANE_STATE_W);
    const h = PROCESS_LANE_STATE_H;
    return {
      positions,
      rows: [],
      rowCount: 0,
      bounds: { x: baseX, y: baseY, w, h, minX: baseX, minY: baseY, maxX: baseX + w, maxY: baseY + h },
    };
  }

  const wrapped = [];
  let current = [];
  let currentWidth = 0;
  for (const id of valid) {
    const own = getSize(sizes, id);
    if (current.length > 0 && currentWidth + COL_GAP + own.w > limit) {
      wrapped.push(current);
      current = [];
      currentWidth = 0;
    }
    current.push({ id, w: own.w, h: own.h });
    currentWidth += (current.length > 1 ? COL_GAP : 0) + own.w;
  }
  if (current.length > 0) wrapped.push(current);

  const rows = [];
  let rowTop = baseY;
  let maxRight = baseX;
  for (const items of wrapped) {
    let colX = baseX;
    let rowHeight = 0;
    const rowIds = [];
    for (const item of items) {
      const userPos = lookup(placed, item.id);
      const isPlaced = Number.isFinite(userPos?.x) && Number.isFinite(userPos?.y);
      positions.set(item.id, {
        x: isPlaced ? userPos.x : Math.round(colX),
        y: isPlaced ? userPos.y : Math.round(rowTop),
        w: item.w,
        h: item.h,
      });
      rowIds.push(item.id);
      colX += item.w + COL_GAP;
      if (item.h > rowHeight) rowHeight = item.h;
    }
    maxRight = Math.max(maxRight, colX - COL_GAP);
    rows.push(rowIds);
    rowTop += rowHeight + ROW_GAP;
  }
  const w = Math.max(0, maxRight - baseX);
  const h = Math.max(0, rowTop - ROW_GAP - baseY);
  return {
    positions,
    rows,
    rowCount: rows.length,
    bounds: { x: baseX, y: baseY, w, h, minX: baseX, minY: baseY, maxX: baseX + w, maxY: baseY + h },
  };
}

/**
 * Lay out the chats on shelves that suit `options.view` ({ w, h } of the canvas at normal size), keeping
 * user-placed nodes where the user put them. `anchors` comes from the last layout and keeps the picture calm: a
 * node with helpers keeps its number of rows, and a root its shelf and the x of its centre while its tree grows.
 * A tree only moves right when its neighbour needs the room.
 */
export function computeLayout(trees, placed = null, sizes = null, anchors = null, options = {}) {
  const positions = new Map();
  const nextAnchors = new Map();
  const givenView = options?.view;
  const hasView = givenView?.w > 0 && givenView?.h > 0 && Number.isFinite(givenView.w) && Number.isFinite(givenView.h);
  const view = hasView ? givenView : DEFAULT_VIEW;
  const sourceTrees = Array.isArray(trees) ? trees : [];
  const sessionTrees = [];
  const laneTrees = [];
  for (const tree of sourceTrees) {
    if (tree?.lane === PROCESS_LANE) laneTrees.push(tree);
    else sessionTrees.push(tree);
  }

  const blocks = [];
  for (const tree of sessionTrees) {
    const nodes = Array.isArray(tree.nodes) ? tree.nodes : [];
    if (nodes.length === 0) continue;
    const { byId, children } = buildChildrenMap(nodes);

    // Roots: the explicit rootId first, then nodes with no valid parent inside this tree, then what only a cycle holds.
    const isRoot = ({ id, parentId }) => !parentId || !byId.has(parentId) || parentId === id;
    const candidates = [...nodes.filter(isRoot), ...nodes].map((node) => node.id);
    if (byId.has(tree.rootId)) candidates.unshift(tree.rootId);

    // Space a subtree needs: to the left and right of its node's centre, and downwards.
    const spaces = new Map();
    const claimed = new Set();
    const claim = (id) => !claimed.has(id) && Boolean(claimed.add(id)); // every node has one place, also in a cycle
    const measure = (id) => {
      const kids = (children.get(id) ?? []).filter(claim);
      for (const kid of kids) measure(kid);
      const space = arrangeHelpers(getSize(sizes, id), kids, spaces, view, lookup(anchors, id)?.rows);
      if (space.rows.length > 0) nextAnchors.set(id, { rows: space.rows.length });
      spaces.set(id, space);
    };
    const roots = [];
    for (const id of candidates) {
      if (!claim(id)) continue;
      roots.push(id);
      measure(id);
    }
    blocks.push({
      roots,
      spaces,
      w: roots.reduce((sum, id) => sum + spaces.get(id).left + spaces.get(id).right, COL_GAP * (roots.length - 1)),
      h: Math.max(...roots.map((id) => spaces.get(id).h)),
    });
  }

  const current = currentShelves(blocks.map(({ roots }) => lookup(anchors, roots[0])?.shelf));
  const { shelves, centers } = blocks.length > 0
    ? arrangeShelves(blocks, view, current, (id) => lookup(anchors, id)?.x)
    : { shelves: [], centers: [] };

  let shelfTop = PADDING;
  let shelfHeight = 0;
  blocks.forEach(({ roots, spaces, h }, index) => {
    if (index > 0 && shelves[index] !== shelves[index - 1]) {
      shelfTop += shelfHeight + TREE_GAP;
      shelfHeight = 0;
    }
    shelfHeight = Math.max(shelfHeight, h);

    const assign = (id, centerX, topY) => {
      const own = getSize(sizes, id);
      const userPos = lookup(placed, id);
      const isPlaced = Number.isFinite(userPos?.x) && Number.isFinite(userPos?.y);
      positions.set(id, {
        x: isPlaced ? userPos.x : Math.round(centerX - own.w / 2),
        y: isPlaced ? userPos.y : Math.round(topY),
        w: own.w,
        h: own.h,
      });
      let rowY = topY + own.h + ROW_GAP;
      for (const row of spaces.get(id)?.rows ?? []) {
        let x = centerX - row.left;
        for (const kid of row.ids) {
          const space = spaces.get(kid);
          assign(kid, x + space.left, rowY);
          x += space.left + space.right + COL_GAP;
        }
        rowY += row.h + ROW_GAP;
      }
    };

    roots.forEach((id, place) => {
      const x = centers[index][place];
      nextAnchors.set(id, { ...nextAnchors.get(id), x, shelf: shelves[index] });
      assign(id, x, shelfTop);
    });
  });

  const sessionBounds = computeBounds(positions);
  const hasSessionNodes = positions.size > 0;
  const lanes = {};
  let laneTop = hasSessionNodes ? sessionBounds.maxY + TREE_GAP : PADDING;
  const laneLeft = hasSessionNodes ? sessionBounds.minX : PADDING;
  const laneMaxWidth = Math.min(hasView ? view.w : PROCESS_LANE_DEFAULT_WIDTH, PROCESS_LANE_MAX_WIDTH);
  for (const tree of laneTrees) {
    const laneNodes = Array.isArray(tree.nodes) ? tree.nodes : [];
    const laidLane = layoutProcessLane(laneNodes, {
      x: laneLeft,
      y: laneTop,
      maxWidth: laneMaxWidth,
      placed,
      sizes,
    });
    for (const [id, rect] of laidLane.positions) positions.set(id, rect);
    const empty = laidLane.positions.size === 0;
    lanes[PROCESS_LANE] = {
      key: typeof tree.key === "string" ? tree.key : "lane:processes",
      lane: PROCESS_LANE,
      state: typeof tree.state === "string" && tree.state ? tree.state : (empty ? "empty" : "ready"),
      refreshing: Boolean(tree.refreshing),
      x: laidLane.bounds.x,
      y: laidLane.bounds.y,
      w: laidLane.bounds.w,
      h: laidLane.bounds.h,
      rows: laidLane.rowCount,
      count: laidLane.positions.size,
      empty,
    };
    laneTop = laidLane.bounds.maxY + TREE_GAP;
  }

  const edges = computeEdges(sourceTrees, positions);
  // Bounds stay node-only so an empty lane state card never shifts session-tree geometry.
  // The canvas unions the empty-lane state rect into its fit/minimap display bounds.
  const bounds = computeBounds(positions);
  return { positions, edges, bounds, anchors: nextAnchors, lanes, sessionBounds };
}

export function clampScale(scale) {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

export function computeFitTransform(bounds, viewW, viewH, { padding = 48, maxScale = 1.0, minScale = MIN_SCALE } = {}) {
  const safeW = Math.max(1, Number.isFinite(viewW) ? viewW : 800);
  const safeH = Math.max(1, Number.isFinite(viewH) ? viewH : 600);
  if (!bounds || bounds.w <= 0 || bounds.h <= 0) {
    return { x: Math.round(safeW / 2), y: Math.round(safeH / 2), scale: 1 };
  }
  const availW = Math.max(1, safeW - padding * 2);
  const availH = Math.max(1, safeH - padding * 2);
  const rawScale = Math.min(availW / bounds.w, availH / bounds.h, maxScale);
  const lower = Number.isFinite(minScale) ? Math.min(MAX_SCALE, Math.max(0.02, minScale)) : MIN_SCALE;
  const upper = Number.isFinite(maxScale) ? Math.min(MAX_SCALE, Math.max(lower, maxScale)) : 1.0;
  const scale = Math.min(upper, Math.max(lower, rawScale));
  const x = (safeW - bounds.w * scale) / 2 - bounds.x * scale;
  const y = (safeH - bounds.h * scale) / 2 - bounds.y * scale;
  return { x, y, scale };
}

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * The automatic fit: `bounds` below a filter bar of `top` pixels, with its nodes clear of `covers`, the boxes in the
 * lower corners of the view such as the minimap. Room is taken only when a node would be behind a box, and on the
 * sides that keep the nodes largest.
 */
export function fitAroundCovers(bounds, nodes, viewW, viewH, top, covers) {
  const padding = PADDING;
  const fit = (left, right, bottom) => {
    const fitted = computeFitTransform(bounds, viewW - left - right, viewH - top - bottom, { padding, minScale: FIT_MIN_SCALE });
    return { x: fitted.x + left, y: fitted.y + top, scale: fitted.scale };
  };
  const plain = fit(0, 0, 0);
  const shown = nodes.filter((node) => overlaps(node, bounds));
  const isFree = ({ x, y, scale }) => !shown.some((node) => {
    const onScreen = { x: node.x * scale + x, y: node.y * scale + y, w: node.w * scale, h: node.h * scale };
    return covers.some((cover) => overlaps(onScreen, cover));
  });

  // The padding of the fit already keeps a part of this room free.
  const room = (size) => Math.max(0, size + COVER_GAP - padding);
  let left = 0;
  let right = 0;
  const bottoms = [0];
  for (const cover of covers) {
    if (cover.x + cover.w / 2 < viewW / 2) left = Math.max(left, room(cover.x + cover.w));
    else right = Math.max(right, room(viewW - cover.x));
    bottoms.push(room(viewH - cover.y));
  }
  let best = plain;
  let bestScale = plain.scale * COVER_MIN_SHARE;
  for (const bottom of bottoms) {
    for (const [fromLeft, fromRight] of [[0, 0], [left, 0], [0, right], [left, right]]) {
      const candidate = fit(fromLeft, fromRight, bottom);
      if (candidate.scale > bestScale && isFree(candidate)) {
        best = candidate;
        bestScale = candidate.scale;
      }
    }
  }
  return best;
}

/** Move the view just far enough that this node is inside it. A node larger than the view shows its top left. */
export function revealTransform(transform, rect, viewW, viewH, margin = 24) {
  const { x, y, scale } = transform;
  const shift = (start, size, view) => {
    if (start + size > view - margin) start = view - margin - size;
    return Math.max(start, margin);
  };
  const left = rect.x * scale + x;
  const top = rect.y * scale + y;
  return {
    x: x + shift(left, rect.w * scale, viewW) - left,
    y: y + shift(top, rect.h * scale, viewH) - top,
    scale,
  };
}

export function zoomAtPoint(transform, nextScale, pointX, pointY) {
  const scale = clampScale(nextScale);
  const oldScale = clampScale(transform?.scale ?? 1);
  const oldX = Number.isFinite(transform?.x) ? transform.x : 0;
  const oldY = Number.isFinite(transform?.y) ? transform.y : 0;
  const worldX = (pointX - oldX) / oldScale;
  const worldY = (pointY - oldY) / oldScale;
  return {
    x: pointX - worldX * scale,
    y: pointY - worldY * scale,
    scale,
  };
}

const GUIDE_SPAN_PAD = 16;
const GUIDE_MATCH_EPS = 0.5;

/** Candidate alignment offsets for the X axis: edges and centres of a moving rect against another. */
function xCandidates(rect, other) {
  return [
    { delta: other.x - rect.x, pos: other.x, kind: "edge" }, // left to left
    { delta: (other.x + other.w / 2) - (rect.x + rect.w / 2), pos: other.x + other.w / 2, kind: "center" },
    { delta: (other.x + other.w) - (rect.x + rect.w), pos: other.x + other.w, kind: "edge" }, // right to right
    { delta: (other.x + other.w) - rect.x, pos: other.x + other.w, kind: "edge" }, // left to right
    { delta: other.x - (rect.x + rect.w), pos: other.x, kind: "edge" }, // right to left
  ];
}

/** Candidate alignment offsets for the Y axis: edges and centres of a moving rect against another. */
function yCandidates(rect, other) {
  return [
    { delta: other.y - rect.y, pos: other.y, kind: "edge" }, // top to top
    { delta: (other.y + other.h / 2) - (rect.y + rect.h / 2), pos: other.y + other.h / 2, kind: "center" },
    { delta: (other.y + other.h) - (rect.y + rect.h), pos: other.y + other.h, kind: "edge" }, // bottom to bottom
    { delta: (other.y + other.h) - rect.y, pos: other.y + other.h, kind: "edge" }, // top to bottom
    { delta: other.y - (rect.y + rect.h), pos: other.y, kind: "edge" }, // bottom to top
  ];
}

/** The closest candidate within the threshold, preferring a centre alignment on ties. */
function pickBestCandidate(candidates, threshold) {
  let best = null;
  for (const candidate of candidates) {
    const distance = Math.abs(candidate.delta);
    if (distance > threshold) continue;
    if (!best) {
      best = candidate;
      continue;
    }
    const bestDistance = Math.abs(best.delta);
    if (distance < bestDistance || (distance === bestDistance && candidate.kind === "center" && best.kind !== "center")) {
      best = candidate;
    }
  }
  return best;
}

/** Valid rects of every other node, from a Map or a plain object keyed by node id. */
function collectOtherRects(movingId, positions) {
  if (!positions || typeof positions !== "object") return [];
  let entries;
  if (positions instanceof Map) entries = positions.entries();
  else if (!Array.isArray(positions)) entries = Object.entries(positions);
  else return [];
  const others = [];
  for (const [id, rect] of entries) {
    if (id === movingId || !rect) continue;
    if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) continue;
    others.push(rect);
  }
  return others;
}

function uniqueNumbers(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const key = Math.round(value * 100);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * Guides for one axis relative to `finalRect`, with every other node that matches within `matchEps`.
 * Orientation "x" draws vertical lines at a shared x; orientation "y" draws horizontal lines at a shared y.
 */
function buildAlignmentGuides(orientation, finalRect, others, matchEps) {
  const vertical = orientation === "x";
  const spanStart = (other) => (vertical ? Math.min(finalRect.y, other.y) : Math.min(finalRect.x, other.x)) - GUIDE_SPAN_PAD;
  const spanEnd = (other) => (vertical
    ? Math.max(finalRect.y + finalRect.h, other.y + other.h)
    : Math.max(finalRect.x + finalRect.w, other.x + other.w)) + GUIDE_SPAN_PAD;
  const midOf = (rect) => (vertical ? rect.y + rect.h / 2 : rect.x + rect.w / 2);

  const byKey = new Map();
  for (const other of others) {
    const candidates = vertical ? xCandidates(finalRect, other) : yCandidates(finalRect, other);
    for (const candidate of candidates) {
      if (Math.abs(candidate.delta) > matchEps) continue;
      const key = `${orientation}:${Math.round(candidate.pos * 2)}`;
      let guide = byKey.get(key);
      if (!guide) {
        guide = {
          orientation,
          pos: candidate.pos,
          kind: candidate.kind,
          start: spanStart(other),
          end: spanEnd(other),
          matched: [other],
        };
        byKey.set(key, guide);
        continue;
      }
      guide.start = Math.min(guide.start, spanStart(other));
      guide.end = Math.max(guide.end, spanEnd(other));
      if (candidate.kind === "center") guide.kind = "center";
      if (!guide.matched.includes(other)) guide.matched.push(other);
    }
  }

  return [...byKey.values()].map(({ matched, ...guide }) => ({
    ...guide,
    marks: uniqueNumbers([midOf(finalRect), ...matched.map(midOf)]),
  }));
}

/**
 * Alignment guides and snapping for a dragged node. Accepts positions as a Map or a plain object of
 * node id to `{ x, y, w, h }`. Returns the snapped position, which axes snapped, and the guide lines.
 */
export function computeAlignmentGuides(movingId, draftRect, positions, options = {}) {
  const { threshold = 6, snap = true } = options ?? {};
  const fallbackX = Number.isFinite(draftRect?.x) ? draftRect.x : 0;
  const fallbackY = Number.isFinite(draftRect?.y) ? draftRect.y : 0;
  const empty = { x: fallbackX, y: fallbackY, snappedX: false, snappedY: false, guides: [] };
  if (!draftRect || !Number.isFinite(draftRect.x) || !Number.isFinite(draftRect.y)) return empty;
  if (!Number.isFinite(draftRect.w) || !Number.isFinite(draftRect.h)) return empty;

  const others = collectOtherRects(movingId, positions);
  if (others.length === 0) return empty;

  const limit = Number.isFinite(threshold) ? Math.max(0, threshold) : 6;
  const shouldSnap = Boolean(snap);
  const rect = { x: draftRect.x, y: draftRect.y, w: draftRect.w, h: draftRect.h };
  const bestX = pickBestCandidate(others.flatMap((other) => xCandidates(rect, other)), limit);
  const bestY = pickBestCandidate(others.flatMap((other) => yCandidates(rect, other)), limit);
  const nextX = shouldSnap && bestX ? Math.round(rect.x + bestX.delta) : rect.x;
  const nextY = shouldSnap && bestY ? Math.round(rect.y + bestY.delta) : rect.y;
  const finalRect = { x: nextX, y: nextY, w: rect.w, h: rect.h };
  const matchEps = shouldSnap ? GUIDE_MATCH_EPS : limit;
  const guides = [
    ...buildAlignmentGuides("x", finalRect, others, matchEps),
    ...buildAlignmentGuides("y", finalRect, others, matchEps),
  ];
  return {
    x: nextX,
    y: nextY,
    snappedX: Boolean(shouldSnap && bestX),
    snappedY: Boolean(shouldSnap && bestY),
    guides,
  };
}
