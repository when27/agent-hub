#!/usr/bin/env node
// Compare nearest-vector recall and retrieval latency, without refreshing a project
// or changing its stored topology. Model loading and inference are timed separately.
import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { PROJECT_INDEX_LIMITS, indexDatabasePath } from "../src/project-index.js";
import { Hnsw } from "../src/hnsw.js";
import { EMBEDDING_MODEL, embedTexts, releaseEmbeddings } from "../src/local-embeddings.js";

const root = realpathSync.native(process.argv[2] || ".");
const db = new DatabaseSync(indexDatabasePath(root), { readOnly: true });
let items;
try {
  const select = "SELECT vector FROM vectors WHERE model = ? AND dim = 384 ORDER BY rel_path, kind, chunk_index";
  const maxVectors = PROJECT_INDEX_LIMITS.MAX_TOTAL_VECTORS;
  const rows = Number.isFinite(maxVectors)
    ? db.prepare(select + " LIMIT ?").all(EMBEDDING_MODEL, maxVectors)
    : db.prepare(select).all(EMBEDDING_MODEL);
  items = rows.map(({vector}, id) => ({id, vector:new Float32Array(vector.slice().buffer)}));
} finally {
  db.close();
}
if (items.length < 5) throw new Error("Activate the project with embeddings enabled and index at least five vectors first.");

const prompts = [
  "worker process management", "save an index to disk", "semantic search", "rank symbols",
  "find project files", "authenticate the user", "language service references", "read workspace files",
  "agent tools", "running tests", "settings management", "tokenizer inference", "git ignore rules",
  "database path", "chat history", "read only mode", "file permissions", "launch a helper",
  "execution time limit", "ask a panel",
];
const start = performance.now();
const queries = await embedTexts(prompts).finally(releaseEmbeddings);
const building = performance.now();
const graph = new Hnsw(items);
const buildMs = performance.now() - building;
const graphTimes = [];
const exactTimes = [];
let hits = 0;
for (let pass = 0; pass < 5; pass++) {
  for (const query of queries) {
    const time = performance.now();
    const exact = items.map(({id}) => ({id, score:graph.score(query, id)}))
      .sort((a,b) => b.score - a.score).slice(0,5);
    const middle = performance.now();
    const nearest = graph.candidates(query,5).slice(0,5);
    const end = performance.now();
    if (pass === 0) {
      const ids = new Set(nearest.map(item => item.id));
      hits += exact.filter(row => ids.has(row.id)).length;
    } else {
      exactTimes.push(middle - time);
      graphTimes.push(end - middle);
    }
  }
}
function median(times) {
  times.sort((a,b) => a-b);
  return (times[times.length/2] + times[times.length/2-1]) / 2;
}
console.log(JSON.stringify({
  vectors:items.length, queries:queries.length, recallAt5:hits/(5 * queries.length),
  modelAndQueryBatchMs:building-start, buildMs,
  exactMedianMs:median(exactTimes), hnswMedianMs:median(graphTimes),
}, null, 2));
