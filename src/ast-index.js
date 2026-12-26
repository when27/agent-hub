// Incremental Tree-sitter analysis for JavaScript/TypeScript/TSX, Python and shell scripts, plus a small
// brace-matching scanner for PowerShell files, which have no Tree-sitter grammar.
// Parses files in-process from supplied text only; no filesystem reads of project sources.
// Returns bounded symbol metadata, AST-aligned chunks and lightweight relations (no raw relation text).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { Language, Parser } from "web-tree-sitter";
import { SYMBOL_LIMITS, extractSymbols } from "./symbols.js";
import { extractPowerShell, isImportTarget } from "./powershell.js";
import { shellFunctionsByLines } from "./shell-lines.js";
import { loadNativeSearch } from "./native-search.js";
import {
  canUseNativePassageTokens,
  encodeRelations,
  passageTokens,
  passageTokensBatch,
} from "./search-store.js";

export const AST_LIMITS = Object.freeze({
  MAX_CACHED_TREES: 32,
  MAX_CACHE_CHARS: 4 * 1024 * 1024,
  MAX_TEXT_CHARS: 512 * 1024,
  MAX_SYMBOLS_PER_FILE: SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE,
  MAX_NAME_LENGTH: SYMBOL_LIMITS.MAX_NAME_LENGTH,
  MAX_CHUNK_LINES: 60,
  MAX_CHUNK_CHARS: 4000,
  MAX_CHUNKS_PER_FILE: 40,
  MAX_RELATIONS_PER_FILE: 2000,
  MAX_CALLER_LENGTH: 300,
  MAX_IMPORT_TARGET_LENGTH: 300,
});

const LANGUAGE_CONFIGS = Object.freeze({
  javascript: Object.freeze({ wasm: "tree-sitter-javascript.wasm", family: "js" }),
  typescript: Object.freeze({ wasm: "tree-sitter-typescript.wasm", family: "js" }),
  tsx: Object.freeze({ wasm: "tree-sitter-tsx.wasm", family: "js" }),
  python: Object.freeze({ wasm: "tree-sitter-python.wasm", family: "python" }),
  bash: Object.freeze({ wasm: "tree-sitter-bash.wasm", family: "shell" }),
});

const EXTENSION_LANGUAGES = new Map([
  [".js", "javascript"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".jsx", "javascript"],
  [".ts", "typescript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".tsx", "tsx"],
  [".py", "python"],
  [".pyi", "python"],
  [".sh", "bash"],
  [".bash", "bash"],
  [".zsh", "bash"],
  [".ps1", "powershell"],
  [".psm1", "powershell"],
]);

const JS_FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"]);
const JS_NAME_NODE_TYPES = new Set([
  "identifier",
  "type_identifier",
  "property_identifier",
  "private_property_identifier",
]);

const require = createRequire(import.meta.url);
let wasmDirectory = null;
let treeSitterInit = null;

function resolveWasmDirectory() {
  if (wasmDirectory) return wasmDirectory;
  try {
    const packagePath = require.resolve("tree-sitter-wasms/package.json");
    wasmDirectory = path.join(path.dirname(packagePath), "out");
  } catch {
    wasmDirectory = path.join(process.cwd(), "node_modules", "tree-sitter-wasms", "out");
  }
  return wasmDirectory;
}

async function startTreeSitter() {
  const parserModule = await WebAssembly.compile(await readFile(require.resolve("web-tree-sitter/tree-sitter.wasm")));
  await Parser.init({
    instantiateWasm(imports, useInstance) {
      // The shell grammar calls this C function, which the parser itself leaves out.
      imports.env.isalpha = (code) => Number((code >= 65 && code <= 90) || (code >= 97 && code <= 122));
      useInstance(new WebAssembly.Instance(parserModule, imports), parserModule);
    },
  });
}

function ensureTreeSitter() {
  if (!treeSitterInit) {
    treeSitterInit = startTreeSitter().catch((error) => {
      treeSitterInit = null;
      throw error;
    });
  }
  return treeSitterInit;
}

/** Tree-sitter language id for a path, or null when this analyzer does not support it. */
export function astLanguageForPath(relPath) {
  const extension = path.extname(String(relPath ?? "")).toLowerCase();
  return EXTENSION_LANGUAGES.get(extension) ?? null;
}

/** Shell scripts are read here also with the native addon, which has no grammar for them. */
const isShellScript = (relPath) => astLanguageForPath(relPath) === "bash";

function positiveInteger(value, fallback, minimum = 1) {
  return Number.isInteger(value) && value >= minimum ? value : fallback;
}

function buildLimits(options) {
  const limits = { ...AST_LIMITS };
  const overrides = options && typeof options === "object" && options.limits && typeof options.limits === "object"
    ? options.limits
    : {};
  for (const key of Object.keys(AST_LIMITS)) {
    if (Number.isInteger(overrides[key]) && overrides[key] >= 1) limits[key] = overrides[key];
  }
  const aliases = {
    maxCachedTrees: "MAX_CACHED_TREES",
    maxCacheChars: "MAX_CACHE_CHARS",
    maxTextChars: "MAX_TEXT_CHARS",
    maxChunkLines: "MAX_CHUNK_LINES",
    maxChunkChars: "MAX_CHUNK_CHARS",
    maxChunksPerFile: "MAX_CHUNKS_PER_FILE",
    maxRelationsPerFile: "MAX_RELATIONS_PER_FILE",
  };
  if (options && typeof options === "object") {
    for (const [optionKey, limitKey] of Object.entries(aliases)) {
      if (Number.isInteger(options[optionKey]) && options[optionKey] >= 1) limits[limitKey] = options[optionKey];
    }
  }
  return limits;
}

function nativeLimits(limits) {
  return {
    maxCachedTrees: limits.MAX_CACHED_TREES,
    maxCacheChars: limits.MAX_CACHE_CHARS,
    maxTextChars: limits.MAX_TEXT_CHARS,
    maxSymbolsPerFile: limits.MAX_SYMBOLS_PER_FILE,
    maxNameLength: limits.MAX_NAME_LENGTH,
    maxChunkLines: limits.MAX_CHUNK_LINES,
    maxChunkChars: limits.MAX_CHUNK_CHARS,
    maxChunksPerFile: limits.MAX_CHUNKS_PER_FILE,
    maxRelationsPerFile: limits.MAX_RELATIONS_PER_FILE,
    maxCallerLength: limits.MAX_CALLER_LENGTH,
    maxImportTargetLength: limits.MAX_IMPORT_TARGET_LENGTH,
  };
}

function isNativeDisabled() {
  return String(process.env.AGENT_HUB_NATIVE ?? "") === "0";
}

// N-API omits unset symbolName fields. Copy only when a chunk needs an explicit null.
function normalizeNativeChunks(chunks) {
  if (!Array.isArray(chunks)) return [];
  let clean = null;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (!chunk || chunk.symbolName !== undefined) continue;
    clean ??= chunks.slice();
    clean[index] = {
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      symbolName: null,
      text: chunk.text,
    };
  }
  return clean ?? chunks;
}

