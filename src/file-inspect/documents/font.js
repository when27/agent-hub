// Font files: TTF, OTF and TTC family/glyph info, WOFF glyph count, WOFF2 header.
import { FormatError } from "../reader.js";
import { inflateBounded, pageOf, safeMatch } from "../format.js";
import { utf16beText } from "../../utf16.js";

const MAX_NAME_TABLE = 1024 * 1024;
const MAX_COMPRESSED_TABLE = 1024 * 1024;
const MAX_TABLES = 1024;
const MAX_COLLECTION_FONTS = 256;
const MAC_ROMAN = new TextDecoder("macintosh");

function sanitize(text) {
  return String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
}

function readNameTable(reader, offset, tableLength) {
  if (tableLength < 6 || tableLength > MAX_NAME_TABLE) return null;
  const format = reader.u16(offset, "big");
  if (format !== 0 && format !== 1) return null;
  const count = reader.u16(offset + 2, "big");
  const stringOffset = reader.u16(offset + 4, "big");
  if (count > 4096 || 6 + count * 12 > tableLength) throw new FormatError("The font name table is damaged.");
  const candidates = [];
  for (let index = 0; index < count; index += 1) {
    const at = offset + 6 + index * 12;
    const platform = reader.u16(at, "big");
    const language = reader.u16(at + 4, "big");
    const nameId = reader.u16(at + 6, "big");
    const length = reader.u16(at + 8, "big");
    const stringRelative = reader.u16(at + 10, "big");
    if (nameId !== 1) continue;
    const relative = stringOffset + stringRelative;
    if (relative + length > tableLength || length > 4096) continue;
    const start = offset + relative;
    if (!reader.has(start, length)) continue;
    const bytes = reader.bytes(start, length);
    let text;
    if (platform === 0 || platform === 3) {
      text = utf16beText(bytes);
    } else if (platform === 1) {
      text = MAC_ROMAN.decode(bytes);
    } else {
      text = bytes.toString("latin1");
    }
    const score = platform === 3 && (language === 0x0409 || language === 0) ? 3 : platform === 3 ? 2 : platform === 0 ? 1 : 0;
    candidates.push({ score, text: sanitize(text) });
  }
  candidates.sort((a, b) => b.score - a.score);
  const found = candidates.find((candidate) => candidate.text.trim() !== "");
  return found ? found.text : null;
}

/** One font whose table directory starts at `start`. Table offsets count from the start of the file, also in a collection. */
function readSfnt(reader, start = 0) {
  if (!reader.has(start, 12)) throw new FormatError("The font file is too short.");
  const numTables = reader.u16(start + 4, "big");
  if (numTables === 0 || numTables > MAX_TABLES || !reader.has(start + 12, numTables * 16)) {
    throw new FormatError("The font table directory is damaged.");
  }
  const tables = new Map();
  for (let index = 0; index < numTables; index += 1) {
    const at = start + 12 + index * 16;
    const tag = reader.bytes(at, 4).toString("latin1");
    const offset = reader.u32(at + 8, "big");
    const length = reader.u32(at + 12, "big");
    if (!reader.has(offset, length)) throw new FormatError("A font table lies outside the file.");
    tables.set(tag, { offset, length });
  }
  let glyphs = null;
  let family = null;
  if (tables.has("maxp")) {
    const table = tables.get("maxp");
    if (table.length >= 6) glyphs = reader.u16(table.offset + 4, "big");
  }
  if (tables.has("name")) {
    const table = tables.get("name");
    family = readNameTable(reader, table.offset, table.length);
  }
  return {
    format: reader.startsWith("OTTO", start) ? "OpenType (CFF)" : "TrueType",
    tables: numTables,
    family: family || "(not found)",
    glyphs: glyphs === null ? "unknown" : String(glyphs),
  };
}

function parseSfnt(reader) {
  const font = readSfnt(reader);
  return { facts: [["Format", font.format], ["Tables", String(font.tables)], ["Family", font.family], ["Glyphs", font.glyphs]], lists: [], notes: [] };
}

