import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader } from "../reader.js";
import { binaryParser, documentParsers } from "./index.js";

test("exports unique well-formed parsers with office before zip and binary as fallback", () => {
  const ids = documentParsers.map((parser) => parser.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const parser of documentParsers) {
    assert.match(parser.id, /^[a-z0-9-]+$/);
    assert.equal(typeof parser.title, "string");
    assert.ok(parser.title.length > 0);
    assert.ok(Array.isArray(parser.extensions));
    for (const extension of parser.extensions) assert.match(extension, /^\.[a-z0-9]+$/);
    assert.equal(typeof parser.matches, "function");
    assert.equal(typeof parser.inspect, "function");
    assert.equal(typeof parser.matches(bufferReader(Buffer.alloc(0)), "x"), "boolean");
  }
  assert.ok(ids.indexOf("office") < ids.indexOf("zip"));
  assert.equal(ids.includes("binary"), false);
  assert.equal(binaryParser.id, "binary");
  assert.deepEqual(binaryParser.extensions, []);
  assert.equal(binaryParser.matches(bufferReader(Buffer.alloc(0)), "anything"), true);
  assert.equal(typeof binaryParser.inspect, "function");
});
