// Contents that a finished run of parts brought into a project. They were audited and debloated there, so the review check
// does not ask for them again. It goes by the content of each file: whatever changes a file later counts as new work, and
// so does work in it that was there before the run, because the run's auditor never saw that as a change.
import fs from "node:fs";
import { join } from "node:path";
import { normalizeForCompare } from "../gemini-files.js";
import { isPlainObject } from "../harness-hub/protocol.js";
import { canonical } from "../locks.js";
import { writeStateFile } from "../parts/store.js";
import { blobHash } from "../safe-files.js";
import { openRepository } from "../safe-git.js";
import { hash } from "../updater/platform.js";

const KEEP_MS = 2 * 24 * 3600 * 1000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

const recordOf = (stateDir, project) => join(stateDir, "local", "landed-parts", `${hash(normalizeForCompare(canonical(project))).slice(0, 16)}.json`);

function isCurrent(entry, now) {
  return isPlainObject(entry) && Number.isFinite(entry.at) && Math.abs(now - entry.at) < KEEP_MS && /^[0-9a-f]{40,64}$/.test(entry.from)
    && (entry.hash === null || /^[0-9a-f]{40}$/.test(entry.hash));
}

/** { path: { hash, from, at } } without what is too old or damaged. An unreadable record proves nothing, so it counts as empty. */
function readLandings(stateDir, project, now) {
  try {
    const { v, files } = JSON.parse(fs.readFileSync(recordOf(stateDir, project), "utf8"));
    return v === 1 && isPlainObject(files) ? Object.fromEntries(Object.entries(files).filter(([, entry]) => isCurrent(entry, now))) : {};
  } catch {
    return {};
  }
}

/** The hash that git gives the content, null when there is no file, or undefined for anything that cannot be compared. */
function contentHash(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
  return blobHash(fs.readFileSync(file));
}

/**
 * A function that says whether a file of the project still has exactly the content that a run landed. The answer is the
 * commit from which on the work in it was reviewed, or undefined.
 */
export function landedContents(stateDir, project, now = Date.now()) {
  const landed = readLandings(stateDir, project, now);
  return (path) => {
    if (!Object.hasOwn(landed, path)) return undefined;
    try {
      return contentHash(join(project, path)) === landed[path].hash ? landed[path].from : undefined;
    } catch {
      return undefined; // it cannot be read, so nothing is proven
    }
  };
}

/**
 * What a run finds in the project when it starts: the last commit, and the files with uncommitted work. The value of such
 * a file is the commit from which on an earlier run reviewed it, or null when nobody did.
 */
export async function reviewStart(stateDir, project) {
  const landedFrom = landedContents(stateDir, project);
  const repository = await openRepository(project);
  try {
    const commit = await repository.commitBefore();
    const paths = [];
    await repository.changedLines(commit, (path) => { paths.push(path); return false; });
    return { commit, changed: Object.fromEntries(paths.map((path) => [path, landedFrom(path) ?? null])) };
  } finally {
    repository.close();
  }
}

/**
 * Remembers what a run landed. `files` is [{ path, hash, isShared }] and `start` what reviewStart found. Answers with the
 * files that hold other work too, so that they still count as not reviewed.
 */
export function rememberLanding(stateDir, project, files, start, now = Date.now()) {
  const landed = {}, others = [];
  for (const { path, hash: content, isShared } of files) {
    const from = Object.hasOwn(start.changed, path) ? start.changed[path] : start.commit;
    if (from && !isShared) landed[path] = { hash: content, from, at: now };
    else others.push(path);
  }
  try {
    const record = recordOf(stateDir, project);
    fs.mkdirSync(join(record, ".."), { recursive: true });
    writeStateFile(record, { v: 1, files: { ...readLandings(stateDir, project, now), ...landed } });
    return others;
  } catch {
    return files.map(({ path }) => path); // the landing itself is done, and the review check will ask as usual
  }
}
