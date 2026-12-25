// What happens when things overlap in a run: a chat that closes, pauses, waits twice or drops a part at the wrong moment.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import { refusal } from "../../dev/parts-fixture.js";
import { lastQuestion as question, news, pretendRuns, result } from "../../dev/pretend-helpers.js";
import { LOCK_MAX_AGE_MS, takeEditLock } from "../locks.js";
import { RunDriver } from "./run.js";
import { readRun } from "./store.js";

const { setUp, begin, drivers } = pretendRuns("parts-overlaps-");

/** A gate that a pretend helper waits at. Like a real one it ends when its call is cancelled, unless it is deaf. */
function gate() {
  const arrived = Promise.withResolvers(), opened = Promise.withResolvers();
  return {
    arrived: arrived.promise, open: opened.resolve,
    pass(signal) {
      arrived.resolve();
      return new Promise((resolve, reject) => {
        opened.promise.then(resolve);
        signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    },
  };
}

test("a driver that was closed writes nothing any more and tells everybody who waits", async () => {
  const work = gate();
  const place = setUp({ play: { implementor: async ({ write }) => { await work.pass(); write("late.txt", "x"); return result(); } } });
  const { driver, runDir } = await begin(place, { api: "a" });
  driver.go();
  await work.arrived;
  const waiting = [driver.waitForNews(), driver.waitForNews(AbortSignal.timeout(60_000))];
  driver.close();
  for (const wait of waiting) await assert.rejects(wait, refusal("closed"));
  const state = () => ["chain.json", "run.json"].map((name) => fs.readFileSync(path.join(runDir, "state", name), "utf8"));
  const before = state();
  work.open();
  await assert.rejects(async () => driver.answer({ 1: "again" }));
  assert.throws(() => driver.apply([1]));
  for (const action of [() => driver.drop("api"), () => driver.land(), () => driver.end({ discard: true }), () => driver.waitForNews()]) await assert.rejects(action, refusal("closed"));
  driver.go();
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  assert.deepEqual(state(), before);
  assert.equal(place.calls.length, 1);
});

test("a driver that is closed during a save starts none of the steps in it", async () => {
  const place = setUp();
  const { driver } = await begin(place, { api: "a", web: "b" });
  const save = fs.renameSync;
  const renaming = mock.method(fs, "renameSync", (from, to) => { save(from, to); if (to.endsWith("chain.json")) driver.close(); });
  try {
    driver.go();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  } finally {
    renaming.mock.restore();
  }
  assert.equal(place.calls.length, 0);
});

test("the hold on a run is released completely, also while it is being renewed", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { driver, runDir } = await begin(setUp(), { api: "a" });
    mock.timers.tick(LOCK_MAX_AGE_MS / 4); // starts a renewal, which takes a moment
    driver.close();
    const locks = () => fs.readdirSync(path.join(runDir, "state", "driver"), { recursive: true }).filter((name) => name.endsWith(".lock") || name.endsWith(".json"));
    for (const until = Date.now() + 5000; locks().length && Date.now() < until;) await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.deepEqual(locks(), []);
  } finally {
    mock.timers.reset();
  }
});

test("starting again while a run is still being paused waits for that, and runs no step twice", async () => {
  const first = gate();
  let editing = 0;
  const place = setUp({ play: { implementor: async ({ call, options, write }) => {
    editing += 1;
    assert.equal(editing, 1, "two workers in one copy");
    if (call.count === 1) await first.pass(options.signal).catch(() => new Promise((resolve) => { setTimeout(resolve, 150); }));
    editing -= 1;
    write("api.txt", "x");
    return result();
  } } });
  const { driver } = await begin(place, { api: "a" });
  driver.go();
  await first.arrived;
  const pausing = driver.pause();
  const going = driver.go();
  assert.equal(driver.pause(), pausing, "it is paused once");
  await going;
  assert.equal(await driver.waitForNews(AbortSignal.timeout(60_000)), "ready");
  assert.equal(place.calls.filter(({ role }) => role === "implementor").length, 2);
});

