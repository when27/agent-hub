// What a run of parts does next. Every function takes the state of the chain and gives a new one. There are no files, no
// clock and no agents in here, so any order of events can be tried in a test. src/parts/run.js does what is decided here.
//
// The way of a part: work, audit, fix, tests, recheck, merge, merging, merged. The `lane` is the one merge or edit that
// works in the folder `merged`. When all parts are in, `final` goes through the combined audit and the debloater.
import { PartsError } from "./repository.js";
import { YOUR_CHANGES } from "./store.js";

export const LIMITS = Object.freeze({
  audits: 2, // at once
  fixRounds: 2, // for the findings of one audit
  mergerTries: 3, // for one merge
  timesSentBack: 2, // for one part
  callsPerPart: 8,
  finalCalls: 10, // kept for what comes after the parts
});

const WORKER_STEPS = new Set(["work", "fix", "merger"]);
const HELPER_STEPS = new Set([...WORKER_STEPS, "tests", "audit", "recheck", "combined-audit", "combined-recheck", "debloat"]);
const EDITING_STEPS = new Set([...WORKER_STEPS, "tests"]);
/** Parts in one of these phases wait for a step of the same name. Finished work moves on before new work starts. */
const PART_STEPS = [["fix", "tests", "recheck"], ["audit"], ["work"]];
const FINAL_STEPS = new Set(["combined-audit", "combined-recheck", "debloat"]);
/** Without these a run can go on. The architect is told, and the review check does not count them as done. */
const SKIPPABLE = new Set(["audit", "recheck", "tests", "combined-audit", "combined-recheck", "debloat"]);

const isSerious = ({ severity }) => severity === "blocking" || severity === "major";
const isBlocking = ({ severity }) => severity === "blocking";

/**
 * `parts` is [{ name, task, files }]. `workers` and `helpers` are how many of them may work at once. `hasTests` says that
 * the hub runs the project's tests itself, and `canMergerTest` that the merger can when the hub does not.
 */
export function newChain({ parts, workers, helpers, hasTests, canMergerTest }) {
  return {
    count: 0, calls: 0, callLimit: parts.length * LIMITS.callsPerPart + LIMITS.finalCalls,
    workers, helpers, hasTests, canMergerTest, sparse: null, inner: 0,
    parts: Object.fromEntries(parts.map(({ name, task, files }) => [name, {
      task, files, phase: "work", since: 0, rounds: 0, sentBack: 0, findings: [], minor: [], commands: [], summary: "", report: "",
      note: "", wantsTests: false, needsRecheck: false, hasNewTests: false, isInterrupted: false, isExact: false,
    }])),
    lane: hasTests ? newLane(null, "baseline") : null,
    final: { phase: "waiting", rounds: 0, findings: [], open: [], proposals: [], picked: [], needsRecheck: false, note: "", hasLateWork: false },
    running: {}, questions: [], notes: [], skipped: [],
  };
}

export const isHelperStep = ({ kind }) => HELPER_STEPS.has(kind);

// ---- Small changes, on a copy of the state ------------------------------------------------------------------------

function goTo(chain, name, phase) {
  chain.count += 1;
  Object.assign(chain.parts[name], { phase, since: chain.count });
}

/** `place` is the name of a part, "merge", "final" or "run". Nothing goes on there until the question is answered. */
function ask(chain, place, { kind, text, step = null }) {
  chain.count += 1;
  chain.questions.push({ id: String(chain.questions.length + 1), place, kind, text, step, answer: null });
}

export const openQuestions = (chain) => chain.questions.filter((question) => question.answer === null);
const isWaiting = (chain, place) => openQuestions(chain).some((question) => question.place === place);

/** Findings that were fixed without a second look. The combined audit checks them. */
function keepForCombinedAudit(chain, name, findings) {
  chain.final.open.push(...findings.map((finding) => ({ part: name, ...finding })));
}

const openNotes = (findings) => findings.map(({ location, issue }) => `Left open on the architect's word: ${location}: ${issue}`);

function fixFindings(chain, name, findings) {
  const part = chain.parts[name];
  part.findings = findings;
  if (part.rounds >= LIMITS.fixRounds) {
    part.phase = "fix";
    ask(chain, name, { kind: "unsolved", text: `After ${part.rounds} rounds of fixes the auditor still has findings.` });
    return;
  }
  part.rounds += 1;
  goTo(chain, name, "fix");
}

