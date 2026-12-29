// The indexes on this computer, for the Indexes page of Harness Hub: which ones there are, and the map of one. It only reads.
import fs from "node:fs";
import { basename, join } from "node:path";
import { PROJECT_INDEX_LIMITS, canonicalRootHash, openDatabase, readMeta, stateIndexBase } from "../project-index.js";
import { buildMap, bundleLines, groupFiles } from "./index-map.js";

const ID = /^[a-f0-9]{32}$/;
/** A larger index is shown by an even selection, because the time for a map grows with the square of its pieces. */
const MAP_PIECE_LIMIT = 15000;
const NAME_MAX = 80;

/** The pieces that a search by meaning can use. The value is the index's embedding model. */
const USABLE_PIECES = `kind = 'chunk' AND model = ? AND dim BETWEEN 1 AND ${PROJECT_INDEX_LIMITS.MAX_VECTOR_DIM} AND length(vector) = dim * 4`;

const databaseOf = (stateDir, id) => join(stateIndexBase({ stateBase: stateDir }), id, "index.sqlite");

function isFolder(path) {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Refuses an index that belongs to another folder than its id says. */
async function openIndex(stateDir, id) {
  const db = await openDatabase(databaseOf(stateDir, id), { readOnly: true });
  try {
    const meta = readMeta(db);
    const root = meta.get("root_real");
    if (!root || canonicalRootHash(root) !== id) throw new Error("This index belongs to another folder.");
    return { db, meta, root };
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Null when there is no index in the folder, or not any more. */
async function describeIndex(stateDir, id) {
  const index = {
    id, name: id.slice(0, 8), root: "", state: "unreadable", files: 0, symbols: 0, vectors: 0, pieces: 0,
    sizeBytes: 0, refreshedAt: null,
  };
  let db;
  try {
    const stat = fs.lstatSync(databaseOf(stateDir, id), { throwIfNoEntry: false });
    if (!stat) return null;
    index.sizeBytes = stat.size;
    const opened = await openIndex(stateDir, id);
    ({ db } = opened);
    const { meta, root } = opened;
    const count = (rows, ...values) => Number(db.prepare(`SELECT COUNT(*) AS count FROM ${rows}`).get(...values).count);
    const refreshedAt = Date.parse(meta.get("refreshed_at") ?? "");
    return {
      ...index,
      name: basename(root) || root,
      root,
      state: isFolder(root) ? "ready" : "gone",
      files: count("files"),
      symbols: count("symbols"),
      vectors: count("vectors"),
      pieces: count(`vectors WHERE ${USABLE_PIECES}`, meta.get("embedding_model") ?? ""),
      refreshedAt: Number.isNaN(refreshedAt) ? null : refreshedAt,
    };
  } catch {
    return index; // the page says that it can't be read
  } finally {
    db?.close();
  }
}

/** Every index of this hub, by the name of its project. */
export async function listIndexes(stateDir) {
  let entries;
  try {
    entries = fs.readdirSync(stateIndexBase({ stateBase: stateDir }), { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return []; // nothing was ever indexed
    throw err;
  }
  const indexes = [];
  for (const entry of entries) {
    const index = entry.isDirectory() && ID.test(entry.name) ? await describeIndex(stateDir, entry.name) : null;
    if (index) indexes.push(index);
  }
  const key = ({ name, id }) => `${name.toLowerCase()}\n${id}`;
  return indexes.sort((left, right) => (key(left) < key(right) ? -1 : 1));
}

/**
 * One statement, so that an agent that writes to the index meanwhile can't mix old and new pieces. The limit is written into
 * the text, because Node.js passes numbers as fractions.
 */
const piecesQuery = (limit) => `
  WITH pieces AS (
    SELECT rowid AS id, dim, ROW_NUMBER() OVER (ORDER BY rel_path, chunk_index) AS place, COUNT(*) OVER () AS total
    FROM vectors WHERE ${USABLE_PIECES}
  )
  SELECT rel_path, start_line, end_line, symbol_name, vectors.dim, vector, total
  FROM pieces JOIN vectors ON vectors.rowid = pieces.id
  WHERE total <= ${limit} OR place * ${limit} / total > (place - 1) * ${limit} / total
  ORDER BY place`;

function readPieces(db, model, limit) {
  const rows = db.prepare(piecesQuery(limit)).all(model ?? "");
  const total = rows[0]?.total ?? 0;
  const dim = rows[0]?.dim ?? 0;
  const pieces = rows.filter((row) => row.dim === dim);
  const vectors = new Float32Array(pieces.length * dim);
  pieces.forEach(({ vector }, i) => {
    const view = new DataView(vector.buffer, vector.byteOffset, vector.byteLength);
    for (let k = 0; k < dim; k++) {
      const value = view.getFloat32(k * 4, true);
      if (!Number.isFinite(value)) throw new Error("The index has a broken vector.");
      vectors[i * dim + k] = value;
    }
  });
  return { pieces, vectors, dim, total };
}

/**
 * The map of one index. Lists of the same length describe its pieces: `file` counts in `files`, `first` and `last` are lines,
 * `name` is what is declared there or "". `places` has three numbers for each piece, `near` has `nearCount` pieces.
 */
export async function readIndexMap(stateDir, id, { limit = MAP_PIECE_LIMIT } = {}) {
  const { db, meta } = await openIndex(stateDir, id);
  let read;
  try {
    read = readPieces(db, meta.get("embedding_model"), limit);
  } finally {
    db.close();
  }
  const { pieces, vectors, dim, total } = read;
  const paths = [...new Set(pieces.map(({ rel_path }) => rel_path))];
  const numbers = new Map(paths.map((path, index) => [path, index]));
  const file = pieces.map(({ rel_path }) => numbers.get(rel_path));
  const counts = paths.map(() => 0);
  for (const number of file) counts[number]++;
  const { groups, groupOfFile } = groupFiles(paths, counts);
  const map = buildMap(vectors, pieces.length, dim);
  return {
    id,
    total,
    groups,
    files: paths.map((path, index) => ({ path, group: groupOfFile[index] })),
    file,
    first: pieces.map(({ start_line }) => start_line),
    last: pieces.map(({ end_line }) => end_line),
    name: pieces.map(({ symbol_name }) => (symbol_name ?? "").slice(0, NAME_MAX)),
    ...map,
    ...bundleLines(map.places, file.map((number) => groupOfFile[number])),
  };
}
