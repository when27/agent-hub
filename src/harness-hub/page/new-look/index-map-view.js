// The map of one index: a canvas that draws its pieces as dots, and the pointer, wheel and keys that turn, zoom and choose. It
// owns what is chosen on it, and knows nothing about loading.
import { makeButton } from "./controls.js";
import {
  closestPieces, dotRadius, glideView, middleOf, moveView, nearestPoint, OPENING_MS, openingTurn, pieceFacts, projectPoints, startView,
  strandCurve, turnView, zoomAt, zoomView,
} from "./indexes-model.js";
import { make } from "./sidebar.js";

const GLIDE_MS = 350;
const DRAG_LIMIT = 4;
/** How near to a point the pointer has to be. */
const REACH = 9;
const KEY_TURN = 24;
const KEY_ZOOM = 1.25;
/** A button that is held down begins to go on after this time, and then takes so long for a whole step. */
const HOLD_DELAY_MS = 300;
const HOLD_STEP_MS = 130;
const WHEEL_ZOOM = 0.0015;
/** A browser turns a pinch into a wheel with Ctrl, whose way is 100 times the logarithm of the zoom. */
const PINCH_ZOOM = 0.01;
/** After such a pause the wheel or the trackpad starts anew. */
const WHEEL_PAUSE_MS = 200;
/** Pixels for a pixel, a line and a page of a wheel. */
const WHEEL_UNITS = [1, 33, 300];
const STRAND_OPACITY = 0.45;
const TWIG_OPACITY = 0.3;
const MIDDLE_RADIUS = 4.5;
/** What a point keeps of its opacity while another folder is pressed, or while a piece is chosen that it isn't close to. */
const FADE = 0.12;
const QUIET = 0.35;
/** The folders with a colour of their own, and the rest. */
const COLOURS = 7;

/** A computed colour such as "rgb(1, 2, 3)" as 0x030201, the way a picture has it. */
function packedColour(colour) {
  const [red, green, blue] = colour.match(/[\d.]+/g).map(Number);
  return (blue << 16) | (green << 8) | red;
}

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

/** The wheel of a mouse goes in whole notches. Two fingers on a trackpad hardly ever start with exactly one. */
const isMouseWheel = ({ deltaX, deltaMode, wheelDeltaY }) => deltaX === 0 && (deltaMode > 0 || (wheelDeltaY !== 0 && wheelDeltaY % 120 === 0));

/** Mixes a `share` of a colour into a pixel, both as numbers like 0xBBGGRR. Red and blue take one step together. */
function mix(pixels, at, colour, share) {
  const pixel = pixels[at];
  const part = share * 256;
  const redBlue = (pixel & 0xff00ff) + (Math.imul((colour & 0xff00ff) - (pixel & 0xff00ff), part) >> 8);
  const green = (pixel & 0xff00) + (Math.imul((colour & 0xff00) - (pixel & 0xff00), part) >> 8);
  pixels[at] = 0xff000000 | (redBlue & 0xff00ff) | (green & 0xff00);
}

/** Mixes a round dot into the picture. Thousands of these are many times faster than as many calls of the canvas. */
function paintDot({ pixels, width, height }, x, y, radius, colour, opacity) {
  const reach = radius + 0.5;
  const right = Math.min(width - 1, Math.floor(x + reach));
  const bottom = Math.min(height - 1, Math.floor(y + reach));
  for (let row = Math.max(0, Math.floor(y - reach)); row <= bottom; row += 1) {
    for (let column = Math.max(0, Math.floor(x - reach)); column <= right; column += 1) {
      const covered = reach - Math.sqrt((column + 0.5 - x) ** 2 + (row + 0.5 - y) ** 2); // the edge is one soft pixel wide
      if (covered > 0) mix(pixels, row * width + column, colour, Math.min(1, covered) * opacity);
    }
  }
}

/** Mixes a line into the picture, one pixel wide: in each step along its longer side, two pixels share it. */
function paintLine({ pixels, width, height }, fromX, fromY, toX, toY, colour, opacity) {
  const isSteep = Math.abs(toY - fromY) > Math.abs(toX - fromX);
  const from = isSteep ? fromY : fromX;
  const to = isSteep ? toY : toX;
  const side = isSteep ? fromX : fromY;
  const slope = to === from ? 0 : ((isSteep ? toX : toY) - side) / (to - from);
  const breadth = isSteep ? width : height;
  const step = isSteep ? width : 1;
  const sideStep = isSteep ? 1 : width;
  // The last pixel is the first one of the next piece of a curve, and must not be painted twice.
  const last = Math.min(isSteep ? height : width, Math.round(Math.max(from, to)));
  for (let along = Math.max(0, Math.round(Math.min(from, to))); along < last; along += 1) {
    const beside = side + (along - from) * slope;
    const low = Math.floor(beside);
    if (low < 0 || low + 1 >= breadth) continue;
    const at = along * step + low * sideStep;
    mix(pixels, at, colour, (1 - beside + low) * opacity);
    mix(pixels, at + sideStep, colour, (beside - low) * opacity);
  }
}

