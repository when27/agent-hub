// Remembers, per chat, since when its work has not been reviewed. The prompt hook writes it, the stop hook settles it.
// Holds no prompt and no answer. A chat is found by its id, or by its process when the hub cannot see the id.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isWithinRoot } from "../gemini-files.js";
import { isPlainObject, writeJsonFile } from "../harness-hub/protocol.js";

const WORK_VERSION = 1;
const UNREVIEWED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const KEPT_MS = 2 * UNREVIEWED_MAX_AGE_MS;

function workDir(stateDir) {
  return join(stateDir, "local", "review-work");
}

function workFile(stateDir, { harness, id }) {
  return join(workDir(stateDir), `${createHash("sha256").update(`${harness}\n${id}`).digest("hex").slice(0, 32)}.json`);
}

function parseWork(file) {
  let work;
  try {
    work = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined; // missing, or damaged: then this chat simply starts anew
  }
  const isValid = isPlainObject(work) && work.v === WORK_VERSION && Number.isFinite(work.since) && Number.isFinite(work.promptedAt)
    && typeof work.harness === "string" && typeof work.id === "string"
    && Array.isArray(work.folders) && work.folders.every((folder) => typeof folder === "string");
  return isValid ? work : undefined;
}

function removeOld(stateDir, now) {
  for (const name of readdirSync(workDir(stateDir))) {
    const file = join(workDir(stateDir), name);
    try {
      if (now - statSync(file).mtimeMs > KEPT_MS) rmSync(file, { force: true });
    } catch { /* another hook removed it, or it is in use: the next new chat tries again */ }
  }
}

/** The one spelling of a folder, so that it can be compared with the folder of a call. */
function realFolder(folder) {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/** A prompt starts new work, or continues work that was never reviewed. Each prompt allows one reminder. */
export function startWork(stateDir, { harness, id, pid, folders = [] }, now = Date.now()) {
  const file = workFile(stateDir, { harness, id });
  const earlier = parseWork(file);
  const isOpen = earlier && !earlier.isSettled && now - earlier.since < UNREVIEWED_MAX_AGE_MS && earlier.since <= now;
  mkdirSync(workDir(stateDir), { recursive: true });
  if (!earlier) removeOld(stateDir, now);
  writeJsonFile(file, {
    v: WORK_VERSION, harness, id, ...(pid ? { pid } : {}), folders: folders.map(realFolder),
    since: isOpen ? earlier.since : now,
    promptedAt: now,
    waits: isOpen ? earlier.waits ?? 0 : 0,
    wasReminded: false, isSettled: false,
  });
}

export function readWork(stateDir, chat) {
  return parseWork(workFile(stateDir, chat));
}

export function updateWork(stateDir, work, changes) {
  writeJsonFile(workFile(stateDir, work), { ...work, ...changes });
}

/**
 * The work that a hub call in `folder` belongs to, as { since, chat }. The process is asked first, because Claude Code
 * keeps the hub running with the old id after /clear and /resume. Antigravity names neither its chat nor its process:
 * then the newest prompt in that folder has to do, and `chat` is left out because it is a guess. Settled work gives no
 * `since`: without a preset no prompt starts new work, so it can be from two days ago.
 */
export function workOfCall(stateDir, origin, folder) {
  if (!origin?.harness) return undefined;
  let names;
  try {
    names = readdirSync(workDir(stateDir));
  } catch {
    return undefined; // no hook has written anything yet
  }
  const works = names.map((name) => parseWork(join(workDir(stateDir), name)))
    .filter((work) => work?.harness === origin.harness)
    .sort((a, b) => b.promptedAt - a.promptedAt);
  const own = (origin.pid && works.find((work) => work.pid === origin.pid)) || (origin.id && works.find((work) => work.id === origin.id));
  if (own) return own.isSettled ? { chat: own.id } : { since: own.since, chat: own.id };
  const isNear = (other) => isWithinRoot(other, folder) || isWithinRoot(folder, other);
  const near = origin.id ? undefined : works.find((work) => !work.isSettled && work.folders.some(isNear));
  return near && { since: near.since };
}
