import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFilters,
  checkAddressPathAgreement,
  declarationAfterComment,
  describeRange,
  formatSignature,
  isTestFile,
  normalizeRelPath,
  parseAddress,
  parsePathFilter,
  rangeMatchesKind,
  resolveAddressDeclaration,
  suggestSymbols,
} from "./symbol-map.js";

test("normalizeRelPath and isTestFile handle slashes and test patterns", () => {
  assert.equal(normalizeRelPath("./src\\up\\a.js"), "src/up/a.js");
  assert.equal(isTestFile("src/a.test.js"), true);
  assert.equal(isTestFile("tests/helper.py"), true);
  assert.equal(isTestFile("test/unit.ts"), true);
  assert.equal(isTestFile("src/spec.util.js"), false);
  assert.equal(isTestFile("src/a.spec.ts"), true);
  assert.equal(isTestFile("src/updater.js"), false);
});

test("parsePathFilter matches whole segments and rejects traversal, absolute, or empty matches", () => {
  const matcher = parsePathFilter("./src\\up/", fn => fn("src/up/a.js"));
  assert.equal(matcher("src/up/a.js"), true);
  assert.equal(matcher("src/up"), true);
  assert.equal(matcher("src/updater.js"), false);
  assert.equal(matcher("src/updater/a.js"), false);

  assert.throws(() => parsePathFilter("../secret"), /Parent directory traversal/);
  assert.throws(() => parsePathFilter("src/../a"), /Parent directory traversal/);
  assert.throws(() => parsePathFilter("/etc/passwd"), /Absolute paths/);
  assert.throws(() => parsePathFilter("C:\\repo\\a.js"), /Absolute paths/);
  assert.throws(() => parsePathFilter("src/missing", fn => fn("src/a.js")), /No indexed files match/);
});

test("buildFilters combines path, skip_tests and kind", () => {
  const filters = buildFilters({ path: "src/", skip_tests: true, kind: "Function" }, () => true);
  assert.equal(filters.hasFilter, true);
  assert.equal(filters.kind, "function");
  assert.equal(filters.fileAllowed("src/a.js"), true);
  assert.equal(filters.fileAllowed("src/a.test.js"), false);
  assert.equal(filters.fileAllowed("lib/a.js"), false);
  assert.throws(() => buildFilters({ kind: "   " }), /non-empty string/);
});

test("parseAddress distinguishes indexed addresses from colon-containing names and checks agreement", () => {
  const indexed = new Set(["src/a.js", "src/b.js"]);
  assert.deepEqual(parseAddress("src\\a.js:43", p => indexed.has(p)), { path: "src/a.js", start: 43, end: 43 });
  assert.deepEqual(parseAddress("./src/a.js:10-20", p => indexed.has(p)), { path: "src/a.js", start: 10, end: 20 });
  assert.equal(parseAddress("std:vector", p => indexed.has(p)), null);
  assert.equal(parseAddress("ns:42", p => indexed.has(p)), null);
  assert.throws(() => parseAddress("src/a.js:20-10", p => indexed.has(p)), /Invalid line range/);
  assert.throws(() => parseAddress("src/a.js:0", p => indexed.has(p)), /Invalid line range/);

  const addr = parseAddress("src/a.js:43", p => indexed.has(p));
  assert.doesNotThrow(() => checkAddressPathAgreement(addr, "./src\\a.js"));
  assert.throws(() => checkAddressPathAgreement(addr, "src/b.js"), /disagrees with path/);
});

test("resolveAddressDeclaration picks innermost containing or first starting in range", () => {
  const decls = [
    { name: "outer", line: 10, endLine: 50, column: 1 },
    { name: "inner", line: 20, endLine: 30, column: 3 },
    { name: "later", line: 60, endLine: 70, column: 1 },
  ];
  assert.equal(resolveAddressDeclaration(decls, 25, 25).name, "inner");
  assert.equal(resolveAddressDeclaration(decls, 15, 15).name, "outer");
  assert.equal(resolveAddressDeclaration(decls, 55, 65).name, "later");
  assert.equal(resolveAddressDeclaration(decls, 52, 58), null);
});

