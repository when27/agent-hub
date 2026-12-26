// Bounded random access to a file or a buffer for the format parsers. Every read is checked against the size and
// against one budget per inspection, so a damaged or hostile file cannot make a parser read or allocate without end.
import fs from "node:fs";
import { utf16leText } from "../utf16.js";

export const READER_LIMITS = Object.freeze({
  maxReadBytes: 16 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
});
/** What a read costs at least. It limits the number of small reads, which take time too: 4 million for each inspection. */
const MIN_READ_COST = 32;
/** Small reads of a file go through one block, because parsers read field by field. */
const FILE_BLOCK_BYTES = 8 * 1024;

/** The file is not what its header says. The message is shown to the caller, so it never contains file content. */
export class FormatError extends Error {
  constructor(message) {
    super(message);
    this.name = "FormatError";
  }
}

const hex = (value) => `0x${value.toString(16)}`;

/** `source` answers read(offset, length) with a Buffer of exactly that length. The caller has checked the range. */
export class BoundedReader {
  #source;
  #limits;
  #budget;

  constructor(source, size, { limits = READER_LIMITS, budget } = {}) {
    this.#source = source;
    this.size = size;
    this.#limits = limits;
    this.#budget = budget ?? { left: limits.maxTotalBytes };
  }

  has(offset, length = 1) {
    return Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 && offset + length <= this.size;
  }

  bytes(offset, length) {
    if (!this.has(offset, length)) throw new FormatError(`The file ends before the data at offset ${hexOrText(offset)}.`);
    if (length > this.#limits.maxReadBytes) throw new FormatError(`A part of ${length} bytes is over the limit of ${this.#limits.maxReadBytes} bytes.`);
    if (length > this.#budget.left) throw new FormatError("The file needs more reading than one inspection allows.");
    this.#budget.left -= Math.max(length, MIN_READ_COST);
    return length === 0 ? Buffer.alloc(0) : this.#source.read(offset, length);
  }

  /** Part of the file as a reader of its own. It shares the budget. */
  slice(offset, length) {
    if (!this.has(offset, length)) throw new FormatError(`The file ends before the data at offset ${hexOrText(offset)}.`);
    return new BoundedReader({ read: (at, count) => this.#source.read(offset + at, count) }, length, { limits: this.#limits, budget: this.#budget });
  }

  u8(offset) { return this.bytes(offset, 1)[0]; }
  u16(offset, endian = "little") { return endian === "big" ? this.bytes(offset, 2).readUInt16BE() : this.bytes(offset, 2).readUInt16LE(); }
  u32(offset, endian = "little") { return endian === "big" ? this.bytes(offset, 4).readUInt32BE() : this.bytes(offset, 4).readUInt32LE(); }
  i32(offset, endian = "little") { return endian === "big" ? this.bytes(offset, 4).readInt32BE() : this.bytes(offset, 4).readInt32LE(); }

  /** A 64-bit size or offset as a number. Values that no real file can have are a FormatError. */
  u64(offset, endian = "little") {
    const value = endian === "big" ? this.bytes(offset, 8).readBigUInt64BE() : this.bytes(offset, 8).readBigUInt64LE();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new FormatError(`The 64-bit number at offset ${hex(offset)} is too large to be a size or an offset.`);
    return Number(value);
  }

  /** True when these bytes stand at the offset. Never throws. `expected`: text (Latin-1) or a list of byte values. */
  startsWith(expected, offset = 0) {
    const wanted = typeof expected === "string" ? Buffer.from(expected, "latin1") : Buffer.from(expected);
    return this.has(offset, wanted.length) && this.bytes(offset, wanted.length).equals(wanted);
  }

  /** Text of a fixed length, cut at the first NUL. */
  text(offset, length, encoding = "utf8") {
    const bytes = this.bytes(offset, length);
    if (encoding === "utf16le") return utf16leText(bytes).split("\0")[0];
    const end = bytes.indexOf(0);
    return bytes.toString(encoding, 0, end === -1 ? bytes.length : end);
  }

  /** NUL-terminated text and the offset after the NUL, which has two bytes in UTF-16. */
  cString(offset, maxBytes = 4096, encoding = "utf8") {
    const length = Math.min(maxBytes, this.size - offset);
    if (length <= 0) throw new FormatError(`The file ends before the text at offset ${hexOrText(offset)}.`);
    // In growing steps, so that a short name does not cost the budget as much as the longest one allowed.
    const width = encoding === "utf16le" ? 2 : 1;
    let bytes = Buffer.alloc(0);
    for (let step = 64; bytes.length < length; step *= 4) {
      const part = this.bytes(offset + bytes.length, Math.min(step, length - bytes.length));
      const end = endOfText(part, width);
      const before = bytes.length;
      bytes = before ? Buffer.concat([bytes, part]) : part;
      if (end !== -1) return { text: bytes.toString(encoding, 0, before + end), next: offset + before + end + width };
    }
    throw new FormatError(`The text at offset ${hex(offset)} has no end within ${length} bytes.`);
  }
}

/** Where the NUL character starts, or -1. Every step has an even length, so UTF-16 characters are never split. */
function endOfText(bytes, width) {
  let end = bytes.indexOf(0);
  while (width === 2 && end !== -1 && (end % 2 !== 0 || bytes[end + 1] !== 0)) end = bytes.indexOf(0, end + 1);
  return end;
}

function hexOrText(offset) {
  return Number.isSafeInteger(offset) && offset >= 0 ? hex(offset) : String(offset);
}

export function bufferReader(buffer, options) {
  return new BoundedReader({ read: (offset, length) => buffer.subarray(offset, offset + length) }, buffer.length, options);
}

/** A reader on an open file. The caller closes the descriptor. */
export function fileReader(descriptor, sizeBytes, options) {
  const readFile = (offset, length) => {
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const count = fs.readSync(descriptor, buffer, done, length - done, offset + done);
      if (count === 0) throw new FormatError("The file became shorter while it was read.");
      done += count;
    }
    return buffer;
  };
  let block = Buffer.alloc(0);
  let blockStart = 0;
  return new BoundedReader({
    read(offset, length) {
      if (length > FILE_BLOCK_BYTES / 2) return readFile(offset, length);
      if (offset < blockStart || offset + length > blockStart + block.length) {
        block = readFile(offset, Math.min(FILE_BLOCK_BYTES, sizeBytes - offset));
        blockStart = offset;
      }
      // A copy, so that a caller that changes its bytes does not change the next answer.
      return Buffer.from(block.subarray(offset - blockStart, offset - blockStart + length));
    },
  }, sizeBytes, options);
}
