import assert from "node:assert/strict";
import { test } from "node:test";
import { forRounds } from "../../dev/generated-input.js";
import {
  LIMITS, answerQuestion, applyProposals, dropFromChain, dropProblem, finishStep, isHelperStep, isReviewed, markLanded, mergeYours,
  newChain, openQuestions, resumeChain, startSteps, stateOf, takesInstruction, wordsFor,
} from "./next-steps.js";

const finding = (severity, issue = `a ${severity} problem`) => ({ location: "src/a.js:1", severity, issue, action: "fix it", evidence: "seen" });
const CLEAN = { findings: [], wantsTests: false };
const DONE = { summary: "done", commands: [{ command: "npm test", exitCode: 0 }], changedFiles: 1 };
const PASSED = { isPassed: true, isUntouched: true, report: "" };
const FAILED = { isPassed: false, report: "1 test failed" };
const GOOD = {
  baseline: PASSED, work: DONE, fix: DONE, tests: CLEAN, audit: CLEAN, recheck: CLEAN, merge: { candidate: "m1", conflicts: [], isExact: false },
  open: { candidate: "m2", conflicts: [], isExact: true }, merger: DONE, check: PASSED, reject: {}, "combined-audit": CLEAN, "combined-recheck": CLEAN, debloat: CLEAN,
};

function start(names, options = {}) {
  const parts = names.map((name) => ({ name, task: `build ${name}`, files: [] }));
  return play(newChain({ parts, workers: 6, helpers: 5, hasTests: false, canMergerTest: true, ...options }));
}

/** A run that is played by hand. end("audit", {…}, "api") ends that step; everything that can start then starts by itself. */
function play(given) {
  const game = {
    chain: given,
    go(chain) {
      game.chain = startSteps(chain).chain;
      return game;
    },
    running: () => Object.values(game.chain.running).map(({ kind, part }) => (part ? `${kind} ${part}` : kind)).sort(),
    end(kind, outcome = GOOD[kind], part = undefined) {
      const found = Object.entries(game.chain.running).find(([, step]) => step.kind === kind && (part === undefined || step.part === part));
      assert.ok(found, `${kind} ${part ?? ""} is not running, but ${game.running().join(", ")}`);
      return game.go(finishStep(game.chain, found[0], outcome));
    },
    answer: (text, id = openQuestions(game.chain)[0].id) => game.go(answerQuestion(game.chain, id, text)),
    phase: (name) => game.chain.parts[name].phase,
    /** Ends everything well until nothing runs any more. */
    finish() {
      while (Object.keys(game.chain.running).length) game.end(Object.values(game.chain.running)[0].kind);
      return game;
    },
  };
  return game.go(given);
}

test("a part goes through work, audit and merge, and the run through its final steps", () => {
  const game = start(["api"], { hasTests: true });
  assert.deepEqual(game.running(), ["baseline", "work api"], "the project's own tests run while the work goes on");
  game.end("baseline").end("work");
  assert.deepEqual(game.running(), ["audit api"]);
  game.end("audit");
  assert.deepEqual(game.running(), ["merge api"]);
  game.end("merge");
  assert.deepEqual(game.running(), ["check"], "a clean merge needs no merger");
  game.end("check");
  assert.deepEqual(game.running(), ["combined-audit"]);
  game.end("combined-audit");
  assert.deepEqual(game.running(), ["debloat"]);
  game.end("debloat", { findings: [finding("minor"), finding("nit")], wantsTests: false });
  assert.equal(stateOf(game.chain), "ready");
  assert.deepEqual(game.chain.final.proposals.map(({ id, severity }) => [id, severity]), [[1, "minor"], [2, "nit"]]);
  assert.equal(game.chain.calls, 4, "work, audit, combined audit, debloat");
  assert.equal(isReviewed(game.chain), true);
  assert.equal(stateOf(markLanded(game.chain)), "landed");
});

test("a single part that was merged exactly as it was audited needs no combined audit", () => {
  const upToMerge = () => start(["api"]).end("work");
  const exact = { ...GOOD.merge, isExact: true };
  assert.deepEqual(upToMerge().end("audit").end("merge", exact).end("check").running(), ["debloat"]);
  const major = { findings: [finding("major")], wantsTests: false };
  assert.deepEqual(upToMerge().end("audit", major).end("fix").end("merge", exact).end("check").running(), ["combined-audit"], "somebody has to see the fix");
  const sentBack = upToMerge().end("audit").end("merge", GOOD.merge).end("merger", { ...DONE, isPartWrong: true }).end("reject").end("fix");
  assert.deepEqual(sentBack.end("merge", exact).end("check").running(), ["combined-audit"], "it changed after its audit");
});

