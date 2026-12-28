// Office Open XML documents: a zip with [Content_Types].xml and word/, xl/ or ppt/ parts.
import { FormatError } from "../reader.js";
import { entryKey, safeMatch } from "../format.js";
import { readZipDirectory, readZipEntry, zipParser } from "./zip.js";
import { utf16beText, utf16leText } from "../../utf16.js";

const MAX_XML_BYTES = 8 * 1024 * 1024;
// One small file can name the same large part hundreds of times.
const MAX_UNPACKED_BYTES = 48 * 1024 * 1024;
const MAX_ROWS = 200000;
const MAX_SLIDES = 500;
const MAX_TEXT_CHARS = 300;
const MAX_CELL_CHARS = 200;

const NAMED_ENTITIES = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"]]);

function decodeEntities(text) {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, code) => {
    if (code[0] === "#") {
      const value = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      if (!Number.isInteger(value) || value < 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return match;
      return String.fromCodePoint(value);
    }
    return NAMED_ENTITIES.get(code) ?? match;
  });
}

function parseAttributes(text) {
  const attrs = Object.create(null);
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;
    let end = index;
    while (end < text.length && !/[\s=/>]/.test(text[end])) end += 1;
    if (end === index) throw new FormatError("The document XML has a damaged attribute.");
    const name = text.slice(index, end);
    index = end;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (text[index] !== "=") {
      attrs[name] = "";
      continue;
    }
    index += 1;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    const quote = text[index];
    if (quote !== "\"" && quote !== "'") throw new FormatError("The document XML has a damaged attribute value.");
    index += 1;
    const close = text.indexOf(quote, index);
    if (close === -1) throw new FormatError("The document XML has an unfinished attribute.");
    attrs[name] = decodeEntities(text.slice(index, close));
    index = close + 1;
  }
  return attrs;
}

function findTagEnd(xml, start) {
  let quote = "";
  for (let index = start; index < xml.length; index += 1) {
    const ch = xml[index];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return index;
    }
  }
  return -1;
}

/** Bounded tokenizer for the small XML subset in Office parts: no DTD, no external entities. */
function* tokenizeXml(xml) {
  let index = 0;
  const length = xml.length;
  while (index < length) {
    const less = xml.indexOf("<", index);
    if (less === -1) {
      if (index < length) yield { kind: "text", text: decodeEntities(xml.slice(index)) };
      return;
    }
    if (less > index) yield { kind: "text", text: decodeEntities(xml.slice(index, less)) };
    if (xml.startsWith("<!--", less)) {
      const end = xml.indexOf("-->", less + 4);
      if (end === -1) throw new FormatError("The document XML has an unfinished comment.");
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", less)) {
      const end = xml.indexOf("]]>", less + 9);
      if (end === -1) throw new FormatError("The document XML has an unfinished CDATA block.");
      yield { kind: "text", text: xml.slice(less + 9, end) };
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<?", less)) {
      const end = xml.indexOf("?>", less + 2);
      if (end === -1) throw new FormatError("The document XML has an unfinished instruction.");
      index = end + 2;
      continue;
    }
    if (xml.startsWith("<!", less)) throw new FormatError("The document XML has a declaration or DTD, which is not supported.");
    const greater = findTagEnd(xml, less + 1);
    if (greater === -1) throw new FormatError("The document XML has an unfinished tag.");
    let body = xml.slice(less + 1, greater).trim();
    const selfClosing = body.endsWith("/");
    if (selfClosing) body = body.slice(0, -1).trimEnd();
    if (body.startsWith("/")) {
      const name = body.slice(1).trim();
      if (!name) throw new FormatError("The document XML has a damaged closing tag.");
      yield { kind: "close", name };
    } else {
      const match = /^([^\s/>]+)/.exec(body);
      if (!match) throw new FormatError("The document XML has a damaged tag.");
      const name = match[1];
      const attrs = parseAttributes(body.slice(name.length));
      yield { kind: selfClosing ? "self" : "open", name, attrs };
    }
    index = greater + 1;
  }
}

