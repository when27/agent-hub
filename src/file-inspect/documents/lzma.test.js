import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import {
  bufferInput,
  decodeBcjArm,
  decodeBcjArm64,
  decodeBcjX86,
  decodeDelta,
  decodeLzma1,
  decodeLzma2,
  filterOffset,
  lzma2Dictionary,
  MAX_LZMA_DICTIONARY,
  MAX_LZMA_OUTPUT_BYTES,
} from "./lzma.js";
import { deltaEncode } from "../../../dev/file-inspect-fixtures.js";
import { encodeLzma1, encodeLzma2, encodeLzmaRaw, encodeLzma2Uncompressed } from "../../../dev/lzma-encoder.js";

function lzma2LzmaChunk(data, control = 0xE0, propertiesByte = 0x5D) {
  const packed = encodeLzmaRaw(data, { lc: 3, lp: 0, pb: 2, dictSize: 4096 });
  const hasProperties = (control & 0x40) !== 0;
  const header = Buffer.alloc(5 + (hasProperties ? 1 : 0));
  header[0] = control | (((data.length - 1) >>> 16) & 0x1F);
  header[1] = ((data.length - 1) >>> 8) & 0xFF;
  header[2] = (data.length - 1) & 0xFF;
  header[3] = ((packed.length - 1) >>> 8) & 0xFF;
  header[4] = (packed.length - 1) & 0xFF;
  if (hasProperties) header[5] = propertiesByte;
  return Buffer.concat([header, packed]);
}

test("decodes LZMA1 literals, matches and rep matches", () => {
  const samples = [
    "abcabcabcabc hello world",
    "bcXdcaXYXcYYYdbcbXYdXXdcabbXabadYcbaXXa",
    "babdecdeeXedeeedabedbbeea",
    "caadceccXdaeXXXaXdbXbeXbbbddXb",
  ];
  for (const text of samples) {
    const data = Buffer.from(text);
    const stats = { literal: 0, match: 0, rep: [0, 0, 0, 0] };
    const encoded = encodeLzma1(data, {
      onToken: (token) => {
        if (token.type === "rep") stats.rep[token.repIndex] += 1;
        else stats[token.type] += 1;
      },
    });
    assert.ok(stats.literal > 0 || stats.match > 0, `no literal or match in ${text}`);
    if (text === samples[0]) {
      assert.ok(stats.literal > 0 && stats.match > 0 && stats.rep[0] > 0, JSON.stringify(stats));
    }
    if (text === samples[1]) assert.ok(stats.rep[3] > 0, JSON.stringify(stats));
    if (text === samples[2]) assert.ok(stats.rep[1] > 0, JSON.stringify(stats));
    if (text === samples[3]) assert.ok(stats.rep[2] > 0, JSON.stringify(stats));
    const decoded = decodeLzma1(bufferInput(encoded.stream), {
      properties: encoded.properties,
      expectedSize: data.length,
    });
    assert.deepEqual(decoded, data);
    const prefix = decodeLzma1(bufferInput(encoded.stream), {
      properties: encoded.properties,
      expectedSize: data.length,
      outputLimit: 5,
    });
    assert.deepEqual(prefix, data.subarray(0, 5));
  }
});

test("decodes LZMA2 chunks, uncompressed chunks and partial output", () => {
  const text = Buffer.from("the quick brown fox jumps over the lazy dog".repeat(5));
  const stream = encodeLzma2(text);
  const properties = Buffer.from([0]);
  assert.deepEqual(decodeLzma2(bufferInput(stream), { properties, expectedSize: text.length }), text);
  assert.deepEqual(
    decodeLzma2(bufferInput(stream), { properties, expectedSize: text.length, outputLimit: 7 }),
    text.subarray(0, 7),
  );
  const uncompressed = encodeLzma2Uncompressed(Buffer.from("plain bytes"));
  assert.equal(
    decodeLzma2(bufferInput(uncompressed), { properties, expectedSize: 11 }).toString(),
    "plain bytes",
  );
  const first = Buffer.from("first chunk ");
  const middle = Buffer.from("middle plain ");
  const last = Buffer.from("last chunk");
  const multi = Buffer.concat([
    lzma2LzmaChunk(first, 0xE0),
    Buffer.from([0x01, 0x00, middle.length - 1]),
    middle,
    lzma2LzmaChunk(last, 0xE0),
    Buffer.from([0x00]),
  ]);
  const expected = Buffer.concat([first, middle, last]);
  assert.deepEqual(decodeLzma2(bufferInput(multi), { properties, expectedSize: expected.length }), expected);
  assert.deepEqual(
    decodeLzma2(bufferInput(multi), { properties, expectedSize: expected.length, outputLimit: first.length + 3 }),
    expected.subarray(0, first.length + 3),
  );
});