function toMerge(chain, name) {
  const part = chain.parts[name];
  keepForCombinedAudit(chain, name, part.findings);
  Object.assign(part, { findings: [], rounds: 0, wantsTests: false, needsRecheck: false });
  goTo(chain, name, "merge");
}

/** After fixes or new tests: a second look when something was blocking, otherwise the merge. */
function afterFixes(chain, name) {
  if (chain.parts[name].wantsTests) goTo(chain, name, "tests");
  else if (chain.parts[name].needsRecheck) goTo(chain, name, "recheck");
  else toMerge(chain, name);
}

const newLane = (target, phase, more = {}) => ({ target, phase, tries: 0, report: "", note: "", commands: [], conflicts: [], ...more });

function fixCombined(chain, findings) {
  const { final } = chain;
  final.findings = findings;
  if (final.rounds >= LIMITS.fixRounds) {
    final.phase = "combined-fix";
    ask(chain, "final", { kind: "unsolved", text: `After ${final.rounds} rounds of fixes the combined audit still has findings.` });
    return;
  }
  final.rounds += 1;
  final.phase = "combined-fix";
  chain.lane = newLane("combined", "open");
}

/** What comes after an accepted version of `merged`. */
function leaveLane(chain) {
  const { lane: { target }, final } = chain;
  chain.lane = null;
  if (Object.hasOwn(chain.parts, target ?? "")) goTo(chain, target, "merged");
  else if (target === "combined") final.phase = final.needsRecheck ? "combined-recheck" : "debloat";
  else if (target) final.phase = "ready";
  if (target === "debloat") final.proposals = final.proposals.filter(({ id }) => !final.picked.includes(id));
}

/** Only the merger can solve a conflict. Without one it is needed when nobody else can run the tests. */
function phaseAfterMerge(chain, { conflicts, isTested = false }) {
  if (conflicts.length) return "merger";
  return chain.hasTests || isTested || !chain.canMergerTest ? "check" : "merger";
}

/** The merger did not manage it. Debloating is only a bonus, so there the version before it stays. */
function giveUpLane(chain, { kind, text }) {
  if (chain.lane.target === "debloat") Object.assign(chain.lane, { phase: "reject", report: text });
  else ask(chain, "merge", { kind, text });
}

// ---- What the end of each step means ------------------------------------------------------------------------------

