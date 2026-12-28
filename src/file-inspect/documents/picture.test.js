import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { pictureParser } from "./picture.js";

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  data.copy(chunk, 8);
  return chunk;
}

function buildPng() {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(64, 0);
  ihdr.writeUInt32BE(32, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(3, 0);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("acTL", actl),
    pngChunk("eXIf", Buffer.from("GPS secret location")),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildJpeg() {
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from("hidden place")]);
  const app1 = Buffer.alloc(4 + exif.length);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(exif.length + 2, 2);
  exif.copy(app1, 4);
  const sof = Buffer.alloc(4 + 15);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(200, 5);
  sof.writeUInt16BE(300, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])]);
}

function buildGif() {
  const parts = [Buffer.from("GIF89a", "latin1")];
  const screen = Buffer.alloc(7);
  screen.writeUInt16LE(100, 0);
  screen.writeUInt16LE(50, 2);
  screen[4] = 0x80; // global colour table, size 2
  parts.push(screen, Buffer.alloc(6));
  for (let frame = 0; frame < 2; frame += 1) {
    const image = Buffer.alloc(10);
    image[0] = 0x2c;
    parts.push(image, Buffer.from([0x02, 0x02, 0x44, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function buildBmp() {
  const buffer = Buffer.alloc(54);
  buffer.write("BM", 0, "latin1");
  buffer.writeUInt32LE(54, 2);
  buffer.writeUInt32LE(54, 10);
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(16, 18);
  buffer.writeInt32LE(-12, 22);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(24, 28);
  return buffer;
}

function buildWebp() {
  const chunks = [];
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x12;
  vp8x[4] = 199;
  vp8x[7] = 99;
  chunks.push(Buffer.from("VP8X", "latin1"), Buffer.alloc(4), vp8x);
  chunks[1].writeUInt32LE(10, 0);
  for (let frame = 0; frame < 2; frame += 1) {
    const header = Buffer.alloc(8);
    header.write("ANMF", 0, "latin1");
    header.writeUInt32LE(16, 4);
    chunks.push(header, Buffer.alloc(16));
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}

function buildIco() {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt16LE(0, 0);
  buffer.writeUInt16LE(1, 2);
  buffer.writeUInt16LE(1, 4);
  buffer[6] = 32;
  buffer[7] = 32;
  buffer.writeUInt16LE(1, 10);
  buffer.writeUInt16LE(32, 12);
  buffer.writeUInt32LE(10, 14);
  buffer.writeUInt32LE(22, 18);
  return buffer;
}

function buildTga() {
  const buffer = Buffer.alloc(18);
  buffer.writeUInt16LE(80, 12);
  buffer.writeUInt16LE(60, 14);
  buffer[16] = 24;
  return buffer;
}

function buildPsd() {
  const buffer = Buffer.alloc(26);
  buffer.write("8BPS", 0, "latin1");
  buffer.writeUInt16BE(1, 4);
  buffer.writeUInt16BE(3, 12);
  buffer.writeUInt32BE(400, 14);
  buffer.writeUInt32BE(300, 18);
  buffer.writeUInt16BE(8, 22);
  buffer.writeUInt16BE(3, 24);
  return buffer;
}

function factsOf(bytes, name) {
  const report = pictureParser.inspect(bufferReader(bytes), { name, offset: 0, limit: 10 });
  return { report, facts: new Map(report.facts) };
}

test("reads PNG size, colour depth, APNG frames and EXIF presence without text", () => {
  const { report, facts } = factsOf(buildPng(), "a.png");
  assert.equal(pictureParser.matches(bufferReader(buildPng()), "a.png"), true);
  assert.equal(facts.get("Size"), "64 x 32 pixels");
  assert.equal(facts.get("Color depth"), "8-bit");
  assert.equal(facts.get("Color type"), "RGBA");
  assert.equal(facts.get("Frames"), "3");
  assert.equal(facts.get("EXIF"), "has EXIF data");
  assert.equal(JSON.stringify(report).includes("GPS"), false);
  assert.equal(JSON.stringify(report).includes("secret"), false);
});

test("reads JPEG size, colour depth and hides EXIF text", () => {
  const { report, facts } = factsOf(buildJpeg(), "a.jpg");
  assert.equal(pictureParser.matches(bufferReader(buildJpeg()), "a.jpg"), true);
  assert.equal(facts.get("Size"), "300 x 200 pixels");
  assert.equal(facts.get("Color depth"), "8-bit");
  assert.equal(facts.get("Components"), "3");
  assert.equal(facts.get("EXIF"), "has EXIF data");
  assert.equal(JSON.stringify(report).includes("hidden"), false);
});

test("reads GIF frames, BMP, WebP animation, ICO, TGA and PSD", () => {
  const gif = factsOf(buildGif(), "a.gif");
  assert.equal(gif.facts.get("Size"), "100 x 50 pixels");
  assert.equal(gif.facts.get("Frames"), "2");
  assert.equal(gif.facts.get("Animated"), "yes");

  const bmp = factsOf(buildBmp(), "a.bmp");
  assert.equal(bmp.facts.get("Size"), "16 x 12 pixels");
  assert.equal(bmp.facts.get("Color depth"), "24-bit");

  const webp = factsOf(buildWebp(), "a.webp");
  assert.equal(webp.facts.get("Size"), "200 x 100 pixels");
  assert.equal(webp.facts.get("Frames"), "2");
  assert.equal(webp.facts.get("Alpha"), "yes");

  const ico = factsOf(buildIco(), "a.ico");
  assert.equal(ico.facts.get("Format"), "ICO icon");
  assert.equal(ico.facts.get("Size"), "32 x 32 pixels");
  assert.equal(ico.facts.get("Color depth"), "32-bit");

  const tga = factsOf(buildTga(), "a.tga");
  assert.equal(pictureParser.matches(bufferReader(buildTga()), "a.tga"), true);
  assert.equal(tga.facts.get("Size"), "80 x 60 pixels");
  assert.equal(tga.facts.get("Color depth"), "24-bit");

  const psd = factsOf(buildPsd(), "a.psd");
  assert.equal(psd.facts.get("Size"), "300 x 400 pixels");
  assert.equal(psd.facts.get("Color depth"), "8-bit");
  assert.equal(psd.facts.get("Color mode"), "RGB");
});

test("refuses damaged pictures and unknown data", () => {
  assert.equal(pictureParser.matches(bufferReader(Buffer.from("not a picture")), "a.png"), false);
  assert.throws(() => pictureParser.inspect(bufferReader(buildPng().subarray(0, 20)), { name: "a.png", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => pictureParser.inspect(bufferReader(buildJpeg().subarray(0, 6)), { name: "a.jpg", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => pictureParser.inspect(bufferReader(buildGif().subarray(0, 20)), { name: "a.gif", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => pictureParser.inspect(bufferReader(Buffer.from("unknown")), { name: "a.png", offset: 0, limit: 5 }), FormatError);
});
test("an uncompressed TGA texture is not taken for a Windows cursor, which starts with the same bytes", () => {
  const tga = Buffer.alloc(18 + 4 * 2 * 3);
  tga[2] = 2;
  tga.writeUInt16LE(4, 12);
  tga.writeUInt16LE(2, 14);
  tga[16] = 24;
  assert.deepEqual([...tga.subarray(0, 4)], [0, 0, 2, 0]);
  const facts = Object.fromEntries(pictureParser.inspect(bufferReader(tga), { name: "Wall.TGA", offset: 0, limit: 5 }).facts);
  assert.equal(facts.Format, "TGA image");
  assert.equal(facts.Size, "4 x 2 pixels");
  assert.equal(pictureParser.matches(bufferReader(tga), "unknown.bin"), false, "no images are listed, so it is no cursor either");
});

test("an icon with more than 256 images is judged by all of them", () => {
  const count = 300;
  const buffer = Buffer.alloc(6 + count * 16);
  buffer.writeUInt16LE(0, 0);
  buffer.writeUInt16LE(1, 2);
  buffer.writeUInt16LE(count, 4);
  for (let index = 0; index < count - 1; index += 1) {
    const at = 6 + index * 16;
    buffer[at] = 1;
    buffer[at + 1] = 1;
    buffer.writeUInt16LE(8, at + 6);
  }
  const last = 6 + (count - 1) * 16;
  buffer[last] = 0;
  buffer[last + 1] = 0;
  buffer.writeUInt16LE(32, last + 6);
  const facts = Object.fromEntries(pictureParser.inspect(bufferReader(buffer), { name: "big.ico", offset: 0, limit: 5 }).facts);
  assert.equal(facts.Images, "300");
  assert.equal(facts.Size, "256 x 256 pixels");
  assert.equal(facts["Color depth"], "32-bit");
});
