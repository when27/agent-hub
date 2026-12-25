// A helper that works in a copy of a run belongs to the project the copy was made from: its rules, its name in the window
// and its review are those of that project. Only the place of the folder and the saved state of the run decide this,
// never something inside the copy, because a worker could write that.
import { lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isWithinRoot } from "../gemini-files.js";
import { canonical } from "../locks.js";
import { PartsError } from "./repository.js";
import { partsRoot, readRun } from "./store.js";

/** The same place in the project, but never beyond a link there: it may lead to a folder with other rules. */
function placeInProject(project, inside) {
  let folder = project;
  for (const name of inside) {
    const next = join(folder, name);
    if (isLink(next)) return folder;
    folder = next;
  }
  return folder;
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false; // nothing is there, or a file is in the way, so nothing leads elsewhere
  }
}

/**
 * The run that a folder belongs to: { runDir, run, name, inside, folder }. `name` is the copy, "merged" or a part, and
 * missing for the run's own folders. `inside` is the place in the copy, and `folder` the same place in the project,
 * or the last folder before a link there.
 * Undefined for a folder outside of all runs. Throws when the state of the run cannot be read.
 */
export function findCopy(folder) {
  const realRoot = canonical(partsRoot());
  const place = canonical(folder);
  if (!isWithinRoot(realRoot, place)) return undefined;
  const [project, id, kind, ...rest] = relative(realRoot, place).split(sep);
  if (!id) return undefined;
  const runDir = join(realRoot, project, id);
  const run = readRun(runDir);
  let name;
  if (kind === "merged") name = kind;
  else if (kind === "parts" && Object.hasOwn(run.parts, rest[0] ?? "")) name = rest.shift();
  const inside = name ? rest : [];
  return { runDir, run, name, inside: inside.join("/"), folder: placeInProject(run.project, inside) };
}

/** findCopy for a helper call, which may edit one copy but never a whole run. */
export function copyForCall(folder, { isEditing }) {
  const copy = findCopy(folder);
  if (copy && !copy.name && isEditing) {
    throw new PartsError("whole_run", `${folder} holds a whole run of parts. Pass the folder of one part, or \`merged\`, as cwd.`);
  }
  return copy;
}