const ENDED = {
  work(chain, { part: name }, { summary, commands, changedFiles }) {
    const part = chain.parts[name];
    Object.assign(part, { summary, commands });
    if (changedFiles === 0) ask(chain, name, { kind: "stuck", text: `The worker says it is done, but nothing changed in its copy. It wrote: ${summary}` });
    else goTo(chain, name, "audit");
  },
  audit(chain, { part: name }, { findings, wantsTests }) {
    const part = chain.parts[name];
    const serious = findings.filter(isSerious);
    Object.assign(part, { minor: findings.filter((finding) => !isSerious(finding)), wantsTests, needsRecheck: serious.some(isBlocking) });
    if (serious.length) fixFindings(chain, name, serious);
    else afterFixes(chain, name);
  },
  fix(chain, { part: name }, { summary, commands }) {
    const part = chain.parts[name];
    Object.assign(part, { report: "", commands, summary: part.summary ? `${part.summary} Then: ${summary}` : summary });
    afterFixes(chain, name);
  },
  /** New tests can show that the part is wrong. */
  tests(chain, { part: name }, { findings }) {
    const part = chain.parts[name];
    const serious = findings.filter(isSerious);
    // What the worker reported was before these tests.
    Object.assign(part, { wantsTests: false, hasNewTests: true, commands: [] });
    if (!serious.length) return afterFixes(chain, name);
    if (!part.needsRecheck) keepForCombinedAudit(chain, name, part.findings);
    const before = part.needsRecheck ? part.findings : [];
    part.needsRecheck ||= serious.some(isBlocking);
    return fixFindings(chain, name, [...before, ...serious]);
  },
  recheck(chain, { part: name }, { findings, wantsTests }) {
    const serious = findings.filter(isSerious);
    Object.assign(chain.parts[name], { findings: [], wantsTests, needsRecheck: serious.some(isBlocking) });
    if (serious.length) fixFindings(chain, name, serious);
    else afterFixes(chain, name);
  },

  /** The project's tests before anybody changed anything. */
  baseline(chain, step, { isPassed, report }) {
    if (isPassed) leaveLane(chain);
    else ask(chain, "merge", { kind: "baseline", text: `The project's tests fail already, before any part is in:\n${report}` });
  },
  merge(chain, { part: name }, { candidate, conflicts, isExact }) {
    const part = chain.parts[name];
    part.isExact = isExact;
    // A result that is exactly one part's copy was tested there by its worker.
    const isTested = isExact && part.commands.length > 0;
    Object.assign(chain.lane, { candidate, conflicts, phase: phaseAfterMerge(chain, { conflicts, isTested }) });
  },
  open(chain, step, { candidate }) {
    Object.assign(chain.lane, { candidate, phase: "merger" });
  },
  merger(chain, step, { summary, commands, isPartWrong }) {
    const { lane } = chain;
    Object.assign(lane, { report: summary, commands, phase: "check" });
    if (lane.target === YOUR_CHANGES) chain.final.hasLateWork = true; // after the audits
    if (!isPartWrong) return;
    if (Object.hasOwn(chain.parts, lane.target)) lane.phase = "reject";
    else giveUpLane(chain, { kind: "stuck", text: summary });
  },
  check(chain, step, { isPassed, isUntouched, report }) {
    const { lane } = chain;
    if (isPassed) {
      if (!isUntouched && Object.hasOwn(chain.parts, lane.target)) chain.parts[lane.target].isExact = false;
      return leaveLane(chain);
    }
    Object.assign(lane, { report, isAccepted: false });
    if (lane.target === "debloat") lane.phase = lane.tries ? "reject" : "merger";
    else if (lane.tries < LIMITS.mergerTries) lane.phase = "merger";
    else giveUpLane(chain, { kind: "merge", text: `The merger tried ${lane.tries} times, and this still fails:\n${report}` });
    return undefined;
  },
  reject(chain) {
    const { lane: { target: name, report }, final } = chain;
    chain.lane = null;
    if (!Object.hasOwn(chain.parts, name)) {
      if (name === "combined") chain.notes.push(...openNotes(final.findings));
      if (name === "debloat") chain.notes.push(`The simplifications were not taken. ${report}`);
      final.phase = name === "combined" ? "debloat" : "ready";
      return;
    }
    const part = chain.parts[name];
    Object.assign(part, { report, findings: [], sentBack: part.sentBack + 1 });
    goTo(chain, name, "fix");
    if (part.sentBack >= LIMITS.timesSentBack) {
      ask(chain, name, { kind: "stuck", text: `This part was sent back from the merge ${part.sentBack} times. The last report:\n${report}` });
    }
  },

  "combined-audit"(chain, step, { findings, wantsTests }) {
    const serious = findings.filter(isSerious);
    Object.assign(chain.final, { open: [], needsRecheck: serious.some(isBlocking) });
    // There is no separate test writer here, so the merger adds the missing tests.
    if (serious.length || (wantsTests && findings.length)) fixCombined(chain, wantsTests ? findings : serious);
    else chain.final.phase = "debloat";
  },
  "combined-recheck"(chain, step, { findings }) {
    const serious = findings.filter(isSerious);
    chain.final.needsRecheck = serious.some(isBlocking);
    if (serious.length) fixCombined(chain, serious);
    else Object.assign(chain.final, { findings: [], phase: "debloat" });
  },
  debloat(chain, step, { findings }) {
    Object.assign(chain.final, { proposals: findings.map((finding, index) => ({ id: index + 1, ...finding })), phase: "ready" });
  },
};

function placeOf({ kind, part }) {
  if (FINAL_STEPS.has(kind)) return "final";
  return kind === "merge" || part === undefined ? "merge" : part;
}
const holderOf = (chain, place) => ({ merge: chain.lane, final: chain.final })[place] ?? chain.parts[place];

/**
 * The state after a step ended. `outcome` has what the step found out, or `problem` when it brought nothing: a helper
 * that is stuck, or a call that failed. `calls` counts further calls of helpers, and `notes` are for the architect. A step
 * that nobody waits for any more changes nothing.
 */
