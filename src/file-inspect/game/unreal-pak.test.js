import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { bufferReader, FormatError } from "../reader.js";
import { unrealPakParser } from "./unreal-pak.js";

const NAMES = ["Zlib", "Gzip", "Oodle", "LZ4", "Custom"];
const u8 = (value) => Buffer.from([value & 0xff]);
const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const i32 = (value) => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };

// Timestamps and hash seeds of real archives do not have to fit in a plain number.
const LARGE = 0xfedcba9876543210n;

function fstring(text, utf16 = false) {
  if (utf16) {
    const bytes = Buffer.from(`${text}\0`, "utf16le");
    return Buffer.concat([i32(-(text.length + 1)), bytes]);
  }
  const bytes = Buffer.from(`${text}\0`, "utf8");
  return Buffer.concat([i32(bytes.length), bytes]);
}

function buildLocal(version, files) {
  let offset = 0;
  const blobs = [];
  const infos = [];
  files.forEach((file, index) => {
    const method = file.method ?? 0;
    const compressed = method !== 0;
    const stored = compressed ? deflateSync(file.data) : file.data;
    const hash = Buffer.alloc(20, index + 1);
    const methodBytes = version === 8 && file.namesCount === 4 ? 1 : 4;
    let headerSize = 24 + methodBytes + (version === 1 ? 8 : 0) + 20;
    if (version >= 3) headerSize += (compressed ? 4 + 16 : 0) + 1 + 4;
    const blockStart = version >= 5 ? headerSize : offset + headerSize;
    const blockEnd = blockStart + stored.length;
    const header = Buffer.alloc(headerSize);
    let pos = 0;
    header.writeBigUInt64LE(0n, pos); pos += 8;
    header.writeBigUInt64LE(BigInt(stored.length), pos); pos += 8;
    header.writeBigUInt64LE(BigInt(file.data.length), pos); pos += 8;
    if (methodBytes === 1) { header.writeUInt8(method, pos); pos += 1; } else { header.writeUInt32LE(method, pos); pos += 4; }
    if (version === 1) { header.writeBigUInt64LE(LARGE, pos); pos += 8; }
    hash.copy(header, pos); pos += 20;
    if (version >= 3) {
      if (compressed) {
        header.writeUInt32LE(1, pos); pos += 4;
        header.writeBigUInt64LE(BigInt(blockStart), pos); pos += 8;
        header.writeBigUInt64LE(BigInt(blockEnd), pos); pos += 8;
      }
      header.writeUInt8(0, pos); pos += 1;
      header.writeUInt32LE(65536, pos); pos += 4;
    }
    assert.equal(pos, headerSize);
    blobs.push(header, stored);
    infos.push({ entryOffset: offset, storedLength: stored.length, uncompressedSize: file.data.length, method, hash, blockStart, blockEnd });
    offset += headerSize + stored.length;
  });
  return { data: Buffer.concat(blobs), infos };
}

function buildFooter(version, indexOffset, indexSize, { indexEncrypted = false, namesCount } = {}) {
  const parts = [];
  if (version >= 7) parts.push(Buffer.alloc(16, 0x22));
  if (version >= 4) parts.push(u8(indexEncrypted ? 1 : 0));
  parts.push(u32(0x5a6f12e1), u32(version), u64(indexOffset), u64(indexSize), Buffer.alloc(20, 0x33));
  if (version === 9) parts.push(u8(0));
  const count = version === 8 ? (namesCount ?? 4) : version >= 9 ? 5 : 0;
  for (let index = 0; index < count; index += 1) {
    const name = Buffer.alloc(32);
    name.write(NAMES[index], 0, "latin1");
    parts.push(name);
  }
  return Buffer.concat(parts);
}

function buildLegacyPak(version, files, { namesCount, indexEncrypted = false, utf16Paths = false } = {}) {
  const enriched = files.map((file) => ({ ...file, namesCount }));
  const { data, infos } = buildLocal(version, enriched);
  const names = version === 8 ? (namesCount ?? 4) : version >= 9 ? 5 : 0;
  const methodBytes = version === 8 && names === 4 ? 1 : 4;
  const parts = [fstring("/"), u32(files.length)];
  files.forEach((file, index) => {
    const info = infos[index];
    parts.push(fstring(file.path, utf16Paths && index === 0));
    parts.push(u64(info.entryOffset), u64(info.storedLength), u64(info.uncompressedSize));
    parts.push(methodBytes === 1 ? u8(info.method) : u32(info.method));
    if (version === 1) parts.push(u64(LARGE));
    parts.push(info.hash);
    if (version >= 3) {
      if (info.method !== 0) parts.push(u32(1), u64(info.blockStart), u64(info.blockEnd));
      parts.push(u8(0), u32(65536));
    }
  });
  const index = Buffer.concat(parts);
  const indexOffset = data.length;
  const footer = buildFooter(version, indexOffset, index.length, { indexEncrypted, namesCount: names });
  return Buffer.concat([data, index, footer]);
}

