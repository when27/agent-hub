// 7-Zip archives: start header, plain and packed headers, folders, substreams and FilesInfo.
import { crc32, inflateRawSync } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, pageOf, safeMatch } from "../format.js";
import {
  FILTER_LOOKAHEAD,
  decodeBcjArm,
  decodeBcjArm64,
  decodeBcjX86,
  decodeDelta,
  decodeLzma1,
  decodeLzma2,
  filterOffset,
  lzma2Dictionary,
  parseLzma1Properties,
} from "./lzma.js";

export const MAX_ENTRIES = 200000;
export const MAX_FOLDERS = 200000;
export const MAX_PACK_STREAMS = 200000;
export const MAX_SUBSTREAMS = 200000;
export const MAX_CODERS_PER_FOLDER = 8;
export const MAX_CODE_STREAMS = 64;
export const MAX_CODER_PROPERTIES = 1024;
export const MAX_FILE_PROPERTIES = 64;
export const MAX_ARCHIVE_PROPERTIES = 64;
export const MAX_HEADER_BYTES = 16 * 1024 * 1024;
export const MAX_SOLID_UNPACK_BYTES = 64 * 1024 * 1024;
export const MAX_PACK_BYTES = 64 * 1024 * 1024;
export const MAX_UNSUPPORTED_METHODS = 8;

const MAX_BZIP2_BLOCKS = 10000;
const MAX_BZIP2_RUN_N = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 8 * 1024 * 1024;
const INPUT_CHUNK_BYTES = 64 * 1024;
const SIGNATURE = [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C];
const EMPTY_PROPERTIES = Buffer.alloc(0);

const ID_END = 0x00;
const ID_HEADER = 0x01;
const ID_ARCHIVE_PROPERTIES = 0x02;
const ID_ADDITIONAL_STREAMS = 0x03;
const ID_MAIN_STREAMS = 0x04;
const ID_FILES_INFO = 0x05;
const ID_PACK_INFO = 0x06;
const ID_UNPACK_INFO = 0x07;
const ID_SUBSTREAMS_INFO = 0x08;
const ID_SIZE = 0x09;
const ID_CRC = 0x0A;
const ID_FOLDER = 0x0B;
const ID_CODERS_UNPACK_SIZE = 0x0C;
const ID_NUM_UNPACK_STREAM = 0x0D;
const ID_EMPTY_STREAM = 0x0E;
const ID_EMPTY_FILE = 0x0F;
const ID_ANTI = 0x10;
const ID_NAME = 0x11;
const ID_CTIME = 0x12;
const ID_ATIME = 0x13;
const ID_MTIME = 0x14;
const ID_WIN_ATTRIBUTES = 0x15;
const ID_ENCODED_HEADER = 0x17;
const ID_DUMMY = 0x19;

const METHOD_COPY = "00";
const METHOD_DELTA = "03";
const METHOD_ARM64 = "0a";
const METHOD_LZMA2 = "21";
const METHOD_LZMA1 = "030101";
const METHOD_BCJ2 = "0303011b";
const METHOD_BCJ_X86 = "03030103";
const METHOD_PPMD = "030401";
const METHOD_ARM = "03030501";
const METHOD_DEFLATE = "040108";
const METHOD_DEFLATE64 = "040109";
const METHOD_BZIP2 = "040202";
const METHOD_AES = "06f10701";

const DECODERS = new Set([METHOD_COPY, METHOD_LZMA1, METHOD_LZMA2, METHOD_DEFLATE, METHOD_BZIP2]);
const FILTERS = new Set([METHOD_DELTA, METHOD_BCJ_X86, METHOD_ARM, METHOD_ARM64]);

const METHOD_NAMES = new Map([
  [METHOD_COPY, "Copy"],
  [METHOD_DELTA, "Delta"],
  [METHOD_ARM64, "ARM64"],
  [METHOD_LZMA2, "LZMA2"],
  [METHOD_LZMA1, "LZMA"],
  [METHOD_BCJ2, "BCJ2"],
  [METHOD_BCJ_X86, "BCJ x86"],
  [METHOD_PPMD, "PPMd"],
  [METHOD_ARM, "ARM"],
  [METHOD_DEFLATE, "Deflate"],
  [METHOD_DEFLATE64, "Deflate64"],
  [METHOD_BZIP2, "BZip2"],
  ["03030205", "BCJ PowerPC"],
  ["03030701", "BCJ ARMThumb"],
  ["03030805", "BCJ SPARC"],
  [METHOD_AES, "7zAES"],
]);

const BZIP2_BLOCK_MAGIC = 0x314159265359;
const BZIP2_FOOTER_MAGIC = 0x177245385090;
const BZIP2_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value += 1) {
    let crc = value << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80000000) !== 0
        ? (((crc << 1) ^ 0x04C11DB7) >>> 0)
        : ((crc << 1) >>> 0);
    }
    table[value] = crc;
  }
  return table;
})();

function methodName(method) {
  return METHOD_NAMES.get(method) ?? `0x${method.toUpperCase()}`;
}

class HeaderCursor {
  constructor(data, offset = 0) {
    this.data = data;
    this.offset = offset;
  }

  get remaining() {
    return this.data.length - this.offset;
  }

  need(count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.remaining) {
      throw new FormatError("The 7-Zip header is cut off.");
    }
  }

  u8() {
    this.need(1);
    const value = this.data[this.offset];
    this.offset += 1;
    return value;
  }

  bytes(count) {
    this.need(count);
    const value = this.data.subarray(this.offset, this.offset + count);
    this.offset += count;
    return value;
  }

  skip(count) {
    this.need(count);
    this.offset += count;
  }

  u32le() {
    return this.bytes(4).readUInt32LE(0);
  }

  number() {
    const first = this.u8();
    let mask = 0x80;
    let value = 0;
    for (let index = 0; index < 8; index += 1) {
      if ((first & mask) === 0) {
        value += (first & (mask - 1)) * 2 ** (8 * index);
        if (!Number.isSafeInteger(value)) throw new FormatError("A 7-Zip number is too large.");
        return value;
      }
      value += this.u8() * 2 ** (8 * index);
      if (!Number.isSafeInteger(value)) throw new FormatError("A 7-Zip number is too large.");
      mask >>= 1;
    }
    return value;
  }
}

function readBits(data, count, label) {
  const needed = Math.ceil(count / 8);
  if (data.length < needed) throw new FormatError(`The 7-Zip ${label} property is cut off.`);
  const bits = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    bits[index] = (data[index >> 3] >> (7 - (index & 7))) & 1;
  }
  return bits;
}

function countBits(bits) {
  let count = 0;
  for (const bit of bits) count += bit;
  return count;
}

function parseDigests(cursor, count) {
  const allDefined = cursor.u8();
  const defined = allDefined === 0 ? readBits(cursor.bytes(Math.ceil(count / 8)), count, "digest") : null;
  const definedCount = defined === null ? count : countBits(defined);
  if (definedCount * 4 > cursor.remaining) throw new FormatError("The 7-Zip digests are cut off.");
  const digests = new Array(count).fill(null);
  for (let index = 0; index < count; index += 1) {
    if (defined === null || defined[index] !== 0) digests[index] = cursor.u32le();
  }
  return digests;
}

