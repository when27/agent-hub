const MAX_SIGNATURE_CHARS = 120;
const MAX_NAME_EDITS = 3;
const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const PYTHON_EXT_RE = /\.pyi?$/i;
const C_LIKE_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro",
  ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".groovy", ".gradle", ".cs",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".php", ".swift", ".dart", ".zig", ".v",
]);
const HASH_EXTENSIONS = new Set([".py", ".pyi", ".rb", ".sh", ".bash", ".zsh", ".ex", ".exs", ".r", ".pl", ".pm"]);
const OTHER_COMMENT_STYLES = new Map([
  ...[".ps1", ".psm1"].map((ext) => [ext, { line: ["#"], blocks: [["<#", "#>"]] }]),
  [".nim", { line: ["#"], blocks: [["#[", "]#"]] }],
  [".lua", { line: ["--"], blocks: [["--[[", "]]"]] }],
  [".erl", { line: ["%"], blocks: [] }],
  ...[".clj", ".cljs"].map((ext) => [ext, { line: [";"], blocks: [] }]),
]);

/** Split camelCase, acronyms, and snake_case into lowercase identifier words. */
export function identifierWords(text) {
  return String(text ?? "")
    .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2")
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(word => word.toLowerCase());
}

/** Normalize a relative path to forward slashes without leading "./". */
export function normalizeRelPath(raw) {
  return String(raw ?? "").trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

/** Shared test-file predicate used by both ranking and skip_tests filters. */
export function isTestFile(relPath) {
  return /(?:^|\/)tests?\/|\.(?:test|spec)\./i.test(String(relPath ?? ""));
}

/** Shared test/doc predicate used by ranking and text_search ordering. */
export function isTestOrDoc(relPath) {
  return isTestFile(relPath) || /(?:^|\/)docs\/|\.md$/i.test(String(relPath ?? ""));
}

/** Split text into lines without counting a trailing newline as an extra empty line. */
export function splitLines(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function unknownKindMessage(kind, kinds) {
  return `No indexed declaration has kind "${kind}". Kinds here: ${kinds.join(", ")}.`;
}

/** Refuse a kind no declaration has, naming the ones there are: an empty result would hide the mistake. */
export function checkIndexedKind(db, kind) {
  if (!kind || db.prepare("SELECT 1 FROM symbols WHERE kind = ? COLLATE NOCASE LIMIT 1").get(kind)) return;
  const kinds = db.prepare("SELECT DISTINCT lower(kind) AS kind FROM symbols WHERE kind IS NOT NULL ORDER BY 1").all();
  if (kinds.length) throw new Error(unknownKindMessage(kind, kinds.map(row => row.kind)));
}

/** Check whether any indexed file in SQLite matches a path filter predicate. */
export function hasMatchingFile(db, matcher) {
  for (const row of db.prepare("SELECT rel_path FROM files").iterate()) {
    if (matcher(row.rel_path)) return true;
  }
  return false;
}

/** Validate and compile a whole-segment relative path prefix filter. */
export function parsePathFilter(rawPath, hasAnyMatchingFile = null) {
  if (rawPath === undefined || rawPath === null) return null;
  if (typeof rawPath !== "string") throw new Error("path must be a string.");
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("path must be a non-empty relative path.");
  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-zA-Z]:/.test(slashed)) {
    throw new Error(`Absolute paths are not allowed: "${rawPath}".`);
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(slashed)) {
    throw new Error(`Parent directory traversal ("..") is not allowed: "${rawPath}".`);
  }
  const normalized = slashed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const matcher = !normalized || normalized === "."
    ? () => true
    : relPath => relPath === normalized || relPath.startsWith(normalized + "/");
  if (hasAnyMatchingFile && !hasAnyMatchingFile(matcher)) {
    throw new Error(`No indexed files match path "${rawPath}".`);
  }
  return matcher;
}

