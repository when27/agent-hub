import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectHub } from "../dev/test-kit.js";
import { WORKSPACE_ROOT_ENV, formatFindFilesResult } from "./file-index.js";
import { runSearch } from "./advanced-search.js";
import { EMBEDDING_CHUNK_VERSION } from "./embedding-chunk-version.js";
import { planIndexes } from "./updater/indexes.js";
import {
  EMBEDDINGS_ENV,
  PROJECT_INDEX_LIMITS,
  canonicalRootHash,
  createHelperIndex,
  createProjectIndex,
  formatFindSymbolResult,
  formatSemanticResult,
  indexDatabasePath,
  scoringSearch,
} from "./project-index.js";

function writeFixture(root, relPath, content = "fixture\n") {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function patchWatch(t) {
  const original = fs.watch;
  const watchers = [];
  fs.watch = (root, options, callback) => {
    const handle = { closed: false, on() {}, close() { this.closed = true; } };
    const entry = { root, options, callback, handle };
    watchers.push(entry);
    return handle;
  };
  t.after(() => { fs.watch = original; });
  return watchers;
}

function textOf(result) {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

function mockEmbeddings({ model = "mock-embed-v1", dim = 6 } = {}) {
  const state = { calls: 0, texts: [], released: 0 };
  const module = {
    EMBEDDING_MODEL: model,
    async embedTexts(texts) {
      state.calls += 1;
      state.texts.push(...texts);
      return texts.map((text) => {
        const vector = new Float32Array(dim);
        for (let i = 0; i < dim; i++) vector[i] = 0.05 + ((text.length + i * 7) % 13) / 13;
        if (/alpha|greet|app|hello/i.test(text)) vector[0] += 4;
        if (/beta|python|service/i.test(text)) vector[1] += 4;
        vector[dim - 1] += 1;
        return vector; // deliberately unnormalized: the store must normalize it
      });
    },
    async releaseEmbeddings() {
      state.released += 1;
    },
  };
  return { module, state };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), text: textOf(result) };
}

async function openSqlite(dbPath, options = {}) {
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(dbPath, options);
}

test("full MCP project_index lifecycle switches lookup tools and keeps disk cache", async (t) => {
  const base = tempDir(t, "hub-pi-life-");
  const github = path.join(base, "github");
  const state = path.join(base, "state");
  const outside = path.join(base, "outside");
  writeFixture(github, "projA/src/a.js", "export function alpha() {\n  return 1;\n}\n");
  writeFixture(github, "projB/lib/b.py", "def beta():\n    return 2\n");
  writeFixture(outside, "secret.js", "export function leaked() {}\n");
  writeFixture(github, "root-file.js", "export function rootFn() {}\n");
  const { module: embeddings, state: embedState } = mockEmbeddings();

  const hub = await connectHub(t, {
    requested: "full",
    depth: 0,
    cwd: github,
    env: { AGENT_HUB_STATE_DIR: state },
    embeddings,
    staleMs: 60000,
    now: () => 1000,
  });
  const { client } = hub;
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of ["find_files", "find_symbol", "semantic_search", "project_index", "get_skills"]) {
    assert.ok(names.includes(name), name);
  }
  assert.match(client.getInstructions(), /project_index/);
  assert.match(client.getInstructions(), /find_symbol/);
  assert.match(client.getInstructions(), /semantic_search/);

  // Inactive find_files keeps the baseline startup-cwd behavior.
  assert.equal((await call(client, "find_files", { query: "root-file" })).text, "root-file.js");
  assert.equal((await call(client, "find_symbol", { name: "rootFn" })).text, "root-file.js:1:17 function rootFn");
  assert.match((await call(client, "semantic_search", { query: "root" })).text, /active project/i);
  assert.match((await call(client, "project_index", { action: "status" })).text, /No active project/);
  const listedBefore = (await call(client, "project_index", { action: "list" })).text;
  assert.match(listedBefore, /projA \(not indexed\)/);
  assert.match(listedBefore, /projB \(not indexed\)/);
  assert.doesNotMatch(listedBefore, /outside/);

  // Paths outside the trusted startup folder, absolute paths and links are refused.
  for (const bad of ["../outside", path.join(base, "outside"), "projA/../projB"]) {
    const refused = await call(client, "project_index", { action: "activate", path: bad });
    assert.equal(refused.isError, true, bad);
  }
  let hasLink = false;
  try {
    fs.symlinkSync(outside, path.join(github, "linked-outside"), process.platform === "win32" ? "junction" : "dir");
    hasLink = true;
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }
  if (hasLink) {
    const refused = await call(client, "project_index", { action: "activate", path: "linked-outside" });
    assert.equal(refused.isError, true);
    assert.equal((await call(client, "project_index", { action: "status" })).isError, false);
  }
  // A failed activation does not disturb the current state (still inactive here).
  assert.match((await call(client, "project_index", { action: "status" })).text, /No active project/);

  const activatedA = await call(client, "project_index", { action: "activate", path: "projA" });
  assert.equal(activatedA.isError, false);
  assert.match(activatedA.text, /Active project: projA/);
  assert.match(activatedA.text, /Files: 1; Symbols: 1/);
  const dbA = indexDatabasePath(path.join(github, "projA"), { stateBase: state });
  assert.ok(fs.existsSync(dbA));
  assert.equal(path.basename(path.dirname(dbA)), canonicalRootHash(path.join(github, "projA")));

  assert.equal((await call(client, "find_files", { query: "a" })).text, "src/a.js");
  assert.match((await call(client, "find_symbol", { name: "alpha" })).text, /^src\/a\.js:1:\d+ function alpha$/);
  assert.match((await call(client, "semantic_search", { query: "alpha" })).text, /embeddings/i);
  const refreshedA = await call(client, "project_index", { action: "refresh", embeddings: true });
  assert.equal(refreshedA.isError, false);
  assert.match(refreshedA.text, /Vectors: 2/);
  assert.match(refreshedA.text, /Embeddings opt-in: on/);
  const semanticA = await call(client, "semantic_search", { query: "alpha greet" });
  assert.equal(semanticA.isError, false);
  assert.match(semanticA.text, /^0\.\d{4}  src\/a\.js:\d+-\d+/m);
  assert.doesNotMatch(semanticA.text, /export function/);

  // Switching projects changes find_files/find_symbol/semantic_search immediately.
  const activatedB = await call(client, "project_index", { action: "activate", path: "projB" });
  assert.equal(activatedB.isError, false);
  assert.match(activatedB.text, /Active project: projB/);
  assert.equal((await call(client, "find_files", { query: "b" })).text, "lib/b.py");
  assert.match((await call(client, "find_symbol", { name: "beta" })).text, /^lib\/b\.py:1:\d+ function beta$/);
  assert.match((await call(client, "find_symbol", { name: "alpha" })).text, /No workspace symbols/);
  assert.match((await call(client, "semantic_search", { query: "beta" })).text, /embeddings/i);
  assert.ok(fs.existsSync(dbA), "switching keeps the previous project's disk cache");

  // Switch back: the persisted vectors remain usable without re-embedding unchanged files.
  const callsBeforeSwitchBack = embedState.calls;
  const reactivatedA = await call(client, "project_index", { action: "activate", path: "projA" });
  assert.equal(reactivatedA.isError, false);
  assert.equal(embedState.calls, callsBeforeSwitchBack);
  assert.match((await call(client, "semantic_search", { query: "alpha" })).text, /src\/a\.js/);
  assert.ok(embedState.released >= 1, "switching releases the embedding model");

  const deactivated = await call(client, "project_index", { action: "deactivate" });
  assert.equal(deactivated.isError, false);
  assert.match(deactivated.text, /deactivated/i);
  assert.match((await call(client, "project_index", { action: "status" })).text, /No active project/);
  assert.ok(fs.existsSync(dbA), "deactivation keeps the disk cache");
  const listedAfter = (await call(client, "project_index", { action: "list" })).text;
  assert.match(listedAfter, /projA \(indexed\)/);
  assert.match(listedAfter, /projB \(indexed\)/);
  // Inactive find_files returns to the baseline trusted startup root.
  assert.match((await call(client, "find_files", { query: "root-file" })).text, /root-file\.js/);
  assert.ok(embedState.released >= 1);
});

test("incremental metadata reuse across restarts, ignored/removed detection, and no raw source persisted", async (t) => {
  const base = tempDir(t, "hub-pi-inc-");
  const project = path.join(base, "project");
  const state = path.join(base, "state");
  const marker = "RAW_SOURCE_MARKER_DO_NOT_PERSIST_7f3a";
  writeFixture(project, "src/a.js", `// ${marker}\nexport function alpha() {\n  return "${marker}";\n}\n`);
  writeFixture(project, "src/b.js", "export function beta() {}\n");
  writeFixture(project, "src/old.js", "export function oldOne() {}\n");
  const { module: embeddings, state: embedState } = mockEmbeddings();

  const first = createProjectIndex({ root: project, stateBase: state, embeddings, staleMs: 60000, now: () => 1000 });
  const activated = await first.activate(".", { embeddings: true });
  assert.equal(activated.text.includes("Files: 3"), true, activated.text);
  assert.ok(embedState.calls >= 1);
  const dbPath = indexDatabasePath(project, { stateBase: state });
  assert.ok(fs.existsSync(dbPath));
  const callsAfterFirst = embedState.calls;
  await first.deactivate();

  // Restart: unchanged files reuse persisted metadata, symbols and vectors with no new embedding work.
  const second = createProjectIndex({ root: project, stateBase: state, embeddings, staleMs: 60000, now: () => 2000 });
  const restarted = await second.activate(".", { embeddings: true });
  assert.match(restarted.text, /Last refresh: rescanned 3 files: 0 new or changed, 3 unchanged, 0 removed/);
  assert.equal(embedState.calls, callsAfterFirst);
  assert.match(formatFindSymbolResult(await second.findSymbol({ name: "alpha" })), /src\/a\.js:2:\d+ function alpha/);

  // Modify one file, delete one, and ignore another; refresh reuses the rest and removes stale rows.
  writeFixture(project, "src/a.js", `// ${marker}\nexport function alpha() {}\nexport function addedSymbol() {}\n`);
  fs.rmSync(path.join(project, "src", "old.js"));
  writeFixture(project, ".gitignore", "src/b.js\n");
  const textsBeforeChange = embedState.texts.length;
  const refreshed = await second.refresh(undefined, { embeddings: true });
  assert.match(refreshed.text, /Files: 1; Symbols: 2/);
  assert.match(refreshed.text, /Last refresh: rescanned 1 file: 1 new or changed, 0 unchanged, 2 removed/);
  const newTexts = embedState.texts.slice(textsBeforeChange);
  assert.ok(newTexts.some((text) => text.includes("src/a.js")));
  assert.ok(!newTexts.some((text) => text.includes("src/b.js") || text.includes("src/old.js")));
  assert.match(formatFindSymbolResult(await second.findSymbol({ name: "addedSymbol" })), /src\/a\.js:3:\d+ function addedSymbol/);
  assert.match(formatFindSymbolResult(await second.findSymbol({ name: "oldOne" })), /No workspace symbols/);
  assert.match(formatFindFilesResult(await second.findFiles({ query: "b.js" })), /No workspace source paths/);
  assert.match(formatSemanticResult(await second.semanticSearch({ query: "alpha" })), /src\/a\.js/);

  // Check the database itself contains metadata/vectors, not raw source text.
  const sqlite = await openSqlite(dbPath, { readOnly: true });
  try {
    const fileRows = sqlite.prepare("SELECT rel_path FROM files ORDER BY rel_path").all().map((row) => row.rel_path);
    assert.deepEqual(fileRows, ["src/a.js"]);
    const vectorRows = sqlite.prepare("SELECT dim, vector FROM vectors").all();
    assert.ok(vectorRows.length >= 2);
    for (const row of vectorRows) {
      const bytes = Buffer.from(row.vector);
      assert.equal(bytes.byteLength, row.dim * 4);
      let sum = 0;
      for (let i = 0; i < row.dim; i++) sum += bytes.readFloatLE(i * 4) ** 2;
      assert.ok(Math.abs(sum - 1) < 1e-4, "stored vectors must be normalized");
    }
  } finally {
    sqlite.close();
  }
  const bytes = fs.readFileSync(dbPath);
  assert.equal(bytes.includes(Buffer.from(marker)), false, "raw source text must not be persisted");
  await second.close();
});

