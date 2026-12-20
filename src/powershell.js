// Lightweight PowerShell scanner for .ps1 and .psm1 files.
// Tree-sitter-wasms ships no PowerShell grammar, so comments and strings are masked first,
// then declarations are found and closed by brace matching. Everything stays linear and bounded.
import { SYMBOL_LIMITS } from "./symbols.js";
import { loadNativeSearch } from "./native-search.js";

const DEFAULT_MAX_RELATIONS_PER_FILE = 2000;
const DEFAULT_MAX_CALLER_LENGTH = 300;

const DECLARATION_PATTERN =
  /(?<![\w$.:-])(?:(function|filter|workflow)[ \t\r\n]+(?:(?:global|script|local|private|using):)?([A-Za-z_][\w-]*(?:\.[\w-]+)*)|(class|enum)[ \t\r\n]+(?:(?:global|script|local|private|using):)?([A-Za-z_][\w-]*))/gi;
const VERB_NOUN_PATTERN = /^[A-Za-z][A-Za-z0-9]*-[A-Za-z][A-Za-z0-9]*$/;
const KEYWORDS = new Set([
  "begin", "break", "catch", "class", "continue", "data", "do", "dynamicparam", "else",
  "elseif", "end", "enum", "exit", "filter", "finally", "for", "foreach", "from", "function",
  "if", "in", "param", "process", "return", "switch", "throw", "trap", "try", "until",
  "using", "while", "workflow",
]);

function positiveLimit(value, fallback) {
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}

function cleanName(value, maxLength) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  return trimmed;
}

function lineStartsFor(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function positionAt(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= offset) low = middle + 1;
    else high = middle - 1;
  }
  const line = Math.max(1, high + 1);
  return { line, column: Math.max(1, offset - starts[line - 1] + 1) };
}

function lastLineNumber(text, starts) {
  const trailingNewline = starts.length > 1 && /[\r\n]$/.test(text);
  return Math.max(1, starts.length - (trailingNewline ? 1 : 0));
}

function isCommentStart(text, index) {
  if (index === 0) return true;
  return !/[A-Za-z0-9_$.\-/:]/.test(text[index - 1]);
}

function isHereStringStart(text, index) {
  if (text[index] !== "@") return false;
  const quote = text[index + 1];
  if (quote !== "'" && quote !== '"') return false;
  if (index > 0 && /[A-Za-z0-9_$]/.test(text[index - 1])) return false;
  let cursor = index + 2;
  while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) cursor += 1;
  return text[cursor] === "\n" || text[cursor] === "\r";
}

