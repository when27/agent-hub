import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalRootHash, openDatabase } from "../project-index.js";
import { createIndexRoutes } from "./index-routes.js";

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);
const ID_C = "c".repeat(32);
const ID_D = "d".repeat(32);
const ID_E = "e".repeat(32);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "hub-index-routes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, label = "condition", timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const makeReq = ({ method = "GET", cookie = "ah_view=ok" } = {}) => ({
  method,
  headers: { cookie },
});
const cookieOk = (req) => req.headers.cookie === "ah_view=ok";
const makeRes = () => ({ status: 0, body: undefined });
const json = (res, status, value) => {
  res.status = status;
  res.body = value;
  return res;
};
const reply = (res, status) => {
  res.status = status;
  res.body = "";
  return res;
};
const mapUrl = (id) => new URL(`http://hub.local/indexes/map?id=${encodeURIComponent(id)}`);

async function callList(routes, req = makeReq()) {
  const res = makeRes();
  await routes.indexesRoute(res, req);
  return res;
}

async function callMap(routes, id, req = makeReq()) {
  const res = makeRes();
  await routes.indexMapRoute(res, req, mapUrl(id));
  return res;
}

function vectorBlob(values) {
  const buffer = Buffer.alloc(values.length * 4);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  values.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return buffer;
}

async function writeSmallIndex(stateDir, root) {
  mkdirSync(root, { recursive: true });
  const id = canonicalRootHash(root);
  const folder = join(stateDir, "local", "indexes", id);
  mkdirSync(folder, { recursive: true });
  const db = await openDatabase(join(folder, "index.sqlite"));
  try {
    const setMeta = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
    setMeta.run("root_real", root);
    setMeta.run("embedding_model", "m1");
    setMeta.run("refreshed_at", "2024-01-01T00:00:00.000Z");
    const addFile = db.prepare(
      "INSERT INTO files (rel_path, size, mtime_ns, ctime_ns, dev, ino) VALUES (?, 1, '0', '0', '0', '0')",
    );
    addFile.run("src/a.js");
    addFile.run("src/b.js");
    const addVector = db.prepare(
      "INSERT INTO vectors (rel_path, kind, chunk_index, start_line, end_line, symbol_name, model, dim, vector) "
        + "VALUES (?, 'chunk', ?, ?, ?, ?, 'm1', 4, ?)",
    );
    addVector.run("src/a.js", 0, 1, 4, "alpha", vectorBlob([1, 0, 0, 0]));
    addVector.run("src/a.js", 1, 5, 8, null, vectorBlob([0, 1, 0, 0]));
    addVector.run("src/b.js", 0, 1, 3, "beta", vectorBlob([0, 0, 1, 0]));
  } finally {
    db.close();
  }
  return id;
}

const makeRoutes = (parts) => createIndexRoutes({
  stateDir: "/unused", json, reply, cookieOk, listIndexes: async () => [], readIndexMap: async () => ({}), ...parts,
});

test("other methods and a missing cookie get 403", async () => {
  let lists = 0;
  let maps = 0;
  let stamps = 0;
  const routes = makeRoutes({
    listIndexes: async () => {
      lists += 1;
      return [];
    },
    readIndexMap: async () => {
      maps += 1;
      return {};
    },
    stampOf: () => {
      stamps += 1;
      return "stamp";
    },
  });
  for (const req of [{ method: "GET", headers: {} }, makeReq({ method: "POST" })]) {
    assert.equal((await callList(routes, req)).status, 403);
    assert.equal((await callMap(routes, ID_A, req)).status, 403);
  }
  assert.deepEqual({ lists, maps, stamps }, { lists: 0, maps: 0, stamps: 0 });
});

