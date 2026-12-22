import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader } from "../reader.js";
import { binaryParser } from "./binary.js";

test("shows size, first bytes, printable share, zero share and entropy", () => {
  const bytes = Buffer.concat([Buffer.from("longer string here", "latin1"), Buffer.alloc(4), Buffer.from("Unicode text", "utf16le"), Buffer.from([0, 1, 2, 3])]);
  const reader = bufferReader(bytes);
  assert.equal(binaryParser.matches(reader, "anything"), true);
  const report = binaryParser.inspect(reader, { name: "anything", offset: 0, limit: 10 });
  const facts = new Map(report.facts);
  assert.equal(facts.get("Size"), `${bytes.length} B (${bytes.length} bytes)`);
  assert.equal(facts.get("First 16 bytes"), "6c 6f 6e 67 65 72 20 73 74 72 69 6e 67 20 68 65");
  assert.equal(facts.get("Entropy").includes("likely compressed"), false);
  assert.equal(report.lists[1].rows[0], "00000000  ASCII  longer string here");
  assert.equal(report.lists[1].rows[1], "00000016  UTF-16LE  Unicode text");
});

test("writes a hex dump from the offset row and pages text strings", () => {
  const bytes = Buffer.concat([Buffer.from("longer string here", "latin1"), Buffer.alloc(4), Buffer.from("Unicode text", "utf16le"), Buffer.from([0, 1, 2, 3])]);
  const report = binaryParser.inspect(bufferReader(bytes), { name: "x", offset: 1, limit: 1 });
  assert.equal(report.lists[0].total, Math.ceil(bytes.length / 16));
  assert.equal(report.lists[0].rows.length, 1);
  assert.match(report.lists[0].rows[0], /^00000010  72 65 00 00 00 00 55 00 6e 00 69 00 63 00 6f 00  \|re\.\.\.\.U\.n\.i\.c\.o\.\|$/);
  assert.equal(report.lists[1].rows[0], "00000016  UTF-16LE  Unicode text");
});

test("flags high entropy data and cuts long strings at 120 characters", () => {
  const allBytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  const random = new Map(binaryParser.inspect(bufferReader(allBytes), { name: "r", offset: 0, limit: 5 }).facts);
  assert.equal(random.get("Entropy"), "8.00 bits per byte, likely compressed or encrypted");
  const long = binaryParser.inspect(bufferReader(Buffer.from("a".repeat(200), "latin1")), { name: "t", offset: 0, limit: 5 });
  const row = long.lists[1].rows[0];
  assert.equal(row.endsWith("…"), true);
  assert.equal(row.split("  ")[2].length, 120);
  const empty = binaryParser.inspect(bufferReader(Buffer.alloc(0)), { name: "e", offset: 0, limit: 5 });
  const emptyFacts = new Map(empty.facts);
  assert.equal(emptyFacts.get("Size"), "0 B (0 bytes)");
  assert.equal(emptyFacts.get("First 16 bytes"), "(empty)");
  assert.equal(empty.lists[0].total, 0);
  assert.deepEqual(empty.lists[1].rows, []);
});