/** Build validated search filters from tool arguments before touching the disk. */
export function buildFilters(args = {}, hasAnyMatchingFile = null) {
  const pathMatcher = args.path !== undefined && args.path !== null
    ? parsePathFilter(args.path, hasAnyMatchingFile)
    : null;
  let kind = null;
  if (args.kind !== undefined && args.kind !== null) {
    if (typeof args.kind !== "string" || !args.kind.trim()) {
      throw new Error("kind must be a non-empty string.");
    }
    kind = args.kind.trim().toLowerCase();
  }
  const skipTests = args.skip_tests === true;
  const hasFilter = Boolean(pathMatcher || skipTests || kind);
  const fileAllowed = relPath =>
    (!pathMatcher || pathMatcher(relPath)) && (!skipTests || !isTestFile(relPath));
  return { pathMatcher, skipTests, kind, hasFilter, fileAllowed };
}

function matchAddress(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const match = trimmed.match(/^(.+):(\d+)(?:-(\d+))?$/);
  if (!match) return null;
  const path = normalizeRelPath(match[1]);
  return path ? { path, startText: match[2], endText: match[3] } : null;
}

function addressFromMatch(match, input) {
  const start = Number(match.startText);
  const end = match.endText !== undefined ? Number(match.endText) : start;
  if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < start) {
    throw new Error(`Invalid line range in address "${input}".`);
  }
  return { path: match.path, start, end };
}

/** Split "path:line" or "path:start-end" even when the path is not an indexed file. */
export function parseAddressShape(input) {
  const match = matchAddress(input);
  return match ? addressFromMatch(match, input) : null;
}

/** Parse "path:line" or "path:start-end" only when the path matches an indexed file. */
export function parseAddress(input, isIndexedFile) {
  const match = matchAddress(input);
  if (!match || !isIndexedFile(match.path)) return null;
  return addressFromMatch(match, input);
}

/** Ensure an address symbol and an explicit path argument do not disagree. */
export function checkAddressPathAgreement(addr, rawPath) {
  if (!addr || rawPath === undefined || rawPath === null) return;
  const norm = normalizeRelPath(rawPath).replace(/\/+$/, "");
  if (norm && norm !== "." && norm !== addr.path) {
    throw new Error(`Address "${addr.path}:${addr.start}" disagrees with path "${rawPath}".`);
  }
}

export function declBounds(decl) {
  const start = Number(decl.startLine ?? decl.line);
  const rawEnd = Number(decl.endLine ?? decl.end_line);
  const end = Number.isInteger(rawEnd) && rawEnd >= start ? rawEnd : start;
  return { start, end };
}

function commentStyleForPath(relPath) {
  const base = String(relPath ?? "").replaceAll("\\", "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";
  if (C_LIKE_EXTENSIONS.has(ext)) return { line: ["//"], blocks: [["/*", "*/"]] };
  if (HASH_EXTENSIONS.has(ext)) return { line: ["#"], blocks: [] };
  return OTHER_COMMENT_STYLES.get(ext) ?? null;
}

function trimmedLine(lines, lineNo) {
  return String(lines[lineNo - 1] ?? "").trim();
}

function blockOpenBefore(lines, lineNo, block) {
  if (!block) return false;
  const [open, close] = block;
  for (let line = lineNo - 1; line >= 1; line -= 1) {
    const text = trimmedLine(lines, line);
    if (text.startsWith(open)) return !text.slice(open.length).includes(close);
    if (text.includes(close)) return false;
  }
  return false;
}

/** Classify one line as "comment", "blank" or "code" and update the block-comment state. */
function classifyCommentLine(lines, lineNo, style, block, insideBlock) {
  const trimmed = trimmedLine(lines, lineNo);
  if (insideBlock) {
    if (!trimmed) return { kind: "comment", insideBlock: true };
    if (!trimmed.includes(block[1])) return { kind: "comment", insideBlock: true };
    return trimmed.endsWith(block[1])
      ? { kind: "comment", insideBlock: false }
      : { kind: "code", insideBlock: false };
  }
  if (!trimmed) return { kind: "blank", insideBlock: false };
  if (block && trimmed.startsWith(block[0])) { // before the lines: in Lua both start with --
    const afterOpen = trimmed.slice(block[0].length);
    if (!afterOpen.includes(block[1])) return { kind: "comment", insideBlock: true };
    return afterOpen.trimEnd().endsWith(block[1])
      ? { kind: "comment", insideBlock: false }
      : { kind: "code", insideBlock: false };
  }
  if (style.line.some(marker => trimmed.startsWith(marker))) return { kind: "comment", insideBlock: false };
  return { kind: "code", insideBlock: false };
}

function decoratorEndLine(lines, startLine) {
  let depth = 0;
  const maxLine = Math.min(lines.length, startLine + 40);
  for (let lineNo = startLine; lineNo <= maxLine; lineNo += 1) {
    const text = String(lines[lineNo - 1] ?? "");
    let quote = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    }
    if (depth === 0) return lineNo;
  }
  return null;
}

