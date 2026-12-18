import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { PROJECT_INDEX_LIMITS, indexDatabasePath } from "./project-index.js";
import { createFileLabeler, renderHitSource, runSearch, withMeaningStrength } from "./advanced-search.js";
import { passageTokens, searchSchema, storeAnalysis } from "./search-store.js";
import { applyParameterAliases } from "./workspace-tools.js";

test("late files remain visible to hybrid, AST and LSP searches", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE files(rel_path TEXT PRIMARY KEY);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5001)
      INSERT INTO files SELECT i || '.md' FROM n;
    INSERT INTO files VALUES('entry.js'), ('z.js');
    CREATE TABLE analysis AS SELECT rel_path, '[]' AS symbols, '[]' AS relations FROM files;
    UPDATE analysis SET symbols='[{"name":"lateTarget"}]' WHERE rel_path='z.js';
    CREATE TABLE symbols AS SELECT files.rel_path, 'late' AS name, 'function' AS kind, 1 AS line, 1 AS column, 3 AS end_line, NULL AS container
      FROM files CROSS JOIN (SELECT * FROM files LIMIT 10);
    INSERT INTO symbols(rel_path,name,kind,line,column,end_line,container) VALUES('z.js','lateTarget','function',1,1,3,NULL);
  `);
  const ctx = {
    db, meta: new Map([["features", '{"fts":false,"lsp":true}']]),
    allowed: () => true, read: () => "function lateTarget() {}",
    session: {
      ast: { analyze: async () => ({ symbols: [{ name: "lateTarget", line: 1 }] }) },
      lsp: { query: async docs => [...docs.keys()] },
    },
  };
  assert.match(await runSearch(ctx, "hybrid_search", { query: "lateTarget" }), /^z\.js:1/);
  assert.match(await runSearch(ctx, "get_symbol_source", { symbol: "lateTarget" }), /^z\.js:1/);
  assert.match(await runSearch(ctx, "lsp_lookup", { path: "entry.js" }), /z\.js/);
  ctx.allowed = file => file !== "z.js";
  assert.doesNotMatch(await runSearch(ctx, "hybrid_search", { query: "lateTarget" }), /z\.js/);
});

async function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-search-"));
  const root = path.join(base, "workspace");
  const project = path.join(root, "one");
  fs.mkdirSync(project, {recursive:true});
  fs.mkdirSync(path.join(root, "two"));
  const write = (name, text) => {
    const filePath = path.join(project, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  };
  write("lib.ts", "export function identity<T>(value: T): T {\n  return value;\n}\nexport function other() {}");
  write("main.ts", "import { identity } from './lib';\nexport function run() {\n  return identity(42);\n}");
  write("ignored.ts", "export function hiddenMarker() {}");
  write(".gitignore", "ignored.ts\n");
  const embeddings = { EMBEDDING_MODEL: "fixture", embedTexts: async texts =>
    texts.map(text => new Float32Array(text.includes("identity") ? [1,0] : [0,1])) };
  const clients = [];
  const connect = async (helper = false, config) => {
    const hub = await createHubServer({
      env: helper ? {AGENT_HUB_DEPTH:"1", AGENT_HUB_WORKSPACE_ROOT:project} : {},
      cwd:root, stateBase:base, registerAgentTools:()=>{}, embeddings, staleMs:60000,
      config: config ?? (helper ? { helperTools: "all" } : undefined),
    });
    const [a,b] = InMemoryTransport.createLinkedPair();
    const client = new Client({name:"search-tests", version:"1"});
    await Promise.all([hub.server.connect(a),client.connect(b)]);
    clients.push({hub,client});
    const call = async (name, args, fail=false) => {
      const result = await client.callTool({name,arguments:args});
      const text = result.content[0].text;
      assert.equal(Boolean(result.isError),fail,name + " " + text);
      return text;
    };
    call.client = client;
    return call;
  };
  t.after(async () => {
    for (const {hub,client} of clients.reverse()) {
      await hub.closeWorkspace();
      await client.close();
      await hub.server.close();
    }
    fs.rmSync(base,{recursive:true,force:true});
  });
  return { connect, write, dbPath:indexDatabasePath(project,{stateBase:base}) };
}

test("MCP keyword, hybrid, HNSW, LSP, opt-outs, stale metadata and switching", async t => {
  const {connect,write,dbPath} = await fixture(t);
  const call = await connect();
  await call("keyword_search",{query:"identity"},true);
  await call("project_index",{action:"activate",path:"one",embeddings:true,features:{ast:false,lsp:true,hnsw:"on"}});
  const position = {path:"main.ts", line:3, column:12, kind:"definition"};
  assert.match(await call("lsp_lookup",position),/lib.ts:1:17/);
  await call("lsp_lookup",{...position,path:"../lib.ts"},true);
  await call("lsp_lookup",{...position,path:"ignored.ts"},true);
  assert.match(await call("keyword_search",{query:"identity"}),/lib.ts/);
  assert.match(await call("hybrid_search",{query:"identity"}),/^lib\.ts:1-4  other\(\)/m);
  const {DatabaseSync} = await import("node:sqlite");
  const db = new DatabaseSync(dbPath,{readOnly:true});
  try {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM vector_graph").get().n,1);
  } finally { db.close(); }
  const helper = await connect(true);
  assert.match(await helper("keyword_search",{query:"identity"}),/lib.ts/);
  write("lib.ts","export function changed() {}");
  const [staleResults, staleNote] = (await helper("keyword_search",{query:"identity"})).split("\n[agent-hub: ");
  assert.doesNotMatch(staleResults,/lib.ts/);
  assert.match(staleNote,/1 changed.*check directly: lib\.ts\]$/);
  await call("project_index",{action:"refresh",features:{fts:false,lsp:false}});
  await call("keyword_search",{query:"identity"},true);
  await call("lsp_lookup",position,true);
  await call("project_index",{action:"activate",path:"two"});
  assert.doesNotMatch(await call("hybrid_search",{query:"identity"}),/lib.ts/);
  const status = await call("project_index",{action:"activate",path:"one"});
  assert.match(status,/"fts":false/);
  await call("project_index",{action:"refresh",features:{fts:true}});
  assert.match(await call("keyword_search",{query:"changed"}),/lib.ts/);
});

test("AST lookup, declaration source, calls, references, dependencies, impact and removal", async t => {
  const {connect,write} = await fixture(t);
  const call = await connect();
  await call("project_index",{action:"activate",path:"one",embeddings:true});
  const helper = await connect(true);
  for (const search of [call,helper]) {
    assert.match(await search("find_symbol",{name:"identity"}),/lib.ts:1:17/);
    const src = await search("get_symbol_source",{symbol:"identity"});
    assert.match(src,/return value/);
    assert.doesNotMatch(src,/function other/);
    assert.match(await search("find_dependencies",{path:"main.ts"}),/lib/);
    for (const tool of ["find_callers","find_references","impact_analysis"]) {
      assert.match(await search(tool,{symbol:"identity"}),/main.ts/);
    }
  }
  write("main.ts","export function run() { return 45; }");
  await call("project_index",{action:"refresh"});
  assert.doesNotMatch(await helper("find_callers",{symbol:"identity"}),/main.ts/);
  write(".gitignore","lib.ts\nignored.ts\n");
  await helper("get_symbol_source",{symbol:"identity"},true);
  await call("project_index",{action:"deactivate"});
  await call("find_callers",{symbol:"identity"},true);
});

test("lsp_lookup skips unrelated oversized files, get_symbol_source normalizes ./, and hybrid_search ranks Class.method", async t => {
  const { connect, write } = await fixture(t);
  write("big.js", "// " + "x".repeat(270 * 1024));
  write("worker.ts", "export class WorkerPool {\n  run() {\n    return 1;\n  }\n}\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one", features: { lsp: true } });
  const def = await call("lsp_lookup", { path: "main.ts", line: 3, column: 12, kind: "definition" });
  assert.match(def, /lib\.ts:1:17/);
  const src = await call("get_symbol_source", { symbol: "identity", path: "./lib.ts" });
  assert.match(src, /return value/);
  const hybrid = await call("hybrid_search", { query: "WorkerPool.run" });
  assert.match(hybrid.split("\n")[0], /^worker\.ts:2-4\b/);
});

test("hybrid_search matches identifier words, ignores stop words and surfaces ranges deep in a big file", async t => {
  const { connect, write } = await fixture(t);
  write("vocab.ts",
    "export function show() {\n  // how are the words\n  return \"how\";\n}\n" +
    "export function share() {}\n" +
    "export function targetWord() {\n  return 1;\n}\n");
  const early = "export function earlyNeedle() {\n  return \"needle\";\n}";
  const filler = Array.from({ length: 240 }, (_, i) => `// filler ${i + 4}`).join("\n");
  const deep = "export function deepNeedle() {\n  return \"needle\";\n}";
  write("big.js", [early, filler, deep].join("\n") + "\n");
  write("many.js", Array.from({ length: 3 }, (_, i) =>
    `export function cap${i}() {\n  return "capToken";\n}`).join("\n") + "\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });

  const onlyStopWords = await call("hybrid_search", { query: "how are the" });
  assert.match(onlyStopWords, /^vocab\.ts:\d+-\d+/m);
  assert.doesNotMatch(onlyStopWords, /^vocab\.ts:\d+(?:-\d+)?  (?:share|targetWord)\(\)$/m);
  const how = await call("hybrid_search", { query: "how" });
  assert.match(how, /^vocab\.ts:\d+-\d+  show\(\)$/m);
  const are = await call("hybrid_search", { query: "are" });
  assert.match(are, /^vocab\.ts:\d+-\d+  show\(\)$/m);
  const words = await call("hybrid_search", { query: "how are target" });
  assert.match(words, /^vocab\.ts:6-8  targetWord\(\)$/m);
  assert.doesNotMatch(words, /vocab\.ts:1-/);

  const keyword = await call("keyword_search", { query: "needle" });
  assert.match(keyword, /^big\.js:1-3  /m);
  assert.match(keyword, /^big\.js:244-246  /m);
  assert.doesNotMatch(keyword, /\[bm25\]/);
  const hybrid = await call("hybrid_search", { query: "needle" });
  assert.match(hybrid, /^big\.js:244-246  deepNeedle\(\)$/m);
  const capped = await call("keyword_search", { query: "capToken" });
  assert.equal(capped.split("\n").filter(line => line.startsWith("many.js:")).length, 2);
});

