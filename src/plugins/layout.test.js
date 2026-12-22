import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../file-inspect/reader.js";
import {
  MAX_FACTS,
  MAX_LAYOUT_FIELDS,
  MAX_LIST_ITEMS,
  createLayoutParser,
  layoutError,
} from "./layout.js";

const baseLayout = () => ({
  version: 1,
  id: "save-game",
  title: "My game save file",
  extensions: [".sav"],
  endian: "little",
  magic: [{ offset: 0, hex: "53415645" }],
  fields: [{ name: "Version", type: "u32" }],
});

function fieldError(fields, extra = {}) {
  const layout = { ...baseLayout(), fields, ...extra };
  return layoutError(layout);
}

function bufferWith(write) {
  const buffer = Buffer.alloc(256);
  const used = write(buffer) ?? 0;
  return bufferReader(buffer.subarray(0, used));
}

test("a complete layout validates and the parser carries its id, title and extensions", () => {
  const layout = baseLayout();
  assert.equal(layoutError(layout), undefined);
  assert.equal(layoutError(JSON.stringify(layout)), undefined, "JSON text is accepted too");
  const parser = createLayoutParser(layout, { pluginId: "unity-tools" });
  assert.equal(parser.id, "unity-tools:save-game");
  assert.equal(parser.title, "My game save file");
  assert.deepEqual(parser.extensions, [".sav"]);
  assert.equal(createLayoutParser(layout).id, "save-game");
});

test("matches uses all magic entries when present, and the extension otherwise", () => {
  const withMagic = createLayoutParser({
    ...baseLayout(),
    magic: [{ offset: 0, hex: "53415645" }, { offset: 4, hex: "0102" }],
  });
  assert.equal(withMagic.matches(bufferReader(Buffer.from([0x53, 0x41, 0x56, 0x45, 1, 2])), "x.txt"), true);
  assert.equal(withMagic.matches(bufferReader(Buffer.from([0x53, 0x41, 0x56, 0x45, 1, 3])), "x.sav"), false);
  assert.equal(withMagic.matches(bufferReader(Buffer.alloc(0)), "x.sav"), false, "magic wins over the extension");

  const byExtension = createLayoutParser({
    version: 1, id: "plain", title: "Plain", extensions: [".dat", ".bin"],
    fields: [{ name: "A", type: "u8" }],
  });
  assert.equal(byExtension.matches(bufferReader(Buffer.alloc(0)), "GAME.DAT"), true);
  assert.equal(byExtension.matches(bufferReader(Buffer.alloc(0)), "notes.txt"), false);
  assert.equal(byExtension.matches(bufferReader(Buffer.alloc(0)), undefined), false);
  assert.deepEqual(byExtension.extensions, [".dat", ".bin"]);
});

