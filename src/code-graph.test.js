import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GRAPH_LIMITS, buildGraph, getSymbolContextData, queryGraph } from "./code-graph.js";
import { AstIndex } from "./ast-index.js";
import { encodeRelations } from "./search-store.js";

test("find_references and find_callers report locations, definitions and caller info", () => {
  const files = [
    {
      path: "src/utils.js",
      symbols: [{ name: "helper", kind: "function", line: 1, column: 17 }],
      relations: [],
    },
    {
      path: "src/app.js",
      symbols: [{ name: "main", kind: "function", line: 3, column: 17 }],
      relations: [
        { kind: "import", target: "./utils", line: 1, column: 20 },
        { kind: "call", target: "helper", caller: "main", line: 5, column: 10 },
        { kind: "reference", target: "helper", caller: "main", line: 6, column: 12 },
        { kind: "call", target: "helper", caller: "main", line: 8, column: 10 },
        { kind: "call", target: "helper", line: 9, column: 10 },
      ],
    },
  ];
  const references = queryGraph(files, "find_references", { symbol: "helper" });
  assert.match(references, /^find_references helper: 4 references$/m);
  assert.match(references, /^def src\/utils\.js:1 function$/m);
  assert.match(references, /^src\/app\.js$/m);
  assert.match(references, /^  5,8 main$/m);
  assert.match(references, /^  6 ref main$/m);
  assert.match(references, /^  9 <module>$/m);

  const callers = queryGraph(files, "find_callers", { symbol: "helper" });
  assert.match(callers, /^find_callers helper: 3 calls$/m);
  assert.match(callers, /^  5,8 main$/m);
  assert.match(callers, /^  9 <module>$/m);
  assert.doesNotMatch(callers, /  6 /);
  assert.match(callers, /^def src\/utils\.js:1 function$/m);

  assert.match(queryGraph(files, "find_callers", { symbol: "missing" }), /No callers found for "missing"/);
  assert.match(queryGraph(files, "find_references", { symbol: "missing" }), /No references found for "missing"/);
});

test("ambiguous symbols are qualified and path or import resolution disambiguates them", () => {
  const files = [
    {
      path: "src/a.js",
      symbols: [{ name: "run", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "call", target: "run", caller: "aMain", line: 2, column: 1 }],
    },
    {
      path: "src/b.js",
      symbols: [
        { name: "run", kind: "function", line: 1, column: 1 },
        { name: "bMain", kind: "function", line: 3, column: 1 },
      ],
      relations: [{ kind: "call", target: "run", caller: "bMain", line: 4, column: 1 }],
    },
    {
      path: "src/c.js",
      symbols: [{ name: "cMain", kind: "function", line: 1, column: 1 }],
      relations: [
        { kind: "import", target: "./a", line: 1, column: 1 },
        { kind: "call", target: "run", caller: "cMain", line: 3, column: 1 },
      ],
    },
  ];
  const all = queryGraph(files, "find_callers", { symbol: "run" });
  assert.match(all, /^find_callers run: 3 calls \(ambiguous: 2 definitions; pass path to narrow\)$/m);
  assert.match(all, /ambiguous: 2 definitions/);
  assert.match(all, /^def src\/a\.js:1 function run$/m);
  assert.match(all, /^def src\/b\.js:1 function run$/m);
  assert.match(all, /^  2 aMain -> run@src\/a\.js$/m);
  assert.match(all, /^  4 bMain -> run@src\/b\.js$/m);
  assert.match(all, /^  3 cMain -> run@src\/a\.js$/m);

  const scoped = queryGraph(files, "find_callers", { symbol: "run", path: "src/a.js" });
  assert.doesNotMatch(scoped, /src\/b\.js/);
  assert.match(scoped, /^  2 aMain$/m);
  assert.match(scoped, /^  3 cMain$/m);

  const qualifiedFiles = [
    {
      path: "src/other.js",
      symbols: [{ name: "run", kind: "function", line: 1, column: 1 }],
      relations: [],
    },
    {
      path: "src/class.js",
      symbols: [
        { name: "run", kind: "method", line: 2, column: 3, container: "Worker" },
        { name: "start", kind: "method", line: 5, column: 3, container: "Worker" },
      ],
      relations: [{ kind: "call", target: "run", caller: "Worker.start", line: 6, column: 5 }],
    },
  ];
  const qualified = queryGraph(qualifiedFiles, "find_references", { symbol: "Worker.run" });
  assert.match(qualified, /^def src\/class\.js:2 method$/m);
  assert.doesNotMatch(qualified, /def src\/other\.js/);
  assert.match(qualified, /^  6 Worker\.start$/m);
});

