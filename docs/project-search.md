# Project search for Agent Hub

Your agents can search a project by file name, symbol, text, callers or meaning, using an index that stays on your
computer. That way they find the right few lines instead of reading whole files. This page covers setting it up, every
search tool, and how the index works inside.

## First use

Start with Node 24. Run `npm ci` in Agent Hub, then run `npm run setup:embeddings` if you want vector search. The
package lock pins the Tree-sitter parser, WASM grammars, TypeScript and JSON-RPC runtime. If you need an offline
install, see the [model setup guide](../examples/local-embeddings.md). After you upgrade the server, restart your
existing MCP processes. Feature changes after that take effect on the current connection.

The session below assumes a hub started in the directory that contains the Agent Hub repository. Use `.` when the
server starts in the repository itself. Each line gives an MCP tool name and its JSON arguments.

```text
project_index {"action":"list"}
project_index {"action":"activate","path":"agent-hub","embeddings":true,"features":{"ast":true,"graph":true,"fts":true,"hnsw":"auto","lsp":true}}
project_index {"action":"status"}
keyword_search {"query":"WorkerPool","limit":5}
hybrid_search {"query":"reuse an idle worker process","limit":5}
text_search {"pattern":"taskkill","path":"src"}
file_outline {"path":"src/workers.js"}
find_symbol {"name":"WorkerPool.run"}
symbol_context {"symbol":"WorkerPool.run"}
get_symbol_source {"symbol":"WorkerPool.run","path":"src/workers.js"}
find_callers {"symbol":"createHubServer"}
find_references {"symbol":"createHubServer"}
find_dependencies {"path":"src/hub-server.js"}
impact_analysis {"path":"src/workers.js","depth":2}
changed_symbols {}
project_index {"action":"refresh"}
project_index {"action":"deactivate"}
```

If an index already exists for the server's startup folder, it opens by itself on the first indexed search,
`semantic_search` or `refresh`, with its saved settings. The hub never creates an index this way. It stops opening
one for the connection once you call `activate` (even if that call fails) or `deactivate`. To reopen a subfolder's
index, use `project_index {"action":"activate","path":"agent-hub"}`.

An active folder belongs to the MCP connection. Another connection can reuse the stored project configuration and
index. Activating another folder closes the previous database. Deactivation keeps the files on disk and does not
stop other connections. It also leaves baseline `find_files` and `find_symbol` available at the startup root.

## Large projects

The first 10,000 eligible files need no extra approval. At file 10,001, a scan pauses before creating or changing
the saved index. Ignore rules and private-file exclusions still apply. Ask the user whether to proceed and wait
for an explicit yes. A no leaves the saved index unchanged.

For a new project, a yes to the initial indexing question only authorizes the first scan. The size warning needs a
separate answer. If nobody can answer, stop the scan.

After approval, repeat the original `project_index` action with `"allow_large":true`. Keep the same project,
features and embedding choice. If an automatic refresh triggered the warning, run the refresh below.

```text
project_index {"action":"refresh","allow_large":true}
```

If a search raised the warning, retry the search after the refresh succeeds. Lookup tools do not accept
`allow_large`. Only a full connection can grant approval. The hub saves the approval in the project's SQLite
metadata and shows it in `status`. Future refreshes of the same project reuse it. The tradeoff is higher memory,
disk and processing costs, particularly with embeddings enabled. Per-file limits, depth checks, and query response
limits still apply.

## Project settings

You can pass a partial `features` object on `activate` or `refresh`. Both `embeddings` and `allow_large` are
top-level arguments outside `features`. The hub saves these settings in SQLite. A fresh project gets the defaults
below.

| Option | Default | Effect |
| --- | --- | --- |
| `ast` | true | Use Tree-sitter for supported languages. Otherwise use the original pattern extractors. |
| `graph` | true | Store import, call and reference relationships from the AST. Requires AST for graph queries. |
| `fts` | true | Build a contentless SQLite FTS5 index for BM25 ranking. |
| `lsp` | false | Enable local JS and TS language requests. Starts on first use. |
| `hnsw` | `"auto"` | Use approximate vector search at 50,000 vectors and above. `"on"` forces it, `"off"` uses exact cosine scoring. |
| `embeddings` | false unless the environment opts in | Generate vectors for changed files and code ranges with local MiniLM. Disabling generation leaves reusable unchanged vectors on disk. |
| `allow_large` | false | After the user approves, set to true on `activate` or `refresh`. Omit it on later calls to reuse saved approval. |

If you only need path, symbol and keyword lookup on a new project, and you don't want local model inference, omit
`embeddings`. To compare results in a repeatable way, use `{"action":"refresh","features":{"hnsw":"off"}}`.
Feature switches do not download code, models or grammars.

## Choosing a tool

The table below lists every lookup tool, what you pass it, and what you get back.

