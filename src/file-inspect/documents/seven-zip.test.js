import test from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateRawSync } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { encodeBzip2 } from "../../../dev/bzip2-encoder.js";
import { deltaEncode, u32, u64 } from "../../../dev/file-inspect-fixtures.js";
import { encodeLzma1, encodeLzma2 } from "../../../dev/lzma-encoder.js";
import { MAX_ENTRIES, MAX_FILE_PROPERTIES, MAX_SOLID_UNPACK_BYTES, sevenZipParser } from "./seven-zip.js";

function number(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("bad number");
  if (value < 0x80) return Buffer.from([value]);
  let extra = 1;
  while (extra < 7 && value >= 2 ** (7 + 7 * extra)) extra += 1;
  if (value >= 2 ** 56) {
    const out = Buffer.alloc(9);
    out[0] = 0xFF;
    out.writeBigUInt64LE(BigInt(value), 1);
    return out;
  }
  const prefix = (0xFF << (8 - extra)) & 0xFF;
  const high = Math.floor(value / 2 ** (8 * extra));
  const low = value % 2 ** (8 * extra);
  const out = Buffer.alloc(1 + extra);
  out[0] = prefix | high;
  for (let index = 0; index < extra; index += 1) out[1 + index] = Math.floor(low / 2 ** (8 * index)) & 0xFF;
  return out;
}

function bitsBuffer(bits) {
  const out = Buffer.alloc(Math.ceil(bits.length / 8));
  for (let index = 0; index < bits.length; index += 1) {
    if (bits[index]) out[index >> 3] |= 0x80 >> (index & 7);
  }
  return out;
}

function digestsBytes(values) {
  if (values.every((value) => value !== null && value !== undefined)) {
    return Buffer.concat([Buffer.from([1]), ...values.map((value) => u32(value))]);
  }
  const bits = values.map((value) => (value !== null && value !== undefined ? 1 : 0));
  const defined = values.filter((value) => value !== null && value !== undefined);
  return Buffer.concat([Buffer.from([0]), bitsBuffer(bits), ...defined.map((value) => u32(value))]);
}

function coderDescriptorBytes(coder) {
  const id = Buffer.from(coder.method, "hex");
  const properties = coder.properties ?? Buffer.alloc(0);
  const complex = coder.numIn !== undefined || coder.numOut !== undefined;
  const numIn = coder.numIn ?? 1;
  const numOut = coder.numOut ?? 1;
  const hasProperties = coder.hasProperties ?? properties.length > 0;
  const mainByte = id.length | (complex ? 0x10 : 0) | (hasProperties ? 0x20 : 0);
  const parts = [Buffer.from([mainByte]), id];
  if (complex) parts.push(number(numIn), number(numOut));
  if (hasProperties) parts.push(number(properties.length), properties);
  return Buffer.concat(parts);
}

function folderDescriptorBytes(folder) {
  const parts = [number(folder.coders.length)];
  let totalIn = 0;
  let totalOut = 0;
  for (const coder of folder.coders) {
    parts.push(coderDescriptorBytes(coder));
    totalIn += coder.numIn ?? 1;
    totalOut += coder.numOut ?? 1;
  }
  const bindPairs = folder.bindPairs ?? [];
  if (bindPairs.length !== totalOut - 1) throw new Error("bad bind pair count in test folder");
  for (const pair of bindPairs) parts.push(number(pair.inIndex), number(pair.outIndex));
  const numPacked = totalIn - bindPairs.length;
  if (numPacked > 1) {
    const indices = folder.packedIndices ?? Array.from({ length: numPacked }, (_, index) => index);
    for (const index of indices) parts.push(number(index));
  }
  return Buffer.concat(parts);
}

