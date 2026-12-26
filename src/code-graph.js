// Pure synchronous code-graph queries over pre-indexed files ({path, symbols, relations}).
// No filesystem, network or process access: import resolution is done against the supplied file set.
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import {
  checkAddressPathAgreement,
  isTestFile,
  parseAddress,
  parseAddressShape,
  resolveAddressDeclaration,
  suggestSymbols,
} from "./symbol-map.js";

export const GRAPH_LIMITS = Object.freeze({
  DEFAULT_LIMIT: 25,
  MAX_LIMIT: 200,
  DEFAULT_DEPTH: 10,
  MAX_DEPTH: 50,
  MAX_OUTPUT_CHARS: 12000,
  MAX_PATH_LENGTH: 500,
  MAX_NAME_LENGTH: 300,
  MAX_TARGET_LENGTH: 500,
  MAX_DEFINITION_LINES: 20,
  MAX_IMPACT_ENTRIES: 500,
});

const MAX_ADDRESS_LENGTH = GRAPH_LIMITS.MAX_PATH_LENGTH + 32; // "path:start-end"
const QUERY_TOOLS = new Set(["find_references", "find_callers", "find_dependencies", "impact_analysis"]);
const JS_RESOLUTION_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

function cleanGraphString(value, maxLength) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  return trimmed;
}

function cleanDisplay(value, maxLength) {
  if (value === undefined || value === null) return "";
  let text = String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (text.length > maxLength) text = text.slice(0, maxLength);
  return text;
}

function normalizeGraphPath(value) {
  if (typeof value !== "string") return "";
  const raw = value.replace(/\\/g, "/").trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return "";
  const parts = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push("..");
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function dirnameGraph(filePath) {
  const slash = filePath.lastIndexOf("/");
  return slash < 0 ? "" : filePath.slice(0, slash);
}

function extnameGraph(filePath) {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

function joinGraphPath(base, relative) {
  return normalizeGraphPath(`${base ? `${base}/` : ""}${relative}`);
}

function addJsResolutionCandidates(candidates, base) {
  if (!base) return;
  candidates.push(base);
  const extension = extnameGraph(base).toLowerCase();
  if (extension && /^\.(m|c)?(j|t)sx?$/.test(extension)) {
    const stem = base.slice(0, base.length - extension.length);
    for (const candidateExtension of JS_RESOLUTION_EXTENSIONS) {
      if (candidateExtension !== extension) candidates.push(stem + candidateExtension);
    }
    return;
  }
  if (!extension) {
    for (const candidateExtension of JS_RESOLUTION_EXTENSIONS) candidates.push(base + candidateExtension);
    for (const candidateExtension of JS_RESOLUTION_EXTENSIONS) {
      candidates.push(`${base}/index${candidateExtension}`);
    }
  }
}

function addPythonResolutionCandidates(candidates, base) {
  if (!base) return;
  candidates.push(base);
  candidates.push(`${base}.py`);
  candidates.push(`${base}.pyi`);
  candidates.push(`${base}/__init__.py`);
  candidates.push(`${base}/__init__.pyi`);
}

const SHELL_EXTENSIONS = new Set([".sh", ".bash", ".zsh"]);
const POWERSHELL_EXTENSIONS = new Set([".ps1", ".psm1"]);

function isShellScript(filePath) {
  return SHELL_EXTENSIONS.has(extnameGraph(filePath).toLowerCase());
}

function isPowerShellScript(filePath) {
  return POWERSHELL_EXTENSIONS.has(extnameGraph(filePath).toLowerCase());
}

function addScriptResolutionCandidates(candidates, importerDirectory, raw, isPowerShell) {
  // Most scripts start the path with their own folder: "$PSScriptRoot/lib.ps1", "$(dirname "$0")/lib.sh".
  const literal = raw.replace(/^\$(?:[\w:]+|\{[^}]*\}|\(.*\))\//, "");
  for (const base of [joinGraphPath(importerDirectory, literal), normalizeGraphPath(literal)]) {
    if (!base) continue;
    candidates.push(base);
    if (isPowerShell) candidates.push(base.replace(/(?:\.psd1)?$/i, ".psm1"), `${base}/${base.split("/").at(-1)}.psm1`);
  }
}

export function resolveLocalImport(importerPath, specifier, fileSet) {
  const raw = String(specifier ?? "").replace(/\\/g, "/").trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const importerExtension = extnameGraph(importerPath).toLowerCase();
  const importerDirectory = dirnameGraph(importerPath);
  const candidates = [];

  if (importerExtension === ".py" || importerExtension === ".pyi") {
    if (raw.startsWith(".")) {
      let dots = 0;
      while (dots < raw.length && raw[dots] === ".") dots += 1;
      const rest = raw.slice(dots);
      let directory = importerDirectory;
      for (let i = 1; i < dots; i += 1) directory = dirnameGraph(directory);
      const base = joinGraphPath(directory, rest ? rest.split(".").join("/") : "");
      addPythonResolutionCandidates(candidates, base);
    } else {
      const relativeBase = raw.split(".").join("/");
      addPythonResolutionCandidates(candidates, normalizeGraphPath(relativeBase));
      addPythonResolutionCandidates(candidates, joinGraphPath(importerDirectory, relativeBase));
    }
  } else if (isShellScript(importerPath) || isPowerShellScript(importerPath)) {
    addScriptResolutionCandidates(candidates, importerDirectory, raw, isPowerShellScript(importerPath));
  } else {
    const isRelative = raw.startsWith(".");
    const base = isRelative
      ? joinGraphPath(importerDirectory, raw)
      : normalizeGraphPath(raw);
    addJsResolutionCandidates(candidates, base);
  }

  for (const candidate of candidates) {
    if (candidate && fileSet.has(candidate)) return candidate;
  }
  return null;
}

function cleanSymbol(raw, filePath) {
  if (!raw || typeof raw !== "object") return null;
  const name = cleanGraphString(raw.name, GRAPH_LIMITS.MAX_NAME_LENGTH);
  if (!name) return null;
  const rawKind = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  const kind = /^[a-z_]{1,40}$/.test(rawKind) ? rawKind : "symbol";
  const line = Number(raw.line);
  if (!Number.isInteger(line) || line < 1) return null;
  let column = null;
  if (raw.column !== undefined && raw.column !== null) {
    const parsedColumn = Number(raw.column);
    if (!Number.isInteger(parsedColumn) || parsedColumn < 1) return null;
    column = parsedColumn;
  }
  const container = cleanGraphString(raw.container, GRAPH_LIMITS.MAX_NAME_LENGTH);
  const rawEndLine = raw.endLine === undefined || raw.endLine === null ? undefined : Number(raw.endLine);
  const endLine = Number.isInteger(rawEndLine) && rawEndLine >= line ? rawEndLine : undefined;
  const startLine = Number.isInteger(raw.startLine) && raw.startLine >= 1 && raw.startLine < line ? raw.startLine : undefined;
  const qualified = container ? `${container}.${name}` : name;
  return {
    filePath, name, kind, line, column, container: container || null, qualified,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(startLine !== undefined ? { startLine } : {}), // of its first decorator
  };
}

function cleanRelation(raw, filePath) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.kind !== "import" && raw.kind !== "call" && raw.kind !== "reference") return null;
  const target = cleanGraphString(raw.target, GRAPH_LIMITS.MAX_TARGET_LENGTH);
  if (!target) return null;
  const line = Number(raw.line);
  if (!Number.isInteger(line) || line < 1) return null;
  let column = null;
  if (raw.column !== undefined && raw.column !== null) {
    const parsedColumn = Number(raw.column);
    if (!Number.isInteger(parsedColumn) || parsedColumn < 1) return null;
    column = parsedColumn;
  }
  const caller = cleanGraphString(raw.caller, GRAPH_LIMITS.MAX_NAME_LENGTH);
  const via = raw.via === "" ? "" : cleanGraphString(raw.via, GRAPH_LIMITS.MAX_NAME_LENGTH) || undefined;
  return { filePath, kind: raw.kind, target, via, caller: caller || undefined, line, column };
}