export function finishStep(given, id, { problem, calls = 0, notes = [], ...outcome }) {
  if (!Object.hasOwn(given.running, id)) return given;
  const chain = structuredClone(given);
  const step = chain.running[id];
  delete chain.running[id];
  chain.calls += calls;
  chain.notes.push(...notes.filter((note) => !chain.notes.includes(note)));
  const place = placeOf(step);
  if (problem) {
    if (step.kind === "merge") {
      // For example that nothing in it can be merged. Other parts can go first.
      chain.lane = null;
      goTo(chain, step.part, "merge");
      ask(chain, step.part, { kind: "stuck", text: problem, step: step.kind });
    } else if (step.kind === "merger") {
      giveUpLane(chain, { kind: "stuck", text: problem });
    } else {
      ask(chain, place, { kind: "stuck", text: problem, step: step.kind });
    }
    return chain;
  }
  if (isHelperStep(step)) Object.assign(holderOf(chain, place), { note: "", isInterrupted: false });
  ENDED[step.kind](chain, step, outcome);
  return chain;
}

// ---- What can start now -------------------------------------------------------------------------------------------

/** Opens the next merge, and the final steps once every part is settled. Merges come one at a time, the oldest first. */
function openNext(chain) {
  if (chain.lane) return;
  const parts = Object.entries(chain.parts);
  const [first] = parts.filter(([name, part]) => part.phase === "merge" && !isWaiting(chain, name)).sort(([, a], [, b]) => a.since - b.since);
  if (first) {
    chain.lane = newLane(first[0], "merge");
    chain.parts[first[0]].phase = "merging";
    return;
  }
  if (chain.final.phase !== "waiting" || !parts.every(([, part]) => ["merged", "dropped"].includes(part.phase))) return;
  const merged = parts.filter(([, part]) => part.phase === "merged");
  if (!merged.length) chain.final.phase = "empty";
  else if (merged.length === 1 && isAsAudited(merged[0][1]) && !chain.final.open.length) chain.final.phase = "debloat";
  else chain.final.phase = "combined-audit";
}

/** Whether a merged part is exactly what its auditor read, so that a combined audit would only repeat that. */
const isAsAudited = ({ isExact, sentBack, hasNewTests }) => isExact && !sentBack && !hasNewTests;

/** Every step that could start if there were room for it, in the order in which they should start. */
function waitingSteps(chain) {
  const running = Object.values(chain.running);
  const isFree = (place) => !isWaiting(chain, place) && !running.some((step) => placeOf(step) === place);
  const steps = [];
  const { lane, final } = chain;
  if (lane && isFree("merge")) {
    const isPart = Object.hasOwn(chain.parts, lane.target ?? "");
    steps.push({ kind: lane.phase, ...(lane.phase === "merge" ? { part: lane.target } : {}), isFinal: !isPart });
  }
  for (const phases of PART_STEPS) {
    const parts = Object.entries(chain.parts).filter(([name, part]) => phases.includes(part.phase) && isFree(name));
    parts.sort(([, a], [, b]) => a.since - b.since);
    steps.push(...parts.map(([part, { phase }]) => ({ kind: phase, part, isFinal: false })));
  }
  if (FINAL_STEPS.has(final.phase) && !lane && isFree("final")) steps.push({ kind: final.phase, isFinal: true });
  return steps;
}

function hasRoom(chain, { kind }) {
  if (!HELPER_STEPS.has(kind)) return true;
  const running = Object.values(chain.running);
  if (running.filter(isHelperStep).length >= chain.helpers) return false;
  if (kind === "audit") return running.filter((step) => step.kind === "audit").length < LIMITS.audits;
  return !WORKER_STEPS.has(kind) || running.filter((step) => WORKER_STEPS.has(step.kind)).length < chain.workers;
}

/**
 * Starts everything that can start: the new state, and the steps to do as [{ id, kind, part }]. Asks when the run has
 * used up its calls. The last ones are kept for the final steps, so that a run never ends without its audit.
 */
