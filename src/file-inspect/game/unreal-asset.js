// Unreal .uasset/.umap packages: byte order and legacy file version only.
import { safeMatch } from "../format.js";
import { FormatError } from "../reader.js";

const MAGIC = 0x9e2a83c1;

export const unrealAssetParser = {
  id: "unreal-asset",
  title: "Unreal asset package",
  extensions: [".uasset", ".umap"],
  matches(reader) {
    return safeMatch(() => {
      const little = reader.u32(0, "little");
      const big = reader.u32(0, "big");
      return little === MAGIC || big === MAGIC;
    });
  },
  inspect(reader) {
    const little = reader.size >= 4 ? reader.u32(0, "little") : null;
    const big = reader.size >= 4 ? reader.u32(0, "big") : null;
    let endian;
    if (little === MAGIC) endian = "little";
    else if (big === MAGIC) endian = "big";
    else throw new FormatError("The file does not start with the Unreal package signature.");
    if (!reader.has(0, 8)) throw new FormatError("The file is too short for an Unreal package header.");
    const legacyVersion = reader.i32(4, endian);
    return {
      facts: [
        ["Byte order", endian === "little" ? "little-endian" : "big-endian"],
        ["Legacy file version", String(legacyVersion)],
      ],
      lists: [],
      notes: ["Only the byte order and legacy file version are shown; other fields depend on the package version."],
    };
  },
};