function skipSingleQuoted(text, index) {
  let cursor = index + 1;
  while (cursor < text.length) {
    if (text[cursor] === "'") {
      if (text[cursor + 1] === "'") {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return text.length;
}

function skipDoubleQuoted(text, index) {
  let cursor = index + 1;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "`") {
      cursor += cursor + 1 < text.length ? 2 : 1;
      continue;
    }
    if (ch === '"') {
      if (text[cursor + 1] === '"') {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    if (ch === "$" && text[cursor + 1] === "(") {
      cursor = skipSubexpression(text, cursor + 2);
      continue;
    }
    cursor += 1;
  }
  return text.length;
}

function skipSubexpression(text, index) {
  let depth = 1;
  let cursor = index;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "'") {
      cursor = skipSingleQuoted(text, cursor);
      continue;
    }
    if (ch === '"') {
      cursor = skipDoubleQuoted(text, cursor);
      continue;
    }
    if (ch === "`") {
      cursor += cursor + 1 < text.length ? 2 : 1;
      continue;
    }
    if (ch === "#" && isCommentStart(text, cursor)) {
      cursor += 1;
      while (cursor < text.length && text[cursor] !== "\n" && text[cursor] !== "\r") cursor += 1;
      continue;
    }
    if (ch === "<" && text[cursor + 1] === "#") {
      const end = text.indexOf("#>", cursor + 2);
      cursor = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === "@" && isHereStringStart(text, cursor)) {
      cursor = skipHereString(text, cursor);
      continue;
    }
    if (ch === "$" && text[cursor + 1] === "{") {
      cursor = skipBracedVariable(text, cursor);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      cursor += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      cursor += 1;
      if (depth === 0) return cursor;
      continue;
    }
    cursor += 1;
  }
  return text.length;
}

function skipBracedVariable(text, index) {
  let cursor = index + 2;
  while (cursor < text.length) {
    if (text[cursor] === "}") return cursor + 1;
    if (text[cursor] === "\n" || text[cursor] === "\r") return cursor;
    cursor += 1;
  }
  return text.length;
}

function skipHereString(text, index) {
  const quote = text[index + 1];
  let cursor = index + 2;
  while (cursor < text.length) {
    if (cursor > 0 && text[cursor - 1] === "\n" && text[cursor] === quote && text[cursor + 1] === "@") {
      return cursor + 2;
    }
    cursor += 1;
  }
  return text.length;
}

function maskPowerShell(text) {
  const chars = text.split("");
  const length = chars.length;
  const blank = (start, end) => {
    const last = Math.min(end, length);
    for (let index = start; index < last; index += 1) {
      if (chars[index] !== "\n" && chars[index] !== "\r") chars[index] = " ";
    }
  };
  let cursor = 0;
  while (cursor < length) {
    const ch = text[cursor];
    if (ch === "#" && isCommentStart(text, cursor)) {
      let end = cursor + 1;
      while (end < length && text[end] !== "\n" && text[end] !== "\r") end += 1;
      blank(cursor, end);
      cursor = end;
      continue;
    }
    if (ch === "<" && text[cursor + 1] === "#") {
      const close = text.indexOf("#>", cursor + 2);
      const end = close < 0 ? length : close + 2;
      blank(cursor, end);
      cursor = end;
      continue;
    }
    if (ch === "@" && isHereStringStart(text, cursor)) {
      const end = skipHereString(text, cursor);
      blank(cursor, end);
      cursor = end;
      continue;
    }
    if (ch === "'") {
      const end = skipSingleQuoted(text, cursor);
      blank(cursor, end);
      cursor = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDoubleQuoted(text, cursor);
      blank(cursor, end);
      cursor = end;
      continue;
    }
    if (ch === "`") {
      chars[cursor] = " ";
      if (cursor + 1 < length && text[cursor + 1] !== "\n" && text[cursor + 1] !== "\r") {
        chars[cursor + 1] = " ";
        cursor += 2;
      } else {
        cursor += 1;
      }
      continue;
    }
    if (ch === "$" && text[cursor + 1] === "{") {
      const end = skipBracedVariable(text, cursor);
      const next = end > cursor ? end : cursor + 1;
      blank(cursor, next);
      cursor = next;
      continue;
    }
    cursor += 1;
  }
  return chars.join("");
}

function matchPairs(text, openChar, closeChar) {
  const forward = new Map();
  const backward = new Map();
  const stack = [];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === openChar) {
      stack.push(index);
    } else if (ch === closeChar) {
      const open = stack.pop();
      if (open !== undefined) {
        forward.set(open, index);
        backward.set(index, open);
      }
    }
  }
  return { forward, backward };
}

function inCommandPosition(masked, index) {
  let cursor = index - 1;
  while (cursor >= 0 && (masked[cursor] === " " || masked[cursor] === "\t" || masked[cursor] === "\r")) {
    cursor -= 1;
  }
  if (cursor < 0 || masked[cursor] === "\n") return true;
  return ";{}|(&=".includes(masked[cursor]);
}

function declarationKind(keyword) {
  if (keyword === "class") return "class";
  if (keyword === "enum") return "enum";
  return "function";
}

function skipWhitespace(masked, index) {
  while (index < masked.length && /\s/.test(masked[index])) index += 1;
  return index;
}

