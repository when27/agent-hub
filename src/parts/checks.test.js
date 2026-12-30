import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { isAlive } from "../locks.js";
import { loadNativeSearch } from "../native-search.js";
import { commandEnvironment } from "../supervised-process.js";
import { commandsOfRun, runCommand } from "./checks.js";

let base;
before(() => { base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "parts checks "))); });
after(() => { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

/** A command that runs this script with the Node.js of the test, in a folder of its own with a space in its name. */
function script(name, code) {
  const cwd = path.join(base, name);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, "test.mjs"), code);
  return [`"${process.execPath}" test.mjs`, cwd];
}

async function waitFor(condition, what) {
  for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((resolve) => { setTimeout(resolve, 50); })) {
    const value = condition();
    if (value) return value;
  }
  throw new Error(`Waited too long for ${what}.`);
}

const pidIn = (file) => { try { return Number(fs.readFileSync(file, "utf8")); } catch { return undefined; } };

test("a command runs in its folder, and its exit code and the end of its output are reported", async () => {
  const [passes, cwd] = script("exit codes", 'console.log(process.cwd()); console.error("\\u001b[31mred\\u001b[0m"); process.exitCode = Number(process.argv[2]);');
  const passed = await runCommand(`${passes} 0`, { cwd });
  assert.deepEqual([passed.exitCode, passed.leftBehind], [0, false]);
  assert.match(passed.report, /ended with exit code 0/);
  assert.ok(passed.report.includes(cwd), passed.report);
  assert.match(passed.report, /^red$/m, "without colours");
  assert.equal((await runCommand(`${passes} 3`, { cwd })).exitCode, 3);
  assert.equal((await runCommand(`${passes} 0 && ${passes} 4`, { cwd })).exitCode, 4, "it is a shell");
  assert.notEqual((await runCommand("no-such-program-anywhere", { cwd })).exitCode, 0);
  await assert.rejects(runCommand(passes, { cwd: path.join(base, "gone") }), /is gone/);
});

test("endless output is cut to its end, and keys in it are masked", async () => {
  const [command, cwd] = script("much output", 'for (let i = 0; i < 200000; i += 1) console.log("line " + i); console.log("key sk-ant-" + "a1B2".repeat(12));');
  const { report } = await runCommand(command, { cwd });
  assert.ok(report.length < 7000, `${report.length} characters`);
  assert.match(report, /line 199999/);
  assert.doesNotMatch(report, /line 5\n|a1B2a1B2/);
});

test("a command that hangs is stopped with everything it started", async () => {
  const [command, cwd] = script("hangs", `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    fs.writeFileSync("child.pid", String(child.pid)); fs.writeFileSync("own.pid", String(process.pid)); setInterval(() => {}, 1000);`);
  const { exitCode, report } = await runCommand(command, { cwd, timeoutMs: 3000 });
  assert.equal(exitCode, null);
  assert.match(report, /was stopped after 3 seconds/);
  for (const name of ["own.pid", "child.pid"]) {
    const pid = pidIn(path.join(cwd, name));
    assert.ok(pid, `${name} was written`);
    await waitFor(() => !isAlive(pid), `${name} to end`);
  }
});

test("stopping the run stops the command", async () => {
  const [command, cwd] = script("cancelled", 'import fs from "node:fs"; fs.writeFileSync("own.pid", String(process.pid)); setInterval(() => {}, 1000);');
  const stop = new AbortController();
  const running = runCommand(command, { cwd, signal: stop.signal });
  const pid = await waitFor(() => pidIn(path.join(cwd, "own.pid")), "the command to start");
  stop.abort(new Error("paused"));
  await assert.rejects(running, /paused/);
  await waitFor(() => !isAlive(pid), "the command to end");
  await assert.rejects(runCommand(command, { cwd, signal: stop.signal }), /paused/, "and none starts afterwards");
});

for (const native of process.platform === "win32" ? ["0", "1"] : [undefined])
test(`a program that a command leaves running does not hold up the run${native ? `, with AGENT_HUB_NATIVE=${native}` : ""}`, async (t) => {
  const before = process.env.AGENT_HUB_NATIVE;
  if (native) process.env.AGENT_HUB_NATIVE = native;
  t.after(() => { if (before === undefined) delete process.env.AGENT_HUB_NATIVE; else process.env.AGENT_HUB_NATIVE = before; });
  const [command, cwd] = script("leaves one", `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit", detached: process.platform === "win32" });
    fs.writeFileSync("child.pid", String(child.pid)); child.unref(); process.exit(0);`);
  const started = Date.now();
  const { exitCode, leftBehind } = await runCommand(command, { cwd });
  assert.deepEqual([exitCode, leftBehind], [0, true]);
  assert.ok(Date.now() - started < 15_000);
  const pid = pidIn(path.join(cwd, "child.pid"));
  assert.ok(pid > 0, "the leftover was started");
  if (process.platform === "win32" && !loadNativeSearch()) {
    if (isAlive(pid)) process.kill(pid); // Windows has no groups, so without the addon a detached one cannot be found
  }
  await waitFor(() => !isAlive(pid), "the leftover to end");
});