function parsePackInfo(cursor, info) {
  const packPos = cursor.number();
  const numPackStreams = cursor.number();
  if (numPackStreams > MAX_PACK_STREAMS) {
    throw new FormatError(`The 7-Zip archive lists more than ${MAX_PACK_STREAMS} pack streams.`);
  }
  let sizes = null;
  let crcs = null;
  for (;;) {
    const id = cursor.u8();
    if (id === ID_END) break;
    if (id === ID_SIZE) {
      if (sizes !== null) throw new FormatError("The 7-Zip pack information is damaged.");
      if (numPackStreams > cursor.remaining) throw new FormatError("The 7-Zip pack stream sizes are cut off.");
      sizes = new Array(numPackStreams);
      for (let index = 0; index < numPackStreams; index += 1) sizes[index] = cursor.number();
    } else if (id === ID_CRC) {
      if (numPackStreams === 0 || crcs !== null) throw new FormatError("The 7-Zip pack information is damaged.");
      crcs = parseDigests(cursor, numPackStreams);
    } else {
      throw new FormatError("The 7-Zip pack information has an unknown field.");
    }
  }
  if (numPackStreams > 0 && sizes === null) throw new FormatError("The 7-Zip pack stream sizes are missing.");
  info.packPos = packPos;
  info.packSizes = sizes ?? [];
  info.packCrcs = crcs ?? new Array(numPackStreams).fill(null);
}

function parseFolder(cursor) {
  const numCoders = cursor.number();
  if (numCoders < 1 || numCoders > MAX_CODERS_PER_FOLDER) {
    throw new FormatError("A 7-Zip folder has an unsupported number of coders.");
  }
  const coders = [];
  let totalIn = 0;
  let totalOut = 0;
  for (let index = 0; index < numCoders; index += 1) {
    const mainByte = cursor.u8();
    if ((mainByte & 0xC0) !== 0) throw new FormatError("The 7-Zip folder uses an unsupported coder feature.");
    const idSize = mainByte & 0x0F;
    const isComplex = (mainByte & 0x10) !== 0;
    const hasProperties = (mainByte & 0x20) !== 0;
    if (idSize === 0 || idSize > 8) throw new FormatError("A 7-Zip coder ID is damaged.");
    const method = cursor.bytes(idSize).toString("hex");
    let numIn = 1;
    let numOut = 1;
    if (isComplex) {
      numIn = cursor.number();
      numOut = cursor.number();
      if (numIn < 1 || numOut < 1 || numIn > MAX_CODE_STREAMS || numOut > MAX_CODE_STREAMS) {
        throw new FormatError("A 7-Zip coder has too many streams.");
      }
    }
    let properties = EMPTY_PROPERTIES;
    if (hasProperties) {
      const propertiesSize = cursor.number();
      if (propertiesSize > MAX_CODER_PROPERTIES) {
        throw new FormatError("A 7-Zip coder has properties over the limit.");
      }
      properties = cursor.bytes(propertiesSize);
    }
    totalIn += numIn;
    totalOut += numOut;
    if (totalIn > MAX_CODE_STREAMS || totalOut > MAX_CODE_STREAMS) {
      throw new FormatError("A 7-Zip folder has too many streams.");
    }
    coders.push({ method, numIn, numOut, properties });
  }
  if (totalOut < 1) throw new FormatError("A 7-Zip folder has no output stream.");
  const numBindPairs = totalOut - 1;
  if (numBindPairs > MAX_CODE_STREAMS) throw new FormatError("A 7-Zip folder has too many bind pairs.");
  const bindPairs = [];
  const boundInputs = new Set();
  const boundOutputs = new Set();
  for (let index = 0; index < numBindPairs; index += 1) {
    const inIndex = cursor.number();
    const outIndex = cursor.number();
    if (inIndex >= totalIn || outIndex >= totalOut || boundInputs.has(inIndex) || boundOutputs.has(outIndex)) {
      throw new FormatError("A 7-Zip folder has a damaged bind pair.");
    }
    boundInputs.add(inIndex);
    boundOutputs.add(outIndex);
    bindPairs.push({ inIndex, outIndex });
  }
  const numPacked = totalIn - numBindPairs;
  if (numPacked < 1) throw new FormatError("A 7-Zip folder has no packed stream.");
  const packedIndices = [];
  if (numPacked > 1) {
    const seen = new Set();
    for (let index = 0; index < numPacked; index += 1) {
      const value = cursor.number();
      if (value >= totalIn || boundInputs.has(value) || seen.has(value)) {
        throw new FormatError("A 7-Zip folder has a damaged packed stream index.");
      }
      seen.add(value);
      packedIndices.push(value);
    }
  } else {
    let found = -1;
    for (let index = 0; index < totalIn; index += 1) {
      if (!boundInputs.has(index)) {
        if (found !== -1) throw new FormatError("A 7-Zip folder has a damaged packed stream index.");
        found = index;
      }
    }
    if (found === -1) throw new FormatError("A 7-Zip folder has a damaged packed stream index.");
    packedIndices.push(found);
  }
  let finalOutputIndex = -1;
  for (let index = 0; index < totalOut; index += 1) {
    if (!boundOutputs.has(index)) {
      if (finalOutputIndex !== -1) throw new FormatError("A 7-Zip folder has a damaged output stream.");
      finalOutputIndex = index;
    }
  }
  if (finalOutputIndex === -1) throw new FormatError("A 7-Zip folder has a damaged output stream.");
  return {
    coders,
    bindPairs,
    packedIndices,
    totalIn,
    totalOut,
    finalOutputIndex,
    unpackSizes: null,
    unpackSize: 0,
    crc: null,
    substreams: [],
    encrypted: false,
    unsupported: null,
    plan: null,
  };
}

function parseUnpackInfo(cursor, info) {
  let id = cursor.u8();
  if (id !== ID_FOLDER) throw new FormatError("The 7-Zip folder information is missing.");
  const numFolders = cursor.number();
  if (numFolders > MAX_FOLDERS) throw new FormatError(`The 7-Zip archive has more than ${MAX_FOLDERS} folders.`);
  const external = cursor.u8();
  if (external !== 0) throw new FormatError("7-Zip folders stored outside the header are not supported.");
  const folders = [];
  for (let index = 0; index < numFolders; index += 1) folders.push(parseFolder(cursor));
  id = cursor.u8();
  if (id !== ID_CODERS_UNPACK_SIZE) throw new FormatError("The 7-Zip unpack sizes are missing.");
  for (const folder of folders) {
    const sizes = new Array(folder.totalOut);
    for (let index = 0; index < folder.totalOut; index += 1) sizes[index] = cursor.number();
    folder.unpackSizes = sizes;
    folder.unpackSize = sizes[folder.finalOutputIndex];
  }
  let folderCrcs = null;
  for (;;) {
    id = cursor.u8();
    if (id === ID_END) break;
    if (id === ID_CRC) {
      if (numFolders === 0 || folderCrcs !== null) throw new FormatError("The 7-Zip folder information is damaged.");
      folderCrcs = parseDigests(cursor, numFolders);
    } else {
      throw new FormatError("The 7-Zip folder information has an unknown field.");
    }
  }
  if (folderCrcs === null) folderCrcs = new Array(numFolders).fill(null);
  for (let index = 0; index < folders.length; index += 1) folders[index].crc = folderCrcs[index];
  info.folders = folders;
}

