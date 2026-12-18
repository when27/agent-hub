#!/usr/bin/env node
// Score how often each search tool points at the right lines, on labelled queries about this repo.
// Usage: node bin/benchmark-relevance.js [queries.json]
// It goes through the same code as the MCP tools and keeps its own index in local/bench, so the index
// your apps use is never touched. The first run builds that index, which takes about a minute.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createProjectIndex, formatSemanticResult, indexDatabasePath } from "../src/project-index.js";
import { declarationAfterComment } from "../src/symbol-map.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stateBase = join(root, "local", "bench");
const queryFile = process.argv[2] ?? join(root, "bin", "benchmark-relevance.json");
const queries = JSON.parse(readFileSync(queryFile, "utf8"));
const depth = 20;

const index = createProjectIndex({ root, stateBase });
const activated = await index.activate(".", { embeddings: true });
if (activated.error) throw new Error(activated.error);

const db = new DatabaseSync(indexDatabasePath(root, { stateBase }), { readOnly: true });
const declaration = db.prepare(
  "SELECT line, end_line FROM symbols WHERE rel_path = ? AND name = ? ORDER BY end_line - line DESC LIMIT 1");
const declarations = db.prepare("SELECT name, line, end_line FROM symbols WHERE rel_path = ? ORDER BY line, end_line");
const fileLines = new Map();
const linesFor = relPath => {
  if (!fileLines.has(relPath)) fileLines.set(relPath, readFileSync(join(root, relPath), "utf8").split(/\r?\n/));
  return fileLines.get(relPath);
};
const targets = queries.map(({ query, path, symbol }) => {
  const row = declaration.get(path, symbol);
  if (!row) throw new Error(`The benchmark target ${symbol} is no longer in ${path}. Update ${queryFile}.`);
  const last = row.end_line ?? row.line;
  const lines = linesFor(path);
  const decls = declarations.all(path);
  let first = row.line;
  for (let start = first - 1; start >= 1; start -= 1) {
    if (!String(lines[start - 1] ?? "").trim()) break;
    const commentDecl = declarationAfterComment(decls, lines, path, start, first - 1);
    if (!commentDecl || commentDecl.name !== symbol || commentDecl.line !== row.line ||
        (commentDecl.end_line ?? commentDecl.line) !== last) break;
    first = start;
  }
  return { query, path, first, last };
});
db.close();

/** Read "path:start-end" from each result line, with or without a score in front. */
function parseHits(text) {
  return text.split("\n").flatMap(line => {
    const match = line.match(/^(?:-?\d+\.\d+\s+)?([^\s:[][^:]*):(\d+)(?:-(\d+))?/);
    if (match?.[1].startsWith("bin/benchmark-relevance")) return []; // these files hold the queries themselves
    return match ? [{ path: match[1], first: Number(match[2]), last: Number(match[3] ?? match[2]) }] : [];
  });
}

const tools = {
  hybrid_search: query => index.advanced("hybrid_search", { query, limit: depth }),
  keyword_search: query => index.advanced("keyword_search", { query, limit: depth }),
  semantic_search: async query => formatSemanticResult(await index.semanticSearch({ query, limit: depth })),
};

const percent = count => `${Math.round(100 * count / targets.length)}%`;
const report = [];
for (const [tool, search] of Object.entries(tools)) {
  let fileTop5 = 0;
  let linesTop1 = 0;
  let linesTop5 = 0;
  let linesTop20 = 0;
  let chars = 0;
  for (const target of targets) {
    const text = await search(target.query);
    chars += text.length;
    const hits = parseHits(text);
    const rank = hits.findIndex(hit =>
      hit.path === target.path && hit.first <= target.last && hit.last >= target.first);
    if (hits.slice(0, 5).some(hit => hit.path === target.path)) fileTop5 += 1;
    if (rank === 0) linesTop1 += 1;
    if (rank >= 0 && rank < 5) linesTop5 += 1;
    if (rank >= 0) linesTop20 += 1;
  }
  report.push({
    tool, "file in top 5": percent(fileTop5), "lines first": percent(linesTop1), "lines in top 5": percent(linesTop5),
    "lines in top 20": percent(linesTop20), "chars per answer": Math.round(chars / targets.length),
  });
}
await index.close();
console.table(report);
