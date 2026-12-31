import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { windowPaths } from "./protocol.js";
import { closeWindowLog, openWindowLog, readWindowGraphics } from "./window-log.js";

function stateFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), "hub-window-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function say(dir, text) {
  const fd = openWindowLog(dir);
  writeSync(fd, text);
  closeWindowLog(fd);
}

test("the log names the card that draws the window, and what failed before it", (t) => {
  const dir = stateFolder(t);
  assert.equal(readWindowGraphics(dir), undefined, "no window has run");
  say(dir, "graphics failed with Backends(DX12): no graphics card for this interface\r\ngraphics: Test Card through Vulkan, driver 1.2\r\n");
  assert.deepEqual(readWindowGraphics(dir), {
    drawnBy: "Test Card through Vulkan, driver 1.2",
    failures: ["Backends(DX12): no graphics card for this interface"],
  });
});

test("every window starts an empty log", (t) => {
  const dir = stateFolder(t);
  say(dir, "graphics: Old Card through Vulkan, driver 1\n");
  say(dir, "");
  assert.equal(readWindowGraphics(dir), undefined);
});

test("text from a driver can't bring control characters or endless lines", (t) => {
  const dir = stateFolder(t);
  say(dir, `graphics: Card\u001b[31m\u202e ${"x".repeat(5000)}\n`);
  const { drawnBy } = readWindowGraphics(dir);
  assert.doesNotMatch(drawnBy, /\p{C}/u);
  assert.ok(drawnBy.length <= 300);
});

test("a folder that can't be written leaves the window without a log", (t) => {
  const dir = stateFolder(t);
  mkdirSync(join(dir, "run"));
  writeFileSync(join(dir, "run", "harness-hub"), "a file where the folder belongs");
  assert.equal(openWindowLog(dir), undefined);
  assert.doesNotThrow(() => closeWindowLog(undefined));
  assert.equal(existsSync(windowPaths(dir).log), false);
});

test("openWindowLog replaces an existing link instead of writing to its target", (t) => {
  const dir = stateFolder(t);
  const log = windowPaths(dir).log;
  mkdirSync(dirname(log), { recursive: true });
  const target = join(dir, "target.txt");
  writeFileSync(target, "old target");
  try {
    symlinkSync(target, log, "file");
  } catch {
    t.skip("this system does not allow creating links");
    return;
  }
  const fd = openWindowLog(dir);
  assert.equal(typeof fd, "number");
  writeSync(fd, "graphics: Test Card through Vulkan, driver 1.2\n");
  closeWindowLog(fd);
  assert.equal(readFileSync(target, "utf8"), "old target");
  assert.equal(lstatSync(log).isSymbolicLink(), false);
  assert.equal(readFileSync(log, "utf8"), "graphics: Test Card through Vulkan, driver 1.2\n");
});

test("readWindowGraphics ignores a folder and only reads the start of a huge log", (t) => {
  const folderDir = stateFolder(t);
  mkdirSync(windowPaths(folderDir).log, { recursive: true });
  assert.equal(readWindowGraphics(folderDir), undefined);

  const dir = stateFolder(t);
  const log = windowPaths(dir).log;
  mkdirSync(dirname(log), { recursive: true });
  const content = "graphics: Early Card through Vulkan, driver 1\n" +
    "x".repeat(70_000) + "\ngraphics: Late Card through Vulkan, driver 2\n";
  writeFileSync(log, content);
  assert.deepEqual(readWindowGraphics(dir), {
    drawnBy: "Early Card through Vulkan, driver 1",
    failures: [],
  });
});