function decoratorStartLine(lines, endLine) {
  const minLine = Math.max(1, endLine - 40);
  for (let candidate = endLine; candidate >= minLine; candidate -= 1) {
    if (!String(lines[candidate - 1] ?? "").trim().startsWith("@")) continue;
    if (decoratorEndLine(lines, candidate) === endLine) return candidate;
  }
  return null;
}

/** The first line of a declaration, including its export keyword and decorators. */
function declarationStartLine(decl, lines) {
  const nameLine = Number(decl.line);
  const startLine = Number(decl.startLine);
  if (Number.isInteger(startLine) && startLine >= 1 && (!Number.isInteger(nameLine) || startLine <= nameLine)) {
    return startLine;
  }
  if (!Number.isInteger(nameLine) || nameLine < 1 || nameLine > lines.length) return null;
  let top = nameLine;
  while (top > 1) {
    const previous = String(lines[top - 2] ?? "").trim();
    if (!previous) break;
    if (previous.startsWith("@") && decoratorEndLine(lines, top - 1) === top - 1) {
      top -= 1;
      continue;
    }
    if (/^export(?:\s+(?:default|declare|abstract|async))*$/.test(previous)) {
      top -= 1;
      continue;
    }
    const decoratorStart = decoratorStartLine(lines, top - 1);
    if (decoratorStart !== null) {
      top = decoratorStart;
      continue;
    }
    break;
  }
  return top;
}

/**
 * Resolve a comment-only range directly above a declaration to that declaration.
 * Returns null for other languages, ranges holding code, blank-separated comments,
 * trailing comments, docstrings and file headers.
 */
export function declarationAfterComment(declarations, lines, relPath, start, end) {
  if (!Array.isArray(declarations) || !declarations.length || !Array.isArray(lines) || !lines.length) return null;
  const style = commentStyleForPath(relPath);
  if (!style) return null;
  if (!Number.isInteger(start) || start < 1 || start > lines.length) return null;
  const rawEnd = Number.isInteger(end) && end >= start ? end : start;
  if (rawEnd > lines.length) return null;
  const block = style.blocks[0] ?? null;
  let insideBlock = blockOpenBefore(lines, start, block);
  for (let lineNo = start; lineNo <= rawEnd; lineNo += 1) {
    const line = classifyCommentLine(lines, lineNo, style, block, insideBlock);
    insideBlock = line.insideBlock;
    if (line.kind !== "comment" && (line.kind !== "blank" || lineNo === rawEnd)) return null;
  }
  let nextLine = rawEnd + 1;
  let nextKind = "";
  while (nextLine <= lines.length) {
    const line = classifyCommentLine(lines, nextLine, style, block, insideBlock);
    if (line.kind !== "comment") {
      nextKind = line.kind;
      break;
    }
    insideBlock = line.insideBlock;
    nextLine += 1;
  }
  if (nextKind !== "code") return null;
  const candidates = declarations.filter(decl => declarationStartLine(decl, lines) === nextLine);
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aBounds = declBounds(a);
    const bBounds = declBounds(b);
    return (aBounds.end - aBounds.start) - (bBounds.end - bBounds.start) ||
      aBounds.start - bBounds.start;
  });
  return candidates[0];
}