function buildStreamsInfo(folders, { packPos = 0, folderExternal = 0 } = {}) {
  const packSizes = [];
  for (const folder of folders) {
    if (folder.packStreamSizes) packSizes.push(...folder.packStreamSizes);
    else packSizes.push(folder.packed.length);
  }
  const packCrcs = [];
  for (const folder of folders) {
    if (Array.isArray(folder.packCrcs)) packCrcs.push(...folder.packCrcs);
    else if (folder.packCrc !== undefined) packCrcs.push(folder.packCrc);
    else packCrcs.push(null);
  }
  const parts = [Buffer.from([0x06]), number(packPos), number(packSizes.length)];
  if (packSizes.length > 0) {
    parts.push(Buffer.from([0x09]));
    for (const size of packSizes) parts.push(number(size));
  }
  if (packCrcs.some((crc) => crc !== null && crc !== undefined)) {
    parts.push(Buffer.from([0x0A]), digestsBytes(packCrcs));
  }
  parts.push(Buffer.from([0x00]));
  parts.push(Buffer.from([0x07, 0x0B]), number(folders.length), Buffer.from([folderExternal]));
  for (const folder of folders) parts.push(folderDescriptorBytes(folder));
  parts.push(Buffer.from([0x0C]));
  for (const folder of folders) {
    const totalOut = folder.coders.reduce((sum, coder) => sum + (coder.numOut ?? 1), 0);
    const sizes = folder.unpackSizes ?? new Array(totalOut).fill(folder.unpackSize);
    for (const size of sizes) parts.push(number(size));
  }
  if (folders.some((folder) => folder.crc !== null && folder.crc !== undefined)) {
    parts.push(Buffer.from([0x0A]), digestsBytes(folders.map((folder) => folder.crc ?? null)));
  }
  parts.push(Buffer.from([0x00]));
  const needSub = folders.some((folder) => Array.isArray(folder.substreams) && folder.substreams.length !== 1);
  if (needSub) {
    parts.push(Buffer.from([0x08]));
    const counts = folders.map((folder) => (folder.substreams ? folder.substreams.length : 1));
    parts.push(Buffer.from([0x0D]));
    for (const count of counts) parts.push(number(count));
    parts.push(Buffer.from([0x09]));
    folders.forEach((folder, index) => {
      const count = counts[index];
      const sizes = folder.substreams ? folder.substreams.map((item) => item.size) : [folder.unpackSize];
      for (let part = 0; part < count - 1; part += 1) parts.push(number(sizes[part]));
    });
    const needed = [];
    folders.forEach((folder, index) => {
      const count = counts[index];
      if (count === 1 && folder.crc !== null && folder.crc !== undefined) return;
      for (let part = 0; part < count; part += 1) needed.push(folder.substreams?.[part]?.crc ?? null);
    });
    if (needed.length > 0) parts.push(Buffer.from([0x0A]), digestsBytes(needed));
    parts.push(Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}

function propertyBytes(id, data) {
  return Buffer.concat([Buffer.from([id]), number(data.length), data]);
}

function filesInfoBytes(files, options = {}) {
  const emptyFlags = files.map((file) => (file.dir || file.anti || file.emptyFile ? 1 : 0));
  const emptyFiles = files.filter((file) => file.dir || file.anti || file.emptyFile).map((file) => (file.emptyFile ? 1 : 0));
  const anti = files.filter((file) => file.dir || file.anti || file.emptyFile).map((file) => (file.anti ? 1 : 0));
  const parts = [Buffer.from([0x05]), number(files.length)];
  if (emptyFlags.includes(1)) parts.push(propertyBytes(0x0E, bitsBuffer(emptyFlags)));
  if (emptyFlags.includes(1)) parts.push(propertyBytes(0x0F, bitsBuffer(emptyFiles)));
  if (anti.includes(1)) parts.push(propertyBytes(0x10, bitsBuffer(anti)));
  const nameData = Buffer.concat([
    Buffer.from([options.namesExternal ? 1 : 0]),
    ...files.map((file) => Buffer.concat([Buffer.from(file.name, "utf16le"), Buffer.from([0, 0])])),
  ]);
  parts.push(propertyBytes(0x11, nameData));
  if (options.dummies) {
    for (const data of options.dummies) parts.push(propertyBytes(0x19, data));
  }
  if (options.mtime) {
    const values = files.map((file) => file.mtime ?? 132000000000000000n);
    const data = Buffer.concat([Buffer.from([1, options.timesExternal ? 1 : 0]), ...values.map((value) => u64(value))]);
    parts.push(propertyBytes(0x14, data));
  }
  if (options.attributes) {
    const values = files.map((file) => file.attributes ?? 0x20);
    const data = Buffer.concat([Buffer.from([1, options.attributesExternal ? 1 : 0]), ...values.map((value) => u32(value))]);
    parts.push(propertyBytes(0x15, data));
  }
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}

function buildPlainHeader(mainStreams, filesInfo) {
  const parts = [Buffer.from([0x01])];
  if (mainStreams !== null) parts.push(Buffer.from([0x04]), mainStreams);
  if (filesInfo !== null) parts.push(filesInfo);
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}

function compressData(data, method, options = {}) {
  if (method === "copy") return { coder: { method: "00" }, packed: Buffer.from(data) };
  if (method === "lzma1") {
    const encoded = encodeLzma1(data, options.lzmaOptions ?? {});
    return { coder: { method: "030101", properties: encoded.properties }, packed: encoded.stream };
  }
  if (method === "lzma2") {
    const dictionaryProperty = options.dictionaryProperty ?? 0;
    return {
      coder: { method: "21", properties: Buffer.from([dictionaryProperty]) },
      packed: encodeLzma2(data, { dictionaryProperty, ...(options.lzmaOptions ?? {}) }),
    };
  }
  if (method === "deflate") return { coder: { method: "040108" }, packed: deflateRawSync(data) };
  if (method === "bzip2") return { coder: { method: "040202" }, packed: encodeBzip2(data, options.bzip2Options) };
  throw new Error(`unknown test method ${method}`);
}

function signatureAndArchive(packedRegion, nextHeader) {
  const startHeader = Buffer.concat([u64(packedRegion.length), u64(nextHeader.length), u32(crc32(nextHeader))]);
  const signature = Buffer.concat([
    Buffer.from([0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0x00, 0x04]),
    u32(crc32(startHeader)),
    startHeader,
  ]);
  return Buffer.concat([signature, packedRegion, nextHeader]);
}

function buildArchive(files, options = {}) {
  let folders = options.folders;
  if (!folders) {
    const nonEmpty = files.filter((file) => !(file.dir || file.anti || file.emptyFile));
    folders = [];
    if (nonEmpty.length > 0) {
      const buildFolder = (streamFiles, folderData) => {
        const transformed = options.transformData ? options.transformData(folderData) : folderData;
        const { coder, packed } = compressData(transformed, options.compress ?? "copy", options);
        const filters = (options.filters ?? []).map((filter) => ({
          method: filter.method,
          properties: filter.properties ?? Buffer.alloc(0),
        }));
        const coders = [coder, ...filters];
        const bindPairs = [];
        for (let index = 0; index < coders.length - 1; index += 1) {
          bindPairs.push({ inIndex: index + 1, outIndex: index });
        }
        const substreams = streamFiles.map((file) => {
          let crc = options.substreamCrc === false ? null : crc32(file.data);
          if (crc !== null && options.badCrcFor === file.name) crc = (crc ^ 1) >>> 0;
          return { size: file.data.length, crc };
        });
        let folderCrc = crc32(folderData);
        if (options.badCrcFor && streamFiles.some((file) => file.name === options.badCrcFor)) folderCrc = (folderCrc ^ 1) >>> 0;
        const folder = {
          coders,
          bindPairs,
          packed: Buffer.concat([packed, options.packedTail ?? Buffer.alloc(0)]),
          packStreamSizes: [packed.length + (options.packedTail?.length ?? 0)],
          unpackSize: folderData.length,
          unpackSizes: coders.map(() => folderData.length),
          crc: options.folderCrc === false ? null : folderCrc,
          substreams: streamFiles.length > 1 ? substreams : undefined,
        };
        if (options.badPackedCrc) folder.packCrc = (crc32(packed) ^ 1) >>> 0;
        return folder;
      };
      if (options.solid) {
        folders.push(buildFolder(nonEmpty, Buffer.concat(nonEmpty.map((file) => file.data))));
      } else {
        for (const file of nonEmpty) folders.push(buildFolder([file], file.data));
      }
    }
  }
  const packedMain = Buffer.concat(folders.map((folder) => folder.packed));
  const mainStreams = folders.length > 0
    ? buildStreamsInfo(folders, { packPos: 0, folderExternal: options.folderExternal ?? 0 })
    : null;
  const plainHeader = buildPlainHeader(mainStreams, filesInfoBytes(files, options));
  let packedRegion = packedMain;
  let nextHeader = plainHeader;
  if (options.packedHeader) {
    const spec = options.packedHeader === true ? { method: "lzma2" } : options.packedHeader;
    if (spec.encrypted) {
      const folder = {
        coders: [{ method: "06f10701", properties: Buffer.from([0x00, 0x00]) }],
        packed: Buffer.from("cipher"),
        packStreamSizes: [6],
        unpackSize: 0,
        unpackSizes: [0],
        crc: null,
      };
      nextHeader = Buffer.concat([Buffer.from([0x17]), buildStreamsInfo([folder], { packPos: packedMain.length })]);
      packedRegion = Buffer.concat([packedMain, folder.packed]);
    } else {
      const { coder, packed } = compressData(plainHeader, spec.method ?? "lzma2", spec);
      const folder = {
        coders: [coder],
        packed,
        packStreamSizes: [packed.length],
        unpackSize: plainHeader.length,
        unpackSizes: [plainHeader.length],
        crc: spec.badCrc ? (crc32(plainHeader) ^ 1) >>> 0 : crc32(plainHeader),
      };
      nextHeader = Buffer.concat([Buffer.from([0x17]), buildStreamsInfo([folder], { packPos: packedMain.length })]);
      packedRegion = Buffer.concat([packedMain, packed]);
    }
  }
  return signatureAndArchive(packedRegion, nextHeader);
}

const sampleFiles = [
  { name: "docs/readme.txt", data: Buffer.from("hello 7z") },
  { name: "empty.txt", emptyFile: true },
  { name: "dir", dir: true },
  { name: "deleted.txt", anti: true },
  { name: "bin.dat", data: Buffer.from("abcabcabcabcabc") },
];

test("lists files, folders, empty files and anti items, and opens entries for each method", () => {
  for (const compress of ["copy", "lzma1", "lzma2", "deflate", "bzip2"]) {
    const archive = buildArchive(sampleFiles, { compress, mtime: true, attributes: true });
    const reader = bufferReader(archive);
    assert.equal(sevenZipParser.matches(reader, "x.7z"), true);
    const report = sevenZipParser.inspect(reader, { name: "x.7z", offset: 0, limit: 10 });
    assert.deepEqual(report.facts, [["Entries", "5"]]);
    assert.equal(report.lists[0].total, 5);
    assert.deepEqual(report.lists[0].rows, [
      "docs/readme.txt  8 B",
      "empty.txt  0 B",
      "dir/  0 B",
      "deleted.txt  0 B  (anti)",
      "bin.dat  15 B",
    ]);
    const paged = sevenZipParser.inspect(bufferReader(archive), { name: "x.7z", offset: 1, limit: 1 });
    assert.deepEqual(paged.lists[0].rows, ["empty.txt  0 B"]);
    assert.equal(sevenZipParser.openEntry(bufferReader(archive), "DOCS\\README.TXT").reader.text(0, 8), "hello 7z");
    assert.equal(sevenZipParser.openEntry(bufferReader(archive), "bin.dat").reader.text(0, 15), "abcabcabcabcabc");
    assert.equal(sevenZipParser.openEntry(bufferReader(archive), "empty.txt").reader.size, 0);
    assert.throws(() => sevenZipParser.openEntry(bufferReader(archive), "dir"), /folder/);
    assert.throws(() => sevenZipParser.openEntry(bufferReader(archive), "deleted.txt"), /anti/);
    assert.throws(() => sevenZipParser.openEntry(bufferReader(archive), "missing"), FormatError);
  }
});

test("reads a solid folder and checks each member CRC", () => {
  const files = [
    { name: "a.txt", data: Buffer.from("alpha alpha alpha") },
    { name: "b.txt", data: Buffer.from("beta beta beta beta") },
    { name: "c.txt", data: Buffer.from("gamma gamma") },
  ];
  for (const compress of ["copy", "lzma1", "lzma2", "deflate", "bzip2"]) {
    const archive = buildArchive(files, { compress, solid: true });
    const report = sevenZipParser.inspect(bufferReader(archive), { name: "solid.7z", offset: 0, limit: 10 });
    assert.deepEqual(report.lists[0].rows, [
      "a.txt  17 B",
      "b.txt  19 B",
      "c.txt  11 B",
    ]);
    for (const file of files) {
      const reader = sevenZipParser.openEntry(bufferReader(archive), file.name).reader;
      assert.equal(reader.text(0, file.data.length), file.data.toString());
    }
  }
  const damaged = buildArchive(files, { compress: "lzma2", solid: true, badCrcFor: "b.txt" });
  assert.equal(sevenZipParser.openEntry(bufferReader(damaged), "a.txt").reader.text(0, 5), "alpha");
  assert.throws(() => sevenZipParser.openEntry(bufferReader(damaged), "b.txt"), /CRC/);
});

test("reads packed headers and reports an encrypted header", () => {
  for (const method of ["copy", "lzma1", "lzma2", "deflate", "bzip2"]) {
    const archive = buildArchive(sampleFiles.slice(0, 2), { compress: "lzma2", packedHeader: { method } });
    const report = sevenZipParser.inspect(bufferReader(archive), { name: "packed.7z", offset: 0, limit: 10 });
    assert.deepEqual(report.lists[0].rows, ["docs/readme.txt  8 B", "empty.txt  0 B"]);
    assert.equal(sevenZipParser.openEntry(bufferReader(archive), "docs/readme.txt").reader.text(0, 8), "hello 7z");
  }
  const encrypted = buildArchive(sampleFiles.slice(0, 1), { compress: "copy", packedHeader: { encrypted: true } });
  const report = sevenZipParser.inspect(bufferReader(encrypted), { name: "secret.7z", offset: 0, limit: 10 });
  assert.deepEqual(report.lists, []);
  assert.match(report.notes.join(" "), /password/i);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(encrypted), "docs/readme.txt"), /password/i);
  const badHeader = buildArchive(sampleFiles.slice(0, 1), { compress: "copy", packedHeader: { method: "lzma2", badCrc: true } });
  assert.throws(() => sevenZipParser.inspect(bufferReader(badHeader), { name: "bad.7z", offset: 0, limit: 10 }), /header CRC/i);
});