test("find_dependencies resolves local JS/TS and Python imports and follows depth safely", () => {
  const files = [
    {
      path: "src/utils.ts",
      symbols: [{ name: "parse", kind: "function", line: 1, column: 17 }],
      relations: [{ kind: "import", target: "./shared", line: 1, column: 1 }],
    },
    {
      path: "src/shared.ts",
      symbols: [{ name: "shared", kind: "function", line: 1, column: 1 }],
      relations: [],
    },
    {
      path: "src/dir/index.ts",
      symbols: [{ name: "dirFn", kind: "function", line: 1, column: 1 }],
      relations: [],
    },
    {
      path: "pkg/util.py",
      symbols: [{ name: "pyHelper", kind: "function", line: 1, column: 1 }],
      relations: [],
    },
    {
      path: "src/app.ts",
      symbols: [{ name: "main", kind: "function", line: 1, column: 1 }],
      relations: [
        { kind: "import", target: "./utils.js", line: 1, column: 10 },
        { kind: "import", target: "./dir", line: 2, column: 10 },
        { kind: "import", target: "react", line: 3, column: 10 },
        { kind: "import", target: "./missing", line: 4, column: 10 },
      ],
    },
    {
      path: "pkg/service.py",
      symbols: [{ name: "run", kind: "function", line: 1, column: 1 }],
      relations: [
        { kind: "import", target: ".util", line: 1, column: 1 },
        { kind: "import", target: "pkg.util", line: 2, column: 1 },
      ],
    },
    {
      path: "a.js",
      symbols: [{ name: "a", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "import", target: "./b", line: 1, column: 1 }],
    },
    {
      path: "b.js",
      symbols: [{ name: "b", kind: "function", line: 1, column: 1 }],
      relations: [
        { kind: "import", target: "./a", line: 1, column: 1 },
        { kind: "import", target: "./c", line: 2, column: 1 },
      ],
    },
    {
      path: "c.js",
      symbols: [{ name: "c", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "import", target: "./b", line: 1, column: 1 }],
    },
  ];

  const direct = queryGraph(files, "find_dependencies", { path: "src/app.ts" });
  assert.match(direct, /^src\/app\.ts: 1 src\/utils\.ts, 2 src\/dir\/index\.ts; external: 3 react; unresolved: 4 \.\/missing$/m);
  assert.doesNotMatch(direct, /src\/utils\.ts:/);
  assert.doesNotMatch(direct, /depth limit 1 reached/);
  assert.doesNotMatch(queryGraph(files, "find_dependencies", { path: "src/app.ts", depth: 1 }), /depth limit 1 reached/);

  const transitive = queryGraph(files, "find_dependencies", { path: "src/app.ts", depth: 2 });
  assert.match(transitive, /^src\/utils\.ts d2: 1 src\/shared\.ts$/m);

  const python = queryGraph(files, "find_dependencies", { path: "pkg/service.py" });
  assert.match(python, /^pkg\/service\.py: 1 pkg\/util\.py, 2 pkg\/util\.py$/m);

  const cyclic = queryGraph(files, "find_dependencies", { path: "a.js", depth: 5 });
  assert.match(cyclic, /^a\.js: 1 b\.js$/m);
  assert.match(cyclic, /^b\.js d2: 1 a\.js, 2 c\.js$/m);
  assert.match(cyclic, /^c\.js d3: 1 b\.js$/m);
  assert.ok(cyclic.length < 12000);
  assert.match(queryGraph(files, "find_dependencies", { path: "missing.js" }), /File not found in graph/);
});

test("impact_analysis is transitive, depth-bounded and cycle-safe for symbols and files", () => {
  const callChain = [
    {
      path: "f0.js",
      symbols: [{ name: "fn0", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "call", target: "fn1", caller: "fn0", line: 2, column: 1 }],
    },
    {
      path: "f1.js",
      symbols: [{ name: "fn1", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "call", target: "fn2", caller: "fn1", line: 2, column: 1 }],
    },
    {
      path: "f2.js",
      symbols: [{ name: "fn2", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "call", target: "fn3", caller: "fn2", line: 2, column: 1 }],
    },
    {
      path: "f3.js",
      symbols: [{ name: "fn3", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "call", target: "fn0", caller: "fn3", line: 2, column: 1 }],
    },
  ];
  const impact = queryGraph(callChain, "impact_analysis", { symbol: "fn3" });
  assert.match(impact, /^f2\.js\n  2 fn2$/m);
  assert.match(impact, /^f1\.js\n  2 d2 fn1$/m);
  assert.match(impact, /^f0\.js\n  2 d3 fn0$/m);
  assert.doesNotMatch(impact, /d4/);

  const shallow = queryGraph(callChain, "impact_analysis", { symbol: "fn3", depth: 1 });
  assert.match(shallow, /^f2\.js\n  2 fn2$/m);
  assert.doesNotMatch(shallow, /d2/);
  assert.match(shallow, /depth limit 1 reached/);

  const limited = queryGraph(callChain, "impact_analysis", { symbol: "fn3", limit: 1 });
  assert.match(limited, /^f2\.js\n  2 fn2$/m);
  assert.match(limited, /showing 1 of 3 impacts \(limit 1\)/);

  const importCycle = [
    {
      path: "a.js",
      symbols: [{ name: "a", kind: "function", line: 1 }],
      relations: [{ kind: "import", target: "./b", line: 1, column: 1 }],
    },
    {
      path: "b.js",
      symbols: [{ name: "b", kind: "function", line: 1 }],
      relations: [{ kind: "import", target: "./c", line: 1, column: 1 }],
    },
    {
      path: "c.js",
      symbols: [{ name: "c", kind: "function", line: 1 }],
      relations: [{ kind: "import", target: "./a", line: 1, column: 1 }],
    },
  ];
  const fileImpact = queryGraph(importCycle, "impact_analysis", { path: "c.js", depth: 10 });
  assert.match(fileImpact, /^b\.js: 1 c\.js$/m);
  assert.match(fileImpact, /^a\.js d2: 1 b\.js$/m);
  assert.doesNotMatch(fileImpact, /c\.js: 1/);
  assert.ok(fileImpact.split("\n").length <= 5);

  const shallowFileImpact = queryGraph(importCycle, "impact_analysis", { path: "c.js", depth: 1 });
  assert.match(shallowFileImpact, /^b\.js: 1 c\.js$/m);
  assert.doesNotMatch(shallowFileImpact, /depth limit 1 reached/);

  const noDepth = queryGraph(importCycle, "impact_analysis", { path: "c.js", depth: 0 });
  assert.match(noDepth, /depth 0/);
  assert.match(queryGraph(importCycle, "impact_analysis", { path: "nope.js" }), /File not found in graph/);
});