function findBodyOpen(masked, keyword, start, pairs) {
  let cursor = skipWhitespace(masked, start);
  if (keyword === "function" || keyword === "filter" || keyword === "workflow") {
    if (masked[cursor] === "(") {
      const close = pairs.paren.forward.get(cursor);
      if (close === undefined) return -1;
      cursor = skipWhitespace(masked, close + 1);
    }
    return masked[cursor] === "{" ? cursor : -1;
  }
  if (keyword === "class") {
    if (masked[cursor] === ":") {
      cursor = skipWhitespace(masked, cursor + 1);
      const listStart = cursor;
      while (cursor < masked.length && /[A-Za-z0-9_.\[\],\s]/.test(masked[cursor])) cursor += 1;
      if (!/[A-Za-z0-9_]/.test(masked.slice(listStart, cursor))) return -1;
      cursor = skipWhitespace(masked, cursor);
    }
    return masked[cursor] === "{" ? cursor : -1;
  }
  if (keyword === "enum") {
    if (masked[cursor] === ":") {
      cursor = skipWhitespace(masked, cursor + 1);
      const typeStart = cursor;
      while (cursor < masked.length && /[A-Za-z0-9_.]/.test(masked[cursor])) cursor += 1;
      if (cursor === typeStart) return -1;
      cursor = skipWhitespace(masked, cursor);
    }
    return masked[cursor] === "{" ? cursor : -1;
  }
  return -1;
}

function methodAtBrace(masked, braceIndex, pairs) {
  let before = braceIndex - 1;
  while (before >= 0 && /\s/.test(masked[before])) before -= 1;
  while (before >= 0 && masked[before] === ")") {
    const openParen = pairs.paren.backward.get(before);
    if (openParen === undefined) return null;
    let cursor = openParen - 1;
    while (cursor >= 0 && /\s/.test(masked[cursor])) cursor -= 1;
    const nameEnd = cursor + 1;
    while (cursor >= 0 && /[A-Za-z0-9_-]/.test(masked[cursor])) cursor -= 1;
    const nameOffset = cursor + 1;
    if (nameOffset >= nameEnd) return null;
    const name = masked.slice(nameOffset, nameEnd);
    let colon = nameOffset - 1;
    while (colon >= 0 && /\s/.test(masked[colon])) colon -= 1;
    if (masked[colon] === ":" && name.toLowerCase() === "base") {
      before = colon - 1;
      while (before >= 0 && /\s/.test(masked[before])) before -= 1;
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) return null;
    if (KEYWORDS.has(name.toLowerCase())) return null;
    return { name, nameOffset };
  }
  return null;
}

function collectClassMethods(masked, starts, lastLine, from, limit, pairs, declarations, rawLimit, nameMax) {
  let cursor = from;
  while (cursor < limit && declarations.length < rawLimit) {
    const ch = masked[cursor];
    if (ch === "{") {
      const method = methodAtBrace(masked, cursor, pairs);
      const close = pairs.brace.forward.get(cursor);
      if (method) {
        const name = cleanName(method.name, nameMax);
        if (name) {
          const position = positionAt(starts, method.nameOffset);
          const endLine = close !== undefined ? positionAt(starts, close).line : lastLine;
          const endOffset = close !== undefined ? close : Math.max(method.nameOffset, masked.length - 1);
          declarations.push({
            name,
            kind: "method",
            line: position.line,
            column: position.column,
            startLine: position.line,
            endLine: Math.max(position.line, endLine),
            startOffset: method.nameOffset,
            endOffset,
            openIndex: cursor,
            closeIndex: close,
          });
        }
      }
      cursor = close !== undefined ? close + 1 : limit;
      continue;
    }
    cursor += 1;
  }
}

