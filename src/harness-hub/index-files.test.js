import test from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalRootHash, openDatabase } from "../project-index.js";
import { listIndexes, readIndexMap } from "./index-files.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "hub-index-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** An empty project and the hub's folder beside it. */
function project(t) {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  return { dir, stateDir, root };
}

const indexBase = (stateDir) => join(stateDir, "local", "indexes");
const databasePath = (stateDir, id) => join(indexBase(stateDir), id, "index.sqlite");

function vectorBlob(values) {
  const buffer = Buffer.alloc(values.length * 4);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  values.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return buffer;
}

async function writeIndex(stateDir, root, {
  id = canonicalRootHash(root),
  model = "m1",
  refreshedAt = "2024-01-01T00:00:00.000Z",
  symbols = [],
  vectors = [],
} = {}) {
  mkdirSync(join(indexBase(stateDir), id), { recursive: true });
  const db = await openDatabase(databasePath(stateDir, id));
  try {
    const setMeta = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
    setMeta.run("root_real", root);
    setMeta.run("embedding_model", model);
    setMeta.run("refreshed_at", refreshedAt);
    const addFile = db.prepare(
      "INSERT OR IGNORE INTO files (rel_path, size, mtime_ns, ctime_ns, dev, ino) VALUES (?, 1, '0', '0', '0', '0')",
    );
    const addSymbol = db.prepare("INSERT INTO symbols (rel_path, name, kind, line, column) VALUES (?, ?, 'function', 1, 1)");
    const addVector = db.prepare(
      "INSERT INTO vectors (rel_path, kind, chunk_index, start_line, end_line, symbol_name, model, dim, vector) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const paths = new Set([
      ...symbols.map(({ rel_path: path }) => path),
      ...vectors.map(({ rel_path: path }) => path),
    ]);
    for (const path of paths) addFile.run(path);
    for (const symbol of symbols) addSymbol.run(symbol.rel_path, symbol.name);
    for (const vector of vectors) {
      const blob = vector.blob ?? vectorBlob(vector.values);
      addVector.run(
        vector.rel_path,
        vector.kind ?? "chunk",
        vector.chunk_index ?? 0,
        vector.start_line ?? 1,
        vector.end_line ?? 2,
        vector.symbol_name ?? null,
        vector.model ?? model,
        vector.dim,
        blob,
      );
    }
  } finally {
    db.close();
  }
  return id;
}

test("listIndexes returns nothing when no index was ever written", async (t) => {
  const stateDir = join(tempDir(t), "state");
  assert.deepEqual(await listIndexes(stateDir), []);
});

test("listIndexes describes ready and gone indexes, sorted by name without case", async (t) => {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  const betaRoot = join(dir, "Beta");
  const alphaRoot = join(dir, "alpha");
  mkdirSync(betaRoot, { recursive: true });
  mkdirSync(alphaRoot, { recursive: true });
  const betaId = await writeIndex(stateDir, betaRoot, {
    symbols: [{ rel_path: "src/a.js", name: "run" }],
    vectors: [
      { rel_path: "src/a.js", kind: "chunk", chunk_index: 0, dim: 4, values: [1, 0, 0, 0] },
      { rel_path: "src/a.js", kind: "symbol", chunk_index: 0, dim: 4, values: [0, 1, 0, 0] },
    ],
    refreshedAt: "2024-02-01T00:00:00.000Z",
  });
  const alphaId = await writeIndex(stateDir, alphaRoot, {
    vectors: [{ rel_path: "main.js", dim: 4, values: [1, 0, 0, 0], start_line: 3, end_line: 5 }],
    refreshedAt: "2024-03-01T00:00:00.000Z",
  });
  const goneRoot = join(dir, "gone-project");
  const goneId = canonicalRootHash(goneRoot);
  await writeIndex(stateDir, goneRoot, {
    id: goneId,
    vectors: [{ rel_path: "old.js", dim: 4, values: [1, 0, 0, 0] }],
  });
  const listed = await listIndexes(stateDir);
  assert.deepEqual(listed.map(({ name }) => name), ["alpha", "Beta", "gone-project"]);
  assert.deepEqual(listed.map(({ id }) => id), [alphaId, betaId, goneId]);
  const [alpha, beta, gone] = listed;
  assert.equal(alpha.state, "ready");
  assert.equal(alpha.root, alphaRoot);
  assert.equal(alpha.files, 1);
  assert.equal(alpha.symbols, 0);
  assert.equal(alpha.vectors, 1);
  assert.equal(alpha.pieces, 1);
  assert.equal(alpha.refreshedAt, Date.parse("2024-03-01T00:00:00.000Z"));
  assert.ok(alpha.sizeBytes > 0);
  assert.equal(beta.state, "ready");
  assert.equal(beta.files, 1);
  assert.equal(beta.symbols, 1);
  assert.equal(beta.vectors, 2);
  assert.equal(beta.pieces, 1);
  assert.equal(gone.state, "gone");
  assert.equal(gone.root, goneRoot);
  assert.equal(gone.files, 1);
  assert.equal(gone.vectors, 1);
});

