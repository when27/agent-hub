import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { inspectFile } from "../index.js";
import { pdfParser } from "./pdf.js";
import { extractPdfText } from "./pdf-text.js";

function bufferOf(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value), "latin1");
}

function streamBody(data, extra = "") {
  const bytes = bufferOf(data);
  return Buffer.concat([
    Buffer.from(`<< /Length ${bytes.length}${extra ? ` ${extra}` : ""} >>\nstream\n`, "latin1"),
    bytes,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

function buildClassicPdf(objects, {
  header = "%PDF-1.7",
  root = 1,
  trailerExtra = "",
  breakXref = false,
  badEntries = false,
  prevCycle = false,
  freeNums = [],
} = {}) {
  const sorted = [...objects].sort((a, b) => a.num - b.num);
  const genOf = new Map(sorted.map((item) => [item.num, item.gen ?? 0]));
  const chunks = [Buffer.from(`${header}\n`, "latin1")];
  let length = chunks[0].length;
  const offsets = new Map();
  for (const item of sorted) {
    offsets.set(item.num, length);
    const head = Buffer.from(`${item.num} ${item.gen ?? 0} obj\n`, "latin1");
    const body = bufferOf(item.body);
    const tail = Buffer.from("\nendobj\n", "latin1");
    chunks.push(head, body, tail);
    length += head.length + body.length + tail.length;
  }
  const maxNum = Math.max(0, ...sorted.map((item) => item.num));
  const xrefOffset = length;
  const lines = ["xref", `0 ${maxNum + 1}`, "0000000000 65535 f "];
  for (let num = 1; num <= maxNum; num += 1) {
    if (offsets.has(num) && !freeNums.includes(num)) {
      const offset = badEntries ? 1 : offsets.get(num);
      lines.push(`${String(offset).padStart(10, "0")} ${String(genOf.get(num) ?? 0).padStart(5, "0")} n `);
    } else {
      lines.push("0000000000 00000 f ");
    }
  }
  const prev = prevCycle ? ` /Prev ${xrefOffset}` : "";
  lines.push("trailer", `<< /Size ${maxNum + 1} /Root ${root} 0 R ${trailerExtra}${prev} >>`);
  lines.push("startxref", String(breakXref ? 0 : xrefOffset), "%%EOF");
  return Buffer.concat([...chunks, Buffer.from(lines.join("\n") + "\n", "latin1")]);
}

const DEFAULT_FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

function textPdf(content, {
  contentExtra = "",
  contentBytes = null,
  fontBody = DEFAULT_FONT,
  resources = "<< /Font << /F1 4 0 R >> >>",
  resourcesOn = "page",
  extraObjects = [],
  fontObjectNum = 4,
  trailerExtra = "",
  builder = {},
} = {}) {
  const font = fontBody;
  const pageResources = resourcesOn === "page" ? ` /Resources ${resources}` : "";
  const pagesResources = resourcesOn === "pages" ? ` /Resources ${resources}` : "";
  return buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1${pagesResources} >>` },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R${pageResources} /MediaBox [0 0 612 792] /Contents 5 0 R >>` },
    { num: fontObjectNum, body: font },
    { num: 5, body: streamBody(contentBytes ?? content, contentExtra) },
    ...extraObjects,
  ], { root: 1, trailerExtra, ...builder });
}

function inspectPdf(bytes, options = {}) {
  return pdfParser.inspect(bufferReader(bytes), { name: "doc.pdf", offset: 0, limit: 40, ...options });
}

function textRows(report) {
  return report.lists.find((list) => list.heading === "Text")?.rows ?? [];
}

function allText(report) {
  return textRows(report).join("\n");
}

function openPageText(bytes, entry) {
  const opened = pdfParser.openEntry(bufferReader(bytes), entry);
  return opened.reader.bytes(0, opened.reader.size).toString("utf8");
}

function encodeAscii85(bytes) {
  const out = [];
  for (let index = 0; index < bytes.length; index += 4) {
    const chunk = bytes.subarray(index, index + 4);
    if (chunk.length === 4 && chunk.every((byte) => byte === 0)) {
      out.push("z");
      continue;
    }
    const padded = Buffer.alloc(4);
    chunk.copy(padded);
    let value = padded.readUInt32BE(0);
    const digits = [];
    for (let digit = 0; digit < 5; digit += 1) {
      digits.push(String.fromCharCode(33 + (value % 85)));
      value = Math.floor(value / 85);
    }
    out.push(digits.reverse().join("").slice(0, chunk.length + 1));
  }
  out.push("~>");
  return Buffer.from(out.join(""), "latin1");
}

function encodeAsciiHex(bytes) {
  return Buffer.from(`${bytes.toString("hex")}>`, "latin1");
}

function encodeRunLength(bytes) {
  const out = [];
  let index = 0;
  while (index < bytes.length) {
    let run = 1;
    while (index + run < bytes.length && bytes[index + run] === bytes[index] && run < 128) run += 1;
    if (run >= 3) {
      out.push(257 - run, bytes[index]);
      index += run;
      continue;
    }
    const start = index;
    let length = 0;
    while (index < bytes.length && length < 128) {
      let nextRun = 1;
      while (index + nextRun < bytes.length && bytes[index + nextRun] === bytes[index] && nextRun < 3) nextRun += 1;
      if (nextRun >= 3 && length > 0) break;
      index += 1;
      length += 1;
    }
    out.push(length - 1);
    for (let offset = 0; offset < length; offset += 1) out.push(bytes[start + offset]);
  }
  out.push(128);
  return Buffer.from(out);
}

function encodeLzw(bytes, earlyChange = 1) {
  const chunks = [];
  let bitBuffer = 0;
  let bitCount = 0;
  const writeBits = (code, width) => {
    bitBuffer = (bitBuffer << width) | code;
    bitCount += width;
    while (bitCount >= 8) {
      bitCount -= 8;
      chunks.push((bitBuffer >> bitCount) & 0xff);
    }
    bitBuffer &= bitCount === 0 ? 0 : (1 << bitCount) - 1;
  };
  let width = 9;
  let nextCode = 258;
  const dictionary = new Map();
  for (let byte = 0; byte < 256; byte += 1) dictionary.set(String.fromCharCode(byte), byte);
  writeBits(256, width);
  let current = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    const combined = current + char;
    if (dictionary.has(combined)) {
      current = combined;
      continue;
    }
    if (current !== "") writeBits(dictionary.get(current), width);
    if (nextCode < 4096) {
      dictionary.set(combined, nextCode);
      nextCode += 1;
      if (width < 12 && nextCode + earlyChange >= (1 << width)) width += 1;
    }
    current = char;
  }
  if (current !== "") writeBits(dictionary.get(current), width);
  writeBits(257, width);
  if (bitCount > 0) chunks.push((bitBuffer << (8 - bitCount)) & 0xff);
  return Buffer.from(chunks);
}

function encodePngRows(data, columns, filterKind = 1) {
  const rowBytes = columns;
  const paddedLength = Math.ceil(data.length / rowBytes) * rowBytes;
  const padded = Buffer.alloc(paddedLength, 0x20);
  Buffer.from(data).copy(padded);
  const out = [];
  let previous = Buffer.alloc(rowBytes);
  for (let row = 0; row < padded.length; row += rowBytes) {
    const current = padded.subarray(row, row + rowBytes);
    out.push(filterKind);
    for (let index = 0; index < rowBytes; index += 1) {
      let value = current[index];
      if (filterKind === 1) value = (value - (index > 0 ? current[index - 1] : 0)) & 0xff;
      else if (filterKind === 2) value = (value - previous[index]) & 0xff;
      else if (filterKind === 3) value = (value - Math.floor(((index > 0 ? current[index - 1] : 0) + previous[index]) / 2)) & 0xff;
      out.push(value);
    }
    previous = current;
  }
  return Buffer.from(out);
}

function encodeTiffPredictor(data, columns) {
  const paddedLength = Math.ceil(data.length / columns) * columns;
  const padded = Buffer.alloc(paddedLength, 0x20);
  Buffer.from(data).copy(padded);
  const out = Buffer.from(padded);
  for (let row = 0; row < padded.length; row += columns) {
    for (let index = columns - 1; index >= 1; index -= 1) {
      out[row + index] = (padded[row + index] - padded[row + index - 1]) & 0xff;
    }
  }
  return out;
}

function textContent(marker) {
  return `BT /F1 12 Tf 72 700 Td (${marker}) Tj ET`;
}

function xrefEntry(type, field2, field3) {
  return [type & 0xff, (field2 >> 8) & 0xff, field2 & 0xff, field3 & 0xff];
}

function objectStreamData(items) {
  const offsets = [];
  let bodies = "";
  for (const item of items) {
    offsets.push(bodies.length);
    bodies += `${item.body}\n`;
  }
  const header = items.map((item, index) => `${item.num} ${offsets[index]}`).join(" ") + "\n";
  return { data: Buffer.from(header + bodies, "latin1"), first: header.length };
}

