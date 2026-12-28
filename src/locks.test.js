import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { canonical, overlaps, takeEditLock, takeSlot, withMutex } from "./locks.js";

function dirs(t) {
  const root = mkdtempSync(join(tmpdir(), "hub-locks-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, lockDir: join(root, "locks"), slotDir: join(root, "run") };
}

// A pid that certainly belonged to a process that has exited.
function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

const hoursAgo = (path, h) => {
  const then = new Date(Date.now() - h * 3600 * 1000);
  utimesSync(path, then, then);
};

test("folder overlap covers parents and children, not neighbours with a shared prefix", () => {
  const base = join(tmpdir(), "proj");
  assert.ok(overlaps(base, base));
  assert.ok(overlaps(base, join(base, "src")));
  assert.ok(overlaps(join(base, "src"), base));
  assert.ok(!overlaps(base, base + "-other"));
  assert.ok(!overlaps(join(base, "a"), join(base, "b")));
  if (process.platform === "win32") assert.ok(overlaps(base.toUpperCase(), base));
});

test("Windows long-path prefixes are dropped", { skip: process.platform !== "win32" }, () => {
  const plain = canonical(tmpdir());
  assert.equal(canonical("\\\\?\\" + plain), plain);
  assert.ok(overlaps("\\\\?\\" + join(plain, "deep"), plain));
});

test("the mutex never has two holders, even within one process", async t => {
  const { lockDir } = dirs(t);
  let inside = 0, most = 0;
  await Promise.all(Array.from({ length: 15 }, () => withMutex(lockDir, async () => {
    inside++;
    most = Math.max(most, inside);
    await delay(5);
    inside--;
  })));
  assert.equal(most, 1);
  assert.ok(!existsSync(join(lockDir, "hub.mutex")));
});

test("a mutex left by a dead hub is broken at once", async t => {
  const { lockDir } = dirs(t);
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "hub.mutex"), `${deadPid()}:gone`);
  const started = Date.now();
  assert.equal(await withMutex(lockDir, () => "ok"), "ok");
  assert.ok(Date.now() - started < 2000);
});

