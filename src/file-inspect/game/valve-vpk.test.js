import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { valveVpkParser } from "./valve-vpk.js";

function buildTree(files, dataOffsets) {
  const parts = [];
  const zero = Buffer.from([0]);
  const text = (value) => Buffer.concat([Buffer.from(value, "latin1"), zero]);
  const extensions = new Map();
  files.forEach((file, index) => {
    const ext = file.ext === "" ? " " : file.ext;
    const path = file.path === "" ? " " : file.path;
    if (!extensions.has(ext)) extensions.set(ext, new Map());
    const paths = extensions.get(ext);
    if (!paths.has(path)) paths.set(path, []);
    paths.get(path).push({ ...file, index });
  });
  for (const [ext, paths] of extensions) {
    parts.push(text(ext));
    for (const [path, names] of paths) {
      parts.push(text(path));
      for (const file of names) {
        parts.push(text(file.name));
        const record = Buffer.alloc(18 + file.preload.length);
        record.writeUInt32LE(0, 0);
        record.writeUInt16LE(file.preload.length, 4);
        record.writeUInt16LE(file.archiveIndex, 6);
        record.writeUInt32LE(file.archiveIndex === 0x7fff ? dataOffsets[file.index] : 0, 8);
        record.writeUInt32LE(file.data.length, 12);
        record.writeUInt16LE(0xffff, 16);
        file.preload.copy(record, 18);
        parts.push(record);
      }
      parts.push(zero);
    }
    parts.push(zero);
  }
  parts.push(zero);
  return Buffer.concat(parts);
}

function buildVpk(version, files) {
  const headerBytes = version === 2 ? 28 : 12;
  let dataOffset = 0;
  const dataOffsets = files.map((file) => {
    if (file.archiveIndex !== 0x7fff) return 0;
    const at = dataOffset;
    dataOffset += file.data.length;
    return at;
  });
  const tree = buildTree(files, dataOffsets);
  const header = Buffer.alloc(headerBytes);
  header.writeUInt32LE(0x55aa1234, 0);
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(tree.length, 8);
  if (version === 2) {
    header.writeUInt32LE(dataOffset, 12);
    header.writeUInt32LE(0, 16);
    header.writeUInt32LE(0, 20);
    header.writeUInt32LE(0, 24);
  }
  const data = Buffer.concat(files.filter((file) => file.archiveIndex === 0x7fff).map((file) => file.data));
  return Buffer.concat([header, tree, data]);
}

const files = [
  { ext: "bsp", path: "maps", name: "e1m1", preload: Buffer.from("PRE"), archiveIndex: 0x7fff, data: Buffer.from("BODY") },
  { ext: "txt", path: "", name: "readme", preload: Buffer.alloc(0), archiveIndex: 0x7fff, data: Buffer.from("hello") },
  { ext: "", path: "cfg", name: "plain", preload: Buffer.alloc(0), archiveIndex: 0x7fff, data: Buffer.alloc(0) },
  { ext: "vmt", path: "materials", name: "wall", preload: Buffer.alloc(0), archiveIndex: 3, data: Buffer.from("sibling") },
];

test("VPK matches signature and lists versions 1 and 2 with marks", () => {
  for (const version of [1, 2]) {
    const sample = buildVpk(version, files);
    const reader = bufferReader(sample);
    assert.equal(valveVpkParser.matches(reader, "pak01_dir.vpk"), true);
    assert.equal(valveVpkParser.matches(bufferReader(Buffer.from([0x34, 0x12])), "x.vpk"), false);
    const report = valveVpkParser.inspect(reader, { name: "pak01_dir.vpk", offset: 0, limit: 10 });
    assert.deepEqual(report.lists[0].rows, [
      "maps/e1m1.bsp  7 B",
      "readme.txt  5 B",
      "cfg/plain  0 B",
      "materials/wall.vmt  7 B  (archive 3)",
    ]);
    assert.equal(report.lists[0].total, 4);
    assert.deepEqual(report.facts, [["Format", "Valve VPK"], ["Version", String(version)], ["Files", "4"]]);
  }
});

test("VPK paging joins preload and data in openEntry, and names the sibling archive", () => {
  const reader = bufferReader(buildVpk(2, files));
  const page = valveVpkParser.inspect(reader, { name: "a.vpk", offset: 1, limit: 2 });
  assert.deepEqual(page.lists[0].rows, ["readme.txt  5 B", "cfg/plain  0 B"]);
  assert.equal(valveVpkParser.openEntry(reader, "\\MAPS\\E1M1.BSP").reader.text(0, 7), "PREBODY");
  assert.equal(valveVpkParser.openEntry(reader, "readme.txt").reader.text(0, 5), "hello");
  assert.equal(valveVpkParser.openEntry(reader, "cfg/plain").reader.size, 0);
  assert.throws(() => valveVpkParser.openEntry(reader, "materials/wall.vmt"), /"_003\.vpk"/);
  assert.throws(() => valveVpkParser.openEntry(reader, "none.vmt"), FormatError);
});

test("VPK refuses truncated files and unknown versions", () => {
  const sample = buildVpk(1, files);
  assert.throws(() => valveVpkParser.inspect(bufferReader(sample.subarray(0, 8)), { name: "x.vpk", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => valveVpkParser.inspect(bufferReader(sample.subarray(0, sample.length - 2)), { name: "x.vpk", offset: 0, limit: 10 }), FormatError);
  const badVersion = Buffer.from(sample);
  badVersion.writeUInt32LE(9, 4);
  assert.throws(() => valveVpkParser.inspect(bufferReader(badVersion), { name: "x.vpk", offset: 0, limit: 10 }), FormatError);
});

test("an archive with 60,000 short names stays within the reading budget", () => {
  const count = 60_000;
  const files = Array.from({ length: count }, (_, index) => ({ ext: "vmt", path: "materials", name: `f${index}`, preload: Buffer.alloc(0), data: Buffer.alloc(0), archiveIndex: 0 }));
  const tree = buildTree(files, []);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x55aa1234, 0);
  head.writeUInt32LE(1, 4);
  head.writeUInt32LE(tree.length, 8);
  const { facts } = valveVpkParser.inspect(bufferReader(Buffer.concat([head, tree])), { offset: 0, limit: 5 });
  assert.deepEqual(facts.find(([label]) => label === "Files"), ["Files", String(count)]);
});
