// What a call costs before it starts: an estimate of the tokens it sends, and the files its task names.
// Nothing is read but names and sizes, and nothing leaves the computer.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isAllowedFileName, isBlockedDirName } from "../gemini-files.js";

const MAX_CANDIDATES = 200;
const MAX_NAMED_FILES = 20;
const MAX_PATH_CHARS = 500;
const BETWEEN_WORDS = /[\s"'`<>|*?()[\]{},;]+/;
const LINE_NUMBERS = /:\d+(?:-\d+)?$/;

/** A rough count: about four bytes of text per token. Every model counts a little differently. */
export function estimateTokens(sizeBytes) {
  return Math.ceil(sizeBytes / 4);
}

export function textTokens(text) {
  return estimateTokens(Buffer.byteLength(text, "utf8"));
}

/** The path inside the folder with forward slashes, or undefined for anything outside it or with a private name. */
function projectPath(folder, path) {
  const way = relative(folder, path);
  if (way === "" || isAbsolute(way)) return undefined;
  const parts = way.split(sep);
  const name = parts.at(-1);
  if (parts[0] === ".." || !isAllowedFileName(name) || parts.slice(0, -1).some(isBlockedDirName)) return undefined;
  return parts.join("/");
}

/** Existing files inside `folder` that the task names, with their size in estimated tokens. */
export function namedFiles(prompt, folder) {
  const files = new Map();
  const names = prompt.split(BETWEEN_WORDS)
    .filter((word) => word.length <= MAX_PATH_CHARS)
    // Forward slashes work everywhere; a task can name a path the Windows way on any system.
    .map((word) => word.replace(/[.:!]+$/, "").replace(LINE_NUMBERS, "").replaceAll("\\", "/"))
    .filter((word) => /[/.]/.test(word));
  let root;
  try { root = realpathSync.native(folder); } catch { return []; }
  for (const name of [...new Set(names)].slice(0, MAX_CANDIDATES)) {
    if (files.size >= MAX_NAMED_FILES) break;
    try {
      // By name first: looking up a path such as \\\\host\\share would contact that computer.
      const named = resolve(folder, name);
      if (!projectPath(folder, named) && !projectPath(root, named)) continue;
      const path = realpathSync.native(named);
      const shown = projectPath(root, path);
      const stat = shown && statSync(path);
      if (stat?.isFile()) files.set(shown, estimateTokens(stat.size));
    } catch { /* not a file of this project */ }
  }
  return [...files].map(([path, tokens]) => ({ path, tokens }));
}
