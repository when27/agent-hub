# AST index and code graph

`src/ast-index.js` builds bounded syntax metadata from source text, using Tree-sitter for
JavaScript, TypeScript and Python and a small brace-matching scanner for PowerShell
(`src/powershell.js`). `src/code-graph.js` answers synchronous code-graph queries over that
metadata. The graph module never reads the filesystem or network; it only uses the `files` array
it is given.

## `AstIndex` (`src/ast-index.js`)

```js
import { AstIndex, AST_LIMITS } from "./src/ast-index.js";

const index = new AstIndex();
const result = await index.analyze("src/app.ts", sourceText);
// result is null for unsupported paths, otherwise { symbols, chunks, relations }
index.close();
```

### Supported languages

The analyzer uses the installed `web-tree-sitter@0.25.10` runtime and grammar files from
`tree-sitter-wasms` for the first four languages, and a built-in scanner for PowerShell:

- JavaScript / JSX: `.js`, `.jsx`, `.mjs`, `.cjs`
- TypeScript: `.ts`, `.mts`, `.cts`
- TSX: `.tsx`
- Python: `.py`, `.pyi`
- PowerShell: `.ps1`, `.psm1` (built-in scanner, no Tree-sitter grammar or WASM loading)

For any other extension (for example `.md`, `.json`, `.go`, `.vue`), `analyze` returns `null` so the
caller can fall back to the line-oriented `extractSymbols` implementation. Paths are only used for
language selection and keys; the analyzer never opens the file.

### PowerShell scanner (`src/powershell.js`)

`tree-sitter-wasms` ships no PowerShell grammar, so `.ps1` and `.psm1` files use a small scanner
instead. It masks comments and strings with spaces while keeping offsets and newlines, then finds
declarations and matches braces:

- Masked constructs: `#` line comments at token starts (`a#b` stays code), `<# #>` block comments,
  `'single'` strings (`''` escapes), `"double"` strings (backtick and `""` escapes, including
  `$( ... )` subexpressions that may contain quotes and braces), here-strings `@' ... '@` and
  `@" ... "@` (the closing mark at the start of a line), backtick escapes outside strings, and
  `${name}` variables.
- Declarations (keywords are case-insensitive): `function`, `filter` and `workflow` (reported as
  `kind: "function"`), with optional scope prefixes such as `global:` or `script:` (the symbol name
  omits the prefix) and optional dots inside the name (`function Db.Connect`), `class`, `enum`, and
  class methods (`kind: "method"`, `container` = class name). Parameters may span lines or live in
  a `param()` block, and the opening `{` may be on the next line. Nested functions use their
  enclosing declaration as `container`, like JavaScript. An unclosed brace ends its declaration at
  the end of the file instead of throwing.
- Symbols have the same fields and limits as other languages (`name`, `kind`, `line`, `column`,
  `startLine`, `endLine`, optional `container`; `AST_LIMITS` and `SYMBOL_LIMITS`). Chunks reuse
  `buildAstChunks`, so each function is its own passage and code between functions is separate.
- Relations are `{ kind: "call", target, caller?, line, column }` (no `via`) for commands in
  command position (statement start, after `| ; { ( = & && ||` or `return`). A target matches a
  function declared in the same file case-insensitively (the declared spelling is used) or looks
  like a Verb-Noun command, including dotted declared names. A word followed by `=`, a declared
  method's own name in its header, and anything directly inside an `enum` body are not calls.
  `caller` is the qualified enclosing declaration, as in JavaScript. Dot-sourcing and
  `Import-Module` are not emitted. Relations respect `MAX_RELATIONS_PER_FILE`.
- The scanner's work is bounded by the file size, symbol limit and relation limit. It never throws
  on broken input and respects `MAX_TEXT_CHARS`. PowerShell files create no Tree-sitter tree, load
  no WASM grammar and do not touch the tree cache. With `features.ast` off, `extractSymbols` keeps
  using its original regex extractor.

### Returned contract

`await index.analyze(relPath, text)` returns `{ symbols, chunks, relations }`.

#### `symbols`

Symbols keep the same shape and kinds as `extractSymbols`, with exact declaration bounds:

```js
{
  name: "greet",
  kind: "method",
  line: 4,        // 1-based identifier line
  column: 9,      // 1-based identifier column
  startLine: 3,   // declaration start, including leading decorators / export wrapper
  endLine: 9,     // declaration end
  container: "Greeter" // present for nested declarations/methods
}
```

- `line`/`column` point at the declaration identifier.
- `startLine`/`endLine` are 1-based inclusive declaration boundaries from the AST. Leading
  decorators (Python `decorated_definition`, TypeScript decorator siblings, and export wrappers)
  are included when they are part of the declaration.
