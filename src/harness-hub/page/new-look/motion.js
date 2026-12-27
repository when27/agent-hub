// Short movements of the new look: something moves only when it has just changed in front of the user. Colours and outlines
// have transitions in the style sheets instead. The native window has the same times in
// rust/crates/harness-hub-ui/src/new_look/motion.rs.

/** A helper joins: first its line, then its badge. */
export const JOIN_LINE_MS = 100;
export const JOIN_MS = 180;
/** The outline moves to the chosen preset, and its badges line up. */
export const CHOOSE_MS = 200;
/** Everybody is done: the checks along the crew strip, then the spark. */
export const DONE_MS = 250;

/** Fast first, then slower. `POP` goes a little too far and comes back. */
const EASE_OUT = "cubic-bezier(0.33, 1, 0.68, 1)";
const POP = "cubic-bezier(0.34, 1.56, 0.64, 1)";

const wantsLessMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Moves `element` from the first of `frames` to the last, once. Until `startMs` it waits in the first one. */
export function move(element, frames, { startMs = 0, lengthMs, easing = EASE_OUT, ...options }) {
  if (!element || wantsLessMotion()) return;
  element.animate(frames, { delay: startMs, duration: lengthMs, easing, fill: "backwards", ...options });
}

export function popIn(element, startMs, lengthMs) {
  move(element, [{ transform: "scale(0)" }, { transform: "none" }], { startMs, lengthMs, easing: POP });
}

/** When the turn of number `index` out of `count` comes, if the last one shall start at `lastMs`. */
export const turnMs = (index, count, lastMs) => (lastMs * index) / Math.max(1, count - 1);
