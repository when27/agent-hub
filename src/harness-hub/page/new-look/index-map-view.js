// The map of one index: a canvas that draws its pieces as dots, and the pointer, wheel and keys that turn, zoom and choose. It
// owns what is chosen on it, and knows nothing about loading.
import { makeButton } from "./controls.js";
import {
  closestPieces, glideView, middleOf, nearestPoint, OPENING_MS, openingTurn, pieceFacts, projectPoints, startView, turnView, zoomView,
} from "./indexes-model.js";
import { make } from "./sidebar.js";

const GLIDE_MS = 350;
const DRAG_LIMIT = 4;
/** How near to a point the pointer has to be. */
const REACH = 9;
const KEY_TURN = 24;
const KEY_ZOOM = 1.25;
const WHEEL_ZOOM = 0.0015;
const DOT_RADIUS = 1.7;
/** What a point keeps of its opacity while another folder is pressed, or while a piece is chosen that it isn't close to. */
const FADE = 0.12;
const QUIET = 0.35;
/** The folders with a colour of their own, and the rest. */
const COLOURS = 7;

/** The red, green and blue of a computed colour such as "rgb(1, 2, 3)". */
const channelsOf = (colour) => colour.match(/[\d.]+/g).slice(0, 3).map(Number);

const wantsLessMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The numbers of the points that are drawn, the farthest first. Depth and number share one integer, which sorts fast. */
function backToFront(points) {
  const keys = new Uint32Array(points.length / 4); // a map has at most 15,000 points, so 16 bits hold their number
  let count = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (points[i * 4 + 2] > 0) keys[count++] = Math.round(points[i * 4 + 3] * 0xffff) * 0x10000 + i;
  }
  return keys.subarray(0, count).sort().map((key) => key & 0xffff);
}

/** Mixes a round dot into the picture. Thousands of these are many times faster than as many calls of the canvas. */
function paintDot({ data, width, height }, x, y, radius, [red, green, blue], opacity) {
  const reach = radius + 0.5;
  const right = Math.min(width - 1, Math.floor(x + reach));
  const bottom = Math.min(height - 1, Math.floor(y + reach));
  for (let row = Math.max(0, Math.floor(y - reach)); row <= bottom; row += 1) {
    for (let column = Math.max(0, Math.floor(x - reach)); column <= right; column += 1) {
      const covered = reach - Math.sqrt((column + 0.5 - x) ** 2 + (row + 0.5 - y) ** 2); // the edge is one soft pixel wide
      if (covered <= 0) continue;
      const share = Math.min(1, covered) * opacity;
      const at = (row * width + column) * 4;
      data[at] += (red - data[at]) * share;
      data[at + 1] += (green - data[at + 1]) * share;
      data[at + 2] += (blue - data[at + 2]) * share;
    }
  }
}

const differ = (left, right) => left.some((part, i) => part !== right[i]);

function makeTool(icon, name, onClick) {
  const button = makeButton("is-icon is-small", icon);
  button.title = name;
  button.setAttribute("aria-label", name);
  button.addEventListener("click", onClick);
  return button;
}

