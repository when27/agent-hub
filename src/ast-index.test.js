import test from "node:test";
import assert from "node:assert/strict";
import { AST_LIMITS, AstIndex, astLanguageForPath } from "./ast-index.js";

function assertRelationShape(relations) {
  const allowedKinds = new Set(["import", "call", "reference"]);
  for (const relation of relations) {
    assert.ok(allowedKinds.has(relation.kind), `bad relation kind: ${relation.kind}`);
    assert.equal(typeof relation.target, "string");
    assert.ok(relation.target.length > 0 && relation.target.length <= AST_LIMITS.MAX_IMPORT_TARGET_LENGTH);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(relation.target));
    if (relation.caller !== undefined) {
      assert.equal(typeof relation.caller, "string");
      assert.ok(relation.caller.length > 0 && relation.caller.length <= AST_LIMITS.MAX_CALLER_LENGTH);
      assert.ok(!/[\u0000-\u001f\u007f]/.test(relation.caller));
    }
    assert.ok(Number.isInteger(relation.line) && relation.line >= 1);
    assert.ok(Number.isInteger(relation.column) && relation.column >= 1);
    assert.equal(typeof relation.via, relation.kind === "call" ? "string" : "undefined");
    for (const key of Object.keys(relation)) {
      assert.ok(["kind", "target", "via", "caller", "line", "column"].includes(key), `unexpected relation key: ${key}`);
    }
  }
}

for (const native of ["0", "1"])
test(`shell scripts are cut by function and link the calls to them, with AGENT_HUB_NATIVE=${native}`, async (t) => {
  const before = process.env.AGENT_HUB_NATIVE;
  process.env.AGENT_HUB_NATIVE = native;
  t.after(() => { if (before === undefined) delete process.env.AGENT_HUB_NATIVE; else process.env.AGENT_HUB_NATIVE = before; });
  const index = new AstIndex();
  t.after(() => index.close());
  const script = [
    "#!/bin/sh",
    "greet() {",
    '  echo "hi $(name_of "$1") }"', // the bracket in the text does not end the function
    "}",
    "function name_of { printf '%s' \"$1\"; }",
    "cat <<END",
    "fake() { greet; }",
    "END",
    "greet you",
    "# greet nobody",
    "if greet me; then echo greet; fi",
  ].join("\n");
  const describe = (result) => result && {
    symbols: result.symbols.map((symbol) => [symbol.name, symbol.kind, symbol.startLine, symbol.endLine]),
    calls: result.relations.map((relation) => [relation.kind, relation.caller, relation.target, relation.line]),
    chunks: result.chunks.map((chunk) => chunk.symbolName ?? null),
  };
  const expected = {
    symbols: [["greet", "function", 2, 4], ["name_of", "function", 5, 5]],
    calls: [["call", "greet", "name_of", 3], ["call", undefined, "greet", 9], ["call", undefined, "greet", 11]],
    chunks: [null, "greet", "name_of", null],
  };
  for (const name of ["a.sh", "b.bash", "c.zsh"]) assert.deepEqual(describe(await index.analyze(name, script)), expected, name);

  // Changing a script again and again gives the same answer as reading it for the first time.
  let text = script;
  for (const [from, to] of [["greet you", "greet you; name_of x"], ["hi ", "hello\n  "], ["function name_of", "name_of()"], ["<<END", "<<'END'"]]) {
    text = text.replace(from, to);
    const other = new AstIndex();
    const fresh = await other.analyze("a.sh", text);
    other.close();
    assert.deepEqual(await index.analyze("a.sh", text), fresh);
    assert.equal(fresh.symbols.length, 2);
  }

  // One batch with other languages keeps every answer in its place.
  const mixed = [
    { relPath: "one.sh", text: script }, { relPath: "two.js", text: "export function two() {}\n" },
    { relPath: "README.md", text: "# greet\n" }, { relPath: "three.sh", text: "three() { :; }\n" },
  ];
  const named = (results) => results.map((result) => result?.symbols.map((symbol) => symbol.name) ?? null);
  assert.deepEqual(named(await index.analyzeBatch(mixed)), [["greet", "name_of"], ["two"], null, ["three"]]);
  const full = await index.analyzeBatchFull(mixed.map((item) => ({ ...item, parseAst: true, lineSymbols: true, passages: true })));
  assert.deepEqual(named(full.map((result) => result.ast)), [["greet", "name_of"], ["two"], null, ["three"]]);
  for (const result of full) assert.ok(result.passages.length > 0);

  // In a script that the grammar cannot read, the functions are found by their lines.
  const unread = 'broken() {\n  echo "no end\n}\nnext() {\n  greet\n}\nnext\n';
  const read = await index.analyze("broken.sh", unread);
  assert.deepEqual(describe(read).symbols, [["broken", "function", 1, 3], ["next", "function", 4, 6]]);
  assert.deepEqual(describe(read).chunks, ["broken", "next", null]);
  assert.deepEqual(Object.keys(read.symbols[0]), Object.keys((await index.analyze("a.sh", script)).symbols[0]));
  const [lines] = await index.analyzeBatchFull([{ relPath: "broken.sh", text: unread, parseAst: true, lineSymbols: true, passages: true }]);
  assert.deepEqual(lines.symbols.map((symbol) => symbol.name), ["broken", "next"]);
  assert.ok(lines.passages.length > 0);
});