function normalizeNativeAstResult(result, encoded = false) {
  if (!result || typeof result !== "object") return null;
  const symbols = Array.isArray(result.symbols) ? result.symbols : [];
  const chunks = normalizeNativeChunks(result.chunks);
  if (!encoded) {
    return { symbols, chunks, relations: Array.isArray(result.relations) ? result.relations : [] };
  }
  return {
    symbols,
    chunks,
    relationsEncoded: typeof result.relationsEncoded === "string"
      ? result.relationsEncoded
      : JSON.stringify(encodeRelations([])),
    relationCount: Number.isInteger(result.relationCount) ? result.relationCount : 0,
  };
}

function encodeAstResult(result) {
  if (!result) return null;
  const { symbols, chunks, relations } = result;
  return { symbols, chunks, relationsEncoded: JSON.stringify(encodeRelations(relations)), relationCount: relations.length };
}

function hasSymbolFields(symbol) {
  return Boolean(symbol && typeof symbol === "object" &&
    typeof symbol.name === "string" && typeof symbol.kind === "string" &&
    Number.isInteger(symbol.line) && Number.isInteger(symbol.column) &&
    (symbol.container == null || typeof symbol.container === "string"));
}

function isNativeSymbol(symbol) {
  return hasSymbolFields(symbol) && Number.isInteger(symbol.startLine) && Number.isInteger(symbol.endLine);
}

function isNativeChunk(chunk) {
  return Boolean(chunk && typeof chunk === "object" &&
    Number.isInteger(chunk.startLine) && Number.isInteger(chunk.endLine) &&
    typeof chunk.text === "string" &&
    (chunk.symbolName == null || typeof chunk.symbolName === "string"));
}

function isNativeRelation(relation) {
  return Boolean(relation && typeof relation === "object" &&
    typeof relation.kind === "string" && typeof relation.target === "string" &&
    Number.isInteger(relation.line) && Number.isInteger(relation.column) &&
    (relation.via == null || typeof relation.via === "string") &&
    (relation.caller == null || typeof relation.caller === "string"));
}

function isNativeAstResult(value, encoded) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (!Array.isArray(value.symbols) || !value.symbols.every(isNativeSymbol)) return false;
  if (!Array.isArray(value.chunks) || !value.chunks.every(isNativeChunk)) return false;
  if (encoded) {
    return typeof value.relationsEncoded === "string" &&
      Number.isInteger(value.relationCount) && value.relationCount >= 0;
  }
  return Array.isArray(value.relations) && value.relations.every(isNativeRelation);
}

function isNativeLineSymbol(symbol) {
  return hasSymbolFields(symbol) && (symbol.endLine == null || Number.isInteger(symbol.endLine));
}

function isNativePassage(passage) {
  return Boolean(passage && typeof passage === "object" &&
    Number.isInteger(passage.startLine) && Number.isInteger(passage.endLine) &&
    typeof passage.words === "string");
}

function isNativeFullResult(value, item, limits) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const hasAst = value.ast != null;
  if (!item.parseAst && hasAst) return false;
  if (hasAst && !isNativeAstResult(value.ast, true)) return false;
  if (!hasAst && item.parseAst && missesSupportedAst(item, limits)) return false;
  if (!hasAst && item.lineSymbols &&
      (!Array.isArray(value.lineSymbols) || !value.lineSymbols.every(isNativeLineSymbol))) return false;
  if (item.passages) {
    if (!Array.isArray(value.passages) || !value.passages.every(isNativePassage)) return false;
    if (typeof value.passagesLimited !== "boolean") return false;
  }
  return true;
}

function missesSupportedAst(entry, limits) {
  return astLanguageForPath(entry?.relPath) !== null &&
    String(entry?.text ?? "").length <= limits.MAX_TEXT_CHARS;
}

function normalizeLineSymbol(symbol) {
  const normalized = {
    name: symbol.name,
    kind: symbol.kind,
    line: symbol.line,
    column: symbol.column,
  };
  if (typeof symbol.container === "string" && symbol.container) normalized.container = symbol.container;
  if (Number.isInteger(symbol.endLine) && symbol.endLine >= symbol.line) normalized.endLine = symbol.endLine;
  return normalized;
}

function cleanName(value, maxLength = AST_LIMITS.MAX_NAME_LENGTH) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  return trimmed;
}

function cleanKind(value) {
  return typeof value === "string" && value.length <= 40 && /^[a-z_]+$/.test(value) ? value : "symbol";
}

function cleanRelationTarget(value, maxLength) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  return trimmed;
}

function nodeEndLine(node) {
  const end = node.endPosition;
  const start = node.startPosition;
  if (node.endIndex <= node.startIndex) return end.row + 1;
  if (end.column === 0 && end.row > start.row) return end.row;
  return end.row + 1;
}

