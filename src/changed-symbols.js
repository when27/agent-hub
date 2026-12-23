import { collectCallersForTarget, resolveLocalImport, unresolvedCallsTo } from "./code-graph.js";
import { openRepository, validateBase } from "./safe-git.js";
import { buildFilters, formatSignature, splitLines } from "./symbol-map.js";

const MAX_FILES_COMPARED = 100;
const DEFAULT_LIMIT = 30;
const MAX_DECLS_PER_FILE = 40;
const MAX_CALLERS_SHOWN = 3;
const MAX_BROKEN_SYMBOLS = 20;
const MAX_BROKEN_SITES = 5;
const MAX_OTHER_FILES = 20;
const MAX_OUTPUT_CHARS = 12000;
const NOTE_RESERVE_CHARS = 500;

function declKey(d) {
  return d.container ? `${d.container}.${d.name}` : d.name;
}

function declBounds(d) {
  const start = d.startLine ?? d.line;
  const end = Number.isInteger(d.endLine) && d.endLine >= start ? d.endLine : start;
  return { start, end };
}

function extractOwnLinesAndModule(decls, text) {
  const lines = splitLines(text);
  const items = decls.map(decl => ({
    decl, qualified: declKey(decl), ...declBounds(decl), column: decl.column ?? 0, ownLines: [],
  }));

  const moduleLines = [];
  for (let ln = 1; ln <= lines.length; ln++) {
    const rawLine = lines[ln - 1];
    if (rawLine.trim() === "") continue;
    let best = null;
    let bestSpan = Infinity;
    for (const item of items) {
      if (item.start <= ln && ln <= item.end) {
        const span = item.end - item.start;
        if (
          span < bestSpan ||
          (span === bestSpan && (item.start > best.start || (item.start === best.start && item.column > best.column)))
        ) {
          best = item;
          bestSpan = span;
        }
      }
    }
    if (best) best.ownLines.push(rawLine);
    else moduleLines.push(rawLine);
  }

  const ordered = items.sort((a, b) => a.start - b.start || a.column - b.column || a.end - b.end);
  return {
    items: ordered.map(({ ownLines, ...item }) => ({ ...item, ownText: ownLines.join("\n") })),
    moduleText: moduleLines.join("\n"),
    lines,
  };
}

/** The enclosing item of the same list, so an inner function is not reported next to the function that holds it. */
function parentIn(items, item) {
  return items.find(other => other !== item && other.decl.name === item.decl.container &&
    other.start <= item.start && item.end <= other.end);
}

/** Pair old and current declarations of the same name: identical ones first, the rest in order (overloads, duplicates). */
function pairDeclarations(oldItems, curItems) {
  const unpaired = Map.groupBy(oldItems, item => item.qualified);
  const oldOf = new Map();
  for (const isMatch of [(old, item) => old.ownText === item.ownText, () => true]) {
    for (const item of curItems) {
      const choices = oldOf.has(item) ? [] : unpaired.get(item.qualified) ?? [];
      const index = choices.findIndex(old => isMatch(old, item));
      if (index >= 0) oldOf.set(item, choices.splice(index, 1)[0]);
    }
  }
  return { oldOf, removed: oldItems.filter(item => unpaired.get(item.qualified).includes(item)) };
}

function diffFileDeclarations(oldDecls, oldText, curDecls, curText) {
  const old = extractOwnLinesAndModule(oldDecls, oldText);
  const current = extractOwnLinesAndModule(curDecls, curText);
  for (const item of old.items) {
    const parent = parentIn(old.items, item);
    item.isLocal = parent?.decl.kind === "function" || parent?.decl.kind === "method";
  }
  const { oldOf, removed } = pairDeclarations(old.items, current.items);
  return {
    added: current.items.filter(item => !oldOf.has(item)),
    changed: current.items.filter(item => oldOf.has(item) && oldOf.get(item).ownText !== item.ownText),
    removed,
    moduleCode: old.moduleText !== current.moduleText,
    curLines: current.lines,
  };
}

