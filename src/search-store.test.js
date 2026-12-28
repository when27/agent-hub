import test from "node:test";
import assert from "node:assert/strict";
import { vectorGraph } from "./hnsw.js";
import { fuse, lexicalMatches, passageTokens, queryTokens, searchSchema, storeAnalysis } from "./search-store.js";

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
  assert.equal(vectorGraph(db, items, "auto", true), null);
  assert.equal(vectorGraph(db, new Array(49999).fill(items[0]), "auto", true), null);
  const graph = vectorGraph(db, items, "on", true);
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

test("passageTokens clamps zero and negative section lines before reading lines", () => {
  const text = "first\nsecond\nthird";
  const passages = sections => passageTokens("x.js", text, sections)
    .map(({ startLine, endLine, words }) => ({ startLine, endLine, words }));
  const reference = passages([{ startLine: 1, endLine: 2 }]);
  assert.equal(reference[0].words.split(" ").length, 4);

  assert.deepEqual(passages([{ startLine: 0, endLine: 2 }]), [
    { startLine: 0, endLine: 2, words: reference[0].words },
  ]);
  assert.deepEqual(passages([{ startLine: -1, endLine: 2 }]), [
    { startLine: 0, endLine: 2, words: reference[0].words },
  ]);
  const emptyWords = passageTokens("x.js", "", undefined)[0].words;
  assert.deepEqual(passages([{ startLine: 1, endLine: -1 }]), [
    { startLine: 1, endLine: 0, words: emptyWords },
  ]);
});

test("keyword strength is the share of query words the passage contains", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);");
  searchSchema(db);
  for (const [relPath, body] of [
    ["full.txt", "alpha beta gamma delta"],
    ["partial.txt", "alpha beta"],
    ["camel.txt", "refreshWorkerPool"],
    ["split.txt", "alpha beta"],
  ]) {
    db.prepare("INSERT INTO files(rel_path) VALUES(?)").run(relPath);
    storeAnalysis(db, [{ relPath, symbolUpdate: true, parsed: true, symbols: [], relations: [],
      passages: passageTokens(relPath, body) }]);
  }
  const strengths = (query, { withStrength = true } = {}) => Object.fromEntries(
    lexicalMatches(db, query, () => true, 100, { withStrength }).map(hit => [hit.path, hit.strength]));
  assert.equal(strengths("alpha beta gamma delta")["full.txt"], 1);
  assert.equal(strengths("alpha beta gamma delta")["partial.txt"], 0.5);
  assert.equal(strengths("refresh worker pool")["camel.txt"], 1);
  assert.equal(strengths("refreshWorkerPool")["camel.txt"], 1);
  assert.equal(strengths("alphaBeta")["split.txt"], 2 / 3);
  assert.equal(strengths("alpha", { withStrength: false })["full.txt"], undefined);
});

test("rank fusion rewards independent evidence and counts repeated paths once", () => {
  const shared = { path:"shared" };
  const results = fuse({ a:[{path:"single"},shared,shared], b:[shared] });
  assert.equal(results[0].path,"shared");
  assert.deepEqual(results[0].sources,["a","b"]);
});

test("fuse multiplies each list's contribution by its hit strength", () => {
  const results = fuse({
    bm25: [{ path: "passage.js", startLine: 1, endLine: 5 }],
    symbol: [{ path: "name.js", startLine: 1, endLine: 1, strength: 0.5 }],
  });
  assert.equal(results[0].path, "passage.js");
  assert.ok(Math.abs(results[0].score - 1 / 61) < 1e-12);
  assert.ok(Math.abs(results[1].score - 0.5 / 61) < 1e-12);
  const defaultStrength = fuse({ symbol: [{ path: "name.js", startLine: 1, endLine: 1 }] });
  assert.ok(Math.abs(defaultStrength[0].score - 1 / 61) < 1e-12);
});

test("fuse keeps the strongest contribution when one ranker lists a path twice", () => {
  const results = fuse({
    symbol: [
      { path: "a.js", startLine: 1, endLine: 20, strength: 0.4 },
      { path: "a.js", startLine: 5, endLine: 10, strength: 1 },
    ],
  });
  assert.equal(results.length, 1);
  assert.ok(Math.abs(results[0].score - 1 / 62) < 1e-12);
});