function decodeCompactRelations(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.strings) || !Array.isArray(raw.tuples)) return [];
  const strings = raw.strings;
  const tuples = raw.tuples;
  const decoded = [];
  const width = raw.width === 6 ? 6 : 5; // indexes written before calls carried a receiver have no width
  for (let i = 0; i + width <= tuples.length; i += width) {
    const kindIndex = tuples[i];
    const targetIndex = tuples[i + 1];
    const callerIndex = tuples[i + 2];
    const line = tuples[i + 3];
    const column = tuples[i + 4];
    if (![kindIndex, targetIndex, callerIndex, line, column].every(Number.isInteger)) continue;
    if (kindIndex < 0 || kindIndex >= strings.length || targetIndex < 0 || targetIndex >= strings.length) continue;
    if (callerIndex < -1 || callerIndex >= strings.length || !Number.isInteger(line) || line < 1) continue;
    if (column < 0 || !Number.isInteger(column)) continue;
    const kind = strings[kindIndex];
    const target = strings[targetIndex];
    const caller = callerIndex >= 0 ? strings[callerIndex] : undefined;
    if (typeof kind !== "string" || typeof target !== "string") continue;
    if (caller !== undefined && typeof caller !== "string") continue;
    decoded.push({
      kind, target, line,
      ...(column > 0 ? { column } : {}),
      ...(caller !== undefined ? { caller } : {}),
      ...(width === 6 && typeof strings[tuples[i + 5]] === "string" ? { via: strings[tuples[i + 5]] } : {}),
    });
  }
  return decoded;
}

function normalizeRawRelations(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") return decodeCompactRelations(raw);
  return [];
}

function pushMapValue(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function targetKeyFor(target) {
  const text = String(target ?? "");
  const dot = text.lastIndexOf(".");
  return dot >= 0 ? text.slice(dot + 1) : text;
}

function symbolIdentity(symbol) {
  return `${symbol.filePath}\u0000${symbol.qualified}\u0000${symbol.line}`;
}

function queryMatchesSymbol(symbol, query) {
  if (symbol.name === query || symbol.qualified === query) return true;
  if (query.includes(".")) {
    if (symbol.qualified.includes(".") && query.endsWith(`.${symbol.qualified}`)) return true;
    if (symbol.qualified.endsWith(`.${query}`)) return true;
  }
  return false;
}

function relationTargetMatchesQuery(target, query) {
  if (!target || !query) return false;
  if (target === query) return true;
  if (query.includes(".")) {
    if (target.endsWith(`.${query}`) || query.endsWith(`.${target}`)) return true;
  }
  return targetKeyFor(target) === targetKeyFor(query);
}

/** The scripts whose functions a shell script can call: its own, and all that are loaded together with it by `source`. */
function shellReach(graph, filePath) {
  const loaders = new Set([filePath]);
  for (const path of loaders) {
    for (const entry of graph.reverseImports.get(path) ?? []) loaders.add(entry.importerPath);
  }
  for (const path of loaders) {
    for (const loaded of graph.importedPathsByFile.get(path) ?? []) loaders.add(loaded);
  }
  return loaders;
}

export function buildGraph(files) {
  const fileMap = new Map();
  for (const rawFile of files) {
    if (!rawFile || typeof rawFile !== "object") continue;
    const filePath = normalizeGraphPath(rawFile.path);
    if (!filePath) continue;
    let file = fileMap.get(filePath);
    if (!file) {
      file = { path: filePath, symbols: [], relations: [] };
      fileMap.set(filePath, file);
    }
    if (Array.isArray(rawFile.symbols)) {
      for (const rawSymbol of rawFile.symbols) {
        const symbol = cleanSymbol(rawSymbol, filePath);
        if (symbol) file.symbols.push(symbol);
      }
    }
    for (const rawRelation of normalizeRawRelations(rawFile.relations)) {
      const relation = cleanRelation(rawRelation, filePath);
      if (relation) file.relations.push(relation);
    }
  }

  const filePaths = [...fileMap.keys()].sort();
  const graph = {
    fileMap,
    filePaths,
    filesSet: new Set(filePaths),
    allSymbols: [],
    symbolsByName: new Map(),
    symbolsByFile: new Map(),
    callRecords: [],
    referenceRecords: [],
    usageRecords: [],
    callsByTargetKey: new Map(),
    usagesByTargetKey: new Map(),
    importsByFile: new Map(),
    reverseImports: new Map(),
    importedPathsByFile: new Map(),
    shellReachByFile: new Map(),
    resolutionCache: new Map(),
    callerCache: new Map(),
    nestedCache: new Map(),
  };

  for (const filePath of filePaths) {
    const file = fileMap.get(filePath);
    file.symbols.sort((a, b) =>
      a.line - b.line ||
      (a.column ?? 0) - (b.column ?? 0) ||
      a.name.localeCompare(b.name) ||
      a.kind.localeCompare(b.kind));
    file.relations.sort((a, b) =>
      a.line - b.line ||
      (a.column ?? 0) - (b.column ?? 0) ||
      a.kind.localeCompare(b.kind) ||
      a.target.localeCompare(b.target));
    const symbols = [];
    for (const symbol of file.symbols) {
      graph.allSymbols.push(symbol);
      symbols.push(symbol);
      pushMapValue(graph.symbolsByName, symbol.name, symbol);
    }
    graph.symbolsByFile.set(filePath, symbols);
  }

  for (const filePath of filePaths) {
    const file = fileMap.get(filePath);
    const imports = [];
    const importedPaths = new Set();
    for (const relation of file.relations) {
      if (relation.kind !== "import") continue;
      const resolved = resolveLocalImport(filePath, relation.target, graph.filesSet);
      const isScript = isShellScript(filePath) || isPowerShellScript(filePath);
      const localSpecifier = /^[./]/.test(relation.target) || (isScript && relation.target.startsWith("$"));
      const entry = { importerPath: filePath, relation, target: relation.target, resolved, localSpecifier };
      imports.push(entry);
      if (resolved) {
        importedPaths.add(resolved);
        pushMapValue(graph.reverseImports, resolved, entry);
      }
    }
    graph.importsByFile.set(filePath, imports);
    graph.importedPathsByFile.set(filePath, importedPaths);
  }

  for (const filePath of filePaths) {
    const reach = isShellScript(filePath) ? shellReach(graph, filePath) : null;
    if (reach) graph.shellReachByFile.set(filePath, reach);
    for (const record of fileMap.get(filePath).relations) {
      if (record.kind === "import") continue;
      if (reach && !graph.symbolsByName.get(record.target)?.some((symbol) => reach.has(symbol.filePath))) continue; // a program
      if (record.kind === "call") {
        graph.callRecords.push(record);
        pushMapValue(graph.callsByTargetKey, targetKeyFor(record.target), record);
      } else {
        graph.referenceRecords.push(record);
      }
      graph.usageRecords.push(record);
      pushMapValue(graph.usagesByTargetKey, targetKeyFor(record.target), record);
    }
  }

  const sortRecords = (records) => records.sort((a, b) =>
    a.filePath.localeCompare(b.filePath) ||
    a.line - b.line ||
    (a.column ?? 0) - (b.column ?? 0) ||
    a.kind.localeCompare(b.kind) ||
    a.target.localeCompare(b.target));
  sortRecords(graph.callRecords);
  sortRecords(graph.referenceRecords);
  sortRecords(graph.usageRecords);
  for (const list of graph.reverseImports.values()) {
    list.sort((a, b) =>
      a.importerPath.localeCompare(b.importerPath) ||
      a.relation.line - b.relation.line ||
      (a.relation.column ?? 0) - (b.relation.column ?? 0) ||
      a.target.localeCompare(b.target));
  }
  return graph;
}

function resolveCallerSymbol(graph, record) {
  if (!record.caller) return null;
  const cacheKey = `${record.filePath}\u0000${record.caller}`;
  if (graph.callerCache.has(cacheKey)) return graph.callerCache.get(cacheKey);
  const fileSymbols = graph.symbolsByFile.get(record.filePath) ?? [];
  const caller = record.caller;
  let match = fileSymbols.find((symbol) => symbol.qualified === caller) ?? null;
  if (!match) {
    const suffixMatches = fileSymbols.filter((symbol) =>
      caller === (symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name) ||
      caller.endsWith(`.${symbol.qualified}`));
    if (suffixMatches.length) {
      suffixMatches.sort((a, b) => b.qualified.length - a.qualified.length || a.line - b.line);
      match = suffixMatches[0];
    }
  }
  if (!match) {
    const base = targetKeyFor(caller);
    const byName = fileSymbols.filter((symbol) => symbol.name === base);
    if (byName.length) {
      const containerPrefix = caller.includes(".") ? caller.slice(0, caller.lastIndexOf(".")) : "";
      const exactContainer = byName.find((symbol) =>
        symbol.container && (containerPrefix === symbol.container || containerPrefix.endsWith(`.${symbol.container}`)));
      if (exactContainer) match = exactContainer;
      else if (byName.length === 1) match = byName[0];
    }
  }
  const result = match ?? null;
  graph.callerCache.set(cacheKey, result);
  return result;
}

function isFileLocalNested(graph, symbol) {
  if (!symbol.container) return false;
  if (graph.nestedCache.has(symbol)) return graph.nestedCache.get(symbol);
  const fileSymbols = graph.symbolsByFile.get(symbol.filePath) ?? [];
  const candidates = fileSymbols.filter(item => item !== symbol && item.name === symbol.container);
  let containerSymbol = null;
  const containing = candidates.filter(item => item.line <= symbol.line &&
    (item.endLine === undefined || symbol.line <= item.endLine));
  if (containing.length) {
    containing.sort((a, b) => b.line - a.line ||
      ((b.endLine ?? b.line) - (a.endLine ?? a.line)) || a.kind.localeCompare(b.kind));
    containerSymbol = containing[0];
  } else {
    const preceding = candidates.filter(item => item.line <= symbol.line);
    if (preceding.length) {
      preceding.sort((a, b) => b.line - a.line || a.kind.localeCompare(b.kind));
      containerSymbol = preceding[0];
    }
  }
  const nested = Boolean(containerSymbol && (containerSymbol.kind === "function" || containerSymbol.kind === "method"));
  graph.nestedCache.set(symbol, nested);
  return nested;
}

function dedupeSymbols(symbols) {
  const byIdentity = new Map();
  for (const symbol of symbols) {
    const identity = symbolIdentity(symbol);
    if (!byIdentity.has(identity)) byIdentity.set(identity, symbol);
  }
  return [...byIdentity.values()];
}

function getCalleeCandidates(graph, target, fromFilePath) {
  const last = targetKeyFor(target);
  let candidates;
  if (target.includes(".")) {
    const qualified = graph.allSymbols.filter((symbol) =>
      target === symbol.qualified || target.endsWith(`.${symbol.qualified}`));
    candidates = qualified.length ? qualified : (graph.symbolsByName.get(last) ?? []);
  } else {
    candidates = graph.symbolsByName.get(target) ?? [];
  }
  const reach = graph.shellReachByFile.get(fromFilePath);
  candidates = candidates.filter(symbol => reach ? reach.has(symbol.filePath) : !isShellScript(symbol.filePath));
  const local = candidates.filter(symbol => symbol.filePath === fromFilePath);
  const remote = candidates.filter(symbol => symbol.filePath !== fromFilePath);
  const plainRemote = remote.filter(symbol => !isFileLocalNested(graph, symbol));
  const nestedRemote = remote.filter(symbol => isFileLocalNested(graph, symbol));
  const importedPaths = graph.importedPathsByFile.get(fromFilePath);
  const importedNested = nestedRemote.filter(symbol => importedPaths?.has(symbol.filePath));
  if (local.length) return { candidates: local.concat(plainRemote, importedNested), nestedOnly: false };
  if (plainRemote.length || importedNested.length) {
    return { candidates: plainRemote.concat(importedNested), nestedOnly: false };
  }
  if (nestedRemote.length) return { candidates: nestedRemote, nestedOnly: true };
  return { candidates: [], nestedOnly: false };
}

const EXPORT_RECEIVERS = new Set(["exports", "module"]);
const BUILT_INS = [
  Array, String, Map, Set, Promise, RegExp, Date, Function, Object, Number, Buffer, URL, EventEmitter, Readable, Writable,
  JSON, Math, console,
];
/** Method names of common built-in objects in JavaScript and Python: `items.push()` rarely means a project's own push. */
const BUILT_IN_METHODS = new Set([
  ...BUILT_INS.flatMap(item => [...Object.getOwnPropertyNames(item), ...Object.getOwnPropertyNames(item.prototype ?? {})]),
  "append", "close", "copy", "count", "decode", "encode", "extend", "format", "index", "insert", "items", "lower", "readline",
  "remove", "setdefault", "strip", "update", "upper",
]);

/** Whether a variable is named after a class, like `queue` or `jobQueue` for `Queue`. */
function isNamedAfter(variable, className) {
  const [a, b] = [variable.toLowerCase(), (className ?? "").toLowerCase()];
  return a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a));
}

