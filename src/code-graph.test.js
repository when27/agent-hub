import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GRAPH_LIMITS, queryGraph } from "./code-graph.js";
import { AstIndex } from "./ast-index.js";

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
      ],
    },
  ];
  const references = queryGraph(files, "find_references", { symbol: "helper" });
  assert.match(references, /find_references helper/);
  assert.match(references, /src\/utils\.js:1:17 definition function helper/);
  assert.match(references, /src\/app\.js:5:10 call helper caller main/);
  assert.match(references, /src\/app\.js:6:12 reference helper caller main/);
  assert.match(references, /src\/app\.js:3:17/);

  const callers = queryGraph(files, "find_callers", { symbol: "helper" });
  assert.match(callers, /src\/app\.js:5:10 call helper caller main/);
  assert.doesNotMatch(callers, /src\/app\.js:6:12 reference helper/);
  assert.match(callers, /src\/utils\.js:1:17 definition function helper/);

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
  assert.match(all, /ambiguous: 2 definitions/);
  assert.match(all, /src\/a\.js:1:1 definition function run/);
  assert.match(all, /src\/b\.js:1:1 definition function run/);
  assert.match(all, /src\/a\.js:2:1 call run caller aMain \[target run@src\/a\.js\]/);
  assert.match(all, /src\/b\.js:4:1 call run caller bMain .*\[target run@src\/b\.js\]/);
  assert.match(all, /src\/c\.js:3:1 call run caller cMain .*\[target run@src\/a\.js\]/);

  const scoped = queryGraph(files, "find_callers", { symbol: "run", path: "src/a.js" });
  assert.doesNotMatch(scoped, /src\/b\.js:4:1/);
  assert.match(scoped, /src\/a\.js:2:1 call run caller aMain/);
  assert.match(scoped, /src\/c\.js:3:1 call run caller cMain/);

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
  assert.match(qualified, /definition method Worker\.run/);
  assert.doesNotMatch(qualified, /src\/other\.js:1:1 definition/);
  assert.match(qualified, /src\/class\.js:6:5 call run caller Worker\.start/);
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
  assert.match(direct, /src\/app\.ts:1:10 import \.\/utils\.js -> src\/utils\.ts \(depth 1\)/);
  assert.match(direct, /src\/app\.ts:2:10 import \.\/dir -> src\/dir\/index\.ts \(depth 1\)/);
  assert.match(direct, /src\/app\.ts:3:10 import react \(external, depth 1\)/);
  assert.match(direct, /src\/app\.ts:4:10 import \.\/missing \(unresolved local, depth 1\)/);
  assert.doesNotMatch(direct, /src\/utils\.ts:1:1 import \.\/shared/);

  const transitive = queryGraph(files, "find_dependencies", { path: "src/app.ts", depth: 2 });
  assert.match(transitive, /src\/utils\.ts:1:1 import \.\/shared -> src\/shared\.ts \(depth 2\)/);

  const python = queryGraph(files, "find_dependencies", { path: "pkg/service.py" });
  assert.match(python, /pkg\/service\.py:1:1 import \.util -> pkg\/util\.py \(depth 1\)/);
  assert.match(python, /pkg\/service\.py:2:1 import pkg\.util -> pkg\/util\.py \(depth 1\)/);

  const cyclic = queryGraph(files, "find_dependencies", { path: "a.js", depth: 5 });
  assert.match(cyclic, /a\.js:1:1 import \.\/b -> b\.js \(depth 1\)/);
  assert.match(cyclic, /b\.js:2:1 import \.\/c -> c\.js \(depth 2\)/);
  assert.match(cyclic, /c\.js:1:1 import \.\/b -> b\.js \(depth 3\)/);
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
  assert.match(impact, /f2\.js:2:1 call fn3 caller fn2 .*\[impacted depth 1\]/);
  assert.match(impact, /f1\.js:2:1 call fn2 caller fn1 .*\[impacted depth 2\]/);
  assert.match(impact, /f0\.js:2:1 call fn1 caller fn0 .*\[impacted depth 3\]/);
  assert.doesNotMatch(impact, /impacted depth 4/);

  const shallow = queryGraph(callChain, "impact_analysis", { symbol: "fn3", depth: 1 });
  assert.match(shallow, /\[impacted depth 1\]/);
  assert.doesNotMatch(shallow, /\[impacted depth 2\]/);
  assert.match(shallow, /depth limit 1 reached/);

  const limited = queryGraph(callChain, "impact_analysis", { symbol: "fn3", limit: 1 });
  assert.match(limited, /\[impacted depth 1\]/);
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
  assert.match(fileImpact, /b\.js:1:1 import \.\/c -> c\.js \[impacted file b\.js depth 1\]/);
  assert.match(fileImpact, /a\.js:1:1 import \.\/b -> b\.js \[impacted file a\.js depth 2\]/);
  assert.doesNotMatch(fileImpact, /impacted file c\.js/);
  assert.ok(fileImpact.split("\n").length <= 5);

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
  const referenceLines = limited.split("\n").filter((line) => / reference foo /.test(line));
  assert.equal(referenceLines.length, 3);
  assert.match(limited, /showing 3 of 300 references \(limit 3\)/);

  const longPath = `src/${"a".repeat(400)}.js`;
  const huge = [{
    path: longPath,
    symbols: [{ name: "foo", kind: "function", line: 1, column: 1 }],
    relations: Array.from({ length: 200 }, (_, index) => ({
      kind: "call",
      target: "foo",
      caller: "foo",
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
    assert.match(callers, /src\/app\.js:3:10 call helper caller main \(src\/app\.js:2:17\)/);
    const dependencies = queryGraph(files, "find_dependencies", { path: "src/app.js" });
    assert.match(dependencies, /src\/app\.js:1:24 import \.\/utils -> src\/utils\.js \(depth 1\)/);
    const impact = queryGraph(files, "impact_analysis", { symbol: "helper" });
    assert.match(impact, /src\/app\.js:3:10 call helper caller main .*\[impacted depth 1\]/);
    const references = queryGraph(files, "find_references", { symbol: "helper" });
    assert.match(references, /src\/app\.js:3:10 call helper caller main/);
    const pathImpact = queryGraph(files, "impact_analysis", { path: "src/utils.js" });
    assert.match(pathImpact, /src\/app\.js:1:24 import \.\/utils -> src\/utils\.js \[impacted file src\/app\.js depth 1\]/);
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
  assert.match(impact, /src\/a\.js:5:3 call targetFn caller localHelper\.inner \[impacted depth 1\]/);
  assert.doesNotMatch(impact, /src\/b\.js/);
});
