import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { bufferReader, FormatError } from "../reader.js";
import { bsaParser, ba2Parser } from "./bethesda-archive.js";

const u8 = (value) => Buffer.from([value & 0xff]);
const u16 = (value) => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = (value, big = false) => { const b = Buffer.alloc(4); if (big) b.writeUInt32BE(value >>> 0); else b.writeUInt32LE(value >>> 0); return b; };
const u64 = (value, big = false) => { const b = Buffer.alloc(8); if (big) b.writeBigUInt64BE(BigInt(value)); else b.writeBigUInt64LE(BigInt(value)); return b; };

// Hashes in real archives use all 64 bits, so they do not fit in a plain number.
const HASH = 0xfedcba9876543210n;

function buildBsa(version, folders, { archiveCompressed = false, bigEndian = false, embedNames = false } = {}) {
  const flags = 1 | 2 | (archiveCompressed ? 4 : 0) | (bigEndian ? 0x40 : 0) | (embedNames ? 0x100 : 0);
  const recordSize = version === 105 ? 24 : 16;
  const items = [];
  folders.forEach((folder, folderIndex) => {
    folder.files.forEach((file) => items.push({ ...file, folderIndex, folderName: folder.name }));
  });
  const folderBlocksSize = folders.reduce((sum, folder) => {
    const nameSize = 1 + Buffer.byteLength(`${folder.name}\0`);
    return sum + nameSize + folder.files.length * 16;
  }, 0);
  const namesSize = items.reduce((sum, item) => sum + Buffer.byteLength(`${item.name}\0`), 0);
  const dataStart = 36 + folders.length * recordSize + folderBlocksSize + namesSize;
  let running = dataStart;
  for (const item of items) {
    const compressed = item.compressed === true;
    const payload = compressed ? Buffer.concat([u32(item.data.length, bigEndian), deflateSync(item.data)]) : item.data;
    let stored = payload;
    if (embedNames) {
      const nameBytes = Buffer.from(`${item.name}\0`, "utf8");
      stored = Buffer.concat([u8(nameBytes.length), nameBytes, payload]);
    }
    const toggle = compressed !== archiveCompressed;
    item.offset = running;
    item.storedSize = stored.length;
    item.rawSize = (stored.length | (toggle ? 0x40000000 : 0)) >>> 0;
    item.body = stored;
    running += stored.length;
  }
  const header = Buffer.alloc(36);
  header.write("BSA\0", 0, "latin1");
  u32(version, bigEndian).copy(header, 4);
  u32(36, bigEndian).copy(header, 8);
  u32(flags, bigEndian).copy(header, 12);
  u32(folders.length, bigEndian).copy(header, 16);
  u32(items.length, bigEndian).copy(header, 20);
  const folderNameTotal = folders.reduce((sum, folder) => sum + Buffer.byteLength(`${folder.name}\0`), 0);
  const fileNameTotal = items.reduce((sum, item) => sum + Buffer.byteLength(`${item.name}\0`), 0);
  u32(folderNameTotal, bigEndian).copy(header, 24);
  u32(fileNameTotal, bigEndian).copy(header, 28);
  u32(0, bigEndian).copy(header, 32);
  const folderRecords = [];
  const folderBlocks = [];
  let blockOffset = 36 + folders.length * recordSize;
  let itemIndex = 0;
  folders.forEach((folder, folderIndex) => {
    const record = Buffer.concat([
      u64(HASH, bigEndian),
      u32(folder.files.length, bigEndian),
      ...(version === 105 ? [u32(0, bigEndian), u64(blockOffset, bigEndian)] : [u32(blockOffset, bigEndian)]),
    ]);
    folderRecords.push(record);
    const nameBytes = Buffer.from(`${folder.name}\0`, "utf8");
    const parts = [u8(nameBytes.length), nameBytes];
    folder.files.forEach(() => {
      const item = items[itemIndex];
      itemIndex += 1;
      parts.push(Buffer.concat([u64(HASH, bigEndian), u32(item.rawSize, bigEndian), u32(item.offset, bigEndian)]));
    });
    const block = Buffer.concat(parts);
    folderBlocks.push(block);
    blockOffset += block.length;
  });
  const namesBlock = Buffer.concat(items.map((item) => Buffer.from(`${item.name}\0`, "utf8")));
  const data = Buffer.concat(items.map((item) => item.body));
  return Buffer.concat([header, ...folderRecords, ...folderBlocks, namesBlock, data]);
}