test("queryGraph caps output and handles invalid input without throwing", () => {
  const manyRelations = Array.from({ length: 300 }, (_, index) => ({
    kind: "reference",
    target: "foo",
    caller: "foo",
    line: index + 2,
    column: 1,
  }));
  const files = [{
    path: "src/many.js",
    symbols: [{ name: "foo", kind: "function", line: 1, column: 1 }],
    relations: manyRelations,
  }];
  const limited = queryGraph(files, "find_references", { symbol: "foo", limit: 3 });
  assert.match(limited, /^  2,3,4 ref foo$/m);
  assert.match(limited, /showing 3 of 300 references \(limit 3\)/);

  const longPath = `src/${"a".repeat(400)}.js`;
  const huge = [{
    path: longPath,
    symbols: [{ name: "foo", kind: "function", line: 1, column: 1 }],
    relations: Array.from({ length: 200 }, (_, index) => ({
      kind: "call",
      target: "foo",
      caller: `caller${"x".repeat(80)}${index}`,
      line: index + 2,
      column: 1,
    })),
  }];
  const capped = queryGraph(huge, "find_callers", { symbol: "foo", limit: 200 });
  assert.ok(capped.length <= GRAPH_LIMITS.MAX_OUTPUT_CHARS);
  assert.match(capped, /output truncated/);

  assert.match(queryGraph(files, "unknown_tool", {}), /unsupported tool/);
  assert.match(queryGraph("not files", "find_callers", { symbol: "foo" }), /files must be an array/);
  assert.match(queryGraph(files, "find_callers", {}), /requires args\.symbol/);
  assert.match(queryGraph(files, "find_dependencies", {}), /requires args\.path or args\.symbol/);
  assert.match(queryGraph(files, "find_callers", { symbol: "foo", limit: 0 }), /limit must be a positive integer/);
  assert.match(queryGraph(files, "impact_analysis", { symbol: "foo", depth: -1 }), /depth must be a non-negative integer/);
  assert.match(queryGraph(files, "find_callers", null), /args must be an object/);
  assert.equal(typeof queryGraph([{ path: "a.js" }, null, "bad"], "find_references", { symbol: "x" }), "string");
});

