# Project search for Agent Hub

## First use

Use Node 24, run `npm ci` in Agent Hub, then run `npm run setup:embeddings` if you want vector search. The package lock pins the Tree-sitter parser, WASM grammars, TypeScript and JSON-RPC runtime. The [model setup guide](../examples/local-embeddings.md) covers offline installs. Restart existing MCP processes after upgrading the server. Feature changes after that take effect on the current connection.

Here is a session for a hub started in the directory containing the Agent Hub repository. Use `.` for a server started in the repository itself. Each line gives an MCP tool name and its JSON arguments.

```text
project_index {"action":"list"}
project_index {"action":"activate","path":"agent-hub","embeddings":true,"features":{"ast":true,"graph":true,"fts":true,"hnsw":"auto","lsp":true}}
project_index {"action":"status"}
keyword_search {"query":"WorkerPool","limit":5}
hybrid_search {"query":"reuse an idle worker process","limit":5}
find_symbol {"name":"WorkerPool.run"}
get_symbol_source {"symbol":"WorkerPool.run","path":"src/workers.js"}
find_callers {"symbol":"createHubServer"}
find_references {"symbol":"createHubServer"}
find_dependencies {"path":"src/hub-server.js"}
impact_analysis {"path":"src/workers.js","depth":2}
project_index {"action":"refresh"}
project_index {"action":"deactivate"}
```

An index that already exists for the server's startup folder opens by itself on the first indexed search, `semantic_search` or `refresh`, with its saved settings. The hub never creates an index this way, and it stops opening one for the connection once you call `activate` (even if that fails) or `deactivate`. To reopen a subfolder's index, use `project_index {"action":"activate","path":"agent-hub"}`. An active folder is local to the MCP connection. The stored project configuration and index can be reused by another connection. Activating another folder closes the previous database. Deactivation keeps the files on disk. It does not stop other connections. It also leaves baseline `find_files` and `find_symbol` available at the startup root.

## Project settings

Pass a partial `features` object on `activate` or `refresh`. Use the separate top-level `embeddings` switch for local inference. The settings are saved in SQLite. A fresh project's defaults are below.

| Option | Default | Effect |
| --- | --- | --- |
| `ast` | true | Use Tree-sitter for supported languages. Otherwise use the original pattern extractors. |
| `graph` | true | Store import, call and reference relationships from the AST. Requires AST for graph queries. |
| `fts` | true | Build a contentless SQLite FTS5 index for BM25 ranking. |
| `lsp` | false | Enable local JS and TS language requests. Starts on first use. |
| `hnsw` | `"auto"` | Use approximate vector search at 512 vectors and above. `"on"` forces it, `"off"` uses exact cosine scoring. |
| `embeddings` | false unless the environment opts in | Generate vectors for changed files and code ranges with local MiniLM. Disabling generation leaves reusable unchanged vectors on disk. |

For path, symbol and keyword lookup without local model inference on a new project, omit `embeddings`. For deterministic comparisons use `{"action":"refresh","features":{"hnsw":"off"}}`. Feature switches do not download code, models or grammars.

## Choosing a tool