test("get_symbol_source continues past 200 lines, rejects bad start_line and clips an overlong line", async t => {
  const { connect, write } = await fixture(t);
  const longLines = ["export function longTarget() {"];
  for (let i = 2; i <= 249; i++) longLines.push("  // body line " + i);
  longLines.push("}");
  write("long.js", longLines.join("\n") + "\n");
  write("overlong.js",
    "export function overlongTarget() {\n  const data = \"" + "x".repeat(15000) + "\";\n  return data;\n}\n");
  write("extra.js", "export function extra() {}\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });
  write("extra.js", "export function extraChanged() {}\n");

  const first = await call("get_symbol_source", { symbol: "longTarget" });
  assert.match(first, /^long\.js:1-250\n/);
  assert.match(first, /\n\[agent-hub: showing lines 1-200 of 1-250; continue with start_line 201\]\n/);
  assert.match(first, /files differ from the index/);
  const second = await call("get_symbol_source", { symbol: "longTarget", start_line: 201 });
  assert.match(second, /^long\.js:1-250\n/);
  assert.doesNotMatch(second, /continue with start_line/);
  const body = text => text.split("\n").slice(1).filter(line => !line.startsWith("[agent-hub:")).join("\n");
  assert.equal(body(first).split("\n").length, 200);
  assert.equal(body(second).split("\n").length, 50);
  assert.equal(body(first) + "\n" + body(second), longLines.join("\n"));

  const outOfRange = await call("get_symbol_source", { symbol: "longTarget", start_line: 251 }, true);
  assert.match(outOfRange, /valid range is lines 1-250/);
  await call("get_symbol_source", { symbol: "longTarget", start_line: 0 }, true);

  const overlong = await call("get_symbol_source", { symbol: "overlongTarget" });
  assert.match(overlong, /^overlong\.js:1-4\n/);
  assert.doesNotMatch(overlong, /clipped/);
  assert.match(overlong, /showing lines 1-1 of 1-4; continue with start_line 2/);
  assert.ok(overlong.length <= PROJECT_INDEX_LIMITS.MAX_RESPONSE_CHARS);
  const clipped = await call("get_symbol_source", { symbol: "overlongTarget", start_line: 2 });
  assert.match(clipped, /^overlong\.js:1-4\n/);
  assert.match(clipped, /\[agent-hub: line 2 clipped\]/);
  assert.match(clipped, /showing lines 2-2 of 1-4; continue with start_line 3/);
  const tail = await call("get_symbol_source", { symbol: "overlongTarget", start_line: 3 });
  assert.match(tail, /return data;/);
  assert.doesNotMatch(tail, /continue with start_line/);
});

test("get_symbol_source stops before an overlong line after earlier lines fill the page", async t => {
  const { connect, write } = await fixture(t);
  const nearFull = "  const data = \"" + "a".repeat(11930) + "\";";
  const overlong = "  const other = \"" + "b".repeat(13000) + "\";";
  write("near.js", [
    "export function nearTarget() {",
    nearFull,
    overlong,
    "  return 1;",
    "}",
  ].join("\n") + "\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });

  const first = await call("get_symbol_source", { symbol: "nearTarget" });
  assert.match(first, /showing lines 1-2 of 1-5; continue with start_line 3/);
  assert.doesNotMatch(first, /clipped/);
  assert.doesNotMatch(first, /bbbbbb/);
  const second = await call("get_symbol_source", { symbol: "nearTarget", start_line: 3 });
  assert.match(second, /\[agent-hub: line 3 clipped\]/);
  assert.match(second, /showing lines 3-3 of 1-5; continue with start_line 4/);
});

test("include_source notes the shown lines for hits at the start, middle and end of a long declaration", async t => {
  const { connect, write } = await fixture(t);
  const lines = ["export function longHitTarget() {"];
  for (let i = 2; i <= 249; i += 1) {
    lines.push(i === 5 ? "  const startHitMarker = 1;"
      : i === 130 ? "  const middleHitMarker = 1;"
        : i === 245 ? "  const endHitMarker = 1;"
          : `  const lineValue${i} = ${i};`);
  }
  lines.push("}");
  write("long-hits.ts", lines.join("\n") + "\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });

  const start = await call("keyword_search", { query: "startHitMarker", include_source: true });
  assert.match(start, /long-hits\.ts:1-250\n/);
  assert.match(start, /\[agent-hub: showing lines 1-80 of 1-250; continue with get_symbol_source start_line 81\]/);

  const middle = await call("keyword_search", { query: "middleHitMarker", include_source: true });
  assert.match(middle, /long-hits\.ts:1-250\n/);
  assert.match(middle, /\[agent-hub: showing lines 121-200 of 1-250; continue with get_symbol_source start_line 201\]/);

  const end = await call("keyword_search", { query: "endHitMarker", include_source: true });
  assert.match(end, /long-hits\.ts:1-250\n/);
  assert.match(end, /\[agent-hub: showing lines 241-250 of 1-250\]/);
  assert.doesNotMatch(end, /continue with/);
});

test("renderHitSource does not suggest get_symbol_source for a long Markdown passage", async () => {
  const text = Array.from({ length: 120 }, (_, index) =>
    index === 99 ? "markdown passage marker" : `markdown line ${index + 1}`).join("\n");
  const output = await renderHitSource(
    { path: "docs/guide.md", startLine: 1, endLine: 120 },
    () => text,
    { ast: { analyze: async () => null } },
    null,
  );
  assert.match(output, /^docs\/guide\.md:1-120\n/);
  assert.match(output, /\[agent-hub: showing lines 1-80 of 1-120\]/);
  assert.doesNotMatch(output, /get_symbol_source|continue with/);
});

test("missing declaration hints name file_outline only when the connection has it", async t => {
  const { connect, write } = await fixture(t);
  write("src/use.js", "import { identity } from './lib';\nexport function entry() { return identity(1); }\n");
  const full = await connect();
  await full("project_index", { action: "activate", path: "one" });
  const shipped = await connect(true, {});
  const all = await connect(true);
  for (const [label, call, hasOutline] of [["shipped helper", shipped, false], ["all helper", all, true], ["full", full, true]]) {
    const source = await call("get_symbol_source", { symbol: "src/use.js:1" }, true);
    assert.match(source, /No declaration found at src\/use\.js:1\./, label);
    assert.equal(source.includes("Try file_outline"), hasOutline, label);
    assert.equal(source.includes("Read those lines directly."), !hasOutline, label);
    const callers = await call("find_callers", { symbol: "src/use.js:1" });
    assert.match(callers, /No declaration found at src\/use\.js:1\./, label);
    assert.equal(callers.includes("Try file_outline"), hasOutline, label);
    assert.equal(callers.includes("Read those lines directly."), !hasOutline, label);
  }
});

test("keyword and symbol rankers verify before filling their top 100", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const symbolDb = new DatabaseSync(":memory:");
  t.after(() => { db.close(); symbolDb.close(); });
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);");
  searchSchema(db);
  db.exec("CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);");
  const addKeyword = (relPath, body) => {
    db.prepare("INSERT INTO files(rel_path) VALUES(?)").run(relPath);
    storeAnalysis(db, [{ relPath, symbolUpdate:true, parsed:true, symbols:[], relations:[],
      passages:passageTokens(relPath, body) }]);
  };
  for (let i = 0; i < 100; i++) addKeyword(`bad${i}.txt`, "token token token token token token token token");
  addKeyword("valid.txt", "token");

  let keywordCalls = 0;
  const keyword = await runSearch({
    db,
    meta: new Map([["features", JSON.stringify({ ast:true, graph:true, fts:true, lsp:false, hnsw:"off" })]]),
    session: {},
    allowed: path => {
      keywordCalls += 1;
      return path === "valid.txt";
    },
    read: () => "",
  }, "keyword_search", { query: "token", limit: 5 });
  assert.match(keyword, /^valid\.txt/m);
  assert.ok(keywordCalls <= 101, "keyword verification stops at the first 100 verified passages");

  symbolDb.exec("CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);");
  const insertSymbol = symbolDb.prepare("INSERT INTO symbols VALUES(?, ?, 'function', ?, ?, ?, ?)");
  for (let i = 0; i < 520; i++) insertSymbol.run("src/bad.js", "target", i + 1, 1, i + 1, null);
  insertSymbol.run("src/valid.js", "targetExtra", 1, 1, 1, null);
  const symbol = await runSearch({
    db: symbolDb,
    meta: new Map([["features", JSON.stringify({ ast:true, graph:true, fts:false, lsp:false, hnsw:"off" })]]),
    session: {},
    allowed: path => path === "src/valid.js",
    read: () => "",
  }, "hybrid_search", { query: "target", limit: 5 });
  assert.match(symbol, /^src\/valid\.js:1/m);
});

test("symbol scoring splits query words and acronyms, dedupes terms and avoids prose strong-name bias", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);");
  const add = (path, name, line = 1, container = null) =>
    db.prepare("INSERT INTO symbols VALUES(?, ?, 'function', ?, 1, ?, ?)").run(path, name, line, line, container);
  add("src/worker.js", "createWorkerPool");
  add("src/project.js", "projectIndex");
  add("src/acronym.js", "HTTPServer");
  add("src/run.js", "run");
  add("src/runSeveral.js", "runSeveralAgents");
  add("src/alpha.js", "alphaBeta");
  add("src/alphaGamma.js", "alphaGamma");
  const meta = new Map([["features", JSON.stringify({ ast:true, graph:true, fts:false, lsp:false, hnsw:"off" })]]);
  const search = (query, limit = 10) => runSearch({
    db, meta, session: {}, allowed: () => true, read: () => "",
  }, "hybrid_search", { query, limit });

  assert.match(await search("workerPool", 1), /^src\/worker\.js:1/);
  assert.match(await search("project_index", 1), /^src\/project\.js:1/);
  assert.match(await search("http", 1), /^src\/acronym\.js:1/);
  const prose = await search("run several agents");
  assert.match(prose.split("\n")[0], /^src\/runSeveral\.js:1/);
  const deduped = await search("alpha alpha gamma");
  assert.doesNotMatch(deduped, /src\/alpha\.js/);
  assert.match(deduped, /^src\/alphaGamma\.js:1/m);
});

