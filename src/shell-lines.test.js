import test from "node:test";
import assert from "node:assert/strict";
import { shellFunctionsByLines } from "./shell-lines.js";

const find = (lines, limits) => shellFunctionsByLines(lines, { MAX_SYMBOLS_PER_FILE: 50, MAX_NAME_LENGTH: 30, ...limits })
  .map(({ name, line, column, startLine, endLine }) => [name, line, column, startLine, endLine]);

test("a function ends at the bracket that is indented like its first line", () => {
  assert.deepEqual(find([
    "first() {",
    "  if x; then { y; }; fi",
    "  echo \"' }\"",
    "} >&2",
    "function second",
    "{",
    "  inner() {",
    "    z",
    "  }",
    "}",
    "third () (",
    "  cd /tmp",
    ")",
    "short() { a; }",
    "function also-short() { b; } # note }",
    "# comment() {",
    "name() is no function",
    "last:one() {",
  ]), [
    ["first", 1, 1, 1, 4], ["second", 5, 10, 5, 10], ["inner", 7, 3, 7, 9], ["third", 11, 1, 11, 13], ["short", 14, 1, 14, 14],
    ["also-short", 15, 10, 15, 15], ["last:one", 18, 1, 18, 18],
  ]);
});

test("a function without an end goes up to the next one, and text for a program is no code", () => {
  assert.deepEqual(find(["open() {", "  a", "next() {", "  b", "}"]), [["open", 1, 1, 1, 2], ["next", 3, 1, 3, 5]]);
  assert.deepEqual(find(["write() {", "  cat <<-'END'", "fake() {", "}", "\tEND", "}", "x=$((1<<2))", "real() { :; }"]), [["write", 1, 1, 1, 6], ["real", 8, 1, 8, 8]]);
  assert.deepEqual(find(["cat <<NEVER", "seen() {", "}"]), [["seen", 2, 1, 2, 3]], "a text without an end hides nothing");
  assert.deepEqual(find([]), []);
});

test("the place of a name and the end of a short function are exact", () => {
  const lines = ["function func() { :; }", "  function on() { :; }", "a() { b; } # helper", "c() { d; };", "e() { # (note)", "  f", "}", "g() (h) # {"];
  assert.deepEqual(find(lines), [
    ["func", 1, 10, 1, 1], ["on", 2, 12, 2, 2], ["a", 3, 1, 3, 3], ["c", 4, 1, 4, 4], ["e", 5, 1, 5, 7], ["g", 8, 1, 8, 8],
  ]);
});

test("a long script with thousands of shifts and open functions is read quickly", () => {
  const shifts = Array.from({ length: 30_000 }, (_, i) => `x${i}=$((1<<n${i}))`);
  const started = performance.now();
  assert.deepEqual(find([...shifts, "last() {", "}"]), [["last", 30_001, 1, 30_001, 30_002]]);
  const open = Array.from({ length: 5000 }, (_, i) => `f${i}() {\n  x`).join("\n").split("\n");
  assert.equal(find(open, { MAX_SYMBOLS_PER_FILE: 5000 }).length, 5000);
  assert.ok(performance.now() - started < 3000, "it was seven times slower when every line looked through all the others");
});

test("the limits hold", () => {
  const many = Array.from({ length: 9 }, (_, i) => `f${i}() { :; }`);
  assert.equal(find(many, { MAX_SYMBOLS_PER_FILE: 4 }).length, 4);
  assert.deepEqual(find([`${"n".repeat(31)}() { :; }`, "ok() { :; }"]), [["ok", 2, 1, 2, 2]]);
});