/** A declaration removed from one file and added unchanged to another was moved. */
function markMoved(files) {
  const addedByContent = new Map();
  const contentKey = item => `${item.qualified}\u0000${item.ownText}`;
  for (const file of files) {
    for (const item of file.added) addedByContent.set(contentKey(item), item);
  }
  for (const file of files) {
    file.removed = file.removed.filter(item => {
      const target = item.ownText ? addedByContent.get(contentKey(item)) : undefined;
      if (!target || target.movedFrom) return true;
      target.movedFrom = file.oldPath;
      return false;
    });
  }
}

function fileImportsPath(graph, importerPath, targetPath) {
  if (graph.importedPathsByFile.get(importerPath)?.has(targetPath)) return true;
  const targetSet = new Set([targetPath]); // the file may be gone, so the graph no longer resolves the import
  return (graph.importsByFile.get(importerPath) ?? [])
    .some(record => resolveLocalImport(importerPath, record.target, targetSet) === targetPath);
}

/** How surely an unresolved call meant this removed declaration: "yes", "maybe" or "". */
function callMeansRemoved(graph, call, item, file) {
  const isSameFile = call.filePath === file.path || call.filePath === file.oldPath;
  if (item.isLocal && (!isSameFile || call.via)) return "";
  if (!isSameFile && !fileImportsPath(graph, call.filePath, file.oldPath)) return "";
  if (call.via === undefined) return "maybe"; // indexed before calls stored what they are made on
  const { container } = item.decl;
  if (!container || item.isLocal) {
    if (call.via === "") return "yes";
    return call.via === "this" || isSameFile ? "" : "maybe"; // `module.name()` through a namespace import
  }
  if (call.via === "this") return call.caller?.startsWith(container + ".") ? "yes" : "";
  if (call.via === container) return "yes";
  return call.via === "" ? "" : "maybe";
}

function findBrokenCalls(graph, files) {
  const broken = [];
  for (const file of files) {
    for (const item of file.removed) {
      const sites = { yes: new Set(), maybe: new Set() };
      for (const call of unresolvedCallsTo(graph, item.decl.name)) {
        const certainty = callMeansRemoved(graph, call, item, file);
        if (certainty) sites[certainty].add(`${call.filePath}:${call.line} ${call.caller ?? "<module>"}`);
      }
      const labels = [...sites.yes, ...[...sites.maybe].map(label => label + "?")];
      if (!labels.length) continue;
      broken.push({
        isCertain: sites.yes.size > 0,
        line: `  ${item.qualified} (was in ${file.oldPath}): ${shortList(labels, MAX_BROKEN_SITES)}`,
      });
    }
  }
  return broken.sort((a, b) => Number(b.isCertain) - Number(a.isCertain)).map(entry => entry.line);
}

function shortList(labels, max) {
  return labels.slice(0, max).join(", ") + (labels.length > max ? `, +${labels.length - max} more` : "");
}

/** Who calls a changed declaration. Guesses by name alone are only counted. */
function callerSuffix(graph, item, filePath) {
  const target = graph.symbolsByFile.get(filePath)?.find(s => s.qualified === item.qualified && s.line === item.decl.line);
  if (!target) return "";
  const { callers, testSiteCount } = collectCallersForTarget(graph, target);
  const certain = callers.filter(caller => !caller.ambiguous);
  const parts = [];
  if (certain.length) {
    parts.push(shortList(certain.map(caller => `${caller.filePath}:${caller.lines[0]} ${caller.callerName}`), MAX_CALLERS_SHOWN));
  }
  if (certain.length < callers.length) parts.push(`${callers.length - certain.length} possible`);
  if (testSiteCount) parts.push(`${testSiteCount} test ${testSiteCount === 1 ? "call" : "calls"}`);
  return parts.length ? ` <- ${parts.join("; ")}` : "";
}

