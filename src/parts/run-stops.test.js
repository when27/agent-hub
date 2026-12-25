// Stops the hub at the saves of a run and lets another one go on. A few points by default; PARTS_CRASH_POINTS=0 tries all.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, mock, test } from "node:test";
import { hidePersonalGitSettings, listFiles, makeProject, writeFiles } from "../../dev/parts-fixture.js";
import { finding, handoff, pretendServices, result, startPretendRun } from "../../dev/pretend-helpers.js";
import { stateOf } from "./next-steps.js";
import { RunDriver } from "./run.js";
import { readRun } from "./store.js";

const SAMPLE = Number(process.env.PARTS_CRASH_POINTS ?? 4);
const AT_ONCE = 3;

let base;
/** What to do instead of a save, by the folder of the run. */
const onSave = new Map();
before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "parts-stops-")));
  hidePersonalGitSettings(base);
  const save = fs.renameSync;
  mock.method(fs, "renameSync", (from, to) => {
    const runDir = to.endsWith("chain.json") ? path.dirname(path.dirname(to)) : undefined;
    return (onSave.get(runDir) ?? ((write) => write()))(() => save(from, to));
  });
});
after(() => {
  mock.restoreAll();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The pretend helpers of a run with a conflict, a fix, a part that is sent back and a simplification. */
const PLAY = {
  "implementor api": ({ write, read, prompt }) => {
    write("app.txt", "api\n");
    write("api.txt", /a bug/.test(prompt) || read("api.txt") === "fixed" ? "fixed" : "bug");
    return result();
  },
  "implementor web": ({ write, prompt }) => { write("app.txt", "web\n"); write("web.txt", /sent back/.test(prompt) ? "good" : "bad"); return result(); },
  "auditor api": ({ read }) => handoff(read("api.txt") === "bug" ? [finding("blocking", "a bug")] : []),
  merger: ({ write, read, prompt }) => {
    if (/simplifications to make/.test(prompt)) write("app.txt", "short\n");
    else if (/<<<<</.test(read("app.txt"))) write("app.txt", "api\nweb\n");
    else if (read("web.txt") === "bad") return result({ status: "part_wrong", summary: "web.txt has to be good" });
    return result();
  },
  debloater: () => handoff([finding("minor", "too long")]),
};

/**
 * Plays such a run to its end. The hub stops at one save, right before it (even numbers) or right after it. Answers with
 * the number of saves without a stop, or whether that point was reached.
 */
async function playWithStop(stopAt) {
  const folder = path.join(base, String(stopAt));
  const project = makeProject(folder, { "app.txt": "one\n" });
  const stateDir = path.join(folder, "hub");
  writeFiles(stateDir, { "local/workspaces.json": JSON.stringify({
    version: 1, workspaces: { it: { path: project, settings: { prepareCommand: "npm ci", testCommand: "npm test" } } },
  }) });
  const { services } = pretendServices({
    context: { config: { agents: {} }, stateDir, root: path.join(folder, "parts") }, play: PLAY,
    test: ({ folder: merged, read }) => { writeFiles(merged, { "junk.txt": "junk" }); return read("web.txt") === "bad" ? "web.txt is bad" : ""; },
  });
  const started = await startPretendRun({ project, services, parts: { api: "a", web: "b" } });
  const { runDir } = started;
  let { driver } = started, saves = 0, isStopped = false;
  onSave.set(runDir, (write) => {
    const isHere = !isStopped && saves === Math.floor(stopAt / 2);
    saves += 1;
    if (isHere) { isStopped = true; driver.close(); }
    if (isHere && stopAt % 2 === 0) throw new Error("the hub stopped before it was saved");
    write();
  });
  /** Repeats an action after the stop, as the architect would after another start. */
  const through = async (action) => {
    try {
      return await action();
    } catch (error) {
      if (!isStopped) throw error;
      driver = await RunDriver.open(runDir, services);
      return action();
    }
  };
  const untilReady = () => through(async () => {
    driver.go();
    assert.equal(await driver.waitForNews(AbortSignal.timeout(90_000)), "ready", JSON.stringify(driver.chain.questions));
  });
  await untilReady();
  await through(() => { if (stateOf(driver.chain) === "ready" && driver.chain.final.proposals.length) driver.apply([1]); });
  await untilReady();
  assert.equal((await through(() => driver.land())).outcome, "landed");
  assert.deepEqual(listFiles(project), { "api.txt": "fixed", "app.txt": "short\n", "web.txt": "good" });
  const settled = readRun(runDir).settled.filter(({ outcome }) => outcome === "confirmed").map(({ part }) => part);
  assert.deepEqual(settled.sort(), ["api", "debloat", "web"], "everything was merged exactly once");
  await through(() => driver.end({ discard: false }));
  assert.equal(fs.existsSync(runDir), false);
  onSave.delete(runDir);
  return { saves, isStopped };
}

test("a hub that stops at any save goes on afterwards and ends with the same result", async (t) => {
  const { saves } = await playWithStop(Infinity);
  assert.ok(saves > 20, `${saves} saves`);
  const all = Array.from({ length: 2 * saves }, (_, index) => index);
  const step = SAMPLE ? all.length / Math.min(SAMPLE, all.length) : 1;
  const points = all.filter((index) => Math.floor(index / step) !== Math.floor((index - 1) / step)).map((index) => Math.min(index + Math.floor(step / 2), all.length - 1));
  let stops = 0;
  const waiting = [...points];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let point = waiting.shift(); point !== undefined; point = waiting.shift()) {
      const started = performance.now();
      try {
        if ((await playWithStop(point)).isStopped) stops += 1;
      } catch (error) {
        throw new Error(`stopped at ${point} of ${all.length}: ${error.stack}`, { cause: error });
      }
      if (performance.now() - started > 60_000) t.diagnostic(`point ${point} took ${Math.round((performance.now() - started) / 1000)} s`);
    }
  }));
  t.diagnostic(`${stops} of ${points.length} points stopped the hub`);
  // The order of events differs a little from run to run, so the last points may come after the end.
  assert.ok(stops >= points.length * 0.8, `${stops} of ${points.length}`);
});
