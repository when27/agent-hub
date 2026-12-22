import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { peParser } from "./windows-program.js";

function buildPe({ is64 = false, library = false } = {}) {
  const peOffset = 0x80;
  const optionalSize = is64 ? 0xf0 : 0xe0;
  const rawOffset = 0x200;
  const rawSize = 0x800;
  const buffer = Buffer.alloc(rawOffset + rawSize);
  buffer.write("MZ", 0, "latin1");
  buffer.writeUInt32LE(peOffset, 0x3c);
  buffer.write("PE\0\0", peOffset, "latin1");
  buffer.writeUInt16LE(is64 ? 0x8664 : 0x14c, peOffset + 4);
  buffer.writeUInt16LE(1, peOffset + 6);
  buffer.writeUInt32LE(1700000000, peOffset + 8);
  buffer.writeUInt16LE(optionalSize, peOffset + 20);
  buffer.writeUInt16LE(library ? 0x2102 : 0x0102, peOffset + 22);
  const optional = peOffset + 24;
  buffer.writeUInt16LE(is64 ? 0x20b : 0x10b, optional);
  buffer.writeUInt16LE(3, optional + 68);
  buffer.writeUInt32LE(16, optional + (is64 ? 108 : 92));
  const directories = optional + (is64 ? 112 : 96);
  const rva = (delta) => 0x1000 + delta;
  const at = (delta) => rawOffset + delta;
  buffer.writeUInt32LE(rva(0), directories);
  buffer.writeUInt32LE(0x40, directories + 4);
  buffer.writeUInt32LE(rva(0x200), directories + 8);
  buffer.writeUInt32LE(0x40, directories + 12);
  // export directory
  buffer.writeUInt32LE(2, at(24));
  buffer.writeUInt32LE(rva(0x100), at(32));
  buffer.writeUInt32LE(rva(0x120), at(0x100));
  buffer.writeUInt32LE(rva(0x130), at(0x104));
  buffer.write("Alpha\0", at(0x120), "latin1");
  buffer.write("Beta\0", at(0x130), "latin1");
  // import descriptor
  buffer.writeUInt32LE(rva(0x300), at(0x200));
  buffer.writeUInt32LE(rva(0x320), at(0x20c));
  buffer.writeUInt32LE(rva(0x400), at(0x210));
  buffer.write("KERNEL32.dll\0", at(0x320), "latin1");
  if (is64) {
    buffer.writeBigUInt64LE(1n, at(0x300));
    buffer.writeBigUInt64LE(2n, at(0x308));
    buffer.writeBigUInt64LE(3n, at(0x310));
  } else {
    buffer.writeUInt32LE(1, at(0x300));
    buffer.writeUInt32LE(2, at(0x304));
    buffer.writeUInt32LE(3, at(0x308));
  }
  // section header
  const sectionHeader = optional + optionalSize;
  buffer.write(".text\0\0\0", sectionHeader, "latin1");
  buffer.writeUInt32LE(rawSize, sectionHeader + 8);
  buffer.writeUInt32LE(0x1000, sectionHeader + 12);
  buffer.writeUInt32LE(rawSize, sectionHeader + 16);
  buffer.writeUInt32LE(rawOffset, sectionHeader + 20);
  buffer.writeUInt32LE(0x60000020, sectionHeader + 36);
  return buffer;
}

for (const is64 of [false, true]) {
  test(`reads PE headers, sections, exports and imports (${is64 ? "64-bit" : "32-bit"})`, () => {
    const bytes = buildPe({ is64 });
    const reader = bufferReader(bytes);
    assert.equal(peParser.matches(reader, "app.exe"), true);
    const report = peParser.inspect(reader, { name: "app.exe", offset: 0, limit: 20 });
    const facts = Object.fromEntries(report.facts);
    assert.equal(facts.Machine, `${is64 ? "x86-64" : "x86"} (0x${(is64 ? 0x8664 : 0x14c).toString(16)})`);
    assert.equal(facts.Bitness, is64 ? "64-bit" : "32-bit");
    assert.equal(facts.Kind, "program");
    assert.equal(facts.Subsystem, "Windows console (3)");
    assert.equal(facts.Timestamp, "2023-11-14 22:13:20 UTC");
    assert.equal(facts.Exports, "2");
    assert.equal(facts.Imports, "1");
    assert.deepEqual(report.lists[0].rows, [".text  2.0 KB  at 0x00001000"]);
    assert.deepEqual(report.lists[1].rows, ["Alpha", "Beta"]);
    assert.deepEqual(report.lists[2].rows, ["KERNEL32.dll  3 functions"]);
  });
}

test("marks libraries, pages lists and refuses damaged files", () => {
  const dll = buildPe({ library: true });
  const report = peParser.inspect(bufferReader(dll), { name: "a.dll", offset: 1, limit: 1 });
  assert.equal(Object.fromEntries(report.facts).Kind, "library");
  assert.deepEqual(report.lists[1].rows, ["Beta"]);
  assert.equal(peParser.matches(bufferReader(Buffer.from("MZ without PE")), "a.exe"), false);
  assert.throws(() => peParser.inspect(bufferReader(dll.subarray(0, 0x100)), { name: "a.exe", offset: 0, limit: 5 }), FormatError);
  const damaged = Buffer.from(dll);
  damaged[0x80] = 0;
  assert.equal(peParser.matches(bufferReader(damaged), "a.exe"), false);
  assert.throws(() => peParser.inspect(bufferReader(damaged), { name: "a.exe", offset: 0, limit: 5 }), FormatError);
});
test("a large program with a short import list gets no note about missing imports", () => {
  const large = Buffer.concat([buildPe({ is64: true }), Buffer.alloc(100_000, 1)]);
  assert.deepEqual(peParser.inspect(bufferReader(large), { name: "a.exe", offset: 0, limit: 5 }).notes, []);
});