function parseSubStreamsInfo(cursor, info) {
  const folders = info.folders;
  let counts = new Array(folders.length).fill(1);
  let countsSeen = false;
  let sizes = null;
  let crcValues = null;
  for (;;) {
    const id = cursor.u8();
    if (id === ID_END) break;
    if (id === ID_NUM_UNPACK_STREAM) {
      if (countsSeen) throw new FormatError("The 7-Zip substream information is damaged.");
      countsSeen = true;
      counts = [];
      let total = 0;
      for (let index = 0; index < folders.length; index += 1) {
        const count = cursor.number();
        if (count > MAX_ENTRIES) throw new FormatError("A 7-Zip folder has too many substreams.");
        total += count;
        if (total > MAX_SUBSTREAMS) throw new FormatError("The 7-Zip archive has too many substreams.");
        counts.push(count);
      }
    } else if (id === ID_SIZE) {
      if (sizes !== null) throw new FormatError("The 7-Zip substream information is damaged.");
      sizes = [];
      for (let folderIndex = 0; folderIndex < folders.length; folderIndex += 1) {
        const count = counts[folderIndex];
        const folder = folders[folderIndex];
        const list = [];
        let sum = 0;
        if (count > 0) {
          for (let index = 0; index < count - 1; index += 1) {
            const size = cursor.number();
            if (size > folder.unpackSize - sum) {
              throw new FormatError("The 7-Zip substream sizes are larger than their folder.");
            }
            list.push(size);
            sum += size;
          }
          list.push(folder.unpackSize - sum);
        }
        sizes.push(list);
      }
    } else if (id === ID_CRC) {
      if (crcValues !== null) throw new FormatError("The 7-Zip substream information is damaged.");
      let digestCount = 0;
      for (let index = 0; index < folders.length; index += 1) {
        if (!(counts[index] === 1 && folders[index].crc !== null)) digestCount += counts[index];
      }
      crcValues = parseDigests(cursor, digestCount);
    } else {
      throw new FormatError("The 7-Zip substream information has an unknown field.");
    }
  }
  if (sizes === null) {
    sizes = [];
    for (let index = 0; index < folders.length; index += 1) {
      if (counts[index] === 1) sizes.push([folders[index].unpackSize]);
      else if (counts[index] === 0) sizes.push([]);
      else throw new FormatError("The 7-Zip substream sizes are missing.");
    }
  }
  let crcPosition = 0;
  for (let folderIndex = 0; folderIndex < folders.length; folderIndex += 1) {
    const folder = folders[folderIndex];
    const count = counts[folderIndex];
    const list = [];
    let offset = 0;
    for (let index = 0; index < count; index += 1) {
      const size = sizes[folderIndex][index];
      let crc;
      if (count === 1 && folder.crc !== null) crc = folder.crc;
      else if (crcValues !== null) crc = crcValues[crcPosition++];
      else crc = count === 1 ? folder.crc : null;
      list.push({ size, crc, start: offset });
      offset += size;
    }
    if (offset !== folder.unpackSize) {
      throw new FormatError("The 7-Zip substream sizes do not add up to their folder size.");
    }
    folder.substreams = list;
  }
  if (crcValues !== null && crcPosition !== crcValues.length) {
    throw new FormatError("The 7-Zip substream CRCs do not match their substreams.");
  }
}

function parseStreamsInfo(cursor, packLimit) {
  const info = {
    packPos: 0,
    packSizes: [],
    packCrcs: [],
    folders: [],
  };
  let sawPack = false;
  let sawUnpack = false;
  let sawSubStreams = false;
  for (;;) {
    const id = cursor.u8();
    if (id === ID_END) break;
    if (id === ID_PACK_INFO) {
      if (sawPack) throw new FormatError("The 7-Zip header has two pack information sections.");
      parsePackInfo(cursor, info);
      sawPack = true;
    } else if (id === ID_UNPACK_INFO) {
      if (sawUnpack) throw new FormatError("The 7-Zip header has two unpack information sections.");
      parseUnpackInfo(cursor, info);
      sawUnpack = true;
    } else if (id === ID_SUBSTREAMS_INFO) {
      if (sawSubStreams) throw new FormatError("The 7-Zip header has two substream sections.");
      parseSubStreamsInfo(cursor, info);
      sawSubStreams = true;
    } else {
      throw new FormatError("The 7-Zip header has an unknown stream field.");
    }
  }
  if (!sawSubStreams) {
    for (const folder of info.folders) {
      folder.substreams = [{ size: folder.unpackSize, crc: folder.crc, start: 0 }];
    }
  }
  let packCursor = 0;
  let folderPackStart = 0;
  for (const folder of info.folders) {
    const count = folder.packedIndices.length;
    if (packCursor + count > info.packSizes.length) {
      throw new FormatError("The 7-Zip archive has fewer pack streams than its folders need.");
    }
    const streamSizes = [];
    const packCrcs = [];
    let size = 0;
    for (let index = 0; index < count; index += 1) {
      const value = info.packSizes[packCursor + index];
      if (!Number.isSafeInteger(size + value)) throw new FormatError("The 7-Zip pack size is too large.");
      size += value;
      streamSizes.push(value);
      packCrcs.push(info.packCrcs[packCursor + index] ?? null);
    }
    if (!Number.isSafeInteger(folderPackStart + size)) throw new FormatError("The 7-Zip pack size is too large.");
    const packStart = info.packPos + folderPackStart;
    if (!Number.isSafeInteger(packStart) || !Number.isSafeInteger(packStart + size) || packStart + size > packLimit) {
      throw new FormatError("The 7-Zip pack data lies outside the packed data area.");
    }
    folder.packStreamSizes = streamSizes;
    folder.packCrcs = packCrcs;
    folder.packStart = folderPackStart;
    folder.packSize = size;
    folderPackStart += size;
    packCursor += count;
  }
  for (const folder of info.folders) analyzeFolder(folder);
  return info;
}

function parseArchiveProperties(cursor) {
  let count = 0;
  for (;;) {
    const type = cursor.u8();
    if (type === ID_END) break;
    count += 1;
    if (count > MAX_ARCHIVE_PROPERTIES) throw new FormatError("The 7-Zip archive has too many properties.");
    const size = cursor.number();
    if (size > cursor.remaining) throw new FormatError("A 7-Zip archive property is cut off.");
    cursor.skip(size);
  }
}

function parseNames(data, numFiles) {
  if (data.length < 1) throw new FormatError("The 7-Zip file names are damaged.");
  if (data[0] !== 0) throw new FormatError("7-Zip names stored outside the header are not supported.");
  const body = data.subarray(1);
  if (body.length % 2 !== 0) throw new FormatError("The 7-Zip file names are damaged.");
  const names = [];
  let start = 0;
  for (let index = 0; index + 1 < body.length; index += 2) {
    if (body[index] !== 0 || body[index + 1] !== 0) continue;
    if (names.length >= numFiles) throw new FormatError("The 7-Zip file names are damaged.");
    names.push(body.toString("utf16le", start, index));
    start = index + 2;
    if (names.length === numFiles && start !== body.length) throw new FormatError("The 7-Zip file names are damaged.");
  }
  if (start !== body.length || names.length !== numFiles) throw new FormatError("The 7-Zip file names are damaged.");
  return names;
}

