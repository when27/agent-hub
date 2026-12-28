import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { wasmParser } from "./web-assembly.js";

function leb(value) {
  const bytes = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function name(text) {
  const bytes = Buffer.from(text, "utf8");
  return Buffer.concat([leb(bytes.length), bytes]);
}

function vector(items) {
  return Buffer.concat([leb(items.length), ...items]);
}

function section(id, payload) {
  return Buffer.concat([Buffer.from([id]), leb(payload.length), payload]);
}

function buildWasm() {
  const importFunction = Buffer.concat([name("env"), name("log"), Buffer.from([0]), leb(0)]);
  const importMemory = Buffer.concat([name("env"), name("mem"), Buffer.from([2, 0]), leb(1)]);
  const exportFunction = Buffer.concat([name("add"), Buffer.from([0]), leb(0)]);
  const exportMemory = Buffer.concat([name("mem"), Buffer.from([2]), leb(0)]);
  const header = Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d]), Buffer.from([1, 0, 0, 0])]);
  return Buffer.concat([
    header,
    section(1, leb(0)),
    section(2, vector([importFunction, importMemory])),
    section(7, vector([exportFunction, exportMemory])),
    section(0, name("hello")),
  ]);
}

test("reads version, sections, imports and exports with paging", () => {
  const bytes = buildWasm();
  const reader = bufferReader(bytes);
  assert.equal(wasmParser.matches(reader, "m.wasm"), true);
  const report = wasmParser.inspect(reader, { name: "m.wasm", offset: 0, limit: 20 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Version, "1");
  assert.equal(facts.Sections, "4");
  assert.equal(facts.Imports, "2");
  assert.equal(facts.Exports, "2");
  assert.equal(report.lists[0].rows[0], "type  1 bytes");
  assert.match(report.lists[0].rows[1], /^import  \d+ bytes$/);
  assert.match(report.lists[0].rows[2], /^export  \d+ bytes$/);
  assert.equal(report.lists[0].rows[3], "custom (hello)  6 bytes");
  assert.deepEqual(report.lists[1].rows, ["env.log (function)", "env.mem (memory)"]);
  assert.deepEqual(report.lists[2].rows, ["add (function)", "mem (memory)"]);
  const paged = wasmParser.inspect(bufferReader(bytes), { name: "m.wasm", offset: 1, limit: 1 });
  assert.deepEqual(paged.lists[1].rows, ["env.mem (memory)"]);
});

test("rejects bad versions, cut-off sections and overlong LEB128 numbers", () => {
  assert.equal(wasmParser.matches(bufferReader(Buffer.from("not wasm")), "m.wasm"), false);
  const bytes = buildWasm();
  assert.throws(() => wasmParser.inspect(bufferReader(bytes.subarray(0, bytes.length - 2)), { name: "m.wasm", offset: 0, limit: 5 }), FormatError);
  const badVersion = Buffer.from(bytes);
  badVersion.writeUInt32LE(2, 4);
  assert.throws(() => wasmParser.inspect(bufferReader(badVersion), { name: "m.wasm", offset: 0, limit: 5 }), FormatError);
  const overlong = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]);
  assert.throws(() => wasmParser.inspect(bufferReader(overlong), { name: "m.wasm", offset: 0, limit: 5 }), FormatError);
  const hugeSize = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 0x80, 0x80, 0x80, 0x10]);
  assert.throws(() => wasmParser.inspect(bufferReader(hugeSize), { name: "m.wasm", offset: 0, limit: 5 }), FormatError);
});

test("limits imports and exports over all sections and notes each limit once", () => {
  const importEntry = Buffer.concat([name("env"), name("f"), Buffer.from([0]), leb(0)]);
  const exportEntry = Buffer.concat([name("x"), Buffer.from([0]), leb(0)]);
  const importsSection = section(2, vector(Array.from({ length: 6000 }, () => importEntry)));
  const exportsSection = section(7, vector(Array.from({ length: 6000 }, () => exportEntry)));
  const header = Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d]), Buffer.from([1, 0, 0, 0])]);
  const report = wasmParser.inspect(bufferReader(Buffer.concat([header, importsSection, importsSection, exportsSection, exportsSection])), { name: "many.wasm", offset: 0, limit: 5 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Imports, "10000");
  assert.equal(facts.Exports, "10000");
  assert.equal(report.notes.filter((note) => /imports/.test(note)).length, 1);
  assert.equal(report.notes.filter((note) => /exports/.test(note)).length, 1);
});