test("a shell script names the files it loads, and then keeps commands that could be functions of theirs", async (t) => {
  const index = new AstIndex();
  t.after(() => index.close());
  const relationsOf = async (...lines) => (await index.analyze("a.sh", lines.join("\n"))).relations.filter(({ target }) => target !== "dirname").map(({ kind, target, caller, line }) => [kind, target, caller, line]);
  assert.deepEqual(await relationsOf(
    ". ./plain.sh",
    'source "$DIR/quoted.sh"',
    '. "$(dirname "$0")/lib/of-script.sh" --quiet',
    'source "${BASH_SOURCE%/*}"/half-quoted.sh',
    "load() { . inner.sh; }",
    'source "$1"; . $FILE; source ./*.sh; . ; source',
  ), [
    ["import", "./plain.sh", undefined, 1], ["import", "$DIR/quoted.sh", undefined, 2], ["import", '$(dirname "$0")/lib/of-script.sh', undefined, 3],
    ["import", "${BASH_SOURCE%/*}/half-quoted.sh", undefined, 4], ["import", "inner.sh", "load", 5],
  ]);
  assert.deepEqual(await relationsOf(". ./lib.sh", "log hi", "/bin/echo x", "$RUN y"), [["import", "./lib.sh", undefined, 1], ["call", "log", undefined, 2]]);
  assert.deepEqual(await relationsOf("log hi"), []);
});

test("unsupported paths return null and language mapping covers JS/TS/TSX/Python/PowerShell/shell", async () => {
  const index = new AstIndex();
  try {
    assert.equal(astLanguageForPath("src/app.js"), "javascript");
    assert.equal(astLanguageForPath("src/app.mjs"), "javascript");
    assert.equal(astLanguageForPath("src/app.tsx"), "tsx");
    assert.equal(astLanguageForPath("src/app.ts"), "typescript");
    assert.equal(astLanguageForPath("pkg/service.py"), "python");
    assert.equal(astLanguageForPath("tools/build.ps1"), "powershell");
    assert.equal(astLanguageForPath("tools/module.psm1"), "powershell");
    assert.equal(astLanguageForPath("tools/build.sh"), "bash");
    assert.equal(astLanguageForPath("README.md"), null);
    assert.equal(await index.analyze("README.md", "export function notCode() {}"), null);
    assert.equal(await index.analyze("main.go", "func main() {}"), null);
    const empty = await index.analyze("src/empty.ts", "");
    assert.deepEqual(empty, { symbols: [], chunks: [], relations: [] });
  } finally {
    index.close();
  }
});

test("PowerShell files analyze without a Tree-sitter grammar or WASM loading", async () => {
  const index = new AstIndex();
  try {
    const result = await index.analyze("tools/mod.psm1", "function Get-Thing {\n  return 1\n}\n");
    assert.deepEqual(result.symbols, [
      { name: "Get-Thing", kind: "function", line: 1, column: 10, startLine: 1, endLine: 3 },
    ]);
    assert.deepEqual(result.chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.symbolName]), [
      [1, 3, "Get-Thing"],
    ]);
    assert.match(result.chunks[0].text, /return 1/);
    assert.deepEqual(result.relations, []);
    const stats = index.stats();
    assert.equal(stats.languages, 0);
    assert.equal(stats.parses, 0);
    assert.equal(stats.cachedTrees, 0);
    assert.equal(stats.cachedChars, 0);

    const tiny = new AstIndex({ maxTextChars: 10 });
    try {
      assert.equal(await tiny.analyze("tools/build.ps1", "function Get-Thing {}"), null);
      assert.equal(tiny.stats().parses, 0);
      assert.equal(tiny.stats().languages, 0);
    } finally {
      tiny.close();
    }
  } finally {
    index.close();
  }
});

