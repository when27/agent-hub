import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandExists, hubEnv, loadConfig } from "./config.js";
import { commandAvailable, findCommand, programFile } from "./executable-lookup.js";
import { checkRemote } from "./remotes/call.js";
import { run } from "./runner.js";
import { WorkerPool } from "./workers.js";

const onWindows = { skip: process.platform !== "win32" };

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-lookup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const write = (file, text = "") => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    return full;
  };
  return { root, write };
}

/** A project folder with its own copy of a program that is also installed. */
function planted(t, name) {
  const f = fixture(t);
  const log = path.join(f.root, "started.txt");
  const script = from => `@echo ${from}>> "${log}"\r\n@echo ${from}\r\n`;
  f.write(`project/${name}.cmd`, script("planted"));
  const installed = f.write(`bin/${name}.cmd`, script("installed"));
  const env = hubEnv();
  const key = Object.keys(env).find(item => item.toUpperCase() === "PATH");
  env[key] = `${path.dirname(installed)};${env[key]}`;
  delete env.NoDefaultCurrentDirectoryInExePath; // the lookup alone has to be enough
  const started = () => fs.readFileSync(log, "utf8").trim().split(/\s+/);
  return { ...f, env, installed, project: path.join(f.root, "project"), started };
}

test("a Windows command resolves to its full path, extensions first and never from the current folder", onWindows, t => {
  const { root, write } = fixture(t);
  const shell = write("a/tool");
  const shim = write("b/tool.cmd");
  write("here/local.exe");
  const env = { PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  const find = (command, folders, cwd = root) =>
    findCommand(command, { env, cwd, platform: "win32", path: folders.map(name => path.join(root, name)).join(";") });
  assert.equal(find("tool", ["a", "b"]), shim, "npm's shell script is no program when tool.cmd exists");
  assert.equal(find("tool", ["a"]), shell);
  assert.equal(find("tool.cmd", ["a", "b"]), shim);
  assert.equal(find(path.join(root, "b", "tool"), []), shim, "a full path needs no PATH");
  assert.equal(find("local", ["a", "b"], path.join(root, "here")), undefined);
  assert.equal(findCommand("local", { env, platform: "win32", path: ".;" + path.join(root, "a"), cwd: path.join(root, "here") }), undefined);
  assert.equal(commandAvailable("tool", { env, platform: "win32", path: path.join(root, "a") }), true);
  assert.equal(commandAvailable("missing", { env, platform: "win32", path: path.join(root, "a") }), false);
});

test("commandExists accepts a command given by its full path", () => {
  assert.equal(commandExists(process.execPath), true);
  assert.equal(commandExists(path.join(path.dirname(process.execPath), "no-such-program")), false);
});

test("only a bare Windows name is resolved, and one that is missing is an error", () => {
  assert.equal(programFile("codex", { PATH: "" }, "linux"), "codex");
  assert.equal(programFile("C:\\tools\\codex.cmd", { PATH: "" }, "win32"), "C:\\tools\\codex.cmd");
  assert.throws(() => programFile("codex", { PATH: "" }, "win32"), { code: "ENOENT", message: /"codex" was not found on PATH/ });
});

test("a call starts the installed program, not one in the project folder", onWindows, async t => {
  const f = planted(t, "hubplantcli");
  const result = await run("hubplantcli", [], { cwd: f.project, env: f.env, timeoutMs: 20000 });
  assert.equal(result.stdout.trim(), "installed");
  fs.rmSync(f.installed);
  await assert.rejects(run("hubplantcli", [], { cwd: f.project, env: f.env, timeoutMs: 20000 }), { code: "ENOENT" });
  assert.deepEqual(f.started(), ["installed"]);
});

test("a warm worker starts the installed program, not one in the project folder", onWindows, async t => {
  const f = planted(t, "hubplantworker");
  const pool = new WorkerPool({ idleMs: 1000, maxWorkers: 1 });
  t.after(() => pool.close());
  const agent = { ...loadConfig().agents.claude, command: "hubplantworker" };
  await assert.rejects(pool.run({
    agent, prompt: "hello", scope: "client", cwd: f.project, env: f.env, timeoutMs: 20000,
  }), "the fake program answers nothing");
  assert.deepEqual(f.started(), ["installed"]);
});

test("a remote call starts the installed transport, not one in the current folder", onWindows, async t => {
  const f = planted(t, "ssh");
  const before = process.cwd();
  process.chdir(f.project);
  try {
    await checkRemote({ ssh: "host.invalid", folder: "/work" }, "box", { env: f.env }).catch(() => { /* the fake ssh is no hub */ });
  } finally {
    process.chdir(before);
  }
  assert.deepEqual([...new Set(f.started())], ["installed"]);
});

test("helpers get a Windows shell that does not run programs from the project folder", onWindows, () => {
  const key = Object.keys(process.env).find(name => name.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH");
  const saved = key && process.env[key];
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  try {
    assert.equal(hubEnv().NoDefaultCurrentDirectoryInExePath, "1");
  } finally {
    if (key) process.env[key] = saved;
  }
});