test("only the way an auditor asks for is taken: fixes, new tests, a second look", () => {
  const cases = [
    [{ findings: [], wantsTests: true }, ["tests", "merge"]],
    [{ findings: [finding("minor"), finding("nit")], wantsTests: false }, ["merge"]],
    [{ findings: [finding("major")], wantsTests: false }, ["fix", "merge"]],
    [{ findings: [finding("major")], wantsTests: true }, ["fix", "tests", "merge"]],
    [{ findings: [finding("major"), finding("blocking")], wantsTests: false }, ["fix", "recheck", "merge"]],
    [{ findings: [finding("blocking")], wantsTests: true }, ["fix", "tests", "recheck", "merge"]],
  ];
  for (const [outcome, way] of cases) {
    const game = start(["api"]).end("work").end("audit", outcome);
    for (const kind of way) {
      assert.deepEqual(game.running(), [`${kind} api`], JSON.stringify([outcome, way]));
      game.end(kind);
    }
    const open = game.chain.final.open.map(({ part, severity }) => [part, severity]);
    const isUnseen = way.includes("fix") && !way.includes("recheck");
    assert.deepEqual(open, isUnseen ? [["api", "major"]] : [], "the combined audit checks what nobody looked at again");
  }
});

test("new tests that show a bug send the part back to its worker", () => {
  const game = start(["api"]).end("work").end("audit", { findings: [finding("major", "first")], wantsTests: true }).end("fix");
  game.end("tests", { findings: [finding("blocking", "second")], wantsTests: false });
  assert.deepEqual(game.running(), ["fix api"]);
  assert.deepEqual(game.chain.parts.api.findings.map(({ issue }) => issue), ["second"]);
  assert.deepEqual(game.chain.final.open.map(({ issue }) => issue), ["first"], "its fix is not forgotten");
  assert.deepEqual(game.end("fix").running(), ["recheck api"]);
});

test("after two rounds of fixes the architect decides, and can accept or send an instruction", () => {
  const blocking = { findings: [finding("blocking", "it leaks")], wantsTests: false };
  const asking = () => {
    const game = start(["api"]).end("work").end("audit", blocking).end("fix").end("recheck", blocking).end("fix").end("recheck", blocking);
    assert.deepEqual(game.running(), []);
    assert.equal(stateOf(game.chain), "asking");
    return game;
  };
  const accepted = asking().answer("Accept.");
  assert.deepEqual(accepted.running(), ["merge api"]);
  assert.match(accepted.chain.notes.join(), /it leaks/);
  const told = asking().answer("Close it in a finally block");
  assert.deepEqual(told.running(), ["fix api"]);
  assert.equal(told.chain.parts.api.note, "Close it in a finally block");
  assert.deepEqual(told.end("fix").running(), ["recheck api"]);
  assert.equal(told.chain.parts.api.note, "", "an instruction counts for one call");
  assert.equal(stateOf(told.end("recheck", blocking).chain), "asking", "one more round, then the next question");
});

test("what the merger did to the only part of a run is audited", () => {
  const exact = { ...GOOD.merge, isExact: true };
  const failed = start(["a", "b"], { hasTests: true }).end("baseline").end("work", DONE, "a").end("audit").end("merge", exact).end("check", FAILED);
  failed.go(dropFromChain(failed.chain, "b")).end("merger");
  const after = (outcome) => play(failed.chain).end("check", outcome).running();
  assert.deepEqual(after({ ...PASSED, isUntouched: false }), ["combined-audit"]);
  assert.deepEqual(after({ ...PASSED, isUntouched: undefined }), ["combined-audit"], "nobody knows");
  assert.deepEqual(after(PASSED), ["debloat"], "it only ran the tests");
});