test("refuses damaged LZMA data, bad properties and large dictionaries quickly", () => {
  const data = Buffer.from("abcabcabcabcabc");
  const encoded = encodeLzma1(data);
  assert.throws(() => decodeLzma1(bufferInput(encoded.stream.subarray(0, 3)), {
    properties: encoded.properties,
    expectedSize: data.length,
  }), FormatError);
  assert.throws(() => decodeLzma1(bufferInput(Buffer.alloc(16)), {
    properties: Buffer.from([0xE1, 0, 0x10, 0, 0]),
    expectedSize: 5,
  }), /properties/);
  const huge = Buffer.alloc(5);
  huge[0] = 0x5D;
  huge.writeUInt32LE(MAX_LZMA_DICTIONARY + 1, 1);
  assert.throws(() => decodeLzma1(bufferInput(encoded.stream), { properties: huge, expectedSize: data.length }), /dictionary/);
  assert.throws(() => lzma2Dictionary(40), /dictionary/);
  assert.throws(() => lzma2Dictionary(41), /properties/);
  assert.throws(() => decodeLzma2(bufferInput(Buffer.from([0])), {
    properties: Buffer.from([0]),
    expectedSize: MAX_LZMA_OUTPUT_BYTES + 1,
  }), /output.*limit/);
  assert.throws(() => decodeLzma2(bufferInput(Buffer.from([0x80, 0, 0, 0, 0, 0, 0])), {
    properties: Buffer.from([0]),
    expectedSize: 1,
  }), FormatError);
  assert.throws(() => decodeLzma2(bufferInput(encodeLzma2(data).subarray(0, 4)), {
    properties: Buffer.from([0]),
    expectedSize: data.length,
  }), FormatError);
});

test("checks the range coder and packed size at the end of LZMA1 and LZMA2 data", () => {
  const properties = Buffer.from([0]);
  const valid = Buffer.from("e0000000055d00307ffc000000", "hex");
  assert.equal(decodeLzma2(bufferInput(valid), { properties, expectedSize: 1 })[0], 0x61);
  for (const [label, hex] of [
    ["terminal code", "e0000000055d00307efc000000"],
    ["truncated chunk", "e0000000045d00307ffc0000"],
    ["bytes left over in the chunk", "e0000000065d00307ffc00000000"],
  ]) {
    assert.throws(
      () => decodeLzma2(bufferInput(Buffer.from(hex, "hex")), { properties, expectedSize: 1 }),
      FormatError,
      `LZMA2 ${label}`,
    );
  }
  const encoded = encodeLzma1(Buffer.from("a"));
  assert.equal(decodeLzma1(bufferInput(encoded.stream), { properties: encoded.properties, expectedSize: 1 })[0], 0x61);
  assert.throws(
    () => decodeLzma1(bufferInput(encoded.stream.subarray(0, encoded.stream.length - 1)), {
      properties: encoded.properties,
      expectedSize: 1,
    }),
    FormatError,
    "LZMA1 missing the final range byte",
  );
});

test("an end marker after LZMA1 data of a known size is fine, but nothing else is", () => {
  const data = Buffer.from("the end, the end, the end");
  const { properties, stream } = encodeLzma1(data, { endMarker: true });
  const decode = (bytes, expectedSize) => decodeLzma1(bufferInput(bytes), { properties, expectedSize });
  assert.deepEqual(decode(stream, data.length), data);
  assert.throws(() => decode(stream, data.length + 1), /cut off/, "the marker comes too early");
  assert.throws(() => decode(stream, data.length - 1), /damaged/, "a letter comes instead of the marker");
  assert.throws(() => decode(stream, data.length - 3), /damaged/, "a match comes instead of the marker");
  for (const place of [1, 5]) {
    const damaged = Buffer.from(stream);
    damaged[damaged.length - place] ^= 0x10;
    assert.throws(() => decode(damaged, data.length), FormatError, `${place} from the end`);
  }
});

