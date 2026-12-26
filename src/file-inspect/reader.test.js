import test from "node:test";
import assert from "node:assert/strict";
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { FormatError, bufferReader, fileReader } from "./reader.js";
import { entryKey, findEntry, formatSize, inflateBounded, pageOf } from "./format.js";

test("reads numbers in both byte orders and refuses what lies outside the file", () => {
  const reader = bufferReader(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.equal(reader.u8(7), 8);
  assert.equal(reader.u16(0), 0x0201);
  assert.equal(reader.u16(0, "big"), 0x0102);
  assert.equal(reader.u32(0), 0x04030201);
  assert.equal(reader.u32(4, "big"), 0x05060708);
  for (const read of [() => reader.u8(8), () => reader.u16(7), () => reader.u32(-1), () => reader.bytes(0, 9), () => reader.bytes(NaN, 1),
    () => reader.bytes(0.5, 1), () => reader.slice(4, 5), () => reader.cString(8)]) {
    assert.throws(read, FormatError);
  }
  assert.throws(() => reader.u64(0), /too large to be a size/);
  assert.equal(bufferReader(Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])).u64(0), 1);
});

test("text ends at NUL, and text without an end is refused", () => {
  const reader = bufferReader(Buffer.from("ab\0cdé\0xyz"));
  assert.equal(reader.text(0, 5), "ab");
  assert.deepEqual(reader.cString(3), { text: "cdé", next: 8 });
  assert.throws(() => reader.cString(8), /has no end/);
  assert.equal(bufferReader(Buffer.from("hi\0x", "utf16le")).text(0, 8, "utf16le"), "hi");
  assert.equal(reader.startsWith("ab\0"), true);
  assert.equal(reader.startsWith([0x63], 3), true);
  assert.equal(reader.startsWith("longer than the file"), false);
});

test("one budget covers a reader and its slices", () => {
  const limits = { maxReadBytes: 80, maxTotalBytes: 120 };
  const reader = bufferReader(Buffer.alloc(1000), { limits });
  assert.throws(() => reader.bytes(0, 81), /over the limit of 80 bytes/);
  reader.slice(100, 200).bytes(0, 80);
  assert.throws(() => reader.bytes(0, 41), /more reading than one inspection allows/);
  assert.equal(reader.bytes(0, 40).length, 40);
});

test("very many small reads use up the budget too", () => {
  const reader = bufferReader(Buffer.alloc(8), { limits: { maxReadBytes: 80, maxTotalBytes: 3200 } });
  for (let count = 0; count < 100; count += 1) reader.u8(0);
  assert.throws(() => reader.u8(0), /more reading than one inspection allows/);
});

