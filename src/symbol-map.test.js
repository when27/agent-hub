import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFilters,
  checkAddressPathAgreement,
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

test("describeRange handles single, inside, multiple, and no declaration", () => {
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
  assert.deepEqual(describeRange(decls, lines, "a.js", 1, 1), { label: "", kind: null, decl: null });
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
