// ZIP archives: end-of-central-directory record, ZIP64 records and the central directory.
import { crc32 } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, inflateBounded, pageOf, safeMatch } from "../format.js";

export const MAX_ENTRIES = 200000;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH = 65557;
const CHUNK_BYTES = 8 * 1024 * 1024;
const MIN_CENTRAL_RECORD = 46;

const METHOD_NAMES = new Map([[12, "bzip2"], [14, "lzma"], [93, "zstd"], [99, "AES encrypted"]]);

function u64From(buffer, offset) {
  if (offset + 8 > buffer.length) throw new FormatError("A ZIP64 value is cut off.");
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new FormatError("A ZIP64 value is too large to be a size or an offset.");
  return Number(value);
}

function findEndOfCentralDirectory(reader) {
  if (reader.size < 22) throw new FormatError("The file is too short to be a zip archive.");
  const length = Math.min(reader.size, MAX_EOCD_SEARCH);
  const start = reader.size - length;
  const tail = reader.bytes(start, length);
  for (let i = length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    if (i + 22 + tail.readUInt16LE(i + 20) === length) return { offset: start + i, tail, at: i };
  }
  // A damaged comment length should not hide the record; the directory checks still decide.
  for (let i = length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) return { offset: start + i, tail, at: i };
  }
  throw new FormatError("No zip directory was found.");
}

function readZip64Directory(reader, eocdOffset) {
  const locatorOffset = eocdOffset - 20;
  if (locatorOffset < 0 || reader.u32(locatorOffset) !== ZIP64_LOCATOR_SIGNATURE) return null;
  const zip64Offset = reader.u64(locatorOffset + 8);
  if (zip64Offset + 56 > reader.size || reader.u32(zip64Offset) !== ZIP64_EOCD_SIGNATURE) {
    throw new FormatError("The ZIP64 directory record is damaged.");
  }
  return { entries: reader.u64(zip64Offset + 32), cdSize: reader.u64(zip64Offset + 40), cdOffset: reader.u64(zip64Offset + 48) };
}

function readExtraU64(extra, state) {
  if (state.index + 8 > extra.length) throw new FormatError("A ZIP64 extra field is cut off.");
  const value = u64From(extra, state.index);
  state.index += 8;
  return value;
}

function applyZip64Extra(extra, entry) {
  let index = 0;
  while (index + 4 <= extra.length) {
    const id = extra.readUInt16LE(index);
    const length = extra.readUInt16LE(index + 2);
    index += 4;
    if (index + length > extra.length) throw new FormatError("A zip extra field is cut off.");
    if (id === 0x0001) {
      const data = extra.subarray(index, index + length);
      const state = { index: 0 };
      if (entry.uncompSize === 0xffffffff) { entry.uncompSize = readExtraU64(data, state); }
      if (entry.compSize === 0xffffffff) { entry.compSize = readExtraU64(data, state); }
      if (entry.localOffset === 0xffffffff) { entry.localOffset = readExtraU64(data, state); }
    }
    index += length;
  }
  if (entry.uncompSize === 0xffffffff || entry.compSize === 0xffffffff || entry.localOffset === 0xffffffff) {
    throw new FormatError("A ZIP64 entry is missing its extra field.");
  }
}

function decodeName(bytes, flags) {
  return bytes.toString(flags & 0x0800 ? "utf8" : "latin1");
}