/** Resolve an address (start, end) to the innermost containing declaration or first starting inside. */
export function resolveAddressDeclaration(declarations, start, end, lines = null, relPath = null) {
  if (!Array.isArray(declarations) || !declarations.length) return null;
  const rangeEnd = Number.isInteger(end) && end >= start ? end : start;
  if (Array.isArray(lines) && lines.length) {
    const commentDecl = declarationAfterComment(
      declarations, lines, relPath ?? declarations[0]?.filePath ?? "", start, rangeEnd);
    if (commentDecl) return commentDecl;
  }
  const containing = [];
  const starting = [];
  for (const decl of declarations) {
    const bounds = declBounds(decl);
    if (!Number.isInteger(bounds.start) || bounds.start < 1) continue;
    if (bounds.start <= start && start <= bounds.end) {
      containing.push({ decl, ...bounds });
    } else if (bounds.start >= start && bounds.start <= rangeEnd) {
      starting.push({ decl, ...bounds });
    }
  }
  if (containing.length) {
    containing.sort((a, b) =>
      (a.end - a.start) - (b.end - b.start) ||
      b.start - a.start ||
      (a.decl.column ?? 0) - (b.decl.column ?? 0));
    return containing[0].decl;
  }
  if (starting.length) {
    starting.sort((a, b) =>
      a.start - b.start ||
      (a.decl.column ?? 0) - (b.decl.column ?? 0) ||
      (a.end - a.start) - (b.end - b.start));
    return starting[0].decl;
  }
  return null;
}

/** Cheap stored-only kind check: true if a kind declaration starts in the range or is its innermost container. */
export function rangeMatchesKind(declarations, startLine, endLine, kind) {
  if (!kind) return true;
  if (!Array.isArray(declarations) || !declarations.length || !Number.isInteger(startLine) || startLine < 1) {
    return false;
  }
  const end = Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine;
  let innermost = null;
  let innermostSpan = Infinity;
  for (const decl of declarations) {
    const bounds = declBounds(decl);
    if (!Number.isInteger(bounds.start) || bounds.start < 1) continue;
    const declKind = String(decl.kind ?? "").toLowerCase();
    if (bounds.start >= startLine && bounds.start <= end) {
      if (declKind === kind) return true;
    } else if (bounds.start < startLine && startLine <= bounds.end) {
      const span = bounds.end - bounds.start;
      if (!innermost || span < innermostSpan || (span === innermostSpan && bounds.start > innermost.start)) {
        innermost = { start: bounds.start, kind: declKind };
        innermostSpan = span;
      }
    }
  }
  return Boolean(innermost && innermost.kind === kind);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isTypeBracePrefix(joined) {
  const trimmed = joined.trimEnd();
  if (!trimmed) return false;
  const last = trimmed[trimmed.length - 1];
  if (last === "<" || last === ":" || last === "|" || last === "&" || last === ",") return true;
  return /\bextends$/.test(trimmed);
}

function collectSignatureSpan(lines, startLine, endLine, isPython) {
  const maxLine = Math.min(lines.length, startLine + 8, Math.max(startLine, endLine));
  let joined = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  let quote = null;
  let escaped = false;
  let sawAssignment = false;

  for (let lineNo = startLine; lineNo <= maxLine; lineNo++) {
    const text = lines[lineNo - 1] ?? "";
    if (lineNo > startLine) joined += " ";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const prev = i > 0 ? text[i - 1] : "";
      const next = i + 1 < text.length ? text[i + 1] : "";
      if (escaped) {
        joined += ch;
        escaped = false;
        continue;
      }
      if (quote) {
        joined += ch;
        if (ch === "\\") escaped = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || (!isPython && ch === "`")) {
        quote = ch;
        joined += ch;
        continue;
      }
      if (!isPython && ch === "/" && next === "/") break;
      if (isPython && ch === "#") break;

      if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]" && bracketDepth > 0) bracketDepth--;
      else if (!isPython && ch === "<" && next !== "=" && next !== "<" && prev !== "<") {
        angleDepth++;
      } else if (!isPython && ch === ">" && prev !== "=" && next !== "=" && angleDepth > 0) {
        angleDepth--;
      } else if (ch === "{") {
        if (!isPython && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 &&
          angleDepth === 0 && !isTypeBracePrefix(joined)) {
          return joined;
        }
        braceDepth++;
      } else if (ch === "}" && braceDepth > 0) {
        braceDepth--;
      }

      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) {
        if (isPython && ch === ":") return joined;
        if (!isPython && ch === ";") return joined;
        if (!isPython && ch === "=" && next === ">" && sawAssignment && !joined.trimEnd().endsWith(":")) return joined;
        if (!isPython && ch === "=" && next !== ">" && next !== "=" && prev !== "=" && prev !== "!" &&
          prev !== "<" && prev !== ">" && prev !== "+" && prev !== "-" && prev !== "*" && prev !== "/" &&
          prev !== "%" && prev !== "&" && prev !== "|" && prev !== "^" && prev !== "?" && prev !== "~") {
          sawAssignment = true;
        }
      }
      joined += ch;
    }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0 && !isPython) {
      const nextTrimmed = (lines[lineNo] ?? "").trim();
      if (!nextTrimmed.startsWith("{") && !nextTrimmed.startsWith("=>") && !nextTrimmed.startsWith("extends ")) {
        break;
      }
    }
  }
  return joined;
}