test("a short symbol name covering half a query no longer outranks a passage matching all of it", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);
    CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);
  `);
  searchSchema(db);
  const query = "compare declarations with a git commit";
  db.prepare("INSERT INTO files(rel_path) VALUES(?)").run("src/commit.js");
  db.prepare("INSERT INTO symbols VALUES(?, ?, 'function', 1, 1, 5, NULL)").run("src/commit.js", "gitCommit");
  db.prepare("INSERT INTO files(rel_path) VALUES(?)").run("src/passages.js");
  storeAnalysis(db, [{
    relPath: "src/passages.js",
    symbolUpdate: true,
    parsed: true,
    symbols: [],
    relations: [],
    passages: passageTokens("src/passages.js", "compare declarations with a git commit"),
  }]);
  const meta = new Map([["features", JSON.stringify({ ast:true, graph:true, fts:true, lsp:false, hnsw:"off" })]]);
  const result = await runSearch({
    db, meta, session: {}, allowed: () => true, read: () => "",
  }, "hybrid_search", { query, limit: 5 });
  assert.match(result.split("\n")[0], /^src\/passages\.js:/);
  assert.match(result, /^src\/commit\.js:/m);
});

test("meaning strength scales scores against the best score in the list", () => {
  assert.deepEqual(
    withMeaningStrength([{ path: "a", score: 4 }, { path: "b", score: 1 }, { path: "c", score: -2 }])
      .map(hit => hit.strength),
    [1, 0.25, 0],
  );
  assert.deepEqual(
    withMeaningStrength([{ path: "a", score: -1 }, { path: "b", score: 0 }]).map(hit => hit.strength),
    [1, 1],
  );
  assert.deepEqual(withMeaningStrength([]), []);
});

test("hybrid_search: two full matches beat three half matches", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE files(rel_path TEXT PRIMARY KEY, truncated INTEGER DEFAULT 0);
    CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);
  `);
  searchSchema(db);
  for (const relPath of ["src/good.js", "src/middling.js", "src/meaning.js"]) {
    db.prepare("INSERT INTO files(rel_path) VALUES(?)").run(relPath);
  }
  for (const [relPath, body] of [["src/good.js", "alpha beta gamma delta"], ["src/middling.js", "alpha beta"]]) {
    storeAnalysis(db, [{ relPath, symbolUpdate: true, parsed: true, symbols: [], relations: [],
      passages: passageTokens(relPath, body) }]);
  }
  const addSymbol = db.prepare("INSERT INTO symbols VALUES(?, ?, 'function', ?, 1, ?, NULL)");
  addSymbol.run("src/good.js", "alphaBetaGammaDelta", 1, 5);
  addSymbol.run("src/middling.js", "alphaBeta", 1, 5);
  const meta = new Map([
    ["features", JSON.stringify({ ast: true, graph: true, fts: true, lsp: false, hnsw: "off" })],
    ["embedding_model", "fixture"],
  ]);
  const result = await runSearch({
    db, meta, session: {}, allowed: () => true, read: () => "",
    semantic: async () => ({ matches: [
      { path: "src/meaning.js", startLine: 1, endLine: 5, score: 1 },
      { path: "src/middling.js", startLine: 1, endLine: 5, score: 0.5 },
    ] }),
  }, "hybrid_search", { query: "alpha beta gamma delta", limit: 5 });
  const lines = result.split("\n");
  assert.match(lines[0], /^src\/good\.js:/);
  assert.ok(lines.findIndex(line => line.startsWith("src/good.js:")) <
    lines.findIndex(line => line.startsWith("src/middling.js:")));
});