test("listIndexes marks unreadable files and skips folders that are not indexes", async (t) => {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  const base = indexBase(stateDir);
  const textId = "1".repeat(32);
  const emptyId = "2".repeat(32);
  const noDbId = "3".repeat(32);
  mkdirSync(join(base, textId), { recursive: true });
  writeFileSync(databasePath(stateDir, textId), "this is not a database");
  mkdirSync(join(base, emptyId), { recursive: true });
  writeFileSync(databasePath(stateDir, emptyId), Buffer.alloc(0));
  mkdirSync(join(base, noDbId), { recursive: true });
  mkdirSync(join(base, "not-an-id"), { recursive: true });
  writeFileSync(join(base, "not-an-id", "index.sqlite"), "ignored");
  const listed = await listIndexes(stateDir);
  assert.deepEqual(listed.map(({ id }) => id), [textId, emptyId]);
  for (const index of listed) {
    assert.equal(index.state, "unreadable");
    assert.equal(index.root, "");
    assert.equal(index.name, index.id.slice(0, 8));
    assert.equal(index.files, 0);
    assert.equal(index.symbols, 0);
    assert.equal(index.vectors, 0);
    assert.equal(index.pieces, 0);
    assert.equal(index.refreshedAt, null);
  }
  assert.equal(listed[0].sizeBytes, Buffer.byteLength("this is not a database"));
  assert.equal(listed[1].sizeBytes, 0);
  await assert.rejects(() => readIndexMap(stateDir, textId), Error);
  await assert.rejects(() => readIndexMap(stateDir, emptyId), Error);
  await assert.rejects(() => readIndexMap(stateDir, noDbId), /does not exist/);
});

test("listIndexes marks an index copied under another id unreadable and readIndexMap refuses it", async (t) => {
  const { stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    vectors: [{ rel_path: "a.js", dim: 4, values: [1, 2, 3, 4] }],
  });
  const copyId = "f".repeat(32);
  assert.notEqual(copyId, id);
  mkdirSync(join(indexBase(stateDir), copyId), { recursive: true });
  copyFileSync(databasePath(stateDir, id), databasePath(stateDir, copyId));
  const listed = await listIndexes(stateDir);
  const copy = listed.find(({ id: found }) => found === copyId);
  assert.ok(copy);
  assert.equal(copy.state, "unreadable");
  assert.equal(copy.root, "");
  assert.equal(copy.name, copyId.slice(0, 8));
  assert.equal(listed.find(({ id: found }) => found === id).state, "ready");
  await assert.rejects(() => readIndexMap(stateDir, copyId), /another folder/);
});

test("readIndexMap leaves out other models, kinds and invalid dimensions", async (t) => {
  const { stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    model: "good",
    vectors: [
      { rel_path: "src/a.js", dim: 4, values: [1, 0, 0, 0], start_line: 10, end_line: 11, symbol_name: "alpha" },
      { rel_path: "src/b.js", dim: 4, values: [0, 1, 0, 0], start_line: 20, end_line: 21 },
      { rel_path: "src/other.js", model: "other", dim: 4, values: [1, 1, 1, 1], start_line: 1, end_line: 2 },
      { rel_path: "src/zero.js", dim: 0, blob: Buffer.alloc(0), start_line: 1, end_line: 2 },
      { rel_path: "src/huge.js", dim: 65536, blob: Buffer.alloc(65536 * 4), start_line: 1, end_line: 2 },
      { rel_path: "src/short.js", dim: 8, blob: vectorBlob([1, 2]), start_line: 1, end_line: 2 },
      { rel_path: "src/symbol.js", kind: "symbol", dim: 4, values: [1, 1, 1, 1], start_line: 1, end_line: 2 },
    ],
  });
  const map = await readIndexMap(stateDir, id);
  assert.equal(map.total, 2);
  assert.equal(map.file.length, 2);
  assert.deepEqual(map.files.map(({ path }) => path), ["src/a.js", "src/b.js"]);
  assert.deepEqual(map.first, [10, 20]);
  assert.deepEqual(map.last, [11, 21]);
  assert.deepEqual(map.name, ["alpha", ""]);
  assert.equal(map.places.length, 6);
  assert.equal(map.nearCount, 1);
  assert.equal(map.near.length, 2);
  assert.deepEqual(map.strand.map((strand) => map.strands.group[strand]), map.file.map((file) => map.files[file].group));
});

test("listIndexes counts the same usable pieces as readIndexMap", async (t) => {
  const { stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    model: "good",
    vectors: [
      { rel_path: "src/a.js", dim: 4, values: [1, 0, 0, 0] },
      { rel_path: "src/b.js", dim: 4, values: [0, 1, 0, 0] },
      { rel_path: "src/other.js", model: "other", dim: 4, values: [1, 1, 1, 1] },
      { rel_path: "src/broken.js", dim: 8, blob: vectorBlob([1, 2]) },
      { rel_path: "src/symbol.js", kind: "symbol", dim: 4, values: [1, 1, 1, 1] },
    ],
  });
  const [listed] = await listIndexes(stateDir);
  const map = await readIndexMap(stateDir, id);
  assert.equal(listed.pieces, 2);
  assert.equal(map.total, listed.pieces);
});

