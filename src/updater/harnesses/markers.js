export const SKILL_START = "<!-- agent-hub:skills -->";
export const SKILL_END = "<!-- /agent-hub:skills -->";
export const DSH_START = "# agent-hub:skills";
export const DSH_END = "# /agent-hub:skills";

export function pointerBlock(pointer) {
  if (typeof pointer !== "string" || pointer.trim() === "") {
    throw new Error("A skill pointer string is required");
  }
  let block = pointer.trimEnd();
  if (!block.includes(SKILL_START)) block = `${SKILL_START}\n${block}\n${SKILL_END}`;
  if (!block.includes(SKILL_END)) throw new Error("Skill pointer is missing its closing marker");
  return block;
}

export function markerSpans(text, start, end) {
  const spans = [];
  let cursor = 0;
  while (cursor <= text.length) {
    const open = text.indexOf(start, cursor);
    if (open < 0) break;
    const strayClose = text.indexOf(end, cursor);
    if (strayClose >= 0 && strayClose < open) throw new Error("Malformed managed block: unexpected closing marker");
    const close = text.indexOf(end, open + start.length);
    if (close < 0) throw new Error("Malformed managed block: incomplete block");
    const nested = text.indexOf(start, open + start.length);
    if (nested >= 0 && nested < close) throw new Error("Malformed managed block: nested opening marker");
    spans.push({ start: open, end: close + end.length });
    cursor = close + end.length;
  }
  if (text.indexOf(end, cursor) >= 0) throw new Error("Malformed managed block: unexpected closing marker");
  return spans;
}

function removeSpan(text, span) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let start = span.start;
  let end = span.end;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, start))) start = lineStart;
  if (text.startsWith("\r\n", end)) end += 2;
  else if (text[end] === "\n") end += 1;
  let left = text.slice(0, start);
  let right = text.slice(end);
  if (!left && !right) return "";
  const leftNewlines = left.match(/(?:\r?\n)+$/)?.[0] ?? "";
  const rightNewlines = right.match(/^(?:\r?\n)+/)?.[0] ?? "";
  if (!leftNewlines && !rightNewlines) return left + right;
  if (leftNewlines || rightNewlines) {
    left = left.slice(0, left.length - leftNewlines.length);
    right = right.slice(rightNewlines.length);
    if (!left) return right;
    if (!right) return left + eol;
    const leftCount = (leftNewlines.match(/\n/g) ?? []).length;
    const rightCount = (rightNewlines.match(/\n/g) ?? []).length;
    const count = Math.min(2, leftCount + rightCount);
    return left + eol.repeat(count) + right;
  }
  return left + right;
}

export function applyManagedBlock(text, { start, end, block, uninstall, stripEmptyFlow = false }) {
  const spans = markerSpans(text, start, end);
  const normalizedBlock = block.trimEnd();
  let next = text;
  if (uninstall) {
    if (spans.length === 0) return { text, changed: false };
    for (let index = spans.length - 1; index >= 0; index--) next = removeSpan(next, spans[index]);
    return { text: next, changed: true };
  }
  if (stripEmptyFlow && spans.length === 0) {
    next = next.replace(/^[ \t]*\[[ \t]*\][ \t]*(?:(#[^\r\n]*\r?\n?)|\r?\n|$)/m, "$1");
  }
  if (spans.length === 0) {
    if (next === "") return { text: `${normalizedBlock}\n`, changed: true };
    const eol = next.includes("\r\n") ? "\r\n" : "\n";
    const separator = /(?:\r?\n){2}$/.test(next) ? "" : /(?:\r?\n)$/.test(next) ? eol : eol + eol;
    return { text: `${next}${separator}${normalizedBlock}\n`, changed: true };
  }
  for (let index = spans.length - 1; index >= 1; index--) next = removeSpan(next, spans[index]);
  const first = spans[0];
  const atEnd = first.end >= text.length;
  next = next.slice(0, first.start) + normalizedBlock + next.slice(first.end);
  if (atEnd && !next.endsWith("\n")) next += text.includes("\r\n") ? "\r\n" : "\n";
  return { text: next, changed: true };
}

export function stripManagedBlocks(text, start, end) {
  const spans = markerSpans(text, start, end);
  let next = text;
  for (let index = spans.length - 1; index >= 0; index--) next = removeSpan(next, spans[index]);
  return next;
}

export function normalizeOutside(text, start, end) {
  return stripManagedBlocks(text, start, end)
    .replaceAll("\r\n", "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}