test("formatSignature knows names that end with $ and fields that hold a function", () => {
  const sign = (line, decl, options) => formatSignature({ line: 1, endLine: 1, ...decl }, [line], "src/a.ts", undefined, options);
  assert.equal(sign("const clicks$ = (x) => { return x; };", { name: "clicks$" }), "clicks$(x)");
  assert.equal(sign("const $ = 42;", { name: "$" }), "$");
  assert.equal(sign("  clicks$ = (x) => { return x; };", { name: "clicks$", container: "A" }), "A.clicks$(x)");
  assert.equal(sign("  $$(x) { return x; }", { name: "$$", container: "A" }), "A.$$(x)");
  assert.equal(sign("  static async load(x) { return x; }", { name: "load", container: "A" }), "static async A.load(x)");
  const field = "  handle = async (x: number) => { return x; };";
  assert.equal(sign(field, { name: "handle", container: "A" }), "async A.handle(x: number)");
  assert.equal(sign(field, { name: "handle", container: "A" }, { bareNested: true }), "async handle(x: number)");
});

test("formatSignature formats JS/TS, Python, arrow functions, methods, long signatures, and fallbacks", () => {
  const jsLines = [
    "export default async function fuse(lists,",
    "  { query = \"\" } = {}) {",
    "  return lists;",
    "}",
    "export const run = async (task, opts) => {",
    "  return task(opts);",
    "};",
    "class WorkerPool extends BasePool {",
    "  async run(task) {",
    "    return task;",
    "  }",
    "}",
    "export const answer = 42;",
  ];
  assert.equal(
    formatSignature({ name: "fuse", line: 1, endLine: 4 }, jsLines, "src/a.js"),
    "async fuse(lists, { query = \"\" } = {})",
  );
  assert.equal(
    formatSignature({ name: "run", line: 5, endLine: 7 }, jsLines, "src/a.js"),
    "async run(task, opts)",
  );
  assert.equal(
    formatSignature({ name: "WorkerPool", line: 8, endLine: 12 }, jsLines, "src/a.js"),
    "class WorkerPool extends BasePool",
  );
  assert.equal(
    formatSignature({ name: "run", container: "WorkerPool", line: 9, endLine: 11 }, jsLines, "src/a.js"),
    "async WorkerPool.run(task)",
  );
  assert.equal(
    formatSignature({ name: "answer", line: 13, endLine: 13 }, jsLines, "src/a.js"),
    "answer",
  );
  // Stale/mismatched line falls back to plain name
  assert.equal(
    formatSignature({ name: "missingName", line: 1, endLine: 4 }, jsLines, "src/a.js"),
    "missingName",
  );
  // Non-JS/TS/Python falls back to plain name
  assert.equal(
    formatSignature({ name: "fuse", line: 1, endLine: 4 }, jsLines, "src/a.go"),
    "fuse",
  );

  // Python
  const pyLines = [
    "async def fetch_all(url: str,",
    "                    limit: int = 10):",
    "    pass",
    "class Client(Base):",
    "    def send(self, msg):",
    "        pass",
  ];
  assert.equal(
    formatSignature({ name: "fetch_all", line: 1, endLine: 3 }, pyLines, "app.py"),
    "async fetch_all(url: str, limit: int = 10)",
  );
  assert.equal(
    formatSignature({ name: "send", container: "Client", line: 5, endLine: 6 }, pyLines, "app.py"),
    "Client.send(self, msg)",
  );

  // Truncation at 120 chars
  const longLines = [`export function veryLongName(${"arg, ".repeat(30)}last) {`];
  const longSig = formatSignature({ name: "veryLongName", line: 1, endLine: 1 }, longLines, "a.ts");
  assert.equal(longSig.length, 120);
  assert.ok(longSig.endsWith("\u2026"));
});

test("describeRange handles single, inside, multiple, and a comment above a declaration", () => {
  const lines = [
    "// header",
    "function alpha(x) {",
    "  return x + 1;",
    "}",
    "function betaSearch(q) {",
    "  return q;",
    "}",
    "function gamma() {}",
    "function delta() {}",
  ];
  const decls = [
    { name: "alpha", kind: "function", line: 2, endLine: 4 },
    { name: "betaSearch", kind: "function", line: 5, endLine: 7 },
    { name: "gamma", kind: "function", line: 8, endLine: 8 },
    { name: "delta", kind: "function", line: 9, endLine: 9 },
  ];
  assert.deepEqual(describeRange(decls, lines, "a.js", 2, 4).label, "alpha(x)");
  assert.deepEqual(describeRange(decls, lines, "a.js", 3, 3).label, "in alpha (2-4)");
  assert.deepEqual(
    describeRange(decls, lines, "a.js", 2, 9, { query: "search" }).label,
    "betaSearch, alpha, gamma +1",
  );
  assert.deepEqual(describeRange(decls, lines, "a.js", 1, 1), {
    label: "above alpha(x)",
    kind: "function",
    decl: decls[0],
  });
});

