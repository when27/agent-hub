import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { start } from "./change-watcher.js";

function fakeWatcher() {
  let listener = null;
  const calls = [];
  const handle = {
    closed: 0,
    errorHandler: null,
    on(event, handler) {
      if (event === "error") this.errorHandler = handler;
    },
    close() {
      this.closed += 1;
    },
  };
  const watch = (root, options, callback) => {
    calls.push({ root, options });
    listener = callback;
    return handle;
  };
  return {
    watch,
    calls,
    handle,
    emit: (event, filename) => listener?.(event, filename),
    error: () => handle.errorHandler?.(new Error("watch failed")),
  };
}

test("watcher tracks dirty before, during and after scans, null names, .gitignore and ignored paths", async () => {
  const fake = fakeWatcher();
  const watcher = start("/project", { platform: "win32", watch: fake.watch, ignore: rel => rel.toLowerCase().startsWith("local/indexes/") });
  assert.equal(watcher.enabled, true);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].root, "/project");
  assert.deepEqual(fake.calls[0].options, { recursive: true, persistent: false });

  fake.emit("change", "src/a.js");
  assert.equal(await watcher.isClean(), false, "dirty before a scan");
  watcher.markScanStart();
  assert.equal(await watcher.isClean(), true);
  fake.emit("change", "src/a.js");
  assert.equal(await watcher.isClean(), false, "dirty during a scan");
  watcher.markScanStart();
  assert.equal(await watcher.isClean(), true);
  fake.emit("change", "src/a.js");
  assert.equal(await watcher.isClean(), false, "dirty after a scan");

  watcher.markScanStart();
  fake.emit("change", null);
  assert.equal(await watcher.isClean(), false, "null filename counts as a change");

  watcher.markScanStart();
  fake.emit("change", "src\\.gitignore");
  assert.equal(await watcher.isClean(), false, "nested .gitignore counts");

  watcher.markScanStart();
  fake.emit("change", ".");
  assert.equal(await watcher.isClean(), false, "a root dot event counts as a change");
  watcher.markScanStart();
  fake.emit("change", "src/.");
  assert.equal(await watcher.isClean(), false, "a path ending in dot counts as a change");

  watcher.markScanStart();
  assert.equal(await watcher.isClean(), true);
  for (const ignored of [
    ".gitignore.tmp/inside.js",
    "node_modules\\pkg\\index.js",
    ".git\\index",
    ".hidden\\file.js",
    "local/indexes/abc/index.sqlite",
  ]) {
    fake.emit("change", ignored);
    assert.equal(await watcher.isClean(), true, ignored + " should be ignored");
  }
  fake.emit("change", "SRC\\FILE.JS");
  assert.equal(await watcher.isClean(), false, "windows separators and case still detect changes");
  watcher.close();
});

test("watcher ignores an explicit ignore predicate and supports an injected clock backstop", async () => {
  const fake = fakeWatcher();
  let clock = 1000;
  const watcher = start("/project", {
    platform: "win32",
    watch: fake.watch,
    now: () => clock,
    ignore: rel => rel === "generated/out.js" || rel.toLowerCase().startsWith("local/indexes/"),
  });
  watcher.markScanStart();
  fake.emit("change", "generated\\out.js");
  assert.equal(await watcher.isClean(), true);
  fake.emit("change", "LOCAL\\INDEXES\\x\\index.sqlite");
  assert.equal(await watcher.isClean(), true);
  clock = 30999;
  assert.equal(await watcher.isClean(), true, "under 30 seconds stays clean");
  clock = 31000;
  assert.equal(await watcher.isClean(), false, "30 second backstop forces a scan");
  watcher.close();
});

test("watcher markDirty forces a dirty state and is harmless when disabled", async () => {
  const fake = fakeWatcher();
  const watcher = start("/project", { platform: "win32", watch: fake.watch });
  watcher.markScanStart();
  assert.equal(await watcher.isClean(), true);
  watcher.markDirty();
  assert.equal(await watcher.isClean(), false);
  watcher.markScanStart();
  assert.equal(await watcher.isClean(), true);
  watcher.close();
  watcher.markDirty();
  assert.equal(await watcher.isClean(), false);

  const unsupported = start("/project", { platform: "linux", watch: fakeWatcher().watch });
  unsupported.markDirty();
  assert.equal(await unsupported.isClean(), false);
});