export function startSteps(given) {
  const chain = structuredClone(given);
  openNext(chain);
  const steps = [];
  for (const { isFinal, ...step } of waitingSteps(chain)) {
    if (!hasRoom(chain, step)) continue;
    if (isHelperStep(step)) {
      const isSpent = chain.calls >= chain.callLimit - (isFinal ? 0 : LIMITS.finalCalls);
      if (isSpent || isWaiting(chain, "run")) {
        if (!isWaiting(chain, "run")) ask(chain, "run", { kind: "limit", text: `This run has used ${chain.calls} calls of helpers, and its limit is ${chain.callLimit}.` });
        continue;
      }
      chain.calls += 1;
    }
    if (step.kind === "merger") chain.lane.tries += 1;
    chain.count += 1;
    const id = `s${chain.count}`;
    chain.running[id] = step;
    steps.push({ id, ...step });
  }
  return { chain, steps };
}

/** "working", "asking" when only answers bring it on, "ready", "landed", or "empty" when every part was dropped. */
export function stateOf(chain) {
  if (Object.keys(chain.running).length) return "working";
  if (openQuestions(chain).length) return "asking";
  return ["ready", "landed", "empty"].includes(chain.final.phase) ? chain.final.phase : "working";
}

// ---- What the architect decides -----------------------------------------------------------------------------------

/** The words with a meaning of their own that answer a question. Any other answer goes to the helper as an instruction. */
export function wordsFor(chain, { place, kind, step }) {
  if (kind === "unsolved") return { accept: "go on although these findings are open" };
  if (kind === "baseline") {
    return { accept: chain.canMergerTest ? "go on, and let the merger judge the tests" : "go on without tests", again: "run the tests again" };
  }
  if (kind === "limit") return { more: `allow ${LIMITS.callsPerPart} more calls` };
  if (SKIPPABLE.has(step)) return { again: "try again", skip: "go on without this step" };
  return {
    again: "try again",
    ...(kind === "merge" ? { accept: "take the result although this fails" } : {}),
    ...(place === "merge" && !["baseline", "reject"].includes(step) ? { back: backMeans(chain.lane.target) } : {}),
  };
}

function backMeans(target) {
  if (target === YOUR_CHANGES) return "leave the project's new changes out for now, so that they can be changed before the next parts_land";
  if (target === "combined") return "leave the result as it was before these fixes";
  if (target === "debloat") return "leave the result as it was before these simplifications";
  return "send the part back to its worker with this report";
}

/** Whether an answer in free words reaches somebody who can follow it. */
export const takesInstruction = ({ kind, step }) => !["baseline", "limit"].includes(kind) && !["baseline", "reject"].includes(step);

const ANSWERED = {
  unsolved(chain, { place }, word, text) {
    const holder = holderOf(chain, place);
    if (word === "accept") {
      chain.notes.push(...openNotes(holder.findings));
      holder.findings = [];
      if (place === "final") holder.phase = "debloat";
      else toMerge(chain, place);
      return;
    }
    if (place === "final") {
      chain.lane = newLane("combined", "open", { note: text });
      return;
    }
    holder.note = text;
    goTo(chain, place, "fix");
  },
  baseline(chain, question, word) {
    if (word !== "accept") return;
    chain.notes.push("The project's tests failed before this run changed anything.");
    chain.hasTests = false;
    leaveLane(chain);
  },
  limit(chain) {
    chain.callLimit += LIMITS.callsPerPart;
  },
  merge(chain, question, word, text) {
    if (word === "back") {
      chain.lane.phase = "reject";
    } else if (word === "accept") {
      Object.assign(chain.lane, { phase: "check", isAccepted: true });
      chain.notes.push(`Taken on the architect's word (${chain.lane.target}), although this failed: ${chain.lane.report}`);
    } else Object.assign(chain.lane, { phase: "merger", tries: 0, note: word ? "" : text });
  },
  stuck(chain, question, word, text) {
    const { place, step } = question;
    // An instruction was for the step that failed, not for whoever comes next.
    Object.assign(holderOf(chain, place), { note: word ? "" : text });
    if (word === "back") {
      Object.assign(chain.lane, { phase: "reject", report: question.text });
      if (step === "open") ENDED.reject(chain); // nothing was opened that has to be put back
    } else if (word === "skip") {
      chain.skipped.push(place === "final" ? step : `${step} of ${place}`);
      if (step === "recheck") keepForCombinedAudit(chain, place, chain.parts[place].findings);
      ENDED[step](chain, { part: place }, { findings: [], wantsTests: false });
    } else {
      if (place === "merge") chain.lane.tries = 0;
      // An instruction needs somebody who follows it.
      if (!word && place === "merge" && chain.lane.phase === "check") chain.lane.phase = "merger";
      if (!word && step === "merge") goTo(chain, place, "work"); // with an audit after it
    }
  },
};

