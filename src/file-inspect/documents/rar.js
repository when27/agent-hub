// RAR 4.x and RAR 5 archives: header walk, names, sizes, dates, folders, methods and encryption flags.
import { crc32 } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, pageOf, safeMatch } from "../format.js";

export const MAX_ENTRIES = 200000;
export const MAX_RAR_HEADERS = 200000;
export const MAX_RAR_HEADER_BYTES = 2 * 1024 * 1024;
export const MAX_RAR_NAME_BYTES = 64 * 1024;
export const MAX_RAR_EXTRA_RECORDS = 64;
const MAX_RAR_VINT_BYTES = 10;

const RAR4_SIGNATURE = [0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00];
const RAR5_SIGNATURE = [0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00];

const RAR4_MAIN = 0x73;
const RAR4_FILE = 0x74;
const RAR4_END = 0x7b;
const RAR4_LONG_BLOCK = 0x8000;
const RAR4_PASSWORD = 0x0004;
const RAR4_UNICODE = 0x0200;
const RAR4_LARGE = 0x0100;
const RAR4_DIRECTORY_MASK = 0x00e0;
const RAR4_DIRECTORY = 0x00e0;

const RAR4_MHD_VOLUME = 0x0001;
const RAR4_MHD_PASSWORD = 0x0080;

const RAR5_FILE_UNKNOWN_SIZE = 0x0008;

const MULTI_VOLUME_NOTE = "This archive is part of a multi-volume set; only this volume is listed.";
const ENCRYPTED_HEADERS_NOTE = "The archive headers are encrypted, so the list of files needs the password.";
const ENCRYPTED_FILE_NOTE = "Some files are encrypted; opening them needs the password.";
const PACKED_NOTE = "Packed files use RAR compression, which cannot be read.";

function pad2(value) {
  return String(value).padStart(2, "0");
}

function formatDate(milliseconds) {
  if (milliseconds === null || milliseconds === undefined) return "unknown date";
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) return "unknown date";
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