test("an instruction for a step that is then left out goes to nobody", () => {
  const failed = { problem: "no answer" };
  const game = start(["a", "b"], { hasTests: true }).end("baseline");
  while (!game.running().includes("combined-audit")) game.end(Object.values(game.chain.running)[0].kind);
  game.end("combined-audit", failed).answer("Look at the ports");
  assert.equal(game.chain.final.note, "Look at the ports");
  game.end("combined-audit", failed).answer("skip");
  assert.deepEqual([game.running(), game.chain.final.note], [["debloat"], ""]);
  const part = start(["a"]).end("work").end("audit", failed).answer("Look at the ports").end("audit", failed).answer("skip");
  assert.equal(part.chain.parts.a.note, "");
});

test("tests that a test writer added are run and audited, although the worker reported its own", () => {
  const exact = { ...GOOD.merge, isExact: true };
  const untested = start(["a"]).end("work", { ...DONE, commands: [] }).end("audit").end("merge", exact);
  assert.deepEqual(untested.running(), ["merger"], "a worker that reports no test proves nothing");
  const extended = start(["a"]).end("work").end("audit", { findings: [], wantsTests: true }).end("tests").end("merge", exact);
  assert.deepEqual(extended.running(), ["merger"]);
  assert.deepEqual(extended.end("merger").end("check").running(), ["combined-audit"]);
});

test("an instruction for the last fixes reaches the merger and nobody after it", () => {
  const bad = { findings: [finding("blocking")], wantsTests: false };
  const game = start(["a", "b"], { hasTests: true }).end("baseline");
  while (!game.running().includes("combined-audit")) game.end(Object.values(game.chain.running)[0].kind);
  game.end("combined-audit", bad);
  for (let round = 0; round < LIMITS.fixRounds; round += 1) game.end("open").end("merger").end("check").end("combined-recheck", bad);
  game.answer("Use port 81").end("open");
  assert.equal(game.chain.lane.note, "Use port 81");
  game.end("merger").end("check");
  assert.deepEqual([game.running(), game.chain.final.note], [["combined-recheck"], ""]);
});

test("an edit that cannot even be opened can be left out", () => {
  for (const target of ["combined", "debloat"]) {
    const game = start(["a", "b"], { hasTests: true }).end("baseline");
    while (!game.running().includes("combined-audit")) game.end(Object.values(game.chain.running)[0].kind);
    if (target === "combined") game.end("combined-audit", { findings: [finding("major")], wantsTests: false });
    else {
      game.end("combined-audit").end("debloat", { findings: [finding("minor")] });
      game.go(applyProposals(game.chain, [1]));
    }
    game.end("open", { problem: "the disk is full" });
    const [question] = openQuestions(game.chain);
    assert.match(wordsFor(game.chain, question).back, target === "combined" ? /before these fixes/ : /before these simplifications/);
    game.answer("back");
    assert.equal(game.chain.lane, null, "nothing was opened, so nothing is put back");
    assert.equal(stateOf(game.finish().chain), "ready");
    assert.match(game.chain.notes.join(), target === "combined" ? /Left open/ : /not taken/);
  }
});

test("merges come one at a time, the part that waited longest first, and other parts go on meanwhile", () => {
  const game = start(["a", "b", "c"], { hasTests: true });
  for (const name of ["b", "a"]) game.end("work", DONE, name).end("audit", CLEAN, name);
  assert.deepEqual(game.running(), ["baseline", "work c"], "the untouched project is tested before the first merge");
  game.end("baseline");
  assert.deepEqual(game.running(), ["merge b", "work c"]);
  game.end("merge").end("check");
  assert.deepEqual(game.running(), ["merge a", "work c"]);
  assert.equal(game.phase("b"), "merged");
});

test("fixes start before audits, audits before new work, and there are never more than two audits", () => {
  const game = start(["a", "b", "c", "d", "e"], { helpers: 3, workers: 3 });
  assert.deepEqual(game.running(), ["work a", "work b", "work c"]);
  game.end("work", DONE, "a").end("work", DONE, "b").end("work", DONE, "c");
  assert.deepEqual(game.running(), ["audit a", "audit b", "work d"], "the third audit waits, and its place goes to new work");
  game.end("audit", { findings: [finding("major")], wantsTests: false }, "a");
  assert.deepEqual(game.running(), ["audit b", "fix a", "work d"], "the fix comes before the audit of c");
  const single = start(["a", "b"], { workers: 1 });
  assert.deepEqual(single.running(), ["work a"]);
  assert.deepEqual(single.end("work").running(), ["audit a", "work b"], "an auditor is no worker");
});

