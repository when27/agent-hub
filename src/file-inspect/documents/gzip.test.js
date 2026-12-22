import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { gzipParser } from "./gzip.js";

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function tarHeader(name, size, type = "0") {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(octal(size, 12), 124, 12, "latin1");
  block.write(type, 156, 1, "latin1");
  block.write("ustar\0", 257, 6, "latin1");
  return block;
}

function tarEntry(name, data) {
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([tarHeader(name, data.length), padded]);
}

function gzipWithName(data, name) {
  const raw = gzipSync(data);
  const header = Buffer.from(raw.subarray(0, 10));
  header[3] |= 0x08;
  return Buffer.concat([header, Buffer.from(`${name}\0`, "latin1"), raw.subarray(10)]);
}

test("shows the original name, unpacked size and opens plain content", () => {
  const file = gzipWithName(Buffer.from("hello gzip"), "notes.txt");
  const reader = bufferReader(file);
  assert.equal(gzipParser.matches(reader, "notes.txt.gz"), true);
  const report = gzipParser.inspect(reader, { name: "notes.txt.gz", offset: 0, limit: 10 });
  assert.deepEqual(report.facts[1], ["Original name", "notes.txt"]);
  assert.deepEqual(report.facts[2], ["Unpacked size", "10 B"]);
  assert.deepEqual(gzipParser.openEntry(bufferReader(file), "content").reader.bytes(0, 10), Buffer.from("hello gzip"));
  assert.throws(() => gzipParser.openEntry(bufferReader(file), "other"), /content/);
});

test("lists tar files inside a .tar.gz and opens one", () => {
  const tar = Buffer.concat([
    tarEntry("one.txt", Buffer.from("first")),
    tarEntry("two.bin", Buffer.alloc(600, 2)),
    Buffer.alloc(1024),
  ]);
  const file = gzipWithName(tar, "bundle.tar");
  const report = gzipParser.inspect(bufferReader(file), { name: "bundle.tgz", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["one.txt  5 B", "two.bin  600 B"]);
  assert.equal(report.facts.some(([label, value]) => label === "Content" && value === "tar archive"), true);
  assert.equal(gzipParser.openEntry(bufferReader(file), "one.txt").reader.text(0, 5), "first");
  assert.throws(() => gzipParser.openEntry(bufferReader(file), "missing.txt"), FormatError);
});

test("notes unpacked content over 32 MB and refuses damaged files", () => {
  const big = gzipWithName(Buffer.alloc(33 * 1024 * 1024), "big.bin");
  const report = gzipParser.inspect(bufferReader(big), { name: "big.gz", offset: 0, limit: 5 });
  assert.match(report.notes.join(" "), /32\.0 MB/);
  assert.throws(() => gzipParser.inspect(bufferReader(Buffer.from("not gzip data at all")), { name: "x.gz", offset: 0, limit: 5 }), FormatError);
  const short = gzipWithName(Buffer.from("abc"), "a.txt").subarray(0, 14);
  assert.throws(() => gzipParser.inspect(bufferReader(short), { name: "a.gz", offset: 0, limit: 5 }), FormatError);
  const cutTrailer = gzipWithName(Buffer.from("abc"), "a.txt").subarray(0, 22);
  assert.throws(() => gzipParser.inspect(bufferReader(cutTrailer), { name: "a.gz", offset: 0, limit: 5 }), FormatError);
});

test("a file of several joined gzip parts shows all of them", () => {
  const file = bufferReader(Buffer.concat([gzipSync("first part\n"), gzipSync("second part\n")]));
  assert.deepEqual(gzipParser.inspect(file, {}).facts.find(([label]) => label === "Unpacked size"), ["Unpacked size", "23 B"]);
  const { reader } = gzipParser.openEntry(file, "content");
  assert.equal(reader.text(0, reader.size), "first part\nsecond part\n");
});