test("fuse merges overlapping ranges, shows the narrowest range of at least 3 lines and counts each ranker once", () => {
  const results = fuse({
    bm25: [{path:"a.js", startLine:10, endLine:50}],
    symbol: [{path:"a.js", startLine:20, endLine:21}],
    semantic: [{path:"a.js", startLine:20, endLine:40}, {path:"a.js", startLine:15, endLine:45}],
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].startLine, 20);
  assert.equal(results[0].endLine, 40);
  assert.deepEqual(results[0].sources, ["bm25", "symbol", "semantic"]);
  assert.ok(Math.abs(results[0].score - 3 / 61) < 1e-12);

  const exact = fuse({
    bm25: [{path:"b.js", startLine:10, endLine:50}],
    symbol: [{path:"b.js", startLine:10, endLine:12}],
  });
  assert.equal(exact[0].startLine, 10);
  assert.equal(exact[0].endLine, 12);
});

test("fuse caps results at two per file and keeps hits without ranges fused by path", () => {
  const capped = fuse({
    bm25: [
      {path:"big.js", startLine:1, endLine:5},
      {path:"big.js", startLine:20, endLine:25},
      {path:"big.js", startLine:40, endLine:45},
      {path:"other.js", startLine:1, endLine:5},
    ],
  });
  assert.deepEqual(capped.filter(hit => hit.path === "big.js").map(hit => [hit.startLine, hit.endLine]),
    [[1, 5], [20, 25]]);

  const plain = fuse({
    a: [{path:"plain.js"}, {path:"ranged.js", startLine:1, endLine:6}],
    b: [{path:"plain.js"}, {path:"ranged.js", startLine:4, endLine:8}],
  });
  const plainHit = plain.find(hit => hit.path === "plain.js");
  assert.deepEqual(plainHit.sources, ["a", "b"]);
  assert.equal(plainHit.startLine, undefined);
  assert.equal(plain.find(hit => hit.path === "ranged.js").startLine, 4);
  assert.equal(plain.find(hit => hit.path === "ranged.js").endLine, 8);
});

test("fuse does not let a wide range bridge separate hits and prefers a well-ranked range over a short low-ranked one", () => {
  const bridged = fuse({
    bm25: [
      {path:"big.js", startLine:10, endLine:15},
      {path:"big.js", startLine:80, endLine:85},
    ],
    symbol: [{path:"big.js", startLine:1, endLine:200}],
  });
  assert.equal(bridged.length, 2);
  assert.deepEqual([bridged[0].startLine, bridged[0].endLine], [10, 15]);
  assert.deepEqual(bridged[0].sources, ["bm25", "symbol"]);
  assert.deepEqual([bridged[1].startLine, bridged[1].endLine], [80, 85]);
  assert.deepEqual(bridged[1].sources, ["bm25"]);

  const lowHits = Array.from({ length: 10 }, (_, i) =>
    ({path:`other${i}.js`, startLine:1, endLine:5}));
  lowHits.push({path:"a.js", startLine:15, endLine:17});
  const ranked = fuse({
    bm25: [{path:"a.js", startLine:10, endLine:19}],
    semantic: lowHits,
  });
  const target = ranked.find(hit => hit.path === "a.js");
  assert.deepEqual([target.startLine, target.endLine], [10, 19]);
});

test("fuse compares overlap with each cluster's first narrowest range only", () => {
  const results = fuse({
    bm25: [
      {path:"big.js", startLine:10, endLine:15},
      {path:"big.js", startLine:150, endLine:400},
    ],
    semantic: [{path:"big.js", startLine:1, endLine:200}],
  });
  assert.equal(results.length, 2);
  assert.deepEqual([results[0].startLine, results[0].endLine], [10, 15]);
  assert.deepEqual([results[1].startLine, results[1].endLine], [150, 400]);
  assert.deepEqual(results[1].sources, ["bm25"]);
});

test("fuse demotes tests and docs unless the query mentions them", () => {
  const paths = ["src/a.test.js", "src/b.spec.js", "test/c.js", "docs/d.js", "notes.md"];
  for (const path of paths) {
    const demoted = fuse({ a: [{path, startLine:1, endLine:5}] }, { query: "search" });
    const kept = fuse({ a: [{path, startLine:1, endLine:5}] }, { query: "update tests and docs" });
    assert.ok(Math.abs(demoted[0].score - (1 / 61) * 0.6) < 1e-12, path);
    assert.ok(Math.abs(kept[0].score - 1 / 61) < 1e-12, path);
  }
  const ordinary = fuse({ a: [{path:"src/a.js", startLine:1, endLine:5}] }, { query: "search" });
  assert.ok(Math.abs(ordinary[0].score - 1 / 61) < 1e-12);
});