function declarationLines(node, family) {
  let wrapper = null;
  if (family === "python") {
    if (node.parent && node.parent.type === "decorated_definition") wrapper = node.parent;
  } else {
    const parent = node.parent;
    if (parent && parent.type === "export_statement" && parent.childForFieldName("declaration")?.id === node.id) {
      wrapper = parent;
    } else if (parent && parent.type === "ambient_declaration") {
      wrapper = parent;
    }
  }
  let startLine = wrapper ? wrapper.startPosition.row + 1 : node.startPosition.row + 1;
  const endLine = Math.max(startLine, nodeEndLine(wrapper ?? node));
  if (!wrapper) {
    let previous = node.previousNamedSibling;
    let decoratorStartLine = null;
    while (previous && previous.type === "decorator") {
      decoratorStartLine = previous.startPosition.row + 1;
      previous = previous.previousNamedSibling;
    }
    if (decoratorStartLine !== null) startLine = Math.min(startLine, decoratorStartLine);
  }
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function jsNameNode(node) {
  const name = node.childForFieldName("name");
  return name && JS_NAME_NODE_TYPES.has(name.type) ? name : null;
}

function jsFieldNameNode(node) {
  const name = node.childForFieldName("name") ?? node.childForFieldName("property");
  return name && JS_NAME_NODE_TYPES.has(name.type) ? name : null;
}

function describeDeclaration(node, scope, family) {
  if (!node) return null;
  if (family === "python") {
    if (node.type === "class_definition") {
      const nameNode = node.childForFieldName("name");
      if (!nameNode || nameNode.type !== "identifier") return null;
      return { kind: "class", nameNode, isClass: true, functionLike: false, classMember: false, symbol: true };
    }
    if (node.type === "function_definition") {
      const nameNode = node.childForFieldName("name");
      if (!nameNode || nameNode.type !== "identifier") return null;
      const isMethod = Boolean(scope && scope.kind === "class");
      return {
        kind: isMethod ? "method" : "function",
        nameNode,
        isClass: false,
        functionLike: true,
        classMember: isMethod,
        symbol: true,
      };
    }
    return null;
  }
  if (family === "shell") {
    const nameNode = node.type === "function_definition" ? node.childForFieldName("name") : null;
    return nameNode && { kind: "function", nameNode, isClass: false, functionLike: true, classMember: false, symbol: true };
  }

  const type = node.type;
  if (type === "class_declaration" || type === "abstract_class_declaration" || type === "class") {
    const nameNode = jsNameNode(node);
    if (!nameNode) return null;
    return { kind: "class", nameNode, isClass: true, functionLike: false, classMember: false, symbol: true };
  }
  if (type === "interface_declaration") {
    const nameNode = jsNameNode(node);
    if (!nameNode) return null;
    return { kind: "interface", nameNode, isClass: false, functionLike: false, classMember: false, symbol: true };
  }
  if (type === "type_alias_declaration") {
    const nameNode = jsNameNode(node);
    if (!nameNode) return null;
    return { kind: "type", nameNode, isClass: false, functionLike: false, classMember: false, symbol: true };
  }
  if (type === "enum_declaration") {
    const nameNode = jsNameNode(node);
    if (!nameNode) return null;
    return { kind: "enum", nameNode, isClass: false, functionLike: false, classMember: false, symbol: true };
  }
  if (type === "internal_module" || type === "module") {
    const nameNode = jsNameNode(node);
    if (!nameNode || nameNode.type === "string") return null;
    return { kind: "namespace", nameNode, isClass: false, functionLike: false, classMember: false, symbol: true };
  }
  if (type === "function_declaration" || type === "generator_function_declaration" || type === "function_signature") {
    const nameNode = jsNameNode(node);
    if (!nameNode) return null;
    return { kind: "function", nameNode, isClass: false, functionLike: true, classMember: false, symbol: true };
  }
  if (type === "method_definition") {
    const nameNode = jsNameNode(node);
    if (!nameNode) return null;
    const classMember = node.parent?.type === "class_body";
    return {
      kind: "method",
      nameNode,
      isClass: false,
      functionLike: true,
      classMember,
      requiresClass: classMember,
      symbol: classMember,
    };
  }
  if (type === "field_definition" || type === "public_field_definition") {
    const nameNode = jsFieldNameNode(node);
    if (!nameNode) return null;
    const valueNode = node.childForFieldName("value");
    if (!valueNode || !JS_FUNCTION_VALUES.has(valueNode.type)) return null;
    const classMember = node.parent?.type === "class_body";
    return {
      kind: "method",
      nameNode,
      isClass: false,
      functionLike: true,
      classMember,
      requiresClass: classMember,
      symbol: classMember,
    };
  }
  if (type === "variable_declarator") {
    const valueNode = node.childForFieldName("value");
    if (!valueNode || !JS_FUNCTION_VALUES.has(valueNode.type)) return null;
    const nameNode = node.childForFieldName("name");
    if (!nameNode || nameNode.type !== "identifier") return null;
    return { kind: "function", nameNode, isClass: false, functionLike: true, classMember: false, symbol: true };
  }
  return null;
}

function makeScope(parent, desc, name) {
  const qualifiedName = parent ? `${parent.qualifiedName}.${name}` : name;
  let nearestClass = parent?.nearestClass ?? null;
  if (desc.isClass) nearestClass = { name, qualifiedName };
  const caller = desc.functionLike ? qualifiedName : (parent?.caller ?? undefined);
  return {
    kind: desc.kind,
    name,
    qualifiedName,
    caller,
    nearestClass,
    block: null,
  };
}

function symbolContainer(desc, scope) {
  if (desc.kind === "method") return scope?.nearestClass?.name ?? "";
  return scope?.name ?? "";
}

/**
 * Visit a syntax tree from top to bottom. `visit` says which children follow, and with which scope. The open nodes are
 * kept in a list instead of on the call stack, which a few thousand nested brackets in one file would overflow.
 */
function walkTree(root, visit, isStopped = () => false) {
  const pending = [[root, null]];
  const addChildren = (node, scope) => {
    for (const child of node.namedChildren.toReversed()) if (child) pending.push([child, scope]);
  };
  while (pending.length && !isStopped()) {
    const [node, scope] = pending.pop();
    visit(node, scope, addChildren);
  }
}

function extractSymbolsAndBlocks(root, family, limits) {
  const rawSymbols = [];
  const rootBlocks = [];
  const rawLimit = Math.max(limits.MAX_SYMBOLS_PER_FILE, 1) * 2;
  let stopped = false;

  const visit = (node, scope, addChildren) => {
    const desc = describeDeclaration(node, scope, family);
    let childScope = scope;
    if (desc) {
      const name = cleanName(desc.nameNode.text, limits.MAX_NAME_LENGTH);
      const canEmit = Boolean(
        desc.symbol &&
        name &&
        (!desc.requiresClass || scope?.nearestClass) &&
        rawSymbols.length < rawLimit,
      );
      if (canEmit) {
        const { startLine: rawStartLine, endLine: rawEndLine } = declarationLines(node, family);
        const line = desc.nameNode.startPosition.row + 1;
        const column = desc.nameNode.startPosition.column + 1;
        const startLine = Math.max(1, Math.min(rawStartLine, line));
        const endLine = Math.max(line, rawEndLine);
        const container = cleanName(symbolContainer(desc, scope), limits.MAX_NAME_LENGTH);
        const symbol = {
          name,
          kind: cleanKind(desc.kind),
          line,
          column,
          startLine,
          endLine,
          ...(container ? { container } : {}),
        };
        rawSymbols.push(symbol);
        const block = { name, kind: symbol.kind, startLine, endLine, children: [] };
        if (scope?.block) scope.block.children.push(block);
        else rootBlocks.push(block);
        childScope = makeScope(scope, desc, name);
        childScope.block = block;
        if (rawSymbols.length >= rawLimit) stopped = true;
      } else if (desc.functionLike && name) {
        childScope = makeScope(scope, desc, name);
        childScope.block = scope?.block ?? null;
      } else if (desc.isClass && name) {
        childScope = makeScope(scope, desc, name);
        childScope.block = scope?.block ?? null;
      }
    }
    addChildren(node, childScope);
  };

  walkTree(root, visit, () => stopped);
  const symbols = finalizeSymbols(rawSymbols, limits);
  return { symbols, rootBlocks };
}

function finalizeSymbols(rawSymbols, limits) {
  const byKey = new Map();
  for (const symbol of rawSymbols) {
    if (!symbol) continue;
    const key = `${symbol.line}:${symbol.column}:${symbol.container ?? ""}:${symbol.name}`;
    if (!byKey.has(key)) byKey.set(key, symbol);
  }
  return [...byKey.values()]
    .sort((a, b) =>
      a.line - b.line ||
      a.column - b.column ||
      a.kind.localeCompare(b.kind) ||
      a.name.localeCompare(b.name))
    .slice(0, limits.MAX_SYMBOLS_PER_FILE);
}

function splitTextLines(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "" && /[\r\n]$/.test(text)) lines.pop();
  return lines;
}

