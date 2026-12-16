import { createHash } from "node:crypto";

export const defaults = Object.freeze({ ast: true, graph: true, fts: true, lsp: false, hnsw: "auto" });

export function projectFeatures(meta, options = {}) {
  const values = { ...defaults, ...JSON.parse(meta.get("features") || "{}"), ...options };
  const result = {};
  for (const key of Object.keys(defaults)) {
    const v = values[key];
    if (key === "hnsw" ? !["auto", "off", "on"].includes(v) : typeof v !== "boolean") {
      throw new Error("Invalid project feature: " + key);
    }
    result[key] = v;
  }
  return result;
}

export function searchSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS analysis (
      rel_path TEXT PRIMARY KEY REFERENCES files(rel_path) ON DELETE CASCADE,
      symbols TEXT NOT NULL, relations TEXT NOT NULL, parsed INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS passages (
      id INTEGER PRIMARY KEY, rel_path TEXT NOT NULL REFERENCES files(rel_path) ON DELETE CASCADE,
      first_line INTEGER NOT NULL, last_line INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS passages_path ON passages(rel_path);
    CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(words, content='', contentless_delete=1);
    CREATE TRIGGER IF NOT EXISTS forget_terms AFTER DELETE ON passages BEGIN
      DELETE FROM terms WHERE rowid = old.id;
    END;
    CREATE TABLE IF NOT EXISTS vector_graph (slot INTEGER PRIMARY KEY, fingerprint TEXT, edges TEXT);
  `);
}

// The contentless FTS table indexes digests rather than storing original tokens.
// Keep a compound token and its parts for camelCase and snake_case lookups.
function hashes(text, max) {
  const result = [];
  const digest = word => createHash("sha256").update(word.toLowerCase()).digest("hex").slice(0, 24);
  for (const [token] of text.matchAll(/[\p{L}\p{N}_]+/gu)) {
    const parts = token.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[ _]+/).filter(Boolean);
    result.push(digest(token));
    if (parts.length > 1) result.push(...parts.slice(0, 12).map(digest));
    if (result.length >= max) break;
  }
  return result.slice(0, max);
}

export function passageTokens(name, text, sections) {
  const passages = [];
  let budget = 32768;
  const lines = text.split("\n");
  const ranges = sections?.length ? sections : Array.from({ length: Math.ceil(lines.length / 48) },
    (_, i) => ({ startLine: i * 48 + 1, endLine: Math.min(lines.length, (i + 1) * 48) }));
  for (const {startLine, endLine} of ranges.slice(0, 256)) {
    if (!budget) break;
    const body = lines.slice(startLine - 1, endLine).join("\n");
    const tokens = hashes(name + "\n" + body, budget);
    budget -= tokens.length;
    if (tokens.length) passages.push({ startLine, endLine, words: tokens.join(" ") });
  }
  passages.limited = !budget || ranges.length > 256;
  return passages;
}

export function storeAnalysis(db, plans, readStaged) {
  const remove = db.prepare("DELETE FROM passages WHERE rel_path = ?");
  const add = db.prepare("INSERT INTO passages(rel_path,first_line,last_line) VALUES(?,?,?)");
  const index = db.prepare("INSERT INTO terms(rowid,words) VALUES(?,?)");
  const save = db.prepare("INSERT OR REPLACE INTO analysis(rel_path,symbols,relations,parsed) VALUES(?,?,?,?)");
  const flag = db.prepare("UPDATE files SET truncated=? WHERE rel_path=?");
  for (const plan of plans) {
    if (!plan.symbolUpdate) {
      if (plan.embedLimited) flag.run(1, plan.relPath);
      continue;
    }
    if ("limited" in plan) flag.run(Number(plan.limited), plan.relPath);
    remove.run(plan.relPath);
    save.run(plan.relPath, JSON.stringify(plan.symbols), JSON.stringify(plan.relations), Number(plan.parsed));
    for (const {startLine, endLine, words} of plan.passages ?? readStaged(plan.relPath)) {
      const {lastInsertRowid} = add.run(plan.relPath, startLine, endLine);
      index.run(lastInsertRowid, words);
    }
  }
}

export function lexicalMatches(db, query, allowed) {
  const words = [...new Set(hashes(query, 24))];
  if (!words.length) return [];
  const rows = db.prepare(`
    SELECT p.rel_path, p.first_line, p.last_line, bm25(terms) AS score
    FROM terms JOIN passages p ON p.id = terms.rowid
    WHERE terms MATCH ? ORDER BY score, p.id LIMIT 512
  `).all(words.join(" OR "));
  const found = new Map();
  for (const row of rows) {
    if (!found.has(row.rel_path) && allowed(row.rel_path)) {
      found.set(row.rel_path, {path: row.rel_path, startLine: row.first_line, endLine: row.last_line});
    }
  }
  return [...found.values()];
}

export function fuse(lists) {
  const results = new Map();
  for (const [source, matches] of Object.entries(lists)) {
    const seen = new Set();
    for (const hit of matches) {
      if (seen.has(hit.path)) continue;
      seen.add(hit.path);
      const item = results.get(hit.path) ?? { ...hit, score: 0, sources: [] };
      item.sources.push(source);
      item.score += 1 / (60 + seen.size);
      results.set(hit.path, item);
    }
  }
  return [...results.values()].sort((a,b) => b.score - a.score || a.path.localeCompare(b.path));
}