test("queryTokens drops stop words unless the query is made only of them", () => {
  assert.deepEqual(queryTokens("How are the search rankings?"), ["search", "rankings"]);
  assert.deepEqual(queryTokens("how are the"), ["how", "are", "the"]);
  assert.deepEqual(queryTokens("!!!"), []);
  assert.deepEqual(queryTokens("Date.now"), ["Date", "now"]);
  assert.deepEqual(queryTokens("Array.from"), ["Array", "from"]);
  assert.deepEqual(queryTokens("Promise.all"), ["Promise", "all"]);
  assert.deepEqual(queryTokens("a.js"), ["a", "js"]);
  assert.deepEqual(queryTokens("up.sql"), ["up", "sql"]);
  assert.deepEqual(queryTokens("the alpha"), ["the", "alpha"]);
  assert.deepEqual(queryTokens("Date.now value"), ["Date", "now", "value"]);
});

test("stop-word filters keep BM25 queries useful and stop-word-only queries search their original terms", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);");
  searchSchema(db);
  for (const [relPath, body] of [["a.js", "alpha the"], ["b.js", "the beta"], ["c.js", "how"]]) {
    db.prepare("INSERT INTO files(rel_path) VALUES(?)").run(relPath);
    storeAnalysis(db, [{ relPath, symbolUpdate:true, parsed:true,
      symbols:[], relations:[], passages:passageTokens(relPath, body) }]);
  }
  const paths = query => lexicalMatches(db, query, () => true).map(hit => hit.path).sort();
  assert.deepEqual(paths("the alpha"), ["a.js", "b.js"]);
  assert.deepEqual(paths("what is the alpha"), ["a.js"]);
  assert.deepEqual(paths("how are the"), ["a.js", "b.js", "c.js"]);
  assert.deepEqual(paths("how are"), ["c.js"]);
});

test("queryTokens and lexicalMatches keep stop-word tokens that belong to dotted names", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);");
  searchSchema(db);
  for (const [relPath, body] of [
    ["one.txt", "now"], ["two.txt", "from"], ["three.md", "all"], ["four.md", "a"], ["five.md", "up"],
  ]) {
    db.prepare("INSERT INTO files(rel_path) VALUES(?)").run(relPath);
    storeAnalysis(db, [{ relPath, symbolUpdate:true, parsed:true,
      symbols:[], relations:[], passages:passageTokens(relPath, body) }]);
  }
  const paths = query => lexicalMatches(db, query, () => true).map(hit => hit.path).sort();
  assert.deepEqual(paths("Date.now"), ["one.txt"]);
  assert.deepEqual(paths("Array.from"), ["two.txt"]);
  assert.deepEqual(paths("Promise.all"), ["three.md"]);
  assert.deepEqual(paths("a.js"), ["four.md"]);
  assert.deepEqual(paths("up.sql"), ["five.md"]);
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

test("new terms tables use the ascii tokenizer and old unicode61 tables keep matching", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const oldTerms = "CREATE VIRTUAL TABLE terms USING fts5(words, content='', contentless_delete=1)";
  const makeDb = old => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);");
    if (old) {
      db.exec(`
        CREATE TABLE passages (
          id INTEGER PRIMARY KEY, rel_path TEXT NOT NULL REFERENCES files(rel_path) ON DELETE CASCADE,
          first_line INTEGER NOT NULL, last_line INTEGER NOT NULL
        );
        CREATE INDEX passages_path ON passages(rel_path);
        ${oldTerms};
        CREATE TRIGGER forget_terms AFTER DELETE ON passages BEGIN
          DELETE FROM terms WHERE rowid = old.id;
        END;
      `);
    }
    searchSchema(db);
    return db;
  };
  const oldDb = makeDb(true);
  const freshDb = makeDb(false);
  assert.doesNotMatch(
    oldDb.prepare("SELECT sql FROM sqlite_master WHERE name = 'terms'").get().sql,
    /tokenize='ascii'/,
  );
  assert.match(
    freshDb.prepare("SELECT sql FROM sqlite_master WHERE name = 'terms'").get().sql,
    /tokenize='ascii'/,
  );
  for (const [relPath, body] of [
    ["a.js", "const refreshWorkerPool = 'alpha beta';"],
    ["b.md", "Alpha Beta gamma"],
  ]) {
    for (const db of [oldDb, freshDb]) {
      db.prepare("INSERT INTO files(rel_path) VALUES(?)").run(relPath);
      storeAnalysis(db, [{ relPath, symbolUpdate: true, parsed: true, symbols: [], relations: [],
        passages: passageTokens(relPath, body) }]);
    }
  }
  for (const query of ["refreshWorkerPool", "refresh worker pool", "alpha beta", "gamma"]) {
    const results = db => lexicalMatches(db, query, () => true, 100, { withStrength: true });
    assert.deepEqual(results(freshDb), results(oldDb), query);
  }
});
