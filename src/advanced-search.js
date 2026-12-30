import { createHash } from "node:crypto";
import { fuse, lexicalMatches, projectFeatures, queryTokens } from "./search-store.js";
import {
  buildFilters,
  checkAddressPathAgreement,
  declarationAfterComment,
  describeRange,
  formatSignature,
  checkIndexedKind,
  hasMatchingFile,
  identifierWords,
  normalizeRelPath,
  parseAddress,
  rangeMatchesKind,
  resolveAddressDeclaration,
  suggestSymbols,
} from "./symbol-map.js";

const SOURCE_MAX_LINES = 200;
const SOURCE_MAX_CHARS = 12000;
const INCLUDE_SOURCE_MAX_LINES = 80;
const INCLUDE_SOURCE_MAX_CHARS = 4000;
const MAX_BATCH_SYMBOLS = 10;
const RANKER_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 10;
const SNIPPET_MAX_CHARS = 80;

async function getAst(session) {
  const state = session ?? {};
  if (!state.ast) {
    const { AstIndex } = await import("./ast-index.js");
    state.ast = new AstIndex({ maxChunksPerFile: 256, maxRelationsPerFile: 8000 });
  }
  return state.ast;
}

function exactName(symbol, query) {
  return symbol.name === query || (symbol.container && symbol.container + "." + symbol.name === query);
}

function stemWord(word) {
  return word.length > 4 ? word.replace(/(?:ing|ed|es|s)$/, "") : word;
}

/** Meaning scores relative to the best score in the list, kept in 0..1; 1 when none is positive. */
export function withMeaningStrength(matches) {
  const best = Math.max(...matches.map(hit => hit.score));
  return matches.map(hit => ({
    ...hit,
    strength: best > 0 ? Math.min(1, Math.max(0, hit.score / best)) : 1,
  }));
}

/** Unique query terms, each with the words it is made of. Built once per query, not once per symbol. */
function symbolTerms(query) {
  const terms = new Map();
  for (const token of queryTokens(query)) {
    const words = identifierWords(token);
    if (words.length) terms.set(token.toLowerCase(), { lower: token.toLowerCase(), words, stems: words.map(stemWord) });
  }
  return [...terms.values()];
}

function scoreSymbol(row, cleanQuery, terms) {
  // Exact names are strongest, a strong name term beats shared words, and word matches are weak.
  const rawName = String(row.name ?? "");
  const rawQualified = row.container ? `${row.container}.${rawName}` : rawName;
  const name = rawName.toLowerCase();
  const qualified = rawQualified.toLowerCase();
  const exact = cleanQuery === qualified || cleanQuery === name;
  // Splitting every name into words is most of the work. A name without the letters of any term cannot match.
  if (!exact && !terms.some(term => term.stems.every(stem => qualified.includes(stem)))) return null;
  const words = identifierWords(rawQualified);
  const stems = words.map(stemWord);
  // In a longer sentence, a one-word name such as "run" is more likely plain English than the function.
  const strongName = terms.some(term => term.lower === name) &&
    (terms.length <= 2 || identifierWords(rawName).length >= 2);
  let base = exact ? 12 : 0;
  if (strongName) base += 8;
  const matched = new Set();
  let matchedTerms = 0;
  for (const term of terms) {
    if (strongName && term.lower === name) continue;
    const indices = [];
    let allMatched = true;
    for (const [index, termWord] of term.words.entries()) {
      const stem = term.stems[index];
      let hit = false;
      for (let i = 0; i < words.length; i++) {
        if (termWord === words[i] || stem === stems[i]) {
          hit = true;
          indices.push(i);
        }
      }
      if (!hit) {
        allMatched = false;
        break;
      }
    }
    if (allMatched) {
      base += 2;
      matchedTerms += 1;
      for (const index of indices) matched.add(index);
    }
  }
  if (!base || base < (terms.length > 1 ? 4 : 2)) return null;
  const unmatched = exact || strongName
    ? 0 : words.reduce((count, _, i) => count + (matched.has(i) ? 0 : 1), 0);
  // Ranks alone let a name that matches two of four words beat a passage that matches all four.
  const strength = exact || strongName || terms.length < 3 ? 1 : matchedTerms / terms.length;
  return { weight: base - 0.1 * words.length, unmatched, strength };
}