test("comment-only ranges link to the declaration directly below them", () => {
  const jsLines = [
    "// header comment",
    "",
    "/**",
    " * above check",
    " */",
    "export function checkOwnership(a, b) {",
    "}",
    "/* block",
    " * more",
    " */",
    "function nextOne() {}",
    "// trailing",
    "const x = 1; // code line",
  ];
  const decls = [
    { name: "checkOwnership", kind: "function", line: 6, endLine: 7 },
    { name: "nextOne", kind: "function", line: 11, endLine: 11 },
  ];
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 3, 5).name, "checkOwnership");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 4, 4).name, "checkOwnership");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 3, 3).name, "checkOwnership");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 8, 10).name, "nextOne");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 1, 1), null, "comment followed by blank line");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 12, 12), null, "comment at end of file");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 13, 13), null, "range holds code");
  assert.equal(declarationAfterComment(decls, jsLines, "a.js", 2, 2), null, "blank last line");

  const header = ["// license header", "import { x } from './x.js';", "function fn() {}"];
  assert.equal(declarationAfterComment([{ name: "fn", line: 3, endLine: 3 }], header, "a.js", 1, 1), null);

  const stringLine = ['const s = "/*";', "// above fn", "function fn() {}"];
  assert.equal(
    declarationAfterComment([{ name: "fn", line: 3, endLine: 3 }], stringLine, "a.js", 2, 2).name,
    "fn",
  );
  const multiplication = ["const area = a", " * b;", "// above fn", "function fn() {}"];
  assert.equal(declarationAfterComment([{ name: "fn", line: 4, endLine: 4 }], multiplication, "a.js", 1, 3), null);
  assert.equal(declarationAfterComment([{ name: "fn", line: 4, endLine: 4 }], multiplication, "a.js", 2, 3), null);
  assert.equal(
    declarationAfterComment([{ name: "fn", line: 4, endLine: 4 }], multiplication, "a.js", 3, 3).name,
    "fn",
  );
});

test("comment linking resolves any comment line and ignores regex, string and multiplication text", () => {
  const declsAt = line => [{ name: "fn", kind: "function", line, endLine: line }];
  const slashLines = ["// first", "// second", "// third", "function fn() {}"];
  for (const line of [1, 2, 3]) {
    assert.equal(declarationAfterComment(declsAt(4), slashLines, "a.js", line, line).name, "fn");
  }
  const hashLines = ["# first", "# second", "def fn():"];
  for (const line of [1, 2]) {
    assert.equal(declarationAfterComment(declsAt(3), hashLines, "a.py", line, line).name, "fn");
  }
  const blockLines = ["/**", " * middle", " */", "function fn() {}"];
  for (const line of [1, 2, 3]) {
    assert.equal(declarationAfterComment(declsAt(4), blockLines, "a.js", line, line).name, "fn");
  }

  const regexLines = [
    'const quoteRe = /[`\'"]/;',
    "const blockRe = /[/*]/;",
    "// above fn",
    "function fn() {}",
  ];
  assert.equal(declarationAfterComment(declsAt(4), regexLines, "a.js", 3, 3).name, "fn");
  assert.equal(declarationAfterComment(declsAt(4), regexLines, "a.js", 1, 2), null);

  const multiplyLines = ["const area = a", " * b;", "// above fn", "function fn() {}"];
  assert.equal(declarationAfterComment(declsAt(4), multiplyLines, "a.js", 2, 2), null);
  assert.equal(declarationAfterComment(declsAt(4), multiplyLines, "a.js", 3, 3).name, "fn");
  assert.equal(declarationAfterComment(declsAt(4), multiplyLines, "a.js", 2, 3), null);

  const globLines = ['const glob = "src/**/*.js";', "// above fn", "function fn() {}"];
  assert.equal(declarationAfterComment(declsAt(3), globLines, "a.js", 2, 2).name, "fn");
  assert.equal(declarationAfterComment(declsAt(3), globLines, "a.js", 1, 1), null);
});

