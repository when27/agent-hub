import test from "node:test";
import assert from "node:assert/strict";
import { BoundedReader, FormatError, bufferReader } from "../reader.js";
import { tarParser } from "./tar.js";

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function header({ name = "file.txt", size = 0, type = "0", prefix = "", base256 = false } = {}) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(octal(0o644, 8), 100, 8, "latin1");
  block.write(octal(0, 8), 108, 8, "latin1");
  block.write(octal(0, 8), 116, 8, "latin1");
  if (base256) {
    block[124] = 0x80;
    block.writeUInt32BE(size, 132);
  } else {
    block.write(octal(size, 12), 124, 12, "latin1");
  }
  block.write(octal(0, 12), 136, 12, "latin1");
  block.write("        ", 148, 8, "latin1");
  block.write(type, 156, 1, "latin1");
  block.write("ustar\0", 257, 6, "latin1");
  block.write("00", 263, 2, "latin1");
  if (prefix) block.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 8), 148, 8, "latin1");
  return block;
}

function entry(meta, data) {
  const raw = data ?? Buffer.alloc(meta.size ?? 0);
  const padded = Buffer.alloc(Math.ceil(raw.length / 512) * 512);
  raw.copy(padded);
  return Buffer.concat([header({ ...meta, size: raw.length }), padded]);
}

function buildTar(parts) {
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

const sample = buildTar([
  entry({ name: "a.txt" }, Buffer.from("hello")),
  entry({ name: "dir", type: "5" }, Buffer.alloc(0)),
  entry({ name: "dir/b.bin" }, Buffer.alloc(600, 7)),
]);

test("lists tar entries with sizes and pages them", () => {
  const reader = bufferReader(sample);
  assert.equal(tarParser.matches(reader, "x.tar"), true);
  const report = tarParser.inspect(reader, { name: "x.tar", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["a.txt  5 B", "dir/  0 B", "dir/b.bin  600 B"]);
  assert.equal(report.lists[0].total, 3);
  const paged = tarParser.inspect(bufferReader(sample), { name: "x.tar", offset: 1, limit: 1 });
  assert.deepEqual(paged.lists[0].rows, ["dir/  0 B"]);
});

test("opens a tar entry and refuses missing, folders and truncated data", () => {
  assert.equal(tarParser.openEntry(bufferReader(sample), "a.txt").reader.text(0, 5), "hello");
  assert.throws(() => tarParser.openEntry(bufferReader(sample), "nope"), FormatError);
  assert.throws(() => tarParser.openEntry(bufferReader(sample), "dir"), FormatError);
  const truncated = sample.subarray(0, 512 + 5);
  assert.throws(() => tarParser.inspect(bufferReader(truncated), { name: "x.tar", offset: 0, limit: 5 }), FormatError);
});

test("reads GNU long names, pax path records and base-256 sizes", () => {
  const longName = `long/${"x".repeat(150)}.txt`;
  const gnu = buildTar([
    entry({ name: "././@LongLink", type: "L" }, Buffer.from(`${longName}\0`)),
    entry({ name: "short" }, Buffer.from("gnu")),
  ]);
  const report = tarParser.inspect(bufferReader(gnu), { name: "g.tar", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, [`${longName}  3 B`]);
  assert.equal(tarParser.openEntry(bufferReader(gnu), longName).reader.text(0, 3), "gnu");

  const paxName = `pax/${"y".repeat(120)}.txt`;
  const body = `path=${paxName}\n`;
  const bodyBytes = Buffer.byteLength(body, "utf8");
  let length = bodyBytes + 3;
  while (String(length).length + 1 + bodyBytes !== length) length = String(length).length + 1 + bodyBytes;
  const paxData = Buffer.from(`${length} ${body}`, "utf8");
  const pax = buildTar([
    entry({ name: "PaxHeaders/x", type: "x" }, paxData),
    entry({ name: "ignored" }, Buffer.from("pax")),
  ]);
  assert.deepEqual(tarParser.inspect(bufferReader(pax), { name: "p.tar", offset: 0, limit: 10 }).lists[0].rows, [`${paxName}  3 B`]);

  const binary = buildTar([entry({ name: "big.bin", base256: true }, Buffer.alloc(300, 1))]);
  assert.match(tarParser.inspect(bufferReader(binary), { name: "b.tar", offset: 0, limit: 10 }).lists[0].rows[0], /big\.bin {2}300 B/);
});

test("old GNU headers do not turn their times into a name prefix", () => {
  const oldGnu = header({ name: "oldgnu.txt", size: 0 });
  oldGnu.write("ustar  \0", 257, 8, "latin1");
  oldGnu.write(octal(14500000000, 12), 345, 12, "latin1");
  const report = tarParser.inspect(bufferReader(buildTar([oldGnu])), { name: "g.tar", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["oldgnu.txt  0 B"]);
});

test("reads GNU long link names and keeps their limit", () => {
  const longLink = `targets/${"z".repeat(150)}.txt`;
  const archive = buildTar([
    entry({ name: "././@LongLink", type: "K" }, Buffer.from(`${longLink}\0`)),
    entry({ name: "link.txt", type: "2" }, Buffer.alloc(0)),
  ]);
  const report = tarParser.inspect(bufferReader(archive), { name: "k.tar", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, [`link.txt  0 B -> ${longLink}`]);
  const tooLong = buildTar([entry({ name: "././@LongLink", type: "K" }, Buffer.alloc(64 * 1024 + 1))]);
  assert.throws(() => tarParser.inspect(bufferReader(tooLong), { name: "k.tar", offset: 0, limit: 10 }), /too long/);
});

test("an archive with thousands of larger files is listed without reading their content", () => {
  const count = 5000;
  const size = 70_000;
  const step = 512 + Math.ceil(size / 512) * 512;
  const headerBlock = header({ name: "part.bin", size });
  let readBytes = 0;
  const source = {
    read(offset, length) {
      readBytes += length;
      const out = Buffer.alloc(length);
      const at = offset % step;
      if (offset < count * step && at < 512) headerBlock.copy(out, 0, at, Math.min(512, at + length));
      return out;
    },
  };
  const { facts } = tarParser.inspect(new BoundedReader(source, count * step + 1024), { offset: 0, limit: 5 });
  assert.deepEqual(facts.find(([label]) => label === "Files" || label === "Entries")?.[1], String(count));
  assert.ok(readBytes < 4 * 1024 * 1024, `read ${readBytes} bytes`);
});