/** Reads the central directory. Shared with office.js, which looks inside the same entries. */
export function readZipDirectory(reader) {
  const end = findEndOfCentralDirectory(reader);
  const at = end.at;
  let entriesCount = end.tail.readUInt16LE(at + 10);
  let cdSize = end.tail.readUInt32LE(at + 12);
  let cdOffset = end.tail.readUInt32LE(at + 16);
  const needsZip64 = end.tail.readUInt16LE(at + 4) === 0xffff || end.tail.readUInt16LE(at + 6) === 0xffff
    || entriesCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
  if (needsZip64) {
    const zip64 = readZip64Directory(reader, end.offset);
    if (!zip64) throw new FormatError("The ZIP64 directory locator is missing.");
    entriesCount = zip64.entries;
    cdSize = zip64.cdSize;
    cdOffset = zip64.cdOffset;
  }
  if (!reader.has(cdOffset, cdSize)) throw new FormatError("The zip directory lies outside the file.");
  const notes = [];
  if (entriesCount > MAX_ENTRIES) {
    notes.push(`The archive lists ${entriesCount} entries; only the first ${MAX_ENTRIES} are read.`);
  }
  const declared = Math.min(entriesCount, MAX_ENTRIES);
  if (declared > 0 && cdSize < declared * MIN_CENTRAL_RECORD) {
    throw new FormatError("The zip directory is too small for the number of entries it declares.");
  }
  const cdEnd = cdOffset + cdSize;
  let chunkStart = cdOffset;
  let chunkEnd = Math.min(cdEnd, cdOffset + CHUNK_BYTES);
  let chunk = chunkStart < chunkEnd ? reader.bytes(chunkStart, chunkEnd - chunkStart) : Buffer.alloc(0);
  const ensure = (position, length) => {
    if (position >= chunkStart && position + length <= chunkEnd) {
      return chunk.subarray(position - chunkStart, position - chunkStart + length);
    }
    if (position + length > cdEnd) throw new FormatError("The zip directory is truncated.");
    chunkStart = position;
    chunkEnd = Math.min(cdEnd, position + CHUNK_BYTES);
    chunk = reader.bytes(chunkStart, chunkEnd - chunkStart);
    return chunk.subarray(0, length);
  };
  const entries = [];
  let position = cdOffset;
  while (position < cdEnd && entries.length < declared) {
    if (cdEnd - position < MIN_CENTRAL_RECORD) throw new FormatError("The zip directory is truncated.");
    const header = ensure(position, MIN_CENTRAL_RECORD);
    if (header.readUInt32LE(0) !== CENTRAL_SIGNATURE) throw new FormatError("The zip directory has a damaged record.");
    const flags = header.readUInt16LE(8);
    const entry = {
      name: "",
      flags,
      method: header.readUInt16LE(10),
      crc32: header.readUInt32LE(16),
      compSize: header.readUInt32LE(20),
      uncompSize: header.readUInt32LE(24),
      localOffset: header.readUInt32LE(42),
      encrypted: (flags & 1) !== 0,
    };
    const nameLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const commentLength = header.readUInt16LE(32);
    const recordEnd = position + MIN_CENTRAL_RECORD + nameLength + extraLength + commentLength;
    if (recordEnd > cdEnd) throw new FormatError("A zip directory record is longer than the directory.");
    const nameBytes = ensure(position + MIN_CENTRAL_RECORD, nameLength);
    const extra = ensure(position + MIN_CENTRAL_RECORD + nameLength, extraLength);
    entry.name = decodeName(nameBytes, flags);
    if (extraLength > 0) applyZip64Extra(extra, entry);
    entries.push(entry);
    position = recordEnd;
  }
  if (entries.length < entriesCount && entries.length < MAX_ENTRIES) {
    throw new FormatError("The zip directory holds fewer entries than it declares.");
  }
  return { entries, notes };
}

/** The unpacked bytes of one directory entry. */
export function readZipEntry(reader, entry) {
  if (entry.encrypted) throw new FormatError("The file is encrypted.");
  if (entry.method !== 0 && entry.method !== 8) {
    const name = METHOD_NAMES.get(entry.method);
    throw new FormatError(`The file uses an unsupported compression method (${name ?? entry.method}).`);
  }
  if (entry.uncompSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  if (!reader.has(entry.localOffset, 30) || reader.u32(entry.localOffset) !== LOCAL_SIGNATURE) {
    throw new FormatError("The zip entry header is missing.");
  }
  const nameLength = reader.u16(entry.localOffset + 26);
  const extraLength = reader.u16(entry.localOffset + 28);
  const dataOffset = entry.localOffset + 30 + nameLength + extraLength;
  if (!reader.has(dataOffset, entry.compSize)) throw new FormatError("The zip entry data is cut off.");
  if (entry.method === 0) {
    if (entry.compSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    const data = reader.bytes(dataOffset, entry.compSize);
    return checkZipEntry(data, entry);
  }
  return checkZipEntry(inflateBounded(reader.bytes(dataOffset, entry.compSize), { raw: true, maxBytes: MAX_ENTRY_BYTES }), entry);
}

function checkZipEntry(data, entry) {
  if (data.length !== entry.uncompSize) {
    throw new FormatError("The unpacked size of the file does not match the size the archive lists.");
  }
  if (crc32(data) !== entry.crc32) {
    throw new FormatError("The CRC of the file does not match; the file data is damaged.");
  }
  return data;
}

function describeEntry(entry) {
  const marks = [];
  if (entry.encrypted) marks.push("encrypted");
  if (entry.method !== 0 && entry.method !== 8) marks.push(`method ${METHOD_NAMES.get(entry.method) ?? entry.method}`);
  return `${cleanName(entry.name)}  ${formatSize(entry.uncompSize)}${marks.length > 0 ? `  (${marks.join(", ")})` : ""}`;
}

export const zipParser = {
  id: "zip",
  title: "ZIP archive",
  extensions: [".zip", ".jar", ".apk", ".nupkg", ".vsix", ".whl", ".pk3", ".pk4", ".pkz", ".mcpack", ".aar", ".xpi"],

  matches(reader) {
    return safeMatch(() => reader.startsWith([0x50, 0x4b, 0x03, 0x04]) || reader.startsWith([0x50, 0x4b, 0x05, 0x06])
        || reader.startsWith([0x50, 0x4b, 0x07, 0x08]));
  },

  inspect(reader, options) {
    const directory = readZipDirectory(reader);
    const facts = [["Entries", String(directory.entries.length)]];
    const notes = [...directory.notes];
    return {
      facts,
      lists: [pageOf("Files", directory.entries, options, describeEntry)],
      notes,
    };
  },

  openEntry(reader, entryName) {
    const directory = readZipDirectory(reader);
    const entry = findEntry(directory.entries, entryName, (item) => item.name);
    return { reader: bufferReader(readZipEntry(reader, entry)) };
  },
};
