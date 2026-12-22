import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { elfParser } from "./linux-program.js";

function buildElf64() {
  const buffer = Buffer.alloc(0x400);
  buffer.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  buffer.writeUInt16LE(2, 16);
  buffer.writeUInt16LE(62, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeBigUInt64LE(64n, 32);
  buffer.writeUInt16LE(64, 52);
  buffer.writeUInt16LE(56, 54);
  buffer.writeUInt16LE(3, 56);
  const phdr = (index, type, flags, offset, vaddr, filesz) => {
    const at = 64 + index * 56;
    buffer.writeUInt32LE(type, at);
    buffer.writeUInt32LE(flags, at + 4);
    buffer.writeBigUInt64LE(BigInt(offset), at + 8);
    buffer.writeBigUInt64LE(BigInt(vaddr), at + 16);
    buffer.writeBigUInt64LE(BigInt(vaddr), at + 24);
    buffer.writeBigUInt64LE(BigInt(filesz), at + 32);
    buffer.writeBigUInt64LE(BigInt(filesz), at + 40);
    buffer.writeBigUInt64LE(0x1000n, at + 48);
  };
  const interpreter = Buffer.from("/lib/ld-linux.so\0", "latin1");
  interpreter.copy(buffer, 0x200);
  phdr(0, 1, 5, 0, 0x400000, buffer.length);
  phdr(1, 3, 4, 0x200, 0x400200, interpreter.length);
  phdr(2, 2, 6, 0x240, 0x400240, 80);
  const dynamic = [[1, 1], [1, 11], [5, 0x400300], [10, 21], [0, 0]];
  dynamic.forEach(([tag, value], index) => {
    buffer.writeBigUInt64LE(BigInt(tag), 0x240 + index * 16);
    buffer.writeBigUInt64LE(BigInt(value), 0x248 + index * 16);
  });
  Buffer.from("\0libc.so.6\0libm.so.6\0", "latin1").copy(buffer, 0x300);
  return buffer;
}

test("reads ELF64 class, machine, interpreter and needed libraries with paging", () => {
  const bytes = buildElf64();
  const reader = bufferReader(bytes);
  assert.equal(elfParser.matches(reader, "app"), true);
  const report = elfParser.inspect(reader, { name: "app", offset: 0, limit: 10 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Class, "ELF64");
  assert.equal(facts["Byte order"], "little endian");
  assert.equal(facts.Machine, "x86-64");
  assert.equal(facts.Type, "executable");
  assert.equal(facts.Interpreter, "/lib/ld-linux.so");
  assert.deepEqual(report.lists[0].rows, ["libc.so.6", "libm.so.6"]);
  const paged = elfParser.inspect(bufferReader(bytes), { name: "app", offset: 1, limit: 1 });
  assert.deepEqual(paged.lists[0].rows, ["libm.so.6"]);
});

test("reads a minimal ELF32 header and refuses damaged files", () => {
  const small = Buffer.alloc(52);
  small.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1], 0);
  small.writeUInt16LE(1, 16);
  small.writeUInt16LE(3, 18);
  small.writeUInt32LE(1, 20);
  small.writeUInt16LE(52, 40);
  small.writeUInt16LE(32, 42);
  const report = elfParser.inspect(bufferReader(small), { name: "a.o", offset: 0, limit: 10 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Class, "ELF32");
  assert.equal(facts.Machine, "x86");
  assert.equal(facts.Type, "relocatable");
  assert.equal(facts.Interpreter, "(none)");
  assert.equal(elfParser.matches(bufferReader(Buffer.from("not elf")), "a"), false);
  assert.throws(() => elfParser.inspect(bufferReader(small.subarray(0, 30)), { name: "a.o", offset: 0, limit: 5 }), FormatError);
  const badClass = Buffer.from(small);
  badClass[4] = 9;
  assert.throws(() => elfParser.inspect(bufferReader(badClass), { name: "a.o", offset: 0, limit: 5 }), FormatError);
});