// The rules of the Indexes page, as plain data: the list, the texts, and how the map turns. The native window has the same
// ones in rust/crates/harness-hub-ui/src/new_look/indexes/model.rs, compared through rust/fixtures/indexes.json.
import { agoText, matchesQuery } from "./library-model.js";

const FOLDERS = [
  { id: "ready", title: "Projects" },
  { id: "gone", title: "Project folder is gone" },
  { id: "unreadable", title: "Can't be read" },
];

/** 12287 as "12,287", the same on every computer. */
export function numberText(number) {
  return String(number).replace(/\B(?=(\d{3})+$)/g, ",");
}

/** Whole megabytes, or kilobytes below one. */
export function diskText(bytes) {
  const megabytes = Math.floor(bytes / 1024 ** 2 + 0.5);
  return megabytes >= 1 ? `${numberText(megabytes)} MB` : `${Math.max(1, Math.floor(bytes / 1024 + 0.5))} KB`;
}

const counted = (count, one, many) => `${numberText(count)} ${count === 1 ? one : many}`;

/** The list beside the details: the indexes by whether their project is still there. */
export function indexFolders({ indexes }, query) {
  return FOLDERS.map(({ id, title }) => ({
    id,
    title,
    empty: "",
    rows: indexes.filter((index) => index.state === id && matchesQuery(query, [index.name, index.root]))
      .map((index) => ({ key: index.id, title: index.name, isTopic: false, count: 0, isUnsaved: false })),
  })).filter(({ rows }) => rows.length > 0);
}

/** The page that shows when no index is open: how much there is, and a row for each index with its share of the largest. */
export function indexOverview({ indexes }, nowMs) {
  const bytes = indexes.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
  const most = Math.max(1, ...indexes.map(({ vectors }) => vectors));
  const lead = `${counted(indexes.length, "index", "indexes")} on this computer, ${diskText(bytes)} in all.`;
  return {
    lead: ["Nothing is indexed yet. Ask an agent to index a project, and it shows up here.", lead][indexes.length]
      ?? `${lead} The bars compare how many vectors each one has.`,
    rows: indexes.toSorted((left, right) => right.vectors - left.vectors).map((index) => ({
      key: index.id,
      name: index.name,
      count: numberText(index.vectors),
      share: index.vectors / most,
      details: index.state === "ready" ? refreshedText(index, nowMs) : FOLDERS.find(({ id }) => id === index.state).title,
    })),
  };
}

function refreshedText({ refreshedAt }, nowMs) {
  return refreshedAt === null ? "never finished" : `read ${agoText(refreshedAt, nowMs)}`;
}

/** What stands below the name of an index: where its project is, then what is in it. */
export function indexFacts(index, nowMs) {
  if (index.state === "unreadable") return [diskText(index.sizeBytes)];
  return [
    index.root,
    [
      counted(index.files, "file", "files"), counted(index.symbols, "symbol", "symbols"), counted(index.vectors, "vector", "vectors"),
      diskText(index.sizeBytes), refreshedText(index, nowMs),
    ].join(" · "),
  ];
}

/** Something to know about an index before its map, or "". */
export function indexNotice({ state }) {
  if (state === "gone") return "The project folder isn't there any more, or its drive isn't connected. The index still is.";
  if (state === "unreadable") return "This index can't be read. An agent makes a new one when it indexes the project again.";
  return "";
}

/** `pieces` is how many points the map would have. */
export const hasMap = ({ pieces }) => pieces > 1;

/** Why there is no map, or "" when there is one or the notice says it. */
export function noMapText(index) {
  const { state, pieces } = index;
  if (state === "unreadable" || hasMap(index)) return "";
  if (pieces === 1) return "This index has a single piece, so there is nothing to compare it with.";
  return "This index has no vectors, so there is nothing to draw. Ask an agent to index the project with meaning search.";
}

/** How to use the map, below `mapLead`. */
export const MAP_HINT = "Turn the map by dragging or with two fingers on a trackpad. Zoom with the mouse wheel or by pinching. "
  + "Hold Shift to move the map instead of turning it. Click a point to see what is closest to it. "
  + "With the keyboard: the arrow keys, + and -, and Enter for the point in the middle.";

/** What the map shows, below it while no point is chosen. */
export function mapLead({ total, file }) {
  const shown = file.length < total ? `${numberText(file.length)} of ${numberText(total)} pieces, evenly chosen` : `${counted(total, "piece", "pieces")} of files`;
  return `${shown}, each with a line to the middle of the project. The closer two points are, the more alike is what the pieces are about.`;
}

/** The piece with number `piece`: its place in the project, what is declared there, and its folder's number. */
export function pieceFacts(map, piece) {
  const { path, group } = map.files[map.file[piece]];
  const lines = map.first[piece] === map.last[piece] ? map.first[piece] : `${map.first[piece]}-${map.last[piece]}`;
  return { place: `${path}:${lines}`, name: map.name[piece], group };
}

/** The numbers of the pieces closest in meaning, closest first. */
export function closestPieces(map, piece) {
  return map.near.slice(piece * map.nearCount, (piece + 1) * map.nearCount);
}

// The camera. A view says how far the map is turned and tilted, how large it is, and which point of it is in the middle.

const RADIUS = 1000;
/** From the middle to the eye, in radii. */
const EYE = 3.2;
/** What comes closer to the eye than this is not drawn. */
const TOO_CLOSE = 0.35;
const FILL = 0.5;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 24;
const TILT_MAX = 1.5;
const TURN_PER_PIXEL = 0.0065;
/** How far from the middle of the project the middle of a view can be. */
const AWAY_MAX = 1.2;