/**
 * Whether a call, as written, can reach a declaration. "no": `go()` to a method, `this.go()` to a plain function, or
 * `list.push()` to a plain `push` of the same file. "maybe": only the name speaks for it, because the file has no link
 * to the declaration or built-in objects have a method of that name too. Relations without receiver data
 * (references, older indexes) always fit.
 */
function callShapeFit(graph, record, symbol) {
  const { via } = record;
  if (via === undefined) return "yes";
  const isSameFile = symbol.filePath === record.filePath;
  const isLinked = isSameFile || Boolean(graph.importedPathsByFile.get(record.filePath)?.has(symbol.filePath));
  const isLocal = isFileLocalNested(graph, symbol);
  const isMethod = symbol.kind === "method";
  const isMember = isMethod || (Boolean(symbol.container) && !isLocal); // also what a namespace or class holds
  if (via === "") return isMethod || (isMember && !isSameFile) ? "no" : "yes";
  if (isMember) {
    const isSupported = via === "this" ? isLinked // its own class or one it may extend
      : !BUILT_IN_METHODS.has(symbol.name) || isNamedAfter(via, symbol.container);
    return isSupported ? "yes" : "maybe";
  }
  if (via === "this") return "no";
  if (isLocal || via === "?") return "maybe";
  if (isSameFile) return EXPORT_RECEIVERS.has(via) ? "yes" : "no";
  return isLinked && !BUILT_IN_METHODS.has(symbol.name) ? "yes" : "maybe"; // `utils.go()` through a namespace import
}

function callResolutionFor(graph, record) {
  if (graph.resolutionCache.has(record)) return graph.resolutionCache.get(record);
  const { candidates: rawCandidates, nestedOnly } = getCalleeCandidates(graph, record.target, record.filePath);
  const named = dedupeSymbols(rawCandidates);
  const byFit = Object.groupBy(named, symbol => callShapeFit(graph, record, symbol));
  const candidates = byFit.yes ?? byFit.maybe ?? named;
  // Only the name matches: kept, but marked as a guess.
  const nameOnly = nestedOnly || !byFit.yes;
  let result;
  if (!candidates.length) {
    result = { status: "none", symbols: [] };
  } else if (nameOnly) {
    result = { status: "ambiguous", symbols: candidates, nameOnly };
  } else if (candidates.length === 1) {
    result = { status: "unique", symbols: candidates };
  } else {
    const callerSymbol = resolveCallerSymbol(graph, record);
    const importedPaths = graph.importedPathsByFile.get(record.filePath);
    const scored = candidates.map((symbol) => {
      let score = 0;
      if (symbol.filePath === record.filePath) score += 3;
      if (importedPaths && importedPaths.has(symbol.filePath)) score += 2;
      if (record.target.includes(".") && (record.target === symbol.qualified || record.target.endsWith(`.${symbol.qualified}`))) {
        score += 4;
      }
      if (record.via && record.via === symbol.container) score += 4;
      if (callerSymbol && symbol.container) {
        if (callerSymbol.container === symbol.container) score += 2;
        if (callerSymbol.qualified.startsWith(`${symbol.container}.`)) score += 1;
      }
      return { symbol, score };
    });
    const maxScore = Math.max(...scored.map((item) => item.score));
    if (maxScore > 0) {
      const top = scored.filter((item) => item.score === maxScore).map((item) => item.symbol);
      result = { status: top.length === 1 ? "unique" : "ambiguous", symbols: top };
    } else {
      result = { status: "ambiguous", symbols: candidates };
    }
  }
  if (result.status !== "none" && record.kind === "reference" && result.symbols.length) {
    const importedPaths = graph.importedPathsByFile.get(record.filePath);
    const hasAffinity = symbol => symbol.filePath === record.filePath ||
      Boolean(importedPaths && importedPaths.has(symbol.filePath));
    if (!result.symbols.some(hasAffinity)) result = { status: "ambiguous", symbols: result.symbols };
  }
  graph.resolutionCache.set(record, result);
  return result;
}

