// PDF facts and page text. Text extraction lives in pdf-text.js; this file also keeps the quick trailer facts.
import { pageOf, safeMatch } from "../format.js";
import { FormatError, bufferReader } from "../reader.js";
import { extractPdfText, parsePageEntry } from "./pdf-text.js";

const SCAN_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 4096;
const MAX_PAGE_NODES = 2000;
const MAX_OBJECT_CHARS = 4096;
const TEXT_ROW_CHARS = 2000;

/** The largest page count of all page tree nodes. Every search is bounded, because the file decides what stands here. */
function findPageCount(text) {
  let best = null;
  let nodes = 0;
  for (const match of text.matchAll(/\/Type\s{0,8}\/Pages\b/g)) {
    nodes += 1;
    if (nodes > MAX_PAGE_NODES) break;
    // Only the object around the node counts: outlines have a /Count too.
    const before = text.slice(Math.max(0, match.index - MAX_OBJECT_CHARS), match.index);
    const after = text.slice(match.index, match.index + MAX_OBJECT_CHARS);
    const end = after.indexOf("endobj");
    const object = before.slice(before.lastIndexOf("obj") + 1) + (end === -1 ? after : after.slice(0, end));
    const count = /\/Count\s{1,8}(\d{1,8})\b/.exec(object);
    if (count) best = Math.max(best ?? 0, Number(count[1]));
  }
  return best;
}

function hasEncryptKey(text) {
  const trailer = text.lastIndexOf("trailer");
  if (trailer >= 0) {
    const end = text.indexOf("startxref", trailer);
    const dictionary = text.slice(trailer, end === -1 ? Math.min(text.length, trailer + 4096) : Math.min(end, trailer + 4096));
    if (/\/Encrypt\b/.test(dictionary)) return true;
  }
  const startxref = text.lastIndexOf("startxref");
  if (startxref >= 0) {
    const region = text.slice(Math.max(0, startxref - 8192), startxref);
    if (/\/Type\s*\/XRef\b/.test(region) && /\/Encrypt\b/.test(region)) return true;
  }
  return false;
}

export const pdfParser = {
  id: "pdf",
  title: "PDF document",
  extensions: [".pdf"],

  matches(reader, name) {
    return safeMatch(() => {
      if (reader.startsWith("%PDF-")) return true;
      // Some real files have a few bytes before the signature. A text that only mentions it is no PDF.
      return String(name ?? "").toLowerCase().endsWith(".pdf")
        && reader.bytes(0, Math.min(reader.size, 1024)).toString("latin1").includes("%PDF-");
    });
  },

  inspect(reader, options = {}) {
    const partial = reader.size > SCAN_BYTES;
    let scan;
    let head;
    if (partial) {
      head = reader.bytes(0, Math.min(reader.size, HEAD_BYTES));
      scan = reader.bytes(reader.size - SCAN_BYTES, SCAN_BYTES);
    } else {
      scan = reader.bytes(0, reader.size);
      head = scan.subarray(0, Math.min(scan.length, HEAD_BYTES));
    }
    const headText = head.toString("latin1");
    const headerAt = headText.indexOf("%PDF-");
    if (headerAt === -1) throw new FormatError("This is not a PDF file.");
    const text = scan.toString("latin1");
    if (!text.includes("%%EOF")) throw new FormatError("The PDF ends before its end marker.");
    const versionMatch = /%PDF-(\d+\.\d+)/.exec(headText.slice(headerAt));
    const version = versionMatch ? versionMatch[1] : "unknown";
    let encrypted = hasEncryptKey(text);
    const linearized = /\/Linearized\b/.test(headText);
    const notes = [];
    const lists = [];
    let textResult = null;
    if (encrypted) {
      notes.push("The PDF is encrypted, so the text of its pages cannot be read.");
    } else {
      try {
        textResult = extractPdfText(reader, { page: null });
        if (textResult.encrypted) {
          encrypted = true;
          textResult = null;
          notes.push("The PDF is encrypted, so the text of its pages cannot be read.");
        }
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        notes.push("The text of the pages could not be read.");
      }
    }
    const facts = [
      ["Version", version],
      ["Encrypted", encrypted ? "yes" : "no"],
      ["Linearized", linearized ? "yes" : "no"],
    ];
    const pageCount = textResult?.pageCount || findPageCount(text);
    if (pageCount) facts.push(["Pages", String(pageCount)]);
    else notes.push("The page count could not be found.");
    if (partial) notes.push("Only the end of the file was scanned for the trailer and page count.");
    if (encrypted) notes.push("The document is encrypted; its details may need a password.");
    if (textResult) {
      if (textResult.pages.length > 0) {
        const rows = [];
        for (const page of textResult.pages) {
          rows.push(`Page ${page.number}`);
          for (const line of page.text.split("\n")) rows.push(line);
        }
        const pageOptions = { offset: options.offset ?? 0, limit: options.limit ?? 40 };
        const list = pageOf("Text", rows, pageOptions, String);
        list.rowChars = TEXT_ROW_CHARS;
        lists.push(list);
      }
      notes.push(...textResult.notes);
    }
    return { facts, lists, notes };
  },

  // An entry names a page: "3", "page 3" or "Page 3".
  openEntry(reader, entryName) {
    const pageNumber = parsePageEntry(entryName);
    const result = extractPdfText(reader, { page: pageNumber });
    if (result.encrypted) throw new FormatError("The PDF is encrypted, so its text cannot be read.");
    const page = result.pages[0];
    if (!page) throw new FormatError("This PDF has no pages that can be read.");
    const reasons = [];
    if (page.missingFontMap) reasons.push("uses a font without a character map");
    if (page.missingChars) reasons.push("has characters without a text mapping");
    if (page.cutTruncated) reasons.push("was cut at the size limit");
    if (page.imageUncertain) reasons.push("was not read after an inline image with no clear end");
    let text = page.text;
    if (reasons.length > 0) {
      const phrase = reasons.length === 1 ? reasons[0] : `${reasons.slice(0, -1).join(", ")} and ${reasons.at(-1)}`;
      text = `[Some text of this page ${phrase} and is missing here.]\n${text}`;
    }
    return { reader: bufferReader(Buffer.from(text, "utf8")) };
  },
};
