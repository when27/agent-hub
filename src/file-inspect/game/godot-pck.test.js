import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { godotPckParser } from "./godot-pck.js";

function buildPck({ version, files, packStart = 0, flags = 0, relative = true }) {
  const headerBytes = version === 1 ? 88 : version === 2 ? 100 : 40;
  const encodeEntries = (offsetFor) => {
    const parts = [];
    files.forEach((file, index) => {
      const path = Buffer.from(file.path, "utf8");
      const record = Buffer.alloc(4 + path.length + 8 + 8 + 16 + (version >= 2 ? 4 : 0));
      record.writeUInt32LE(path.length, 0);
      path.copy(record, 4);
      const body = 4 + path.length;
      record.writeBigUInt64LE(BigInt(offsetFor(index)), body);
      record.writeBigUInt64LE(BigInt(file.data.length), body + 8);
      if (version >= 2) record.writeUInt32LE(file.flags ?? 0, body + 32);
      parts.push(record);
    });
    return Buffer.concat(parts);
  };
  const lengths = files.reduce((sum, file) => {
    const path = Buffer.from(file.path, "utf8");
    return sum + 4 + path.length + 8 + 8 + 16 + (version >= 2 ? 4 : 0);
  }, 0);
  const entriesLength = lengths + (version === 3 ? 4 : 0);
  const dataStartInPack = headerBytes + entriesLength;
  let fileBase = 0;
  let running = 0;
  const offsets = files.map((file) => {
    const here = running;
    if (!(file.flags === 2)) running += file.data.length;
    if (version === 1) return packStart + dataStartInPack + here;
    if (version === 2) return (flags & 2) !== 0 ? here : packStart + dataStartInPack + here;
    return here;
  });
  if (version === 2 && (flags & 2) !== 0) fileBase = dataStartInPack;
  if (version === 3) fileBase = dataStartInPack;
  const entries = encodeEntries((index) => offsets[index]);
  const directory = Buffer.alloc(4 + entries.length);
  directory.writeUInt32LE(files.length, 0);
  entries.copy(directory, 4);
  const header = Buffer.alloc(headerBytes);
  header.write("GDPC", 0, "latin1");
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(4, 8);
  header.writeUInt32LE(2, 12);
  header.writeUInt32LE(1, 16);
  if (version === 2) {
    header.writeUInt32LE(flags, 20);
    header.writeBigUInt64LE(BigInt(fileBase), 24);
    header.writeUInt32LE(files.length, 96);
  } else if (version === 3) {
    header.writeUInt32LE(flags, 20);
    header.writeBigUInt64LE(BigInt(fileBase), 24);
    header.writeBigUInt64LE(BigInt(headerBytes), 32);
  } else {
    header.writeUInt32LE(files.length, 84);
  }
  const data = Buffer.concat(files.filter((file) => file.flags !== 2).map((file) => file.data));
  return Buffer.concat([header, version === 3 ? directory : entries, data]);
}

function wrapEmbedded(pack, program) {
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(pack.length));
  return Buffer.concat([program, pack, size, Buffer.from("GDPC", "latin1")]);
}

const files = [
  { path: "res://a.txt", data: Buffer.from("alpha") },
  { path: "res://b.bin", data: Buffer.from([1, 2, 3]) },
  { path: "res://secret.txt", data: Buffer.from("hidden"), flags: 1 },
  { path: "res://gone.txt", data: Buffer.alloc(0), flags: 2 },
];

test("Godot PCK matches all versions and lists entries", () => {
  for (const version of [1, 2, 3]) {
    const sample = buildPck({ version, files });
    const reader = bufferReader(sample);
    assert.equal(godotPckParser.matches(reader, "game.pck"), true);
    const report = godotPckParser.inspect(reader, { name: "game.pck", offset: 0, limit: 10 });
    assert.deepEqual(report.facts, [
      ["Pack format", String(version)],
      ["Engine version", "4.2.1"],
      ...(version >= 2 ? [["Pack flags", "0"]] : []),
      ["Files", "4"],
    ]);
    assert.deepEqual(report.lists[0].rows, [
      "res://a.txt  5 B",
      "res://b.bin  3 B",
      version >= 2 ? "res://secret.txt  6 B  (encrypted)" : "res://secret.txt  6 B",
      version >= 2 ? "res://gone.txt  0 B  (removed)" : "res://gone.txt  0 B",
    ]);
  }
  assert.equal(godotPckParser.matches(bufferReader(Buffer.from("plain")), "game.pck"), false);
});

test("Godot PCK paging and openEntry for plain, encrypted and removed files", () => {
  const reader = bufferReader(buildPck({ version: 3, files }));
  const page = godotPckParser.inspect(reader, { name: "x.pck", offset: 1, limit: 2 });
  assert.deepEqual(page.lists[0].rows, ["res://b.bin  3 B", "res://secret.txt  6 B  (encrypted)"]);
  assert.equal(godotPckParser.openEntry(reader, "res://a.txt").reader.text(0, 5), "alpha");
  assert.deepEqual([...godotPckParser.openEntry(reader, "res://b.bin").reader.bytes(0, 3)], [1, 2, 3]);
  assert.throws(() => godotPckParser.openEntry(reader, "res://secret.txt"), /encrypted/);
  assert.throws(() => godotPckParser.openEntry(reader, "res://gone.txt"), /removed/);
  assert.throws(() => godotPckParser.openEntry(reader, "res://none"), FormatError);
});

test("Godot PCK version 2 flags choose the base and encrypted directories are noted", () => {
  const relative = bufferReader(buildPck({ version: 2, files, flags: 2 }));
  assert.equal(godotPckParser.openEntry(relative, "res://a.txt").reader.text(0, 5), "alpha");
  const absolute = bufferReader(buildPck({ version: 2, files, flags: 0 }));
  assert.equal(godotPckParser.openEntry(absolute, "res://a.txt").reader.text(0, 5), "alpha");
  const encrypted = bufferReader(buildPck({ version: 2, files, flags: 1 }));
  const report = godotPckParser.inspect(encrypted, { name: "x.pck", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, []);
  assert.match(report.notes.join(" "), /encrypted/);
  assert.throws(() => godotPckParser.openEntry(encrypted, "res://a.txt"), FormatError);
});

test("Godot PCK recognises packs embedded at the end of a program", () => {
  const pack = buildPck({ version: 3, files, packStart: 20 });
  const embedded = wrapEmbedded(pack, Buffer.alloc(20, 0x90));
  const reader = bufferReader(embedded);
  assert.equal(godotPckParser.matches(reader, "game.exe"), true);
  const report = godotPckParser.inspect(reader, { name: "game.exe", offset: 0, limit: 10 });
  assert.equal(report.lists[0].total, 4);
  assert.match(report.notes.join(" "), /embedded/);
  assert.equal(godotPckParser.openEntry(reader, "res://a.txt").reader.text(0, 5), "alpha");
  assert.throws(() => godotPckParser.inspect(bufferReader(embedded.subarray(0, embedded.length - 1)), { name: "x", offset: 0, limit: 10 }), FormatError);
});

test("Godot PCK refuses truncated files", () => {
  for (const version of [1, 2, 3]) {
    const sample = buildPck({ version, files });
    assert.throws(() => godotPckParser.inspect(bufferReader(sample.subarray(0, 10)), { name: "x.pck", offset: 0, limit: 10 }), FormatError);
    assert.throws(() => godotPckParser.inspect(bufferReader(sample.subarray(0, sample.length - 2)), { name: "x.pck", offset: 0, limit: 10 }), FormatError);
  }
});