function collectDeclarations(masked, starts, lastLine, pairs, limits) {
  const nameMax = positiveLimit(limits?.MAX_NAME_LENGTH, SYMBOL_LIMITS.MAX_NAME_LENGTH);
  const maxSymbols = positiveLimit(limits?.MAX_SYMBOLS_PER_FILE, SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE);
  const rawLimit = maxSymbols * 2;
  const candidates = [];
  DECLARATION_PATTERN.lastIndex = 0;
  let match;
  while ((match = DECLARATION_PATTERN.exec(masked)) !== null && candidates.length < rawLimit) {
    if (!inCommandPosition(masked, match.index)) continue;
    const keyword = match[1] ?? match[3];
    const rawName = match[2] ?? match[4];
    const name = cleanName(rawName, nameMax);
    if (!name) continue;
    candidates.push({
      keyword: keyword.toLowerCase(),
      rawName,
      name,
      matchIndex: match.index,
      nameOffset: match.index + match[0].length - rawName.length,
    });
  }
  const declarations = [];
  for (let index = 0; index < candidates.length && declarations.length < rawLimit; index += 1) {
    const candidate = candidates[index];
    const headerStart = candidate.nameOffset + candidate.rawName.length;
    const openIndex = findBodyOpen(masked, candidate.keyword, headerStart, pairs);
    if (openIndex < 0) continue;
    const closeIndex = pairs.brace.forward.get(openIndex);
    const namePosition = positionAt(starts, candidate.nameOffset);
    const startLine = positionAt(starts, candidate.matchIndex).line;
    let endLine;
    let endOffset;
    if (closeIndex === undefined) {
      endLine = lastLine;
      endOffset = Math.max(candidate.nameOffset, masked.length - 1);
    } else {
      endLine = positionAt(starts, closeIndex).line;
      endOffset = closeIndex;
    }
    declarations.push({
      name: candidate.name,
      kind: declarationKind(candidate.keyword),
      line: namePosition.line,
      column: namePosition.column,
      startLine: Math.min(startLine, namePosition.line),
      endLine: Math.max(namePosition.line, endLine),
      startOffset: candidate.matchIndex,
      endOffset,
      openIndex,
      closeIndex,
    });
  }
  for (const declaration of [...declarations]) {
    if (declaration.kind !== "class" || declaration.openIndex < 0) continue;
    const bodyLimit = declaration.closeIndex !== undefined ? declaration.closeIndex : masked.length;
    collectClassMethods(masked, starts, lastLine, declaration.openIndex + 1, bodyLimit, pairs, declarations, rawLimit, nameMax);
  }
  return declarations;
}

function orderDeclarations(declarations, limits) {
  const maxSymbols = positiveLimit(limits?.MAX_SYMBOLS_PER_FILE, SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE);
  const ordered = declarations.slice(0, maxSymbols * 2).sort((a, b) =>
    a.startOffset - b.startOffset ||
    b.endOffset - a.endOffset ||
    a.kind.localeCompare(b.kind) ||
    a.name.localeCompare(b.name));
  const stack = [];
  for (const declaration of ordered) {
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.startOffset <= declaration.startOffset && declaration.endOffset <= top.endOffset && top !== declaration) {
        break;
      }
      stack.pop();
    }
    declaration.parent = stack.length ? stack[stack.length - 1] : null;
    declaration.qualified = declaration.parent ? `${declaration.parent.qualified}.${declaration.name}` : declaration.name;
    declaration.container = declaration.parent ? declaration.parent.name : undefined;
    stack.push(declaration);
  }
  return ordered;
}

function finalizeSymbols(rawSymbols, limits) {
  const maxSymbols = positiveLimit(limits?.MAX_SYMBOLS_PER_FILE, SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE);
  const byKey = new Map();
  for (const symbol of rawSymbols) {
    const key = `${symbol.line}:${symbol.column}:${symbol.container ?? ""}:${symbol.name}`;
    if (!byKey.has(key)) byKey.set(key, symbol);
  }
  return [...byKey.values()]
    .sort((a, b) =>
      a.line - b.line ||
      a.column - b.column ||
      a.kind.localeCompare(b.kind) ||
      a.name.localeCompare(b.name))
    .slice(0, maxSymbols);
}

function buildOutput(ordered, limits) {
  const rootBlocks = [];
  for (const declaration of ordered) {
    const block = {
      name: declaration.name,
      kind: declaration.kind,
      startLine: declaration.startLine,
      endLine: declaration.endLine,
      children: [],
    };
    declaration.block = block;
    if (declaration.parent?.block) declaration.parent.block.children.push(block);
    else rootBlocks.push(block);
  }
  const rawSymbols = ordered.map((declaration) => ({
    name: declaration.name,
    kind: declaration.kind,
    line: declaration.line,
    column: declaration.column,
    startLine: Math.min(declaration.startLine, declaration.line),
    endLine: Math.max(declaration.line, declaration.endLine),
    ...(declaration.container ? { container: declaration.container } : {}),
  }));
  return { symbols: finalizeSymbols(rawSymbols, limits), rootBlocks };
}

function isWordStart(ch) {
  return Boolean(ch) && /[A-Za-z_]/.test(ch);
}