| Tool | Arguments | Output and scope |
| --- | --- | --- |
| `find_files` | `query`, optional `limit`, `refresh` | Relative paths that match partly or fuzzily, best first. |
| `find_symbol` | `name`, optional `kind`, `limit`, `refresh` | Where declarations live, with 1-based identifiers. Try `Class.method`. |
| `get_symbol_source` | `symbol` or `symbols` (up to 10), optional `path`, `start_line`, `signature_only` | Live declaration lines, or the signature only. Lines are capped at 200 lines or 12,000 characters, shared across `symbols`, with omitted addresses listed. It accepts symbol names, `Class.method`, or `path:line` / `path:start-end` addresses. `start_line` is an absolute file line inside a single declaration. It normalizes `./` and `\` in `path`. Ambiguous declarations need a path, qualified name, or address. |
| `file_outline` | `path` (a printed location also works; its file part is used), optional `kind` | A compact outline of the declarations in an indexed file (`start-end signature`, indented by nesting; up to 120 declarations). |
| `text_search` | `pattern`, optional `regex`, `ignore_case`, `path`, `skip_tests`, `limit` | Searches the files as they are now, line by line, for an exact string or a regex. Results are grouped by file and enclosing declaration, with code files before tests and docs. A regex gets 1 second per file and a call 10 seconds. A note counts files that were skipped or not reached. Default limit 30. |
| `symbol_context` | `symbol` (name or address), optional `path`, `max_tokens` (300–3,500, default 1,500) | One call gives you the declaration source, project `calls`, `called by`, and the test call count. Everything fits within `max_tokens * 4` characters, not counting a freshness note. Callers and calls that don't fit are counted. |
| `changed_symbols` | optional `base` (default `HEAD`), `path`, `skip_tests`, `limit` | What changed between a git commit and the working tree, untracked files included. You get changed declarations with their callers, then moved, added and removed ones. Above all of them come calls to a removed declaration that no longer resolve. A branch is compared from its merge base. Up to 100 files. |
| `keyword_search` | `query`, optional `limit`, `path`, `skip_tests`, `kind`, `include_source` | BM25-ranked passages with declaration labels (`path:start-end  label`) or quoted snippets. Filters apply before ranking. `include_source` appends the top hit's source (up to 80 lines / 4,000 chars). |
| `semantic_search` | `query`, optional `limit`, `refresh`, `path`, `skip_tests`, `kind`, `include_source` | The best matching file or chunk per path by cosine similarity, with declaration labels or quoted snippets. Uses exact scoring when a filter is set. Requires stored vectors. |
| `hybrid_search` | `query`, optional `limit`, `path`, `skip_tests`, `kind`, `include_source` | Fused passages with declaration labels or quoted snippets (default limit 10). Works without embeddings. |
| `find_references` | `symbol` (name or address), optional `path`, `limit`, `skip_tests` | Syntactic uses of an identifier or a declaration at `path:line`. |
| `find_callers` | `symbol` (name or address), optional `path`, `limit`, `skip_tests` | Likely call sites and their callers. |
| `find_dependencies` | `path` or `symbol` (one is needed), optional `depth` (1–8, default 1), `limit` | Imports of the file at `path`, or of the file that defines `symbol`. A printed location in either argument means its file, even when no declaration is at that line. Results stay grouped per file. |
| `impact_analysis` | `path` or `symbol` (name or address), optional `depth` (1–8), `limit`, `skip_tests` | A reverse walk through related code, within a depth limit. Default depth 3. |
| `inspect_file` | `path`, optional `entry`, `offset`, `limit` | What is inside an archive, database, document, program, media or game file. See [Looking inside other files](file-parsers.md). |
| `lsp_lookup` | `path`, `line`, `column`, `kind` (`definition` or `references`), optional `limit` | Locations resolved by the TypeScript language service. |

All tools except `find_files`, `find_symbol` and `inspect_file` need a persisted index, which a full connection
opens or activates. A hub worker can query a database for its exact assigned root without opening a management
connection. Only full clients can change project settings. A hub helper gets the lookup tools its connection
lists; the default is `hybrid_search`, `text_search`, `find_files`, `get_symbol_source` and `find_callers`, and
`helperTools: "all"` gives it all 16. Explicit standalone skills-only registrations and the Gemini API reader keep
their existing tools. Paths are relative to the active project. Limits go up to 50, for `text_search` up to 200
and for `changed_symbols` up to 100. Tool responses are capped at 16,384 characters, and a cut is announced at the
end. `kind` takes a kind the index has, and an unknown one is answered with the list. [AST and graph
details](ast-graph.md) describe language support, edge resolution and known ambiguity.

You can pass any line of a comment run directly above a declaration as a location to `get_symbol_source`,
`symbol_context`, `find_callers`, `find_references` and `impact_analysis`. It resolves to that declaration, and
search results label it `above <signature>`. The comment that touches the declaration decides. Blank lines between
comments in the quoted range and blank lines inside a block comment are fine, but a blank line or code (such as an
import) between the last comment and the declaration breaks the link. The file must use `//` or `/* */` comments
(C-like languages), `#` (Python, Ruby, shell and PowerShell) or `<# #>` (PowerShell). A Python docstring stays
inside its function.

Common parameter aliases are accepted before validation, such as `query` for `text_search`'s `pattern` or `file`
for `path` on every workspace tool that takes a path (except `project_index`). Published schemas keep only the
canonical names. When a graph query finds sites for a name with no indexed declaration, its header says the target
is a local variable, parameter or external name instead of "no definition found".

### Why use these tools

These tools keep your context small and your answers fresh. Prefer `find_files`, `find_symbol`, `hybrid_search`
and `get_symbol_source` over reading whole files or grepping broadly. They return compact locations or only the
target declaration body.

