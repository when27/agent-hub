import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { bufferReader, FormatError } from "../reader.js";
import { forRounds } from "../../../dev/generated-input.js";
import { gameParsers } from "./index.js";

const u8 = (value) => Buffer.from([value & 0xff]);
const u16 = (value) => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };

function pakSample() {
  const data = Buffer.from("hello");
  const header = Buffer.alloc(12);
  header.write("PACK", 0, "latin1");
  header.writeUInt32LE(12 + data.length, 4);
  header.writeUInt32LE(64, 8);
  const directory = Buffer.alloc(64);
  directory.write("a.txt", 0, 56, "latin1");
  directory.writeUInt32LE(12, 56);
  directory.writeUInt32LE(data.length, 60);
  return Buffer.concat([header, data, directory]);
}

function wadSample() {
  const data = Buffer.from("hello");
  const header = Buffer.alloc(12);
  header.write("IWAD", 0, "latin1");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(12 + data.length, 8);
  const entry = Buffer.alloc(16);
  entry.writeUInt32LE(12, 0);
  entry.writeUInt32LE(data.length, 4);
  entry.write("A", 8, 8, "latin1");
  return Buffer.concat([header, data, entry]);
}

function vpkSample() {
  const data = Buffer.from("hello");
  const zero = Buffer.from([0]);
  const text = (value) => Buffer.concat([Buffer.from(value, "latin1"), zero]);
  const record = Buffer.alloc(18);
  record.writeUInt16LE(0x7fff, 6);
  record.writeUInt32LE(0, 8);
  record.writeUInt32LE(data.length, 12);
  record.writeUInt16LE(0xffff, 16);
  const tree = Buffer.concat([text("txt"), text(" "), text("a"), record, zero, zero, zero]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x55aa1234, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(tree.length, 8);
  return Buffer.concat([header, tree, data]);
}

function pckSample() {
  const data = Buffer.from("hello");
  const path = Buffer.from("a.txt", "utf8");
  const entry = Buffer.alloc(4 + path.length + 8 + 8 + 16);
  entry.writeUInt32LE(path.length, 0);
  path.copy(entry, 4);
  const dataOffset = 88 + entry.length;
  entry.writeBigUInt64LE(BigInt(dataOffset), 4 + path.length);
  entry.writeBigUInt64LE(BigInt(data.length), 4 + path.length + 8);
  const header = Buffer.alloc(88);
  header.write("GDPC", 0, "latin1");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(4, 8);
  header.writeUInt32LE(2, 12);
  header.writeUInt32LE(1, 16);
  header.writeUInt32LE(1, 84);
  return Buffer.concat([header, entry, data]);
}

function unrealPakSample() {
  const data = Buffer.from("hello");
  const hash = Buffer.alloc(20, 1);
  const local = Buffer.alloc(53);
  local.writeBigUInt64LE(0n, 0);
  local.writeBigUInt64LE(BigInt(data.length), 8);
  local.writeBigUInt64LE(BigInt(data.length), 16);
  local.writeUInt32LE(0, 24);
  hash.copy(local, 28);
  const dataPart = Buffer.concat([local, data]);
  const mount = Buffer.concat([u32(2), Buffer.from("/\0", "utf8")]);
  const path = Buffer.concat([u32(6), Buffer.from("a.txt\0", "utf8")]);
  const index = Buffer.concat([
    mount, u32(1), path, u64(0), u64(data.length), u64(data.length), u32(0), hash, u8(0), u32(0),
  ]);
  const footer = Buffer.concat([
    u32(0x5a6f12e1), u32(3), u64(dataPart.length), u64(index.length), Buffer.alloc(20, 2),
  ]);
  return Buffer.concat([dataPart, index, footer]);
}

function bsaSample() {
  const data = Buffer.from("hello");
  const folderName = Buffer.from("d\0", "utf8");
  const fileName = Buffer.from("a.txt\0", "utf8");
  const folderBlockOffset = 36 + 16;
  const folderBlock = Buffer.concat([
    u8(folderName.length), folderName,
    u64(0), u32(data.length), u32(0),
  ]);
  const fileDataOffset = folderBlockOffset + folderBlock.length + fileName.length;
  folderBlock.writeUInt32LE(fileDataOffset, 1 + folderName.length + 8 + 4);
  const header = Buffer.alloc(36);
  header.write("BSA\0", 0, "latin1");
  header.writeUInt32LE(103, 4);
  header.writeUInt32LE(36, 8);
  header.writeUInt32LE(1 | 2, 12);
  header.writeUInt32LE(1, 16);
  header.writeUInt32LE(1, 20);
  header.writeUInt32LE(folderName.length, 24);
  header.writeUInt32LE(fileName.length, 28);
  const folderRecord = Buffer.concat([u64(0), u32(1), u32(folderBlockOffset)]);
  return Buffer.concat([header, folderRecord, folderBlock, fileName, data]);
}

function ba2Sample() {
  const data = Buffer.from("hello");
  const dataOffset = 24 + 36;
  const nameTableOffset = dataOffset + data.length;
  const header = Buffer.alloc(24);
  header.write("BTDX", 0, "latin1");
  header.writeUInt32LE(1, 4);
  header.write("GNRL", 8, 4, "latin1");
  header.writeUInt32LE(1, 12);
  header.writeBigUInt64LE(BigInt(nameTableOffset), 16);
  const record = Buffer.alloc(36);
  record.write(".txt", 4, 4, "latin1");
  record.writeBigUInt64LE(BigInt(dataOffset), 16);
  record.writeUInt32LE(data.length, 28);
  record.writeUInt32LE(0xbaadf00d, 32);
  const name = Buffer.from("a.txt", "utf8");
  return Buffer.concat([header, record, data, u16(name.length), name]);
}

function unitySample() {
  const unity = Buffer.from("2021.3\0", "utf8");
  const revision = Buffer.from("1\0", "utf8");
  const header = Buffer.alloc(8 + 4 + unity.length + revision.length + 8 + 4 + 4 + 4);
  header.write("UnityFS\0", 0, "latin1");
  header.writeUInt32BE(7, 8);
  unity.copy(header, 12);
  revision.copy(header, 12 + unity.length);
  const afterStrings = 12 + unity.length + revision.length;
  header.writeBigUInt64BE(1024n, afterStrings);
  header.writeUInt32BE(0, afterStrings + 8);
  header.writeUInt32BE(0, afterStrings + 12);
  header.writeUInt32BE(2, afterStrings + 16);
  return header;
}

function assetSample() {
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32LE(0x9e2a83c1, 0);
  buffer.writeInt32LE(-4, 4);
  return buffer;
}

function ddsSample() {
  const buffer = Buffer.alloc(128);
  buffer.write("DDS ", 0, "latin1");
  buffer.writeUInt32LE(124, 4);
  buffer.writeUInt32LE(64, 12);
  buffer.writeUInt32LE(32, 16);
  buffer.writeUInt32LE(1, 28);
  buffer.write("DXT1", 84, 4, "latin1");
  return buffer;
}

function glbSample() {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, meshes: [{}] }), "utf8");
  const padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "latin1");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + padded.length, 8);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(padded.length, 0);
  chunk.write("JSON", 4, "latin1");
  return Buffer.concat([header, chunk, padded]);
}

