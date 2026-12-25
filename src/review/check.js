// Decides, when an agent wants to stop, whether the reviews its preset asks for are still missing.
// It asks once per prompt. It never runs a helper itself, and any problem here lets the agent stop.
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { loadConfig } from "../config.js";
import { isWithinRoot } from "../gemini-files.js";
import { readSettings } from "../harness-hub/settings.js";
import { outcomeOf, readLogTail } from "../metrics/report.js";
import { findCopy } from "../parts/origin.js";
import { presetOverridesFromSettings, resolvePreset, reviewSteps } from "../pipeline/presets.js";
import { findWorkTree } from "../safe-git.js";
import { codeChangedSince } from "./changes.js";
import { landedContents } from "./landed.js";
import { readWork, updateWork } from "./work.js";

/** An edit within both limits is small enough to go without a review. */
const SMALL_EDIT = Object.freeze({ files: 3, lines: 20 });
const LOG_TAIL_BYTES = 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const PROJECTS_CHECKED = 4;
/** How often a stop may pass because something still runs in the background: a dev server would run forever. */
const MAX_WAITS = 2;
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** The JSON lines at the end of a file that contain `text`. The first line can be cut, so it may not parse. */
function tailEntries(file, maxBytes, text) {
  let tail;
  try {
    tail = readLogTail(file, maxBytes).buffer.toString("utf8");
  } catch {
    return []; // not readable: the other sources still count
  }
  const entries = [];
  for (const line of tail.split("\n")) {
    if (!line.includes(text)) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object") entries.push(entry);
    } catch { /* a cut or half-written line */ }
  }
  return entries;
}

function callsOfWork(stateDir, work) {
  return tailEntries(join(stateDir, "logs", "calls.jsonl"), LOG_TAIL_BYTES, `"${work.harness}"`).filter((call) => (
    call.caller === work.harness && call.depth === 0 && typeof call.cwd === "string"
    && Date.parse(call.at) >= work.since && (!call.chat || call.chat === work.id)));
}

/** Folders of the files that Claude Code's own edit tools wrote. Its chat often runs in a folder above the project. */
function editedFolders(transcript, since) {
  if (typeof transcript !== "string" || !transcript.endsWith(".jsonl")) return [];
  const folders = new Set();
  for (const entry of tailEntries(transcript, TRANSCRIPT_TAIL_BYTES, '"tool_use"')) {
    if (!(Date.parse(entry.timestamp) >= since) || !Array.isArray(entry.message?.content)) continue;
    for (const part of entry.message.content) {
      const file = part?.type === "tool_use" && EDIT_TOOLS.has(part.name) && (part.input?.file_path ?? part.input?.notebook_path);
      if (typeof file === "string" && isAbsolute(file)) folders.add(dirname(file));
    }
  }
  return [...folders];
}

/** Work in a copy that a run of parts made is work on the project of that run. */
function projectOf(folder) {
  try {
    const real = realpathSync.native(folder);
    return findCopy(real)?.run.project ?? findWorkTree(real);
  } catch {
    return undefined; // deleted since, or not in a Git project
  }
}

/** Projects with more than a small edit since a moment. What a run of parts landed was reviewed there already. */
async function changedProjects(stateDir, folders, since) {
  const roots = [...new Set(folders.filter(Boolean).map(projectOf).filter(Boolean))].slice(0, PROJECTS_CHECKED);
  const projects = await Promise.all(roots.map(async (root) => {
    try {
      return { root, ...await codeChangedSince(root, since, landedContents(stateDir, root)) };
    } catch {
      return { root, files: 0, lines: 0 }; // Git cannot read this one, so nothing can be said about it
    }
  }));
  return projects.filter(({ files, lines }) => files > SMALL_EDIT.files || lines > SMALL_EDIT.lines);
}

/**
 * Whether every changed project had a successful review. `changedFiles` is missing when the hub only guessed the role from
 * the prompt, 0 when nothing had changed yet, and null when the hub could not add the diff itself. A review of a copy
 * (`project`) saw only a part, or the parts before they landed.
 */