test("a quiet program that a command leaves running ends too", { skip: process.platform === "win32" && !loadNativeSearch() && "needs the native addon" }, async () => {
  const [command, cwd] = script("leaves a quiet one", `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore", detached: process.platform === "win32" });
    fs.writeFileSync("child.pid", String(child.pid)); child.unref(); process.exit(0);`);
  const { exitCode, leftBehind } = await runCommand(command, { cwd });
  assert.deepEqual([exitCode, leftBehind], [0, false]);
  const pid = pidIn(path.join(cwd, "child.pid"));
  assert.ok(pid > 0, "the leftover was started");
  await waitFor(() => !isAlive(pid), "the leftover to end");
});

test("a command gets no keys, no hub settings and no SSH agent", async () => {
  const source = {
    ...process.env, HUB_TEST_API_KEY: "secret", AGENT_HUB_READ_ONLY: "1", SSH_AUTH_SOCK: "/tmp/agent", NODE_OPTIONS: "--no-warnings", CI: "", GITHUB_TOKEN: "x",
  };
  const env = commandEnvironment(source);
  for (const name of ["HUB_TEST_API_KEY", "AGENT_HUB_READ_ONLY", "SSH_AUTH_SOCK", "NODE_OPTIONS", "GITHUB_TOKEN"]) assert.equal(env[name], undefined, name);
  assert.equal(env.CI, "1");
  assert.equal(Object.keys(env).filter((name) => name.toUpperCase() === "PATH").length, 1);
  const [command, cwd] = script("environment", 'console.log(Object.keys(process.env).filter((name) => /KEY|TOKEN|SECRET|AGENT/i.test(name)).join() || "nothing");');
  process.env.HUB_TEST_API_KEY = "secret";
  try {
    assert.match((await runCommand(command, { cwd })).report, /nothing$/);
  } finally {
    delete process.env.HUB_TEST_API_KEY;
  }
});

test("a command gets the proxy settings, but not one that holds a login", () => {
  const passed = (settings) => {
    const env = commandEnvironment({ PATH: "/bin", ...settings });
    return Object.fromEntries(Object.entries(env).filter(([name]) => /proxy/i.test(name)));
  };
  const open = { HTTP_PROXY: "http://proxy.example:8080", https_proxy: "http://proxy.example:8080", NO_PROXY: "localhost,.example" };
  assert.deepEqual(passed({ ...open, ALL_PROXY: "socks5://me:hidden@proxy.example:1080", PROXY_KEY: "x" }), open);
});

test("saved commands count for the project they belong to, and not where a gate takes the shell away", () => {
  const stateDir = path.join(base, "hub"), project = path.join(base, "project");
  fs.mkdirSync(path.join(project, "web"), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "local"), { recursive: true });
  const save = (folder, settings) => fs.writeFileSync(
    path.join(stateDir, "local", "workspaces.json"), JSON.stringify({ version: 1, workspaces: { it: { path: folder, settings } } }));
  const ask = (subfolder, config = {}) => commandsOfRun({ config, stateDir }, { project, subfolder });
  assert.deepEqual(ask(""), {}, "nothing is saved");
  save(project, { testCommand: " npm test ", prepareCommand: "npm ci" });
  assert.deepEqual(ask(""), { commands: { prepare: "npm ci", test: "npm test", folder: "" } });
  assert.deepEqual(ask("web").commands.folder, "", "a run in a subfolder has the commands of its project");
  for (const gate of ["delete", "network", "push"]) assert.match(ask("", { approvalGates: { [gate]: "deny" } }).problem, new RegExp(gate));
  save(path.join(project, "web"), { testCommand: "npm test" });
  assert.deepEqual(ask(""), {});
  assert.deepEqual(ask("web"), { commands: { prepare: undefined, test: "npm test", folder: "web" } });
  fs.mkdirSync(path.join(project, "..web"), { recursive: true });
  save(path.join(project, "..web"), { testCommand: "npm test" });
  assert.equal(ask("..web").commands.folder, "..web", "a folder whose name starts with two dots is inside");
  save(base, { testCommand: "npm test" });
  assert.match(ask("").problem, /copies only/, "a command for the folder above cannot run in a copy");
});