test("layout validation refuses every malformed top-level value", () => {
  for (const value of [undefined, null, 1, true, [], "not json", "{}", { version: 1 }]) {
    assert.equal(typeof layoutError(value), "string", `refuses ${String(value)}`);
  }
  assert.match(layoutError("x".repeat(64 * 1024 + 1)), /too large/);
  assert.match(layoutError({ ...baseLayout(), extra: 1 }), /unknown key/);
  assert.match(layoutError({ ...baseLayout(), version: 2 }), /version/);
  assert.match(layoutError({ ...baseLayout(), id: "Bad" }), /id/);
  assert.match(layoutError({ ...baseLayout(), id: "../evil" }), /id/);
  assert.match(layoutError({ ...baseLayout(), id: "a".repeat(41) }), /id/);
  assert.match(layoutError({ ...baseLayout(), title: "" }), /title/);
  assert.match(layoutError({ ...baseLayout(), title: "a\nb" }), /control/);
  assert.match(layoutError({ ...baseLayout(), title: "x".repeat(201) }), /at most/);
  assert.match(layoutError({ ...baseLayout(), extensions: "sav" }), /extensions/);
  assert.match(layoutError({ ...baseLayout(), extensions: ["sav"] }), /extension/);
  assert.match(layoutError({ ...baseLayout(), extensions: [".SAV"] }), /extension/);
  assert.match(layoutError({ ...baseLayout(), extensions: [".sav", ".sav"] }), /duplicate/);
  assert.match(layoutError({ ...baseLayout(), extensions: Array.from({ length: 21 }, (_, i) => `.x${i}`) }), /at most/);
  assert.match(layoutError({ ...baseLayout(), endian: "middle" }), /endian/);
  assert.match(layoutError({ ...baseLayout(), magic: [] }), /magic/);
  assert.match(layoutError({ ...baseLayout(), magic: [{ offset: 0 }] }), /hex/);
  assert.match(layoutError({ ...baseLayout(), magic: [{ offset: -1, hex: "00" }] }), /offset/);
  assert.match(layoutError({ ...baseLayout(), magic: [{ offset: 0, hex: "0" }] }), /hex/);
  assert.match(layoutError({ ...baseLayout(), magic: [{ offset: 0, hex: "zz" }] }), /hex/);
  assert.match(layoutError({ ...baseLayout(), magic: [{ offset: 0, hex: "00", extra: 1 }] }), /unknown key/);
  assert.match(layoutError({ ...baseLayout(), magic: Array.from({ length: 9 }, () => ({ offset: 0, hex: "00" })) }), /1 to 8/);
  const noMatch = { version: 1, id: "plain", title: "Plain", fields: [{ name: "A", type: "u8" }] };
  assert.match(layoutError(noMatch), /magic bytes or at least one file extension/);
  assert.match(layoutError({ ...baseLayout(), fields: [] }), /at least one field/);
  assert.match(layoutError({ ...baseLayout(), fields: "no" }), /fields/);
});

