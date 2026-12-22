import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { EventEmitter } from "node:events";
import { join, resolve, win32 } from "node:path";
import {
  DEFAULT_RUNTIME_MODE,
  RUNTIME_MODES,
  isRuntimeMode,
  normalizeRuntimeMode,
  readRuntimeMode,
  runtimeModePath,
  writeRuntimeMode,
} from "../runtime-mode.js";

const { manage, actions } = await import("./manager.js");

function tempDir(t, prefix = "hub-runtime-") {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("runtime mode reads and writes sanitized auto, js and rust values", (t) => {
  const state = tempDir(t);
  const file = runtimeModePath(state);
  assert.equal(file, join(resolve(state), "local", "runtime-mode.json"));
  assert.deepEqual(RUNTIME_MODES, ["auto", "js", "rust"]);
  assert.equal(isRuntimeMode("js"), true);
  assert.equal(isRuntimeMode("native"), false);
  assert.equal(isRuntimeMode(null), false);
  assert.equal(normalizeRuntimeMode("bogus"), DEFAULT_RUNTIME_MODE);
  assert.equal(readRuntimeMode(state), "auto");

  for (const mode of ["js", "rust", "auto"]) {
    assert.equal(writeRuntimeMode(state, mode), mode);
    assert.equal(readRuntimeMode(state), mode);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mode });
    assert.deepEqual(fs.readdirSync(join(state, "local")), ["runtime-mode.json"]);
  }

  assert.throws(() => writeRuntimeMode(state, "native"), /Use auto, js or rust/);
  assert.throws(() => writeRuntimeMode(state, undefined), /Use auto, js or rust/);
  assert.equal(readRuntimeMode(state), "auto");
  assert.equal(fs.existsSync(file + ".tmp"), false);

  // The one-argument form uses AGENT_HUB_STATE_DIR or the hub root.
  const configured = tempDir(t);
  const saved = process.env.AGENT_HUB_STATE_DIR;
  try {
    process.env.AGENT_HUB_STATE_DIR = configured;
    assert.equal(runtimeModePath(), join(resolve(configured), "local", "runtime-mode.json"));
    assert.equal(writeRuntimeMode("rust"), "rust");
    assert.equal(readRuntimeMode(), "rust");
  } finally {
    if (saved === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = saved;
  }
});

test("runtime mode never throws on invalid or unreadable files and treats invalid values as auto", (t) => {
  const state = tempDir(t);
  const file = runtimeModePath(state);
  fs.mkdirSync(join(state, "local"), { recursive: true });
  for (const text of ["{", "null", "[]", "42", '{"mode":"native"}', '{"mode":7}', "{}"]) {
    fs.writeFileSync(file, text);
    assert.equal(readRuntimeMode(state), "auto", text);
  }
  fs.writeFileSync(file, JSON.stringify({ mode: "js", extra: true }));
  assert.equal(readRuntimeMode(state), "js");
  fs.writeFileSync(file, JSON.stringify("rust"));
  assert.equal(readRuntimeMode(state), "rust");
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(readRuntimeMode(state), "auto");
  assert.equal(readRuntimeMode(join(state, "missing")), "auto");
});

test("manager variant action persists the mode, reports restart guidance and previews safely", async (t) => {
  const home = tempDir(t, "hub-variant-home-");
  const stateBase = tempDir(t, "hub-variant-state-");
  const run = (action, args = {}) =>
    manage({
      action,
      home,
      env: {},
      stateBase,
      local: true,
      commandExists: () => false,
      ...args,
    });
  assert.ok(actions.includes("variant"));
  assert.ok(actions.includes("terminal"));

  const saved = await run("variant", { setting: "js" });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, "variant");
  assert.equal(saved[0].status, "info");
  assert.equal(saved[0].mode, "js");
  assert.equal(saved[0].restartRequired, true);
  assert.match(saved[0].message, /JavaScript/);
  assert.match(saved[0].message, /Restart open agent apps and the Harness Hub window/);
  assert.equal(readRuntimeMode(stateBase), "js");

  const same = await run("variant", { setting: "js" });
  assert.equal(same[0].restartRequired, false);
  assert.match(same[0].message, /already/);

  const planned = await run("variant", { setting: "rust", dryRun: true });
  assert.equal(planned[0].status, "planned");
  assert.equal(planned[0].mode, "rust");
  assert.match(planned[0].message, /^Would save runtime variant/);
  assert.equal(readRuntimeMode(stateBase), "js");

  await assert.rejects(run("variant", { setting: "native" }), /Use variant auto, js or rust/);
  await assert.rejects(run("variant", { setting: undefined }), /Use variant auto, js or rust/);
  assert.equal(readRuntimeMode(stateBase), "js");

  const restored = await run("variant", { setting: "auto" });
  assert.equal(restored[0].mode, "auto");
  assert.equal(readRuntimeMode(stateBase), "auto");
});