test("listIndexes and readIndexMap treat an index without an embedding model as empty", async (t) => {
  const { stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    model: "good",
    vectors: [
      { rel_path: "src/a.js", dim: 4, values: [1, 0, 0, 0] },
      { rel_path: "src/b.js", dim: 4, values: [0, 1, 0, 0] },
    ],
  });
  const db = await openDatabase(databasePath(stateDir, id));
  try {
    db.prepare("DELETE FROM meta WHERE key = 'embedding_model'").run();
  } finally {
    db.close();
  }
  const [listed] = await listIndexes(stateDir);
  assert.equal(listed.pieces, 0);
  const map = await readIndexMap(stateDir, id);
  assert.equal(map.total, 0);
  assert.deepEqual(map.files, []);
  assert.deepEqual(map.file, []);
  assert.deepEqual(map.first, []);
  assert.deepEqual(map.last, []);
  assert.deepEqual(map.name, []);
  assert.deepEqual(map.places, []);
  assert.deepEqual(map.near, []);
});

test("readIndexMap rejects a vector that contains NaN", async (t) => {
  const { stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    vectors: [{ rel_path: "src/bad.js", dim: 4, values: [1, NaN, 0, 0] }],
  });
  await assert.rejects(() => readIndexMap(stateDir, id), /broken vector/);
});

test("readIndexMap keeps the total and selects an even spread of pieces", async (t) => {
  const { stateDir, root } = project(t);
  const vectors = Array.from({ length: 10 }, (_, index) => ({
    rel_path: `f${String(index).padStart(2, "0")}.js`,
    chunk_index: 0,
    dim: 4,
    values: [Math.sin(index + 1), Math.cos(index + 1), (index + 1) / 10, 1],
    start_line: 100 + index,
    end_line: 200 + index,
    symbol_name: `fn${index}`,
  }));
  const id = await writeIndex(stateDir, root, { vectors });
  const cases = [
    [10, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    [9, [1, 2, 3, 4, 5, 6, 7, 8, 9]],
    [3, [3, 6, 9]],
    [1, [9]],
  ];
  for (const [limit, picked] of cases) {
    const label = `limit ${limit}`;
    const map = await readIndexMap(stateDir, id, { limit });
    assert.equal(map.total, 10, label);
    assert.equal(map.file.length, limit, label);
    assert.deepEqual(map.files.map(({ path }) => path), picked.map((i) => `f${String(i).padStart(2, "0")}.js`), label);
    assert.deepEqual(map.first, picked.map((i) => 100 + i), label);
    assert.deepEqual(map.last, picked.map((i) => 200 + i), label);
    assert.deepEqual(map.name, picked.map((i) => `fn${i}`), label);
    assert.equal(map.places.length, limit * 3, label);
    assert.equal(map.near.length, limit * map.nearCount, label);
  }
});

test("reading an index leaves its file unchanged, without journals, and closed", async (t) => {
  const { stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    vectors: [
      { rel_path: "src/a.js", chunk_index: 0, dim: 4, values: [1, 0, 0, 0], start_line: 1, end_line: 4 },
      { rel_path: "src/a.js", chunk_index: 1, dim: 4, values: [0, 1, 0, 0], start_line: 5, end_line: 8 },
    ],
  });
  const dbPath = databasePath(stateDir, id);
  const before = readFileSync(dbPath);
  const listed = await listIndexes(stateDir);
  const map = await readIndexMap(stateDir, id);
  assert.equal(listed.length, 1);
  assert.equal(map.total, 2);
  assert.deepEqual(readFileSync(dbPath), before);
  assert.deepEqual(readdirSync(join(indexBase(stateDir), id)), ["index.sqlite"]);
  unlinkSync(dbPath);
  assert.equal(existsSync(dbPath), false);
  await assert.rejects(() => readIndexMap(stateDir, id), /does not exist/);
});

test("a link instead of the database is refused", async (t) => {
  const { dir, stateDir, root } = project(t);
  const id = await writeIndex(stateDir, root, {
    vectors: [{ rel_path: "a.js", dim: 4, values: [1, 0, 0, 0] }],
  });
  const linkId = "e".repeat(32);
  assert.notEqual(linkId, id);
  const source = join(dir, "shared.sqlite");
  copyFileSync(databasePath(stateDir, id), source);
  mkdirSync(join(indexBase(stateDir), linkId), { recursive: true });
  const linkPath = databasePath(stateDir, linkId);
  try {
    symlinkSync(source, linkPath, "file");
  } catch {
    try {
      linkSync(source, linkPath);
    } catch (error) {
      t.skip(`cannot make a link: ${error.code}`);
      return;
    }
  }
  const listed = await listIndexes(stateDir);
  const linked = listed.find(({ id: found }) => found === linkId);
  assert.ok(linked);
  assert.equal(linked.state, "unreadable");
  assert.equal(linked.root, "");
  await assert.rejects(() => readIndexMap(stateDir, linkId), /Unsafe index database|not a regular file/);
});