function fileTimeToMilliseconds(ticks) {
  const value = Number(ticks / 10000n) - 11644473600000;
  return Number.isFinite(value) ? value : null;
}

function parseFileValues(data, numFiles, { name, bitsLabel, externalName, width, read }) {
  if (data.length < 1) throw new FormatError(`The 7-Zip ${name} are damaged.`);
  let offset = 1;
  const allDefined = data[0];
  let defined = null;
  if (allDefined === 0) {
    const needed = Math.ceil(numFiles / 8);
    if (offset + needed > data.length) throw new FormatError(`The 7-Zip ${name} are cut off.`);
    defined = readBits(data.subarray(offset, offset + needed), numFiles, bitsLabel);
    offset += needed;
  }
  if (offset >= data.length) throw new FormatError(`The 7-Zip ${name} are damaged.`);
  const external = data[offset];
  offset += 1;
  if (external !== 0) throw new FormatError(`7-Zip ${externalName} stored outside the header are not supported.`);
  const count = defined === null ? numFiles : countBits(defined);
  if (offset + count * width > data.length) throw new FormatError(`The 7-Zip ${name} are cut off.`);
  const values = new Array(numFiles).fill(null);
  let position = offset;
  for (let index = 0; index < numFiles; index += 1) {
    if (defined !== null && defined[index] === 0) continue;
    values[index] = read(data, position);
    position += width;
  }
  return values;
}

function parseTimes(data, numFiles, label) {
  return parseFileValues(data, numFiles, {
    name: `${label} times`,
    bitsLabel: label,
    externalName: "file times",
    width: 8,
    read: (bytes, position) => fileTimeToMilliseconds(bytes.readBigUInt64LE(position)),
  });
}

function parseAttributes(data, numFiles) {
  return parseFileValues(data, numFiles, {
    name: "file attributes",
    bitsLabel: "attributes",
    externalName: "file attributes",
    width: 4,
    read: (bytes, position) => bytes.readUInt32LE(position),
  });
}

function parseFilesInfo(cursor) {
  const numFiles = cursor.number();
  if (numFiles > MAX_ENTRIES) {
    throw new FormatError(`The 7-Zip archive lists more than ${MAX_ENTRIES} files.`);
  }
  const properties = new Map();
  let propertyCount = 0;
  for (;;) {
    const type = cursor.u8();
    if (type === ID_END) break;
    if (propertyCount >= MAX_FILE_PROPERTIES) throw new FormatError("The 7-Zip archive has too many file properties.");
    propertyCount += 1;
    const size = cursor.number();
    if (size > cursor.remaining) throw new FormatError("A 7-Zip file property is cut off.");
    const data = cursor.bytes(size);
    if (type === ID_DUMMY) continue;
    if (properties.has(type)) throw new FormatError("A 7-Zip file property appears twice.");
    properties.set(type, data);
  }
  let names;
  if (properties.has(ID_NAME)) names = parseNames(properties.get(ID_NAME), numFiles);
  else if (numFiles === 0) names = [];
  else throw new FormatError("The 7-Zip header has no file names.");
  let emptyStream = new Uint8Array(numFiles);
  if (properties.has(ID_EMPTY_STREAM)) {
    emptyStream = readBits(properties.get(ID_EMPTY_STREAM), numFiles, "empty stream");
  }
  const emptyCount = countBits(emptyStream);
  const emptyFile = properties.has(ID_EMPTY_FILE)
    ? readBits(properties.get(ID_EMPTY_FILE), emptyCount, "empty file")
    : null;
  const anti = properties.has(ID_ANTI) ? readBits(properties.get(ID_ANTI), emptyCount, "anti") : null;
  const isEmptyFile = new Uint8Array(numFiles);
  const isAnti = new Uint8Array(numFiles);
  let emptyIndex = 0;
  for (let index = 0; index < numFiles; index += 1) {
    if (!emptyStream[index]) continue;
    if (emptyFile !== null && emptyFile[emptyIndex] !== 0) isEmptyFile[index] = 1;
    if (anti !== null && anti[emptyIndex] !== 0) isAnti[index] = 1;
    emptyIndex += 1;
  }
  let mtime = null;
  for (const [type, label] of [[ID_CTIME, "creation"], [ID_ATIME, "access"], [ID_MTIME, "modification"]]) {
    if (!properties.has(type)) continue;
    const values = parseTimes(properties.get(type), numFiles, label);
    if (type === ID_MTIME) mtime = values;
  }
  const attributes = properties.has(ID_WIN_ATTRIBUTES) ? parseAttributes(properties.get(ID_WIN_ATTRIBUTES), numFiles) : null;
  const files = [];
  for (let index = 0; index < numFiles; index += 1) {
    files.push({
      name: names[index],
      emptyStream: emptyStream[index] !== 0,
      isEmptyFile: isEmptyFile[index] !== 0,
      isAnti: isAnti[index] !== 0,
      mtime: mtime === null ? null : mtime[index],
      attributes: attributes === null ? null : attributes[index],
    });
  }
  return files;
}

function buildEntries(files, info) {
  const dataStreams = [];
  for (const folder of info.folders) {
    for (const substream of folder.substreams) {
      dataStreams.push({ folder, size: substream.size, crc: substream.crc, start: substream.start });
    }
  }
  let streamIndex = 0;
  const entries = [];
  for (const file of files) {
    if (file.emptyStream) {
      entries.push({
        name: file.name,
        size: 0,
        crc: null,
        isDirectory: !file.isEmptyFile && !file.isAnti,
        isEmptyFile: file.isEmptyFile,
        isAnti: file.isAnti,
        stream: null,
        encrypted: false,
        unsupported: null,
        mtime: file.mtime,
        attributes: file.attributes,
      });
      continue;
    }
    if (streamIndex >= dataStreams.length) {
      throw new FormatError("The 7-Zip archive has more files than data streams.");
    }
    const stream = dataStreams[streamIndex];
    streamIndex += 1;
    entries.push({
      name: file.name,
      size: stream.size,
      crc: stream.crc,
      isDirectory: false,
      isEmptyFile: false,
      isAnti: false,
      stream,
      encrypted: stream.folder.encrypted,
      unsupported: stream.folder.unsupported,
      mtime: file.mtime,
      attributes: file.attributes,
    });
  }
  if (streamIndex !== dataStreams.length) {
    throw new FormatError("The 7-Zip archive has data streams with no file.");
  }
  return entries;
}

function analyzeFolder(folder) {
  folder.encrypted = folder.coders.some((coder) => coder.method === METHOD_AES);
  const simple = folder.coders.every((coder) => coder.numIn === 1 && coder.numOut === 1)
    && folder.totalIn === folder.coders.length && folder.totalOut === folder.coders.length;
  if (simple && folder.packedIndices.length === 1) {
    const count = folder.coders.length;
    const next = new Array(count).fill(-1);
    for (const pair of folder.bindPairs) next[pair.outIndex] = pair.inIndex;
    const order = [];
    let current = folder.packedIndices[0];
    while (current !== -1) {
      order.push(current);
      current = next[current];
    }
    if (order.length === count && order[order.length - 1] === folder.finalOutputIndex) {
      const decoders = order.filter((index) => DECODERS.has(folder.coders[index].method));
      if (decoders.length === 1 && order[0] === decoders[0] && order.slice(1).every((index) => FILTERS.has(folder.coders[index].method))) {
        for (const index of order) validateCoderProperties(folder.coders[index]);
        folder.plan = {
          decoder: folder.coders[order[0]],
          filters: order.slice(1).map((index) => folder.coders[index]),
          primaryOutSize: folder.unpackSizes[order[0]],
        };
        return;
      }
    }
  }
  if (folder.encrypted) return;
  for (const coder of folder.coders) {
    if (!DECODERS.has(coder.method) && !FILTERS.has(coder.method)) {
      folder.unsupported = methodName(coder.method);
      return;
    }
  }
  folder.unsupported = "unsupported folder layout";
}