test("watcher disables on errors, unsupported platforms and close releases the handle", async () => {
  const unsupported = fakeWatcher();
  const disabled = start("/project", { platform: "linux", watch: unsupported.watch });
  assert.equal(disabled.enabled, false);
  assert.equal(unsupported.calls.length, 0);
  assert.equal(await disabled.isClean(), false);

  const onMac = fakeWatcher();
  const macDisabled = start("/project", { platform: "darwin", watch: onMac.watch });
  assert.equal(macDisabled.enabled, false);
  assert.equal(onMac.calls.length, 0);
  assert.equal(await macDisabled.isClean(), false);

  const fake = fakeWatcher();
  const watcher = start("/project", { platform: "win32", watch: fake.watch });
  watcher.markScanStart();
  fake.error();
  assert.equal(watcher.enabled, false);
  assert.equal(fake.handle.closed, 1);
  assert.equal(await watcher.isClean(), false);
  watcher.close();
  assert.equal(fake.handle.closed, 1);

  const throws = fakeWatcher();
  const thrown = start("/project", {
    platform: "win32",
    watch: () => {
      throw new Error("no watch");
    },
  });
  assert.equal(thrown.enabled, false);
  assert.equal(await thrown.isClean(), false);

  const normal = fakeWatcher();
  const closed = start("/project", { platform: "win32", watch: normal.watch });
  closed.markScanStart();
  assert.equal(await closed.isClean(), true);
  closed.close();
  assert.equal(closed.enabled, false);
  assert.equal(normal.handle.closed, 1);
  assert.equal(await closed.isClean(), false);
  normal.emit("change", "src/a.js");
  assert.equal(await closed.isClean(), false);
});

test("a folder event counts only when the folder itself changed since the last scan", async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-watch-folder-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const folder = path.join(dir, "src");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "a.js"), "export const a = 1;\n");
  const longAgo = new Date(Date.now() - 3600000);
  fs.utimesSync(folder, longAgo, longAgo); // an access time that was never updated, as Windows can be set to
  const fake = fakeWatcher();
  const watcher = start(dir, { platform: "win32", watch: fake.watch });
  t.after(() => watcher.close());
  const pause = () => new Promise(resolve => setTimeout(resolve, 100));

  fake.emit("change", "src");
  watcher.markScanStart();
  assert.equal(await watcher.isClean(), true);
  fake.emit("change", "src");
  assert.equal(await watcher.isClean(), false, "a folder changed right before the scan is checked again");

  await pause();
  watcher.markScanStart();
  fake.emit("change", "src");
  assert.equal(await watcher.isClean(), true, "reading a folder is no change");
  fake.emit("change", "src\\a.js");
  assert.equal(await watcher.isClean(), false, "a file event always counts");
  watcher.markScanStart();
  fake.emit("rename", "src");
  assert.equal(await watcher.isClean(), false, "a folder rename always counts");
  watcher.markScanStart();
  fake.emit("change", "gone");
  assert.equal(await watcher.isClean(), false, "a folder that is gone counts");

  watcher.markScanStart();
  await pause();
  fs.utimesSync(folder, new Date(Date.now() + 3600000), longAgo); // changed, and read again since
  fake.emit("change", "src");
  assert.equal(await watcher.isClean(), false, "a changed folder counts, also when it was read after the change");
});

test("real filesystem watcher sees a new file and close releases it", {
  skip: process.platform !== "win32",
}, async t => {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), "hub-watch-"));
  const dir = fs.realpathSync.native(raw);
  t.after(() => fs.rmSync(raw, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const watcher = start(dir);
  t.after(() => watcher.close());
  const waitFor = async (check, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await check()) return;
      if (Date.now() >= deadline) throw new Error("timed out waiting for watcher");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  watcher.markScanStart();
  await waitFor(() => watcher.isClean(), 3000);
  fs.writeFileSync(path.join(dir, "changed.js"), "export const changed = 1;\n");
  await waitFor(async () => !(await watcher.isClean()), 3000);
  watcher.close();
  assert.equal(watcher.enabled, false);
  assert.equal(await watcher.isClean(), false);
});
