// The routes of the Indexes page of Harness Hub: list the indexes, and the map of one.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

/** Maps kept for the next look. Each one takes seconds to make and about a megabyte. */
const MAP_LIMIT = 4;
const TIME_LIMIT_MS = 90 * 1000;
/** So many maps are made at once. Whoever clicks through many indexes waits for a turn instead of filling the computer. */
const THREAD_LIMIT = 2;

/** index-files.js does the reading. It is loaded only in the thread, because most windows never open the page. */
function runInThread(job) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL("./index-thread.js", import.meta.url), { workerData: job });
    const timer = setTimeout(() => void thread.terminate(), TIME_LIMIT_MS);
    // Neither keeps a window alive that is closed meanwhile.
    thread.unref();
    timer.unref();
    thread.once("message", resolve);
    thread.once("error", reject);
    thread.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Reading the index was stopped.")); // changes nothing after an answer
    });
  });
}

/** Changes whenever the index was written. Undefined when there is no such index. */
function indexStamp(stateDir, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return undefined;
  const stat = lstatSync(join(stateDir, "local", "indexes", id, "index.sqlite"), { throwIfNoEntry: false });
  return stat && `${stat.mtimeMs}:${stat.size}`;
}

export function createIndexRoutes({
  stateDir, json, reply, cookieOk, now = Date.now,
  listIndexes = () => runInThread({ stateDir }),
  readIndexMap = (id) => runInThread({ stateDir, id }),
  stampOf = (id) => indexStamp(stateDir, id),
}) {
  const maps = new Map(); // id to { stamp, map: a promise, isDone }, the one used last at the end
  const waiting = []; // the maps that nobody makes yet, each as the function that starts it
  let threads = 0;
  let list = null; // while one is read, everybody waits for the same

  function indexesRoute(res, req) {
    if (req.method !== "GET" || !cookieOk(req)) return reply(res, 403);
    list ??= listIndexes().finally(() => {
      list = null;
    });
    return list
      .then((indexes) => json(res, 200, { indexes, readAt: now() }))
      .catch(() => json(res, 500, { error: "Could not list the indexes." }));
  }

  async function readInTurn(id) {
    while (threads >= THREAD_LIMIT) await new Promise((start) => waiting.push(start));
    threads += 1;
    try {
      return await readIndexMap(id);
    } finally {
      threads -= 1;
      waiting.shift()?.();
    }
  }

  function mapOf(id, stamp) {
    const known = maps.get(id);
    if (known?.stamp === stamp) {
      maps.delete(id);
      maps.set(id, known);
      return known.map;
    }
    const entry = { stamp, map: readInTurn(id), isDone: false };
    maps.delete(id);
    maps.set(id, entry);
    entry.map.then(() => {
      entry.isDone = true;
      // One that is still being made stays, or the next question would start it again.
      const done = [...maps].filter(([, { isDone }]) => isDone);
      for (const [old] of done.slice(0, -MAP_LIMIT)) maps.delete(old);
    }, () => {
      if (maps.get(id) === entry) maps.delete(id);
    });
    return entry.map;
  }

  function indexMapRoute(res, req, url) {
    if (req.method !== "GET" || !cookieOk(req)) return reply(res, 403);
    const id = url.searchParams.get("id") ?? "";
    const stamp = stampOf(id);
    if (stamp === undefined) return json(res, 404, { error: "This index is gone." });
    return mapOf(id, stamp)
      .then((map) => json(res, 200, map))
      .catch(() => json(res, 500, { error: "Could not read this index." }));
  }

  return { indexesRoute, indexMapRoute };
}