function buildModernPak(version, files, { indexEncrypted = false, hasNames = true } = {}) {
  const enriched = files.map((file) => ({ ...file, namesCount: 5 }));
  const { data, infos } = buildLocal(version, enriched);
  const encoded = infos.map((info) => {
    const compressed = info.method !== 0;
    const blockCount = compressed ? 1 : 0;
    let flags = 32 & 0x3f;
    flags = (flags | (blockCount << 6) | (compressed ? 1 << 23 : 0) | (1 << 29) | (1 << 30) | (1 << 31)) >>> 0;
    const fields = [u32(flags), u32(info.entryOffset), u32(info.uncompressedSize)];
    if (compressed) fields.push(u32(info.storedLength));
    return Buffer.concat(fields);
  });
  // Layout as in the engine and in the repak library: one block of packed records, then full records for the rest.
  const packed = [];
  const plain = [];
  const places = files.map((file, index) => {
    if (file.isDeleted) return -(2 ** 31);
    if (!file.isPlain) {
      const place = Buffer.concat(packed).length;
      packed.push(encoded[index]);
      return place;
    }
    const info = infos[index];
    plain.push(Buffer.concat([
      u64(info.entryOffset), u64(info.storedLength), u64(info.uncompressedSize), u32(info.method), info.hash,
      ...(info.method === 0 ? [] : [u32(1), u64(info.blockStart), u64(info.blockEnd)]), u8(0), u32(65536),
    ]));
    return -plain.length;
  });
  const directory = Buffer.concat([
    u32(2), fstring("/"), u32(0), fstring("files/"), u32(files.length),
    ...files.flatMap((file, index) => [fstring(file.path.replace(/^files\//, "")), i32(places[index])]),
  ]);
  const directoryOffset = data.length;
  const packedBlock = Buffer.concat(packed);
  const primary = Buffer.concat([
    fstring("/"), u32(files.length), u64(LARGE),
    u32(1), u64(directoryOffset), u64(0), Buffer.alloc(20),
    ...(hasNames ? [u32(1), u64(directoryOffset), u64(directory.length), Buffer.alloc(20)] : [u32(0)]),
    u32(packedBlock.length), packedBlock, u32(plain.length), ...plain,
  ]);
  const indexOffset = directoryOffset + directory.length;
  const footer = buildFooter(version, indexOffset, primary.length, { indexEncrypted });
  return Buffer.concat([data, directory, primary, footer]);
}

function buildPak(version, files, options = {}) {
  return version >= 10 ? buildModernPak(version, files, options) : buildLegacyPak(version, files, options);
}

const plainFiles = [
  { path: "files/hello.txt", data: Buffer.from("hello world") },
  { path: "files/z.bin", data: Buffer.from("compressed payload for the pak test") },
];
const compressedFiles = [
  { path: "files/hello.txt", data: Buffer.from("hello world") },
  { path: "files/z.bin", data: Buffer.from("compressed payload for the pak test"), method: 1 },
];

const versions = [
  { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 },
  { version: 7 }, { version: 8, namesCount: 4 }, { version: 8, namesCount: 5 }, { version: 9 },
  { version: 10 }, { version: 11 },
];

test("Unreal PAK matches and lists every footer version", () => {
  for (const item of versions) {
    const sample = buildPak(item.version, compressedFiles, item);
    const reader = bufferReader(sample);
    assert.equal(unrealPakParser.matches(reader, "game.pak"), true, `version ${item.version}/${item.namesCount}`);
    const report = unrealPakParser.inspect(reader, { name: "game.pak", offset: 0, limit: 10 });
    assert.equal(report.facts[1][1], String(item.version));
    assert.deepEqual(report.lists[0].rows, [
      "files/hello.txt  11 B",
      "files/z.bin  35 B  (zlib)",
    ]);
    assert.equal(unrealPakParser.matches(bufferReader(Buffer.from("not a pak")), "game.pak"), false);
  }
});

test("Unreal PAK paging and openEntry for plain and zlib files", () => {
  for (const item of versions) {
    const sample = buildPak(item.version, compressedFiles, item);
    const reader = bufferReader(sample);
    const page = unrealPakParser.inspect(reader, { name: "x.pak", offset: 1, limit: 1 });
    assert.deepEqual(page.lists[0].rows, ["files/z.bin  35 B  (zlib)"]);
    assert.equal(unrealPakParser.openEntry(reader, "FILES\\HELLO.TXT").reader.text(0, 11), "hello world", `plain version ${item.version}/${item.namesCount}`);
    assert.equal(unrealPakParser.openEntry(reader, "files/z.bin").reader.text(0, 35), "compressed payload for the pak test", `zlib version ${item.version}/${item.namesCount}`);
    assert.throws(() => unrealPakParser.openEntry(reader, "files/nope.txt"), FormatError);
  }
});

test("Unreal PAK reads UTF-16 paths and rejects unsupported methods by name", () => {
  const utf16 = buildLegacyPak(5, [{ path: "files/é.txt", data: Buffer.from("utf") }], { utf16Paths: true });
  assert.equal(unrealPakParser.openEntry(bufferReader(utf16), "files/é.txt").reader.text(0, 3), "utf");
  const gzip = buildPak(7, [{ path: "files/a.bin", data: Buffer.from("abc"), method: 2 }]);
  const report = unrealPakParser.inspect(bufferReader(gzip), { name: "x.pak", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["files/a.bin  3 B  (gzip)"]);
  assert.throws(() => unrealPakParser.openEntry(bufferReader(gzip), "files/a.bin"), /Gzip/);
  const padded = buildPak(8, [{ path: "files/a.bin", data: Buffer.from("abc"), method: 3 }], { namesCount: 4 });
  assert.throws(() => unrealPakParser.openEntry(bufferReader(padded), "files/a.bin"), /Oodle/);
});

test("Unreal PAK reports an encrypted index and refuses to open files", () => {
  const sample = buildPak(7, plainFiles, { indexEncrypted: true });
  const reader = bufferReader(sample);
  const report = unrealPakParser.inspect(reader, { name: "x.pak", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, []);
  assert.match(report.notes.join(" "), /encrypted/);
  assert.throws(() => unrealPakParser.openEntry(reader, "files/hello.txt"), /encrypted/);
});

test("Unreal PAK throws FormatError for truncated files", () => {
  for (const item of [{ version: 3 }, { version: 8, namesCount: 4 }, { version: 9 }, { version: 11 }]) {
    const sample = buildPak(item.version, compressedFiles, item);
    assert.throws(() => unrealPakParser.inspect(bufferReader(sample.subarray(0, 10)), { name: "x.pak", offset: 0, limit: 10 }), FormatError);
    assert.throws(() => unrealPakParser.inspect(bufferReader(sample.subarray(0, sample.length - 5)), { name: "x.pak", offset: 0, limit: 10 }), FormatError);
  }
  const noFooterMagic = Buffer.from(buildPak(4, plainFiles));
  noFooterMagic.writeUInt32LE(0, noFooterMagic.length - 44);
  assert.throws(() => unrealPakParser.inspect(bufferReader(noFooterMagic), { name: "x.pak", offset: 0, limit: 10 }), FormatError);
});

test("Unreal PAK 11 reads full records, leaves out deleted files and lists archives without names", () => {
  const files = [
    { path: "files/a.txt", data: Buffer.from("packed one") },
    { path: "files/b.txt", data: Buffer.from("full record"), isPlain: true },
    { path: "files/gone.txt", data: Buffer.from("removed by a patch"), isDeleted: true },
    { path: "files/c.txt", data: Buffer.from("full and compressed"), isPlain: true, method: 1 },
    { path: "files/d.txt", data: Buffer.from("packed two"), method: 1 },
  ];
  const reader = bufferReader(buildPak(11, files));
  const { rows } = unrealPakParser.inspect(reader, { name: "x.pak", offset: 0, limit: 10 }).lists[0];
  assert.deepEqual(rows, ["files/a.txt  10 B", "files/b.txt  11 B", "files/c.txt  19 B  (zlib)", "files/d.txt  10 B  (zlib)"]);
  for (const file of files.filter((item) => !item.isDeleted)) {
    assert.equal(unrealPakParser.openEntry(reader, file.path).reader.text(0, file.data.length), file.data.toString(), file.path);
  }
  const nameless = unrealPakParser.inspect(bufferReader(buildPak(11, plainFiles, { hasNames: false })), { name: "x.pak", offset: 0, limit: 10 });
  assert.deepEqual(nameless.lists[0].rows, ["#0  11 B", "#1  35 B"]);
  assert.match(nameless.notes.join("\n"), /does not store file names/);
});