test("small and large reads of a file agree with its bytes in any order", () => {
  const folder = mkdtempSync(join(tmpdir(), "hub-inspect-"));
  const bytes = Buffer.from(Array.from({ length: 40_000 }, (_, index) => (index * 7) % 251));
  const file = join(folder, "data.bin");
  writeFileSync(file, bytes);
  const descriptor = openSync(file, "r");
  try {
    const reader = fileReader(descriptor, bytes.length);
    for (const [offset, length] of [[0, 4], [8190, 4], [4, 4096], [39_996, 4], [39_990, 10], [100, 20_000], [0, 1], [31_000, 4097], [8191, 2]]) {
      const part = reader.bytes(offset, length);
      assert.deepEqual(part, bytes.subarray(offset, offset + length), `${offset}+${length}`);
      part.fill(0);
    }
  } finally {
    closeSync(descriptor);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a slice cannot read past its own end", () => {
  const part = bufferReader(Buffer.from("0123456789")).slice(2, 3);
  assert.equal(part.text(0, 3), "234");
  assert.throws(() => part.u8(3), FormatError);
});

test("reads a real file through its descriptor", () => {
  const folder = mkdtempSync(join(tmpdir(), "hub-inspect-"));
  try {
    const file = join(folder, "a b.bin");
    writeFileSync(file, "header-body");
    const descriptor = openSync(file, "r");
    try {
      const reader = fileReader(descriptor, fstatSync(descriptor).size);
      assert.equal(reader.text(7, 4), "body");
      assert.throws(() => fileReader(descriptor, 50).bytes(0, 50), /became shorter/);
    } finally {
      closeSync(descriptor);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("shared helpers: sizes, pages, names and bounded unpacking", () => {
  assert.deepEqual([0, 1023, 1024, 1536, 5 * 1024 ** 3, -1, NaN].map(formatSize), ["0 B", "1023 B", "1.0 KB", "1.5 KB", "5.0 GB", "unknown size", "unknown size"]);
  assert.deepEqual(pageOf("Files", ["a", "b", "c"], { offset: 1, limit: 1 }, (item) => item.toUpperCase()), { heading: "Files", total: 3, rows: ["B"] });
  assert.equal(entryKey("\\Maps\\E1M1.bsp"), "maps/e1m1.bsp");
  assert.equal(findEntry([{ name: "Maps/A.txt" }], "./maps/a.TXT", (entry) => entry.name).name, "Maps/A.txt");
  const distinctCase = [{ name: "A.txt" }, { name: "a.txt" }];
  assert.equal(findEntry(distinctCase, "a.txt", (entry) => entry.name).name, "a.txt");
  assert.equal(findEntry(distinctCase, "A.txt", (entry) => entry.name).name, "A.txt");
  assert.equal(findEntry([{ name: "A.txt" }], "a.txt", (entry) => entry.name).name, "A.txt");
  const shown = [{ name: "a\u0085b" }, { name: "a?b" }];
  assert.equal(findEntry(shown, "a?b", (entry) => entry.name), shown[1], "a real name comes first");
  assert.equal(findEntry(shown.slice(0, 1), "A?b", (entry) => entry.name), shown[0], "a name as the list shows it");
  const nearlyShown = [{ name: "a?b" }, { name: "A\u0085b" }];
  assert.equal(findEntry(nearlyShown, "A?b", (entry) => entry.name), nearlyShown[1], "the case that the list shows comes before any case");
  assert.throws(() => findEntry([], "x", (entry) => entry.name), /no such file/);
  const data = Buffer.alloc(1000, 7);
  assert.deepEqual(inflateBounded(deflateSync(data)), data);
  assert.deepEqual(inflateBounded(deflateRawSync(data), { raw: true }), data);
  assert.throws(() => inflateBounded(deflateSync(data), { maxBytes: 999 }), /over the limit/);
  assert.throws(() => inflateBounded(Buffer.from("nonsense")), /damaged/);
});

test("text up to a NUL is found across the steps it is read in, and costs about its own length", () => {
  for (const length of [0, 63, 64, 65, 319, 320, 321, 4095]) {
    const text = "é".repeat(length >> 1) + "x".repeat(length & 1);
    const reader = bufferReader(Buffer.concat([Buffer.from(text), Buffer.from([0]), Buffer.alloc(5000, 1)]));
    assert.deepEqual(reader.cString(0), { text, next: length + 1 }, String(length));
  }
  assert.throws(() => bufferReader(Buffer.alloc(5000, 1)).cString(0), /has no end within 4096 bytes/);
  const many = bufferReader(Buffer.alloc(8192, "name\0"), { limits: { maxReadBytes: 8192, maxTotalBytes: 64 * 100 } });
  for (let index = 0; index < 100; index += 1) assert.equal(many.cString(index * 5).text, "name");
});

test("UTF-16 text ends at a whole NUL character, also across steps", () => {
  for (const text of ["", "Hi", "a".repeat(31), "a".repeat(32), "Ā".repeat(200)]) {
    const reader = bufferReader(Buffer.concat([Buffer.from(`${text}\0`, "utf16le"), Buffer.from("rest")]));
    assert.deepEqual(reader.cString(0, 4096, "utf16le"), { text, next: (text.length + 1) * 2 }, String(text.length));
  }
  assert.throws(() => bufferReader(Buffer.from("Hi", "utf16le")).cString(0, 4096, "utf16le"), FormatError);
  assert.throws(() => bufferReader(Buffer.from([0x41, 0, 0])).cString(0, 4096, "utf16le"), FormatError);
});