function findDefinitionMatches(graph, query, pathFilter, targetSymbol = null) {
  if (targetSymbol) {
    return {
      matches: [targetSymbol],
      selected: [targetSymbol],
      identities: [targetSymbol],
      identitySet: new Set([symbolIdentity(targetSymbol)]),
      usedPathFilter: false,
      pathHadNoDefinition: false,
    };
  }
  const matches = graph.allSymbols.filter((symbol) => queryMatchesSymbol(symbol, query));
  let selected = matches;
  let usedPathFilter = false;
  let pathHadNoDefinition = false;
  if (pathFilter) {
    const filtered = matches.filter((symbol) => symbol.filePath === pathFilter);
    if (filtered.length) {
      selected = filtered;
      usedPathFilter = true;
    } else if (matches.length) {
      pathHadNoDefinition = true;
    }
  }
  const selectedByIdentity = new Map();
  for (const symbol of selected) {
    const identity = symbolIdentity(symbol);
    if (!selectedByIdentity.has(identity)) selectedByIdentity.set(identity, symbol);
  }
  return {
    matches,
    selected,
    identities: [...selectedByIdentity.values()],
    identitySet: new Set(selectedByIdentity.keys()),
    usedPathFilter,
    pathHadNoDefinition,
  };
}

function resolveRelationForSelection(graph, record, defs, query) {
  const resolution = callResolutionFor(graph, record);
  if (defs.identitySet.size > 0) {
    if (resolution.status === "none") {
      return { include: false };
    }
    const matching = resolution.symbols.filter((symbol) => defs.identitySet.has(symbolIdentity(symbol)));
    if (!matching.length) return { include: false };
    const ambiguous = resolution.status === "ambiguous";
    return {
      include: true,
      resolution,
      targetSymbol: matching.length === 1 ? matching[0] : null,
      ambiguous,
      candidates: resolution.symbols,
    };
  }
  if (resolution.status === "none") {
    return {
      include: relationTargetMatchesQuery(record.target, query),
      resolution,
      targetSymbol: null,
      ambiguous: false,
      candidates: [],
    };
  }
  const matching = resolution.symbols.filter((symbol) => queryMatchesSymbol(symbol, query));
  if (matching.length) {
    return {
      include: true,
      resolution,
      targetSymbol: matching.length === 1 ? matching[0] : null,
      ambiguous: matching.length > 1 || resolution.status === "ambiguous",
      candidates: resolution.symbols,
    };
  }
  return { include: false };
}

function formatLineLocation(filePath, line) {
  const pathText = cleanDisplay(filePath, GRAPH_LIMITS.MAX_PATH_LENGTH);
  const lineNumber = Number.isInteger(line) && line >= 1 ? line : 1;
  return `${pathText}:${lineNumber}`;
}

function callerDisplayFor(graph, record) {
  const callerSymbol = resolveCallerSymbol(graph, record);
  if (callerSymbol) return cleanDisplay(callerSymbol.qualified, GRAPH_LIMITS.MAX_NAME_LENGTH);
  if (record.caller) return cleanDisplay(record.caller, GRAPH_LIMITS.MAX_NAME_LENGTH);
  return "<module>";
}