test("lists encrypted files and refuses to open them without a password", () => {
  const folder = {
    coders: [{ method: "06f10701", properties: Buffer.from([0x00, 0x00]) }],
    packed: Buffer.from("cipher"),
    packStreamSizes: [6],
    unpackSize: 6,
    unpackSizes: [6],
    crc: null,
  };
  const archive = buildArchive([{ name: "secret.txt", data: Buffer.from("cipher") }], { folders: [folder] });
  const report = sevenZipParser.inspect(bufferReader(archive), { name: "enc.7z", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["secret.txt  6 B  (encrypted)"]);
  assert.match(report.notes.join(" "), /password/i);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(archive), "secret.txt"), /encrypted.*password|password/i);
});

test("names unsupported PPMd and BCJ2 folders", () => {
  const ppmdFolder = {
    coders: [{ method: "030401", properties: Buffer.alloc(0) }],
    packed: Buffer.from([1, 2, 3, 4]),
    packStreamSizes: [4],
    unpackSize: 5,
    unpackSizes: [5],
    crc: null,
  };
  const ppmd = buildArchive([{ name: "a.bin", data: Buffer.alloc(5) }], { folders: [ppmdFolder] });
  const ppmdReport = sevenZipParser.inspect(bufferReader(ppmd), { name: "p.7z", offset: 0, limit: 10 });
  assert.deepEqual(ppmdReport.lists[0].rows, ["a.bin  5 B  (method PPMd)"]);
  assert.match(ppmdReport.notes.join(" "), /PPMd/);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(ppmd), "a.bin"), /unsupported compression method \(PPMd\)/);
  const bcj2Folder = {
    coders: [{ method: "0303011b", numIn: 4, numOut: 1 }],
    packed: Buffer.from([1, 2, 3, 4]),
    packStreamSizes: [1, 1, 1, 1],
    unpackSize: 5,
    unpackSizes: [5],
    crc: null,
  };
  const bcj2 = buildArchive([{ name: "b.bin", data: Buffer.alloc(5) }], { folders: [bcj2Folder] });
  const bcj2Report = sevenZipParser.inspect(bufferReader(bcj2), { name: "b.7z", offset: 0, limit: 10 });
  assert.deepEqual(bcj2Report.lists[0].rows, ["b.bin  5 B  (method BCJ2)"]);
  assert.match(bcj2Report.notes.join(" "), /BCJ2/);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(bcj2), "b.bin"), /BCJ2/);
});

