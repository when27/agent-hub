// SQLite databases: database header, sqlite_schema records and table row counts. Row content is never read.
import { FormatError } from "../reader.js";
import { pageOf, safeMatch } from "../format.js";
import { utf16beText, utf16leText } from "../../utf16.js";

export const MAX_ENTRIES = 200000;
export const MAX_PAGES_PER_TABLE = 2000;

const HEADER_MAGIC = "SQLite format 3\0";
const MAX_TREE_DEPTH = 64;
const MAX_SCHEMA_PAGES = 10000;

const ENCODINGS = new Map([[1, "UTF-8"], [2, "UTF-16le"], [3, "UTF-16be"]]);

function readVarint(buffer, offset, limit = buffer.length) {
  let value = 0;
  for (let index = 0; index < 9; index += 1) {
    if (offset + index >= limit) throw new FormatError("A database record is cut off.");
    const byte = buffer[offset + index];
    if (index === 8) return { value: value * 256 + byte, next: offset + 9 };
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: offset + index + 1 };
  }
  throw new FormatError("A database number is too long.");
}

function parseHeader(reader) {
  if (reader.size < 100) throw new FormatError("The database file is too short.");
  if (!reader.startsWith(HEADER_MAGIC)) throw new FormatError("This is not a SQLite database.");
  let pageSize = reader.u16(16, "big");
  if (pageSize === 1) pageSize = 65536;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    throw new FormatError("The database page size is damaged.");
  }
  const writeVersion = reader.u8(18);
  const readVersion = reader.u8(19);
  const reserved = reader.u8(20);
  if (reserved >= pageSize) throw new FormatError("The database reserved space is damaged.");
  const textEncoding = reader.u32(56, "big");
  if (!ENCODINGS.has(textEncoding === 0 ? 1 : textEncoding)) throw new FormatError("The database text encoding is damaged.");
  if (reader.size % pageSize !== 0) throw new FormatError("The database file ends in the middle of a page.");
  return {
    pageSize,
    usableSize: pageSize - reserved,
    writeVersion,
    readVersion,
    textEncoding: textEncoding === 0 ? 1 : textEncoding,
    userVersion: reader.u32(60, "big"),
    applicationId: reader.u32(68, "big"),
    pageCount: Math.floor(reader.size / pageSize),
  };
}

function decodeText(bytes, encoding) {
  if (encoding === 2) return utf16leText(bytes);
  if (encoding === 3) return utf16beText(bytes);
  return bytes.toString("utf8");
}

function readSigned48(bytes) {
  const value = bytes.readUIntBE(0, 6);
  return value >= 0x800000000000 ? value - 0x1000000000000 : value;
}

function readSigned24(bytes) {
  const value = bytes.readUIntBE(0, 3);
  return value >= 0x800000 ? value - 0x1000000 : value;
}

function parseRecord(record, encoding) {
  const headerSizeInfo = readVarint(record, 0);
  const headerSize = headerSizeInfo.value;
  if (!Number.isSafeInteger(headerSize) || headerSize < headerSizeInfo.next || headerSize > record.length) {
    throw new FormatError("A database record header is damaged.");
  }
  const serialTypes = [];
  let offset = headerSizeInfo.next;
  while (offset < headerSize) {
    const info = readVarint(record, offset, headerSize);
    serialTypes.push(info.value);
    offset = info.next;
  }
  let dataOffset = headerSize;
  const values = [];
  for (const serialType of serialTypes) {
    let length = 0;
    if (serialType === 1) length = 1;
    else if (serialType === 2) length = 2;
    else if (serialType === 3) length = 3;
    else if (serialType === 4) length = 4;
    else if (serialType === 5) length = 6;
    else if (serialType === 6 || serialType === 7) length = 8;
    else if (serialType >= 12) length = Math.floor((serialType - 12) / 2);
    if (dataOffset + length > record.length) throw new FormatError("A database record is cut off.");
    const slice = record.subarray(dataOffset, dataOffset + length);
    let value = null;
    if (serialType === 1) value = slice.readInt8(0);
    else if (serialType === 2) value = slice.readInt16BE(0);
    else if (serialType === 3) value = readSigned24(slice);
    else if (serialType === 4) value = slice.readInt32BE(0);
    else if (serialType === 5) value = readSigned48(slice);
    else if (serialType === 6) value = Number(slice.readBigInt64BE(0));
    else if (serialType === 7) value = slice.readDoubleBE(0);
    else if (serialType === 8) value = 0;
    else if (serialType === 9) value = 1;
    else if (serialType >= 12 && (serialType & 1) === 0) value = Buffer.from(slice);
    else if (serialType >= 13) value = decodeText(slice, encoding);
    values.push(value);
    dataOffset += length;
  }
  return values;
}

