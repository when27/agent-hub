import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { quakePakParser } from "./quake-pak.js";

function buildPak(files) {
  const header = Buffer.alloc(12);
  header.write("PACK", 0, "latin1");
  const directory = Buffer.alloc(files.length * 64);
  let dataOffset = 12;
  const bodies = [];
  files.forEach(({ name, data }, index) => {
    const at = index * 64;
    directory.write(name, at, 56, "latin1");
    directory.writeUInt32LE(dataOffset, at + 56);
    directory.writeUInt32LE(data.length, at + 60);
    bodies.push(data);
    dataOffset += data.length;
  });
  header.writeUInt32LE(dataOffset, 4);
  header.writeUInt32LE(directory.length, 8);
  return Buffer.concat([header, ...bodies, directory]);
}

const sample = buildPak([
  { name: "maps/e1m1.bsp", data: Buffer.from("map data") },
  { name: "sound/bell.wav", data: Buffer.from([1, 2, 3, 4, 5]) },
  { name: "empty.txt", data: Buffer.alloc(0) },
]);

test("PAK matches by signature and lists entries in file order", () => {
  const reader = bufferReader(sample);
  assert.equal(quakePakParser.matches(reader, "x.pak"), true);
  assert.equal(quakePakParser.matches(bufferReader(Buffer.from("NOPE12345678")), "x.pak"), false);
  assert.equal(quakePakParser.matches(bufferReader(Buffer.from("PA")), "x.pak"), false);
  const report = quakePakParser.inspect(reader, { name: "x.pak", offset: 0, limit: 10 });
  assert.deepEqual(report.facts, [["Format", "Quake PAK"], ["Files", "3"]]);
  assert.deepEqual(report.lists[0].rows, ["maps/e1m1.bsp  8 B", "sound/bell.wav  5 B", "empty.txt  0 B"]);
  assert.equal(report.lists[0].total, 3);
});

test("PAK paging uses offset and limit", () => {
  const report = quakePakParser.inspect(bufferReader(sample), { name: "x.pak", offset: 1, limit: 1 });
  assert.deepEqual(report.lists[0].rows, ["sound/bell.wav  5 B"]);
  assert.equal(report.lists[0].total, 3);
});

test("PAK openEntry returns the exact content and rejects a missing entry", () => {
  const reader = bufferReader(sample);
  const opened = quakePakParser.openEntry(reader, "MAPS\\E1M1.BSP");
  assert.equal(opened.reader.text(0, opened.reader.size), "map data");
  assert.equal(quakePakParser.openEntry(reader, "./empty.txt").reader.size, 0);
  assert.throws(() => quakePakParser.openEntry(reader, "missing.bin"), FormatError);
});

test("PAK refuses truncated files and damaged directory lengths", () => {
  assert.throws(() => quakePakParser.inspect(bufferReader(sample.subarray(0, 10)), { name: "x.pak", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => quakePakParser.inspect(bufferReader(sample.subarray(0, sample.length - 1)), { name: "x.pak", offset: 0, limit: 10 }), FormatError);
  const badLength = Buffer.from(sample);
  badLength.writeUInt32LE(20, 8);
  assert.throws(() => quakePakParser.inspect(bufferReader(badLength), { name: "x.pak", offset: 0, limit: 10 }), FormatError);
});
