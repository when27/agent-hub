import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { fontParser } from "./font.js";

function buildSfnt(flavor = "00010000", { platform = 3, nameBytes = null } = {}) {
  const bytes = nameBytes ?? Buffer.from("Test Font", "utf16le").swap16();
  const nameLength = 18 + bytes.length;
  const maxpOffset = 44;
  const nameOffset = maxpOffset + 6;
  const buffer = Buffer.alloc(nameOffset + nameLength);
  if (flavor === "OTTO") buffer.write("OTTO", 0, "latin1");
  else buffer.writeUInt32BE(0x00010000, 0);
  buffer.writeUInt16BE(2, 4);
  buffer.write("maxp", 12, "latin1");
  buffer.writeUInt32BE(maxpOffset, 20);
  buffer.writeUInt32BE(6, 24);
  buffer.write("name", 28, "latin1");
  buffer.writeUInt32BE(nameOffset, 36);
  buffer.writeUInt32BE(nameLength, 40);
  buffer.writeUInt32BE(0x00010000, maxpOffset);
  buffer.writeUInt16BE(7, maxpOffset + 4);
  buffer.writeUInt16BE(0, nameOffset);
  buffer.writeUInt16BE(1, nameOffset + 2);
  buffer.writeUInt16BE(18, nameOffset + 4);
  buffer.writeUInt16BE(platform, nameOffset + 6);
  buffer.writeUInt16BE(platform === 3 ? 1 : 0, nameOffset + 8);
  buffer.writeUInt16BE(platform === 3 ? 0x0409 : 0, nameOffset + 10);
  buffer.writeUInt16BE(1, nameOffset + 12);
  buffer.writeUInt16BE(bytes.length, nameOffset + 14);
  buffer.writeUInt16BE(0, nameOffset + 16);
  bytes.copy(buffer, nameOffset + 18);
  return buffer;
}

function buildWoff(glyphs = 12) {
  const buffer = Buffer.alloc(70);
  buffer.write("wOFF", 0, "latin1");
  buffer.writeUInt32BE(0x00010000, 4);
  buffer.writeUInt32BE(70, 8);
  buffer.writeUInt16BE(1, 12);
  buffer.writeUInt32BE(70, 16);
  buffer.write("maxp", 44, "latin1");
  buffer.writeUInt32BE(64, 48);
  buffer.writeUInt32BE(6, 52);
  buffer.writeUInt32BE(6, 56);
  buffer.writeUInt32BE(0x00010000, 64);
  buffer.writeUInt16BE(glyphs, 68);
  return buffer;
}

function buildWoff2() {
  const buffer = Buffer.alloc(48);
  buffer.write("wOF2", 0, "latin1");
  buffer.writeUInt32BE(0x00010000, 4);
  buffer.writeUInt16BE(1, 12);
  return buffer;
}

test("reads TTF/OTF family name and glyph count from name and maxp", () => {
  const ttf = buildSfnt();
  assert.equal(fontParser.matches(bufferReader(ttf), "a.ttf"), true);
  const report = fontParser.inspect(bufferReader(ttf), { name: "a.ttf", offset: 0, limit: 5 });
  const facts = new Map(report.facts);
  assert.equal(facts.get("Format"), "TrueType");
  assert.equal(facts.get("Tables"), "2");
  assert.equal(facts.get("Family"), "Test Font");
  assert.equal(facts.get("Glyphs"), "7");
  const otf = buildSfnt("OTTO");
  const otfFacts = new Map(fontParser.inspect(bufferReader(otf), { name: "a.otf", offset: 0, limit: 5 }).facts);
  assert.equal(otfFacts.get("Format"), "OpenType (CFF)");
  assert.equal(otfFacts.get("Family"), "Test Font");
});

test("reads WOFF glyph count and WOFF2 header", () => {
  const woff = buildWoff();
  assert.equal(fontParser.matches(bufferReader(woff), "a.woff"), true);
  const woffFacts = new Map(fontParser.inspect(bufferReader(woff), { name: "a.woff", offset: 0, limit: 5 }).facts);
  assert.equal(woffFacts.get("Format"), "WOFF");
  assert.equal(woffFacts.get("Glyphs"), "12");
  const woff2 = buildWoff2();
  assert.equal(fontParser.matches(bufferReader(woff2), "a.woff2"), true);
  const report = fontParser.inspect(bufferReader(woff2), { name: "a.woff2", offset: 0, limit: 5 });
  const facts = new Map(report.facts);
  assert.equal(facts.get("Format"), "WOFF2");
  assert.equal(facts.get("Tables"), "1");
  assert.equal(report.notes.length, 1);
});