function validateCoderProperties(coder) {
  if (coder.method === METHOD_LZMA1) {
    parseLzma1Properties(coder.properties);
  } else if (coder.method === METHOD_LZMA2) {
    if (coder.properties.length !== 1) throw new FormatError("The LZMA2 properties are damaged.");
    lzma2Dictionary(coder.properties[0]);
  } else if (coder.method === METHOD_DELTA) {
    if (coder.properties.length !== 1) throw new FormatError("The Delta filter properties are damaged.");
  } else if (coder.method === METHOD_BCJ_X86 || coder.method === METHOD_ARM || coder.method === METHOD_ARM64) {
    filterOffset(coder.properties);
  } else if (coder.method === METHOD_COPY || coder.method === METHOD_DEFLATE || coder.method === METHOD_BZIP2) {
    if (coder.properties.length !== 0) {
      throw new FormatError(`The ${methodName(coder.method)} coder has unexpected properties.`);
    }
  }
}

function parseHeaderBuffer(buffer, packLimit) {
  const cursor = new HeaderCursor(buffer);
  if (cursor.u8() !== ID_HEADER) throw new FormatError("The 7-Zip header is damaged.");
  let mainInfo = null;
  let files = null;
  let additionalStreams = false;
  for (;;) {
    const field = cursor.u8();
    if (field === ID_END) break;
    if (field === ID_ARCHIVE_PROPERTIES) {
      parseArchiveProperties(cursor);
    } else if (field === ID_ADDITIONAL_STREAMS) {
      if (additionalStreams) throw new FormatError("The 7-Zip header has two additional stream sections.");
      additionalStreams = true;
      parseStreamsInfo(cursor, packLimit);
    } else if (field === ID_MAIN_STREAMS) {
      if (mainInfo !== null) throw new FormatError("The 7-Zip header has two main stream sections.");
      mainInfo = parseStreamsInfo(cursor, packLimit);
    } else if (field === ID_FILES_INFO) {
      if (files !== null) throw new FormatError("The 7-Zip header has two file sections.");
      files = parseFilesInfo(cursor);
    } else {
      throw new FormatError("The 7-Zip header has an unknown field.");
    }
  }
  if (mainInfo === null) {
    mainInfo = emptyStreamsInfo();
  }
  const entries = buildEntries(files ?? [], mainInfo);
  return { entries, info: mainInfo };
}

function readRange(reader, offset, length) {
  if (!Number.isSafeInteger(length) || length < 0) throw new FormatError("The 7-Zip size is not valid.");
  if (!reader.has(offset, length)) throw new FormatError("The 7-Zip pack data is cut off.");
  const output = Buffer.allocUnsafe(length);
  for (let done = 0; done < length; done += READ_CHUNK_BYTES) {
    const part = reader.bytes(offset + done, Math.min(READ_CHUNK_BYTES, length - done));
    part.copy(output, done);
  }
  return output;
}

function readerInput(reader, offset, size) {
  let position = 0;
  let chunkStart = 0;
  let chunk = Buffer.alloc(0);
  let fetchedEnd = 0;
  let crcValue = 0;
  const load = (start) => {
    chunkStart = start;
    chunk = reader.bytes(offset + start, Math.min(INPUT_CHUNK_BYTES, size - start));
    crcValue = crc32(chunk, crcValue);
    fetchedEnd = start + chunk.length;
  };
  const ensure = (at) => {
    if (at < chunkStart || at >= chunkStart + chunk.length) load(at);
  };
  return {
    get complete() {
      return fetchedEnd === size;
    },
    get remaining() {
      return size - position;
    },
    get crc() {
      return crcValue;
    },
    readByte() {
      if (position >= size) throw new FormatError("The compressed data is cut off.");
      ensure(position);
      const value = chunk[position - chunkStart];
      position += 1;
      return value;
    },
  };
}

function inflateFolder(data, expectedSize) {
  try {
    const output = inflateRawSync(data, { maxOutputLength: Math.max(1, expectedSize) });
    if (output.length !== expectedSize) {
      if (output.length > expectedSize) throw new FormatError("The Deflate data is larger than its folder.");
      throw new FormatError("The Deflate data is cut off.");
    }
    return output;
  } catch (error) {
    if (error instanceof FormatError) throw error;
    if (error.code === "ERR_BUFFER_TOO_LARGE") throw new FormatError("The Deflate data is larger than its folder.");
    throw new FormatError("The Deflate data is damaged.");
  }
}

