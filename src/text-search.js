import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { loadNativeSearch } from "./native-search.js";
import { buildFilters, hasMatchingFile, isTestOrDoc, splitLines } from "./symbol-map.js";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 200;
const QUERY_TIMEOUT_MS = 10000;
const FILE_REGEX_TIMEOUT_MS = 1000;
const MAX_SLOW_FILES = 3;
const SNIPPET_MAX_CHARS = 160;
const MAX_OUTPUT_CHARS = 12000;
const DEFAULT_MAX_SOURCE_BYTES = 256 * 1024;

const VM_MATCH_SCRIPT = new vm.Script(`
  (() => {
    const re = new RegExp(pattern, flags);
    const hits = [];
    const all = lines; // reading a global of the context is slow, so not once per line
    for (let i = 0; i < all.length; i++) {
      const line = all[i];
      re.lastIndex = 0;
      let count = 0;
      let firstCol = -1;
      let m;
      while ((m = re.exec(line)) !== null) {
        if (firstCol < 0) firstCol = m.index;
        count++;
        if (m[0].length === 0) {
          if (re.lastIndex >= line.length) break;
          re.lastIndex++;
        }
      }
      if (count > 0) hits.push({ lineNo: i + 1, count, firstCol });
    }
    return hits;
  })()
`);

function matchPlainLines(lines, needle, ignoreCase) {
  const target = ignoreCase ? needle.toLowerCase() : needle;
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const hay = ignoreCase ? raw.toLowerCase() : raw;
    let pos = 0;
    let count = 0;
    let firstCol = -1;
    while (true) {
      const idx = hay.indexOf(target, pos);
      if (idx < 0) break;
      if (firstCol < 0) firstCol = idx;
      count++;
      pos = idx + target.length;
    }
    if (count > 0) hits.push({ lineNo: i + 1, count, firstCol });
  }
  return hits;
}

/** `at`, or one less where that would cut a character that JavaScript stores as two. */
const wholeAt = (text, at) => (/^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(at - 1, at + 1)) ? at - 1 : at);

function formatSnippet(rawLine, firstCol) {
  const leading = rawLine.length - rawLine.trimStart().length;
  const trimmed = rawLine.trim();
  if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed;
  const col = Math.max(0, firstCol - leading);
  const start = Math.max(0, Math.min(col - 60, trimmed.length - SNIPPET_MAX_CHARS));
  const end = Math.min(trimmed.length, start + SNIPPET_MAX_CHARS);
  // Whole characters, as the search addon counts them.
  const shown = [...trimmed.slice(wholeAt(trimmed, start), wholeAt(trimmed, end))];
  if (start > 0) shown[0] = "\u2026";
  if (end < trimmed.length) shown[shown.length - 1] = "\u2026";
  return shown.join("");
}

function enclosingDeclForLine(decls, lineNo) {
  let best = null;
  let bestSpan = Infinity;
  for (const d of decls) {
    const start = d.line;
    const end = Number.isInteger(d.end_line) && d.end_line >= start ? d.end_line : start;
    if (start <= lineNo && lineNo <= end) {
      const span = end - start;
      if (!best || span < bestSpan || (span === bestSpan && start > best.start)) {
        const qualified = d.container ? `${d.container}.${d.name}` : d.name;
        best = { label: `${qualified} (${start}-${end})`, start };
        bestSpan = span;
      }
    }
  }
  return best ? best.label : "<module>";
}

