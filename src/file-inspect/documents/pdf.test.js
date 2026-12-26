import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { pdfParser } from "./pdf.js";

const simple = "%PDF-1.7\n1 0 obj\n<< /Type /Pages /Kids [2 0 R] /Count 3 >>\nendobj\ntrailer\n<< /Size 3 /Root 1 0 R >>\n%%EOF\n";

function factsOf(text) {
  const report = pdfParser.inspect(bufferReader(Buffer.from(text, "latin1")), { name: "a.pdf", offset: 0, limit: 5 });
  return { report, facts: new Map(report.facts) };
}

test("reads version, encryption, linearization and page count", () => {
  const { report, facts } = factsOf(simple);
  assert.equal(pdfParser.matches(bufferReader(Buffer.from(simple, "latin1")), "a.pdf"), true);
  assert.equal(facts.get("Version"), "1.7");
  assert.equal(facts.get("Encrypted"), "no");
  assert.equal(facts.get("Linearized"), "no");
  assert.equal(facts.get("Pages"), "3");
  assert.equal(report.notes.some((note) => /another tool/.test(note)), false);

  const encrypted = factsOf(simple.replace("/Root 1 0 R", "/Root 1 0 R /Encrypt 4 0 R"));
  assert.equal(encrypted.facts.get("Encrypted"), "yes");

  const linearized = factsOf(`%PDF-1.4\n1 0 obj\n<< /Linearized 1 /L 500 >>\nendobj\n1 0 obj\n<< /Type /Pages /Kids [] /Count 1 >>\nendobj\ntrailer\n<< /Size 3 >>\n%%EOF\n`);
  assert.equal(linearized.facts.get("Linearized"), "yes");
  assert.equal(linearized.facts.get("Pages"), "1");

  const xref = factsOf("%PDF-1.5\n1 0 obj\n<< /Type /XRef /Encrypt 9 0 R >>\nendobj\nstartxref\n10\n%%EOF\n");
  assert.equal(xref.facts.get("Encrypted"), "yes");
});

test("page count prefers the largest Pages count and refuses damaged files", () => {
  const nested = "%PDF-1.6\n1 0 obj << /Type /Pages /Kids [2 0 R] /Count 12 >> endobj\n2 0 obj << /Count 5 /Type /Pages /Kids [] >> endobj\ntrailer << >>\n%%EOF\n";
  assert.equal(factsOf(nested).facts.get("Pages"), "12");
  assert.equal(pdfParser.matches(bufferReader(Buffer.from("not a pdf")), "a.pdf"), false);
  assert.throws(() => pdfParser.inspect(bufferReader(Buffer.from("%PDF-1.4\n1 0 obj << >>")), { name: "a.pdf", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => pdfParser.inspect(bufferReader(Buffer.from(simple).subarray(0, 8)), { name: "a.pdf", offset: 0, limit: 5 }), FormatError);
});

test("a page count is found only in the same object, and a hostile file cannot slow the search down", () => {
  const apart = "%PDF-1.6\n1 0 obj << /Type /Pages >> endobj\n2 0 obj << /Count 99 /Title (outline) >> endobj\ntrailer << >>\n%%EOF\n";
  const { report, facts } = factsOf(apart);
  assert.equal(facts.has("Pages"), false);
  assert.match(report.notes.join("\n"), /page count/);
  for (const filler of ["/Type /Pages ", `/Count ${"1".repeat(1_000_000)} `, `/Type${" ".repeat(1_000_000)}`, "/Count 1 "]) {
    const text = `%PDF-1.6\n${filler.repeat(Math.ceil(4_000_000 / filler.length))}\n%%EOF\n`;
    const start = performance.now();
    factsOf(text);
    assert.ok(performance.now() - start < 3000, `${filler.slice(0, 12)} took ${Math.round(performance.now() - start)} ms`);
  }
});

test("a text file that only mentions the PDF signature is no PDF", () => {
  const reader = bufferReader(Buffer.from('if (text.startsWith("%PDF-")) return "pdf";\n'));
  assert.equal(pdfParser.matches(reader, "check.js"), false);
  assert.equal(pdfParser.matches(reader, "mail-header.pdf"), true, "some real files have a few bytes before the signature");
});
