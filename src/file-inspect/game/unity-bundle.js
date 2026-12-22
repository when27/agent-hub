// UnityFS asset bundles: big-endian header facts only.
import { FormatError } from "../reader.js";
import { formatSize, safeMatch } from "../format.js";
import { MAX_STRING_BYTES } from "./common.js";

const SIGNATURE = "UnityFS\0";
const COMPRESSION = ["none", "LZMA", "LZ4", "LZ4HC"];

export const unityBundleParser = {
  id: "unity-bundle",
  title: "Unity asset bundle",
  extensions: [".bundle", ".unity3d", ".assetbundle"],
  matches(reader) {
    return safeMatch(() => reader.startsWith(SIGNATURE));
  },
  inspect(reader) {
    if (!reader.startsWith(SIGNATURE)) throw new FormatError("The file does not start with the UnityFS signature.");
    if (!reader.has(0, 8)) throw new FormatError("The file is too short for a UnityFS header.");
    const formatVersion = reader.u32(8, "big");
    const unity = reader.cString(12, MAX_STRING_BYTES, "utf8");
    const revision = reader.cString(unity.next, MAX_STRING_BYTES, "utf8");
    const totalSize = reader.u64(revision.next, "big");
    const blockInfoCompressed = reader.u32(revision.next + 8, "big");
    const blockInfoUncompressed = reader.u32(revision.next + 12, "big");
    const flags = reader.u32(revision.next + 16, "big");
    const compression = COMPRESSION[flags & 0x3f] ?? `unknown (${flags & 0x3f})`;
    return {
      facts: [
        ["Format", "UnityFS bundle"],
        ["Format version", String(formatVersion)],
        ["Unity version", unity.text],
        ["Revision", revision.text],
        ["Total size", `${formatSize(totalSize)} (${totalSize} bytes)`],
        ["Block info size", String(blockInfoCompressed)],
        ["Uncompressed block info size", String(blockInfoUncompressed)],
        ["Compression", compression],
        ["Block info at end", (flags & 0x80) !== 0 ? "yes" : "no"],
      ],
      lists: [],
      notes: ["The bundle contents need a Unity tool to unpack."],
    };
  },
};