test("blank lines inside block comments still link every comment line and long blocks scan once", () => {
  const psLines = ["<#", ".SYNOPSIS", "Foo", "", ".DESCRIPTION", "Bar", "#>", "function Foo-Bar {", "}"];
  const psDecls = [{ name: "Foo-Bar", kind: "function", line: 8, endLine: 9 }];
  for (let line = 1; line <= 7; line += 1) {
    assert.equal(
      declarationAfterComment(psDecls, psLines, "a.ps1", line, line)?.name, "Foo-Bar",
      `PowerShell line ${line}`,
    );
  }
  const jsLines = ["/*", " * doc", " *", "", " */", "function Foo-Bar() {}"];
  const jsDecls = [{ name: "Foo-Bar", kind: "function", line: 6, endLine: 6 }];
  for (let line = 1; line <= 5; line += 1) {
    assert.equal(
      declarationAfterComment(jsDecls, jsLines, "a.js", line, line)?.name, "Foo-Bar",
      `JS line ${line}`,
    );
  }
  const spaced = ["// file header", "", "// above fn", "function fn() {}"];
  assert.equal(declarationAfterComment([{ name: "fn", line: 4, endLine: 4 }], spaced, "a.js", 1, 3).name, "fn");
  assert.equal(
    declarationAfterComment([{ name: "fn", line: 2, endLine: 2 }], ["# note", "def fn(): return 1"], "a.pyi", 1, 1).name,
    "fn",
  );

  const lines = ["/*"];
  for (let index = 0; index < 30000; index += 1) lines.push(` * line ${index}`);
  lines.push(" */", "function fn() {}");
  const decls = [{ name: "fn", line: lines.length, endLine: lines.length }];
  const started = performance.now();
  assert.equal(declarationAfterComment(decls, lines, "a.js", 1, lines.length - 1).name, "fn");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 100, `30,000-line block comment scan took ${elapsed}ms`);
});

test("comment linking handles decorators, export, class methods and nested functions", () => {
  const lines = [
    "// docs",
    "@sealed",
    "@decorator(",
    "  { a: 1 }",
    ")",
    "export class Box {}",
    "class Outer {",
    "  // above method",
    "  @first",
    "  @second(",
    "    'x'",
    "  )",
    "  method() {}",
    "  run() {",
    "    // above nested",
    "    function inner() {}",
    "  }",
    "}",
  ];
  const fresh = [
    { name: "Box", kind: "class", line: 6, startLine: 2, endLine: 6 },
    { name: "Outer", kind: "class", line: 7, startLine: 7, endLine: 18 },
    { name: "method", kind: "method", container: "Outer", line: 13, startLine: 9, endLine: 13 },
    { name: "run", kind: "method", container: "Outer", line: 14, startLine: 14, endLine: 17 },
    { name: "inner", kind: "function", container: "run", line: 16, startLine: 16, endLine: 16 },
  ];
  const stored = fresh.map(({ startLine: _ignored, ...decl }) => decl);
  for (const decls of [fresh, stored]) {
    assert.equal(declarationAfterComment(decls, lines, "a.ts", 1, 1).name, "Box");
    assert.equal(declarationAfterComment(decls, lines, "a.ts", 8, 8).name, "method");
    assert.equal(declarationAfterComment(decls, lines, "a.ts", 15, 15).name, "inner");
    assert.equal(resolveAddressDeclaration(decls, 8, 8, lines, "a.ts").name, "method");
    assert.equal(resolveAddressDeclaration(decls, 15, 15, lines, "a.ts").name, "inner");
  }
  const describe = (startLine, relPath, fullLines, decls) =>
    describeRange(decls, fullLines, relPath, startLine, startLine).label;
  assert.equal(describe(8, "a.ts", lines, fresh), "above Outer.method()");
  assert.equal(describe(15, "a.ts", lines, fresh), "above run.inner()");
});

