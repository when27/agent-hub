import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader } from "../reader.js";
import { tableParser } from "./table.js";

function inspectText(text, name = "data.csv", options = { offset: 0, limit: 200 }) {
  return tableParser.inspect(bufferReader(Buffer.from(text, "utf8")), { name, ...options });
}

test("parses RFC 4180 quoting, CRLF, empty values and guesses types", () => {
  const csv = "id,name,active,joined,score\r\n"
    + "1,\"Ada, A.\",true,2024-01-02,9.5\r\n"
    + "2,\"line\nbreak\",false,2024-02-03,\r\n"
    + "3,\"He said \"\"hi\"\"\",true,2024-03-04,10\r\n";
  const reader = bufferReader(Buffer.from(csv, "utf8"));
  assert.equal(tableParser.matches(reader, "data.csv"), true);
  const report = tableParser.inspect(reader, { name: "data.csv", offset: 0, limit: 200 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Separator, "comma");
  assert.equal(facts.Columns, "5");
  assert.equal(facts.Rows, "3");
  assert.equal(facts.Header, "yes");
  assert.equal(facts.Encoding, "UTF-8");
  assert.deepEqual(report.lists[0].rows, [
    "id  integer  0 empty",
    "name  text  0 empty",
    "active  true/false  0 empty",
    "joined  date  0 empty",
    "score  number  1 empty",
  ]);
  assert.deepEqual(report.lists[1].rows, [
    "1 | Ada, A. | true | 2024-01-02 | 9.5",
    "2 | line break | false | 2024-02-03 | ",
    "3 | He said \"hi\" | true | 2024-03-04 | 10",
  ]);
  const paged = tableParser.inspect(bufferReader(Buffer.from(csv, "utf8")), { name: "data.csv", offset: 2, limit: 1 });
  assert.deepEqual(paged.lists[1].rows, ["3 | He said \"hi\" | true | 2024-03-04 | 10"]);
});

test("detects semicolon and tab separators, headers and missing headers", () => {
  const semicolon = inspectText("a;b;c\n1;2;3\n");
  assert.deepEqual(semicolon.facts[0], ["Separator", "semicolon"]);
  assert.equal(semicolon.facts[3][1], "yes");
  assert.deepEqual(semicolon.lists[1].rows, ["1 | 2 | 3"]);

  const tsv = inspectText("name\tdesc\nx\tone, two\n", "data.tsv");
  assert.deepEqual(tsv.facts[0], ["Separator", "tab"]);
  assert.deepEqual(tsv.lists[0].rows, ["name  text  0 empty", "desc  text  0 empty"]);
  assert.deepEqual(tsv.lists[1].rows, ["x | one, two"]);

  const noHeader = inspectText("1,2\n3,4\n");
  assert.equal(noHeader.facts[3][1], "no");
  assert.deepEqual(noHeader.lists[0].rows, ["Column 1  integer  0 empty", "Column 2  integer  0 empty"]);
  assert.deepEqual(noHeader.lists[1].rows, ["1 | 2", "3 | 4"]);

  const pipe = inspectText("x|y\n1|2\n", "data.psv");
  assert.deepEqual(pipe.facts[0], ["Separator", "pipe"]);
});

test("handles BOMs, empty files and the 16 MB limit", () => {
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a,b\n1,2\n", "utf8")]);
  const bomReport = tableParser.inspect(bufferReader(utf8Bom), { name: "bom.csv", offset: 0, limit: 10 });
  assert.equal(bomReport.facts.find(([label]) => label === "Encoding")[1], "UTF-8 with BOM");
  assert.deepEqual(bomReport.lists[0].rows, ["a  integer  0 empty", "b  integer  0 empty"]);

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a,b\n1,2\n", "utf16le")]);
  const utf16Report = tableParser.inspect(bufferReader(utf16), { name: "bom.csv", offset: 0, limit: 10 });
  assert.equal(utf16Report.facts.find(([label]) => label === "Encoding")[1], "UTF-16LE");
  assert.deepEqual(utf16Report.lists[1].rows, ["1 | 2"]);

  const empty = tableParser.inspect(bufferReader(Buffer.alloc(0)), { name: "empty.csv", offset: 0, limit: 10 });
  assert.equal(empty.facts.find(([label]) => label === "Columns")[1], "0");
  assert.deepEqual(empty.lists, []);
  assert.deepEqual(inspectText("", "empty.tsv").facts[0], ["Separator", "tab"]);
  assert.deepEqual(inspectText("", "empty.psv").facts[0], ["Separator", "pipe"]);

  const big = Buffer.from("a,b\n".repeat(Math.ceil((17 * 1024 * 1024) / 4)), "latin1");
  const bigReport = tableParser.inspect(bufferReader(big), { name: "big.csv", offset: 0, limit: 5 });
  assert.equal(bigReport.notes.some((note) => /16 MB/.test(note)), true);
  assert.equal(bigReport.notes.some((note) => /200000 rows/.test(note)), true);
});

test("quotes, doubled quotes, line breaks and text after a closing quote give the expected cells", () => {
  const cases = [
    ["\"Ada \"\"A\"\", Jr.\",x", "Ada \"A\", Jr. | x"],
    ["\"a\"b,x", "ab | x"],
    ["a\"b,x", "a\"b | x"],
    ["\"line\nbreak\",x", "line break | x"],
    ["\"\"\"\",x", "\" | x"],
    ["\"a\"\"b\"\"c\",x", "a\"b\"c | x"],
    ["\"a,b", "a,b "],
    ["a,", "a | "],
  ];
  for (const [row, expected] of cases) {
    const report = inspectText(`1,1\n${row}\n`);
    assert.equal(report.lists[1].rows[1], expected, JSON.stringify(row));
  }
});