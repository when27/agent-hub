// What exactly was tested: the commit plus the content of every file that differs from it, untracked ones included.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { isSensitivePath, openRepository } from "../safe-git.js";

const MAX_HASHED_BYTES = 32 * 1024 * 1024;

function contentHash(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "missing";
  const hash = createHash("sha256");
  if (stat.isSymbolicLink()) hash.update(`link:${fs.readlinkSync(file)}`);
  else if (!stat.isFile()) return "folder";
  else if (stat.size > MAX_HASHED_BYTES) hash.update(`large:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`); // programs cannot set the last one
  else hash.update(fs.readFileSync(file));
  hash.update(`:${stat.mode & 0o111}`); // whether it can be started as a program
  return hash.digest("hex").slice(0, 32);
}

/** { head, files: { path: hash } } for the working tree of an open repository. */
export async function takeSnapshot(repository, root) {
  const head = await repository.commitBefore();
  const names = (await repository.changedEntries(head)).flatMap(({ oldPath, newPath }) => [oldPath, newPath]).filter(Boolean);
  return { head, files: Object.fromEntries([...new Set(names)].sort().map((name) => [name, contentHash(join(root, name))])) };
}

/** The same for a folder, or null when it is in no Git repository, so that changes cannot be noticed. */
export async function snapshotOf(root) {
  let repository;
  try {
    repository = await openRepository(root);
  } catch {
    return null;
  }
  try {
    return await takeSnapshot(repository, root);
  } finally {
    repository.close();
  }
}

/** What differs between two snapshots, as short texts. A file whose name suggests a secret is not named. */
export function snapshotChanges(before, after) {
  if (!before || !after) return before === after ? [] : ["Git repository"];
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...names].filter((name) => before.files[name] !== after.files[name])
    .map((name) => (isSensitivePath(name) ? "a private file" : name));
  return [...(before.head === after.head ? [] : ["HEAD commit"]), ...new Set(changed)];
}