/** The state after the architect answered a question. Each question takes one answer, so a late one cannot hit another. */
export function answerQuestion(given, id, text) {
  if (typeof text !== "string" || !text.trim()) throw new PartsError("answer", `The answer to question ${id} is empty.`);
  const chain = structuredClone(given);
  const question = chain.questions.find((entry) => entry.id === String(id));
  if (!question) throw new PartsError("no_question", `This run has no question ${id}.`);
  if (question.answer !== null) throw new PartsError("answered", `Question ${id} was answered already: ${question.answer}`);
  const words = Object.keys(wordsFor(chain, question));
  const word = words.find((known) => known === text.trim().toLowerCase().replace(/[.!]$/, ""));
  if (!word && !takesInstruction(question)) {
    throw new PartsError("answer", `Question ${id} can only be answered with ${words.map((known) => JSON.stringify(known)).join(" or ")}.`);
  }
  question.answer = text.trim();
  ANSWERED[question.kind](chain, question, word, text.trim());
  return chain;
}

/** The merger applies the debloater's proposals with these numbers. */
export function applyProposals(given, ids) {
  const known = given.final.proposals.map((proposal) => proposal.id);
  if (stateOf(given) !== "ready") throw new PartsError("not_ready", "Proposals can be applied once the run is ready.");
  const unknown = ids.filter((id) => !known.includes(id));
  if (!ids.length || unknown.length) throw new PartsError("no_proposal", `Name proposals by number: ${known.join(", ") || "there are none"}.`);
  const chain = structuredClone(given);
  Object.assign(chain.final, { phase: "applying", picked: [...new Set(ids)] });
  chain.lane = newLane("debloat", "open");
  return chain;
}

/** What the user changed in the project meanwhile was merged on top, and has to be tested like a part. */
export function mergeYours(given, { candidate, conflicts }) {
  const chain = structuredClone(given);
  chain.final.phase = "merging yours";
  chain.lane = newLane(YOUR_CHANGES, phaseAfterMerge(chain, { conflicts }), { candidate, conflicts });
  return chain;
}

export function markLanded(given) {
  return { ...given, final: { ...given.final, phase: "landed" } };
}

/** Why a part cannot be dropped now, or undefined. */
export function dropProblem(chain, name) {
  if (!Object.hasOwn(chain.parts, name)) return `This run has no part ${JSON.stringify(name)}.`;
  const { phase } = chain.parts[name];
  if (phase === "merged") return `The part ${name} is merged, and later parts may build on it, so it cannot be dropped.`;
  if (phase === "merging") return `The part ${name} is being merged. Wait until that is settled, or answer its question with "back".`;
  return undefined;
}

export function dropFromChain(given, name) {
  const problem = dropProblem(given, name);
  if (problem) throw new PartsError("part_settled", problem);
  const chain = structuredClone(given);
  chain.parts[name].phase = "dropped";
  chain.final.open = chain.final.open.filter(({ part }) => part !== name);
  for (const [id, step] of Object.entries(chain.running)) if (step.part === name) delete chain.running[id];
  for (const question of openQuestions(chain)) if (question.place === name) question.answer = "(the part was dropped)";
  return chain;
}

/** After a restart nothing runs any more. Reading steps simply start again, and an editing helper is told about it. */
export function resumeChain(given) {
  const chain = structuredClone(given);
  for (const step of Object.values(chain.running)) {
    if (EDITING_STEPS.has(step.kind)) holderOf(chain, placeOf(step)).isInterrupted = true;
    if (step.kind === "merger") chain.lane.tries -= 1;
  }
  chain.running = {};
  return chain;
}

/** Whether every audit and the debloater did their part and saw all of it, so that the landed work counts as reviewed. */
export const isReviewed = (chain) => !chain.final.hasLateWork && !chain.skipped.some((name) => !name.startsWith("tests"));