function readSchemaRecords(reader, header) {
  const records = [];
  const visited = new Set();
  const stack = [{ page: 1, depth: 0 }];
  let pages = 0;
  while (stack.length > 0) {
    const { page, depth } = stack.pop();
    if (depth > MAX_TREE_DEPTH) throw new FormatError("The database schema tree is too deep.");
    if (!Number.isInteger(page) || page < 1 || page > header.pageCount) {
      throw new FormatError("The database schema points outside the file.");
    }
    if (visited.has(page)) throw new FormatError("The database has a loop in its page tree.");
    visited.add(page);
    pages += 1;
    if (pages > MAX_SCHEMA_PAGES) throw new FormatError("The database schema tree is too large.");
    const base = page === 1 ? 100 : 0;
    const pageData = reader.bytes((page - 1) * header.pageSize, header.pageSize);
    const type = pageData[base];
    const headerSize = type === 0x05 ? 12 : 8;
    if (type !== 0x05 && type !== 0x0d) throw new FormatError("The database schema has an unexpected page type.");
    const numCells = pageData.readUInt16BE(base + 3);
    if (base + headerSize + numCells * 2 > header.usableSize) throw new FormatError("A database page header is damaged.");
    if (type === 0x05) {
      const right = pageData.readUInt32BE(base + 8);
      const children = [];
      for (let index = 0; index < numCells; index += 1) {
        const cellOffset = pageData.readUInt16BE(base + headerSize + index * 2);
        if (cellOffset + 4 > header.pageSize) throw new FormatError("A database cell pointer is damaged.");
        children.push(pageData.readUInt32BE(cellOffset));
      }
      stack.push({ page: right, depth: depth + 1 });
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push({ page: children[index], depth: depth + 1 });
      continue;
    }
    for (let index = 0; index < numCells; index += 1) {
      const cellOffset = pageData.readUInt16BE(base + headerSize + index * 2);
      if (cellOffset >= header.usableSize) throw new FormatError("A database cell pointer is damaged.");
      records.push(readLeafPayload(reader, header, pageData, cellOffset));
      if (records.length > MAX_ENTRIES) throw new FormatError("The database schema has too many entries.");
    }
  }
  return records;
}

function readLeafPayload(reader, header, pageData, cellOffset) {
  const sizeInfo = readVarint(pageData, cellOffset, header.usableSize);
  const payloadSize = sizeInfo.value;
  if (!Number.isSafeInteger(payloadSize) || payloadSize < 0 || payloadSize > reader.size) {
    throw new FormatError("A database record size is damaged.");
  }
  const rowid = readVarint(pageData, sizeInfo.next, header.usableSize);
  const payloadOffset = rowid.next;
  const usable = header.usableSize;
  const maxLocal = usable - 35;
  let local;
  if (payloadSize <= maxLocal) local = payloadSize;
  else {
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    local = minLocal + ((payloadSize - minLocal) % (usable - 4));
    if (local > maxLocal) local = minLocal;
  }
  if (payloadOffset + local + (payloadSize > local ? 4 : 0) > usable) {
    throw new FormatError("A database record is cut off.");
  }
  const parts = [Buffer.from(pageData.subarray(payloadOffset, payloadOffset + local))];
  let remaining = payloadSize - local;
  if (remaining > 0) {
    let overflowPage = pageData.readUInt32BE(payloadOffset + local);
    const visited = new Set();
    while (remaining > 0) {
      if (!Number.isInteger(overflowPage) || overflowPage < 1 || overflowPage > header.pageCount) {
        throw new FormatError("A database overflow page points outside the file.");
      }
      if (visited.has(overflowPage)) throw new FormatError("The database has a loop in its overflow pages.");
      visited.add(overflowPage);
      const page = reader.bytes((overflowPage - 1) * header.pageSize, header.pageSize);
      const take = Math.min(remaining, header.usableSize - 4);
      parts.push(Buffer.from(page.subarray(4, 4 + take)));
      remaining -= take;
      overflowPage = page.readUInt32BE(0);
    }
  }
  return Buffer.concat(parts, payloadSize);
}