test("MCP find_dependencies never prints the depth-1 note, even when zod supplies depth 1", async t => {
  const { connect, write } = await fixture(t);
  write("a.ts", "import './b';\n");
  write("b.ts", "import './c';\n");
  write("c.ts", "export const c = 1;\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });
  for (const args of [{ path: "a.ts" }, { path: "a.ts", depth: 1 }]) {
    const text = await call("find_dependencies", args);
    assert.match(text, /^a\.ts: 1 b\.ts$/m);
    assert.doesNotMatch(text, /depth limit 1 reached/);
  }
});

test("benchmark relevance parses negative semantic scores", () => {
  const source = fs.readFileSync(new URL("../bin/benchmark-relevance.js", import.meta.url), "utf8");
  assert.ok(source.includes("(?:-?\\d+\\.\\d+\\s+)?"), "negative score prefix in the result parser");
});

test("MCP Stage 1: labels, filters, include_source, get_symbol_source batch/signature/address, and semantic_search parity", async t => {
  const { connect, write } = await fixture(t);
  write("src/up/service.ts", [
    "export class UpService {",
    "  async start(port: number) {",
    "    return port;",
    "  }",
    "}",
    "export function helperAlpha(x: number) {",
    "  return x + 1;",
    "}",
  ].join("\n") + "\n");
  write("src/updater.ts", "export function helperAlpha(x: number) {\n  return x + 2;\n}\n");
  write("src/up/service.test.ts", "import { helperAlpha } from './service';\nexport function testHelper() {\n  return helperAlpha(1);\n}\n");
  const longLines = ["export function bigHandler(input: string) {"];
  for (let i = 1; i <= 95; i++) longLines.push(`  const step${i} = ${i};`);
  longLines.push("  const specialNeedle = input + 'ok';");
  longLines.push("  return specialNeedle;");
  longLines.push("}");
  write("src/up/big.ts", longLines.join("\n") + "\n");
  write("src/dups.js", [
    "function dupName() {",
    "  return 1;",
    "}",
    "function dupName() {",
    "  return 2;",
    "}",
    "export function callFirst() {",
    "  return dupName();",
    "}",
  ].join("\n") + "\n");

  const call = await connect();
  await call("project_index", { action: "activate", path: "one", embeddings: true });
  const helper = await connect(true);

  // Filters: path whole-segment + skip_tests + kind + include_source
  const kwFiltered = await call("keyword_search", {
    query: "helperAlpha",
    path: "./src\\up/",
    skip_tests: true,
    include_source: true,
  });
  assert.match(kwFiltered, /^src\/up\/service\.ts:6-8  helperAlpha\(x: number\)$/m);
  assert.doesNotMatch(kwFiltered, /updater\.ts/);
  assert.doesNotMatch(kwFiltered, /service\.test\.ts/);
  assert.match(kwFiltered, /return x \+ 1;/);

  // kind filter
  const classOnly = await call("hybrid_search", { query: "UpService helperAlpha", kind: "class" });
  assert.match(classOnly, /^src\/up\/service\.ts:1-5  class UpService$/m);
  assert.doesNotMatch(classOnly, /helperAlpha/);

  // Long declaration include_source shows hit's own lines and names get_symbol_source in continuation
  const bigHit = await call("keyword_search", { query: "specialNeedle", include_source: true });
  assert.match(bigHit, /specialNeedle/);
  const bigHitStart = await call("keyword_search", { query: "step1", include_source: true });
  assert.match(bigHitStart, /continue with get_symbol_source start_line 81/);

  // Bad filter paths fail closed
  await call("keyword_search", { query: "helperAlpha", path: "../secret" }, true);
  await call("keyword_search", { query: "helperAlpha", path: "src/nonexistent" }, true);

  // semantic_search parity between full manager and helper: labels, filters, include_source
  for (const runner of [call, helper]) {
    const sem = await runner("semantic_search", {
      query: "UpService",
      path: "src/up",
      skip_tests: true,
      include_source: true,
    });
    assert.match(sem, /^[01]\.\d{4}  src\/up\/\S+:\d+-\d+  /m);
    assert.doesNotMatch(sem, /updater\.ts/);
    assert.doesNotMatch(sem, /service\.test\.ts/);
    const [address] = sem.match(/src\/up\/\S+:\d+-\d+/);
    assert.ok(sem.includes(`\n\n${address.split(":")[0]}:`) && /\n\n[^\n]+\n.*(?:class|function)/.test(sem), sem);
  }

  // get_symbol_source: address disambiguates duplicate names, signature_only, batch symbols, errors
  const exactDup = await call("get_symbol_source", { symbol: "src/dups.js:5" });
  assert.match(exactDup, /^src\/dups\.js:4-6\nfunction dupName\(\) \{\n  return 2;\n\}$/);

  await call("get_symbol_source", { symbol: "src/dups.js:5", path: "src/updater.ts" }, true);
  await call("get_symbol_source", { symbol: "src/up/service.ts:999" }, true);

  const sigOnly = await call("get_symbol_source", { symbol: "UpService.start", signature_only: true });
  assert.equal(sigOnly, "src/up/service.ts:2-4  async UpService.start(port: number)");

  const batch = await call("get_symbol_source", {
    symbols: ["UpService.start", "missingSymbolX", "src/dups.js:1"],
    signature_only: true,
  });
  assert.match(batch, /src\/up\/service\.ts:2-4  async UpService\.start\(port: number\)/);
  assert.match(batch, /missingSymbolX: error:/);
  assert.match(batch, /src\/dups\.js:1-3  dupName\(\)/);

  // Suggestions on missing symbol
  const missingErr = await call("get_symbol_source", { symbol: "UpServce" }, true);
  assert.match(missingErr, /UpService/);

  // Graph tools: address and skip_tests
  const callersNoTests = await call("find_callers", { symbol: "src/up/service.ts:6", skip_tests: true });
  assert.doesNotMatch(callersNoTests, /service\.test\.ts/);
  const callersAll = await call("find_callers", { symbol: "src/up/service.ts:6", skip_tests: false });
  assert.match(callersAll, /service\.test\.ts/);

  // Fair share in get_symbol_source symbols (>12,000 char entry + small entry)
  const hugeLines = ["export function hugeFn() {"];
  for (let i = 0; i < 160; i++) hugeLines.push(`  const v${i} = "${"x".repeat(90)}";`);
  hugeLines.push("}");
  write("src/huge.ts", hugeLines.join("\n") + "\n");
  write("src/tiny.ts", "export function tinyFn() {\n  return 1;\n}\n");
  write("main.go", "package main\nfunc goHelper() int {\n  return 7\n}\n");
  await call("project_index", { action: "refresh" });

  const singleHuge = await call("get_symbol_source", { symbols: ["hugeFn"] });
  assert.match(singleHuge, /src\/huge\.ts:1-/);
  assert.match(singleHuge, /continue with start_line/);
  assert.ok(singleHuge.length <= 12000);

  const fairBatch = await call("get_symbol_source", { symbols: ["hugeFn", "tinyFn"] });
  assert.match(fairBatch, /src\/huge\.ts:1-/);
  assert.match(fairBatch, /continue with start_line/);
  assert.match(fairBatch, /export function tinyFn\(\)/);
  assert.ok(fairBatch.length <= 12000);

  // Non-AST file with address explains no AST support and gives stored location
  const goErr = await call("get_symbol_source", { symbol: "main.go:2" }, true);
  assert.match(goErr, /no AST support/i);
  assert.match(goErr, /main\.go:2/);
});

test("MCP parameter aliases work without changing published schemas", async t => {
  const { connect, write } = await fixture(t);
  write("alias.ts", "export function aliasTarget() {\n  return \"aliasAlpha\";\n}\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one", embeddings: true, features: { lsp: true } });

  const { tools } = await call.client.listTools();
  const inputSchema = name => tools.find(tool => tool.name === name).inputSchema;
  assert.deepEqual(Object.keys(inputSchema("text_search").properties).sort(),
    ["ignore_case", "limit", "path", "pattern", "regex", "skip_tests"]);
  assert.deepEqual(inputSchema("text_search").required, ["pattern"]);
  assert.deepEqual(Object.keys(inputSchema("find_files").properties).sort(), ["limit", "query", "refresh"]);
  assert.deepEqual(inputSchema("find_files").required, ["query"]);
  assert.deepEqual(Object.keys(inputSchema("find_symbol").properties).sort(), ["kind", "limit", "name", "refresh"]);
  assert.deepEqual(inputSchema("find_symbol").required, ["name"]);
  assert.ok(!Object.keys(inputSchema("get_symbol_source").properties).includes("name"));
  assert.ok(!Object.keys(inputSchema("lsp_lookup").properties).includes("file"));
  const dependencySchema = inputSchema("find_dependencies");
  assert.deepEqual(Object.keys(dependencySchema.properties).sort(), ["depth", "limit", "path", "symbol"]);
  assert.ok(!dependencySchema.required?.includes("path"));

  assert.match(await call("text_search", { query: "aliasAlpha" }), /alias\.ts/);
  const conflict = await call("text_search", { pattern: "aliasAlpha", query: "identity" });
  assert.match(conflict, /alias\.ts/);
  assert.doesNotMatch(conflict, /lib\.ts/);
  assert.match(await call("find_files", { pattern: "alias" }), /^alias\.ts$/m);
  assert.match(await call("find_symbol", { symbol: "aliasTarget" }), /alias\.ts:1:/);
  assert.match(await call("hybrid_search", { pattern: "aliasAlpha" }), /^alias\.ts:/m);
  assert.match(await call("semantic_search", { pattern: "identity" }), /lib\.ts|alias\.ts/);
  assert.match(await call("find_dependencies", { file: "main.ts" }), /lib\.ts/);
  assert.match(await call("file_outline", { file: "main.ts" }), /run\(\)/);
  assert.match(await call("symbol_context", { name: "aliasTarget" }), /return "aliasAlpha"/);
  assert.match(await call("get_symbol_source", { name: "aliasTarget" }), /return "aliasAlpha"/);
  assert.match(await call("find_callers", { name: "identity" }), /main\.ts/);
  assert.match(await call("find_references", { name: "identity" }), /main\.ts/);
  assert.match(await call("impact_analysis", { query: "identity" }), /main\.ts/);
  assert.match(await call("impact_analysis", { path: "lib.ts", name: "identity" }), /^impact_analysis identity/m);
  assert.match(
    await call("lsp_lookup", { file: "main.ts", line: 3, column: 12, kind: "definition" }),
    /lib\.ts:1:17/,
  );
  assert.match(await call("text_search", {}, true), /text_search needs "pattern"/);
  assert.match(await call("find_files", {}, true), /find_files needs "query"/);
  assert.match(await call("find_dependencies", {}, true), /find_dependencies needs "path" or "symbol"/);
});

