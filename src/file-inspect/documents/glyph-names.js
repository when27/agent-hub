// The letters behind the glyph names in PDF fonts, after the Adobe Glyph List and the names of TeX fonts.

const ACCENTS = {
  grave: "\u0300", acute: "\u0301", circumflex: "\u0302", tilde: "\u0303", dieresis: "\u0308", ring: "\u030a", cedilla: "\u0327",
  commaaccent: "\u0327", caron: "\u030c", macron: "\u0304", breve: "\u0306", dotaccent: "\u0307", ogonek: "\u0328",
  hungarumlaut: "\u030b", horn: "\u031b", hookabove: "\u0309", dotbelow: "\u0323",
};
const ACCENT_NAMES = Object.keys(ACCENTS).join("|");
const ACCENTED = new RegExp(`^([A-Za-z]|AE|ae|Oslash|oslash)(${ACCENT_NAMES})(${ACCENT_NAMES})?$`);
const GREEK_ACCENTS = { tonos: "\u0301", dieresis: "\u0308", dieresistonos: "\u0308\u0301" };
const DIGITS = "zero one two three four five six seven eight nine";
const GREEK = "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega";
const SMALL_GREEK = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda - nu xi omicron pi rho sigma1 sigma tau upsilon phi chi psi omega";

/** Each character with its name. */
const CHARACTERS = `
! exclam " quotedbl # numbersign $ dollar % percent & ampersand ' quotesingle ( parenleft ) parenright * asterisk + plus , comma
- hyphen . period / slash : colon ; semicolon < less = equal > greater ? question @ at [ bracketleft \\ backslash ] bracketright
^ asciicircum _ underscore \` grave { braceleft | bar } braceright ~ asciitilde \u2018 quoteleft \u2019 quoteright
\u00a1 exclamdown \u00a2 cent \u00a3 sterling \u00a4 currency \u00a5 yen \u00a6 brokenbar \u00a7 section \u00a8 dieresis \u00a9 copyright
\u00aa ordfeminine \u00ab guillemotleft \u00ac logicalnot \u00ad sfthyphen \u00ad softhyphen \u00ae registered \u00af macron \u00b0 degree
\u00b1 plusminus \u00b2 twosuperior \u00b3 threesuperior \u00b4 acute \u00b5 mu \u00b6 paragraph \u00b7 periodcentered \u00b8 cedilla
\u00b9 onesuperior \u00ba ordmasculine \u00bb guillemotright \u00bc onequarter \u00bd onehalf \u00be threequarters \u00bf questiondown
\u00d7 multiply \u00f7 divide \u00df germandbls \u00c6 AE \u00e6 ae \u0152 OE \u0153 oe \u00d8 Oslash \u00f8 oslash \u00de Thorn \u00fe thorn
\u00d0 Eth \u00f0 eth \u0110 Dcroat \u0111 dcroat \u0126 Hbar \u0127 hbar \u0131 dotlessi \u0237 dotlessj \u0141 Lslash \u0142 lslash
\u0111 dmacron \u013f Ldot \u0140 ldot \u013f Ldotaccent \u0140 ldotaccent \u0149 napostrophe \u017f longs \u0132 IJ \u0133 ij
\u014a Eng \u014b eng \u0166 Tbar \u0167 tbar \u0218 Scommaaccent \u0219 scommaaccent
\u02c6 circumflex \u02c6 hat \u02c7 caron \u02d8 breve \u02d9 dotaccent \u02da ring \u02db ogonek \u02dc tilde \u02dd hungarumlaut
\u0384 tonos \u0385 dieresistonos \u0385 dialytikatonos \u03d1 theta1 \u03d5 phi1 \u03d6 omega1 \u03d6 pi1 \u03f1 rho1 \u03f5 epsilon1
\u2013 endash \u2014 emdash \u2015 afii00208 \u201a quotesinglbase \u201c quotedblleft \u201d quotedblright \u201e quotedblbase \u2020 dagger
\u2021 daggerdbl \u2022 bullet \u2026 ellipsis \u2030 perthousand \u2032 prime \u2032 minute \u2033 second \u2039 guilsinglleft
\u203a guilsinglright \u2044 fraction \u20ac Euro \u0192 florin \u2116 afii61352 \u2122 trademark
\u2016 bardbl \u2111 Ifraktur \u2113 lscript \u2118 weierstrass \u211c Rfraktur \u2135 aleph \u2190 arrowleft \u2191 arrowup \u2192 arrowright
\u2193 arrowdown \u2194 arrowboth \u21a6 mapsto \u21d0 arrowdblleft \u21d2 arrowdblright \u21d4 arrowdblboth \u2200 universal \u2202 partialdiff
\u2203 existential \u2205 emptyset \u2207 gradient \u2208 element \u2209 notelement \u220f product \u2211 summation \u2212 minus \u2213 minusplus
\u2217 asteriskmath \u221a radical \u221d proportional \u221e infinity \u2220 angle \u2227 logicaland \u2228 logicalor \u2229 intersection
\u222a union \u222b integral \u222e contintegral \u2234 therefore \u223c similar \u2245 congruent \u2248 approxequal \u2260 notequal
\u2261 equivalence \u2264 lessequal \u2265 greaterequal \u226a lessmuch \u226b greatermuch \u227a precedes \u227b follows \u2282 propersubset
\u2283 propersuperset \u2286 reflexsubset \u2287 reflexsuperset \u2295 circleplus \u2297 circlemultiply \u22a5 perpendicular \u22c4 diamondmath
\u22c5 dotmath \u22c6 star \u2308 ceilingleft \u2309 ceilingright \u230a floorleft \u230b floorright \u25ca lozenge \u25e6 openbullet \u20dd circlecopyrt
\u27e8 angbracketleft \u27e9 angbracketright \u220b suchthat \u2284 notsubset \u03d2 Upsilon1 \u2660 spade \u2663 club \u2665 heart \u2666 diamond \u2713 checkmark \uf8ff apple
`;

