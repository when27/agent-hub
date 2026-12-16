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

## Large projects

The first 10,000 eligible files need no extra approval. At file 10,001, a scan pauses before creating or changing the saved index. Ignore rules and private-file exclusions still apply. Ask the user whether to proceed and wait for an explicit yes. A no leaves the saved index unchanged.

For a new project, a yes to the initial indexing question only authorizes the first scan. The size warning requires a separate answer. If nobody can answer, stop the scan.

After approval, repeat the original `project_index` action with `"allow_large":true`, keeping the same project, features and embedding choice. If an automatic refresh triggered the warning, run the refresh below.

```text
project_index {"action":"refresh","allow_large":true}
```

If a search raised the warning, retry the search after the refresh succeeds. Lookup tools do not accept `allow_large`. Only a full connection can grant approval. The hub saves it in the project's SQLite metadata and displays it in `status`. Future refreshes of the same project reuse it. The tradeoff is higher memory, disk and processing costs, particularly with embeddings enabled. Per-file limits, depth checks, and query response limits still apply.

## Project settings

Pass a partial `features` object on `activate` or `refresh`. Both `embeddings` and `allow_large` are top-level arguments outside `features`. The settings are saved in SQLite. A fresh project's defaults are below.

| Option | Default | Effect |
| --- | --- | --- |
| `ast` | true | Use Tree-sitter for supported languages. Otherwise use the original pattern extractors. |
| `graph` | true | Store import, call and reference relationships from the AST. Requires AST for graph queries. |
| `fts` | true | Build a contentless SQLite FTS5 index for BM25 ranking. |
| `lsp` | false | Enable local JS and TS language requests. Starts on first use. |
| `hnsw` | `"auto"` | Use approximate vector search at 512 vectors and above. `"on"` forces it, `"off"` uses exact cosine scoring. |
| `embeddings` | false unless the environment opts in | Generate vectors for changed files and code ranges with local MiniLM. Disabling generation leaves reusable unchanged vectors on disk. |
| `allow_large` | false | After the user approves, set to true on `activate` or `refresh`. Omit it on later calls to reuse saved approval. |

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