test("stale or tampered database rows are scope-checked and metadata mismatch fails closed until refresh", async (t) => {
  const base = tempDir(t, "hub-pi-tamper-");
  const github = path.join(base, "github");
  const project = path.join(github, "project");
  const outside = path.join(base, "outside");
  const state = path.join(base, "state");
  writeFixture(project, "src/ok.js", "export function ok() {}\n");
  writeFixture(outside, "secret.js", "export function leaked() {}\n");
  const { module: embeddings } = mockEmbeddings();

  const manager = createProjectIndex({
    root: github, stateBase: state, embeddings, staleMs: 600000, now: () => 1000,
  });
  await manager.activate("project", { embeddings: true });
  const dbPath = indexDatabasePath(project, { stateBase: state });
  const metaUp = await openSqlite(dbPath);
  try {
    const meta = Object.fromEntries(metaUp.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
    const model = meta.embedding_model;
    assert.ok(model);
    const insertFile = metaUp.prepare("INSERT OR REPLACE INTO files(rel_path, size, mtime_ns, ctime_ns, dev, ino, symbols_state, embed_state, embed_model, truncated) VALUES(?, ?, ?, ?, ?, ?, 1, 1, ?, 0)");
    const insertSymbol = metaUp.prepare("INSERT INTO symbols(rel_path, name, kind, line, column, end_line, container) VALUES(?, ?, 'function', 1, 1, 1, NULL)");
    const insertVector = metaUp.prepare("INSERT OR REPLACE INTO vectors(rel_path, kind, chunk_index, start_line, end_line, symbol_name, model, dim, vector) VALUES(?, 'file', 0, 1, 1, NULL, ?, ?, ?)");
    const vector = Buffer.alloc(8);
    vector.writeFloatLE(1, 0);
    vector.writeFloatLE(0, 4);
    for (const [rel, name] of [["../outside/secret.js", "leaked"], ["/abs/secret.js", "leakedAbs"], ["private/secret.js", "leakedPrivate"]]) {
      insertFile.run(rel, 10, "1", "1", "1", "1", model);
      insertSymbol.run(rel, name);
      insertVector.run(rel, model, 2, vector);
    }
    const linkPath = path.join(project, "linked.js");
    let hasLink = false;
    try {
      fs.symlinkSync(path.join(outside, "secret.js"), linkPath, "file");
      hasLink = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
    }
    if (hasLink) {
      insertFile.run("linked.js", 10, "1", "1", "1", "1", model);
      insertSymbol.run("linked.js", "leakedLink");
      insertVector.run("linked.js", model, 2, vector);
    }
  } finally {
    metaUp.close();
  }

  const files = formatFindFilesResult(await manager.findFiles({ query: "secret" }));
  assert.doesNotMatch(files, /\.\.\/outside|\/abs\/|private\/|linked\.js/);
  assert.match(formatFindFilesResult(await manager.findFiles({ query: "ok" })), /^src\/ok\.js$/m);
  const symbols = formatFindSymbolResult(await manager.findSymbol({ name: "leaked" }));
  assert.match(symbols, /No workspace symbols/);
  const semantic = formatSemanticResult(await manager.semanticSearch({ query: "leaked secret" }));
  assert.doesNotMatch(semantic, /\.\.\/outside|\/abs\/|private\/|linked\.js/);
  assert.match(semantic, /src\/ok\.js/);

  // Tampering with the stored root metadata fails closed instead of leaking another root's rows.
  const metaBad = await openSqlite(dbPath);
  try {
    metaBad.prepare("UPDATE meta SET value = ? WHERE key = 'root_hash'").run("0".repeat(32));
  } finally {
    metaBad.close();
  }
  const failFiles = await manager.findFiles({ query: "ok" });
  assert.match(failFiles.error, /metadata does not match/);
  assert.equal((await manager.findSymbol({ name: "ok" })).error !== undefined, true);
  assert.match((await manager.semanticSearch({ query: "ok" })).error, /metadata does not match/);

  // Refreshing rebuilds the mismatched index atomically and removes the tampered rows.
  const rebuilt = await manager.refresh(undefined, { embeddings: true });
  assert.equal(rebuilt.error, undefined);
  assert.match(rebuilt.text, /Files: 1; Symbols: 1/);
  const check = await openSqlite(dbPath, { readOnly: true });
  try {
    const rows = check.prepare("SELECT rel_path FROM files ORDER BY rel_path").all().map((r) => r.rel_path);
    assert.deepEqual(rows, ["src/ok.js"]);
  } finally {
    check.close();
  }
  await manager.close();
});

test("helpers query existing indexes for their exact assigned root and get no management tools", async (t) => {
  const base = tempDir(t, "hub-pi-helper-");
  const github = path.join(base, "github");
  const project = path.join(github, "project");
  const other = path.join(base, "other");
  const state = path.join(base, "state");
  writeFixture(project, "src/app.js", "export function greet() {}\n");
  writeFixture(other, "outside.js", "export function outside() {}\n");
  const { module: embeddings, state: embedState } = mockEmbeddings();

  const builder = createProjectIndex({ root: github, stateBase: state, embeddings, staleMs: 60000, now: () => 1000 });
  await builder.activate("project", { embeddings: true });
  await builder.deactivate();
  const dbPath = indexDatabasePath(project, { stateBase: state });
  assert.ok(fs.existsSync(dbPath));

  const helperHub = await connectHub(t, {
    requested: "skills-only",
    depth: 1,
    cwd: other,
    config: { helperTools: "all" },
    env: { [WORKSPACE_ROOT_ENV]: project, AGENT_HUB_STATE_DIR: state },
    embeddings,
    staleMs: 60000,
  });
  const helper = helperHub.client;
  const names = (await helper.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "changed_symbols", "file_outline", "find_callers", "find_dependencies", "find_files", "find_references", "find_symbol",
    "get_skills", "get_symbol_source", "hybrid_search", "impact_analysis", "inspect_file", "keyword_search", "lsp_lookup",
    "semantic_search", "symbol_context", "text_search",
  ]);
  assert.match(helper.getInstructions(), /find_symbol/);
  assert.match(helper.getInstructions(), /semantic_search/);
  assert.doesNotMatch(helper.getInstructions(), /project_index/);

  assert.equal((await call(helper, "find_files", { query: "app" })).text, "src/app.js");
  assert.match((await call(helper, "find_symbol", { name: "greet" })).text, /^src\/app\.js:1:\d+ function greet$/);
  assert.match((await call(helper, "semantic_search", { query: "greet hello" })).text, /^0\.\d{4}  src\/app\.js:/m);
  const callsAfterQuery = embedState.calls;
  assert.ok(callsAfterQuery >= 1);

  // Extra scope arguments cannot escape the assigned root.
  const escaped = await call(helper, "find_files", { query: "outside", cwd: other, path: other });
  assert.doesNotMatch(escaped.text, /outside\.js/);
  const escapedSymbol = await call(helper, "find_symbol", { name: "outside" });
  assert.match(escapedSymbol.text, /No workspace symbols/);

  // Helpers cannot call project_index even if a client sends it directly.
  const management = await helper.callTool({ name: "project_index", arguments: { action: "list" } }).catch((err) => err);
  assert.ok(management instanceof Error || management.isError === true);

  // A live helper refresh must remain visible without writing to the shared database.
  writeFixture(project, "src/new.js", "export function brandNew() {}\n");
  assert.equal((await call(helper, "find_files", { query: "new.js", refresh: true })).text, "src/new.js");
  assert.equal((await call(helper, "find_files", { query: "new.js" })).text, "src/new.js");
  const snapshot = await openSqlite(dbPath, { readOnly: true });
  try {
    assert.equal(snapshot.prepare("SELECT COUNT(*) AS n FROM files WHERE rel_path = ?").get("src/new.js").n, 0);
  } finally {
    snapshot.close();
  }

  // Without a persisted index, baseline in-memory lookup still works; semantic search says why not.
  const noIndexHelper = createHelperIndex({
    root: project, stateBase: path.join(base, "no-state"), embeddings, staleMs: 60000,
  });
  assert.equal(formatFindFilesResult(await noIndexHelper.findFiles({ query: "app" })), "src/app.js");
  assert.match(formatFindSymbolResult(await noIndexHelper.findSymbol({ name: "greet" })), /src\/app\.js:1:\d+ function greet/);
  assert.match((await noIndexHelper.semanticSearch({ query: "greet" })).error, /persisted project index/);
  await noIndexHelper.close();
  await helperHub.closeWorkspace();
});

