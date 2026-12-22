import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { unityBundleParser } from "./unity-bundle.js";

function buildBundle({ formatVersion = 7, unity = "2021.3.1f1", revision = "1", totalSize = 4096, compressed = 12, uncompressed = 20, flags = 2 }) {
  const parts = [Buffer.from("UnityFS\0", "latin1")];
  const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
  parts.push(u32(formatVersion), Buffer.from(`${unity}\0${revision}\0`, "utf8"));
  const u64 = Buffer.alloc(8);
  u64.writeBigUInt64BE(BigInt(totalSize));
  parts.push(u64, u32(compressed), u32(uncompressed), u32(flags), Buffer.alloc(10));
  return Buffer.concat(parts);
}

test("UnityFS matches and lists header facts", () => {
  const reader = bufferReader(buildBundle({ flags: 0x80 | 3 }));
  assert.equal(unityBundleParser.matches(reader, "x.bundle"), true);
  assert.equal(unityBundleParser.matches(bufferReader(Buffer.from("UnityFS")), "x.bundle"), false);
  const report = unityBundleParser.inspect(reader, { name: "x.bundle", offset: 0, limit: 10 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts["Format version"], "7");
  assert.equal(facts["Unity version"], "2021.3.1f1");
  assert.equal(facts["Revision"], "1");
  assert.equal(facts["Total size"], "4.0 KB (4096 bytes)");
  assert.equal(facts["Compression"], "LZ4HC");
  assert.equal(facts["Block info at end"], "yes");
  assert.deepEqual(report.lists, []);
  assert.match(report.notes.join(" "), /Unity tool/);
});

test("UnityFS refuses truncated or wrong headers", () => {
  const sample = buildBundle({});
  assert.throws(() => unityBundleParser.inspect(bufferReader(Buffer.from("NOPE")), { name: "x", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => unityBundleParser.inspect(bufferReader(sample.subarray(0, 20)), { name: "x", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => unityBundleParser.inspect(bufferReader(sample.subarray(0, 44)), { name: "x", offset: 0, limit: 10 }), FormatError);
});