test("code-graph works with AstIndex output end-to-end and does not import filesystem or network modules", async () => {
  const source = readFileSync(new URL("./code-graph.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /node:fs|node:net|node:http|node:https|\bfetch\s*\(/);

  const index = new AstIndex();
  try {
    const utilsText = "export function helper(value) {\n  return value + 1;\n}\n";
    const appText = [
      "import { helper } from \"./utils\";",
      "export function main() {",
      "  return helper(1);",
      "}",
      "",
    ].join("\n");
    const utils = await index.analyze("src/utils.js", utilsText);
    const app = await index.analyze("src/app.js", appText);
    const files = [
      { path: "src/utils.js", ...utils },
      { path: "src/app.js", ...app },
    ];
    const callers = queryGraph(files, "find_callers", { symbol: "helper" });
    assert.match(callers, /^find_callers helper: 1 call$/m);
    assert.match(callers, /^def src\/utils\.js:1 function$/m);
    assert.match(callers, /^src\/app\.js\n  3 main$/m);
    const dependencies = queryGraph(files, "find_dependencies", { path: "src/app.js" });
    assert.match(dependencies, /^src\/app\.js: 1 src\/utils\.js$/m);
    const impact = queryGraph(files, "impact_analysis", { symbol: "helper" });
    assert.match(impact, /^src\/app\.js\n  3 main$/m);
    const references = queryGraph(files, "find_references", { symbol: "helper" });
    assert.match(references, /^src\/app\.js\n  3 main$/m);
    const pathImpact = queryGraph(files, "impact_analysis", { path: "src/utils.js" });
    assert.match(pathImpact, /^src\/app\.js: 1 src\/utils\.js$/m);
  } finally {
    index.close();
  }
});

test("impact_analysis does not jump across unrelated files via pseudo callers", () => {
  const files = [
    {
      path: "src/a.js",
      symbols: [{ name: "targetFn", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "call", target: "targetFn", caller: "localHelper.inner", line: 5, column: 3 }],
    },
    {
      path: "src/b.js",
      symbols: [{ name: "bMain", kind: "function", line: 1, column: 1 }],
      relations: [{ kind: "reference", target: "inner", caller: "bMain", line: 10, column: 5 }],
    },
  ];
  const impact = queryGraph(files, "impact_analysis", { symbol: "targetFn" });
  assert.match(impact, /^src\/a\.js\n  5 localHelper\.inner$/m);
  assert.doesNotMatch(impact, /src\/b\.js/);
});

test("nested functions are preferred only when no plain candidate matches, and stay local otherwise", () => {
  const files = [
    {
      path: "src/inner.js",
      symbols: [
        { name: "outer", kind: "function", line: 1, column: 1, endLine: 8 },
        { name: "read", kind: "function", line: 2, column: 3, endLine: 4, container: "outer" },
      ],
      relations: [{ kind: "call", target: "read", caller: "outer", line: 3, column: 5 }],
    },
    {
      path: "src/owner.js",
      symbols: [{ name: "read", kind: "function", line: 1, column: 1, endLine: 4 }],
      relations: [],
    },
    {
      path: "src/consumer.js",
      symbols: [{ name: "callIt", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "read", caller: "callIt", line: 2, column: 3 }],
    },
  ];
  for (const tool of ["find_callers", "find_references"]) {
    const out = queryGraph(files, tool, { symbol: "read" });
    assert.match(out, /^  2 callIt -> read@src\/owner\.js$/m);
    assert.match(out, /^  3 outer -> outer\.read@src\/inner\.js$/m);
  }
  const impact = queryGraph(files, "impact_analysis", { symbol: "read", path: "src/inner.js" });
  assert.match(impact, /^  3 outer$/m);
  assert.doesNotMatch(impact, /src\/consumer\.js/);

  const classFiles = [
    {
      path: "src/class.js",
      symbols: [
        { name: "Thing", kind: "class", line: 1, column: 1, endLine: 10 },
        { name: "run", kind: "method", line: 2, column: 3, container: "Thing", endLine: 4 },
        { name: "Thing", kind: "function", line: 12, column: 1, endLine: 14 },
      ],
      relations: [],
    },
    {
      path: "src/use.js",
      symbols: [{ name: "use", kind: "function", line: 1, column: 1, endLine: 4 }],
      relations: [{ kind: "call", target: "run", caller: "use", line: 2, column: 3 }],
    },
  ];
  assert.match(queryGraph(classFiles, "find_callers", { symbol: "run" }), /^src\/use\.js\n  2 use$/m);
});

test("a factory closure used from another file is listed as ambiguous, never expanded, and never hidden", () => {
  const files = [
    {
      path: "src/factory.js",
      symbols: [
        { name: "createBudget", kind: "function", line: 1, column: 1, endLine: 5 },
        { name: "reserve", kind: "function", line: 2, column: 3, endLine: 4, container: "createBudget" },
      ],
      relations: [],
    },
    {
      path: "src/use.js",
      symbols: [{ name: "spend", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "reserve", caller: "spend", line: 2, column: 3 }],
    },
    {
      path: "src/deep.js",
      symbols: [{ name: "deep", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "spend", caller: "deep", line: 2, column: 3 }],
    },
  ];
  const callers = queryGraph(files, "find_callers", { symbol: "reserve" });
  assert.match(callers, /^  2 \? spend$/m);
  assert.match(callers, /\? = ambiguous target/);
  const references = queryGraph(files, "find_references", { symbol: "reserve" });
  assert.match(references, /^  2 \? spend$/m);
  assert.match(references, /\? = ambiguous target/);
  const impact = queryGraph(files, "impact_analysis", { symbol: "reserve" });
  assert.match(impact, /^  2 \? spend$/m);
  assert.doesNotMatch(impact, /src\/deep\.js/);
  assert.match(impact, /\? = ambiguous target/);
});

test("a call resolves to the imported factory closure, and stays ambiguous when no factory is imported", () => {
  const factory = name => ({
    path: `src/${name}.js`,
    symbols: [
      { name, kind: "function", line: 1, column: 1, endLine: 8 },
      { name: "reserve", kind: "function", line: 2, column: 3, endLine: 4, container: name },
    ],
    relations: [],
  });
  const caller = (name, imports) => ({
    path: `src/${name}.js`,
    symbols: [{ name, kind: "function", line: 1, column: 1, endLine: 5 }],
    relations: [
      ...imports.map(target => ({ kind: "import", target, line: 1, column: 1 })),
      { kind: "call", target: "reserve", caller: name, line: 3, column: 3 },
    ],
  });
  const files = [factory("budget"), factory("tickets"), caller("imports", ["./budget"]), caller("unrelated", [])];
  const callers = queryGraph(files, "find_callers", { symbol: "reserve" });
  assert.match(callers, /^  3 imports -> budget\.reserve@src\/budget\.js$/m);
  assert.match(callers, /^  3 \? unrelated$/m);
});

test("an imported factory closure competes with an unrelated plain symbol and ties list both", () => {
  const files = [
    {
      path: "src/factory.js",
      symbols: [
        { name: "createStore", kind: "function", line: 1, column: 1, endLine: 8 },
        { name: "close", kind: "function", line: 2, column: 3, endLine: 4, container: "createStore" },
      ],
      relations: [],
    },
    {
      path: "src/server.js",
      symbols: [
        { name: "Server", kind: "class", line: 1, column: 1, endLine: 8 },
        { name: "close", kind: "method", line: 2, column: 3, endLine: 4, container: "Server" },
      ],
      relations: [],
    },
    {
      path: "src/use.js",
      symbols: [{ name: "use", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [
        { kind: "import", target: "./factory", line: 1, column: 1 },
        { kind: "call", target: "close", caller: "use", line: 3, column: 3 },
      ],
    },
    {
      path: "src/both.js",
      symbols: [{ name: "both", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [
        { kind: "import", target: "./factory", line: 1, column: 1 },
        { kind: "import", target: "./server", line: 2, column: 1 },
        { kind: "call", target: "close", caller: "both", line: 3, column: 3 },
      ],
    },
  ];
  const callers = queryGraph(files, "find_callers", { symbol: "close" });
  assert.match(callers, /^  3 use -> createStore\.close@src\/factory\.js$/m);
  assert.match(callers, /^  3 \? both$/m);
  assert.match(callers, /^def src\/factory\.js:2 function createStore\.close$/m);
  assert.match(callers, /^def src\/server\.js:2 method Server\.close$/m);
  assert.match(callers, /\? = ambiguous target/);
});

test("references without file or import affinity are ambiguous unless the target is local", () => {
  const files = [
    {
      path: "src/owner.js",
      symbols: [{ name: "target", kind: "function", line: 1, column: 1, endLine: 3 }],
      relations: [],
    },
    {
      path: "src/other.js",
      symbols: [{ name: "someFn", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "reference", target: "target", caller: "someFn", line: 2, column: 3 }],
    },
    {
      path: "src/deep.js",
      symbols: [{ name: "deep", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "someFn", caller: "deep", line: 2, column: 3 }],
    },
  ];
  const references = queryGraph(files, "find_references", { symbol: "target" });
  assert.match(references, /^  2 ref \? someFn$/m);
  assert.match(references, /\? = ambiguous target/);
  const impact = queryGraph(files, "impact_analysis", { symbol: "target" });
  assert.match(impact, /^  2 ref \? someFn$/m);
  assert.doesNotMatch(impact, /src\/deep\.js/);
  assert.match(impact, /\? = ambiguous target/);
});

test("impact_analysis lists depth-1 ambiguity, skips deeper ambiguity and reports the count", () => {
  const files = [
    { path: "src/a.js", symbols: [{ name: "target", kind: "function", line: 1, column: 1, endLine: 3 }], relations: [] },
    { path: "src/b.js", symbols: [{ name: "target", kind: "function", line: 1, column: 1, endLine: 3 }], relations: [] },
    {
      path: "src/c.js",
      symbols: [{ name: "ambiguousCaller", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "target", caller: "ambiguousCaller", line: 2, column: 3 }],
    },
    {
      path: "src/h.js",
      symbols: [{ name: "h", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "ambiguousCaller", caller: "h", line: 2, column: 3 }],
    },
    {
      path: "src/d.js",
      symbols: [{ name: "directCaller", kind: "function", line: 1, column: 1, endLine: 8 }],
      relations: [
        { kind: "import", target: "./a", line: 1, column: 1 },
        { kind: "call", target: "target", caller: "directCaller", line: 2, column: 3 },
      ],
    },
    { path: "src/e.js", symbols: [{ name: "directCaller", kind: "function", line: 1, column: 1, endLine: 3 }], relations: [] },
    {
      path: "src/g.js",
      symbols: [{ name: "g", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "directCaller", caller: "g", line: 2, column: 3 }],
    },
  ];
  const impact = queryGraph(files, "impact_analysis", { symbol: "target", path: "src/a.js" });
  assert.match(impact, /^src\/c\.js\n  2 \? ambiguousCaller$/m);
  assert.match(impact, /^src\/d\.js\n  2 directCaller$/m);
  assert.doesNotMatch(impact, /src\/h\.js/);
  assert.doesNotMatch(impact, /src\/g\.js/);
  assert.match(impact, /1 ambiguous match left out/);
  assert.match(impact, /\? = ambiguous target/);
});

test("compact relations match the old array form and malformed relations are tolerated", () => {
  const files = [
    {
      path: "src/utils.js",
      symbols: [{ name: "helper", kind: "function", line: 1, column: 1, endLine: 3 }],
      relations: [],
    },
    {
      path: "src/app.js",
      symbols: [{ name: "main", kind: "function", line: 2, column: 1, endLine: 6 }],
      relations: [
        { kind: "import", target: "./utils", line: 1, column: 1 },
        { kind: "call", target: "helper", caller: "main", line: 3, column: 5 },
        { kind: "reference", target: "helper", caller: "main", line: 4, column: 7 },
      ],
    },
  ];
  const compact = files.map(file => ({ ...file, relations: encodeRelations(file.relations) }));
  for (const [tool, args] of [
    ["find_callers", { symbol: "helper" }],
    ["find_references", { symbol: "helper" }],
    ["find_dependencies", { path: "src/app.js" }],
    ["impact_analysis", { symbol: "helper" }],
  ]) {
    assert.equal(queryGraph(compact, tool, args), queryGraph(files, tool, args), tool);
  }
  const malformed = [{
    path: "src/a.js",
    symbols: [{ name: "foo", kind: "function", line: 1, column: 1 }],
    relations: { strings: ["call", "foo"], tuples: [0, 1, -1, 2, 0, 0, 99, -1, 3, 0] },
  }];
  assert.match(queryGraph(malformed, "find_callers", { symbol: "foo" }), /^src\/a\.js\n  2 <module>$/m);
  assert.equal(typeof queryGraph([{ path: "x.js", symbols: {}, relations: "bad" }], "find_references", { symbol: "x" }), "string");
});

test("addresses select exact declaration among same-named functions and skip_tests filters test sites", () => {
  const files = [
    {
      path: "src/a.js",
      symbols: [
        { name: "outer1", kind: "function", line: 1, column: 1, endLine: 6 },
        { name: "dup", kind: "function", line: 2, column: 3, endLine: 4 },
        { name: "outer2", kind: "function", line: 10, column: 1, endLine: 16 },
        { name: "dup", kind: "function", line: 12, column: 3, endLine: 14 },
      ],
      relations: [
        { kind: "call", target: "dup", caller: "outer1", line: 5, column: 3 },
      ],
    },
    {
      path: "src/a.test.js",
      symbols: [{ name: "testDup", kind: "function", line: 1, column: 1, endLine: 5 }],
      relations: [{ kind: "call", target: "dup", caller: "testDup", line: 3, column: 3 }],
    },
  ];
  const second = queryGraph(files, "find_callers", { symbol: "src/a.js:12", skip_tests: true });
  assert.match(second, /def src\/a\.js:12 function/);
  assert.doesNotMatch(second, /src\/a\.js:2/);
  assert.doesNotMatch(second, /a\.test\.js/);

  const withTests = queryGraph(files, "find_callers", { symbol: "src/a.js:2" });
  assert.match(withTests, /src\/a\.test\.js/);

  const disagree = queryGraph(files, "find_callers", { symbol: "src/a.js:2", path: "src/b.js" });
  assert.match(disagree, /disagrees with path/);

  const noDecl = queryGraph(files, "find_callers", { symbol: "src/a.js:8" });
  assert.match(noDecl, /file_outline/);

  const close = queryGraph(files, "find_callers", { symbol: "outer" });
  assert.match(close, /Did you mean: outer1 \(src\/a\.js:1-6\)/);
});

test("a call on an unknown object is certain only when more than the name speaks for it", async () => {
  const sources = {
    "src/queue.js": ["export class Queue {", "  put(x) { this.items.push(x); }", "  push(x) { return x; }", "  log() {}", "}", "export function feed(jobQueue) { jobQueue.push(1); }", "export function fillArray(arr) { arr.push(2); console.log(3); }"],
    "src/worker.js": ["export class Worker {", "  push(x) { return x; }", "  stop() { return 1; }", "  refreshPool() { return 2; }", "}", "export function helper() {}"],
    "src/unrelated.js": ["export function fill(items, pool) {", "  items.push(1);", "  pool.refreshPool();", "}", "class Other {", "  run() { this.stop(); }", "}"],
    "src/linked.js": ["import { Worker } from './worker.js';", "export function use() {", "  const worker = new Worker();", "  worker.push(1);", "}"],
    "src/list.js": ["function push(x) { return x; }", "export function helper2() {}", "export function formatAll(x) { return push(x); }", "export function deep(state) { state.items.push(1); }"],
    "src/uses-list.js": ["import * as list from './list.js';", "export function viaModule(arr) {", "  arr.push(1);", "  return list.formatAll(1);", "}"],
    "src/space.ts": ["namespace Utils {", "  export function parse(s: string) { return s; }", "  export function run(s: string) { return parse(s); }", "}"],
  };
  const ast = new AstIndex();
  const files = [];
  for (const [filePath, lines] of Object.entries(sources)) {
    files.push({ path: filePath, ...await ast.analyze(filePath, lines.join("\n")) });
  }
  await ast.close();
  const callers = symbol => queryGraph(files, "find_callers", { symbol });

  assert.match(callers("Worker.push"), /^  2 \? fill$/m);
  assert.match(callers("Worker.push"), /^  4 use$/m);
  assert.match(callers("Queue.push"), /^  2 \? Queue\.put$/m);
  assert.match(callers("Queue.push"), /^  6 feed$/m);
  assert.match(callers("Queue.push"), /^  7 \? fillArray$/m);
  assert.match(callers("Queue.log"), /^  7 \? fillArray$/m);
  assert.match(callers("Worker.refreshPool"), /^  3 fill$/m); // no built-in object has this method
  assert.match(callers("Worker.stop"), /^  6 \? Other\.run$/m);
  assert.match(callers("src/list.js:1"), /^  4 \? deep$/m);
  assert.match(callers("src/list.js:1"), /^  3 \? viaModule$/m);
  assert.match(callers("src/list.js:1"), /^  3 formatAll$/m);
  assert.match(callers("formatAll"), /^  4 viaModule$/m);
  assert.match(callers("Utils.parse"), /^  3 Utils\.run$/m);
});

test("the receiver of a call decides which same-named declarations it can reach, also after storage", async () => {
  const sources = {
    "src/list.js": [
      "function push(x) { return x; }",
      "export function fill(list) {",
      "  list.push(1);",
      "  return push(2);",
      "}",
    ],
    "src/worker.js": [
      "export class Worker {",
      "  run() { return this.stop(); }",
      "  stop() { return 1; }",
      "}",
      "export function stop() { return 2; }",
      "export function halt(worker) { worker.stop(); return stop(); }",
    ],
    "src/collect.js": [
      "export function collect(rows) {",
      "  const seen = new Set();",
      "  const add = row => seen.add(row);",
      "  rows.forEach(row => add(row));",
      "  return seen;",
      "}",
    ],
  };
  const ast = new AstIndex();
  const files = [];
  for (const [filePath, lines] of Object.entries(sources)) {
    const { symbols, relations } = await ast.analyze(filePath, lines.join("\n"));
    files.push({ path: filePath, symbols, relations: JSON.parse(JSON.stringify(encodeRelations(relations))) });
  }
  await ast.close();

  const push = queryGraph(files, "find_callers", { symbol: "push" });
  assert.match(push, /^  4 fill$/m);
  assert.match(push, /^  3 \? fill$/m);

  const method = queryGraph(files, "find_callers", { symbol: "Worker.stop" });
  assert.match(method, /^  2 Worker\.run$/m);
  const plain = queryGraph(files, "find_callers", { symbol: "src/worker.js:5" });
  assert.match(plain, /^  6 halt$/m);
  assert.doesNotMatch(plain, /Worker\.run/);

  const add = queryGraph(files, "find_callers", { symbol: "collect.add" });
  assert.match(add, /^  4 collect$/m);
  assert.match(add, /^  3 \? collect\.add$/m);
});

test("symbol_context reports a missing declaration instead of a missing symbol string", () => {
  const graph = buildGraph([{
    path: "src/a.js",
    symbols: [{ name: "later", kind: "function", line: 5, column: 1, endLine: 7 }],
    relations: [],
  }]);
  const result = getSymbolContextData(graph, "src/a.js:1");
  assert.match(result.error, /^No declaration found at src\/a\.js:1\. Try file_outline/);
  assert.doesNotMatch(result.error, /non-empty string/);
  assert.match(getSymbolContextData(graph, "").error, /symbol must be a non-empty string/);
});

test("comment locations resolve to the declaration below in graph queries and symbol_context", () => {
  const lines = [
    "// entry points",
    "// second line",
    "function check() { return 1; }",
    "",
    "function caller() { return check(); }",
  ];
  const files = [{
    path: "src/a.js",
    symbols: [
      { name: "check", kind: "function", line: 3, column: 1, endLine: 3 },
      { name: "caller", kind: "function", line: 5, column: 1, endLine: 5 },
    ],
    relations: [
      { kind: "call", target: "check", caller: "caller", line: 5, column: 28 },
      { kind: "reference", target: "check", caller: "caller", line: 5, column: 28 },
    ],
  }];
  const readLines = relPath => relPath === "src/a.js" ? lines : null;
  for (const tool of ["find_callers", "find_references"]) {
    const out = queryGraph(files, tool, { symbol: "src/a.js:1-2" }, readLines);
    assert.match(out, /^def src\/a\.js:3 function/m, tool);
    assert.match(out, /^src\/a\.js$/m, tool);
  }
  const impact = queryGraph(files, "impact_analysis", { symbol: "src/a.js:1-2" }, readLines);
  assert.match(impact, /^impact_analysis check in src\/a\.js$/m);
  assert.match(impact, /^src\/a\.js$/m);
  assert.match(queryGraph(files, "find_callers", { symbol: "src/a.js:1-2" }), /No declaration found/);
  const context = getSymbolContextData(buildGraph(files), "src/a.js:1-2", null, readLines);
  assert.equal(context.target?.name, "check");
});

test("find_dependencies accepts a location in path or symbol, even away from a declaration", () => {
  const files = [
    {
      path: "src/app.ts",
      symbols: [{ name: "main", kind: "function", line: 2, column: 1, endLine: 4 }],
      relations: [{ kind: "import", target: "./utils", line: 1, column: 1 }],
    },
    {
      path: "src/utils.ts",
      symbols: [{ name: "parse", kind: "function", line: 1, column: 1, endLine: 2 }],
      relations: [],
    },
  ];
  for (const args of [{ path: "src/app.ts:4" }, { symbol: "src/app.ts:4" }, { symbol: "main" }]) {
    const out = queryGraph(files, "find_dependencies", args);
    assert.match(out, /^src\/app\.ts: 1 src\/utils\.ts$/m, JSON.stringify(args));
  }
});

test("find_dependencies checks address path agreement and names unknown location files", () => {
  const files = [
    {
      path: "src/a.ts",
      symbols: [],
      relations: [{ kind: "import", target: "./utils", line: 1, column: 1 }],
    },
    { path: "src/b.ts", symbols: [], relations: [] },
    { path: "src/utils.ts", symbols: [], relations: [] },
  ];
  const disagree = queryGraph(files, "find_dependencies", { path: "src/a.ts", symbol: "src/b.ts:10" });
  assert.match(disagree, /disagrees with path/);
  assert.doesNotMatch(disagree, /^src\/a\.ts/m);
  const disagreeMissing = queryGraph(files, "find_dependencies", { path: "src/missing.ts", symbol: "src/b.ts:10" });
  assert.match(disagreeMissing, /disagrees with path/);
  assert.doesNotMatch(disagreeMissing, /^find_dependencies src\/b\.ts/m);
  assert.equal(
    queryGraph(files, "find_dependencies", { symbol: "src/missing.ts:10" }),
    "File not found in graph: src/missing.ts.",
  );
  assert.equal(
    queryGraph(files, "find_dependencies", { path: "src/missing.ts:10" }),
    "File not found in graph: src/missing.ts.",
  );
});

test("unresolved graph targets with sites say they are not indexed declarations", () => {
  const files = [{
    path: "src/a.js",
    symbols: [{ name: "run", kind: "function", line: 1, column: 1, endLine: 5 }],
    relations: [
      { kind: "call", target: "reportMessage", caller: "run", line: 2, column: 3 },
      { kind: "reference", target: "reportMessage", caller: "run", line: 3, column: 3 },
    ],
  }];
  for (const tool of ["find_callers", "find_references", "impact_analysis"]) {
    const out = queryGraph(files, tool, { symbol: "reportMessage" });
    assert.match(out, /\(not an indexed declaration: a local variable, parameter or external name\)/, tool);
  }
  const missing = queryGraph(files, "find_callers", { symbol: "absentName" });
  assert.match(missing, /\(no definition found\)/);
  assert.doesNotMatch(missing, /not an indexed declaration/);
});

test("scripts are linked through the files they load, and a shell call reaches only scripts that run together", () => {
  const fn = (name, line = 1) => ({ name, kind: "function", line, column: 1, startLine: line, endLine: line + 1 });
  const call = (target, line = 9) => ({ kind: "call", target, line, column: 1 });
  const load = (target) => ({ kind: "import", target, line: 1, column: 1 });
  const files = [
    { path: "bin/main.sh", symbols: [fn("usage")], relations: [load('$(cd "$(dirname "$0")" && pwd)/../lib/log.sh'), load("${BASH_SOURCE%/*}/build.sh"), call("log"), call("usage", 10), call("grep", 11), call("deploy", 12)] },
    { path: "bin/build.sh", symbols: [fn("build"), fn("usage", 4)], relations: [call("log"), call("usage", 10)] },
    { path: "lib/log.sh", symbols: [fn("log"), fn("usage", 4)], relations: [load("lib/colour.sh"), load("$1/none.sh")] },
    { path: "lib/colour.sh", symbols: [fn("red")], relations: [call("build")] },
    { path: "other.sh", symbols: [fn("deploy")], relations: [call("build"), call("log", 10)] },
    { path: "web/app.js", symbols: [fn("grep"), fn("log", 4)], relations: [{ ...call("build"), via: "" }] },
    { path: "tools/Run.ps1", symbols: [], relations: [load("$PSScriptRoot\\lib\\Common.ps1"), load("./Mod"), load("./Named.psd1"), load("Pester"), call("Get-It")] },
    { path: "tools/lib/Common.ps1", symbols: [fn("Get-It")], relations: [] },
    { path: "tools/Mod/Mod.psm1", symbols: [], relations: [] },
    { path: "tools/Named.psm1", symbols: [], relations: [] },
  ];
  const graph = buildGraph(files);
  const imports = (path) => [...graph.importedPathsByFile.get(path)].sort();
  assert.deepEqual(imports("bin/main.sh"), ["bin/build.sh", "lib/log.sh"]);
  assert.deepEqual(imports("lib/log.sh"), ["lib/colour.sh"], "a path from the folder of the project");
  assert.deepEqual(imports("tools/Run.ps1"), ["tools/Mod/Mod.psm1", "tools/Named.psm1", "tools/lib/Common.ps1"]);
  assert.match(queryGraph(files, "find_dependencies", { path: "lib/log.sh" }), /\$1\/none\.sh/);
  assert.match(queryGraph(files, "find_dependencies", { path: "tools/Run.ps1" }), /external: 1 Pester/);

  const callers = (symbol, path) => {
    const [text, at] = [queryGraph(files, "find_callers", { symbol, path }), []];
    let file;
    for (const line of text.split("\n")) {
      if (/^[\w/]+\.\w+$/.test(line)) file = line;
      const number = /^ +(\d+) /.exec(line)?.[1];
      if (number) at.push(`${file}:${number}`);
    }
    return at;
  };
  assert.deepEqual(callers("log", "lib/log.sh"), ["bin/build.sh:9", "bin/main.sh:9"], "build.sh gets it from main.sh");
  assert.deepEqual(callers("log", "web/app.js"), []);
  assert.deepEqual(callers("grep", "web/app.js"), [], "a program");
  assert.deepEqual(callers("deploy", "other.sh"), [], "no script loads both");
  assert.deepEqual(callers("build", "bin/build.sh"), ["lib/colour.sh:9"]);
  assert.deepEqual(callers("usage", "bin/main.sh"), ["bin/main.sh:10"]);
  assert.deepEqual(callers("Get-It", "tools/lib/Common.ps1"), ["tools/Run.ps1:9"]);
});
