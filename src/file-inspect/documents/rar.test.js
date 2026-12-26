import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { rar4Header, u32 } from "../../../dev/file-inspect-fixtures.js";
import { MAX_RAR_HEADER_BYTES, rarParser } from "./rar.js";

function u16(value) {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value & 0xFFFF);
  return out;
}

function vint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  do {
    let byte = Number(remaining % 128n);
    remaining /= 128n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function dosTime(date) {
  const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
  const day = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  return (day << 16) | time;
}

function rar4Main({ flags = 0x0010 } = {}) {
  const body = Buffer.alloc(6);
  return rar4Header(0x73, flags, body);
}

function rar4File({ name = "", rawName = null, data = Buffer.alloc(0), unpackedSize = data.length, method = 0x30, flags = 0x8000, mtime = new Date("2020-01-02T03:04:06Z"), encrypted = false, directory = false }) {
  const nameBytes = rawName ?? Buffer.from(name, "latin1");
  const effectiveFlags = flags
    | (encrypted ? 0x0004 : 0)
    | (directory ? 0x00e0 : 0);
  const body = Buffer.alloc(25 + nameBytes.length);
  body.writeUInt32LE(data.length, 0);
  body.writeUInt32LE(unpackedSize, 4);
  body[8] = 2;
  body.writeUInt32LE(crc32(data), 9);
  body.writeUInt32LE(dosTime(mtime), 13);
  body[17] = 29;
  body[18] = method;
  body.writeUInt16LE(nameBytes.length, 19);
  body.writeUInt32LE(0x20, 21);
  nameBytes.copy(body, 25);
  return Buffer.concat([rar4Header(0x74, effectiveFlags, body), data]);
}

function rar4End() {
  return rar4Header(0x7b, 0x4000, Buffer.alloc(0));
}

function buildRar4(files, { mainFlags = 0x0010 } = {}) {
  return Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00]),
    rar4Main({ flags: mainFlags }),
    ...files.flatMap((file) => (file instanceof Buffer ? [file] : [rar4File(file)])),
    rar4End(),
  ]);
}

function extraRecord(type, data) {
  const body = Buffer.concat([vint(type), data]);
  return Buffer.concat([vint(body.length), body]);
}

function rar5Block(type, { flags = 0, extra = Buffer.alloc(0), dataSize = null, fields = Buffer.alloc(0), data = Buffer.alloc(0) } = {}) {
  let headerFlags = flags;
  if (extra.length > 0) headerFlags |= 0x0001;
  if (dataSize !== null) headerFlags |= 0x0002;
  const parts = [vint(type), vint(headerFlags)];
  if (extra.length > 0) parts.push(vint(extra.length));
  if (dataSize !== null) parts.push(vint(dataSize));
  parts.push(fields, extra);
  const headerData = Buffer.concat(parts);
  const sizeField = vint(headerData.length);
  const crc = crc32(Buffer.concat([sizeField, headerData]));
  return Buffer.concat([u32(crc), sizeField, headerData, data]);
}

function rar5Main({ archiveFlags = 0, volumeNumber = null } = {}) {
  const fields = [vint(archiveFlags)];
  if (volumeNumber !== null) fields.push(vint(volumeNumber));
  return rar5Block(1, { fields: Buffer.concat(fields) });
}

function rar5File({ name, data = Buffer.alloc(0), unpackedSize = data.length, method = 0, mtime = new Date("2020-01-02T03:04:06Z"), encrypted = false, directory = false, split = false, withCrc = true, unknownSize = false, extra = null }) {
  let fileFlags = directory ? 0x0001 : 0;
  if (mtime !== null) fileFlags |= 0x0002;
  if (withCrc) fileFlags |= 0x0004;
  if (unknownSize) fileFlags |= 0x0008;
  const nameBytes = Buffer.from(name, "utf8");
  const compressionInfo = (method & 7) << 7;
  const fields = [
    vint(fileFlags),
    vint(unpackedSize),
    vint(directory ? 0x10 : 0x20),
  ];
  if (mtime !== null) fields.push(u32(Math.floor(mtime.getTime() / 1000)));
  if (withCrc) fields.push(u32(crc32(data)));
  fields.push(vint(compressionInfo), vint(1), vint(nameBytes.length), nameBytes);
  const extraBytes = extra ?? (encrypted ? extraRecord(0x01, Buffer.concat([vint(0), vint(0), Buffer.from([0]), Buffer.alloc(16)])) : Buffer.alloc(0));
  const block = rar5Block(2, {
    flags: split ? 0x0008 : 0,
    extra: extraBytes,
    dataSize: data.length,
    fields: Buffer.concat(fields),
    data,
  });
  return block;
}

