// Drives a run of parts through its chain: it starts what next-steps.js decides, saves every step before it starts and
// every result before it goes on, and collects the questions for the architect. One hub at a time drives a run.
import fs from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isPlainObject, retryWhileBusy } from "../harness-hub/protocol.js";
import { LOCK_MAX_AGE_MS, canonical, takeEditLock } from "../locks.js";
import { agentStatus } from "../progress.js";
import {
  acceptedPackages, changedFiles, confirmMerge, dropPart, endRun, hasChanges, land, landedFiles, mergePart, openEdit, rejectMerge,
  restoreVersion, saveVersion, startRun,
} from "./actions.js";
import { rememberLanding, reviewStart } from "../review/landed.js";
import { commandsOfRun, runCommand } from "./checks.js";
import {
  answerQuestion, applyProposals, dropFromChain, dropProblem, finishStep, isHelperStep, isReviewed, markLanded, mergeYours, newChain,
  openQuestions, resumeChain, startSteps, stateOf, takesInstruction, wordsFor,
} from "./next-steps.js";
import { blockPrompt, findingsText, readAnswer, stepCall } from "./prompts.js";
import { PartsError, someOf } from "./repository.js";
import { readRun, runPaths, writeStateFile } from "./store.js";

/** The run itself belongs to the chain. Which hub may drive it is decided by the lock below. */
const OWNER = "chain";
const EDITING_LIMIT_SEC = 5400;
const READING_LIMIT_SEC = 2700;
const RETRY_MS = 15_000;
const RETRY_FOR_MS = 15 * 60_000;
/** Refusals that go away by waiting: another chat's helpers fill the places, or somebody still works in the folder. */
const BUSY = new Set(["busy", "folder_busy"]);
// The result block stands at the end of an answer, so an answer must arrive whole.
const ANSWER_CHARS = 2_000_000;
const MAX_CHAIN_BYTES = 16 * 1024 * 1024;
const PROBLEM_CHARS = 3000;

const chainFile = (runDir) => join(runPaths(runDir).state, "chain.json");
const mergedFolder = (runDir, run) => join(runPaths(runDir).merged, run.subfolder);

/** Up to five folders of the files Git keeps out of the working tree. */
function sparseFolders(paths) {
  const folders = [];
  for (const path of paths) {
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
    if (!folders.includes(folder)) folders.push(folder);
    if (folders.length === 5) break;
  }
  return folders;
}

