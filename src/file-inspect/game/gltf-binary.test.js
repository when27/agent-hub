import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader, FormatError } from "../reader.js";
import { glbParser } from "./gltf-binary.js";

function buildGlb(json, { version = 2, magic = "glTF", chunkType = "JSON" } = {}) {
  const bytes = Buffer.from(typeof json === "string" ? json : JSON.stringify(json), "utf8");
  const padded = Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(12);
  header.write(magic, 0, "latin1");
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(20 + padded.length, 8);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(padded.length, 0);
  chunk.write(chunkType, 4, "latin1");
  return Buffer.concat([header, chunk, padded]);
}

test("GLB matches and shows generator and counts", () => {
  const sample = buildGlb({
    asset: { version: "2.0", generator: "Test Exporter 1.0" },
    scenes: [{}], nodes: [{}, {}], meshes: [{}], materials: [{}, {}, {}], textures: [{}], animations: [{}],
  });
  const reader = bufferReader(sample);
  assert.equal(glbParser.matches(reader, "model.glb"), true);
  assert.equal(glbParser.matches(bufferReader(Buffer.from("gltF")), "model.glb"), false);
  const report = glbParser.inspect(reader, { name: "model.glb", offset: 0, limit: 10 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts["Version"], "2");
  assert.equal(facts["Generator"], "Test Exporter 1.0");
  assert.equal(facts["Scenes"], "1");
  assert.equal(facts["Nodes"], "2");
  assert.equal(facts["Meshes"], "1");
  assert.equal(facts["Materials"], "3");
  assert.equal(facts["Textures"], "1");
  assert.equal(facts["Animations"], "1");
});

test("GLB handles missing fields and refuses malformed or truncated JSON", () => {
  const minimal = glbParser.inspect(bufferReader(buildGlb({})), { name: "x.glb", offset: 0, limit: 10 });
  assert.equal(Object.fromEntries(minimal.facts)["Generator"], "(not stated)");
  assert.equal(Object.fromEntries(minimal.facts)["Meshes"], "0");
  assert.throws(() => glbParser.inspect(bufferReader(buildGlb("{not json")), { name: "x.glb", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => glbParser.inspect(bufferReader(buildGlb("[1,2]")), { name: "x.glb", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => glbParser.inspect(bufferReader(buildGlb("{}", { chunkType: "BIN\0" })), { name: "x.glb", offset: 0, limit: 10 }), FormatError);
  const sample = buildGlb({});
  assert.throws(() => glbParser.inspect(bufferReader(sample.subarray(0, 15)), { name: "x.glb", offset: 0, limit: 10 }), FormatError);
  assert.throws(() => glbParser.inspect(bufferReader(sample.subarray(0, sample.length - 1)), { name: "x.glb", offset: 0, limit: 10 }), FormatError);
});
