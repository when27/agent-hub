// gzip files: header with the original name, bounded unpacking and a tar listing when the content is a tar.
import { FormatError, bufferReader } from "../reader.js";
import { MAX_ENTRY_BYTES, entryKey, formatSize, inflateBounded, pageOf, safeMatch } from "../format.js";
import { describeTarEntry, openTarEntry, readTarEntries } from "./tar.js";

const INSPECT_UNPACK_BYTES = 32 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_NAME_BYTES = 4096;

function parseHeader(reader) {
  if (reader.size < 18) throw new FormatError("The gzip file is too short.");
  if (!reader.startsWith([0x1f, 0x8b])) throw new FormatError("This is not a gzip file.");
  if (reader.u8(2) !== 8) throw new FormatError("The gzip compression method is not supported.");
  const flags = reader.u8(3);
  if ((flags & 0xe0) !== 0) throw new FormatError("The gzip header has reserved flags set.");
  let offset = 10;
  if (flags & 0x04) {
    if (!reader.has(offset, 2)) throw new FormatError("The gzip header is cut off.");
    const extraLength = reader.u16(offset);
    offset += 2 + extraLength;
  }
  let originalName = "";
  if (flags & 0x08) {
    const name = reader.cString(offset, MAX_NAME_BYTES, "latin1");
    originalName = name.text;
    offset = name.next;
  }
  if (flags & 0x10) {
    const comment = reader.cString(offset, MAX_NAME_BYTES, "latin1");
    offset = comment.next;
  }
  if (flags & 0x02) offset += 2;
  if (!reader.has(offset, 8)) throw new FormatError("The gzip header or trailer is cut off.");
  return { originalName, isize: reader.u32(reader.size - 4) };
}

/** The whole content. A gzip file can be several joined ones, whose contents follow each other. */
function unpack(reader, maxBytes) {
  if (reader.size > MAX_COMPRESSED_BYTES) throw new FormatError(`The compressed file is over ${formatSize(MAX_COMPRESSED_BYTES)} and was not unpacked.`);
  const parts = [];
  for (let position = 0; position < reader.size; position += READ_CHUNK_BYTES) {
    parts.push(reader.bytes(position, Math.min(READ_CHUNK_BYTES, reader.size - position)));
  }
  return inflateBounded(Buffer.concat(parts), { gzip: true, maxBytes });
}

function looksLikeTar(buffer) {
  return buffer.length >= 512 && buffer.toString("latin1", 257, 262) === "ustar";
}

export const gzipParser = {
  id: "gzip",
  title: "gzip file",
  extensions: [".gz", ".tgz"],

  matches(reader) {
    return safeMatch(() => reader.startsWith([0x1f, 0x8b]) && reader.size >= 18);
  },

  inspect(reader, options) {
    const header = parseHeader(reader);
    const facts = [
      ["Format", "gzip"],
      ["Original name", header.originalName || "(not stored)"],
      ["Unpacked size", formatSize(header.isize)],
    ];
    const notes = [];
    let unpacked = null;
    if (reader.size > MAX_COMPRESSED_BYTES) {
      notes.push(`The compressed file is over ${formatSize(MAX_COMPRESSED_BYTES)}; it was not unpacked.`);
    } else {
      try {
        unpacked = unpack(reader, INSPECT_UNPACK_BYTES);
        facts[2] = ["Unpacked size", formatSize(unpacked.length)];
      } catch (error) {
        if (error instanceof FormatError && error.message.startsWith("The unpacked file is over the limit")) {
          notes.push(`The unpacked content is larger than ${formatSize(INSPECT_UNPACK_BYTES)} and is not listed.`);
        } else {
          throw error;
        }
      }
    }
    if (unpacked && looksLikeTar(unpacked)) {
      const { entries, notes: tarNotes } = readTarEntries(bufferReader(unpacked));
      notes.push(...tarNotes);
      facts.push(["Content", "tar archive"]);
      facts.push(["Files", String(entries.length)]);
      return {
        facts,
        lists: [pageOf("Files", entries, options, describeTarEntry)],
        notes,
      };
    }
    return { facts, lists: [], notes };
  },

  openEntry(reader, entryName) {
    const unpacked = unpack(reader, INSPECT_UNPACK_BYTES);
    if (looksLikeTar(unpacked)) {
      const tarReader = bufferReader(unpacked);
      const { entries } = readTarEntries(tarReader);
      return openTarEntry(entries, tarReader, entryName);
    }
    if (entryKey(entryName) !== "content") {
      throw new FormatError("This is a plain gzip file; use \"content\" as the entry name.");
    }
    if (unpacked.length > MAX_ENTRY_BYTES) {
      throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    }
    return { reader: bufferReader(unpacked) };
  },
};