test("applies Delta and BCJ x86 filters in a simple chain", () => {
  const text = Buffer.from("the quick brown fox jumps over the lazy dog".repeat(4));
  const deltaArchive = buildArchive([{ name: "d.txt", data: text }], {
    compress: "lzma2",
    transformData: (data) => deltaEncode(data, 2),
    filters: [{ method: "03", properties: Buffer.from([1]) }],
  });
  const deltaReader = sevenZipParser.openEntry(bufferReader(deltaArchive), "d.txt").reader;
  assert.equal(deltaReader.text(0, text.length), text.toString());

  const decoded = Buffer.from([0xE8, 0xFB, 0xFF, 0xFF, 0xFF]);
  const encoded = Buffer.from([0xE8, 0x00, 0x00, 0x00, 0x00]);
  const bcjFolder = {
    coders: [{ method: "00" }, { method: "03030103", properties: Buffer.alloc(0) }],
    bindPairs: [{ inIndex: 1, outIndex: 0 }],
    packed: encoded,
    packStreamSizes: [encoded.length],
    unpackSize: decoded.length,
    unpackSizes: [decoded.length, decoded.length],
    crc: crc32(decoded),
  };
  const bcj = buildArchive([{ name: "code.bin", data: decoded }], { folders: [bcjFolder] });
  assert.deepEqual(sevenZipParser.openEntry(bufferReader(bcj), "code.bin").reader.bytes(0, 5), decoded);
});