| Tool | Arguments | Output and scope |
| --- | --- | --- |
| `find_files` | `query`, optional `limit`, `refresh` | Ranked partial or fuzzy relative paths. |
| `find_symbol` | `name`, optional `kind`, `limit`, `refresh` | Declaration locations with 1-based identifiers. Try `Class.method`. |
| `get_symbol_source` | `symbol`, optional `path` | Live declaration lines, capped at 200 lines or 12,000 characters. Normalizes `./` and `\` in `path`. Ambiguous declarations require a path or qualified name. |
| `keyword_search` | `query`, optional `limit` | BM25-ranked paths and ranges. Terms are combined with OR. |
| `semantic_search` | `query`, optional `limit`, `refresh` | Best matching file or chunk per path by cosine similarity. Requires stored vectors. |
| `hybrid_search` | `query`, optional `limit` | Fused paths with contributing ranking methods. Works without embeddings. |
| `find_references` | `symbol`, optional `path`, `limit` | Syntactic uses of an identifier. |
| `find_callers` | `symbol`, optional `path`, `limit` | Likely call sites and their callers. |
| `find_dependencies` | `path`, optional `depth` (1–8, default 1), `limit` | Imports from one indexed file. |
| `impact_analysis` | `path` or `symbol`, optional `depth` (1–8), `limit` | Bounded reverse traversal of related code. Default depth 3. |
| `lsp_lookup` | `path`, `line`, `column`, `kind` (`definition` or `references`), optional `limit` | Locations resolved by the TypeScript language service. |

The eight advanced tools require a persisted index, which a full connection opens or activates. A hub worker can query a database for its exact assigned root without opening a management connection. Only full clients can change project settings. Explicit standalone skills-only registrations and the Gemini API reader keep their existing tools. Paths are relative to the active project. Tools with limits accept 1–50. New tool responses are capped at 16,384 characters. [AST and graph details](ast-graph.md) describe language support, edge resolution and known ambiguity.

### Why use these tools

* **Smaller context:** Prefer `find_files`, `find_symbol`, `hybrid_search` and `get_symbol_source` over full-file reads or broad greps. They return compact locations or only the target declaration body.
* **Freshness:** A full connection refreshes a stale index (2 seconds) before it answers. Helpers are read-only and never refresh. When files differ from the index, indexed results and errors end with a note such as `[agent-hub: files differ from the index (2 changed, 1 new), so results may be incomplete; check directly: src/a.js, src/b.js, src/c.js]`. It names up to five changed or new files and only counts deleted ones. `find_files` and `find_symbol` carry no note. If a parent folder's `.gitignore` applies to the project, a helper cannot tell new files from ignored ones, so its note leaves new files out. The check walks the project on each helper query: about 20 ms for 90 files and 130 ms for 4,000 on the development machine.
* **Baseline vs. indexed:** `find_files` and `find_symbol` work immediately at the startup root without activating a project. Once a project is indexed (at the startup folder, an activated subfolder, or a helper's exact assigned folder), use `hybrid_search`, `keyword_search`, `semantic_search`, `get_symbol_source`, `find_references`, `find_callers`, `find_dependencies`, `impact_analysis` and `lsp_lookup`.
* **Read-only and worker safe:** All 11 lookup tools are read-only and work in read-only mode and for delegated CLI workers. Only `project_index` is restricted to full connections.

## Context injection

Agent Hub injects one full `[agent-hub workspace tools]` guide (listing all tools, arguments, benefits, and when/how to use them) alongside the shared skills index, and a short pointer elsewhere:

* **Lifecycle hooks and runtime:** Injected on startup, resume and compaction for Codex (`SessionStart`), Claude Code (`SessionStart`), Antigravity (`SessionStart` and `PreInvocation` checkpoint detection), and on every request for DeepSeek Desktop (`dsh/skills.js`).
* **Indexing question:** At startup (Codex, Claude Code, Antigravity) and in DeepSeek Desktop's context, the agent is told to run `project_index {"action":"list"}` before the first request about a project and, if that project is not indexed, to ask whether to index it with meaning search, without it, or not at all. The hook leaves this out when the folder it runs in already has an index. Antigravity and DeepSeek run it in their own folder, so there the agent's check decides. It is never sent on resume or compaction, or to helpers and skills-only connections. The wording is `indexQuestionGuide` in `src/skill-context.js`.
* **Helper prompts:** The full guide is prepended to delegated helper prompts (both edit and read-only modes).
* **MCP instructions:** A short pointer names the tools, so a session with hooks does not get the full guide twice. A client without trusted hooks relies on this pointer and each tool's own description.
* **Independent of shared skills:** Delegated helpers and compaction hooks still receive the workspace tools guide scoped to their assigned workspace even when `includeSharedSkills` is disabled (`AGENT_HUB_SHARED_SKILLS=0`).
* **Fallback instructions:** `npm run setup:skills` writes a one-line `### Workspace search tools` reminder into the managed `<!-- agent-hub:skills -->` block of `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md` and `~/.dsh/AGENTS.md`.
* **Excluded scopes:** On MCP `instructions` and tool registration, standalone `AGENT_HUB_MODE=skills-only` connections (depth 0) and the paid `ask_gemini` API reader expose no workspace tools or hints. (Note: client-side lifecycle hooks and global instruction files run in the client's environment, so they tell the agent to use only the workspace tools its connection actually lists.)

## Search and ranking

* **Keyword search** splits identifiers such as `refreshWorkerPool` into words and retains the whole identifier. Up to 24 query tokens enter the FTS expression as hex digests. Punctuation cannot inject FTS operators. No quoted phrase, regex or prefix syntax is supported. BM25 considers the best 512 passages and keeps the best location per file. AST passages are preferred. Other files use 48-line windows. Each file contributes at most 256 passages and 32,768 tokens.
* **Hybrid search** combines keyword, symbol and available semantic results. Each path contributes once per method. A path at rank r adds 1/(60+r) to its fused score. The displayed range comes from the first contributing method in keyword, symbol, semantic order. Symbol candidates are bounded to 50,000 rows, score qualified `Class.method` names deterministically, and filter allowed paths before taking the top 512 hits. A failed model leaves lexical and symbol results available.
* **HNSW** builds a hierarchical small-world graph over normalized vectors. The upper layers use greedy descent. The base layer uses a beam of at least 112 candidates or eight times the requested result count. The highest-scoring candidate for each path wins. Approximation can miss a neighbor. Use exact mode for completeness or tiny projects. The graph is built on first semantic use. A full client can save the topology in SQLite. Workers may build in memory but never write it. A fingerprint of ordered vectors protects against stale topology. Changed vectors cause a rebuild on demand. This implementation still loads the bounded vectors into memory.
* **Vector budgets** default to 6,000 vectors per project and up to 160 code chunks per file plus a file-level vector. Very large files and projects may have partial coverage. Files are embedded in path order, so those past the budget have no vectors: `status`, `semantic_search` and `hybrid_search` report how many, and file, symbol, keyword and graph search still cover them. The MiniLM input window is 256 tokens. A range describes the source unit, even when only part of its text was encoded. Activate a smaller subfolder for better coverage.
* **"Truncated" in `status`** names what is missing: files the scan never reached, files over a per-file limit (only partly indexed), or files without vectors. Search results carry the same notes. Any per-file limit sets the second one, so keyword or symbol search can show it when only vectors were cut short.
* **File names** that suggest credentials are left out of every search, so no result is not proof that a file does not exist. Code files whose names contain `password`, such as `PasswordInput.tsx`, are the exception: local search includes them, while the paid Gemini reader still skips them.

## Language service

Call `find_symbol` first to get a position, then use `lsp_lookup` with a 1-based line and UTF-16 column. For a fixture containing `export const x = 3;` in `lib.ts` and `import {x} from './lib'; x;` in `main.ts`, these requests navigate the use of x.

```text
lsp_lookup {"path":"main.ts","line":1,"column":26,"kind":"definition"}
lsp_lookup {"path":"main.ts","line":1,"column":26,"kind":"references"}
```

The hub runs an in-process JSON-RPC client and a small LSP server backed by TypeScript. They exchange initialize, document open/change/close, definition, references and shutdown messages. Only checked project documents enter the virtual filesystem (unrelated oversized or unreadable JS/TS files are skipped, while the target file still fails closed). No external command runs. No editor buffers, package plugins, project tsconfig, standard library, node_modules or external dependencies are loaded. Local relative imports and in-project types work best. The service has a 512-document and 12 MiB workspace budget. Activate a smaller project if the limit is reached. Use the syntax graph for other languages. Dynamic dispatch and runtime-generated imports can escape static analysis.

## Storage, privacy and recovery

The hub stores databases at `<state>/local/indexes/<canonical-root-hash>/index.sqlite`. State defaults to Agent Hub and can be overridden by `AGENT_HUB_STATE_DIR`. The full index allows up to 8,000 syntax relationships per file and 128 MiB of staged FTS postings per refresh. For larger workloads, activate a smaller subproject. The first full activation after upgrade adds tables and rebuilds affected metadata. Existing SQLite files are reused. Changes commit in the same transaction as file metadata.

| Table | Contents |
| --- | --- |
| `meta`, `files`, `symbols` | Root identity, settings, version information, file stamps and declaration metadata. |
| `analysis` | Per-file symbol ranges and relationships. |
| `passages`, `terms` | File/line mappings and contentless FTS5 postings over truncated SHA-256 token digests. |
| `vectors`, `vector_graph` | Local normalized vectors and optional HNSW topology. |

Treat this directory as private. Token hashes can be guessed, names reveal structure and vectors encode information. Raw source is not stored in the index. AST trees, live language documents and inference inputs may hold code in memory. `get_symbol_source` explicitly returns live code to the caller. As with any file-reading tool, restrict the workspace and ignore files that should not enter agent context.

If results look stale, run a full `project_index` refresh and check `status` for truncation and embedding errors. Workers cannot update SQLite. If a project moves, activate the new path to build its own database. After replacing a workspace directory, deactivate before reopening. For model errors, run `npm run setup:embeddings`. If an existing index does not open, the error gives the reason. For missing tools, restart the MCP process and confirm the registration is full or has an assigned workspace. Test with `npm test` on Node 24. The focused search tests are `node --test src/advanced-search.test.js src/search-store.test.js src/local-lsp.test.js`.

## Measuring vector retrieval

After indexing Agent Hub with local embeddings, run `node bin/benchmark-search.js .` from that repository.
Pass another indexed project directory as the argument to test its saved vectors. The script opens the
database read-only, builds a temporary graph in memory and compares its top five vectors to exact
cosine search for 20 fixed Agent Hub queries. It reports recall, build time and median retrieval times
after a warm-up. This measures retrieval of individual vectors, before file deduplication. It does not measure answer quality, model reasoning or complete MCP latency. Different projects may benefit from a different search mode.

On the Agent Hub repository itself (`1,120` MiniLM vectors across `89` files), `node bin/benchmark-search.js .` measured `0.99` top-5 recall against exact cosine search (`286.19 ms` HNSW build, `0.46 ms` HNSW median vs `0.65 ms` exact median).