function countRows(reader, header, rootPage) {
  if (!Number.isInteger(rootPage) || rootPage < 1 || rootPage > header.pageCount) {
    throw new FormatError("A database table points outside the file.");
  }
  const visited = new Set();
  const stack = [rootPage];
  let rows = 0;
  let pages = 0;
  let stopped = false;
  while (stack.length > 0) {
    if (pages >= MAX_PAGES_PER_TABLE) {
      stopped = true;
      break;
    }
    const page = stack.pop();
    if (!Number.isInteger(page) || page < 1 || page > header.pageCount) {
      throw new FormatError("A database table points outside the file.");
    }
    if (visited.has(page)) throw new FormatError("A database table has a loop in its page tree.");
    visited.add(page);
    pages += 1;
    const base = page === 1 ? 100 : 0;
    const pageOffset = (page - 1) * header.pageSize;
    const type = reader.u8(pageOffset + base);
    const numCells = reader.u16(pageOffset + base + 3, "big");
    if (type === 0x0d) {
      if (base + 8 + numCells * 2 > header.usableSize) throw new FormatError("A database page header is damaged.");
      rows += numCells;
    } else if (type === 0x05) {
      if (base + 12 + numCells * 2 > header.usableSize) throw new FormatError("A database page header is damaged.");
      const pageData = reader.bytes(pageOffset, header.pageSize);
      const children = [];
      for (let index = 0; index < numCells; index += 1) {
        const cellOffset = pageData.readUInt16BE(base + 12 + index * 2);
        if (cellOffset + 4 > header.pageSize) throw new FormatError("A database cell pointer is damaged.");
        children.push(pageData.readUInt32BE(cellOffset));
      }
      const right = pageData.readUInt32BE(base + 8);
      stack.push(right);
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
    } else {
      throw new FormatError("A database table has an unexpected page type.");
    }
  }
  return { rows, stopped };
}

function schemaEntry(values) {
  const type = typeof values[0] === "string" ? values[0] : "";
  if (type !== "table" && type !== "index" && type !== "view" && type !== "trigger") return null;
  const name = values[1] == null ? "" : String(values[1]);
  const tableName = values[2] == null ? "" : String(values[2]);
  const rootPage = typeof values[3] === "number" ? values[3] : 0;
  const sql = typeof values[4] === "string" ? values[4].replace(/\s+/g, " ").trim() : "";
  return { type, name, tableName, rootPage, sql };
}

export const sqliteParser = {
  id: "sqlite",
  title: "SQLite database",
  extensions: [".db", ".sqlite", ".sqlite3", ".db3"],

  matches(reader) {
    return safeMatch(() => reader.startsWith(HEADER_MAGIC));
  },

  inspect(reader, options) {
    const header = parseHeader(reader);
    const rawRecords = readSchemaRecords(reader, header);
    const schema = [];
    for (const record of rawRecords) {
      const entry = schemaEntry(parseRecord(record, header.textEncoding));
      if (entry) schema.push(entry);
    }
    const tables = schema.filter((entry) => entry.type === "table");
    const count = (type) => schema.filter((entry) => entry.type === type).length;
    const notes = [];
    if (header.writeVersion === 2 || header.readVersion === 2) {
      notes.push("This database uses WAL mode; a -wal file next to it could hold newer data.");
    }
    const facts = [
      ["Page size", `${header.pageSize} bytes`],
      ["Text encoding", ENCODINGS.get(header.textEncoding)],
      ["User version", String(header.userVersion)],
      ["Application ID", String(header.applicationId)],
      ["Tables", String(tables.length)],
      ["Indexes", String(count("index"))],
      ["Views", String(count("view"))],
      ["Triggers", String(count("trigger"))],
    ];
    const describeSchema = (entry) => {
      const suffix = entry.type === "index" || entry.type === "trigger" ? ` on ${entry.tableName}` : "";
      return `${entry.type}  ${entry.name}${suffix}: ${entry.sql || "(no CREATE statement)"}`;
    };
    const describeTable = (entry) => {
      if (/\bWITHOUT\s+ROWID\b/i.test(entry.sql)) return `${entry.name}  no row count (WITHOUT ROWID)`;
      if (entry.rootPage < 1) return `${entry.name}  no row count`;
      if (entry.rootPage > header.pageCount) throw new FormatError("The database file is cut off before a table.");
      const { rows, stopped } = countRows(reader, header, entry.rootPage);
      if (stopped) return `${entry.name}  more than ${rows} rows`;
      return `${entry.name}  ${rows} ${rows === 1 ? "row" : "rows"}`;
    };
    return {
      facts,
      lists: [
        // Column lists are what a reader looks for, so these rows may be longer than others.
        { ...pageOf("Schema", schema, options, describeSchema), rowChars: 1500 },
        pageOf("Tables", tables, options, describeTable),
      ],
      notes,
    };
  },
};