function decodeBzip2(packed, { expectedSize, outputLimit }) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || !Number.isSafeInteger(outputLimit) || outputLimit < 0) {
    throw new FormatError("The BZip2 output size is not valid.");
  }
  const target = Math.min(expectedSize, outputLimit);
  const partial = target < expectedSize;
  const output = Buffer.allocUnsafe(target);
  if (target === 0 && partial) return output;

  let bitPosition = 0;
  const totalBits = packed.length * 8;
  const readBit = () => {
    if (bitPosition >= totalBits) throw new FormatError("The BZip2 data is cut off.");
    const bit = (packed[bitPosition >> 3] >> (7 - (bitPosition & 7))) & 1;
    bitPosition += 1;
    return bit;
  };
  const readBits = (count) => {
    if (count === 0) return 0;
    if (bitPosition + count > totalBits) throw new FormatError("The BZip2 data is cut off.");
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      value = value * 2 + ((packed[(bitPosition + index) >> 3] >> (7 - ((bitPosition + index) & 7))) & 1);
    }
    bitPosition += count;
    return value;
  };

  if (readBits(8) !== 0x42 || readBits(8) !== 0x5A || readBits(8) !== 0x68) {
    throw new FormatError("The BZip2 data is damaged.");
  }
  const level = readBits(8);
  if (level < 0x31 || level > 0x39) throw new FormatError("The BZip2 block size is not valid.");
  const blockCap = (level - 0x30) * 100000;
  const lastColumn = Buffer.allocUnsafe(blockCap);

  let outPos = 0;
  let combinedCrc = 0;
  let blocks = 0;
  const buildTable = (lengths, alphaSize) => {
    let minLen = 21;
    let maxLen = 0;
    const counts = new Int32Array(22);
    for (let symbol = 0; symbol < alphaSize; symbol += 1) {
      const length = lengths[symbol];
      if (length > maxLen) maxLen = length;
      if (length < minLen) minLen = length;
      counts[length] += 1;
    }
    if (maxLen === 0) throw new FormatError("The BZip2 Huffman table is damaged.");
    let left = 1;
    for (let length = 1; length <= maxLen; length += 1) {
      left = left * 2 - counts[length];
      if (left < 0) throw new FormatError("The BZip2 Huffman table is over-subscribed.");
    }
    const perm = new Uint16Array(alphaSize);
    let position = 0;
    for (let length = minLen; length <= maxLen; length += 1) {
      for (let symbol = 0; symbol < alphaSize; symbol += 1) {
        if (lengths[symbol] === length) perm[position++] = symbol;
      }
    }
    const base = new Int32Array(22);
    const limit = new Int32Array(22);
    for (let symbol = 0; symbol < alphaSize; symbol += 1) base[lengths[symbol] + 1] += 1;
    for (let index = 1; index < 22; index += 1) base[index] += base[index - 1];
    let value = 0;
    for (let length = minLen; length <= maxLen; length += 1) {
      value += base[length + 1] - base[length];
      limit[length] = value - 1;
      value <<= 1;
    }
    for (let length = minLen + 1; length <= maxLen; length += 1) {
      base[length] = ((limit[length - 1] + 1) << 1) - base[length];
    }
    return { minLen, maxLen, perm, base, limit, alphaSize };
  };
  const decodeToken = (table) => {
    let length = table.minLen;
    let value = readBits(length);
    for (;;) {
      if (length > 20) throw new FormatError("The BZip2 Huffman code is damaged.");
      if (value <= table.limit[length]) break;
      length += 1;
      value = (value << 1) | readBit();
    }
    const index = value - table.base[length];
    if (index < 0 || index >= table.alphaSize) throw new FormatError("The BZip2 Huffman code is damaged.");
    return table.perm[index];
  };

  for (;;) {
    const magic = readBits(24) * 0x1000000 + readBits(24);
    if (magic === BZIP2_FOOTER_MAGIC) {
      const footerCrc = readBits(32);
      if (outPos !== target) throw new FormatError("The BZip2 data ends before the expected size.");
      if (!partial) {
        if (combinedCrc !== footerCrc) {
          throw new FormatError("The BZip2 combined CRC does not match; the compressed data is damaged.");
        }
        const bytesUsed = Math.ceil(bitPosition / 8);
        if (bytesUsed !== packed.length) throw new FormatError("The BZip2 data has extra bytes after its end.");
      }
      return output;
    }
    if (magic !== BZIP2_BLOCK_MAGIC) throw new FormatError("The BZip2 data is damaged.");
    blocks += 1;
    if (blocks > MAX_BZIP2_BLOCKS) throw new FormatError("The BZip2 data has too many blocks.");
    const advertisedCrc = readBits(32);
    if (readBit() !== 0) throw new FormatError("The BZip2 data uses randomized blocks, which are not supported.");
    const origPtr = readBits(24);
    if (origPtr >= blockCap) throw new FormatError("The BZip2 origin pointer is not valid.");
    const groupMap = readBits(16);
    const usedBytes = [];
    for (let group = 0; group < 16; group += 1) {
      if ((groupMap & (0x8000 >> group)) === 0) continue;
      const map = readBits(16);
      for (let index = 0; index < 16; index += 1) {
        if ((map & (0x8000 >> index)) !== 0) usedBytes.push(group * 16 + index);
      }
    }
    const nInUse = usedBytes.length;
    if (nInUse === 0) throw new FormatError("The BZip2 block has no symbols.");
    const alphaSize = nInUse + 2;
    const eob = nInUse + 1;
    const nGroups = readBits(3);
    if (nGroups < 2 || nGroups > 6) throw new FormatError("The BZip2 group count is not valid.");
    const nSelectors = readBits(15);
    if (nSelectors < 1) throw new FormatError("The BZip2 selector count is not valid.");
    const groupOrder = new Uint8Array(nGroups);
    for (let index = 0; index < nGroups; index += 1) groupOrder[index] = index;
    const selectors = new Uint8Array(nSelectors);
    for (let index = 0; index < nSelectors; index += 1) {
      let rank = 0;
      while (readBit() !== 0) {
        rank += 1;
        if (rank >= nGroups) throw new FormatError("The BZip2 selector is damaged.");
      }
      const tree = groupOrder[rank];
      for (let position = rank; position > 0; position -= 1) groupOrder[position] = groupOrder[position - 1];
      groupOrder[0] = tree;
      selectors[index] = tree;
    }
    const tables = [];
    for (let group = 0; group < nGroups; group += 1) {
      const lengths = new Uint8Array(alphaSize);
      let current = readBits(5);
      for (let symbol = 0; symbol < alphaSize; symbol += 1) {
        for (;;) {
          if (current < 1 || current > 20) throw new FormatError("The BZip2 code lengths are damaged.");
          if (readBit() === 0) break;
          if (readBit() === 0) current += 1;
          else current -= 1;
        }
        lengths[symbol] = current;
      }
      tables.push(buildTable(lengths, alphaSize));
    }

    const maxBlockBytes = blockCap;
    let nblock = 0;
    let groupNo = -1;
    let groupPos = 0;
    let groupTable = null;
    const nextToken = () => {
      if (groupPos === 0) {
        groupNo += 1;
        if (groupNo >= nSelectors) throw new FormatError("The BZip2 data has no selector for a group.");
        groupTable = tables[selectors[groupNo]];
        groupPos = 50;
      }
      groupPos -= 1;
      return decodeToken(groupTable);
    };
    const mtf = Uint8Array.from(usedBytes);
    let next = nextToken();
    while (next !== eob) {
      if (next === 0 || next === 1) {
        let es = -1;
        let weight = 1;
        do {
          if (weight >= MAX_BZIP2_RUN_N) throw new FormatError("The BZip2 run is too long.");
          if (next === 0) es += weight;
          else es += 2 * weight;
          if (es + 1 > maxBlockBytes - nblock) throw new FormatError("The BZip2 block is too large.");
          weight *= 2;
          next = nextToken();
        } while (next === 0 || next === 1);
        const runLength = es + 1;
        if (nblock + runLength > maxBlockBytes) throw new FormatError("The BZip2 block is too large.");
        lastColumn.fill(mtf[0], nblock, nblock + runLength);
        nblock += runLength;
      } else {
        const index = next - 1;
        if (index < 0 || index >= nInUse) throw new FormatError("The BZip2 MTF index is damaged.");
        const byte = mtf[index];
        for (let position = index; position > 0; position -= 1) mtf[position] = mtf[position - 1];
        mtf[0] = byte;
        if (nblock >= maxBlockBytes) throw new FormatError("The BZip2 block is too large.");
        lastColumn[nblock] = byte;
        nblock += 1;
        next = nextToken();
      }
    }
    if (nblock === 0) throw new FormatError("The BZip2 block is empty.");
    if (origPtr >= nblock) throw new FormatError("The BZip2 origin pointer is not valid.");

    const counts = new Int32Array(256);
    for (let index = 0; index < nblock; index += 1) counts[lastColumn[index]] += 1;
    const nextRow = new Uint32Array(nblock);
    const firstPosition = new Int32Array(256);
    let sum = 0;
    for (let byte = 0; byte < 256; byte += 1) {
      firstPosition[byte] = sum;
      sum += counts[byte];
    }
    for (let row = 0; row < nblock; row += 1) {
      const byte = lastColumn[row];
      nextRow[firstPosition[byte]] = row;
      firstPosition[byte] += 1;
    }
    const transformed = Buffer.allocUnsafe(nblock);
    let row = origPtr;
    for (let index = 0; index < nblock; index += 1) {
      row = nextRow[row];
      transformed[index] = lastColumn[row];
    }

    let blockCrc = 0xFFFFFFFF;
    let encodedPosition = 0;
    while (encodedPosition < nblock) {
      const byte = transformed[encodedPosition];
      let run = 1;
      if (encodedPosition + 3 < nblock && transformed[encodedPosition + 1] === byte
        && transformed[encodedPosition + 2] === byte && transformed[encodedPosition + 3] === byte) {
        if (encodedPosition + 4 >= nblock) throw new FormatError("The BZip2 RLE data is cut off.");
        run = 4 + transformed[encodedPosition + 4];
        encodedPosition += 5;
      } else {
        encodedPosition += 1;
      }
      if (partial) {
        if (outPos < target) {
          const write = Math.min(run, target - outPos);
          output.fill(byte, outPos, outPos + write);
          outPos += write;
        }
      } else if (outPos + run > target) {
        throw new FormatError("The BZip2 data is larger than the expected size.");
      } else {
        output.fill(byte, outPos, outPos + run);
        outPos += run;
      }
      // When the target is reached, the rest of this block is still checked; no later block is read.
      for (let index = 0; index < run; index += 1) {
        blockCrc = (((blockCrc << 8) >>> 0) ^ BZIP2_CRC_TABLE[((blockCrc >>> 24) ^ byte) & 0xFF]) >>> 0;
      }
    }
    const blockCrcValue = (blockCrc ^ 0xFFFFFFFF) >>> 0;
    if (blockCrcValue !== advertisedCrc) {
      throw new FormatError("The BZip2 block CRC does not match; the compressed data is damaged.");
    }
    combinedCrc = ((((combinedCrc << 1) | (combinedCrc >>> 31)) >>> 0) ^ blockCrcValue) >>> 0;
    if (partial && outPos === target) return output;
  }
}