function rar5Service({ name, data }) {
  const nameBytes = Buffer.from(name, "utf8");
  const fields = [
    vint(0x0004),
    vint(data.length),
    vint(0),
    u32(0),
    vint(0),
    vint(1),
    vint(nameBytes.length),
    nameBytes,
  ];
  return rar5Block(3, { dataSize: data.length, fields: Buffer.concat(fields), data });
}

function rar5Redirection({ type = 3, flags = 0, target }) {
  const targetBytes = Buffer.from(target, "utf8");
  return extraRecord(0x05, Buffer.concat([vint(type), vint(flags), vint(targetBytes.length), targetBytes]));
}

/** Times as WinRAR writes them: flag 1 for seconds since 1970 instead of the time of Windows, 2, 4 and 8 for the ones that follow. */
function rar5Time(flags, ...times) {
  return extraRecord(0x03, Buffer.concat([vint(flags), ...times]));
}

function rar5End() {
  return rar5Block(5, { fields: vint(0) });
}

function buildRar5(files, options = {}) {
  return Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00]),
    rar5Main(options),
    ...files.flatMap((file) => (file instanceof Buffer ? [file] : [rar5File(file)])),
    rar5End(),
  ]);
}

test("lists and opens stored RAR4 entries with dates, folders, encrypted and packed marks", () => {
  const archive = buildRar4([
    { name: "docs/readme.txt", data: Buffer.from("hello rar") },
    { name: "folder", data: Buffer.alloc(0), directory: true },
    { name: "secret.txt", data: Buffer.from("hidden"), encrypted: true },
    { name: "packed.bin", data: Buffer.from("packed data"), unpackedSize: 100, method: 0x33 },
  ]);
  const reader = bufferReader(archive);
  assert.equal(rarParser.matches(reader, "x.rar"), true);
  const report = rarParser.inspect(reader, { name: "x.rar", offset: 0, limit: 10 });
  assert.deepEqual(report.facts, [["Format", "RAR4"], ["Entries", "4"]]);
  assert.deepEqual(report.lists[0].rows, [
    "docs/readme.txt  9 B  2020-01-02 03:04  (stored)",
    "folder/  0 B  2020-01-02 03:04",
    "secret.txt  6 B  2020-01-02 03:04  (encrypted, stored)",
    "packed.bin  100 B  2020-01-02 03:04  (method 3)",
  ]);
  assert.match(report.notes.join(" "), /encrypted/i);
  assert.match(report.notes.join(" "), /RAR compression/i);
  assert.equal(rarParser.openEntry(bufferReader(archive), "DOCS\\README.TXT").reader.text(0, 9), "hello rar");
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "folder"), /folder/);
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "secret.txt"), /password/);
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "packed.bin"), /RAR packing/);
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "missing.txt"), FormatError);
});

test("lists and opens stored RAR5 entries, service headers and UTF-8 names", () => {
  const archive = buildRar5([
    rar5Service({ name: "CMT", data: Buffer.from("a comment") }),
    {
      name: "docs/readme.txt",
      data: Buffer.from("hello rar 5"),
    },
    {
      name: "caf\u00e9.txt",
      data: Buffer.from("coffee"),
    },
    { name: "folder", data: Buffer.alloc(0), directory: true },
    { name: "secret.txt", data: Buffer.from("hidden"), encrypted: true },
    { name: "packed.bin", data: Buffer.from("packed"), unpackedSize: 50, method: 4 },
  ]);
  const reader = bufferReader(archive);
  assert.equal(rarParser.matches(reader, "x.rar"), true);
  const report = rarParser.inspect(reader, { name: "x.rar", offset: 0, limit: 10 });
  assert.deepEqual(report.facts, [["Format", "RAR5"], ["Entries", "5"]]);
  assert.deepEqual(report.lists[0].rows, [
    "docs/readme.txt  11 B  2020-01-02 03:04  (stored)",
    "caf\u00e9.txt  6 B  2020-01-02 03:04  (stored)",
    "folder/  0 B  2020-01-02 03:04",
    "secret.txt  6 B  2020-01-02 03:04  (encrypted, stored)",
    "packed.bin  50 B  2020-01-02 03:04  (method 4)",
  ]);
  assert.equal(rarParser.openEntry(bufferReader(archive), "docs/readme.txt").reader.text(0, 11), "hello rar 5");
  assert.equal(rarParser.openEntry(bufferReader(archive), "caf\u00e9.txt").reader.text(0, 6), "coffee");
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "folder"), /folder/);
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "secret.txt"), /password/);
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "packed.bin"), /RAR packing/);
});