function buildXrefStreamPdf() {
  const compressed = [
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
  ];
  const objStm = objectStreamData(compressed);
  const objStmBody = streamBody(deflateSync(objStm.data), `/Type /ObjStm /N ${compressed.length} /First ${objStm.first} /Filter /FlateDecode`);
  const chunks = [Buffer.from("%PDF-1.5\n", "latin1")];
  let length = chunks[0].length;
  const addObject = (num, body) => {
    const head = Buffer.from(`${num} 0 obj\n`, "latin1");
    const bytes = bufferOf(body);
    const tail = Buffer.from("\nendobj\n", "latin1");
    const offset = length;
    chunks.push(head, bytes, tail);
    length += head.length + bytes.length + tail.length;
    return offset;
  };
  const contentOffset = addObject(5, streamBody(textContent("Object Stream Text")));
  const objStmOffset = addObject(6, objStmBody);
  const xrefOffset = length;
  const entries = [
    ...xrefEntry(0, 0, 0),
    ...compressed.flatMap((_, index) => xrefEntry(2, 6, index)),
    ...xrefEntry(1, contentOffset, 0),
    ...xrefEntry(1, objStmOffset, 0),
    ...xrefEntry(1, xrefOffset, 0),
  ];
  const xrefBytes = deflateSync(Buffer.from(entries));
  const xrefDict = `<< /Type /XRef /Size 8 /W [1 2 1] /Root 1 0 R /Filter /FlateDecode /Length ${xrefBytes.length} >>`;
  chunks.push(Buffer.concat([
    Buffer.from("7 0 obj\n", "latin1"),
    Buffer.from(xrefDict, "latin1"),
    Buffer.from("\nstream\n", "latin1"),
    xrefBytes,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  chunks.push(Buffer.from(`startxref\n${xrefOffset}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

function buildHybridPdf() {
  const objStm = objectStreamData([{ num: 4, body: DEFAULT_FONT }]);
  const objStmBody = streamBody(objStm.data, `/Type /ObjStm /N 1 /First ${objStm.first}`);
  const chunks = [Buffer.from("%PDF-1.7\n", "latin1")];
  let length = chunks[0].length;
  const offsets = new Map();
  const addObject = (num, body) => {
    const head = Buffer.from(`${num} 0 obj\n`, "latin1");
    const bytes = bufferOf(body);
    const tail = Buffer.from("\nendobj\n", "latin1");
    offsets.set(num, length);
    chunks.push(head, bytes, tail);
    length += head.length + bytes.length + tail.length;
  };
  addObject(1, "<< /Type /Catalog /Pages 2 0 R >>");
  addObject(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObject(3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>");
  addObject(5, streamBody(textContent("Hybrid Text")));
  addObject(6, objStmBody);
  const xrefStmOffset = length;
  const xrefBytes = Buffer.from(xrefEntry(2, 6, 0));
  const xrefDict = `<< /Type /XRef /Size 8 /Index [4 1] /W [1 2 1] /Length ${xrefBytes.length} >>`;
  chunks.push(Buffer.concat([
    Buffer.from("7 0 obj\n", "latin1"),
    Buffer.from(xrefDict, "latin1"),
    Buffer.from("\nstream\n", "latin1"),
    xrefBytes,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  length += chunks.at(-1).length;
  const xrefOffset = length;
  const lines = ["xref", "0 7"];
  lines.push("0000000000 65535 f ");
  for (const num of [1, 2, 3, 4, 5, 6]) {
    if (offsets.has(num)) {
      lines.push(`${String(offsets.get(num)).padStart(10, "0")} 00000 n `);
    } else {
      lines.push("0000000000 00000 f ");
    }
  }
  lines.push("trailer", `<< /Size 8 /Root 1 0 R /XRefStm ${xrefStmOffset} >>`);
  lines.push("startxref", String(xrefOffset), "%%EOF");
  chunks.push(Buffer.from(lines.join("\n") + "\n", "latin1"));
  return Buffer.concat(chunks);
}

function buildObjectStreamPdf({ data, first, count, compressed, content = textContent("Object Stream Text"), compress = false }) {
  const streamBytes = compress ? deflateSync(data) : data;
  const filter = compress ? " /Filter /FlateDecode" : "";
  const objStmBody = streamBody(streamBytes, `/Type /ObjStm /N ${count} /First ${first}${filter}`);
  const chunks = [Buffer.from("%PDF-1.5\n", "latin1")];
  let length = chunks[0].length;
  const offsets = new Map();
  const addObject = (num, body) => {
    const head = Buffer.from(`${num} 0 obj\n`, "latin1");
    const bytes = bufferOf(body);
    const tail = Buffer.from("\nendobj\n", "latin1");
    offsets.set(num, length);
    chunks.push(head, bytes, tail);
    length += head.length + bytes.length + tail.length;
  };
  addObject(1, "<< /Type /Catalog /Pages 2 0 R >>");
  addObject(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObject(3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>");
  addObject(5, streamBody(content));
  addObject(6, objStmBody);
  const xrefOffset = length;
  const maxNum = Math.max(7, ...compressed.map((item) => item.num));
  const entry = (type, field2, field3) => [
    type & 0xff, (field2 >>> 24) & 0xff, (field2 >>> 16) & 0xff, (field2 >>> 8) & 0xff, field2 & 0xff, field3 & 0xff,
  ];
  const entries = Array.from({ length: maxNum + 1 }, () => entry(0, 0, 0));
  for (const num of [1, 2, 3, 5, 7]) entries[num] = entry(1, num === 7 ? xrefOffset : offsets.get(num), 0);
  entries[6] = entry(1, offsets.get(6), 0);
  for (const item of compressed) entries[item.num] = entry(2, 6, item.index);
  const xrefBytes = deflateSync(Buffer.from(entries.flat()));
  const xrefDict = `<< /Type /XRef /Size ${maxNum + 1} /W [1 4 1] /Root 1 0 R /Filter /FlateDecode /Length ${xrefBytes.length} >>`;
  chunks.push(Buffer.concat([
    Buffer.from("7 0 obj\n", "latin1"),
    Buffer.from(xrefDict, "latin1"),
    Buffer.from("\nstream\n", "latin1"),
    xrefBytes,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  chunks.push(Buffer.from(`startxref\n${xrefOffset}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

test("classic xref table extracts page text and keeps the existing facts", () => {
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td (Hello PDF) Tj ET");
  const report = inspectPdf(bytes);
  const facts = new Map(report.facts);
  assert.equal(pdfParser.matches(bufferReader(bytes), "a.pdf"), true);
  assert.equal(facts.get("Version"), "1.7");
  assert.equal(facts.get("Encrypted"), "no");
  assert.equal(facts.get("Pages"), "1");
  assert.deepEqual(report.lists[0].rows.slice(0, 2), ["Page 1", "Hello PDF"]);
  assert.equal(report.notes.some((note) => /another tool/.test(note)), false);
  assert.equal(openPageText(bytes, "1"), "Hello PDF");
});

test("xref streams with object streams and hybrid /XRefStm extract text", () => {
  const xrefStream = buildXrefStreamPdf();
  assert.match(allText(inspectPdf(xrefStream)), /Object Stream Text/);
  assert.equal(openPageText(xrefStream, "page 1"), "Object Stream Text");
  const hybrid = buildHybridPdf();
  assert.match(allText(inspectPdf(hybrid)), /Hybrid Text/);
});

test("text order breaks lines on baseline changes and adds spaces for gaps and TJ", () => {
  const content = [
    "BT /F1 12 Tf",
    "1 0 0 1 72 700 Tm (Hello) Tj",
    "1 0 0 1 110 700 Tm (World) Tj",
    "1 0 0 1 72 686 Tm (Next) Tj",
    "1 0 0 1 72 672 Tm [(A) -20 (B) -400 (C)] TJ",
    "14 TL 1 0 0 1 72 650 Tm (Line1) Tj T* (Line2) Tj",
    "1 0 0 1 72 620 Tm (Quote) '",
    "q 2 0 0 2 0 0 cm BT /F1 12 Tf 36 300 Td (Scaled) Tj ET Q",
    "BT 1 0 0 1 72 580 Tm (After Q) Tj ET",
    "ET",
  ].join("\n");
  const report = inspectPdf(textPdf(content));
  const rows = textRows(report);
  assert.deepEqual(rows, ["Page 1", "Hello World", "Next", "AB C", "Line1", "Line2", "Quote", "Scaled", "After Q"]);
});

test("every filter decodes and chains of filters work", () => {
  const content = Buffer.from(textContent("Filtered Text"), "latin1");
  const cases = [
    ["FlateDecode", deflateSync(content)],
    ["LZWDecode", encodeLzw(content)],
    ["LZWDecode0", encodeLzw(content, 0)],
    ["ASCII85Decode", encodeAscii85(content)],
    ["ASCIIHexDecode", encodeAsciiHex(content)],
    ["RunLengthDecode", encodeRunLength(content)],
    ["chain", encodeAscii85(deflateSync(content))],
  ];
  for (const [name, encoded] of cases) {
    let extra = `/Filter /${name}`;
    if (name === "chain") extra = "/Filter [/ASCII85Decode /FlateDecode]";
    else if (name === "LZWDecode0") extra = "/Filter /LZWDecode /DecodeParms << /EarlyChange 0 >>";
    const report = inspectPdf(textPdf(null, { contentBytes: encoded, contentExtra: extra }));
    assert.match(allText(report), /Filtered Text/, name);
  }
  // A real PDF LZW stream whose dictionary crosses the 9 to 10 bit width boundary.
  const lzwBoundary = Buffer.from(
    "8009440412110c88452311c90492512c984d2713ca0512914ca8552b15cb0592d0c06232198d06a361b8e072412110c8"
    + "8452311c90492512c984d2713ca0512914ca8552b15cb0592d0c06232198d06a361b8e072412110c88452311c9049251"
    + "2c984d2713ca0512914ca8552b15cb0592d0c06232198d06a361b8e072412110c88452311c90492512c984d2713ca051"
    + "2914ca8552b15cb0592d0c06232198d06a361b8e072412110c88452311c90492512c984d2713ca0512914ca8552b15cb"
    + "0592d0c06232198d06a361b8e072412110c88452311c90492512c984d2713ca0512914ca8552b15cb0592d0c06232198"
    + "d06a361b8e072412110c88452311c90492512c984d2713ca0512914ca8552b15cb0592d0c06232198d06a361b8e07220"
    + "884218882288c2389024894258982689c278a0288a4298a82a8ac2b8b02c8b418062190661a06a1b06e1c07220884218"
    + "882288c2389024894258982689c278a0288a4298a82a8ac2b8b02c8b418062190661a06a1b06e1c072050842a0401788"
    + "c188401886c100a8330401a8601006e1a060100a832040140a63c8dc3a0d0328e8348c6100982d0ae100c8328c6378c8"
    + "328e4100e4328e0390de320ea318e8348de37052100a83504018040168641b0402a0c810050270de100e0328e4398de3"
    + "70c236040378e4100c63a8e63a0de368ca39040320c23a0c217052100a835040228a805202",
    "hex",
  );
  const boundary = inspectPdf(textPdf(null, { contentBytes: lzwBoundary, contentExtra: "/Filter /LZWDecode" }));
  assert.match(allText(boundary), /Synthetic LZW decoder reproduction/);
});

test("PNG and TIFF predictors decode rows", () => {
  const content = Buffer.from(textContent("Predictor Works"), "latin1");
  const columns = 16;
  const png = encodePngRows(content, columns, 1);
  const pngReport = inspectPdf(textPdf(null, {
    contentBytes: deflateSync(png),
    contentExtra: `/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${columns} >>`,
  }));
  assert.match(allText(pngReport), /Predictor Works/);
  const tiff = encodeTiffPredictor(content, columns);
  const tiffReport = inspectPdf(textPdf(null, {
    contentBytes: deflateSync(tiff),
    contentExtra: `/Filter /FlateDecode /DecodeParms << /Predictor 2 /Columns ${columns} >>`,
  }));
  assert.match(allText(tiffReport), /Predictor Works/);
});

test("ToUnicode CMaps decode one-byte and two-byte codes", () => {
  const cmapOne = streamBody([
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "endcodespacerange",
    "1 beginbfrange",
    "<41> <42> <0048>",
    "endbfrange",
    "1 beginbfrange",
    "<45> <46> [<006A> <006B>]",
    "endbfrange",
    "2 beginbfchar",
    "<43> <0069>",
    "<44> <0066>",
    "endbfchar",
    "endcmap",
    "end",
    "end",
  ].join("\n"));
  const one = textPdf("BT /F1 12 Tf 72 700 Td (ABCDEF) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Custom /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmapOne }],
  });
  assert.match(allText(inspectPdf(one)), /HIifjk/);

  const cmapTwo = streamBody([
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    "1 beginbfrange",
    "<004A> <004B> [<006A> <006B>]",
    "endbfrange",
    "1 beginbfrange",
    "<004C> <004D> <006C>",
    "endbfrange",
    "2 beginbfchar",
    "<0048> <0048>",
    "<0069> <0069>",
    "endbfchar",
    "endcmap",
    "end",
    "end",
  ].join("\n"));
  const two = textPdf("BT /F1 12 Tf 72 700 Td <00480069004A004B004C004D> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmapTwo }],
  });
  assert.match(allText(inspectPdf(two)), /Hijklm/);
});

test("CMaps use the first matching codespace range across code widths", () => {
  for (const [ranges, expected] of [
    [["<4141> <4141>", "<41> <41>"], "B"],
    [["<41> <41>", "<4141> <4141>"], "AA"],
  ]) {
    const cmap = streamBody([
      "begincmap",
      "2 begincodespacerange",
      ...ranges,
      "endcodespacerange",
      "2 beginbfchar",
      "<41> <0041>",
      "<4141> <0042>",
      "endbfchar",
      "endcmap",
    ].join("\n"));
    const bytes = textPdf("BT /F1 12 Tf 72 700 Td <4141> Tj ET", {
      fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
      extraObjects: [{ num: 6, body: cmap }],
    });
    assert.deepEqual(textRows(inspectPdf(bytes)).slice(1), [expected], ranges.join(" | "));
  }
  const wideCmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<00000041> <00000041>",
    "endcodespacerange",
    "1 beginbfchar",
    "<00000041> <0044>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const wide = textPdf("BT /F1 12 Tf 72 700 Td <00000041> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: wideCmap }],
  });
  assert.deepEqual(textRows(inspectPdf(wide)).slice(1), ["D"]);

  const manyRanges = streamBody([
    "begincmap",
    "10 begincodespacerange",
    ...Array.from({ length: 8 }, () => "<0000> <0000>"),
    "<8140> <9FFC>",
    "<0000> <0000>",
    "endcodespacerange",
    "2 beginbfchar",
    "<82> <0042>",
    "<8180> <0043>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const many = textPdf("BT /F1 12 Tf 72 700 Td <82008180> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: manyRanges }],
  });
  assert.deepEqual(textRows(inspectPdf(many)).slice(1), ["BC"]);
});

