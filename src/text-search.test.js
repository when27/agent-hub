import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resetNativeSearchCache } from "./native-search.js";
import { runTextSearch } from "./text-search.js";

function makeDb(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE files(rel_path TEXT PRIMARY KEY, size INTEGER, mtime_ns TEXT, ctime_ns TEXT, dev TEXT, ino TEXT);
    CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);
    INSERT INTO files VALUES('00-big.txt', 9999999, '1', '1', '1', '1');
    INSERT INTO files VALUES('01-binary.js', 10, '1', '1', '1', '1');
    INSERT INTO files VALUES('src/a.js', 10, '1', '1', '1', '1');
    INSERT INTO files VALUES('src/a.test.js', 10, '1', '1', '1', '1');
    INSERT INTO symbols VALUES('src/a.js', 'alpha', 'function', 1, 17, 4, NULL);
  `);
  return db;
}

function fakeReadLive(overrides = {}) {
  const reads = [];
  const readLive = (relPath, row) => {
    reads.push({ relPath, row });
    if (overrides[relPath]) return overrides[relPath];
    if (relPath === "00-big.txt") return { ok: false, reason: "too large", stampMatches: true };
    if (relPath === "01-binary.js") return { ok: false, reason: "binary", stampMatches: true };
    if (relPath === "src/a.js") {
      return {
        ok: true,
        text: "export function alpha() {\r\n  const marker = 1;\r\n  return marker;\r\n}\r\n",
        stampMatches: true,
      };
    }
    return { ok: true, text: "const marker = 2;\n", stampMatches: true };
  };
  readLive.reads = reads;
  return readLive;
}

test("text_search keeps the readLive fallback and orders code before tests/docs", (t) => {
  const db = makeDb(t);
  const readLive = fakeReadLive();
  const out = runTextSearch({ db, readLive }, { pattern: "marker" });
  assert.equal(out, [
    "src/a.js",
    "  alpha (1-4)",
    "    2: const marker = 1;",
    "    3: return marker;",
    "src/a.test.js",
    "  <module>",
    "    1: const marker = 2;",
    "[agent-hub: 1 file too large to read]",
  ].join("\n"));
  assert.deepEqual(readLive.reads.map(entry => entry.relPath), [
    "00-big.txt", "01-binary.js", "src/a.js", "src/a.test.js",
  ]);

  const filtered = runTextSearch({ db, readLive }, { pattern: "marker", skip_tests: true, path: "src" });
  assert.match(filtered, /^src\/a\.js\n  alpha \(1-4\)\n/m);
  assert.doesNotMatch(filtered, /src\/a\.test\.js/);

  const caseInsensitive = runTextSearch({ db, readLive }, { pattern: "MARKER", ignore_case: true });
  assert.match(caseInsensitive, /const marker = 1;/);
  assert.match(caseInsensitive, /const marker = 2;/);
});

test("text_search hides declaration labels when a live file no longer matches its row", (t) => {
  const db = makeDb(t);
  const readLive = fakeReadLive({
    "src/a.js": {
      ok: true,
      text: "const marker = 1;\n",
      stampMatches: false,
    },
  });
  const out = runTextSearch({ db, readLive }, { pattern: "marker", path: "src/a.js" });
  assert.match(out, /^src\/a\.js\n  1: const marker = 1;$/m);
  assert.doesNotMatch(out, /alpha \(1-4\)/);
});

test("text_search validates arguments before reading files", (t) => {
  const db = makeDb(t);
  const readLive = fakeReadLive();
  const calls = readLive.reads.length;
  assert.throws(() => runTextSearch({ db, readLive }, { pattern: "" }), /non-empty string/);
  assert.throws(() => runTextSearch({ db, readLive }, { pattern: "x", limit: 0 }), /positive integer/);
  assert.throws(() => runTextSearch({ db, readLive }, { pattern: "(", regex: true }), /Invalid regular expression/);
  assert.throws(() => runTextSearch({ db, readLive }, { pattern: "x", path: "missing/../dir" }), /traversal|must be/);
  assert.equal(readLive.reads.length, calls);
});

test("text_search uses readLive when native search is disabled even with rootReal", (t) => {
  const savedNative = process.env.AGENT_HUB_NATIVE;
  const savedSearch = process.env.AGENT_HUB_NATIVE_SEARCH;
  process.env.AGENT_HUB_NATIVE = "0";
  delete process.env.AGENT_HUB_NATIVE_SEARCH;
  resetNativeSearchCache();
  t.after(() => {
    if (savedNative === undefined) delete process.env.AGENT_HUB_NATIVE;
    else process.env.AGENT_HUB_NATIVE = savedNative;
    if (savedSearch === undefined) delete process.env.AGENT_HUB_NATIVE_SEARCH;
    else process.env.AGENT_HUB_NATIVE_SEARCH = savedSearch;
    resetNativeSearchCache();
  });
  const db = makeDb(t);
  const readLive = fakeReadLive();
  const out = runTextSearch({
    db,
    readLive,
    rootReal: process.cwd(),
    maxSourceBytes: 4096,
  }, { pattern: "(?=marker)", regex: true, path: "src/a.js" });
  assert.match(out, /^src\/a\.js\n  alpha \(1-4\)\n    2: const marker = 1;$/m);
  assert.equal(readLive.reads.length, 1);
});

function searchSnippet(t, line, pattern) {
  const db = makeDb(t);
  db.exec("INSERT INTO files VALUES('src/long.js', 10, '1', '1', '1', '1')");
  const readLive = fakeReadLive({
    "src/long.js": { ok: true, text: `${line}\n`, stampMatches: true },
  });
  const out = runTextSearch({ db, readLive }, { pattern, path: "src/long.js" });
  const prefix = "src/long.js\n  <module>\n    1: ";
  assert.ok(out.startsWith(prefix), out);
  const snippet = out.slice(prefix.length);
  assert.equal(snippet.isWellFormed(), true, "snippet keeps whole characters");
  return snippet;
}

test("text_search snippets keep whole characters when the window ends at an emoji", (t) => {
  const inside = `NEEDLE${"a".repeat(153)}😀${"b".repeat(10)}`;
  assert.equal(
    searchSnippet(t, inside, "NEEDLE"),
    `NEEDLE${"a".repeat(152)}…`,
  );
  const complete = `NEEDLE${"a".repeat(152)}😀${"b".repeat(10)}`;
  assert.equal(
    searchSnippet(t, complete, "NEEDLE"),
    `NEEDLE${"a".repeat(152)}…`,
  );
});

test("text_search snippets keep whole characters when the window starts at an emoji", (t) => {
  const line = `${"a".repeat(100)}😀${"b".repeat(58)}NEEDLE${"c".repeat(94)}`;
  assert.equal(
    searchSnippet(t, line, "NEEDLE"),
    `…${"b".repeat(58)}NEEDLE${"c".repeat(94)}`,
  );
});
