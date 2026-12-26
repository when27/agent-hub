import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { listWindowsProcesses, remainsOf } from "./helper-remains.js";
import { isAlive } from "./locks.js";
import { processStartTime } from "./updater/process-start.js";

const source = (name) => JSON.stringify(pathToFileURL(fileURLToPath(new URL(name, import.meta.url))).href);

async function waitFor(check, what, ms = 40_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Waited too long for ${what}.`);
}

/** A process that starts a helper the way the hub does: behind an npm shim on Windows, and with a program of its own. */
async function startHub(t) {
  const folder = mkdtempSync(join(tmpdir(), "hub-guard-"));
  const pidFile = join(folder, "pids.json");
  writeFileSync(join(folder, "helper.cjs"), `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));
    process.stdin.resume();
    setInterval(() => {}, 1000);`);
  const isWindows = process.platform === "win32";
  const command = join(folder, isWindows ? "helper.cmd" : "helper");
  writeFileSync(command, isWindows ? '@echo off\r\nnode "%~dp0helper.cjs"\r\n' : '#!/bin/sh\nexec node "$(dirname "$0")/helper.cjs"\n', { mode: 0o755 });
  writeFileSync(join(folder, "hub.mjs"), `
    import { spawn } from "node:child_process";
    import { trackChild, killAllChildren } from ${source("./workers.js")};
    import { guardPid } from ${source("./helper-guard.js")};
    const child = spawn(${JSON.stringify(isWindows ? `"${command}"` : command)}, {
      shell: ${isWindows}, windowsHide: true, stdio: ["pipe", "ignore", "ignore"], detached: ${!isWindows},
    });
    trackChild(child);
    const timer = setInterval(() => {
      if (!guardPid()) return;
      clearInterval(timer);
      console.log(guardPid());
    }, 20);
    process.stdin.once("data", () => killAllChildren());
    child.on("exit", () => setTimeout(() => console.log("guard " + guardPid()), 100));`);
  const hub = spawn(process.execPath, [join(folder, "hub.mjs")], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  let printed = "";
  hub.stdout.setEncoding("utf8").on("data", (text) => { printed += text; });
  const pids = [];
  t.after(async () => {
    hub.kill("SIGKILL");
    for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    rmSync(folder, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const guard = Number(await waitFor(() => printed.split("\n")[0], "the guard"));
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("]"), "the helper");
  pids.push(...JSON.parse(readFileSync(pidFile, "utf8")));
  return { hub, guard, pids, printed: () => printed };
}

test("a killed hub takes its helper and everything below it along", async (t) => {
  const { hub, guard, pids } = await startHub(t);
  assert.ok(pids.every(isAlive) && isAlive(guard));
  hub.kill("SIGKILL");
  await waitFor(() => !pids.some(isAlive), "the helper to stop", 380_000); // three attempts at the list of programs, at worst
  await waitFor(() => !isAlive(guard), "the guard to end");
});

test("the guard ends with the last helper and leaves other programs alone", async (t) => {
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => other.kill("SIGKILL"));
  const { hub, guard, pids, printed } = await startHub(t);
  hub.stdin.write("stop\n");
  await waitFor(() => !pids.some(isAlive) && !isAlive(guard), "the helper and the guard to end");
  await waitFor(() => printed().includes("guard undefined"), "the hub to forget the guard");
  assert.ok(isAlive(other.pid) && isAlive(hub.pid));
});

test("only a whole list of programs counts, and it is asked for three times", () => {
  const cut = { status: null, stdout: "4 0 1700000000000\r\n100 4 17000", error: new Error("ETIMEDOUT") };
  const failed = { status: 1, stdout: "4 0 1700000000000\r\n" };
  const whole = { status: 0, stdout: "4 0 1700000000000\r\n\r\n100 4 1700000000500\r\n" };
  const rows = [{ pid: 4, parent: 0, startedAt: 1_700_000_000_000 }, { pid: 100, parent: 4, startedAt: 1_700_000_000_500 }];
  const list = (...answers) => {
    let asked = 0;
    return { found: listWindowsProcesses(() => answers[asked++]), asked };
  };
  assert.deepEqual(list(whole), { found: rows, asked: 1 });
  assert.deepEqual(list(cut, failed, whole), { found: rows, asked: 3 });
  assert.deepEqual(list(cut, { status: 0, stdout: "" }, { status: null, stdout: null, error: new Error("ENOENT") }), { found: [], asked: 3 });
});

test("the list of programs and the start time also work where Windows allows only signed programs", { skip: process.platform !== "win32" }, () => {
  const restricted = (command, args, options) => {
    const script = args.at(-1);
    return spawnSync(command, [...args.slice(0, -1), `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ${script}`], options);
  };
  const own = listWindowsProcesses(restricted).find(({ pid }) => pid === process.pid);
  assert.equal(own?.parent, process.ppid);
  assert.ok(Math.abs(own.startedAt - (Date.now() - process.uptime() * 1000)) < 5000, String(own.startedAt));
  const run = (command, args) => restricted(command, args, { encoding: "utf8", windowsHide: true }).stdout;
  assert.equal(processStartTime(process.pid, { run }), String(own.startedAt));
});

test("what is left of a helper is found by parent and time, also when its process id is in use again", () => {
  const now = 1_800_000_000_000;
  const row = (pid, parent, startedAt) => ({ pid, parent, startedAt });
  const helpers = new Map([[100, now]]);
  const goneAt = now + 60_000;
  assert.deepEqual(remainsOf(helpers, [row(100, 1, now - 40), row(101, 100, now + 60)], goneAt), [100], "still there: its tree goes with it");
  assert.deepEqual(remainsOf(helpers, [row(101, 100, now + 60), row(102, 101, now + 90), row(7, 1, now)], goneAt), [101], "only the shell is gone");
  assert.deepEqual(remainsOf(helpers, [row(101, 100, now - 3_600_000)], goneAt), [], "a child of an older program with that id");
  assert.deepEqual(remainsOf(helpers, [row(100, 1, now + 3_600_000), row(101, 100, now + 60), row(103, 100, now + 3_600_100)], goneAt), [101],
    "the id belongs to a new program, whose children stay");
  assert.deepEqual(remainsOf(helpers, [row(100, 1, now + 5000)], goneAt), [], "a new program got the id soon after");
  assert.deepEqual(remainsOf(new Map([[100, now]]), [row(100, 1, now + 500)], now + 100), [], "a new program got it once the hub was gone");
  assert.deepEqual(remainsOf(helpers, [row(103, 100, goneAt + 1)], goneAt), [], "a child of a new program that has ended as well");
  assert.deepEqual(remainsOf(new Map(), [row(101, 100, now)], goneAt), []);
});