/** Runs of Cyrillic letters: the number in the name of the first one, its code, and how many follow each other in both. */
const CYRILLIC = [
  [10017, 0x0410, 6], [10023, 0x0401, 1], [10024, 0x0416, 26], [10050, 0x0490, 1], [10051, 0x0402, 11], [10062, 0x040e, 1], [10145, 0x040f, 1],
  [10065, 0x0430, 6], [10071, 0x0451, 1], [10072, 0x0436, 26], [10098, 0x0491, 1], [10099, 0x0452, 11], [10110, 0x045e, 1], [10193, 0x045f, 1],
];

const NAMES = (() => {
  const names = new Map([["space", " "], ["nbspace", " "], ["nonbreakingspace", " "], ["visiblespace", " "]]);
  for (const ligature of ["fi", "fl", "ff", "ffi", "ffl"]) names.set(ligature, ligature);
  DIGITS.split(" ").forEach((name, digit) => names.set(name, String(digit)));
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz") names.set(letter, letter);
  for (const [list, first] of [[GREEK, 0x0391], [SMALL_GREEK, 0x03b1]]) {
    list.split(" ").forEach((name, index) => {
      if (name === "-") return;
      const letter = String.fromCharCode(first + index);
      names.set(name, letter);
      for (const [accent, mark] of Object.entries(GREEK_ACCENTS)) names.set(name + accent, (letter + mark).normalize("NFC"));
    });
  }
  for (const [number, first, count] of CYRILLIC) {
    for (let index = 0; index < count; index += 1) names.set(`afii${number + index}`, String.fromCharCode(first + index));
  }
  const pairs = CHARACTERS.trim().split(/\s+/);
  for (let index = 0; index < pairs.length; index += 2) names.set(pairs[index + 1], pairs[index]);
  return names;
})();

/** `uni` with groups of four digits, or `u` with four to six, for characters without a name of their own. */
function numberedGlyph(name) {
  const units = /^uni((?:[0-9A-Fa-f]{4})+)$/.exec(name)?.[1];
  if (units) {
    const text = String.fromCharCode(...units.match(/.{4}/g).map((unit) => Number.parseInt(unit, 16)));
    return text.isWellFormed() ? text : "";
  }
  const code = Number.parseInt(/^u([0-9A-Fa-f]{4,6})$/.exec(name)?.[1] ?? "", 16);
  const text = code <= 0x10ffff ? String.fromCodePoint(code) : "";
  return text.isWellFormed() ? text : "";
}

function partToText(name) {
  if (NAMES.has(name)) return NAMES.get(name);
  const [, letter, first, second] = ACCENTED.exec(name) ?? [];
  if (letter) return (NAMES.get(letter) + ACCENTS[first] + (ACCENTS[second] ?? "")).normalize("NFC");
  // TeX fonts have the same sign in several sizes: summationtext, summationdisplay, parenleftbigg.
  return numberedGlyph(name) || (NAMES.get(name.replace(/(?:text|display|[Bb]igg?|wide(?:r|st)?|oldstyle|small)\d?$/, "")) ?? "");
}

/** The text of a glyph, "" when its name says nothing. `f_i` is a joined "fi", and what follows a dot is only a style. */
export function glyphNameToText(name) {
  const parts = name.split(".", 1)[0].split("_").map(partToText);
  return parts.includes("") ? "" : parts.join("");
}

