// A hub that dies in the middle of a step, and long random runs compared with a small model.
// PARTS_CRASH_POINTS=0 tries every single point instead of a sample; FUZZ_ROUNDS and FUZZ_SEED choose other random runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { forRounds } from "../../dev/generated-input.js";
import { bindRun, hidePersonalGitSettings, listFiles, makeProject, makeRun, writeFiles } from "../../dev/parts-fixture.js";
import { dropPart, endRun, runStatus, startRun, takeBackLanding } from "./actions.js";
import { listRuns, readRun } from "./store.js";

const ownTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-parts-crash-")));
test.after(() => fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 5 }));
hidePersonalGitSettings(ownTemp);

const CHANGING_CALLS = ["writeFileSync", "renameSync", "unlinkSync", "mkdirSync", "rmdirSync", "rmSync", "chmodSync", "cpSync", "symlinkSync"];
const SAMPLE = Number(process.env.PARTS_CRASH_POINTS ?? 5);

/**
 * Runs `action` with a process that "dies" at its n-th change to the disk: that call and every later one fail. Odd
 * points die right after the call has done its work, even ones before it. Returns the number of changes seen.
 */
async function dieAt(point, action) {
  let seen = 0, isDead = false;
  const real = Object.fromEntries(CHANGING_CALLS.map((name) => [name, fs[name]]));
  const dead = () => Object.assign(new Error("the process is gone"), { code: "EDEAD" });
  for (const name of CHANGING_CALLS) {
    fs[name] = (...args) => {
      if (isDead) throw dead();
      seen += 1;
      if (seen !== Math.ceil(point / 2)) return real[name](...args);
      isDead = true;
      if (point % 2) real[name](...args);
      throw dead();
    };
  }
  try {
    await action();
    assert.equal(isDead, false, "a step must not report success after the disk failed");
  } catch (error) {
    if (!isDead) throw error;
  } finally {
    Object.assign(fs, real);
  }
  return seen;
}

