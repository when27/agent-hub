// The steps of a run of parts: start, merge a part, save the version to test, confirm or reject it, land, end. They are
// functions of the hub and no tools for agents. Every step may be repeated after a crash: it first looks at the saved
// state, brings `merged` back in order when a step was interrupted, and answers a step that is already done.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { evaluateDelegationPolicy, resolveApproval } from "../delegation/policy.js";
import { isWithinRoot } from "../gemini-files.js";
import { canonical, overlaps, takeEditLock } from "../locks.js";
import { resolveWorkspace } from "../workspaces/overlay.js";
import { applyChanges, checkLanding, reverseChanges, skippedProblem } from "./land.js";
import {
  PartsError, compareTrees, createRepository, describeProject, emptyFolder, giveRepository, headOf, layoutOf, mergeVersions, openContents,
  readTree, requireGit, saveCopy, saveProject, setRef, someOf, writeCopy,
} from "./repository.js";
import {
  EDITS, YOUR_CHANGES, applyEvent, holdRun, landingInterruptedMessage, needCandidate, needLandable, needMergeable, newRun, newRunFolder,
  partsRoot, readRun, removeEmptyParent, requirePartNames, runPaths, writeRun,
} from "./store.js";

// These names are written into conflict markers, so the leftovers of a conflict can be told from other text.
const MERGED_REF = "refs/heads/merged";
const refOf = (part) => (part === YOUR_CHANGES ? `refs/heads/${YOUR_CHANGES}` : `refs/heads/part/${part}`);
const MARKER = new RegExp(`^(<{7} ${MERGED_REF}|>{7} refs/heads/(part/|${YOUR_CHANGES}))`, "m");

/** Files that say which packages a project needs. */
const PACKAGE_LIST = new RegExp("(^|/)(package\\.json|package-lock\\.json|npm-shrinkwrap\\.json|yarn\\.lock|pnpm-lock\\.yaml|pnpm-workspace\\.yaml|\\.npmrc|bun\\.lockb?"
  + "|requirements[^/]*\\.txt|pyproject\\.toml|setup\\.(py|cfg)|Pipfile(\\.lock)?|poetry\\.lock|uv\\.lock|Cargo\\.(toml|lock)|go\\.(mod|sum)"
  + "|Gemfile(\\.lock)?|composer\\.(json|lock)|pom\\.xml|build\\.gradle(\\.kts)?|[^/]*\\.csproj|packages\\.lock\\.json)$", "i");

const versionOf = ({ commit, tree }) => ({ commit, tree });

/**
 * Takes the edit lock of every folder for as long as `action` runs, so that no helper edits what is being read or
 * written. These are the locks that the hub's helpers use, so they are in its state folder.
 */
async function holdFolders(folders, { stateDir }, action) {
  const lockDir = join(stateDir, "locks");
  const held = [];
  try {
    for (const folder of folders) {
      const lock = await takeEditLock({ lockDir, folder, info: { agent: "parts" } });
      if (!lock.release) {
        throw new PartsError("folder_busy", `${lock.holder?.agent ?? "A helper"} is still working in ${folder}. Try again when it is done.`);
      }
      held.push(lock);
    }
    return await action();
  } finally {
    for (const lock of held) lock.release();
  }
}

/** One step of a run: only one at a time, only for its owner, and with an interrupted step put in order first. */
function withRun({ runDir: given, owner }, context, action, { isEnding = false } = {}) {
  const runDir = canonical(given);
  return holdRun(runDir, async () => {
    const step = {
      runDir, paths: runPaths(runDir), run: readRun(runDir),
      save(event) {
        step.run = applyEvent(step.run, event);
        writeRun(runDir, step.run);
      },
    };
    if (step.run.owner !== owner) throw new PartsError("not_owner", "This run belongs to another chat.");
    if (step.run.action && !isEnding) await holdFolders([step.paths.merged], context, () => finishInterrupted(step));
    return action(step);
  });
}