test("layout validation refuses malformed fields and every option shape", () => {
  const cases = [
    [[{ type: "u8" }], /needs a name/],
    [[{ name: "A", type: "unknown" }], /unknown field type/],
    [[{ name: "A", type: "u8", extra: 1 }], /unknown key/],
    [[{ name: "", type: "u8" }], /name/],
    [[{ name: "a\nb", type: "u8" }], /control/],
    [[{ name: "A", type: "u8" }, { name: "A", type: "u8" }], /repeats/],
    [[{ name: "A", type: "u8", hidden: "yes" }], /hidden/],
    [[{ name: "A", type: "u8", when: { field: "B", is: 1 } }, { name: "B", type: "u8" }], /earlier field/],
    [[{ name: "A", type: "u8", when: { field: "A", is: 1 } }], /earlier field/],
    [[{ name: "T", type: "text", length: 1 }, { name: "A", type: "u8", when: { field: "T", is: 1 } }], /number field/],
    [[{ name: "A", type: "u8", when: [] }], /when/],
    [[{ name: "V", type: "u8" }, { name: "A", type: "u8", when: { field: "V" } }], /is and atLeast/],
    [[{ name: "V", type: "u8" }, { name: "A", type: "u8", when: { field: "V", is: 1, atLeast: 1 } }], /is and atLeast/],
    [[{ name: "V", type: "u8" }, { name: "A", type: "u8", when: { field: "V", is: "1" } }], /finite number/],
    [[{ name: "V", type: "u8" }, { name: "A", type: "u8", when: { field: "V", is: 1, other: 2 } }], /unknown key/],
    [[{ name: "A", type: "u16", endian: "middle" }], /endian/],
    [[{ name: "A", type: "u8", values: [] }], /values/],
    [[{ name: "A", type: "u8", values: { one: "x" } }], /whole number/],
    [[{ name: "A", type: "u8", values: { "1": "" } }], /values/],
    [[{ name: "A", type: "u8", values: { "1": 2 } }], /string/],
    [[{ name: "A", type: "u8", format: "octal" }], /format/],
    [[{ name: "A", type: "f32", format: "hex" }], /integer type/],
    [[{ name: "A", type: "text" }], /length/],
    [[{ name: "A", type: "text", length: -1 }], /length/],
    [[{ name: "A", type: "text", length: "Missing" }], /earlier field/],
    [[{ name: "T", type: "text", length: 1 }, { name: "A", type: "text", length: "T" }], /number field/],
    [[{ name: "A", type: "text", length: 1, encoding: "utf16be" }], /encoding/],
    [[{ name: "A", type: "cstring", maxLength: 0 }], /maxLength/],
    [[{ name: "A", type: "cstring", maxLength: 4097 }], /maxLength/],
    [[{ name: "A", type: "bytes", length: 65 }], /at most 64/],
    [[{ name: "A", type: "bytes" }], /length/],
    [[{ type: "skip" }], /length/],
    [[{ type: "skip", length: "Size" }], /whole number/],
    [[{ type: "skip", length: 1, name: "x" }], /unknown key/],
    [[{ type: "seek" }], /offset/],
    [[{ type: "seek", offset: -1 }], /offset/],
    [[{ type: "seek", offset: 1, hidden: true }], /unknown key/],
    [[{ name: "L", type: "list", count: 1 }], /fields/],
    [[{ name: "L", type: "list", count: MAX_LIST_ITEMS + 1, fields: [{ name: "A", type: "u8" }] }], /at most/],
    [[{ name: "N", type: "u8" }, { name: "L", type: "list", count: "N", fields: [{ type: "skip", length: 0 }] }], /at least 1 byte/],
    [[{ name: "N", type: "u8" }, { name: "L", type: "list", count: "N", fields: [{ type: "skip", length: 2, when: { field: "N", is: 1 } }] }], /at least 1 byte/],
    [[{ name: "L", type: "list", count: 1, fields: [{ name: "A", type: "u8" }], row: "{Missing}" }], /unknown field/],
    [[{ name: "L", type: "list", count: 1, fields: [{ name: "A", type: "u8" }], row: "{A" }], /unmatched/],
    [[{ name: "L", type: "list", count: 1, fields: [{ name: "A", type: "u8" }], row: "A}" }], /unmatched/],
    [[{ name: "L", type: "list", count: 1, fields: [{ name: "A", type: "u8" }], row: "{}" }], /malformed/],
    [[{ name: "I", type: "list", count: 1, fields: [{ name: "B", type: "u8" }] },
      { name: "L", type: "list", count: 1, fields: [{ name: "Inner", type: "list", count: 1, fields: [{ name: "C", type: "u8" }] }], row: "{Inner}" }], /list field/],
    [[{ name: "L", type: "list", count: 1, fields: [{ name: "A", type: "u8" }], row: "x".repeat(301) }], /at most/],
  ];
  for (const [fields, pattern] of cases) {
    const error = fieldError(fields);
    assert.equal(typeof error, "string", JSON.stringify(fields));
    assert.match(error, pattern, JSON.stringify(fields));
  }
  const nested = (depth) => depth === 0
    ? [{ name: "A", type: "u8" }]
    : [{ name: "L", type: "list", count: 1, fields: nested(depth - 1) }];
  assert.equal(layoutError({ ...baseLayout(), fields: nested(3) }), undefined, "3 nested lists are allowed");
  assert.match(layoutError({ ...baseLayout(), fields: nested(4) }), /nested at most 3/);
  const many = Array.from({ length: MAX_LAYOUT_FIELDS + 1 }, (_, index) => ({ name: `F${index}`, type: "u8" }));
  assert.match(layoutError({ ...baseLayout(), fields: many }), /at most 200 fields/);
});

