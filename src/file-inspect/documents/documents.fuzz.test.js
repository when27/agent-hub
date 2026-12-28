import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { FormatError, bufferReader } from "../reader.js";
import { forRounds } from "../../../dev/generated-input.js";
import { rar4Header, u32, u64 } from "../../../dev/file-inspect-fixtures.js";
import { encodeLzma2 } from "../../../dev/lzma-encoder.js";
import { binaryParser, documentParsers } from "./index.js";

const parserById = new Map(documentParsers.map((parser) => [parser.id, parser]));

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

function buildZip(parts) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content, deflate] of parts) {
    const nameBytes = Buffer.from(name, "utf8");
    const raw = Buffer.from(content);
    const data = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(parts.length, 8);
  eocd.writeUInt16LE(parts.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

function buildTar(entries) {
  const parts = [];
  for (const [name, data] of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
    header.write("0", 156, 1, "latin1");
    header.write("ustar\0", 257, 6, "latin1");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(7, "0")}\0`, 148, 8, "latin1");
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    Buffer.from(data).copy(padded);
    parts.push(header, padded);
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function buildSqlite() {
  const folder = mkdtempSync(join(tmpdir(), "hub-fuzz-sqlite-"));
  const path = join(folder, "s.db");
  try {
    const db = new DatabaseSync(path);
    db.exec("PRAGMA page_size = 512; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('a'), ('b');");
    db.close();
    return readFileSync(path);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function buildPe() {
  const bytes = Buffer.alloc(0x280);
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  bytes.writeUInt16LE(0x14c, 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(0xe0, 0x94);
  bytes.writeUInt16LE(0x10b, 0x98);
  bytes.writeUInt16LE(3, 0x98 + 68);
  const section = 0x98 + 0xe0;
  bytes.write(".text", section, "latin1");
  bytes.writeUInt32LE(0x80, section + 8);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(0x80, section + 16);
  bytes.writeUInt32LE(0x200, section + 20);
  return bytes;
}

function buildElf() {
  const bytes = Buffer.alloc(128);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64);
  bytes.writeBigUInt64LE(0n, 72);
  bytes.writeBigUInt64LE(0x400000n, 80);
  bytes.writeBigUInt64LE(128n, 96);
  bytes.writeBigUInt64LE(128n, 104);
  return bytes;
}

function buildWasm() {
  const name = Buffer.from("env");
  const field = Buffer.from("log");
  const importPayload = Buffer.concat([leb(1), leb(name.length), name, leb(field.length), field, Buffer.from([0]), leb(0)]);
  const exportPayload = Buffer.concat([leb(1), leb(3), Buffer.from("add"), Buffer.from([0]), leb(0)]);
  return Buffer.concat([
    Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
    Buffer.from([2]), leb(importPayload.length), importPayload,
    Buffer.from([7]), leb(exportPayload.length), exportPayload,
  ]);
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  data.copy(chunk, 8);
  return chunk;
}

function buildPng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(6, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildGif() {
  return Buffer.concat([
    Buffer.from("GIF89a", "latin1"),
    Buffer.from([0x20, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00]),
    Buffer.from([0x2c, 0, 0, 0, 0, 0x20, 0, 0x10, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]),
    Buffer.from([0x3b]),
  ]);
}

function buildWav() {
  const bytes = Buffer.alloc(44 + 800);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(36 + 800, 4);
  bytes.write("WAVE", 8, "latin1");
  bytes.write("fmt ", 12, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(800, 40);
  return bytes;
}

function buildWoff() {
  const bytes = Buffer.alloc(70);
  bytes.write("wOFF", 0, "latin1");
  bytes.writeUInt32BE(0x00010000, 4);
  bytes.writeUInt32BE(70, 8);
  bytes.writeUInt16BE(1, 12);
  bytes.write("maxp", 44, "latin1");
  bytes.writeUInt32BE(64, 48);
  bytes.writeUInt32BE(6, 52);
  bytes.writeUInt32BE(6, 56);
  bytes.writeUInt32BE(0x00010000, 64);
  bytes.writeUInt16BE(5, 68);
  return bytes;
}

function buildPdfWithText(text) {
  const content = Buffer.from(`BT /F1 12 Tf 72 700 Td (${text}) Tj ET`, "latin1");
  const stream = Buffer.concat([
    Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
    content,
    Buffer.from("\nendstream", "latin1"),
  ]);
  const objects = [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
    [3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>"],
    [4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"],
    [5, stream],
  ];
  const chunks = [Buffer.from("%PDF-1.7\n", "latin1")];
  let length = chunks[0].length;
  const offsets = new Map();
  for (const [num, body] of objects) {
    const head = Buffer.from(`${num} 0 obj\n`, "latin1");
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    offsets.set(num, length);
    chunks.push(head, bytes, tail);
    length += head.length + bytes.length + tail.length;
  }
  const lines = ["xref", "0 6", "0000000000 65535 f "];
  for (let num = 1; num <= 5; num += 1) {
    lines.push(`${String(offsets.get(num)).padStart(10, "0")} 00000 n `);
  }
  lines.push("trailer", "<< /Size 6 /Root 1 0 R >>", "startxref", String(length), "%%EOF");
  return Buffer.concat([...chunks, Buffer.from(lines.join("\n") + "\n", "latin1")]);
}

function gzipWithName(data, name) {
  const raw = gzipSync(data);
  const header = Buffer.from(raw.subarray(0, 10));
  header[3] |= 0x08;
  return Buffer.concat([header, Buffer.from(`${name}\0`, "latin1"), raw.subarray(10)]);
}

function sevenZipNumber(value) {
  if (value < 0x80) return Buffer.from([value]);
  let extra = 1;
  while (extra < 7 && value >= 2 ** (7 + 7 * extra)) extra += 1;
  if (value >= 2 ** 56) {
    const out = Buffer.alloc(9);
    out[0] = 0xFF;
    out.writeBigUInt64LE(BigInt(value), 1);
    return out;
  }
  const high = Math.floor(value / 2 ** (8 * extra));
  const low = value % 2 ** (8 * extra);
  const out = Buffer.alloc(1 + extra);
  out[0] = ((0xFF << (8 - extra)) & 0xFF) | high;
  for (let index = 0; index < extra; index += 1) out[1 + index] = Math.floor(low / 2 ** (8 * index)) & 0xFF;
  return out;
}

function sevenZipCoder(method, properties = Buffer.alloc(0)) {
  const id = Buffer.from(method, "hex");
  const hasProperties = properties.length > 0;
  return Buffer.concat([
    Buffer.from([id.length | (hasProperties ? 0x20 : 0)]),
    id,
    ...(hasProperties ? [sevenZipNumber(properties.length), properties] : []),
  ]);
}

function sevenZipStreams({ packPos, packed, coder, unpackSize, crc }) {
  return Buffer.concat([
    Buffer.from([0x06]), sevenZipNumber(packPos), sevenZipNumber(1),
    Buffer.from([0x09]), sevenZipNumber(packed.length), Buffer.from([0x00]),
    Buffer.from([0x07, 0x0B]), sevenZipNumber(1), Buffer.from([0x00]),
    sevenZipNumber(1), sevenZipCoder(coder.method, coder.properties),
    Buffer.from([0x0C]), sevenZipNumber(unpackSize),
    Buffer.from([0x0A, 1]), u32(crc), Buffer.from([0x00]),
    Buffer.from([0x00]),
  ]);
}

function buildSevenZip({ data = Buffer.from("hello 7z"), compress = "copy", packedHeader = false } = {}) {
  let packed;
  let coder;
  if (compress === "lzma2") {
    packed = encodeLzma2(data);
    coder = { method: "21", properties: Buffer.from([0]) };
  } else {
    packed = Buffer.from(data);
    coder = { method: "00", properties: Buffer.alloc(0) };
  }
  const streams = sevenZipStreams({ packPos: 0, packed, coder, unpackSize: data.length, crc: crc32(data) });
  const name = Buffer.concat([Buffer.from([0]), Buffer.from("a.txt", "utf16le"), Buffer.from([0, 0])]);
  const names = Buffer.concat([Buffer.from([0x11]), sevenZipNumber(name.length), name]);
  const filesInfo = Buffer.concat([Buffer.from([0x05]), sevenZipNumber(1), names, Buffer.from([0x00])]);
  const plainHeader = Buffer.concat([Buffer.from([0x01, 0x04]), streams, filesInfo, Buffer.from([0x00])]);
  let packedRegion = packed;
  let nextHeader = plainHeader;
  if (packedHeader) {
    const headerPacked = encodeLzma2(plainHeader);
    const headerCoder = { method: "21", properties: Buffer.from([0]) };
    const headerStreams = sevenZipStreams({
      packPos: packed.length,
      packed: headerPacked,
      coder: headerCoder,
      unpackSize: plainHeader.length,
      crc: crc32(plainHeader),
    });
    packedRegion = Buffer.concat([packed, headerPacked]);
    nextHeader = Buffer.concat([Buffer.from([0x17]), headerStreams]);
  }
  const startHeader = Buffer.concat([u64(packedRegion.length), u64(nextHeader.length), u32(crc32(nextHeader))]);
  const signature = Buffer.concat([
    Buffer.from([0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0x00, 0x04]),
    u32(crc32(startHeader)),
    startHeader,
  ]);
  return Buffer.concat([signature, packedRegion, nextHeader]);
}

function buildRar4Sample() {
  const data = Buffer.from("hello rar");
  const name = Buffer.from("a.txt", "latin1");
  const main = rar4Header(0x73, 0x0010, Buffer.alloc(6));
  const body = Buffer.alloc(25 + name.length);
  body.writeUInt32LE(data.length, 0);
  body.writeUInt32LE(data.length, 4);
  body[8] = 2;
  body.writeUInt32LE(crc32(data), 9);
  body.writeUInt32LE(0x28210000, 13);
  body[17] = 29;
  body[18] = 0x30;
  body.writeUInt16LE(name.length, 19);
  body.writeUInt32LE(0x20, 21);
  name.copy(body, 25);
  return Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00]),
    main,
    rar4Header(0x74, 0x8000, body),
    data,
    rar4Header(0x7B, 0x4000, Buffer.alloc(0)),
  ]);
}

function rarVint(value) {
  const bytes = [];
  let remaining = value;
  do {
    let byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function rar5Block(type, fields, data = Buffer.alloc(0), extra = Buffer.alloc(0)) {
  let flags = 0;
  if (extra.length > 0) flags |= 0x0001;
  if (data.length > 0) flags |= 0x0002;
  const parts = [rarVint(type), rarVint(flags)];
  if (extra.length > 0) parts.push(rarVint(extra.length));
  if (data.length > 0) parts.push(rarVint(data.length));
  parts.push(fields, extra);
  const header = Buffer.concat(parts);
  const size = rarVint(header.length);
  return Buffer.concat([u32(crc32(Buffer.concat([size, header]))), size, header, data]);
}

function buildRar5Sample() {
  const data = Buffer.from("hello rar5");
  const name = Buffer.from("a.txt", "utf8");
  const main = rar5Block(1, rarVint(0));
  const fields = Buffer.concat([
    rarVint(0x0006),
    rarVint(data.length),
    rarVint(0x20),
    u32(1577934246),
    u32(crc32(data)),
    rarVint(0),
    rarVint(1),
    rarVint(name.length),
    name,
  ]);
  return Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00]),
    main,
    rar5Block(2, fields, data),
    rar5Block(5, rarVint(0)),
  ]);
}

function buildSamples() {
  const tar = buildTar([["a.txt", Buffer.from("hello")]]);
  const docx = buildZip([
    ["[Content_Types].xml", "<Types/>"],
    ["word/document.xml", "<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>"],
  ]);
  const zip = buildZip([["a.txt", "hello"], ["b.bin", Buffer.alloc(50, 7), true]]);
  const notebook = JSON.stringify({
    metadata: { kernelspec: { name: "python3", language: "python" } },
    cells: [{ cell_type: "code", source: "x = 1", outputs: [{ output_type: "stream", text: ["hi\n"] }] }],
  });
  return new Map([
    ["office", [{ name: "a.docx", bytes: docx }]],
    ["zip", [{ name: "a.zip", bytes: zip, entryName: "a.txt" }]],
    ["7z", [
      { name: "a.7z", bytes: buildSevenZip(), entryName: "a.txt" },
      { name: "p.7z", bytes: buildSevenZip({ packedHeader: true }), entryName: "a.txt" },
    ]],
    ["rar", [
      { name: "a.rar", bytes: buildRar4Sample(), entryName: "a.txt" },
      { name: "b.rar", bytes: buildRar5Sample(), entryName: "a.txt" },
    ]],
    ["tar", [{ name: "a.tar", bytes: tar, entryName: "a.txt" }]],
    ["gzip", [
      { name: "a.gz", bytes: gzipWithName(Buffer.from("hello gzip"), "a.txt"), entryName: "content" },
      { name: "a.tgz", bytes: gzipWithName(tar, "a.tar"), entryName: "a.txt" },
    ]],
    ["sqlite", [{ name: "a.db", bytes: buildSqlite() }]],
    ["table", [{ name: "a.csv", bytes: Buffer.from("a,b\n1,2\n", "utf8") }]],
    ["json-lines", [{ name: "a.jsonl", bytes: Buffer.from("{\"a\":1}\n{\"a\":\"x\"}\n", "utf8") }]],
    ["notebook", [{ name: "a.ipynb", bytes: Buffer.from(notebook, "utf8") }]],
    ["pe", [{ name: "a.exe", bytes: buildPe() }]],
    ["elf", [{ name: "a.elf", bytes: buildElf() }]],
    ["wasm", [{ name: "a.wasm", bytes: buildWasm() }]],
    ["picture", [{ name: "a.png", bytes: buildPng() }, { name: "a.gif", bytes: buildGif() }]],
    ["sound", [{ name: "a.wav", bytes: buildWav() }]],
    ["font", [{ name: "a.woff", bytes: buildWoff() }]],
    ["pdf", [{ name: "a.pdf", bytes: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 >> endobj\ntrailer << >>\n%%EOF\n", "latin1") }]],
    ["binary", [{ name: "a.bin", bytes: Buffer.from("some \0\x01\x02 unknown bytes " + "x".repeat(50), "latin1") }]],
  ]);
}

function damageBytes(random, source) {
  let out = Buffer.from(source);
  const steps = 1 + random.int(3);
  for (let step = 0; step < steps; step += 1) {
    const choice = random.int(4);
    if (choice === 0 && out.length > 0) {
      out[random.int(out.length)] ^= 1 + random.int(255);
    } else if (choice === 1 && out.length > 1) {
      out = out.subarray(0, random.int(out.length));
    } else if (choice === 2 && out.length > 0) {
      const at = random.int(out.length);
      const length = Math.min(out.length - at, 1 + random.int(8));
      for (let index = 0; index < length; index += 1) out[at + index] = random.int(256);
    } else if (out.length > 4) {
      const at = random.int(out.length - 1);
      out[at] ^= 0xff;
    }
  }
  return out;
}

function timed(label, call) {
  const started = performance.now();
  let value;
  let error = null;
  try {
    value = call();
  } catch (caught) {
    error = caught;
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `${label} took ${elapsed.toFixed(0)} ms`);
  if (error !== null) {
    if (!(error instanceof FormatError)) {
      assert.fail(`${label} threw ${error?.name ?? "an error"}: ${error?.message ?? error}`);
    }
    return { error };
  }
  return { value };
}

function checkReport(label, report) {
  assert.ok(report && typeof report === "object", `${label} did not return a report`);
  assert.ok(Array.isArray(report.facts), `${label} has no facts array`);
  assert.ok(Array.isArray(report.lists), `${label} has no lists array`);
  assert.ok(Array.isArray(report.notes), `${label} has no notes array`);
  for (const fact of report.facts) {
    assert.ok(Array.isArray(fact) && fact.length === 2 && typeof fact[0] === "string" && typeof fact[1] === "string", `${label} has a malformed fact`);
  }
  for (const list of report.lists) {
    assert.ok(typeof list.heading === "string" && Number.isInteger(list.total) && Array.isArray(list.rows), `${label} has a malformed list`);
  }
}

test("damaged samples never crash matches, inspect or openEntry", async () => {
  const samplesByParser = buildSamples();
  for (const parser of [...documentParsers, binaryParser]) {
    const samples = samplesByParser.get(parser.id);
    assert.ok(samples && samples.length > 0, `no fuzz samples for ${parser.id}`);
    await forRounds(300, async (random, round) => {
      const sample = samples[round % samples.length];
      const damaged = damageBytes(random, sample.bytes);
      const label = `${parser.id} ${sample.name}`;
      let matched;
      try {
        matched = parser.matches(bufferReader(damaged), sample.name);
      } catch (error) {
        assert.fail(`${label}: matches() threw ${error?.name ?? "an error"}: ${error?.message ?? error}`);
      }
      assert.equal(typeof matched, "boolean", `${label}: matches() returned ${typeof matched}`);
      const inspectResult = timed(`${label} inspect()`, () => parser.inspect(bufferReader(damaged), { name: sample.name, offset: 0, limit: 20 }));
      if (inspectResult.value !== undefined) checkReport(`${label} inspect()`, inspectResult.value);
      if (typeof parser.openEntry === "function" && sample.entryName) {
        const openResult = timed(`${label} openEntry()`, () => parser.openEntry(bufferReader(damaged), sample.entryName));
        if (openResult.value !== undefined) {
          assert.ok(openResult.value.reader && typeof openResult.value.reader.size === "number", `${label} openEntry() returned no reader`);
        }
      }
    });
  }
});

test("damaged PDFs reach the page text code without crashing or hanging", async () => {
  const sample = buildPdfWithText("Fuzz PDF Text");
  const parser = parserById.get("pdf");
  let inspected = 0;
  let reachedText = 0;
  const rounds = await forRounds(300, (random) => {
    const damaged = damageBytes(random, sample);
    const result = timed("pdf text fuzz inspect", () => parser.inspect(bufferReader(damaged), { name: "a.pdf", offset: 0, limit: 20 }));
    if (result.error) return;
    checkReport("pdf text fuzz inspect", result.value);
    inspected += 1;
    const rows = result.value.lists.flatMap((list) => list.rows);
    if (rows[0] === "Page 1" && rows.includes("Fuzz PDF Text")) reachedText += 1;
  }, { seed: 20261226 });
  assert.equal(rounds, Number(process.env.FUZZ_ROUNDS || 300));
  assert.ok(inspected > 0, "no fuzz round produced a report");
  assert.ok(reachedText > 0, "the fuzz input never reached page text extraction");
});

test("damaged 7z LZMA2 payloads reach the decoder", async () => {
  const content = Buffer.from("the quick brown fox jumps over the lazy dog ".repeat(12));
  const archive = buildSevenZip({ data: content, compress: "lzma2" });
  const parser = parserById.get("7z");
  assert.equal(parser.openEntry(bufferReader(archive), "a.txt").reader.text(0, content.length), content.toString());
  const packedLength = bufferReader(archive).u64(12);
  assert.ok(packedLength > 10);
  let decoderErrors = 0;
  await forRounds(150, (random, round) => {
    const damaged = Buffer.from(archive);
    const flips = 1 + random.int(3);
    for (let index = 0; index < flips; index += 1) {
      const at = 32 + random.int(packedLength);
      damaged[at] ^= 1 + random.int(255);
    }
    let error = null;
    let opened = null;
    try {
      opened = parser.openEntry(bufferReader(damaged), "a.txt").reader;
    } catch (caught) {
      error = caught;
    }
    if (error === null) {
      assert.equal(typeof opened.size, "number", `round ${round} returned no reader`);
    } else {
      assert.ok(error instanceof FormatError, `round ${round} threw ${error?.name}: ${error?.message}`);
      if (/LZMA|compressed data|CRC/i.test(error.message)) decoderErrors += 1;
      else assert.fail(`round ${round} failed before the decoder: ${error.message}`);
    }
  });
  assert.ok(decoderErrors > 0, "no damaged payload reached the LZMA2 decoder");
});