test("everybody who waits hears a question, and only the last one who gives up pauses the run", async () => {
  const slow = gate();
  const place = setUp({ play: {
    "implementor api": () => result({ status: "stuck", question: "Which port?" }),
    "implementor web": async ({ options, write }) => { await slow.pass(options.signal); write("web.txt", "x"); return result(); },
  } });
  const { driver } = await begin(place, { api: "a", web: "b" });
  const waiting = [driver.waitForNews(), driver.waitForNews()];
  assert.deepEqual(await Promise.all(waiting), ["working", "working"], "it was not started yet");
  driver.go();
  await slow.arrived;
  assert.deepEqual(await Promise.all([driver.waitForNews(), driver.waitForNews()]), ["working", "working"]);
  assert.equal(question(driver).text, "Which port?");
  const impatient = new AbortController();
  const [one, other] = [driver.waitForNews(impatient.signal), driver.waitForNews(AbortSignal.timeout(60_000))];
  impatient.abort();
  await assert.rejects(one, refusal("paused", /goes on/));
  assert.match(driver.status(), /web: work/);
  slow.open();
  assert.equal(await other, "asking");
  driver.answer({ [question(driver).id]: "again" });
  driver.go();
  await assert.rejects(driver.waitForNews(AbortSignal.abort()), refusal("paused", /parts_run continues/));
  assert.match(driver.status(), /nothing runs/);
});

test("a question that came up while nobody waited is heard at the next wait, although other work goes on", async () => {
  const later = gate(), forever = gate();
  const place = setUp({ play: {
    "implementor api": () => result({ status: "stuck", question: "Which port?" }),
    "implementor web": async ({ options }) => { await later.pass(options.signal); return result({ status: "stuck", question: "Which colour?" }); },
    "implementor docs": ({ options }) => forever.pass(options.signal),
  } });
  const { driver } = await begin(place, { api: "a", web: "b", docs: "c" });
  assert.equal(await news(driver), "working");
  later.open();
  for (const until = Date.now() + 10_000; question(driver).text !== "Which colour?" && Date.now() < until;) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(await driver.waitForNews(AbortSignal.timeout(5000)), "working");
  await assert.rejects(driver.waitForNews(AbortSignal.timeout(300)), refusal("paused"), "nothing new after that");
});

test("a part that is dropped while its merge could start stays out, also when the hub stops halfway", async () => {
  const place = setUp();
  const { driver, runDir } = await begin(place, { api: "a", web: "b" });
  const hold = fs.renameSync;
  let isStopping = false;
  const renaming = mock.method(fs, "renameSync", (from, to) => {
    if (isStopping && to.endsWith("run.json")) throw new Error("the hub stopped");
    hold(from, to);
  });
  try {
    isStopping = true;
    await assert.rejects(driver.drop("api"), /stopped/);
    isStopping = false;
    assert.equal(driver.chain.parts.api.phase, "dropped");
    assert.notEqual(readRun(runDir).parts.api.state, "dropped");
    driver.close();
  } finally {
    renaming.mock.restore();
  }
  const next = await RunDriver.open(runDir, place.services);
  drivers.add(next);
  assert.equal(readRun(runDir).parts.api.state, "dropped", "the next hub finishes it");
  assert.equal(await news(next), "ready");
  assert.deepEqual((await next.land()).files.map((file) => file.path), ["web.txt"]);
});

/** Holds a lock of a run as another step would, until the returned function is called. */
async function holdLock(lockDir, folder) {
  const { release } = await takeEditLock({ lockDir, folder, info: { agent: "test" } });
  assert.ok(release);
  return release;
}

test("a part is dropped although another step holds the run at that moment, and nothing builds on it before that", async () => {
  const place = setUp();
  place.services.retryForMs = 300;
  const { driver, runDir } = await begin(place, { api: "a", web: "b" });
  const holdRunFiles = () => holdLock(path.join(runDir, "state", "locks"), path.join(runDir, "state"));
  let release = await holdRunFiles();
  const dropping = driver.drop("api");
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  release();
  await dropping;
  assert.equal(readRun(runDir).parts.api.state, "dropped");

  const other = await begin(place, { api: "a", web: "b" });
  release = await holdLock(path.join(other.runDir, "state", "locks"), path.join(other.runDir, "state"));
  await assert.rejects(other.driver.drop("api"), refusal("busy"));
  release();
  assert.equal(other.driver.chain.parts.api.phase, "dropped");
  assert.equal(await news(other.driver), "ready");
  assert.equal(readRun(other.runDir).parts.api.state, "dropped", "the next step did it");
  assert.deepEqual((await other.driver.land()).files.map((file) => file.path), ["web.txt"]);
});

test("closing while a run is being ended keeps the driver closed, also when the end is refused", async () => {
  const { driver, runDir } = await begin(setUp(), { api: "a" });
  assert.equal(await news(driver), "ready");
  const ending = driver.end({ discard: false });
  await new Promise((resolve) => { setImmediate(resolve); }); // it looks for work that never landed now
  driver.close();
  await assert.rejects(ending, refusal("not_landed"));
  const before = fs.readFileSync(path.join(runDir, "state", "chain.json"), "utf8");
  await assert.rejects(driver.land(), refusal("closed"));
  await driver.go();
  assert.equal(fs.readFileSync(path.join(runDir, "state", "chain.json"), "utf8"), before);
});