test("two list requests at once share one reading and the next one reads again", async () => {
  const answers = [deferred(), deferred()];
  let calls = 0;
  const routes = makeRoutes({
    now: () => 123,
    listIndexes: () => {
      const answer = answers[calls];
      calls += 1;
      return answer.promise;
    },
  });
  const first = makeRes();
  const second = makeRes();
  const firstPending = routes.indexesRoute(first, makeReq());
  const secondPending = routes.indexesRoute(second, makeReq());
  assert.equal(calls, 1);
  answers[0].resolve([{ id: ID_A }]);
  await Promise.all([firstPending, secondPending]);
  for (const res of [first, second]) {
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { indexes: [{ id: ID_A }], readAt: 123 });
  }
  const thirdPending = callList(routes);
  assert.equal(calls, 2);
  answers[1].resolve([]);
  const third = await thirdPending;
  assert.equal(third.status, 200);
  assert.deepEqual(third.body, { indexes: [], readAt: 123 });
});

test("a failed list gives 500, is not kept, and the next request tries again", async () => {
  let calls = 0;
  let fail = true;
  const routes = makeRoutes({
    listIndexes: async () => {
      calls += 1;
      if (fail) throw new Error("nope");
      return [{ id: ID_A }];
    },
  });
  const failed = await callList(routes);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: "Could not list the indexes." });
  assert.equal(calls, 1);
  fail = false;
  const ok = await callList(routes);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.indexes, [{ id: ID_A }]);
  assert.equal(calls, 2);
});

test("ids that are not one or missing indexes give 404 without reading a map", async (t) => {
  const stateDir = join(tempDir(t), "state");
  const upper = ID_A.toUpperCase();
  mkdirSync(join(stateDir, "local", "indexes", upper), { recursive: true });
  writeFileSync(join(stateDir, "local", "indexes", upper, "index.sqlite"), "not used");
  let maps = 0;
  const routes = makeRoutes({
    stateDir,
    readIndexMap: async () => {
      maps += 1;
      return {};
    },
  });
  for (const id of ["../x", "", upper, ID_B, "not-a-hex-id"]) {
    const res = await callMap(routes, id);
    assert.equal(res.status, 404, id);
    assert.deepEqual(res.body, { error: "This index is gone." });
  }
  assert.equal(maps, 0);
});

test("the same index with the same stamp is read once and a new stamp reads it again", async () => {
  let stamp = "s1";
  let calls = 0;
  const routes = makeRoutes({
    stampOf: () => stamp,
    readIndexMap: async (id) => {
      calls += 1;
      return { id, call: calls };
    },
  });
  const first = await callMap(routes, ID_A);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { id: ID_A, call: 1 });
  const second = await callMap(routes, ID_A);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(calls, 1);
  stamp = "s2";
  const third = await callMap(routes, ID_A);
  assert.equal(third.status, 200);
  assert.deepEqual(third.body, { id: ID_A, call: 2 });
  assert.equal(calls, 2);
});