test("CMap decoding stops at the text limit", () => {
  const cmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<41> <41>",
    "endcodespacerange",
    "1 beginbfchar",
    "<41> <0041>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const bytes = textPdf(`BT /F1 12 Tf 72 700 Td (${"A".repeat(100001)}B) Tj ET`, {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmap }],
  });
  const page = extractPdfText(bufferReader(bytes), { page: null }).pages[0];
  assert.equal(page.truncated, true);
  assert.equal(page.missingChars, false);
});

test("a hostile ToUnicode CMap decodes within the time limit", () => {
  const ranges = Array.from({ length: 64 }, () => "<41414100> <41414100>").join("\n");
  const cmap = streamBody(`begincmap\n64 begincodespacerange\n${ranges}\nendcodespacerange\nendcmap`);
  const content = Buffer.from(`BT /F1 12 Tf 72 700 Td ${Array.from({ length: 4 }, () => `(${"A".repeat(1_000_000)}) Tj`).join(" ")} ET`, "latin1");
  const pages = Array.from({ length: 4 }, (_, index) => ({
    num: 100 + index,
    body: `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 200 0 R >>`,
  }));
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [100 0 R 101 0 R 102 0 R 103 0 R] /Count 4 >>" },
    { num: 4, body: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>" },
    { num: 6, body: cmap },
    ...pages,
    { num: 200, body: streamBody(deflateSync(content), "/Filter /FlateDecode") },
  ]);
  const started = performance.now();
  const result = extractPdfText(bufferReader(bytes), { page: null });
  const elapsed = performance.now() - started;
  assert.equal(result.pages.length, 4);
  assert.equal(result.pages[0].error, false);
  assert.ok(elapsed < 5000, `hostile CMap decode took ${Math.round(elapsed)} ms`);
});

test("a damaged ToUnicode stream makes only its own font unreadable", () => {
  const damaged = [
    streamBody("begincmap\n<0041\nendcmap"),
    streamBody("not a character map", "/Filter /UnknownDecode"),
    streamBody(Buffer.alloc(1024 * 1024 + 1, 0x20)),
  ];
  for (const cmap of damaged) {
    const bytes = textPdf("BT /F1 12 Tf 72 700 Td (Good) Tj /F2 12 Tf <0041> Tj ET", {
      resources: "<< /Font << /F1 4 0 R /F2 6 0 R >> >>",
      extraObjects: [
        { num: 6, body: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 7 0 R >>" },
        { num: 7, body: cmap },
      ],
    });
    const result = extractPdfText(bufferReader(bytes), { page: null });
    assert.equal(result.pages[0].error, false);
    assert.equal(result.pages[0].text, "Good");
    assert.equal(result.pages[0].unreadable, true);
    assert.ok(result.notes.some((note) => /font without a character map/i.test(note)));
  }
  const simple = textPdf("BT /F1 12 Tf 72 700 Td (Good) Tj /F2 12 Tf (Bad) Tj ET", {
    resources: "<< /Font << /F1 4 0 R /F2 6 0 R >> >>",
    extraObjects: [
      { num: 6, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 7 0 R >>" },
      { num: 7, body: damaged[0] },
    ],
  });
  const simpleResult = extractPdfText(bufferReader(simple), { page: null });
  assert.equal(simpleResult.pages[0].error, false);
  assert.equal(simpleResult.pages[0].text, "Good");
  assert.equal(simpleResult.pages[0].unreadable, true);
});

test("simple fonts use WinAnsi, MacRoman, Standard and Differences", () => {
  const winAnsi = textPdf("BT /F1 12 Tf 72 700 Td (caf\\351 \\200) Tj ET");
  assert.match(allText(inspectPdf(winAnsi)), /café €/);
  const macRoman = textPdf("BT /F1 12 Tf 72 700 Td (caf\\216) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding >>",
  });
  assert.match(allText(inspectPdf(macRoman)), /café/);
  const standard = textPdf("BT /F1 12 Tf 72 700 Td (ABC\\256\\257) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /StandardEncoding >>",
  });
  assert.match(allText(inspectPdf(standard)), /ABCfifl/);
  const differences = textPdf("BT /F1 12 Tf 72 700 Td (ABCDEFGH) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /fi /fl /ff /ffi /ffl /uni00E9 /u0041 /quoteright] >> >>",
  });
  const expected = ["fi", "fl", "ff", "ffi", "ffl", "é", "A", "’"].join("");
  assert.match(allText(inspectPdf(differences)), new RegExp(expected));
});

