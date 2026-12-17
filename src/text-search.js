import vm from "node:vm";
import { buildFilters, hasMatchingFile, isTestOrDoc, splitLines } from "./symbol-map.js";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 200;
const QUERY_TIMEOUT_MS = 10000;
const FILE_REGEX_TIMEOUT_MS = 1000;
const MAX_SLOW_FILES = 3;
const SNIPPET_MAX_CHARS = 160;
const MAX_OUTPUT_CHARS = 12000;

const VM_MATCH_SCRIPT = new vm.Script(`
  (() => {
    const re = new RegExp(pattern, flags);
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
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

function formatSnippet(rawLine, firstCol) {
  const leading = rawLine.length - rawLine.trimStart().length;
  const trimmed = rawLine.trim();
  if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed;
  const col = Math.max(0, firstCol - leading);
  const start = Math.max(0, Math.min(col - 60, trimmed.length - SNIPPET_MAX_CHARS));
  const end = Math.min(trimmed.length, start + SNIPPET_MAX_CHARS);
  let slice = trimmed.slice(start, end);
  if (start > 0) slice = "\u2026" + slice.slice(1);
  if (end < trimmed.length) slice = slice.slice(0, -1) + "\u2026";
  return slice;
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

export function runTextSearch({ db, readLive }, args = {}) {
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
  let vmContext = null;
  if (isRegex) {
    try {
      new RegExp(args.pattern, flags);
    } catch (err) {
      const msg = err?.message || args.pattern;
      throw new Error(/^Invalid regular expression/i.test(msg) ? msg : `Invalid regular expression: ${msg}`);
    }
    vmContext = vm.createContext({ pattern: args.pattern, flags, lines: [] });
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

  for (const row of targetFiles) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      stoppedEarly = true;
      break;
    }
    const res = readLive(row.rel_path, row);
    searchedFiles++;
    if (!res.ok) {
      if (res.reason === "too large") tooLargeCount++;
      continue;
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
          if (skippedSlowCount >= MAX_SLOW_FILES) {
            stoppedEarly = true;
            break;
          }
          continue;
        }
        throw err;
      }
    } else {
      fileHits = matchPlainLines(lines, args.pattern, ignoreCase);
    }

    if (!fileHits.length) continue;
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
  if (stoppedEarly && notSearched > 0) {
    notes.push(`${notSearched} ${notSearched === 1 ? "file" : "files"} not searched; narrow with path`);
  }
  const footer = notes.length ? `[agent-hub: ${notes.join("; ")}]` : "";
  const body = outputLines.join("\n");
  return footer ? (body ? `${body}\n${footer}` : footer) : body;
}
