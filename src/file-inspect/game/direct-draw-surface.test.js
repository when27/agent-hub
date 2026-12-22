import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { ddsParser } from "./direct-draw-surface.js";

function buildDds({ width = 256, height = 128, mips = 8, fourCC = "DXT5", dxgi } = {}) {
  const size = fourCC === "DX10" ? 148 : 128;
  const buffer = Buffer.alloc(size);
  buffer.write("DDS ", 0, "latin1");
  buffer.writeUInt32LE(124, 4);
  buffer.writeUInt32LE(height, 12);
  buffer.writeUInt32LE(width, 16);
  buffer.writeUInt32LE(mips, 28);
  buffer.write(fourCC, 84, 4, "latin1");
  if (dxgi !== undefined) buffer.writeUInt32LE(dxgi, 128);
  return buffer;
}

test("DDS matches and shows header facts including DX10", () => {
  const reader = bufferReader(buildDds({ fourCC: "DXT1" }));
  assert.equal(ddsParser.matches(reader, "x.dds"), true);
  assert.equal(ddsParser.matches(bufferReader(Buffer.from("DDS")), "x.dds"), false);
  assert.deepEqual(ddsParser.inspect(reader, { name: "x.dds", offset: 0, limit: 10 }).facts, [
    ["Format", "DDS texture"],
    ["Width", "256"],
    ["Height", "128"],
    ["Mip levels", "8"],
    ["FourCC", "DXT1"],
  ]);
  const dx10 = ddsParser.inspect(bufferReader(buildDds({ fourCC: "DX10", dxgi: 98 })), { name: "x.dds", offset: 0, limit: 10 });
  assert.deepEqual(dx10.facts.at(-1), ["DXGI format", "98"]);
  const none = ddsParser.inspect(bufferReader(buildDds({ fourCC: "\0\0\0\0" })), { name: "x.dds", offset: 0, limit: 10 });
  assert.equal(Object.fromEntries(none.facts)["FourCC"], "(none)");
});

test("DDS refuses wrong and truncated headers", () => {
  assert.throws(() => ddsParser.inspect(bufferReader(Buffer.from("NOPE")), { name: "x", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => ddsParser.inspect(bufferReader(buildDds({}).subarray(0, 100)), { name: "x", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => ddsParser.inspect(bufferReader(buildDds({ fourCC: "DX10", dxgi: 1 }).subarray(0, 130)), { name: "x", offset: 0, limit: 10 }), FormatError);
  const badSize = Buffer.from(buildDds({}));
  badSize.writeUInt32LE(100, 4);
  assert.throws(() => ddsParser.inspect(bufferReader(badSize), { name: "x", offset: 0, limit: 10 }), FormatError);
});