test("embeddings are opt-in, model-checked, validated, and released on deactivate", async (t) => {
  const base = tempDir(t, "hub-pi-emb-");
  const github = path.join(base, "github");
  const project = path.join(github, "project");
  const state = path.join(base, "state");
  writeFixture(project, "src/alpha.js", "export function greet() { return 'hello'; }\n");
  writeFixture(project, "src/beta.py", "def python_service():\n    return 2\n");

  const first = mockEmbeddings({ model: "model-one", dim: 5 });
  const manager = createProjectIndex({
    root: github, stateBase: state, embeddings: first.module, staleMs: 60000, now: () => 1000,
  });
  assert.match((await manager.semanticSearch({ query: "hello" })).error, /active project/i);
  const activated = await manager.activate("project", { embeddings: false });
  assert.equal(activated.error, undefined);
  assert.equal(first.state.calls, 0, "embeddings are opt-in and must not load without opt-in");
  assert.match((await manager.semanticSearch({ query: "hello" })).error, /No embeddings are stored/);
  await manager.refresh(undefined, { embeddings: true });
  assert.ok(first.state.calls >= 1);
  const ranked = await manager.semanticSearch({ query: "hello greet alpha" });
  assert.equal(ranked.error, undefined);
  assert.equal(ranked.matches[0].path, "src/alpha.js");
  assert.ok(ranked.matches[0].score > ranked.matches[1].score);
  assert.ok(ranked.matches.every((match) => match.score <= 1.000001 && match.score >= -1.000001));
  const releasedBefore = first.state.released;
  await manager.deactivate();
  assert.ok(first.state.released > releasedBefore, "deactivation releases the embedding model");
  assert.ok(fs.existsSync(indexDatabasePath(project, { stateBase: state })));

  // A different embedding model makes old vectors fail with a clear mismatch; refresh rebuilds them.
  const second = mockEmbeddings({ model: "model-two", dim: 5 });
  const manager2 = createProjectIndex({
    root: github, stateBase: state, embeddings: second.module, staleMs: 60000, now: () => 2000,
  });
  await manager2.activate("project", { embeddings: false });
  assert.match((await manager2.semanticSearch({ query: "hello" })).error, /built with model "model-one"/);
  await manager2.refresh(undefined, { embeddings: true });
  assert.equal((await manager2.semanticSearch({ query: "hello" })).error, undefined);
  assert.ok(second.state.calls >= 1);

  for (const args of [
    null,
    {},
    { query: "" },
    { query: "   " },
    { query: "x".repeat(1001) },
    { query: "ok", limit: 0 },
    { query: "ok", limit: 99 },
    { query: "ok", refresh: "yes" },
  ]) {
    const result = await manager2.semanticSearch(args);
    assert.equal(typeof result.error, "string", JSON.stringify(args));
  }
  for (const args of [
    null,
    {},
    { name: "" },
    { name: "x".repeat(201) },
    { name: "ok", kind: "not valid!" },
    { name: "ok", limit: 0 },
    { name: "ok", refresh: "yes" },
  ]) {
    const result = await manager2.findSymbol(args);
    assert.equal(typeof result.error, "string", JSON.stringify(args));
  }
  await manager2.close();
});

test("semantic scoring keeps one best hit per path normally and several chunk ranges for hybrid fusion", async t => {
  const root = fs.realpathSync.native(tempDir(t, "hub-pi-ranges-"));
  writeFixture(root, "src/a.js", "export function alpha() {}\n");
  const items = [
    { relPath:"src/a.js", kind:"file", chunkIndex:0, startLine:1, endLine:80, stamp:"", model:"mock", dim:2,
      vector:new Float32Array([0.5, 0.866]) },
    { relPath:"src/a.js", kind:"chunk", chunkIndex:1, startLine:1, endLine:20, stamp:"", model:"mock", dim:2,
      vector:new Float32Array([1, 0]) },
    { relPath:"src/a.js", kind:"chunk", chunkIndex:2, startLine:60, endLine:79, stamp:"", model:"mock", dim:2,
      vector:new Float32Array([0.8, 0.6]) },
  ];
  const args = {
    items, graph:null, query:"alpha",
    embedder:{ embedTexts: async () => [new Float32Array([1, 0])] },
    model:"mock", expectedModel:"mock", rootReal:root, limit:10, truncated:false,
    validateQueryVector: vector => vector,
  };
  const normal = await scoringSearch(args);
  assert.deepEqual(normal.matches.map(hit => [hit.startLine, hit.endLine]), [[1, 20]]);
  const ranges = await scoringSearch({ ...args, chunkRanges:true });
  assert.deepEqual(ranges.matches.map(hit => [hit.kind, hit.startLine, hit.endLine]),
    [["chunk", 1, 20], ["chunk", 60, 79]]);
  const limited = await scoringSearch({ ...args, chunkRanges:true, limit:1 });
  assert.equal(limited.matches.length, 1);
});

test("manager and helper hybrid searches both receive semantic chunk ranges", async t => {
  const base = tempDir(t, "hub-pi-hybrid-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", Array.from({ length: 4 }, (_, i) =>
    `export function fn${i}Alpha() {\n  return ${i};\n}`).join("\n") + "\n");
  const embeddings = mockEmbeddings().module;
  const manager = createProjectIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000 });
  const helper = createHelperIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".", { embeddings: true });
    for (const target of [manager, helper]) {
      const hybrid = await target.advanced("hybrid_search", { query: "alpha" });
      assert.match(hybrid, /src\/a\.js:\d+-\d+  fn\d+Alpha\(\)/);
      // No word of this query is in the code, so only a vector can find the file, and only a chunk has a range.
      assert.match(await target.advanced("hybrid_search", { query: "hello" }), /^src\/a\.js:\d+-\d+/m);
    }
    assert.match(formatSemanticResult(await helper.semanticSearch({ query: "alpha" })),
      /^0\.\d{4}  src\/a\.js:\d+-\d+/m);
  } finally {
    await helper.close();
    await manager.close();
  }
});

test("graph cache is reused until analysis or the allowed file set changes", async t => {
  const base = tempDir(t, "hub-pi-graph-cache-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js",
    "export function target() {}\nexport function caller() { return target(); }\n");
  writeFixture(project, "src/other.js", "export function secondCaller() { return target(); }\n");
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const db = manager.active.db;
    const session = {};
    const metaMap = () => new Map(db.prepare("SELECT key, value FROM meta").all()
      .map(row => [String(row.key), String(row.value)]));
    const callers = async (allowed = () => true) => runSearch({
      db, meta: metaMap(), session, allowed, read: () => "",
    }, "find_callers", { symbol: "target" });
    const builds = () => session.graphCache?.builds ?? 0;

    let text = await callers();
    assert.match(text, /secondCaller/);
    assert.match(text, /^  2 caller$/m);
    const initialBuilds = builds();
    assert.equal(initialBuilds, 1);
    await callers();
    assert.equal(builds(), initialBuilds, "unchanged query reuses the cached graph");
    text = await callers(file => file !== "src/other.js");
    assert.doesNotMatch(text, /secondCaller/);
    assert.equal(builds(), initialBuilds + 1, "allowed set change rebuilds");
    await callers();
    assert.equal(builds(), initialBuilds + 2);
    await manager.refresh(undefined, { embeddings: false });
    await callers();
    assert.equal(builds(), initialBuilds + 2, "idle refresh keeps the cache");

    writeFixture(project, "src/lib.js",
      "export function target() {}\nexport function caller() { return 1; }\n");
    await manager.refresh(undefined, { embeddings: false });
    text = await callers();
    assert.doesNotMatch(text, /^  \d+ caller$/m);
    assert.match(text, /^find_callers target: 1 call$/m);
    assert.equal(builds(), initialBuilds + 3, "an edit invalidates");

    fs.rmSync(path.join(project, "src", "other.js"));
    await manager.refresh(undefined, { embeddings: false });
    text = await callers();
    assert.match(text, /No callers found for "target"/);
    assert.equal(builds(), initialBuilds + 4, "a deletion invalidates");

    writeFixture(project, "src/extra.js", "export function extraCaller() { return target(); }\n");
    await manager.refresh(undefined, { embeddings: false });
    text = await callers();
    assert.match(text, /extraCaller/);
    const helper = createHelperIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
    try {
      assert.match(await helper.advanced("find_callers", { symbol: "target" }), /extraCaller/);
      writeFixture(project, ".gitignore", "src/extra.js\n");
      assert.doesNotMatch(await helper.advanced("find_callers", { symbol: "target" }), /src\/extra\.js/);
    } finally {
      await helper.close();
    }

    const manager2 = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
    const reader = await openSqlite(indexDatabasePath(project, { stateBase: base }), { readOnly: true });
    const readerSession = {};
    const readerCallers = async () => {
      const meta = new Map(reader.prepare("SELECT key, value FROM meta").all()
        .map(row => [String(row.key), String(row.value)]));
      return runSearch({
        db: reader, meta, session: readerSession, allowed: () => true, read: () => "",
      }, "find_callers", { symbol: "target" });
    };
    try {
      await manager2.activate(".", { embeddings: false });
      const before = await readerCallers();
      assert.equal(readerSession.graphCache.builds, 1, before);
      writeFixture(project, "src/new.js", "export function newCaller() { return target(); }\n");
      await manager2.refresh(undefined, { embeddings: false });
      const after = await readerCallers();
      assert.match(after, /newCaller/);
      assert.equal(readerSession.graphCache.builds, 2, "another connection refresh invalidates");
    } finally {
      reader.close();
      await manager2.close();
    }
  } finally {
    await manager.close();
  }
});

test("relations are stored compactly, corrupt rows are tolerated, and get_symbol_source skips relations", async t => {
  const base = tempDir(t, "hub-pi-compact-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js",
    "export function target() { return 1; }\nexport function caller() { return target(); }\n");
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const db = manager.active.db;
    assert.match(await manager.advanced("find_callers", { symbol: "target" }), /caller/);
    const stored = JSON.parse(db.prepare("SELECT relations FROM analysis WHERE rel_path = ?").get("src/lib.js").relations);
    assert.equal(Array.isArray(stored), false);
    assert.equal(Array.isArray(stored.strings), true);
    assert.equal(Array.isArray(stored.tuples), true);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT s.rel_path FROM symbols s WHERE s.name = ? COLLATE NOCASE")
      .all("target").map(row => row.detail).join(" ");
    assert.match(plan, /idx_symbols_name_nocase/);

    db.prepare("UPDATE analysis SET relations = ? WHERE rel_path = ?").run("{broken", "src/lib.js");
    assert.match(await manager.advanced("get_symbol_source", { symbol: "target" }), /return 1/);
    const helper = createHelperIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
    try {
      assert.match(await helper.advanced("get_symbol_source", { symbol: "target" }), /return 1/);
      assert.match(await helper.advanced("find_callers", { symbol: "target" }), /No callers found for "target"/);
    } finally {
      await helper.close();
    }
    db.prepare("UPDATE analysis SET relations = ? WHERE rel_path = ?")
      .run(JSON.stringify([{ kind: "call", target: "target", caller: "caller", line: 2, column: 34 }]), "src/lib.js");
    const oldHelper = createHelperIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
    try {
      assert.match(await oldHelper.advanced("find_callers", { symbol: "target" }), /^  2 caller$/m);
    } finally {
      await oldHelper.close();
    }
  } finally {
    await manager.close();
  }
});