test("at most two maps are made at once and the others follow in order after a failure", async () => {
  const ids = [ID_A, ID_B, ID_C, ID_D];
  const calls = [];
  const pending = new Map();
  let active = 0;
  let maxActive = 0;
  const routes = makeRoutes({
    stampOf: () => "same",
    readIndexMap: (id) => {
      calls.push(id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const answer = deferred();
      pending.set(id, answer);
      return answer.promise.finally(() => {
        active -= 1;
      });
    },
  });
  const responses = ids.map(() => makeRes());
  const promises = ids.map((id, index) => routes.indexMapRoute(responses[index], makeReq(), mapUrl(id)));
  await waitFor(() => calls.length === 2, "two maps to start");
  assert.deepEqual(calls, [ids[0], ids[1]]);
  assert.equal(maxActive, 2);
  pending.get(ids[0]).reject(new Error("broken"));
  await waitFor(() => calls.length === 3, "the third map after a failure");
  assert.deepEqual(calls, [ids[0], ids[1], ids[2]]);
  assert.equal(maxActive, 2);
  pending.get(ids[1]).resolve({ id: ids[1] });
  await waitFor(() => calls.length === 4, "the fourth map");
  assert.deepEqual(calls, [ids[0], ids[1], ids[2], ids[3]]);
  pending.get(ids[2]).resolve({ id: ids[2] });
  pending.get(ids[3]).resolve({ id: ids[3] });
  await Promise.all(promises);
  assert.equal(maxActive, 2);
  assert.equal(responses[0].status, 500);
  assert.deepEqual(responses[0].body, { error: "Could not read this index." });
  for (let index = 1; index < ids.length; index += 1) {
    assert.equal(responses[index].status, 200);
    assert.deepEqual(responses[index].body, { id: ids[index] });
  }
  const againRes = makeRes();
  const again = routes.indexMapRoute(againRes, makeReq(), mapUrl(ids[0]));
  await waitFor(() => calls.length === 5, "the failed map to be read again");
  pending.get(ids[0]).resolve({ id: ids[0] });
  await again;
  assert.equal(againRes.status, 200);
  assert.deepEqual(againRes.body, { id: ids[0] });
});

test("five maps asked at once share the first and only the four used last stay", async () => {
  const ids = [ID_A, ID_B, ID_C, ID_D, ID_E];
  const entries = [];
  const readIndexMap = (id) => {
    const answer = deferred();
    entries.push({ id, answer });
    return entries.length <= 5 ? answer.promise : Promise.resolve({ id });
  };
  const routes = makeRoutes({
    stampOf: () => "same",
    readIndexMap,
  });
  const responses = ids.map(() => makeRes());
  const promises = ids.map((id, index) => routes.indexMapRoute(responses[index], makeReq(), mapUrl(id)));
  await waitFor(() => entries.length === 2, "the first two maps");
  const againRes = makeRes();
  const again = routes.indexMapRoute(againRes, makeReq(), mapUrl(ids[0]));
  assert.equal(entries.length, 2, "the first map is not started twice");
  entries[0].answer.resolve({ id: ids[0] });
  await waitFor(() => entries.length === 3, "the third map");
  entries[1].answer.resolve({ id: ids[1] });
  await waitFor(() => entries.length === 4, "the fourth map");
  entries[2].answer.resolve({ id: ids[2] });
  await waitFor(() => entries.length === 5, "the fifth map");
  entries[3].answer.resolve({ id: ids[3] });
  entries[4].answer.resolve({ id: ids[4] });
  await Promise.all([...promises, again]);
  assert.deepEqual(entries.map(({ id }) => id), ids);
  responses.forEach((res, index) => {
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { id: ids[index] });
  });
  assert.equal(againRes.status, 200);
  assert.deepEqual(againRes.body, { id: ids[0] });
  for (const id of [ids[2], ids[3], ids[4], ids[0]]) {
    const res = await callMap(routes, id);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { id });
  }
  assert.equal(entries.length, 5, "the four used last stayed cached");
  const evicted = await callMap(routes, ids[1]);
  assert.equal(evicted.status, 200);
  assert.deepEqual(evicted.body, { id: ids[1] });
  assert.equal(entries.length, 6, "the oldest unused map was dropped");
  assert.equal(entries[5].id, ids[1]);
});

test("the default routes list and map a small real index through the thread", async (t) => {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  const root = join(dir, "project");
  const id = await writeSmallIndex(stateDir, root);
  const routes = createIndexRoutes({ stateDir, json, reply, cookieOk, now: () => 123 });
  const listed = await callList(routes);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.readAt, 123);
  assert.equal(listed.body.indexes.length, 1);
  const [entry] = listed.body.indexes;
  assert.equal(entry.id, id);
  assert.equal(entry.name, "project");
  assert.equal(entry.root, root);
  assert.equal(entry.state, "ready");
  assert.equal(entry.files, 2);
  assert.equal(entry.symbols, 0);
  assert.equal(entry.vectors, 3);
  assert.equal(entry.pieces, 3);
  assert.equal(entry.refreshedAt, Date.parse("2024-01-01T00:00:00.000Z"));
  assert.ok(entry.sizeBytes > 0);
  const mapped = await callMap(routes, id);
  assert.equal(mapped.status, 200);
  assert.equal(mapped.body.id, id);
  assert.equal(mapped.body.total, 3);
  assert.equal(mapped.body.file.length, 3);
  assert.equal(mapped.body.places.length, 9);
  assert.equal(mapped.body.files.length, 2);
  assert.equal(mapped.body.nearCount, 2);
  assert.equal(mapped.body.near.length, 6);
});