test("tracks LZMA2 dictionary, properties and state resets separately", () => {
  const properties = Buffer.from([0]);
  const first = Buffer.from("1111");
  const middle = Buffer.alloc(4);
  const last = Buffer.from("last");
  const expected = Buffer.concat([first, middle, last]);
  for (const control of [0xC0, 0xE0]) {
    const stream = Buffer.concat([
      lzma2LzmaChunk(first, 0xE0),
      Buffer.from([0x01, 0x00, middle.length - 1]),
      middle,
      lzma2LzmaChunk(last, control),
      Buffer.from([0x00]),
    ]);
    assert.deepEqual(
      decodeLzma2(bufferInput(stream), { properties, expectedSize: expected.length }),
      expected,
      `0x${control.toString(16)} after a dictionary reset`,
    );
  }
  const staleProperties = Buffer.concat([
    lzma2LzmaChunk(first, 0xE0),
    Buffer.from([0x01, 0x00, middle.length - 1]),
    middle,
    lzma2LzmaChunk(last, 0xA0),
    Buffer.from([0x00]),
  ]);
  assert.throws(
    () => decodeLzma2(bufferInput(staleProperties), { properties, expectedSize: expected.length }),
    FormatError,
    "0xA0 after a dictionary reset",
  );

  const afterUncompressedWithProps = Buffer.concat([
    Buffer.from([0x01, 0x00, 0x03]),
    Buffer.alloc(4, 0),
    lzma2LzmaChunk(last, 0xC0),
    Buffer.from([0x00]),
  ]);
  const expectedAfterUncompressed = Buffer.concat([Buffer.alloc(4, 0), last]);
  assert.deepEqual(
    decodeLzma2(bufferInput(afterUncompressedWithProps), { properties, expectedSize: expectedAfterUncompressed.length }),
    expectedAfterUncompressed,
  );

  const starting = [
    ["0x02", Buffer.from([0x02, 0x00, 0x00, 0x61, 0x00])],
    ["0x80", Buffer.from([0x80, 0, 0, 0, 0, 0])],
    ["0xA0", Buffer.from([0xA0, 0, 0, 0, 0, 0])],
    ["0xC0", Buffer.from([0xC0, 0, 0, 0, 0, 0x5D, 0])],
  ];
  for (const [label, bytes] of starting) {
    assert.throws(
      () => decodeLzma2(bufferInput(bytes), { properties, expectedSize: 1 }),
      FormatError,
      `stream starting with ${label}`,
    );
  }

  const noProperties = Buffer.concat([
    Buffer.from([0x01, 0x00, 0x00, 0x61]),
    lzma2LzmaChunk(last, 0xA0),
    Buffer.from([0x00]),
  ]);
  assert.throws(
    () => decodeLzma2(bufferInput(noProperties), { properties, expectedSize: 1 + last.length }),
    FormatError,
    "0x01 then 0xA0 without properties",
  );
});

test("decodes Delta and BCJ filters and rejects damaged filter properties", () => {
  for (const distance of [1, 2, 3, 17, 256]) {
    const original = Buffer.from(Array.from({ length: 600 }, (_, index) => (index * 7 + 13) & 0xFF));
    const encoded = deltaEncode(original, distance);
    decodeDelta(encoded, distance);
    assert.deepEqual(encoded, original);
  }
  const x86 = Buffer.from([0xE8, 0x00, 0x00, 0x00, 0x00]);
  decodeBcjX86(x86);
  assert.deepEqual(x86, Buffer.from([0xE8, 0xFB, 0xFF, 0xFF, 0xFF]));
  const x86Offset = Buffer.from([0xE8, 0x00, 0x00, 0x00, 0x00]);
  decodeBcjX86(x86Offset, 0x1000);
  assert.deepEqual(x86Offset, Buffer.from([0xE8, 0xFB, 0xEF, 0xFF, 0xFF]));
  const arm = Buffer.from([0x00, 0x00, 0x00, 0xEB]);
  decodeBcjArm(arm);
  assert.deepEqual(arm, Buffer.from([0xFE, 0xFF, 0xFF, 0xEB]));
  const arm64 = Buffer.alloc(8);
  arm64.writeUInt32LE(0, 0);
  arm64.writeUInt32LE(0x94000000, 4);
  decodeBcjArm64(arm64);
  assert.equal(arm64.readUInt32LE(0), 0);
  assert.equal(arm64.readUInt32LE(4), 0x97FFFFFF);
  const adrp = Buffer.alloc(4100);
  adrp.writeUInt32LE(0xB0000000, 4096);
  decodeBcjArm64(adrp);
  assert.equal(adrp.readUInt32LE(4096), 0x90000000);
  assert.equal(filterOffset(Buffer.alloc(0)), 0);
  const offset = Buffer.alloc(4);
  offset.writeUInt32LE(0x1234, 0);
  assert.equal(filterOffset(offset), 0x1234);
  assert.throws(() => filterOffset(Buffer.alloc(2)), FormatError);
  assert.throws(() => decodeDelta(Buffer.alloc(3), 0), FormatError);
  assert.ok(bufferReader(Buffer.alloc(0)).size === 0);
});