- Methods use the nearest enclosing class name as `container`; nested functions and nested classes
  use their enclosing declaration name.
- JS/TS kinds include `class`, `interface`, `type`, `enum`, `namespace`, `function`, and `method`.
  Arrow/function variable declarations are `function`; class arrow fields are `method`.
- Python kinds are `class`, `function`, and `method`.
- Results are deduplicated, sorted by location, and capped at
  `AST_LIMITS.MAX_SYMBOLS_PER_FILE` (1000).

#### `chunks`

Chunks are AST-aligned places suitable for embeddings or context retrieval:

```js
{
  startLine: 4,
  endLine: 16,
  symbolName: "Greeter", // or null for a top-level gap
  text: "src/app.ts:4-16\nexport class Greeter {\n..."
}
```

- `text` uses the same header format as the existing project-index embedding input:
  `${relPath}:${startLine}-${endLine}\n` followed by the chunk body.
- A declaration that fits the limits becomes one chunk named after the declaration. Large
  declarations are split recursively by nested declarations, then by bounded line windows if still
  too large. Declarations with no children are split by line windows.
- Lines that are not inside a declaration (imports, header comments, trailing statements, gaps
  between members of a split class) become gap chunks with `symbolName: null`, or with the
  enclosing declaration's name inside a split declaration. Blank-only gaps are omitted.