test("refuses damaged fonts and unknown data", () => {
  assert.equal(fontParser.matches(bufferReader(Buffer.from("plain text")), "a.ttf"), false);
  assert.throws(() => fontParser.inspect(bufferReader(Buffer.from("OTTO")), { name: "a.otf", offset: 0, limit: 5 }), FormatError);
  const broken = buildSfnt();
  broken.writeUInt32BE(100000, 20);
  assert.throws(() => fontParser.inspect(bufferReader(broken), { name: "a.ttf", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => fontParser.inspect(bufferReader(buildWoff().subarray(0, 20)), { name: "a.woff", offset: 0, limit: 5 }), FormatError);
});

test("font matching needs a real font header, not only the magic word", () => {
  for (const magic of ["OTTO", "wOFF", "wOF2", "ttcf"]) {
    assert.equal(fontParser.matches(bufferReader(Buffer.from(`${magic}MAN EMPIRE `.repeat(8), "latin1")), "a.ttf"), false, magic);
  }
  assert.equal(fontParser.matches(bufferReader(Buffer.from("OTTO")), "a.otf"), false);
  assert.equal(fontParser.matches(bufferReader(buildWoff().subarray(0, 20)), "a.woff"), false);
  const damagedOtf = buildSfnt("OTTO");
  damagedOtf.writeUInt32BE(100000, 20);
  assert.equal(fontParser.matches(bufferReader(damagedOtf), "a.otf"), true);
  const damagedWoff = buildWoff();
  damagedWoff.writeUInt32BE(5000, 48);
  assert.equal(fontParser.matches(bufferReader(damagedWoff), "a.woff"), true);
  assert.equal(fontParser.matches(bufferReader(buildWoff2()), "a.woff2"), true);
  const damagedCollection = Buffer.alloc(20);
  damagedCollection.write("ttcf", 0, "latin1");
  damagedCollection.writeUInt32BE(1, 4);
  damagedCollection.writeUInt32BE(2, 8);
  assert.equal(fontParser.matches(bufferReader(damagedCollection), "a.ttc"), true);
});

test("platform 1 font names are read as MacRoman", () => {
  const font = buildSfnt("00010000", { platform: 1, nameBytes: Buffer.from([0x43, 0x61, 0x66, 0x8e]) });
  const facts = new Map(fontParser.inspect(bufferReader(font), { name: "a.ttf", offset: 0, limit: 5 }).facts);
  assert.equal(facts.get("Family"), "Café");
});

test("an old Access database, which starts like a TrueType font, is not taken for a font", () => {
  const database = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.from("Standard Jet DB\0"), Buffer.alloc(100)]);
  assert.equal(fontParser.matches(bufferReader(database), "old.mdb"), false);
});

test("lists the fonts of a collection, whose table offsets count from the start of the file", () => {
  const font = buildSfnt();
  const header = Buffer.alloc(20);
  header.write("ttcf");
  header.writeUInt32BE(0x00010000, 4);
  header.writeUInt32BE(2, 8);
  header.writeUInt32BE(20, 12);
  header.writeUInt32BE(20, 16);
  const moved = Buffer.from(font);
  for (let index = 0; index < moved.readUInt16BE(4); index += 1) {
    const at = 12 + index * 16 + 8;
    moved.writeUInt32BE(moved.readUInt32BE(at) + header.length, at);
  }
  const collection = Buffer.concat([header, moved]);
  assert.equal(fontParser.matches(bufferReader(collection), "a.ttc"), true);
  const report = fontParser.inspect(bufferReader(collection), { name: "a.ttc", offset: 1, limit: 5 });
  assert.equal(report.lists[0].total, 2);
  assert.match(report.lists[0].rows.join("|"), /^Test Font {2}TrueType {2}\d+ glyphs$/);
  collection.writeUInt32BE(5000, 8);
  assert.throws(() => fontParser.inspect(bufferReader(collection), { name: "a.ttc", offset: 0, limit: 5 }), FormatError);
});