function checkPackedCrc(expectedCrc, actualCrc) {
  if (expectedCrc !== null && expectedCrc !== undefined && actualCrc !== expectedCrc) {
    throw new FormatError("The CRC of the packed data does not match; the compressed data is damaged.");
  }
}

function decodeFolder(reader, info, folder, neededSize, maxOutput) {
  if (folder.encrypted) throw new FormatError("The file is encrypted and needs the password.");
  if (folder.plan === null) {
    throw new FormatError(`The file uses an unsupported compression method (${folder.unsupported ?? "unknown"}).`);
  }
  if (neededSize > maxOutput) throw new FormatError(`The unpacked data is over the limit of ${formatSize(maxOutput)}.`);
  if (!Number.isSafeInteger(neededSize) || neededSize < 0 || neededSize > folder.unpackSize) {
    throw new FormatError("The 7-Zip folder size is not valid.");
  }
  const plan = folder.plan;
  if (plan.primaryOutSize !== folder.unpackSize) {
    throw new FormatError("The 7-Zip folder stream sizes are not supported.");
  }
  if (folder.packStreamSizes.length !== 1) throw new FormatError("The 7-Zip folder has an unsupported stream layout.");
  const packSize = folder.packStreamSizes[0];
  if (!Number.isSafeInteger(info.packPos + folder.packStart + packSize)) {
    throw new FormatError("The 7-Zip pack size is too large.");
  }
  const packOffset = 32 + info.packPos + folder.packStart;
  if (!reader.has(packOffset, packSize)) throw new FormatError("The 7-Zip pack data is cut off.");
  const packedCrc = folder.packCrcs.length === 1 ? folder.packCrcs[0] : null;

  const hasFilters = plan.filters.length > 0;
  const decodeLimit = Math.min(folder.unpackSize, neededSize + (hasFilters ? FILTER_LOOKAHEAD : 0));
  let output;
  const method = plan.decoder.method;
  const properties = plan.decoder.properties;
  if (method === METHOD_COPY) {
    if (packSize !== folder.unpackSize) {
      throw new FormatError("The Copy coder's packed and unpacked sizes do not match.");
    }
    output = readRange(reader, packOffset, decodeLimit);
    if (decodeLimit === packSize) checkPackedCrc(packedCrc, crc32(output));
  } else if (method === METHOD_LZMA1 || method === METHOD_LZMA2) {
    const input = readerInput(reader, packOffset, packSize);
    output = (method === METHOD_LZMA1 ? decodeLzma1 : decodeLzma2)(input, {
      properties,
      expectedSize: plan.primaryOutSize,
      outputLimit: decodeLimit,
    });
    if (decodeLimit === folder.unpackSize && input.remaining > 0) throw new FormatError("The packed data goes on after its end; the archive is damaged.");
    if (input.complete) checkPackedCrc(packedCrc, input.crc);
  } else if (method === METHOD_DEFLATE) {
    if (packSize > MAX_PACK_BYTES) throw new FormatError(`The compressed data is over the limit of ${formatSize(MAX_PACK_BYTES)}.`);
    if (folder.unpackSize > MAX_SOLID_UNPACK_BYTES) {
      throw new FormatError(`The file is too deep in a solid folder to unpack within the limit of ${formatSize(MAX_SOLID_UNPACK_BYTES)}.`);
    }
    const packed = readRange(reader, packOffset, packSize);
    checkPackedCrc(packedCrc, crc32(packed));
    output = inflateFolder(packed, plan.primaryOutSize);
  } else if (method === METHOD_BZIP2) {
    if (packSize > MAX_PACK_BYTES) throw new FormatError(`The compressed data is over the limit of ${formatSize(MAX_PACK_BYTES)}.`);
    const packed = readRange(reader, packOffset, packSize);
    checkPackedCrc(packedCrc, crc32(packed));
    output = decodeBzip2(packed, {
      expectedSize: plan.primaryOutSize,
      outputLimit: decodeLimit,
    });
  } else {
    throw new FormatError(`The file uses an unsupported compression method (${methodName(method)}).`);
  }

  if (hasFilters) {
    for (const filter of plan.filters) {
      if (filter.method === METHOD_DELTA) {
        decodeDelta(output, filter.properties[0] + 1);
      } else if (filter.method === METHOD_BCJ_X86) {
        decodeBcjX86(output, filterOffset(filter.properties));
      } else if (filter.method === METHOD_ARM) {
        decodeBcjArm(output, filterOffset(filter.properties));
      } else if (filter.method === METHOD_ARM64) {
        decodeBcjArm64(output, filterOffset(filter.properties));
      } else {
        throw new FormatError(`The 7-Zip folder uses an unsupported filter (${methodName(filter.method)}).`);
      }
    }
  }
  if (output.length < neededSize) throw new FormatError("The 7-Zip folder produced fewer bytes than expected.");
  return output;
}

function emptyStreamsInfo() {
  return {
    packPos: 0,
    packSizes: [],
    packCrcs: [],
    folders: [],
  };
}