* **Codex and Claude Code** receive the guide through `SessionStart` at startup, resume and compaction.
* **Antigravity** receives the guide through `SessionStart` and once per completed checkpoint detected by `PreInvocation`.
* **DeepSeek Desktop** refreshes the guide on each request through `dsh/skills.js`. Headless and ACP use [a separate helper provider](../examples/deepseek-harness.md#verify-context-injection) during delegated calls.
* **First use** on a full connection prompts the agent to check `project_index {"action":"list"}` and ask whether to index an unindexed project with embeddings, without embeddings, or skip it. The startup hook omits this question when its folder already has an index. Resume and compaction events omit it too. DeepSeek Desktop repeats the instruction on each request, with a reminder to ask only once per project per conversation.
* **Large-project approval** stays in the full guide on startup, resume and compaction, including for existing indexes that grow beyond 10,000 eligible files. The hub pauses the scan and the agent asks the user [whether to proceed](#large-projects).
* **Helpers** get the lookup guide for their assigned folder in both edit and read-only prompts. With shared skills disabled, the workspace guidance still applies. Helpers have no index management tools.
* **Fallbacks** include a short MCP pointer and the managed `<!-- agent-hub:skills -->` block written by `npm run setup:skills` in `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md` and `~/.dsh/AGENTS.md`. The block includes the approval rule for full connections.
* **Excluded scopes:** On MCP `instructions` and tool registration, standalone `AGENT_HUB_MODE=skills-only` connections (depth 0) and the paid `ask_gemini` API reader expose no workspace tools or hints. (Note: client-side lifecycle hooks and global instruction files run in the client's environment, so they tell the agent to use only the workspace tools its connection actually lists.)

## Search and ranking

* **Keyword search** splits identifiers such as `refreshWorkerPool` into words and retains the whole identifier. Up to 24 query tokens enter the FTS expression as hex digests. Punctuation cannot inject FTS operators. No quoted phrase, regex or prefix syntax is supported. BM25 considers the best 512 passages and keeps the best location per file. AST passages are preferred. Other files use 48-line windows. Each file contributes at most 256 passages and 32,768 tokens.
* **Hybrid search** combines keyword, symbol and available semantic results. Each path contributes once per method. A path at rank r adds 1/(60+r) to its fused score. The displayed range comes from the first contributing method in keyword, symbol, semantic order. Symbol candidates span the entire index, score qualified `Class.method` names deterministically, and filter allowed paths before taking the top 512 hits. A failed model leaves lexical and symbol results available.
* **HNSW** builds a hierarchical small-world graph over normalized vectors. The upper layers use greedy descent. The base layer uses a beam of at least 112 candidates or eight times the requested result count. The highest-scoring candidate for each path wins. Approximation can miss a neighbor. Use exact mode for completeness or tiny projects. The graph is built on first semantic use. A full client can save the topology in SQLite. Workers may build in memory but never write it. A fingerprint of ordered vectors protects against stale topology. Changed vectors cause a rebuild on demand. This implementation still loads the stored vectors into memory.
* **Vector coverage** has no default project-wide cap. The hub embeds up to 256 chunks per file plus a file-level vector. The MiniLM input window is 256 tokens. A range describes the source unit, even when only part of its text was encoded.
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

The hub stores databases at `<state>/local/indexes/<canonical-root-hash>/index.sqlite`. State defaults to Agent Hub and can be overridden by `AGENT_HUB_STATE_DIR`. The full index allows up to 8,000 syntax relationships per file and stages up to 128 MiB of FTS postings in memory. Additional token digests spill to a temporary SQLite table during the refresh. The first full activation after upgrade adds tables and rebuilds affected metadata. Existing SQLite files are reused. Changes commit in the same transaction as file metadata.

| Table | Contents |
| --- | --- |
| `meta`, `files`, `symbols` | Root identity, settings, version information, file stamps and declaration metadata. |
| `analysis` | Per-file symbol ranges and relationships. |
| `passages`, `terms` | File/line mappings and contentless FTS5 postings over truncated SHA-256 token digests. |
| `vectors`, `vector_graph` | Local normalized vectors and optional HNSW topology. |

Treat this directory as private. Token hashes can be guessed, names reveal structure and vectors encode information. Raw source is not stored in the index. AST trees, live language documents and inference inputs may hold code in memory. `get_symbol_source` explicitly returns live code to the caller. As with any file-reading tool, restrict the workspace and ignore files that should not enter agent context.

If results look stale, run a full `project_index` refresh and check `status` for truncation and embedding errors. Workers cannot update SQLite. If a project moves, activate the new path to build its own database. After replacing a workspace directory, deactivate before reopening. For model errors, run `npm run setup:embeddings`. If an existing index does not open, the error gives the reason. For missing tools, restart the MCP process and confirm the registration is full or has an assigned workspace. Test with `npm test` on Node 24. The focused search tests are `node --test src/advanced-search.test.js src/search-store.test.js src/local-lsp.test.js`.

## Path lookup and refreshes

Activation is per connection. An index that already exists for the startup folder opens by itself on the
first indexed search, unless you have already called `activate` or `deactivate` on that connection. Activate a
different project to switch, or a subfolder's index after a restart. Other connections retain their own
selections. A read-only worker can query existing vectors for its assigned project. Changed files need a writer refresh
before new semantic matches appear; until then, a worker's indexed results end with a note naming them.
Where a parent folder supplies ignore rules, workers only see paths admitted by the last full refresh. Run `project_index` with `{"action":"refresh"}` after
changing those rules or adding files there.

`find_files` searches an in-memory index of safe **relative source file paths**. `find_symbol`
extracts bounded symbol metadata with 1-based `line:column` locations for JS/TS, Python, Go, Rust,
Java/Kotlin/Scala, C#, C/C++, Ruby, PHP, Swift, Dart and other common languages. Both return compact
text and never source contents. Baseline searches run without creating a persistent index.
Output, directory depth and per-file analysis remain bounded.

On a full MCP connection, `project_index` manages a central persisted SQLite cache per canonical
project root under `local/indexes/<hash>/index.sqlite` (or under `AGENT_HUB_STATE_DIR` when set). Only
file metadata, symbols, AST relationships (`analysis`), contentless FTS5 token digests (`passages`/`terms`),
chunk line ranges, embedding vectors and optional HNSW topology (`vector_graph`) are stored; raw source text is never
persisted. `activate` selects a relative subfolder inside the trusted startup folder (for example
`{"action":"activate","path":"agent-hub"}`) and switches `find_files`, `find_symbol` and
`semantic_search` for this connection to that project. Paths outside the startup folder, traversal
segments, links/junctions and blocked private/cache folders are refused. `deactivate` closes the
database, releases cached vectors and the embedding model, and keeps the disk cache; switching between
projects uses the same lifecycle. Inactive `find_files` keeps its original startup-folder behavior.

Refreshes are incremental across restarts: validated safe files whose size and timestamps did not
change reuse their persisted symbols and vectors, while changed, removed and newly ignored paths are
detected and updated in one atomic transaction. Queries revalidate paths and scope even against a
stale or tampered database, and a mismatched root identity fails closed until refreshed.

Local neural embeddings are **opt-in** via `project_index` `activate` or `refresh` with `"embeddings": true` (or
`AGENT_HUB_LOCAL_EMBEDDINGS=1`). The supplied local module returns normalized vectors with no external
API; file-level and line-range chunk vectors are normalized again, stored in SQLite and ranked by
cosine similarity. Helpers can query an already built index for their exact assigned root but cannot
activate, refresh or manage projects. The `node:sqlite` module is loaded lazily only when a persisted
project index is used, so baseline lookup tools still work on Node 20. The index has no default
project-wide vector cap. Semantic search compares the query against stored vectors in memory. It is best
suited to focused projects. Activated projects use Tree-sitter for supported languages. Baseline and unsupported languages use pattern-based extraction and may miss complex declarations.

The following parameters apply to `find_files`.

| Argument | Meaning |
| --- | --- |
| `query` | Required partial or fuzzy relative path, up to 200 characters. Use spaces for multiple terms, e.g. `src runner`. |
| `limit` | Optional result cap, 1 to 50 (default 20). |
| `refresh` | Optional boolean. `true` forces a full rescan now. |

Results are compact text: ranked relative paths, one per line (narrower matches, basename/segment
prefixes and contiguous partials rank above fuzzy subsequences). A short footer appears only when
results or the index were bounded; no-match text repeats the query. Matching is read-only and
accepts no `cwd`, root or path argument: primary full-mode servers index their process working
folder; hub helpers index only the canonical folder the hub assigned to that call via
`AGENT_HUB_WORKSPACE_ROOT`. Explicit skills-only connections keep only `get_skills`, and the
Gemini API reader keeps its own tools and permissions unchanged.

The index reuses the Gemini reader's safe source-path filters, except that it also includes code files whose names
contain `password` (such as `PasswordInput.tsx`), and additionally respects
`.gitignore` files (including nested files, `**`, directory patterns and `!` negation). It skips
links/junctions, hidden entries, sensitive/credential names, blocked private/generated/vendor
directories and non-source extensions. Safe source paths are rechecked so links and aliases never
escape the trusted root.

Invalidation is automatic: each call checks the root folder's identity and metadata (refreshing
immediately if the root folder changed), and after the short freshness window validates cached
folders and `.gitignore` files, reusing unchanged folders and rescanning changed ones (incremental
refresh). `refresh: true` clears that cache and rescans from scratch. If the root disappears,
changes identity, or becomes unreadable, `find_files` fails closed with an error instead of
returning stale paths.

## Measuring vector retrieval

After indexing Agent Hub with local embeddings, run `node bin/benchmark-search.js .` from that repository.
Pass another indexed project directory as the argument to test its saved vectors. The script opens the
database read-only, builds a temporary graph in memory and compares its top five vectors to exact
cosine search for 20 fixed Agent Hub queries. It reports recall, build time and median retrieval times
after a warm-up. This measures retrieval of individual vectors, before file deduplication. It does not measure answer quality, model reasoning or complete MCP latency. Different projects may benefit from a different search mode.

On the Agent Hub repository itself (`1,120` MiniLM vectors across `89` files), `node bin/benchmark-search.js .` measured `0.99` top-5 recall against exact cosine search (`286.19 ms` HNSW build, `0.46 ms` HNSW median vs `0.65 ms` exact median).
