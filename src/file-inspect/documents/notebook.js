// Jupyter notebooks: kernel, language, cells and output kinds/sizes only.
import { FormatError } from "../reader.js";
import { pageOf } from "../format.js";

const MAX_NOTEBOOK_BYTES = 16 * 1024 * 1024;
const MAX_CELL_TEXT_CHARS = 200;

function sourceText(source) {
  if (typeof source === "string") return source;
  if (Array.isArray(source)) return source.map((part) => (typeof part === "string" ? part : "")).join("");
  return "";
}

/** Characters in an output. Output data is an object with one text for each type, so deeper objects do not count. */
function textLength(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return sourceText(value).length;
  return Object.values(value).reduce((total, item) => total + sourceText(item).length, 0);
}

function outputSummary(output) {
  if (!output || typeof output !== "object") return "unknown (0 chars)";
  const kind = typeof output.output_type === "string" ? output.output_type : "unknown";
  let size = 0;
  if (kind === "stream") size = textLength(output.text);
  else if (kind === "error") size = textLength(output.traceback) || textLength(output.evalue);
  else if (output.data && typeof output.data === "object") size = textLength(output.data);
  return `${kind} (${size} chars)`;
}

function cut(text, limit = MAX_CELL_TEXT_CHARS) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine;
}

export const notebookParser = {
  id: "notebook",
  title: "Jupyter notebook",
  extensions: [".ipynb"],

  matches(reader, name) {
    return String(name ?? "").toLowerCase().endsWith(".ipynb");
  },

  inspect(reader, options) {
    if (reader.size > MAX_NOTEBOOK_BYTES) throw new FormatError("The notebook is over the limit of 16 MB.");
    const bytes = reader.bytes(0, reader.size);
    let text = bytes.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let root;
    try {
      root = JSON.parse(text);
    } catch {
      throw new FormatError("The notebook is not valid JSON.");
    }
    if (!root || typeof root !== "object" || Array.isArray(root)) throw new FormatError("The notebook is not a JSON object.");
    if (!Array.isArray(root.cells)) throw new FormatError("The notebook has no cells list.");
    const metadata = root.metadata && typeof root.metadata === "object" ? root.metadata : {};
    const kernelspec = metadata.kernelspec && typeof metadata.kernelspec === "object" ? metadata.kernelspec : {};
    const languageInfo = metadata.language_info && typeof metadata.language_info === "object" ? metadata.language_info : {};
    const kernel = kernelspec.name || kernelspec.display_name || "unknown";
    const language = languageInfo.name || kernelspec.language || "unknown";
    const notes = [];
    if (root.cells.length > 200000) notes.push("Only the first 200000 cells are listed.");
    const cells = root.cells.slice(0, 200000);
    const rows = cells.map((cell, index) => {
      const type = cell && typeof cell.cell_type === "string" ? cell.cell_type : "unknown";
      const source = cell && typeof cell === "object" ? cut(sourceText(cell.source)) : "";
      const outputs = cell && Array.isArray(cell.outputs) ? cell.outputs.map(outputSummary) : [];
      return `${index + 1}  ${type}  ${source}${outputs.length > 0 ? `  [outputs: ${outputs.join("; ")}]` : ""}`;
    });
    const facts = [
      ["Kernel", cut(String(kernel), 100)],
      ["Language", cut(String(language), 100)],
      ["Cells", String(cells.length)],
    ];
    if (typeof root.nbformat === "number") facts.push(["Format", `nbformat ${root.nbformat}.${typeof root.nbformat_minor === "number" ? root.nbformat_minor : 0}`]);
    return {
      facts,
      lists: [pageOf("Cells", rows, options, String)],
      notes,
    };
  },
};