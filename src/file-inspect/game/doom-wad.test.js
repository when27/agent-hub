import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { doomWadParser } from "./doom-wad.js";

function buildWad(type, lumps) {
  const header = Buffer.alloc(12);
  header.write(type, 0, "latin1");
  const bodies = lumps.map((lump) => lump.data);
  const dataSize = bodies.reduce((sum, body) => sum + body.length, 0);
  const directoryOffset = 12 + dataSize;
  const directory = Buffer.alloc(lumps.length * 16);
  let dataOffset = 12;
  lumps.forEach((lump, index) => {
    const at = index * 16;
    directory.writeUInt32LE(dataOffset, at);
    directory.writeUInt32LE(lump.data.length, at + 4);
    directory.write(lump.name, at + 8, 8, "latin1");
    dataOffset += lump.data.length;
  });
  header.writeUInt32LE(lumps.length, 4);
  header.writeUInt32LE(directoryOffset, 8);
  return Buffer.concat([header, ...bodies, directory]);
}

const sample = buildWad("PWAD", [
  { name: "MAP01", data: Buffer.alloc(0) },
  { name: "THINGS", data: Buffer.from("things1") },
  { name: "LINEDEFS", data: Buffer.from("lines") },
  { name: "THINGS", data: Buffer.from("things2") },
]);

test("WAD matches both signatures and lists duplicate names with their index", () => {
  assert.equal(doomWadParser.matches(bufferReader(sample), "x.wad"), true);
  assert.equal(doomWadParser.matches(bufferReader(buildWad("IWAD", [{ name: "A", data: Buffer.from("a") }])), "x.wad"), true);
  assert.equal(doomWadParser.matches(bufferReader(Buffer.from("PACK")), "x.wad"), false);
  const report = doomWadParser.inspect(bufferReader(sample), { name: "x.wad", offset: 0, limit: 10 });
  assert.deepEqual(report.facts, [["Format", "Doom WAD"], ["Type", "PWAD"], ["Lumps", "4"]]);
  assert.deepEqual(report.lists[0].rows, [
    "MAP01  0 B  #0",
    "THINGS  7 B  #1",
    "LINEDEFS  5 B  #2",
    "THINGS  7 B  #3",
  ]);
});

test("WAD paging and openEntry by name or #index", () => {
  const reader = bufferReader(sample);
  const page = doomWadParser.inspect(reader, { name: "x.wad", offset: 1, limit: 2 });
  assert.deepEqual(page.lists[0].rows, ["THINGS  7 B  #1", "LINEDEFS  5 B  #2"]);
  assert.equal(doomWadParser.openEntry(reader, "things").reader.text(0, 7), "things1");
  assert.equal(doomWadParser.openEntry(reader, "#3").reader.text(0, 7), "things2");
  assert.equal(doomWadParser.openEntry(reader, "#0").reader.size, 0);
  assert.throws(() => doomWadParser.openEntry(reader, "#4"), FormatError);
  assert.throws(() => doomWadParser.openEntry(reader, "#-1"), FormatError);
  assert.throws(() => doomWadParser.openEntry(reader, "NOPE"), FormatError);
});

test("WAD refuses truncated files", () => {
  assert.throws(() => doomWadParser.inspect(bufferReader(sample.subarray(0, 4)), { name: "x.wad", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => doomWadParser.inspect(bufferReader(sample.subarray(0, sample.length - 4)), { name: "x.wad", offset: 0, limit: 10 }), FormatError);
});
