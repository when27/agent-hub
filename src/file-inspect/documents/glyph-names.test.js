import test from "node:test";
import assert from "node:assert/strict";
import { glyphNameToText, symbolFontTable } from "./glyph-names.js";

test("glyph names give their letters", () => {
  for (const [names, text] of [
    ["A a seven space", "Aa7 "],
    ["aacute Scaron gbreve Aogonek ccedilla Gcommaaccent tcommaaccent Scommaaccent dcroat", "áŠğĄçĢţȘđ"],
    ["Ldotaccent ldot dmacron napostrophe Ohorn ohornacute acircumflexhookabove edotbelow AEacute", "ĿŀđŉƠớẩẹǼ"],
    ["Alpha Rho Sigma Omega alpha rho sigma1 sigma omega mu", "ΑΡΣΩαρςσωµ"],
    ["Alphatonos omegatonos iotadieresis iotadieresistonos Upsilondieresis tonos", "ΆώϊΐΫ΄"],
    ["afii10017 afii10022 afii10023 afii10024 afii10049 afii10050 afii10051 afii10061 afii10062 afii10145", "АЕЁЖЯҐЂЌЎЏ"],
    ["afii10065 afii10070 afii10071 afii10072 afii10097 afii10098 afii10099 afii10109 afii10110 afii10193", "аеёжяґђќўџ"],
    ["element arrowdblright lessequal asteriskmath bar bardbl", "∈⇒≤∗|‖"],
    ["summationtext summationdisplay parenleftbig parenrightBigg braceleftbigg hatwide oneoldstyle", "∑∑(){ˆ1"],
    ["fi ffl f_f_i T_h a.small one.oldstyle f_i.alt", "fifflffiTha1fi"],
    ["uni00E9 uni00410042 uniD83DDE00 u1F600 u0041", "éAB😀😀A"],
  ]) assert.equal(names.split(" ").map(glyphNameToText).join(""), text, names);
});

test("a name that says nothing gives nothing", () => {
  for (const name of ["", ".notdef", "_", "f_", "g123", "NoSuchGlyph", "context", "uni00E", "uniD83D", "uD83D", "u110000", "__proto__", "constructor"]) {
    assert.equal(glyphNameToText(name), "", name);
  }
});

test("fonts with signs in the place of the alphabet have their own tables", () => {
  const read = (font, codes) => codes.map((code) => symbolFontTable(font)[code]).join("");
  for (const font of ["Symbol", "SymbolMT", "symbolmt,Bold", "StandardSymL", "StandardSymbolsPS"]) {
    assert.equal(read(font, [0x20, 0x22, 0x41, 0x57, 0x60, 0x61, 0x6d, 0x7a, 0x7e, 0x80, 0xa0, 0xa3, 0xb7, 0xce, 0xe5, 0xf2, 0xfe]), " ∀ΑΩ‾αμζ∼€≤•∈∑∫⎭", font);
  }
  assert.equal(read("ZapfDingbats", [0x20, 0x21, 0x25, 0x26, 0x2b, 0x33, 0x48, 0x49, 0x6c, 0x6e, 0x71, 0x75, 0x7e, 0x80, 0xa1, 0xab, 0xac, 0xb5, 0xb6, 0xd4, 0xd5, 0xd8, 0xf0, 0xfe]), " ✁☎✆☞✓★✩●■❑◆❞❨❡♠①⑩❶➔→➘➾");
  assert.equal(read("Dingbats", [0x33]) + read("D050000L", [0x33]), "✓✓");
  assert.equal(read("Wingdings", [0x20, 0x41, 0x6c, 0xa7, 0xd8, 0xfc, 0xfe]), " ●▪➢✔☑");
  assert.equal(read("Wingdings-Regular", [0x6e]), "■");
  assert.equal(read("Wingdings2", [0x6e]) + read("Webdings", [0x6e]), "", "nothing is better than a wrong sign");
  for (const font of ["", "Symbolic", "Helvetica", "Zapfino"]) assert.equal(symbolFontTable(font), null, font);
});
