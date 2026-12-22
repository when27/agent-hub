// PDF header and trailer facts without unpacking streams or objects.
import { safeMatch } from "../format.js";
import { FormatError } from "../reader.js";

const SCAN_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 4096;
const MAX_PAGE_NODES = 2000;
const MAX_OBJECT_CHARS = 4096;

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

  inspect(reader) {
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
    const encrypted = hasEncryptKey(text);
    const linearized = /\/Linearized\b/.test(headText);
    const pages = findPageCount(text);
    const facts = [
      ["Version", version],
      ["Encrypted", encrypted ? "yes" : "no"],
      ["Linearized", linearized ? "yes" : "no"],
    ];
    const notes = ["The text of a PDF needs another tool."];
    if (pages !== null) facts.push(["Pages", String(pages)]);
    else notes.push("The page count is not stored as plain text in this file.");
    if (partial) notes.push("Only the end of the file was scanned for the trailer and page count.");
    if (encrypted) notes.push("The document is encrypted; its details may need a password.");
    return { facts, lists: [], notes };
  },
};