function buildAstChunks(lines, relPath, rootBlocks, limits) {
  if (!lines.length) return [];
  const pathText = String(relPath ?? "");
  const maxChunks = Math.max(1, limits.MAX_CHUNKS_PER_FILE);
  const chunks = [];
  let stopped = false;

  const headerReserveFor = (startLine) => {
    const startDigits = String(startLine).length;
    const endDigits = String(lines.length).length;
    return pathText.length + startDigits + endDigits + 3;
  };

  const fitsChunk = (startLine, endLine) => {
    if (endLine < startLine) return false;
    if (endLine - startLine + 1 > limits.MAX_CHUNK_LINES) return false;
    let total = `${pathText}:${startLine}-${endLine}\n`.length;
    for (let line = startLine; line <= endLine; line += 1) {
      if (line > startLine) total += 1;
      total += (lines[line - 1] ?? "").length;
      if (total > limits.MAX_CHUNK_CHARS) return false;
    }
    return total <= limits.MAX_CHUNK_CHARS;
  };

  const emitLines = (startLine, endLine, symbolName) => {
    if (stopped) return;
    startLine = Math.max(1, Math.min(lines.length, startLine));
    endLine = Math.max(startLine, Math.min(lines.length, endLine));
    if (startLine > endLine) return;
    let budget = limits.MAX_CHUNK_CHARS - headerReserveFor(startLine);
    if (budget < 1) budget = 1;
    let windowStart = startLine;
    let bodyLines = [];
    let bodyLength = 0;

    const flush = (windowEnd) => {
      if (stopped) return;
      const body = bodyLines.join("\n");
      if (body.trim()) {
        let text = `${pathText}:${windowStart}-${windowEnd}\n${body}`;
        if (text.length > limits.MAX_CHUNK_CHARS) text = truncateScalarSafe(text, limits.MAX_CHUNK_CHARS);
        chunks.push({
          startLine: windowStart,
          endLine: windowEnd,
          symbolName: symbolName ? String(symbolName) : null,
          text,
        });
        if (chunks.length >= maxChunks) stopped = true;
      }
      bodyLines = [];
      bodyLength = 0;
    };

    let lineNumber = startLine;
    while (lineNumber <= endLine && !stopped) {
      if (bodyLines.length >= limits.MAX_CHUNK_LINES) {
        flush(lineNumber - 1);
        windowStart = lineNumber;
        if (stopped) break;
      }
      let line = lines[lineNumber - 1] ?? "";
      if (line.includes("\r")) line = line.replace(/\r/g, "");
      if (line.length > budget) line = truncateScalarSafe(line, budget);
      const separator = bodyLines.length ? 1 : 0;
      if (bodyLines.length && bodyLength + separator + line.length > budget) {
        flush(lineNumber - 1);
        windowStart = lineNumber;
        if (stopped) break;
        if (line.length > budget) line = truncateScalarSafe(line, budget);
      }
      bodyLines.push(line);
      bodyLength += (bodyLines.length > 1 ? 1 : 0) + line.length;
      lineNumber += 1;
      if (lineNumber > endLine) {
        flush(endLine);
        break;
      }
    }
    if (!stopped && bodyLines.length) flush(endLine);
  };

  const clipBlock = (block) => {
    if (!block) return null;
    if (block.endLine < 1 || block.startLine > lines.length) return null;
    const startLine = Math.max(1, Math.min(lines.length, block.startLine));
    const endLine = Math.max(startLine, Math.min(lines.length, block.endLine));
    const children = [];
    for (const child of block.children ?? []) {
      const clipped = clipBlock(child);
      if (!clipped) continue;
      clipped.startLine = Math.max(startLine, Math.min(endLine, clipped.startLine));
      clipped.endLine = Math.max(clipped.startLine, Math.min(endLine, clipped.endLine));
      children.push(clipped);
    }
    children.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
    return { name: block.name, startLine, endLine, children };
  };

  const preparedRoots = [];
  for (const block of rootBlocks) {
    const clipped = clipBlock(block);
    if (clipped) preparedRoots.push(clipped);
  }
  preparedRoots.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  const mergedRoots = [];
  for (const block of preparedRoots) {
    const last = mergedRoots[mergedRoots.length - 1];
    if (last && block.startLine <= last.endLine) {
      if (block.endLine > last.endLine) last.endLine = block.endLine;
      continue;
    }
    mergedRoots.push(block);
  }

  const emitBlock = (block, fallbackName) => {
    if (stopped) return;
    if (fitsChunk(block.startLine, block.endLine)) {
      emitLines(block.startLine, block.endLine, block.name || fallbackName);
      return;
    }
    const children = (block.children ?? []).filter((child) =>
      child.startLine >= block.startLine && child.endLine <= block.endLine);
    if (!children.length) {
      emitLines(block.startLine, block.endLine, block.name || fallbackName);
      return;
    }
    let cursor = block.startLine;
    for (const child of children) {
      if (stopped) break;
      const childStart = Math.max(child.startLine, cursor);
      const childEnd = Math.min(child.endLine, block.endLine);
      if (childStart > childEnd) continue;
      if (childStart > cursor) emitLines(cursor, childStart - 1, block.name || fallbackName);
      if (stopped) break;
      if (childStart === child.startLine && childEnd === child.endLine) {
        emitBlock(child, block.name || fallbackName);
      } else {
        emitBlock({ ...child, startLine: childStart, endLine: childEnd, children: [] }, block.name || fallbackName);
      }
      cursor = Math.max(cursor, childEnd + 1);
      if (cursor > block.endLine) break;
    }
    if (!stopped && cursor <= block.endLine) emitLines(cursor, block.endLine, block.name || fallbackName);
  };

  let cursor = 1;
  for (const root of mergedRoots) {
    if (stopped) break;
    const rootStart = Math.max(root.startLine, cursor);
    const rootEnd = root.endLine;
    if (rootStart > rootEnd) continue;
    if (rootStart > cursor) emitLines(cursor, rootStart - 1, null);
    if (stopped) break;
    if (rootStart === root.startLine) {
      emitBlock(root, null);
    } else {
      emitBlock({ ...root, startLine: rootStart, children: [] }, null);
    }
    cursor = Math.max(cursor, rootEnd + 1);
  }
  if (!stopped && cursor <= lines.length) emitLines(cursor, lines.length, null);
  return chunks;
}

function stringLiteralContent(node) {
  if (!node || node.type !== "string") return null;
  const text = node.text;
  if (text.length >= 6) {
    const triple = text.slice(0, 3);
    if ((triple === '"""' || triple === "'''") && text.slice(-3) === triple) {
      return text.slice(3, -3);
    }
  }
  if (text.length < 2) return null;
  const first = text[0];
  const last = text[text.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
    const inner = text.slice(1, -1);
    if (first === "`" && inner.includes("${")) return null;
    return inner;
  }
  return null;
}

function firstCallStringArgument(callNode) {
  if (!callNode) return null;
  const args = callNode.childForFieldName("arguments") ?? callNode.namedChildren.find((child) => child?.type === "arguments");
  if (!args) return null;
  for (const child of args.namedChildren) {
    if (!child) continue;
    if (child.type === "string") return child;
    return null;
  }
  return null;
}

function jsCallTargetNode(callee) {
  if (!callee) return null;
  if (callee.type === "identifier" || callee.type === "type_identifier") return callee;
  if (callee.type === "member_expression") {
    const property = callee.childForFieldName("property");
    if (property && (property.type === "property_identifier" || property.type === "private_property_identifier" || property.type === "identifier")) {
      return property;
    }
  }
  return null;
}

function pythonCallTargetNode(callee) {
  if (!callee) return null;
  if (callee.type === "identifier") return callee;
  if (callee.type === "attribute") {
    const attribute = callee.childForFieldName("attribute");
    if (attribute && attribute.type === "identifier") return attribute;
  }
  return null;
}

const OWN_RECEIVERS = new Set(["this", "super", "self", "cls"]);

