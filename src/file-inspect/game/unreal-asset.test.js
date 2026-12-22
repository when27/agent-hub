import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { unrealAssetParser } from "./unreal-asset.js";

function buildAsset(endian, legacyVersion) {
  const buffer = Buffer.alloc(8);
  if (endian === "little") {
    buffer.writeUInt32LE(0x9e2a83c1, 0);
    buffer.writeInt32LE(legacyVersion, 4);
  } else {
    buffer.writeUInt32BE(0x9e2a83c1, 0);
    buffer.writeInt32BE(legacyVersion, 4);
  }
  return buffer;
}

test("Unreal asset matches both byte orders and shows byte order and legacy version", () => {
  for (const endian of ["little", "big"]) {
    const sample = buildAsset(endian, -7);
    const reader = bufferReader(sample);
    assert.equal(unrealAssetParser.matches(reader, "a.uasset"), true);
    const report = unrealAssetParser.inspect(reader, { name: "a.uasset", offset: 0, limit: 10 });
    assert.deepEqual(report.facts, [
      ["Byte order", endian === "little" ? "little-endian" : "big-endian"],
      ["Legacy file version", "-7"],
    ]);
    assert.deepEqual(report.lists, []);
  }
  assert.equal(unrealAssetParser.matches(bufferReader(Buffer.from("GDPC1234")), "a.uasset"), false);
});

test("Unreal asset refuses invalid and truncated headers", () => {
  assert.throws(() => unrealAssetParser.inspect(bufferReader(Buffer.from("NOPE")), { name: "x", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => unrealAssetParser.inspect(bufferReader(buildAsset("little", 0).subarray(0, 4)), { name: "x", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => unrealAssetParser.inspect(bufferReader(buildAsset("big", 0).subarray(0, 6)), { name: "x", offset: 0, limit: 10 }), FormatError);
});