test("a merger is only called for a conflict, a failed test, or when nobody else can test", () => {
  const upToMerge = (options) => start(["a", "b"], options).end("work", DONE, "a").end("audit");
  assert.deepEqual(upToMerge({ hasTests: true }).end("baseline").end("merge").running(), ["check", "work b"]);
  assert.deepEqual(upToMerge().end("merge").running(), ["merger", "work b"], "it runs the tests, because the hub cannot");
  assert.deepEqual(upToMerge().end("merge", { ...GOOD.merge, isExact: true }).running(), ["check", "work b"]);
  assert.deepEqual(upToMerge({ canMergerTest: false }).end("merge").running(), ["check", "work b"]);
  const conflict = { ...GOOD.merge, conflicts: ["a.js"] };
  assert.deepEqual(upToMerge({ hasTests: true }).end("baseline").end("merge", conflict).running(), ["merger", "work b"]);
  const failed = upToMerge({ hasTests: true }).end("baseline").end("merge").end("check", FAILED);
  assert.deepEqual(failed.running(), ["merger", "work b"]);
  assert.equal(failed.chain.lane.report, "1 test failed");
});

test("a merger gets three tries, then the architect decides", () => {
  const stuck = () => {
    const game = start(["api"], { hasTests: true }).end("baseline").end("work").end("audit").end("merge").end("check", FAILED);
    for (const last of [false, false, true]) {
      game.end("merger").end("check", FAILED);
      assert.deepEqual(game.running(), last ? [] : ["merger"]);
    }
    return game;
  };
  const back = stuck().answer("back");
  assert.deepEqual(back.end("reject").running(), ["fix api"]);
  assert.equal(back.chain.parts.api.report, "1 test failed", "its worker reads what failed");
  const taken = stuck().answer("accept");
  assert.deepEqual([taken.running(), taken.chain.lane.isAccepted], [["check"], true]);
  assert.match(taken.chain.notes.join(), /1 test failed/);
  assert.equal(taken.end("check", { isPassed: false, report: "conflict markers" }).chain.lane.isAccepted, false, "that is no failed test");
  const told = stuck().answer("The port is 81 now");
  assert.deepEqual(told.running(), ["merger"]);
  assert.equal(told.chain.lane.note, "The port is 81 now");
  assert.deepEqual([told.chain.lane.tries, stuck().answer("again").chain.lane.tries], [1, 1]);
});

test("a part that a merger calls wrong goes back, and after the second time the architect is asked", () => {
  const wrong = { ...DONE, summary: "it drops the header", isPartWrong: true };
  const game = start(["api"]).end("work").end("audit").end("merge").end("merger", wrong).end("reject");
  assert.deepEqual(game.running(), ["fix api"]);
  game.end("fix").end("merge").end("merger", wrong).end("reject");
  assert.deepEqual(game.running(), []);
  assert.match(openQuestions(game.chain)[0].text, /2 times[^]*it drops the header/);
  assert.deepEqual(game.answer("again").running(), ["fix api"]);
});

test("a helper that is stuck stops only its own part", () => {
  const game = start(["a", "b"]).end("work", { problem: "Which port?" }, "a");
  assert.deepEqual(game.running(), ["work b"]);
  assert.equal(stateOf(game.chain), "working");
  assert.deepEqual(openQuestions(game.chain).map(({ id, place, text }) => [id, place, text]), [["1", "a", "Which port?"]]);
  game.answer("81");
  assert.deepEqual(game.running(), ["work a", "work b"]);
  assert.equal(game.chain.parts.a.note, "81");
  assert.throws(() => answerQuestion(game.chain, "1", "82"), { code: "answered" });
  assert.throws(() => answerQuestion(game.chain, "2", "82"), { code: "no_question" });
  assert.throws(() => answerQuestion(game.chain, "1", " "), { code: "answer" });
  assert.equal(game.end("work", { ...DONE, changedFiles: 0 }, "a").chain.questions[1].place, "a", "nothing changed, so it is not done");
});

