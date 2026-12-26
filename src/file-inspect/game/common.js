// Helpers shared by the game-file parsers.
import { FormatError, bufferReader } from "../reader.js";
import { utf16leText } from "../../utf16.js";

export const MAX_ENTRIES = 200000;
export const MAX_STRING_BYTES = 4096;
const TABLE_CHUNK_BYTES = 8 * 1024 * 1024;

export function hasExtension(name, extensions) {
  const lower = String(name ?? "").toLowerCase();
  return extensions.some((extension) => lower.endsWith(extension));
}

export function readRange(reader, offset, length) {
  if (!Number.isSafeInteger(length) || length < 0 || !reader.has(offset, length)) {
    throw new FormatError(`The file ends before the data at offset ${String(offset)}.`);
  }
  if (length === 0) return Buffer.alloc(0);
  const parts = [];
  let done = 0;
  while (done < length) {
    const count = Math.min(TABLE_CHUNK_BYTES, length - done);
    parts.push(reader.bytes(offset + done, count));
    done += count;
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
}

export function tableReader(reader, offset, length) {
  return bufferReader(readRange(reader, offset, length));
}

/** Sequential access from a file reader with 8 MiB chunks, for variable-length tables. */
export function chunkedReader(reader, offset, end = reader.size, chunkBytes = TABLE_CHUNK_BYTES) {
  let nextFileOffset = offset;
  let data = Buffer.alloc(0);
  let start = 0;
  const available = () => data.length - start;
  const loadMore = () => {
    if (nextFileOffset >= end) throw new FormatError("The file ends before the table is complete.");
    const count = Math.min(chunkBytes, end - nextFileOffset);
    const chunk = reader.bytes(nextFileOffset, count);
    nextFileOffset += count;
    const keep = start === 0 ? data : data.subarray(start);
    data = keep.length === 0 ? chunk : Buffer.concat([keep, chunk]);
    start = 0;
  };
  const ensure = (needed) => {
    while (available() < needed) loadMore();
  };
  const take = (length) => {
    ensure(length);
    const part = data.subarray(start, start + length);
    start += length;
    return part;
  };
  const currentPosition = () => nextFileOffset - available();
  return {
    get position() { return currentPosition(); },
    remaining() { return end - currentPosition(); },
    u8() { return take(1)[0]; },
    u16(endian = "little") { const part = take(2); return endian === "big" ? part.readUInt16BE() : part.readUInt16LE(); },
    u32(endian = "little") { const part = take(4); return endian === "big" ? part.readUInt32BE() : part.readUInt32LE(); },
    i32(endian = "little") { const part = take(4); return endian === "big" ? part.readInt32BE() : part.readInt32LE(); },
    u64(endian = "little") {
      const part = take(8);
      const value = endian === "big" ? part.readBigUInt64BE() : part.readBigUInt64LE();
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new FormatError("A 64-bit size or offset is too large.");
      return Number(value);
    },
    bytes(length) { return Buffer.from(take(length)); },
    text(length, encoding = "utf8") {
      const part = take(length);
      if (encoding === "utf16le") return utf16leText(part).split("\0")[0];
      const nul = part.indexOf(0);
      return part.toString(encoding, 0, nul === -1 ? part.length : nul);
    },
    cString(maxBytes = MAX_STRING_BYTES, encoding = "utf8") {
      for (;;) {
        const view = data.subarray(start);
        const nul = view.indexOf(0);
        if (nul !== -1) {
          if (nul > maxBytes) throw new FormatError("A text field is over the limit of 4096 bytes.");
          const value = view.toString(encoding, 0, nul);
          start += nul + 1;
          return value;
        }
        if (view.length > maxBytes) throw new FormatError("A text field has no end within 4096 bytes.");
        loadMore();
      }
    },
    skip(length) { ensure(length); start += length; },
  };
}

/** Checks a declared table count against the bytes left, then caps it at MAX_ENTRIES. */
export function boundedCount(declared, minRecordBytes, availableBytes, notes) {
  if (!Number.isSafeInteger(declared) || declared < 0) throw new FormatError("The entry count is not valid.");
  if (declared * minRecordBytes > availableBytes) {
    throw new FormatError("The entry table is larger than the data left in the file.");
  }
  if (declared > MAX_ENTRIES) {
    notes.push(`Only the first ${MAX_ENTRIES} of ${declared} entries are listed.`);
    return MAX_ENTRIES;
  }
  return declared;
}

export function joinPath(folder, file) {
  const head = String(folder ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  const tail = String(file ?? "").replaceAll("\\", "/").replace(/^\/+/, "");
  if (!head) return tail;
  return `${head}/${tail}`;
}

export function safeText(value, maxLength = 200) {
  return String(value).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, maxLength);
}