/** Fills an empty copy with a version, and gives it a .git for the helper that works in it. */
async function fillCopy({ run, paths }, folder, { commit, files }) {
  await writeCopy(paths.repo, { folder, to: files });
  fs.mkdirSync(join(folder, run.subfolder), { recursive: true }); // it may hold only files that did not come along
  await giveRepository(paths.repo, { folder, commit });
}

/** Everything in `merged` is replaced by one version: the last good one, so nothing of a rejected or half done merge stays. */
async function resetMerged(step, { commit } = step.run.accepted) {
  const { paths, run } = step;
  step.save({ type: "reset" }); // first: from here on nobody may count on installed packages
  emptyFolder(paths.merged);
  // The .git in there always shows what changed since the last good version.
  await fillCopy(step, paths.merged, { commit: run.accepted.commit, files: await readTree(paths.repo, commit) });
}

/**
 * Keeps what lies in `merged` now in the repository, under a name of its own. What cannot be kept is named instead of
 * stopping the step: a merge with a file that is too large must still be rejectable.
 */
async function keepMerged({ run, paths }, { name, base }) {
  try {
    const { tree, files, leftOut } = await saveCopy(paths.repo, {
      folder: paths.merged, base, parents: [base], hasFileModes: run.hasFileModes, isTolerant: true,
      ref: `refs/kept/${name}`, message: `merged before: ${name}`,
    });
    return { tree, files, notKept: leftOut.unsupported };
  } catch (error) {
    if (!(error instanceof PartsError)) throw error;
    return { tree: null, files: new Map(), notKept: [error.message] };
  }
}

async function finishInterrupted(step) {
  const { run } = step;
  if (run.action.kind === "rejecting") {
    await resetMerged(step);
    step.save({ type: "rejected" });
    return;
  }
  // A merge stopped halfway. No helper has worked on it yet, but what is there is kept all the same.
  await keepMerged(step, { name: `interrupted-${randomBytes(3).toString("hex")}`, base: run.accepted.commit });
  await resetMerged(step);
  step.save({ type: "recovered" });
}

// ---- Start --------------------------------------------------------------------------------------------------------

/**
 * The project's own rules for workers count for a run too: at the start, and again before anything is written into it.
 * A run in a subfolder needs the permission of both, because it copies and lands the whole project.
 */
function requireAllowed({ project, subfolder }, { config, stateDir, approval }) {
  for (const folder of new Set([project, join(project, subfolder)])) {
    const { config: settings, problem } = resolveWorkspace(stateDir, config, folder);
    if (problem) throw new PartsError("settings", problem);
    if (settings?.editLocks === false) {
      throw new PartsError("edit_locks", "Edit locks are switched off (editLocks: false). Runs need them to know when a helper is done.");
    }
    const gate = resolveApproval({ ...approval, policy: evaluateDelegationPolicy(settings, { role: "implementor", readOnly: false }) });
    if (!gate.allowed) throw new PartsError(gate.reasonCode, gate.message);
  }
}

/**
 * Makes one copy of the project per part, and one called `merged`. The copies hold the project as it is now, with
 * uncommitted changes. `owner` names the chat: only it can take the next steps.
 */