function buildBa2({ version = 1, type = "GNRL", files = [], compression = 0 } = {}) {
  const headerSize = version === 2 ? 32 : version === 3 ? 36 : 24;
  const recordsSize = type === "GNRL" ? files.length * 36 : 0;
  let dataOffset = headerSize + recordsSize;
  const blobs = [];
  const records = files.map((file) => {
    const body = file.body ?? file.data;
    const unpackedSize = file.unpackedSize ?? body.length;
    const packedSize = file.packedSize ?? 0;
    const offset = dataOffset;
    dataOffset += body.length;
    blobs.push(body);
    const record = Buffer.alloc(36);
    record.writeUInt32LE(0, 0);
    const dot = file.name.lastIndexOf(".");
    const extension = dot === -1 ? "" : file.name.slice(dot, dot + 4);
    record.write(extension, 4, 4, "latin1");
    record.writeUInt32LE(0, 8);
    record.writeUInt32LE(0, 12);
    record.writeBigUInt64LE(BigInt(offset), 16);
    record.writeUInt32LE(packedSize, 24);
    record.writeUInt32LE(unpackedSize, 28);
    record.writeUInt32LE(0xbaadf00d, 32);
    return record;
  });
  const nameTableOffset = dataOffset;
  const nameTable = Buffer.concat(files.map((file) => {
    const bytes = Buffer.from(file.name, "utf8");
    return Buffer.concat([u16(bytes.length), bytes]);
  }));
  const header = Buffer.alloc(headerSize);
  header.write("BTDX", 0, "latin1");
  header.writeUInt32LE(version, 4);
  header.write(type, 8, 4, "latin1");
  header.writeUInt32LE(files.length, 12);
  header.writeBigUInt64LE(BigInt(nameTableOffset), 16);
  if (version === 3) header.writeUInt32LE(compression, 32);
  return Buffer.concat([header, ...records, ...blobs, nameTable]);
}

const folders = [
  { name: "meshes", files: [{ name: "a.nif", data: Buffer.from("mesh-a") }, { name: "b.nif", data: Buffer.from("mesh-b") }] },
  { name: "textures", files: [{ name: "sky.dds", data: Buffer.alloc(10, 7) }] },
];

test("BSA matches and lists all versions with paging", () => {
  for (const version of [103, 104, 105]) {
    const sample = buildBsa(version, folders);
    const reader = bufferReader(sample);
    assert.equal(bsaParser.matches(reader, "game.bsa"), true);
    assert.equal(bsaParser.matches(bufferReader(Buffer.from("BTDX")), "game.bsa"), false);
    const report = bsaParser.inspect(reader, { name: "game.bsa", offset: 0, limit: 10 });
    assert.equal(report.facts[1][1], String(version));
    assert.deepEqual(report.lists[0].rows, [
      "meshes/a.nif  6 B",
      "meshes/b.nif  6 B",
      "textures/sky.dds  10 B",
    ]);
    const page = bsaParser.inspect(reader, { name: "game.bsa", offset: 1, limit: 1 });
    assert.deepEqual(page.lists[0].rows, ["meshes/b.nif  6 B"]);
    assert.equal(page.lists[0].total, 3);
    assert.equal(bsaParser.openEntry(reader, "MESHES\\A.NIF").reader.text(0, 6), "mesh-a");
    assert.equal(bsaParser.openEntry(reader, "textures/sky.dds").reader.size, 10);
    assert.throws(() => bsaParser.openEntry(reader, "meshes/none.nif"), FormatError);
  }
});

test("BSA reads zlib files for versions 103/104 and refuses LZ4 for 105", () => {
  for (const version of [103, 104]) {
    const sample = buildBsa(version, [{ name: "data", files: [{ name: "packed.bin", data: Buffer.from("payload payload payload"), compressed: true }] }]);
    const reader = bufferReader(sample);
    const report = bsaParser.inspect(reader, { name: "x.bsa", offset: 0, limit: 10 });
    assert.match(report.lists[0].rows[0], /packed\.bin .*\(compressed\)/);
    assert.equal(bsaParser.openEntry(reader, "data/packed.bin").reader.text(0, 23), "payload payload payload");
  }
  const v105 = bufferReader(buildBsa(105, [{ name: "data", files: [{ name: "packed.bin", data: Buffer.from("payload"), compressed: true }] }]));
  assert.throws(() => bsaParser.openEntry(v105, "data/packed.bin"), /LZ4/);
});