test("applyParameterAliases never mutates arguments or overwrites real names", () => {
  const aliased = { query: "alpha" };
  const renamed = applyParameterAliases("text_search", aliased);
  assert.deepEqual(renamed, { pattern: "alpha" });
  assert.deepEqual(aliased, { query: "alpha" });

  const conflict = { pattern: "real", query: "alias" };
  assert.deepEqual(applyParameterAliases("text_search", conflict), conflict);
  const blockedSource = { name: "foo", symbols: ["bar"] };
  applyParameterAliases("get_symbol_source", blockedSource);
  assert.equal("symbol" in blockedSource, false);
  const impactWithPath = { path: "a.js", name: "foo" };
  assert.deepEqual(applyParameterAliases("impact_analysis", impactWithPath), { path: "a.js", symbol: "foo" });
  assert.deepEqual(impactWithPath, { path: "a.js", name: "foo" });
  const otherTool = { query: "x" };
  assert.equal(applyParameterAliases("get_skills", otherTool), otherTool);
  assert.throws(() => applyParameterAliases("find_dependencies", {}),
    /find_dependencies needs "path" or "symbol"/);
});

test("parameter alias checks keep values for schema validation and treat missing args as empty", async t => {
  assert.deepEqual(applyParameterAliases("text_search", { pattern: "\t" }), { pattern: "\t" });
  assert.throws(() => applyParameterAliases("find_dependencies"),
    /find_dependencies needs "path" or "symbol"/);
  assert.throws(() => applyParameterAliases("impact_analysis"),
    /impact_analysis needs "path" or "symbol"/);
  const { connect, write } = await fixture(t);
  write("tabs.ts", "export const tabbed = \"a\tb\";\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });
  assert.match(await call("text_search", { pattern: "\t" }), /tabs\.ts/);
  const result = await call.client.callTool({ name: "find_dependencies" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /find_dependencies needs "path" or "symbol"/);
});

test("file aliases to path for workspace path tools without making path required", async t => {
  const cases = {
    text_search: { pattern: "identity", file: "lib.ts" },
    hybrid_search: { query: "identity", file: "main.ts" },
    keyword_search: { query: "identity", file: "main.ts" },
    semantic_search: { query: "identity", file: "lib.ts" },
    find_references: { symbol: "identity", file: "main.ts" },
    find_callers: { symbol: "identity", file: "main.ts" },
    symbol_context: { symbol: "identity", file: "lib.ts" },
    get_symbol_source: { symbol: "identity", file: "lib.ts" },
    changed_symbols: { file: "lib.ts" },
    impact_analysis: { symbol: "identity", file: "lib.ts" },
    find_dependencies: { file: "main.ts" },
    file_outline: { file: "lib.ts" },
    lsp_lookup: { file: "main.ts", line: 3, column: 12, kind: "definition" },
  };
  for (const [tool, args] of Object.entries(cases)) {
    assert.equal(applyParameterAliases(tool, args).path, args.file, tool);
  }
  assert.equal(applyParameterAliases("changed_symbols", {}).path, undefined);
  assert.equal(applyParameterAliases("hybrid_search", { query: "identity" }).path, undefined);
  const projectArgs = { action: "status", file: "x" };
  assert.equal(applyParameterAliases("project_index", projectArgs), projectArgs);

  const { connect } = await fixture(t);
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });
  assert.match(await call("impact_analysis", { file: "main.ts" }), /^impact_analysis main\.ts$/m);
  const search = await call("text_search", { pattern: "export", file: "main.ts" });
  assert.match(search, /main\.ts/);
  assert.doesNotMatch(search, /lib\.ts/);
});