test("reads every numeric type in both byte orders and applies formats, values and hidden", () => {
  const names = ["U8", "I8", "U16", "I16", "U32", "I32", "U64", "I64", "F32", "F64"];
  const types = ["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"];
  for (const endian of ["little", "big"]) {
    const fields = types.map((type, index) => ({ name: names[index], type, endian: endian === "big" ? "little" : "big" }));
    // The layout uses one byte order while each field overrides it with the other.
    const layout = { ...baseLayout(), endian, magic: undefined, fields };
    delete layout.magic;
    const values = [200, -5, 0x1234, -1234, 0x12345678, -12345678, 123456789012, -1234567890, 1.5, -2.25];
    const buffer = Buffer.alloc(128);
    buffer.writeUInt8(values[0], 0);
    buffer.writeInt8(values[1], 1);
    if (endian === "little") {
      buffer.writeUInt16BE(values[2], 2);
      buffer.writeInt16BE(values[3], 4);
      buffer.writeUInt32BE(values[4], 6);
      buffer.writeInt32BE(values[5], 10);
      buffer.writeBigUInt64BE(BigInt(values[6]), 14);
      buffer.writeBigInt64BE(BigInt(values[7]), 22);
      buffer.writeFloatBE(values[8], 30);
      buffer.writeDoubleBE(values[9], 34);
    } else {
      buffer.writeUInt16LE(values[2], 2);
      buffer.writeInt16LE(values[3], 4);
      buffer.writeUInt32LE(values[4], 6);
      buffer.writeInt32LE(values[5], 10);
      buffer.writeBigUInt64LE(BigInt(values[6]), 14);
      buffer.writeBigInt64LE(BigInt(values[7]), 22);
      buffer.writeFloatLE(values[8], 30);
      buffer.writeDoubleLE(values[9], 34);
    }
    const parser = createLayoutParser(layout);
    const report = parser.inspect(bufferReader(buffer.subarray(0, 42)));
    assert.deepEqual(report.facts, names.map((name, index) => [name, String(values[index])]), endian);
  }

  const formatted = createLayoutParser({
    version: 1, id: "fmt", title: "Formats", extensions: [".fmt"],
    fields: [
      { name: "Kind", type: "u8", values: { "1": "Player", "2": "World" } },
      { name: "Unknown", type: "u8", values: { "1": "Player" } },
      { name: "Flags", type: "u32", format: "hex" },
      { name: "Size", type: "u32", format: "size" },
      { name: "When", type: "u32", format: "time" },
      { name: "Secret", type: "u8", hidden: true },
    ],
  });
  const buffer = Buffer.alloc(20);
  buffer.writeUInt8(1, 0);
  buffer.writeUInt8(9, 1);
  buffer.writeUInt32LE(0x1a2b, 2);
  buffer.writeUInt32LE(1536, 6);
  buffer.writeUInt32LE(0, 10);
  buffer.writeUInt8(7, 14);
  const report = formatted.inspect(bufferReader(buffer.subarray(0, 15)));
  assert.deepEqual(report.facts, [
    ["Kind", "Player"],
    ["Unknown", "9"],
    ["Flags", "0x1a2b"],
    ["Size", "1.5 KB"],
    ["When", "1970-01-01T00:00:00.000Z"],
  ]);
});

test("text, cstring, bytes, skip and seek move the cursor as described", () => {
  const parser = createLayoutParser({
    version: 1, id: "mixed", title: "Mixed", extensions: [".mix"],
    fields: [
      { name: "Title length", type: "u16", hidden: true },
      { name: "Title", type: "text", length: "Title length", encoding: "utf8" },
      { name: "Path", type: "cstring", encoding: "latin1", maxLength: 32 },
      { name: "Id", type: "bytes", length: 4 },
      { type: "skip", length: 2 },
      { name: "Tail", type: "u8" },
      { type: "seek", offset: 0 },
      { name: "First", type: "u8" },
    ],
  });
  const title = Buffer.from("hé", "utf8");
  const path = Buffer.from("café\0", "latin1");
  const buffer = Buffer.concat([
    Buffer.from([title.length, 0]),
    title,
    path,
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    Buffer.from([0x01, 0x02]),
    Buffer.from([0x7f]),
  ]);
  const report = parser.inspect(bufferReader(buffer));
  assert.deepEqual(report.facts, [
    ["Title", "hé"],
    ["Path", "café"],
    ["Id", "deadbeef"],
    ["Tail", "127"],
    ["First", "3"],
  ]);

  const utf16 = createLayoutParser({
    version: 1, id: "wide", title: "Wide", extensions: [".w"],
    fields: [
      { name: "Wide", type: "text", length: 4, encoding: "utf16le" },
      { name: "Zero", type: "text", length: 2, encoding: "latin1" },
    ],
  });
  const wideBuffer = Buffer.concat([Buffer.from("hi", "utf16le"), Buffer.from("x\0", "latin1")]);
  assert.deepEqual(utf16.inspect(bufferReader(wideBuffer)).facts, [["Wide", "hi"], ["Zero", "x"]]);
});

