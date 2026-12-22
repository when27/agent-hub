// What a folder's workspace, a plugin's role and the history change in a real call. The agent is a small program.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "hub-call-settings-"));
const state = join(base, "state");
const bin = join(base, "bin");
const plain = join(base, "plain project");
const special = join(base, "special project");
for (const folder of [state, bin, plain, special]) mkdirSync(folder, { recursive: true });
writeFileSync(join(bin, "hubcall.cjs"), `
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  if (input.includes("WRITE")) {
    require("node:fs").writeFileSync("new file.txt", "from the agent");
    require("node:fs").writeFileSync("old.txt", "changed");
  }
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: JSON.stringify({ argv: process.argv.slice(2), input }) }));
});
`);
if (process.platform === "win32") writeFileSync(join(bin, "hubcall.cmd"), '@echo off\r\nnode "%~dp0hubcall.cjs" %*\r\n');
else {
  writeFileSync(join(bin, "hubcall"), `#!/bin/sh\nexec node "$(dirname "$0")/hubcall.cjs" "$@"\n`);
  chmodSync(join(bin, "hubcall"), 0o755);
}
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") || "PATH";
process.env[pathKey] = bin + delimiter + (process.env[pathKey] || "");
process.env.AGENT_HUB_STATE_DIR = state;
process.env.AGENT_HUB_WINDOW = "0";
for (const name of ["AGENT_HUB_READ_ONLY", "AGENT_HUB_DEPTH", "AGENT_HUB_EDIT_TOKEN", "AGENT_HUB_CALLER", "AGENT_HUB_PARENT_CALL"]) delete process.env[name];

const { askAgent, folderSettings, HubRefusal } = await import("./runner.js");
const { askWithFallback } = await import("./fallback.js");
const { saveWorkspace, workspacesPath } = await import("./workspaces/store.js");
const { addPlugin, enablePlugin, disablePlugin } = await import("./plugins/store.js");
const { saveHistorySettings } = await import("./history/settings.js");
const { createHistory } = await import("./history/store.js");
const { applyUndo, planUndo } = await import("./history/checkpoints.js");

test.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const agent = (extra = {}) => ({
  enabled: true, title: "Fake", command: "hubcall", promptVia: "stdin", responseFormat: "claude", model: "standard",
  args: ["{mode}", "{model}", "{effort}"], modeArgs: { edit: ["--rw"], read: ["--ro"] }, modelArgs: ["--model", "{model}"],
  effortArgs: ["--effort", "{effort}"], efforts: ["low", "high"], ...extra,
});
const config = () => ({
  maxDepth: 2, maxInFlight: 20, defaultTimeoutSec: 60, maxOutputChars: 60000, editLocks: true,
  agents: { one: agent(), two: agent() },
});
const ask = async (options, settings = config()) => JSON.parse(await askAgent(settings, "one", { prompt: "hello", cwd: plain, readOnly: true, ...options }));
const runs = () => createHistory({ stateDir: state }).listRuns();

test("a folder's workspace changes the calls in it and nowhere else", async () => {
  await saveWorkspace(state, "special", {
    path: special,
    settings: {
      agents: { one: { model: "small", effort: "low" }, two: { enabled: false } },
      approvalGates: { edit: { default: "deny" } },
      readOnlyFallback: { two: [{ agent: "one" }] },
    },
  }, { config: config() });
  mkdirSync(join(special, "sub"));
  assert.deepEqual((await ask({ cwd: join(special, "sub") })).argv, ["--ro", "--model", "small", "--effort", "low"]);
  assert.deepEqual((await ask({ cwd: special, model: "mine", effort: "high" })).argv, ["--ro", "--model", "mine", "--effort", "high"], "a caller's choice wins");
  assert.deepEqual((await ask({})).argv, ["--ro", "--model", "standard"]);
  await assert.rejects(ask({ cwd: special, readOnly: false }), (error) => error instanceof HubRefusal && error.code === "policy_denied");
  await assert.rejects(askAgent(config(), "two", { prompt: "x", cwd: special, readOnly: true }), /disabled in agents\.config\.json or in the workspace "special"/);
  // The replacement is configured for this workspace only.
  assert.match(await askWithFallback(config(), "two", { prompt: "x", cwd: special, readOnly: true }), /This answer is from one/);
});

