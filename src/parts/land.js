// Landing writes the finished files of a run into the user's own folder. It looks at the disk before every step and
// keeps no progress note: a file is either still the old one, or the new one already, or it is somebody else's and is
// never touched. So the same call goes on after a crash, and the same changes the other way round take it back.
import { join } from "node:path";
import {
  blobHash, cleanRelPath, ensureParents, errorText, foldName, fsWith, inspectDisk, isGitModules, isGitPath, realFolder, renameReplacing,
} from "../safe-files.js";
import { PART_LIMITS } from "./repository.js";

const IS_WINDOWS = process.platform === "win32";
const EXECUTABLE = "100755";
const MODES = new Set(["100644", EXECUTABLE]);
const NOT_A_FOLDER = "A parent path is not a folder"; // as inspectDisk() says it
const SKIPPED_REASON = "Git keeps this path out of the working tree (skip-worktree in a sparse checkout)";
const GITMODULES_REASON = "A .gitmodules change is not supported";

/** The same changes the other way round. */
export function reverseChanges(changes) {
  return changes.map((change) => ({ path: change.path, old: change.new, new: change.old }));
}

function skippedSets(skipped) {
  const paths = new Set((skipped ?? []).map(foldName));
  const parents = new Set();
  for (const path of paths) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) parents.add(parts.slice(0, depth).join("/"));
  }
  return { paths, parents };
}

function isSkipped(item, { paths, parents }) {
  if (!item.segments) return false;
  const key = foldName(item.path);
  if (paths.has(key) || parents.has(key)) return true;
  const parts = item.segments.map(foldName);
  for (let depth = 1; depth < parts.length; depth += 1) {
    if (paths.has(parts.slice(0, depth).join("/"))) return true;
  }
  return false;
}

/** The first change that Git keeps out of the working tree, or undefined. */
export function skippedProblem(changes, skipped = []) {
  if (!skipped.length) return undefined;
  const sets = skippedSets(skipped);
  const found = changes.find((change) => isSkipped({ ...change, segments: cleanRelPath(change.path) }, sets));
  return found && { path: found.path, reason: SKIPPED_REASON };
}

/** The changes with the parts of their paths, and those that must not be landed whatever is on the disk. */
function readChanges(changes, skipped = []) {
  const problems = [];
  const seen = new Set();
  const items = changes.map((change, index) => ({ ...change, index, segments: cleanRelPath(change.path) }));
  const skippedEntry = skipped.length ? skippedSets(skipped) : undefined;
  for (const item of items) {
    const key = foldName(item.path);
    if (!item.segments || isGitPath(item.segments)) problems.push({ path: item.path, reason: "This path is not supported" });
    else if (isGitModules(item.segments)) problems.push({ path: item.path, reason: GITMODULES_REASON });
    else if (seen.has(key)) problems.push({ path: item.path, reason: "This path comes twice, or in upper and lower case" });
    else if ([item.old, item.new].some((side) => side && !MODES.has(side.mode))) {
      problems.push({ path: item.path, reason: "This is no plain file" });
    } else if (skippedEntry && isSkipped(item, skippedEntry)) {
      problems.push({ path: item.path, reason: SKIPPED_REASON });
    }
    seen.add(key);
  }
  return { items, problems };
}

function inspect(fsx, root, segments) {
  return inspectDisk(fsx, root, segments, { maxBytes: PART_LIMITS.fileBytes, hashOf: blobHash });
}

/** Whether the disk shows this side of a change. A folder at the place of a file means that there is no such file. */
function shows(disk, side, other) {
  if (!side) return disk.state === "missing" || disk.state === "directory" || disk.reason === NOT_A_FOLDER;
  if (disk.state !== "file" || disk.hash !== side.hash) return false;
  // When only the executable bit differs, the content cannot tell the two apart. Windows has no such bit.
  return IS_WINDOWS || other?.hash !== side.hash || Boolean(disk.mode & 0o100) === (side.mode === EXECUTABLE);
}