test("a merge that is not possible lets the others go first, and new work on it is audited again", () => {
  const game = start(["a", "b"]).end("work", DONE, "a").end("audit").end("merge", { problem: "nothing in it can be merged" });
  assert.equal(game.chain.lane, null);
  game.end("work", DONE, "b").end("audit");
  assert.deepEqual(game.running(), ["merge b"]);
  assert.deepEqual(game.answer("Write the file into src").running(), ["merge b", "work a"]);
  assert.deepEqual(game.end("work").running(), ["audit a", "merge b"]);
});

test("a step without which a run can go on may be skipped, and the run then does not count as reviewed", () => {
  const game = start(["api"]).end("work").end("audit", { problem: "The auditor is not signed in." });
  assert.deepEqual(Object.keys(wordsFor(game.chain, openQuestions(game.chain)[0])), ["again", "skip"]);
  game.answer("skip");
  assert.deepEqual(game.running(), ["merge api"]);
  assert.equal(isReviewed(game.chain), false);
  const untested = start(["api"]).end("work").end("audit", { findings: [], wantsTests: true }).end("tests", { problem: "no idea" }).answer("skip");
  assert.equal(isReviewed(untested.chain), true, "missing tests are no missing audit");
  const unseen = start(["api"]).end("work").end("audit", { findings: [finding("blocking")], wantsTests: false }).end("fix").end("recheck", { problem: "gone" }).answer("skip");
  assert.equal(unseen.chain.final.open.length, 1, "the combined audit looks at it instead");
});

test("tests that failed before the run changed anything are a question at once", () => {
  const asking = (options) => start(["api"], { hasTests: true, ...options }).end("baseline", FAILED);
  assert.match(openQuestions(asking().chain)[0].text, /before any part is in[^]*1 test failed/);
  assert.deepEqual(asking().answer("again").running(), ["baseline", "work api"]);
  assert.throws(() => asking().answer("just go on"), { code: "answer" });
  const accepted = asking().answer("accept").end("work").end("audit").end("merge");
  assert.deepEqual(accepted.running(), ["merger"], "the hub's own test run says nothing now");
  assert.match(accepted.chain.notes.join(), /failed before this run/);
  assert.deepEqual(asking({ canMergerTest: false }).answer("accept").end("work").end("audit").end("merge").running(), ["check"]);
});

test("the last calls are kept for the final steps, and the architect can allow more", () => {
  const blocking = { findings: [finding("blocking")], wantsTests: true };
  const game = start(["api"]);
  assert.equal(game.chain.callLimit, LIMITS.callsPerPart + LIMITS.finalCalls);
  game.end("work", { ...DONE, calls: 5 }).end("audit", blocking);
  assert.deepEqual(game.running(), ["fix api"], "calls: work, 5 more, audit, fix");
  assert.equal(game.chain.calls, LIMITS.callsPerPart);
  game.end("fix");
  assert.deepEqual(game.running(), []);
  assert.deepEqual(openQuestions(game.chain).map(({ kind, place }) => [kind, place]), [["limit", "run"]]);
  assert.throws(() => game.answer("no"), { code: "answer" });
  assert.deepEqual(game.answer("more").running(), ["tests api"]);
  const enough = start(["api"]).end("work", { ...DONE, calls: 6 }).end("audit").end("merge", { ...GOOD.merge, isExact: true }).end("check");
  assert.deepEqual(enough.running(), ["debloat"], "the final steps have calls of their own");
});

test("the combined audit's findings go to the merger, and blocking ones get a second look", () => {
  const upToAudit = () => start(["api"], { hasTests: true }).end("baseline").end("work").end("audit").end("merge").end("check");
  const game = upToAudit().end("combined-audit", { findings: [finding("blocking"), finding("minor")], wantsTests: false });
  assert.deepEqual(game.running(), ["open"]);
  assert.deepEqual(game.end("open").end("merger").end("check").running(), ["combined-recheck"]);
  assert.deepEqual(game.end("combined-recheck").running(), ["debloat"]);
  const major = { findings: [finding("major", "two ports")], wantsTests: false };
  assert.deepEqual(upToAudit().end("combined-audit", major).end("open").end("merger").end("check").running(), ["debloat"]);
  assert.deepEqual(upToAudit().end("combined-audit", { findings: [finding("minor")], wantsTests: false }).running(), ["debloat"]);
  assert.deepEqual(upToAudit().end("combined-audit", { findings: [finding("minor")], wantsTests: true }).running(), ["open"], "missing tests are written");
  const back = upToAudit().end("combined-audit", major).end("open").end("merger", { problem: "too hard" }).answer("back").end("reject");
  assert.deepEqual(back.running(), ["debloat"]);
  assert.match(back.chain.notes.join(), /two ports/);
});