/** Tries `action` from the same saved state again and again, dying at another point each time. */
async function atEveryPoint(t, base, action, check) {
  const [live, saved] = [path.join(base, "live"), path.join(base, "saved")];
  fs.renameSync(live, saved);
  const restore = () => {
    fs.rmSync(live, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.cpSync(saved, live, { recursive: true, preserveTimestamps: true });
  };
  restore();
  const last = 2 * await dieAt(0, action);
  await check("no crash");
  assert.ok(last > 10, `only ${last} points`);
  // The first and the last point are always among them.
  const count = SAMPLE > 0 ? Math.min(SAMPLE, last) : last;
  for (let index = 0; index < count; index += 1) {
    const point = 1 + Math.floor((index * (last - 1)) / Math.max(1, count - 1));
    restore();
    await dieAt(point, action);
    await check(`point ${point} of ${last}`);
  }
  t.diagnostic(`${count} of ${last} points tried`);
}

/** A run below `base/live`, so that everything about it can be saved and put back together. */
async function newLive(t, files, parts) {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const live = path.join(base, "live");
  const project = makeProject(live, files);
  return { base, project, run: await makeRun({ project, base: live, parts }) };
}

const FILES = { "a.txt": "1\n", "b/c.txt": "1\n", "b/d.txt": "1\n", "same.txt": "1\n" };
const PART = { "a.txt": "2\n", "b/c.txt": null, "b/d.txt": null, "b": null, "new/x.txt": "x\n" };
const AFTER = { "a.txt": "2\n", "new/x.txt": "x\n", "same.txt": "1\n" };

test("a merge that dies anywhere can be asked for again, and no work is lost", async (t) => {
  const { base, project, run } = await newLive(t, FILES, ["one", "two"]);
  writeFiles(run.parts.one, PART);
  writeFiles(run.merged, { "leftover.txt": "from an interrupted step\n" });
  await atEveryPoint(t, base, () => run.merge("one"), async (where) => {
    runStatus(run); // always readable
    const { candidate } = await run.merge("one");
    assert.deepEqual(listFiles(run.merged), AFTER, where);
    assert.deepEqual(listFiles(run.parts.one), AFTER, where);
    assert.deepEqual(listFiles(project), FILES, where);
    await run.pass(candidate);
    assert.equal(readRun(run.runDir).settled.length, 1, where);
  });
});

test("after a merge that died, another part can go first", async (t) => {
  const { base, run } = await newLive(t, FILES, ["one", "two"]);
  writeFiles(run.parts.one, PART);
  writeFiles(run.parts.two, { "same.txt": "two\n" });
  await atEveryPoint(t, base, () => run.merge("one"), async (where) => {
    if (runStatus(run).candidate) return; // it was complete
    await run.merge("two");
    assert.deepEqual(listFiles(run.merged), { ...FILES, "same.txt": "two\n" }, where);
  });
});

test("a decision that dies anywhere is made once, or not at all", async (t) => {
  const { base, run } = await newLive(t, FILES, ["one"]);
  writeFiles(run.parts.one, PART);
  await run.merge("one");
  await atEveryPoint(t, base, () => run.reject("m1"), async (where) => {
    await run.reject("m1");
    assert.deepEqual(listFiles(run.merged), FILES, where);
    assert.deepEqual(runStatus(run).parts.one, { state: "sent back", rounds: 1, reason: "a test fails" }, where);
    assert.deepEqual(listFiles(run.parts.one), AFTER, where);
  });
});

test("a landing that dies anywhere can go on, or be taken back completely", async (t) => {
  const { base, project, run } = await newLive(t, FILES, ["one"]);
  writeFiles(run.parts.one, PART);
  await run.accept("one");
  let round = 0;
  await atEveryPoint(t, base, () => run.land(), async (where) => {
    round += 1;
    if (round % 2 && runStatus(run).state !== "open") {
      await takeBackLanding(run, run.context);
      assert.deepEqual(listFiles(project), FILES, where);
      assert.deepEqual(fs.readdirSync(project).sort(), [".git", "a.txt", "b", "same.txt"], where);
    }
    assert.equal((await run.land()).outcome, "landed", where);
    assert.deepEqual(listFiles(project), AFTER, where);
    assert.deepEqual(fs.readdirSync(project).sort(), [".git", "a.txt", "new", "same.txt"], where);
  });
});

test("an end that dies anywhere can be asked for again", async (t) => {
  const { base, run } = await newLive(t, FILES, ["one"]);
  writeFiles(run.parts.one, PART);
  const root = path.join(base, "live", "parts");
  await atEveryPoint(t, base, () => endRun({ ...run, discard: true }, run.context), async (where) => {
    if (fs.existsSync(run.runDir)) {
      const isEnding = runStatus(run).state === "ending";
      if (isEnding) await assert.rejects(run.merge("one"), (error) => error.code === "ending");
      await endRun({ ...run, discard: !isEnding }, run.context);
    }
    assert.deepEqual(listRuns(root), [], where);
  });
});

test("a start that dies leaves the project as it was, and what is left can be ended", async (t) => {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const project = makeProject(path.join(base, "live"), FILES);
  const context = { config: {}, stateDir: path.join(base, "live", "hub"), root: path.join(base, "live", "parts") };
  await atEveryPoint(t, base, () => startRun({ project, parts: ["one"], owner: "me" }, context), async (where) => {
    assert.deepEqual(listFiles(project), FILES, where);
    for (const { runDir, run, problem } of listRuns(context.root)) {
      if (problem) { // it died while the run was written down for the first time, before anything was copied
        assert.deepEqual(Object.keys(listFiles(runDir)).filter((name) => !name.startsWith("state/")), [], where);
        continue;
      }
      if (run.state === "starting") await assert.rejects(startedMerge(runDir), (error) => error.code === "not_started");
      await endRun({ runDir, owner: "me", discard: run.state !== "starting" }, context);
    }
    const again = await startRun({ project, parts: ["one"], owner: "me" }, context);
    assert.deepEqual(listFiles(again.parts.one), FILES, where);
  });
  function startedMerge(runDir) { return bindRun({ runDir, owner: "me", context }).merge("one"); }
});

// ---- Random runs --------------------------------------------------------------------------------------------------

const NAMES = ["a.txt", "b/c.txt", "b/d.txt", "same.txt", "n/1.txt", "n/2.txt", "ü 3.txt"];

/** What git makes of whole-file changes: one side changed wins, both the same is fine, anything else is a conflict. */
function mergeModel(base, ours, theirs) {
  const files = {}, conflicts = [];
  for (const name of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const [old, mine, other] = [base[name], ours[name], theirs[name]];
    if (mine !== other && old !== mine && old !== other) { conflicts.push(name); continue; }
    const result = mine === old ? other : mine;
    if (result !== undefined) files[name] = result;
  }
  return { files, conflicts: conflicts.sort() };
}

test("random runs end like a small model of them", { timeout: 600_000 }, async (t) => {
  const seen = { conflicts: 0, rejected: 0, yours: 0, landed: 0, taken: 0 };
  await forRounds(4, async (random) => {
    let serial = 0;
    const text = () => `${random.int(1e9)} ${serial += 1}\n${random.int(1e9)}\n`; // never alike, so git sees no renames
    const { project, run: started } = await newLive(t, Object.fromEntries(NAMES.slice(0, 4).map((name) => [name, text()])), ["p1", "p2", "p3"]);
    let run = started;
    const start = listFiles(project);
    const copies = { p1: { ...start }, p2: { ...start }, p3: { ...start } }, mine = { ...start };
    let accepted = start, yours = start;
    const waiting = new Set(Object.keys(copies));
    const edit = (folder, files) => {
      for (let count = 1 + random.int(3); count > 0; count -= 1) {
        const name = random.pick(NAMES);
        if (files[name] !== undefined && random.chance(0.25)) delete files[name];
        else files[name] = text();
        writeFiles(folder, { [name]: files[name] ?? null });
      }
    };
    const settle = async (answer, base, theirs) => {
      const model = mergeModel(base, accepted, theirs);
      assert.deepEqual(answer.conflicts.sort(), model.conflicts);
      seen.conflicts += model.conflicts.length;
      for (const name of model.conflicts) {
        model.files[name] = text();
        writeFiles(run.merged, { [name]: model.files[name] });
      }
      if (random.chance(0.3)) { model.files["fix.txt"] = text(); writeFiles(run.merged, { "fix.txt": model.files["fix.txt"] }); }
      if (random.chance(0.3)) {
        await run.reject(answer.candidate);
        seen.rejected += 1;
        assert.deepEqual(listFiles(run.merged), Object.fromEntries(Object.entries(accepted).sort(([a], [b]) => (a < b ? -1 : 1))));
        return false;
      }
      await run.pass(answer.candidate);
      accepted = model.files;
      assert.deepEqual(listFiles(run.merged), listOf(accepted));
      return true;
    };
    const listOf = (files) => Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, data]) => [name, Buffer.from(data).toString("latin1")]));
    for (let step = 0; waiting.size && step < 14; step += 1) {
      const part = random.pick([...waiting]);
      const act = random.int(10);
      if (act < 3) edit(run.parts[part], copies[part]);
      else if (act < 4) edit(project, mine);
      else if (act < 5) run = bindRun(started); // a hub that was restarted knows only the folder
      else if (act < 6 && waiting.size > 1) { await dropPart({ ...run, part }, run.context); waiting.delete(part); }
      else if (JSON.stringify(listOf(copies[part])) !== JSON.stringify(listOf(start))) {
        if (await settle(await run.merge(part), start, copies[part])) waiting.delete(part);
      }
    }
    for (const part of waiting) await dropPart({ ...run, part }, run.context);
    if (!Object.values(runStatus(run).parts).some((part) => part.state === "merged")) return;
    let answer = await run.land();
    for (let tries = 0; answer.outcome === "merge" && tries < 12; tries += 1) {
      seen.yours += 1;
      if (await settle(answer, yours, { ...mine })) yours = { ...mine };
      answer = await run.land();
    }
    if (answer.outcome === "merge") return; // rejected every time
    assert.equal(answer.outcome, "landed");
    assert.deepEqual(listFiles(project), listOf(accepted));
    seen.landed += 1;
    if (random.chance(0.5)) {
      seen.taken += 1;
      await takeBackLanding(run, run.context);
      assert.deepEqual(listFiles(project), listOf(mine));
    }
  });
  t.diagnostic(JSON.stringify(seen));
  if (!process.env.FUZZ_ROUNDS && !process.env.FUZZ_SEED) assert.ok(seen.conflicts && seen.rejected && seen.landed, JSON.stringify(seen));
});
