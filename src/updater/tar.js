// A small tar writer and reader. It covers only what the release files need: regular files and folders.
const BLOCK = 512;

function writeHeaderField(header, offset, length, value) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new Error("Tar header field is too long.");
  bytes.copy(header, offset);
}

function writeOctalField(header, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  header.write(text + "\0", offset, length, "ascii");
}

/** The sum of all header bytes, with the checksum field itself counted as spaces. */
function headerChecksum(header) {
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : header[index];
  return sum;
}

function splitName(fullName) {
  if (Buffer.byteLength(fullName, "utf8") <= 100) return { name: fullName, prefix: "" };
  for (let index = fullName.length - 1; index > 0; index--) {
    if (fullName[index] !== "/") continue;
    const prefix = fullName.slice(0, index);
    const name = fullName.slice(index + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) return { name, prefix };
  }
  throw new Error("Tar path is too long: " + fullName);
}

function tarHeader(entry, mtime) {
  const header = Buffer.alloc(BLOCK, 0);
  const { name, prefix } = splitName(entry.name);
  writeHeaderField(header, 0, 100, name);
  writeOctalField(header, 100, 8, entry.mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, entry.data.length);
  writeOctalField(header, 136, 12, mtime);
  header.write(entry.type, 156, 1, "ascii");
  writeHeaderField(header, 257, 6, "ustar\0");
  writeHeaderField(header, 263, 2, "00");
  if (prefix) writeHeaderField(header, 345, 155, prefix);
  header.write(headerChecksum(header).toString(8).padStart(6, "0").slice(-6) + "\0 ", 148, 8, "ascii");
  return header;
}

/** Entries are { name, mode, type: "0" file or "5" folder, data }. */
export function buildTar(entries, mtime = Math.floor(Date.now() / 1000)) {
  const chunks = [];
  for (const entry of entries) {
    chunks.push(tarHeader(entry, mtime));
    if (entry.data.length === 0) continue;
    chunks.push(entry.data);
    const remainder = entry.data.length % BLOCK;
    if (remainder !== 0) chunks.push(Buffer.alloc(BLOCK - remainder));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

function readText(header, offset, length) {
  const field = header.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? length : end).toString("utf8");
}

function readOctal(header, offset, length) {
  const text = readText(header, offset, length).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error("The archive is damaged.");
  return parseInt(text, 8);
}

/**
 * Read a flat archive whose entries must all be regular files named in `allowedNames`, each at most once.
 * Anything else (folders, links, other names, damaged headers) is refused, so nothing can land elsewhere.
 * Returns a Map of name to contents.
 */
export function readFlatTar(bytes, allowedNames) {
  const allowed = new Set(allowedNames);
  const files = new Map();
  let offset = 0;
  while (true) {
    const header = bytes.subarray(offset, offset + BLOCK);
    if (header.length < BLOCK) throw new Error("The archive is damaged.");
    if (header.every((byte) => byte === 0)) return files;
    if (readOctal(header, 148, 8) !== headerChecksum(header)) throw new Error("The archive is damaged.");
    const name = readText(header, 0, 100);
    const isFile = header[156] === 0x30; // "0"
    if (!isFile || readText(header, 345, 155) !== "" || !allowed.has(name) || files.has(name))
      throw new Error("The archive has an unexpected entry.");
    const size = readOctal(header, 124, 12);
    const start = offset + BLOCK;
    if (size > bytes.length - start) throw new Error("The archive is damaged.");
    files.set(name, bytes.subarray(start, start + size));
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
  }
}