const ready = (proposals = [finding("minor"), finding("nit")]) => start(["api"], { hasTests: true })
  .end("baseline").end("work").end("audit").end("merge").end("check").end("combined-audit").end("debloat", { findings: proposals, wantsTests: false });

test("the architect picks simplifications, and the version before them stays when the tests fail", () => {
  const applied = ready();
  applied.go(applyProposals(applied.chain, [2, 2]));
  assert.deepEqual(applied.chain.final.picked, [2]);
  assert.deepEqual(applied.running(), ["open"]);
  assert.throws(() => applyProposals(applied.chain, [1]), { code: "not_ready" });
  applied.end("open").end("merger").end("check");
  assert.equal(stateOf(applied.chain), "ready");
  assert.deepEqual(applied.chain.final.proposals.map(({ id }) => id), [1], "what was taken is not offered again");
  const failed = ready();
  failed.go(applyProposals(failed.chain, [1])).end("open").end("merger").end("check", FAILED);
  assert.deepEqual(failed.running(), ["reject"], "one try is enough for a bonus");
  assert.equal(stateOf(failed.end("reject").chain), "ready");
  assert.match(failed.chain.notes.join(), /not taken\. 1 test failed/);
  for (const ids of [[], [3], [1, 3]]) assert.throws(() => applyProposals(ready().chain, ids), { code: "no_proposal" });
});

test("your own changes are tested on top, and can wait when they do not fit", () => {
  const yours = (conflicts) => {
    const game = ready();
    return game.go(mergeYours(game.chain, { candidate: "m9", conflicts }));
  };
  assert.deepEqual(yours([]).running(), ["check"]);
  assert.equal(stateOf(yours([]).end("check").chain), "ready");
  const conflict = yours(["a.js"]);
  assert.deepEqual(conflict.running(), ["merger"]);
  conflict.end("merger", { ...DONE, isPartWrong: true, summary: "your change breaks it" });
  assert.deepEqual(conflict.running(), [], "there is no worker to send this back to");
  assert.match(wordsFor(conflict.chain, openQuestions(conflict.chain)[0]).back, /leave the project's new changes out/);
  assert.equal(stateOf(conflict.answer("back").end("reject").chain), "ready");
});

test("work of the merger on your later changes was in no audit, so the run does not count as reviewed", () => {
  const ready = () => start(["a"], { hasTests: true }).finish();
  const clean = ready();
  clean.go(mergeYours(clean.chain, { candidate: "m9", conflicts: [] })).end("check");
  assert.deepEqual([stateOf(clean.chain), isReviewed(clean.chain)], ["ready", true]);
  const solved = ready();
  solved.go(mergeYours(solved.chain, { candidate: "m9", conflicts: ["a.js"] })).end("merger").end("check");
  assert.deepEqual([stateOf(solved.chain), isReviewed(solved.chain)], ["ready", false]);
});

test("a step back that failed can only be tried again", () => {
  const game = start(["a"], { hasTests: true }).end("baseline").end("work").end("audit").end("merge").end("check", FAILED);
  game.end("merger", { ...DONE, isPartWrong: true }).end("reject", { problem: "a file is in use" });
  const [question] = openQuestions(game.chain);
  assert.deepEqual([Object.keys(wordsFor(game.chain, question)), takesInstruction(question)], [["again"], false]);
  assert.deepEqual(game.answer("again").running(), ["reject"]);
});

test("a part can be dropped until it is being merged", () => {
  const game = start(["a", "b"]).end("work", { problem: "stuck" }, "a");
  game.go(dropFromChain(game.chain, "a"));
  assert.deepEqual(openQuestions(game.chain), [], "its question is closed");
  game.go(dropFromChain(game.chain, "b"));
  assert.equal(stateOf(game.chain), "empty");
  const late = start(["a", "b"]).end("work", DONE, "a").end("audit", { findings: [finding("major")], wantsTests: false }, "a").end("fix");
  assert.throws(() => dropFromChain(late.chain, "a"), { code: "part_settled" });
  assert.match(dropProblem(late.chain, "c"), /no part "c"/);
  assert.match(dropProblem(late.end("merge").end("merger").end("check").chain, "a"), /is merged/);
  const fixed = start(["a", "b"], { hasTests: true }).end("work", DONE, "a").end("audit", { findings: [finding("major")], wantsTests: false }, "a").end("fix");
  assert.equal(fixed.chain.final.open.length, 1);
  assert.deepEqual(fixed.go(dropFromChain(fixed.chain, "a")).chain.final.open, [], "nobody looks for its findings");
});

test("after a restart everything that ran starts again, and only editing helpers are told", () => {
  const game = start(["a", "b"]).end("work", DONE, "a");
  const before = game.running();
  const [late] = Object.keys(game.chain.running);
  game.go(resumeChain(game.chain));
  assert.deepEqual(game.running(), before);
  assert.deepEqual(["a", "b"].map((name) => game.chain.parts[name].isInterrupted), [false, true]);
  assert.equal(finishStep(game.chain, late, DONE), game.chain, "an answer from before changes nothing");
  const merger = start(["a"]).end("work").end("audit").end("merge");
  merger.go(resumeChain(merger.chain));
  assert.deepEqual([merger.chain.lane.isInterrupted, merger.chain.lane.tries], [true, 1]);
});

// ---- Any order of events ------------------------------------------------------------------------------------------

const PHASES = ["work", "audit", "fix", "tests", "recheck", "merge", "merging", "merged", "dropped"];
const placeOf = ({ kind, part }) => {
  if (["combined-audit", "combined-recheck", "debloat"].includes(kind)) return "final";
  return part === undefined || kind === "merge" ? "merge" : part;
};

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}

