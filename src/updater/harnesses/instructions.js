import { SKILL_START, SKILL_END, pointerBlock, applyManagedBlock, markerSpans, normalizeOutside } from "./markers.js";

export function createInstructionTransform({ path, pointer, uninstall }) {
  const block = uninstall ? "" : pointerBlock(pointer);
  return text => {
    if (uninstall) markerSpans(text, SKILL_START, SKILL_END);
    else markerSpans(text, SKILL_START, SKILL_END);
    const beforeOutside = normalizeOutside(text, SKILL_START, SKILL_END);
    const result = applyManagedBlock(text, {
      start: SKILL_START,
      end: SKILL_END,
      block,
      uninstall,
    });
    const afterOutside = normalizeOutside(result.text, SKILL_START, SKILL_END);
    if (afterOutside !== beforeOutside) throw new Error(`Refusing to change unrelated content in ${path}`);
    const spans = markerSpans(result.text, SKILL_START, SKILL_END);
    if (uninstall) {
      if (spans.length !== 0) throw new Error(`Failed to remove managed block in ${path}`);
    } else {
      if (spans.length !== 1 || !result.text.includes(block.trimEnd())) {
        throw new Error(`Failed to install managed block in ${path}`);
      }
    }
    return result.text;
  };
}