/** The saved chain of a run: { v, chain, skills, review, prepared, testing }. `review` is what reviewStart found. */
export function readChain(runDir) {
  const file = chainFile(runDir);
  let saved;
  try {
    if (fs.statSync(file).size > MAX_CHAIN_BYTES) throw new Error("it is too large");
    saved = JSON.parse(retryWhileBusy(() => fs.readFileSync(file, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") throw new PartsError("no_chain", `The run ${basename(runDir)} was not started with parts_start.`);
    throw new PartsError("unreadable_run", `The chain of the run ${basename(runDir)} cannot be read: ${error.message}`);
  }
  if (!isPlainObject(saved) || saved.v !== 1 || !isPlainObject(saved.chain?.parts) || !isPlainObject(saved.chain.running)) {
    throw new PartsError("unreadable_run", `The chain of the run ${basename(runDir)} is damaged or from another version.`);
  }
  return saved;
}

/**
 * Makes the copies and the chain of a new run. `parts` is [{ name, task, files, skills }]. The caller has checked that
 * every role can be called. `canMergerTest` says whether the merger can start programs.
 */
export async function startChain({ project, parts, workers, helpers, canMergerTest, caller }, { context }) {
  const started = await startRun({ project, parts: parts.map(({ name }) => name), owner: OWNER, caller }, context);
  const { commands, problem } = commandsOfRun(context, readRun(started.runDir));
  const chain = newChain({ parts, workers, helpers, hasTests: Boolean(commands), canMergerTest });
  const { secret = [], unsupported = [], sparse = [], missing = [], inner = 0 } = started.leftOut;
  if (problem) chain.notes.push(problem);
  if (secret.length) chain.notes.push(`Not copied, because they look like they hold keys: ${someOf(secret)}.`);
  if (unsupported.length) chain.notes.push(`Not copied, because runs do not support them: ${someOf(unsupported)}.`);
  if (missing.length) chain.notes.push(`Not copied, because the submodule is not checked out: ${someOf(missing)}.`);
  chain.inner = inner;
  if (sparse.length) {
    const folders = sparseFolders(sparse);
    chain.sparse = { count: sparse.length, folders };
    chain.notes.push(`Git keeps ${sparse.length} file${sparse.length === 1 ? "" : "s"} out of the copies (skip-worktree),`
      + ` for example in folders: ${folders.join(", ")}.`);
  }
  const skills = Object.fromEntries(parts.map((part) => [part.name, part.skills ?? []]));
  const review = await reviewStart(context.stateDir, started.project);
  writeStateFile(chainFile(started.runDir), { v: 1, chain, skills, review, prepared: null, testing: null });
  return started;
}

/**
 * One hub's hold on a run. It lasts as long as the connection of the chat, and another chat can take over only once the
 * process behind it is gone.
 */
async function holdDriving(runDir, source) {
  const lockDir = join(runPaths(runDir).state, "driver");
  const info = { agent: "parts", ...(source === "terminal" ? { source: "terminal" } : {}) };
  const take = (inheritedTokens) => takeEditLock({ lockDir, folder: runDir, info, inheritedTokens });
  let lock = await take();
  if (!lock.release) {
    throw new PartsError("other_chat", lock.holder?.source === "terminal"
      ? "A terminal is driving this run. Stop it there with Ctrl+C, then try again."
      : "Another chat is working on this run. It can be taken over once that chat is closed.");
  }
  let isReleased = false;
  // A lock that is two hours old counts as left behind, so it is replaced by a new one in time.
  const renew = async () => {
    const next = await take([lock.token]);
    if (!next.release) return;
    (isReleased ? next : lock).release();
    lock = next;
  };
  const timer = setInterval(() => renew().catch(() => { /* the next one may work, and the old one is good for two hours */ }), LOCK_MAX_AGE_MS / 4);
  timer.unref();
  return () => {
    isReleased = true;
    clearInterval(timer);
    lock.release();
  };
}

/**
 * `services`: { context, ask, routes, runCommand, retryMs, retryForMs }. `ask(agent, options)` calls a helper and gives its
 * answer as text. `routes()` gives { worker: { agent, model, … }, auditor, … } as they are saved now.
 */
export class RunDriver {
  #services;
  #saved;
  #release;
  #running = new Map(); // step id -> { step, controller, activity, status, promise }
  #told = new Set();
  #waiters = new Set();
  #isPaused = true;
  #pausing;
  /** Why this driver may not write any more. */
  #failure;

  static async open(runDir, services, { source } = {}) {
    const driver = new RunDriver();
    driver.runDir = canonical(runDir);
    driver.#services = { runCommand, retryMs: RETRY_MS, retryForMs: RETRY_FOR_MS, ...services };
    driver.#release = await holdDriving(driver.runDir, source);
    try {
      driver.#saved = readChain(driver.runDir);
      driver.#save({ chain: resumeChain(driver.chain) });
      await driver.#finishDrops();
    } catch (error) {
      driver.#release();
      throw error;
    }
    return driver;
  }

  get chain() {
    return this.#saved.chain;
  }

  get #context() {
    return this.#services.context;
  }

  /** The state goes to the disk before anything is done with it. */
  #save(changes) {
    if (this.#failure) throw this.#failure;
    const next = { ...this.#saved, ...changes };
    writeStateFile(chainFile(this.runDir), next);
    this.#saved = next;
  }

  /** Starts or continues the work. While the run is still being paused it waits for that. */
  go() {
    if (this.#pausing) return this.#pausing.then(() => this.go());
    this.#isPaused = false;
    return this.#advance();
  }

  #advance() {
    if (this.#isPaused || this.#failure) return;
    try {
      const { chain, steps } = startSteps(this.chain);
      this.#save({ chain });
      for (const step of steps) this.#start(step);
    } catch (error) {
      this.#fail(error);
    }
    this.#tellNews();
  }

  /** The state cannot be saved, so nothing may go on. What is on the disk is still right. */
  #fail(error) {
    this.#failure ??= error;
    for (const { controller } of this.#running.values()) controller.abort();
    this.#tellNews();
  }

  #start(step) {
    const entry = { step, controller: new AbortController(), activity: { started: Date.now() }, status: "" };
    this.#running.set(step.id, entry);
    entry.promise = this.#outcomeOf(entry).then((outcome) => {
      if (this.#running.get(step.id) === entry) this.#running.delete(step.id);
      if (entry.controller.signal.aborted) return;
      try {
        this.#save({ chain: finishStep(this.chain, step.id, outcome) });
      } catch (error) {
        this.#fail(error);
      }
      this.#advance();
    });
  }

  /** What a step brought. A failure becomes a question to the architect. */
  async #outcomeOf(entry) {
    try {
      if (this.#failure) throw this.#failure; // the driver was closed while the step was saved
      return isHelperStep(entry.step) ? await this.#askHelper(entry) : await this.#doStep(entry);
    } catch (error) {
      return { problem: String(error?.message ?? error).slice(0, PROBLEM_CHARS) };
    }
  }

  /** Repeats an action that was refused because somebody is busy, for a while. */
  async #patiently(entry, action) {
    const until = Date.now() + this.#services.retryForMs;
    for (;;) {
      if (this.#failure) throw this.#failure;
      entry.controller.signal.throwIfAborted();
      try {
        return await action();
      } catch (error) {
        if (!BUSY.has(error?.code) || Date.now() >= until) throw error;
        entry.status = "waits, because other helpers are busy";
        await sleep(this.#services.retryMs, undefined, { signal: entry.controller.signal });
        entry.status = "";
      }
    }
  }

  // ---- Helpers ------------------------------------------------------------------------------------------------------

  async #askHelper(entry) {
    const { step, controller: { signal }, activity } = entry;
    const { config, stateDir } = this.#context;
    const run = readRun(this.runDir);
    if (step.kind === "merger") await this.#removeLeftovers(entry, run); // later nobody could tell them from its own work
    const { commands } = commandsOfRun(this.#context, run);
    const call = stepCall(this.chain, step, { commands, skills: this.#saved.skills });
    const { agent, ...route } = this.#services.routes(run)[call.route];
    const paths = runPaths(this.runDir);
    const cwd = step.part ? join(paths.part(step.part), run.subfolder) : mergedFolder(this.runDir, run);
    const isApi = config.agents?.[agent]?.provider === "gemini";
    const ask = (prompt) => this.#patiently(entry, () => this.#services.ask({ ...config, maxOutputChars: ANSWER_CHARS }, agent, {
      ...route, prompt, cwd, signal, activity, role: call.role, readOnly: call.readOnly, skills: isApi ? undefined : call.skills,
      // One conversation per run, place and role. Without it a test writer would go on in the worker's chat.
      scope: `parts:${run.id}:${step.part ?? "merged"}:${call.role}`,
      timeoutSec: call.readOnly ? READING_LIMIT_SEC : EDITING_LIMIT_SEC,
    }));
    entry.agent = agent;
    let answer = await ask(call.prompt);
    let result = readAnswer(call, answer);
    let calls = 0;
    if (result.error) {
      calls = 1;
      answer = await ask(blockPrompt(call, { answer, error: result.error }));
      result = readAnswer(call, answer);
    }
    if (result.error) return { calls, problem: `${agent} gave no usable result: ${result.error} The end of its answer:\n${answer.slice(-1500)}` };
    const { outcome } = result;
    signal.throwIfAborted();
    if (step.kind === "work" && !outcome.problem) outcome.changedFiles = await hasChanges({ runDir: this.runDir, part: step.part }) ? 1 : 0;
    return { ...outcome, calls };
  }

  // ---- What the hub does itself -------------------------------------------------------------------------------------

  #act(entry, action, details = {}) {
    return this.#patiently(entry, () => action({ runDir: this.runDir, owner: OWNER, ...details }, this.#context));
  }

  async #doStep(entry) {
    await this.#finishDrops(entry);
    const { lane } = this.chain;
    switch (entry.step.kind) {
      case "merge": return this.#merge(entry);
      case "open": return this.#act(entry, openEdit, { name: lane.target });
      case "reject": return this.#act(entry, rejectMerge, { candidate: lane.candidate, reason: lane.report });
      case "baseline": return this.#testBaseline(entry);
      default: return this.#check(entry);
    }
  }

  async #merge(entry) {
    const { candidate, conflicts, isExact, leftOut } = await this.#act(entry, mergePart, { part: entry.step.part });
    const secret = leftOut?.secret ?? [];
    const notes = secret.length ? [`Files of the part ${entry.step.part} that are never merged, because they look like they hold keys: ${someOf(secret)}.`] : [];
    return { candidate, conflicts, isExact, notes };
  }

  /** Runs a command in `merged` and then takes back what it changed: that is no part of anybody's work. */
  async #runIn(entry, command, folder) {
    entry.status = `runs ${command}`;
    const run = readRun(this.runDir);
    const { signal } = entry.controller;
    // Written down first, so that the leftovers of a stopped command are recognized after a restart.
    this.#save({ testing: (run.candidate?.version ?? run.accepted).tree });
    let result;
    try {
      result = await this.#services.runCommand(command, { cwd: join(runPaths(this.runDir).merged, folder), signal });
    } catch (error) {
      signal.throwIfAborted();
      this.#save({ testing: null }); // it never started
      throw error;
    }
    const changed = await this.#takeBackChanges(entry);
    const notes = [];
    if (changed.length) notes.push(`\`${command}\` changed files, which were put back: ${someOf(changed)}.`);
    if (result.leftBehind) notes.push(`\`${command}\` left a program running in the background.`);
    return { ...result, notes };
  }

  /** Puts back what a command changed in `merged`, also one that was stopped with an earlier hub. */
  async #takeBackChanges(entry) {
    const { changed } = await this.#act(entry, restoreVersion);
    this.#save({ testing: null });
    return changed;
  }

  /** A command that was stopped, or whose changes could not be put back, left its traces in the candidate. */
  async #removeLeftovers(entry, run) {
    if (this.#saved.testing && this.#saved.testing === run.candidate?.version?.tree) await this.#takeBackChanges(entry);
  }

  /** Installs packages when that is due, then runs the tests: { isPassed, report, notes }. */
  async #test(entry, { prepare, test, folder }, packages) {
    const notes = [];
    if (prepare) {
      const { resets = 0 } = readRun(this.runDir);
      const { prepared } = this.#saved;
      if (prepared?.resets !== resets || prepared.packages !== packages) {
        this.#save({ prepared: null }); // a preparation that stops halfway leaves less than there was
        const result = await this.#runIn(entry, prepare, folder);
        notes.push(...result.notes);
        if (result.exitCode !== 0) return { isPassed: false, report: result.report, notes };
        // Putting files back can mean a fresh folder. Then the packages are gone again, and the next test installs them.
        if ((readRun(this.runDir).resets ?? 0) === resets) this.#save({ prepared: { resets, packages } });
      }
    }
    const result = await this.#runIn(entry, test, folder);
    return { isPassed: result.exitCode === 0, report: result.report, notes: [...notes, ...result.notes] };
  }

  #savedCommands(run) {
    const { commands, problem } = commandsOfRun(this.#context, run);
    if (!commands) throw new Error(problem ?? "The saved test command is gone. Save it again, then answer \"again\".");
    return commands;
  }

  async #testBaseline(entry) {
    const commands = this.#savedCommands(readRun(this.runDir));
    if (this.#saved.testing) await this.#takeBackChanges(entry);
    return this.#test(entry, commands, await acceptedPackages(this.runDir));
  }

  /** Tests what lies in `merged` and accepts exactly that version. `isUntouched` says that it is git's merge, unchanged. */
  async #check(entry) {
    const { lane, hasTests, canMergerTest, parts } = this.chain;
    const run = readRun(this.runDir);
    const id = lane.candidate;
    // The hub stopped right after it was accepted. Nobody knows any more what the merger did.
    if (run.settled.some((settled) => settled.id === id && settled.outcome === "confirmed")) return { isPassed: true, isUntouched: false, report: "" };
    await this.#removeLeftovers(entry, run);
    let saved;
    try {
      saved = await this.#act(entry, saveVersion, { candidate: id });
    } catch (error) {
      if (error.code === "conflict_markers") return { isPassed: false, report: error.message };
      throw error;
    }
    const isUntouched = !saved.changedByMerger.length;
    const confirm = (details) => this.#act(entry, confirmMerge, { candidate: id, version: saved.version, commands: [], ...details });
    const notes = saved.untouchedConflicts.length
      ? [`Nobody changed these files, which had conflicts, so the earlier version stayed: ${someOf(saved.untouchedConflicts)}.`] : [];
    if (lane.isAccepted) {
      await confirm({ untested: "The architect took it although the tests failed." });
      return { isPassed: true, isUntouched, report: "", notes };
    }
    if (hasTests) {
      const commands = this.#savedCommands(run);
      const result = await this.#test(entry, commands, saved.packages);
      if (result.isPassed) await confirm({ commands: [{ command: commands.test, exitCode: 0 }] });
      return { ...result, isUntouched, notes: [...notes, ...result.notes] };
    }
    // Without a saved command the one who did the work ran the tests: the merger, or the worker of an unchanged part.
    const commands = lane.tries ? lane.commands : parts[lane.target]?.commands ?? [];
    const failed = commands.filter(({ exitCode }) => exitCode !== 0);
    if (failed.length) return { isPassed: false, report: `These commands failed: ${failed.map(({ command, exitCode }) => `${command} (exit code ${exitCode})`).join(", ")}.` };
    if (!commands.length && canMergerTest) {
      return { isPassed: false, report: "No test was reported. Run the project's tests and report them, or say in the summary why there is nothing to run." };
    }
    await confirm(commands.length ? { commands } : { untested: "Nobody could run a test." });
    if (!commands.length) notes.push(`Merged without a test run: ${lane.target}.`);
    return { isPassed: true, isUntouched, report: "", notes };
  }

  // ---- What the architect does --------------------------------------------------------------------------------------

  /** Tells everybody who waits when there is something for the architect. */
  #tellNews() {
    if (!this.#waiters.size) return; // a question counts as told only when somebody heard it
    const state = stateOf(this.chain);
    const untold = openQuestions(this.chain).filter(({ id }) => !this.#told.has(id));
    if (!this.#failure && state === "working" && !this.#isPaused && !untold.length) return;
    if (!this.#failure) for (const { id } of untold) this.#told.add(id);
    for (const { resolve, reject } of this.#waiters) {
      if (this.#failure) reject(this.#failure);
      else resolve(state);
    }
    this.#waiters.clear();
  }

  /**
   * Waits until there is something for the architect: a new question, nothing left that runs, or the end. When `signal`
   * ends the last waiting call, the run pauses.
   */
  async waitForNews(signal) {
    const waiter = Promise.withResolvers();
    const stop = () => {
      this.#waiters.delete(waiter);
      waiter.reject(new PartsError("paused", this.#waiters.size
        ? "This call was cancelled. Another one still waits for the run, so it goes on."
        : "The run is paused. parts_run continues it."));
    };
    this.#waiters.add(waiter);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    else this.#tellNews();
    try {
      return await waiter.promise;
    } catch (error) {
      if (!this.#failure && !this.#waiters.size) await this.pause();
      throw error;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  /** Stops every helper and every command. The next go() starts their steps again. */
  pause() {
    this.#pausing ??= this.#stopSteps().finally(() => { this.#pausing = undefined; });
    return this.#pausing;
  }

  async #stopSteps() {
    this.#isPaused = true;
    const entries = [...this.#running.values()];
    for (const { controller } of entries) controller.abort();
    await Promise.allSettled(entries.map(({ promise }) => promise));
    this.#running.clear();
    if (!this.#failure) this.#save({ chain: resumeChain(this.chain) });
    this.#tellNews();
  }

  /** The chat is closing. Nothing is waited for: what ran is on the disk as running, and starts again another time. */
  close() {
    this.#isPaused = true;
    this.#failure = new PartsError("closed", "The connection of this run is closed.");
    for (const { controller } of this.#running.values()) controller.abort();
    this.#release();
    this.#tellNews();
  }

  /** `answers` is { number: text }. All of them count, or none when one is wrong. */
  answer(answers) {
    let { chain } = this;
    for (const [id, text] of Object.entries(answers)) chain = answerQuestion(chain, id, text);
    this.#save({ chain });
  }

  apply(ids) {
    this.#save({ chain: applyProposals(this.chain, ids) });
  }

  async drop(name) {
    const problem = dropProblem(this.chain, name);
    if (problem) throw new PartsError("part_settled", problem);
    const entries = [...this.#running.values()].filter(({ step }) => step.part === name);
    // In the chain first, so that nothing new starts on it. #finishDrops does the rest, if need be with another hub.
    this.#save({ chain: dropFromChain(this.chain, name) });
    for (const { controller } of entries) controller.abort();
    await Promise.allSettled(entries.map(({ promise }) => promise));
    await this.#finishDrops();
    this.#advance();
  }

  /** What was dropped from the chain is dropped from the files of the run too, before anything builds on them. */
  async #finishDrops(entry = { controller: new AbortController() }) {
    const { parts } = readRun(this.runDir);
    for (const [part, { phase }] of Object.entries(this.chain.parts)) {
      if (phase === "dropped" && parts[part].state !== "dropped") await this.#act(entry, dropPart, { part });
    }
  }

  /**
   * Brings a finished run into the project: { outcome: "landed", files, isReviewed, notReviewed }, "stopped" when a file was
   * in the way halfway, or "merge" when the user changed something meanwhile. That is then tested like a part by the next
   * go(). `notReviewed` names the files with other changes that the run never looked at.
   */
  async land() {
    if (this.#failure) throw this.#failure;
    const state = stateOf(this.chain);
    if (!["ready", "landed"].includes(state)) throw new PartsError("not_ready", `The run is not ready to land: ${state}.`);
    await this.#finishDrops();
    const result = await land({ runDir: this.runDir, owner: OWNER }, this.#context);
    if (result.outcome === "merge") this.#save({ chain: mergeYours(this.chain, result) });
    if (result.outcome !== "landed") return result;
    this.#save({ chain: markLanded(this.chain) });
    const files = await landedFiles(this.runDir);
    if (!isReviewed(this.chain)) return { outcome: "landed", files, isReviewed: false, notReviewed: [] };
    const { project } = readRun(this.runDir);
    return { outcome: "landed", files, isReviewed: true, notReviewed: rememberLanding(this.#context.stateDir, project, files, this.#saved.review) };
  }

  async end({ discard }) {
    do await this.pause(); while (!this.#isPaused); // somebody can have started it again meanwhile
    if (this.#failure) throw this.#failure;
    const ending = new PartsError("closed", "This run is being ended.");
    this.#failure = ending; // from here on nothing may start in it
    let answer;
    try {
      answer = await endRun({ runDir: this.runDir, owner: OWNER, discard }, this.#context);
    } catch (error) {
      if (this.#failure === ending) this.#failure = undefined;
      throw error;
    }
    this.close();
    return answer;
  }

  /** One line about what runs now. */
  status() {
    const lines = [...this.#running.values()].map(({ step, activity, status, agent }) => {
      const doing = status || (agent ? agentStatus(agent, activity, { cli: true }) : "working");
      return `${step.part ?? this.chain.lane?.target ?? "all parts"}: ${step.kind}, ${doing}`;
    });
    return lines.join(" | ") || `nothing runs (${stateOf(this.chain)})`;
  }
}

// ---- What the architect reads -------------------------------------------------------------------------------------

function describeQuestion(chain, question) {
  const { id, place, kind, text } = question;
  const words = Object.entries(wordsFor(chain, question)).map(([word, meaning]) => `"${word}": ${meaning}`);
  const about = { merge: chain.lane?.target ?? "the project's tests", final: "all parts together", run: "the whole run" }[place] ?? place;
  const holder = place === "final" ? chain.final : chain.parts[place];
  return {
    number: id, about, question: text, ...(kind === "unsolved" ? { findings: findingsText(holder.findings) } : {}),
    answer_with: [...words, ...(takesInstruction(question) ? ["or an instruction in your own words"] : [])],
  };
}

const PHASES = {
  work: "being built", audit: "being audited", fix: "being fixed", tests: "getting tests", recheck: "getting a second look",
  merge: "waiting for its merge", merging: "being merged",
};

const NEXT = {
  asking: "Answer with parts_run and answers, or drop a part with parts_end.",
  ready: "Look at the result in `folder`. Then apply findings with parts_run and apply, or bring it into the project with parts_land.",
  landed: "The changes are in the project, not committed. parts_end deletes the copies.",
  empty: "Every part was dropped. parts_end deletes the copies.",
};

/** How a run stands, for the architect. Only reads, and works while another chat drives the run. */
export async function describeRun(runDir) {
  const { chain } = readChain(runDir);
  const run = readRun(runDir);
  const state = stateOf(chain);
  const { proposals } = chain.final;
  const questions = openQuestions(chain).map((question) => describeQuestion(chain, question));
  const isFinished = state === "ready" || state === "landed";
  return {
    run_id: run.id, project: run.project, state: state === "working" && questions.length ? "working, with questions" : state,
    parts: Object.fromEntries(Object.entries(chain.parts).map(([name, { phase, summary }]) => [
      name, isFinished && summary ? `${phase}: ${summary}` : PHASES[phase] ?? phase,
    ])),
    ...(questions.length ? { questions } : {}),
    ...(chain.notes.length ? { notes: chain.notes } : {}),
    ...(chain.skipped.length ? { skipped: chain.skipped } : {}),
    ...(state === "ready" && proposals.length ? { simplifications: findingsText(proposals) } : {}),
    ...(state === "ready" ? { folder: mergedFolder(runDir, run), files: someOf(await changedFiles(runDir), 40) } : {}),
    helper_calls: `${chain.calls} of ${chain.callLimit}`,
    next: `${NEXT[questions.length ? "asking" : state] ?? "parts_run continues it."} After the chat closes, the user can continue in a terminal: agent-hub parts run ${run.id}.`,
  };
}