test("applies the ARM64 filter to ADRP instructions at a nonzero page offset", () => {
  const encoded = Buffer.alloc(4100);
  encoded.writeUInt32LE(0xB0000000, 4096);
  const decoded = Buffer.from(encoded);
  decoded.writeUInt32LE(0x90000000, 4096);
  const folder = {
    coders: [{ method: "00" }, { method: "0a", properties: Buffer.alloc(0) }],
    bindPairs: [{ inIndex: 1, outIndex: 0 }],
    packed: encoded,
    packStreamSizes: [encoded.length],
    unpackSize: decoded.length,
    unpackSizes: [decoded.length, decoded.length],
    crc: crc32(decoded),
  };
  const archive = buildArchive([{ name: "code.bin", data: decoded }], { folders: [folder] });
  assert.equal(sevenZipParser.openEntry(bufferReader(archive), "code.bin").reader.u32(4096), 0x90000000);
});

test("refuses damaged CRCs, cut files, huge headers and limits a deep solid member", () => {
  const archive = buildArchive(sampleFiles, { compress: "lzma2" });
  for (const cut of [0, 10, 31, 32, 40, archive.length - 1]) {
    assert.throws(() => sevenZipParser.inspect(bufferReader(archive.subarray(0, cut)), { name: "cut.7z", offset: 0, limit: 10 }), FormatError);
  }
  const badStart = Buffer.from(archive);
  badStart[8] ^= 0xFF;
  assert.throws(() => sevenZipParser.inspect(bufferReader(badStart), { name: "bad.7z", offset: 0, limit: 10 }), /start header CRC/i);
  const badHeaderCrc = Buffer.from(archive);
  badHeaderCrc[archive.length - 1] ^= 0xFF;
  assert.throws(() => sevenZipParser.inspect(bufferReader(badHeaderCrc), { name: "bad.7z", offset: 0, limit: 10 }), /header CRC/i);
  const badMember = buildArchive([{ name: "a.txt", data: Buffer.from("hello") }], { compress: "lzma2", badCrcFor: "a.txt" });
  assert.throws(() => sevenZipParser.openEntry(bufferReader(badMember), "a.txt"), /CRC/);
  const hugeDictionary = buildArchive([{ name: "a.txt", data: Buffer.from("hello") }], {
    compress: "lzma2",
    dictionaryProperty: 40,
  });
  assert.throws(() => sevenZipParser.inspect(bufferReader(hugeDictionary), { name: "dict.7z", offset: 0, limit: 10 }), /dictionary/i);
  const hugeHeader = buildPlainHeader(null, Buffer.concat([Buffer.from([0x05]), number(1_000_000_000), Buffer.from([0x00])]));
  const hugeArchive = signatureAndArchive(Buffer.alloc(0), hugeHeader);
  assert.throws(() => sevenZipParser.inspect(bufferReader(hugeArchive), { name: "huge.7z", offset: 0, limit: 10 }), /more than/);
  assert.ok(MAX_ENTRIES < 1_000_000_000);
  const deepFolder = {
    coders: [{ method: "00" }],
    packed: Buffer.alloc(0),
    packStreamSizes: [0],
    unpackSize: MAX_SOLID_UNPACK_BYTES + 10,
    unpackSizes: [MAX_SOLID_UNPACK_BYTES + 10],
    crc: null,
    substreams: [
      { size: MAX_SOLID_UNPACK_BYTES - 10, crc: null },
      { size: 20, crc: null },
    ],
  };
  const deep = buildArchive([
    { name: "big.bin", data: Buffer.alloc(0) },
    { name: "last.bin", data: Buffer.alloc(0) },
  ], { folders: [deepFolder] });
  assert.throws(() => sevenZipParser.openEntry(bufferReader(deep), "last.bin"), /too deep in a solid folder/);
});

test("bounds packed data to the packed region and requires Copy sizes to agree", () => {
  const boundaryFolder = {
    coders: [{ method: "00" }],
    packed: Buffer.from([0x01]),
    packStreamSizes: [1],
    unpackSize: 1,
    unpackSizes: [1],
    crc: null,
  };
  const plainHeader = buildPlainHeader(
    buildStreamsInfo([boundaryFolder]),
    filesInfoBytes([{ name: "a.txt", data: Buffer.from("x") }]),
  );
  const emptyPacked = signatureAndArchive(Buffer.alloc(0), plainHeader);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(emptyPacked), "a.txt"), /pack data.*outside/i);

  const mismatchFolder = { ...boundaryFolder, packed: Buffer.from("xy"), packStreamSizes: [2] };
  const mismatch = buildArchive([{ name: "a.txt", data: Buffer.from("x") }], { folders: [mismatchFolder] });
  assert.throws(() => sevenZipParser.openEntry(bufferReader(mismatch), "a.txt"), /Copy.*sizes/i);

  const badMainHeader = buildPlainHeader(
    buildStreamsInfo([boundaryFolder], { packPos: 500 }),
    filesInfoBytes([{ name: "a.txt", data: Buffer.from("x") }]),
  );
  const packedHeader = compressData(badMainHeader, "copy");
  const headerFolder = {
    coders: [packedHeader.coder],
    packed: packedHeader.packed,
    packStreamSizes: [packedHeader.packed.length],
    unpackSize: badMainHeader.length,
    unpackSizes: [badMainHeader.length],
    crc: crc32(badMainHeader),
  };
  const nextHeader = Buffer.concat([Buffer.from([0x17]), buildStreamsInfo([headerFolder], { packPos: 0 })]);
  const encoded = signatureAndArchive(packedHeader.packed, nextHeader);
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(encoded), { name: "packed.7z", offset: 0, limit: 10 }),
    /pack data.*outside/i,
  );
});