test("comment linking supports Python, Ruby, shell and PowerShell and skips docstrings", () => {
  const pyLines = [
    "# comment",
    "def foo():",
    '    """docstring',
    "    # not a comment",
    '    """',
    "    return 1",
    "",
    "class A:",
    "    # above method",
    "    def bar(self):",
    "        pass",
  ];
  const pyDecls = [
    { name: "foo", kind: "function", line: 2, endLine: 6 },
    { name: "A", kind: "class", line: 8, endLine: 11 },
    { name: "bar", kind: "method", container: "A", line: 10, endLine: 11 },
  ];
  assert.equal(declarationAfterComment(pyDecls, pyLines, "app.py", 1, 1).name, "foo");
  assert.equal(declarationAfterComment(pyDecls, pyLines, "app.py", 3, 4), null);
  assert.equal(declarationAfterComment(pyDecls, pyLines, "app.py", 4, 4), null);
  assert.equal(declarationAfterComment(pyDecls, pyLines, "app.py", 9, 9).name, "bar");
  assert.equal(resolveAddressDeclaration(pyDecls, 3, 4, pyLines, "app.py").name, "foo");
  assert.equal(resolveAddressDeclaration(pyDecls, 9, 9, pyLines, "app.py").name, "bar");

  assert.equal(
    declarationAfterComment([{ name: "run", line: 2, endLine: 2 }], ["# note", "def run", ""].slice(0, 2), "a.rb", 1, 1).name,
    "run",
  );
  assert.equal(
    declarationAfterComment([{ name: "run", line: 2, endLine: 2 }], ["# note", "run() {"], "a.sh", 1, 1).name,
    "run",
  );
  assert.equal(
    declarationAfterComment([{ name: "Run", line: 4, endLine: 4 }], ["<#", "block", "#>", "function Run {}"], "a.ps1", 1, 3).name,
    "Run",
  );
  assert.equal(
    declarationAfterComment([{ name: "Run", line: 2, endLine: 2 }], ["# note", "function Run {}"], "a.ps1", 1, 1).name,
    "Run",
  );
  for (const [file, comment, code] of [
    ["a.ex", ["# note"], "def run(x) do"], ["a.exs", ["# note"], "def run(x) do"], ["a.erl", ["%% note", "% more"], "run(X) ->"],
    ["a.lua", ["-- note"], "function run()"], ["b.lua", ["--[[ a", "block", "]]"], "function run()"], ["c.lua", ["--[[ one line ]]"], "function run()"],
    ["a.r", ["#' note"], "run <- function(x) {"], ["a.R", ["# note"], "run <- function(x) {"], ["a.pl", ["# note"], "sub run {"], ["a.pm", ["# note"], "sub run {"],
    ["a.nim", ["## note"], "proc run() ="], ["b.nim", ["#[ a", "block ]#"], "proc run() ="], ["a.clj", [";; note"], "(defn run [])"], ["a.cljs", ["; note"], "(defn run [])"],
  ]) {
    const line = comment.length + 1;
    assert.equal(declarationAfterComment([{ name: "run", line, endLine: line }], [...comment, code], file, 1, comment.length)?.name, "run", file);
    assert.equal(declarationAfterComment([{ name: "run", line: 2, endLine: 2 }], ["x = 1", code], file, 1, 1), null, file);
  }
  for (const [file, comment] of [["a.lua", "// note"], ["a.erl", "# note"], ["a.clj", "# note"], ["a.txt", "# note"]]) {
    assert.equal(declarationAfterComment([{ name: "run", line: 2, endLine: 2 }], [comment, "run"], file, 1, 1), null, file);
  }
});