/** Whether a path is "new" already, still "old", or "foreign", with the reason. */
function stateOf(disk, item) {
  if (shows(disk, item.new, item.old)) return { state: "new" };
  if (shows(disk, item.old, item.new)) return { state: "old" };
  if (disk.state === "file" && disk.hash) return { state: "foreign", reason: item.old ? "It was changed meanwhile" : "There is a file already" };
  return { state: "foreign", reason: disk.state === "missing" ? "It is gone" : disk.reason };
}

/** The first thing inside a folder that this landing does not remove, or undefined when the folder will be empty. */
function findForeign(fsx, root, folder, removed) {
  const names = fsx.readdirSync(join(root, folder));
  // An empty folder is not ours either, unless one of our files was in it.
  if (!names.length && ![...removed].some((path) => path.startsWith(`${foldName(folder)}/`))) return folder;
  for (const name of names) {
    const path = `${folder}/${name}`;
    if (fsx.lstatSync(join(root, path)).isDirectory()) {
      const found = findForeign(fsx, root, path, removed);
      if (found) return found;
    } else if (!removed.has(foldName(path))) return path;
  }
  return undefined;
}

/** What stands where a new file goes, although this landing does not remove it. */
function findObstacle(fsx, root, item, disk, removed) {
  if (disk.state === "directory") {
    const foreign = findForeign(fsx, root, item.path, removed);
    return foreign && `${foreign} is in the way`;
  }
  if (disk.reason !== NOT_A_FOLDER) return undefined;
  const isRemoved = item.segments.some((_, depth) => removed.has(foldName(item.segments.slice(0, depth).join("/"))));
  return isRemoved ? undefined : disk.reason;
}

/** Every path that landing could not make new, or that would cost the user a file. */
function findProblems(fsx, root, items, { isFirstTime }) {
  const removed = new Set(items.filter((item) => !item.new).map((item) => foldName(item.path)));
  const problems = [];
  for (const item of items) {
    const disk = inspect(fsx, root, item.segments);
    let { state, reason } = stateOf(disk, item);
    if (state === "old" && item.new && !item.old) reason = findObstacle(fsx, root, item, disk, removed);
    // The same content as ours is still the user's own file, and taking the landing back would delete it.
    if (state === "new" && !item.old && isFirstTime) reason = "There is a file already";
    if (reason) problems.push({ path: item.path, reason });
  }
  return problems;
}

const foldersOf = (item) => item.segments.slice(1).map((_, depth) => item.segments.slice(0, depth + 1).join("/"));

/**
 * Looks only: whether the changes can be landed for the first time. `newFolders` are the folders that landing will
 * make, for taking it back.
 */
export function checkLanding({ folder, changes, fs, skipped = [] }) {
  const fsx = fsWith(fs);
  const root = realFolder(fsx, folder);
  if (!root.ok) return { ok: false, problems: [{ path: folder, reason: root.reason }], newFolders: [] };
  const { items, problems } = readChanges(changes, skipped);
  if (!problems.length) problems.push(...findProblems(fsx, root.path, items, { isFirstTime: true }));
  const folders = new Set(items.filter((item) => item.new && item.segments).flatMap(foldersOf));
  const newFolders = [...folders].filter((path) => inspect(fsx, root.path, path.split("/")).state !== "directory").sort();
  return { ok: !problems.length, problems, newFolders };
}

/** The permissions of a file after landing. Only the executable bit is git's; the rest stays as the user has it. */
function modeAfter(item, disk) {
  if (!item.old) return (item.new.mode === EXECUTABLE ? 0o777 : 0o666) & ~process.umask();
  if (item.old.mode === item.new.mode) return disk.mode;
  return item.new.mode === EXECUTABLE ? disk.mode | 0o100 | ((disk.mode & 0o444) >> 2) : disk.mode & ~0o111;
}

/** Removes the folders that are empty, the deepest first. */
function removeEmpty(fsx, root, folders) {
  for (const path of [...new Set(folders)].sort((a, b) => b.length - a.length)) {
    if (inspect(fsx, root, path.split("/")).state !== "directory") continue;
    try { fsx.rmdirSync(join(root, path)); } catch { /* it is not empty, or in use: then it stays */ }
  }
}

