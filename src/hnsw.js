// Cosine HNSW for unit vectors. Only ordinal adjacency lists are persisted.
// Vector order is stable (path, kind, chunk) and topology is keyed by vector IDs.
import { createHash } from "node:crypto";

const degree = 10;
const constructionWidth = 48;
const maxLevel = 8;
const autoMinVectors = 50000;

export class Hnsw {
  constructor(items, layers) {
    this.items = items;
    this.links = [];
    this.entry = -1;
    if (layers) {
      if (!Array.isArray(layers) || layers.length !== items.length) throw new Error("Invalid graph size");
      for (const levels of layers) {
        if (!Array.isArray(levels) || !levels.length || levels.length > maxLevel + 1) throw new Error("Invalid layers");
        for (const neighbors of levels) {
          if (!Array.isArray(neighbors) || neighbors.length > degree * 2 ||
              neighbors.some(id => !Number.isInteger(id) || id < 0 || id >= items.length)) throw new Error("Invalid edge");
        }
        if (this.entry < 0 || levels.length > this.links[this.entry].length) this.entry = this.links.length;
        this.links.push(levels);
      }
    } else {
      for (let i = 0; i < items.length; i++) this.insert(i);
    }
  }

  score(query, id) {
    const v = this.items[id].vector;
    let dot = 0;
    for (let i = 0; i < v.length; i++) dot += query[i] * v[i];
    return dot;
  }

  // Best-first expansion. Upper layers use width one for greedy descent.
  layer(query, start, level, width) {
    const visited = new Set([start]);
    const best = [{ id: start, score: this.score(query, start) }];
    const frontier = best.slice();
    while (frontier.length) {
      const current = frontier.pop();
      if (best.length === width && current.score < best.at(-1).score) break;
      for (const id of this.links[current.id][level] ?? []) {
        if (visited.has(id)) continue;
        visited.add(id);
        const score = this.score(query, id);
        if (best.length === width && score <= best.at(-1).score) continue;
        const candidate = { id, score };
        let pos = best.findIndex(item => score > item.score);
        best.splice(pos < 0 ? best.length : pos, 0, candidate);
        if (best.length > width) best.pop();
        pos = frontier.findIndex(item => score < item.score);
        frontier.splice(pos < 0 ? frontier.length : pos, 0, candidate);
      }
    }
    return best;
  }

  insert(id) {
    // Deterministic geometric level selection makes independent rebuilds repeatable.
    const hash = createHash("sha256").update(String(id)).digest().readUInt32LE();
    const level = Math.min(maxLevel, Math.floor(-Math.log((hash + 1) / 4294967296) / Math.log(degree)));
    this.links.push(Array.from({ length: level + 1 }, () => []));
    const query = this.items[id].vector;
    let cursor = this.entry;
    const top = cursor < 0 ? -1 : this.links[cursor].length - 1;
    for (let l = top; l >= 0; l--) {
      const neighbors = this.layer(query, cursor, l, l > level ? 1 : constructionWidth);
      cursor = neighbors[0].id;
      if (l > level) continue;
      const cap = l === 0 ? degree * 2 : degree;
      for (const {id: other} of neighbors.slice(0, degree)) {
        this.links[id][l].push(other);
        const reverse = this.links[other][l];
        reverse.push(id);
        if (reverse.length > cap) {
          const center = this.items[other].vector;
          const scores = new Map(reverse.map(n => [n, this.score(center, n)]));
          reverse.sort((a, b) => scores.get(b) - scores.get(a));
          reverse.length = cap;
        }
      }
    }
    if (level > top) this.entry = id;
  }

  candidates(query, limit) {
    if (this.entry < 0) return [];
    let cursor = this.entry;
    for (let l = this.links[cursor].length - 1; l > 0; l--) cursor = this.layer(query, cursor, l, 1)[0].id;
    return this.layer(query, cursor, 0, Math.max(112, limit * 8)).map(({id}) => this.items[id]);
  }
}

export function vectorGraph(db, items, mode, writable) {
  if (!items.length || mode === "off" || (mode !== "on" && items.length < autoMinVectors)) return null;
  if (items.some(item => item.dim !== items[0].dim)) return null;
  const hash = createHash("sha256").update("hnsw-v1");
  for (const item of items) hash.update(item.vector);
  const key = hash.digest("hex");
  const row = db.prepare("SELECT edges FROM vector_graph WHERE fingerprint = ?").get(key);
  if (row) {
    try { return new Hnsw(items, JSON.parse(row.edges)); } catch { /* rebuild invalid topology */ }
  }
  const graph = new Hnsw(items);
  if (writable) {
    db.prepare("INSERT OR REPLACE INTO vector_graph (slot, fingerprint, edges) VALUES (1, ?, ?)")
      .run(key, JSON.stringify(graph.links));
  }
  return graph;
}