export async function startRun({ project, parts, owner, caller }, context) {
  if (typeof owner !== "string" || !owner) throw new PartsError("not_owner", "A run needs an owner.");
  requirePartNames(parts);
  await requireGit();
  const described = await describeProject(project);
  const subfolder = relative(described.root, fs.realpathSync.native(project));
  requireAllowed({ project: described.root, subfolder }, context);
  const root = context.root ?? partsRoot();
  if (overlaps(canonical(root), canonical(described.root))) {
    throw new PartsError("overlap", `The project and the folder for the copies (${root}) lie in one another.`);
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const runDir = newRunFolder(fs.realpathSync.native(root), described.root);
  const paths = runPaths(runDir);
  for (const folder of [paths.state, paths.merged, ...parts.map(paths.part)]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  let run = newRun({
    id: basename(runDir), owner, caller, project: described.root, subfolder,
    branch: described.head.branch || described.head.commit, hasFileModes: described.hasFileModes, parts, createdAt: new Date().toISOString(),
  });
  writeRun(runDir, run);
  try {
    createRepository(paths.repo, { excludes: described.excludes });
    const saved = await holdFolders([described.root], context, () => saveProject(paths.repo, {
      root: described.root, hasFileModes: described.hasFileModes, ref: "refs/heads/start", message: "The project at the start",
    }));
    for (const folder of [paths.merged, ...parts.map(paths.part)]) await fillCopy({ run, paths }, folder, saved);
    run = applyEvent(run, { type: "started", version: versionOf(saved), sparse: saved.leftOut.sparse, inner: saved.innerHeads });
    writeRun(runDir, run);
    const folderOf = (folder) => join(folder, run.subfolder);
    return {
      runDir, run: run.id, project: run.project, leftOut: saved.leftOut, merged: folderOf(paths.merged),
      parts: Object.fromEntries(parts.map((name) => [name, folderOf(paths.part(name))])),
    };
  } catch (error) {
    // Nobody has worked in it yet, so it can go without a question.
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* it stays, and can be ended */ }
    removeEmptyParent(runDir);
    throw error;
  }
}

/** Stores the caller name of an older run, so that later commands choose the same helpers. */
export function rememberCaller({ runDir }, caller) {
  const name = typeof caller === "string" ? caller.trim().toLowerCase() : "";
  if (!name || name === "unknown") return Promise.resolve(""); // a plain terminal: the chat that comes later knows better
  return holdRun(canonical(runDir), () => {
    const run = readRun(runDir);
    if (run.caller) return run.caller;
    writeRun(runDir, { ...run, caller: name });
    return name;
  });
}

// ---- Merge --------------------------------------------------------------------------------------------------------

function candidateAnswer({ candidate }) {
  // An exact merge holds nothing but the part's own copy, because nothing else was merged before.
  const isExact = candidate.merge.tree === candidate.theirs.tree;
  return { candidate: candidate.id, part: candidate.part, conflicts: candidate.conflicts, isExact };
}

/** Leaves exactly the last good version in `merged`. What somebody changed there since is kept in the repository. */
async function cleanMerged(step, id) {
  const { accepted } = step.run;
  const present = await keepMerged(step, { name: `${id}/before`, base: accepted.commit });
  if (present.tree !== accepted.tree || present.notKept.length) await resetMerged(step);
}

/** Merges a saved version into `merged`. The caller holds the locks. */
async function openCandidate(step, { part, theirs }) {
  const { run, paths } = step;
  const id = `m${run.count + 1}`;
  await setRef(paths.repo, MERGED_REF, run.accepted.commit);
  const merge = await mergeVersions(paths.repo, { ours: MERGED_REF, theirs: refOf(part), ref: `refs/kept/${id}/merge`, message: `Merge ${part}` });
  step.save({ type: "merging", part });
  await cleanMerged(step, id);
  await writeCopy(paths.repo, { folder: paths.merged, from: await readTree(paths.repo, run.accepted.commit), to: merge.files });
  // Its .git shows the last good version as the start, so `git diff` in there is exactly this merge.
  await giveRepository(paths.repo, { folder: paths.merged, commit: run.accepted.commit });
  step.save({ type: "merged", candidate: { id, part, merge: versionOf(merge), theirs: versionOf(theirs), conflicts: merge.conflicts } });
  return candidateAnswer(step.run);
}

/** Merges one part into `merged`, where it waits until it is confirmed or rejected. */
export function mergePart({ runDir, owner, part }, context) {
  return withRun({ runDir, owner }, context, async (step) => {
    const { run, paths } = step;
    if (run.candidate?.part === part) return candidateAnswer(run); // asked again after a restart
    needMergeable(run, part);
    if (part === YOUR_CHANGES) throw new PartsError("no_part", "Your own changes are merged when the run lands.");
    return holdFolders([paths.part(part), paths.merged], context, async () => {
      const theirs = await saveCopy(paths.repo, {
        folder: paths.part(part), base: run.start.commit, parents: [run.start.commit], hasFileModes: run.hasFileModes,
        ref: refOf(part), message: `Part ${part}`,
      });
      if (theirs.tree === run.start.tree) {
        const never = [...theirs.leftOut.secret, ...theirs.leftOut.ignored];
        const others = never.length ? ` It has files that are never merged: ${someOf(never)}.` : "";
        const message = `The part ${part} changed nothing that can be merged.${others} Let it work, or drop it.`;
        throw new PartsError("nothing_to_merge", message, { leftOut: theirs.leftOut });
      }
      return { ...await openCandidate(step, { part, theirs }), leftOut: theirs.leftOut };
    });
  });
}

/**
 * Lets the merger change the merged result once all parts are in. It is then saved, tested, and confirmed or rejected
 * like a merge.
 */
export function openEdit({ runDir, owner, name }, context) {
  return withRun({ runDir, owner }, context, (step) => {
    if (step.run.candidate?.part === name) return candidateAnswer(step.run); // asked again after a restart
    if (!EDITS.includes(name)) throw new PartsError("no_part", `There is no edit ${JSON.stringify(name)}.`);
    needLandable(step.run);
    return holdFolders([step.paths.merged], context, async () => {
      const id = `m${step.run.count + 1}`;
      await cleanMerged(step, id);
      const { accepted } = step.run;
      await giveRepository(step.paths.repo, { folder: step.paths.merged, commit: accepted.commit });
      step.save({ type: "merged", candidate: { id, part: name, merge: accepted, theirs: accepted, conflicts: [] } });
      return candidateAnswer(step.run);
    });
  });
}

/**
 * Puts `merged` back to the version that was tested, or to the last good one, after the project's own commands ran in it.
 * What they changed is no part of the work. Ignored files, such as installed packages, stay. Answers with the names.
 */
export function restoreVersion({ runDir, owner }, context) {
  return withRun({ runDir, owner }, context, (step) => holdFolders([step.paths.merged], context, async () => {
    const { run, paths } = step;
    const version = run.candidate ? run.candidate.version : run.accepted;
    if (!version) throw new PartsError("other_version", "There is no saved version to go back to.");
    const { tree, files, notKept } = await keepMerged(step, { name: `after-commands-${randomBytes(3).toString("hex")}`, base: version.commit });
    if (tree === version.tree && !notKept.length) return { changed: [] };
    const wanted = await readTree(paths.repo, version.commit);
    if (notKept.length) await resetMerged(step, version);
    else await writeCopy(paths.repo, { folder: paths.merged, from: files, to: wanted });
    return { changed: [...compareTrees(wanted, files).map((change) => change.path), ...notKept] };
  }));
}

/** One value for all lists of packages in a version. When it changes, the packages have to be installed again. */
function packagesOf(files) {
  const lists = [...files].filter(([path]) => PACKAGE_LIST.test(path)).map(([path, { hash }]) => `${path} ${hash}`).sort();
  return createHash("sha1").update(lists.join("\n")).digest("hex");
}

/** The same for the last good version. */
export async function acceptedPackages(runDir) {
  return packagesOf(await readTree(runPaths(runDir).repo, readRun(runDir).accepted.commit));
}

/** The files that would change in the project if the run landed now. */
export async function changedFiles(runDir) {
  const { yours, accepted } = readRun(runDir);
  return (await changesOf(runPaths(runDir).repo, { from: yours.commit, to: accepted.commit })).map((change) => change.path);
}

/** Whether a part differs from the project at the start. The caller knows that nobody works in it. */
export async function hasChanges({ runDir, part }) {
  const run = readRun(runDir);
  const { tree } = await saveCopy(runPaths(runDir).repo, {
    folder: runPaths(runDir).part(part), base: run.start.commit, parents: [run.start.commit], hasFileModes: run.hasFileModes, isTolerant: true,
    ref: `refs/kept/looked-at/${part}`, message: `Part ${part}, only looked at`,
  });
  return tree !== run.start.tree;
}

/**
 * What a landing brings into the project: [{ path, hash, isShared }], with the hash that Git gives the content, or null
 * for a deleted file. `isShared` marks files that the user changed too while the run worked.
 */
export async function landedFiles(runDir) {
  const { landing, start } = readRun(runDir);
  if (!landing) return [];
  const { repo } = runPaths(runDir);
  const yours = new Set((await changesOf(repo, { from: start.commit, to: landing.from })).map(({ path }) => path));
  return (await changesOf(repo, landing)).map(({ path, new: file }) => ({ path, hash: file?.hash ?? null, isShared: yours.has(path) }));
}

async function filesWithMarkers(repo, files) {
  const contents = openContents(repo);
  try {
    const found = [];
    for (const { path, new: file } of files) {
      if (file && MARKER.test((await contents.read(file.hash)).toString("latin1"))) found.push(path);
    }
    return found;
  } finally {
    await contents.close();
  }
}

function saveMerged({ run, paths }, ref) {
  const { candidate } = run;
  return saveCopy(paths.repo, {
    folder: paths.merged, base: candidate.merge.commit, parents: [run.accepted.commit, candidate.theirs.commit],
    hasFileModes: run.hasFileModes, ref, message: `Merge ${candidate.part}, as tested`,
  });
}

/**
 * Saves `merged` as the exact version to test. The answer names what was changed beyond git's own merge, and the
 * conflicts nobody touched, because git leaves some of them without a marker, such as two versions of a picture.
 */
export function saveVersion({ runDir, owner, candidate: id }, context) {
  return withRun({ runDir, owner }, context, (step) => {
    needCandidate(step.run, id);
    return holdFolders([step.paths.merged], context, async () => {
      const { run, paths } = step;
      const saved = await saveMerged(step, `refs/kept/${id}/version`);
      const merged = await readTree(paths.repo, run.candidate.merge.commit);
      const accepted = await readTree(paths.repo, run.accepted.commit);
      const marked = await filesWithMarkers(paths.repo, compareTrees(accepted, saved.files));
      if (marked.length) throw new PartsError("conflict_markers", `Conflict markers are left in ${someOf(marked)}.`, { files: marked });
      const changed = compareTrees(merged, saved.files).map((change) => change.path);
      step.save({ type: "saved", id, version: versionOf(saved) });
      return {
        candidate: id, version: saved.tree, changedByMerger: changed, leftOut: saved.leftOut, packages: packagesOf(saved.files),
        untouchedConflicts: run.candidate.conflicts.filter((path) => !changed.includes(path)),
      };
    });
  });
}

function requirePassed(commands, untested) {
  const isList = Array.isArray(commands) && commands.every((entry) => typeof entry?.command === "string" && Number.isInteger(entry.exitCode));
  if (!isList) throw new PartsError("commands", "Name each command with its exit code.");
  const failed = commands.filter((entry) => entry.exitCode !== 0);
  if (failed.length) throw new PartsError("failed_test", `This failed: ${someOf(failed.map((entry) => entry.command))}. Reject the merge instead.`);
  if (!commands.length && !untested) throw new PartsError("commands", "Nothing was run. Name the commands, or say why there is nothing to test.");
}

/** The answer to a decision that was already made, or undefined. Another decision about the same merge is refused. */
function settledAnswer(run, id, outcome, tree) {
  const settled = run.settled.find((entry) => entry.id === id);
  if (!settled) return undefined;
  if (settled.outcome !== outcome || (tree !== undefined && settled.tree !== tree)) {
    throw new PartsError("settled", `The merge ${id} was ${settled.outcome} already${tree === undefined ? "" : ", with another version"}.`);
  }
  return { candidate: id, part: settled.part, outcome };
}

/**
 * Accepts the version that was tested, for good. If a file changed since it was saved, the test says nothing about what
 * is there now, so the version has to be saved and tested again.
 */
export function confirmMerge({ runDir, owner, candidate: id, version, commands, untested }, context) {
  return withRun({ runDir, owner }, context, (step) => {
    if (typeof version !== "string") throw new PartsError("other_version", "Name the version that was tested.");
    const done = settledAnswer(step.run, id, "confirmed", version);
    if (done) return done;
    needCandidate(step.run, id);
    requirePassed(commands, untested);
    return holdFolders([step.paths.merged], context, async () => {
      const saved = step.run.candidate.version;
      if (saved?.tree === version) {
        const now = await saveMerged(step, `refs/kept/${id}/confirmed`);
        if (now.tree !== version) {
          const files = compareTrees(await readTree(step.paths.repo, saved.commit), now.files).map((change) => change.path);
          step.save({ type: "saved", id, version: null });
          const message = `These files changed after the version was saved: ${someOf(files)}. Save it again and test that one.`;
          throw new PartsError("changed_since_test", message, { files });
        }
      }
      step.save({ type: "confirmed", id, tree: version, commands, untested });
      return settledAnswer(step.run, id, "confirmed", version);
    });
  });
}

/** Sends a part back to its worker. What was in `merged` is kept in the repository, and the folder starts afresh. */
export function rejectMerge({ runDir, owner, candidate: id, reason }, context) {
  return withRun({ runDir, owner }, context, (step) => {
    const done = settledAnswer(step.run, id, "rejected");
    if (done) return done;
    needCandidate(step.run, id);
    if (typeof reason !== "string" || !reason.trim()) throw new PartsError("reason", "Say why, because the part's worker gets this as its report.");
    return holdFolders([step.paths.merged], context, async () => {
      const { tree, notKept } = await keepMerged(step, { name: `${id}/rejected`, base: step.run.candidate.merge.commit });
      step.save({ type: "rejecting", id, reason: reason.trim(), tree });
      await resetMerged(step);
      step.save({ type: "rejected" });
      return { ...settledAnswer(step.run, id, "rejected"), notKept };
    });
  });
}

/** Gives up a part that is not merged. Its copy stays until the run ends. */
export function dropPart({ runDir, owner, part, reason = "" }, context) {
  return withRun({ runDir, owner }, context, (step) => {
    if (step.run.parts[part]?.state !== "dropped") step.save({ type: "dropped", part, reason });
    return { part, outcome: "dropped" };
  });
}

// ---- Land ---------------------------------------------------------------------------------------------------------

/** The changes a landing makes, read again from the repository: it holds the old and the new content of every file. */
async function changesOf(repo, { from, to }) {
  return compareTrees(...await Promise.all([readTree(repo, from), readTree(repo, to)]));
}

async function writeProject(step, changes, options) {
  const contents = openContents(step.paths.repo);
  try {
    return await applyChanges({ folder: step.run.project, changes, readContent: contents.read, ...options });
  } finally {
    await contents.close();
  }
}

async function writeLanding(step, changes, skipped) {
  const result = await writeProject(step, changes, { id: step.run.landing.id, skipped });
  if (!result.ok) return { outcome: "stopped", stopped: result.stopped, files: changes.map((change) => change.path) };
  step.save({ type: "landed" });
  return { outcome: "landed", files: changes.map((change) => change.path) };
}

/** Refuses to land when an inner repository is on another branch or commit than at the start, as for the project. */
function checkInnerHeads(stored = {}, current = {}) {
  for (const [path, head] of Object.entries(stored)) {
    if (current[path] === head) continue;
    throw new PartsError("other_branch", current[path] === undefined
      ? `The inner repository ${path} is not there any more. Put it back, then land.`
      : `The inner repository ${path} is on another branch or commit than at the start (${head}). Switch back, then land.`);
  }
}

/**
 * Brings the tested result into the user's folder, as uncommitted changes. When the user changed something meanwhile,
 * those changes are merged first and have to be tested like a part: the answer is then "merge". Called again after a
 * crash or a stop, it goes on where it was.
 */
export function land({ runDir, owner }, context) {
  return withRun({ runDir, owner }, context, async (step) => {
    const { paths } = step;
    if (step.run.state === "landed") return { outcome: "landed", files: [] };
    requireAllowed(step.run, context);
    if (step.run.candidate?.part === YOUR_CHANGES) return { outcome: "merge", ...candidateAnswer(step.run) };
    if (step.run.state !== "landing") needLandable(step.run);
    return holdFolders([step.run.project, paths.merged], context, async () => {
      const { run } = step;
      const head = await headOf(run.project);
      if ((head.branch || head.commit) !== run.branch) {
        throw new PartsError("other_branch", `The project is on another branch than at the start (${run.branch}). Switch back, then land.`);
      }
      const layout = await layoutOf(run.project);
      checkInnerHeads(run.inner, layout.innerHeads);
      const skipped = [...new Set([...(run.sparse ?? []), ...layout.sparse])];
      if (run.state === "landing") return writeLanding(step, await changesOf(paths.repo, run.landing), skipped);
      const yours = await saveProject(paths.repo, {
        root: run.project, parent: run.yours.commit, hasFileModes: run.hasFileModes,
        ref: refOf(YOUR_CHANGES), message: "Your changes during the run",
      });
      if (yours.tree !== run.yours.tree) return { outcome: "merge", ...await openCandidate(step, { part: YOUR_CHANGES, theirs: yours }) };
      const landing = { id: randomBytes(4).toString("hex"), from: run.yours.commit, to: run.accepted.commit };
      const changes = await changesOf(paths.repo, landing);
      const blocked = skippedProblem(changes, skipped);
      if (blocked) return { outcome: "stopped", stopped: blocked, files: changes.map((change) => change.path) };
      const check = checkLanding({ folder: run.project, changes, skipped });
      if (!check.ok) {
        const files = check.problems.map((problem) => problem.path);
        const first = check.problems.slice(0, 3).map((problem) => `${problem.path}: ${problem.reason}`).join("; ");
        throw new PartsError("in_the_way", `Nothing was changed. ${first}`, { files, problems: check.problems });
      }
      step.save({ type: "landing", landing: { ...landing, newFolders: check.newFolders } });
      return writeLanding(step, changes, skipped);
    });
  });
}

async function takeBack(step, context) {
  const { landing } = step.run;
  if (!landing) throw new PartsError("not_landed", "This run has not landed, so there is nothing to take back.");
  return holdFolders([step.run.project], context, async () => {
    const changes = reverseChanges(await changesOf(step.paths.repo, landing));
    // With the id of the landing, so that a temporary file it left behind goes too.
    const result = await writeProject(step, changes, { id: landing.id, skipForeign: true, newFolders: landing.newFolders });
    if (result.stopped) return { outcome: "stopped", stopped: result.stopped };
    step.save({ type: "takenBack" });
    return { outcome: "taken back", kept: result.foreign };
  });
}

/** Puts the old files back. A file that is neither the old nor the landed version is the user's and stays. */
export function takeBackLanding({ runDir, owner }, context) {
  return withRun({ runDir, owner }, context, (step) => takeBack(step, context));
}

// ---- Status and end -----------------------------------------------------------------------------------------------

/** How a run stands. Only looks, and works for everybody. */
export function runStatus({ runDir }) {
  const run = readRun(runDir);
  return {
    run: run.id, project: run.project, state: run.state, isInterrupted: Boolean(run.action), version: run.accepted?.tree,
    parts: Object.fromEntries(Object.entries(run.parts).map(([name, part]) => {
      const { state, rounds, reason } = part;
      return [name, { state, rounds, ...(reason ? { reason } : {}) }];
    })),
    candidate: run.candidate && { ...candidateAnswer(run), version: run.candidate.version?.tree ?? null },
  };
}

/** The copies that hold work which is not in the user's folder: [{ part, reason }]. */
async function unlandedWork({ run, paths }) {
  if (!run.start) return [];
  const lost = [];
  const add = (part, reason) => lost.push({ part, reason });
  /** The tree of a copy as it is now. Files in it that no merge ever takes are work too. */
  const treeOf = async (folder, name, base) => {
    const { tree, leftOut } = await saveCopy(paths.repo, {
      folder, base, parents: [base], hasFileModes: run.hasFileModes, isTolerant: true, ref: `refs/kept/end/${name}`, message: `${name} at the end`,
    });
    const never = [...leftOut.secret, ...leftOut.unsupported];
    if (never.length) add(name, `has files that are never merged: ${someOf(never)}`);
    return tree;
  };
  for (const [name, part] of Object.entries(run.parts)) {
    if (!fs.existsSync(paths.part(name))) continue;
    const tree = await treeOf(paths.part(name), name, run.start.commit);
    if (tree === run.start.tree) continue;
    if (part.state !== "merged") add(name, `${part.state}, never merged`);
    else if (tree !== part.version.tree) add(name, "changed after it was merged");
    else if (run.state !== "landed") add(name, "merged, but never landed");
  }
  if (run.candidate) add(run.candidate.part, "its merge is not decided");
  else if (fs.existsSync(paths.merged) && await treeOf(paths.merged, "merged", run.accepted.commit) !== run.accepted.tree) {
    add("merged", "changed after the last merge was confirmed");
  }
  return lost;
}

/**
 * Deletes a run with all its copies. With work in it that never landed it refuses and names that work, unless `discard`
 * says that it can go. A landing that stopped halfway is taken back first: `kept` names the files that somebody changed
 * since, which stay as they are.
 */
export function endRun({ runDir, owner, discard = false }, context) {
  return withRun({ runDir, owner }, context, async (step) => {
    const { run, paths } = step;
    let kept = [];
    if (run.state === "landing") {
      if (!discard) throw new PartsError("landing", landingInterruptedMessage(run.id));
      const { stopped, kept: changed = [] } = await takeBack(step, context);
      if (stopped) {
        throw new PartsError("landing", `The landing could not be taken back at ${stopped.path} (${stopped.reason}). Clear the way for this file, then end the run again.`);
      }
      kept = changed.map(({ path: file }) => file);
    }
    const folders = [paths.merged, ...Object.keys(run.parts).map(paths.part)];
    return holdFolders(folders, context, async () => {
      if (!discard && run.state !== "ending") {
        const lost = await unlandedWork(step);
        if (lost.length) {
          const names = lost.map(({ part, reason }) => `${part} (${reason})`).join(", ");
          throw new PartsError("not_landed", `This work is not in your folder: ${names}. End the run with discard to delete it.`, { lost });
        }
      }
      step.save({ type: "ending" });
      // The state goes last, so that an interrupted end can be repeated.
      for (const folder of [paths.parts, paths.merged, paths.repo]) removeRunFolder(runDir, folder);
      return { run: run.id, outcome: "ended", kept };
    });
  }, { isEnding: true }).then((answer) => {
    const folder = canonical(runDir);
    removeRunFolder(dirname(folder), folder);
    removeEmptyParent(folder);
    return answer;
  });
}

function removeRunFolder(parent, folder) {
  if (!isWithinRoot(parent, folder) || parent === folder) throw new Error(`${folder} is not part of the run.`);
  try {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    throw new PartsError("in_use", `${folder} is still in use (${error.code}). Close what works in it, then end the run again.`);
  }
}
