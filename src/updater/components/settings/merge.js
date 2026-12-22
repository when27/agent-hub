// Joins the user's agents.config.json with the one of a new version.
import { isDeepStrictEqual } from "node:util";

const LINE_CHARS = 110;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (object, key) => (isObject(object) && Object.hasOwn(object, key) ? object[key] : undefined);

/** `undefined` stands for a missing setting, which JSON itself cannot contain. */
function merge(base, mine, theirs, path, found) {
  if (isDeepStrictEqual(mine, theirs) || isDeepStrictEqual(theirs, base)) return mine;
  if (isDeepStrictEqual(mine, base)) {
    found.taken.push(path.join("."));
    return theirs;
  }
  if (isObject(mine) && isObject(theirs)) {
    const keys = new Set([...Object.keys(theirs), ...Object.keys(mine)]);
    return Object.fromEntries([...keys]
      .map((key) => [key, merge(own(base, key), own(mine, key), own(theirs, key), [...path, key], found)])
      .filter(([, value]) => value !== undefined));
  }
  found.conflicts.push(path.join("."));
  return mine;
}

/**
 * Takes over what changed between `base` and `theirs`, the shipped settings before and now. A setting
 * that the user changed keeps the user's value; it is in `conflicts` when the new version changed it too.
 */
export function mergeSettings(base, mine, theirs) {
  const found = { taken: [], conflicts: [] };
  const value = merge(base, mine, theirs, [], found);
  return { value, ...found };
}

function format(value, indent, used) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const isList = Array.isArray(value);
  const [open, close, gap] = isList ? ["[", "]", ""] : ["{", "}", " "];
  const items = Object.entries(value).map(([key, item]) => [isList ? "" : `${JSON.stringify(key)}: `, item]);
  if (!items.length) return open + close;
  const line = open + gap + items.map(([key, item]) => key + format(item, "", -Infinity)).join(", ") + gap + close;
  const isPlainList = isList && value.every((item) => item === null || typeof item !== "object");
  if (isPlainList || indent.length + used + line.length <= LINE_CHARS) return line;
  const inner = indent + "  ";
  return `${open}\n${items.map(([key, item]) => inner + key + format(item, inner, key.length + 1)).join(",\n")}\n${indent}${close}`;
}

/** JSON text in the style of the shipped file: plain lists and short objects are on one line. */
export const formatSettings = (value) => format(value, "", 0) + "\n";