function randomOutcome(random, { kind }) {
  if (random.chance(0.12)) return { problem: "it failed" };
  const findings = Array.from({ length: random.int(3) }, () => finding(random.pick(["blocking", "major", "minor", "nit"])));
  return {
    summary: "done", commands: [], changedFiles: random.int(5), calls: random.int(2), findings, wantsTests: random.chance(0.3),
    isPassed: random.chance(0.6), isUntouched: random.chance(0.5), report: "red", candidate: `m${random.int(99)}`, conflicts: random.chance(0.3) ? ["a.js"] : [],
    isExact: random.chance(0.3), isPartWrong: kind === "merger" && random.chance(0.2),
  };
}

test("in any order of events a run ends or asks, and no part is lost or merged without its audit and its test", async () => {
  const seen = new Set();
  const rounds = await forRounds(400, (random) => {
    const names = ["a", "b", "c", "d", "e"].slice(0, 1 + random.int(5));
    const options = { workers: 1 + random.int(6), helpers: 1 + random.int(5), hasTests: random.chance(0.5), canMergerTest: random.chance(0.7) };
    let chain = newChain({ parts: names.map((name) => ({ name, task: name, files: [] })), ...options });
    const audited = new Set(), finals = new Set();
    let tested = null; // what the last passed check was about
    let isUnread = false; // whether the merger edited a part that no audit has read since
    let candidate = null; // as in the files of the run, where only an open merge can be checked or rejected

    const change = (action) => {
      const before = JSON.stringify(chain);
      const next = action(deepFreeze(chain));
      assert.equal(JSON.stringify(chain), before, "the old state stays as it was");
      for (const [name, { phase }] of Object.entries(chain.parts)) {
        const now = next.parts[name].phase;
        assert.ok(PHASES.includes(now), now);
        if (["merged", "dropped"].includes(phase)) assert.equal(now, phase, `${name} was settled`);
        if (phase !== "merged" && now === "merged") {
          assert.ok(audited.has(name) || chain.skipped.includes(`audit of ${name}`), `${name} was merged without an audit`);
          assert.equal(tested, name, `${name} was merged without a test`);
        }
      }
      chain = JSON.parse(JSON.stringify(next)); // as after saving it
    };

    const check = () => {
      const steps = Object.values(chain.running);
      const helpers = steps.filter(isHelperStep);
      assert.ok(helpers.length <= options.helpers, `${helpers.length} helpers`);
      assert.ok(steps.filter(({ kind }) => ["work", "fix", "merger"].includes(kind)).length <= options.workers);
      assert.ok(steps.filter(({ kind }) => kind === "audit").length <= LIMITS.audits);
      const places = steps.map(placeOf);
      assert.equal(new Set(places).size, places.length, `two steps in one place: ${places}`);
      const asked = openQuestions(chain).map(({ place }) => place);
      assert.equal(new Set(asked).size, asked.length, "one question per place");
      assert.ok(places.every((place) => !asked.includes(place)), "nothing goes on where a question is open");
      const merging = names.filter((name) => chain.parts[name].phase === "merging");
      assert.deepEqual(merging, names.filter((name) => chain.lane?.target === name));
      const state = stateOf(chain);
      seen.add(state);
      if (state === "working") assert.ok(steps.length, `nothing runs and nobody is asked: ${JSON.stringify(chain)}`);
      if (state === "ready") {
        assert.ok(names.every((name) => ["merged", "dropped"].includes(chain.parts[name].phase)));
        const merged = names.filter((name) => chain.parts[name].phase === "merged");
        assert.ok(finals.has("debloat") || chain.skipped.includes("debloat"));
        if (merged.length > 1) assert.ok(finals.has("combined-audit") || chain.skipped.includes("combined-audit"));
        if (isReviewed(chain)) assert.equal(isUnread, false, "edits of the merger count as reviewed");
      }
    };

    const end = (id, outcome) => {
      const step = chain.running[id];
      if (step.kind === "check") tested = !outcome.problem && outcome.isPassed ? chain.lane.target : null;
      if (["check", "reject", "merger"].includes(step.kind)) assert.equal(chain.lane.candidate, candidate, `${step.kind} without its merge`);
      if (["merge", "open"].includes(step.kind)) {
        assert.equal(candidate, null, "a second merge while one is open");
        if (!outcome.problem) candidate = outcome.candidate;
      } else if (!outcome.problem && (step.kind === "reject" || (step.kind === "check" && outcome.isPassed))) candidate = null;
      if (step.kind === "audit" && !outcome.problem) audited.add(step.part);
      if (step.kind === "check" && !outcome.problem && outcome.isPassed && !outcome.isUntouched && names.includes(chain.lane.target)) isUnread = true;
      if (step.kind === "combined-audit" && !outcome.problem) isUnread = false;
      if (step.kind.startsWith("combined") || step.kind === "debloat") finals.add(step.kind);
      seen.add(step.kind);
      change((now) => finishStep(now, id, outcome));
    };
    const answer = (question, isGood) => {
      const words = Object.keys(wordsFor(chain, question));
      const own = takesInstruction(question) ? ["do it like this"] : [];
      change((now) => answerQuestion(now, question.id, isGood ? words[0] : random.pick([...words, ...own])));
    };
    const start = () => {
      const used = chain.calls;
      change((now) => startSteps(now).chain);
      assert.ok(chain.calls === used || chain.calls <= chain.callLimit, "no call beyond the limit");
      check();
    };

    start();
    for (let event = random.int(60); event > 0; event -= 1) {
      const running = Object.keys(chain.running);
      const questions = openQuestions(chain);
      if (random.chance(0.05)) change(resumeChain);
      else if (random.chance(0.04) && !dropProblem(chain, names[0])) change((now) => dropFromChain(now, names[0]));
      else if (questions.length && (random.chance(0.4) || !running.length)) answer(random.pick(questions), false);
      else if (running.length) end(...[random.pick(running)].flatMap((id) => [id, randomOutcome(random, chain.running[id])]));
      else if (chain.final.proposals.length && random.chance(0.7)) change((now) => applyProposals(now, [now.final.proposals[0].id]));
      else if (stateOf(chain) === "ready") {
        candidate = "m0";
        change((now) => mergeYours(now, { candidate, conflicts: random.chance(0.5) ? ["a.js"] : [] }));
      } else break;
      start();
    }
    // From here on everything goes well, so the run has to come to its end.
    for (let event = 0; !["ready", "empty"].includes(stateOf(chain)); event += 1) {
      assert.ok(event < 400, `it never ends: ${JSON.stringify(chain)}`);
      const [id] = Object.keys(chain.running);
      const [question] = openQuestions(chain);
      if (id) end(id, GOOD[chain.running[id].kind]);
      else answer(question, true);
      start();
    }
  });
  const kinds = Object.keys(GOOD).concat("ready", "empty", "asking", "working");
  if (rounds >= 400) assert.deepEqual(kinds.filter((kind) => !seen.has(kind)), [], "every step and state came up");
});
