// The saved state of a run of parts, and the only place that says which step may follow which. A run lives in
// <home>/.agent-hub/parts/<project>-<hash>/<run>/: `parts/<name>` and `merged` are the copies, `repo.git` keeps every
// version, and `state/run.json` is this state.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { isPlainObject, retryWhileBusy } from "../harness-hub/protocol.js";
import { takeEditLock } from "../locks.js";
import { normalizeForCompare } from "../gemini-files.js";
import { hash, realHome } from "../updater/platform.js";
import { PartsError } from "./repository.js";

/** The user's own changes during a run are merged like a part with this name. */
export const YOUR_CHANGES = "your-changes";
/** What the merger changes once all parts are in: after the combined audit, and after the debloater. */
export const EDITS = Object.freeze(["combined", "debloat"]);
const isPartName = (name) => name !== YOUR_CHANGES && !EDITS.includes(name);
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = 12;
const PART_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const RESERVED_NAME = /^(your-changes|combined|debloat|merged|start|con|prn|aux|nul|com\d|lpt\d)$/; // the last ones by Windows

export function partsRoot({ home } = {}) {
  return join(realHome(home), ".agent-hub", "parts");
}

/** A new folder name for a run: short, because Windows limits the length of a whole path. */
export function newRunFolder(root, project) {
  const name = basename(project).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "project";
  const day = new Date().toISOString().slice(5, 10).replace("-", "");
  return join(root, `${name}-${hash(normalizeForCompare(project)).slice(0, 8)}`, `${day}-${randomBytes(3).toString("hex")}`);
}

/** The places inside a run. */
export function runPaths(runDir) {
  const state = join(runDir, "state");
  return {
    state, file: join(state, "run.json"), repo: join(runDir, "repo.git"), merged: join(runDir, "merged"),
    parts: join(runDir, "parts"), part: (name) => join(runDir, "parts", name),
  };
}

export function requirePartNames(names) {
  if (!Array.isArray(names) || !names.length || names.length > MAX_PARTS) {
    throw new PartsError("names", `Name between 1 and ${MAX_PARTS} parts.`);
  }
  for (const name of names) {
    if (typeof name !== "string" || !PART_NAME.test(name) || RESERVED_NAME.test(name)) {
      throw new PartsError("names", `${JSON.stringify(name)} cannot be the name of a part. Use up to 31 small letters, digits and "-".`);
    }
  }
  if (new Set(names).size !== names.length) throw new PartsError("names", "Every part needs a name of its own.");
}

export function readRun(runDir) {
  const { file } = runPaths(runDir);
  let run;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) throw new Error("not a state file");
    run = JSON.parse(retryWhileBusy(() => fs.readFileSync(file, "utf8")));
  } catch (error) {
    if (error?.code === "ENOENT") throw new PartsError("no_run", `There is no run in ${runDir}.`);
    throw new PartsError("unreadable_run", `The state of the run in ${runDir} cannot be read: ${error.message}`);
  }
  const isWhole = isPlainObject(run) && run.v === 1 && isPlainObject(run.parts) && Array.isArray(run.settled)
    && ["owner", "project", "state"].every((key) => typeof run[key] === "string");
  if (!isWhole) throw new PartsError("unreadable_run", `The state of the run in ${runDir} is damaged or from another version.`);
  return run;
}

export function writeRun(runDir, run) {
  writeStateFile(runPaths(runDir).file, run);
}

/** Written to the disk itself and then renamed, so that a crash or a power cut leaves the old or the new state. */
export function writeStateFile(file, state) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(state, null, 1) + "\n", { mode: 0o600, flush: true });
    retryWhileBusy(() => fs.renameSync(temp, file));
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Runs one step at a time per run, also between two hubs. */
export async function holdRun(runDir, action) {
  const { state } = runPaths(runDir);
  if (!fs.existsSync(state)) throw new PartsError("no_run", `There is no run in ${runDir}.`);
  const lock = await takeEditLock({ lockDir: join(state, "locks"), folder: state, info: { agent: "parts" } });
  if (!lock.release) throw new PartsError("busy", "Another step of this run is still working. Try again when it is done.");
  try {
    return await action();
  } finally {
    lock.release();
  }
}

/** Every run on this computer that can be read, and the folders that look like one but cannot. */
export function listRuns(root) {
  const foldersIn = (folder) => {
    try {
      return fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(folder, entry.name));
    } catch {
      return []; // no runs yet
    }
  };
  return foldersIn(root).flatMap(foldersIn).map((runDir) => {
    try {
      return { runDir, run: readRun(runDir) };
    } catch (error) {
      return { runDir, problem: error.message };
    }
  });
}

/** The project folder of the runs goes with its last run. */
export function removeEmptyParent(runDir) {
  try { fs.rmdirSync(dirname(runDir)); } catch { /* it holds other runs */ }
}

// ---- Which step may follow which ----------------------------------------------------------------------------------

export function newRun({ id, owner, caller, project, subfolder, branch, hasFileModes, parts, createdAt }) {
  return {
    v: 1, id, owner, caller: typeof caller === "string" ? caller.trim().toLowerCase() : "",
    project, subfolder, branch, hasFileModes, createdAt, state: "starting",
    sparse: [], inner: {},
    start: null, yours: null, accepted: null,
    parts: Object.fromEntries(parts.map((name) => [name, { state: "working", rounds: 0 }])),
    candidate: null, settled: [], action: null, landing: null, count: 0,
  };
}