test("Resources are inherited from a parent Pages node", () => {
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td (Inherited Font) Tj ET", { resourcesOn: "pages" });
  assert.match(allText(inspectPdf(bytes)), /Inherited Font/);
});

test("form XObjects render nested and stop at cycles", () => {
  const font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  const resources = "<< /Font << /F1 4 0 R >> /XObject << /Fm1 6 0 R >> >>";
  const formOne = streamBody(
    "BT /F1 12 Tf 0 0 Td (Form One) Tj ET /Fm2 Do",
    "/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /Font << /F1 4 0 R >> /XObject << /Fm2 7 0 R >> >>",
  );
  const formTwo = streamBody("BT /F1 12 Tf 0 -14 Td (Form Two) Tj ET /Fm2 Do", "/Type /XObject /Subtype /Form /BBox [0 0 100 100]");
  const bytes = textPdf(
    "BT /F1 12 Tf 72 700 Td (Page Text) Tj ET q 1 0 0 1 10 20 cm /Fm1 Do Q",
    {
      fontBody: font,
      resources,
      extraObjects: [{ num: 6, body: formOne }, { num: 7, body: formTwo }],
    },
  );
  const report = inspectPdf(bytes);
  const text = allText(report);
  assert.match(text, /Page Text/);
  assert.equal(text.split("Form One").length - 1, 1);
  assert.equal(text.split("Form Two").length - 1, 1);
});

test("page tree cycles, /Prev cycles and object stream cycles end", () => {
  const treeCycle = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R 2 0 R] /Count 2 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(textContent("Only Once")) },
  ]);
  const started = performance.now();
  const report = inspectPdf(treeCycle);
  assert.ok(performance.now() - started < 2000);
  assert.match(allText(report), /Only Once/);
  assert.match(report.notes.join("\n"), /loop|too deep/);
  assert.throws(() => openPageText(treeCycle, "2"), /There is no page 2.*1 page/);

  const prevCycle = textPdf(textContent("Prev Cycle"), { builder: { prevCycle: true } });
  assert.match(allText(inspectPdf(prevCycle)), /Prev Cycle/);

  const xrefData = Buffer.from([
    0, 0, 0, 0, // object 0 free
    2, 0, 2, 0, // object 1 compressed in stream 2
    2, 0, 3, 0, // object 2 compressed in stream 3
    2, 0, 2, 0, // object 3 compressed in stream 2
  ]);
  const xrefDict = `<< /Type /XRef /Size 4 /Index [0 4] /W [1 2 1] /Root 1 0 R /Length ${xrefData.length} >>`;
  const xrefObj = Buffer.concat([
    Buffer.from("10 0 obj\n", "latin1"),
    Buffer.from(xrefDict, "latin1"),
    Buffer.from("\nstream\n", "latin1"),
    xrefData,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]);
  const header = Buffer.from("%PDF-1.5\n", "latin1");
  const cyclePdf = Buffer.concat([
    header,
    xrefObj,
    Buffer.from(`startxref\n${header.length}\n%%EOF\n`, "latin1"),
  ]);
  const cycleStarted = performance.now();
  const cycleReport = inspectPdf(cyclePdf);
  assert.ok(performance.now() - cycleStarted < 2000);
  assert.ok(Array.isArray(cycleReport.lists));
});

test("a broken xref table falls back to scanning objects", () => {
  const content = textContent("Scanned Object");
  for (const options of [{ breakXref: true }, { badEntries: true }]) {
    const bytes = textPdf(content, { builder: options });
    assert.match(allText(inspectPdf(bytes)), /Scanned Object/, JSON.stringify(options));
  }
});

test("encrypted PDFs keep their facts and say the text cannot be read", () => {
  const bytes = textPdf(textContent("Secret Text"), { trailerExtra: "/Encrypt 9 0 R" });
  const report = inspectPdf(bytes);
  const facts = new Map(report.facts);
  assert.equal(facts.get("Encrypted"), "yes");
  assert.match(report.notes.join("\n"), /encrypted/i);
  assert.match(report.notes.join("\n"), /cannot be read/i);
  assert.doesNotMatch(allText(report), /Secret Text/);
  assert.throws(() => openPageText(bytes, "1"), /encrypted.*cannot be read/i);
});

test("a page without text says it holds only pictures", () => {
  const image = streamBody(Buffer.from([0]), "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8");
  const bytes = textPdf("q 100 0 0 100 0 0 cm /Im1 Do Q", {
    resources: "<< /XObject << /Im1 6 0 R >> >>",
    extraObjects: [{ num: 6, body: image }],
  });
  const report = inspectPdf(bytes);
  assert.match(allText(report), /holds only pictures/i);
  assert.match(openPageText(bytes, "1"), /holds only pictures/i);
  const empty = textPdf("");
  assert.match(allText(inspectPdf(empty)), /has no text/i);
});

test("page entries read one page and unknown pages give a clear error", () => {
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>" },
    { num: 5, body: streamBody(textContent("First page")) },
    { num: 6, body: DEFAULT_FONT },
    { num: 7, body: streamBody(textContent("Second page")) },
  ]);
  for (const entry of ["2", "page 2", "Page 2", " PAGE 2 "]) {
    assert.equal(openPageText(bytes, entry), "Second page", entry);
  }
  assert.equal(openPageText(bytes, "1"), "First page");
  assert.throws(() => openPageText(bytes, "3"), /There is no page 3 in this PDF; it has 2 pages\./);
  assert.throws(() => openPageText(bytes, "0"), /page numbers start at 1/i);
  assert.throws(() => openPageText(bytes, "appendix"), /must name a page/i);
  const report = inspectPdf(bytes);
  assert.deepEqual(textRows(report).filter((row) => row.startsWith("Page ")), ["Page 1", "Page 2"]);
  const folder = mkdtempSync(join(tmpdir(), "hub-pdf-entry-"));
  try {
    const path = join(folder, "doc.pdf");
    writeFileSync(path, bytes);
    const output = inspectFile({ root: folder, path: "doc.pdf", entry: "page 2" });
    assert.match(output, /Text file/);
    assert.match(output, /Second page/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("Identity-H without ToUnicode is reported once and not printed as nonsense", () => {
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td <00480065006C006C006F> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H >>",
  });
  const report = inspectPdf(bytes);
  const notes = report.notes.filter((note) => /character map|cannot be read/i.test(note));
  assert.equal(notes.length, 1);
  const text = allText(report);
  assert.match(text, /font without a character map/i);
  assert.doesNotMatch(text, /Hello/);
});

test("damaged objects in one page do not lose the text of another page", () => {
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>" },
    { num: 5, body: streamBody("BT /F1 12 Tf 72 700 Td (Good Page) Tj ET") },
    { num: 6, body: DEFAULT_FONT },
    { num: 7, body: streamBody("xxxxx", "/Filter /FlateDecode") },
  ]);
  const report = inspectPdf(bytes);
  const text = allText(report);
  assert.match(text, /Good Page/);
  assert.match(text, /text of this page could not be read/i);
  assert.ok(textRows(report).includes("Page 2"));
});

test("ASCII85 decodes every partial final group and rejects a one-character group", () => {
  const base = "BT /F1 12 Tf 72 700 Td (Ascii85 Text) Tj";
  for (const remainder of [0, 1, 2, 3]) {
    const extra = (((remainder - (base.length % 4)) % 4) + 4) % 4;
    const commentLength = extra >= 2 ? extra : extra + 4;
    const comment = "%" + "x".repeat(commentLength - 2) + "\n";
    const content = comment + base;
    assert.equal(content.length % 4, remainder);
    const encoded = encodeAscii85(Buffer.from(content, "latin1"));
    const report = inspectPdf(textPdf(null, { contentBytes: encoded, contentExtra: "/Filter /ASCII85Decode" }));
    assert.match(allText(report), /Ascii85 Text/, `remainder ${remainder}`);
  }
  const encoded = encodeAscii85(Buffer.from(base, "latin1"));
  const broken = Buffer.concat([encoded.subarray(0, encoded.length - 2), Buffer.from("!~>", "latin1")]);
  const report = inspectPdf(textPdf(null, { contentBytes: broken, contentExtra: "/Filter /ASCII85Decode" }));
  assert.doesNotMatch(allText(report), /Ascii85 Text/);
  assert.match(allText(report), /could not be read/i);
});