test("applying a workspace's settings twice changes nothing more", () => {
  // askWithFallback applies them and hands the result to askAgent, which applies them again.
  const once = folderSettings(config(), special);
  assert.equal(once.workspace, "special");
  assert.deepEqual(folderSettings(once.config, special), once);
});

test("a damaged workspaces file refuses calls, because its rules may forbid them", async () => {
  const file = workspacesPath(state);
  const saved = readFileSync(file);
  writeFileSync(file, "{ broken");
  try {
    await assert.rejects(ask({}), (error) => error instanceof HubRefusal && /workspaces list/.test(error.message));
  } finally {
    writeFileSync(file, saved);
  }
  assert.deepEqual((await ask({})).argv, ["--ro", "--model", "standard"]);
});

test("a plugin's role adds its instructions, but the rules of its base role apply", async () => {
  const source = join(base, "my-plugin");
  mkdirSync(source);
  writeFileSync(join(source, "plugin.json"), JSON.stringify({
    version: 1, id: "team", title: "Team", description: "Roles of the team.",
    roles: [{ id: "writer", title: "Doc writer", base: "test-writer", instructions: "Write in short sentences." }],
  }));
  await addPlugin(state, source);
  await assert.rejects(ask({ role: "team:writer" }), /Unknown role "team:writer"/, "not enabled yet");
  await enablePlugin(state, "team");
  const { input } = await ask({ role: "team:writer" });
  assert.match(input, /Role contract — Test Writer/);
  assert.match(input, /Plugin role — Doc writer \(from the plugin team\): Write in short sentences\./);
  assert.ok(input.indexOf("Write in short sentences.") < input.lastIndexOf("hello"));
  const strict = { ...config(), approvalGates: { edit: { roles: { "test-writer": "deny" } } } };
  await assert.rejects(ask({ role: "team:writer", readOnly: false }, strict), (error) => error.code === "policy_denied");
  await assert.rejects(ask({ role: "team:other" }), HubRefusal);
  await disablePlugin(state, "team");
  await assert.rejects(ask({ role: "team:writer" }), HubRefusal);
});

test("nothing is recorded until the history is on; then a call can be read back and undone", async () => {
  assert.equal(existsSync(join(state, "local", "history")), false);
  saveHistorySettings(state, { enabled: true });
  writeFileSync(join(plain, "old.txt"), "original");
  await ask({ prompt: "WRITE it", readOnly: false, model: "mine", panel: "panel-1" });
  const [run] = runs();
  assert.equal(run.status, "done");
  assert.equal(run.prompt, "WRITE it");
  assert.equal(run.model, "mine");
  assert.deepEqual(run.asked, { model: "mine", effort: null });
  assert.equal(run.panel, "panel-1");
  assert.equal(run.role, "implementor");
  assert.match(run.answer, /WRITE it/);
  assert.match(run.steps.map((step) => step.text).join("\n"), /npm test/);
  assert.deepEqual(run.checkpoint.files.map((file) => [file.path, file.kind]).sort(), [["new file.txt", "added"], ["old.txt", "changed"]]);
  const undone = applyUndo(run, planUndo(run), { stateDir: state });
  assert.equal(undone.ok, true, undone.reason);
  assert.deepEqual(readdirSync(plain), ["old.txt"]);
  assert.equal(readFileSync(join(plain, "old.txt"), "utf8"), "original");
});

test("a failed call is recorded, a blind review is not, and a history that cannot be written breaks nothing", async () => {
  const before = runs().length;
  await ask({ blind: true, prompt: "secret opinion" });
  assert.equal(runs().length, before);
  await assert.rejects(askAgent({ ...config(), agents: { one: agent({ responseFormat: "json" }) } }, "one", { prompt: "x", cwd: plain, readOnly: true }));
  assert.equal(runs().length, before + 1);
  assert.equal(runs()[0].status, "failed");
  assert.ok(runs()[0].error);
  assert.equal(runs()[0].checkpoint, null, "a read-only call changes nothing, so nothing is copied");
  const folder = join(state, "local", "history", "runs");
  rmSync(folder, { recursive: true });
  writeFileSync(folder, "a file where the folder should be");
  try {
    assert.deepEqual((await ask({})).argv, ["--ro", "--model", "standard"]);
  } finally {
    rmSync(folder);
    saveHistorySettings(state, { enabled: false });
  }
});