test("MCP comment locations resolve in all five tools and include_source shows the comment", async t => {
  const { connect, write } = await fixture(t);
  write("src/safe.js", [
    "// Refuse a repository that belongs to another project.",
    "// Second comment line.",
    "export function checkOwnership(location, workTree) {",
    "  return location + workTree;",
    "}",
    "export function callerFn() {",
    "  return checkOwnership(1, 2);",
    "}",
  ].join("\n") + "\n");
  write("src/use.js", [
    "import { checkOwnership } from './safe.js';",
    "export function entry() {",
    "  return checkOwnership(3, 4);",
    "}",
  ].join("\n") + "\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one" });

  const search = await call("hybrid_search", {
    query: "Refuse a repository that belongs to another project",
    include_source: true,
  });
  assert.match(search, /^src\/safe\.js:1-2  above checkOwnership\(location, workTree\)$/m);
  assert.match(search, /\/\/ Refuse a repository that belongs to another project\./);
  assert.match(search, /export function checkOwnership/);

  for (const tool of ["get_symbol_source", "symbol_context"]) {
    const text = await call(tool, { symbol: "src/safe.js:1-2" });
    assert.match(text, /checkOwnership/, tool);
  }
  const callers = await call("find_callers", { symbol: "src/safe.js:1-2" });
  assert.match(callers, /^def src\/safe\.js:3 function$/m);
  assert.match(callers, /src\/use\.js/);
  const references = await call("find_references", { symbol: "src/safe.js:1-2" });
  assert.match(references, /src\/use\.js/);
  const impact = await call("impact_analysis", { symbol: "src/safe.js:1-2" });
  assert.match(impact, /src\/use\.js/);
  const noDeclaration = await call("symbol_context", { symbol: "src/use.js:1" }, true);
  assert.match(noDeclaration, /No declaration found at src\/use\.js:1\. Try file_outline/);
  assert.doesNotMatch(noDeclaration, /non-empty string/);

  for (const args of [{ path: "src/use.js:1" }, { symbol: "src/use.js:1" }]) {
    assert.match(await call("find_dependencies", args), /^src\/use\.js: 1 src\/safe\.js$/m,
      JSON.stringify(args));
  }
  assert.match(await call("file_outline", { path: "src/safe.js:4" }), /3-5 checkOwnership/);
});