test("a run that somebody starts again while it is being ended is stopped first, and goes on when the end is refused", async () => {
  const first = gate();
  const place = setUp({ play: { implementor: async ({ call, options, write }) => {
    write("api.txt", "half");
    if (call.count === 1) await first.pass(options.signal);
    return result();
  } } });
  const { driver } = await begin(place, { api: "a" });
  driver.go();
  await first.arrived;
  const pausing = driver.pause();
  const going = driver.go();
  await assert.rejects(driver.end({ discard: false }), refusal("not_landed"));
  await Promise.all([pausing, going]);
  assert.deepEqual(driver.chain.running, {}, "what was started again was stopped again");
  assert.equal(await news(driver), "ready");
});

test("what a test left behind is put back before the merger starts, so that its edits stay", async () => {
  let release, seen;
  const place = setUp({
    commands: { testCommand: "npm test" },
    play: { merger: ({ write, read, folder }) => {
      seen = [read("app.txt"), fs.existsSync(path.join(folder, "report.xml"))];
      write("app.txt", "from the merger\n");
      return result();
    } },
    test: async ({ folder }) => {
      if (!fs.existsSync(path.join(folder, "api.txt")) || release) return "";
      fs.writeFileSync(path.join(folder, "report.xml"), "junk");
      fs.writeFileSync(path.join(folder, "app.txt"), "junk");
      release = await holdLock(path.join(place.services.context.stateDir, "locks"), folder); // as a program that still works in there
      return "";
    },
  });
  place.services.retryForMs = 200;
  const { driver, merged } = await begin(place, { api: "a" });
  assert.equal(await news(driver), "asking");
  release();
  driver.answer({ [question(driver).id]: "Write app.txt first" });
  assert.equal(await news(driver), "ready");
  assert.deepEqual(seen, ["one\n", false]);
  assert.equal(fs.readFileSync(path.join(merged, "app.txt"), "utf8"), "from the merger\n");
  assert.equal(place.calls.filter((call) => call.role === "auditor" && call.place === "merged").length, 1, "and they are audited");
});

test("a test command that never started does not cost the merger its work", async () => {
  let isBroken = false;
  const place = setUp({
    commands: { testCommand: "npm test" },
    play: { merger: ({ write }) => { write("app.txt", "from the merger\n"); return result(); } },
  });
  const { runCommand } = place.services;
  place.services.runCommand = (...args) => (isBroken ? Promise.reject(new Error("no shell")) : runCommand(...args));
  const { driver } = await begin(place, { api: "a" });
  place.services.ask = ((ask) => (config, agent, options) => { if (options.role === "auditor") isBroken = true; return ask(config, agent, options); })(place.services.ask);
  const retry = await RunDriver.open((driver.close(), driver.runDir), place.services);
  drivers.add(retry);
  assert.equal(await news(retry), "asking");
  assert.match(question(retry).text, /no shell/);
  isBroken = false;
  retry.answer({ [question(retry).id]: "Write app.txt first" });
  assert.equal(await news(retry), "ready");
  assert.equal(fs.readFileSync(path.join(retry.runDir, "merged", "app.txt"), "utf8"), "from the merger\n");
});

test("an installation that failed halfway is repeated, also when the old list of packages is back", async () => {
  const place = setUp({
    files: { "app.txt": "one\n", "package.json": "{}\n", ".gitignore": "node_modules/\n" },
    commands: { prepareCommand: "npm ci", testCommand: "npm test" },
    play: {
      implementor: ({ write }) => { write("package.json", '{"no-such-package":1}\n'); return result(); },
      merger: ({ write }) => { write("package.json", "{}\n"); write("app.txt", "two\n"); return result(); },
    },
    test: ({ folder, command, read }) => {
      const packages = path.join(folder, "node_modules");
      if (command === "npm test") return fs.existsSync(packages) ? "" : "no packages";
      fs.rmSync(packages, { recursive: true, force: true });
      if (/no-such-package/.test(read("package.json"))) return "there is no such package";
      fs.mkdirSync(packages);
      return "";
    },
  });
  const { driver } = await begin(place, { api: "a" });
  assert.equal(await news(driver), "ready");
  assert.deepEqual(place.commands, ["npm ci", "npm test", "npm ci", "npm ci", "npm test"]);
});