const iniSample = () => Buffer.from("[s]\r\na = 1\r\n# c\r\n", "utf8");

function sampleList() {
  const byId = Object.fromEntries(gameParsers.map((parser) => [parser.id, parser]));
  const samples = [
    [byId["quake-pak"], "x.pak", pakSample(), "a.txt"],
    [byId["doom-wad"], "x.wad", wadSample(), "A"],
    [byId["vpk"], "x.vpk", vpkSample(), "a.txt"],
    [byId["godot-pck"], "x.pck", pckSample(), "a.txt"],
    [byId["unreal-pak"], "x.pak", unrealPakSample(), "a.txt"],
    [byId["bsa"], "x.bsa", bsaSample(), "d/a.txt"],
    [byId["ba2"], "x.ba2", ba2Sample(), "a.txt"],
    [byId["unity-bundle"], "x.bundle", unitySample(), null],
    [byId["unreal-asset"], "x.uasset", assetSample(), null],
    [byId["dds"], "x.dds", ddsSample(), null],
    [byId["glb"], "x.glb", glbSample(), null],
    [byId["ini"], "x.ini", iniSample(), null],
  ];
  return samples.map(([parser, name, sample, entry]) => ({ parser, name, sample, entry }));
}

function mutate(random, source) {
  let buffer = Buffer.from(source);
  const steps = 1 + random.int(3);
  for (let step = 0; step < steps; step += 1) {
    if (buffer.length === 0) break;
    const mode = random.int(4);
    if (mode === 0) {
      const pos = random.int(buffer.length);
      buffer[pos] ^= 1 << random.int(8);
    } else if (mode === 1) {
      buffer = Buffer.from(buffer.subarray(0, random.int(buffer.length + 1)));
    } else if (mode === 2) {
      buffer[random.int(buffer.length)] = random.int(256);
    } else {
      const pos = random.int(buffer.length);
      const length = Math.min(buffer.length - pos, 1 + random.int(8));
      for (let index = 0; index < length; index += 1) buffer[pos + index] = random.int(256);
    }
  }
  return buffer;
}