test("a length may name an integral number field and rejects a fractional value", () => {
  const parser = createLayoutParser({
    version: 1, id: "floatref", title: "Float ref", extensions: [".fr"],
    fields: [
      { name: "Length", type: "f32" },
      { name: "Text", type: "text", length: "Length", encoding: "utf8" },
    ],
  });
  const prefix = Buffer.alloc(4);
  prefix.writeFloatLE(3, 0);
  assert.deepEqual(parser.inspect(bufferReader(Buffer.concat([prefix, Buffer.from("abc")]))).facts, [
    ["Length", "3"],
    ["Text", "abc"],
  ]);
  const fractional = Buffer.alloc(4);
  fractional.writeFloatLE(3.5, 0);
  assert.throws(() => parser.inspect(bufferReader(fractional)), FormatError);
});

test("names inside a list item hide outer names, including skipped fields", () => {
  const parser = createLayoutParser({
    version: 1, id: "shadow", title: "Shadow", extensions: [".sh"],
    fields: [
      { name: "X", type: "u8" },
      { name: "Items", type: "list", count: 1, row: "{X}", fields: [
        { name: "X", type: "u8", when: { field: "X", is: 9 } },
      ] },
      { name: "After", type: "u8" },
    ],
  });
  const report = parser.inspect(bufferReader(Buffer.from([1, 5])));
  assert.deepEqual(report.facts, [["X", "1"], ["After", "5"]]);
  assert.deepEqual(report.lists, [{ heading: "Items", total: 1, rows: [""] }]);

  const hiddenReference = createLayoutParser({
    version: 1, id: "shadow-ref", title: "Shadow ref", extensions: [".sh"],
    fields: [
      { name: "X", type: "u8" },
      { name: "Items", type: "list", count: 1, row: "{Y}", fields: [
        { name: "X", type: "u8", when: { field: "X", is: 9 } },
        { name: "Y", type: "text", length: "X" },
      ] },
    ],
  });
  assert.throws(() => hiddenReference.inspect(bufferReader(Buffer.from([1, 5]))), FormatError);
});

test("when reads a field only when the earlier number matches", () => {
  const layout = {
    version: 1, id: "when", title: "When", extensions: [".w"],
    fields: [
      { name: "Version", type: "u8" },
      { name: "A", type: "u8", when: { field: "Version", is: 2 } },
      { name: "B", type: "u8", when: { field: "Version", atLeast: 2 } },
      { name: "C", type: "u8", when: { field: "Version", atLeast: 5 } },
    ],
  };
  const parser = createLayoutParser(layout);
  const two = parser.inspect(bufferReader(Buffer.from([2, 10, 20])));
  assert.deepEqual(two.facts, [["Version", "2"], ["A", "10"], ["B", "20"]]);
  const one = parser.inspect(bufferReader(Buffer.from([1, 30])));
  assert.deepEqual(one.facts, [["Version", "1"]]);

  const skipped = createLayoutParser({
    version: 1, id: "skipped", title: "Skipped", extensions: [".s"],
    fields: [
      { name: "Version", type: "u8" },
      { name: "OnlySometimes", type: "u8", when: { field: "Version", is: 9 } },
      { name: "Depends", type: "u8", when: { field: "OnlySometimes", is: 1 } },
    ],
  });
  assert.throws(() => skipped.inspect(bufferReader(Buffer.from([2, 0]))), (error) => {
    assert.ok(error instanceof FormatError);
    assert.match(error.message, /was not read/);
    return true;
  });
});