test("TypeScript/TSX symbols handle generics, multiline declarations, nested methods and exact ranges", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "@sealed",
      "export class Outer<T extends Base = Base> {",
      "  @dec",
      "  async method<U>(arg: U, opt?: Options): Promise<Result<U>> {",
      "    function inner(label: string): string {",
      "      return helper<U>(arg);",
      "    }",
      "    return inner('x');",
      "  }",
      "  arrow: Handler = (x: T) => other(x);",
      "}",
      "export function multiline<T>(",
      "  first: T,",
      "  second: T,",
      "): Promise<T> {",
      "  return Promise.resolve(first);",
      "}",
      "",
    ].join("\n");
    const result = await index.analyze("src/app.ts", text);
    const outer = result.symbols.find((symbol) => symbol.name === "Outer");
    assert.deepEqual(outer, {
      name: "Outer",
      kind: "class",
      line: 2,
      column: 14,
      startLine: 1,
      endLine: 11,
    });
    const method = result.symbols.find((symbol) => symbol.name === "method");
    assert.equal(method.kind, "method");
    assert.equal(method.container, "Outer");
    assert.equal(method.line, 4);
    assert.equal(method.column, 9);
    assert.equal(method.startLine, 3);
    assert.equal(method.endLine, 9);
    assert.equal(result.symbols.filter((symbol) => symbol.name === "method").length, 1);
    const inner = result.symbols.find((symbol) => symbol.name === "inner");
    assert.equal(inner.kind, "function");
    assert.equal(inner.container, "method");
    assert.equal(inner.line, 5);
    assert.equal(inner.startLine, 5);
    assert.equal(inner.endLine, 7);
    const arrow = result.symbols.find((symbol) => symbol.name === "arrow");
    assert.equal(arrow.kind, "method");
    assert.equal(arrow.container, "Outer");
    assert.equal(arrow.startLine, 10);
    assert.equal(arrow.endLine, 10);
    const multiline = result.symbols.find((symbol) => symbol.name === "multiline");
    assert.equal(multiline.line, 12);
    assert.equal(multiline.startLine, 12);
    assert.equal(multiline.endLine, 17);
    for (const symbol of result.symbols) {
      assert.ok(symbol.line >= 1 && symbol.column >= 1);
      assert.ok(symbol.startLine <= symbol.line && symbol.line <= symbol.endLine);
    }
    assertRelationShape(result.relations);
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "helper" &&
      relation.caller === "Outer.method.inner" &&
      relation.line === 6));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "other" &&
      relation.caller === "Outer.arrow" &&
      relation.line === 10));

    const tsxText = [
      "import React from \"react\";",
      "export function App<Props extends {}>({ value }: Props) {",
      "  return <Widget label={value}>{format(value)}</Widget>;",
      "}",
      "",
    ].join("\n");
    const tsx = await index.analyze("src/App.tsx", tsxText);
    const app = tsx.symbols.find((symbol) => symbol.name === "App");
    assert.deepEqual(app, {
      name: "App",
      kind: "function",
      line: 2,
      column: 17,
      startLine: 2,
      endLine: 4,
    });
    assert.ok(tsx.relations.some((relation) => relation.kind === "import" && relation.target === "react"));
    assert.ok(tsx.relations.some((relation) =>
      relation.kind === "call" && relation.target === "format" && relation.caller === "App"));
    assert.ok(tsx.relations.some((relation) =>
      relation.kind === "reference" && relation.target === "Widget" && relation.caller === "App"));
    assertRelationShape(tsx.relations);
  } finally {
    index.close();
  }
});