export class IndexMapView {
  /** `onChange` is called when something else is chosen. Then the page draws the map together with the rest. */
  constructor({ onChange }) {
    this.onChange = onChange;
    this.map = null;
    this.view = startView();
    this.chosen = -1;
    this.pressed = null; // the number of the folder that alone keeps its colour
    this.points = null; // where the last picture has the pieces of `map`
    this.pointer = null; // where it is on the map
    this.dragging = null;
    this.motion = null; // what moves by itself: { since } while the map turns when it opens, { since, from, goal } for a glide
    this.projected = []; // what `points` were made from
    this.shown = []; // everything else that the last picture depends on
    this.frame = 0;

    this.canvas = make("canvas", "index-map-canvas");
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("role", "application");
    this.canvas.setAttribute("aria-describedby", "index-map-lead index-map-hint");
    this.context = this.canvas.getContext("2d");
    this.tools = [
      makeTool("plus", "Zoom in", () => this.lookFrom(zoomView(this.view, KEY_ZOOM))),
      makeTool("minus", "Zoom out", () => this.lookFrom(zoomView(this.view, 1 / KEY_ZOOM))),
      makeTool("fit", "Show the whole map", () => this.showAll()),
    ];
    const tools = make("div", "index-map-tools");
    tools.append(...this.tools);
    this.label = make("div", "index-map-label hidden");
    this.labelPlace = make("span", "index-map-label-place");
    this.labelName = make("span", "index-map-label-name");
    this.label.append(this.labelPlace, this.labelName);

    // The canvas has no style of its own for each colour, so these say what the theme makes of them.
    const swatches = make("div", "index-swatches");
    this.groupSwatches = Array.from({ length: COLOURS }, (_, group) => {
      const swatch = make("span", "index-group-colour");
      swatch.dataset.group = String(group);
      return swatch;
    });
    this.accentSwatch = make("span", "index-colour-accent-line");
    this.fgSwatch = make("span", "index-colour-fg");
    swatches.append(...this.groupSwatches, this.accentSwatch, this.fgSwatch);

    this.el = make("div", "index-map-box");
    this.el.append(this.canvas, tools, this.label, swatches);

    this.canvas.addEventListener("pointerdown", (event) => this.onPointerDown(event));
    this.canvas.addEventListener("pointermove", (event) => this.onPointerMove(event));
    this.canvas.addEventListener("pointerup", (event) => this.onPointerUp(event));
    this.canvas.addEventListener("lostpointercapture", () => { this.dragging = null; });
    this.canvas.addEventListener("pointerleave", () => {
      this.pointer = null;
      this.draw();
    });
    this.canvas.addEventListener("wheel", (event) => this.onWheel(event), { passive: false });
    this.canvas.addEventListener("keydown", (event) => this.onKeyDown(event));

    this.scheme = window.matchMedia("(prefers-color-scheme: dark)");
    this.scheme.addEventListener("change", () => this.draw());
    new MutationObserver(() => this.draw()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    new ResizeObserver(() => this.draw()).observe(this.canvas);
  }

  /** Shows a map, or none with null. The same index read again keeps the camera, but its pieces may have other numbers. */
  setMap(map) {
    const isSameIndex = map !== null && map.id === this.map?.id;
    const hadChoice = this.chosen >= 0;
    Object.assign(this, { map, points: null, projected: [], chosen: -1, pressed: null });
    for (const tool of this.tools) tool.disabled = map === null;
    if (!isSameIndex) {
      this.dragging = null;
      this.view = startView();
      this.motion = wantsLessMotion() ? null : { since: performance.now() };
      this.canvas.width = 0; // the picture of the index before goes at once
    } else if (hadChoice) {
      this.glideTo([0, 0, 0]);
    }
    this.draw();
  }

  /** Brings a piece to the middle. With -1, the middle of the map comes back. */
  choose(piece) {
    if (piece === this.chosen) return;
    this.chosen = piece;
    this.glideTo(piece < 0 ? [0, 0, 0] : middleOf(this.map, piece));
    this.onChange();
  }

  glideTo(goal) {
    if (wantsLessMotion()) {
      this.motion = null;
      this.view = { ...this.view, middle: goal };
    } else {
      this.motion = { since: performance.now(), from: this.view.middle, goal };
    }
  }

  step() {
    const { since, from, goal } = this.motion;
    const passed = performance.now() - since;
    if (goal) this.view = glideView(this.view, from, goal, Math.min(1, passed / GLIDE_MS));
    else this.view = { ...this.view, turn: startView().turn + openingTurn(passed) };
    if (passed >= (goal ? GLIDE_MS : OPENING_MS)) this.motion = null;
  }

  /** Whoever moves the map ends its opening turn. */
  lookFrom(view) {
    this.view = view;
    if (!this.motion?.goal) this.motion = null;
    this.draw();
  }

  showAll() {
    this.chosen = -1;
    this.motion = null;
    this.view = startView();
    this.onChange();
  }

  /** Draws what changed, and goes on by itself while something moves. On another page it has no size, and stops. */
  draw() {
    const { width, height } = this.canvas.getBoundingClientRect();
    if (this.map === null || width === 0 || height === 0) return;
    if (this.motion) this.step();
    const dpr = window.devicePixelRatio || 1;
    const projected = [this.map, this.view, width, height];
    if (differ(projected, this.projected)) {
      this.points = projectPoints(this.map.places, this.view, width, height);
      this.projected = projected;
    }
    const isStill = !this.dragging && !this.motion?.goal; // else pieces only rush past the pointer
    const hover = this.pointer && isStill ? this.pieceAt(this.pointer) : -1;
    this.showLabel(hover, width, height);
    const theme = `${document.documentElement.dataset.theme}:${this.scheme.matches}`;
    const shown = [theme, this.points, this.chosen, this.pressed, hover, dpr];
    if (differ(shown, this.shown)) {
      if (theme !== this.shown[0]) this.readColours();
      this.shown = shown;
      this.paint(width, height, dpr, hover);
    }
    if (this.motion) {
      this.frame ||= requestAnimationFrame(() => {
        this.frame = 0;
        this.draw();
      });
    }
  }

  readColours() {
    const colourOf = (el) => getComputedStyle(el).color;
    this.colours = {
      ground: channelsOf(getComputedStyle(this.el).backgroundColor),
      groups: this.groupSwatches.map((el) => channelsOf(colourOf(el))),
      accentLine: colourOf(this.accentSwatch),
      fg: colourOf(this.fgSwatch),
    };
  }

  paint(width, height, dpr, hover) {
    const { canvas, context, map, points, chosen, pressed } = this;
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      Object.assign(canvas, { width: pixelWidth, height: pixelHeight });
      this.image = context.createImageData(pixelWidth, pixelHeight);
    }
    const dotRadius = DOT_RADIUS * Math.min(2.2, Math.sqrt(this.view.zoom));
    const radiusOf = (piece) => dotRadius * points[piece * 4 + 2];

    const [red, green, blue] = this.colours.ground;
    new Uint32Array(this.image.data.buffer).fill(((255 << 24) | (blue << 16) | (green << 8) | red) >>> 0);
    const near = chosen >= 0 ? closestPieces(map, chosen) : [];
    for (const piece of backToFront(points)) {
      const at = piece * 4;
      const { group } = map.files[map.file[piece]];
      let opacity = 0.35 + 0.65 * points[at + 3];
      if (pressed !== null && group !== pressed) opacity *= FADE;
      else if (chosen >= 0 && piece !== chosen && !near.includes(piece)) opacity *= QUIET;
      paintDot(this.image, points[at] * dpr, points[at + 1] * dpr, radiusOf(piece) * dpr, this.colours.groups[group], opacity);
    }
    context.putImageData(this.image, 0, 0);

    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    const isDrawn = (piece) => piece >= 0 && points[piece * 4 + 2] > 0;
    const ring = (piece, gap, lineWidth, strokeStyle) => {
      if (!isDrawn(piece)) return;
      Object.assign(context, { lineWidth, strokeStyle });
      context.beginPath();
      context.arc(points[piece * 4], points[piece * 4 + 1], radiusOf(piece) + gap, 0, 2 * Math.PI);
      context.stroke();
    };
    const { accentLine, fg } = this.colours;
    if (isDrawn(chosen)) {
      Object.assign(context, { lineWidth: 1, strokeStyle: accentLine, globalAlpha: 0.6 });
      context.beginPath();
      for (const piece of near.filter(isDrawn)) {
        context.moveTo(points[chosen * 4], points[chosen * 4 + 1]);
        context.lineTo(points[piece * 4], points[piece * 4 + 1]);
      }
      context.stroke();
      context.globalAlpha = 1;
    }
    for (const piece of near) ring(piece, 2.5, 1, accentLine);
    ring(chosen, 4, 2, accentLine);
    ring(hover, 3, 1.5, fg);
  }