function definitionLines(definitions, showQualified = false) {
  const lines = [];
  const seen = new Set();
  for (const symbol of definitions) {
    const key = `${symbolIdentity(symbol)}\u0000${symbol.line}\u0000${symbol.column ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (lines.length >= GRAPH_LIMITS.MAX_DEFINITION_LINES) {
      lines.push(`[agent-hub: more definitions not shown]`);
      break;
    }
    lines.push(`def ${formatLineLocation(symbol.filePath, symbol.line)} ${symbol.kind}` +
      (showQualified ? ` ${symbol.qualified}` : ""));
  }
  return lines;
}

function relationItem(graph, record, match, showTargetQualifier) {
  let targetSuffix = "";
  if (!match.ambiguous && showTargetQualifier && match.targetSymbol) {
    targetSuffix = `-> ${cleanDisplay(match.targetSymbol.qualified, GRAPH_LIMITS.MAX_NAME_LENGTH)}` +
      `@${cleanDisplay(match.targetSymbol.filePath, GRAPH_LIMITS.MAX_PATH_LENGTH)}`;
  }
  return {
    record,
    caller: callerDisplayFor(graph, record),
    ambiguous: Boolean(match.ambiguous),
    depth: 0,
    targetSuffix,
  };
}

function appendGroupedSites(lines, items) {
  const files = new Map();
  let hasAmbiguous = false;
  for (const item of items) {
    const record = item.record;
    const file = cleanDisplay(record.filePath, GRAPH_LIMITS.MAX_PATH_LENGTH);
    const flags = [];
    if (record.kind === "reference") flags.push("ref");
    if (item.depth > 1) flags.push(`d${item.depth}`);
    if (item.ambiguous) {
      flags.push("?");
      hasAmbiguous = true;
    }
    const suffix = item.targetSuffix ?? "";
    const key = `${item.caller}\u0000${flags.join(" ")}\u0000${suffix}`;
    let fileGroups = files.get(file);
    if (!fileGroups) files.set(file, fileGroups = new Map());
    let group = fileGroups.get(key);
    if (!group) {
      group = { caller: item.caller, flags, suffix, lines: new Set() };
      fileGroups.set(key, group);
    }
    group.lines.add(record.line);
  }
  const sortedFiles = [...files].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [file, groups] of sortedFiles) {
    lines.push(file);
    const sortedGroups = [...groups.values()].sort((a, b) =>
      Math.min(...a.lines) - Math.min(...b.lines) ||
      a.caller.localeCompare(b.caller) ||
      a.flags.join(" ").localeCompare(b.flags.join(" ")) ||
      a.suffix.localeCompare(b.suffix));
    for (const group of sortedGroups) {
      const siteText = [...group.lines].sort((a, b) => a - b).join(",");
      const flagText = group.flags.length ? " " + group.flags.join(" ") : "";
      const suffixText = group.suffix ? " " + group.suffix : "";
      lines.push(`  ${siteText}${flagText} ${group.caller}${suffixText}`);
    }
  }
  return hasAmbiguous;
}

function formatNotes(notes) {
  const clean = notes.filter(Boolean);
  return clean.length ? `[agent-hub: ${clean.join("; ")}]` : null;
}

function definitionStatusNote(defs, hasSites) {
  if (!defs) return "";
  if (defs.identities.length > 1) {
    return ` (ambiguous: ${defs.identities.length} definitions; pass path to narrow)`;
  }
  if (defs.identities.length === 0) {
    return hasSites
      ? " (not an indexed declaration: a local variable, parameter or external name)"
      : " (no definition found)";
  }
  return "";
}

function queryHeader(tool, displayName, displayPath, countText, defs, hasSites) {
  let header = `${tool} ${displayName}`;
  if (displayPath) header += ` in ${displayPath}`;
  if (countText) header += countText;
  return header + definitionStatusNote(defs, hasSites);
}

function capOutput(lines, maxChars = GRAPH_LIMITS.MAX_OUTPUT_CHARS) {
  const cleanLines = lines
    .filter((line) => typeof line === "string" && line.length > 0)
    .map((line) => line.replace(/[\r\n]+/g, " "));
  if (!cleanLines.length) return "";
  const joined = cleanLines.join("\n");
  if (joined.length <= maxChars) return joined;
  const suffix = "\n[agent-hub: output truncated]";
  let output = "";
  for (const line of cleanLines) {
    const next = output ? `${output}\n${line}` : line;
    if (next.length + suffix.length > maxChars) break;
    output = next;
  }
  if (!output) {
    return `${cleanLines[0].slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`.slice(0, maxChars);
  }
  return `${output}${suffix}`;
}

/** The records that use the name of the chosen definitions, or null when they do not share one name. */
function recordsNaming(defs, recordsByTargetKey) {
  const names = new Set(defs.identities.map(symbol => targetKeyFor(symbol.name)));
  return names.size === 1 ? recordsByTargetKey.get([...names][0]) ?? [] : null;
}

function runFindReferences(graph, symbol, pathArg, limit, { skipTests = false, targetSymbol = null } = {}) {
  const defs = findDefinitionMatches(graph, symbol, pathArg, targetSymbol);
  const displayName = targetSymbol ? targetSymbol.qualified : symbol;
  const displayPath = targetSymbol ? targetSymbol.filePath : pathArg;
  const matches = [];
  for (const record of recordsNaming(defs, graph.usagesByTargetKey) ?? graph.usageRecords) {
    if (skipTests && isTestFile(record.filePath)) continue;
    const match = resolveRelationForSelection(graph, record, defs, displayName);
    if (match.include) matches.push({ record, match });
  }
  matches.sort((a, b) =>
    a.record.filePath.localeCompare(b.record.filePath) ||
    a.record.line - b.record.line ||
    (a.record.column ?? 0) - (b.record.column ?? 0) ||
    a.record.kind.localeCompare(b.record.kind) ||
    a.record.target.localeCompare(b.record.target));
  const total = matches.length;
  const selected = matches.slice(0, limit);
  const lines = [];
  const countText = total ? `: ${total} ${total === 1 ? "reference" : "references"}` : "";
  lines.push(queryHeader("find_references", displayName, displayPath, countText, defs, total > 0));
  if (defs.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  for (const line of definitionLines(defs.selected, defs.identities.length > 1)) lines.push(line);
  const showTargetQualifier = defs.identities.length > 1 || defs.pathHadNoDefinition;
  const hasAmbiguous = appendGroupedSites(lines,
    selected.map(item => relationItem(graph, item.record, item.match, showTargetQualifier)));
  if (!total) {
    lines.push(`No references found for "${displayName}".`);
    if (defs.identities.length === 0) {
      const suggestions = suggestSymbols(graph.allSymbols, symbol, 3);
      if (suggestions.length) lines.push(`Did you mean: ${suggestions.join(", ")}`);
    }
  }
  const notes = [];
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} references (limit ${limit})`);
  if (hasAmbiguous) notes.push("? = ambiguous target");
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function findMatchingCallRecords(graph, defs, displayName, { skipTests = false, excludeTargetId = null } = {}) {
  const matches = [];
  for (const record of recordsNaming(defs, graph.callsByTargetKey) ?? graph.callRecords) {
    if (skipTests && isTestFile(record.filePath)) continue;
    const match = resolveRelationForSelection(graph, record, defs, displayName);
    if (!match.include) continue;
    const callerSym = resolveCallerSymbol(graph, record);
    if (excludeTargetId && callerSym && symbolIdentity(callerSym) === excludeTargetId) continue;
    matches.push({ record, match, callerSym });
  }
  return matches;
}

function collectGroupedCallers(graph, defs, displayName, { excludeTargetId = null } = {}) {
  const callersMap = new Map();
  const testFiles = new Set();
  let testSiteCount = 0;
  for (const { record, match, callerSym } of findMatchingCallRecords(graph, defs, displayName, { excludeTargetId })) {
    if (isTestFile(record.filePath)) {
      testSiteCount++;
      testFiles.add(record.filePath);
      continue;
    }
    const key = callerSym ? symbolIdentity(callerSym) : `${record.filePath}\u0000<module>`;
    let entry = callersMap.get(key);
    if (!entry) {
      entry = {
        callerSym,
        filePath: record.filePath,
        callerName: callerDisplayFor(graph, record),
        ambiguous: Boolean(match.ambiguous),
        lines: new Set(),
      };
      callersMap.set(key, entry);
    } else if (match.ambiguous) {
      entry.ambiguous = true;
    }
    entry.lines.add(record.line);
  }
  const callers = [...callersMap.values()]
    .map(c => ({ ...c, lines: [...c.lines].sort((a, b) => a - b) }))
    .sort((a, b) => a.filePath.localeCompare(b.filePath) || (a.lines[0] ?? 0) - (b.lines[0] ?? 0));
  return { callers, testFileCount: testFiles.size, testSiteCount };
}

/** Calls to a name that no longer resolve to anything but, at best, an unrelated declaration of the same name. */
export function unresolvedCallsTo(graph, name) {
  return (graph.callsByTargetKey.get(targetKeyFor(name)) ?? []).filter(record => {
    const resolution = callResolutionFor(graph, record);
    return resolution.status === "none" || resolution.nameOnly;
  });
}

/** Collect callers and test call counts for a resolved target symbol, using the same resolution as find_callers and symbol_context. */
export function collectCallersForTarget(graph, targetSymbol) {
  const targetId = symbolIdentity(targetSymbol);
  const defs = findDefinitionMatches(graph, targetSymbol.qualified, targetSymbol.filePath, targetSymbol);
  return collectGroupedCallers(graph, defs, targetSymbol.qualified, { excludeTargetId: targetId });
}

function runFindCallers(graph, symbol, pathArg, limit, { skipTests = false, targetSymbol = null } = {}) {
  const defs = findDefinitionMatches(graph, symbol, pathArg, targetSymbol);
  const displayName = targetSymbol ? targetSymbol.qualified : symbol;
  const displayPath = targetSymbol ? targetSymbol.filePath : pathArg;
  const matches = findMatchingCallRecords(graph, defs, displayName, { skipTests });
  matches.sort((a, b) =>
    a.record.filePath.localeCompare(b.record.filePath) ||
    a.record.line - b.record.line ||
    (a.record.column ?? 0) - (b.record.column ?? 0) ||
    a.record.target.localeCompare(b.record.target));
  const total = matches.length;
  const selected = matches.slice(0, limit);
  const lines = [];
  const countText = total ? `: ${total} ${total === 1 ? "call" : "calls"}` : "";
  lines.push(queryHeader("find_callers", displayName, displayPath, countText, defs, total > 0));
  if (defs.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  for (const line of definitionLines(defs.selected, defs.identities.length > 1)) lines.push(line);
  const showTargetQualifier = defs.identities.length > 1 || defs.pathHadNoDefinition;
  const hasAmbiguous = appendGroupedSites(lines,
    selected.map(item => relationItem(graph, item.record, item.match, showTargetQualifier)));
  if (!total) {
    lines.push(`No callers found for "${displayName}".`);
    if (defs.identities.length === 0) {
      const suggestions = suggestSymbols(graph.allSymbols, symbol, 3);
      if (suggestions.length) lines.push(`Did you mean: ${suggestions.join(", ")}`);
    }
  }
  const notes = [];
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} callers (limit ${limit})`);
  if (hasAmbiguous) notes.push("? = ambiguous target");
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function collectDependencyEntries(graph, targetFiles, depth) {
  const entries = [];
  let depthLimited = false;
  let searchTruncated = false;
  const visitedFiles = new Set(targetFiles);
  const queue = targetFiles.map((filePath) => ({ filePath, depth: 0 }));
  while (queue.length) {
    const current = queue.shift();
    if (current.depth >= depth) {
      if ((graph.importsByFile.get(current.filePath)?.length ?? 0) > 0) depthLimited = true;
      continue;
    }
    const nextDepth = current.depth + 1;
    const imports = graph.importsByFile.get(current.filePath) ?? [];
    for (const entry of imports) {
      if (entries.length >= GRAPH_LIMITS.MAX_IMPACT_ENTRIES) {
        searchTruncated = true;
        break;
      }
      entries.push({ ...entry, depth: nextDepth });
      if (entry.resolved && !visitedFiles.has(entry.resolved)) {
        visitedFiles.add(entry.resolved);
        if (nextDepth < depth) {
          queue.push({ filePath: entry.resolved, depth: nextDepth });
        } else if ((graph.importsByFile.get(entry.resolved)?.length ?? 0) > 0) {
          depthLimited = true;
        }
      }
    }
    if (searchTruncated) break;
  }
  entries.sort((a, b) =>
    a.depth - b.depth ||
    a.importerPath.localeCompare(b.importerPath) ||
    a.relation.line - b.relation.line ||
    (a.relation.column ?? 0) - (b.relation.column ?? 0) ||
    a.target.localeCompare(b.target));
  return { entries, depthLimited, searchTruncated };
}

function runFindDependencies(graph, symbol, pathArg, depth, limit, symbolFile = null) {
  const lines = [];
  let targetFiles = [];
  let headerLabel = "";
  let defs = null;
  if (pathArg && graph.fileMap.has(pathArg)) {
    targetFiles = [pathArg];
    headerLabel = symbol ? `${symbol} (${pathArg})` : pathArg;
  } else if (symbolFile && graph.fileMap.has(symbolFile)) {
    targetFiles = [symbolFile];
    headerLabel = symbolFile;
  } else if (symbol) {
    defs = findDefinitionMatches(graph, symbol, pathArg);
    targetFiles = [...new Set(defs.identities.map((entry) => entry.filePath))].sort();
    headerLabel = symbol;
  } else if (pathArg) {
    return `File not found in graph: ${pathArg}.`;
  } else if (symbolFile) {
    return `File not found in graph: ${symbolFile}.`;
  } else {
    return "find_dependencies requires args.path or args.symbol.";
  }

  let header = `find_dependencies ${headerLabel}`;
  if (defs) {
    header += definitionStatusNote(defs, false);
  }
  lines.push(header);
  if (symbol && pathArg && !graph.fileMap.has(pathArg)) {
    lines.push(`File not found in graph: ${pathArg}; using symbol definitions instead.`);
  }
  if (defs?.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  if (defs) {
    for (const line of definitionLines(defs.selected, defs.identities.length > 1)) lines.push(line);
  }
  if (!targetFiles.length) {
    lines.push(`No dependencies found for ${headerLabel}.`);
    return capOutput(lines);
  }
  if (depth === 0) {
    lines.push(`No dependencies found for ${headerLabel} (depth 0).`);
    return capOutput(lines);
  }

  const { entries, depthLimited, searchTruncated } = collectDependencyEntries(graph, targetFiles, depth);
  const total = entries.length;
  const selected = entries.slice(0, limit);
  const groups = new Map();
  for (const entry of selected) {
    const importer = cleanDisplay(entry.importerPath, GRAPH_LIMITS.MAX_PATH_LENGTH);
    const key = `${importer}\u0000${entry.depth}`;
    let group = groups.get(key);
    if (!group) {
      group = { importer, depth: entry.depth, local: [], external: [], unresolved: [] };
      groups.set(key, group);
    }
    const line = String(entry.relation.line);
    if (entry.resolved) {
      group.local.push(`${line} ${entry.resolved}`);
    } else if (entry.localSpecifier) {
      group.unresolved.push(`${line} ${entry.target}`);
    } else {
      group.external.push(`${line} ${entry.target}`);
    }
  }
  for (const group of [...groups.values()].sort((a, b) =>
    a.depth - b.depth || a.importer.localeCompare(b.importer))) {
    const parts = [];
    if (group.local.length) parts.push(group.local.join(", "));
    if (group.external.length) parts.push(`external: ${group.external.join(", ")}`);
    if (group.unresolved.length) parts.push(`unresolved: ${group.unresolved.join(", ")}`);
    const depthMark = group.depth > 1 ? ` d${group.depth}` : "";
    lines.push(`${group.importer}${depthMark}: ${parts.join("; ")}`);
  }
  if (!total) lines.push(`No dependencies found for ${headerLabel}.`);
  const notes = [];
  if (searchTruncated) notes.push("dependency search truncated");
  if (depthLimited && depth !== 1) notes.push(`depth limit ${depth} reached`);
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} dependencies (limit ${limit})`);
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function callerNodeForRecord(record, callerSymbol) {
  if (callerSymbol) {
    return {
      type: "symbol",
      key: symbolIdentity(callerSymbol),
      name: callerSymbol.name,
      qualified: callerSymbol.qualified,
      filePath: callerSymbol.filePath,
      symbol: callerSymbol,
    };
  }
  if (!record.caller) {
    return {
      type: "module",
      key: `module:${record.filePath}`,
      name: "<module>",
      qualified: "<module>",
      filePath: record.filePath,
      symbol: null,
    };
  }
  return {
    type: "pseudo",
    key: `pseudo:${record.filePath}\u0000${record.caller}`,
    name: targetKeyFor(record.caller),
    qualified: record.caller,
    filePath: record.filePath,
    symbol: null,
  };
}

function relationMatchForNode(graph, record, node) {
  const resolution = callResolutionFor(graph, record);
  if (node.type === "symbol") {
    if (!resolution.symbols.some((symbol) => symbolIdentity(symbol) === node.key)) {
      return { include: false };
    }
    return {
      include: true,
      ambiguous: resolution.status === "ambiguous",
    };
  }
  if (node.type === "query") {
    const include = relationTargetMatchesQuery(record.target, node.qualified) ||
      resolution.symbols.some((symbol) => queryMatchesSymbol(symbol, node.qualified));
    return {
      include,
      ambiguous: include && resolution.status === "ambiguous",
    };
  }
  const matchesPseudo = record.filePath === node.filePath &&
    targetKeyFor(record.target) === node.name;
  return {
    include: matchesPseudo,
    ambiguous: matchesPseudo && resolution.status === "ambiguous",
  };
}

function collectSymbolImpactEntries(graph, rootNodes, depth, skipTests = false) {
  const entries = [];
  const entriesByKey = new Map();
  let searchTruncated = false;
  let depthLimited = false;
  let ambiguousOmitted = 0;
  const discoveredDepth = new Map(rootNodes.map((node) => [node.key, 0]));
  const queue = rootNodes.map((node) => ({ ...node, depth: 0 }));
  const addEntry = (entry, site) => {
    const key = `${entry.callerNode.key}\u0000${entry.depth}`;
    let existing = entriesByKey.get(key);
    if (!existing) {
      existing = { ...entry, sites: [] };
      entriesByKey.set(key, existing);
      entries.push(existing);
    }
    existing.sites.push(site);
    return existing;
  };
  while (queue.length) {
    const node = queue.shift();
    if (node.depth >= depth) {
      if ((graph.usagesByTargetKey.get(node.name)?.length ?? 0) > 0) depthLimited = true;
      continue;
    }
    const records = graph.usagesByTargetKey.get(node.name) ?? [];
    for (const record of records) {
      if (skipTests && isTestFile(record.filePath)) continue;
      const match = relationMatchForNode(graph, record, node);
      if (!match.include) continue;
      const callerSymbol = resolveCallerSymbol(graph, record);
      const callerNode = callerNodeForRecord(record, callerSymbol);
      if (callerNode.key === node.key) continue;
      const nextDepth = node.depth + 1;
      if (match.ambiguous) {
        if (nextDepth > 1) {
          ambiguousOmitted += 1;
          continue;
        }
        const key = `${callerNode.key}\u0000${nextDepth}`;
        if (!entriesByKey.has(key) && entries.length >= GRAPH_LIMITS.MAX_IMPACT_ENTRIES) {
          searchTruncated = true;
          break;
        }
        addEntry({
          depth: nextDepth,
          record,
          callerNode,
          callerSymbol,
          targetNode: node,
        }, { record, ambiguous: true });
        continue;
      }
      const seenDepth = discoveredDepth.get(callerNode.key);
      if (seenDepth !== undefined && seenDepth !== nextDepth) continue;
      const entryKey = `${callerNode.key}\u0000${nextDepth}`;
      if (!entriesByKey.has(entryKey) && entries.length >= GRAPH_LIMITS.MAX_IMPACT_ENTRIES) {
        searchTruncated = true;
        break;
      }
      if (seenDepth === undefined) {
        discoveredDepth.set(callerNode.key, nextDepth);
        if (callerNode.type !== "module") {
          if (nextDepth < depth) {
            queue.push({ ...callerNode, depth: nextDepth });
          } else if ((graph.usagesByTargetKey.get(callerNode.name)?.length ?? 0) > 0) {
            depthLimited = true;
          }
        }
      }
      addEntry({
        depth: nextDepth,
        record,
        callerNode,
        callerSymbol,
        targetNode: node,
      }, { record, ambiguous: match.ambiguous });
    }
    if (searchTruncated) break;
  }
  entries.sort((a, b) =>
    a.depth - b.depth ||
    a.record.filePath.localeCompare(b.record.filePath) ||
    a.record.line - b.record.line ||
    (a.record.column ?? 0) - (b.record.column ?? 0) ||
    a.record.kind.localeCompare(b.record.kind) ||
    a.record.target.localeCompare(b.record.target));
  return { entries, searchTruncated, depthLimited, ambiguousOmitted };
}

function runSymbolImpact(graph, symbol, pathArg, depth, limit, { skipTests = false, targetSymbol = null } = {}) {
  const defs = findDefinitionMatches(graph, symbol, pathArg, targetSymbol);
  const displayName = targetSymbol ? targetSymbol.qualified : symbol;
  const displayPath = targetSymbol ? targetSymbol.filePath : pathArg;
  const lines = [];
  const pathNote = defs.pathHadNoDefinition
    ? `No definition found in ${pathArg}; searching definitions elsewhere.`
    : null;
  const definitionListing = defs.identities.length > 1 ? definitionLines(defs.selected, true) : [];

  let rootNodes;
  if (defs.identities.length) {
    rootNodes = defs.identities.map((entry) => ({
      type: "symbol",
      key: symbolIdentity(entry),
      name: entry.name,
      qualified: entry.qualified,
      filePath: entry.filePath,
      symbol: entry,
    }));
  } else {
    rootNodes = [{
      type: "query",
      key: `query:${symbol}`,
      name: targetKeyFor(symbol),
      qualified: symbol,
      filePath: pathArg ?? null,
      symbol: null,
    }];
  }

  if (depth === 0) {
    lines.push(queryHeader("impact_analysis", displayName, displayPath, "", defs, false));
    if (pathNote) lines.push(pathNote);
    for (const line of definitionListing) lines.push(line);
    lines.push(`No impacted dependents found for "${displayName}" (depth 0).`);
    return capOutput(lines);
  }

  const { entries, searchTruncated, depthLimited, ambiguousOmitted } =
    collectSymbolImpactEntries(graph, rootNodes, depth, skipTests);
  const total = entries.length;
  lines.push(queryHeader("impact_analysis", displayName, displayPath, "", defs, total > 0));
  if (pathNote) lines.push(pathNote);
  for (const line of definitionListing) lines.push(line);
  const selected = entries.slice(0, limit);
  const items = [];
  for (const entry of selected) {
    const caller = entry.callerSymbol
      ? cleanDisplay(entry.callerSymbol.qualified, GRAPH_LIMITS.MAX_NAME_LENGTH)
      : (entry.sites[0].record.caller
        ? cleanDisplay(entry.sites[0].record.caller, GRAPH_LIMITS.MAX_NAME_LENGTH) : "<module>");
    for (const site of entry.sites) {
      items.push({
        record: site.record,
        caller,
        ambiguous: site.ambiguous,
        depth: entry.depth,
      });
    }
  }
  const hasAmbiguous = appendGroupedSites(lines, items);
  if (!total) {
    lines.push(`No impacted dependents found for "${displayName}".`);
    if (defs.identities.length === 0) {
      const suggestions = suggestSymbols(graph.allSymbols, symbol, 3);
      if (suggestions.length) lines.push(`Did you mean: ${suggestions.join(", ")}`);
    }
  }
  const notes = [];
  if (searchTruncated) notes.push("impact search truncated");
  if (depthLimited) notes.push(`depth limit ${depth} reached`);
  if (ambiguousOmitted) notes.push(`${ambiguousOmitted} ambiguous ${ambiguousOmitted === 1 ? "match" : "matches"} left out`);
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} impacts (limit ${limit})`);
  if (hasAmbiguous) notes.push("? = ambiguous target");
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function runFileImpact(graph, pathArg, depth, limit, skipTests = false) {
  if (!graph.fileMap.has(pathArg)) return `File not found in graph: ${pathArg}.`;
  const lines = [`impact_analysis ${pathArg}`];
  if (depth === 0) {
    lines.push(`No impacted dependents found for ${pathArg} (depth 0).`);
    return capOutput(lines);
  }
  const entries = [];
  let depthLimited = false;
  let searchTruncated = false;
  const visitedFiles = new Set([pathArg]);
  const queue = [{ filePath: pathArg, depth: 0 }];
  while (queue.length) {
    const current = queue.shift();
    if (current.depth >= depth) {
      if ((graph.reverseImports.get(current.filePath)?.length ?? 0) > 0) depthLimited = true;
      continue;
    }
    const nextDepth = current.depth + 1;
    const edges = graph.reverseImports.get(current.filePath) ?? [];
    for (const edge of edges) {
      if (skipTests && isTestFile(edge.importerPath)) continue;
      if (entries.length >= GRAPH_LIMITS.MAX_IMPACT_ENTRIES) {
        searchTruncated = true;
        break;
      }
      const importerPath = edge.importerPath;
      if (visitedFiles.has(importerPath)) continue;
      visitedFiles.add(importerPath);
      entries.push({ depth: nextDepth, edge, importerPath, targetFile: current.filePath });
      if (nextDepth < depth) {
        queue.push({ filePath: importerPath, depth: nextDepth });
      } else if ((graph.reverseImports.get(importerPath)?.length ?? 0) > 0) {
        depthLimited = true;
      }
    }
    if (searchTruncated) break;
  }
  entries.sort((a, b) =>
    a.depth - b.depth ||
    a.importerPath.localeCompare(b.importerPath) ||
    a.edge.relation.line - b.edge.relation.line ||
    (a.edge.relation.column ?? 0) - (b.edge.relation.column ?? 0));
  const total = entries.length;
  const selected = entries.slice(0, limit);
  const groups = new Map();
  for (const entry of selected) {
    const importer = cleanDisplay(entry.importerPath, GRAPH_LIMITS.MAX_PATH_LENGTH);
    const key = `${importer}\u0000${entry.depth}`;
    let group = groups.get(key);
    if (!group) {
      group = { importer, depth: entry.depth, sites: [] };
      groups.set(key, group);
    }
    group.sites.push(`${entry.edge.relation.line} ${entry.edge.resolved}`);
  }
  for (const group of [...groups.values()].sort((a, b) =>
    a.depth - b.depth || a.importer.localeCompare(b.importer))) {
    const depthMark = group.depth > 1 ? ` d${group.depth}` : "";
    lines.push(`${group.importer}${depthMark}: ${group.sites.join(", ")}`);
  }
  if (!total) lines.push(`No impacted dependents found for ${pathArg}.`);
  const notes = [];
  if (searchTruncated) notes.push("impact search truncated");
  if (depthLimited) notes.push(`depth limit ${depth} reached`);
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} impacts (limit ${limit})`);
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function readFileLines(readLines, relPath) {
  if (typeof readLines !== "function") return null;
  try {
    const lines = readLines(relPath);
    return Array.isArray(lines) ? lines : null;
  } catch {
    return null;
  }
}

function resolveGraphSymbolArg(graph, rawSymbol, rawPath, readLines = null) {
  if (rawSymbol === undefined || rawSymbol === null) return { symbol: null, targetSymbol: null };
  if (typeof rawSymbol !== "string") return { error: "symbol must be a string." };
  const symbol = cleanGraphString(rawSymbol, MAX_ADDRESS_LENGTH);
  const addr = parseAddress(symbol, p => graph.fileMap.has(p));
  if (!symbol) return { error: "symbol must be a non-empty string." };
  if (!addr && symbol.length > GRAPH_LIMITS.MAX_NAME_LENGTH) {
    return { error: `a symbol name has at most ${GRAPH_LIMITS.MAX_NAME_LENGTH} characters.` };
  }
  let targetSymbol = null;
  if (addr) {
    checkAddressPathAgreement(addr, rawPath);
    const file = graph.fileMap.get(addr.path);
    targetSymbol = resolveAddressDeclaration(
      file?.symbols, addr.start, addr.end, readFileLines(readLines, addr.path), addr.path);
    if (!targetSymbol) {
      const range = addr.end > addr.start ? `${addr.start}-${addr.end}` : String(addr.start);
      return {
        message: `No declaration found at ${addr.path}:${range}. Try file_outline {"path":"${addr.path}"} to see declarations in this file.`,
      };
    }
  }
  return { symbol, targetSymbol };
}

function runQuery(graph, tool, args, readLines = null) {
  if (typeof tool !== "string" || !QUERY_TOOLS.has(tool)) {
    return `queryGraph failed: unsupported tool "${cleanDisplay(tool, 80)}". Expected find_references, find_callers, find_dependencies or impact_analysis.`;
  }
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
    return "queryGraph failed: args must be an object.";
  }
  const rawArgs = args && typeof args === "object" ? args : {};

  let limit = GRAPH_LIMITS.DEFAULT_LIMIT;
  if (rawArgs.limit !== undefined && rawArgs.limit !== null) {
    if (!Number.isInteger(rawArgs.limit) || rawArgs.limit < 1) {
      return "queryGraph failed: limit must be a positive integer.";
    }
    limit = Math.min(rawArgs.limit, GRAPH_LIMITS.MAX_LIMIT);
  }
  let depthDefault = GRAPH_LIMITS.DEFAULT_DEPTH;
  if (tool === "find_dependencies") depthDefault = 1;
  let depth = depthDefault;
  if (rawArgs.depth !== undefined && rawArgs.depth !== null) {
    if (!Number.isInteger(rawArgs.depth) || rawArgs.depth < 0) {
      return "queryGraph failed: depth must be a non-negative integer.";
    }
    depth = Math.min(rawArgs.depth, GRAPH_LIMITS.MAX_DEPTH);
  }

  let pathArg = null;
  if (rawArgs.path !== undefined && rawArgs.path !== null) {
    if (typeof rawArgs.path !== "string") return "queryGraph failed: path must be a string.";
    const pathAddress = tool === "find_dependencies" ? parseAddressShape(rawArgs.path) : null;
    pathArg = pathAddress ? pathAddress.path : normalizeGraphPath(rawArgs.path);
    if (!pathArg) return "queryGraph failed: path must be a non-empty relative path.";
  }

  let symbol = null;
  let targetSymbol = null;
  let dependencyFile = null;
  if (rawArgs.symbol !== undefined && rawArgs.symbol !== null) {
    if (typeof rawArgs.symbol !== "string") return "queryGraph failed: symbol must be a string.";
    if (tool === "find_dependencies") {
      const address = parseAddressShape(rawArgs.symbol);
      if (address) {
        checkAddressPathAgreement(address, pathArg);
        if (!graph.fileMap.has(address.path)) return `File not found in graph: ${address.path}.`;
        dependencyFile = address.path;
      } else {
        const cleaned = cleanGraphString(rawArgs.symbol, GRAPH_LIMITS.MAX_NAME_LENGTH);
        if (!cleaned) {
          return rawArgs.symbol.trim().length > GRAPH_LIMITS.MAX_NAME_LENGTH
            ? `queryGraph failed: a symbol name has at most ${GRAPH_LIMITS.MAX_NAME_LENGTH} characters.`
            : "queryGraph failed: symbol must be a non-empty string.";
        }
        symbol = cleaned;
      }
    } else {
      const resolved = resolveGraphSymbolArg(graph, rawArgs.symbol, pathArg, readLines);
      if (resolved.error) return `queryGraph failed: ${resolved.error}`;
      if (resolved.message) return resolved.message;
      symbol = resolved.symbol;
      targetSymbol = resolved.targetSymbol;
      if (!symbol) return "queryGraph failed: symbol must be a non-empty string.";
    }
  }

  if ((tool === "find_references" || tool === "find_callers") && !symbol) {
    return `queryGraph failed: ${tool} requires args.symbol.`;
  }
  if ((tool === "find_dependencies" || tool === "impact_analysis") && !symbol && !pathArg && !dependencyFile) {
    return `queryGraph failed: ${tool} requires args.path or args.symbol.`;
  }
  if (rawArgs.skip_tests !== undefined && rawArgs.skip_tests !== null && typeof rawArgs.skip_tests !== "boolean") {
    return "queryGraph failed: skip_tests must be a boolean.";
  }
  const skipTests = rawArgs.skip_tests === true;

  if (tool === "find_references") return runFindReferences(graph, symbol, pathArg, limit, { skipTests, targetSymbol });
  if (tool === "find_callers") return runFindCallers(graph, symbol, pathArg, limit, { skipTests, targetSymbol });
  if (tool === "find_dependencies") {
    return runFindDependencies(graph, symbol, pathArg, depth, limit, dependencyFile);
  }
  if (symbol) return runSymbolImpact(graph, symbol, pathArg, depth, limit, { skipTests, targetSymbol });
  return runFileImpact(graph, pathArg, depth, limit, skipTests);
}