function isWordPart(ch) {
  return Boolean(ch) && /[A-Za-z0-9_-]/.test(ch);
}

function wordEnd(masked, start) {
  let cursor = start;
  while (cursor < masked.length) {
    if (isWordPart(masked[cursor])) {
      cursor += 1;
      continue;
    }
    if (masked[cursor] === "." && isWordPart(masked[cursor + 1])) {
      cursor += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function skipVariableToken(masked, index) {
  let cursor = index + 1;
  if (cursor >= masked.length) return cursor;
  if (masked[cursor] === "?" || masked[cursor] === "$" || masked[cursor] === "^") return cursor + 1;
  while (cursor < masked.length && /[A-Za-z0-9_:]/.test(masked[cursor])) cursor += 1;
  return cursor;
}

function skipParameterToken(masked, index) {
  let cursor = index + 1;
  while (cursor < masked.length && /[A-Za-z0-9_-]/.test(masked[cursor])) cursor += 1;
  return cursor;
}

function skipNumberToken(masked, index) {
  let cursor = index + 1;
  while (cursor < masked.length && /[A-Za-z0-9_.]/.test(masked[cursor])) cursor += 1;
  return cursor;
}

function callerAt(declarations, offset) {
  let best = null;
  for (const declaration of declarations) {
    if (declaration.startOffset > offset) break;
    if (offset <= declaration.endOffset && (!best || declaration.startOffset >= best.startOffset)) {
      best = declaration;
    }
  }
  return best;
}

function extractCalls(masked, starts, declarations, limits) {
  const maxRelations = positiveLimit(limits?.MAX_RELATIONS_PER_FILE, DEFAULT_MAX_RELATIONS_PER_FILE);
  const nameMax = positiveLimit(limits?.MAX_NAME_LENGTH, SYMBOL_LIMITS.MAX_NAME_LENGTH);
  const callerMax = positiveLimit(limits?.MAX_CALLER_LENGTH, DEFAULT_MAX_CALLER_LENGTH);
  const length = masked.length;
  const declaredByLower = new Map();
  const methodOffsets = new Set();
  const enumRanges = [];
  for (const declaration of declarations) {
    if (declaration.kind === "function") {
      const key = declaration.name.toLowerCase();
      if (!declaredByLower.has(key)) declaredByLower.set(key, declaration.name);
    } else if (declaration.kind === "method") {
      methodOffsets.add(declaration.startOffset);
    } else if (declaration.kind === "enum" && declaration.openIndex >= 0) {
      enumRanges.push([declaration.openIndex, declaration.closeIndex ?? length]);
    }
  }
  const insideEnum = offset => enumRanges.some(([open, close]) => open < offset && offset < close);
  const relations = [];
  let expectCommand = true;
  let cursor = 0;
  while (cursor < length && relations.length < maxRelations) {
    const ch = masked[cursor];
    if (ch === "\n" || ch === "\r") {
      expectCommand = true;
      cursor += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      cursor += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === "=" || ch === "&") {
      expectCommand = true;
      cursor += 1;
      continue;
    }
    if (ch === "{") {
      expectCommand = masked[cursor - 1] !== "@";
      cursor += 1;
      continue;
    }
    if (ch === "$") {
      cursor = skipVariableToken(masked, cursor);
      expectCommand = false;
      continue;
    }
    if (ch === "-") {
      cursor = skipParameterToken(masked, cursor);
      expectCommand = false;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      cursor = skipNumberToken(masked, cursor);
      expectCommand = false;
      continue;
    }
    if (isWordStart(ch)) {
      const start = cursor;
      cursor = wordEnd(masked, start);
      const word = masked.slice(start, cursor);
      if (expectCommand) {
        const lower = word.toLowerCase();
        if (lower === "return") {
          expectCommand = true;
          continue;
        }
        if (KEYWORDS.has(lower)) {
          expectCommand = false;
          continue;
        }
        if (methodOffsets.has(start) || insideEnum(start) ||
          masked[skipWhitespace(masked, cursor)] === "=") {
          expectCommand = false;
          continue;
        }
        const declared = declaredByLower.get(lower);
        if (lower === "import-module" && !declared) {
          expectCommand = false;
          continue;
        }
        const target = declared || (VERB_NOUN_PATTERN.test(word) ? word : "");
        const cleanedTarget = target ? cleanName(target, nameMax) : "";
        if (cleanedTarget) {
          const callerDeclaration = callerAt(declarations, start);
          const caller = cleanName(callerDeclaration?.qualified, callerMax) || undefined;
          if (relations.length < maxRelations) {
            const position = positionAt(starts, start);
            relations.push({
              kind: "call",
              target: cleanedTarget,
              ...(caller ? { caller } : {}),
              line: position.line,
              column: position.column,
            });
          }
        }
        expectCommand = false;
        continue;
      }
      expectCommand = false;
      continue;
    }
    expectCommand = false;
    cursor += 1;
  }
  return relations;
}

/** Analyze PowerShell text without a Tree-sitter grammar, returning the AST result shape. */
export function extractPowerShell(text, limits = {}) {
  const source = typeof text === "string" ? text : String(text ?? "");
  const native = loadNativeSearch();
  if (typeof native?.extractPowershell === "function") {
    try {
      const nativeLimits = {
        maxSymbolsPerFile: positiveLimit(limits?.MAX_SYMBOLS_PER_FILE, SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE),
        maxNameLength: positiveLimit(limits?.MAX_NAME_LENGTH, SYMBOL_LIMITS.MAX_NAME_LENGTH),
        maxRelationsPerFile: positiveLimit(limits?.MAX_RELATIONS_PER_FILE, DEFAULT_MAX_RELATIONS_PER_FILE),
        maxCallerLength: positiveLimit(limits?.MAX_CALLER_LENGTH, DEFAULT_MAX_CALLER_LENGTH),
      };
      const result = native.extractPowershell(source, nativeLimits);
      if (result && typeof result === "object") {
        return normalizeNativePowershellResult(result);
      }
    } catch {
      // A broken addon must never break the pure-JS path.
    }
  }
  try {
    const masked = maskPowerShell(source);
    const starts = lineStartsFor(source);
    const lastLine = lastLineNumber(source, starts);
    const pairs = {
      brace: matchPairs(masked, "{", "}"),
      paren: matchPairs(masked, "(", ")"),
    };
    const declarations = collectDeclarations(masked, starts, lastLine, pairs, limits);
    const ordered = orderDeclarations(declarations, limits);
    const { symbols, rootBlocks } = buildOutput(ordered, limits);
    const relations = extractCalls(masked, starts, ordered, limits);
    return { symbols, rootBlocks, relations };
  } catch {
    return { symbols: [], rootBlocks: [], relations: [] };
  }
}

function normalizeNativeRootBlocks(blocks) {
  if (!Array.isArray(blocks)) throw new Error("native rootBlocks is not an array");
  return blocks.map(block => {
    if (!block || typeof block !== "object") throw new Error("invalid native root block");
    if (typeof block.kind !== "string" || !block.kind) throw new Error("native root block is missing kind");
    const name = block.name ?? block.symbolName;
    if (typeof name !== "string") throw new Error("native root block is missing name");
    return {
      name,
      kind: block.kind,
      startLine: block.startLine,
      endLine: block.endLine,
      children: normalizeNativeRootBlocks(block.children),
    };
  });
}

function normalizeNativePowershellResult(result) {
  const symbols = (Array.isArray(result.symbols) ? result.symbols : []).map(symbol => {
    const clean = {
      name: symbol?.name,
      kind: symbol?.kind,
      line: symbol?.line,
      column: symbol?.column,
      startLine: symbol?.startLine,
      endLine: symbol?.endLine,
    };
    if (symbol?.container !== undefined && symbol?.container !== null) clean.container = symbol.container;
    return clean;
  });
  const rootBlocks = normalizeNativeRootBlocks(result.rootBlocks);
  const relations = (Array.isArray(result.relations) ? result.relations : []).map(relation => {
    const clean = {
      kind: relation?.kind,
      target: relation?.target,
    };
    if (relation?.caller !== undefined && relation?.caller !== null) clean.caller = relation.caller;
    clean.line = relation?.line;
    clean.column = relation?.column;
    return clean;
  });
  return { symbols, rootBlocks, relations };
}