function dosTimeToMilliseconds(value) {
  const time = value & 0xFFFF;
  const date = (value >>> 16) & 0xFFFF;
  const second = (time & 0x1F) * 2;
  const minute = (time >>> 5) & 0x3F;
  const hour = (time >>> 11) & 0x1F;
  const day = date & 0x1F;
  const month = (date >>> 5) & 0x0F;
  const year = 1980 + ((date >>> 9) & 0x7F);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function rar4Name(nameBytes, flags) {
  const zero = nameBytes.indexOf(0);
  if ((flags & RAR4_UNICODE) === 0) {
    const end = zero === -1 ? nameBytes.length : zero;
    return nameBytes.toString("latin1", 0, end);
  }
  if (zero === -1) return nameBytes.toString("utf8");
  const plain = nameBytes.subarray(0, zero);
  return decodeRar4Unicode(nameBytes.subarray(zero + 1), plain) ?? plain.toString("latin1");
}

/**
 * A Unicode name of RAR 4: one high byte for the whole name, then letters in four notations, chosen by two bits each.
 * What it has in common with `plain`, the name for older programs, is only counted. Null when it is damaged.
 */
function decodeRar4Unicode(encoded, plain) {
  const input = new RarCursor(encoded);
  let text = "";
  try {
    const highByte = input.u8() * 256;
    while (input.offset < encoded.length) {
      const notations = input.u8();
      for (let shift = 6; shift >= 0 && input.offset < encoded.length; shift -= 2) {
        const notation = (notations >> shift) & 3;
        if (notation === 0) text += String.fromCharCode(input.u8());
        else if (notation === 1) text += String.fromCharCode(highByte + input.u8());
        else if (notation === 2) text += String.fromCharCode(input.bytes(2).readUInt16LE());
        else {
          const count = input.u8();
          const [added, high] = count >= 0x80 ? [input.u8(), highByte] : [0, 0];
          const same = plain.subarray(text.length, text.length + (count & 0x7f) + 2);
          if (same.length !== (count & 0x7f) + 2) return null;
          for (const byte of same) text += String.fromCharCode(high + ((byte + added) & 0xff));
        }
      }
    }
  } catch (error) {
    if (error instanceof FormatError) return null;
    throw error;
  }
  return text || null;
}

function rar4Method(methodByte) {
  if (methodByte === 0x30 || methodByte === 0) return 0;
  if (methodByte >= 0x31 && methodByte <= 0x35) return methodByte - 0x30;
  return methodByte;
}

function readVintAt(data, start, end = data.length) {
  let value = 0;
  let multiplier = 1;
  let offset = start;
  for (let index = 0; index < MAX_RAR_VINT_BYTES; index += 1) {
    if (offset >= end) throw new FormatError("A RAR number is cut off.");
    const byte = data[offset];
    offset += 1;
    value += (byte & 0x7F) * multiplier;
    if (!Number.isSafeInteger(value)) throw new FormatError("A RAR number is too large.");
    multiplier *= 128;
    if ((byte & 0x80) === 0) return { value, next: offset };
  }
  throw new FormatError("A RAR number is too long.");
}

class RarCursor {
  constructor(data) {
    this.data = data;
    this.offset = 0;
  }

  need(count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.data.length - this.offset) {
      throw new FormatError("A RAR header is cut off.");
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

  u32le() {
    this.need(4);
    const value = this.data.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  /** A number that means nothing: an unknown size is the largest one of 64 bits, which vint() refuses. */
  skipVint() {
    while ((this.u8() & 0x80) !== 0);
    return null;
  }

  vint() {
    const result = readVintAt(this.data, this.offset, this.data.length);
    this.offset = result.next;
    return result.value;
  }
}

/** The time of the last change in milliseconds, or null when the record has only other times. */
function parseRar5Time(body) {
  const cursor = new RarCursor(body);
  const flags = cursor.vint();
  if ((flags & 0x02) === 0) return null;
  if ((flags & 0x01) !== 0) return cursor.u32le() * 1000;
  return Number(cursor.bytes(8).readBigUInt64LE(0) / 10000n) - 11644473600000;
}

const RAR5_LINKS = [undefined, "symbolic link", "symbolic link", "junction", "hard link", "copy"];

function parseRar5Redirection(body) {
  const cursor = new RarCursor(body);
  const type = cursor.vint();
  cursor.vint(); // whether it leads to a folder
  const targetLength = cursor.vint();
  if (targetLength > MAX_RAR_NAME_BYTES) throw new FormatError("The target of a RAR link is too long.");
  return { kind: RAR5_LINKS[type] ?? "link", target: cursor.bytes(targetLength).toString("utf8") };
}

function parseRar5Extra(extra) {
  let encrypted = false;
  let mtime = null;
  let redirection = null;
  let offset = 0;
  let count = 0;
  while (offset < extra.length) {
    count += 1;
    if (count > MAX_RAR_EXTRA_RECORDS) throw new FormatError("The RAR header has too many extra records.");
    const size = readVintAt(extra, offset, extra.length);
    const bodyStart = size.next;
    if (!Number.isSafeInteger(bodyStart + size.value) || bodyStart + size.value > extra.length) {
      throw new FormatError("A RAR extra record is cut off.");
    }
    const end = bodyStart + size.value;
    if (bodyStart < end) {
      const type = readVintAt(extra, bodyStart, end);
      const body = extra.subarray(type.next, end);
      if (type.value === 0x01) encrypted = true;
      else if (type.value === 0x03) mtime = parseRar5Time(body) ?? mtime;
      else if (type.value === 0x05) redirection = parseRar5Redirection(body);
    }
    offset = end;
  }
  return { encrypted, mtime, redirection };
}

function fileSize(low, high) {
  if (high === undefined) return low;
  const value = BigInt(low) + (BigInt(high) << 32n);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new FormatError("A RAR file size is too large.");
  return Number(value);
}

function parseRar4(reader) {
  const entries = [];
  const notes = [];
  let encryptedHeaders = false;
  let sawMain = false;
  let position = RAR4_SIGNATURE.length;
  let headerCount = 0;
  while (position < reader.size) {
    if (headerCount >= MAX_RAR_HEADERS) {
      throw new FormatError(`The RAR archive has more than ${MAX_RAR_HEADERS} headers.`);
    }
    headerCount += 1;
    if (reader.size - position < 7) throw new FormatError("A RAR header is cut off.");
    const common = reader.bytes(position, 7);
    const storedCrc = common.readUInt16LE(0);
    const type = common[2];
    const flags = common.readUInt16LE(3);
    const headerSize = common.readUInt16LE(5);
    if (headerSize < 7 || headerSize > reader.size - position) {
      throw new FormatError("A RAR header size is not valid.");
    }
    const header = headerSize === 7 ? common : reader.bytes(position, headerSize);
    if ((crc32(header.subarray(2)) & 0xFFFF) !== storedCrc) {
      throw new FormatError("A RAR header CRC does not match.");
    }

    if (type === RAR4_FILE) {
      if (headerSize < 32) throw new FormatError("A RAR file header is too short.");
      if (entries.length >= MAX_ENTRIES) {
        notes.push(`The archive lists more than ${MAX_ENTRIES} entries; only the first ${MAX_ENTRIES} are listed.`);
        break;
      }
      const packLow = header.readUInt32LE(7);
      const unpackedLow = header.readUInt32LE(11);
      const fileCrc = header.readUInt32LE(16);
      const dosTime = header.readUInt32LE(20);
      const methodByte = header[25];
      const nameSize = header.readUInt16LE(26);
      let bodyOffset = 32;
      let packSize = packLow;
      let unpackedSize = unpackedLow;
      if ((flags & RAR4_LARGE) !== 0) {
        if (headerSize < 40) throw new FormatError("A RAR file header is too short.");
        packSize = fileSize(packLow, header.readUInt32LE(32));
        unpackedSize = fileSize(unpackedLow, header.readUInt32LE(36));
        bodyOffset = 40;
      }
      if (bodyOffset + nameSize > headerSize) throw new FormatError("A RAR file name is cut off.");
      const nameBytes = header.subarray(bodyOffset, bodyOffset + nameSize);
      const dataOffset = position + headerSize;
      if (!Number.isSafeInteger(dataOffset + packSize) || !reader.has(dataOffset, packSize)) {
        throw new FormatError("The RAR file data is cut off.");
      }
      const isDirectory = (flags & RAR4_DIRECTORY_MASK) === RAR4_DIRECTORY;
      entries.push({
        name: rar4Name(nameBytes, flags),
        size: unpackedSize,
        dataSize: packSize,
        dataOffset,
        mtime: dosTimeToMilliseconds(dosTime),
        isDirectory,
        encrypted: (flags & RAR4_PASSWORD) !== 0,
        method: rar4Method(methodByte),
        split: (flags & 0x0003) !== 0,
        crc: fileCrc,
      });
      position = dataOffset + packSize;
      continue;
    }

    if (type === RAR4_MAIN) {
      sawMain = true;
      if (headerSize < 13) throw new FormatError("A RAR main header is too short.");
      if ((flags & RAR4_MHD_VOLUME) !== 0) notes.push(MULTI_VOLUME_NOTE);
      if ((flags & RAR4_MHD_PASSWORD) !== 0) {
        encryptedHeaders = true;
        notes.push(ENCRYPTED_HEADERS_NOTE);
        break;
      }
    }

    if (type === RAR4_END) break;

    let addSize = 0;
    if ((flags & RAR4_LONG_BLOCK) !== 0) {
      if (headerSize < 11) throw new FormatError("A RAR long header is too short.");
      addSize = header.readUInt32LE(7);
    }
    if (!reader.has(position + headerSize, addSize)) throw new FormatError("A RAR block is cut off.");
    position += headerSize + addSize;
  }
  if (!sawMain && !encryptedHeaders) throw new FormatError("The RAR archive has no main header.");
  return { version: "RAR4", entries, notes, encryptedHeaders };
}

function parseRar5(reader) {
  const entries = [];
  const notes = [];
  let encryptedHeaders = false;
  let sawMain = false;
  let position = RAR5_SIGNATURE.length;
  let headerCount = 0;
  while (position < reader.size) {
    if (headerCount >= MAX_RAR_HEADERS) {
      throw new FormatError(`The RAR archive has more than ${MAX_RAR_HEADERS} headers.`);
    }
    headerCount += 1;
    if (reader.size - position < 5) throw new FormatError("A RAR header is cut off.");
    const window = reader.bytes(position, Math.min(16, reader.size - position));
    const storedCrc = window.readUInt32LE(0);
    const sizeField = readVintAt(window, 4, window.length);
    const headerSize = sizeField.value;
    if (headerSize > MAX_RAR_HEADER_BYTES) {
      throw new FormatError(`A RAR header is over the limit of ${formatSize(MAX_RAR_HEADER_BYTES)}.`);
    }
    const sizeLength = sizeField.next - 4;
    const headerDataStart = position + 4 + sizeLength;
    if (!Number.isSafeInteger(headerDataStart + headerSize) || headerDataStart + headerSize > reader.size) {
      throw new FormatError("A RAR header is cut off.");
    }
    const headerBytes = reader.bytes(headerDataStart, headerSize);
    const covered = Buffer.concat([window.subarray(4, 4 + sizeLength), headerBytes]);
    if (crc32(covered) !== storedCrc) throw new FormatError("A RAR header CRC does not match.");

    const cursor = new RarCursor(headerBytes);
    const type = cursor.vint();
    const flags = cursor.vint();
    let extraSize = 0;
    let dataSize = 0;
    if ((flags & 0x0001) !== 0) extraSize = cursor.vint();
    if ((flags & 0x0002) !== 0) dataSize = cursor.vint();
    if (extraSize > headerSize || extraSize > MAX_RAR_HEADER_BYTES) {
      throw new FormatError("A RAR header extra area is not valid.");
    }
    const dataOffset = headerDataStart + headerSize;
    if (!Number.isSafeInteger(dataOffset + dataSize) || dataOffset + dataSize > reader.size) {
      throw new FormatError("The RAR file data is cut off.");
    }

    if (type === 1) {
      sawMain = true;
      const archiveFlags = cursor.vint();
      if ((archiveFlags & 0x0002) !== 0) cursor.vint();
      if ((archiveFlags & 0x0001) !== 0) notes.push(MULTI_VOLUME_NOTE);
    }
    if (type === 4) {
      encryptedHeaders = true;
      notes.push(ENCRYPTED_HEADERS_NOTE);
      break;
    }
    if (type === 5) break;
    if (type === 2 || type === 3) {
      const fileFlags = cursor.vint();
      const unknownSize = (fileFlags & RAR5_FILE_UNKNOWN_SIZE) !== 0;
      const unpackedSize = unknownSize ? cursor.skipVint() : cursor.vint();
      cursor.vint();
      let mtime = null;
      if ((fileFlags & 0x0002) !== 0) mtime = cursor.u32le() * 1000;
      let dataCrc = null;
      if ((fileFlags & 0x0004) !== 0) dataCrc = cursor.u32le();
      const compressionInfo = cursor.vint();
      const method = (compressionInfo & 0x0380) >>> 7;
      cursor.vint();
      const nameLength = cursor.vint();
      if (nameLength > MAX_RAR_NAME_BYTES) throw new FormatError("A RAR file name is too long.");
      const nameBytes = cursor.bytes(nameLength);
      const name = nameBytes.toString("utf8");
      const extraStart = headerSize - extraSize;
      if (cursor.offset > extraStart) throw new FormatError("A RAR header extra area is damaged.");
      let encrypted = false;
      let extraMtime = null;
      let redirection = null;
      if (extraSize > 0) {
        const extra = parseRar5Extra(headerBytes.subarray(extraStart, headerBytes.length));
        encrypted = extra.encrypted;
        extraMtime = extra.mtime;
        redirection = extra.redirection;
      }
      if (extraMtime !== null) mtime = extraMtime;
      if (type === 2) {
        if (entries.length >= MAX_ENTRIES) {
          notes.push(`The archive lists more than ${MAX_ENTRIES} entries; only the first ${MAX_ENTRIES} are listed.`);
          break;
        }
        const isDirectory = (fileFlags & 0x0001) !== 0;
        const split = (flags & 0x0018) !== 0;
        const size = unknownSize
          ? (isDirectory ? 0 : method === 0 && !encrypted && !split ? dataSize : null)
          : unpackedSize;
        entries.push({
          name,
          size,
          dataSize,
          dataOffset,
          mtime,
          isDirectory,
          encrypted,
          method,
          split,
          crc: dataCrc,
          unknownSize,
          redirection,
        });
      }
    }
    position = dataOffset + dataSize;
  }
  if (!sawMain && !encryptedHeaders) throw new FormatError("The RAR archive has no main header.");
  return { version: "RAR5", entries, notes, encryptedHeaders };
}

function readArchive(reader) {
  if (reader.size < RAR4_SIGNATURE.length) throw new FormatError("The file is too short to be a RAR archive.");
  if (reader.startsWith(RAR5_SIGNATURE)) return parseRar5(reader);
  if (reader.startsWith(RAR4_SIGNATURE)) return parseRar4(reader);
  throw new FormatError("This is not a RAR archive.");
}

function describeEntry(entry) {
  let name = cleanName(entry.name);
  if (entry.isDirectory && !name.endsWith("/")) name += "/";
  if (entry.redirection) name += ` -> ${cleanName(entry.redirection.target)}`;
  const marks = [];
  if (entry.redirection) marks.push(entry.redirection.kind);
  if (entry.encrypted) marks.push("encrypted");
  if (!entry.isDirectory && !entry.redirection) marks.push(entry.method === 0 ? "stored" : `method ${entry.method}`);
  if (entry.split) marks.push("split");
  const date = formatDate(entry.mtime);
  return `${name}  ${formatSize(entry.size)}  ${date}${marks.length > 0 ? `  (${marks.join(", ")})` : ""}`;
}

export const rarParser = {
  id: "rar",
  title: "RAR archive",
  extensions: [".rar", ".cbr"],

  matches(reader) {
    return safeMatch(() => reader.startsWith(RAR5_SIGNATURE) || reader.startsWith(RAR4_SIGNATURE));
  },

  inspect(reader, options) {
    const archive = readArchive(reader);
    if (archive.encryptedHeaders) {
      return {
        facts: [["Encryption", "header encrypted"]],
        lists: [],
        notes: archive.notes,
      };
    }
    const notes = [...archive.notes];
    if (archive.entries.some((entry) => entry.encrypted)) notes.push(ENCRYPTED_FILE_NOTE);
    if (archive.entries.some((entry) => !entry.isDirectory && entry.method !== 0 && !entry.encrypted)) notes.push(PACKED_NOTE);
    if (archive.entries.some((entry) => entry.split)) {
      notes.push("Some files continue across volumes in this multi-volume set.");
    }
    return {
      facts: [["Format", archive.version], ["Entries", String(archive.entries.length)]],
      lists: [pageOf("Files", archive.entries, options, describeEntry)],
      notes,
    };
  },

  openEntry(reader, entryName) {
    const archive = readArchive(reader);
    if (archive.encryptedHeaders) {
      throw new FormatError("The archive headers are encrypted and need the password.");
    }
    const entry = findEntry(archive.entries, entryName, (item) => item.name);
    if (entry.isDirectory) throw new FormatError("The entry is a folder, not a file.");
    if (entry.redirection) {
      throw new FormatError(`The entry is only a ${entry.redirection.kind} without content of its own. It leads to ${cleanName(entry.redirection.target)}`);
    }
    if (entry.encrypted) throw new FormatError("The file is encrypted and needs the password.");
    if (entry.method !== 0) throw new FormatError("The file uses RAR packing, which cannot be read.");
    if (entry.split) throw new FormatError("The file is split across volumes and cannot be read from this volume alone.");
    if (entry.size > MAX_ENTRY_BYTES || entry.dataSize > MAX_ENTRY_BYTES) {
      throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    }
    if (entry.dataSize < entry.size) {
      throw new FormatError("The stored file data is cut off.");
    }
    if (entry.dataSize > entry.size) {
      throw new FormatError("The packed and unpacked sizes of the stored file do not match.");
    }
    if (!reader.has(entry.dataOffset, entry.size)) {
      throw new FormatError("The stored file data is cut off.");
    }
    const data = reader.bytes(entry.dataOffset, entry.size);
    if (entry.crc !== null && entry.crc !== undefined && crc32(data) !== entry.crc) {
      throw new FormatError("The CRC of the stored file does not match; the file data is damaged.");
    }
    return { reader: bufferReader(data) };
  },
};