export function startView() {
  return { turn: 0.6, tilt: 0.35, zoom: 1, middle: [0, 0, 0] };
}

export function turnView(view, right, down) {
  return {
    ...view,
    turn: view.turn + right * TURN_PER_PIXEL,
    tilt: Math.max(-TILT_MAX, Math.min(TILT_MAX, view.tilt + down * TURN_PER_PIXEL)),
  };
}

export function zoomView(view, factor) {
  return { ...view, zoom: Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, view.zoom * factor)) };
}

const scaleOf = (zoom, width, height) => Math.min(width, height) * FILL * zoom;

/** Moves the picture by so many pixels, on a map of this size. */
export function moveView(view, right, down, width, height) {
  const scale = scaleOf(view.zoom, width, height);
  const [across, up] = [-right / scale, down / scale];
  const step = [
    across * Math.cos(view.turn) + up * Math.sin(view.tilt) * Math.sin(view.turn),
    up * Math.cos(view.tilt),
    across * Math.sin(view.turn) - up * Math.sin(view.tilt) * Math.cos(view.turn),
  ];
  return { ...view, middle: view.middle.map((value, axis) => Math.max(-AWAY_MAX, Math.min(AWAY_MAX, value + step[axis]))) };
}

/** Zooms so that what is at x and y stays there. The nearer it is to the eye, the larger is its size and the less it has to move. */
export function zoomAt(view, factor, [x, y, size], width, height) {
  const zoomed = zoomView(view, factor);
  const share = (1 - zoomed.zoom / view.zoom) / size;
  return moveView(zoomed, (x - width / 2) * share, (y - height / 2) * share, width, height);
}

/** Where the piece is, as the middle of a view. */
export function middleOf(map, piece) {
  return [0, 1, 2].map((axis) => map.places[piece * 3 + axis] / RADIUS);
}

/**
 * Where every point is on a map of this size, as x, y, size and depth one after the other. Size 1 is a point in the middle of
 * the map, 0 is one that isn't drawn. Depth goes from 0 at the back to 1 at the front.
 */
export function projectPoints(places, { turn, tilt, zoom, middle }, width, height) {
  const points = new Float32Array((places.length / 3) * 4);
  const scale = scaleOf(zoom, width, height);
  const [turnCos, turnSin, tiltCos, tiltSin] = [Math.cos(turn), Math.sin(turn), Math.cos(tilt), Math.sin(tilt)];
  for (let i = 0; i < places.length / 3; i++) {
    const x = places[i * 3] / RADIUS - middle[0];
    const y = places[i * 3 + 1] / RADIUS - middle[1];
    const z = places[i * 3 + 2] / RADIUS - middle[2];
    const across = x * turnCos + z * turnSin;
    const along = z * turnCos - x * turnSin;
    const up = y * tiltCos - along * tiltSin;
    const front = y * tiltSin + along * tiltCos;
    const size = EYE - front > TOO_CLOSE ? EYE / (EYE - front) : 0;
    points.set([width / 2 + across * size * scale, height / 2 - up * size * scale, size, Math.max(0, Math.min(1, (front + 1) / 2))], i * 4);
  }
  return points;
}

/** The size of a piece's dot. Where there are many they are smaller, or they would hide each other and the lines. */
export function dotRadius(count, zoom) {
  return 1.7 * Math.max(0.6, Math.min(1, Math.sqrt(3500 / count))) * Math.min(2.2, Math.sqrt(zoom));
}

const CURVE_STEPS = 10;

/**
 * A strand as x and y of the points on its curve. `start` is the middle of the project in the picture, `vias` and `ends` are
 * those of all strands. It is empty when a part is too close to the eye.
 */
export function strandCurve(start, vias, ends, strand) {
  const at = strand * 4;
  if (start[2] === 0 || vias[at + 2] === 0 || ends[at + 2] === 0) return [];
  const curve = [];
  for (let step = 0; step <= CURVE_STEPS; step++) {
    const share = step / CURVE_STEPS;
    const [first, second, third] = [(1 - share) ** 2, 2 * share * (1 - share), share ** 2];
    curve.push(first * start[0] + second * vias[at] + third * ends[at], first * start[1] + second * vias[at + 1] + third * ends[at + 1]);
  }
  return curve;
}

/** The number of the drawn point nearest to a place on the map, at most `reach` pixels away, or -1. In a tie the front one. */
export function nearestPoint(points, x, y, reach) {
  let found = -1;
  let best = reach * reach;
  let depth = 0;
  for (let i = 0; i < points.length; i += 4) {
    if (points[i + 2] === 0) continue;
    const far = (points[i] - x) ** 2 + (points[i + 1] - y) ** 2;
    if (far > best || (far === best && found >= 0 && points[i + 3] <= depth)) continue;
    found = i / 4;
    best = far;
    depth = points[i + 3];
  }
  return found;
}

/** The map turns round once when it opens, so that you see its depth. */
export const OPENING_MS = 14000;

/** How far it has turned after this time, from 0 to a whole turn. It starts and ends gently. */
export function openingTurn(passedMs) {
  const share = Math.max(0, Math.min(1, passedMs / OPENING_MS));
  return share * share * (3 - 2 * share) * 2 * Math.PI;
}

/** The view on the way to `goal`, a middle, after a `share` of the way. */
export function glideView(view, from, goal, share) {
  const eased = 1 - (1 - share) ** 3;
  return { ...view, middle: from.map((value, axis) => value + (goal[axis] - value) * eased) };
}
