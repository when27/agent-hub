import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { FormatError, bufferReader } from "../reader.js";
import { officeParser } from "./office.js";

function buildZip(parts) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(parts).length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

const docx = buildZip({
  "[Content_Types].xml": "<Types/>",
  "word/document.xml": `<?xml version="1.0"?>
    <w:document xmlns:w="w"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title &amp; more</w:t></w:r></w:p>
      <w:p><w:r><w:t>Plain </w:t><w:t>text</w:t></w:r></w:p>
      <w:tbl>
        <w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr>
        <w:tr><w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>d</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Sub</w:t></w:r></w:p>
    </w:body></w:document>`,
});

const xlsx = buildZip({
  "[Content_Types].xml": "<Types/>",
  "xl/workbook.xml": `<workbook xmlns:r="r"><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="t" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="s" Target="sharedStrings.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Alpha</t></si><si><t>Beta &lt;2&gt;</t></si></sst>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Hi</t></is></c></row>
    <row r="2"><c r="A2"><v>42</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="b"><v>1</v></c></row>
  </sheetData></worksheet>`,
  "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="1"><c r="A1"><v>99</v></c></row></sheetData></worksheet>`,
});

const pptx = buildZip({
  "[Content_Types].xml": "<Types/>",
  "ppt/presentation.xml": `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>`,
  "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Type="s" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="s" Target="slides/slide2.xml"/></Relationships>`,
  "ppt/slides/slide1.xml": `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:t>First file</a:t></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  "ppt/slides/slide2.xml": `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second</a:t></a:r><a:r><a:t> file</a:t></a:r></a:p><a:p><a:t>Line 2</a:t></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
});

test("matches only zips with Office content types and parts", () => {
  assert.equal(officeParser.matches(bufferReader(docx), "a.docx"), true);
  assert.equal(officeParser.matches(bufferReader(xlsx), "a.xlsx"), true);
  assert.equal(officeParser.matches(bufferReader(pptx), "a.pptx"), true);
  const plain = buildZip({ "[Content_Types].xml": "<Types/>", "other/a.txt": "x" });
  assert.equal(officeParser.matches(bufferReader(plain), "a.docx"), false);
  assert.equal(officeParser.matches(bufferReader(Buffer.from("not a zip")), "a.docx"), false);
});

test("a damaged Office part gives the zip CRC error", () => {
  const damaged = Buffer.from(docx);
  const at = damaged.indexOf(Buffer.from("Title &amp;"));
  assert.ok(at >= 0);
  damaged[at] ^= 0x01;
  assert.throws(() => officeParser.inspect(bufferReader(damaged), { name: "a.docx", offset: 0, limit: 5 }), /CRC/i);
});