/** What to call when a landing stopped halfway: go on with parts_land, or take it back and end the run. */
export function landingInterruptedMessage(runId) {
  return `Landing was interrupted. Go on with parts_land (in a terminal: agent-hub parts land ${runId}), `
    + `or take it back with parts_end and discard: true (in a terminal: agent-hub parts end ${runId} --discard).`;
}

function need(isAllowed, code, message) {
  if (!isAllowed) throw new PartsError(code, message);
}

function needOpen(run) {
  need(run.state !== "starting", "not_started", "This run was never set up completely. End it and start a new one.");
  need(run.state !== "ending", "ending", "This run is being deleted.");
  need(run.state !== "landing", "landing", landingInterruptedMessage(run.id));
  need(run.state !== "landed", "landed", "This run has landed already.");
}

export function needCandidate(run, id) {
  needOpen(run);
  need(run.candidate, "no_candidate", "No merge is waiting for a decision.");
  need(run.candidate.id === id, "other_candidate", `The merge waiting for a decision is ${run.candidate.id}, not ${id}.`);
}

export function needMergeable(run, name) {
  needOpen(run);
  need(!run.candidate, "candidate_open", `The merge ${run.candidate?.id} (${run.candidate?.part}) has to be confirmed or rejected first.`);
  if (!isPartName(name)) return;
  need(Object.hasOwn(run.parts, name), "no_part", `This run has no part ${JSON.stringify(name)}.`);
  const { state } = run.parts[name];
  need(state === "working" || state === "sent back", "part_settled", `The part ${name} is ${state} already.`);
}

export function needLandable(run) {
  needOpen(run);
  need(!run.candidate, "candidate_open", `The merge ${run.candidate?.id} (${run.candidate?.part}) has to be confirmed or rejected first.`);
  const open = Object.keys(run.parts).filter((name) => !["merged", "dropped"].includes(run.parts[name].state));
  need(!open.length, "not_ready", `These parts are not merged yet: ${open.join(", ")}. Merge or drop them first.`);
  need(Object.values(run.parts).some((part) => part.state === "merged"), "not_ready", "No part was merged, so there is nothing to land.");
}

const withPart = (run, name, changes) => (isPartName(name) ? { ...run.parts, [name]: { ...run.parts[name], ...changes } } : run.parts);

/** What each event changes. An event that is not allowed now throws and changes nothing. */
const EVENTS = {
  started(run, { version, sparse = [], inner = {} }) {
    need(run.state === "starting", "started", "This run has started already.");
    return { state: "open", start: version, yours: version, accepted: version, sparse, inner };
  },
  /** From here to "merged" the folder `merged` is neither the old nor the new version. */
  merging(run, { part }) {
    needMergeable(run, part);
    return { action: { kind: "merging", part } };
  },
  merged(run, { candidate }) {
    needMergeable(run, candidate.part);
    return {
      candidate: { ...candidate, version: null }, count: run.count + 1, action: null,
      parts: withPart(run, candidate.part, { state: "merging", version: candidate.theirs }),
    };
  },
  /** The exact version that will be tested. Null when a file changed after the test. */
  saved(run, { id, version }) {
    needCandidate(run, id);
    return { candidate: { ...run.candidate, version } };
  },
  confirmed(run, { id, tree, commands, untested }) {
    needCandidate(run, id);
    const { part, version, theirs } = run.candidate;
    need(version && version.tree === tree, "other_version", "This is not the version that was saved for the test. Save it again and test that one.");
    return {
      accepted: version, candidate: null, parts: withPart(run, part, { state: "merged" }),
      ...(part === YOUR_CHANGES ? { yours: theirs } : {}),
      settled: [...run.settled, { id, part, outcome: "confirmed", tree, commands, ...(untested ? { untested } : {}) }],
    };
  },
  rejecting(run, { id, reason, tree }) {
    needCandidate(run, id);
    return { action: { kind: "rejecting", id, reason, tree } };
  },
  rejected(run) {
    need(run.action?.kind === "rejecting", "no_candidate", "No merge is being rejected.");
    const { part, id } = run.candidate;
    const { reason, tree } = run.action;
    return {
      candidate: null, action: null, settled: [...run.settled, { id, part, outcome: "rejected", tree, reason }],
      parts: withPart(run, part, { state: "sent back", rounds: (run.parts[part]?.rounds ?? 0) + 1, reason }),
    };
  },
  recovered: () => ({ action: null }),
  /** `merged` was emptied and filled again, so dependencies that were installed there are gone. */
  reset: (run) => ({ resets: (run.resets ?? 0) + 1 }),
  dropped(run, { part, reason }) {
    need(run.candidate?.part !== part, "candidate_open", `The part ${part} is being merged. Reject that merge first.`);
    needOpen(run);
    need(Object.hasOwn(run.parts, part), "no_part", `This run has no part ${JSON.stringify(part)}.`);
    need(run.parts[part].state !== "merged", "part_settled", `The part ${part} is merged, and later parts may build on it, so it cannot be dropped.`);
    return { parts: withPart(run, part, { state: "dropped", reason }) };
  },
  landing(run, { landing }) {
    needLandable(run);
    return { state: "landing", landing };
  },
  landed(run) {
    need(run.state === "landing", "not_ready", "This run is not being landed.");
    return { state: "landed" };
  },
  takenBack(run) {
    need(run.landing && ["landing", "landed"].includes(run.state), "not_landed", "This run has not landed, so there is nothing to take back.");
    return { state: "open", landing: null };
  },
  ending: () => ({ state: "ending", action: null }),
};

/** The state after an event. The given state stays as it is. */
export function applyEvent(run, { type, ...event }) {
  return { ...run, ...EVENTS[type](run, event) };
}