test("lists an empty archive and refuses unknown methods and storage outside the header", () => {
  const empty = buildArchive([]);
  const report = sevenZipParser.inspect(bufferReader(empty), { name: "empty.7z", offset: 0, limit: 10 });
  assert.deepEqual(report.facts, [["Entries", "0"]]);
  assert.equal(report.lists[0].total, 0);

  const unknownFolder = {
    coders: [{ method: "abcdef" }],
    packed: Buffer.from([1, 2, 3]),
    packStreamSizes: [3],
    unpackSize: 3,
    unpackSizes: [3],
    crc: null,
  };
  const unknown = buildArchive([{ name: "a.bin", data: Buffer.alloc(3) }], { folders: [unknownFolder] });
  const unknownReport = sevenZipParser.inspect(bufferReader(unknown), { name: "unknown.7z", offset: 0, limit: 10 });
  assert.deepEqual(unknownReport.lists[0].rows, ["a.bin  3 B  (method 0xABCDEF)"]);
  assert.match(unknownReport.notes.join(" "), /0xABCDEF/);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(unknown), "a.bin"), /unsupported compression method \(0xABCDEF\)/);

  const file = [{ name: "a.txt", data: Buffer.from("x") }];
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(buildArchive(file, { folderExternal: 1 })), { name: "f.7z", offset: 0, limit: 10 }),
    /folders stored outside the header/,
  );
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(buildArchive(file, { namesExternal: true })), { name: "n.7z", offset: 0, limit: 10 }),
    /names stored outside the header/,
  );
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(buildArchive(file, { mtime: true, timesExternal: true })), { name: "t.7z", offset: 0, limit: 10 }),
    /times stored outside the header/,
  );
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(buildArchive(file, { attributes: true, attributesExternal: true })), { name: "a.7z", offset: 0, limit: 10 }),
    /attributes stored outside the header/,
  );
});

test("caps unsupported method names and reports how many were omitted", () => {
  const methods = Array.from({ length: 12 }, (_, index) => `abcdef${index.toString(16).padStart(2, "0")}`);
  const folders = methods.map((method) => ({
    coders: [{ method }],
    packed: Buffer.alloc(0),
    packStreamSizes: [0],
    unpackSize: 1,
    unpackSizes: [1],
    crc: null,
  }));
  const files = methods.map((_, index) => ({ name: `f${index}.bin`, data: Buffer.alloc(0) }));
  const archive = buildArchive(files, { folders });
  const note = sevenZipParser.inspect(bufferReader(archive), { name: "methods.7z", offset: 0, limit: 10 }).notes.join(" ");
  assert.match(note, /0xABCDEF00/);
  assert.match(note, /0xABCDEF07/);
  assert.doesNotMatch(note, /0xABCDEF08/);
  assert.match(note, /4 more/);
});

test("accepts dummy file properties up to the property limit", () => {
  const files = [{ name: "a.txt", data: Buffer.from("hello") }];
  const archive = buildArchive(files, {
    dummies: [Buffer.alloc(0), Buffer.from([1, 2]), Buffer.alloc(0), Buffer.from([3, 4, 5])],
  });
  const report = sevenZipParser.inspect(bufferReader(archive), { name: "dummy.7z", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["a.txt  5 B"]);
  assert.equal(sevenZipParser.openEntry(bufferReader(archive), "a.txt").reader.text(0, 5), "hello");
  const tooMany = buildArchive(files, {
    dummies: Array.from({ length: MAX_FILE_PROPERTIES }, () => Buffer.alloc(0)),
  });
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(tooMany), { name: "too-many.7z", offset: 0, limit: 10 }),
    /too many file properties/,
  );
});