test("ToUnicode destinations stay within their length and document budgets", () => {
  const longDest = "0041".repeat(33);
  const allowedDest = "0042".repeat(32);
  const cmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "endcodespacerange",
    "2 beginbfchar",
    `<41> <${longDest}>`,
    `<42> <${allowedDest}>`,
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td (AB) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmap }],
  });
  assert.deepEqual(textRows(inspectPdf(bytes)), ["Page 1", "B".repeat(32)]);

  const budgetCmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "<00000000> <0001869F>",
    "endcodespacerange",
    "1 beginbfrange",
    `<00000000> <0001869F> <${allowedDest}>`,
    "endbfrange",
    "1 beginbfchar",
    "<41> <005A>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const budgetBytes = textPdf("BT /F1 12 Tf 72 700 Td (A) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: budgetCmap }],
  });
  const report = inspectPdf(budgetBytes);
  assert.equal(textRows(report).includes("Z"), false);
});

test("object streams keep working with offsets out of order", () => {
  const extraBody = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>";
  const fontBody = DEFAULT_FONT;
  const offsets = [0, extraBody.length + 1];
  const header = `4 ${offsets[1]} 8 ${offsets[0]}\n`;
  const data = Buffer.from(header + extraBody + "\n" + fontBody, "latin1");
  const bytes = buildObjectStreamPdf({
    data,
    first: header.length,
    count: 2,
    compressed: [{ num: 4, index: 0 }, { num: 8, index: 1 }],
    content: textContent("Out of Order Text"),
  });
  assert.match(allText(inspectPdf(bytes)), /Out of Order Text/);
});

test("an object stream spends one shared token budget", () => {
  const bigArray = `[${Array(60000).fill("0").join(" ")}]`;
  const pairs = [{ num: 4, offset: 0 }];
  const arrayOffset = DEFAULT_FONT.length + 1;
  for (let index = 0; index < 20; index += 1) pairs.push({ num: 100 + index, offset: arrayOffset });
  const header = pairs.map((pair) => `${pair.num} ${pair.offset}`).join(" ") + "\n";
  const data = Buffer.from(header + DEFAULT_FONT + "\n" + bigArray, "latin1");
  const compressed = pairs.map((pair, index) => ({ num: pair.num, index }));
  const bytes = buildObjectStreamPdf({
    data,
    first: header.length,
    count: pairs.length,
    compressed,
    content: textContent("Object Stream Text"),
    compress: true,
  });
  const report = inspectPdf(bytes);
  assert.doesNotMatch(allText(report), /Object Stream Text/);
  assert.match(allText(report), /could not be read/i);
});

test("unpacked bytes are counted for every filter output", () => {
  const hexDigits = Buffer.alloc(16 * 1024 * 1024, 0x30);
  const compressed = deflateSync(hexDigits);
  const chain = "/Filter [/FlateDecode /ASCIIHexDecode /RunLengthDecode]";
  const page = (num, contentNum) => ({
    num,
    body: `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents ${contentNum} 0 R >>`,
  });
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R 6 0 R 7 0 R] /Count 3 >>" },
    page(3, 5),
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(compressed, chain) },
    page(6, 8),
    page(7, 9),
    { num: 8, body: streamBody(compressed, chain) },
    { num: 9, body: streamBody(compressed, chain) },
  ]);
  const report = inspectPdf(bytes);
  assert.match(report.notes.join("\n"), /The text of 1 page could not be read\./);
});

test("form XObjects share the page content byte budget and keep earlier text", () => {
  const formContent = Buffer.concat([
    Buffer.alloc(4 * 1024 * 1024, 0x20),
    Buffer.from(textContent("Form Text"), "latin1"),
  ]);
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> /XObject << /Fm 6 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody("BT /F1 12 Tf 72 700 Td (Before Form) Tj ET /Fm Do") },
    {
      num: 6,
      body: streamBody(deflateSync(formContent), "/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Filter /FlateDecode"),
    },
  ]);
  const report = inspectPdf(bytes);
  const text = allText(report);
  assert.match(text, /Before Form/);
  assert.doesNotMatch(text, /Form Text/);
  assert.match(text, /The rest of this page was cut at the size limit\./);
});

test("a page cut in the middle of a token keeps the text found before the limit", () => {
  const content = Buffer.concat([
    Buffer.from(`BT /F1 12 Tf 72 700 Td (Before Cut) Tj ET (`, "latin1"),
    Buffer.alloc(5 * 1024 * 1024, 0x78),
  ]);
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(deflateSync(content), "/Filter /FlateDecode") },
  ]);
  const text = allText(inspectPdf(bytes));
  assert.match(text, /Before Cut/);
  assert.match(text, /The rest of this page was cut at the size limit\./);
});

test("the document content budget stops after the pages it allows", () => {
  const pageContent = Buffer.concat([
    Buffer.alloc(3 * 1024 * 1024, 0x20),
    Buffer.from(textContent("Doc Limit Text"), "latin1"),
  ]);
  const pages = [];
  for (let index = 0; index < 7; index += 1) {
    pages.push({
      num: 3 + index,
      body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 20 0 R >> >> /Contents 21 0 R >>",
    });
  }
  const kids = pages.map((item) => `${item.num} 0 R`).join(" ");
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: `<< /Type /Pages /Kids [${kids}] /Count 7 >>` },
    ...pages,
    { num: 20, body: DEFAULT_FONT },
    { num: 21, body: streamBody(deflateSync(pageContent), "/Filter /FlateDecode") },
  ]);
  const report = inspectPdf(bytes);
  const rows = textRows(report);
  assert.equal(rows.filter((row) => /^Page \d+$/.test(row)).length, 6);
  assert.equal(rows.includes("Page 7"), false);
  assert.match(report.notes.join("\n"), /Only the first 6 pages of text are shown\./);
});

test("objects reread in growing pieces when the first piece cuts the object", () => {
  const pageHead = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Pad (";
  const pageTail = ") >>";
  const pageBody = pageHead + "x".repeat(4083 - pageHead.length - pageTail.length) + pageTail;
  assert.equal(pageBody.length, 4083);
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: pageBody },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(textContent("Cut Object Text")) },
  ]);
  assert.match(allText(inspectPdf(bytes)), /Cut Object Text/);

  const contentBytes = Buffer.from(textContent("Indirect Length Text"), "latin1");
  const contentBody = Buffer.concat([
    Buffer.from("<< /Length 6 0 R >>\nstream\n", "latin1"),
    contentBytes,
    Buffer.from("\nendstream", "latin1"),
  ]);
  const indirect = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: contentBody },
    { num: 6, body: String(contentBytes.length) },
  ]);
  assert.match(allText(inspectPdf(indirect)), /Indirect Length Text/);
});

