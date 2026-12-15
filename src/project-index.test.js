import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { WORKSPACE_ROOT_ENV, clearFileIndexes, formatFindFilesResult } from "./file-index.js";
import {
  EMBEDDINGS_ENV,
  canonicalRootHash,
  createHelperIndex,
  createProjectIndex,
  formatFindSymbolResult,
  formatSemanticResult,
  indexDatabasePath,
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

async function connectHub(t, options) {
  const hub = await createHubServer({ registerAgentTools: () => {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "project-index-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
    clearFileIndexes();
  });
  return { ...hub, client };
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
  clearFileIndexes();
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
  assert.match(restarted.text, /0 changed, 3 reused, 0 removed/);
  assert.equal(embedState.calls, callsAfterFirst);
  assert.match(formatFindSymbolResult(await second.findSymbol({ name: "alpha" })), /src\/a\.js:2:\d+ function alpha/);

  // Modify one file, delete one, and ignore another; refresh reuses the rest and removes stale rows.
  writeFixture(project, "src/a.js", `// ${marker}\nexport function alpha() {}\nexport function addedSymbol() {}\n`);
  fs.rmSync(path.join(project, "src", "old.js"));
  writeFixture(project, ".gitignore", "src/b.js\n");
  const textsBeforeChange = embedState.texts.length;
  const refreshed = await second.refresh(undefined, { embeddings: true });
  assert.match(refreshed.text, /Files: 1; Symbols: 2/);
  assert.match(refreshed.text, /Last refresh: 1 changed, 0 reused, 2 removed/);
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
    env: { [WORKSPACE_ROOT_ENV]: project, AGENT_HUB_STATE_DIR: state },
    embeddings,
    staleMs: 60000,
  });
  const helper = helperHub.client;
  const names = (await helper.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["find_callers", "find_dependencies", "find_files", "find_references", "find_symbol", "get_skills", "get_symbol_source", "hybrid_search", "impact_analysis", "keyword_search", "lsp_lookup", "semantic_search"]);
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
  assert.match(activated.text, /Truncated: yes/);
  assert.ok(embedState.calls >= 1, "env opt-in builds embeddings on activate");
  assert.equal((await manager.findFiles({ query: "f" })).matches.length, 2);
  await manager.close();
});