test("docx lists headings, paragraphs and tables in order", () => {
  const report = officeParser.inspect(bufferReader(docx), { name: "a.docx", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["# Title & more", "Plain text", "a | b", "c | d", "## Sub"]);
  assert.equal(report.facts[1][1], "7");
  assert.equal(report.facts[2][1], "1");
});

test("xlsx lists sheets and rows with shared strings, with paging", () => {
  const report = officeParser.inspect(bufferReader(xlsx), { name: "a.xlsx", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["First", "Second"]);
  assert.deepEqual(report.lists[1].rows, ["A1: Alpha | B1: Hi", "A2: 42 | B2: Beta <2> | C2: TRUE"]);
  const paged = officeParser.inspect(bufferReader(xlsx), { name: "a.xlsx", offset: 1, limit: 1 });
  assert.deepEqual(paged.lists[1].rows, ["A2: 42 | B2: Beta <2> | C2: TRUE"]);
});

test("pptx follows the relationship order, not file names", () => {
  const report = officeParser.inspect(bufferReader(pptx), { name: "a.pptx", offset: 0, limit: 5 });
  assert.deepEqual(report.lists[0].rows, ["Slide 1: Second file / Line 2", "Slide 2: First file"]);
});

test("rejects a DTD and puts a note when content types are missing", () => {
  const dtd = buildZip({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": `<!DOCTYPE x [<!ENTITY a "b">]><w:document><w:p><w:r><w:t>&a;</w:t></w:r></w:p></w:document>`,
  });
  assert.equal(officeParser.matches(bufferReader(dtd), "a.docx"), true);
  assert.throws(() => officeParser.inspect(bufferReader(dtd), { name: "a.docx", offset: 0, limit: 5 }), FormatError);
  const bare = buildZip({ "word/document.xml": "<w:document/>" });
  assert.throws(() => officeParser.inspect(bufferReader(bare), { name: "a.docx", offset: 0, limit: 5 }), FormatError);
});
test("a presentation that unpacks without end is refused instead of read for minutes", () => {
  // Every slide points to the same part, so a small file asks for hundreds of large ones.
  const slide = `<p:sld>${"<a:p><a:t>x</a:t></a:p>".repeat(200_000)}</p:sld>`;
  const ids = Array.from({ length: 400 }, (_, index) => `<p:sldId r:id="r${index}"/>`).join("");
  const links = Array.from({ length: 400 }, (_, index) => `<Relationship Id="r${index}" Target="slides/slide1.xml"/>`).join("");
  const bytes = buildZip({
    "[Content_Types].xml": "<Types/>",
    "ppt/presentation.xml": `<p:presentation>${ids}</p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships>${links}</Relationships>`,
    "ppt/slides/slide1.xml": slide,
  });
  assert.throws(() => officeParser.inspect(bufferReader(bytes), { name: "a.pptx", offset: 0, limit: 40 }), /more unpacking than one inspection allows/);
});

test("other sheets and parts can be opened as entries, and a note says which sheet is shown", () => {
  const report = officeParser.inspect(bufferReader(xlsx), { name: "a.xlsx", offset: 0, limit: 5 });
  assert.match(report.notes.join("\n"), /sheet "First"/);
  assert.match(officeParser.openEntry(bufferReader(xlsx), "xl/workbook.xml").reader.text(0, 9), /^<workbook/);
  assert.throws(() => officeParser.openEntry(bufferReader(xlsx), "xl/none.xml"), FormatError);
});

test("many cells that share one very long text cost no more than one", () => {
  const long = "word ".repeat(1_500_000);
  const cells = Array.from({ length: 2000 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}" t="s"><v>0</v></c></row>`).join("");
  const file = buildZip({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": '<workbook><sheets><sheet name="Data" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": `<sst><si><t>${long}</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${cells}</sheetData></worksheet>`,
  });
  const started = performance.now();
  const { lists } = officeParser.inspect(bufferReader(file), { offset: 0, limit: 5 });
  const took = performance.now() - started;
  const rows = lists.find((list) => list.heading === "Rows");
  assert.equal(rows.total, 2000);
  assert.match(rows.rows[0], /^A1: word word .{180,}…$/);
  // One cut takes some milliseconds; one for each cell took minutes.
  assert.ok(took < 10_000, `took ${Math.round(took)} ms`);
});

test("a UTF-16 part that ends in the middle of a character is damaged text, not a crash", () => {
  const xml = "<w:document><w:body><w:p><w:t>Hi</w:t></w:p></w:body></w:document>";
  const big = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(xml, "utf16le").swap16()]);
  const read = (part) => officeParser.inspect(bufferReader(buildZip({ "[Content_Types].xml": "<Types/>", "word/document.xml": part })), { offset: 0, limit: 5 });
  const whole = read(big);
  assert.ok(JSON.stringify(whole.lists).includes("Hi"));
  assert.deepEqual(read(Buffer.concat([big, Buffer.from([0])])).lists, whole.lists);
});

test("a table inside a table cell keeps the text of the outer cell", () => {
  const nested = buildZip({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": `<w:document><w:body><w:tbl>
      <w:tr><w:tc>
        <w:p><w:r><w:t>before</w:t></w:r></w:p>
        <w:tbl><w:tr><w:tc><w:p><w:r><w:t>inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        <w:p><w:r><w:t>after</w:t></w:r></w:p>
      </w:tc><w:tc><w:p><w:r><w:t>other</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl></w:body></w:document>`,
  });
  const report = officeParser.inspect(bufferReader(nested), { name: "n.docx", offset: 0, limit: 10 });
  assert.deepEqual(report.lists[0].rows, ["before inner after | other"]);
  assert.equal(report.facts[2][1], "1");
});
