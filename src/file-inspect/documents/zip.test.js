import test from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateRawSync } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { zipParser } from "./zip.js";

function buildZip(entries, { zip64 = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name, "utf8");
    const raw = Buffer.from(item.data);
    const data = item.compress ? deflateRawSync(raw) : raw;
    const method = item.compress ? 8 : 0;
    const flags = 0x0800 | (item.encrypted ? 1 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    if (zip64) {
      const extra = Buffer.alloc(12);
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(offset), 4);
      central.writeUInt16LE(extra.length, 30);
      centralParts.push(central, name, extra);
    } else {
      centralParts.push(central, name);
    }
    offset += local.length + name.length + data.length;
  }
  const central = Buffer.concat(centralParts);
  if (zip64) {
    const zip64Record = Buffer.alloc(56);
    zip64Record.writeUInt32LE(0x06064b50, 0);
    zip64Record.writeBigUInt64LE(44n, 4);
    zip64Record.writeUInt16LE(45, 12);
    zip64Record.writeUInt16LE(45, 14);
    zip64Record.writeBigUInt64LE(BigInt(entries.length), 24);
    zip64Record.writeBigUInt64LE(BigInt(entries.length), 32);
    zip64Record.writeBigUInt64LE(BigInt(central.length), 40);
    zip64Record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + central.length), 8);
    locator.writeUInt32LE(1, 16);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    return Buffer.concat([...localParts, central, zip64Record, locator, eocd]);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

const sample = buildZip([
  { name: "docs/readme.txt", data: "hello world", compress: true },
  { name: "image.bin", data: Buffer.alloc(10, 65) },
  { name: "secret.txt", data: "hidden", encrypted: true },
]);

test("lists entries with sizes and marks, and pages them", () => {
  const reader = bufferReader(sample);
  assert.equal(zipParser.matches(reader, "x.zip"), true);
  const report = zipParser.inspect(reader, { name: "x.zip", offset: 0, limit: 10 });
  assert.equal(report.lists[0].total, 3);
  assert.match(report.lists[0].rows[0], /^docs\/readme\.txt {2}11 B$/);
  assert.match(report.lists[0].rows[2], /secret\.txt {2}6 B {2}\(encrypted\)$/);
  const paged = zipParser.inspect(reader, { name: "x.zip", offset: 1, limit: 1 });
  assert.deepEqual(paged.lists[0].rows.length, 1);
  assert.match(paged.lists[0].rows[0], /^image\.bin /);
});

test("opens stored and deflated entries", () => {
  const reader = bufferReader(sample);
  const text = zipParser.openEntry(reader, "docs/README.txt").reader;
  assert.equal(text.text(0, 11), "hello world");
  const stored = zipParser.openEntry(bufferReader(sample), "image.bin").reader;
  assert.equal(stored.size, 10);
  assert.equal(stored.u8(0), 65);
});

test("refuses missing, encrypted and truncated entries", () => {
  const reader = bufferReader(sample);
  assert.throws(() => zipParser.openEntry(reader, "nope.txt"), FormatError);
  assert.throws(() => zipParser.openEntry(bufferReader(sample), "secret.txt"), /encrypted/);
  const damaged = Buffer.from(sample);
  damaged[0] = 0;
  assert.throws(() => zipParser.openEntry(bufferReader(damaged), "docs/readme.txt"), FormatError);
  for (const cut of [0, 20, 60, sample.length - 10]) {
    assert.throws(() => zipParser.inspect(bufferReader(sample.subarray(0, cut)), { offset: 0, limit: 10 }), FormatError);
  }
});

test("checks the unpacked size and CRC of stored and deflated entries", () => {
  for (const compress of [false, true]) {
    const archive = buildZip([{ name: "a.txt", data: "hello world", compress }]);
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(central >= 0);
    const badCrc = Buffer.from(archive);
    badCrc[central + 16] ^= 0x01;
    assert.throws(() => zipParser.openEntry(bufferReader(badCrc), "a.txt"), /CRC/, `CRC compress=${compress}`);
    const badSize = Buffer.from(archive);
    badSize.writeUInt32LE(12, central + 24);
    assert.throws(() => zipParser.openEntry(bufferReader(badSize), "a.txt"), /size/i, `size compress=${compress}`);
  }
});

test("reads ZIP64 directory records", () => {
  const archive = buildZip([{ name: "a.txt", data: "zip64" }], { zip64: true });
  const report = zipParser.inspect(bufferReader(archive), { offset: 0, limit: 10 });
  assert.equal(report.lists[0].rows[0], "a.txt  5 B");
  assert.equal(zipParser.openEntry(bufferReader(archive), "a.txt").reader.text(0, 5), "zip64");
});