A full connection refreshes a stale index (2 seconds) before it answers. Helpers are read-only and never refresh.
When files differ from the index, indexed results and errors end with a note such as
`[agent-hub: files differ from the index (2 changed, 1 new), so results may be incomplete; check directly: src/a.js, src/b.js, src/c.js]`.
It names up to five changed or new files and only counts deleted ones. Files that `text_search` or
`changed_symbols` read fresh from disk are not missing from the answer, so the note leaves them out. `find_files`
and `find_symbol` carry no note. The check walks the project on each helper query:
about 20 ms for 90 files and 130 ms for 4,000 on the development machine.

`find_files` and `find_symbol` work immediately at the startup root without activating a project. Once a project
is indexed (at the startup folder, an activated subfolder, or a helper's exact assigned folder), use
`hybrid_search`, `keyword_search`, `semantic_search`, `text_search`, `file_outline`, `symbol_context`,
`get_symbol_source`, `find_references`, `find_callers`, `find_dependencies`, `impact_analysis`, `changed_symbols`
and `lsp_lookup`.

All 16 lookup tools are read-only. They work in read-only mode and for delegated CLI workers. A helper only
registers the tools in its connection's `helperTools` list. `project_index` and the
[testing tools](testing-tools.md) are only for full connections, so helpers never get them.

### Workflow: how the tools work together

1. Find: start with `hybrid_search`, or `text_search` for exact/regex strings, or `find_files` for paths.
2. Read: pass any printed `path:line` or `path:start-end` address directly into `symbol_context` (source +
   callees + callers), `file_outline`, or `get_symbol_source`. `file_outline` and `find_dependencies` also accept
   a location in `path`, and `find_dependencies` accepts one in `symbol`.
3. Before editing: check `find_callers` and `impact_analysis` (with `skip_tests: true` to focus on production
   callers).
4. After editing: run `changed_symbols` to review changed/removed declarations and any remaining callers.
5. Then test: `affected_tests` finds the tests that reach your change, and `run_tests` runs them. See
   [Testing a change](testing-tools.md).

Here is a worked example, where the output of `hybrid_search` goes straight into `symbol_context`:

```text
> hybrid_search {"query":"Service.run","limit":1}
src/service.ts:2-4  run(x: number)

> symbol_context {"symbol":"src/service.ts:2-4"}
src/service.ts:2-4
  run(x: number) {
    return helperA(x) + helperB(x);
  }

calls:
  src/service.ts:6  helperA(n: number)
  src/service.ts:9  helperB(n: number)
called by:
  src/caller.ts:4  entryOne()
  src/caller.ts:8  entryTwo()
tests: 1 call in 1 file
```

`changed_symbols` then shows what an edit touched. Here one function was changed, and another was removed that is
still in use:

```text
> changed_symbols {}
removed and still called:
  goneUsed (was in src/a.js): src/b.js:3 callerFn
src/a.js
  changed 2-4  keepAndChange(x) <- src/b.js:3 callerFn
  added 5-7  brandNew()
  removed goneUsed
  module code
```

It compares declarations by their text, so a function that only moved within its file is not reported. One moved
to another file is listed as moved. `?` marks a call that only matches by name. A file whose old or current
version cannot be parsed, for example because it is over 512 KB, is listed under `other files`.

The hub runs outside the sandbox of its helpers, and a helper that can edit a project can also write its `.git`.
So the comparison runs in a temporary git directory with a copy of the index and its own settings. Content
filters, hooks, external diff tools and file monitors never run, and the repository is not written. That includes
the filters of Git LFS, so an LFS file with changed timestamps can appear under `other files`. The hub refuses a
repository whose `.git` leads to another project or that borrows objects from one (`objects/info/alternates`).
Linked worktrees and submodules work. Files ignored only through a configured `core.excludesFile` are listed. Git
2.31 or newer is needed.

## Context injection

Agent Hub injects one full `[agent-hub workspace tools]` guide (listing all tools, arguments, benefits, and
when/how to use them) alongside the shared skills index, and a short pointer elsewhere:

* Codex and Claude Code receive the guide through `SessionStart` at startup, resume and compaction.
* Antigravity receives the guide through `SessionStart` and once per completed checkpoint detected by
  `PreInvocation`.
* DeepSeek Desktop refreshes the guide on each request through `dsh/skills.js`. Headless and ACP use [a separate
  helper provider](../examples/deepseek-harness.md#verify-context-injection) during delegated calls.
* On first use on a full connection, the agent is prompted to check `project_index {"action":"list"}` and ask
  whether to index an unindexed project with embeddings, without embeddings, or skip it. The startup hook omits
  this question when its folder already has an index. Resume and compaction events omit it too. DeepSeek Desktop
  repeats the instruction on each request, with a reminder to ask only once per project per conversation.
* Large-project approval stays in the full guide on startup, resume and compaction, including for existing
  indexes that grow beyond 10,000 eligible files. The hub pauses the scan and the agent asks the user [whether to
  proceed](#large-projects).
* Helpers get the lookup guide for their assigned folder in both edit and read-only prompts. The guide names only
  the tools their connection lists; with the default list it is a short guide. With shared skills disabled, the
  workspace guidance still applies. Helpers have no index management tools.
* Fallbacks include a short MCP pointer and the managed `<!-- agent-hub:skills -->` block written by
  `npm run setup:skills` in `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md` and
  `~/.dsh/AGENTS.md`. The block includes the approval rule for full connections.
* Excluded scopes: on MCP `instructions` and tool registration, standalone `AGENT_HUB_MODE=skills-only`
  connections (depth 0) and the paid `ask_gemini` API reader expose no workspace tools or hints. Client-side
  lifecycle hooks and global instruction files run in the client's environment, so they tell the agent to use
  only the workspace tools its connection actually lists.

## Search and ranking

Search uses several ranking methods and combines their results. Here is what each one does and how the scores
come together.

Keyword search splits identifiers such as `refreshWorkerPool` into words and keeps the whole identifier too. English
stop words are dropped from query terms, with a few exceptions. Every token of a whitespace-separated piece with
multiple tokens is kept, so `Date.now`, `Array.from`, `Promise.all`, `a.js` and `up.sql` keep their stop-word tokens.
A query with two tokens or fewer drops nothing, and a query made only of stop words keeps them. Up to 24 query tokens
enter the FTS expression as hex digests, so punctuation cannot inject FTS operators. No quoted phrase, regex or prefix
syntax is supported.

BM25 ranks the best 512 passages (with no cap when a filter is active). Lexical search returns up to 100 matching
passages, and the fused output shows at most two ranges per file as `path:start-end  label` lines. AST passages
are preferred. Other files use 48-line windows. Each file contributes at most 256 passages and 32,768 tokens.

Hybrid search combines keyword passages, symbol candidates and available semantic chunk vectors. Hits without
line ranges fuse by path. Ranged hits form clusters, starting from narrower ranges. Overlap is checked only
against each cluster's first, narrowest range, so a wide range already added to a cluster cannot pull in an
unrelated range.

Each ranking method adds 1/(60+r) to a result once at its rank r, multiplied by that list's strength for the hit. For
keyword passages, strength is the share of the query's tokens (at most 24; a compound such as `alphaBeta` counts as
the whole identifier plus its parts) that the passage contains. For symbol hits, it is the name's share of query
terms. For meaning hits, it is the score divided by the best score in that list, kept in 0 to 1, or 1 when no score is
positive. Ranks alone let three middling matches beat two very good ones.

The displayed range is chosen from well-ranked hit ranges, preferring narrower ranges of at least 3 lines. At
most two results per file are returned. Paths that look like tests or docs (`.test.`, `.spec.`, `test/`, `docs/`,
`.md`) have their score multiplied by 0.6 unless the query mentions tests or docs. Semantic ranking for hybrid
search uses only chunk vectors, while `semantic_search` output still returns the best file or chunk per path.

Symbol candidates span the entire index and match identifier words rather than substrings. Names and query terms are
split on camelCase, acronyms and snake_case, query terms are deduplicated, and words are lightly stemmed (`ing`, `ed`,
`es`, `s` on words over four letters). An exact `name` or `Container.name` scores 12. A query term equal to the name
scores 8 only when the name has at least two words or the query has at most two terms; otherwise it is an ordinary
word match worth 2. A stemmed word match scores 2, minus 0.1 per name word. A multi-term query needs at least 4, and a
single-term query needs at least 2. A name that is neither exact nor strong, in a query of three or more terms, counts
for the share of query terms its name covers: matching two of four words contributes half as much as a passage that
matches the whole query. Ties prefer fewer unmatched name words, then path and line. Symbol hits carry `end_line`. A
failed model leaves lexical and symbol results available.

HNSW builds a hierarchical small-world graph over normalized vectors at 50,000 vectors and above in `auto` mode;
`on` forces it. The upper layers use greedy descent. The base layer uses a beam of at least 112 candidates or
eight times the requested result count. The highest-scoring candidate for each path wins in `semantic_search`.
Approximation can miss a neighbor. Use exact mode for completeness or tiny projects. The graph is built on first
semantic use. A full client can save the topology in SQLite. Workers may build in memory but never write it. A
fingerprint of ordered vectors protects against stale topology. Changed vectors cause a rebuild on demand. This
implementation still loads the stored vectors into memory.

Vector coverage has no default project-wide cap. The hub embeds up to 256 chunks per file plus a file-level
vector. The MiniLM input window is 256 tokens. A range describes the source unit, even when only part of its text
was encoded. Inputs are sorted by length before batching, so short texts are not padded to the longest one in
their batch.

"Truncated" in `status` names what is missing: files the scan never reached, folders that could not be read, files over a
per-file limit (only partly indexed), or files without vectors. Search results carry the same notes. Any per-file limit sets the
second one, so keyword or symbol search can show it when only vectors were cut short.

File names that suggest credentials are left out of every search, so no result is not proof that a file does not
exist. Code files whose names contain `password`, such as `PasswordInput.tsx`, are the exception: local search
includes them, while the paid Gemini reader still skips them.

Each ranker (BM25 passages, symbols and hybrid chunk vectors) verifies files in rank order with a memoised check
and keeps its own best 100 verified hits before fusion. That way edited or ignored top hits cannot hide valid
matches or distort scores. Unverified or changed paths are never shown. If a changed top hit is dropped, the next
passing result is returned. Graph tools accept stored rows without per-file disk checks only while the Windows
watcher reports no change since the last scan, including during a refresh, and no other process has written the
index. Otherwise, and always for helpers, they check each file.

## Language service

This service answers definition and reference questions from TypeScript's language service. Call
`find_symbol` first to get a position, then use `lsp_lookup` with a 1-based line and UTF-16 column. For a fixture
with `export const x = 3;` in `lib.ts` and `import {x} from './lib'; x;` in `main.ts`, these requests navigate the
use of x.

```text
lsp_lookup {"path":"main.ts","line":1,"column":26,"kind":"definition"}
lsp_lookup {"path":"main.ts","line":1,"column":26,"kind":"references"}
```

The hub runs an in-process JSON-RPC client and a small LSP server backed by TypeScript. They exchange initialize,
document open/change/close, definition, references and shutdown messages. Only checked project documents enter the
virtual filesystem. Unrelated oversized or unreadable JS/TS files are skipped, but if the target file fails any check,
the request fails. No external command runs. No editor buffers, package plugins, project tsconfig, standard library,
node_modules or external dependencies are loaded. Local relative imports and in-project types work best. The service
has a 512-document and 12 MiB workspace budget. Activate a smaller project if the limit is reached. Use the syntax
graph for other languages. Dynamic dispatch and runtime-generated imports can escape static analysis.

## Storage, privacy and recovery

Every project has its own database, a local SQLite file. Here is where it lives, what it stores, and what to do if
something looks wrong.

The hub stores databases at `<state>/local/indexes/<canonical-root-hash>/index.sqlite`. State defaults to Agent
Hub and can be overridden by `AGENT_HUB_STATE_DIR`. The full index allows up to 8,000 syntax relationships per
file and stages up to 128 MiB of FTS postings in memory. Additional token digests spill to a temporary SQLite
table during the refresh. The first full activation or refresh after an upgrade adds tables and reads every file
again when the symbol format changed, as it did in 0.4.0. Existing SQLite files are reused, so there is nothing to
delete or set up again. Coming from 0.3.0 or older, stored vectors are made again once; after that, vectors of
unchanged text are reused. Until then, a helper that reads an older index can also get calls to other
declarations of the same name. Changes commit in the same transaction as file metadata.

Analysis relations are stored compactly as a string table plus flat number tuples. Readers also accept the older
relation object arrays and ignore malformed rows. Each connection caches its built graph on the session. The cache
key is a hash of every allowed file's stored stamp (size, times and identity), `symbols_state`, `analysis.parsed`,
`symbol_version` and the features setting. So edits, deletions, new ignore rules, rewrites from another
connection and a file parsed after an earlier read failure are reflected immediately. Turning AST or graph off
drops that cached graph. `get_symbol_source` looks up files through the `symbols` table and its name indexes and
re-parses the live file. It does not load or parse relations. Exact symbol lookups use a case-insensitive name
index.

| Table | Contents |
| --- | --- |
| `meta`, `files`, `symbols` | Root identity, settings, version information, file stamps and declaration metadata. |
| `analysis` | Per-file symbol ranges and compactly encoded relationships. |
| `passages`, `terms` | File/line mappings and contentless FTS5 postings over truncated SHA-256 token digests. |
| `vectors`, `vector_graph` | Local normalized vectors, their embedded-text hashes and optional HNSW topology. |

Treat this directory as private. Token hashes can be guessed, names reveal structure and vectors encode
information. Raw source is not stored in the index. AST trees, live language documents and inference inputs may
hold code in memory. `get_symbol_source` explicitly returns live code to the caller. As with any file-reading
tool, restrict the workspace and ignore files that should not enter agent context.

If results look stale, run a full `project_index` refresh and check `status` for truncation and embedding errors.
Workers cannot update SQLite. If a project moves, activate the new path to build its own database. After
replacing a workspace directory, deactivate before reopening. For model errors, run `npm run setup:embeddings`.
If an existing index does not open, the error gives the reason. For missing tools, restart the MCP process and
confirm the registration is full or has an assigned workspace. Test with `npm test` on Node 24. The focused
search tests are
`node --test src/advanced-search.test.js src/search-store.test.js src/local-lsp.test.js src/symbol-map.test.js src/stage2-tools.test.js src/stage3-tools.test.js src/changed-symbols.test.js src/safe-git.test.js`.

## Path lookup and refreshes

Activation picks the project a connection searches, and refreshes bring the saved index up to date. This section
covers both, plus the file watcher and the lookup tools that work without an index.

Activation is per connection. An index that already exists for the startup folder opens by itself on the first
indexed search, unless you have already called `activate` or `deactivate` on that connection. Activate a
different project to switch, or a subfolder's index after a restart. Other connections retain their own
selections. A read-only worker can query existing vectors for its assigned project. Changed files need a writer
refresh before new semantic matches appear; until then, a worker's indexed results end with a note naming them.
Where a parent folder supplies ignore rules, workers only see paths admitted by the last full refresh. Run
`project_index` with `{"action":"refresh"}` after changing those rules or adding files there.

When the [native files](development.md#native-files) are installed, several jobs run in a native addon: the
folder walk of an index refresh, `text_search`, the symbols of JavaScript, TypeScript, Python and PowerShell
files, the word index and vector comparisons. Rules, limits and results stay the same. Other languages, and every
case the addon does not support, use the JavaScript code.

`find_files` searches an in-memory index of safe relative source file paths. `find_symbol` extracts limited
symbol metadata with 1-based `line:column` locations for JS/TS, Python, PowerShell, Go, Rust, Java/Kotlin/Scala,
C#, C/C++, Ruby, PHP, Swift, Dart and other common languages. Both return compact text and never source
contents. Baseline searches run without creating a persistent index. Output, directory depth and per-file
analysis stay within their limits.

On a full MCP connection, `project_index` manages a central persisted SQLite cache per canonical project root
under `local/indexes/<hash>/index.sqlite` (or under `AGENT_HUB_STATE_DIR` when set). Only file metadata,
symbols, AST relationships (`analysis`), contentless FTS5 token digests (`passages`/`terms`), chunk line ranges,
embedding vectors and optional HNSW topology (`vector_graph`) are stored; raw source text is never persisted.
`activate` selects a relative subfolder inside the trusted startup folder (for example
`{"action":"activate","path":"agent-hub"}`) and switches `find_files`, `find_symbol` and `semantic_search` for
this connection to that project. Paths outside the startup folder, traversal segments, links/junctions and
blocked private/cache folders are refused. `deactivate` closes the database, releases cached vectors and the
embedding model, and keeps the disk cache. Switching between projects uses the same lifecycle. Inactive
`find_files` keeps its original startup-folder behavior.

Refreshes are incremental across restarts. Validated safe files whose size and timestamps did not change reuse
their persisted symbols and vectors, while changed, removed and newly ignored paths are detected and updated in
one atomic transaction. Embedded chunk text omits line numbers (it contains path, symbol name and body), and each
vector row stores a hash of its embedded text. When a file is re-embedded, vectors whose path, model and text
hash match are reused even if their line ranges moved. Line ranges and symbol names always come from the new
parse. A model change embeds every vector again. A new passage format re-reads every file but reuses vectors whose
text did not change. A touched but unchanged file re-embeds nothing. Queries revalidate paths and scope even
against a stale or tampered database, and a mismatched root identity is refused until the index is refreshed.

On Windows, full connections enable a recursive `fs.watch` watcher for the active project (non-persistent, so it
does not keep the process alive). A helper starts its own on its first lookup and uses it only to skip comparing
the folder with the index again; it still checks every file it shows. macOS and other platforms scan on each
query. The watcher starts before activation's pre-scan, and a scan start is recorded only when a scan actually
runs. If no event has arrived since the last scan started and that scan is under 30 seconds old, indexed queries
skip both the automatic rescan and the drift scan. `.gitignore` edits and events named `.` or ending in `/.`
count as changes, index-folder events are ignored, and any watcher error or unsupported platform falls back to
scanning on each query. A failed refresh marks the watcher dirty so the next query retries. The watcher is closed
on deactivate, project switch, failed activation and close.

Local neural embeddings are opt-in. Turn them on with `project_index` `activate` or `refresh` with
`"embeddings": true` (or `AGENT_HUB_LOCAL_EMBEDDINGS=1`). The supplied local module returns normalized vectors
with no external API. File-level and line-range chunk vectors are normalized again, stored in SQLite and ranked
by cosine similarity. Helpers can query an already built index for their exact assigned root but cannot activate,
refresh or manage projects. The `node:sqlite` module is loaded lazily only when a persisted project index is
used, so baseline lookup tools still work on Node 20. The index has no default project-wide vector cap. Semantic
search compares the query against stored vectors in memory. It is best suited to focused projects. Activated
projects use Tree-sitter for its languages, shell scripts included, and a built-in scanner for PowerShell. Baseline and
unsupported languages use pattern-based extraction and may miss complex declarations.

The following parameters apply to `find_files`.

| Argument | Meaning |
| --- | --- |
| `query` | Required partial or fuzzy relative path, up to 200 characters. Use spaces for multiple terms, e.g. `src runner`. |
| `limit` | Optional result cap, 1 to 50 (default 20). |
| `refresh` | Optional boolean. `true` forces a full rescan now. |

Results are compact text: ranked relative paths, one per line. Narrower matches, basename/segment prefixes and
contiguous partials rank above fuzzy subsequences. A short footer appears only when results or the index were
limited. No-match text repeats the query. Matching is read-only and accepts no `cwd`, root or path argument:
primary full-mode servers index their process working folder; hub helpers index only the canonical folder the hub
assigned to that call via `AGENT_HUB_WORKSPACE_ROOT`. Explicit skills-only connections keep only `get_skills`, and
the Gemini API reader keeps its own tools and permissions unchanged.

The index reuses the Gemini reader's safe source-path filters, except that it also includes code files whose names
contain `password` (such as `PasswordInput.tsx`). It additionally respects `.gitignore` files (including nested
files, `**`, directory patterns and `!` negation). It skips links/junctions, hidden entries, sensitive/credential
names, blocked private/generated/vendor directories and non-source extensions. Safe source paths are rechecked so
links and aliases never escape the trusted root.

Invalidation is automatic. Each call checks the root folder's identity and metadata, and refreshes immediately if
the root folder changed. After the short freshness window it validates cached folders and `.gitignore` files,
reusing unchanged folders and rescanning changed ones (incremental refresh). `refresh: true` clears that cache and
rescans from scratch. If the root disappears, changes identity, or becomes unreadable, `find_files` returns an
error instead of stale paths.

## Measuring vector retrieval

After indexing Agent Hub with local embeddings, run `node bin/benchmark-search.js .` from that repository. Pass
another indexed project directory as the argument to test its saved vectors. The script opens the database
read-only, builds a temporary graph in memory and compares its top five vectors to exact cosine search for 20
fixed Agent Hub queries. It reports recall, build time and median retrieval times after a warm-up. This measures
retrieval of individual vectors, before file deduplication. It does not measure answer quality, model reasoning or
complete MCP latency. Different projects may benefit from a different search mode.

On the Agent Hub repository itself (`1,120` MiniLM vectors across `89` files), `node bin/benchmark-search.js .`
measured `0.99` top-5 recall against exact cosine search (`286.19 ms` HNSW build, `0.46 ms` HNSW median vs
`0.65 ms` exact median).

## Measuring whole tasks

`node bin/benchmark-tasks.js` checks its tasks for free. With `--run` it gives a DeepSeek helper the same tasks in
several ways, which costs quota. Short tasks are four questions about the code and five planted bugs that must be
fixed from a description; a fix is right when the original test file passes. Two long `feature` tasks remove a
finished feature from the fixture (deleting whole files and cutting exact marker ranges from source files) and
describe it in one paragraph. Each task names one `test` file or a `tests` list of 1 to 12 paths. The listed test
files are run together in one `node --test` call: without the feature at least one test must fail in every listed
file, and with the original code all of them must pass. A helper's fix is judged with all listed original test
files unchanged, and `right` requires the clean run's total passing test count. The free check covers all tasks,
short and long. Without `--only`, a normal run and the printed default run count use only the short tasks;
`--long` selects the feature tasks instead, and `--only id,id` can name any task. Feature tasks get 60 minutes per
run; the other tasks keep 10.

| Way | What the helper gets |
|---|---|
| `plain` | Only its own file tools |
| `all` | Every lookup tool |
| `few` | The five lookup tools in the shipped `helperTools` setting |
| `lean` | `few`, with the DSH tools nobody uses turned off (`dsh/lean.patch.yml`) |
| `tips` | `lean`, plus the short `promptNote` for DSH helpers. This is what hub helpers get now |
| `scout` | `tips`, plus a read-only low-effort scout run first; its file:line answer, cut at 4,000 characters, goes into the main prompt before the task |
| `manager` | `tips`, plus DSH's `subagent` tool at low effort (`dsh/manager.patch.yml`) and a sentence telling the helper when to delegate a search |

Every run works on the same fixed commit of this project (`--commit REF` picks another one), so results from
different days can be compared. The work folder is a Git repository with a single commit that already contains
the planted bug or the removed feature, and all files have the same date, so neither Git nor the dates give it
away. Helpers get a copy of `node_modules` and a temporary folder of their own, and their sandbox cannot write to
the copy. A fix is judged in a separate clean folder with the helper's source files under `src/` (a deleted file
the helper did not recreate stays missing); everything outside `src/` keeps its original bytes, so a helper
cannot change a file such as `packaging/install.ps1` to influence its own judgement, and the original test files
always win. The scout must not change the work folder; the benchmark compares the folder before and after it. The
scout and main run share one time budget: the main run gets what is left, and no time left marks the run as a
timeout. The worker's temp folder is emptied between scout and main. If the scout fails to run (status `failed`),
the whole run fails like a provider error; an empty scout answer still continues without the scout block. The
scout's tools are included in `unexpectedTools` and its usage is included in `beforeTest`.

Totals of a run include the scout and any subagent children. The record keeps `main`, `scout` and `children`
parts separately (requests, tokens, tool calls and efforts seen), and saves the parent `sessionId` (accepted from
the session event or from the final event that repeats it). Every run leaves its normal session log in the DSH
home. Child tokens come from those logs under `DSH_HOME/sessions` (or `~/.dsh/sessions`), matched to the parent
by `parentSession`. Those logs are many zstd frames written one after another, complete frames keep what decodes,
and a cut-off last frame is flagged. Manager runs collect children for every run with a session id, also when the
parent shows no `subagent` call. Seconds are wall-clock time, so child time is not added on top. A run with
`missingChildLogs > 0`, an unreadable child log or a child log whose last frame was cut off is excluded from
averages and comparisons and counted in the report as incomplete usage, so a silent gap cannot make `manager`
look cheap. The 95% range resamples tasks with replacement and inside each picked task resamples its repeats with
replacement, using the same picked repeats for both ways. Pairs are formed per comparison, so a failed third way
does not drop a repeat from the others, and one repeat per task makes it an ordinary task-level bootstrap. With
only two long tasks the range shows the noise between repeats and the spread between these two tasks, not how
other tasks would do. The median time (`medianSeconds`) is printed overall and per task, and its change is
printed per comparison. `cost` is a weighted token total using assumed price ratios: new input 1, cached input
0.1, output 4 per token. DSH reports `inputTokens` as new, uncached input and `cacheReadTokens` separately, so
cost uses `inputTokens + 0.1 * cachedTokens + 4 * outputTokens`. `cost` is one of the compared metrics and is
printed with its bootstrap range like the others. For `scout` and `manager` the report also shows how many runs
really used a subagent (a `subagent` call or a child log), the share of cost from the scout or children, and the
longest conversation (the largest single request's input plus cached input tokens).

The result file also records test commands and how they ended, failed Git commands, reads of whole files, calls
that mention the real repository, and the tokens up to the request that starts the first test.

### Results

Measured on 2026-12-18 with DeepSeek through Alibaba (`deepseek-v4.1-flash-1214`) at high effort, 9 tasks twice
each way:

| Average per run | `plain` | `few` | `lean` | `tips` |
|---|---:|---:|---:|---:|
| Right | 18 of 18 | 18 of 18 | 18 of 18 | 18 of 18 |
| First request, in tokens | 7,638 | 9,485 | 6,473 | 6,535 |
| Total tokens, cached ones included | 151,772 | 148,989 | 127,845 | 93,729 |
| New input tokens | 18,432 | 14,368 | 17,728 | 14,501 |
| Requests | 7.3 | 7.8 | 7.4 | 6.2 |
| Seconds (median) | 30 | 31 | 25 | 25 |

Each change compared with the step before it, counting every task equally (95% range in brackets):

| | Total tokens | New input tokens | Requests |
|---|---:|---:|---:|
| Five lookup tools (`few` against `plain`) | -1% (-30% to +36%) | -24% (-42% to -1%) | +8% (-12% to +32%) |
| Unused tools off (`lean` against `few`) | -10% (-34% to +30%) | +29% (-1% to +73%) | -3% (-22% to +22%) |
| Prompt note (`tips` against `lean`) | -28% (-48% to -4%) | -25% (-46% to +3%) | -16% (-31% to +1%) |
| Both changes (`tips` against `few`) | -35% (-46% to -24%) | -3% (-20% to +22%) | -19% (-28% to -9%) |

The ranges in the guide for 0.5.0 were a little too narrow, because they left out the variation between repeats
of the same task. The table above was recalculated from the same runs. The averages did not change.

What this shows:

- With both changes, helpers used about a third fewer tokens in total and a fifth fewer requests than with the
  setup of 0.4.3. New, uncached input stayed about the same, so how much money this saves depends on the price of
  cached tokens.
- Turning off the unused tools makes every request about 3,000 tokens smaller. That part is certain. Its effect
  on a whole task is smaller than the differences between runs.
- In the bug fixes, most of the note's gain comes after the first test. Without it, the first test command was
  blocked in all 30 runs and helpers had to find another way. With it, no test command was blocked, and the part
  after the first test took 43,113 tokens instead of 87,978 to 116,935.
- The advice to read fewer lines and to send lookups together was not measured on its own. Up to the first test,
  `tips` and `lean` used about the same number of tokens, and helpers sent no more lookups per request than
  before.
- The five lookup tools did not lower the total. They did lower the number of new input tokens.

What it does not show: any difference in time (the provider was slow for the first minutes, and the ranges include
zero), any difference in quality (every run was right), or how this works out in larger projects or with other
models. The same task can use several times as many tokens from one run to the next, so do not read much into a
single task.

### Scout and manager on long tasks

A long task spends most of its tokens re-reading its own conversation, so it seemed promising to let a cheaper
run do the first search. Measured on 2026-12-18 with the same model and effort, the two long tasks twice each
way. All 12 runs were right.

| Average per run | `tips` | `scout` | `manager` |
|---|---:|---:|---:|
| Total tokens, cached ones included | 4,173,283 | 5,517,397 | 4,367,976 |
| New input tokens | 150,385 | 225,971 | 151,849 |
| Requests | 27.5 | 51.5 | 31.8 |
| Cost, in weighted tokens | 821,687 | 1,129,769 | 855,630 |
| Seconds (median) | 542 | 733 | 583 |

| Compared with `tips` (95% range in brackets) | Cost | Median time |
|---|---:|---:|
| `scout` | +37% (+16% to +65%) | +32% (+4% to +45%) |
| `manager` | +9% (-15% to +36%) | +11% (+4% to +14%) |

A way had to cost at least 10% less, with the whole range below zero, and take at most 10% longer. Neither did, so
neither is used and the larger measurement with more repeats was not started. Helpers keep working as `tips`.

- The scout searched thoroughly (about 130,000 to 710,000 weighted tokens), and the main helper still checked the
  places itself. Without the scout's own cost, the main run averaged about 5% less in these four runs, which is
  short of the 10% bar as well.
- The manager had the `subagent` tool and a sentence telling it when to use it, but never used it in four runs.
  The numbers say what offering the tool costs, not what delegating would do.
- `symbol-tools` was judged by `src/stage2-tools.test.js` alone in these runs. The other test files were added to
  the judge afterwards, before the `powershell` runs.

### The measurement for 0.4.3

The first measurement, on 2026-12-17, had a flaw: helpers had no packages and no Git repository. The first test
command was blocked in 39 of the 40 bug-fix runs, only 17 of the 40 ever saw a test pass, and 57% of their tokens
came after the first test. Its numbers do not compare the lookup tools fairly and cannot be compared with the
table above:

| Average per run | Own file tools only | All 15 lookup tools | The five in `helperTools` |
|---|---:|---:|---:|
| First request, in tokens | 7,637 | 11,536 | 9,484 |
| Total tokens, cached ones included | 197,300 | 225,268 | 217,569 |
| New input tokens | 22,764 | 21,391 | 18,383 |

One result still holds, because it does not depend on the tests: five tools add about half as much to every
request as all 15. That is why helpers get five. Adding the best hit's code to every helper search made no clear
difference, so it was left out; pass `include_source: true` to get it.