test("decodes RAR4 Unicode names and falls back to the plain name when the coded part is damaged", () => {
  const nameOf = (hex) => {
    const archive = buildRar4([rar4File({ rawName: Buffer.from(hex.replaceAll(" ", ""), "hex"), flags: 0x8200, data: Buffer.from("x") })]);
    const [row] = rarParser.inspect(bufferReader(archive), { name: "u.rar", offset: 0, limit: 10 }).lists[0].rows;
    const name = row.split("  ")[0];
    assert.equal(rarParser.openEntry(bufferReader(archive), name).reader.text(0, 1), "x");
    return name;
  };
  // Made by WinRAR: "in\?bersicht ??.md" for older programs, then the coded name.
  const plain = "69 6e 5c 9a 62 65 72 73 69 63 68 74 20 3f 3f 2e 6d 64 00";
  assert.equal(nameOf(`${plain} 65 cd 01 dc 07 e5 b0 2c 67 01`), "in\\\u00dcbersicht \u65e5\u672c.md");
  // Four letters of the plain name with 0xf0 added to each, which goes around, in the block of the high byte.
  assert.equal(nameOf("20 21 22 23 00 04 c0 82 f0"), "\u0410\u0411\u0412\u0413");
  for (const [damage, coded] of [["cut off", "65 cd 01 dc 07 e5 b0 2c"], ["more letters than the plain name has", "65 70 e5 12"], ["empty", ""]]) {
    assert.equal(nameOf(`${plain} ${coded}`), "in\\?bersicht ??.md", damage);
  }
});

test("ignores the RAR5 placeholder of an unknown size, which WinRAR writes as the largest number", () => {
  const placeholder = 0x7fffffffffffffffn;
  const stored = buildRar5([{ name: "a.txt", data: Buffer.from("hi"), unpackedSize: placeholder, unknownSize: true }]);
  const storedReport = rarParser.inspect(bufferReader(stored), { name: "u.rar", offset: 0, limit: 10 });
  assert.equal(storedReport.lists[0].rows[0], "a.txt  2 B  2020-01-02 03:04  (stored)");
  assert.equal(rarParser.openEntry(bufferReader(stored), "a.txt").reader.text(0, 2), "hi");
  const packed = buildRar5([{ name: "p.bin", data: Buffer.from("packed"), unpackedSize: placeholder, unknownSize: true, method: 4 }]);
  const packedReport = rarParser.inspect(bufferReader(packed), { name: "u.rar", offset: 0, limit: 10 });
  assert.match(packedReport.lists[0].rows[0], /^p\.bin {2}unknown size /);
  assert.throws(() => rarParser.openEntry(bufferReader(packed), "p.bin"), /RAR packing/);
});

test("lists links and copies in RAR5 with their target and says where they lead instead of opening them", () => {
  const kinds = [[1, "symbolic link"], [2, "symbolic link"], [3, "junction"], [4, "hard link"], [5, "copy"], [9, "link"]];
  const archive = buildRar5([
    { name: "a", data: Buffer.from("hello") },
    ...kinds.map(([type]) => ({ name: `to${type}`, extra: rar5Redirection({ type, target: "a\u0007\u061cb" }) })),
  ]);
  const { rows } = rarParser.inspect(bufferReader(archive), { name: "r.rar", offset: 0, limit: 10 }).lists[0];
  assert.deepEqual(rows.slice(1), kinds.map(([type, kind]) => `to${type} -> a??b  0 B  2020-01-02 03:04  (${kind})`));
  for (const [type, kind] of kinds) {
    assert.throws(() => rarParser.openEntry(bufferReader(archive), `to${type}`), { name: "FormatError", message: `The entry is only a ${kind} without content of its own. It leads to a??b` });
  }
});