test("graph cache key follows stored file stamps even without meta changes", async t => {
  const base = tempDir(t, "hub-pi-stamp-cache-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js", "export function target() { return 1; }\n");
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const db = manager.active.db;
    const session = {};
    const call = async () => runSearch({
      db, meta: new Map(db.prepare("SELECT key, value FROM meta").all()
        .map(row => [String(row.key), String(row.value)])),
      session, allowed: () => true, read: () => "",
    }, "find_callers", { symbol: "target" });
    assert.match(await call(), /No callers found/);
    assert.equal(session.graphCache.builds, 1);
    const beforeMeta = db.prepare("SELECT key, value FROM meta ORDER BY key").all();
    db.prepare("UPDATE files SET size = size + 1, mtime_ns = ? WHERE rel_path = ?").run("999", "src/lib.js");
    db.prepare("UPDATE analysis SET symbols = ?, relations = ? WHERE rel_path = ?").run(
      JSON.stringify([
        { name: "target", kind: "function", line: 1, column: 1, endLine: 1 },
        { name: "callerNow", kind: "function", line: 2, column: 1, endLine: 2 },
      ]),
      JSON.stringify([{ kind: "call", target: "target", caller: "callerNow", line: 2, column: 3 }]),
      "src/lib.js",
    );
    assert.match(await call(), /callerNow/);
    assert.equal(session.graphCache.builds, 2);
    assert.deepEqual(db.prepare("SELECT key, value FROM meta ORDER BY key").all(), beforeMeta);
  } finally {
    await manager.close();
  }
});

test("keyword_search filters verified hits before ranking and drops a changed top hit", async t => {
  const base = tempDir(t, "hub-pi-lazy-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function a() { return \"token token token token\"; }\n");
  writeFixture(project, "src/b.js", "export function b() { return \"token token\"; }\n");
  writeFixture(project, "src/c.js", "export function c() { return \"token\"; }\n");
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const db = manager.active.db;
    const session = {};
    const verified = [];
    const meta = () => new Map(db.prepare("SELECT key, value FROM meta").all()
      .map(row => [String(row.key), String(row.value)]));
    const text = await runSearch({
      db, meta: meta(), session, read: () => "",
      allowed: path => {
        verified.push(path);
        return path !== "src/a.js";
      },
    }, "keyword_search", { query: "token", limit: 1 });
    assert.match(text, /^src\/b\.js/m);
    assert.deepEqual(verified.slice().sort(), ["src/a.js", "src/b.js", "src/c.js"]);

    writeFixture(project, "src/a.js", "export function a() { return \"token token token token changed\"; }\n");
    const fresh = await manager.advanced("keyword_search", { query: "token", limit: 1 });
    assert.match(fresh, /^src\/b\.js/m);
    assert.doesNotMatch(fresh, /^src\/a\.js/m);
  } finally {
    await manager.close();
  }
});

test("embedding refresh reuses unchanged chunk vectors, updates line ranges and skips model work on touch", async t => {
  const base = tempDir(t, "hub-pi-reembed-");
  const project = path.join(base, "project");
  const initial = [
    "export function first() {",
    "  return 1;",
    "}",
    "export function second() {",
    "  return 2;",
    "}",
    "export function third() {",
    "  return 3;",
    "}",
  ].join("\n") + "\n";
  writeFixture(project, "src/long.js", initial);
  const { module: embeddings, state: embedState } = mockEmbeddings();
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000,
  });
  try {
    await manager.activate(".", { embeddings: true });
    const db = manager.active.db;
    const rows = () => db.prepare(`
      SELECT kind, chunk_index, start_line, end_line, symbol_name, text_hash, vector
      FROM vectors WHERE rel_path = ? ORDER BY kind, chunk_index
    `).all("src/long.js");
    const before = rows();
    assert.ok(before.length >= 4);
    assert.ok(before.every(row => typeof row.text_hash === "string" && row.text_hash.length > 0));
    assert.ok(embedState.texts.every(text => !/long\.js:\d+-\d+/.test(text)));
    const secondBefore = before.find(row => row.symbol_name === "second");
    assert.ok(secondBefore);
    const fileBefore = before.find(row => row.kind === "file");
    const beforeCount = embedState.texts.length;

    writeFixture(project, "src/long.js", initial.replace("export function first() {\n", "export function first() {\n  // inserted\n"));
    await manager.refresh(undefined, { embeddings: true });
    const newTexts = embedState.texts.slice(beforeCount);
    assert.equal(newTexts.length, 2, "only the file vector and changed first chunk are embedded");
    assert.ok(newTexts.every(text => !/long\.js:\d+-\d+/.test(text)));
    const after = rows();
    const secondAfter = after.find(row => row.symbol_name === "second");
    assert.equal(secondAfter.start_line, secondBefore.start_line + 1);
    assert.equal(secondAfter.text_hash, secondBefore.text_hash);
    assert.equal(Buffer.from(secondAfter.vector).toString("hex"), Buffer.from(secondBefore.vector).toString("hex"));
    assert.equal(after.find(row => row.kind === "file").end_line, fileBefore.end_line + 1);

    const touchCount = embedState.texts.length;
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(path.join(project, "src", "long.js"), future, future);
    await manager.refresh(undefined, { embeddings: true });
    assert.equal(manager.active.summary.changed, 1);
    assert.equal(embedState.texts.length, touchCount, "an unchanged file after touch re-embeds nothing");
  } finally {
    await manager.close();
  }
});

test("a model change re-embeds every vector", async t => {
  const base = tempDir(t, "hub-pi-model-change-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n");
  const first = mockEmbeddings({ model: "model-one", dim: 5 });
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings: first.module, staleMs: 60000, now: () => 1000,
  });
  await manager.activate(".", { embeddings: true });
  const vectorCount = Number(manager.active.db.prepare("SELECT COUNT(*) AS n FROM vectors").get().n);
  await manager.close();
  const second = mockEmbeddings({ model: "model-two", dim: 5 });
  const changed = createProjectIndex({
    root: project, stateBase: base, embeddings: second.module, staleMs: 60000, now: () => 2000,
  });
  try {
    await changed.activate(".", { embeddings: true });
    assert.equal(second.state.texts.length, vectorCount);
    const rows = changed.active.db.prepare("SELECT DISTINCT model FROM vectors").all();
    assert.deepEqual(rows.map(row => row.model), ["model-two"]);
  } finally {
    await changed.close();
  }
});

test("an old chunk version rebuilds PowerShell passages while unchanged passages keep their vectors", async t => {
  const base = tempDir(t, "hub-pi-ps-chunks-");
  const project = path.join(base, "project");
  const psText = [
    "function Expand-Download {",
    "    Write-Note 'Checking...'",
    "    if ((Get-Sha256 $archive) -ne $Sha256) {",
    "        throw 'checksum mismatch'",
    "    }",
    "}",
    "function Install-Runtime {",
    "    Expand-Download",
    "}",
  ].join("\n") + "\n";
  writeFixture(project, "packaging/install.ps1", psText);
  writeFixture(project, "src/stable.js", "export function stable() {\n  return 1;\n}\n");
  const { module: embeddings, state: embedState } = mockEmbeddings();
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000,
  });
  try {
    await manager.activate(".", { embeddings: true });
    const db = manager.active.db;
    const oldPassages = db.prepare(
      "SELECT first_line, last_line FROM passages WHERE rel_path = ? ORDER BY first_line, last_line",
    ).all("packaging/install.ps1");
    assert.deepEqual(oldPassages.map((row) => [row.first_line, row.last_line]), [[1, 6], [7, 9]]);

    // Simulate an index written before PowerShell AST chunks existed.
    db.prepare("UPDATE meta SET value = ? WHERE key = 'chunk_version'").run("true:4");
    db.prepare("UPDATE meta SET value = ? WHERE key = 'symbol_version'").run("6");
    db.prepare("DELETE FROM passages WHERE rel_path = ?").run("packaging/install.ps1");
    db.prepare("INSERT INTO passages(rel_path, first_line, last_line) VALUES(?, ?, ?)")
      .run("packaging/install.ps1", 1, 48);
    db.prepare("DELETE FROM vectors WHERE rel_path = ? AND kind = 'chunk'").run("packaging/install.ps1");

    const beforeTexts = embedState.texts.length;
    const refreshed = await manager.refresh(undefined, { embeddings: true });
    assert.equal(refreshed.error, undefined);
    const newTexts = embedState.texts.slice(beforeTexts);
    assert.ok(newTexts.some((text) => text.startsWith("packaging/install.ps1 Expand-Download\n")));
    assert.ok(newTexts.some((text) => text.startsWith("packaging/install.ps1 Install-Runtime\n")));
    assert.equal(newTexts.some((text) => text.includes("src/stable.js")), false);
    assert.equal(newTexts.some((text) => text.startsWith("packaging/install.ps1\n")), false,
      "the unchanged file-level vector is reused by hash");

    const passages = db.prepare(
      "SELECT first_line, last_line FROM passages WHERE rel_path = ? ORDER BY first_line, last_line",
    ).all("packaging/install.ps1");
    assert.deepEqual(passages.map((row) => [row.first_line, row.last_line]), [[1, 6], [7, 9]]);
    const chunkRows = db.prepare(`
      SELECT chunk_index, start_line, end_line, symbol_name FROM vectors
      WHERE rel_path = ? AND kind = 'chunk' ORDER BY chunk_index
    `).all("packaging/install.ps1");
    assert.deepEqual(chunkRows.map((row) => [row.start_line, row.end_line, row.symbol_name]), [
      [1, 6, "Expand-Download"],
      [7, 9, "Install-Runtime"],
    ]);
    const symbols = db.prepare(
      "SELECT name, kind, line, end_line FROM symbols WHERE rel_path = ? ORDER BY line",
    ).all("packaging/install.ps1");
    assert.deepEqual(symbols.map((row) => [row.name, row.kind, row.line, row.end_line]), [
      ["Expand-Download", "function", 1, 6],
      ["Install-Runtime", "function", 7, 9],
    ]);
  } finally {
    await manager.close();
  }
});

test("chunk version rebuild does not count old vectors as retained against the vector budget", async t => {
  const base = tempDir(t, "hub-pi-ps-budget-");
  const project = path.join(base, "project");
  writeFixture(project, "a.ps1", "function Alpha-One {\n  return 1\n}\n");
  writeFixture(project, "b.ps1", "function Beta-Two {\n  return 2\n}\n");
  const { module: embeddings, state: embedState } = mockEmbeddings();
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, limits: { MAX_TOTAL_VECTORS: 4 },
    staleMs: 60000, now: () => 1000,
  });
  try {
    const activated = await manager.activate(".", { embeddings: true });
    assert.equal(activated.error, undefined);
    assert.match(activated.text, /Truncated: no$/m);
    const db = manager.active.db;
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM vectors").get().n), 4);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'chunk_version'").run("true:4");
    const beforeTexts = embedState.texts.length;
    const refreshed = await manager.refresh(undefined, { embeddings: true });
    assert.equal(refreshed.error, undefined);
    assert.match(refreshed.text, /Truncated: no$/m);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM vectors").get().n), 4);
    assert.equal(embedState.texts.length, beforeTexts, "unchanged chunk texts reuse stored vectors");
  } finally {
    await manager.close();
  }
});

