import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesPattern, patternError, watchFiles } from "./files.js";

function createTimers() {
  let clock = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: clock + Math.max(0, ms) });
      return { cancel() { timers.delete(id); } };
    },
    advance(ms) {
      const target = clock + ms;
      for (;;) {
        let next;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
        }
        if (!next) break;
        timers.delete(next.id);
        clock = next.timer.at;
        next.timer.fn();
      }
      clock = target;
    },
    get size() {
      return timers.size;
    },
  };
}

function makeFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-trigger-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}

test("glob patterns handle files, directories, wildcards and dot segments", () => {
  const cases = [
    ["src/**/*.js", "src/a.js", true],
    ["src/**/*.js", "src/x/y/a.js", true],
    ["src/**/*.js", "src/x/y/a.ts", false],
    ["src/**/*.js", "other/a.js", false],
    ["docs/*.md", "docs/a.md", true],
    ["docs/*.md", "docs/sub/a.md", false],
    ["?.js", "a.js", true],
    ["?.js", "ab.js", false],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["**/*.js", "x.js", true],
    ["**/*.js", "node_modules/x.js", true],
    ["a/**", "a/x/y", true],
    ["a/**", "a", false],
    ["src\\**\\*.js", "src\\a.js", true],
    ["src/**/*.js", "../outside/a.js", false],
    ["../**/*.js", "a.js", false],
    ["/abs/**/*.js", "a.js", false],
    ["C:/abs/**/*.js", "a.js", false],
    ["src//*.js", "src/a.js", false],
    ["", "a.js", false],
  ];
  for (const [pattern, relative, expected] of cases) {
    assert.equal(matchesPattern(pattern, relative), expected, `${pattern} vs ${relative}`);
  }
  assert.match(patternError("../*.js"), /relative/);
  assert.match(patternError("/tmp/*.js"), /relative/);
  assert.equal(patternError("src/**/*.js"), undefined);
});

test("attack patterns finish quickly without backtracking", () => {
  const pattern = "**/".repeat(80) + "a".repeat(200) + "*z";
  const path = "a/".repeat(1500) + "a".repeat(500) + "y";
  const started = performance.now();
  for (let round = 0; round < 20; round += 1) {
    assert.equal(matchesPattern(pattern, path), false);
    assert.equal(matchesPattern("*".repeat(400) + "z", "a".repeat(4000) + "/b"), false);
  }
  assert.ok(performance.now() - started < 1000, "pattern matching must stay linear");
});

test("watcher collects changed, renamed and deleted files after a quiet settle", (t) => {
  const dir = makeFolder(t);
  const timers = createTimers();
  let handle;
  const watch = (folder, options, listener) => {
    handle = new EventEmitter();
    handle.close = () => { handle.closed = true; };
    handle.listener = listener;
    return handle;
  };
  const calls = [];
  const watcher = watchFiles({
    folder: dir,
    patterns: ["src/**/*.js", "docs/*.md"],
    settleMs: 100,
    onChange: (paths, total) => calls.push({ paths, total }),
    watch,
    setTimer: timers.setTimer,
    onError: (error) => { throw error; },
  });
  handle.listener("change", "src/a.js");
  timers.advance(50);
  handle.listener("rename", "src/deleted.js");
  handle.listener("rename", "src/old.js");
  handle.listener("change", "src/new.js");
  handle.listener("change", "src/ignored.txt");
  handle.listener("change", "docs/readme.md");
  assert.equal(calls.length, 0, "quiet timer reset by later events");
  timers.advance(99);
  assert.equal(calls.length, 0);
  timers.advance(1);
  assert.deepEqual(calls, [{ paths: ["docs/readme.md", "src/a.js", "src/deleted.js", "src/new.js", "src/old.js"], total: 5 }]);
  assert.equal(timers.size, 0);
  watcher.close();
  assert.equal(handle.closed, true);
});