  pieceAt([x, y], reach = REACH) {
    return this.points ? nearestPoint(this.points, x, y, reach) : -1;
  }

  /** Where the pointer is on the map. */
  placeOf({ clientX, clientY }) {
    const { left, top } = this.canvas.getBoundingClientRect();
    return [clientX - left, clientY - top];
  }

  /** Says what the piece under the pointer is, beside it and never outside of the map. */
  showLabel(piece, width, height) {
    this.label.classList.toggle("hidden", piece < 0);
    if (piece < 0) return;
    const { place, name } = pieceFacts(this.map, piece);
    this.labelPlace.textContent = place;
    this.labelName.textContent = name;
    const [x, y] = this.pointer;
    this.label.style.left = `${Math.max(0, Math.min(width - this.label.offsetWidth, x + 12))}px`;
    this.label.style.top = `${Math.max(0, Math.min(height - this.label.offsetHeight, y + 12))}px`;
  }

  onPointerDown(event) {
    if (!event.isPrimary || event.button !== 0 || this.map === null) return;
    event.preventDefault();
    this.canvas.setPointerCapture(event.pointerId);
    this.canvas.focus();
    const [x, y] = this.placeOf(event);
    this.dragging = { from: [x, y], x, y, hasMoved: false };
    this.lookFrom(this.view);
  }