test("search labels quote a passage snippet without a declaration, but text_search does not", async t => {
  const { connect, write } = await fixture(t);
  write("docs/guide.md", "# Guide\n\n## Read-only mode\n\nUniqueness marker identity here.\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one", embeddings: true });
  for (const tool of ["keyword_search", "hybrid_search"]) {
    assert.match(await call(tool, { query: "Uniqueness marker identity" }),
      /^docs\/guide\.md:\d+-\d+  "# Guide"$/m, tool);
  }
  const semantic = await call("semantic_search", { query: "identity" });
  assert.match(semantic, /  docs\/guide\.md:\d+-\d+  "# Guide"$/m);
  const plain = await call("text_search", { pattern: "Uniqueness" });
  assert.match(plain, /Uniqueness marker identity here\./);
  assert.doesNotMatch(plain, /"# Guide"/);
});

test("file labeler snippet fallback covers Markdown headings, meaningful lines and 80-char limits", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);");
  const files = {
    "docs/configuration.md": ["# Config", "", "## Read-only mode", "", "Some explanation.", "", "## Other", "More text."],
    "docs/plain.md": ["", "Plain paragraph with\u0007 control chars.", "Next line."],
    "config.js": ["", "{", "}", "//", "/*", "*/", "  const value = 1;  ", "next"],
    "long.js": ["  " + "x".repeat(120)],
  };
  const labeler = createFileLabeler(db, relPath => files[relPath]?.join("\n"));
  assert.equal(labeler.describe("docs/configuration.md", 4, 4).label, '"## Read-only mode"');
  assert.equal(labeler.describe("docs/configuration.md", 3, 5).label, '"## Read-only mode"');
  assert.equal(labeler.describe("docs/configuration.md", 4, 7).label, '"## Other"');
  assert.equal(labeler.describe("docs/plain.md", 2, 2).label, '"Plain paragraph with control chars."');
  assert.equal(labeler.describe("config.js", 1, 7).label, '"const value = 1;"');
  const longLabel = labeler.describe("long.js", 1, 1).label;
  assert.equal(longLabel.length, 80);
  assert.ok(longLabel.startsWith('"') && longLabel.endsWith('\u2026"'));
  assert.equal(labeler.describe("missing.js", 1, 1).label, "");
});

test("Markdown heading snippets ignore headings inside fenced code blocks", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);");
  const files = {
    "docs/fence.md": [
      "# Title",
      "```sh",
      "# not a heading",
      "```",
      "## Real heading",
      "text here",
      "~~~",
      "# tilde comment",
      "~~~",
      "body text",
    ],
    "docs/fence-only.md": [
      "# Intro",
      "```",
      "# hidden",
      "```",
      "code line",
    ],
  };
  const labeler = createFileLabeler(db, relPath => files[relPath]?.join("\n"));
  assert.equal(labeler.describe("docs/fence.md", 3, 3).label, '"# Title"');
  assert.equal(labeler.describe("docs/fence.md", 3, 7).label, '"## Real heading"');
  assert.equal(labeler.describe("docs/fence.md", 8, 8).label, '"## Real heading"');
  assert.equal(labeler.describe("docs/fence-only.md", 5, 5).label, '"# Intro"');
});
