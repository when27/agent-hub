// A copy belongs to its project: which run a folder is in, and what that changes in a real call. The agent is a small program.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const IS_WINDOWS = process.platform === "win32";
const ownTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-parts-origin-")));
test.after(() => fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const bin = path.join(ownTemp, "bin");
const stateDir = path.join(ownTemp, "hub state");
const configFile = path.join(ownTemp, "config.json");
fs.writeFileSync(configFile, "{}");
// Before the first import from src: the hub reads its state folder and the home folder (USERPROFILE on Windows) only once.
process.env.USERPROFILE = ownTemp;
process.env.AGENT_HUB_STATE_DIR = stateDir;
process.env.AGENT_HUB_CONFIG = configFile;
process.env.AGENT_HUB_WINDOW = "0";
for (const name of ["AGENT_HUB_READ_ONLY", "AGENT_HUB_DEPTH", "AGENT_HUB_EDIT_TOKEN", "AGENT_HUB_CALLER", "AGENT_HUB_PARENT_CALL"]) delete process.env[name];
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") || "PATH";
process.env[pathKey] = bin + path.delimiter + (process.env[pathKey] || "");

const { fingerprint, git, hidePersonalGitSettings, makeProject, makeRun, refusal, writeFiles } = await import("../../dev/parts-fixture.js");
hidePersonalGitSettings(ownTemp);
const { HubRefusal, STATE_DIR, askAgent } = await import("../runner.js");
const { saveWorkspace } = await import("../workspaces/store.js");
const { prepareDelegation } = await import("../delegation/prepare.js");
const { writeWindowRecord } = await import("../harness-hub/protocol.js");
const { saveSettings } = await import("../harness-hub/settings.js");
const { reviewAtStop } = await import("../review/check.js");
const { startWork } = await import("../review/work.js");
const { findCopy } = await import("./origin.js");
const { partsRoot, runPaths } = await import("./store.js");
const { PART_LIMITS } = await import("./repository.js");
assert.equal(STATE_DIR, stateDir, "never the state folder of this checkout");
assert.ok(partsRoot().startsWith(ownTemp), "never the real home folder");

// Answers with its prompt and its folder. With WAIT in the prompt it first waits until the file "go" is there.
writeFiles(bin, {
  "copycall.cjs": `
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", async () => {
  const fs = require("node:fs");
  if (input.includes("WAIT")) {
    fs.writeFileSync("started", "");
    for (const end = Date.now() + 30000; !fs.existsSync("go") && Date.now() < end;) await new Promise((next) => setTimeout(next, 50));
  }
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: JSON.stringify({ input, cwd: process.cwd() }) }));
});
`,
  "copycall.cmd": '@echo off\r\nnode "%~dp0copycall.cjs" %*\r\n',
  "copycall": '#!/bin/sh\nexec node "$(dirname "$0")/copycall.cjs" "$@"\n',
});
if (!IS_WINDOWS) fs.chmodSync(path.join(bin, "copycall"), 0o755);

const config = {
  maxDepth: 2, maxInFlight: 20, defaultTimeoutSec: 60, maxOutputChars: 60000, editLocks: true,
  agents: {
    one: {
      enabled: true, title: "Fake", command: "copycall", promptVia: "stdin", responseFormat: "claude", args: ["{mode}"],
      modeArgs: { edit: ["--rw"], read: ["--ro"] },
    },
  },
};
const ask = async (cwd, options = {}, settings = config) => JSON.parse(await askAgent(settings, "one", { prompt: "hello", cwd, readOnly: true, ...options }));
const lastCall = () => JSON.parse(fs.readFileSync(path.join(stateDir, "logs", "calls.jsonl"), "utf8").trim().split("\n").at(-1));
const refused = (pattern, code) => (error) => {
  assert.ok(error instanceof HubRefusal, error.stack);
  assert.match(error.message, pattern);
  if (code) assert.equal(error.code, code);
  return true;
};

let count = 0;
async function newCase(files = { "a.js": "one\n", "app/b.js": "one\n" }, options = {}) {
  const base = path.join(ownTemp, `case ${++count}`);
  const project = makeProject(base, files, "my project");
  writeFiles(project, options.uncommitted ?? {});
  const run = await makeRun({ project: path.join(project, options.subfolder ?? ""), base, parts: ["login", "api"], root: partsRoot(), stateDir });
  return { base, project, run, paths: runPaths(run.runDir) };
}

test("a folder in a copy leads to the same folder in the project, and other folders to nothing", async () => {
  const { base, project, run, paths } = await newCase();
  const at = (folder) => {
    const found = findCopy(folder);
    return found && [found.name, found.inside, found.folder];
  };
  assert.deepEqual(at(paths.part("login")), ["login", "", project]);
  assert.deepEqual(at(path.join(paths.part("api"), "app", "new", "deep")), ["api", "app/new/deep", path.join(project, "app", "new", "deep")]);
  assert.deepEqual(at(path.join(paths.merged, "app")), ["merged", "app", path.join(project, "app")]);
  for (const folder of [run.runDir, paths.parts, path.join(paths.parts, "unknown"), paths.state, path.join(run.runDir, "merged-2")]) {
    assert.deepEqual(at(folder), [undefined, "", project], folder);
  }
  for (const folder of [project, base, partsRoot(), path.dirname(run.runDir), `${partsRoot()}-2/x/y`, ownTemp]) assert.equal(at(folder), undefined, folder);
  assert.equal(findCopy(paths.merged).run.id, run.run);
  // A link in the project may lead to a folder with other rules, so the last folder before it counts.
  fs.symlinkSync(base, path.join(project, "app", "ext"), "junction");
  assert.deepEqual(at(path.join(paths.merged, "app", "ext", "deep")), ["merged", "app/ext/deep", path.join(project, "app")]);
  assert.deepEqual(at(path.join(paths.merged, "a.js", "deep")), ["merged", "a.js/deep", path.join(project, "a.js", "deep")]);

  // A link in a copy leads to where it points, and notes that a worker writes into its copy mean nothing.
  fs.symlinkSync(base, path.join(paths.merged, "away"), "junction");
  assert.equal(at(path.join(paths.merged, "away")), undefined);
  writeFiles(paths.merged, { "state/run.json": JSON.stringify({ project: base }) });
  assert.deepEqual(at(path.join(paths.merged, "state")), ["merged", "state", path.join(project, "state")]);
});

test("the project's rules hold in its copies, and a run that cannot be read is refused", async () => {
  const { base, project, run, paths } = await newCase();
  await saveWorkspace(stateDir, "careful", { path: project, settings: { approvalGates: { edit: { roles: { implementor: "deny" } } } } }, { config });
  await saveWorkspace(stateDir, "app", { path: path.join(project, "app"), settings: { agents: { one: { enabled: false } } } }, { config });
  for (const role of ["implementor", "merger"]) {
    for (const folder of [project, run.parts.login, run.merged]) {
      await assert.rejects(ask(folder, { readOnly: false, role }), refused(/denied/, "policy_denied"), `${role} in ${folder}`);
    }
  }
  // Not even where the project has a link to a folder outside, or a file.
  fs.symlinkSync(base, path.join(project, "ext"), "junction");
  writeFiles(run.parts.login, { "ext/x.js": "x\n", "a.js": null });
  writeFiles(run.parts.login, { "a.js/deep/x.js": "x\n" });
  for (const inside of ["ext", "a.js/deep"]) {
    await assert.rejects(ask(path.join(run.parts.login, inside), { readOnly: false }), refused(/denied/, "policy_denied"), inside);
  }
  assert.equal((await ask(run.parts.login)).cwd, run.parts.login);
  await assert.rejects(ask(path.join(run.parts.login, "app")), refused(/workspace "app"/, "disabled"));

  const { file } = paths;
  for (const [content, pattern] of [["{ damaged", /cannot be read/], [null, /There is no run/]]) {
    if (content) fs.writeFileSync(file, content);
    else fs.rmSync(file);
    await assert.rejects(ask(run.parts.login), refused(pattern), String(pattern));
  }
});

test("a call in a copy works and is locked there, and is logged for the project", async () => {
  const { project, run } = await newCase();
  await ask(project);
  assert.equal("project" in lastCall(), false);
  const slow = ask(run.parts.login, { readOnly: false, prompt: "WAIT" });
  const started = path.join(run.parts.login, "started");
  for (const end = Date.now() + 30_000; !fs.existsSync(started) && Date.now() < end;) await new Promise((next) => setTimeout(next, 50));
  assert.ok(fs.existsSync(started));
  assert.equal((await ask(run.parts.api, { readOnly: false })).cwd, run.parts.api, "two workers at the same time");
  await assert.rejects(ask(path.join(run.parts.login, "app"), { readOnly: false }), refused(/has been editing/));
  await assert.rejects(run.merge("login"), refusal("folder_busy"));
  fs.writeFileSync(path.join(run.parts.login, "go"), "");
  assert.equal((await slow).cwd, run.parts.login);
  const { cwd, project: logged } = lastCall();
  assert.deepEqual([cwd, logged], [run.parts.login, project]);
  await assert.rejects(ask(run.runDir, { readOnly: false }), refused(/holds a whole run/));
  assert.equal((await ask(run.runDir)).cwd, run.runDir, "reading there is fine");

  // A dry run says the same as the real call.
  const preview = (cwd, options) => prepareDelegation(config, "one", { prompt: "hello", cwd, readOnly: false, ...options });
  assert.equal((await preview(run.parts.login)).cwd, run.parts.login);
  assert.equal((await preview(run.runDir, { readOnly: true })).cwd, run.runDir);
  await assert.rejects(preview(run.runDir), { name: "DelegationRefusal", message: /holds a whole run/ });
  fs.writeFileSync(runPaths(run.runDir).file, "{ damaged");
  await assert.rejects(preview(run.parts.login), { name: "DelegationRefusal", message: /cannot be read/ });
});

test("the window shows a helper in a copy under the project", async (t) => {
  const { project, run } = await newCase();
  const messages = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => { messages.push(body); response.end('{"ok":true}'); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    process.env.AGENT_HUB_WINDOW = "0";
    fs.rmSync(path.join(stateDir, "run", "harness-hub"), { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  // This record of a window that is open already keeps the hub from starting a real one.
  writeWindowRecord(stateDir, { v: 2, id: "test", state: "ready", pid: process.pid, port: server.address().port, token: "test-token", at: Date.now() });
  delete process.env.AGENT_HUB_WINDOW;
  await ask(path.join(run.parts.login, "app"), {}, { ...config, harnessHub: { enabled: true } });
  for (const end = Date.now() + 10_000; !messages.length && Date.now() < end;) await new Promise((next) => setTimeout(next, 20));
  assert.match(messages.join("\n"), new RegExp(`"folder":"${path.basename(project)}/app"`));
});

test("a chat that edits in `merged` is asked to review the project, once the work is there", async () => {
  const { base, project, run } = await newCase();
  const chat = { harness: "claude", id: "chat-1" };
  const chatState = path.join(base, "chat state");
  saveSettings(chatState, { preset: "medium" });
  const transcript = path.join(base, "chat.jsonl");
  const edited = { type: "tool_use", name: "Edit", input: { file_path: path.join(run.merged, "a.js") } };
  fs.writeFileSync(transcript, JSON.stringify({ timestamp: new Date(Date.now() + 60_000).toISOString(), message: { content: [edited] } }) + "\n");
  const stop = () => {
    startWork(chatState, { ...chat, folders: [base] }, Date.now() - 1000);
    return reviewAtStop(chat, { stateDir: chatState, folders: [base], transcript });
  };
  writeFiles(run.parts.login, { "a.js": "line\n".repeat(40) });
  await run.accept("login");
  assert.equal(await stop(), undefined, "nothing has reached the project");
  writeFiles(run.parts.api, { "app/b.js": "from api\n" });
  await run.accept("api");
  await run.land();
  const { review, reason } = await stop();
  assert.deepEqual(review, { audit: "missing", debloat: "missing" });
  assert.ok(reason.includes(`This work changed ${project} (`), reason);
  assert.equal(reason.includes(run.runDir), false);
});

test("a reviewer of a copy gets its real changes, whatever the worker did to git there", async () => {
  const { project, run, paths } = await newCase(undefined, { uncommitted: { "mine.txt": "my own draft\n" } });
  const review = async (folder, role = "auditor") => (await ask(folder, { role, prompt: "Look at it" })).input;
  assert.match(await review(run.parts.login), /found no changes in this folder compared with the start of this run/);
  assert.equal(lastCall().changedFiles, 0);

  const one = run.parts.login;
  writeFiles(one, { "a.js": "bad change\n", "app/new.js": "new file\n", "made/x.js": "from login\n", ".gitattributes": "*.js -diff\n* binary\n", ".env": "x\n" });
  git(one, "add", "-A");
  git(one, "commit", "-q", "-m", "hidden by the worker");
  const text = await review(one);
  assert.match(text, /-one\n\+bad change/);
  assert.match(text, /\+new file/);
  assert.match(text, /Not shown, so read them yourself if they matter: "\.env"/);
  assert.doesNotMatch(text, /my own draft/);
  assert.equal(lastCall().changedFiles, 4);
  const inApp = await review(path.join(one, "app"), "debloater");
  assert.match(inApp, /diff --git a\/new\.js b\/new\.js/);
  assert.doesNotMatch(inApp, /bad change/);
  fs.rmSync(path.join(one, ".git"), { recursive: true, force: true });
  assert.match(await review(one), /\+bad change/);
  assert.doesNotMatch(await review(one, "merger"), /\[agent-hub changes\]/, "only reviewers get a diff");

  // Another repository in the copy cannot be merged, but the reviewer still sees everything else.
  git(run.parts.api, "init", "-q", "tool");
  writeFiles(run.parts.api, { "tool/t.js": "x\n", "seen.js": "seen\n" });
  assert.match(await review(run.parts.api), /\+seen/);
  writeFiles(run.parts.api, { tool: null, "seen.js": null });

  const normal = PART_LIMITS.diffBytes;
  PART_LIMITS.diffBytes = 10;
  try {
    assert.match(await review(one), /could not read the changes of this folder: git diff gave more than/);
    assert.equal(lastCall().changedFiles, null);
  } finally {
    PART_LIMITS.diffBytes = normal;
  }

  // The merged folder: what would land, with a merge that is still open, and without what the user changed meanwhile.
  await run.accept("login");
  writeFiles(run.parts.api, { "app/b.js": "from api\n", ".gitignore": "made/\n" });
  await run.merge("api");
  const merged = await review(run.merged);
  for (const pattern of [/\+bad change/, /\+from api/, /\+from login/, /compared with the project without this run/]) assert.match(merged, pattern);
  await run.pass("m2");
  writeFiles(project, { "mine.txt": "my newest draft\n" });
  const before = fingerprint(paths.merged);
  await run.pass((await run.land()).candidate);
  assert.notEqual(fingerprint(paths.merged), before, "the user's change is merged now");
  const last = await review(run.merged);
  assert.match(last, /\+from api/);
  assert.doesNotMatch(last, /draft/);
});

test("a reviewer sees a file of an open merge that an earlier part told git to ignore", async () => {
  const { project, run } = await newCase();
  writeFiles(run.parts.login, { ".gitignore": "made/\n" });
  writeFiles(run.parts.api, { "made/x.js": "from api\n" });
  await run.accept("login");
  await run.merge("api");
  const { input } = await ask(run.merged, { role: "auditor", prompt: "Look at it" });
  assert.match(input, /\+from api/);
  await run.pass("m2");
  await run.land();
  assert.equal(fs.readFileSync(path.join(project, "made", "x.js"), "utf8"), "from api\n", "it lands, so it had to be shown");
});