test("manager terminal action launches at the app root or a supplied folder without a real terminal", async (t) => {
  const home = tempDir(t, "hub-terminal-home-");
  const appRoot = tempDir(t, "hub-terminal-root-");
  const projectsDir = tempDir(t, "hub-terminal-projects-");
  const file = join(projectsDir, "file.txt");
  fs.writeFileSync(file, "x");
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 77;
    child.unref = () => {};
    queueMicrotask(() => child.emit("exit", 0));
    return child;
  };
  const run = (args = {}) =>
    manage({
      action: "terminal",
      home,
      root: appRoot,
      stateBase: appRoot,
      env: {},
      local: true,
      commandExists: () => false,
      platform: "win32",
      exists: () => true,
      spawnImpl,
      ...args,
    });

  const atRoot = await run();
  assert.equal(atRoot.length, 1);
  assert.equal(atRoot[0].id, "terminal");
  assert.equal(atRoot[0].status, "info");
  assert.equal(atRoot[0].folder, resolve(appRoot));
  assert.match(atRoot[0].message, /Opened a terminal window in /);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  assert.match(calls[0].args.at(-1), /^\$ErrorActionPreference = .Stop.; Start-Process /);
  assert.equal(calls[0].options.cwd, resolve(appRoot));
  assert.equal(calls[0].options.shell, false);

  const atProjects = await run({ projectsDir });
  assert.equal(atProjects[0].folder, resolve(projectsDir));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.cwd, resolve(projectsDir));

  const planned = await run({ projectsDir, dryRun: true });
  assert.equal(planned[0].status, "planned");
  assert.match(planned[0].message, /^Would open a terminal window in /);
  assert.equal(calls.length, 2);

  await assert.rejects(
    run({ projectsDir: join(appRoot, "missing") }),
    /Terminal folder was not found/,
  );
  await assert.rejects(run({ projectsDir: file }), /Terminal folder is not a directory/);
  await assert.rejects(run({ projectsDir: "bad\0dir" }), /Expected a valid folder for the terminal/);
  await assert.rejects(
    run({ projectsDir: join(appRoot, "a".repeat(1001)) }),
    /Expected a valid folder for the terminal/,
  );
  assert.equal(calls.length, 2, "rejected requests never spawn a terminal");
});

test("CLI help lists variant, terminal and clients and rejects invalid arguments before running", async () => {
  const { cli } = await import("../../bin/updater.js");
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    await cli(["--help"]);
  } finally {
    console.log = original;
  }
  const help = lines.join("\n");
  assert.match(help, /variant auto\|js\|rust/);
  assert.match(help, /terminal \[--projects DIR\]/);
  assert.match(help, /clients \[install ID\.\.\.\|update \[ID\.\.\.\]\]/);
  await assert.rejects(() => cli(["clients", "upgrade"]), /Use agent-hub clients/);
  await assert.rejects(() => cli(["clients", "install"]), /Specify one or more client ids/);
  await assert.rejects(() => cli(["clients", "update", "nobody", "--dry-run"]), /Unknown client selection/);
  await assert.rejects(() => cli(["variant", "bogus"]), /Use variant auto, js or rust/);
  await assert.rejects(() => cli(["variant", "js", "extra"]), /Unexpected argument/);
});