test("a PDF larger than 2 MiB with hundreds of objects keeps every page", () => {
  const count = 400;
  const firstPage = 3;
  const fontNum = firstPage + count;
  const firstContent = fontNum + 1;
  const pages = [];
  const contents = [];
  const kids = [];
  const padding = " ".repeat(5200);
  for (let index = 0; index < count; index += 1) {
    const pageNum = firstPage + index;
    const contentNum = firstContent + index;
    kids.push(`${pageNum} 0 R`);
    pages.push({
      num: pageNum,
      body: `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNum} 0 R >>`,
    });
    contents.push({
      num: contentNum,
      body: streamBody(`${padding}${textContent(`Page ${index + 1} Text`)}`),
    });
  }
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${count} >>` },
    ...pages,
    { num: fontNum, body: DEFAULT_FONT },
    ...contents,
  ]);
  assert.ok(bytes.length > 2 * 1024 * 1024);
  assert.equal(openPageText(bytes, "page 400"), "Page 400 Text");
});

test("the reading budget is reported when objects cannot be read", () => {
  const bytes = textPdf(textContent("Budget Text"));
  const reader = bufferReader(bytes, { budget: { left: bytes.length + 600 } });
  const result = extractPdfText(reader, { page: null });
  assert.match(result.notes.join("\n"), /more reading/);
});

test("codespace ranges are checked byte by byte", () => {
  const cmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<8140> <9FFC>",
    "endcodespacerange",
    "2 beginbfchar",
    "<82> <0042>",
    "<8180> <0043>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td <82008180> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmap }],
  });
  const rows = textRows(inspectPdf(bytes));
  assert.equal(rows[1], "BC");
});

test("an object marked free in the xref table stays missing", () => {
  const bytes = textPdf(textContent("Free Font Text"), { builder: { freeNums: [4] } });
  const report = inspectPdf(bytes);
  assert.doesNotMatch(allText(report), /Free Font Text/);
  assert.match(allText(report), /character map/i);
});

test("sanitizeChars drops invisible direction and line-break characters but keeps Arabic and Hebrew", () => {
  const cmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "endcodespacerange",
    "17 beginbfchar",
    "<01> <0627>",
    "<02> <05E9>",
    "<03> <200E>",
    "<04> <200F>",
    "<05> <2028>",
    "<06> <2029>",
    "<07> <202A>",
    "<08> <202B>",
    "<09> <202C>",
    "<0A> <202D>",
    "<0B> <202E>",
    "<0C> <2066>",
    "<0D> <2067>",
    "<0E> <2068>",
    "<0F> <2069>",
    "<10> <FEFF>",
    "<11> <0041>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td <0102030405060708090A0B0C0D0E0F1011> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmap }],
  });
  const rows = textRows(inspectPdf(bytes));
  assert.equal(rows[1], "\u0627\u05e9A");
});

test("hostile PDFs finish within the time limit", () => {
  const hostileArray = `[${Array(50000).fill("0").join(" ")}]`;
  const pairs = [{ num: 4, offset: 0 }];
  const arrayOffset = DEFAULT_FONT.length + 1;
  for (let index = 0; index < 9999; index += 1) pairs.push({ num: 1000 + index, offset: arrayOffset });
  const header = pairs.map((pair) => `${pair.num} ${pair.offset}`).join(" ") + "\n";
  const data = Buffer.from(header + DEFAULT_FONT + "\n" + hostileArray, "latin1");
  const compressed = pairs.map((pair, index) => ({ num: pair.num, index }));
  const objectStream = buildObjectStreamPdf({
    data,
    first: header.length,
    count: pairs.length,
    compressed,
    content: textContent("Hostile Object Stream"),
    compress: true,
  });
  let started = performance.now();
  const streamReport = inspectPdf(objectStream);
  assert.ok(performance.now() - started < 10000);
  assert.match(allText(streamReport), /could not be read/i);

  const formContent = Buffer.concat([
    Buffer.alloc(15 * 1024 * 1024, 0x20),
    Buffer.from(textContent("Hostile Form Text"), "latin1"),
  ]);
  const formPdf = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> /XObject << /Fm 6 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(`BT /F1 12 Tf 72 700 Td (Hostile Before) Tj ET ${"/Fm Do ".repeat(100)}`) },
    {
      num: 6,
      body: streamBody(deflateSync(formContent), "/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Filter /FlateDecode"),
    },
  ]);
  started = performance.now();
  const formReport = inspectPdf(formPdf);
  assert.ok(performance.now() - started < 10000);
  assert.match(allText(formReport), /Hostile Before/);
  assert.match(allText(formReport), /cut at the size limit/);
});

test("a hostile number token does not cause quadratic backtracking", () => {
  const badToken = `${"0".repeat(4095)}x`;
  const content = Buffer.from(`${badToken} `.repeat(1023), "latin1");
  const bytes = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(deflateSync(content), "/Filter /FlateDecode") },
    { num: 6, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
  ]);
  const started = performance.now();
  const report = inspectPdf(bytes);
  assert.ok(performance.now() - started < 10000);
  assert.equal(textRows(report).filter((row) => /^Page \d+$/.test(row)).length, 2);
});

test("deeply nested arrays are bounded in ordinary and compressed objects", () => {
  const nested = `${"[".repeat(20000)}${"]".repeat(20000)}`;
  const ordinary = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /Nest ${nested} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>` },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, body: streamBody(textContent("Nested Search")) },
  ]);
  assert.doesNotThrow(() => extractPdfText(bufferReader(ordinary), { page: null }));

  const fontBody = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Nest ${nested} >>`;
  const stream = objectStreamData([{ num: 4, body: fontBody }]);
  const compressed = buildObjectStreamPdf({
    data: stream.data,
    first: stream.first,
    count: 1,
    compressed: [{ num: 4, index: 0 }],
    content: textContent("Nested Search"),
  });
  assert.doesNotThrow(() => extractPdfText(bufferReader(compressed), { page: null }));
});

test("object streams reject duplicate offsets instead of retaining copies", () => {
  const header = "4 0 8 0\n";
  const data = Buffer.from(`${header}${DEFAULT_FONT}\n`, "latin1");
  const bytes = buildObjectStreamPdf({
    data,
    first: header.length,
    count: 2,
    compressed: [{ num: 4, index: 0 }, { num: 8, index: 1 }],
    content: textContent("Duplicate Font Text"),
  });
  const result = extractPdfText(bufferReader(bytes), { page: null });
  assert.doesNotMatch(result.pages[0].text, /Duplicate Font Text/);
  assert.match(result.notes.join("\n"), /could not be read/i);
});

test("hybrid xref revisions merge their supplement and keep newer free entries", () => {
  const base = buildHybridPdf();
  const prevMatch = /startxref\s+(\d+)/.exec(base.toString("latin1"));
  const update = Buffer.from([
    "xref",
    "4 1",
    "0000000000 00001 f ",
    "trailer",
    `<< /Size 8 /Root 1 0 R /Prev ${Number(prevMatch[1])} >>`,
    "startxref",
    String(base.length),
    "%%EOF",
    "",
  ].join("\n"), "latin1");
  const freed = Buffer.concat([base, update]);
  const freedResult = extractPdfText(bufferReader(freed), { page: null });
  assert.doesNotMatch(freedResult.pages[0].text, /Hybrid Text/);
  assert.equal(freedResult.pages[0].unreadable, true);

  const objStm = objectStreamData([{
    num: 4,
    body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /B] >> >>",
  }]);
  const objStmBody = streamBody(objStm.data, `/Type /ObjStm /N 1 /First ${objStm.first}`);
  const chunks = [Buffer.from("%PDF-1.7\n", "latin1")];
  let length = chunks[0].length;
  const offsets = new Map();
  const addObject = (num, body) => {
    const head = Buffer.from(`${num} 0 obj\n`, "latin1");
    const bytes = bufferOf(body);
    const tail = Buffer.from("\nendobj\n", "latin1");
    offsets.set(num, length);
    chunks.push(head, bytes, tail);
    length += head.length + bytes.length + tail.length;
  };
  addObject(1, "<< /Type /Catalog /Pages 2 0 R >>");
  addObject(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObject(3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>");
  addObject(4, DEFAULT_FONT);
  addObject(5, streamBody("BT /F1 12 Tf 72 700 Td (A) Tj ET"));
  addObject(6, objStmBody);
  const xrefStmOffset = length;
  const xrefBytes = Buffer.from(xrefEntry(2, 6, 0));
  const xrefDict = `<< /Type /XRef /Size 8 /Index [4 1] /W [1 2 1] /Length ${xrefBytes.length} >>`;
  chunks.push(Buffer.concat([
    Buffer.from("7 0 obj\n", "latin1"),
    Buffer.from(xrefDict, "latin1"),
    Buffer.from("\nstream\n", "latin1"),
    xrefBytes,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  length += chunks.at(-1).length;
  const xrefOffset = length;
  const lines = ["xref", "0 7", "0000000000 65535 f "];
  for (const num of [1, 2, 3, 4, 5, 6]) {
    lines.push(`${String(offsets.get(num)).padStart(10, "0")} 00000 n `);
  }
  lines.push("trailer", `<< /Size 8 /Root 1 0 R /XRefStm ${xrefStmOffset} >>`);
  lines.push("startxref", String(xrefOffset), "%%EOF");
  chunks.push(Buffer.from(lines.join("\n") + "\n", "latin1"));
  assert.deepEqual(textRows(inspectPdf(Buffer.concat(chunks))).slice(1), ["B"]);
});

test("references with a different generation resolve to null while damaged xrefs still scan", () => {
  const objects = [
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" },
    { num: 4, body: DEFAULT_FONT },
    { num: 5, gen: 1, body: streamBody("BT /F1 12 Tf 72 700 Td (New) Tj ET") },
  ];
  const active = buildClassicPdf(objects);
  const stale = extractPdfText(bufferReader(active), { page: 1 });
  assert.doesNotMatch(stale.pages[0].text, /New/);
  const scanned = extractPdfText(bufferReader(buildClassicPdf(objects, { breakXref: true })), { page: 1 });
  assert.match(scanned.pages[0].text, /New/);
});

test("inline image data length and filtered EI boundaries do not invent text", () => {
  const pixel = " EI BT /F1 12 Tf (PIXELS) Tj ET ";
  const unfiltered = textPdf(`q BI /W ${pixel.length} /H 1 /CS /G /BPC 8 ID ${pixel}\nEI Q`);
  const unfilteredResult = extractPdfText(bufferReader(unfiltered), { page: null });
  assert.doesNotMatch(unfilteredResult.pages[0].text, /PIXELS/);
  assert.match(unfilteredResult.pages[0].text, /holds only pictures|no text/i);

  const fakeData = Buffer.from([0x20, 0x45, 0x49, 0x20, 0xff, 0x00, 0x80, 0x01]);
  const filteredContent = Buffer.concat([
    Buffer.from("BI /W 1 /H 1 /CS /G /BPC 8 /F /FlateDecode ID ", "latin1"),
    fakeData,
    Buffer.from("\nEI BT /F1 12 Tf 72 700 Td (After Image) Tj ET", "latin1"),
  ]);
  const filtered = textPdf(null, { contentBytes: filteredContent });
  assert.deepEqual(textRows(inspectPdf(filtered)).slice(1), ["After Image"]);

  const uncertainContent = Buffer.concat([
    Buffer.from("BI /W 1 /H 1 /CS /G /BPC 8 /F /FlateDecode ID ", "latin1"),
    fakeData,
  ]);
  const uncertain = textPdf(null, { contentBytes: uncertainContent });
  const uncertainResult = extractPdfText(bufferReader(uncertain), { page: null });
  assert.equal(uncertainResult.pages[0].truncated, true);
  assert.ok(uncertainResult.notes.some((note) => /inline image/i.test(note)));
});

test("letters set narrower move the end of the text", () => {
  const second = (x) => extractPdfText(bufferReader(textPdf(`BT /F1 20 Tf 50 Tz 1 0 0 1 100 700 Tm (nnnnnnnnnn) Tj 1 0 0 1 ${x} 700 Tm (mm) Tj ET`)), { page: 1 }).pages[0].text;
  assert.equal(second(150), "nnnnnnnnnnmm");
  assert.equal(second(190), "nnnnnnnnnn mm");
});

test("the end of a packed image is where its data ends, not where a word inside it looks like the end", () => {
  const image = (data, after, filter = "/Fl") => extractPdfText(bufferReader(textPdf(null, { contentBytes: Buffer.concat([
    Buffer.from(`BT /F1 9 Tf 72 700 Td (Before) Tj ET BI /W 10 /H 10 /CS /G /BPC 8 /F ${filter} ID `), data, Buffer.from(after, "latin1"),
  ]) })), { page: 1 }).pages[0];
  const pixels = Buffer.from(" EI BT /F1 9 Tf (WRONG) Tj ET ".padEnd(100, "x"));
  const after = "EI BT /F1 9 Tf 72 600 Td (caf\xe9) Tj ET";
  for (const [packed, filter] of [[deflateSync(pixels, { level: 0 }), "/Fl"], [deflateSync(pixels, { level: 0 }), "/FlateDecode"], [deflateSync(pixels, { level: 0 }), "[/Fl]"], [deflateSync(pixels), "/Fl"]]) {
    for (const gap of ["", "\n"]) assert.equal(image(packed, gap + after, filter).text, "Before\ncafé", filter);
  }
  assert.equal(image(Buffer.from("00ff>"), after, "/AHx").text, "Before\ncafé", "the end sign of the data may touch the word");
  assert.equal(image(Buffer.from([0xff, 0xd8, 0x20, 0x45, 0x49, 0x20, 0xff, 0xd9, 0x0a]), after, "/DCT").text, "Before\ncafé", "other filters are searched");
  assert.equal(image(Buffer.from([0xff, 0xd8, 0x20, 0x45, 0x49, 0x20, 0xff, 0xd9, 0x0a]), "EI BT (\xe9) Tj ET", "/DCT").text, "Before\né", "text right after the end may have any letters");
  const lost = image(deflateSync(pixels).subarray(0, 12), "");
  assert.equal(lost.text, "Before\n[The rest of this page was not read because an inline image has no clear end.]");
  assert.equal(lost.cutTruncated, false);
});

test("a wrong compressed object index is missing instead of another object", () => {
  const header = "8 0\n";
  const data = Buffer.from(`${header}${DEFAULT_FONT}\n`, "latin1");
  const bytes = buildObjectStreamPdf({
    data,
    first: header.length,
    count: 1,
    compressed: [{ num: 4, index: 0 }],
    content: textContent("Wrong Index Text"),
  });
  const result = extractPdfText(bufferReader(bytes), { page: null });
  assert.doesNotMatch(result.pages[0].text, /Wrong Index Text/);
  assert.equal(result.pages[0].unreadable, true);
  assert.ok(result.notes.some((note) => /character map|cannot be read/i.test(note)));
});

test("xref entries across all sections share one document budget", () => {
  const chunks = [Buffer.from("%PDF-1.5\n", "latin1")];
  let length = chunks[0].length;
  const previous = [];
  const offsets = [];
  for (let section = 0; section < 3; section += 1) {
    offsets.push(length);
    const num = 10 + section;
    const count = 70000;
    const data = Buffer.alloc(count * 2);
    const prev = section > 0 ? ` /Prev ${previous[section - 1]}` : "";
    const dict = `<< /Type /XRef /Size ${count} /Index [0 ${count}] /W [1 0 1] /Root 1 0 R${prev} /Length ${data.length} >>`;
    const body = Buffer.concat([
      Buffer.from(`${num} 0 obj\n${dict}\nstream\n`, "latin1"),
      data,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]);
    chunks.push(body);
    previous.push(length);
    length += body.length;
  }
  chunks.push(Buffer.from(`startxref\n${offsets[2]}\n%%EOF\n`, "latin1"));
  const result = extractPdfText(bufferReader(Buffer.concat(chunks)), { page: null });
  assert.ok(result.notes.some((note) => /cross-reference is too large/i.test(note)));
});

test("unmapped ToUnicode codes use a simple-font fallback or report the loss", () => {
  const cmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "endcodespacerange",
    "2 beginbfchar",
    "<41> <0041>",
    "<43> <0043>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const simple = textPdf("BT /F1 12 Tf 72 700 Td (ABC) Tj ET", {
    fontBody: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>`,
    extraObjects: [{ num: 6, body: cmap }],
  });
  assert.deepEqual(textRows(inspectPdf(simple)).slice(1), ["ABC"]);
  assert.equal(extractPdfText(bufferReader(simple), { page: null }).notes.length, 0);

  const cmapTwo = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    "2 beginbfchar",
    "<0041> <0041>",
    "<0043> <0043>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const identity = textPdf("BT /F1 12 Tf 72 700 Td <004100420043> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: cmapTwo }],
  });
  const identityResult = extractPdfText(bufferReader(identity), { page: null });
  assert.equal(identityResult.pages[0].unreadable, true);
  assert.ok(identityResult.notes.some((note) => /mapping|missing/i.test(note)));
});

