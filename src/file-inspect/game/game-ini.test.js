import test from "node:test";
import assert from "node:assert/strict";
import { bufferReader } from "../reader.js";
import { iniParser } from "./game-ini.js";

const SAMPLE = [
  "; comment at the top",
  "# another comment",
  "// and this one",
  "RootKey = root value",
  "[First]",
  "Name = value with = inside",
  "Quoted = \"keep ; this = value\" ; trailing comment",
  "Url = http://example.com/a#frag",
  "Password = hunter2",
  "api_key = abc123",
  "+Paths = Add this",
  "-Paths = Remove this",
  ".Dot = dot",
  "!Bang = bang",
  "Repeat = one",
  "Repeat = two",
  "[First]",
  "Second = yes",
  "[Empty]",
].join("\r\n");

const utf8 = (text) => Buffer.from(text, "utf8");
const fromBytes = (bytes, name = "config.ini") => iniParser.inspect(bufferReader(bytes), { name, offset: 0, limit: 50 });

test("INI matches by extension and rejects binary files", () => {
  assert.equal(iniParser.matches(bufferReader(utf8("a=1\n")), "CONFIG.INI"), true);
  for (const name of ["a.cfg", "a.conf", "a.inf", "a.properties", "a.editorconfig", ".editorconfig"]) {
    assert.equal(iniParser.matches(bufferReader(utf8("[x]\nk=v\n")), name), true, name);
  }
  assert.equal(iniParser.matches(bufferReader(utf8("a=1\n")), "readme.txt"), false);
  assert.equal(iniParser.matches(bufferReader(Buffer.from("a=1\0binary")), "config.ini"), false);
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a=1\r\n", "utf16le")]);
  assert.equal(iniParser.matches(bufferReader(utf16le), "config.ini"), true);
});

test("INI parses sections, repeated keys, comments, quotes and Unreal prefixes", () => {
  const report = fromBytes(utf8(SAMPLE));
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Encoding, "UTF-8");
  assert.equal(facts.Sections, "3");
  assert.equal(facts.Keys, "13");
  assert.equal(facts["Prefixed keys"], "4");
  assert.equal(facts["Line endings"], "CRLF");
  assert.deepEqual(report.lists[0].rows, [
    "First  11 keys  (line 5)",
    "First  1 key  (line 17)",
    "Empty  0 keys  (line 19)",
  ]);
  assert.deepEqual(report.lists[1].rows, [
    "[] RootKey = root value  (line 4)",
    "[First] Name = value with = inside  (line 6)",
    "[First] Quoted = \"keep ; this = value\"  (line 7)",
    "[First] Url = http://example.com/a#frag  (line 8)",
    "[First] Password = [hidden]  (line 9)",
    "[First] api_key = [hidden]  (line 10)",
    "[First] +Paths = Add this  (line 11)",
    "[First] -Paths = Remove this  (line 12)",
    "[First] .Dot = dot  (line 13)",
    "[First] !Bang = bang  (line 14)",
    "[First] Repeat = one  (line 15)",
    "[First] Repeat = two  (line 16)",
    "[First] Second = yes  (line 18)",
  ]);
  assert.equal(report.lists[1].total, 13);
});

test("INI detects BOM encodings, line endings and invalid UTF-8", () => {
  const bom = fromBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8("[s]\na=b\n")]));
  assert.equal(Object.fromEntries(bom.facts).Encoding, "UTF-8 with BOM");
  assert.equal(Object.fromEntries(bom.facts)["Line endings"], "LF");
  const le = fromBytes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("[s]\r\na=b\r\n", "utf16le")]));
  assert.equal(Object.fromEntries(le.facts).Encoding, "UTF-16LE with BOM");
  assert.equal(Object.fromEntries(le.facts)["Line endings"], "CRLF");
  assert.equal(le.lists[1].rows[0], "[s] a = b  (line 2)");
  const be = fromBytes(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("[s]\r\nk=v\r\n", "utf16le").swap16()]));
  assert.equal(Object.fromEntries(be.facts).Encoding, "UTF-16BE with BOM");
  assert.equal(be.lists[1].rows[0], "[s] k = v  (line 2)");
  const invalid = fromBytes(Buffer.concat([utf8("a="), Buffer.from([0xff, 0xfe]), utf8("b\n")]));
  assert.ok(invalid.notes.some((note) => /not valid UTF-8/.test(note)));
  const cr = fromBytes(utf8("[s]\ra=b\r"));
  assert.equal(Object.fromEntries(cr.facts)["Line endings"], "CR");
  const mixed = fromBytes(utf8("a=1\r\nb=2\nc=3\r"));
  assert.equal(Object.fromEntries(mixed.facts)["Line endings"], "mixed (CRLF, LF, CR)");
});

test("INI pages rows, reads at most 2 MB and hides more secret spellings", () => {
  const many = Array.from({ length: 6 }, (_, index) => `k${index}=v${index}`).join("\n");
  const page = fromBytes(utf8(many));
  const paged = iniParser.inspect(bufferReader(utf8(many)), { name: "x.ini", offset: 2, limit: 2 });
  assert.deepEqual(paged.lists[1].rows, ["[] k2 = v2  (line 3)", "[] k3 = v3  (line 4)"]);
  assert.equal(page.lists[1].total, 6);
  const secrets = fromBytes(utf8("Passwd=1\nMySecret=2\ntokenValue=3\nprivateKey=4\ncredentialX=5\nnormal=6\n"));
  assert.deepEqual(secrets.lists[1].rows.map((row) => row.split(" = ")[1].split("  (")[0]), [
    "[hidden]", "[hidden]", "[hidden]", "[hidden]", "[hidden]", "6",
  ]);
  const big = Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 0x0a), utf8("a=1\n")]);
  const bigReport = fromBytes(big);
  assert.ok(bigReport.notes.some((note) => /first 2 MB/.test(note)));
});