test("stored embedding chunk version matches the version the manager expects", async t => {
  const base = fs.realpathSync(tempDir(t, "hub-pi-chunk-version-"));
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function one() {\n  return 1;\n}\n");
  const { module: embeddings } = mockEmbeddings();
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000,
  });
  try {
    await manager.activate(".", { embeddings: true });
    const row = manager.active.db.prepare("SELECT value FROM meta WHERE key = 'chunk_version'").get();
    assert.equal(row?.value, "true:" + EMBEDDING_CHUNK_VERSION);
  } finally {
    await manager.close();
  }
  const reports = [];
  planIndexes({ stateBase: base, report: (id, message, status) => reports.push({ id, message, status }) });
  assert.ok(reports.some((report) => /metadata current/.test(report.message)));
  assert.equal(
    reports.some((report) => report.id === "indexes" && /Embedding refresh pending/.test(report.message)),
    false,
  );
});

test("sorted embedding batches still store every vector on its own chunk and duplicate", async t => {
  const base = tempDir(t, "hub-pi-order-");
  const project = path.join(base, "project");
  for (let fileIndex = 0; fileIndex < 6; fileIndex += 1) {
    const lines = [];
    for (let lineIndex = 0; lineIndex < 2 + fileIndex * 4; lineIndex += 1) {
      lines.push(`  const value${lineIndex} = ${lineIndex};`);
    }
    writeFixture(project, `src/f${fileIndex}.js`,
      `export function fn${fileIndex}() {\n${lines.join("\n")}\n  return ${fileIndex};\n}\n`);
  }
  writeFixture(project, "src/dup.js",
    "export function dup() { return 1; }\nexport function dup() { return 1; }\n");
  const seenTexts = [];
  const deriveVector = (digest) => {
    const vector = new Float32Array(8);
    let norm = 0;
    for (let i = 0; i < 8; i += 1) {
      vector[i] = (digest[i] + 1) / 256;
      norm += vector[i] * vector[i];
    }
    const inverse = 1 / Math.sqrt(norm);
    for (let i = 0; i < 8; i += 1) vector[i] *= inverse;
    return vector;
  };
  const embeddings = {
    EMBEDDING_MODEL: "mock-order-v1",
    async embedTexts(texts) {
      seenTexts.push(...texts);
      return texts.map((text) => deriveVector(createHash("sha256").update(text).digest()));
    },
  };
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, limits: { MAX_EMBED_BATCH: 3 },
    staleMs: 60000, now: () => 1000,
  });
  try {
    await manager.activate(".", { embeddings: true });
    assert.ok(seenTexts.length > 6, "fixture spans several batches");
    for (let i = 1; i < seenTexts.length; i += 1) {
      assert.ok(seenTexts[i - 1].length <= seenTexts[i].length, "batches are ordered by input length");
    }
    const rows = manager.active.db.prepare(`
      SELECT rel_path, kind, chunk_index, start_line, end_line, symbol_name, dim, vector, text_hash
      FROM vectors ORDER BY rel_path, kind, chunk_index
    `).all();
    const textsByHash = new Map(seenTexts.map((text) => [
      createHash("sha256").update(text).digest("hex"), text,
    ]));
    for (const row of rows) {
      const inputText = textsByHash.get(row.text_hash);
      assert.ok(inputText, `no embedded input matches ${row.rel_path} ${row.kind} ${row.chunk_index}`);
      const prefix = `${row.rel_path}${row.kind === "chunk" && row.symbol_name ? " " + row.symbol_name : ""}\n`;
      assert.ok(inputText.startsWith(prefix), `${row.rel_path} ${row.kind} has another chunk's text`);
      const expected = deriveVector(Buffer.from(row.text_hash, "hex"));
      const bytes = Buffer.from(row.vector);
      assert.equal(row.dim, expected.length);
      for (let i = 0; i < expected.length; i += 1) {
        assert.ok(Math.abs(bytes.readFloatLE(i * 4) - expected[i]) < 1e-6,
          `vector mismatch at ${row.rel_path} ${row.kind} ${row.chunk_index}`);
      }
    }
    const duplicates = rows.filter((row) => row.rel_path === "src/dup.js" && row.kind === "chunk");
    assert.equal(duplicates.length, 2);
    assert.equal(duplicates[0].text_hash, duplicates[1].text_hash);
    assert.equal(Buffer.from(duplicates[0].vector).toString("hex"),
      Buffer.from(duplicates[1].vector).toString("hex"));
    assert.equal(rows.length, seenTexts.length + 1, "only the duplicate chunk was not embedded twice");
  } finally {
    await manager.close();
  }
});

test("legacy databases without text_hash upgrade and read-only helpers query them; bad vectors miss", async t => {
  const base = tempDir(t, "hub-pi-hash-migration-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js",
    "export function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n");
  const first = mockEmbeddings({ model: "model-one", dim: 5 });
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings: first.module, staleMs: 60000, now: () => 1000,
  });
  await manager.activate(".", { embeddings: true });
  const dbPath = indexDatabasePath(project, { stateBase: base });
  const vectorCount = Number(manager.active.db.prepare("SELECT COUNT(*) AS n FROM vectors").get().n);
  await manager.close();
  let db = await openSqlite(dbPath);
  try {
    db.exec("ALTER TABLE vectors DROP COLUMN text_hash");
  } finally {
    db.close();
  }
  const helper = createHelperIndex({ root: project, stateBase: base, embeddings: first.module, staleMs: 60000, now: () => 1000 });
  try {
    const found = formatSemanticResult(await helper.semanticSearch({ query: "return 1" }));
    assert.match(found, /src\/a\.js/);
  } finally {
    await helper.close();
  }
  const upgraded = createProjectIndex({
    root: project, stateBase: base, embeddings: first.module, staleMs: 60000, now: () => 1000,
  });
  try {
    await upgraded.activate(".", { embeddings: true });
    const columns = upgraded.active.db.prepare("PRAGMA table_info(vectors)").all().map(row => row.name);
    assert.ok(columns.includes("text_hash"));
    const beforeTouch = first.state.texts.length;
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(path.join(project, "src", "a.js"), future, future);
    await upgraded.refresh(undefined, { embeddings: true });
    assert.equal(first.state.texts.length - beforeTouch, vectorCount, "NULL hashes re-embed everything");
    const rows = upgraded.active.db.prepare(`
      SELECT kind, chunk_index, symbol_name, text_hash FROM vectors ORDER BY kind, chunk_index
    `).all();
    const chunk = rows.find(row => row.symbol_name === "two") ?? rows.find(row => row.kind === "chunk");
    const otherChunk = rows.find(row => row.kind === "chunk" && row !== chunk);
    upgraded.active.db.prepare("UPDATE vectors SET vector = ? WHERE rel_path = ? AND kind = ? AND chunk_index = ?")
      .run(Buffer.from([0]), "src/a.js", chunk.kind, chunk.chunk_index);
    upgraded.active.db.prepare("UPDATE vectors SET text_hash = NULL WHERE rel_path = ? AND kind = ? AND chunk_index = ?")
      .run("src/a.js", otherChunk.kind, otherChunk.chunk_index);
    const beforeBad = first.state.texts.length;
    const later = new Date(Date.now() + 120000);
    fs.utimesSync(path.join(project, "src", "a.js"), later, later);
    await upgraded.refresh(undefined, { embeddings: true });
    assert.equal(first.state.texts.length - beforeBad, 2, "corrupt and NULL-hash vectors are re-embedded");
    const refreshedRows = upgraded.active.db.prepare("SELECT vector, text_hash FROM vectors").all();
    assert.ok(refreshedRows.every(row => typeof row.text_hash === "string" && row.text_hash.length > 0));
    assert.ok(refreshedRows.every(row => Buffer.from(row.vector).byteLength > 4));
  } finally {
    await upgraded.close();
  }
});

test("a watched full project skips rescans while clean and rebuilds after real changes", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-watch-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function alpha() { return 1; }\n");
  // A folder made right before the scan counts as changed, which costs one harmless extra check.
  await new Promise(resolve => setTimeout(resolve, 200));
  const events = [];
  const originalWatch = fs.watch;
  t.after(() => { fs.watch = originalWatch; });
  fs.watch = (root, options, callback) => originalWatch(root, options, (...event) => {
    events.push(event.join(" "));
    callback(...event);
  });
  let clock = 1000;
  const manager = createProjectIndex({
    root: project, stateBase: base, staleMs: 2000, now: () => clock, watch: true,
  });
  try {
    await manager.activate(".");
    const watcher = manager.watcher;
    assert.equal(watcher.enabled, true);
    let refreshes = 0;
    let driftChecks = 0;
    const refresh = manager.refreshContext.bind(manager);
    manager.refreshContext = async (...args) => {
      refreshes += 1;
      return refresh(...args);
    };
    const drift = manager.driftNote.bind(manager);
    manager.driftNote = (...args) => {
      driftChecks += 1;
      return drift(...args);
    };
    assert.match(await manager.advanced("keyword_search", { query: "alpha" }), /src\/a\.js/);
    assert.equal(refreshes, 0);
    assert.equal(driftChecks, 0, "reading the project is no change, but these events counted: " + events.join(", "));
    clock += 10000;
    assert.match(await manager.advanced("keyword_search", { query: "alpha" }), /src\/a\.js/);
    assert.equal(refreshes, 0, "clean watcher skips the stale rescan");
    assert.equal(driftChecks, 0, "clean watcher skips the drift scan");

    writeFixture(project, "src/a.js", "export function beta() { return 2; }\n");
    const deadline = Date.now() + 3000;
    for (;;) {
      if (!(await watcher.isClean())) break;
      if (Date.now() >= deadline) throw new Error("watcher did not see the change");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    clock += 100;
    assert.match(await manager.advanced("keyword_search", { query: "beta" }), /src\/a\.js/);
    assert.equal(refreshes, 1);
    await manager.deactivate();
    assert.equal(manager.watcher, null);
    assert.equal(watcher.enabled, false);
  } finally {
    await manager.close();
  }
});

test("activation starts the watcher before its pre-scan and keeps pre-scan edits dirty", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-watch-pre-");
  const project = path.join(base, "project");
  const state = path.join(base, "state");
  writeFixture(project, "src/a.js", "export function alpha() { return 1; }\n");
  const originalWatch = fs.watch;
  const originalOpendir = fs.opendirSync;
  let emit = null;
  let missed = false;
  let injected = false;
  const realProject = fs.realpathSync.native(project).toLowerCase();
  fs.watch = (root, options, callback) => {
    emit = callback;
    return { on() {}, close() {} };
  };
  fs.opendirSync = function (dir, ...args) {
    if (!injected && String(dir).toLowerCase() === realProject) {
      injected = true;
      writeFixture(project, "src/a.js", "export function alpha() { return 2; }\n");
      if (emit) emit("change", "src/a.js");
      else missed = true;
    }
    return originalOpendir.call(fs, dir, ...args);
  };
  t.after(() => {
    fs.watch = originalWatch;
    fs.opendirSync = originalOpendir;
  });
  const manager = createProjectIndex({
    root: project, stateBase: state, watch: true, staleMs: 60000, now: () => 1000,
  });
  try {
    const activated = await manager.activate(".");
    assert.equal(activated.error, undefined);
    assert.equal(injected, true);
    assert.equal(missed, false, "watcher must already be running for the activation pre-scan");
    assert.equal(await manager.watcher.isClean(), false, "an edit during the pre-scan stays dirty");
  } finally {
    await manager.close();
  }
});