function cutLabel(text, maxChars) {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1) + "\u2026";
}

/** Split `lhs = rhs` at the top-level assignment, ignoring arrows, comparisons and type annotations. */
function splitTopLevelAssignment(text) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : "";
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "<" && next !== "=" && next !== "<" && prev !== "<") angleDepth++;
    else if (ch === ">" && prev !== "=" && next !== "=" && angleDepth > 0) angleDepth--;
    if (ch !== "=" || parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0 || angleDepth !== 0) continue;
    if (next === ">" || next === "=" || prev === "=" || prev === "!" || prev === "<" || prev === ">" ||
      prev === "+" || prev === "-" || prev === "*" || prev === "/" || prev === "%" || prev === "&" ||
      prev === "|" || prev === "^" || prev === "?" || prev === "~") continue;
    return { lhs: text.slice(0, i).trim(), rhs: text.slice(i + 1).trim() };
  }
  return null;
}

/** The end of a JavaScript name in a pattern. `\b` misses names that end with `$`. */
const NAME_END = "(?![\\w$])";

/** Normalize a function expression or arrow value to `async qualified(params)`. */
function formatFunctionValue(rhs, qualified) {
  const fnMatch = rhs.match(/^(async\s+)?(?:function\s*\*?\s*(?:[A-Za-z_$][\w$]*\s*)?)?(\(.*)$/);
  if (fnMatch) return `${fnMatch[1] ? "async " : ""}${qualified}${fnMatch[2]}`;
  const singleArgArrow = rhs.match(/^(async\s+)?([a-zA-Z_$][\w$]*)\s*$/);
  if (singleArgArrow) return `${singleArgArrow[1] ? "async " : ""}${qualified}(${singleArgArrow[2]})`;
  return "";
}

/** Format a declaration signature from live file lines according to Plan Part B rules. */
export function formatSignature(decl, lines, relPath, maxChars = MAX_SIGNATURE_CHARS, { bareNested = false } = {}) {
  const name = String(decl.name ?? "");
  const effectiveContainer = bareNested ? null : decl.container;
  const qualified = bareNested ? name : (decl.qualified ?? (effectiveContainer ? `${effectiveContainer}.${name}` : name));
  if (!name) return cutLabel(qualified, maxChars);
  const isJsTs = JS_TS_EXT_RE.test(relPath);
  const isPython = PYTHON_EXT_RE.test(relPath);
  if (!isJsTs && !isPython) return cutLabel(qualified, maxChars);

  const bounds = declBounds(decl);
  if (!Array.isArray(lines) || bounds.start < 1 || bounds.start > lines.length) {
    return cutLabel(qualified, maxChars);
  }
  let sigStart = bounds.start;
  const maxScan = Math.min(lines.length, bounds.end);
  while (sigStart < maxScan && (lines[sigStart - 1] ?? "").trim().startsWith("@")) {
    const decoratorEnd = decoratorEndLine(lines, sigStart);
    sigStart = decoratorEnd === null ? sigStart + 1 : decoratorEnd + 1;
  }
  const firstLine = lines[sigStart - 1] ?? "";
  if (!firstLine.includes(name)) return cutLabel(qualified, maxChars);

  let sig = collectSignatureSpan(lines, sigStart, bounds.end, isPython).replace(/\s+/g, " ").trim();
  if (!sig) return cutLabel(qualified, maxChars);

  if (isPython) {
    if (/^async\s+def\s+/.test(sig)) sig = "async " + sig.replace(/^async\s+def\s+/, "");
    else if (/^def\s+/.test(sig)) sig = sig.replace(/^def\s+/, "");
    if (effectiveContainer) {
      const re = new RegExp(`^(async\\s+)?${escapeRegExp(name)}\\b`);
      sig = sig.replace(re, `$1${qualified}`);
    }
  } else {
    sig = sig.replace(/^(?:export\s+(?:default\s+)?|default\s+|declare\s+)+/, "");
    const varDecl = new RegExp(`^(?:const|let|var)\\s+${escapeRegExp(name)}${NAME_END}`).test(sig);
    if (varDecl) {
      const assignment = splitTopLevelAssignment(sig);
      sig = assignment ? formatFunctionValue(assignment.rhs, qualified) : "";
      if (!sig) return cutLabel(qualified, maxChars);
    } else {
      const leading = new RegExp(`^((?:(?:async|static|get|set)\\s+)*)${escapeRegExp(name)}${NAME_END}`);
      const assignment = decl.container ? splitTopLevelAssignment(sig) : null;
      const words = assignment?.lhs.match(leading)?.[1];
      const fieldValue = words === undefined ? "" : formatFunctionValue(assignment.rhs, qualified);
      if (fieldValue) {
        sig = words + fieldValue;
      } else {
        sig = sig.replace(/^(async\s+)?function\s*\*?\s+/, "$1");
        if (effectiveContainer) sig = sig.replace(leading, (_, before) => before + qualified);
      }
    }
  }

  sig = sig.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/,? \)/g, ")").trim(); // parameters on their own lines
  if (!sig.includes(name)) return cutLabel(qualified, maxChars);
  return cutLabel(sig, maxChars);
}