function readArchiveHeader(reader) {
  if (reader.size < 32) throw new FormatError("The file is too short to be a 7-Zip archive.");
  if (!reader.startsWith(SIGNATURE)) throw new FormatError("This is not a 7-Zip archive.");
  const startCrc = reader.u32(8);
  const startHeader = reader.bytes(12, 20);
  if (crc32(startHeader) !== startCrc) throw new FormatError("The 7-Zip start header CRC does not match.");
  const nextOffset = reader.u64(12);
  const nextSize = reader.u64(20);
  const nextCrc = reader.u32(28);
  if (nextSize > MAX_HEADER_BYTES) {
    throw new FormatError(`The 7-Zip header is over the limit of ${formatSize(MAX_HEADER_BYTES)}.`);
  }
  if (nextOffset > reader.size - 32) throw new FormatError("The 7-Zip header lies outside the file.");
  const headerStart = 32 + nextOffset;
  if (nextSize > reader.size - headerStart) throw new FormatError("The 7-Zip header lies outside the file.");
  if (nextSize === 0) {
    return { entries: [], info: emptyStreamsInfo(), encryptedHeader: false, notes: [] };
  }
  const raw = reader.bytes(headerStart, nextSize);
  if (crc32(raw) !== nextCrc) throw new FormatError("The 7-Zip header CRC does not match.");
  if (raw[0] === ID_HEADER) {
    const parsed = parseHeaderBuffer(raw, nextOffset);
    return { ...parsed, encryptedHeader: false, notes: [] };
  }
  if (raw[0] !== ID_ENCODED_HEADER) throw new FormatError("The 7-Zip header is damaged.");
  const cursor = new HeaderCursor(raw, 1);
  const encodedInfo = parseStreamsInfo(cursor, nextOffset);
  if (encodedInfo.folders.length !== 1) {
    throw new FormatError("The 7-Zip encoded header has an unsupported layout.");
  }
  const folder = encodedInfo.folders[0];
  if (folder.encrypted) {
    return { entries: [], info: encodedInfo, encryptedHeader: true, notes: [] };
  }
  if (folder.substreams.length !== 1) {
    throw new FormatError("The 7-Zip encoded header has an unsupported layout.");
  }
  if (folder.unpackSize > MAX_HEADER_BYTES) {
    throw new FormatError(`The 7-Zip header is over the limit of ${formatSize(MAX_HEADER_BYTES)}.`);
  }
  if (folder.plan === null) {
    throw new FormatError(`The 7-Zip header uses an unsupported compression method (${folder.unsupported ?? "unknown"}).`);
  }
  const decoded = decodeFolder(reader, encodedInfo, folder, folder.unpackSize, MAX_HEADER_BYTES);
  const expectedCrc = folder.substreams[0].crc ?? folder.crc;
  if (expectedCrc !== null && expectedCrc !== undefined && crc32(decoded) !== expectedCrc) {
    throw new FormatError("The 7-Zip header CRC does not match.");
  }
  if (decoded.length === 0 || decoded[0] !== ID_HEADER) {
    throw new FormatError("The 7-Zip header is damaged.");
  }
  const parsed = parseHeaderBuffer(decoded, nextOffset);
  return { ...parsed, encryptedHeader: false, notes: [] };
}

function describeEntry(entry) {
  let name = cleanName(entry.name);
  if (entry.isDirectory && !name.endsWith("/")) name += "/";
  const marks = [];
  if (entry.isAnti) marks.push("anti");
  if (entry.encrypted) marks.push("encrypted");
  else if (entry.unsupported) marks.push(`method ${entry.unsupported}`);
  return `${name}  ${formatSize(entry.size)}${marks.length > 0 ? `  (${marks.join(", ")})` : ""}`;
}

export const sevenZipParser = {
  id: "7z",
  title: "7-Zip archive",
  extensions: [".7z", ".cb7"],

  matches(reader) {
    return safeMatch(() => reader.startsWith(SIGNATURE));
  },

  inspect(reader, options) {
    const archive = readArchiveHeader(reader);
    if (archive.encryptedHeader) {
      return {
        facts: [["Encryption", "header encrypted"]],
        lists: [],
        notes: ["The archive header is encrypted, so the list of files needs the password."],
      };
    }
    const notes = [...archive.notes];
    const unsupported = new Set();
    for (const entry of archive.entries) {
      if (entry.unsupported !== null && !entry.encrypted) unsupported.add(entry.unsupported);
    }
    if (archive.entries.some((entry) => entry.encrypted)) {
      notes.push("Some files are encrypted; opening them needs the password.");
    }
    if (unsupported.size > 0) {
      const names = [...unsupported];
      const shown = names.slice(0, MAX_UNSUPPORTED_METHODS);
      const omitted = names.length - shown.length;
      notes.push(`Some files use a compression method that is not supported: ${shown.join(", ")}${omitted > 0 ? `, and ${omitted} more` : ""}.`);
    }
    return {
      facts: [["Entries", String(archive.entries.length)]],
      lists: [pageOf("Files", archive.entries, options, describeEntry)],
      notes,
    };
  },

  openEntry(reader, entryName) {
    const archive = readArchiveHeader(reader);
    if (archive.encryptedHeader) {
      throw new FormatError("The archive header is encrypted and needs the password.");
    }
    const entry = findEntry(archive.entries, entryName, (item) => item.name);
    if (entry.isDirectory) throw new FormatError("The entry is a folder, not a file.");
    if (entry.isAnti) throw new FormatError("The entry is an anti item, not a file.");
    if (entry.stream === null) return { reader: bufferReader(Buffer.alloc(0)) };
    if (entry.encrypted) throw new FormatError("The file is encrypted and needs the password.");
    if (entry.unsupported !== null) {
      throw new FormatError(`The file uses an unsupported compression method (${entry.unsupported}).`);
    }
    if (entry.size > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    const memberStart = entry.stream.start;
    const memberEnd = memberStart + entry.size;
    if (!Number.isSafeInteger(memberEnd)) throw new FormatError("The 7-Zip file size is not valid.");
    if (memberEnd > MAX_SOLID_UNPACK_BYTES) {
      throw new FormatError(`The file is too deep in a solid folder to unpack within the limit of ${formatSize(MAX_SOLID_UNPACK_BYTES)}.`);
    }
    const folder = entry.stream.folder;
    let neededSize = memberEnd;
    if (entry.crc === null || entry.crc === undefined) {
      if (folder.crc !== null && folder.crc !== undefined) {
        const method = folder.plan?.decoder.method;
        const overPackLimit = (method === METHOD_DEFLATE || method === METHOD_BZIP2) && folder.packSize > MAX_PACK_BYTES;
        if (folder.unpackSize > MAX_SOLID_UNPACK_BYTES || overPackLimit) {
          throw new FormatError("The file can't be checked: it has no checksum of its own and its folder is too large to be verified within the limits.");
        }
        neededSize = folder.unpackSize;
      }
    }
    const unpacked = decodeFolder(reader, archive.info, folder, neededSize, MAX_SOLID_UNPACK_BYTES);
    const member = Buffer.from(unpacked.subarray(memberStart, memberEnd));
    if (entry.crc !== null && entry.crc !== undefined) {
      if (crc32(member) !== entry.crc) {
        throw new FormatError("The CRC of the unpacked file does not match; the compressed data is damaged.");
      }
    } else if (neededSize === folder.unpackSize && folder.crc !== null && folder.crc !== undefined
      && crc32(unpacked) !== folder.crc) {
      throw new FormatError("The CRC of the unpacked folder does not match; the compressed data is damaged.");
    }
    return { reader: bufferReader(member) };
  },
};