function decodeXmlBytes(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return utf16leText(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return utf16beText(bytes.subarray(2));
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString("utf8", 3);
  return bytes.toString("utf8");
}

function findEntry(directory, path) {
  if (!directory.byKey) {
    directory.byKey = new Map();
    for (const entry of directory.entries) {
      const key = entryKey(entry.name);
      if (!directory.byKey.has(key)) directory.byKey.set(key, entry);
    }
  }
  return directory.byKey.get(entryKey(path)) ?? null;
}

function readXmlPart(reader, directory, path) {
  const entry = findEntry(directory, path);
  if (!entry) return null;
  if (entry.uncompSize > MAX_XML_BYTES) throw new FormatError(`The document XML part ${path} is over the limit of 8 MB.`);
  const bytes = readZipEntry(reader, entry);
  directory.unpackedBytes = (directory.unpackedBytes ?? 0) + bytes.length;
  if (directory.unpackedBytes > MAX_UNPACKED_BYTES) throw new FormatError("The document needs more unpacking than one inspection allows.");
  return decodeXmlBytes(bytes);
}

function resolvePartPath(base, target) {
  const cleaned = String(target).replaceAll("\\", "/");
  const parts = cleaned.startsWith("/") ? [] : base.split("/").filter(Boolean);
  for (const segment of cleaned.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return cleaned.replace(/^\/+/, "");
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

function readRelationships(reader, directory, path) {
  const xml = readXmlPart(reader, directory, path);
  const map = new Map();
  if (!xml) return map;
  for (const token of tokenizeXml(xml)) {
    if ((token.kind === "open" || token.kind === "self") && token.name === "Relationship") {
      const id = token.attrs.Id;
      const target = token.attrs.Target;
      if (id && target) map.set(id, { target, type: token.attrs.Type ?? "" });
    }
  }
  return map;
}

function cutText(value, limit = MAX_TEXT_CHARS) {
  const all = String(value);
  const oneLine = (part) => part.replace(/\s+/g, " ").trim();
  // One cell can hold megabytes. Its beginning is enough, unless that is mostly white space.
  let text = oneLine(all.slice(0, limit * 10));
  if (text.length <= limit && all.length > limit * 10) text = oneLine(all);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function attrsVal(attrs, name) {
  return attrs[name] ?? "";
}

function docxContent(reader, directory) {
  const xml = readXmlPart(reader, directory, "word/document.xml");
  if (xml === null) throw new FormatError("The Word document has no main document part.");
  const lines = [];
  let paragraphCount = 0;
  let tableCount = 0;
  let paragraph = null;
  let inText = false;
  let tableDepth = 0;
  let table = null;
  let row = null;
  let cell = null;
  let cellText = "";

  const finishParagraph = () => {
    if (!paragraph) return;
    paragraphCount += 1;
    const text = paragraph.text;
    if (cell !== null) {
      if (text.trim() !== "") cellText += `${cellText ? " " : ""}${text.trim()}`;
    } else if (text.trim() !== "") {
      lines.push(`${"#".repeat(paragraph.heading)}${paragraph.heading > 0 ? " " : ""}${text.trim()}`);
    }
    paragraph = null;
    inText = false;
  };

  for (const token of tokenizeXml(xml)) {
    const name = token.name;
    if (token.kind === "text") {
      if (inText && paragraph) paragraph.text += token.text;
      continue;
    }
    if (name === "w:p") {
      if (token.kind !== "close" && paragraph === null) paragraph = { text: "", heading: 0 };
      if (token.kind === "close" || token.kind === "self") finishParagraph();
      continue;
    }
    if (name === "w:pStyle" && token.kind !== "close") {
      const style = attrsVal(token.attrs, "w:val");
      const match = /^Heading\s*([1-6])$/i.exec(style);
      if (match && paragraph) paragraph.heading = Number(match[1]);
      continue;
    }
    if (name === "w:t") {
      inText = token.kind !== "close";
      continue;
    }
    if ((name === "w:tab" || name === "w:br" || name === "w:cr") && token.kind !== "close" && paragraph) {
      paragraph.text += " ";
      continue;
    }
    if (name === "w:tbl") {
      if (token.kind === "open") {
        tableDepth += 1;
        if (tableDepth === 1) table = { rows: [] };
      } else if (token.kind === "close") {
        if (tableDepth === 1 && table) {
          tableCount += 1;
          for (const cells of table.rows) lines.push(cells.join(" | "));
          table = null;
          row = null;
          cell = null;
          cellText = "";
        }
        if (tableDepth > 0) tableDepth -= 1;
      }
      continue;
    }
    if (name === "w:tr" && table && tableDepth === 1) {
      if (token.kind === "open") row = [];
      else if (token.kind === "close" && row) {
        table.rows.push(row);
        row = null;
      }
      continue;
    }
    if (name === "w:tc" && row && tableDepth === 1) {
      if (token.kind === "open") {
        cell = true;
        cellText = "";
      } else if (token.kind === "close" && cell !== null) {
        row.push(cellText.trim());
        cell = null;
        cellText = "";
      }
    }
  }
  return {
    facts: [["Format", "Word document (DOCX)"], ["Paragraphs", String(paragraphCount)], ["Tables", String(tableCount)]],
    lists: [{ heading: "Text", total: lines.length, rows: lines, rowChars: 2000 }],
  };
}

function parseSharedStrings(reader, directory, path) {
  const xml = readXmlPart(reader, directory, path);
  const strings = [];
  if (!xml) return strings;
  let current = null;
  let inText = false;
  let phoneticDepth = 0;
  for (const token of tokenizeXml(xml)) {
    if (token.kind === "text") {
      if (inText && current !== null && phoneticDepth === 0) current += token.text;
      continue;
    }
    if (token.name === "si") {
      if (token.kind === "open") current = "";
      else if (token.kind === "close" && current !== null) {
        // Cut here and not in each cell: thousands of cells can point to the same long text.
        if (strings.length < MAX_ROWS) strings.push(cutText(current, MAX_CELL_CHARS));
        current = null;
      }
    } else if (token.name === "rPh" && token.kind === "open") phoneticDepth += 1;
    else if (token.name === "rPh" && token.kind === "close" && phoneticDepth > 0) phoneticDepth -= 1;
    else if (token.name === "t") inText = token.kind !== "close";
  }
  return strings;
}

function columnName(index) {
  let value = index;
  let name = "";
  do {
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return name;
}

function parseSheetRows(reader, directory, path, sharedStrings) {
  const xml = readXmlPart(reader, directory, path);
  if (xml === null) return { rows: [], note: `The sheet part ${path} is missing.` };
  const rows = [];
  let rowNumber = 0;
  let cells = null;
  let shownChars = 0;
  let cell = null;
  let inValue = false;
  let inInline = false;
  let inInlineText = false;
  let phoneticDepth = 0;
  let note = "";
  for (const token of tokenizeXml(xml)) {
    if (token.kind === "text") {
      if (cell) {
        if (inValue) cell.raw += token.text;
        else if (inInlineText && phoneticDepth === 0) cell.inline += token.text;
      }
      continue;
    }
    if (token.name === "row") {
      if (token.kind === "open") {
        const declared = Number.parseInt(attrsVal(token.attrs, "r"), 10);
        rowNumber = Number.isInteger(declared) && declared > 0 ? declared : rowNumber + 1;
        cells = [];
        shownChars = 0;
      } else if (token.kind === "close" && cells) {
        if (cells.length > 0) {
          if (rows.length < MAX_ROWS) rows.push(cells.join(" | "));
          else note = `Only the first ${MAX_ROWS} rows are listed.`;
        }
        cells = null;
      }
      continue;
    }
    if (token.name === "c") {
      if (token.kind === "open") {
        cell = { ref: attrsVal(token.attrs, "r"), type: attrsVal(token.attrs, "t"), raw: "", inline: "", index: cells ? cells.length : 0 };
        inValue = false;
        inInlineText = false;
        phoneticDepth = 0;
      } else if (token.kind === "close" && cell) {
        let value = cell.raw;
        if (cell.type === "s") {
          const position = Number.parseInt(cell.raw, 10);
          value = Number.isInteger(position) && position >= 0 && position < sharedStrings.length ? sharedStrings[position] : "";
        } else if (cell.type === "inlineStr") value = cell.inline;
        else if (cell.type === "b") value = cell.raw === "1" ? "TRUE" : "FALSE";
        const ref = cell.ref || `${columnName(cell.index)}${rowNumber}`;
        // The answer cuts a longer row anyway.
        if (cells && shownChars <= MAX_TEXT_CHARS) {
          cells.push(`${ref}: ${cutText(value, MAX_CELL_CHARS)}`);
          shownChars += cells.at(-1).length;
        }
        cell = null;
        inValue = false;
        inInline = false;
        inInlineText = false;
      }
      continue;
    }
    if (token.name === "v") inValue = token.kind !== "close";
    else if (token.name === "is" && cell) inInline = token.kind !== "close";
    else if (token.name === "rPh" && token.kind === "open") phoneticDepth += 1;
    else if (token.name === "rPh" && token.kind === "close" && phoneticDepth > 0) phoneticDepth -= 1;
    else if (token.name === "t" && cell && inInline) inInlineText = token.kind !== "close";
  }
  return { rows, note };
}

function xlsxContent(reader, directory) {
  const workbook = readXmlPart(reader, directory, "xl/workbook.xml");
  if (workbook === null) throw new FormatError("The spreadsheet has no workbook part.");
  const sheetNodes = [];
  for (const token of tokenizeXml(workbook)) {
    if ((token.kind === "open" || token.kind === "self") && token.name === "sheet") {
      sheetNodes.push({ name: attrsVal(token.attrs, "name"), id: attrsVal(token.attrs, "r:id") });
    }
  }
  const rels = readRelationships(reader, directory, "xl/_rels/workbook.xml.rels");
  let sharedPath = "xl/sharedStrings.xml";
  for (const relation of rels.values()) {
    if (relation.type.endsWith("/sharedStrings") || /sharedStrings/i.test(relation.target)) {
      sharedPath = resolvePartPath("xl", relation.target);
    }
  }
  const sharedStrings = parseSharedStrings(reader, directory, sharedPath);
  const sheetNames = sheetNodes.map((sheet, index) => sheet.name || `Sheet ${index + 1}`);
  let rows = [];
  const notes = [];
  if (sheetNodes.length > 0) {
    const first = sheetNodes[0];
    const relation = rels.get(first.id);
    const sheetPath = relation ? resolvePartPath("xl", relation.target) : resolvePartPath("xl", `worksheets/sheet1.xml`);
    const parsed = parseSheetRows(reader, directory, sheetPath, sharedStrings);
    rows = parsed.rows;
    if (parsed.note) notes.push(parsed.note);
  }
  if (sheetNames.length > 1) notes.push(`Only the rows of the sheet "${cutText(sheetNames[0], 80)}" are shown. The others can be opened as entries, such as xl/worksheets/sheet2.xml.`);
  const facts = [["Format", "Excel spreadsheet (XLSX)"], ["Sheets", String(sheetNames.length)], ["Shared strings", String(sharedStrings.length)]];
  const lists = [
    { heading: "Sheets", total: sheetNames.length, rows: sheetNames.map((name) => cutText(name, 120)) },
    { heading: "Rows", total: rows.length, rows },
  ];
  return { facts, lists, notes };
}

function pptxContent(reader, directory) {
  const presentation = readXmlPart(reader, directory, "ppt/presentation.xml");
  if (presentation === null) throw new FormatError("The presentation has no presentation part.");
  const rels = readRelationships(reader, directory, "ppt/_rels/presentation.xml.rels");
  const slideIds = [];
  for (const token of tokenizeXml(presentation)) {
    if ((token.kind === "open" || token.kind === "self") && (token.name === "p:sldId" || token.name === "sldId")) {
      const id = attrsVal(token.attrs, "r:id");
      if (id) slideIds.push(id);
    }
  }
  const slidePaths = [];
  for (const id of slideIds) {
    const relation = rels.get(id);
    if (relation) slidePaths.push(resolvePartPath("ppt", relation.target));
  }
  if (slidePaths.length === 0) {
    const found = directory.entries
      .map((entry) => ({ name: entry.name.replace(/^\/+/, ""), match: /^ppt\/slides\/slide(\d+)\.xml$/i.exec(entry.name.replace(/^\/+/, "")) }))
      .filter((item) => item.match)
      .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
    for (const item of found.slice(0, MAX_SLIDES)) slidePaths.push(item.name);
  }
  const rows = [];
  const notes = [];
  const slides = slidePaths.slice(0, MAX_SLIDES);
  if (slidePaths.length > MAX_SLIDES) notes.push(`Only the first ${MAX_SLIDES} slides are listed.`);
  slides.forEach((path, index) => {
    const xml = readXmlPart(reader, directory, path);
    if (xml === null) {
      rows.push(`Slide ${index + 1}: (missing part)`);
      return;
    }
    const paragraphs = [];
    let current = null;
    let inText = false;
    for (const token of tokenizeXml(xml)) {
      if (token.kind === "text") {
        if (inText && current !== null) current += token.text;
        continue;
      }
      if (token.name === "a:p") {
        if (token.kind === "open") current = "";
        else if (token.kind === "close" && current !== null) {
          if (current.trim() !== "") paragraphs.push(current.trim());
          current = null;
        }
      } else if (token.name === "a:t") inText = token.kind !== "close";
      else if (token.name === "a:br" && token.kind !== "close" && current !== null) current += " ";
    }
    rows.push(`Slide ${index + 1}: ${cutText(paragraphs.join(" / "), 500)}`);
  });
  return {
    facts: [["Format", "PowerPoint presentation (PPTX)"], ["Slides", String(slides.length)]],
    lists: [{ heading: "Slides", total: rows.length, rows, rowChars: 500 }],
    notes,
  };
}

function pageResult(result, options) {
  return {
    facts: result.facts,
    lists: result.lists.map((list) => ({
      ...list,
      rows: list.rows.slice(options.offset, options.offset + options.limit),
    })),
    notes: result.notes ?? [],
  };
}

export const officeParser = {
  id: "office",
  title: "Office Open XML document",
  extensions: [".docx", ".xlsx", ".pptx"],

  matches(reader) {
    return safeMatch(() => {
      if (!zipParser.matches(reader)) return false;
      const directory = readZipDirectory(reader);
      const hasTypes = directory.entries.some((entry) => entryKey(entry.name) === "[content_types].xml");
      if (!hasTypes) return false;
      return directory.entries.some((entry) => /^(word|xl|ppt)\//.test(entry.name.replace(/^\/+/, "").toLowerCase()));
    });
  },

  inspect(reader, options) {
    const directory = readZipDirectory(reader);
    if (!findEntry(directory, "[Content_Types].xml")) {
      throw new FormatError("The archive has no Office content types part.");
    }
    const hasWord = directory.entries.some((entry) => entryKey(entry.name).startsWith("word/"));
    const hasExcel = directory.entries.some((entry) => entryKey(entry.name).startsWith("xl/"));
    const hasSlides = directory.entries.some((entry) => entryKey(entry.name).startsWith("ppt/"));
    let result;
    if (hasWord) result = docxContent(reader, directory);
    else if (hasExcel) result = xlsxContent(reader, directory);
    else if (hasSlides) result = pptxContent(reader, directory);
    else throw new FormatError("The archive has no Word, Excel or PowerPoint parts.");
    return pageResult(result, options);
  },

  // The parts themselves: other sheets, pictures and notes.
  openEntry: zipParser.openEntry,
};