/** One line per declaration. Inner declarations of an added or removed one are only counted. */
function formatDeclarations(file, graph) {
  const outermost = items => items.filter(item => !parentIn(items, item));
  const innerNote = (items, item) => {
    const count = items.filter(other => other !== item && parentIn(items, other) &&
      item.start <= other.start && other.end <= item.end).length;
    return count ? ` (+${count} inner)` : "";
  };
  const describe = item => {
    const range = item.end > item.start ? `${item.start}-${item.end}` : String(item.start);
    return `${range}  ${formatSignature(item.decl, file.curLines, file.path, 120)}`;
  };
  const moved = file.added.filter(item => item.movedFrom);
  const added = file.added.filter(item => !item.movedFrom);
  const lines = [
    ...file.changed.map(item => () => `  changed ${describe(item)}${callerSuffix(graph, item, file.path)}`),
    ...outermost(moved).map(item => () => `  moved ${describe(item)}  from ${item.movedFrom}`),
    ...outermost(added).map(item => () => `  added ${describe(item)}${innerNote(added, item)}`),
    ...outermost(file.removed).map(item => () => `  removed ${item.qualified}${innerNote(file.removed, item)}`),
  ];
  const shown = lines.slice(0, MAX_DECLS_PER_FILE).map(format => format());
  if (lines.length > shown.length) shown.push(`  +${lines.length - shown.length} more declarations`);
  if (file.moduleCode) shown.push("  module code");
  return shown;
}

function formatFileHeader(f) {
  if (f.status === "deleted") return `${f.path} (deleted)`;
  if (f.status === "renamed") return `${f.path} (renamed from ${f.oldPath})`;
  if (f.status === "added") return `${f.path} (added)`;
  return f.path;
}

/** Join the parts up to the character limit. Whatever does not fit is counted in the closing note. */
function formatOutput({ broken, files, otherFiles, base, limit, totalFiles, excludedCount, uncheckedCount }) {
  const lines = [];
  let room = MAX_OUTPUT_CHARS - NOTE_RESERVE_CHARS;
  const push = line => {
    if (line.length + 1 > room) return false;
    lines.push(line);
    room -= line.length + 1;
    return true;
  };
  const notes = [];

  if (broken.length) {
    push("removed and still called:");
    const shown = broken.slice(0, MAX_BROKEN_SYMBOLS).filter(push).length;
    if (shown < broken.length) notes.push(`${broken.length - shown} more removed and still called`);
  }
  let shownFiles = 0;
  for (const file of files.slice(0, limit)) {
    if (!push(formatFileHeader(file))) break;
    shownFiles++;
    const cut = file.lines.findIndex(line => !push(line));
    if (cut >= 0) {
      notes.push(`${file.lines.length - cut} lines of ${file.path} left out`);
      break;
    }
  }
  if (otherFiles.length) {
    const line = `other files: ${shortList(otherFiles, MAX_OTHER_FILES)}`;
    if (!push(line)) notes.push(`${otherFiles.length} other changed files`);
  }
  if (totalFiles > MAX_FILES_COMPARED) notes.push(`compared the first ${MAX_FILES_COMPARED} of ${totalFiles} changed files; narrow with path`);
  if (uncheckedCount) notes.push(`calls in ${uncheckedCount} more changed files outside the filter come from the index`);
  if (shownFiles < files.length) notes.push(`showing ${shownFiles} of ${files.length} files with changed code`);
  if (excludedCount) notes.push(`${excludedCount} ignored, private or unreadable ${excludedCount === 1 ? "file" : "files"} left out`);
  if (!lines.length) lines.push(`No changed symbols compared to ${base}.`);
  if (notes.length) lines.push(`[agent-hub: ${notes.join("; ")}]`);
  return lines.join("\n");
}

/**
 * Read the live side of changed files, after the same privacy and ignore rules as any other tool. Files outside the
 * filter are read too, because their calls may have changed with them.
 */