/** Stored-only range kind filter, memoized per path (touches no files on disk). */
export function createRangeKindFilter(db, kind) {
  if (!kind) return () => true;
  const declsByPath = new Map();
  const selectDecls = db.prepare(
    "SELECT name, kind, line, end_line, container FROM symbols WHERE rel_path = ? ORDER BY line, end_line",
  );
  return (relPath, startLine, endLine) => {
    if (!declsByPath.has(relPath)) declsByPath.set(relPath, selectDecls.all(relPath));
    return rangeMatchesKind(declsByPath.get(relPath), startLine, endLine, kind);
  };
}

/** Per-query memoized file reader and declaration labeler (reads each file at most once). */
export function createFileLabeler(db, read) {
  const textByPath = new Map();
  const linesByPath = new Map();
  const declsByPath = new Map();
  const selectDecls = db.prepare(
    "SELECT name, kind, line, end_line, container FROM symbols WHERE rel_path = ? ORDER BY line, end_line",
  );

  const declsFor = relPath => {
    if (!declsByPath.has(relPath)) declsByPath.set(relPath, selectDecls.all(relPath));
    return declsByPath.get(relPath);
  };

  const textFor = relPath => {
    if (!textByPath.has(relPath)) {
      try {
        textByPath.set(relPath, read(relPath));
      } catch {
        textByPath.set(relPath, null);
      }
    }
    return textByPath.get(relPath);
  };

  const linesFor = relPath => {
    if (!linesByPath.has(relPath)) {
      const text = textFor(relPath);
      linesByPath.set(relPath, typeof text === "string" ? text.split(/\r?\n/) : null);
    }
    return linesByPath.get(relPath);
  };

  return {
    declsFor,
    textFor,
    linesFor,
    describe(relPath, startLine, endLine, query = "", kind = null, maxLabelChars = 80) {
      const decls = declsFor(relPath);
      const lines = linesFor(relPath);
      let info = { label: "", kind: null, decl: null };
      if (decls.length) {
        info = describeRange(decls, lines, relPath, startLine, endLine, { query, kind, maxLabelChars });
      }
      if (info.label) return info;
      const snippet = passageSnippet(lines, relPath, startLine, endLine, maxLabelChars);
      return snippet ? { ...info, label: `"${snippet}"` } : info;
    },
  };
}