function parseCollection(reader, options) {
  const count = reader.u32(8, "big");
  if (count === 0 || count > MAX_COLLECTION_FONTS || !reader.has(12, count * 4)) throw new FormatError("The font collection header is damaged.");
  const starts = Array.from({ length: count }, (_, index) => reader.u32(12 + index * 4, "big"));
  const describe = (start) => {
    const font = readSfnt(reader, start);
    return `${font.family}  ${font.format}  ${font.glyphs} glyphs`;
  };
  return { facts: [["Format", "Font collection"], ["Fonts", String(count)]], lists: [pageOf("Fonts", starts, options, describe)], notes: [] };
}

function parseWoff(reader) {
  if (reader.size < 44) throw new FormatError("The WOFF file is too short.");
  const flavor = reader.u32(4, "big");
  const numTables = reader.u16(12, "big");
  if (numTables === 0 || numTables > MAX_TABLES || 44 + numTables * 20 > reader.size) {
    throw new FormatError("The WOFF table directory is damaged.");
  }
  let glyphs = null;
  for (let index = 0; index < numTables; index += 1) {
    const at = 44 + index * 20;
    const tag = reader.bytes(at, 4).toString("latin1");
    if (tag !== "maxp") continue;
    const offset = reader.u32(at + 4, "big");
    const compLength = reader.u32(at + 8, "big");
    const origLength = reader.u32(at + 12, "big");
    if (!reader.has(offset, compLength)) throw new FormatError("A WOFF table lies outside the file.");
    if (origLength < 6 || origLength > MAX_COMPRESSED_TABLE) break;
    let data;
    if (compLength < origLength) {
      data = inflateBounded(reader.bytes(offset, compLength), { maxBytes: origLength });
    } else {
      data = reader.bytes(offset, Math.min(compLength, origLength));
    }
    if (data.length >= 6) glyphs = data.readUInt16BE(4);
    break;
  }
  const flavorName = flavor === 0x00010000 ? "TrueType" : flavor === 0x4f54544f ? "OpenType (CFF)" : `0x${flavor.toString(16)}`;
  const facts = [
    ["Format", "WOFF"],
    ["Flavor", flavorName],
    ["Tables", String(numTables)],
  ];
  if (glyphs !== null) facts.push(["Glyphs", String(glyphs)]);
  return { facts, lists: [], notes: [] };
}

function parseWoff2(reader) {
  if (reader.size < 48) throw new FormatError("The WOFF2 file is too short.");
  const flavor = reader.u32(4, "big");
  const numTables = reader.u16(12, "big");
  const flavorName = flavor === 0x00010000 ? "TrueType" : flavor === 0x4f54544f ? "OpenType (CFF)" : `0x${flavor.toString(16)}`;
  return {
    facts: [
      ["Format", "WOFF2"],
      ["Flavor", flavorName],
      ["Tables", String(numTables)],
    ],
    lists: [],
    notes: ["WOFF2 tables are compressed, so the glyph count and family name are not read."],
  };
}

export const fontParser = {
  id: "font",
  title: "Font file",
  extensions: [".ttf", ".otf", ".ttc", ".otc", ".woff", ".woff2"],

  matches(reader) {
    return safeMatch(() => {
      const plausible = (tables) => tables > 0 && tables <= MAX_TABLES;
      if (reader.startsWith("OTTO")) return reader.size >= 12 && plausible(reader.u16(4, "big"));
      if (reader.startsWith("wOFF")) return reader.size >= 44 && plausible(reader.u16(12, "big"));
      if (reader.startsWith("wOF2")) return reader.size >= 48 && plausible(reader.u16(12, "big"));
      if (reader.startsWith("ttcf")) {
        if (reader.size < 12) return false;
        const count = reader.u32(8, "big");
        return count > 0 && count <= MAX_COLLECTION_FONTS;
      }
      if (!reader.startsWith([0x00, 0x01, 0x00, 0x00]) && !reader.startsWith("true")) return false;
      // Other files start with these four bytes too, such as old Access databases.
      const tables = reader.u16(4, "big");
      return tables > 0 && tables <= MAX_TABLES;
    });
  },

  inspect(reader, options) {
    if (reader.startsWith([0x00, 0x01, 0x00, 0x00]) || reader.startsWith("true") || reader.startsWith("OTTO")) return parseSfnt(reader);
    if (reader.startsWith("ttcf")) return parseCollection(reader, options);
    if (reader.startsWith("wOFF")) return parseWoff(reader);
    if (reader.startsWith("wOF2")) return parseWoff2(reader);
    throw new FormatError("This font format is not supported.");
  },
};