/** Label a hit range using declarations in that file and live file lines. */
export function describeRange(
  decls,
  lines,
  relPath,
  startLine,
  endLine,
  { query = "", kind = null, maxLabelChars = 80 } = {},
) {
  if (!Array.isArray(decls) || !decls.length || !Number.isInteger(startLine) || startLine < 1) {
    return { label: "", kind: null, decl: null };
  }
  const end = Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine;
  const items = decls.map(d => {
    const bounds = declBounds(d);
    const qualified = d.qualified ?? (d.container ? `${d.container}.${d.name}` : d.name);
    return { decl: d, ...bounds, qualified, kind: d.kind ? String(d.kind).toLowerCase() : null };
  });

  let starting = items.filter(item => item.start >= startLine && item.start <= end);
  if (kind && starting.length) {
    starting = starting.filter(item => item.kind === kind);
  }
  if (starting.length === 1) {
    const item = starting[0];
    return {
      label: formatSignature({ ...item.decl, qualified: item.qualified }, lines, relPath, maxLabelChars),
      kind: item.kind,
      decl: item.decl,
    };
  }
  if (starting.length > 1) {
    const exact = starting.find(item => item.start === startLine && item.end === end);
    if (exact) {
      return {
        label: formatSignature({ ...exact.decl, qualified: exact.qualified }, lines, relPath, maxLabelChars),
        kind: exact.kind,
        decl: exact.decl,
      };
    }
    const qWords = new Set(identifierWords(query));
    const ranked = [...starting].sort((a, b) => {
      let aScore = 0;
      let bScore = 0;
      for (const w of identifierWords(a.qualified)) if (qWords.has(w)) aScore++;
      for (const w of identifierWords(b.qualified)) if (qWords.has(w)) bScore++;
      return bScore - aScore || a.start - b.start;
    });
    const shown = ranked.slice(0, 3).map(item => item.qualified);
    const extra = ranked.length > 3 ? ` +${ranked.length - 3}` : "";
    return { label: cutLabel(shown.join(", ") + extra, maxLabelChars), kind: null, decl: null };
  }

  const commentDecl = declarationAfterComment(decls, lines, relPath, startLine, end);
  if (commentDecl) {
    const qualified = commentDecl.qualified ??
      (commentDecl.container ? `${commentDecl.container}.${commentDecl.name}` : commentDecl.name);
    const signature = formatSignature(
      { ...commentDecl, qualified }, lines, relPath, Math.max(1, maxLabelChars - "above ".length));
    return {
      label: cutLabel(`above ${signature}`, maxLabelChars),
      kind: commentDecl.kind ? String(commentDecl.kind).toLowerCase() : null,
      decl: commentDecl,
    };
  }

  const containing = items.filter(item => item.start < startLine && startLine <= item.end);
  if (containing.length) {
    containing.sort((a, b) => (a.end - a.start) - (b.end - b.start) || b.start - a.start);
    const item = containing[0];
    return {
      label: cutLabel(`in ${item.qualified} (${item.start}-${item.end})`, maxLabelChars),
      kind: item.kind,
      decl: item.decl,
    };
  }
  return { label: "", kind: null, decl: null };
}