test("Python symbols and relations handle decorators, nested methods and module specifiers", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "import os, sys as system",
      "from .pkg.mod import Thing, other as alias",
      "",
      "@decorator",
      "class Service(Base):",
      "    @property",
      "    def value(self):",
      "        return self._v",
      "    async def run(self, item: Thing) -> Result:",
      "        def inner(x):",
      "            return helper(x)",
      "        return inner(item)",
      "    class Nested:",
      "        def nested_method(self):",
      "            pass",
      "def top():",
      "    return Service()",
      "",
    ].join("\n");
    const result = await index.analyze("pkg/service.py", text);
    const service = result.symbols.find((symbol) => symbol.name === "Service");
    assert.deepEqual(service, {
      name: "Service",
      kind: "class",
      line: 5,
      column: 7,
      startLine: 4,
      endLine: 15,
    });
    const value = result.symbols.find((symbol) => symbol.name === "value");
    assert.equal(value.kind, "method");
    assert.equal(value.container, "Service");
    assert.equal(value.startLine, 6);
    assert.equal(value.endLine, 8);
    const run = result.symbols.find((symbol) => symbol.name === "run");
    assert.equal(run.kind, "method");
    assert.equal(run.container, "Service");
    assert.equal(run.line, 9);
    assert.equal(run.column, 15);
    assert.equal(run.startLine, 9);
    assert.equal(run.endLine, 12);
    const inner = result.symbols.find((symbol) => symbol.name === "inner");
    assert.equal(inner.kind, "function");
    assert.equal(inner.container, "run");
    assert.equal(inner.startLine, 10);
    assert.equal(inner.endLine, 11);
    const nested = result.symbols.find((symbol) => symbol.name === "Nested");
    assert.equal(nested.kind, "class");
    assert.equal(nested.container, "Service");
    const nestedMethod = result.symbols.find((symbol) => symbol.name === "nested_method");
    assert.equal(nestedMethod.kind, "method");
    assert.equal(nestedMethod.container, "Nested");
    assert.equal(result.symbols.filter((symbol) => symbol.name === "nested_method").length, 1);
    const top = result.symbols.find((symbol) => symbol.name === "top");
    assert.equal(top.kind, "function");
    assert.equal(top.line, 16);

    const importTargets = result.relations
      .filter((relation) => relation.kind === "import")
      .map((relation) => relation.target);
    assert.deepEqual(importTargets, ["os", "sys", ".pkg.mod"]);
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "helper" &&
      relation.caller === "Service.run.inner" &&
      relation.line === 11));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "inner" &&
      relation.caller === "Service.run" &&
      relation.line === 12));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "Service" &&
      relation.caller === "top" &&
      relation.line === 17));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "reference" &&
      relation.target === "Thing" &&
      relation.caller === "Service.run"));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "reference" &&
      relation.target === "Base" &&
      relation.line === 5));
    assertRelationShape(result.relations);
    for (const relation of result.relations) {
      assert.ok(!/[;{}()\n]/.test(relation.target), `raw source leaked into target: ${relation.target}`);
    }
  } finally {
    index.close();
  }
});