test("type braces, decorators, lazy allowed, rangeMatchesKind, 80-char label cap", () => {
  // 1. Type braces in return type and generic constraints
  const tsLines = [
    "export async function load(a: string, b?: number): Promise<{ x: number }> {",
    "  return { x: 1 };",
    "}",
    "export function gen<T extends { id: string }>(items: T[]): T {",
    "  return items[0];",
    "}",
  ];
  assert.equal(
    formatSignature({ name: "load", line: 1, endLine: 3 }, tsLines, "a.ts"),
    "async load(a: string, b?: number): Promise<{ x: number }>",
  );
  assert.equal(
    formatSignature({ name: "gen", line: 4, endLine: 6 }, tsLines, "a.ts"),
    "gen<T extends { id: string }>(items: T[]): T",
  );

  // 2. Decorated Python and TS functions
  const decLines = [
    "@app.route('/test')",
    "@require_auth",
    "async def handle(req):",
    "    pass",
  ];
  assert.equal(
    formatSignature({ name: "handle", line: 1, endLine: 4 }, decLines, "app.py"),
    "async handle(req)",
  );

  // 4. suggestSymbols scores first and checks allowed() only until limit passes
  let allowedCalls = 0;
  const cands = [];
  for (let i = 0; i < 200; i++) cands.push({ name: `other${i}`, relPath: `f${i}.js`, line: 1 });
  cands.push({ name: "targetOne", relPath: "a.js", line: 1 });
  cands.push({ name: "targetTwo", relPath: "b.js", line: 1 });
  cands.push({ name: "targetThree", relPath: "c.js", line: 1 });
  const sug = suggestSymbols(cands, "target", 3, p => {
    allowedCalls++;
    return p !== "a.js";
  });
  assert.equal(sug.length, 2);
  assert.ok(allowedCalls <= 10, `expected lazy allowed() calls, got ${allowedCalls}`);

  // 5. rangeMatchesKind + filtered multi-decl label
  const decls = [
    { name: "MyClass", kind: "class", line: 1, endLine: 10 },
    { name: "m1", kind: "method", container: "MyClass", line: 2, endLine: 4 },
    { name: "helper", kind: "function", line: 12, endLine: 20 },
  ];
  assert.equal(rangeMatchesKind(decls, 1, 10, "class"), true);
  assert.equal(rangeMatchesKind(decls, 3, 3, "method"), true);
  assert.equal(rangeMatchesKind(decls, 15, 16, "function"), true);
  assert.equal(rangeMatchesKind(decls, 15, 16, "class"), false);
  assert.equal(
    describeRange(decls, ["class MyClass {", "  m1() {}", "}", ...Array(17).fill("")], "a.js", 1, 12, { kind: "method" }).label,
    "MyClass.m1()",
  );

  // 8. 80-char search label cap vs 120-char signature_only cap
  const longSigLines = [`export function longName(${"arg, ".repeat(25)}z) {`];
  const label80 = describeRange([{ name: "longName", kind: "function", line: 1, endLine: 1 }], longSigLines, "a.ts", 1, 1).label;
  assert.equal(label80.length, 80);
  assert.ok(label80.endsWith("\u2026"));
});

test("formatSignature handles typed arrows, class field arrows, named function expressions and generators", () => {
  const tsLines = [
    "const run: (x: number) => void = (x) => {",
    "  return x;",
    "};",
    "const typed: (x: number) => void = (x: number) => {",
    "  return x;",
    "};",
    "const f = function named(x) {",
    "  return x;",
    "};",
    "const g = function* (x) {",
    "  yield x;",
    "};",
    "const h = async function* named(x) {",
    "  yield x;",
    "};",
    "class A {",
    "  handle = async (x: number) => {",
    "    return x;",
    "  };",
    "  typed: (x: number) => void = (x) => {",
    "    return x;",
    "  };",
    "  gen = function* (x) {",
    "    yield x;",
    "  };",
    "}",
  ];
  assert.equal(formatSignature({ name: "run", line: 1, endLine: 3 }, tsLines, "a.ts"), "run(x)");
  assert.equal(formatSignature({ name: "typed", line: 4, endLine: 6 }, tsLines, "a.ts"), "typed(x: number)");
  assert.equal(formatSignature({ name: "f", line: 7, endLine: 9 }, tsLines, "a.ts"), "f(x)");
  assert.equal(formatSignature({ name: "g", line: 10, endLine: 12 }, tsLines, "a.ts"), "g(x)");
  assert.equal(formatSignature({ name: "h", line: 13, endLine: 15 }, tsLines, "a.ts"), "async h(x)");
  assert.equal(
    formatSignature({ name: "handle", container: "A", line: 17, endLine: 19 }, tsLines, "a.ts"),
    "async A.handle(x: number)",
  );
  assert.equal(
    formatSignature({ name: "typed", container: "A", line: 20, endLine: 22 }, tsLines, "a.ts"),
    "A.typed(x)",
  );
  assert.equal(
    formatSignature({ name: "gen", container: "A", line: 23, endLine: 25 }, tsLines, "a.ts"),
    "A.gen(x)",
  );
});

test("suggestSymbols returns up to 3 close matches with addresses", () => {
  const candidates = [
    { name: "runSearch", relPath: "src/advanced-search.js", line: 168, endLine: 303 },
    { name: "runQuery", relPath: "src/code-graph.js", line: 1109, endLine: 1191 },
    { name: "searchSnapshot", container: "IndexContextBase", relPath: "src/project-index.js", line: 1446, endLine: 1492 },
    { name: "unrelated", relPath: "src/other.js", line: 1, endLine: 5 },
  ];
  const suggestions = suggestSymbols(candidates, "runSerch");
  assert.ok(suggestions.length <= 3 && suggestions.length >= 1);
  assert.equal(suggestions[0], "runSearch (src/advanced-search.js:168-303)");
});
