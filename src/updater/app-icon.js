// The Harness Hub logo as files for the app menu of Linux and for macOS. The same drawing as
// rust/crates/harness-hub-ui/src/icon.rs, in a square of 64.
import { crc32, deflateSync } from "node:zlib";

const BLUE = [39, 83, 200, 255];
const WHITE = [246, 250, 255, 255];
const CLEAR = [0, 0, 0, 0];
// The three cards and the lines between them: left, top, right, bottom.
const CARDS_AND_LINES = [
  [8, 9, 56, 24], [8, 40, 28, 55], [36, 40, 56, 55],
  [30, 24, 34, 34], [16, 30, 48, 34], [16, 34, 20, 40], [44, 34, 48, 40],
];
// The names that Apple's format gives to PNG pictures of these sizes.
const ICNS_SIZES = [["ic07", 128], ["ic08", 256], ["ic09", 512]];

function pixel(x, y) {
  if (CARDS_AND_LINES.some(([left, top, right, bottom]) => x >= left && x < right && y >= top && y < bottom)) return WHITE;
  const dx = Math.max(Math.abs(x - 31) - 20, 0);
  const dy = Math.max(Math.abs(y - 31) - 20, 0);
  return dx * dx + dy * dy > 132 ? CLEAR : BLUE; // round corners
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return chunk;
}

export function iconPng(size) {
  const rowBytes = 1 + size * 4; // each row begins with its filter, 0 for none
  const rows = Buffer.alloc(size * rowBytes);
  const place = (index) => (index + 0.5) * 64 / size - 0.5;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) rows.set(pixel(place(x), place(y)), y * rowBytes + 1 + x * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8); // 8 bits for each of red, green, blue and transparency
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The icon file of a macOS app. */
export function iconIcns() {
  const part = (type, data) => {
    const head = Buffer.alloc(8);
    head.write(type, "latin1");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  };
  return part("icns", Buffer.concat(ICNS_SIZES.map(([type, size]) => part(type, iconPng(size)))));
}