/** Structured neighbour data for symbol_context, reusing the same resolution as find_callers. */
export function getSymbolContextData(graph, rawSymbol, rawPath = null, readLines = null) {
  const pathArg = rawPath !== undefined && rawPath !== null ? normalizeGraphPath(rawPath) : null;
  if (rawPath !== undefined && rawPath !== null && !pathArg) {
    return { error: "path must be a non-empty relative path." };
  }
  let resolved;
  try {
    resolved = resolveGraphSymbolArg(graph, rawSymbol, pathArg, readLines);
  } catch (err) {
    return { error: err?.message || "Address disagrees with path." };
  }
  if (resolved.message) return { error: resolved.message };
  if (resolved.error || !resolved.symbol) return { error: resolved.error || "symbol must be a non-empty string." };

  const defs = findDefinitionMatches(graph, resolved.symbol, pathArg, resolved.targetSymbol);
  if (defs.identities.length === 0) {
    return { notFound: true, suggestions: suggestSymbols(graph.allSymbols, resolved.symbol, 3) };
  }
  if (defs.identities.length > 1) {
    return { ambiguous: defs.identities };
  }

  const target = defs.identities[0];
  const targetId = symbolIdentity(target);

  // Outgoing calls from target
  const callsMap = new Map();
  const unclearTargets = new Set();
  const fileEntry = graph.fileMap.get(target.filePath);
  for (const record of fileEntry?.relations ?? []) {
    if (record.kind !== "call") continue;
    const callerSym = resolveCallerSymbol(graph, record);
    if (!callerSym || symbolIdentity(callerSym) !== targetId) continue;
    const resolution = callResolutionFor(graph, record);
    if (resolution.status === "none" || resolution.nameOnly) continue;
    if (resolution.status === "unique") {
      const callee = resolution.symbols[0];
      const calleeId = symbolIdentity(callee);
      if (calleeId === targetId) continue;
      if (!callsMap.has(calleeId)) {
        callsMap.set(calleeId, { symbol: callee });
      }
    } else {
      const nonSelf = resolution.symbols.filter(s => symbolIdentity(s) !== targetId);
      if (nonSelf.length) unclearTargets.add(record.target);
    }
  }

  // Incoming callers of target
  const { callers, testFileCount, testSiteCount } = collectGroupedCallers(graph, defs, target.qualified, { excludeTargetId: targetId });

  const calls = [...callsMap.values()].sort((a, b) =>
    a.symbol.filePath.localeCompare(b.symbol.filePath) || a.symbol.line - b.symbol.line);

  return {
    target,
    calls,
    unclearTargets: [...unclearTargets].sort(),
    callers,
    testFileCount,
    testSiteCount,
  };
}

/** Query an already built graph from buildGraph(). */
export function queryGraphOnGraph(graph, tool, args, readLines = null) {
  try {
    return runQuery(graph, tool, args, readLines);
  } catch (error) {
    const message = cleanDisplay(error?.message ?? error, GRAPH_LIMITS.MAX_NAME_LENGTH);
    return `queryGraph failed: ${message || "unknown error"}`;
  }
}

/** Answer a code-graph query synchronously and return a compact human-readable string. */
export function queryGraph(files, tool, args, readLines = null) {
  try {
    if (!Array.isArray(files)) return "queryGraph failed: files must be an array.";
    return runQuery(buildGraph(files), tool, args, readLines);
  } catch (error) {
    const message = cleanDisplay(error?.message ?? error, GRAPH_LIMITS.MAX_NAME_LENGTH);
    return `queryGraph failed: ${message || "unknown error"}`;
  }
}
