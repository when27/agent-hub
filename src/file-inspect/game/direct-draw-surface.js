// DirectDraw Surface (.dds) texture headers.
import { safeMatch } from "../format.js";
import { FormatError } from "../reader.js";

export const ddsParser = {
  id: "dds",
  title: "DirectDraw Surface texture",
  extensions: [".dds"],
  matches(reader) {
    return safeMatch(() => reader.startsWith("DDS "));
  },
  inspect(reader) {
    if (!reader.startsWith("DDS ")) throw new FormatError("The file does not start with the DDS signature.");
    if (!reader.has(0, 128)) throw new FormatError("The file is too short for a DDS header.");
    if (reader.u32(4) !== 124) throw new FormatError("The DDS header size is not 124.");
    const height = reader.u32(12);
    const width = reader.u32(16);
    const mipCount = reader.u32(28);
    const fourCC = reader.text(84, 4, "latin1");
    const facts = [
      ["Format", "DDS texture"],
      ["Width", String(width)],
      ["Height", String(height)],
      ["Mip levels", String(mipCount)],
      ["FourCC", fourCC || "(none)"],
    ];
    if (fourCC === "DX10") {
      if (!reader.has(0, 132)) throw new FormatError("The file is too short for a DX10 DDS header.");
      facts.push(["DXGI format", String(reader.u32(128))]);
    }
    return { facts, lists: [], notes: [] };
  },
};