test("an overlong text operand is reported as truncated", () => {
  const bytes = textPdf(`BT /F1 10 Tf 72 700 Td (${"x".repeat(100001)}) Tj ET`);
  const result = extractPdfText(bufferReader(bytes), { page: null });
  const page = result.pages[0];
  assert.equal(page.truncated, true);
  assert.match(page.text, /The rest of this page was cut at the size limit\./);
  assert.ok(page.text.startsWith("x".repeat(100000)));
  assert.ok(result.notes.some((note) => /cut at the size limit/i.test(note)));
});

test("content stream, form and size limits never claim a page has no text", () => {
  const refs = Array.from({ length: 65 }, (_, index) => `${5 + index} 0 R`).join(" ");
  const streams = [];
  for (let index = 0; index < 64; index += 1) {
    streams.push({ num: 5 + index, body: streamBody("   ") });
  }
  streams.push({ num: 69, body: streamBody(textContent("End")) });
  const manyStreams = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents [${refs}] >>` },
    { num: 4, body: DEFAULT_FONT },
    ...streams,
  ]);
  const manyResult = extractPdfText(bufferReader(manyStreams), { page: null });
  assert.equal(manyResult.pages[0].truncated, true);
  assert.doesNotMatch(manyResult.pages[0].text, /has no text/i);
  assert.ok(manyResult.notes.some((note) => /cut at the size limit/i.test(note)));

  const bigContent = Buffer.concat([
    Buffer.alloc(4 * 1024 * 1024, 0x20),
    Buffer.from(textContent("After Big"), "latin1"),
  ]);
  const bigResult = extractPdfText(bufferReader(textPdf(null, { contentBytes: bigContent })), { page: null });
  assert.equal(bigResult.pages[0].truncated, true);
  assert.doesNotMatch(bigResult.pages[0].text, /has no text/i);
  assert.ok(bigResult.notes.some((note) => /cut at the size limit/i.test(note)));

  const formBytes = textPdf(`BT /F1 12 Tf 72 700 Td (Before Forms) Tj ET ${"/Fm Do ".repeat(101)}`, {
    resources: "<< /Font << /F1 4 0 R >> /XObject << /Fm 6 0 R >> >>",
    extraObjects: [{ num: 6, body: streamBody("   ", "/Type /XObject /Subtype /Form /BBox [0 0 100 100]") }],
  });
  const formResult = extractPdfText(bufferReader(formBytes), { page: null });
  assert.equal(formResult.pages[0].truncated, true);
  assert.ok(formResult.notes.some((note) => /cut at the size limit/i.test(note)));
});

test("opening one page discloses omitted text before the page text", () => {
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td (A) Tj /F2 12 Tf <0042> Tj ET", {
    resources: "<< /Font << /F1 4 0 R /F2 6 0 R >> >>",
    extraObjects: [{ num: 6, body: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H >>" }],
  });
  const result = extractPdfText(bufferReader(bytes), { page: 1 });
  assert.equal(result.pages[0].unreadable, true);
  assert.ok(result.notes.some((note) => /character map|cannot be read/i.test(note)));
  assert.equal(openPageText(bytes, "1"), "[Some text of this page uses a font without a character map and is missing here.]\nA");

  const long = textPdf(`BT /F1 12 Tf 72 700 Td (${"y".repeat(100001)}) Tj ET`);
  const opened = openPageText(long, "1");
  assert.match(opened, /^\[Some text of this page was cut at the size limit and is missing here\.\]\n/);
});

test("Symbol, ZapfDingbats and glyph-name differences are decoded or reported", () => {
  for (const [font, text] of [
    ["/Subtype /Type1 /BaseFont /Symbol", "ΑΒ"],
    ["/Subtype /TrueType /BaseFont /ABCDEF+SymbolMT /Encoding /WinAnsiEncoding", "ΑΒ"],
    ["/Subtype /Type1 /BaseFont /Symbol /Encoding << /Differences [66 /heart] >>", "Α♥"],
    ["/Subtype /Type1 /BaseFont /Symbol /Encoding << /Differences [65 /NoSuchGlyph /NoSuchGlyph] >>", ""],
    ["/Subtype /Type1 /BaseFont /ZapfDingbats", "✡✢"],
    ["/Subtype /TrueType /BaseFont /Webdings /Encoding /WinAnsiEncoding", ""],
  ]) {
    const result = extractPdfText(bufferReader(textPdf("BT /F1 12 Tf 72 700 Td (AB) Tj ET", { fontBody: `<< /Type /Font ${font} >>` })), { page: null });
    assert.equal(result.pages[0].unreadable, text === "", font);
    if (text) assert.equal(result.pages[0].text, text, font);
    else assert.doesNotMatch(result.pages[0].text, /A|B/, font);
  }

  const euro = textPdf("BT /F1 12 Tf 72 700 Td (AB) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /Euro] >> >>",
  });
  assert.deepEqual(textRows(inspectPdf(euro)).slice(1), ["€B"]);

  const names = textPdf("BT /F1 12 Tf 72 700 Td (ABCDEFG) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /Euro /Scaron /notequal /Omega /lozenge /uni20AC /u1F600] >> >>",
  });
  assert.deepEqual(textRows(inspectPdf(names)).slice(1), ["€Š≠Ω◊€😀"]);

  const unknown = textPdf("BT /F1 12 Tf 72 700 Td (A) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /NoSuchGlyph] >> >>",
  });
  const unknownResult = extractPdfText(bufferReader(unknown), { page: null });
  assert.equal(unknownResult.pages[0].unreadable, true);
  assert.ok(unknownResult.notes.some((note) => /mapping|missing/i.test(note)));
});

test("predefined Unicode Type0 encodings decode as big-endian UTF-16", () => {
  for (const encoding of ["UniJIS-UCS2-H", "UniJIS-UCS2-HW-V"]) {
    const ucs2 = textPdf("BT /F1 12 Tf 72 700 Td <00410042> Tj ET", {
      fontBody: `<< /Type /Font /Subtype /Type0 /BaseFont /UniJIS /Encoding /${encoding} >>`,
    });
    assert.deepEqual(textRows(inspectPdf(ucs2)).slice(1), ["AB"], encoding);
    assert.equal(extractPdfText(bufferReader(ucs2), { page: null }).notes.length, 0, encoding);
  }

  const utf16 = textPdf("BT /F1 12 Tf 72 700 Td <0041D83DDE00> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /UniGB /Encoding /UniGB-UTF16-V >>",
  });
  assert.deepEqual(textRows(inspectPdf(utf16)).slice(1), ["A😀"]);
});

test("rotated baselines measure gaps along the baseline", () => {
  const bytes = textPdf("BT /F1 10 Tf 0 1 -1 0 72 72 Tm (A) Tj (B) Tj ET");
  assert.deepEqual(textRows(inspectPdf(bytes)).slice(1), ["AB"]);
});

test("glyph widths and conservative gaps control invented spaces", () => {
  const helvetica = textPdf("BT /F1 10 Tf 72 700 Td (W) Tj 9.44 0 Td (X) Tj ET");
  assert.deepEqual(textRows(inspectPdf(helvetica)).slice(1), ["WX"]);

  const widths = textPdf("BT /F1 10 Tf 72 700 Td (AB) Tj 20 0 Td (C) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Custom /Encoding /WinAnsiEncoding /FirstChar 65 /Widths [1000] /FontDescriptor << /MissingWidth 1000 >> >>",
  });
  assert.deepEqual(textRows(inspectPdf(widths)).slice(1), ["ABC"]);

  const cmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    "3 beginbfchar",
    "<0001> <0041>",
    "<0002> <0042>",
    "<0003> <0043>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const cid = textPdf("BT /F1 10 Tf 72 700 Td <0001> Tj 10 0 Td <0002> Tj 6 0 Td <0003> Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H /ToUnicode 6 0 R /DescendantFonts [7 0 R] >>",
    extraObjects: [
      { num: 6, body: cmap },
      { num: 7, body: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Custom /DW 500 /W [1 [1000] 2 3 600] >>" },
    ],
  });
  assert.deepEqual(textRows(inspectPdf(cid)).slice(1), ["ABC"]);

  const wordCmap = streamBody([
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "endcodespacerange",
    "4 beginbfchar",
    "<20> <0020>",
    "<41> <0041>",
    "<42> <0042>",
    "<43> <0043>",
    "endbfchar",
    "endcmap",
  ].join("\n"));
  const wordSpacing = textPdf("BT /F1 10 Tf 100 Tw 72 700 Td (A B) Tj 116.12 0 Td (C) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: wordCmap }],
  });
  assert.deepEqual(textRows(inspectPdf(wordSpacing)).slice(1), ["A BC"]);

  const unknownWidth = textPdf("BT /F1 10 Tf 72 700 Td (A) Tj 8.5 0 Td (B) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /Type1 /BaseFont /Custom /Encoding /WinAnsiEncoding >>",
  });
  assert.deepEqual(textRows(inspectPdf(unknownWidth)).slice(1), ["AB"]);
});

test("TJ spacing uses the net adjustment between shown strings", () => {
  const bytes = textPdf("BT /F1 10 Tf 72 700 Td [(A) -300 300 (B)] TJ ET");
  assert.deepEqual(textRows(inspectPdf(bytes)).slice(1), ["AB"]);
});

test("a font selected by ExtGState gs behaves like Tf and is restored by Q", () => {
  const fontBody = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /B] >> >>";
  const resources = "<< /Font << /F1 4 0 R >> /ExtGState << /GS << /Font [4 0 R 12] >> >> >>";
  const selected = textPdf("/GS gs BT (A) Tj ET", { fontBody, resources });
  assert.deepEqual(textRows(inspectPdf(selected)).slice(1), ["B"]);
  const restored = textPdf("q /GS gs Q BT (A) Tj ET", { fontBody, resources });
  assert.deepEqual(textRows(inspectPdf(restored)).slice(1), ["A"]);
});

test("a Type 1 font without an encoding is read with the letters it names itself", () => {
  const program = (encoding) => ({ num: 7, body: streamBody(`%!PS-AdobeFont-1.0: CMMI10\n/FontName /CMMI10 def\n${encoding}\ncurrentfile eexec\ndup 65 /B put\n`) });
  const own = "/Encoding 256 array\n0 1 255 {1 index exch /.notdef put} for\ndup 58 /period put\ndup 11/alpha put\ndup 65 /A put\ndup 300 /C put\nreadonly def";
  const read = (encoding, fontEncoding = "") => openPageText(textPdf("BT /F1 12 Tf 72 700 Td (A::\\013) Tj ET", {
    fontBody: `<< /Type /Font /Subtype /Type1 /BaseFont /CMMI10 /FontDescriptor 6 0 R${fontEncoding} >>`,
    extraObjects: [{ num: 6, body: "<< /Type /FontDescriptor /FontName /CMMI10 /FontFile 7 0 R >>" }, program(encoding)],
  }), "1");
  assert.equal(read(own), "A..α");
  assert.equal(read(own, " /Encoding << /Type /Encoding /Differences [65 /Z] >>"), "Z..α", "what the PDF says comes on top");
  const incomplete = "[Some text of this page has characters without a text mapping and is missing here.]\n";
  assert.equal(read(own, " /Encoding /WinAnsiEncoding"), `${incomplete}A::`);
  assert.equal(read("/Encoding StandardEncoding def"), `${incomplete}A::`);
});

test("look-alike signs and joined letters become the ones that people search for", () => {
  const map = "/CIDInit /ProcSet findresource begin\nbegincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n3 beginbfchar\n<41> <2F47>\n<42> <672C>\n<43> <FB03>\nendbfchar\nendcmap\n";
  const bytes = textPdf("BT /F1 12 Tf 72 700 Td (ABC) Tj ET", {
    fontBody: "<< /Type /Font /Subtype /TrueType /BaseFont /Mixed /ToUnicode 6 0 R >>",
    extraObjects: [{ num: 6, body: streamBody(map) }],
  });
  assert.equal(openPageText(bytes, "1"), "\u65e5\u672cffi");
});

test("the page count comes from the page tree when the file does not show it as plain text", () => {
  const pages = (count, declared) => buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: `<< /Type /Page#73 /Kids [${Array.from({ length: count }, (_, index) => `${index + 3} 0 R`).join(" ")}] /Count ${declared} >>` },
    ...Array.from({ length: count }, (_, index) => ({ num: index + 3, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>" })),
  ]);
  const countOf = (...args) => new Map(inspectPdf(pages(...args)).facts).get("Pages");
  assert.equal(countOf(3, 3), "3");
  assert.equal(countOf(3, 7), "3", "the pages themselves count when all were seen");
  assert.equal(countOf(30, 30), "30", "only the first ones are read");
  assert.equal(countOf(21, 21), "21");
  for (const wrong of ["/Many", 5]) assert.equal(countOf(30, wrong), undefined, "a number that can't be right is not shown");
});

test("the page count is the one of the newest version of a file", () => {
  const old = buildClassicPdf([
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>" },
    ...[3, 4].map((num) => ({ num, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>" })),
  ]);
  const start = Number(/startxref\s+(\d+)/.exec(old.toString("latin1"))[1]);
  const pages = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
  const newer = `${pages}xref\n2 1\n${String(old.length).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R /Prev ${start} >>\nstartxref\n${old.length + pages.length}\n%%EOF\n`;
  assert.equal(new Map(inspectPdf(old).facts).get("Pages"), "2");
  assert.equal(new Map(inspectPdf(Buffer.concat([old, Buffer.from(newer)])).facts).get("Pages"), "1");
});