function timed(label, call) {
  const started = performance.now();
  const result = call();
  if (performance.now() - started > 2000) throw new Error(`${label} took over 2 seconds`);
  return result;
}

function requireFormatError(label, error) {
  if (!(error instanceof FormatError)) throw new Error(`${label} threw ${error?.name ?? typeof error}: ${error?.message ?? error}`);
}

test("fuzzing all game parsers never crashes or hangs", async () => {
  const samples = sampleList();
  assert.equal(samples.length, 12);
  for (const [sampleIndex, item] of samples.entries()) {
    const { parser, name, sample, entry } = item;
    assert.ok(parser, `missing parser for sample ${sampleIndex}`);
    const valid = bufferReader(sample);
    assert.equal(parser.matches(valid, name), true, `${parser.id} should match its valid sample`);
    const report = timed(`${parser.id} inspect`, () => parser.inspect(valid, { name, offset: 0, limit: 10 }));
    assert.ok(Array.isArray(report.facts) && Array.isArray(report.lists) && Array.isArray(report.notes), `${parser.id} report`);
    if (entry) {
      const opened = timed(`${parser.id} openEntry`, () => parser.openEntry(valid, entry));
      assert.ok(opened.reader && Number.isInteger(opened.reader.size), `${parser.id} openEntry reader`);
    }
    await forRounds(300, (random) => {
      const damaged = mutate(random, sample);
      const reader = bufferReader(damaged);
      try {
        timed(`${parser.id} matches`, () => parser.matches(reader, name));
      } catch (error) {
        throw new Error(`${parser.id} matches threw ${error?.name ?? typeof error}: ${error?.message ?? error}`);
      }
      try {
        const result = timed(`${parser.id} inspect`, () => parser.inspect(reader, { name, offset: 0, limit: 10 }));
        if (!result || !Array.isArray(result.facts) || !Array.isArray(result.lists) || !Array.isArray(result.notes)) {
          throw new Error(`${parser.id} inspect returned an invalid report`);
        }
      } catch (error) {
        requireFormatError(`${parser.id} inspect`, error);
      }
      if (entry) {
        try {
          const opened = timed(`${parser.id} openEntry`, () => parser.openEntry(reader, entry));
          if (!opened || !opened.reader) throw new Error(`${parser.id} openEntry returned no reader`);
        } catch (error) {
          requireFormatError(`${parser.id} openEntry`, error);
        }
      }
    }, { seed: 20261221 + sampleIndex * 7919 });
  }
});