const SYMBOL = " !\u2200#\u2203%&\u220b()\u2217+,\u2212./0123456789:;<=>?\u2245\u0391\u0392\u03a7\u0394\u0395\u03a6\u0393\u0397\u0399\u03d1\u039a\u039b\u039c\u039d\u039f"
  + "\u03a0\u0398\u03a1\u03a3\u03a4\u03a5\u03c2\u03a9\u039e\u03a8\u0396[\u2234]\u22a5_\u203e\u03b1\u03b2\u03c7\u03b4\u03b5\u03c6\u03b3\u03b7\u03b9\u03d5\u03ba\u03bb\u03bc\u03bd\u03bf"
  + "\u03c0\u03b8\u03c1\u03c3\u03c4\u03c5\u03d6\u03c9\u03be\u03c8\u03b6{|}\u223c";
const SYMBOL_HIGH = "\u20ac\u03d2\u2032\u2264\u2044\u221e\u0192\u2663\u2666\u2665\u2660\u2194\u2190\u2191\u2192\u2193"
  + "\u00b0\u00b1\u2033\u2265\u00d7\u221d\u2202\u2022\u00f7\u2260\u2261\u2248\u2026\u2502\u2500\u21b5"
  + "\u2135\u2111\u211c\u2118\u2297\u2295\u2205\u2229\u222a\u2283\u2287\u2284\u2282\u2286\u2208\u2209"
  + "\u2220\u2207\u00ae\u00a9\u2122\u220f\u221a\u22c5\u00ac\u2227\u2228\u21d4\u21d0\u21d1\u21d2\u21d3"
  + "\u25ca\u27e8\u00ae\u00a9\u2122\u2211\u239b\u239c\u239d\u23a1\u23a2\u23a3\u23a7\u23a8\u23a9\u23aa"
  + "\uf8ff\u27e9\u222b\u2320\u23ae\u2321\u239e\u239f\u23a0\u23a4\u23a5\u23a6\u23ab\u23ac\u23ad";

/** ZapfDingbats has the order of the Dingbats block of Unicode, except for signs that Unicode already had. */
const DINGBATS = [
  [0x20, " "], [0x25, "\u260e"], [0x2a, "\u261b\u261e"], [0x48, "\u2605"], [0x6c, "\u25cf"], [0x6e, "\u25a0"], [0x73, "\u25b2\u25bc\u25c6"], [0x77, "\u25d7"],
  [0x80, "\u2768\u2769\u276a\u276b\u276c\u276d\u276e\u276f\u2770\u2771\u2772\u2773\u2774\u2775"], [0xa8, "\u2663\u2666\u2665\u2660\u2460\u2461\u2462\u2463\u2464\u2465\u2466\u2467\u2468\u2469"],
  [0xd5, "\u2192\u2194\u2195"], [0xf0, ""],
];
/** The signs of Wingdings that people use for lists. */
const WINGDINGS = [
  [0x20, " "], [0x6c, "\u25cf"], [0x6e, "\u25a0\u25a1"], [0x71, "\u2751\u2752"], [0x75, "\u25c6\u2756"], [0x9f, "\u2022"], [0xa7, "\u25aa"], [0xa8, "\u25fb"], [0xd8, "\u27a2"], [0xe0, "\u2192"],
  [0xfb, "\u2718\u2714\u2612\u2611"],
];

function tableOf(runs, table = new Array(256).fill("")) {
  for (const [first, signs] of runs) [...signs].forEach((sign, index) => { table[first + index] = sign; });
  return table;
}

function dingbatsTable() {
  const table = new Array(256).fill("");
  for (let code = 0x21; code <= 0x7e; code += 1) table[code] = String.fromCharCode(0x2701 + code - 0x21);
  for (let code = 0xa1; code <= 0xfe; code += 1) table[code] = String.fromCharCode(0x2761 + code - 0xa1);
  table[0xf0] = "";
  return tableOf(DINGBATS, table);
}

/** The signs of a font that has pictures or Greek letters where others have the alphabet, or null for other fonts. */
export function symbolFontTable(fontName) {
  if (/^(?:symbol(?:mt|std)?|standardsym(?:l|bolsps))(?:$|[,-])/i.test(fontName)) return tableOf([[0x20, SYMBOL], [0xa0, SYMBOL_HIGH]]);
  if (/^(?:(?:itc)?zapf ?dingbats|dingbats$|d050000l)/i.test(fontName)) return dingbatsTable();
  return /^(?:wingdings|webdings)/i.test(fontName) ? tableOf(/^wingdings(?:-regular)?(?:$|,)/i.test(fontName) ? WINGDINGS : []) : null;
}