  /** A second finger does nothing, or it would take over the drag of the first. */
  onPointerMove(event) {
    if (!event.isPrimary) return;
    const [x, y] = this.placeOf(event);
    this.pointer = [x, y];
    const { dragging } = this;
    if (!dragging) {
      this.draw();
      return;
    }
    dragging.hasMoved ||= Math.hypot(x - dragging.from[0], y - dragging.from[1]) >= DRAG_LIMIT;
    this.lookFrom(turnView(this.view, x - dragging.x, y - dragging.y));
    Object.assign(dragging, { x, y });
  }

  onPointerUp(event) {
    const { dragging } = this;
    if (!event.isPrimary || !dragging) return;
    this.dragging = null;
    if (dragging.hasMoved) this.draw();
    else this.choose(this.pieceAt(this.placeOf(event)));
  }

  onWheel(event) {
    event.preventDefault(); // else the page scrolls too
    if (this.map !== null) this.lookFrom(zoomView(this.view, Math.exp(-event.deltaY * WHEEL_ZOOM)));
  }

  onKeyDown(event) {
    if (this.map === null || event.ctrlKey || event.metaKey || event.altKey) return;
    const turn = (right, down) => this.lookFrom(turnView(this.view, right * KEY_TURN, down * KEY_TURN));
    const zoom = (factor) => this.lookFrom(zoomView(this.view, factor));
    const act = {
      ArrowLeft: () => turn(-1, 0),
      ArrowRight: () => turn(1, 0),
      ArrowUp: () => turn(0, -1),
      ArrowDown: () => turn(0, 1),
      "+": () => zoom(KEY_ZOOM),
      "=": () => zoom(KEY_ZOOM),
      "-": () => zoom(1 / KEY_ZOOM),
      0: () => this.showAll(),
      Home: () => this.showAll(),
      Enter: () => {
        const { width, height } = this.canvas.getBoundingClientRect();
        this.choose(this.pieceAt([width / 2, height / 2], Infinity));
      },
      Escape: this.chosen < 0 ? undefined : () => this.choose(-1),
    }[event.key];
    if (!act) return;
    event.preventDefault();
    event.stopPropagation();
    act();
  }
}