- Limits: at most `MAX_CHUNK_LINES` (60) lines, `MAX_CHUNK_CHARS` (4000) characters including the
  header, and `MAX_CHUNKS_PER_FILE` (40) chunks per file. Overlong lines are truncated to the
  remaining character budget. (When called through `project_index`, the hub raises AST chunking to
  256 chunks per file. With embeddings enabled, the hub can embed all 256 chunks plus a file-level
  vector. See [search and ranking](project-search.md#search-and-ranking).)

#### `relations`

```js
{ kind: "import" | "call" | "reference", target: "...", via?: "...", caller?: "...", line: 5, column: 12 }
```

- `line`/`column` are 1-based locations of the module specifier/import target, call target
  identifier, or reference identifier.
- `import` targets are module specifiers without quotes: `"./utils"`, `"react"`, `".pkg.mod"`.
  Static ES imports/re-exports, static `require("...")`, static dynamic `import("...")`, Python
  `import`/`from ... import`, and TypeScript `import x = require("...")` are recognized.
- `call` covers function/method calls and constructor calls (`new Foo()` / Python `Class()`). For
  member calls the target is the called member name (`obj.method()` -> `"method"`). Static
  `require`/`import` calls emit `import`, not `call`.
- `via` is set on calls and says what the call is made on: `""` for a bare call, `"this"` for `this`, `super`,
  `self` and `cls`, the name for a plain receiver (`list.push()` -> `"list"`), and `"?"` for anything else.
- `reference` covers identifier/type identifier uses that are not the callee of a call or a
  declaration binding. Local parameter uses may also appear; this is a lightweight lexical index,
  not full scope/type resolution.
- `caller` is the qualified enclosing function/method path, e.g. `main`, `Greeter.greet`, or
  `Outer.method.inner`. It is omitted for module top-level code. `import` inside a function carries
  that caller.
- Targets never contain raw source expressions or line text; only sanitized identifiers and module
  specifiers are stored. Module defaults cap results at `MAX_RELATIONS_PER_FILE` (2000), keeping
  imports in preference to later call/reference entries (`project_index` raises this to 8000).

### Incremental parsing, memory, and disposal

- `AstIndex` keeps one Tree-sitter parser and a bounded LRU cache of per-path trees and their last
  text. Defaults: 32 trees, 4 MiB of cached text, 512 KiB maximum analyzed text.
- When the same path is analyzed again with changed text, a minimal UTF-16 edit range (common
  prefix/suffix, surrogate-pair safe) is applied with `tree.edit(...)`, then
  `parser.parse(newText, oldTree)` reuses the previous tree. Unchanged text reuses the tree without
  reparsing. The old tree is deleted after parsing.
- Returned arrays/objects are freshly built from the tree on each call, so callers may mutate them.
- Evicted trees, replaced trees, and all trees/languages/parser on `close()` are disposed. `close()`
  is idempotent. Calling `analyze` after `close()` rejects with an error.
- Constructor overrides are available for tests/integration: `maxCachedTrees`, `maxCacheChars`,
  `maxTextChars`, `maxChunkLines`, `maxChunkChars`, `maxChunksPerFile`, `maxRelationsPerFile`, or a
  `limits` object using the `AST_LIMITS` keys.
- `index.stats()` exposes cache/counter values useful for verification (`cachedTrees`, `cachedChars`,
  `fullParses`, `incrementalParses`, `unchangedReuses`, `edits`, `evictions`, `disposals`, `closed`).
- Text longer than `MAX_TEXT_CHARS` returns `null` (fallback path) without parsing.

## `queryGraph` (`src/code-graph.js`)

```js
import { queryGraph } from "./src/code-graph.js";

const text = queryGraph(files, "find_callers", { symbol: "helper" });
// files: [{ path, symbols, relations }, ...]
// always returns a human-readable string, including validation errors
```

`files` uses the `AstIndex` output shape. Symbols need `name`, `kind`, `line`, optional `column`,
optional `endLine`, optional `container`; relations need `kind`, `target`, `line`, optional `column`,
optional `caller`. Relations may be the old array of objects or the compact
`{ strings, tuples }` form stored by `project_index`; malformed relations are ignored without
failing the query. Inputs are sanitized defensively. No filesystem, network, or process access is used.
`buildGraph(files)` builds the reusable graph and `queryGraphOnGraph(graph, tool, args)` answers
queries against it; `project_index` caches that graph on the connection's session.

### Tools

| tool | required args | behavior |
| --- | --- | --- |
| `find_references` | `symbol`, optional `path` | Lists matching definitions and all call/reference sites targeting the symbol, grouped by file and caller. `path` narrows ambiguous definitions to that file. |
| `find_callers` | `symbol`, optional `path` | Lists matching definitions and call sites only, grouped by file and caller. |
| `find_dependencies` | `path` or `symbol` | Lists import relations for the file (or defining file(s) of a symbol), resolving local imports, one line per importer with local, external and unresolved imports. A printed location in either argument means its file. `depth` (default `1`) enables transitive file dependencies. (MCP tool requires `path` or `symbol` and bounds `depth` to 1–8.) |
| `impact_analysis` | `symbol` or `path` | Symbol mode follows reverse call/reference edges transitively through callers, grouped by file and caller. Path-only mode follows reverse local-import edges transitively, one line per importer. Both are depth-bounded and cycle-safe. (MCP bounds `depth` to 1–8, default 3.) |

Arguments:

- `symbol`: name or qualified name (`greet`, `Greeter.greet`, `Outer.Inner.method`).
- `path`: project-relative path; normalized (`\` to `/`, `./`, duplicate slashes). For symbol
  queries it disambiguates definitions by file; for dependency/impact path queries it is the target.
- `limit`: positive integer result-line cap (module default 25, max 200; MCP bounds to 1–50).
- `depth`: non-negative integer hop cap (module default 10 for impact, 1 for dependencies, max 50;
  MCP bounds to 1–8). `depth: 0` returns no dependents.

### Import resolution

Resolution is purely against the supplied `files` paths:

- JavaScript/TypeScript relative imports (`./`, `../`) are resolved with extension substitution
  (e.g. `./utils.js` -> `src/utils.ts`), extensionless lookup across
  `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`, and directory `index.*` files.
- Python relative imports (`.util`, `..pkg.mod`) resolve from the importer's directory according to
  leading-dot count; absolute imports try the workspace root then the importer directory, with
  `.py`, `.pyi`, and `__init__.py`/`__init__.pyi` candidates.
- Unresolved relative/leading-dot imports are labeled `unresolved local`; unresolved bare imports
  are labeled `external`.
- Bare workspace-root paths that match a supplied file also resolve; package aliases/tsconfig paths
  are not interpreted.

### Output format and disambiguation

- Headers name the tool, symbol and total result count when nonzero, for example
  `find_callers helper: 2 calls` or `find_references helper: 2 references`.
- Definition lines use `def path:line kind`; when there is more than one definition, the
  qualified name is appended so it can be disambiguated (for example
  `def src/a.js:10 method WorkerPool.run`).
- Results are grouped by file. Each file heading is followed by indented caller lines:
  `  <line>[,<line>...] [flags] <caller>`. Several sites in one caller share a line
  (`  1301,1310 InMemorySymbolIndex.ensureFresh`). `<module>` marks top-level module code.
- Short flags appear only where needed: `ref` for a reference site, `dN` for an impact depth
  above 1, and `?` for an ambiguous target. When `?` appears, a trailing note explains
  `? = ambiguous target`.
- Multiple definitions with the same name produce an `ambiguous: N definitions; pass path to narrow`
  header and definition lines with qualified names for each definition. Per-site resolution uses
  the defining file, local import resolution, caller class containment, and qualified targets.
  When definitions are ambiguous or the path had no definition, resolved sites end with
  `-> Qualified@path`.
- A symbol nested inside a function or method is normally private to its file. For another file's
  use, non-nested candidates are preferred, but a nested candidate from a file the caller imports
  stays in the candidate set next to the plain ones so scoring can decide; if scoring ties, the
  result is ambiguous and lists both. If only nested candidates match and the caller imports
  none of their files, they are kept as ambiguous (`?`), listed, and never expanded. Class/function
  container names are resolved by declaration range.
- The receiver limits what a call can reach. A bare `stop()` is never a method, `this.stop()` is never a plain
  function, and `list.push()` is not a `push` function of the same file. Without a better candidate the call is
  still listed, marked `?`.
- A call on another object is also marked `?` when little more than the name speaks for it: `items.push()` for
  `Queue.push`, because built-in objects have such a method too, `this.stop()` in a file that does not import the
  class, `a.b.push()` for a plain function, or a function nested in another one. `queue.push()` is certain because
  the variable is named after the class, and `pool.refreshPool()` when only one class has that method.
- A plain reference (not a call) in a file that neither contains nor imports the candidate's file
  is also ambiguous (`?`), because it is usually a local variable with the same name.
- `impact_analysis` never expands through an ambiguous match. Ambiguous matches at depth 1 are
  listed with `?`; deeper ambiguous matches are omitted and counted in one trailing note.
- `find_dependencies` and file impact print one line per importer, listing resolved paths first,
  then `external:` and `unresolved:`, with `dN` when depth is above 1. For resolved imports only the
  line and resolved path are shown; external and unresolved imports keep the specifier. For example:
  `src/app.ts: 1 src/utils.ts, 2 src/dir/index.ts; external: 3 react; unresolved: 4 ./missing`.
  Depth 1 never adds a `depth limit 1 reached` note, whether supplied or defaulted.
- Results are deterministically sorted. Footer notes in `[agent-hub: ...]` keep the counts left
  out by limits, depth/search truncation and ambiguous omissions. Total output is capped at
  `GRAPH_LIMITS.MAX_OUTPUT_CHARS` (12000) with an `output truncated` note.

### Example

```js
const files = [
  {
    path: "src/utils.js",
    symbols: [{ name: "helper", kind: "function", line: 1, column: 17 }],
    relations: [],
  },
  {
    path: "src/app.js",
    symbols: [{ name: "main", kind: "function", line: 2, column: 17 }],
    relations: [
      { kind: "import", target: "./utils", line: 1, column: 24 },
      { kind: "call", target: "helper", caller: "main", line: 3, column: 10 },
    ],
  },
];

console.log(queryGraph(files, "find_callers", { symbol: "helper" }));
// find_callers helper: 1 call
// def src/utils.js:1 function
// src/app.js
//   3 main

console.log(queryGraph(files, "find_dependencies", { path: "src/app.js" }));
// find_dependencies src/app.js
// src/app.js: 1 src/utils.js

console.log(queryGraph(files, "impact_analysis", { symbol: "helper" }));
// impact_analysis helper
// src/app.js
//   3 main
```

## Known limitations

- Only JavaScript/JSX, TypeScript/TSX, Python and PowerShell are analyzed; other languages return
  `null` for fallback. JSX/TSX support comes from the installed grammars; Vue/Svelte/Astro
  single-file components are intentionally unsupported. The PowerShell scanner is lexical: it
  recognizes documented declaration forms and command-position calls, does not resolve modules or
  dot-sourcing, and masks calls inside strings and `$( ... )` subexpressions.
- Relations are lexical and bounded: they do not perform type inference, full scope resolution,
  path-alias reading, or cross-file symbol resolution during indexing. Member calls use the final
  member name, so unrelated `foo()`/`obj.foo()` calls can share a target name; the graph qualifies
  ambiguity with file/import/caller heuristics rather than type information.
- Import targets only record module specifiers, not imported binding names. Symbol resolution in the
  graph therefore uses target-name matching plus file/import affinity. Unresolved nested (`pseudo`)
  callers only match within their defining file during `impact_analysis` to prevent cross-file
  false positives.
- Object-literal methods are traversed for calls/references but are not emitted as declared symbols
  (matching the `extractSymbols` declaration rules). Anonymous functions/classes have no symbols;
  enclosed named declarations are still found.
- Static import detection only accepts literal string specifiers for `require`/dynamic `import`.
  Non-literal or computed imports are ignored.
- Chunk `text` includes a path/line header and overlong lines are truncated; chunks beyond the
  per-file cap (40) are omitted rather than sampled. Relation entries beyond the per-file cap (2000)
  are dropped, with imports prioritized.
- Graph queries operate only on the supplied in-memory `files` array and never refresh or read
  source files; persistence and project-index integration are owned by the caller.
- Tests for these modules can be run directly without the Node test runner child process:
  `node --test --test-isolation=none src/ast-index.test.js src/code-graph.test.js`.