/** The first attempt to remove `path` finds it busy, as when a scanner reads it. Returns how often it was tried. */
function busyOnce(t, path) {
  const realRm = fs.rmSync;
  const tried = { count: 0 };
  t.mock.method(fs, "rmSync", (target, options) => {
    if (target === path && ++tried.count === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return realRm(target, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return tried;
}

test("a busy mutex file that another hub takes over meanwhile is left to that hub", async t => {
  const { lockDir } = dirs(t);
  const path = join(lockDir, "hub.mutex");
  const tried = busyOnce(t, path);
  assert.equal(await withMutex(lockDir, () => "ok"), "ok");
  writeFileSync(path, "someone-else");
  await delay(700); // longer than the first wait of the old and the new code
  assert.equal(tried.count, 1);
  assert.equal(readFileSync(path, "utf8"), "someone-else");
});

test("a busy mutex file neither breaks the result nor stays behind", async t => {
  const { lockDir } = dirs(t);
  const path = join(lockDir, "hub.mutex");
  busyOnce(t, path);
  assert.equal(await withMutex(lockDir, () => "ok"), "ok");
  const deadline = Date.now() + 4000;
  while (existsSync(path) && Date.now() < deadline) await delay(20);
  assert.equal(existsSync(path), false, "the mutex was left behind");
});

test("a holder only removes the mutex if it is still its own", async t => {
  const { lockDir } = dirs(t);
  const path = join(lockDir, "hub.mutex");
  await withMutex(lockDir, () => writeFileSync(path, "someone-else"));
  assert.equal(readFileSync(path, "utf8"), "someone-else");
});

test("in-flight slots stop at the cap and free up on release", async t => {
  const { lockDir, slotDir } = dirs(t);
  const take = id => takeSlot({ lockDir, slotDir, max: 2, callId: id, info: {} });
  const a = await take("a"), b = await take("b"), c = await take("c");
  assert.ok(a.release && b.release);
  assert.equal(c.release, undefined);
  assert.equal(c.running, 2);
  a.release();
  assert.ok((await take("d")).release);
});

test("counting slots leaves other files in the folder alone", async t => {
  const { lockDir, slotDir } = dirs(t);
  mkdirSync(slotDir, { recursive: true });
  for (const name of ["pipeline-roots.json", ".run.mutex"]) writeFileSync(join(slotDir, name), "[]");
  assert.ok((await takeSlot({ lockDir, slotDir, max: 1, callId: "a", info: {} })).release);
  assert.deepEqual(readdirSync(slotDir).sort(), [".run.mutex", `${process.pid}-a.json`, "pipeline-roots.json"].sort());
});

test("slots of a dead hub, or older than any call can run, do not count", async t => {
  const { lockDir, slotDir } = dirs(t);
  mkdirSync(slotDir, { recursive: true });
  writeFileSync(join(slotDir, `${deadPid()}-old.json`), "{}");
  const reused = join(slotDir, `${process.pid}-ancient.json`); // a live pid, as after Windows pid reuse
  writeFileSync(reused, "{}");
  hoursAgo(reused, 3);
  assert.ok((await takeSlot({ lockDir, slotDir, max: 1, callId: "new", info: {} })).release);
});

test("hubs racing for the last slots cannot overshoot the cap", async t => {
  const { lockDir, slotDir } = dirs(t);
  const url = pathToFileURL(join(import.meta.dirname, "locks.js")).href;
  const script = `
    const { takeSlot } = await import(${JSON.stringify(url)});
    const r = await takeSlot({ lockDir: ${JSON.stringify(lockDir)}, slotDir: ${JSON.stringify(slotDir)}, max: 2, callId: "c" + process.pid, info: {} });
    console.log(r.release ? "in" : "out");
    setTimeout(() => {}, 1500); // hold the slot while the others try
  `;
  const runs = Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
    let out = "";
    child.stdout.on("data", d => (out += d));
    child.on("error", reject);
    child.on("close", () => resolve(out.trim()));
  }));
  const results = await Promise.all(runs);
  assert.equal(results.filter(r => r === "in").length, 2, results.join(","));
  assert.equal(results.filter(r => r === "out").length, 6);
});

test("one editor per folder tree; neighbours and released locks are fine", async t => {
  const { root, lockDir } = dirs(t);
  const repo = join(root, "repo");
  const take = (folder, inheritedTokens) => takeEditLock({ lockDir, folder, info: { caller: "claude", agent: "codex" }, inheritedTokens });
  const first = await take(repo);
  assert.ok(first.release);
  for (const folder of [repo, join(repo, "src"), root]) {
    const blocked = await take(folder);
    assert.equal(blocked.release, undefined, folder);
    assert.equal(blocked.holder.agent, "codex");
  }
  assert.ok((await take(join(root, "repo-two"))).release);
  first.release();
  assert.ok((await take(repo)).release);
});

test("helpers below a lock holder may edit; their siblings still exclude each other", async t => {
  const { root, lockDir } = dirs(t);
  const repo = join(root, "repo");
  const take = (inheritedTokens) => takeEditLock({ lockDir, folder: repo, info: {}, inheritedTokens });
  const grandparent = await take();
  const parent = await take([grandparent.token]);
  assert.ok(parent.release, "child of the holder");
  const grandchild = await take([grandparent.token, parent.token]);
  assert.ok(grandchild.release, "grandchild sees both ancestors");
  assert.equal((await take([grandparent.token, parent.token])).release, undefined, "second grandchild while the first edits");
  assert.equal((await take(["someone-else"])).release, undefined, "unrelated token");
});

test("a persistent worker can keep one token across turns", async t => {
  const { root, lockDir } = dirs(t);
  const turn = () => takeEditLock({ lockDir, folder: join(root, "repo"), info: {}, token: "worker-token" });
  const one = await turn();
  assert.equal(one.token, "worker-token");
  one.release();
  assert.equal((await turn()).token, "worker-token");
});

test("dead, ancient and broken locks of dead hubs are cleared; unreadable live ones count as held", async t => {
  const { root, lockDir } = dirs(t);
  const repo = join(root, "repo");
  const editDir = join(lockDir, "edits");
  mkdirSync(editDir, { recursive: true });
  writeFileSync(join(editDir, `${deadPid()}-dead.json`), JSON.stringify({ pid: 1, token: "x", folder: repo }));
  writeFileSync(join(editDir, `${deadPid()}-broken.json`), "{");
  const ancient = join(editDir, `${process.pid}-ancient.json`);
  writeFileSync(ancient, JSON.stringify({ pid: process.pid, token: "y", folder: repo }));
  hoursAgo(ancient, 3);
  const lock = await takeEditLock({ lockDir, folder: repo, info: {} });
  assert.ok(lock.release);
  assert.equal(readdirSync(editDir).length, 1);
  lock.release();

  writeFileSync(join(editDir, `${process.pid}-unreadable.json`), "{");
  assert.equal((await takeEditLock({ lockDir, folder: repo, info: {} })).release, undefined);
});