function stampMatchesRow(rootReal, row) {
  try {
    const fullPath = path.join(rootReal, ...String(row.rel_path).split("/"));
    const stat = fs.lstatSync(fullPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    return Number(row.size) === Number(stat.size) &&
      String(row.mtime_ns) === stat.mtimeNs.toString() &&
      String(row.ctime_ns) === stat.ctimeNs.toString() &&
      String(row.dev) === stat.dev.toString() &&
      String(row.ino) === stat.ino.toString();
  } catch {
    return false;
  }
}

export function runTextSearch({
  db, readLive, rootReal, maxSourceBytes, freshPaths, nameAllowed, session, trusted,
}, args = {}) {
  if (typeof args.pattern !== "string" || !args.pattern.length) {
    throw new Error("pattern must be a non-empty string.");
  }
  const isRegex = args.regex === true;
  const ignoreCase = args.ignore_case === true;
  const limit = args.limit !== undefined && args.limit !== null
    ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(args.limit)))
    : DEFAULT_LIMIT;
  if (args.limit !== undefined && args.limit !== null && (!Number.isInteger(args.limit) || args.limit < 1)) {
    throw new Error("limit must be a positive integer.");
  }

  const filters = buildFilters({ path: args.path, skip_tests: args.skip_tests }, matcher => hasMatchingFile(db, matcher));
  const flags = "g" + (ignoreCase ? "i" : "");
  if (isRegex) {
    try {
      new RegExp(args.pattern, flags);
    } catch (err) {
      const msg = err?.message || args.pattern;
      throw new Error(/^Invalid regular expression/i.test(msg) ? msg : `Invalid regular expression: ${msg}`);
    }
  }

  const fileRows = db.prepare(
    "SELECT rel_path, size, mtime_ns, ctime_ns, dev, ino FROM files ORDER BY rel_path",
  ).all();
  const selectDecls = db.prepare(
    "SELECT name, line, end_line, container FROM symbols WHERE rel_path = ? ORDER BY line, end_line",
  );

  const allowedFiles = fileRows.filter(row => filters.fileAllowed(row.rel_path));
  const codeFiles = [];
  const testDocFiles = [];
  for (const row of allowedFiles) {
    if (isTestOrDoc(row.rel_path)) testDocFiles.push(row);
    else codeFiles.push(row);
  }
  const targetFiles = codeFiles.concat(testDocFiles);

  const deadline = Date.now() + QUERY_TIMEOUT_MS;
  let searchedFiles = 0;
  let tooLargeCount = 0;
  let skippedSlowCount = 0;
  let stoppedEarly = false;
  let totalMatches = 0;
  let shownMatchCount = 0;
  let remainingMatches = 0;
  const remainingFiles = new Set();
  const shownSites = [];

  // The watcher confirmed nothing changed and every target is already cached in memory.
  const warmTrusted = !isRegex && trusted === true && session?.textCache?.map &&
    targetFiles.length > 0 && targetFiles.every(row => session.textCache.map.has(row.rel_path));
  const native = rootReal && !warmTrusted ? loadNativeSearch() : null;
  let nativeResult = null;
  if (native?.textSearch) {
    const maxFileBytes = Number.isFinite(maxSourceBytes)
      ? Math.min(Math.max(1, Math.trunc(maxSourceBytes)), 0xffffffff)
      : DEFAULT_MAX_SOURCE_BYTES;
    const nativeRelPaths = [];
    for (const row of targetFiles) {
      if (typeof nameAllowed === "function") {
        let ok = false;
        try { ok = Boolean(nameAllowed(row.rel_path)); } catch { ok = false; }
        if (!ok) continue;
      }
      nativeRelPaths.push(row.rel_path);
    }
    try {
      const result = native.textSearch({
        root: rootReal,
        relPaths: nativeRelPaths,
        pattern: args.pattern,
        isRegex,
        ignoreCase,
        maxFileBytes,
        snippetMaxChars: SNIPPET_MAX_CHARS,
        deadlineMs: Math.max(1, deadline - Date.now()),
        limit,
      });
      if (result && !result.unsupportedRegex) nativeResult = result;
    } catch {
      // A broken addon must never break the pure-JS fallback.
    }
  }

  const vmContext = isRegex ? vm.createContext({ pattern: args.pattern, flags, lines: [] }) : null;
  const matchJsFile = (row, countSearched) => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { stopped: true };
    const res = readLive(row.rel_path, row);
    if (countSearched) searchedFiles++;
    if (!res.ok) {
      if (res.reason === "too large") tooLargeCount++;
      return { skip: true };
    }
    const lines = splitLines(res.text);
    let fileHits;
    if (isRegex) {
      vmContext.lines = lines;
      try {
        fileHits = VM_MATCH_SCRIPT.runInContext(vmContext, {
          timeout: Math.max(1, Math.min(FILE_REGEX_TIMEOUT_MS, remainingMs)),
        });
      } catch (err) {
        if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out/i.test(String(err?.message))) {
          skippedSlowCount++;
          if (skippedSlowCount >= MAX_SLOW_FILES) return { stopped: true };
          return { skip: true };
        }
        throw err;
      }
    } else {
      fileHits = matchPlainLines(lines, args.pattern, ignoreCase);
    }
    return { res, lines, fileHits };
  };

  if (nativeResult) {
    searchedFiles = Number.isInteger(nativeResult.searchedFiles) ? nativeResult.searchedFiles : targetFiles.length;
    tooLargeCount = Number.isInteger(nativeResult.tooLargeCount) ? nativeResult.tooLargeCount : 0;
    stoppedEarly = Boolean(nativeResult.stoppedEarly);
    const fallbackSet = new Set(Array.isArray(nativeResult.fallbackRelPaths) ? nativeResult.fallbackRelPaths : []);
    const hitsByPath = new Map();
    for (const file of nativeResult.files ?? []) {
      if (!file || typeof file.relPath !== "string") continue;
      const hits = Array.isArray(file.hits) ? file.hits : [];
      const hitTotal = hits.reduce((sum, hit) => sum + (Number.isFinite(hit?.count) ? hit.count : 0), 0);
      const fileTotal = Number.isFinite(file.totalMatches) ? file.totalMatches : hitTotal;
      hitsByPath.set(file.relPath, { hits, totalMatches: fileTotal });
    }
    for (const row of targetFiles) {
      if (fallbackSet.has(row.rel_path)) {
        // Rust does not count delegated fallback files in searchedFiles; JS counts each one it runs.
        const matched = matchJsFile(row, true);
        if (matched.stopped) {
          stoppedEarly = true;
          break;
        }
        if (matched.skip || !matched.fileHits.length) continue;
        let decls = null;
        for (const hit of matched.fileHits) {
          totalMatches += hit.count;
          if (shownSites.length < limit) {
            let declLabel = null;
            if (matched.res.stampMatches) {
              if (decls === null) decls = selectDecls.all(row.rel_path);
              declLabel = decls.length ? enclosingDeclForLine(decls, hit.lineNo) : "<module>";
            }
            shownSites.push({
              filePath: row.rel_path,
              declLabel,
              lineNo: hit.lineNo,
              count: hit.count,
              snippet: formatSnippet(matched.lines[hit.lineNo - 1] ?? "", hit.firstCol),
            });
          } else {
            remainingMatches += hit.count;
            remainingFiles.add(row.rel_path);
          }
        }
        continue;
      }
      const fileEntry = hitsByPath.get(row.rel_path);
      if (!fileEntry) continue;
      const { hits: fileHits, totalMatches: fileTotal } = fileEntry;
      if (!fileHits.length && fileTotal <= 0) continue;
      let stampKnown = false;
      let stampMatches = false;
      let decls = null;
      let countedFromHits = 0;
      for (const hit of fileHits) {
        const count = Number.isFinite(hit?.count) ? hit.count : 0;
        countedFromHits += count;
        totalMatches += count;
        if (shownSites.length < limit) {
          if (!stampKnown) {
            stampKnown = true;
            stampMatches = stampMatchesRow(rootReal, row);
            if (!stampMatches) freshPaths?.add(row.rel_path);
          }
          let declLabel = null;
          if (stampMatches) {
            if (decls === null) decls = selectDecls.all(row.rel_path);
            declLabel = decls.length ? enclosingDeclForLine(decls, hit.lineNo) : "<module>";
          }
          shownSites.push({
            filePath: row.rel_path,
            declLabel,
            lineNo: hit.lineNo,
            count,
            snippet: hit.snippet,
          });
        } else {
          remainingMatches += count;
          remainingFiles.add(row.rel_path);
        }
      }
      const remainder = Math.max(0, fileTotal - countedFromHits);
      if (remainder > 0) {
        totalMatches += remainder;
        remainingMatches += remainder;
        remainingFiles.add(row.rel_path);
      }
    }
  } else {
    for (const row of targetFiles) {
      const matched = matchJsFile(row, true);
      if (matched.stopped) {
        stoppedEarly = true;
        break;
      }
      if (matched.skip || !matched.fileHits.length) continue;
      const { res, lines, fileHits } = matched;
      let decls = null;
      for (const hit of fileHits) {
        totalMatches += hit.count;
        if (shownSites.length < limit) {
          let declLabel = null;
          if (res.stampMatches) {
            if (decls === null) decls = selectDecls.all(row.rel_path);
            declLabel = decls.length ? enclosingDeclForLine(decls, hit.lineNo) : "<module>";
          }
          shownSites.push({
            filePath: row.rel_path,
            declLabel,
            lineNo: hit.lineNo,
            count: hit.count,
            snippet: formatSnippet(lines[hit.lineNo - 1] ?? "", hit.firstCol),
          });
        } else {
          remainingMatches += hit.count;
          remainingFiles.add(row.rel_path);
        }
      }
    }
  }

  const notSearched = targetFiles.length - searchedFiles;
  const outputLines = [];
  const footerReserve = 280;
  const maxBodyChars = MAX_OUTPUT_CHARS - footerReserve;

  if (!totalMatches) {
    outputLines.push(`No matches for "${args.pattern}".`);
  } else {
    let usedChars = 0;
    let lastFile = null;
    let lastDecl = null;
    let budgetFull = false;

    for (const site of shownSites) {
      if (budgetFull) {
        remainingMatches += site.count;
        remainingFiles.add(site.filePath);
        continue;
      }
      const pending = [];
      if (site.filePath !== lastFile) {
        pending.push(site.filePath);
        lastDecl = null;
      }
      const declKey = site.declLabel ?? "";
      if (declKey && declKey !== lastDecl) {
        pending.push(`  ${declKey}`);
      }
      const linePrefix = declKey ? "    " : "  ";
      pending.push(`${linePrefix}${site.lineNo}: ${site.snippet}`);

      const addedChars = (outputLines.length ? 1 : 0) + pending.join("\n").length;
      if (usedChars + addedChars > maxBodyChars && outputLines.length > 0) {
        budgetFull = true;
        remainingMatches += site.count;
        remainingFiles.add(site.filePath);
        continue;
      }
      for (const l of pending) outputLines.push(l);
      usedChars += addedChars;
      lastFile = site.filePath;
      lastDecl = declKey;
      shownMatchCount += site.count;
    }
  }

  const notes = [];
  if (remainingMatches > 0) {
    notes.push(
      `showing ${shownMatchCount} of ${totalMatches} matches (${remainingMatches} more in ${remainingFiles.size} ${remainingFiles.size === 1 ? "file" : "files"})`,
    );
  }
  if (tooLargeCount > 0) {
    notes.push(`${tooLargeCount} ${tooLargeCount === 1 ? "file" : "files"} too large to read`);
  }
  if (skippedSlowCount > 0) {
    notes.push(`${skippedSlowCount} ${skippedSlowCount === 1 ? "file" : "files"} skipped: pattern too slow`);
  }
  if (stoppedEarly) {
    if (notSearched > 0) {
      notes.push(`${notSearched} ${notSearched === 1 ? "file" : "files"} not searched; narrow with path`);
    } else {
      notes.push("search stopped early at the timeout; narrow with path");
    }
  }
  const footer = notes.length ? `[agent-hub: ${notes.join("; ")}]` : "";
  const body = outputLines.join("\n");
  return footer ? (body ? `${body}\n${footer}` : footer) : body;
}
