import { getSymbolContextData } from "./code-graph.js";
import { formatSignature } from "./symbol-map.js";

const DEFAULT_MAX_TOKENS = 1500;
const MIN_MAX_TOKENS = 300;
const MAX_MAX_TOKENS = 3500;
const CHARS_PER_TOKEN = 4;
const NEIGHBOUR_SHARE = 0.4; // of the answer; the code gets the rest
const MORE_NOTE_CHARS = 14;
const MAX_AMBIGUOUS_CHARS = 2000;

function sigForSymbol(sym, allowed, labeler) {
  if (!sym) return "";
  if (!allowed(sym.filePath)) return sym.qualified;
  const lines = labeler.linesFor(sym.filePath);
  return lines ? formatSignature(sym, lines, sym.filePath, 120) : sym.qualified;
}

/** A heading with as many of its lines as fit. What is left out is always counted. */
function fitSection(heading, lines, budget) {
  const shown = [heading];
  let used = heading.length;
  for (const [index, line] of lines.entries()) {
    const reserve = index < lines.length - 1 ? MORE_NOTE_CHARS : 0;
    if (used + 1 + line.length + reserve > budget) {
      shown.push(`  +${lines.length - index} more`);
      break;
    }
    shown.push(line);
    used += 1 + line.length;
  }
  return shown.join("\n");
}

/** The calls, callers and tests of a declaration in at most `budget` characters, the shorter list never cut for the longer. */
function formatNeighbours(callLines, callerLines, testsLine, budget) {
  const room = budget - testsLine.length - 2;
  const sections = [["calls:", callLines], ["called by:", callerLines]].filter(([, lines]) => lines.length);
  const lengths = sections.map(([heading, lines]) => heading.length + lines.reduce((sum, line) => sum + line.length + 1, 0));
  const parts = sections.map(([heading, lines], index) => {
    const otherLength = sections.length > 1 ? Math.min(lengths[1 - index], Math.floor(room / 2)) : 0;
    return fitSection(heading, lines, room - otherLength);
  });
  return [...parts, testsLine].filter(Boolean).join("\n");
}

export async function runSymbolContext(
  { allowed, read, session },
  graph,
  args,
  { labeler, renderSourceSlice, getAst, readLines = null },
) {
  let maxTokens = DEFAULT_MAX_TOKENS;
  if (args.max_tokens !== undefined && args.max_tokens !== null) {
    if (!Number.isInteger(args.max_tokens) || args.max_tokens < MIN_MAX_TOKENS || args.max_tokens > MAX_MAX_TOKENS) {
      throw new Error(`max_tokens must be an integer from ${MIN_MAX_TOKENS} to ${MAX_MAX_TOKENS}.`);
    }
    maxTokens = args.max_tokens;
  }
  const totalBudget = maxTokens * CHARS_PER_TOKEN;

  const data = getSymbolContextData(graph, args.symbol, args.path, readLines);
  if (data.error) throw new Error(data.error);
  if (data.notFound) {
    const hint = data.suggestions?.length ? " Did you mean: " + data.suggestions.join(", ") : "";
    throw new Error("Symbol not found in current indexed files." + hint);
  }
  if (data.ambiguous) {
    const lines = data.ambiguous.map((sym, index) => {
      const start = sym.startLine ?? sym.line;
      const end = Number.isInteger(sym.endLine) && sym.endLine >= start ? sym.endLine : start;
      const signature = index < 10 ? "  " + sigForSymbol(sym, allowed, labeler) : ""; // reads the file
      return `${sym.filePath}:${start}-${end}${signature}`;
    });
    return fitSection("Ambiguous symbol; pass any of these addresses as symbol:", lines, Math.min(totalBudget, MAX_AMBIGUOUS_CHARS));
  }

  const { target, calls, unclearTargets = [], callers, testFileCount, testSiteCount } = data;
  if (!allowed(target.filePath)) throw new Error("File outside the current snapshot.");
  const text = labeler.textFor(target.filePath) ?? read(target.filePath);
  const ast = await getAst(session);
  const fresh = await ast.analyze(target.filePath, text);
  if (!fresh) throw new Error(`Language for "${target.filePath}" has no AST support; read ${target.filePath}:${target.line} directly.`);
  const freshDecl = fresh.symbols.find(symbol => symbol.name === target.name && symbol.line === target.line &&
    (symbol.container ?? null) === (target.container ?? null)) ?? target;
  const first = freshDecl.startLine ?? freshDecl.line;
  const last = freshDecl.endLine ?? freshDecl.line;

  const callLines = calls.map(c => {
    const sig = sigForSymbol(c.symbol, allowed, labeler);
    return `  ${c.symbol.filePath}:${c.symbol.line}  ${sig}`;
  });
  if (unclearTargets.length) {
    callLines.push(`  unclear: ${unclearTargets.join(", ")}`);
  }

  const callerLines = callers.map(c => {
    const sig = c.callerSym ? sigForSymbol(c.callerSym, allowed, labeler) : c.callerName;
    const lineList = c.lines.join(",");
    return `  ${c.filePath}:${lineList}  ${sig}${c.ambiguous ? " ?" : ""}`;
  });

  const testsLine = testSiteCount > 0
    ? `tests: ${testSiteCount} ${testSiteCount === 1 ? "call" : "calls"} in ${testFileCount} ${testFileCount === 1 ? "file" : "files"}`
    : "";

  const neighbours = formatNeighbours(callLines, callerLines, testsLine, Math.floor(totalBudget * NEIGHBOUR_SHARE));
  const sourceBudget = totalBudget - (neighbours ? neighbours.length + 2 : 0);
  let bodyBudget = sourceBudget;
  let source;
  do { // the address and continuation note come on top of the code, so make room for their real length
    source = renderSourceSlice(text, target.filePath, first, last, first, {
      maxLines: 200, maxChars: bodyBudget, continueTool: "get_symbol_source",
    });
    bodyBudget -= Math.max(1, source.length - sourceBudget);
  } while (source.length > sourceBudget && bodyBudget > 0);
  return neighbours ? `${source}\n\n${neighbours}` : source;
}
