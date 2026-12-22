// Binary glTF (.glb) container: header, JSON chunk facts and counts.
import { FormatError } from "../reader.js";
import { formatSize, safeMatch } from "../format.js";
import { safeText } from "./common.js";

const MAX_JSON_BYTES = 4 * 1024 * 1024;

function counter(json, key) {
  return Array.isArray(json[key]) ? json[key].length : 0;
}

export const glbParser = {
  id: "glb",
  title: "Binary glTF model",
  extensions: [".glb"],
  matches(reader) {
    return safeMatch(() => reader.startsWith("glTF"));
  },
  inspect(reader, options) {
    if (!reader.startsWith("glTF")) throw new FormatError("The file does not start with the glTF signature.");
    if (!reader.has(0, 20)) throw new FormatError("The file is too short for a GLB header and JSON chunk.");
    const version = reader.u32(4);
    const length = reader.u32(8);
    if (length < 20 || reader.size < length) throw new FormatError("The file is shorter than the length in the GLB header.");
    const jsonLength = reader.u32(12);
    if (!reader.startsWith("JSON", 16)) throw new FormatError("The first GLB chunk is not JSON.");
    if (jsonLength > MAX_JSON_BYTES) throw new FormatError("The JSON chunk is over the limit of 4 MB.");
    if (!reader.has(20, jsonLength) || 20 + jsonLength > length) throw new FormatError("The JSON chunk lies outside the file.");
    const text = reader.bytes(20, jsonLength).toString("utf8");
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FormatError("The JSON chunk is not valid JSON.");
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
      throw new FormatError("The JSON chunk is not a glTF object.");
    }
    const generator = typeof json.asset?.generator === "string" ? safeText(json.asset.generator) : "(not stated)";
    const facts = [
      ["Format", "Binary glTF"],
      ["Version", String(version)],
      ["Length", `${formatSize(length)} (${length} bytes)`],
      ["Generator", generator],
      ["Scenes", String(counter(json, "scenes"))],
      ["Nodes", String(counter(json, "nodes"))],
      ["Meshes", String(counter(json, "meshes"))],
      ["Materials", String(counter(json, "materials"))],
      ["Textures", String(counter(json, "textures"))],
      ["Animations", String(counter(json, "animations"))],
    ];
    return { facts, lists: [], notes: [] };
  },
};
