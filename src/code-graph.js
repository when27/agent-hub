// Pure synchronous code-graph queries over pre-indexed files ({path, symbols, relations}).
// No filesystem, network or process access: import resolution is done against the supplied file set.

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

function resolveLocalImport(importerPath, specifier, fileSet) {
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
  const qualified = container ? `${container}.${name}` : name;
  return { filePath, name, kind, line, column, container: container || null, qualified };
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
  return { filePath, kind: raw.kind, target, caller: caller || undefined, line, column };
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
  return `${symbol.filePath}\u0000${symbol.qualified}`;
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

function buildGraph(files) {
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
    if (Array.isArray(rawFile.relations)) {
      for (const rawRelation of rawFile.relations) {
        const relation = cleanRelation(rawRelation, filePath);
        if (relation) file.relations.push(relation);
      }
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
    resolutionCache: new Map(),
    callerCache: new Map(),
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
      const localSpecifier = relation.target.startsWith(".") || relation.target.startsWith("/");
      const entry = { importerPath: filePath, relation, target: relation.target, resolved, localSpecifier };
      imports.push(entry);
      if (resolved) {
        importedPaths.add(resolved);
        pushMapValue(graph.reverseImports, resolved, entry);
      }
    }
    graph.importsByFile.set(filePath, imports);
    graph.importedPathsByFile.set(filePath, importedPaths);

    for (const relation of file.relations) {
      if (relation.kind === "import") continue;
      const record = {
        filePath,
        kind: relation.kind,
        target: relation.target,
        caller: relation.caller,
        line: relation.line,
        column: relation.column,
      };
      if (relation.kind === "call") {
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

function dedupeSymbols(symbols) {
  const byIdentity = new Map();
  for (const symbol of symbols) {
    const identity = symbolIdentity(symbol);
    if (!byIdentity.has(identity)) byIdentity.set(identity, symbol);
  }
  return [...byIdentity.values()];
}

function getCalleeCandidates(graph, target) {
  const last = targetKeyFor(target);
  if (target.includes(".")) {
    const qualified = graph.allSymbols.filter((symbol) =>
      target === symbol.qualified || target.endsWith(`.${symbol.qualified}`));
    if (qualified.length) return qualified;
    return graph.symbolsByName.get(last) ?? [];
  }
  return graph.symbolsByName.get(target) ?? [];
}

function callResolutionFor(graph, record) {
  if (graph.resolutionCache.has(record)) return graph.resolutionCache.get(record);
  const candidates = dedupeSymbols(getCalleeCandidates(graph, record.target));
  let result;
  if (!candidates.length) {
    result = { status: "none", symbols: [] };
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
      if (callerSymbol && symbol.container) {
        if (callerSymbol.container === symbol.container) score += 2;
        if (callerSymbol.qualified.startsWith(`${symbol.container}.`)) score += 1;
      }
      return { symbol, score };
    });
    const maxScore = Math.max(...scored.map((item) => item.score));
    if (maxScore > 0) {
      const top = scored.filter((item) => item.score === maxScore).map((item) => item.symbol);
      result = top.length === 1
        ? { status: "unique", symbols: top }
        : { status: "ambiguous", symbols: top };
    } else {
      result = { status: "ambiguous", symbols: candidates };
    }
  }
  graph.resolutionCache.set(record, result);
  return result;
}

function findDefinitionMatches(graph, query, pathFilter) {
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
    const ambiguous = resolution.status === "ambiguous" && resolution.symbols.length > 1;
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

function formatLocation(filePath, line, column) {
  const pathText = cleanDisplay(filePath, GRAPH_LIMITS.MAX_PATH_LENGTH);
  const lineNumber = Number.isInteger(line) && line >= 1 ? line : 1;
  if (Number.isInteger(column) && column >= 1) return `${pathText}:${lineNumber}:${column}`;
  return `${pathText}:${lineNumber}`;
}

function formatLocationPathless(symbol) {
  return formatLocation(symbol.filePath, symbol.line, symbol.column);
}

function callerLabelFor(graph, record) {
  const callerSymbol = resolveCallerSymbol(graph, record);
  if (callerSymbol) {
    return `caller ${callerSymbol.qualified} (${formatLocationPathless(callerSymbol)})`;
  }
  if (record.caller) return `caller ${record.caller}`;
  return "caller <module>";
}

function relationMatchSuffix(match, showTargetQualifier) {
  if (match.ambiguous) {
    const candidates = (match.candidates?.length ? match.candidates : [match.targetSymbol].filter(Boolean))
      .slice(0, 3)
      .map((symbol) => `${symbol.qualified}@${symbol.filePath}`);
    return candidates.length ? ` [ambiguous: ${candidates.join(", ")}]` : " [ambiguous]";
  }
  if (showTargetQualifier && match.targetSymbol) {
    return ` [target ${match.targetSymbol.qualified}@${match.targetSymbol.filePath}]`;
  }
  return "";
}

function definitionLines(definitions) {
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
    lines.push(`${formatLocationPathless(symbol)} definition ${symbol.kind} ${symbol.qualified}`);
  }
  return lines;
}

function formatRelationSite(graph, record, match, showTargetQualifier) {
  return `${formatLocation(record.filePath, record.line, record.column)} ${record.kind} ${record.target} ` +
    `${callerLabelFor(graph, record)}${relationMatchSuffix(match, showTargetQualifier)}`;
}

function formatNotes(notes) {
  const clean = notes.filter(Boolean);
  return clean.length ? `[agent-hub: ${clean.join("; ")}]` : null;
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

function runFindReferences(graph, symbol, pathArg, limit) {
  const defs = findDefinitionMatches(graph, symbol, pathArg);
  const lines = [];
  let header = `find_references ${symbol}`;
  if (pathArg) header += ` in ${pathArg}`;
  if (defs.identities.length === 0) header += " (no definition found)";
  else if (defs.identities.length > 1) header += ` (ambiguous: ${defs.identities.length} definitions; pass path to narrow)`;
  lines.push(header);
  if (defs.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  for (const line of definitionLines(defs.selected)) lines.push(line);

  const matches = [];
  for (const record of graph.usageRecords) {
    const match = resolveRelationForSelection(graph, record, defs, symbol);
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
  const showTargetQualifier = defs.identities.length > 1 || defs.pathHadNoDefinition;
  for (const item of selected) {
    lines.push(formatRelationSite(graph, item.record, item.match, showTargetQualifier));
  }
  if (!total) lines.push(`No references found for "${symbol}".`);
  const notes = [];
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} references (limit ${limit})`);
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function runFindCallers(graph, symbol, pathArg, limit) {
  const defs = findDefinitionMatches(graph, symbol, pathArg);
  const lines = [];
  let header = `find_callers ${symbol}`;
  if (pathArg) header += ` in ${pathArg}`;
  if (defs.identities.length === 0) header += " (no definition found)";
  else if (defs.identities.length > 1) header += ` (ambiguous: ${defs.identities.length} definitions; pass path to narrow)`;
  lines.push(header);
  if (defs.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  for (const line of definitionLines(defs.selected)) lines.push(line);

  const matches = [];
  for (const record of graph.callRecords) {
    const match = resolveRelationForSelection(graph, record, defs, symbol);
    if (match.include) matches.push({ record, match });
  }
  matches.sort((a, b) =>
    a.record.filePath.localeCompare(b.record.filePath) ||
    a.record.line - b.record.line ||
    (a.record.column ?? 0) - (b.record.column ?? 0) ||
    a.record.target.localeCompare(b.record.target));
  const total = matches.length;
  const selected = matches.slice(0, limit);
  const showTargetQualifier = defs.identities.length > 1 || defs.pathHadNoDefinition;
  for (const item of selected) {
    lines.push(formatRelationSite(graph, item.record, item.match, showTargetQualifier));
  }
  if (!total) lines.push(`No callers found for "${symbol}".`);
  const notes = [];
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} callers (limit ${limit})`);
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

function runFindDependencies(graph, symbol, pathArg, depth, limit) {
  const lines = [];
  let targetFiles = [];
  let headerLabel = "";
  let defs = null;
  if (pathArg && graph.fileMap.has(pathArg)) {
    targetFiles = [pathArg];
    headerLabel = symbol ? `${symbol} (${pathArg})` : pathArg;
  } else if (symbol) {
    defs = findDefinitionMatches(graph, symbol, pathArg);
    targetFiles = [...new Set(defs.identities.map((entry) => entry.filePath))].sort();
    headerLabel = symbol;
  } else if (pathArg) {
    return `File not found in graph: ${pathArg}.`;
  } else {
    return "find_dependencies requires args.path or args.symbol.";
  }

  let header = `find_dependencies ${headerLabel}`;
  if (defs) {
    if (defs.identities.length === 0) header += " (no definition found)";
    else if (defs.identities.length > 1) header += ` (ambiguous: ${defs.identities.length} definitions; pass path to narrow)`;
  }
  lines.push(header);
  if (symbol && pathArg && !graph.fileMap.has(pathArg)) {
    lines.push(`File not found in graph: ${pathArg}; using symbol definitions instead.`);
  }
  if (defs?.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  if (defs) {
    for (const line of definitionLines(defs.selected)) lines.push(line);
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
  for (const entry of selected) {
    const location = formatLocation(entry.importerPath, entry.relation.line, entry.relation.column);
    if (entry.resolved) {
      lines.push(`${location} import ${entry.target} -> ${entry.resolved} (depth ${entry.depth})`);
    } else if (entry.localSpecifier) {
      lines.push(`${location} import ${entry.target} (unresolved local, depth ${entry.depth})`);
    } else {
      lines.push(`${location} import ${entry.target} (external, depth ${entry.depth})`);
    }
  }
  if (!total) lines.push(`No dependencies found for ${headerLabel}.`);
  const notes = [];
  if (searchTruncated) notes.push("dependency search truncated");
  if (depthLimited) notes.push(`depth limit ${depth} reached`);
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
      ambiguous: resolution.status === "ambiguous" && resolution.symbols.length > 1,
    };
  }
  if (node.type === "query") {
    const include = relationTargetMatchesQuery(record.target, node.qualified) ||
      resolution.symbols.some((symbol) => queryMatchesSymbol(symbol, node.qualified));
    return {
      include,
      ambiguous: include && resolution.status === "ambiguous" && resolution.symbols.length > 1,
    };
  }
  const matchesPseudo = record.filePath === node.filePath &&
    targetKeyFor(record.target) === node.name;
  return {
    include: matchesPseudo,
    ambiguous: matchesPseudo && resolution.status === "ambiguous",
  };
}

function collectSymbolImpactEntries(graph, rootNodes, depth, pathArg, symbol) {
  const entries = [];
  let searchTruncated = false;
  let depthLimited = false;
  const visited = new Set(rootNodes.map((node) => node.key));
  const queue = rootNodes.map((node) => ({ ...node, depth: 0 }));
  while (queue.length) {
    const node = queue.shift();
    if (node.depth >= depth) {
      if ((graph.usagesByTargetKey.get(node.name)?.length ?? 0) > 0) depthLimited = true;
      continue;
    }
    const records = graph.usagesByTargetKey.get(node.name) ?? [];
    for (const record of records) {
      const match = relationMatchForNode(graph, record, node);
      if (!match.include) continue;
      const callerSymbol = resolveCallerSymbol(graph, record);
      const callerNode = callerNodeForRecord(record, callerSymbol);
      if (callerNode.key === node.key || visited.has(callerNode.key)) continue;
      if (entries.length >= GRAPH_LIMITS.MAX_IMPACT_ENTRIES) {
        searchTruncated = true;
        break;
      }
      visited.add(callerNode.key);
      const nextDepth = node.depth + 1;
      entries.push({
        depth: nextDepth,
        record,
        callerNode,
        callerSymbol,
        targetNode: node,
        ambiguous: match.ambiguous,
      });
      if (callerNode.type !== "module") {
        if (nextDepth < depth) {
          queue.push({ ...callerNode, depth: nextDepth });
        } else if ((graph.usagesByTargetKey.get(callerNode.name)?.length ?? 0) > 0) {
          depthLimited = true;
        }
      }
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
  return { entries, searchTruncated, depthLimited };
}

function runSymbolImpact(graph, symbol, pathArg, depth, limit) {
  const defs = findDefinitionMatches(graph, symbol, pathArg);
  const lines = [];
  let header = `impact_analysis ${symbol}`;
  if (pathArg) header += ` in ${pathArg}`;
  if (defs.identities.length === 0) header += " (no definition found)";
  else if (defs.identities.length > 1) header += ` (ambiguous: ${defs.identities.length} definitions; pass path to narrow)`;
  lines.push(header);
  if (defs.pathHadNoDefinition) {
    lines.push(`No definition found in ${pathArg}; searching definitions elsewhere.`);
  }
  if (defs.identities.length > 1) {
    for (const line of definitionLines(defs.selected)) lines.push(line);
  }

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
    lines.push(`No impacted dependents found for "${symbol}" (depth 0).`);
    return capOutput(lines);
  }

  const { entries, searchTruncated, depthLimited } = collectSymbolImpactEntries(graph, rootNodes, depth, pathArg, symbol);
  const total = entries.length;
  const selected = entries.slice(0, limit);
  for (const entry of selected) {
    const record = entry.record;
    const location = formatLocation(record.filePath, record.line, record.column);
    const callerLabel = entry.callerSymbol
      ? `caller ${entry.callerSymbol.qualified} (${formatLocationPathless(entry.callerSymbol)})`
      : (record.caller ? `caller ${record.caller}` : "caller <module>");
    const suffix = entry.ambiguous ? " [ambiguous]" : "";
    lines.push(`${location} ${record.kind} ${record.target} ${callerLabel} [impacted depth ${entry.depth}]${suffix}`);
  }
  if (!total) lines.push(`No impacted dependents found for "${symbol}".`);
  const notes = [];
  if (searchTruncated) notes.push("impact search truncated");
  if (depthLimited) notes.push(`depth limit ${depth} reached`);
  if (total > selected.length) notes.push(`showing ${selected.length} of ${total} impacts (limit ${limit})`);
  const noteLine = formatNotes(notes);
  if (noteLine) lines.push(noteLine);
  return capOutput(lines);
}

function runFileImpact(graph, pathArg, depth, limit) {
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
  for (const entry of selected) {
    const location = formatLocation(
      entry.edge.importerPath,
      entry.edge.relation.line,
      entry.edge.relation.column,
    );
    lines.push(
      `${location} import ${entry.edge.target} -> ${entry.edge.resolved} ` +
      `[impacted file ${entry.importerPath} depth ${entry.depth}]`,
    );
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

function runQuery(files, tool, args) {
  if (!Array.isArray(files)) return "queryGraph failed: files must be an array.";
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

  let symbol = null;
  if (rawArgs.symbol !== undefined && rawArgs.symbol !== null) {
    if (typeof rawArgs.symbol !== "string") return "queryGraph failed: symbol must be a string.";
    symbol = cleanGraphString(rawArgs.symbol, GRAPH_LIMITS.MAX_NAME_LENGTH);
    if (!symbol) return "queryGraph failed: symbol must be a non-empty string.";
  }
  let pathArg = null;
  if (rawArgs.path !== undefined && rawArgs.path !== null) {
    if (typeof rawArgs.path !== "string") return "queryGraph failed: path must be a string.";
    pathArg = normalizeGraphPath(rawArgs.path);
    if (!pathArg) return "queryGraph failed: path must be a non-empty relative path.";
  }

  if ((tool === "find_references" || tool === "find_callers") && !symbol) {
    return `queryGraph failed: ${tool} requires args.symbol.`;
  }
  if ((tool === "find_dependencies" || tool === "impact_analysis") && !symbol && !pathArg) {
    return `queryGraph failed: ${tool} requires args.path or args.symbol.`;
  }

  const graph = buildGraph(files);
  if (tool === "find_references") return runFindReferences(graph, symbol, pathArg, limit);
  if (tool === "find_callers") return runFindCallers(graph, symbol, pathArg, limit);
  if (tool === "find_dependencies") return runFindDependencies(graph, symbol, pathArg, depth, limit);
  if (symbol) return runSymbolImpact(graph, symbol, pathArg, depth, limit);
  return runFileImpact(graph, pathArg, depth, limit);
}

/** Answer a code-graph query synchronously and return a compact human-readable string. */
export function queryGraph(files, tool, args) {
  try {
    return runQuery(files, tool, args);
  } catch (error) {
    const message = cleanDisplay(error?.message ?? error, GRAPH_LIMITS.MAX_NAME_LENGTH);
    return `queryGraph failed: ${message || "unknown error"}`;
  }
}
