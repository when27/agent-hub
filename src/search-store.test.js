import test from "node:test";
import assert from "node:assert/strict";
import { vectorGraph } from "./hnsw.js";
import { fuse, lexicalMatches, passageTokens, searchSchema, storeAnalysis } from "./search-store.js";

test("HNSW restores topology, approximates cosine search and invalidates changed vectors", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  searchSchema(db);
  let seed = 842;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const unit = () => {
    const values = Float32Array.from({ length: 32 }, () => random() - 0.5);
    const norm = Math.hypot(...values);
    return values.map(value => value / norm);
  };
  const items = Array.from({ length: 640 }, (_, id) => ({ id, vector: unit(), dim: 32 }));
  assert.equal(vectorGraph(db, items, "off", true), null);
  assert.equal(vectorGraph(db, items.slice(0, 100), "auto", true), null);
  const graph = vectorGraph(db, items, "auto", true);
  const persisted = vectorGraph(db, items, "on", false);
  assert.deepEqual(graph.links, persisted.links);
  assert.ok(graph.links.some(neighbors => neighbors.length > 1));
  let correct = 0;
  for (let i = 0; i < 20; i++) {
    const q = unit();
    const exact = items.map(({id}) => ({id, score: graph.score(q,id)})).sort((a,b) => b.score - a.score).slice(0, 5);
    const near = new Set(persisted.candidates(q, 5).slice(0,5).map(item => item.id));
    correct += exact.filter(hit => near.has(hit.id)).length;
  }
  t.diagnostic("Top-5 recall on 20 seeded synthetic queries: " + correct + "/100");
  assert.ok(correct >= 90);
  const key = () => db.prepare("SELECT fingerprint FROM vector_graph").get().fingerprint;
  const before = key();
  items[0].vector = unit();
  vectorGraph(db, items, "on", true);
  assert.notEqual(key(), before);
});

test("contentless BM25 handles compounds, filtering, replacement and deletion", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0); INSERT INTO files(rel_path) VALUES('x.js')");
  searchSchema(db);
  const save = body => storeAnalysis(db, [{ relPath: "x.js", symbolUpdate:true, parsed:true,
    symbols:[], relations:[], passages:passageTokens("x.js", body) }]);
  const find = query => lexicalMatches(db, query, () => true);
  save("const refreshWorkerPool = true");
  assert.equal(find("worker")[0].path, "x.js");
  assert.equal(find("refreshWorkerPool").length, 1);
  assert.equal(db.prepare("SELECT words FROM terms").get().words, null);
  assert.equal(lexicalMatches(db,"worker", () => false).length,0);
  save("replacement");
  assert.equal(find("worker").length,0);
  assert.equal(find("replacement").length,1);
  db.exec("DELETE FROM files");
  assert.equal(find("replacement").length,0);
  assert.equal(db.prepare("SELECT count(*) n FROM terms").get().n, 0);
});

test("rank fusion rewards independent evidence and counts repeated paths once", () => {
  const shared = { path:"shared" };
  const results = fuse({ a:[{path:"single"},shared,shared], b:[shared] });
  assert.equal(results[0].path,"shared");
  assert.deepEqual(results[0].sources,["a","b"]);
});

test("storeAnalysis sets files.truncated when embedLimited is true without symbolUpdate", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0); INSERT INTO files(rel_path) VALUES('x.js')");
  searchSchema(db);
  storeAnalysis(db, [{ relPath: "x.js", symbolUpdate: false, embedLimited: true }]);
  assert.equal(db.prepare("SELECT truncated FROM files WHERE rel_path = 'x.js'").get().truncated, 1);
});