/**
 * Makes every path of `changes` new, and can be called again after a crash or a stop. Removals come first, so that a
 * file can become a folder and a folder a file. `id` names this landing in its temporary files. It stops at the first
 * file that is not ours; with `skipForeign`, for taking a landing back, it leaves that one alone and goes on. Then
 * `newFolders` are the only folders it removes.
 */
export async function applyChanges({ folder, changes, id, readContent, skipForeign = false, newFolders, fs, skipped = [] }) {
  const fsx = fsWith(fs);
  const result = { ok: false, changed: [], already: [], foreign: [], stopped: undefined };
  const stopAt = (path, reason) => { result.stopped = { path, reason }; return result; };
  const root = realFolder(fsx, folder);
  if (!root.ok) return stopAt(folder, root.reason);
  const { items, problems } = readChanges(changes, skipped);
  if (problems.length) return stopAt(problems[0].path, problems[0].reason);
  const tempOf = (item) => [...item.segments.slice(0, -1), `.agent-hub-land-${id}-${item.index}.tmp`];
  const foreign = new Map();
  let current;
  /** Looks again right before a step. Returns the disk when the path is still old, and notes everything else. */
  const lookAgain = (item) => {
    const disk = inspect(fsx, root.path, item.segments);
    let { state, reason } = stateOf(disk, item);
    if (state === "old" && item.new && !item.old && disk.state !== "missing") {
      [state, reason] = ["foreign", findObstacle(fsx, root.path, item, disk, new Set()) ?? disk.reason];
    }
    if (state === "foreign") foreign.set(item.path, reason);
    return state === "old" ? disk : undefined;
  };
  const isStopped = () => foreign.size > 0 && !skipForeign;
  try {
    for (const item of items) {
      current = item.path;
      const left = inspect(fsx, root.path, tempOf(item));
      if (left.state === "file") fsx.unlinkSync(left.target);
    }
    if (!skipForeign) {
      const [problem] = findProblems(fsx, root.path, items, { isFirstTime: false });
      if (problem) return stopAt(problem.path, problem.reason);
    }
    const removals = items.filter((item) => !item.new);
    for (const item of removals) {
      current = item.path;
      const disk = lookAgain(item);
      if (isStopped()) break;
      if (!disk) continue;
      fsx.unlinkSync(disk.target);
      result.changed.push(item.path);
    }
    if (!isStopped()) removeEmpty(fsx, root.path, newFolders ?? removals.flatMap(foldersOf));
    for (const item of items.filter((entry) => entry.new)) {
      if (isStopped()) break;
      current = item.path;
      if (!lookAgain(item)) continue;
      const data = await readContent(item.new.hash);
      if (blobHash(data) !== item.new.hash) return stopAt(item.path, "Its saved content is damaged");
      ensureParents(fsx, root.path, item.segments, { mode: 0o777 });
      const temp = join(root.path, ...tempOf(item));
      try {
        fsx.writeFileSync(temp, data, { flag: "wx", flush: true, mode: 0o600 });
        const disk = lookAgain(item); // writing took a moment, in which the user may have saved the file
        if (!disk) continue;
        if (!IS_WINDOWS) fsx.chmodSync(temp, modeAfter(item, disk));
        renameReplacing(fsx, temp, join(root.path, ...item.segments));
        result.changed.push(item.path);
      } finally {
        fsx.rmSync(temp, { force: true }); // after the rename there is none
      }
    }
    for (const item of isStopped() ? [] : items) {
      const { state, reason } = stateOf(inspect(fsx, root.path, item.segments), item);
      if (state !== "new" && !foreign.has(item.path)) foreign.set(item.path, reason ?? "It was changed back meanwhile");
    }
  } catch (error) {
    return stopAt(current, `${error?.code ?? "Error"}: ${errorText(error)}`);
  }
  result.foreign = [...foreign].map(([path, reason]) => ({ path, reason }));
  if (isStopped()) [result.stopped] = result.foreign;
  const settled = new Set([...foreign.keys(), ...result.changed]);
  result.already = items.map((item) => item.path).filter((path) => !settled.has(path));
  result.ok = !result.foreign.length;
  return result;
}