test("embedding failure retry does not clear a watcher dirty flag set during embedding", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-watch-embed-");
  const project = path.join(base, "project");
  const state = path.join(base, "state");
  writeFixture(project, "src/a.js", "export function alpha() { return 1; }\n");
  const originalWatch = fs.watch;
  let emit = null;
  fs.watch = (root, options, callback) => {
    emit = callback;
    return { on() {}, close() {} };
  };
  t.after(() => { fs.watch = originalWatch; });
  let embeddingCalls = 0;
  const embeddings = {
    EMBEDDING_MODEL: "mock",
    async embedTexts() {
      embeddingCalls += 1;
      writeFixture(project, "src/a.js", "export function alpha() { return 3; }\n");
      emit?.("change", "src/a.js");
      throw new Error("model offline");
    },
    async releaseEmbeddings() {},
  };
  const manager = createProjectIndex({
    root: project, stateBase: state, embeddings, watch: true, staleMs: 60000, now: () => 1000,
  });
  try {
    const activated = await manager.activate(".", { embeddings: true });
    assert.equal(activated.error, undefined);
    assert.match(activated.text, /Last embedding error: model offline/);
    assert.equal(embeddingCalls, 1);
    assert.equal(await manager.watcher.isClean(), false);
  } finally {
    await manager.close();
  }
});

test("a failed refresh marks the watcher dirty", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-watch-fail-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function alpha() { return 1; }\n");
  patchWatch(t);
  const manager = createProjectIndex({
    root: project, stateBase: base, watch: true, staleMs: 60000, now: () => 1000,
    limits: { LARGE_PROJECT_FILE_THRESHOLD: 1 },
  });
  try {
    await manager.activate(".");
    assert.equal(await manager.watcher.isClean(), true);
    writeFixture(project, "src/b.js", "export function beta() { return 2; }\n");
    const failed = await manager.refresh();
    assert.match(failed.error, /more than 1 eligible files/);
    assert.equal(await manager.watcher.isClean(), false);
  } finally {
    await manager.close();
  }
});

test("graph tools trust a watched-clean scan but still check when dirty or for helpers", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-graph-trust-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js",
    "export function target() {}\nexport function caller() { return target(); }\n");
  writeFixture(project, "src/other.js", "export function secondCaller() { return target(); }\n");
  const watchers = patchWatch(t);
  const manager = createProjectIndex({
    root: project, stateBase: base, watch: true, staleMs: 60000, now: () => 1000,
  });
  const helper = createHelperIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const realProject = fs.realpathSync.native(project).toLowerCase();
    const target = path.join(realProject, "src", "lib.js");
    const other = path.join(realProject, "src", "other.js");
    const originalLstat = fs.lstatSync;
    const seen = [];
    const track = async query => {
      seen.length = 0;
      fs.lstatSync = function (file, ...args) {
        seen.push(String(file).toLowerCase());
        return originalLstat.call(fs, file, ...args);
      };
      try {
        return await query();
      } finally {
        fs.lstatSync = originalLstat;
      }
    };
    assert.match(await track(() => manager.advanced("find_callers", { symbol: "target" })), /secondCaller/);
    assert.equal(seen.includes(target), false, "trusted graph query must not stat indexed files");
    assert.equal(seen.includes(other), false, "trusted graph query must not stat indexed files");

    watchers[0].callback("change", "src/other.js");
    assert.match(await track(() => manager.advanced("find_callers", { symbol: "target" })), /secondCaller/);
    assert.equal(seen.includes(other), true, "dirty watcher keeps the live file check");

    assert.match(await track(() => helper.advanced("find_callers", { symbol: "target" })), /secondCaller/);
    assert.equal(seen.includes(target), true, "helpers always check files");
    assert.equal(seen.includes(other), true, "helpers always check files");
  } finally {
    await helper.close();
    await manager.close();
  }
});

/** Count the folder scans of a helper: only the scan opens the project folder itself. */
function countScans(t, project) {
  const original = fs.opendirSync;
  const root = fs.realpathSync.native(project).toLowerCase();
  const counter = { scans: 0 };
  fs.opendirSync = (dir, ...args) => {
    if (String(dir).toLowerCase() === root) counter.scans += 1;
    return original(dir, ...args);
  };
  t.after(() => { fs.opendirSync = original; });
  return async query => {
    counter.scans = 0;
    const result = await query();
    return { result, scans: counter.scans };
  };
}

test("a watched helper scans again only after a change, and never misses one", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-helper-watch-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function alpha() {}\n");
  const manager = createProjectIndex({ root: project, stateBase: base });
  await manager.activate(".");
  const watchers = patchWatch(t);
  let clock = 1000;
  const helper = createHelperIndex({ root: project, stateBase: base, now: () => clock, watch: true });
  const measure = countScans(t, project);
  const search = () => measure(() => helper.advanced("keyword_search", { query: "alpha" }));
  const symbol = name => measure(() => helper.findSymbol({ query: name }));
  try {
    assert.equal(watchers.length, 0, "a helper that never searches watches nothing");
    assert.equal((await search()).scans, 1);
    assert.equal(watchers.length, 1);
    assert.equal((await search()).scans, 0);
    assert.equal((await symbol("alpha")).scans, 1, "the symbol list has not seen this state yet");
    clock += 5000; // longer than the freshness window
    assert.equal((await symbol("alpha")).scans, 0);
    assert.equal((await measure(() => helper.findSymbol({ query: "alpha", refresh: true }))).scans, 1);

    writeFixture(project, "src/b.js", "export function bravo() {}\n");
    watchers[0].callback("rename", "src/b.js");
    const found = await symbol("bravo");
    assert.equal(found.scans, 1);
    assert.equal(found.result.matches[0]?.path, "src/b.js");
    const noted = await search();
    assert.equal(noted.scans, 1, "the symbol lookup's scan does not stand in for the drift note's");
    assert.match(noted.result, /files differ from the index \(1 new\).*src\/b\.js/);
    assert.match((await search()).result, /files differ from the index \(1 new\)/, "the note stays while the file is not indexed");

    await manager.refresh(".");
    const indexed = await search();
    assert.equal(indexed.scans, 1, "a new version of the index is compared afresh");
    assert.doesNotMatch(indexed.result, /files differ/);

    clock += 31000; // the watcher vouches for 30 seconds only
    assert.equal((await search()).scans, 1);
  } finally {
    await helper.close();
    await manager.close();
  }
  assert.equal(watchers[0].handle.closed, true);
});

test("a helper without a watcher scans for every search", async t => {
  const base = tempDir(t, "hub-pi-helper-unwatched-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function alpha() {}\n");
  const manager = createProjectIndex({ root: project, stateBase: base });
  await manager.activate(".");
  await manager.close();
  const helper = createHelperIndex({ root: project, stateBase: base });
  const measure = countScans(t, project);
  try {
    for (let round = 0; round < 2; round++) {
      assert.equal((await measure(() => helper.advanced("keyword_search", { query: "alpha" }))).scans, 1);
      assert.equal((await measure(() => helper.findSymbol({ query: "alpha" }))).scans, 1);
    }
  } finally {
    await helper.close();
  }
});

test("graph tools check files again after another process writes the index", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-graph-foreign-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js", "export function target() {}\n");
  const gone = writeFixture(project, "src/gone.js", "export function goneCaller() { return target(); }\n");
  patchWatch(t); // never reports an event, so only the index version can reveal the write
  const manager = createProjectIndex({
    root: project, stateBase: base, watch: true, staleMs: 60000, now: () => 1000,
  });
  try {
    await manager.activate(".");
    assert.match(await manager.advanced("find_callers", { symbol: "target" }), /goneCaller/);

    fs.rmSync(gone);
    const { DatabaseSync } = await import("node:sqlite");
    const other = new DatabaseSync(indexDatabasePath(project, { stateBase: base }));
    other.exec("INSERT INTO meta(key, value) VALUES('written_by', 'another process')");
    other.close();
    assert.doesNotMatch(await manager.advanced("find_callers", { symbol: "target" }), /goneCaller/);
  } finally {
    await manager.close();
  }
});

test("graph tools do not trust a refresh that a change overtook", {
  skip: process.platform !== "win32",
}, async t => {
  const base = tempDir(t, "hub-pi-graph-overtaken-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js", "export function target() {}\n");
  const gone = writeFixture(project, "src/gone.js", "export function goneCaller() { return target(); }\n");
  const watchers = patchWatch(t);
  let removeDuringEmbedding = false;
  const embeddings = {
    EMBEDDING_MODEL: "mock",
    async embedTexts(texts) {
      if (removeDuringEmbedding) {
        fs.rmSync(gone);
        watchers.at(-1).callback("rename", "src/gone.js");
      }
      return texts.map(() => new Float32Array([1, 0]));
    },
  };
  let time = 1000;
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, watch: true, staleMs: 1000, now: () => time,
  });
  try {
    await manager.activate(".", { embeddings: true });
    writeFixture(project, "src/new.js", "export function newCaller() { return target(); }\n");
    watchers.at(-1).callback("rename", "src/new.js");
    time += 5000;
    removeDuringEmbedding = true;
    const text = await manager.advanced("find_callers", { symbol: "target" });
    assert.match(text, /newCaller/);
    assert.doesNotMatch(text, /goneCaller/);
    assert.match(text, /files differ from the index \(1 deleted\)/);
  } finally {
    await manager.close();
  }
});

test("a failure after a project switch leaves the new project usable", async t => {
  const base = tempDir(t, "hub-pi-switch-");
  const root = path.join(base, "root");
  writeFixture(root, "one/a.js", "export function alphaOne() {}\n");
  writeFixture(root, "two/b.js", "export function betaTwo() {}\n");
  const manager = createProjectIndex({ root, stateBase: path.join(base, "state"), watch: true });
  try {
    await manager.activate("one", { embeddings: false });
    const projectStatusObject = manager.projectStatusObject;
    manager.projectStatusObject = async () => { throw new Error("status failed"); };
    const switched = await manager.activate("two", { embeddings: false });
    assert.match(switched.error, /status failed/);
    manager.projectStatusObject = projectStatusObject;
    assert.match(await manager.advanced("keyword_search", { query: "betaTwo" }), /^b\.js:1/);
  } finally {
    await manager.close();
  }
});

