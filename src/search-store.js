import { createHash } from "node:crypto";
import { loadNativeSearch } from "./native-search.js";
import { isTestOrDoc } from "./symbol-map.js";

export const defaults = Object.freeze({ ast: true, graph: true, fts: true, lsp: false, hnsw: "auto" });

const STOP_WORDS = new Set((
  "a about above after again against all am an and any are as at " +
  "be because been before being below between both but by " +
  "also can could did do does doing down during " +
  "each every few for from further " +
  "had has have having he her here hers herself him himself his how " +
  "i if in into is it its itself " +
  "just me more most my myself " +
  "may might must " +
  "no nor not now of off on once only or other our ours ourselves out over own " +
  "same shall she should since so some such " +
  "than that the their theirs them themselves then there these they this those through to too " +
  "under until up us very was we were what when where which while who whom whose why will with would " +
  "you your yours yourself yourselves"
).split(" "));

const QUERY_TOKEN = /[\p{L}\p{N}_$]+/gu;

// Keep every token of a multi-token piece (a dotted name like Date.now) and keep all tokens
// when the whole query has at most two tokens. Otherwise drop English stop words.
export function queryTokens(query) {
  const entries = [];
  for (const piece of String(query ?? "").trim().split(/\s+/).filter(Boolean)) {
    const part = piece.match(QUERY_TOKEN) ?? [];
    const keep = part.length > 1;
    for (const word of part) entries.push({ word, keep });
  }
  if (entries.length <= 2) return entries.map(entry => entry.word);
  const kept = entries.filter(entry => entry.keep || !STOP_WORDS.has(entry.word.toLowerCase()))
    .map(entry => entry.word);
  return kept.length ? kept : entries.map(entry => entry.word);
}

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
    CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(words, content='', contentless_delete=1, tokenize='ascii');
    CREATE TRIGGER IF NOT EXISTS forget_terms AFTER DELETE ON passages BEGIN
      DELETE FROM terms WHERE rowid = old.id;
    END;
    CREATE TABLE IF NOT EXISTS vector_graph (slot INTEGER PRIMARY KEY, fingerprint TEXT, edges TEXT);
  `);
}

// The contentless FTS table indexes digests rather than storing original tokens.
// Keep a compound token and its parts for camelCase and snake_case lookups.
// Valid surrogate pairs are fine; only lone surrogates and code points where Rust's
// Unicode tables differ from V8's letter/number class or lowercasing fall back to JS.
const NATIVE_FTS_UNSAFE_RE =
  /[\u088F\u0C5C\u0CDC\uA7CE\uA7CF\uA7D2\uA7D4\uA7DD\uA7E2\uA7F1\uAB6C\uAB6D\uD800-\uDFFF\u{10940}-\u{10959}\u{10EC5}-\u{10EC7}\u{11DB0}-\u{11DDB}\u{11DE0}-\u{11DE9}\u{16EA0}-\u{16EB8}\u{16EBB}-\u{16ED3}\u{16FF2}-\u{16FF6}\u{187F8}-\u{187FF}\u{18D09}-\u{18D1E}\u{18D80}-\u{18DF2}\u{1DF40}\u{1DF48}\u{1DF4A}\u{1DF4D}\u{1DF51}\u{1DF68}\u{1DF6A}\u{1DF6C}\u{1DF6E}\u{1DF72}\u{1DF74}\u{1DF76}\u{1DF78}\u{1DF7A}\u{1DF7C}\u{1DF7E}\u{1E6C0}-\u{1E6DE}\u{1E6E0}-\u{1E6E2}\u{1E6E4}\u{1E6E5}\u{1E6E7}-\u{1E6ED}\u{1E6F0}-\u{1E6F4}\u{1E6FE}\u{1E6FF}\u{2B73A}-\u{2B73F}\u{2CEA2}-\u{2CEAD}\u{323B0}-\u{33479}]/u;

export function canUseNativePassageTokens(name, text) {
  return !NATIVE_FTS_UNSAFE_RE.test(String(name)) && !NATIVE_FTS_UNSAFE_RE.test(String(text));
}

function normalizePassageSections(sections) {
  return Array.isArray(sections) && sections.length > 0
    ? sections.map(section => ({
      startLine: Math.max(0, Math.trunc(section.startLine)),
      endLine: Math.max(0, Math.trunc(section.endLine)),
    }))
    : undefined;
}

function nativePassagesResult(res) {
  if (!res || !Array.isArray(res.passages)) return null;
  const passages = res.passages.map(passage => ({
    startLine: passage.startLine,
    endLine: passage.endLine,
    words: passage.words,
  }));
  passages.limited = Boolean(res.limited);
  return passages;
}

function passageTokensJs(name, text, sections) {
  const passages = [];
  let budget = 32768;
  const lines = text.split("\n");
  const ranges = sections?.length ? sections : Array.from({ length: Math.ceil(lines.length / 48) },
    (_, i) => ({ startLine: i * 48 + 1, endLine: Math.min(lines.length, (i + 1) * 48) }));
  for (const {startLine, endLine} of ranges.slice(0, 256)) {
    if (!budget) break;
    const body = lines.slice(Math.max(0, startLine - 1), endLine).join("\n");
    const tokens = hashes(name + "\n" + body, budget);
    budget -= tokens.length;
    if (tokens.length) passages.push({ startLine, endLine, words: tokens.join(" ") });
  }
  passages.limited = !budget || ranges.length > 256;
  return passages;
}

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
  const sourceName = String(name);
  const sourceText = String(text);
  const normalizedSections = normalizePassageSections(sections);
  const native = loadNativeSearch();
  if (typeof native?.passageTokens === "function" && canUseNativePassageTokens(sourceName, sourceText)) {
    try {
      const res = native.passageTokens(sourceName, sourceText, normalizedSections);
      const passages = nativePassagesResult(res);
      if (passages) return passages;
    } catch {
      // A broken addon must never break the pure-JS path.
    }
  }
  return passageTokensJs(sourceName, sourceText, normalizedSections);
}

export function passageTokensBatch(inputs) {
  const list = Array.isArray(inputs) ? inputs : [];
  if (!list.length) return [];
  if (list.length === 1) {
    const item = list[0] ?? {};
    return [passageTokens(item.name, item.text, item.sections)];
  }
  const results = new Array(list.length);
  const native = loadNativeSearch();
  if (typeof native?.passageTokensBatch === "function") {
    const nativeIndices = [];
    const nativeInputs = [];
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index] ?? {};
      const name = String(item.name);
      const text = String(item.text);
      if (!canUseNativePassageTokens(name, text)) continue;
      nativeIndices.push(index);
      nativeInputs.push({ name, text, sections: normalizePassageSections(item.sections) });
    }
    if (nativeInputs.length > 0) {
      let nativeResults = null;
      try {
        const res = native.passageTokensBatch(nativeInputs);
        if (Array.isArray(res) && res.length === nativeInputs.length) {
          nativeResults = res.map(nativePassagesResult);
          if (nativeResults.some(result => !result)) nativeResults = null;
        }
      } catch {
        nativeResults = null;
      }
      if (nativeResults) {
        for (let i = 0; i < nativeIndices.length; i += 1) results[nativeIndices[i]] = nativeResults[i];
      } else {
        for (const index of nativeIndices) {
          const item = list[index] ?? {};
          results[index] = passageTokens(item.name, item.text, item.sections);
        }
      }
    }
  }
  for (let index = 0; index < list.length; index += 1) {
    if (results[index] !== undefined) continue;
    const item = list[index] ?? {};
    results[index] = passageTokens(item.name, item.text, item.sections);
  }
  return results;
}

export function encodeRelations(relations) {
  const strings = [];
  const indices = new Map();
  const intern = value => {
    let index = indices.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indices.set(value, index);
    }
    return index;
  };
  const tuples = [];
  for (const relation of Array.isArray(relations) ? relations : []) {
    if (!relation || typeof relation !== "object") continue;
    if (typeof relation.kind !== "string" || !relation.kind) continue;
    if (typeof relation.target !== "string" || !relation.target) continue;
    const line = Number(relation.line);
    if (!Number.isInteger(line) || line < 1) continue;
    let column = 0;
    if (relation.column !== undefined && relation.column !== null) {
      column = Number(relation.column);
      if (!Number.isInteger(column) || column < 1) continue;
    }
    let callerIndex = -1;
    if (relation.caller !== undefined && relation.caller !== null) {
      if (typeof relation.caller !== "string") continue;
      if (relation.caller) callerIndex = intern(relation.caller);
    }
    const viaIndex = typeof relation.via === "string" ? intern(relation.via) : -1;
    tuples.push(intern(relation.kind), intern(relation.target), callerIndex, line, column, viaIndex);
  }
  return { strings, tuples, width: 6 };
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
    const relations = typeof plan.relations === "string" ? plan.relations : JSON.stringify(encodeRelations(plan.relations));
    save.run(plan.relPath, JSON.stringify(plan.symbols), relations, Number(plan.parsed));
    for (const {startLine, endLine, words} of plan.passages ?? readStaged(plan.relPath)) {
      const {lastInsertRowid} = add.run(plan.relPath, startLine, endLine);
      index.run(lastInsertRowid, words);
    }
  }
}

export function lexicalMatches(db, query, allowed, limit = 100, { filtered = false, withStrength = true } = {}) {
  const text = queryTokens(query).join(" ");
  const words = [...new Set(hashes(text, 24))];
  if (!words.length) return [];
  const sql = `
    SELECT p.id, p.rel_path, p.first_line, p.last_line, bm25(terms) AS score
    FROM terms JOIN passages p ON p.id = terms.rowid
    WHERE terms MATCH ? ORDER BY score, p.id${filtered ? "" : " LIMIT 512"}
  `;
  const rows = filtered
    ? db.prepare(sql).iterate(words.join(" OR "))
    : db.prepare(sql).all(words.join(" OR "));
  const found = [];
  for (const row of rows) {
    if (!allowed(row.rel_path, row.first_line, row.last_line)) continue;
    found.push({ id: row.id, path: row.rel_path, startLine: row.first_line, endLine: row.last_line });
    if (found.length >= limit) break;
  }
  if (withStrength && found.length) {
    const ids = JSON.stringify(found.map(hit => hit.id));
    const counts = new Map();
    const marked = db.prepare(
      "SELECT rowid AS id FROM terms WHERE terms MATCH ? AND rowid IN (SELECT value FROM json_each(?))");
    for (const word of words) {
      for (const row of marked.all(word, ids)) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
    }
    for (const hit of found) hit.strength = (counts.get(hit.id) ?? 0) / words.length;
  }
  return found.map(({ id, ...hit }) => hit);
}

// isTestOrDoc imported from symbol-map.js

function queryMentionsTestOrDoc(query) {
  return /\b(tests?|testing|specs?|docs?|documentation|markdown|readme)\b/i.test(String(query ?? ""));
}

function normalizeRange(hit) {
  if (!Number.isInteger(hit.startLine) || hit.startLine < 1) return null;
  const endLine = Number.isInteger(hit.endLine) && hit.endLine >= hit.startLine ? hit.endLine : hit.startLine;
  return {startLine: hit.startLine, endLine};
}

function rangesOverlap(a, b) {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

function chooseRange(ranges) {
  const eligible = ranges.filter(range => range.endLine - range.startLine + 1 >= 3);
  const pool = eligible.length ? eligible : ranges;
  let best = null;
  let bestCost = Infinity;
  let bestSpan = Infinity;
  for (const range of pool) {
    const span = range.endLine - range.startLine + 1;
    const cost = range.rank * span;
    if (!best || cost < bestCost || (cost === bestCost && (range.rank < best.rank ||
      (range.rank === best.rank && (span < bestSpan || (span === bestSpan &&
        (range.startLine < best.startLine || (range.startLine === best.startLine && range.endLine < best.endLine)))))))) {
      best = range;
      bestCost = cost;
      bestSpan = span;
    }
  }
  return best;
}

// Every list scales its contribution by strength, not just rank: keyword by the share of query
// words in the passage, symbol by the share of query terms the name covers, and meaning by its
// score against the best score. Ranks alone let three middling matches beat two very good ones.
function rankScore(entry) {
  return entry.strength / (60 + entry.rank);
}

function addRank(cluster, source, rank, strength = 1) {
  const current = cluster.ranks.get(source);
  const next = { rank, strength };
  if (!current || rankScore(next) > rankScore(current) ||
    (rankScore(next) === rankScore(current) && rank < current.rank)) {
    cluster.ranks.set(source, next);
  }
}

function clusterScore(cluster) {
  let score = 0;
  for (const entry of cluster.ranks.values()) score += rankScore(entry);
  return score;
}

function betterCluster(a, b) {
  const scoreDiff = clusterScore(a) - clusterScore(b);
  if (scoreDiff !== 0) return scoreDiff > 0 ? a : b;
  const aRank = Math.min(...[...a.ranks.values()].map(entry => entry.rank));
  const bRank = Math.min(...[...b.ranks.values()].map(entry => entry.rank));
  if (aRank !== bRank) return aRank < bRank ? a : b;
  return a;
}

export function fuse(lists, { query = "" } = {}) {
  const demote = !queryMentionsTestOrDoc(query);
  const sourceOrder = new Map(Object.keys(lists).map((source, index) => [source, index]));
  const byPath = new Map();
  for (const [source, matches] of Object.entries(lists)) {
    for (let index = 0; index < matches.length; index++) {
      const hit = matches[index];
      if (!hit || typeof hit.path !== "string") continue;
      const rank = index + 1;
      const strength = hit.strength ?? 1;
      const range = normalizeRange(hit);
      let entry = byPath.get(hit.path);
      if (!entry) byPath.set(hit.path, entry = {ranged: [], plain: []});
      if (range) entry.ranged.push({path: hit.path, startLine: range.startLine, endLine: range.endLine, source, rank, strength});
      else entry.plain.push({path: hit.path, source, rank, strength});
    }
  }
  for (const entry of byPath.values()) {
    entry.ranged.sort((a, b) =>
      (a.endLine - a.startLine) - (b.endLine - b.startLine) || a.rank - b.rank ||
      a.startLine - b.startLine || a.endLine - b.endLine);
    const clusters = [];
    for (const hit of entry.ranged) {
      const overlapping = clusters.filter(item => rangesOverlap(item.ranges[0], hit));
      let cluster;
      if (!overlapping.length) {
        cluster = {path: hit.path, ranges: [], ranks: new Map()};
        clusters.push(cluster);
      } else {
        cluster = overlapping.reduce(betterCluster);
      }
      cluster.ranges.push(hit);
      addRank(cluster, hit.source, hit.rank, hit.strength);
    }
    if (entry.plain.length) {
      let cluster = clusters.length
        ? clusters.reduce(betterCluster)
        : null;
      if (!cluster) {
        cluster = {path: entry.plain[0].path, ranges: [], ranks: new Map()};
        clusters.push(cluster);
      }
      for (const hit of entry.plain) addRank(cluster, hit.source, hit.rank, hit.strength);
    }
    entry.clusters = clusters;
  }
  const results = [];
  for (const [path, entry] of byPath) {
    for (const cluster of entry.clusters) {
      const range = chooseRange(cluster.ranges);
      let score = clusterScore(cluster);
      if (demote && isTestOrDoc(path)) score *= 0.6;
      results.push({
        path,
        ...(range ? {startLine: range.startLine, endLine: range.endLine} : {}),
        score,
        sources: [...cluster.ranks.keys()].sort((a, b) => sourceOrder.get(a) - sourceOrder.get(b)),
      });
    }
  }
  results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) ||
    (a.startLine ?? 0) - (b.startLine ?? 0) || (a.endLine ?? 0) - (b.endLine ?? 0));
  const perFile = new Map();
  return results.filter(result => {
    const count = perFile.get(result.path) ?? 0;
    if (count >= 2) return false;
    perFile.set(result.path, count + 1);
    return true;
  });
}