test("BSA handles big-endian archives, embedded names and inverted compression", () => {
  const big = bufferReader(buildBsa(104, folders, { bigEndian: true }));
  const report = bsaParser.inspect(big, { name: "x.bsa", offset: 0, limit: 10 });
  assert.ok(report.facts.some(([label, value]) => label === "Byte order" && value === "big-endian"));
  assert.equal(bsaParser.openEntry(big, "meshes/a.nif").reader.text(0, 6), "mesh-a");
  const embedded = bufferReader(buildBsa(103, folders, { embedNames: true }));
  assert.equal(bsaParser.openEntry(embedded, "textures/sky.dds").reader.size, 10);
  const inverted = buildBsa(104, [{ name: "data", files: [
    { name: "yes.bin", data: Buffer.from("compressed here"), compressed: true },
    { name: "no.bin", data: Buffer.from("plain here"), compressed: false },
  ] }], { archiveCompressed: true });
  const invertedReader = bufferReader(inverted);
  const invertedReport = bsaParser.inspect(invertedReader, { name: "x.bsa", offset: 0, limit: 10 });
  assert.match(invertedReport.lists[0].rows[0], /\(compressed\)/);
  assert.doesNotMatch(invertedReport.lists[0].rows[1], /\(compressed\)/);
  assert.equal(bsaParser.openEntry(invertedReader, "data/yes.bin").reader.text(0, 15), "compressed here");
  assert.equal(bsaParser.openEntry(invertedReader, "data/no.bin").reader.text(0, 10), "plain here");
});

test("BSA refuses truncated files", () => {
  for (const version of [103, 104, 105]) {
    const sample = buildBsa(version, folders);
    assert.throws(() => bsaParser.inspect(bufferReader(sample.subarray(0, 20)), { name: "x.bsa", offset: 0, limit: 10 }), FormatError);
    assert.throws(() => bsaParser.inspect(bufferReader(sample.subarray(0, sample.length - 3)), { name: "x.bsa", offset: 0, limit: 10 }), FormatError);
  }
});

const ba2Files = [
  { name: "textures/sky.dds", data: Buffer.from("dds-data") },
  { name: "meshes/rock.nif", data: Buffer.from("nif-data-here") },
];

test("BA2 matches and lists all supported versions with paging and openEntry", () => {
  for (const version of [1, 2, 3, 7, 8]) {
    const sample = buildBa2({ version, files: ba2Files });
    const reader = bufferReader(sample);
    assert.equal(ba2Parser.matches(reader, "game.ba2"), true);
    const report = ba2Parser.inspect(reader, { name: "game.ba2", offset: 0, limit: 10 });
    assert.deepEqual(report.facts, [["Format", "Bethesda BA2"], ["Version", String(version)], ["Type", "GNRL"], ["Files", "2"]]);
    assert.deepEqual(report.lists[0].rows, ["textures/sky.dds  8 B", "meshes/rock.nif  13 B"]);
    const page = ba2Parser.inspect(reader, { name: "game.ba2", offset: 1, limit: 1 });
    assert.deepEqual(page.lists[0].rows, ["meshes/rock.nif  13 B"]);
    assert.equal(ba2Parser.openEntry(reader, "TEXTURES\\SKY.DDS").reader.text(0, 8), "dds-data");
    assert.equal(ba2Parser.openEntry(reader, "meshes/rock.nif").reader.text(0, 13), "nif-data-here");
    assert.throws(() => ba2Parser.openEntry(reader, "none.bin"), FormatError);
  }
});

test("BA2 marks compressed files, refuses LZ4, and notes DX10 archives", () => {
  const compressed = bufferReader(buildBa2({
    version: 3,
    compression: 3,
    files: [{ name: "packed.bin", body: Buffer.from("abc"), packedSize: 3, unpackedSize: 100 }],
  }));
  const report = ba2Parser.inspect(compressed, { name: "x.ba2", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["packed.bin  100 B  (compressed)"]);
  assert.throws(() => ba2Parser.openEntry(compressed, "packed.bin"), /LZ4/);
  const dx10 = bufferReader(buildBa2({ version: 1, type: "DX10", files: [] }));
  const dx10Report = ba2Parser.inspect(dx10, { name: "x.ba2", offset: 0, limit: 10 });
  assert.equal(dx10Report.lists[0].rows.length, 0);
  assert.match(dx10Report.notes.join(" "), /GNRL/);
});

test("BA2 refuses truncated files", () => {
  for (const version of [1, 2, 3, 7, 8]) {
    const sample = buildBa2({ version, files: ba2Files });
    assert.throws(() => ba2Parser.inspect(bufferReader(sample.subarray(0, 16)), { name: "x.ba2", offset: 0, limit: 10 }), FormatError);
    assert.throws(() => ba2Parser.inspect(bufferReader(sample.subarray(0, sample.length - 2)), { name: "x.ba2", offset: 0, limit: 10 }), FormatError);
  }
});

test("BA2 with a zero name table offset numbers its files", () => {
  const sample = buildBa2({ version: 1, files: ba2Files });
  sample.writeBigUInt64LE(0n, 16);
  const reader = bufferReader(sample);
  const report = ba2Parser.inspect(reader, { name: "x.ba2", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["#0  8 B", "#1  13 B"]);
  assert.match(report.notes.join("\n"), /does not store file names/);
  assert.equal(ba2Parser.openEntry(reader, "#0").reader.text(0, 8), "dds-data");
});