test("hybrid meaning search uses the same file check as the other rankers", async t => {
  const base = tempDir(t, "hub-pi-shared-check-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function alpha() { return 1; }\n");
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings: mockEmbeddings().module, staleMs: 60000, now: () => 1000,
  });
  try {
    await manager.activate(".", { embeddings: true });
    const querySemantic = manager.querySemantic.bind(manager);
    let shared = null;
    manager.querySemantic = (ctx, request, options) => {
      shared = options.allowed;
      return querySemantic(ctx, request, options);
    };
    await manager.advanced("hybrid_search", { query: "alpha" });
    assert.equal(typeof shared, "function");
    assert.equal(shared("src/a.js"), true);
    assert.equal(shared("src/missing.js"), false);
  } finally {
    await manager.close();
  }
});

test("hybrid chunk vectors verify each file before filling their top 100", async t => {
  const base = tempDir(t, "hub-pi-chunk-verify-");
  const project = path.join(base, "project");
  for (let i = 0; i < 105; i++) {
    writeFixture(project, `src/bad${i}.js`, `export function bad${i}() {}\n`);
  }
  writeFixture(project, "src/valid.js", "export function validTarget() { return 1; }\n");
  const embeddings = {
    EMBEDDING_MODEL: "mock",
    async embedTexts(texts) {
      return texts.map(text => text.includes("validTarget")
        ? new Float32Array([0.5, 0.5]) : new Float32Array([1, 0]));
    },
  };
  const manager = createProjectIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000 });
  const helper = createHelperIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".", { embeddings: true });
    for (let i = 0; i < 105; i++) {
      writeFixture(project, `src/bad${i}.js`, `// edited ${i}\nexport function bad${i}() {}\n`);
    }
    const text = await helper.advanced("hybrid_search", { query: "zzzz", limit: 5 });
    assert.match(text.split("\n")[0], /^src\/valid\.js:\d+(?:-\d+)?  validTarget\(\)$/);
  } finally {
    await helper.close();
    await manager.close();
  }
});

test("graph cache key includes symbols_state and parsed and is dropped when graph or AST is off", async t => {
  const base = tempDir(t, "hub-pi-graph-key-");
  const project = path.join(base, "project");
  writeFixture(project, "src/lib.js",
    "export function target() {}\nexport function caller() { return target(); }\n");
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const db = manager.active.db;
    const meta = () => new Map(db.prepare("SELECT key, value FROM meta").all()
      .map(row => [String(row.key), String(row.value)]));
    const call = session => runSearch({
      db, meta: meta(), session, allowed: () => true, read: () => "",
    }, "find_callers", { symbol: "target" });

    db.prepare("UPDATE files SET symbols_state = 0 WHERE rel_path = ?").run("src/lib.js");
    db.prepare("UPDATE analysis SET symbols = ?, relations = ?, parsed = 0 WHERE rel_path = ?")
      .run("[]", "[]", "src/lib.js");
    const stateSession = {};
    await call(stateSession);
    assert.equal(stateSession.graphCache.builds, 1);
    db.prepare("UPDATE files SET symbols_state = 1 WHERE rel_path = ?").run("src/lib.js");
    await call(stateSession);
    assert.equal(stateSession.graphCache.builds, 2, "symbols_state is part of the cache key");

    db.prepare("UPDATE analysis SET parsed = 0 WHERE rel_path = ?").run("src/lib.js");
    const parsedSession = {};
    await call(parsedSession);
    assert.equal(parsedSession.graphCache.builds, 1);
    db.prepare("UPDATE analysis SET parsed = 1 WHERE rel_path = ?").run("src/lib.js");
    await call(parsedSession);
    assert.equal(parsedSession.graphCache.builds, 2, "analysis.parsed is part of the cache key");

    for (const features of [
      { ast: true, graph: false, fts: true, lsp: false, hnsw: "auto" },
      { ast: false, graph: false, fts: true, lsp: false, hnsw: "auto" },
      { ast: false, graph: true, fts: true, lsp: false, hnsw: "auto" },
    ]) {
      const session = { graphCache: { key: "stale", builds: 99 } };
      const featureMeta = meta();
      featureMeta.set("features", JSON.stringify(features));
      await runSearch({ db, meta: featureMeta, session, allowed: () => true, read: () => "" },
        "keyword_search", { query: "target" });
      assert.equal(session.graphCache, undefined, JSON.stringify(features));
    }
  } finally {
    await manager.close();
  }
});

test("activeSymbolEntries with a finite row limit keeps top-level symbols, and helper seeding respects that limit", async t => {
  const base = tempDir(t, "hub-pi-symbol-rows-");
  const project = path.join(base, "project");
  writeFixture(project, "src/class.js",
    "export class Worker {\n  run() { return 1; }\n}\nexport function run() { return 2; }\n");
  const manager = createProjectIndex({
    root: project, stateBase: base, staleMs: 60000, now: () => 1000,
    limits: { MAX_SYMBOL_QUERY_ROWS: 5 },
  });
  try {
    await manager.activate(".");
    const { entries } = manager.activeSymbolEntries({ name: "Worker.run" });
    const runs = entries.filter(entry => entry.name === "run");
    assert.ok(runs.some(entry => entry.container === "Worker"), "qualified symbol is present");
    assert.ok(runs.some(entry => !entry.container), "top-level symbol is not dropped by NULL comparison");

    const helper = createHelperIndex({
      root: project, stateBase: base, staleMs: 60000, now: () => 1000,
      limits: { MAX_SYMBOL_QUERY_ROWS: 10 },
    });
    try {
      const result = await helper.findSymbol({ name: "run" });
      assert.equal(result.error, undefined);
      assert.match(formatFindSymbolResult(result), /src\/class\.js:2:\d+ method Worker\.run/);
    } finally {
      await helper.close();
    }
  } finally {
    await manager.close();
  }
});

test("project env opt-in works and bounded limits mark truncated indexes", async (t) => {
  const base = tempDir(t, "hub-pi-env-");
  const github = path.join(base, "github");
  const project = path.join(github, "project");
  const state = path.join(base, "state");
  for (let i = 0; i < 4; i++) writeFixture(project, `src/f${i}.js`, `export function fn${i}() {}\n`);
  const { module: embeddings, state: embedState } = mockEmbeddings();
  const manager = createProjectIndex({
    root: github,
    stateBase: state,
    env: { [EMBEDDINGS_ENV]: "1" },
    embeddings,
    limits: { MAX_FILES: 2 },
    staleMs: 60000,
    now: () => 1000,
  });
  const activated = await manager.activate("project");
  assert.match(activated.text, /Files: 2/);
  assert.match(activated.text, /Truncated: yes: the file scan hit a limit, so some files are missing$/m);
  assert.ok(embedState.calls >= 1, "env opt-in builds embeddings on activate");
  const found = await manager.findFiles({ query: "f" });
  assert.equal(found.matches.length, 2);
  assert.match(formatFindFilesResult(found), /path index truncated at 2 files/);
  await manager.close();
});

test("a full vector budget is reported only for meaning search, and a larger budget fills the gap", async (t) => {
  const base = tempDir(t, "hub-pi-budget-");
  const project = path.join(base, "project");
  for (const name of ["a", "b", "c"]) writeFixture(project, `src/${name}.js`, `export function ${name}Alpha() {}\n`);
  const open = (limits) => createProjectIndex({
    root: project, stateBase: base, embeddings: mockEmbeddings().module, limits, staleMs: 60000, now: () => 1000,
  });

  const small = open({ MAX_TOTAL_VECTORS: 2 }); // one file: a file vector and one chunk
  assert.equal(PROJECT_INDEX_LIMITS.MAX_TOTAL_VECTORS, Infinity);
  const activated = await small.activate(".", { embeddings: true });
  assert.match(activated.text, /Truncated: yes: 2 files have no vectors, so meaning search cannot find them \(limit 2 vectors per project\)$/m);
  const semantic = formatSemanticResult(await small.semanticSearch({ query: "alpha" }));
  assert.match(semantic, /2 files have no vectors/);
  assert.doesNotMatch(semantic, /vector index truncated/);
  const keyword = await small.advanced("keyword_search", { query: "cAlpha" });
  assert.doesNotMatch(keyword, /truncated|no vectors|partly/);
  const hybrid = await small.advanced("hybrid_search", { query: "alpha" });
  assert.match(hybrid, /2 files have no vectors/);
  assert.doesNotMatch(hybrid, /index truncated/);
  const files = await small.findFiles({ query: "src" });
  assert.equal(files.total, 3, "every path is indexed");
  assert.doesNotMatch(formatFindFilesResult(files), /truncated/);
  const symbols = await small.findSymbol({ name: "cAlpha" });
  assert.equal(symbols.matches.length, 1, "symbols do not need vectors");
  assert.doesNotMatch(formatFindSymbolResult(symbols), /truncated|partly/);
  await small.close();

  // No file changed, so only the larger budget can be what embeds the rest.
  const large = open({});
  const refreshed = await large.activate(".", { embeddings: true });
  assert.match(refreshed.text, /Truncated: no$/m);
  assert.doesNotMatch(formatSemanticResult(await large.semanticSearch({ query: "alpha" })), /no vectors/);
  await large.close();
});

test("code files named after passwords are searchable, but files that may hold one are not", async (t) => {
  const base = tempDir(t, "hub-pi-password-");
  const project = path.join(base, "project");
  writeFixture(project, "src/PasswordInput.tsx", "export function PasswordInput() { return null; }\n");
  for (const name of ["passwords.txt", "password.json", "db-password.yaml", "password.sh", "password-secret.ts"]) {
    writeFixture(project, `src/${name}`, "blocked\n");
  }
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  const baseline = await manager.findFiles({ query: "pass" });
  assert.deepEqual(baseline.matches.map((match) => match.path ?? match), ["src/PasswordInput.tsx"], "before an index exists");
  await manager.activate(".", {});
  const indexed = await manager.findFiles({ query: "pass" });
  assert.deepEqual(indexed.matches.map((match) => match.path ?? match), ["src/PasswordInput.tsx"], "from the index");
  const source = await manager.advanced("get_symbol_source", { symbol: "PasswordInput", path: "src/PasswordInput.tsx" });
  assert.match(JSON.stringify(source), /return null/);
  await manager.close();
});