function isReviewed(role, calls, projects) {
  const reviews = calls.filter((call) => call.role === role && outcomeOf(call) === "completed"
    && call.changedFiles !== undefined && call.changedFiles !== 0 && !call.project);
  return projects.every(({ root }) => reviews.some((call) => isWithinRoot(root, call.cwd) || isWithinRoot(call.cwd, root)));
}

function isEnabled() {
  try {
    return loadConfig().reviewCheck !== false;
  } catch {
    return false;
  }
}

function reminder(preset, missing, projects) {
  const changed = projects.map(({ root, files, lines }) => `${root} (${lines} lines in ${files} code file${files === 1 ? "" : "s"})`).join(" and ");
  const calls = missing.map(({ step, call }) => (step === "audit"
    ? `audit with ${call}, then fix its blocking and major findings and run the tests`
    : `debloat with ${call}, then apply what is worth it and test again`)).join("; ");
  return `[agent-hub review check] The user's ${preset.label} preset includes a review after code changes. This work changed ${changed}, ` +
    `and the hub has not seen ${missing.map(({ step }) => `the ${step} step`).join(" or ")}${projects.length > 1 ? " for each of them" : ""}. ` +
    "If the user said to leave it out, the work is not finished yet, or the changes are not yours, skip it and say in one line what you left out and why. " +
    `Otherwise, please finish the review before you stop: ${calls}. ` +
    "Pass the project folder as cwd; the hub adds the diff. If such a call is still running, wait for it with wait_jobs. You are asked only once.";
}

/**
 * Undefined when there is nothing to say. Otherwise `review` has the state of each step, and `reason` is the text for
 * the agent when it should go on. `chat` is { harness, id }. After `endsAt` nobody waits for the answer any more.
 */
export async function reviewAtStop(chat, { stateDir, folders = [], transcript, isWaiting = false, isContinuation = false, endsAt = Infinity }) {
  const settings = readSettings(stateDir);
  const preset = settings.preset && resolvePreset(settings.preset, presetOverridesFromSettings(settings));
  const steps = reviewSteps(preset, { caller: chat.harness }).filter(({ isSelf }) => !isSelf);
  const work = steps.length ? readWork(stateDir, chat) : undefined;
  if (!work || work.isSettled || !isEnabled()) return undefined;
  if (isWaiting && (work.waits ?? 0) < MAX_WAITS) {
    updateWork(stateDir, work, { waits: (work.waits ?? 0) + 1 });
    return undefined;
  }
  const calls = callsOfWork(stateDir, work);
  // A call that names no chat can be from any chat of this app. It may count as a review, but not as a place of this work.
  const ownCalls = calls.filter((call) => call.chat);
  const projects = await changedProjects(
    stateDir, [...folders, ...work.folders, ...ownCalls.map((call) => call.project ?? call.cwd), ...editedFolders(transcript, work.since)], work.since);
  // Git took a while. A new prompt has its own note by now, which must stay as it is.
  if (Date.now() > endsAt || readWork(stateDir, chat)?.promptedAt !== work.promptedAt) return undefined;
  if (!projects.length) {
    updateWork(stateDir, work, { isSettled: true });
    return undefined;
  }
  const missing = steps.filter(({ role }) => !isReviewed(role, calls, projects));
  const isAsking = missing.length > 0 && !work.wasReminded && !isContinuation;
  const missingState = isAsking ? "missing" : "skipped";
  const review = Object.fromEntries(steps.map((entry) => [entry.step, missing.includes(entry) ? missingState : "done"]));
  // Saved before the agent is asked: if this fails, the caller lets the agent stop, so it can never be asked forever.
  updateWork(stateDir, work, isAsking ? { wasReminded: true } : { isSettled: true });
  return { review, ...(isAsking ? { reason: reminder(preset, missing, projects) } : {}) };
}