test("AST chunks align to declarations, include meaningful gaps and stay bounded", async () => {
  const index = new AstIndex();
  try {
    const smallText = [
      "// header",
      "import { helper } from \"./util\";",
      "",
      "export function alpha() {",
      "  return helper(1);",
      "}",
      "",
      "const trailing = 1;",
      "",
    ].join("\n");
    const small = await index.analyze("src/chunks.js", smallText);
    assert.deepEqual(small.chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.symbolName]), [
      [1, 3, null],
      [4, 6, "alpha"],
      [7, 8, null],
    ]);
    assert.ok(small.chunks[0].text.startsWith("src/chunks.js:1-3\n// header"));
    assert.match(small.chunks[0].text, /import \{ helper \}/);
    assert.ok(small.chunks[1].text.includes("export function alpha()"));
    assert.ok(small.chunks[2].text.includes("const trailing = 1;"));
    const covered = new Set();
    for (const chunk of small.chunks) {
      assert.ok(chunk.startLine <= chunk.endLine);
      assert.ok(chunk.text.length <= AST_LIMITS.MAX_CHUNK_CHARS);
      for (let line = chunk.startLine; line <= chunk.endLine; line += 1) covered.add(line);
    }
    const lines = smallText.split("\n");
    for (let lineNumber = 1; lineNumber <= lines.length; lineNumber += 1) {
      if (lines[lineNumber - 1].trim()) assert.ok(covered.has(lineNumber), `line ${lineNumber} not covered`);
    }

    const bigLines = ["export class Big {"];
    for (let methodIndex = 0; methodIndex < 4; methodIndex += 1) {
      bigLines.push(`  method${methodIndex}() {`);
      for (let lineIndex = 0; lineIndex < 18; lineIndex += 1) bigLines.push(`    const x${lineIndex} = ${lineIndex};`);
      bigLines.push("    return x0;");
      bigLines.push("  }");
    }
    bigLines.push("}");
    const big = await index.analyze("src/big.js", bigLines.join("\n"));
    for (const chunk of big.chunks) {
      assert.ok(chunk.endLine - chunk.startLine + 1 <= AST_LIMITS.MAX_CHUNK_LINES);
      assert.ok(chunk.text.length <= AST_LIMITS.MAX_CHUNK_CHARS);
    }
    const methodNames = new Set(big.chunks.map((chunk) => chunk.symbolName));
    for (let methodIndex = 0; methodIndex < 4; methodIndex += 1) {
      assert.ok(methodNames.has(`method${methodIndex}`));
    }

    // A single huge function must be split into bounded windows while keeping its symbol name.
    const hugeFunction = ["function huge() {"];
    for (let i = 0; i < 130; i += 1) hugeFunction.push(`  const value${i} = ${i};`);
    hugeFunction.push("}");
    const huge = await index.analyze("src/huge.js", hugeFunction.join("\n"));
    assert.ok(huge.chunks.length > 1);
    assert.ok(huge.chunks.every((chunk) => chunk.symbolName === "huge"));
    assert.ok(huge.chunks.every((chunk) => chunk.endLine - chunk.startLine + 1 <= AST_LIMITS.MAX_CHUNK_LINES));
    assert.ok(huge.chunks.every((chunk) => chunk.text.length <= AST_LIMITS.MAX_CHUNK_CHARS));

    const manyFunctions = [];
    for (let i = 0; i < 60; i += 1) manyFunctions.push(`export function fn${i}() { return ${i}; }`);
    const capped = await index.analyze("src/many.js", manyFunctions.join("\n"));
    assert.ok(capped.chunks.length <= AST_LIMITS.MAX_CHUNKS_PER_FILE);
    assert.equal(capped.chunks.length, AST_LIMITS.MAX_CHUNKS_PER_FILE);
    assert.ok(capped.symbols.length <= AST_LIMITS.MAX_SYMBOLS_PER_FILE);

    const longLine = `const longLine = "${"x".repeat(6000)}";`;
    const truncated = await index.analyze("src/longline.js", longLine);
    assert.ok(truncated.chunks.length >= 1);
    assert.ok(truncated.chunks.every((chunk) => chunk.text.length <= AST_LIMITS.MAX_CHUNK_CHARS));
  } finally {
    index.close();
  }
});

test("relations include imports, calls and references without raw source text", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "import { value } from \"./lib\";",
      "export { other } from \"./other\";",
      "const a = require(\"./a\");",
      "const b = import(\"./b\");",
      "class Greeter {",
      "  greet(name) {",
      "    return this.format(name);",
      "  }",
      "  format(text) { return text; }",
      "}",
      "function main() {",
      "  const g = new Greeter();",
      "  return g.greet(\"x\") + value;",
      "}",
      "function inside() { return require(\"./inside\"); }",
      "",
    ].join("\n");
    const result = await index.analyze("src/imports.js", text);
    const imports = result.relations.filter((relation) => relation.kind === "import");
    assert.deepEqual(imports.map((relation) => relation.target), [
      "./lib", "./other", "./a", "./b", "./inside",
    ]);
    assert.equal(imports.find((relation) => relation.target === "./inside").caller, "inside");
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "format" &&
      relation.caller === "Greeter.greet" &&
      relation.line === 7));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "Greeter" &&
      relation.caller === "main" &&
      relation.line === 12));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "call" &&
      relation.target === "greet" &&
      relation.caller === "main" &&
      relation.line === 13));
    assert.ok(result.relations.some((relation) =>
      relation.kind === "reference" &&
      relation.target === "value" &&
      relation.caller === "main" &&
      relation.line === 13));
    assertRelationShape(result.relations);

    const noisyLines = ["function noisy() {", "  let total = 0;"];
    for (let i = 0; i < 2600; i += 1) noisyLines.push("  total += noise();");
    noisyLines.push("  return total;", "}");
    const bounded = await index.analyze("src/noisy.js", noisyLines.join("\n"));
    assert.ok(bounded.relations.length <= AST_LIMITS.MAX_RELATIONS_PER_FILE);
    assert.equal(bounded.relations.length, AST_LIMITS.MAX_RELATIONS_PER_FILE);
    assertRelationShape(bounded.relations);
  } finally {
    index.close();
  }
});

