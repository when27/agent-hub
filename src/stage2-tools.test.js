import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runFileOutline } from "./file-outline.js";
import { createHubServer } from "./hub-server.js";
import { runTextSearch } from "./text-search.js";

async function stage2Fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-stage2-"));
  const root = path.join(base, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const write = (name, text) => {
    const filePath = path.join(root, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  };
  const clients = [];
  t.after(async () => {
    for (const { hub, client } of clients.reverse()) {
      await hub.closeWorkspace();
      await client.close();
      await hub.server.close();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const connect = async (helper = false) => {
    const hub = await createHubServer({
      cwd: root,
      stateBase: base,
      env: helper ? { AGENT_HUB_DEPTH: "1", AGENT_HUB_WORKSPACE_ROOT: root } : {},
      registerAgentTools: () => {},
      ...(helper ? { config: { helperTools: "all" } } : {}),
    });
    const client = new Client({ name: "stage2-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await hub.server.connect(st);
    await client.connect(ct);
    clients.push({ hub, client });
    return async (name, args, fail = false) => {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(res.isError), fail, `${name} error=${res.isError}: ${res.content[0]?.text}`);
      return res.content[0]?.text ?? "";
    };
  };
  return { connect, write, root };
}

test("MCP file_outline, text_search, and symbol_context on manager and helper", async t => {
  const { connect, write } = await stage2Fixture(t);

  write("src/service.ts", [
    "export class Service {",
    "  run(x: number) {",
    "    return helperA(x) + helperB(x);",
    "  }",
    "}",
    "export function helperA(n: number) {",
    "  return n + 1;",
    "}",
    "function helperB(n: number) {",
    "  return n * 2;",
    "}",
  ].join("\n") + "\n");

  write("src/caller.ts", [
    "import { Service } from './service';",
    "export function entryOne() {",
    "  const s = new Service();",
    "  return s.run(1);",
    "}",
    "export function entryTwo() {",
    "  const s = new Service();",
    "  return s.run(2);",
    "}",
  ].join("\n") + "\n");

  write("src/caller.test.ts", [
    "import { Service } from './service';",
    "export function testRun() {",
    "  return new Service().run(3);",
    "}",
  ].join("\n") + "\n");

  write("src/empty.txt", "just plain text\nno declarations here\n");
  write("src/crlf.js", "const a = 1;\r\nconst foo = 'bar';\r\nfunction f() { return foo + foo; }\r\n");
  write("main.go", "package main\nfunc goFn() int {\n  return 1\n}\n");

  // >120 declarations file for file_outline depth truncation
  const manyDecls = [];
  for (let i = 0; i < 125; i++) {
    manyDecls.push(`export class C${i} {\n  m${i}() {\n    return ${i};\n  }\n}`);
  }
  write("src/many.ts", manyDecls.join("\n") + "\n");

  const call = await connect();
  await call("project_index", { action: "activate", path: "." });
  const helper = await connect(true);

  for (const runner of [call, helper]) {
    // 1. file_outline: nested, kind filter, non-AST, empty, folder error, >120 truncation
    const outline = await runner("file_outline", { path: "src/service.ts" });
    assert.match(outline, /^src\/service\.ts \(11 lines\)/);
    assert.match(outline, /^1-5 class Service\n  2-4 run\(x: number\)/m);

    const methodsOnly = await runner("file_outline", { path: "src/service.ts", kind: "method" });
    assert.match(methodsOnly, /run\(x: number\)/);
    assert.doesNotMatch(methodsOnly, /helperA/);

    const goOutline = await runner("file_outline", { path: "main.go" });
    assert.match(goOutline, /2 goFn/);

    const emptyOutline = await runner("file_outline", { path: "src/empty.txt" });
    assert.match(emptyOutline, /No declarations indexed/);

    const folderErr = await runner("file_outline", { path: "src" }, true);
    assert.match(folderErr, /find_files/);

    const manyOutline = await runner("file_outline", { path: "src/many.ts" });
    assert.match(manyOutline, /showing 120 of 250 declarations: 125 nested ones left out; cut after line 600\]/);

    // 2. text_search: CRLF ^ and $, multiple matches on a line, zero-length regex, invalid regex
    const crlfHits = await runner("text_search", { pattern: "^const foo", regex: true });
    assert.match(crlfHits, /src\/crlf\.js/);
    assert.match(crlfHits, /2: const foo = 'bar';/);

    const multiOnLine = await runner("text_search", { pattern: "foo", path: "src/crlf.js" });
    assert.match(multiOnLine, /2: const foo/);
    assert.match(multiOnLine, /3: function f\(\)/);

    const zeroLen = await runner("text_search", { pattern: "^", regex: true, path: "src/empty.txt" });
    assert.match(zeroLen, /1: just plain text/);

    const badRegex = await runner("text_search", { pattern: "[", regex: true }, true);
    assert.match(badRegex, /Invalid regular expression/);

    // 3. symbol_context: source + calls + called by + test count, and not-found suggestions
    const ctxOut = await runner("symbol_context", { symbol: "Service.run" });
    assert.match(ctxOut, /^src\/service\.ts:2-4/m);
    assert.match(ctxOut, /calls:/);
    assert.match(ctxOut, /helperA\(n: number\)/);
    assert.match(ctxOut, /called by:/);
    assert.match(ctxOut, /entryOne\(\)/);
    assert.match(ctxOut, /tests: 1 call in 1 file/);

    const notFound = await runner("symbol_context", { symbol: "helperC" }, true);
    assert.match(notFound, /helperA/);
  }

  // Edit src/crlf.js after index: helper text_search still searches live file without declaration names
  write("src/crlf.js", "const editedLive = 42;\r\n");
  const liveEdited = await helper("text_search", { pattern: "editedLive" });
  assert.match(liveEdited, /src\/crlf\.js\n  1: const editedLive = 42;/);
});

test("MCP symbol_context enforces max_tokens hard limit at 300 and 3500, and recursion/ambiguity", async t => {
  const { connect, write } = await stage2Fixture(t);

  const bigBody = ["export function bigRec(n: number): number {"];
  for (let i = 0; i < 120; i++) bigBody.push(`  const v${i} = ${i};`);
  bigBody.push("  if (n <= 0) return ambigFn();");
  bigBody.push("  return bigRec(n - 1);");
  bigBody.push("}");
  write("src/big.ts", bigBody.join("\n") + "\n");
  write("src/amb1.ts", "export function ambigFn() { return 1; }\n");
  write("src/amb2.ts", "export function ambigFn() { return 2; }\n");

  const callers = ["import { bigRec } from './big';"];
  for (let i = 0; i < 20; i++) {
    callers.push(`export function caller${i}() { return bigRec(${i}); }`);
  }
  write("src/many-callers.ts", callers.join("\n") + "\n");

  const call = await connect();
  await call("project_index", { action: "activate", path: "." });

  const small = await call("symbol_context", { symbol: "bigRec", max_tokens: 300 });
  assert.ok(small.length <= 300 * 4, `expected <= 1200 chars, got ${small.length}`);
  assert.match(small, /continue with get_symbol_source start_line/);
  assert.match(small, /unclear: ambigFn/);
  // Recursive function must not list itself as caller or callee
  assert.doesNotMatch(small, /calls:[\s\S]*bigRec/);

  const large = await call("symbol_context", { symbol: "bigRec", max_tokens: 3500 });
  assert.ok(large.length <= 3500 * 4, `expected <= 14000 chars, got ${large.length}`);
  assert.match(large, /called by:/);
});

test("text_search stops catastrophic regex in node:vm and reports too-large files", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE files(rel_path TEXT PRIMARY KEY, size INTEGER, mtime_ns TEXT, ctime_ns TEXT, dev TEXT, ino TEXT);
    CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);
    INSERT INTO files VALUES('00-big.txt', 9999999, '1', '1', '1', '1');
    INSERT INTO files VALUES('zz-re.txt', 10, '1', '1', '1', '1');
  `);

  const out = runTextSearch({
    db,
    readLive: relPath => {
      if (relPath === "00-big.txt") return { ok: false, reason: "too large", stampMatches: true };
      return { ok: true, text: "aaaaaaaaaaaaaaaaaaaaaaaaaaaa!", stampMatches: true };
    },
  }, { pattern: "(a+)+$", regex: true });
  assert.match(out, /1 file too large to read/);
  assert.match(out, /1 file skipped: pattern too slow/);
});

test("name-only callees omitted, ambiguity lists addresses, text_search 12k cap and ordering", async t => {
  const { connect, write } = await stage2Fixture(t);
  write("src/a.ts", "export function dupFn(x: number) { return x; }\nexport function dupFn(y: string) { return y; }\n");
  write("src/nested.ts", "export function outer() { function push(v: number) { return v; } return push(1); }\n");
  write("src/use.ts", "export function useArr() { const a: number[] = []; a.push(1); return a; }\n");
  write("src/a.test.ts", `export const longTest = "${"z".repeat(300)} marker";\n`);
  write("src/b.ts", `export const longCode = "${"c".repeat(300)} marker";\n`);

  const call = await connect();
  await call("project_index", { action: "activate", path: "." });

  // Ambiguous in same file lists addresses
  const ambigSrc = await call("get_symbol_source", { symbol: "dupFn" });
  assert.match(ambigSrc, /src\/a\.ts:1-1  dupFn\(x: number\)/);
  assert.match(ambigSrc, /src\/a\.ts:2-2  dupFn\(y: string\)/);

  const ambigCtx = await call("symbol_context", { symbol: "dupFn" });
  assert.match(ambigCtx, /src\/a\.ts:1-1  dupFn\(x: number\)/);

  // nestedOnly callee (push) is omitted from symbol_context
  const useCtx = await call("symbol_context", { symbol: "useArr" });
  assert.doesNotMatch(useCtx, /calls:/);

  // text_search orders code files before test/doc files
  const ordered = await call("text_search", { pattern: "marker" });
  assert.ok(ordered.indexOf("src/b.ts") < ordered.indexOf("src/a.test.ts"));

  // The character cap cuts the list and says how much is missing
  write("src/wide.ts", Array.from({ length: 200 }, (_, i) => `export const wide${i} = "${"w".repeat(170)}";`).join("\n") + "\n");
  await call("project_index", { action: "refresh" });
  const capped = await call("text_search", { pattern: "export const wide", limit: 200 });
  assert.ok(capped.length <= 12000 && capped.length > 11000, `got ${capped.length}`);
  const shown = capped.split("\n").filter(line => /^\s+\d+: export const wide/.test(line)).length;
  assert.match(capped, new RegExp(`showing ${shown} of 200 matches \\(${200 - shown} more in 1 file\\)\\]$`));
});

test("symbol_context keeps its limit and counts what it leaves out; wrong arguments say what is possible", async t => {
  const { connect, write } = await stage2Fixture(t);
  const longName = "aCallerWithAnExceptionallyLongNameThatFillsMostOfTheRoom".repeat(3);
  write("src/core.ts", `export function core(value: number) {\n${"  value += 1;\n".repeat(150)}  return value;\n}\n`);
  for (let i = 0; i < 12; i++) {
    write(`src/use${i}.ts`, `import { core } from "./core";\nexport function ${longName}${i}(first: string) { return core(1); }\n`);
    write(`src/dup${i}.ts`, `export function manyTimes(a${i}: number) { return a${i}; }\n`);
  }
  const call = await connect();
  await call("project_index", { action: "activate", path: "." });
  for (const maxTokens of [300, 700, 3500]) {
    const out = await call("symbol_context", { symbol: "core", max_tokens: maxTokens });
    assert.ok(out.length <= maxTokens * 4, `${out.length} characters for ${maxTokens} tokens`);
    const section = out.slice(out.indexOf("called by:"));
    const listed = section.split("\n").filter(line => line.startsWith("  src/")).length;
    const omitted = Number(section.match(/\+(\d+) more/)?.[1] ?? 0);
    assert.equal(listed + omitted, 12);
    if (!out.includes("  return value;")) assert.match(out, /continue with get_symbol_source start_line \d+\]/);
  }
  const ambiguous = await call("symbol_context", { symbol: "manyTimes", max_tokens: 300 });
  assert.ok(ambiguous.length <= 1200);
  const addresses = ambiguous.split("\n").filter(line => line.startsWith("src/dup")).length;
  assert.equal(addresses + Number(ambiguous.match(/\+(\d+) more/)?.[1] ?? 0), 12);

  const batch = await call("get_symbol_source", { symbols: Array.from({ length: 10 }, () => "manyTimes") });
  assert.ok(batch.length <= 12000);
  assert.match(batch, /more left out; narrow with path/);
  assert.match(await call("get_symbol_source", { symbols: ["core"], start_line: 3 }, true), /with symbol, not symbols/);
  for (const [tool, args] of [["hybrid_search", { query: "core" }], ["file_outline", { path: "src/core.ts" }]]) {
    assert.match(await call(tool, { ...args, kind: "fn" }, true), /kind "fn"\. Kinds here: function\./);
  }
});

test("file_outline does not nest neighbours that start on the same line", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE files (rel_path TEXT); INSERT INTO files VALUES ('a.js');" +
    "CREATE TABLE symbols (rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT)");
  const add = db.prepare("INSERT INTO symbols VALUES ('a.js', ?, ?, ?, ?, ?, ?)");
  add.run("A", "class", 1, 7, 1, "");
  add.run("m", "method", 1, 11, 1, "A");
  add.run("n", "method", 1, 18, 1, "A");
  add.run("first", "function", 2, 10, 2, "");
  add.run("second", "function", 2, 30, 5, "");
  add.run("inner", "function", 3, 12, 4, "second");
  const outline = runFileOutline({
    db, allowed: () => true,
    read: () => "class A { m() {} n() {} }\nfunction first() {} function second() {\n  function inner() {\n  }\n}\n",
  }, { path: "a.js" });
  const depths = outline.split("\n").slice(1).map(line => line.match(/^ */)[0].length / 2);
  assert.deepEqual(depths, [0, 1, 1, 0, 0, 1], outline); // A, m, n, first, second, inner
  db.close();
});