test("refuses repeated stream sections and hostile headers quickly", { timeout: 10000 }, () => {
  const headerWithStreams = (streams) => Buffer.concat([Buffer.from([0x01, 0x04]), streams, Buffer.from([0x00])]);
  const packSection = Buffer.from([0x06, 0, 0, 0x00]);
  const unpackSection = Buffer.from([0x07, 0x0B, 0, 0, 0x0C, 0x00]);
  const cases = [
    ["two pack info sections", headerWithStreams(Buffer.concat([packSection, packSection, Buffer.from([0x00])])), /two pack information/i],
    ["two unpack info sections", headerWithStreams(Buffer.concat([unpackSection, unpackSection, Buffer.from([0x00])])), /two unpack information/i],
    ["two substream sections", headerWithStreams(Buffer.from([0x08, 0x00, 0x08, 0x00, 0x00])), /two substream/i],
  ];
  for (const [name, header, pattern] of cases) {
    const archive = signatureAndArchive(Buffer.alloc(0), header);
    assert.throws(
      () => sevenZipParser.inspect(bufferReader(archive), { name: "repeat.7z", offset: 0, limit: 10 }),
      pattern,
      name,
    );
  }
  const twoPackCrcs = Buffer.concat([
    Buffer.from([0x06, 0, 1, 0x09, 0, 0x0A, 1]), u32(0),
    Buffer.from([0x0A, 1]), u32(0), Buffer.from([0x00]),
  ]);
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(signatureAndArchive(Buffer.alloc(0), headerWithStreams(Buffer.concat([twoPackCrcs, Buffer.from([0x00])])))), { name: "crc.7z", offset: 0, limit: 10 }),
    /pack information is damaged/,
  );
  const twoFolderCrcs = Buffer.concat([
    Buffer.from([0x07, 0x0B, 1, 0]), Buffer.from([1, 1, 0]), Buffer.from([0x0C, 0]),
    Buffer.from([0x0A, 1]), u32(0), Buffer.from([0x0A, 1]), u32(0), Buffer.from([0x00]),
  ]);
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(signatureAndArchive(Buffer.alloc(0), headerWithStreams(Buffer.concat([twoFolderCrcs, Buffer.from([0x00])])))), { name: "crc.7z", offset: 0, limit: 10 }),
    /folder information is damaged/,
  );
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(signatureAndArchive(Buffer.alloc(0), headerWithStreams(Buffer.from([0x08, 0x0A, 1, 0x0A, 1, 0x00, 0x00])))), { name: "crc.7z", offset: 0, limit: 10 }),
    /substream information is damaged/,
  );
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(signatureAndArchive(Buffer.alloc(0), headerWithStreams(Buffer.from([0x08, 0x0D, 0x0D, 0x00, 0x00])))), { name: "count.7z", offset: 0, limit: 10 }),
    /substream information is damaged/,
  );
  const header = Buffer.concat([Buffer.from([0x01]), Buffer.from([0x03, 0x00]), Buffer.from([0x03, 0x00]), Buffer.from([0x00])]);
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(signatureAndArchive(Buffer.alloc(0), header)), { name: "extra.7z", offset: 0, limit: 10 }),
    /two additional stream/i,
  );

  const folderCount = 1000;
  const packInfo = Buffer.concat([
    Buffer.from([0x06]), number(0), number(folderCount), Buffer.from([0x09]),
    Buffer.alloc(folderCount, 0), Buffer.from([0x00]),
  ]);
  const folders = Buffer.alloc(folderCount * 3);
  for (let index = 0; index < folderCount; index += 1) {
    folders[index * 3] = 1;
    folders[index * 3 + 1] = 1;
  }
  const unpackInfo = Buffer.concat([
    Buffer.from([0x07, 0x0B]), number(folderCount), Buffer.from([0x00]),
    folders,
    Buffer.from([0x0C]), Buffer.alloc(folderCount, 0), Buffer.from([0x00]),
  ]);
  const padding = Buffer.alloc(4000, 0);
  const archiveProperties = Buffer.concat([
    Buffer.from([0x02, 0x99]), number(padding.length), padding, Buffer.from([0x00]),
  ]);
  const repeats = Array.from({ length: 600 }, () => Buffer.from([0x08, 0x00]));
  const hostileHeader = Buffer.concat([
    Buffer.from([0x01, 0x04]), packInfo, unpackInfo, ...repeats, Buffer.from([0x00]),
    archiveProperties, Buffer.from([0x00]),
  ]);
  assert.ok(hostileHeader.length >= 10000 && hostileHeader.length < 11000, `hostile header is ${hostileHeader.length} bytes`);
  const hostile = signatureAndArchive(Buffer.alloc(0), hostileHeader);
  const started = performance.now();
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(hostile), { name: "hostile.7z", offset: 0, limit: 10 }),
    /two substream/i,
  );
  assert.ok(performance.now() - started < 10000, "hostile header took over 10 seconds");
});

test("checks packed stream CRCs and a folder CRC when the entry has none", () => {
  for (const compress of ["copy", "lzma2"]) {
    const damaged = buildArchive([{ name: "a.txt", data: Buffer.from("hello 7z") }], { compress, badPackedCrc: true });
    assert.throws(
      () => sevenZipParser.openEntry(bufferReader(damaged), "a.txt"),
      /packed data.*CRC|CRC.*packed data/i,
      `${compress} packed CRC`,
    );
  }
  const files = [
    { name: "a.txt", data: Buffer.from("alpha alpha") },
    { name: "b.txt", data: Buffer.from("beta beta beta") },
  ];
  const good = buildArchive(files, { compress: "lzma2", solid: true, substreamCrc: false });
  assert.equal(sevenZipParser.openEntry(bufferReader(good), "b.txt").reader.text(0, files[1].data.length), "beta beta beta");
  const damaged = buildArchive(files, { compress: "lzma2", solid: true, substreamCrc: false, badCrcFor: "b.txt" });
  assert.throws(() => sevenZipParser.openEntry(bufferReader(damaged), "a.txt"), /unpacked folder.*CRC|CRC.*unpacked folder/i);
  assert.throws(() => sevenZipParser.openEntry(bufferReader(damaged), "b.txt"), /unpacked folder.*CRC|CRC.*unpacked folder/i);
});

