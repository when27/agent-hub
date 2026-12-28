import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader } from "../reader.js";
import { MAX_KEYS, MAX_LINES, jsonLinesParser } from "./json-lines.js";

const sample = [
  "{\"a\":1,\"b\":true}",
  "{\"a\":\"x\",\"c\":null}",
  "not json",
  "{\"b\":[1]}",
  "",
].join("\r\n");

test("counts lines, key types and invalid lines, and pages the text", () => {
  const reader = bufferReader(Buffer.from(sample, "utf8"));
  assert.equal(jsonLinesParser.matches(reader, "data.jsonl"), true);
  assert.equal(jsonLinesParser.matches(reader, "data.txt"), false);
  const report = jsonLinesParser.inspect(reader, { name: "data.jsonl", offset: 0, limit: 10 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Lines, "4");
  assert.equal(facts["Valid lines"], "3");
  assert.equal(facts["Invalid lines"], "1");
  assert.equal(facts.Keys, "3");
  assert.deepEqual(report.lists[0].rows, [
    "a  2  (number, string)",
    "b  2  (array, boolean)",
    "c  1  (null)",
  ]);
  assert.deepEqual(report.lists[1].rows, ["Line 3: not json"]);
  assert.equal(report.lists[2].rows[0], "{\"a\":1,\"b\":true}");
  assert.equal(report.lists[2].total, 4);
  const paged = jsonLinesParser.inspect(bufferReader(Buffer.from(sample, "utf8")), { name: "data.jsonl", offset: 3, limit: 1 });
  assert.deepEqual(paged.lists[2].rows, ["{\"b\":[1]}"]);
});

test("cuts long lines at 300 characters and handles an empty file", () => {
  const long = `{"text":"${"z".repeat(400)}"}`;
  const report = jsonLinesParser.inspect(bufferReader(Buffer.from(long, "utf8")), { name: "long.ndjson", offset: 0, limit: 5 });
  assert.equal(report.lists[2].rows[0].length, 300);
  assert.equal(report.lists[2].rows[0].endsWith("…"), true);
  const empty = jsonLinesParser.inspect(bufferReader(Buffer.alloc(0)), { name: "e.jsonl", offset: 0, limit: 5 });
  assert.equal(empty.facts[0][1], "0");
  assert.deepEqual(empty.lists[2].rows, []);
});

test("remembers only the first keys of a huge object and says so", () => {
  const keys = Array.from({ length: MAX_KEYS + 5 }, (_, index) => `"k${index}":${index}`);
  const report = jsonLinesParser.inspect(bufferReader(Buffer.from(`{${keys.join(",")}}`, "utf8")), { name: "wide.jsonl", offset: 0, limit: 5 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Keys, String(MAX_KEYS));
  assert.equal(report.notes.includes(`Only the first ${MAX_KEYS} keys are counted.`), true);
  assert.equal(report.lists[0].total, MAX_KEYS);
});

test("stops reading lines at the line limit and says so", () => {
  const text = "{}\n".repeat(MAX_LINES + 5);
  const report = jsonLinesParser.inspect(bufferReader(Buffer.from(text, "utf8")), { name: "long.jsonl", offset: 0, limit: 5 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Lines, String(MAX_LINES));
  assert.equal(report.notes.includes(`Only the first ${MAX_LINES} lines are read.`), true);
});