test("reads RAR5 modification times from the file-time extra record", () => {
  const windows = Buffer.from("6335abbcd194dd01", "hex"); // from an archive of WinRAR
  const other = Buffer.alloc(8, 1);
  const rowsOf = (extra) => {
    const archive = buildRar5([{ name: "a", data: Buffer.from("x"), mtime: null, extra }]);
    return rarParser.inspect(bufferReader(archive), { name: "t.rar", offset: 0, limit: 10 }).lists[0].rows;
  };
  assert.deepEqual(rowsOf(rar5Time(0x02, windows)), ["a  1 B  2026-12-26 00:40  (stored)"]);
  assert.deepEqual(rowsOf(rar5Time(0x0e, windows, other, other)), ["a  1 B  2026-12-26 00:40  (stored)"]);
  assert.deepEqual(rowsOf(rar5Time(0x03, u32(1577934246))), ["a  1 B  2020-01-02 03:04  (stored)"]);
  assert.deepEqual(rowsOf(rar5Time(0x13, u32(1577934246), u32(999))), ["a  1 B  2020-01-02 03:04  (stored)"], "with nanoseconds");
  assert.deepEqual(rowsOf(rar5Time(0x0c, other, other)), ["a  1 B  unknown date  (stored)"], "only when it was made and read");
  assert.throws(() => rowsOf(rar5Time(0x02, u32(1))), /cut off/);
});

test("notes multi-volume archives and encrypted headers", () => {
  const volume4 = buildRar4([{ name: "a.txt", data: Buffer.from("x") }], { mainFlags: 0x0011 });
  const report4 = rarParser.inspect(bufferReader(volume4), { name: "v.rar", offset: 0, limit: 10 });
  assert.match(report4.notes.join(" "), /multi-volume/i);
  const volume5 = buildRar5([{ name: "a.txt", data: Buffer.from("x") }], { archiveFlags: 0x0001, volumeNumber: 1 });
  const report5 = rarParser.inspect(bufferReader(volume5), { name: "v.rar", offset: 0, limit: 10 });
  assert.match(report5.notes.join(" "), /multi-volume/i);

  const encrypted4 = Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00]),
    rar4Main({ flags: 0x0090 }),
    rar4End(),
  ]);
  assert.throws(() => rarParser.openEntry(bufferReader(encrypted4), "a.txt"), /headers are encrypted/);
  const encrypted4Report = rarParser.inspect(bufferReader(encrypted4), { name: "e.rar", offset: 0, limit: 10 });
  assert.deepEqual(encrypted4Report.lists, []);
  assert.match(encrypted4Report.notes.join(" "), /password/i);

  const encrypted5 = Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00]),
    rar5Block(4, { fields: Buffer.concat([vint(0), vint(0), Buffer.from([0]), Buffer.alloc(16)]) }),
  ]);
  assert.throws(() => rarParser.openEntry(bufferReader(encrypted5), "a.txt"), /headers are encrypted/);
  const encrypted5Report = rarParser.inspect(bufferReader(encrypted5), { name: "e5.rar", offset: 0, limit: 10 });
  assert.deepEqual(encrypted5Report.lists, []);
  assert.match(encrypted5Report.notes.join(" "), /password/i);
});

test("refuses damaged header CRCs, cut files, and huge RAR5 headers", () => {
  const archive4 = buildRar4([{ name: "a.txt", data: Buffer.from("hello rar") }]);
  const bad4 = Buffer.from(archive4);
  bad4[35] ^= 0xFF;
  assert.throws(() => rarParser.inspect(bufferReader(bad4), { name: "bad.rar", offset: 0, limit: 10 }), /CRC/i);
  const archive5 = buildRar5([{ name: "a.txt", data: Buffer.from("hello rar") }]);
  const bad5 = Buffer.from(archive5);
  bad5[13] ^= 0xFF;
  assert.throws(() => rarParser.inspect(bufferReader(bad5), { name: "bad.rar", offset: 0, limit: 10 }), /CRC/i);
  for (const cut of [0, 3, 7, 10, archive4.length - 3]) {
    assert.throws(() => rarParser.inspect(bufferReader(archive4.subarray(0, cut)), { name: "cut.rar", offset: 0, limit: 10 }), FormatError);
  }
  for (const cut of [0, 3, 8, 11, archive5.length - 3]) {
    assert.throws(() => rarParser.inspect(bufferReader(archive5.subarray(0, cut)), { name: "cut.rar", offset: 0, limit: 10 }), FormatError);
  }
  const huge = Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00]),
    Buffer.alloc(4),
    vint(MAX_RAR_HEADER_BYTES + 1),
  ]);
  assert.throws(() => rarParser.inspect(bufferReader(huge), { name: "huge.rar", offset: 0, limit: 10 }), /over the limit/);
});