test("refuses a solid member without its own checksum when its folder is too large to check", () => {
  const folder = {
    coders: [{ method: "00" }],
    packed: Buffer.alloc(0),
    packStreamSizes: [0],
    unpackSize: MAX_SOLID_UNPACK_BYTES + 10,
    unpackSizes: [MAX_SOLID_UNPACK_BYTES + 10],
    crc: crc32(Buffer.alloc(0)),
    substreams: [
      { size: 10, crc: null },
      { size: MAX_SOLID_UNPACK_BYTES, crc: null },
    ],
  };
  const archive = buildArchive(
    [{ name: "a.bin", data: Buffer.alloc(0) }, { name: "b.bin", data: Buffer.alloc(0) }],
    { folders: [folder] },
  );
  assert.throws(() => sevenZipParser.openEntry(bufferReader(archive), "a.bin"), /can't be checked/i);
});

test("refuses packed data that goes on after its end, however long it is", () => {
  for (const compress of ["lzma1", "lzma2", "deflate"]) {
    for (const length of [0, 1, 100000]) {
      const archive = buildArchive([{ name: "a", data: Buffer.from("text") }], { compress, packedTail: Buffer.alloc(length) });
      const open = () => sevenZipParser.openEntry(bufferReader(archive), "a").reader.text(0, 4);
      if (length === 0) assert.equal(open(), "text", compress);
      else assert.throws(open, /goes on after its end/, `${compress} with ${length} more`);
    }
  }
});

test("checks BZip2 block CRCs for partial solid members", () => {
  const single = buildArchive(
    [{ name: "a", data: Buffer.from("A") }, { name: "b", data: Buffer.from("B") }],
    { compress: "bzip2", solid: true, folderCrc: false, substreamCrc: false },
  );
  const badLast = Buffer.from(single);
  badLast[42] ^= 0x01;
  assert.throws(() => sevenZipParser.openEntry(bufferReader(badLast), "a"), /BZip2 block CRC/i);

  const multi = buildArchive(
    [{ name: "a", data: Buffer.from("A") }, { name: "b", data: Buffer.from("B") }, { name: "c", data: Buffer.from("C") }],
    { compress: "bzip2", solid: true, folderCrc: false, substreamCrc: false, bzip2Options: { blockSize: 1 } },
  );
  assert.equal(sevenZipParser.openEntry(bufferReader(multi), "b").reader.text(0, 1), "B");
  assert.equal(sevenZipParser.openEntry(bufferReader(multi), "c").reader.text(0, 1), "C", "the checksum of all blocks fits");
  const badPrefix = Buffer.from(multi);
  badPrefix[42] ^= 0x01;
  assert.throws(() => sevenZipParser.openEntry(bufferReader(badPrefix), "b"), /BZip2 block CRC/i);
});

test("rejects unterminated and extra 7-Zip file names at the declared count", () => {
  const header = (nameData) => buildPlainHeader(null, Buffer.concat([
    Buffer.from([0x05]), number(1),
    propertyBytes(0x0E, bitsBuffer([1])),
    propertyBytes(0x11, nameData),
    Buffer.from([0x00]),
  ]));
  const unterminated = signatureAndArchive(
    Buffer.alloc(0),
    header(Buffer.concat([Buffer.from([0]), Buffer.from("a", "utf16le")])),
  );
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(unterminated), { name: "names.7z", offset: 0, limit: 10 }),
    /names are damaged/,
  );
  const extra = signatureAndArchive(Buffer.alloc(0), header(Buffer.concat([Buffer.from([0]), Buffer.alloc(20000)])));
  assert.throws(
    () => sevenZipParser.inspect(bufferReader(extra), { name: "names.7z", offset: 0, limit: 10 }),
    /names are damaged/,
  );
});

test("refuses damaged LZMA2 chunk ends in a folder without digests", () => {
  for (const hex of ["e0000000055d00307efc000000", "e0000000045d00307ffc0000"]) {
    const packed = Buffer.from(hex, "hex");
    const folder = {
      coders: [{ method: "21", properties: Buffer.from([0]) }],
      packed,
      packStreamSizes: [packed.length],
      unpackSize: 1,
      unpackSizes: [1],
      crc: null,
    };
    const archive = buildArchive([{ name: "a.bin", data: Buffer.from("a") }], { folders: [folder] });
    assert.throws(() => sevenZipParser.openEntry(bufferReader(archive), "a.bin"), FormatError);
  }
});

test("cleans control and bidirectional characters from names", () => {
  const name = "a\u007f\u0080\u009f\u061c\u200e\u200f\u2028\u202e\u2066\u2069\ufeffb.txt";
  const archive = buildArchive([{ name, data: Buffer.from("x") }]);
  const report = sevenZipParser.inspect(bufferReader(archive), { name: "clean.7z", offset: 0, limit: 10 });
  assert.equal(report.lists[0].rows[0].split("  ")[0], "a???????????b.txt");
  assert.doesNotMatch(report.lists[0].rows[0], /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/);
});

test("decodes a real bzip2 stream and rejects its damaged copy", () => {
  const text = "The quick brown fox jumps over the lazy dog.\n".repeat(20);
  const packed = Buffer.from(
    "QlpoOTFBWSZTWWYQVqQAAG3TgAAQQAEEAD////AwALgKAAAAAFAAAAAApVCg0DTCabRtRmTeTBORME+yakyJqTgT4J/E+icyZE5ibEzJ1J3JxJsT0J0JkTMmCdSaE3k1J3JoTiTsTYmhMEwT9KvBPBPIu5IpwoSDMIK1IA==",
    "base64",
  );
  const size = Buffer.byteLength(text);
  const folder = {
    coders: [{ method: "040202" }],
    packed,
    packStreamSizes: [packed.length],
    unpackSize: size,
    unpackSizes: [size],
    crc: crc32(Buffer.from(text)),
  };
  const archive = buildArchive([{ name: "real.txt", data: Buffer.from(text) }], { folders: [folder] });
  assert.equal(sevenZipParser.openEntry(bufferReader(archive), "real.txt").reader.text(0, size), text);
  const damaged = Buffer.from(archive);
  damaged[32] ^= 0xFF;
  assert.throws(() => sevenZipParser.openEntry(bufferReader(damaged), "real.txt"), FormatError);
});
