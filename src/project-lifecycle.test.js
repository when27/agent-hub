import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createProjectIndex, indexDatabasePath } from "./project-index.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");

function makeEmbeddings({ model = "fixture-v1" } = {}) {
  const state = {
    calls: 0,
    released: 0,
    fail: null,
    hold: false,
    pending: [],
  };
  const textToVector = (text) => {
    const first = /alpha|added|target|auto|brandnew|a\.js|b\.js|c\.js|update/i.test(text) ? 1 : 0.25;
    const vector = new Float32Array([first, 1]);
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
  };
  const module = {
    EMBEDDING_MODEL: model,
    async embedTexts(texts) {
      state.calls += 1;
      if (state.fail) throw new Error(state.fail);
      if (state.hold) {
        return await new Promise((resolve, reject) => {
          state.pending.push({
            texts,
            resolve: () => resolve(texts.map(textToVector)),
            reject,
          });
        });
      }
      return texts.map(textToVector);
    },
    async releaseEmbeddings() {
      state.released += 1;
    },
  };
  return { module, state };
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-lifecycle-"));
  const root = path.join(base, "demo");
  fs.mkdirSync(root);
  const managers = [];
  const api = {
    base,
    root,
    write(relPath, content) {
      const full = path.join(root, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    },
    manager(options = {}) {
      const manager = createProjectIndex({ root, stateBase: base, ...options });
      managers.push(manager);
      return manager;
    },
  };
  t.after(async () => {
    for (const manager of managers) {
      await manager.close().catch(() => {});
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return api;
}

test("failed embedding refresh keeps path and symbol queries usable and preserves existing opt-in", { skip: !sqlite }, async (t) => {
  const f = fixture(t);
  f.write("a.js", "export function before() {}");
  const embeddings = makeEmbeddings();
  const manager = f.manager({ embeddings: embeddings.module, staleMs: 60000, now: () => 1000 });

  const activated = await manager.activate(".", { embeddings: false });
  assert.ifError(activated.error);
  assert.match(activated.text, /Embeddings opt-in: off/);
  assert.equal(manager.active.embeddingsEnabled, false);

  // Explicit opt-in failure must not enable the flag or break path/symbol lookup.
  f.write("a.js", "export function afterFailedOptIn() {}");
  embeddings.state.fail = "embedding model failed";
  const failed = await manager.refresh(undefined, { embeddings: true });
  assert.match(failed.error, /embedding model failed/i);
  assert.equal(manager.active.embeddingsEnabled, false);
  assert.match((await manager.status()).text, /Embeddings opt-in: off/);
  const filesAfterFailure = await manager.findFiles({ query: "a.js" });
  assert.ifError(filesAfterFailure.error);
  assert.ok(filesAfterFailure.matches.includes("a.js"));
  const symbolsAfterFailure = await manager.findSymbol({ name: "afterFailedOptIn" });
  assert.ifError(symbolsAfterFailure.error);
  assert.ok(symbolsAfterFailure.matches.some((match) => match.name === "afterFailedOptIn" && match.path === "a.js"));

  // Healthy opt-in, then embedding failure during path/symbol refresh keeps queries healthy.
  embeddings.state.fail = null;
  const healthy = await manager.refresh(undefined, { embeddings: true });
  assert.ifError(healthy.error);
  assert.equal(manager.active.embeddingsEnabled, true);
  assert.match(healthy.text, /Embeddings opt-in: on/);
  embeddings.state.fail = "embedding model failed again";
  f.write("a.js", "export function autoRefreshSymbol() {}");
  const refreshedFiles = await manager.findFiles({ query: "a.js", refresh: true });
  assert.ifError(refreshedFiles.error);
  assert.ok(refreshedFiles.matches.includes("a.js"));
  const refreshedSymbols = await manager.findSymbol({ name: "autoRefreshSymbol", refresh: true });
  assert.ifError(refreshedSymbols.error);
  assert.ok(refreshedSymbols.matches.some((match) => match.name === "autoRefreshSymbol"));
  assert.equal(manager.active.embeddingsEnabled, true, "existing opt-in must stay on after a failed embedding refresh");
  const warningStatus = (await manager.status()).text;
  assert.match(warningStatus, /Embeddings opt-in: on/);
  assert.match(warningStatus, /Last embedding error: embedding model failed again/);

  // Existing opt-in persists across deactivation and restart when activate omits embeddings.
  embeddings.state.fail = null;
  await manager.deactivate();
  const restarted = f.manager({ embeddings: embeddings.module, staleMs: 60000, now: () => 2000 });
  const reactivated = await restarted.activate(".");
  assert.ifError(reactivated.error);
  assert.match(reactivated.text, /Embeddings opt-in: on/);
  assert.equal(restarted.active.embeddingsEnabled, true);
  f.write("b.js", "export function brandNew() {}");
  const callsBefore = embeddings.state.calls;
  const refreshNew = await restarted.refresh(undefined, { embeddings: true });
  assert.ifError(refreshNew.error);
  assert.ok(embeddings.state.calls > callsBefore);
  const semantic = await restarted.semanticSearch({ query: "brandNew" });
  assert.ifError(semantic.error);
  assert.ok(semantic.matches.some((match) => match.path === "b.js"));
});

test("activation with failing embeddings still activates without enabling opt-in", { skip: !sqlite }, async (t) => {
  const f = fixture(t);
  f.write("a.js", "export function alpha() {}");
  const embeddings = makeEmbeddings();
  embeddings.state.fail = "model missing";
  const manager = f.manager({ embeddings: embeddings.module, staleMs: 60000, now: () => 1000 });

  const activated = await manager.activate(".", { embeddings: true });
  assert.ifError(activated.error);
  assert.match(activated.text, /Embeddings opt-in: off/);
  assert.match(activated.text, /Last embedding error: model missing/);
  assert.equal(manager.active.embeddingsEnabled, false);
  const files = await manager.findFiles({ query: "a.js" });
  assert.ifError(files.error);
  assert.ok(files.matches.includes("a.js"));
  const symbols = await manager.findSymbol({ name: "alpha" });
  assert.ifError(symbols.error);
  assert.ok(symbols.matches.some((match) => match.name === "alpha"));

  await manager.deactivate();
  embeddings.state.fail = null;
  const restarted = f.manager({ embeddings: embeddings.module, staleMs: 60000, now: () => 2000 });
  const reactivated = await restarted.activate(".");
  assert.ifError(reactivated.error);
  assert.match(reactivated.text, /Embeddings opt-in: off/);
  assert.equal(restarted.active.embeddingsEnabled, false);
  const explicit = await restarted.refresh(undefined, { embeddings: true });
  assert.ifError(explicit.error);
  assert.match(explicit.text, /Embeddings opt-in: on/);
  assert.equal(restarted.active.embeddingsEnabled, true);
});

test("MAX_TOTAL_VECTORS counts retained vectors across repeated refreshes", { skip: !sqlite }, async (t) => {
  const f = fixture(t);
  f.write("a.js", "export function a() {}");
  f.write("b.js", "export function b() {}");
  const embeddings = makeEmbeddings();
  const manager = f.manager({
    embeddings: embeddings.module,
    limits: { MAX_TOTAL_VECTORS: 3 },
    staleMs: 60000,
    now: () => 1000,
  });

  const first = await manager.activate(".", { embeddings: true });
  assert.ifError(first.error);
  const vectors = async () => Number(/Vectors: (\d+)/.exec((await manager.status()).text)?.[1] ?? -1);
  const firstCount = await vectors();
  assert.ok(firstCount > 0 && firstCount <= 3, `first refresh stored ${firstCount} vectors`);

  // Re-refreshing unchanged files must not treat the budget as empty while old vectors remain.
  const second = await manager.refresh(undefined, { embeddings: true });
  assert.ifError(second.error);
  const secondCount = await vectors();
  assert.ok(secondCount <= 3, `repeated refresh exceeded vector limit: ${secondCount}`);
  assert.equal(secondCount, firstCount);

  f.write("c.js", "export function c() {}");
  const third = await manager.refresh(undefined, { embeddings: true });
  assert.ifError(third.error);
  const thirdCount = await vectors();
  assert.ok(thirdCount <= 3, `refresh after adding a file exceeded vector limit: ${thirdCount}`);
  const db = new sqlite.DatabaseSync(indexDatabasePath(f.root, { stateBase: f.base }), { readOnly: true });
  try {
    const stored = Number(db.prepare("SELECT COUNT(*) AS c FROM vectors").get().c);
    assert.ok(stored <= 3, `stored vectors exceeded limit: ${stored}`);
    assert.equal(stored, thirdCount);
  } finally {
    db.close();
  }
});

test("close during embedding aborts batches and commits, serializes cleanup, and does not resurrect state", { skip: !sqlite }, async (t) => {
  const f = fixture(t);
  f.write("a.js", "export function one() {}");
  const embeddings = makeEmbeddings();
  embeddings.state.hold = true;
  const manager = f.manager({
    embeddings: embeddings.module,
    limits: { MAX_EMBED_BATCH: 1 },
    staleMs: 60000,
    now: () => 1000,
  });

  const activated = await manager.activate(".", { embeddings: false });
  assert.ifError(activated.error);
  const refreshPromise = manager.refresh(undefined, { embeddings: true });
  for (let i = 0; i < 200 && embeddings.state.pending.length === 0; i++) await delay(5);
  assert.equal(embeddings.state.pending.length, 1, "refresh should be waiting in the first embedding batch");
  assert.equal(embeddings.state.calls, 1);

  const closePromise = manager.close();
  assert.equal(manager.closing, true);
  embeddings.state.pending.shift().resolve();
  const refreshResult = await refreshPromise;
  await closePromise;
  assert.match(refreshResult.error, /closing/i);
  assert.equal(embeddings.state.calls, 1, "no later embedding batch may start after close");
  assert.ok(embeddings.state.released >= 1, "the embedding model must be released");

  const db = new sqlite.DatabaseSync(indexDatabasePath(f.root, { stateBase: f.base }), { readOnly: true });
  try {
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM vectors").get().c), 0);
    const meta = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((row) => [row.key, row.value]));
    assert.equal(meta.embeddings_enabled, "0");
  } finally {
    db.close();
  }

  const afterRefresh = await manager.refresh(undefined, { embeddings: true });
  assert.match(afterRefresh.error, /closing/i);
  const afterFind = await manager.findFiles({ query: "a.js" });
  assert.match(afterFind.error, /closing/i);
  assert.equal(embeddings.state.calls, 1, "closed manager must not reload embeddings");
  assert.ok(embeddings.state.released >= 1);
});

test("exact symbols are prioritized before the SQL row limit and truncation flags propagate", { skip: !sqlite }, async (t) => {
  const f = fixture(t);
  const lines = Array.from({ length: 20 }, (_, i) => `export function filler${i}() {}`);
  lines.push("export function exactTarget() {}");
  f.write("many.js", lines.join("\n"));
  f.write("other.js", "export function betaThing() {}");
  const manager = f.manager({
    embeddings: makeEmbeddings().module,
    limits: { MAX_SYMBOL_QUERY_ROWS: 4 },
    staleMs: 60000,
    now: () => 1000,
  });
  assert.ifError((await manager.activate(".", { embeddings: false })).error);

  const exact = await manager.findSymbol({ name: "exactTarget" });
  assert.ifError(exact.error);
  assert.ok(exact.matches.some((match) => match.name === "exactTarget" && match.path === "many.js" && match.line === 21),
    JSON.stringify(exact));
  assert.equal(exact.indexTruncated, true);
  assert.equal(exact.truncated, true);

  const fuzzy = await manager.findSymbol({ name: "filler" });
  assert.ifError(fuzzy.error);
  assert.equal(fuzzy.indexTruncated, true);
  assert.equal(fuzzy.truncated, true);
  assert.ok(fuzzy.matches.length <= 4);

  const scanLimited = fixture(t);
  for (let i = 0; i < 3; i++) scanLimited.write(`f${i}.js`, `export function fn${i}() {}`);
  const limited = scanLimited.manager({
    embeddings: makeEmbeddings().module,
    limits: { MAX_FILES: 2 },
    staleMs: 60000,
    now: () => 1000,
  });
  const activated = await limited.activate(".", { embeddings: false });
  assert.ifError(activated.error);
  assert.match(activated.text, /Truncated: yes/);
  let found = 0;
  for (const name of ["fn0", "fn1", "fn2"]) {
    const result = await limited.findSymbol({ name });
    assert.ifError(result.error);
    assert.equal(result.indexTruncated, true);
    if (result.matches.some((match) => match.name === name)) found++;
  }
  assert.equal(found, 2, "two of the three files fit, and the file system decides which");
});