/** What a call is made on: "this" for the caller's own object, a plain name, "?" for anything else, "" for a bare call. */
function callReceiver(callee) {
  if (callee.type !== "member_expression" && callee.type !== "attribute") return "";
  const object = callee.childForFieldName("object");
  if (!object || object.text.length > 60) return "?";
  if (OWN_RECEIVERS.has(object.text)) return "this";
  return object.type === "identifier" ? object.text : "?";
}

function markJsPattern(root, skipIds) {
  const pending = [root]; // a list, because patterns can be nested deeper than the call stack
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    const type = node.type;
    if (type === "identifier" || type === "shorthand_property_identifier_pattern" || type === "shorthand_property_identifier") {
      skipIds.add(node.id);
    } else if (type === "assignment_pattern" || type === "object_assignment_pattern") {
      pending.push(node.childForFieldName("left") ?? node.childForFieldName("name"));
    } else if (type === "pair_pattern") {
      pending.push(node.childForFieldName("value"));
    } else if (type === "required_parameter" || type === "optional_parameter") {
      pending.push(node.childForFieldName("pattern"));
    } else if (type === "rest_pattern" || type === "array_pattern" || type === "object_pattern" || type === "parenthesized_pattern") {
      for (const child of node.namedChildren) pending.push(child);
    }
  }
}

function markJsFormalParameters(parametersNode, skipIds) {
  for (const child of parametersNode.namedChildren) {
    if (!child) continue;
    if (child.type === "required_parameter" || child.type === "optional_parameter") {
      markJsPattern(child.childForFieldName("pattern"), skipIds);
    } else {
      markJsPattern(child, skipIds);
    }
  }
}

function markPythonParameter(node, skipIds) {
  if (!node) return;
  const type = node.type;
  if (type === "identifier") {
    skipIds.add(node.id);
    return;
  }
  if (type === "default_parameter" || type === "typed_default_parameter") {
    markPythonParameter(node.childForFieldName("name"), skipIds);
    return;
  }
  if (type === "typed_parameter") {
    const name = node.childForFieldName("name") ?? node.namedChildren.find((child) => child?.type === "identifier");
    if (name && name.type === "identifier") skipIds.add(name.id);
    return;
  }
  if (type === "list_splat_pattern" || type === "dictionary_splat_pattern" || type === "tuple_pattern" || type === "list_pattern" || type === "pattern_list") {
    for (const child of node.namedChildren) {
      if (child) markPythonParameter(child, skipIds);
    }
  }
}

function isJsReferenceNode(node, skipIds) {
  if (skipIds.has(node.id)) return false;
  const type = node.type;
  if (type === "identifier" || type === "type_identifier") {
    const parent = node.parent;
    if (parent?.type === "jsx_closing_element") return false;
    return true;
  }
  if (type === "property_identifier" || type === "private_property_identifier") {
    const parent = node.parent;
    return Boolean(
      parent &&
      parent.type === "member_expression" &&
      parent.childForFieldName("property")?.id === node.id,
    );
  }
  if (type === "shorthand_property_identifier") return true;
  return false;
}

function isPythonReferenceNode(node, skipIds) {
  if (skipIds.has(node.id)) return false;
  if (node.type !== "identifier") return false;
  const parent = node.parent;
  if (parent?.type === "keyword_argument" && parent.childForFieldName("name")?.id === node.id) return false;
  return true;
}