test("pages rows and limits stored reads to the entry size", () => {
  const big = Buffer.alloc(9000, 0x61);
  const archive = buildRar5([{ name: "big.txt", data: big, unpackedSize: 9 * 1024 * 1024 }]);
  assert.throws(() => rarParser.openEntry(bufferReader(archive), "big.txt"), /over the limit/);
  const smallArchive = buildRar5([{ name: "a.txt", data: Buffer.from("a") }, { name: "b.txt", data: Buffer.from("b") }]);
  const paged = rarParser.inspect(bufferReader(smallArchive), { name: "p.rar", offset: 1, limit: 1 });
  assert.equal(paged.lists[0].rows.length, 1);
  assert.match(paged.lists[0].rows[0], /^b\.txt /);
});

test("checks stored data CRCs and packed and unpacked sizes", () => {
  for (const build of [
    () => buildRar4([{ name: "a.txt", data: Buffer.from("hello rar") }]),
    () => buildRar5([{ name: "a.txt", data: Buffer.from("hello rar") }]),
  ]) {
    const archive = build();
    const at = archive.indexOf(Buffer.from("hello rar"));
    assert.ok(at > 0);
    archive[at] ^= 1;
    assert.throws(() => rarParser.openEntry(bufferReader(archive), "a.txt"), /CRC/, "stored data CRC");
  }
  for (const archive of [
    buildRar4([{ name: "a.txt", data: Buffer.from("hello"), unpackedSize: 6 }]),
    buildRar5([{ name: "a.txt", data: Buffer.from("hello"), unpackedSize: 6 }]),
    buildRar4([{ name: "a.txt", data: Buffer.from("hello"), unpackedSize: 3 }]),
    buildRar5([{ name: "a.txt", data: Buffer.from("hello"), unpackedSize: 3 }]),
  ]) {
    assert.throws(() => rarParser.openEntry(bufferReader(archive), "a.txt"), /cut off|packed.*unpacked|size/i);
  }
  const noCrc = buildRar5([{ name: "a.txt", data: Buffer.from("hi"), withCrc: false }]);
  assert.equal(rarParser.openEntry(bufferReader(noCrc), "a.txt").reader.text(0, 2), "hi");
});

test("refuses header CRCs of zero and cleans control and bidirectional characters from names", () => {
  const files4 = [{ name: "a.txt", data: Buffer.from("hi") }];
  const files5 = [{ name: "a.txt", data: Buffer.from("hi") }];
  const zeroCases = [
    [buildRar4(files4), 7, 2],
    [buildRar4(files4), 7 + rar4Main().length, 2],
    [buildRar5(files5), 8, 4],
    [buildRar5(files5), 8 + rar5Main().length, 4],
  ];
  for (const [archive, offset, bytes] of zeroCases) {
    for (let index = 0; index < bytes; index += 1) archive[offset + index] = 0;
    assert.throws(
      () => rarParser.inspect(bufferReader(archive), { name: "zero.rar", offset: 0, limit: 10 }),
      /CRC/,
    );
  }

  const name = "a\u007f\u0080\u009f\u061c\u200e\u200f\u2028\u202e\u2066\u2069\ufeffb.txt";
  const archive = buildRar5([{ name, data: Buffer.from("x") }]);
  const report = rarParser.inspect(bufferReader(archive), { name: "clean.rar", offset: 0, limit: 10 });
  assert.equal(report.lists[0].rows[0].split("  ")[0], "a???????????b.txt");
  assert.doesNotMatch(report.lists[0].rows[0], /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/);
});