test("lists show rows with a template or a default, page by offset and limit, and nest", () => {
  const layout = {
    version: 1, id: "items", title: "Items", extensions: [".it"],
    fields: [
      { name: "Count", type: "u8" },
      { name: "Items", type: "list", count: "Count", row: "{Name}  {Size}",
        fields: [
          { name: "Name", type: "cstring" },
          { name: "Size", type: "u16" },
        ] },
      { name: "Plain", type: "list", count: 1,
        fields: [{ name: "Value", type: "u8" }] },
    ],
  };
  const item = (name, size) => {
    const text = Buffer.from(`${name}\0`, "utf8");
    const sizeBuffer = Buffer.alloc(2);
    sizeBuffer.writeUInt16LE(size, 0);
    return Buffer.concat([text, sizeBuffer]);
  };
  const buffer = Buffer.concat([
    Buffer.from([3]), item("one", 10), item("two", 20), item("three", 30), Buffer.from([9]),
  ]);
  const parser = createLayoutParser(layout);
  const all = parser.inspect(bufferReader(buffer), { offset: 0, limit: 10 });
  assert.deepEqual(all.facts, [["Count", "3"]]);
  assert.deepEqual(all.lists, [
    { heading: "Items", total: 3, rows: ["one  10", "two  20", "three  30"] },
    { heading: "Plain", total: 1, rows: ["Value: 9"] },
  ]);
  const page = parser.inspect(bufferReader(buffer), { offset: 1, limit: 1 });
  assert.deepEqual(page.lists[0], { heading: "Items", total: 3, rows: ["two  20"] });
  const clamp = parser.inspect(bufferReader(buffer), { offset: -5, limit: 9999 });
  assert.equal(clamp.lists[0].rows.length, 3, "bad options are clamped safely");

  const nested = createLayoutParser({
    version: 1, id: "nested", title: "Nested", extensions: [".n"],
    fields: [
      { name: "Count", type: "u8" },
      { name: "Groups", type: "list", count: "Count", row: "{Name}", fields: [
        { name: "Name", type: "cstring" },
        { name: "Tags", type: "list", count: 2, row: "Tag={Tag}", fields: [{ name: "Tag", type: "u8" }] },
      ] },
    ],
  });
  const nestedBuffer = Buffer.from([2, 0x61, 0, 1, 2, 0x62, 0, 3, 4]);
  const report = nested.inspect(bufferReader(nestedBuffer), { offset: 1, limit: 2 });
  assert.deepEqual(report.lists, [
    { heading: "Groups", total: 2, rows: ["b"] },
    { heading: "Groups / Tags", total: 4, rows: ["Tag=2", "Tag=3"] },
  ]);
});

test("a list whose count comes from the file fails safely when the file is short or too long", () => {
  const layout = {
    version: 1, id: "count", title: "Count", extensions: [".c"],
    fields: [
      { name: "Count", type: "u32" },
      { name: "Items", type: "list", count: "Count", fields: [{ name: "A", type: "u8" }] },
    ],
  };
  const parser = createLayoutParser(layout);
  const short = Buffer.alloc(8);
  short.writeUInt32LE(5, 0);
  short.writeUInt8(1, 4);
  assert.throws(() => parser.inspect(bufferReader(short)), FormatError);
  const tooMany = Buffer.alloc(8);
  tooMany.writeUInt32LE(100001, 0);
  assert.throws(() => parser.inspect(bufferReader(tooMany)), (error) => {
    assert.ok(error instanceof FormatError);
    assert.match(error.message, /more than 100000/);
    return true;
  });
  const ok = Buffer.alloc(4 + 100);
  ok.writeUInt32LE(0, 0);
  assert.deepEqual(parser.inspect(bufferReader(ok)).lists, [{ heading: "Items", total: 0, rows: [] }]);
});