test("FTS staging spills without losing results or retaining stale tokens", async t => {
  const base = tempDir(t, "hub-pi-spill-");
  const root = path.join(base, "project");
  writeFixture(root, "a.js", "function obsolete() {}");
  writeFixture(root, "b.js", "function stayMarker() {}");
  const manager = createProjectIndex({ root, stateBase: base, limits: { MAX_STAGED_POSTING_BYTES: 1 } });
  try {
    const activated = await manager.activate(".");
    assert.equal(activated.error, undefined);
    const search = query => manager.advanced("keyword_search", { query });
    assert.match(await search("obsolete"), /a\.js/);
    writeFixture(root, "a.js", "function replacementMarker() {}");
    assert.equal((await manager.refresh()).error, undefined);
    assert.doesNotMatch(await search("obsolete"), /a\.js/);
    assert.match(await search("replacementMarker"), /a\.js/);
    assert.match(await search("stayMarker"), /b\.js/);
    assert.equal(manager.active.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='hub_postings'").get(), undefined);
  } finally {
    await manager.close();
  }
});

test("per-file chunk limits (AST and non-AST) are reported by status, semantic, keyword, hybrid and helper tools", async (t) => {
  const base = tempDir(t, "hub-pi-partial-");
  const project = path.join(base, "project");
  writeFixture(project, "src/big.js", "export function oneAlpha() { return 1; }\nexport function twoBeta() { return 2; }\nexport function threeGamma() { return 3; }\n");
  writeFixture(project, "docs/notes.txt", Array.from({ length: 130 }, (_, i) => `line ${i} alpha`).join("\n") + "\n");
  const embeddings = mockEmbeddings().module;
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, limits: { MAX_CHUNKS_PER_FILE: 1 }, staleMs: 60000, now: () => 1000,
  });
  const activated = await manager.activate(".", { embeddings: true });
  assert.match(activated.text, /Truncated: yes: 2 files over a per-file limit, only partly indexed$/m);
  const semantic = formatSemanticResult(await manager.semanticSearch({ query: "alpha" }));
  assert.match(semantic, /2 files over a per-file limit, only partly indexed/);
  assert.doesNotMatch(semantic, /vector index truncated/);
  const keyword = await manager.advanced("keyword_search", { query: "oneAlpha" });
  assert.match(keyword, /2 files over a per-file limit, only partly indexed/);
  const hybrid = await manager.advanced("hybrid_search", { query: "oneAlpha" });
  assert.match(hybrid, /2 files over a per-file limit, only partly indexed/);
  const helper = createHelperIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000 });
  try {
    assert.match(formatSemanticResult(await helper.semanticSearch({ query: "alpha" })), /2 files over a per-file limit/);
    assert.match(formatFindSymbolResult(await helper.findSymbol({ name: "oneAlpha" })), /1 file over a per-file limit/);
    assert.match(await helper.advanced("keyword_search", { query: "oneAlpha" }), /2 files over a per-file limit/);
  } finally {
    await helper.close();
    await manager.close();
  }
});

test("status reports accurate causes when embeddings are off, fail, or fit zero files", async (t) => {
  const base = tempDir(t, "hub-pi-causes-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export function alpha() {}\n");
  const baseEmbeddings = mockEmbeddings().module;
  let failMessage = null;
  const embeddings = {
    EMBEDDING_MODEL: baseEmbeddings.EMBEDDING_MODEL,
    async embedTexts(texts) {
      if (failMessage) throw new Error(failMessage);
      return baseEmbeddings.embedTexts(texts);
    },
    releaseEmbeddings: () => baseEmbeddings.releaseEmbeddings(),
  };

  // Budget too small for even the first file still reports the gap in status.
  const tiny = createProjectIndex({
    root: project, stateBase: base, embeddings, limits: { MAX_TOTAL_VECTORS: 1 }, staleMs: 60000, now: () => 1000,
  });
  const tinyStatus = await tiny.activate(".", { embeddings: true });
  assert.match(tinyStatus.text, /Truncated: yes: 1 file has no vectors, so meaning search cannot find it \(limit 1 vectors per project\)$/m);
  await tiny.close();

  // Normal embed, then turn embeddings off and add a new file: do not blame the vector limit.
  const manager = createProjectIndex({
    root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 2000,
  });
  await manager.activate(".", { embeddings: true });
  writeFixture(project, "src/b.js", "export function beta() {}\n");
  const offStatus = await manager.refresh(undefined, { embeddings: false });
  assert.match(offStatus.text, /Truncated: yes: 1 file has no vectors, so meaning search cannot find it \(embeddings opt-in is off\)$/m);
  assert.doesNotMatch(offStatus.text, /limit \d+ vectors per project/);
  assert.match(formatSemanticResult(await manager.semanticSearch({ query: "alpha" })), /1 file has no vectors/);

  // Re-enable embeddings, then fail on a third file: blame the embedding error, not the vector limit.
  await manager.refresh(undefined, { embeddings: true });
  writeFixture(project, "src/c.js", "export function gamma() {}\n");
  failMessage = "model offline";
  const failed = await manager.refresh(undefined, { embeddings: true });
  assert.match(failed.error, /model offline/);
  const errStatus = (await manager.status()).text;
  assert.match(errStatus, /Truncated: yes: 1 file has no vectors, so meaning search cannot find it \(embedding refresh failed\)$/m);
  assert.doesNotMatch(errStatus, /limit \d+ vectors per project/);
  await manager.close();
});

test("old indexes without paths_truncated fall back until refreshed, tampered vectors are caught, and a helper sees past the writer's limit", async (t) => {
  const base = tempDir(t, "hub-pi-legacy-");
  const workspace = path.join(base, "workspace");
  const project = path.join(workspace, "app");
  writeFixture(workspace, ".gitignore", "ignored.js\n");
  writeFixture(project, "src/a.js", "export function alpha() {}\n");
  writeFixture(project, "src/b.js", "export function beta() {}\n");
  writeFixture(project, "src/c.js", "export function gamma() {}\n");
  const embeddings = mockEmbeddings().module;

  const manager = createProjectIndex({
    root: workspace, stateBase: base, embeddings, limits: { MAX_FILES: 2 }, staleMs: 60000, now: () => 1000,
  });
  await manager.activate("app", { embeddings: true });
  assert.match(await manager.advanced("keyword_search", { query: "alpha" }), /keyword index truncated/);
  assert.match(await manager.advanced("hybrid_search", { query: "alpha" }), /index truncated/);
  await manager.close();

  // A helper looks at the folder itself with the rules of the folders above, so it also finds what the index had no room for.
  const helper = createHelperIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 1000 });
  const files = await helper.findFiles({ query: "src" });
  assert.equal(files.indexTruncated, false);
  assert.match(JSON.stringify(files), /src\/a\.js.*src\/b\.js.*src\/c\.js/);
  const found = await helper.findSymbol({ name: "gamma" });
  assert.equal(found.indexTruncated, false);
  assert.match(JSON.stringify(found), /src\/c\.js/);
  await helper.close();

  // Simulate an old index (truncated=1, no paths_truncated) and tampered vectors (deleted while embed_state=1).
  const full = createProjectIndex({ root: workspace, stateBase: base, embeddings, staleMs: 60000, now: () => 2000 });
  await full.activate("app", { embeddings: true });
  await full.close();
  const { DatabaseSync } = await import("node:sqlite");
  const dbPath = indexDatabasePath(project, { stateBase: base });
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("DELETE FROM meta WHERE key = 'paths_truncated'").run();
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('truncated', '1')").run();
    db.prepare("DELETE FROM vectors WHERE rel_path = 'src/b.js'").run();
  } finally {
    db.close();
  }

  const legacyHelper = createHelperIndex({ root: project, stateBase: base, embeddings, staleMs: 60000, now: () => 2000 });
  const legacySemantic = formatSemanticResult(await legacyHelper.semanticSearch({ query: "alpha" }));
  assert.match(legacySemantic, /vector index truncated/);
  assert.match(legacySemantic, /1 file has no vectors/);
  await legacyHelper.close();

  // Refreshing on a full connection writes paths_truncated=0 and re-embeds the missing vectors.
  const refreshed = createProjectIndex({ root: workspace, stateBase: base, embeddings, staleMs: 60000, now: () => 3000 });
  const status = await refreshed.activate("app", { embeddings: true });
  assert.match(status.text, /Truncated: no$/m);
  await refreshed.close();
});

test("find_symbol names the kinds there are when the asked one does not exist, with and without an index", async t => {
  const base = tempDir(t, "hub-pi-symbol-kind-");
  const project = path.join(base, "project");
  writeFixture(project, "src/a.js", "export class Worker {\n  run() {}\n}\nexport function start() {}\n");
  const options = { root: project, stateBase: base, staleMs: 60000, now: () => 1000 };
  const manager = createProjectIndex(options);
  const helper = createHelperIndex(options);
  const check = async (index, label) => {
    const wrong = await index.findSymbol({ name: "start", kind: "functon" });
    assert.equal(wrong.error, 'No indexed declaration has kind "functon". Kinds here: class, function, method.', label);
    const other = await index.findSymbol({ name: "start", kind: "class" });
    assert.equal(other.error, undefined, label);
    assert.deepEqual(other.matches, [], label);
    assert.equal((await index.findSymbol({ name: "start", kind: "Function" })).matches.length, 1, label);
  };
  try {
    await check(manager, "no index");
    await manager.activate(".");
    await check(manager, "active index");
    await check(helper, "helper");
  } finally {
    await helper.close();
    await manager.close();
  }
});

test("one file that cannot be looked at does not end a search", async t => {
  const base = tempDir(t, "hub-pi-unreadable-");
  const project = path.join(base, "project");
  writeFixture(project, "src/open.js", "export const word = 'needle';\n");
  writeFixture(project, "src/shut.js", "export const other = 'needle';\n");
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  await manager.activate(".");
  await manager.close();
  const helper = createHelperIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  const { lstatSync } = fs;
  const search = () => helper.advanced("text_search", { pattern: "needle" });
  try {
    assert.match(await search(), /src\/shut\.js/);
    fs.lstatSync = (file, ...rest) => {
      if (String(file).endsWith("shut.js")) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      return lstatSync(file, ...rest);
    };
    const result = await search();
    assert.match(result, /src\/open\.js/);
    assert.doesNotMatch(result, /src\/shut\.js:/);
  } finally {
    fs.lstatSync = lstatSync;
    await helper.close();
  }
});

test("find_files and find_symbol report a folder that could not be read", async t => {
  const base = tempDir(t, "hub-pi-folder-unreadable-");
  const project = path.join(base, "project");
  writeFixture(project, "src/open.js", "export function open() {}\n");
  writeFixture(project, "src/shut/hidden.js", "export function hidden() {}\n");
  const shut = path.join(fs.realpathSync.native(project), "src", "shut");
  const sameFolder = (dir) => {
    const resolved = path.resolve(String(dir));
    return process.platform === "win32" ? resolved.toLowerCase() === shut.toLowerCase() : resolved === shut;
  };
  const { opendirSync } = fs;
  fs.opendirSync = (dir, ...rest) => {
    if (sameFolder(dir)) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    return opendirSync(dir, ...rest);
  };
  const manager = createProjectIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  const helper = createHelperIndex({ root: project, stateBase: base, staleMs: 60000, now: () => 1000 });
  try {
    await manager.activate(".");
    const managerSymbols = await manager.findSymbol({ name: "open" });
    assert.equal(managerSymbols.unreadable, 1);
    assert.match(formatFindSymbolResult(managerSymbols), /1 folder could not be read/);

    const files = await helper.findFiles({ query: "open" });
    assert.equal(files.unreadable, 1);
    const symbols = await helper.findSymbol({ name: "open" });
    assert.equal(symbols.unreadable, 1);
    assert.match(formatFindSymbolResult(symbols), /1 folder could not be read/);
  } finally {
    fs.opendirSync = opendirSync;
    await helper.close();
    await manager.close();
  }
});