const differ = (left, right) => left.some((part, i) => part !== right[i]);

function makeTool(icon, name) {
  const button = makeButton("is-icon is-small", icon);
  button.title = name;
  button.setAttribute("aria-label", name);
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
    this.held = new Map(); // where the mouse button or each finger is that holds the map, by its pointer's id
    this.pressedAt = null; // where a press began that may become a click
    this.wheel = { at: -Infinity, isMouse: false };
    this.motion = null; // what moves by itself: { since } while the map turns when it opens, { since, from, goal } for a glide
    this.hold = null; // { since, change, steps } while a button is held down
    this.projected = []; // what `points` were made from
    this.shown = []; // everything else that the last picture depends on
    this.frame = 0;

    this.canvas = make("canvas", "index-map-canvas");
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("role", "application");
    this.canvas.setAttribute("aria-describedby", "index-map-lead index-map-hint");
    this.context = this.canvas.getContext("2d");
    const fit = makeTool("fit", "Show the whole map");
    fit.addEventListener("click", () => this.showAll());
    this.tools = [
      this.makeMover("minus", "Zoom out", (view, steps) => zoomView(view, KEY_ZOOM ** -steps)),
      this.makeMover("caret-up", "Turn up", (view, steps) => turnView(view, 0, -KEY_TURN * steps)),
      this.makeMover("plus", "Zoom in", (view, steps) => zoomView(view, KEY_ZOOM ** steps)),
      this.makeMover("caret-left", "Turn left", (view, steps) => turnView(view, -KEY_TURN * steps, 0)),
      fit,
      this.makeMover("caret-right", "Turn right", (view, steps) => turnView(view, KEY_TURN * steps, 0)),
      this.makeMover("caret-down", "Turn down", (view, steps) => turnView(view, 0, KEY_TURN * steps)),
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
    this.canvas.addEventListener("lostpointercapture", (event) => this.held.delete(event.pointerId));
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

  /** A button that changes the view by a step, and goes on while it is held down. */
  makeMover(icon, name, change) {
    const button = makeTool(icon, name);
    let wasHeld = false;
    const release = () => {
      if (this.hold?.change !== change) return;
      wasHeld = this.hold.steps > 0;
      this.hold = null;
    };
    button.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      wasHeld = false;
      this.hold = { since: performance.now(), change, steps: 0 };
      this.lookFrom(this.view);
    });
    for (const type of ["pointerup", "pointerleave", "pointercancel"]) button.addEventListener(type, release);
    window.addEventListener("blur", release); // the button may come up in another program
    button.addEventListener("contextmenu", (event) => event.preventDefault()); // a finger that holds it asks for one
    button.addEventListener("click", (event) => {
      if (event.detail > 0 && wasHeld) return; // it has moved enough. A click of the keyboard has no detail.
      this.lookFrom(change(this.view, 1));
    });
    return button;
  }

  /** Shows a map, or none with null. The same index read again keeps the camera, but its pieces may have other numbers. */
  setMap(map) {
    const isSameIndex = map !== null && map.id === this.map?.id;
    const hadChoice = this.chosen >= 0;
    Object.assign(this, { map, points: null, projected: [], chosen: -1, pressed: null });
    for (const tool of this.tools) tool.disabled = map === null;
    this.hold = null;
    if (!isSameIndex) {
      this.held.clear();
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

  /** Goes on as far as the held button got since the last picture. */
  goOn() {
    const { since, change, steps: before } = this.hold;
    this.hold.steps = Math.max(0, performance.now() - since - HOLD_DELAY_MS) / HOLD_STEP_MS;
    this.view = change(this.view, this.hold.steps - before);
  }

  step() {
    const { since, from, goal } = this.motion;
    const passed = performance.now() - since;
    if (goal) this.view = glideView(this.view, from, goal, Math.min(1, passed / GLIDE_MS));
    else this.view = { ...this.view, turn: startView().turn + openingTurn(passed) };
    if (passed >= (goal ? GLIDE_MS : OPENING_MS)) this.motion = null;
  }

  /** Whoever turns the map ends what moves by itself, but a glide goes on until somebody moves the middle too. */
  lookFrom(view) {
    if (!this.motion?.goal || view.middle !== this.view.middle) this.motion = null;
    this.view = view;
    this.draw();
  }

  /** The piece nearest to the place stays where it is. */
  zoomTo([x, y], factor, view) {
    const { width, height } = this.canvas.getBoundingClientRect();
    const piece = this.pieceAt([x, y], Infinity);
    this.lookFrom(zoomAt(view, factor, [x, y, piece < 0 ? 1 : this.points[piece * 4 + 2]], width, height));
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
    if (this.hold) this.goOn();
    const dpr = window.devicePixelRatio || 1;
    const projected = [this.map, this.view, width, height];
    if (differ(projected, this.projected)) {
      this.points = projectPoints(this.map.places, this.view, width, height);
      this.projected = projected;
    }
    const isStill = this.held.size === 0 && !this.motion?.goal; // else pieces only rush past the pointer
    const hover = this.pointer && isStill ? this.pieceAt(this.pointer) : -1;
    this.showLabel(hover, width, height);
    const theme = `${document.documentElement.dataset.theme}:${this.scheme.matches}`;
    const shown = [theme, this.points, this.chosen, this.pressed, hover, dpr];
    if (differ(shown, this.shown)) {
      if (theme !== this.shown[0]) this.readColours();
      this.shown = shown;
      this.paint(width, height, dpr, hover);
    }
    if (this.motion || this.hold) {
      this.frame ||= requestAnimationFrame(() => {
        this.frame = 0;
        this.draw();
      });
    }
  }

  readColours() {
    const colourOf = (el) => getComputedStyle(el).color;
    this.colours = {
      ground: getComputedStyle(this.el).backgroundColor,
      groups: this.groupSwatches.map((el) => packedColour(colourOf(el))),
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
      this.picture = { pixels: new Uint32Array(this.image.data.buffer), width: pixelWidth, height: pixelHeight };
    }
    const radius = dotRadius(points.length / 4, this.view.zoom);
    const radiusOf = (piece) => radius * points[piece * 4 + 2];

    const { accentLine, fg, ground, groups } = this.colours;
    this.picture.pixels.fill(0xff000000 | packedColour(ground));
    const near = chosen >= 0 ? closestPieces(map, chosen) : [];
    const paintDots = (pieces) => {
      for (const piece of pieces) {
        const at = piece * 4;
        const { group } = map.files[map.file[piece]];
        let opacity = 0.35 + 0.65 * points[at + 3];
        if (pressed !== null && group !== pressed) opacity *= FADE;
        else if (chosen >= 0 && piece !== chosen && !near.includes(piece)) opacity *= QUIET;
        paintDot(this.picture, points[at] * dpr, points[at + 1] * dpr, radiusOf(piece) * dpr, groups[group], opacity);
      }
    };
    const middle = projectPoints([0, 0, 0], this.view, width, height);
    const order = backToFront(points);
    const front = order.findIndex((piece) => points[piece * 4 + 3] >= middle[3]);
    const split = front < 0 ? order.length : front;
    paintDots(order.subarray(0, split));
    this.paintLines(middle, width, height, dpr);
    paintDots(order.subarray(split));
    context.putImageData(this.image, 0, 0);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (middle[2] > 0) {
      for (const [size, fillStyle] of [[MIDDLE_RADIUS + 2, ground], [MIDDLE_RADIUS, fg]]) {
        Object.assign(context, { fillStyle });
        context.beginPath();
        context.arc(middle[0], middle[1], size, 0, 2 * Math.PI);
        context.fill();
      }
    }
    const isDrawn = (piece) => piece >= 0 && points[piece * 4 + 2] > 0;
    const ring = (piece, gap, lineWidth, strokeStyle) => {
      if (!isDrawn(piece)) return;
      Object.assign(context, { lineWidth, strokeStyle });
      context.beginPath();
      context.arc(points[piece * 4], points[piece * 4 + 1], radiusOf(piece) + gap, 0, 2 * Math.PI);
      context.stroke();
    };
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

  /** The lines from the middle to every piece: the strands, and from the end of each one to its pieces. */
  paintLines(middle, width, height, dpr) {
    const { map: { strand, strands }, points, pressed } = this;
    const [vias, ends] = [strands.via, strands.end].map((places) => projectPoints(places, this.view, width, height));
    const quiet = this.chosen >= 0 ? QUIET : 1;
    const styles = this.colours.groups.map((colour, group) => ({ colour, share: pressed !== null && group !== pressed ? FADE : quiet }));
    const line = (fromX, fromY, toX, toY, { colour, share }, opacity) => {
      paintLine(this.picture, fromX * dpr, fromY * dpr, toX * dpr, toY * dpr, colour, share * opacity);
    };
    strands.group.forEach((group, number) => {
      const curve = strandCurve(middle, vias, ends, number);
      for (let i = 2; i < curve.length; i += 2) line(curve[i - 2], curve[i - 1], curve[i], curve[i + 1], styles[group], STRAND_OPACITY);
    });
    strand.forEach((number, piece) => {
      const [at, end] = [piece * 4, number * 4];
      if (points[at + 2] === 0 || ends[end + 2] === 0) return;
      line(ends[end], ends[end + 1], points[at], points[at + 1], styles[strands.group[number]], TWIG_OPACITY);
    });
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
    if (event.button !== 0 || this.map === null || this.held.size === 2) return;
    event.preventDefault();
    this.canvas.setPointerCapture(event.pointerId);
    this.canvas.focus();
    const place = this.placeOf(event);
    this.pressedAt = this.held.size === 0 ? place : null;
    this.held.set(event.pointerId, place);
    this.lookFrom(this.view);
  }

  /** With Shift the map moves instead of turning. */
  turnOrMove(right, down, { shiftKey }) {
    const { width, height } = this.canvas.getBoundingClientRect();
    this.lookFrom(shiftKey ? moveView(this.view, right, down, width, height) : turnView(this.view, right, down));
  }

  /** One finger or the mouse turns the map. Two fingers move and zoom it. */
  onPointerMove(event) {
    const [x, y] = this.pointer = this.placeOf(event);
    const last = this.held.get(event.pointerId);
    if (!last) {
      this.draw();
      return;
    }
    if (this.pressedAt && Math.hypot(x - this.pressedAt[0], y - this.pressedAt[1]) >= DRAG_LIMIT) this.pressedAt = null;
    const [right, down] = [x - last[0], y - last[1]];
    const [, other] = [...this.held].find(([id]) => id !== event.pointerId) ?? [];
    this.held.set(event.pointerId, [x, y]);
    if (other) {
      const farFromOther = ([fromX, fromY]) => Math.max(1, Math.hypot(fromX - other[0], fromY - other[1]));
      const { width, height } = this.canvas.getBoundingClientRect();
      const moved = moveView(this.view, right / 2, down / 2, width, height);
      this.zoomTo([(x + other[0]) / 2, (y + other[1]) / 2], farFromOther([x, y]) / farFromOther(last), moved);
    } else {
      this.turnOrMove(right, down, event);
    }
  }

  onPointerUp(event) {
    if (!this.held.delete(event.pointerId)) return;
    if (this.pressedAt) this.choose(this.pieceAt(this.placeOf(event)));
    else this.draw();
    this.pressedAt = null;
  }

  /** Two fingers on a trackpad turn the map. The wheel of a mouse and a pinch zoom to the pointer. */
  onWheel(event) {
    event.preventDefault(); // else the page scrolls too
    if (this.map === null) return;
    const unit = WHEEL_UNITS[event.deltaMode];
    const [right, down] = [-event.deltaX * unit, -event.deltaY * unit];
    const zoom = (factor) => this.zoomTo(this.placeOf(event), factor, this.view);
    if (event.ctrlKey || event.metaKey) {
      zoom(Math.max(1 / KEY_ZOOM, Math.min(KEY_ZOOM, Math.exp(down * PINCH_ZOOM)))); // a notch of a mouse with Ctrl is a large pinch
      return;
    }
    if (event.timeStamp - this.wheel.at > WHEEL_PAUSE_MS) this.wheel.isMouse = isMouseWheel(event);
    this.wheel.at = event.timeStamp;
    if (this.wheel.isMouse && !event.shiftKey) zoom(Math.exp(down * WHEEL_ZOOM));
    else this.turnOrMove(right, down, event);
  }

  onKeyDown(event) {
    if (this.map === null || event.ctrlKey || event.metaKey || event.altKey) return;
    const { width, height } = this.canvas.getBoundingClientRect();
    const turn = (right, down) => this.turnOrMove(right * KEY_TURN, down * KEY_TURN, event);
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
      Enter: () => this.choose(this.pieceAt([width / 2, height / 2], Infinity)),
      Escape: this.chosen < 0 ? undefined : () => this.choose(-1),
    }[event.key];
    if (!act) return;
    event.preventDefault();
    event.stopPropagation();
    act();
  }
}