test("incremental parsing reuses edited trees and matches fresh parses", async () => {
  const index = new AstIndex();
  try {
    const versions = [
      "import { x } from './m';\nfunction a() {\n  return x;\n}\n",
      "import { x } from './m';\nfunction a() {\n  const s = '😀';\n  return x + helper(s);\n}\n",
      "import { x } from './m';\r\nfunction a() {\r\n  return helper('é');\r\n}\r\nexport class B { m() { return a(); } }\r\n",
      "// only comment\n",
    ];
    let previousEdits = 0;
    for (let i = 0; i < versions.length; i += 1) {
      const incremental = await index.analyze("src/incremental.js", versions[i]);
      const freshIndex = new AstIndex();
      const full = await freshIndex.analyze("src/incremental.js", versions[i]);
      freshIndex.close();
      assert.deepEqual(incremental, full);
      if (i === 0) {
        assert.equal(index.stats().fullParses, 1);
        assert.equal(index.stats().incrementalParses, 0);
      } else {
        assert.equal(index.stats().edits, previousEdits + 1);
        assert.equal(index.stats().incrementalParses, i);
      }
      previousEdits = index.stats().edits;
    }
    const beforeRepeat = index.stats();
    await index.analyze("src/incremental.js", versions[versions.length - 1]);
    const afterRepeat = index.stats();
    assert.equal(afterRepeat.unchangedReuses, beforeRepeat.unchangedReuses + 1);
    assert.equal(afterRepeat.parses, beforeRepeat.parses);
  } finally {
    index.close();
  }
});

test("AstIndex bounds its tree cache, disposes on close and rejects after close", async () => {
  const index = new AstIndex({ maxCachedTrees: 2, maxCacheChars: 240 });
  for (let i = 0; i < 5; i += 1) {
    const result = await index.analyze(`src/f${i}.js`, `function f${i}() { return ${i}; }\n`);
    assert.equal(result.symbols[0].name, `f${i}`);
  }
  const beforeClose = index.stats();
  assert.ok(beforeClose.cachedTrees <= 2);
  assert.ok(beforeClose.cachedChars <= 240);
  assert.ok(beforeClose.evictions >= 3);
  assert.ok(beforeClose.disposals >= 3);
  index.close();
  const afterClose = index.stats();
  assert.equal(afterClose.closed, true);
  assert.equal(afterClose.cachedTrees, 0);
  assert.equal(afterClose.cachedChars, 0);
  assert.ok(afterClose.disposals >= beforeClose.disposals + beforeClose.cachedTrees);
  assert.doesNotThrow(() => index.close());
  await assert.rejects(() => index.analyze("src/f0.js", "const x = 1;"), /closed/i);

  const tiny = new AstIndex({ maxTextChars: 5 });
  try {
    assert.equal(await tiny.analyze("src/large.js", "function tooLarge() {}"), null);
    assert.equal(tiny.stats().parses, 0);
  } finally {
    tiny.close();
  }
});

test("the JavaScript reader does not overflow the stack on deeply nested code", async (t) => {
  const saved = process.env.AGENT_HUB_NATIVE;
  process.env.AGENT_HUB_NATIVE = "0";
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HUB_NATIVE;
    else process.env.AGENT_HUB_NATIVE = saved;
  });
  const nest = (open, inner, close, depth = 12000) => open.repeat(depth) + inner + close.repeat(depth);
  const index = new AstIndex();
  t.after(() => index.close());
  for (const [file, text] of [
    ["brackets.js", `const x = ${nest("(", "call()", ")")};\nfunction last() {}\n`],
    ["pattern.js", `const ${nest("[", "a", "]")} = call();\nfunction last() {}\n`],
    ["brackets.py", `${nest("(", "call()", ")")}\ndef last():\n    pass\n`],
  ]) {
    const { symbols, relations } = await index.analyze(file, text);
    assert.deepEqual(symbols.map(symbol => symbol.name), ["last"], file);
    assert.deepEqual(relations.map(relation => `${relation.kind} ${relation.target}`), ["call call"], file);
  }
});
