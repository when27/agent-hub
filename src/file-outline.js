import {
  checkIndexedKind,
  formatSignature,
  normalizeRelPath,
  parseAddress,
  parsePathFilter,
  splitLines,
} from "./symbol-map.js";

const MAX_OUTLINE_DECLS = 120;
const MAX_OUTLINE_CHARS = 12000;
const NOTE_RESERVE_CHARS = 120;

/**
 * Compute nesting depth from line ranges (outer/wider ranges enclose inner ones). Lines alone cannot tell a member from
 * a neighbour that starts on the same line, so there the container decides.
 */
function assignNesting(decls) {
  const sorted = [...decls].sort((a, b) =>
    a.start - b.start || (a.column ?? 0) - (b.column ?? 0) || (b.end - b.start) - (a.end - a.start));
  const stack = [];
  return sorted.map(decl => {
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (decl.end <= top.end && (decl.start > top.start || decl.container === top.name)) break;
      stack.pop();
    }
    const depth = stack.length;
    stack.push(decl);
    return { ...decl, depth };
  });
}

export function runFileOutline({ db, allowed, read }, args = {}) {
  parsePathFilter(args.path);
  const indexedFile = db.prepare("SELECT 1 FROM files WHERE rel_path = ?");
  const address = parseAddress(args.path, relPath => Boolean(indexedFile.get(relPath)));
  const relPath = address ? address.path : normalizeRelPath(args.path).replace(/\/+$/, "");
  if (!relPath || relPath === ".") {
    throw new Error('Supply a file path. Try find_files to locate indexed files.');
  }
  const indexed = db.prepare("SELECT 1 FROM files WHERE rel_path = ?").get(relPath);
  if (!indexed) {
    throw new Error(`File not found in index: "${args.path}". Try find_files to locate indexed files.`);
  }
  if (!allowed(relPath)) {
    throw new Error("File outside the current snapshot.");
  }

  let kind = null;
  if (args.kind !== undefined && args.kind !== null) {
    if (typeof args.kind !== "string" || !args.kind.trim()) {
      throw new Error("kind must be a non-empty string.");
    }
    kind = args.kind.trim().toLowerCase();
  }

  const text = read(relPath);
  const lines = splitLines(text);
  const rows = db.prepare(
    "SELECT name, kind, line, column, end_line, container FROM symbols WHERE rel_path = ? ORDER BY line, end_line, column",
  ).all(relPath);

  let decls = rows
    .filter(row => Number.isInteger(row.line) && row.line >= 1)
    .map(row => ({
      name: row.name,
      kind: row.kind ? String(row.kind).toLowerCase() : null,
      line: row.line,
      column: row.column ?? 0,
      end_line: Number.isInteger(row.end_line) && row.end_line >= row.line ? row.end_line : row.line,
      container: row.container,
      start: row.line,
      end: Number.isInteger(row.end_line) && row.end_line >= row.line ? row.end_line : row.line,
    }));

  if (kind) {
    checkIndexedKind(db, kind);
    decls = decls.filter(d => d.kind === kind);
  }

  const header = `${relPath} (${lines.length} lines)`;
  if (!decls.length) {
    return `${header}\nNo declarations indexed${kind ? ` of kind "${kind}"` : ""}.`;
  }

  let items = assignNesting(decls);
  const totalCount = items.length;
  let maxDepth = items.reduce((deepest, item) => Math.max(deepest, item.depth), 0);
  while (items.length > MAX_OUTLINE_DECLS && maxDepth > 0) {
    const tooDeep = maxDepth--;
    items = items.filter(item => item.depth < tooDeep);
  }
  const deepCount = totalCount - items.length;
  items = items.slice(0, MAX_OUTLINE_DECLS);

  const outLines = [header];
  let usedChars = header.length;
  let lastShown = items[0];
  for (const item of items) {
    const indent = "  ".repeat(item.depth);
    const range = item.end > item.start ? `${item.start}-${item.end}` : String(item.start);
    const sig = formatSignature(item, lines, relPath, 120, { bareNested: item.depth > 0 });
    const line = `${indent}${range} ${sig}`;
    if (usedChars + line.length + 1 > MAX_OUTLINE_CHARS - NOTE_RESERVE_CHARS) break;
    outLines.push(line);
    usedChars += line.length + 1;
    lastShown = item;
  }

  const shownCount = outLines.length - 1;
  if (shownCount < totalCount) {
    const reasons = [
      ...(deepCount ? [`${deepCount} nested ones left out`] : []),
      ...(shownCount + deepCount < totalCount ? [`cut after line ${lastShown.end}`] : []),
    ];
    outLines.push(`[agent-hub: showing ${shownCount} of ${totalCount} declarations: ${reasons.join("; ")}]`);
  }
  return outLines.join("\n");
}
