import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { workspaceLookupGuide } from "./skill-context.js";

function git(cwd, args) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

async function stage3Fixture(t, { subdir = "" } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-stage3-"));
  const repoRoot = path.join(base, "repo");
  const project = subdir ? path.join(repoRoot, subdir) : repoRoot;
  fs.mkdirSync(project, { recursive: true });
  const write = (name, text, inRepo = false) => {
    const filePath = path.join(inRepo ? repoRoot : project, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  };
  const clients = [];
  t.after(async () => {
    for (const { hub, client } of clients.reverse()) {
      await hub.closeWorkspace();
      await client.close();
      await hub.server.close();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const connect = async (helper = false) => {
    const hub = await createHubServer({
      cwd: project,
      stateBase: base,
      env: helper ? { AGENT_HUB_DEPTH: "1", AGENT_HUB_WORKSPACE_ROOT: project } : {},
      registerAgentTools: () => {},
      ...(helper ? { config: { helperTools: "all" } } : {}),
    });
    const client = new Client({ name: "stage3-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await hub.server.connect(st);
    await client.connect(ct);
    clients.push({ hub, client });
    const call = async (name, args, fail = false) => {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(res.isError), fail, `${name} error=${res.isError}: ${res.content[0]?.text}`);
      return res.content[0]?.text ?? "";
    };
    return { call, client };
  };
  return { connect, write, repoRoot, project };
}

test("tool description size and workspaceLookupGuide stay within limits", async t => {
  const { connect } = await stage3Fixture(t);
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.equal(tools.length, 18);
  const totalChars = tools.reduce((sum, tool) => sum + JSON.stringify({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }).length, 0);
  assert.ok(totalChars <= 12500, `expected <= 12500 chars for 18 tools, got ${totalChars}`);

  const guideChars = workspaceLookupGuide({ management: true }).length;
  assert.ok(guideChars <= 3400, `expected <= 3400 chars for workspaceLookupGuide, got ${guideChars}`);
});

test("MCP changed_symbols handles added, changed, removed-still-called, renames, subfolder, fake git, and errors", async t => {
  const { connect, write, repoRoot, project } = await stage3Fixture(t, { subdir: "pkg" });
  // Some shells set this, and Windows then never tries the fake git.exe planted below.
  const currentFolderSetting = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  t.after(() => {
    if (currentFolderSetting !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = currentFolderSetting;
  });

  // Non-git error before git init
  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const notGitErr = await call("changed_symbols", {}, true);
  assert.match(notGitErr, /Not a git repository/);

  // Init git repo at repoRoot, with commits and a subfolder "pkg"
  git(repoRoot, ["init", "-b", "main"]);
  const noCommitsErr = await call("changed_symbols", {}, true);
  assert.match(noCommitsErr, /no commits/i);

  write("outside.js", "export function outsideFn() { return 1; }\n", true);
  write(".gitignore", "ignored.js\n");
  write("src/a.js", [
    "export function keepAndChange(x) {",
    "  return x + 1;",
    "}",
    "export function goneUsed() {",
    "  return 10;",
    "}",
    "export function close() {",
    "  return 0;",
    "}",
  ].join("\n") + "\n");
  write("src/b.js", [
    "import { keepAndChange, goneUsed, close } from './a';",
    "export function callerFn() {",
    "  return keepAndChange(1) + goneUsed() + close();",
    "}",
  ].join("\n") + "\n");
  write("src/other.js", "export function close() { return 99; }\n");
  write("src/renameMe.js", "export function staySame() { return 5; }\n");
  write("notes.md", "# Notes\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);

  // Before the fake git.exe exists: this helper runs git in the project folder, where Windows would start the fake.
  git(project, ["mv", "src/renameMe.js", "src/renamed.js"]);
  // Plant a fake git.exe / git.cmd in project folder to verify cwd is NOT project
  write("git.exe", "not an executable");
  write("git.cmd", "@echo fake\r\n@exit /b 99\r\n");

  // Make working-tree edits:
  // 1. Modify keepAndChange, remove goneUsed & close (close still exists in src/other.js!)
  // 2. Rename renameMe.js -> renamed.js without changing staySame
  // 3. Add untracked file + edit outside.js + edit notes.md + ignored file
  write("src/a.js", [
    "const TOP = 1;",
    "export function keepAndChange(x) {",
    "  return x + 2;",
    "}",
    "export function brandNew() {",
    "  return 3;",
    "}",
  ].join("\n") + "\n");
  write("src/untracked.js", "export function untrackedFn() { return 7; }\n");
  write("notes.md", "# Notes updated\n");
  write("ignored.js", "export function secretIgnored() {}\n");
  write("outside.js", "export function outsideFn() { return 2; }\n", true);

  await call("project_index", { action: "refresh" });
  const helper = (await connect(true)).call;

  for (const runner of [call, helper]) {
    const out = await runner("changed_symbols", {});
    assert.match(out, /removed and still called:/);
    assert.match(out, /goneUsed \(was in src\/a\.js\): src\/b\.js:3 callerFn/);
    // close() still has a definition in src/other.js, so it must NOT be reported as broken
    assert.doesNotMatch(out, /close \(was in/);
    assert.match(out, /changed \d+-\d+\s+keepAndChange\(x\) <- src\/b\.js:3 callerFn/);
    assert.match(out, /added \d+-\d+\s+brandNew\(\)/);
    assert.match(out, /added \d+(?:-\d+)?\s+untrackedFn\(\)/);
    assert.match(out, /module code/);
    assert.match(out, /other files: notes\.md/);
    // Outside repo changes and ignored files must not be named
    assert.doesNotMatch(out, /outside\.js/);
    assert.doesNotMatch(out, /ignored\.js/);
    // Renamed file with unchanged symbol should not report staySame as removed/added
    assert.doesNotMatch(out, /staySame/);
  }

  // Bad base error
  await call("changed_symbols", { base: "-bad" }, true);
  const unknownErr = await call("changed_symbols", { base: "nonexistent-branch" }, true);
  assert.match(unknownErr, /Unknown git base/);
});