test("a seek loop is bounded by the field-read limit", () => {
  const parser = createLayoutParser({
    version: 1, id: "loop", title: "Loop", extensions: [".l"],
    fields: [
      { name: "Start", type: "u8" },
      { name: "Outer", type: "list", count: 100000, row: "", fields: [
        { name: "Inner", type: "list", count: 100000, row: "{Byte}", fields: [
          { type: "seek", offset: "Start" },
          { name: "Byte", type: "u8" },
        ] },
      ] },
    ],
  });
  const loop = Buffer.from([0, 7]);
  const started = performance.now();
  assert.throws(() => parser.inspect(bufferReader(loop)), (error) => {
    assert.ok(error instanceof FormatError);
    assert.match(error.message, /field reads/);
    return true;
  });
  assert.ok(performance.now() - started < 5000, "the loop stops quickly");
});

test("prototype names work as field names and never touch a prototype", () => {
  const parser = createLayoutParser({
    version: 1, id: "proto", title: "Proto", extensions: [".p"],
    fields: [
      { name: "__proto__", type: "u8" },
      { name: "constructor", type: "u8" },
      { name: "Text", type: "text", length: "__proto__", encoding: "utf8" },
      { name: "Rows", type: "list", count: 1, row: "{constructor}/{__proto__}", fields: [
        { name: "__proto__", type: "u8" },
        { name: "constructor", type: "u8" },
      ] },
    ],
  });
  const buffer = Buffer.from([3, 7, ...Buffer.from("abc"), 8, 9]);
  const report = parser.inspect(bufferReader(buffer));
  assert.deepEqual(report.facts, [["__proto__", "3"], ["constructor", "7"], ["Text", "abc"]]);
  assert.deepEqual(report.lists, [{ heading: "Rows", total: 1, rows: ["9/8"] }]);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.hasOwn(Object.prototype, "Text"), false);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test("facts stop at 40 with a note, while the rest of the layout still reads", () => {
  const names = Array.from({ length: 41 }, (_, index) => `F${index}`);
  const parser = createLayoutParser({
    version: 1, id: "facts", title: "Facts", extensions: [".f"],
    fields: [...names.map((name) => ({ name, type: "u8" })), { name: "Last", type: "u8" }],
  });
  const report = parser.inspect(bufferReader(Buffer.from(names.map((_, index) => index + 1).concat([99]))));
  assert.equal(report.facts.length, MAX_FACTS);
  assert.deepEqual(report.facts[0], ["F0", "1"]);
  assert.deepEqual(report.facts[39], ["F39", "40"]);
  assert.match(report.notes.join(" "), /first 40 facts/);
});

test("a damaged or short file is always a FormatError", () => {
  const parser = createLayoutParser({
    version: 1, id: "damaged", title: "Damaged", extensions: [".d"],
    fields: [
      { name: "A", type: "u64" },
      { name: "B", type: "bytes", length: 4 },
      { name: "C", type: "text", length: 5 },
      { name: "D", type: "cstring" },
    ],
  });
  assert.throws(() => parser.inspect(bufferReader(Buffer.alloc(0))), FormatError);
  const huge = Buffer.alloc(8);
  huge.writeBigUInt64LE(2n ** 63n, 0);
  assert.throws(() => parser.inspect(bufferReader(huge)), FormatError);
  const missingNul = Buffer.concat([Buffer.alloc(12), Buffer.from("no end")]);
  assert.throws(() => parser.inspect(bufferReader(missingNul)), FormatError);
});
test("items whose fields are all skipped still count against the read limit", () => {
  const never = { name: "Never", type: "u8", when: { field: "Zero", is: 1 } };
  const inner = { name: "Inner", type: "list", count: MAX_LIST_ITEMS, fields: [never], hidden: true };
  const parser = createLayoutParser({
    ...baseLayout(),
    fields: [{ name: "Zero", type: "u8" }, { name: "Outer", type: "list", count: MAX_LIST_ITEMS, fields: [inner], hidden: true }],
  });
  const start = performance.now();
  assert.throws(() => parser.inspect(bufferReader(Buffer.alloc(8)), { offset: 0, limit: 5 }), FormatError);
  assert.ok(performance.now() - start < 10_000);
});