function cleanSnippetLine(rawLine) {
  return String(rawLine ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function markdownHeading(rawLine) {
  const trimmed = String(rawLine ?? "").trim();
  return /^#{1,6}\s+\S/.test(trimmed) ? trimmed : null;
}

function isSkippableSnippetLine(rawLine) {
  const compact = String(rawLine ?? "").trim().replace(/\s+/g, "");
  if (!compact) return true;
  return /^[()\[\]{};,/*#<>'"`~\-=+_.:|\\]+$/.test(compact);
}

function cutSnippet(text, maxChars) {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(1, maxChars - 1)) + "\u2026";
}

function passageSnippet(lines, relPath, startLine, endLine, maxLabelChars) {
  if (!Array.isArray(lines) || !Number.isInteger(startLine) || startLine < 1 || startLine > lines.length) return "";
  const end = Math.min(lines.length, Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine);
  const contentMax = Math.max(1, Math.min(SNIPPET_MAX_CHARS, maxLabelChars) - 2);
  if (/\.(?:md|markdown|mdx)$/i.test(relPath)) {
    let fence = null;
    let lastAbove = null;
    for (let lineNo = 1; lineNo <= end; lineNo += 1) {
      const rawLine = String(lines[lineNo - 1] ?? "");
      const trimmed = rawLine.trim();
      const fenceMark = trimmed.match(/^(`{3,}|~{3,})/);
      if (!fence && fenceMark) {
        fence = fenceMark[1][0];
        continue;
      }
      if (fence) {
        if (fenceMark && fenceMark[1][0] === fence && !trimmed.slice(fenceMark[1].length).trim()) fence = null;
        continue;
      }
      const heading = markdownHeading(rawLine);
      if (!heading) continue;
      if (lineNo >= startLine) return cutSnippet(cleanSnippetLine(heading), contentMax);
      lastAbove = heading;
    }
    if (lastAbove) return cutSnippet(cleanSnippetLine(lastAbove), contentMax);
  }
  for (let lineNo = startLine; lineNo <= end; lineNo += 1) {
    const rawLine = String(lines[lineNo - 1] ?? "");
    if (isSkippableSnippetLine(rawLine)) continue;
    const cleaned = cleanSnippetLine(rawLine);
    if (cleaned) return cutSnippet(cleaned, contentMax);
  }
  return "";
}

/** Render a bounded line slice of a file or declaration, shared by get_symbol_source and include_source. */
export function renderSourceSlice(
  text,
  filePath,
  first,
  last,
  start,
  { maxLines = SOURCE_MAX_LINES, maxChars = SOURCE_MAX_CHARS, continueTool = "" } = {},
) {
  const lines = text.split(/\r?\n/);
  const end = Math.min(last, lines.length);
  if (!Number.isInteger(start) || start < first || start > end) {
    throw new Error(`start_line is outside the declaration; valid range is lines ${first}-${last}.`);
  }
  const shown = [];
  let used = 0;
  let lineNumber = start;
  let clippedLine = null;
  while (lineNumber <= end && shown.length < maxLines) {
    const lineText = lines[lineNumber - 1] ?? "";
    const separator = shown.length ? 1 : 0;
    if (used + separator + lineText.length <= maxChars) {
      shown.push(lineText);
      used += separator + lineText.length;
      lineNumber += 1;
      continue;
    }
    if (shown.length === 0 && lineText.length > maxChars) {
      shown.push(lineText.slice(0, maxChars));
      used = maxChars;
      clippedLine = lineNumber;
      lineNumber += 1;
    }
    break;
  }
  let output = filePath + ":" + first + "-" + last + "\n" + shown.join("\n");
  if (clippedLine !== null) output += "\n[agent-hub: line " + clippedLine + " clipped]";
  if (start > first || lineNumber <= end) {
    output += "\n[agent-hub: showing lines " + start + "-" + (lineNumber - 1) + " of " + first + "-" + last;
    if (lineNumber <= end && continueTool !== null) {
      const contPrefix = continueTool ? continueTool + " " : "";
      output += "; continue with " + contPrefix + "start_line " + lineNumber;
    }
    output += "]";
  }
  return output;
}

/** Render the top search hit's source for include_source: true (max 80 lines / 4,000 chars). */
export async function renderHitSource(hit, read, session, labeler) {
  if (!hit?.path || !Number.isInteger(hit.startLine)) return "";
  const text = labeler ? labeler.textFor(hit.path) : read(hit.path);
  if (typeof text !== "string") return "";
  const lines = text.split(/\r?\n/);
  const ast = await getAst(session);
  const fresh = await ast.analyze(hit.path, text);
  const decls = fresh?.symbols?.length ? fresh.symbols : (labeler ? labeler.declsFor(hit.path) : []);
  const hitEnd = hit.endLine ?? hit.startLine;
  const commentDecl = declarationAfterComment(decls, lines, hit.path, hit.startLine, hitEnd);
  const decl = commentDecl ?? resolveAddressDeclaration(decls, hit.startLine, hitEnd);
  let first = hit.startLine;
  let last = hitEnd;
  let start = hit.startLine;
  if (decl) {
    const declFirst = decl.startLine ?? decl.line;
    first = commentDecl ? Math.min(declFirst, hit.startLine) : declFirst;
    last = decl.endLine ?? decl.end_line ?? declFirst;
    start = last - first + 1 <= INCLUDE_SOURCE_MAX_LINES
      ? first
      : Math.max(first, Math.min(hit.startLine, last));
  }
  return renderSourceSlice(text, hit.path, first, last, start, {
    maxLines: INCLUDE_SOURCE_MAX_LINES,
    maxChars: INCLUDE_SOURCE_MAX_CHARS,
    continueTool: decl ? "get_symbol_source" : null,
  });
}

function formatSearchHits(hits, limit, labeler, query, kindFilter) {
  const kept = hits.slice(0, limit);
  const lines = kept.map(hit => {
    const info = hit.startLine != null
      ? labeler.describe(hit.path, hit.startLine, hit.endLine, query, kindFilter, 80)
      : { label: "" };
    const range = hit.startLine != null
      ? ":" + hit.startLine + (hit.endLine > hit.startLine ? "-" + hit.endLine : "")
      : "";
    return hit.path + range + (info.label ? "  " + info.label : "");
  });
  return { text: lines.join("\n") || "No indexed matches.", hits: kept };
}

function isIndexedPathFn(db) {
  const stmt = db.prepare("SELECT 1 FROM files WHERE rel_path = ?");
  return relPath => Boolean(stmt.get(relPath));
}

function symbolSourcePaths(db, symbol, allowed) {
  const base = "SELECT DISTINCT s.rel_path FROM symbols s JOIN files f ON f.rel_path = s.rel_path";
  const paths = [];
  const seen = new Set();
  const add = relPath => {
    if (seen.has(relPath)) return;
    seen.add(relPath);
    if (allowed(relPath)) paths.push(relPath);
  };
  for (const row of db.prepare(`${base} WHERE s.name = ? ORDER BY s.rel_path`).all(symbol)) {
    add(row.rel_path);
  }
  const dot = symbol.lastIndexOf(".");
  if (dot > 0 && dot < symbol.length - 1) {
    const container = symbol.slice(0, dot);
    const name = symbol.slice(dot + 1);
    for (const row of db.prepare(`${base} WHERE s.name = ? AND s.container = ? ORDER BY s.rel_path`)
      .all(name, container)) {
      add(row.rel_path);
    }
  }
  return paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Score candidates in memory first, then check allowed() only until 3 pass. */
export function suggestCloseSymbols(db, query, allowed) {
  const rows = db.prepare("SELECT rel_path, name, container, line, end_line FROM symbols").iterate();
  return suggestSymbols(rows, query, 3, allowed);
}

async function formatAmbiguousCandidates(choices, rawSymbol, read, session, maxCandidates) {
  const ast = await getAst(session);
  const candidates = [];
  for (const filePath of choices) {
    if (candidates.length > maxCandidates) break;
    let text;
    try { text = read(filePath); } catch { continue; }
    const fresh = await ast.analyze(filePath, text);
    const lines = text.split(/\r?\n/);
    for (const s of fresh?.symbols ?? []) {
      if (!exactName(s, rawSymbol)) continue;
      const first = s.startLine ?? s.line;
      const last = s.endLine ?? s.line;
      const sig = formatSignature(s, lines, filePath, 120);
      candidates.push(`${filePath}:${first}-${last}  ${sig}`);
      if (candidates.length > maxCandidates) break;
    }
  }
  const listed = candidates.length ? candidates : choices;
  return (candidates.length ? "Ambiguous symbol; pass any of these addresses as symbol:\n" : "Specify path to disambiguate:\n") +
    listed.slice(0, maxCandidates).join("\n") + (listed.length > maxCandidates ? "\n(more left out; narrow with path)" : "");
}

async function resolveDeclaration(db, rawSymbol, rawPath, allowed, read, session, isIndexed, maxCandidates = 10) {
  const addr = parseAddress(rawSymbol, isIndexed);
  checkAddressPathAgreement(addr, rawPath);
  if (addr) {
    if (!allowed(addr.path)) throw new Error("File outside the current snapshot.");
    const text = read(addr.path);
    const lines = text.split(/\r?\n/);
    const ast = await getAst(session);
    const fresh = await ast.analyze(addr.path, text);
    if (!fresh) {
      const stored = db.prepare(
        "SELECT name, kind, line, end_line, container FROM symbols WHERE rel_path = ? ORDER BY line, end_line",
      ).all(addr.path);
      const storedDecl = resolveAddressDeclaration(stored, addr.start, addr.end, lines, addr.path);
      if (storedDecl) {
        const end = storedDecl.end_line >= storedDecl.line ? storedDecl.end_line : storedDecl.line;
        const qual = storedDecl.container ? `${storedDecl.container}.${storedDecl.name}` : storedDecl.name;
        throw new Error(
          `Language for "${addr.path}" has no AST support; stored declaration is ${addr.path}:${storedDecl.line}-${end} (${qual}). Read the file directly.`,
        );
      }
      throw new Error(`Language for "${addr.path}" has no AST support; read ${addr.path}:${addr.start} directly.`);
    }
    const decl = resolveAddressDeclaration(fresh.symbols, addr.start, addr.end, lines, addr.path);
    if (!decl) {
      const range = addr.end > addr.start ? `${addr.start}-${addr.end}` : String(addr.start);
      throw new Error(
        `No declaration found at ${addr.path}:${range}. Try file_outline {"path":"${addr.path}"} to see declarations in this file.`,
      );
    }
    return { filePath: addr.path, text, decl };
  }

  const paths = symbolSourcePaths(db, rawSymbol, allowed);
  const targetPath = rawPath ? normalizeRelPath(rawPath).replace(/\/+$/, "") : null;
  const choices = paths.filter(p => !targetPath || p === targetPath);
  if (!choices.length) {
    const suggestions = suggestCloseSymbols(db, rawSymbol, allowed);
    const hint = suggestions.length ? " Did you mean: " + suggestions.join(", ") : "";
    throw new Error("Symbol not found in current indexed files." + hint);
  }
  if (choices.length > 1) {
    return { disambiguate: await formatAmbiguousCandidates(choices, rawSymbol, read, session, maxCandidates) };
  }
  const filePath = choices[0];
  const text = read(filePath);
  const ast = await getAst(session);
  // Never use a range supplied by the caller or untrusted database to read source.
  const fresh = await ast.analyze(filePath, text);
  const symbols = fresh?.symbols.filter(s => exactName(s, rawSymbol)) ?? [];
  if (symbols.length > 1) {
    return { disambiguate: await formatAmbiguousCandidates([filePath], rawSymbol, read, session, maxCandidates) };
  }
  if (symbols.length !== 1) throw new Error("Need a unique AST declaration. Try Class.method and path.");
  return { filePath, text, decl: symbols[0] };
}

function renderResolvedDeclaration(resolved, { startLine, signatureOnly, maxChars = SOURCE_MAX_CHARS }) {
  const { filePath, text, decl } = resolved;
  const first = decl.startLine ?? decl.line;
  const last = decl.endLine ?? decl.line;
  if (signatureOnly) {
    const sig = formatSignature(decl, text.split(/\r?\n/), filePath, 120);
    return `${filePath}:${first}-${last}  ${sig}`;
  }
  const start = startLine ?? first;
  return renderSourceSlice(text, filePath, first, last, start, { maxLines: SOURCE_MAX_LINES, maxChars });
}

async function runGetSymbolSource({ db, session, allowed, read }, args, isIndexed) {
  const signatureOnly = args.signature_only === true;
  if (Array.isArray(args.symbols)) {
    if (!args.symbols.length) throw new Error("Supply symbol or symbols.");
    if (args.symbols.length > MAX_BATCH_SYMBOLS) {
      throw new Error(`symbols accepts at most ${MAX_BATCH_SYMBOLS} entries.`);
    }
    const items = [];
    for (const entry of args.symbols) {
      try {
        const resolved = await resolveDeclaration(db, entry, args.path, allowed, read, session, isIndexed, 3);
        if (resolved.disambiguate) {
          items.push({ ok: false, text: `${entry}: ${resolved.disambiguate}` });
        } else {
          const { filePath, decl } = resolved;
          const first = decl.startLine ?? decl.line;
          const last = decl.endLine ?? decl.line;
          const fullText = renderResolvedDeclaration(resolved, { signatureOnly, maxChars: SOURCE_MAX_CHARS });
          items.push({ ok: true, resolved, addrLabel: `${filePath}:${first}-${last}`, fullText });
        }
      } catch (err) {
        items.push({ ok: false, text: `${entry}: error: ${err?.message || "lookup failed."}` });
      }
    }

    const sepLen = signatureOnly ? 1 : 2;
    const sepTotal = Math.max(0, items.length - 1) * sepLen;
    const errorTotal = items.filter(it => !it.ok).reduce((sum, it) => sum + it.text.length, 0);
    const okItems = items.filter(it => it.ok);
    const noteReserve = 60 + okItems.reduce((sum, item) => sum + item.addrLabel.length + 2, 0); // every address may be omitted
    let remainingBudget = Math.max(0, SOURCE_MAX_CHARS - sepTotal - errorTotal - noteReserve);

    // Water-filling allocation: entries that fit in an equal share stay whole; larger ones split the rest.
    const allocated = new Map();
    let pool = [...okItems];
    while (pool.length) {
      const share = Math.floor(remainingBudget / pool.length);
      const small = pool.filter(it => it.fullText.length <= share);
      if (!small.length) break;
      for (const it of small) {
        allocated.set(it, it.fullText.length);
        remainingBudget -= it.fullText.length;
      }
      pool = pool.filter(it => it.fullText.length > share);
    }
    if (pool.length) {
      const share = Math.floor(remainingBudget / pool.length);
      for (const it of pool) allocated.set(it, share);
    }

    const blocks = [];
    const omitted = [];
    for (const item of items) {
      if (!item.ok) {
        blocks.push(item.text);
        continue;
      }
      const budget = allocated.get(item) ?? 0;
      if (item.fullText.length <= budget) {
        blocks.push(item.fullText);
        continue;
      }
      if (signatureOnly || budget < 180) {
        omitted.push(item.addrLabel);
        continue;
      }
      // Leave room for the header line and continuation note inside the entry's budget.
      const overhead = item.addrLabel.length + 110;
      const bodyBudget = Math.max(60, budget - overhead);
      const sliced = renderResolvedDeclaration(item.resolved, { signatureOnly: false, maxChars: bodyBudget });
      if (sliced.length > budget) {
        omitted.push(item.addrLabel);
      } else {
        blocks.push(sliced);
      }
    }
    let output = blocks.join(signatureOnly ? "\n" : "\n\n");
    if (omitted.length) {
      output += (output ? "\n" : "") + `[agent-hub: omitted due to 12,000 char limit: ${omitted.join(", ")}]`;
    }
    return output;
  }

  if (!args.symbol) throw new Error("Supply symbol or symbols.");
  const resolved = await resolveDeclaration(db, args.symbol, args.path, allowed, read, session, isIndexed);
  if (resolved.disambiguate) return resolved.disambiguate;
  return renderResolvedDeclaration(resolved, {
    startLine: args.start_line,
    signatureOnly,
    maxChars: SOURCE_MAX_CHARS,
  });
}

async function runKeywordSearch({ db, session, allowed, read }, args, filters, limit) {
  const kindAllowed = createRangeKindFilter(db, filters.kind);
  const rankerAllowed = filters.hasFilter
    ? (relPath, startLine, endLine) =>
      filters.fileAllowed(relPath) && kindAllowed(relPath, startLine, endLine) && allowed(relPath)
    : allowed;
  const bm25 = lexicalMatches(db, args.query, rankerAllowed, RANKER_LIMIT,
    { filtered: filters.hasFilter, withStrength: false });
  const results = fuse({ bm25 }, { query: args.query });
  const labeler = createFileLabeler(db, read);
  const formatted = formatSearchHits(results, limit, labeler, args.query, filters.kind);
  if (args.include_source && formatted.hits.length) {
    const src = await renderHitSource(formatted.hits[0], read, session, labeler);
    if (src) return formatted.text + "\n\n" + src;
  }
  return formatted.text;
}

async function runHybridSearch({ db, meta, session, allowed, read, semantic }, args, features, filters, limit) {
  const cleanQuery = args.query.trim().toLowerCase();
  const terms = symbolTerms(args.query);
  const rows = db.prepare("SELECT rel_path, name, kind, line, end_line, container FROM symbols").iterate();
  const symbolHits = [];
  const compare = (a, b) => b.weight - a.weight || a.unmatched - b.unmatched ||
    a.path.localeCompare(b.path) || a.startLine - b.startLine;
  for (const row of rows) {
    if (filters.hasFilter && !filters.fileAllowed(row.rel_path)) continue;
    if (filters.kind && String(row.kind ?? "").toLowerCase() !== filters.kind) continue;
    const scored = scoreSymbol(row, cleanQuery, terms);
    if (!scored) continue;
    const startLine = Number(row.line);
    if (!Number.isInteger(startLine) || startLine < 1) continue;
    const endLine = Number(row.end_line);
    symbolHits.push({
      path: row.rel_path,
      startLine,
      endLine: Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine,
      weight: scored.weight,
      unmatched: scored.unmatched,
      strength: scored.strength,
    });
  }
  symbolHits.sort(compare);
  const verifiedSymbols = [];
  for (const hit of symbolHits) {
    if (verifiedSymbols.length >= RANKER_LIMIT) break;
    if (!allowed(hit.path)) continue;
    verifiedSymbols.push(hit);
  }
  const kindAllowed = createRangeKindFilter(db, filters.kind);
  const rankerAllowed = filters.hasFilter
    ? (relPath, startLine, endLine) =>
      filters.fileAllowed(relPath) && kindAllowed(relPath, startLine, endLine) && allowed(relPath)
    : allowed;
  const lists = {
    bm25: features.fts
      ? lexicalMatches(db, args.query, rankerAllowed, RANKER_LIMIT, { filtered: filters.hasFilter })
      : [],
    symbol: verifiedSymbols,
  };
  let note = "";
  if (meta.get("embedding_model")) {
    try {
      const result = await semantic({
        query: args.query,
        limit: RANKER_LIMIT,
        path: args.path,
        skip_tests: args.skip_tests,
        kind: args.kind,
      }, relPath => filters.fileAllowed(relPath) && allowed(relPath));
      if (result?.matches) {
        lists.semantic = withMeaningStrength(result.matches.filter(hit =>
          hit?.path && (!filters.kind || kindAllowed(hit.path, hit.startLine, hit.endLine)) &&
          filters.fileAllowed(hit.path) && allowed(hit.path)));
      } else {
        note = "\n[Semantic ranking unavailable]";
      }
    } catch {
      note = "\n[Semantic ranking unavailable]";
    }
  }
  const labeler = createFileLabeler(db, read);
  const formatted = formatSearchHits(fuse(lists, { query: args.query }), limit, labeler, args.query, filters.kind);
  let output = formatted.text;
  if (args.include_source && formatted.hits.length) {
    const src = await renderHitSource(formatted.hits[0], read, session, labeler);
    if (src) output += "\n\n" + src;
  }
  return output + note;
}

async function runLspLookup({ db, session, allowed, read }, args) {
  const docs = new Map();
  let bytes = 0;
  const paths = db.prepare("SELECT rel_path FROM files ORDER BY rel_path = ? DESC, rel_path").iterate(args.path);
  for (const { rel_path: file } of paths) {
    if (!/\.[cm]?[jt]sx?$/i.test(file) || !allowed(file)) continue;
    let text;
    if (file === args.path) {
      text = read(file);
    } else {
      try { text = read(file); } catch { continue; }
    }
    bytes += Buffer.byteLength(text);
    if (docs.size >= 512 || bytes > 12 * 1024 * 1024) throw new Error("LSP workspace too large. Activate a smaller project.");
    docs.set(file, text);
  }
  if (!session.lsp) {
    const { LocalLsp } = await import("./local-lsp.js");
    session.lsp = await LocalLsp.open();
  }
  return (await session.lsp.query(docs, args)).join("\n") || "No local JS/TS locations.";
}

function parseStoredJson(text, isValid) {
  try {
    const parsed = JSON.parse(text);
    if (isValid(parsed)) return parsed;
  } catch {
    // A corrupt row is left out rather than breaking every graph query.
  }
  return [];
}

/** Stored declarations and relations of the given files, ready for buildGraph(). */
export function loadGraphFiles(db, paths) {
  const files = [];
  let bytes = 0;
  for (const row of db.prepare("SELECT rel_path, symbols, relations FROM analysis ORDER BY rel_path").iterate()) {
    if (!paths.has(row.rel_path)) continue;
    const symbolsText = typeof row.symbols === "string" ? row.symbols : "[]";
    const relationsText = typeof row.relations === "string" ? row.relations : "[]";
    bytes += symbolsText.length + relationsText.length;
    if (bytes > 64 * 1024 * 1024) throw new Error("Graph metadata exceeds 64 MiB. Activate a smaller project.");
    files.push({
      path: row.rel_path,
      symbols: parseStoredJson(symbolsText, Array.isArray),
      relations: parseStoredJson(relationsText, parsed => Boolean(parsed) && typeof parsed === "object"),
    });
  }
  return files;
}

async function runGraphTool(context, tool, args) {
  const { db, session, allowed, graphAllowed, read } = context;
  const checkGraphFile = graphAllowed ?? allowed;
  const readLines = relPath => {
    try {
      if (!allowed(relPath)) return null;
      return read(relPath).split(/\r?\n/);
    } catch {
      return null;
    }
  };
  const { buildGraph, queryGraphOnGraph } = await import("./code-graph.js");
  const metaRows = db.prepare("SELECT key, value FROM meta WHERE key IN ('symbol_version', 'features')").all();
  const metaValues = new Map(metaRows.map(row => [String(row.key), String(row.value)]));
  const hash = createHash("sha256");
  hash.update(String(metaValues.get("symbol_version") ?? ""));
  hash.update("\u0000");
  hash.update(String(metaValues.get("features") ?? ""));
  hash.update("\u0000");
  const allowedPaths = [];
  const stamped = db.prepare(`
    SELECT f.rel_path, f.size, f.mtime_ns, f.ctime_ns, f.dev, f.ino, f.symbols_state, a.parsed
    FROM analysis a JOIN files f ON f.rel_path = a.rel_path
    ORDER BY f.rel_path
  `).iterate();
  for (const row of stamped) {
    if (!checkGraphFile(row.rel_path)) continue;
    allowedPaths.push(row.rel_path);
    hash.update(row.rel_path);
    hash.update("\u0000");
    hash.update([row.size, row.mtime_ns, row.ctime_ns, row.dev, row.ino, row.symbols_state, row.parsed].join(":"));
    hash.update("\u0000");
  }
  const cacheKey = hash.digest("hex");
  const sessionState = session ?? {};
  const getGraph = () => {
    const cache = sessionState.graphCache;
    if (cache?.key === cacheKey) return cache.graph;
    const graph = buildGraph(loadGraphFiles(db, new Set(allowedPaths)));
    sessionState.graphCache = { key: cacheKey, graph, builds: (cache?.builds ?? 0) + 1 };
    return graph;
  };
  if (tool === "symbol_context") {
    const { runSymbolContext } = await import("./symbol-context.js");
    return runSymbolContext(context, getGraph(), args, {
      labeler: createFileLabeler(db, read),
      renderSourceSlice,
      getAst,
      readLines,
    });
  }
  const buildGraphWith = liveFiles => {
    const stored = new Set(allowedPaths.filter(relPath => !liveFiles.has(relPath)));
    const live = [...liveFiles].filter(([, parsed]) => parsed).map(([relPath, parsed]) => ({ path: relPath, ...parsed }));
    return buildGraph([...loadGraphFiles(db, stored), ...live]);
  };
  if (tool === "project_view") { // not a tool of its own: ProjectIndexManager.withProject asks for it
    const { projectView } = await import("./testing/project.js");
    return args.use(projectView({ ...context, getGraph, buildGraphWith }, getAst));
  }
  if (tool === "changed_symbols") {
    const [{ runChangedSymbols }, { AstIndex }] = await Promise.all([
      import("./changed-symbols.js"),
      import("./ast-index.js"),
    ]);
    return runChangedSymbols({ ...context, getGraph, buildGraphWith }, args, { getAst, AstIndex });
  }
  return queryGraphOnGraph(getGraph(), tool, args, readLines);
}

const SEARCH_FILTER_TOOLS = new Set(["keyword_search", "hybrid_search"]);

export async function runSearch(context, tool, args = {}) {
  const { db, meta, session } = context;
  const features = projectFeatures(meta);
  if ((!features.ast || !features.graph) && session) delete session.graphCache;
  const limit = args.limit ?? DEFAULT_SEARCH_LIMIT;

  if (SEARCH_FILTER_TOOLS.has(tool)) {
    const filters = buildFilters(args, matcher => hasMatchingFile(db, matcher));
    checkIndexedKind(db, filters.kind);
    if (tool === "keyword_search") {
      if (!features.fts) throw new Error("Enable features.fts on project_index refresh.");
      return runKeywordSearch(context, args, filters, limit);
    }
    return runHybridSearch(context, args, features, filters, limit);
  }
  if (tool === "file_outline") {
    const { runFileOutline } = await import("./file-outline.js");
    return runFileOutline(context, args);
  }
  if (tool === "text_search") {
    const { runTextSearch } = await import("./text-search.js");
    return runTextSearch(context, args);
  }
  if (tool === "lsp_lookup") {
    if (!features.lsp) throw new Error("Enable features.lsp on project_index refresh.");
    return runLspLookup(context, args);
  }
  if (!features.ast || (tool !== "get_symbol_source" && !features.graph)) {
    throw new Error("Enable AST and graph indexing for this project.");
  }
  if (tool === "get_symbol_source") {
    return runGetSymbolSource(context, args, isIndexedPathFn(db));
  }
  return runGraphTool(context, tool, args);
}