/** Changes needed to turn one text into the other, or Infinity once it is sure to be more than `max`. */
function editDistance(a, b, max) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    let least = prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = prev[j];
      prev[j] = a[i - 1] === b[j - 1]
        ? diag
        : 1 + Math.min(diag, prev[j], prev[j - 1]);
      least = Math.min(least, prev[j]);
      diag = next;
    }
    if (least > max) return Infinity; // later rows never get smaller
  }
  return prev[b.length];
}

/** Suggest up to 3 close symbol names with their addresses, scoring before checking disk/allowed. */
export function suggestSymbols(candidates, query, limit = 3, isAllowed = null) {
  const clean = String(query ?? "").trim().toLowerCase();
  if (!clean) return [];
  const qWords = [...new Set(identifierWords(clean))];
  const scored = [];
  for (const cand of candidates) {
    const name = String(cand.name ?? "");
    const relPath = String(cand.relPath ?? cand.rel_path ?? cand.filePath ?? cand.path ?? "");
    const line = Number(cand.line ?? cand.startLine);
    if (!name || !relPath || !Number.isInteger(line) || line < 1) continue;
    const qualified = cand.qualified ?? (cand.container ? `${cand.container}.${name}` : name);
    const lowerName = name.toLowerCase();
    const lowerQual = qualified.toLowerCase();
    let score = 0;
    if (lowerName === clean || lowerQual === clean) score += 100;
    else if (lowerName.startsWith(clean) || lowerQual.startsWith(clean)) score += 60;
    else if (lowerName.includes(clean) || lowerQual.includes(clean) || clean.includes(lowerName)) score += 40;

    // Splitting a name into words is the slow part, so first look whether it holds one of them at all.
    const shared = qWords.filter(word => lowerQual.includes(word));
    if (shared.length) for (const w of identifierWords(qualified)) if (shared.includes(w)) score += 20;

    if (Math.abs(lowerName.length - clean.length) <= MAX_NAME_EDITS) {
      const dist = editDistance(clean, lowerName, MAX_NAME_EDITS);
      if (dist <= MAX_NAME_EDITS) score += (MAX_NAME_EDITS + 1 - dist) * 15;
    }
    if (score > 0) {
      const end = Number(cand.endLine ?? cand.end_line);
      const addr = `${relPath}:${line}${Number.isInteger(end) && end > line ? "-" + end : ""}`;
      scored.push({ score, text: `${qualified} (${addr})`, relPath, line, qualified });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath) || a.line - b.line);
  const results = [];
  const seen = new Set();
  for (const item of scored) {
    const key = `${item.relPath}\u0000${item.line}\u0000${item.qualified}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isAllowed && !isAllowed(item.relPath)) continue;
    results.push(item.text);
    if (results.length >= limit) break;
  }
  return results;
}