/** The file that `source` or `.` runs in this script, or "" when the text does not say which. */
function shellImportTarget(command) {
  const argument = command.childForFieldName("argument");
  const text = (argument?.text ?? "").replace(/^(["'])(.*)\1$/s, "$2").replace(/^"([^"]*)"(?=\/)/, "$1");
  return isImportTarget(text) ? text : "";
}

/**
 * `shell`: the functions of a shell script, and whether it runs other files in itself. Every other command is a program;
 * with other files it can also be a function of theirs, which only the code graph can tell.
 */
function extractRelations(root, family, limits, shell) {
  const imports = [];
  const usages = [];
  const importKeys = new Set();
  const usageKeys = new Set();
  const skipIds = new Set();
  const maxRelations = Math.max(1, limits.MAX_RELATIONS_PER_FILE);

  const addImport = (targetText, positionNode, scope) => {
    if (!positionNode || imports.length >= maxRelations) return;
    const target = cleanRelationTarget(targetText, limits.MAX_IMPORT_TARGET_LENGTH);
    if (!target) return;
    const line = positionNode.startPosition.row + 1;
    const column = positionNode.startPosition.column + 1;
    const caller = cleanRelationTarget(scope?.caller, limits.MAX_CALLER_LENGTH) || undefined;
    const key = `import\0${target}\0${caller ?? ""}\0${line}\0${column}`;
    if (importKeys.has(key)) return;
    importKeys.add(key);
    imports.push({ kind: "import", target, ...(caller ? { caller } : {}), line, column });
  };

  const addUsage = (kind, targetNode, scope, via) => {
    if (!targetNode || usages.length >= maxRelations) return;
    const target = cleanRelationTarget(targetNode.text, limits.MAX_NAME_LENGTH);
    if (!target) return;
    const line = targetNode.startPosition.row + 1;
    const column = targetNode.startPosition.column + 1;
    const caller = cleanRelationTarget(scope?.caller, limits.MAX_CALLER_LENGTH) || undefined;
    const key = `${kind}\0${target}\0${caller ?? ""}\0${line}\0${column}`;
    if (usageKeys.has(key)) return;
    usageKeys.add(key);
    usages.push({ kind, target, ...(via === undefined ? {} : { via }), ...(caller ? { caller } : {}), line, column });
  };

  const emitJsImportStatement = (node, scope) => {
    const sourceNode = node.childForFieldName("source");
    if (sourceNode) {
      const content = stringLiteralContent(sourceNode);
      if (content !== null) addImport(content, sourceNode, scope);
      return;
    }
    const requireClause = node.namedChildren.find((child) => child?.type === "import_require_clause");
    if (requireClause) {
      const stringNode = requireClause.namedChildren.find((child) => child?.type === "string");
      if (stringNode) {
        const content = stringLiteralContent(stringNode);
        if (content !== null) addImport(content, stringNode, scope);
      }
    }
  };

  const emitPythonImports = (node, scope) => {
    if (node.type === "import_statement") {
      for (const child of node.namedChildren) {
        if (!child) continue;
        let moduleNode = null;
        if (child.type === "dotted_name" || child.type === "identifier") moduleNode = child;
        else if (child.type === "aliased_import") moduleNode = child.childForFieldName("name");
        if (moduleNode) addImport(moduleNode.text, moduleNode, scope);
      }
      return;
    }
    if (node.type === "import_from_statement" || node.type === "future_import_statement") {
      const moduleNode = node.childForFieldName("module_name");
      if (moduleNode) addImport(moduleNode.text, moduleNode, scope);
      else if (node.type === "future_import_statement") {
        const firstIdentifier = node.namedChildren.find((child) => child?.type === "dotted_name" || child?.type === "identifier");
        if (firstIdentifier) addImport(firstIdentifier.text, firstIdentifier, scope);
      }
    }
  };

  const visit = (node, scope, addChildren) => {
    if (family === "python") {
      if (node.type === "import_statement" || node.type === "import_from_statement" || node.type === "future_import_statement") {
        emitPythonImports(node, scope);
        return;
      }
    } else if (node.type === "import_statement") {
      emitJsImportStatement(node, scope);
      return;
    } else if (node.type === "export_statement") {
      const sourceNode = node.childForFieldName("source");
      const declaration = node.childForFieldName("declaration");
      if (sourceNode) {
        const content = stringLiteralContent(sourceNode);
        if (content !== null) addImport(content, sourceNode, scope);
        if (!declaration) return;
      }
      addChildren(node, scope);
      return;
    }

    const desc = describeDeclaration(node, scope, family);
    let nextScope = scope;
    if (desc) {
      const name = cleanRelationTarget(desc.nameNode.text, limits.MAX_NAME_LENGTH);
      if (name) {
        skipIds.add(desc.nameNode.id);
        nextScope = makeScope(scope, desc, name);
      }
    }

    if (family === "js") {
      if (node.type === "formal_parameters") {
        markJsFormalParameters(node, skipIds);
      } else if (node.type === "variable_declarator") {
        const nameNode = node.childForFieldName("name");
        if (nameNode && !skipIds.has(nameNode.id)) markJsPattern(nameNode, skipIds);
      } else if (node.type === "field_definition" || node.type === "public_field_definition") {
        const nameNode = jsFieldNameNode(node);
        if (nameNode) skipIds.add(nameNode.id);
      } else if (node.type === "method_definition") {
        const nameNode = jsNameNode(node);
        if (nameNode) skipIds.add(nameNode.id);
      } else if (node.type === "method_signature" || node.type === "abstract_method_signature" || node.type === "property_signature") {
        const nameNode = jsNameNode(node);
        if (nameNode) skipIds.add(nameNode.id);
      } else if (node.type === "catch_clause") {
        markJsPattern(node.childForFieldName("parameter"), skipIds);
      } else if (node.type === "type_parameter") {
        const nameNode = node.childForFieldName("name");
        if (nameNode) skipIds.add(nameNode.id);
      }
    } else if (family === "python") {
      if (node.type === "parameters") {
        for (const child of node.namedChildren) {
          if (child) markPythonParameter(child, skipIds);
        }
      } else if (node.type === "type_parameter") {
        const nameNode = node.childForFieldName("name");
        if (nameNode) skipIds.add(nameNode.id);
      }
    }

    if (family === "js" && (node.type === "call_expression" || node.type === "new_expression")) {
      const callee = node.childForFieldName(node.type === "new_expression" ? "constructor" : "function") ??
        node.childForFieldName("function");
      if (node.type === "call_expression" && callee) {
        const isRequire = callee.type === "identifier" && callee.text === "require";
        const isDynamicImport = callee.type === "import";
        if (isRequire || isDynamicImport) {
          skipIds.add(callee.id);
          const stringNode = firstCallStringArgument(node);
          if (stringNode) {
            const content = stringLiteralContent(stringNode);
            if (content !== null) {
              addImport(content, stringNode, scope);
              return;
            }
          }
          addChildren(node, scope);
          return;
        }
      }
      if (callee) {
        const targetNode = jsCallTargetNode(callee);
        if (targetNode) {
          skipIds.add(targetNode.id);
          addUsage("call", targetNode, scope, callReceiver(callee));
        }
      }
      addChildren(node, scope);
      return;
    }

    if (family === "python" && node.type === "call") {
      const callee = node.childForFieldName("function");
      const targetNode = pythonCallTargetNode(callee);
      if (targetNode) {
        skipIds.add(targetNode.id);
        addUsage("call", targetNode, scope, callReceiver(callee));
      }
      addChildren(node, scope);
      return;
    }

    if (family === "shell" && node.type === "command") {
      const commandName = node.childForFieldName("name");
      const name = commandName?.text ?? "";
      if (name === "." || name === "source") addImport(shellImportTarget(node), commandName, scope);
      else if (shell.functions.has(name) || (shell.loadsFiles && /^[A-Za-z_][\w:-]*$/.test(name))) addUsage("call", commandName, scope);
    }

    if (family === "js" && isJsReferenceNode(node, skipIds)) {
      addUsage("reference", node, scope);
    } else if (family === "python" && isPythonReferenceNode(node, skipIds)) {
      addUsage("reference", node, scope);
    }

    addChildren(node, nextScope);
  };

  walkTree(root, visit);

  const selectedImports = imports.slice(0, maxRelations);
  const remaining = Math.max(0, maxRelations - selectedImports.length);
  const selectedUsages = usages.slice(0, remaining);
  const combined = selectedImports.concat(selectedUsages);
  const kindOrder = { import: 0, call: 1, reference: 2 };
  combined.sort((a, b) =>
    a.line - b.line ||
    a.column - b.column ||
    (kindOrder[a.kind] ?? 3) - (kindOrder[b.kind] ?? 3) ||
    a.target.localeCompare(b.target));
  return combined;
}

function extractDocument(root, text, relPath, languageId, limits) {
  const family = LANGUAGE_CONFIGS[languageId].family;
  const lines = splitTextLines(text);
  // The shell grammar does not know every script, and one unread quote moves the end of all later functions.
  const isUnread = family === "shell" && root.hasError;
  const { symbols, rootBlocks } = isUnread ? shellBlocksByLines(lines, limits) : extractSymbolsAndBlocks(root, family, limits);
  const chunks = buildAstChunks(lines, relPath, rootBlocks, limits);
  const relations = extractRelations(root, family, limits, family === "shell" && {
    functions: new Set(symbols.map((symbol) => symbol.name)),
    loadsFiles: /(?:^|[\s;&|({])(?:source|\.)[ \t]/m.test(text),
  });
  if (!isUnread) return { symbols, chunks, relations };
  return { symbols, chunks, relations: relations.map(({ caller: _, ...relation }) => {
    const caller = symbols.findLast((symbol) => symbol.startLine <= relation.line && relation.line <= symbol.endLine)?.name;
    return { kind: relation.kind, target: relation.target, ...(caller && { caller }), line: relation.line, column: relation.column };
  }) };
}

function shellBlocksByLines(lines, limits) {
  const symbols = shellFunctionsByLines(lines, limits);
  const rootBlocks = [];
  for (const { name, kind, startLine, endLine } of symbols) {
    if (startLine > (rootBlocks.at(-1)?.endLine ?? 0)) rootBlocks.push({ name, kind, startLine, endLine, children: [] });
  }
  return { symbols, rootBlocks };
}

function extractPowerShellDocument(text, relPath, limits) {
  const { symbols, rootBlocks, relations } = extractPowerShell(text, limits);
  const lines = splitTextLines(text);
  const chunks = buildAstChunks(lines, relPath, rootBlocks, limits);
  return { symbols, chunks, relations };
}

function pointAtText(text, index) {
  let row = 0;
  let lineStart = 0;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) {
      row += 1;
      lineStart = i + 1;
    }
  }
  return { row, column: index - lineStart };
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function truncateScalarSafe(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  return isHighSurrogate(text.charCodeAt(maxChars - 1))
    ? text.slice(0, maxChars - 1)
    : text.slice(0, maxChars);
}

function computeTextEdit(oldText, newText) {
  const minLength = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < minLength && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) prefix += 1;
  if (prefix > 0 && isHighSurrogate(oldText.charCodeAt(prefix - 1))) prefix -= 1;
  let suffix = 0;
  const maxSuffix = minLength - prefix;
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  if (suffix > 0 && isLowSurrogate(oldText.charCodeAt(oldText.length - suffix))) suffix -= 1;
  const startIndex = prefix;
  const oldEndIndex = oldText.length - suffix;
  const newEndIndex = newText.length - suffix;
  return {
    startIndex,
    oldEndIndex,
    newEndIndex,
    startPosition: pointAtText(oldText, startIndex),
    oldEndPosition: pointAtText(oldText, oldEndIndex),
    newEndPosition: pointAtText(newText, newEndIndex),
  };
}

function disposeTree(tree) {
  if (!tree) return;
  try {
    tree.delete();
  } catch {
    // ignore disposal errors
  }
}

export class AstIndex {
  constructor(options = {}) {
    this.limits = buildLimits(options);
    this.limits.MAX_CACHED_TREES = positiveInteger(this.limits.MAX_CACHED_TREES, AST_LIMITS.MAX_CACHED_TREES);
    this.cache = new Map();
    this.cachedChars = 0;
    this.languages = new Map();
    this.pendingLanguages = new Map();
    this.parser = null;
    this.closed = false;
    this.queue = Promise.resolve();
    this.counters = {
      parses: 0,
      fullParses: 0,
      incrementalParses: 0,
      unchangedReuses: 0,
      edits: 0,
      evictions: 0,
      disposals: 0,
    };
    this._native = null;
    this._nativeUsed = false;
    const native = loadNativeSearch();
    if (typeof native?.NativeAstIndex === "function") {
      try {
        this._native = new native.NativeAstIndex(nativeLimits(this.limits));
      } catch {
        this._native = null;
      }
    }
  }

  stats() {
    if (this._native && this._nativeUsed) {
      try {
        const nativeStats = this._native.stats();
        if (nativeStats && typeof nativeStats === "object") return nativeStats;
      } catch {
        // Fall back to JS counters when the native handle cannot report stats.
      }
    }
    return {
      closed: this.closed,
      cachedTrees: this.cache.size,
      cachedChars: this.cachedChars,
      languages: this.languages.size,
      ...this.counters,
    };
  }

  analyze(relPath, text) {
    if (this.closed) return Promise.reject(new Error("AstIndex is closed."));
    const key = typeof relPath === "string" ? relPath : String(relPath ?? "");
    const languageId = astLanguageForPath(key);
    const source = typeof text === "string" ? text : String(text ?? "");
    return this.enqueue(() => this.analyzeLocked(key, source, languageId));
  }

  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  analyzeBatch(entries) {
    return this.queueBatch(entries, false);
  }

  analyzeBatchEncoded(entries) {
    return this.queueBatch(entries, true);
  }

  queueBatch(entries, encoded) {
    if (this.closed) return Promise.reject(new Error("AstIndex is closed."));
    const list = Array.isArray(entries) ? entries : [];
    return this.enqueue(() => this.analyzeInParts(list, (part, useNative) => this.analyzeBatchLocked(part, encoded, useNative)));
  }

  /** Runs a batch analysis once for the shell scripts, without the native addon, and once for the rest. */
  async analyzeInParts(entries, analyzePart) {
    const isShell = entries.map((entry) => isShellScript(entry?.relPath));
    if (!isShell.includes(true)) return analyzePart(entries, true);
    const rest = await analyzePart(entries.filter((_, index) => !isShell[index]), true);
    const scripts = await analyzePart(entries.filter((_, index) => isShell[index]), false);
    return isShell.map((shell) => (shell ? scripts : rest).shift());
  }

  async analyzeBatchLocked(entries, encoded = false, useNative = true) {
    if (this.closed) throw new Error("AstIndex is closed.");
    if (entries.length === 0) return [];
    const method = encoded ? "analyzeBatchEncoded" : "analyzeBatch";
    if (useNative && this._native && !isNativeDisabled() && typeof this._native[method] === "function") {
      let raw = null;
      try {
        raw = await this._native[method](entries.map(entry => ({
          relPath: String(entry?.relPath ?? ""),
          text: String(entry?.text ?? ""),
        })));
      } catch {
        raw = null;
      }
      if (this.closed) throw new Error("AstIndex is closed.");
      const valid = Array.isArray(raw) && raw.length === entries.length &&
        raw.every((value, index) => value === null
          ? !missesSupportedAst(entries[index], this.limits)
          : isNativeAstResult(value, encoded));
      if (valid) {
        this._nativeUsed = true;
        return raw.map(value => normalizeNativeAstResult(value, encoded));
      }
      this.dropNative();
    }

    const results = [];
    for (const entry of entries) {
      const key = String(entry?.relPath ?? "");
      const source = String(entry?.text ?? "");
      const result = await this.analyzeLocked(key, source, astLanguageForPath(key));
      if (this.closed) throw new Error("AstIndex is closed.");
      results.push(encoded ? encodeAstResult(result) : result);
    }
    return results;
  }

  analyzeBatchFull(entries) {
    if (this.closed) return Promise.reject(new Error("AstIndex is closed."));
    const list = Array.isArray(entries) ? entries : [];
    return this.enqueue(() => this.analyzeInParts(list, (part, useNative) => this.analyzeBatchFullLocked(part, useNative)));
  }

  async analyzeBatchFullLocked(entries, useNative) {
    if (this.closed) throw new Error("AstIndex is closed.");
    if (entries.length === 0) return [];
    const items = entries.map(entry => ({
      relPath: String(entry?.relPath ?? ""),
      text: String(entry?.text ?? ""),
      parseAst: entry?.parseAst === true,
      lineSymbols: entry?.lineSymbols === true,
      passages: entry?.passages === true,
    }));

    let nativeResults = null;
    let nativeItems = items;
    if (useNative && this._native && !isNativeDisabled() && typeof this._native.analyzeBatchFull === "function") {
      // Keep the original request for JS fallback. Only unsafe FTS inputs need a copy.
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item.passages || canUseNativePassageTokens(item.relPath, item.text)) continue;
        if (nativeItems === items) nativeItems = items.slice();
        nativeItems[i] = { ...item, passages: false };
      }
      let raw = null;
      try {
        raw = await this._native.analyzeBatchFull(nativeItems);
      } catch {
        raw = null;
      }
      if (this.closed) throw new Error("AstIndex is closed.");
      const valid = Array.isArray(raw) && raw.length === entries.length &&
        raw.every((value, index) => isNativeFullResult(value, nativeItems[index], this.limits));
      if (valid) {
        this._nativeUsed = true;
        nativeResults = raw;
      } else {
        this.dropNative();
      }
    }

    if (nativeResults) {
      const results = new Array(entries.length);
      for (let i = 0; i < entries.length; i += 1) {
        const item = items[i];
        const entryResult = nativeResults[i];
        const ast = item.parseAst ? normalizeNativeAstResult(entryResult.ast, true) : null;
        let symbols;
        if (ast) {
          symbols = ast.symbols;
        } else if (!item.lineSymbols) {
          symbols = [];
        } else {
          symbols = entryResult.lineSymbols.map(normalizeLineSymbol);
        }
        let passages = null;
        if (item.passages) {
          if (nativeItems[i].passages) {
            passages = entryResult.passages.map(passage => ({
              startLine: passage.startLine,
              endLine: passage.endLine,
              words: passage.words,
            }));
            passages.limited = entryResult.passagesLimited;
          } else {
            passages = passageTokens(item.relPath, item.text, ast?.chunks);
            if (!Array.isArray(passages)) passages = [];
            if (typeof passages.limited !== "boolean") passages.limited = false;
          }
        }
        results[i] = { ast, symbols, passages };
      }
      return results;
    }

    const astEntries = items.filter(item => item.parseAst);
    const astResults = astEntries.length > 0 ? await this.analyzeBatchLocked(astEntries, true, useNative) : [];
    if (this.closed) throw new Error("AstIndex is closed.");
    let astIndex = 0;
    const results = new Array(entries.length);
    const passageIndices = [];
    const passageInputs = [];
    for (let i = 0; i < entries.length; i += 1) {
      const item = items[i];
      const ast = item.parseAst ? (astResults[astIndex++] ?? null) : null;
      let symbols;
      if (ast) symbols = ast.symbols;
      else if (item.lineSymbols) symbols = extractSymbols(item.relPath, item.text);
      else symbols = [];
      results[i] = { ast, symbols, passages: null };
      if (item.passages) {
        passageIndices.push(i);
        passageInputs.push({
          name: item.relPath,
          text: item.text,
          sections: ast?.chunks,
        });
      }
    }
    if (passageInputs.length > 0) {
      const passageResults = passageTokensBatch(passageInputs);
      for (let i = 0; i < passageIndices.length; i += 1) {
        const passages = passageResults[i] ?? [];
        if (typeof passages.limited !== "boolean") passages.limited = false;
        results[passageIndices[i]].passages = passages;
      }
    }
    return results;
  }

  async getLanguage(languageId) {
    if (this.languages.has(languageId)) return this.languages.get(languageId);
    const pending = this.pendingLanguages.get(languageId);
    if (pending) return pending;
    const config = LANGUAGE_CONFIGS[languageId];
    if (!config) return null;
    const promise = (async () => {
      await ensureTreeSitter();
      if (this.closed) throw new Error("AstIndex is closed.");
      const language = await Language.load(path.join(resolveWasmDirectory(), config.wasm));
      if (this.closed) {
        if (typeof language.delete === "function") {
          try {
            language.delete();
          } catch {
            // ignore disposal errors
          }
        }
        throw new Error("AstIndex is closed.");
      }
      this.languages.set(languageId, language);
      return language;
    })();
    this.pendingLanguages.set(languageId, promise);
    promise.then(
      () => {
        if (this.pendingLanguages.get(languageId) === promise) this.pendingLanguages.delete(languageId);
      },
      () => {
        if (this.pendingLanguages.get(languageId) === promise) this.pendingLanguages.delete(languageId);
      },
    );
    return promise;
  }

  removeCachedEntry(key) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    this.cachedChars = Math.max(0, this.cachedChars - entry.text.length);
    disposeTree(entry.tree);
    this.counters.disposals += 1;
  }

  touchEntry(key, entry) {
    if (!this.cache.has(key)) return;
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  evictOverflow() {
    while (
      this.cache.size > this.limits.MAX_CACHED_TREES ||
      this.cachedChars > this.limits.MAX_CACHE_CHARS
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeCachedEntry(oldestKey);
      this.counters.evictions += 1;
    }
  }

  async analyzeLocked(key, source, languageId) {
    if (this.closed) throw new Error("AstIndex is closed.");
    if (this._native && !isNativeDisabled() && !isShellScript(key)) {
      let raw;
      try {
        raw = this._native.analyze(key, source);
      } catch {
        this.dropNative();
      }
      if (raw !== undefined) {
        if (isNativeAstResult(raw, false) ||
            (raw === null && (languageId === null || source.length > this.limits.MAX_TEXT_CHARS))) {
          this._nativeUsed = true;
          return normalizeNativeAstResult(raw);
        }
        this.dropNative();
      }
    }
    return this.analyzeLockedJs(key, source, languageId);
  }

  async analyzeLockedJs(key, source, languageId) {
    if (this.closed) throw new Error("AstIndex is closed.");
    if (!languageId || source.length > this.limits.MAX_TEXT_CHARS) {
      this.removeCachedEntry(key);
      return null;
    }
    if (languageId === "powershell") {
      return extractPowerShellDocument(source, key, this.limits);
    }
    await ensureTreeSitter();
    if (this.closed) throw new Error("AstIndex is closed.");
    if (!this.parser) this.parser = new Parser();
    const language = await this.getLanguage(languageId);
    if (this.closed) throw new Error("AstIndex is closed.");
    if (!language) return null;
    this.parser.setLanguage(language);

    const previous = this.cache.get(key) ?? null;
    let entry = previous;
    if (entry && entry.languageId !== languageId) {
      this.removeCachedEntry(key);
      entry = null;
    }

    if (entry && entry.text === source) {
      this.counters.unchangedReuses += 1;
      this.touchEntry(key, entry);
      return extractDocument(entry.tree.rootNode, source, key, languageId, this.limits);
    }

    let tree = null;
    if (entry && entry.tree) {
      const edit = computeTextEdit(entry.text, source);
      const oldTree = entry.tree;
      this.cache.delete(key);
      this.cachedChars = Math.max(0, this.cachedChars - entry.text.length);
      try {
        oldTree.edit(edit);
        this.counters.edits += 1;
        tree = this.parser.parse(source, oldTree);
      } catch {
        tree = null;
      }
      disposeTree(oldTree);
      this.counters.disposals += 1;
      if (tree) {
        this.counters.parses += 1;
        this.counters.incrementalParses += 1;
      }
      entry = null;
    } else if (entry) {
      this.removeCachedEntry(key);
      entry = null;
    }

    if (!tree) {
      this.counters.parses += 1;
      this.counters.fullParses += 1;
      tree = this.parser.parse(source);
    }
    if (!tree) return null;

    let result;
    try {
      result = extractDocument(tree.rootNode, source, key, languageId, this.limits);
    } catch (error) {
      disposeTree(tree);
      this.counters.disposals += 1;
      throw error;
    }

    if (source.length <= this.limits.MAX_CACHE_CHARS) {
      const newEntry = { tree, text: source, languageId };
      this.cache.set(key, newEntry);
      this.cachedChars += source.length;
      this.evictOverflow();
    } else {
      disposeTree(tree);
      this.counters.disposals += 1;
    }
    return result;
  }

  dropNative() {
    if (!this._native) return;
    try {
      this._native.close();
    } catch {
      // ignore disposal errors when dropping a broken native handle
    }
    this._native = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this._native) {
      try {
        this._native.close();
      } catch {
        // ignore disposal errors
      }
    }
    for (const entry of this.cache.values()) disposeTree(entry.tree);
    this.counters.disposals += this.cache.size;
    this.cache.clear();
    this.cachedChars = 0;
    for (const language of this.languages.values()) {
      if (typeof language.delete === "function") {
        try {
          language.delete();
        } catch {
          // ignore disposal errors
        }
      }
    }
    this.languages.clear();
    this.pendingLanguages.clear();
    if (this.parser) {
      try {
        this.parser.delete();
      } catch {
        // ignore disposal errors
      }
      this.parser = null;
    }
  }
}