function selectCandidates({ db, readLive, nameAllowed }, entries, isInFilter) {
  const selectRow = db.prepare("SELECT size, mtime_ns, ctime_ns, dev, ino FROM files WHERE rel_path = ?");
  const readAllowed = name => readLive(name, selectRow.get(name));
  const candidates = [];
  let excludedCount = 0;
  const [wanted, others] = [entries.filter(isInFilter), entries.filter(entry => !isInFilter(entry))];
  for (const entry of [...wanted.slice(0, MAX_FILES_COMPARED), ...others.slice(0, MAX_FILES_COMPARED)]) {
    const isWanted = isInFilter(entry);
    const { oldPath, newPath } = entry;
    if (![oldPath, newPath].filter(Boolean).every(nameAllowed)) {
      excludedCount += Number(isWanted);
      continue;
    }
    if (oldPath && oldPath !== newPath) readAllowed(oldPath); // notes that the index may still list a file that is gone
    const live = newPath ? readAllowed(newPath) : { reason: "missing" };
    if (live.ok) candidates.push({ ...entry, live, isWanted });
    else if (oldPath && live.reason === "missing") {
      candidates.push({ status: "deleted", oldPath, newPath: null, live: { text: "", stampMatches: false }, isWanted });
    } else excludedCount += Number(isWanted);
  }
  return {
    candidates, excludedCount, totalFiles: wanted.length,
    uncheckedCount: Math.max(0, others.length - MAX_FILES_COMPARED),
  };
}

/** Compare the wanted candidates. Also returns the live declarations and calls of files the index has not seen yet. */
async function compareFiles(candidates, oldTexts, liveAst, oldAst) {
  const files = [];
  const otherFiles = [];
  const liveFiles = new Map();
  for (const { status, oldPath, newPath, live, isWanted } of candidates) {
    const current = newPath && (isWanted || !live.stampMatches) ? await liveAst.analyze(newPath, live.text) : null;
    if (oldPath && oldPath !== newPath) liveFiles.set(oldPath, null);
    if (newPath && !live.stampMatches) {
      liveFiles.set(newPath, current && { symbols: current.symbols, relations: current.relations });
    }
    if (!isWanted) continue;
    const path = newPath ?? oldPath;
    const oldText = oldPath ? oldTexts.get(oldPath) : "";
    const old = oldText === undefined || !oldPath ? null : await oldAst.analyze(oldPath, oldText);
    const isUnparsed = Boolean((oldPath && !old && oldText !== "") || (newPath && !current && live.text !== ""));
    if (!current && !old) otherFiles.push(status === "deleted" ? `${path} (deleted)` : path);
    else if (isUnparsed) otherFiles.push(`${path} (one version cannot be parsed)`);
    else {
      files.push({
        path, oldPath: oldPath ?? newPath, status,
        ...diffFileDeclarations(old?.symbols ?? [], oldText, current?.symbols ?? [], live.text),
      });
    }
  }
  return { files, otherFiles, liveFiles };
}

/** Declarations that differ between a git commit and the working tree, with their callers. */
export async function runChangedSymbols(context, args, { getAst, AstIndex }) {
  const { rootReal, session, getGraph, buildGraphWith } = context;
  const base = validateBase(args.base);
  const filters = buildFilters({ path: args.path, skip_tests: args.skip_tests });
  const limit = args.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer.");

  const repository = await openRepository(rootReal);
  const oldAst = new AstIndex({ maxChunksPerFile: 256, maxRelationsPerFile: 8000 });
  let selection;
  let compared;
  try {
    const ref = await repository.resolveBase(base);
    selection = selectCandidates(context, await repository.changedEntries(ref),
      entry => filters.fileAllowed(entry.newPath ?? entry.oldPath));
    const oldTexts = await repository.readFiles(ref,
      selection.candidates.filter(entry => entry.isWanted && entry.oldPath).map(entry => entry.oldPath));
    compared = await compareFiles(selection.candidates, oldTexts, await getAst(session), oldAst);
  } finally {
    repository.close();
    await oldAst.close();
  }
  const { files, otherFiles, liveFiles } = compared;
  markMoved(files);
  const currentGraph = liveFiles.size ? buildGraphWith(liveFiles) : getGraph();
  const withLines = files.map(file => ({ ...file, lines: formatDeclarations(file, currentGraph) }));
  return formatOutput({
    broken: findBrokenCalls(currentGraph, files),
    files: withLines.filter(file => file.lines.length || file.status !== "modified"),
    otherFiles, base, limit, totalFiles: selection.totalFiles, excludedCount: selection.excludedCount,
    uncheckedCount: selection.uncheckedCount,
  });
}
