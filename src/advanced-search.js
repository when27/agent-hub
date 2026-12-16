import { fuse, lexicalMatches, projectFeatures } from "./search-store.js";

function locations(hits, limit) {
  return hits.slice(0, limit).map(hit =>
    hit.path + ":" + hit.startLine + (hit.endLine > hit.startLine ? "-" + hit.endLine : "") +
    (hit.sources ? "  [" + hit.sources.join(", ") + "]" : "")
  ).join("\n") || "No indexed matches.";
}

function exactName(symbol, query) {
  return symbol.name === query || (symbol.container && symbol.container + "." + symbol.name === query);
}

async function source(files, args, read, session) {
  const targetPath = args.path ? args.path.replaceAll("\\", "/").replace(/^\.\//, "") : null;
  const choices = files.filter(f => (!targetPath || f.path === targetPath) &&
    f.symbols.some(symbol => exactName(symbol, args.symbol)));
  if (!choices.length) throw new Error("Symbol not found in current indexed files.");
  if (choices.length > 1) return "Specify path to disambiguate:\n" + choices.slice(0, 20).map(f => f.path).join("\n");
  const file = choices[0];
  const text = read(file.path);
  if (!session.ast) {
    const { AstIndex } = await import("./ast-index.js");
    session.ast = new AstIndex({ maxChunksPerFile: 256, maxRelationsPerFile: 8000 });
  }
  // Never use a range supplied by the caller or untrusted database to read source.
  const fresh = await session.ast.analyze(file.path, text);
  const symbols = fresh?.symbols.filter(s => exactName(s, args.symbol)) ?? [];
  if (symbols.length !== 1) throw new Error("Need a unique AST declaration. Try Class.method and path.");
  const symbol = symbols[0];
  const first = symbol.startLine ?? symbol.line;
  const last = symbol.endLine ?? symbol.line;
  const lines = text.split(/\r?\n/).slice(first - 1, Math.min(last, first + 199));
  const body = lines.join("\n");
  return file.path + ":" + first + "-" + last + "\n" + body.slice(0, 12000) +
    (last - first >= 200 || body.length > 12000 ? "\n[truncated]" : "");
}

export async function runSearch({ db, meta, session, allowed, read, semantic }, tool, args) {
  const features = projectFeatures(meta);
  const limit = args.limit ?? 20;
  if (tool === "keyword_search") {
    if (!features.fts) throw new Error("Enable features.fts on project_index refresh.");
    return locations(lexicalMatches(db, args.query, allowed), limit);
  }
  if (tool === "hybrid_search") {
    const cleanQuery = args.query.trim().toLowerCase();
    const terms = cleanQuery.split(/[^\p{L}\p{N}_$]+/u).filter(Boolean).slice(0, 20);
    const rows = db.prepare("SELECT rel_path, name, line, container FROM symbols").iterate();
    const symbolHits = [];
    const compare = (a, b) => b.weight - a.weight || a.path.localeCompare(b.path) || a.startLine - b.startLine;
    for (const row of rows) {
      const name = row.name.toLowerCase();
      const qualified = row.container ? (row.container + "." + row.name).toLowerCase() : name;
      let weight = (cleanQuery === qualified || cleanQuery === name) ? 12 : 0;
      weight += terms.reduce((n, term) => n + (term === name ? 8 : qualified.includes(term) ? 1 : 0), 0);
      if (!weight || !allowed(row.rel_path)) continue;
      symbolHits.push({ path: row.rel_path, startLine: row.line, weight });
      // Keep the best candidates across the whole index with bounded working memory.
      if (symbolHits.length === 1024) symbolHits.sort(compare).length = 512;
    }
    symbolHits.sort(compare).splice(512);
    const lists = {
      bm25: features.fts ? lexicalMatches(db, args.query, allowed) : [],
      symbol: symbolHits,
    };
    let note = "";
    if (meta.get("embedding_model")) {
      try {
        const result = await semantic({ query: args.query, limit: 50 });
        if (result?.matches) lists.semantic = result.matches;
        else note = "\n[Semantic ranking unavailable]";
      } catch {
        note = "\n[Semantic ranking unavailable]";
      }
    }
    return locations(fuse(lists), limit) + note;
  }
  if (tool === "lsp_lookup") {
    if (!features.lsp) throw new Error("Enable features.lsp on project_index refresh.");
    const docs = new Map();
    let bytes = 0;
    const paths = db.prepare("SELECT rel_path FROM files ORDER BY rel_path = ? DESC, rel_path").iterate(args.path);
    for (const {rel_path: file} of paths) {
      if (!/\.[cm]?[jt]sx?$/i.test(file) || !allowed(file)) continue;
      let text;
      if (file === args.path) {
        text = read(file);
      } else {
        try { text = read(file); } catch { continue; }
      }
      bytes += Buffer.byteLength(text);
      if (docs.size >= 512 || bytes > 12 * 1024 * 1024) throw new Error("LSP workspace too large. Activate a smaller project.");
      docs.set(file, text);
    }
    if (!session.lsp) {
      const { LocalLsp } = await import("./local-lsp.js");
      session.lsp = await LocalLsp.open();
    }
    return (await session.lsp.query(docs, args)).join("\n") || "No local JS/TS locations.";
  }
  if (!features.ast || (tool !== "get_symbol_source" && !features.graph)) {
    throw new Error("Enable AST and graph indexing for this project.");
  }
  const files = [];
  let bytes = 0;
  for (const row of db.prepare("SELECT * FROM analysis ORDER BY rel_path").iterate()) {
    if (!allowed(row.rel_path)) continue;
    bytes += row.symbols.length + row.relations.length;
    if (bytes > 64 * 1024 * 1024) throw new Error("Graph metadata exceeds 64 MiB. Activate a smaller project.");
    files.push({ path: row.rel_path, symbols: JSON.parse(row.symbols), relations: JSON.parse(row.relations) });
  }
  if (tool === "get_symbol_source") return source(files, args, read, session);
  const { queryGraph } = await import("./code-graph.js");
  return queryGraph(files, tool, args);
}
