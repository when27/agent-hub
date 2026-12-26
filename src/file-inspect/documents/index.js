// All document and file-format parsers. The fallback binary parser is kept out of the list.
import { binaryParser } from "./binary.js";
import { fontParser } from "./font.js";
import { gzipParser } from "./gzip.js";
import { jsonLinesParser } from "./json-lines.js";
import { elfParser } from "./linux-program.js";
import { notebookParser } from "./notebook.js";
import { officeParser } from "./office.js";
import { pdfParser } from "./pdf.js";
import { peParser } from "./windows-program.js";
import { pictureParser } from "./picture.js";
import { rarParser } from "./rar.js";
import { sevenZipParser } from "./seven-zip.js";
import { sqliteParser } from "./sqlite.js";
import { soundParser } from "./sound.js";
import { tableParser } from "./table.js";
import { tarParser } from "./tar.js";
import { wasmParser } from "./web-assembly.js";
import { zipParser } from "./zip.js";

export const documentParsers = [
  officeParser,
  zipParser,
  sevenZipParser,
  rarParser,
  tarParser,
  gzipParser,
  sqliteParser,
  tableParser,
  jsonLinesParser,
  notebookParser,
  peParser,
  elfParser,
  wasmParser,
  pictureParser,
  soundParser,
  fontParser,
  pdfParser,
];

export { binaryParser };
