import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { isAlive } from "./locks.js";
import { runSupervised } from "./supervised-process.js";

let base;
before(() => { base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "supervised process "))); });
after(() => { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

function pidIn(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return /^\d+$/.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}

async function waitFor(condition, what) {
  for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((resolve) => { setTimeout(resolve, 20); })) {
    const value = condition();
    if (value) return value;
  }
  throw new Error(`Waited too long for ${what}.`);
}

/** A program that ends at once after starting a child that keeps the output pipe and ends by itself later. */
function leaver(name) {
  const cwd = path.join(base, name);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, "leaver.mjs"), `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const child = spawn(process.execPath, ["carrier.mjs", String(process.pid)], {
      stdio: "inherit",
      detached: process.platform === "win32",
    });
    fs.writeFileSync("child.pid", String(child.pid));
    child.unref();
    process.exit(0);
  `);
  fs.writeFileSync(path.join(cwd, "carrier.mjs"), `
    const parent = Number(process.argv[2]);
    const timer = setInterval(() => {
      try { process.kill(parent, 0); } catch {
        clearInterval(timer);
        console.log("orphan");
        setTimeout(() => process.exit(0), 3000);
      }
    }, 20);
  `);
  return cwd;
}

test("a program that ends by itself leaves nothing behind", async () => {
  const result = await runSupervised(process.execPath, ["-e", "process.exit(0)"], {
    cwd: base, timeoutMs: 60_000, onText: () => {},
  });
  assert.deepEqual(result, { exitCode: 0, stopped: null, leftBehind: false, mayStillRun: false });
});

test("cancelling after the program ended but its child still holds the output reports what was left behind", async (t) => {
  const cwd = leaver("cancelled");
  const stop = new AbortController();
  let output = "";
  const running = runSupervised(process.execPath, ["leaver.mjs"], {
    cwd, signal: stop.signal, timeoutMs: 60_000, onText: (_stream, text) => { output += text; },
  });
  const childPid = await waitFor(() => pidIn(path.join(cwd, "child.pid")), "the child to start");
  t.after(() => waitFor(() => !isAlive(childPid), "the leftover child to end")); // before its folder is deleted
  await waitFor(() => output.includes("orphan"), "the child to notice its parent ended");
  stop.abort();
  const result = await running;
  assert.deepEqual([result.exitCode, result.stopped, result.leftBehind], [null, "cancelled", true]);
  if (process.platform !== "win32") assert.equal(result.mayStillRun, false); // on Windows it depends on the native files
});