test("hidden, blocked, outside and null events never count, and reports cap at 50", (t) => {
  const dir = makeFolder(t);
  const timers = createTimers();
  let listener;
  let handle;
  const calls2 = [];
  const watcher2 = watchFiles({
    folder: dir,
    patterns: ["**/*.js"],
    settleMs: 10,
    onChange: (paths, total) => calls2.push({ paths, total }),
    watch: (folder, options, callback) => {
      listener = callback;
      handle = new EventEmitter();
      handle.close = () => {};
      return handle;
    },
    setTimer: timers.setTimer,
  });
  for (const ignored of [
    ".git/config.js", ".hidden/a.js", "node_modules/a.js", "dist/a.js", "build/a.js", "vendor/a.js",
    "../outside.js", "C:/outside.js", "/outside.js", null, "", ".",
  ]) {
    listener("change", ignored);
  }
  timers.advance(500);
  assert.equal(calls2.length, 0);
  for (let index = 59; index >= 0; index -= 1) listener("change", `src/f${String(index).padStart(2, "0")}.js`);
  timers.advance(10);
  assert.equal(calls2.length, 1);
  assert.equal(calls2[0].total, 60);
  assert.equal(calls2[0].paths.length, 50);
  assert.equal(calls2[0].paths[0], "src/f00.js");
  assert.equal(calls2[0].paths[49], "src/f49.js");
  watcher2.close();
  assert.equal(timers.size, 0);
});

test("a report is flushed after at most ten settle periods even when events keep arriving", (t) => {
  const dir = makeFolder(t);
  const timers = createTimers();
  let listener;
  const calls = [];
  const watcher = watchFiles({
    folder: dir,
    patterns: ["**/*.js"],
    settleMs: 100,
    onChange: (paths, total) => calls.push({ paths, total }),
    watch: (folder, options, callback) => {
      listener = callback;
      return { close() {} };
    },
    setTimer: timers.setTimer,
  });
  listener("change", "f0.js");
  for (let index = 1; index < 10; index += 1) {
    timers.advance(99);
    listener("change", `f${index}.js`);
  }
  timers.advance(99);
  listener("change", "f10.js");
  assert.equal(calls.length, 0);
  timers.advance(9);
  assert.equal(calls.length, 0, "the quiet timer has not expired yet");
  timers.advance(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].total, 11);
  watcher.close();
});

test("a failing watcher reports the error and retries with growing delays", (t) => {
  const dir = makeFolder(t);
  const timers = createTimers();
  const errors = [];
  let attempts = 0;
  const delays = [];
  let handle;
  const watcher = watchFiles({
    folder: dir,
    patterns: ["**/*.js"],
    settleMs: 100,
    onChange: () => {},
    watch: (folder, options, listener) => {
      attempts += 1;
      if (attempts === 1) throw new Error("first failure");
      if (attempts === 2) {
        const broken = new EventEmitter();
        broken.close = () => {};
        broken.listener = listener;
        handle = broken;
        return broken;
      }
      handle = new EventEmitter();
      handle.close = () => {};
      handle.listener = listener;
      return handle;
    },
    setTimer: (fn, ms) => {
      delays.push(ms);
      return timers.setTimer(fn, ms);
    },
    onError: (error) => errors.push(error.message),
  });
  assert.equal(attempts, 1);
  assert.deepEqual(errors, ["first failure"]);
  timers.advance(1000);
  assert.equal(attempts, 2);
  handle.emit("error", new Error("second failure"));
  assert.deepEqual(errors, ["first failure", "second failure"]);
  timers.advance(2000);
  assert.equal(attempts, 3);
  assert.deepEqual(delays.slice(0, 2), [1000, 2000]);
  watcher.close();
});

test("close cancels pending reports and ignores later events", (t) => {
  const dir = makeFolder(t);
  const timers = createTimers();
  let listener;
  const calls = [];
  const watcher = watchFiles({
    folder: dir,
    patterns: ["**/*.js"],
    settleMs: 100,
    onChange: (paths, total) => calls.push({ paths, total }),
    watch: (folder, options, callback) => {
      listener = callback;
      return { close() {} };
    },
    setTimer: timers.setTimer,
  });
  listener("change", "a.js");
  watcher.close();
  listener("change", "b.js");
  timers.advance(2000);
  assert.equal(calls.length, 0);
  assert.equal(timers.size, 0);
});
