import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Set before the imports: the runner takes the folder for its call log from here when it is loaded.
const base = mkdtempSync(join(tmpdir(), "hub-gates-"));
process.env.AGENT_HUB_STATE_DIR = join(base, "state");
const { hubArgument } = await import("../config.js");
const { AgentFailure, askAgent, HubRefusal } = await import("../runner.js");
const { ACTION_GATES, agyDenyRules, blockActions, dshAllowedTools, limitReading, parseActions } = await import("./action-gates.js");
const { approvalGateError, evaluateActionGates } = await import("./policy.js");

const work = join(base, "work");
mkdirSync(work);
test.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const shipped = JSON.parse(readFileSync(new URL("../../agents.config.json", import.meta.url), "utf8")).agents;
const editArgs = (agent) => agent.modeArgs.edit.map((value) => hubArgument(value, { helperEnv: {} }));

test("a read-only DeepSeek gets only reading tools, also with options for that mode from an older version", () => {
  for (const name of ["deepseek", "qwen", "glm"]) {
    const older = { ...shipped[name], modeArgs: { ...shipped[name].modeArgs, read: ["--permission-mode", "read-only"] } };
    assert.deepEqual(limitReading(older), shipped[name]);
    assert.equal(limitReading(shipped[name]), shipped[name]);
  }
  const READING = ["--patch", "{dshTools:read-only}"], APP = ["--permission-mode", "read-only"];
  for (const own of [
    ["--patch", "mine.yml"], ["--patch=mine.yml"], ["--patch=a.yml", "--patch", "b.yml"],
    ["--patch", "a.yml", "--patch=b.yml"], [...READING, "--patch", "mine.yml"], ["--patch", "a.yml", "--patch", "b.yml"],
  ]) {
    const agent = { ...shipped.deepseek, modeArgs: { read: [...own, ...APP] } };
    assert.deepEqual(limitReading(agent).modeArgs.read, [...own, ...READING, ...APP], "after the user's own patches, which it has to win against");
  }
  for (const agent of [shipped.codex, shipped.claude, shipped.antigravity, { responseFormat: "dsh" }]) assert.equal(limitReading(agent), agent);
});

test("each action is allowed, asked for or switched off as the settings say, for editing calls only", () => {
  const config = { approvalGates: { delete: "deny", network: "confirm", push: "allow" } };
  const person = { interactive: true };
  assert.deepEqual(evaluateActionGates({}), { blocked: [], ask: [] });
  assert.deepEqual(evaluateActionGates(config), { blocked: ["delete", "network"], ask: ["network"] });
  assert.deepEqual(evaluateActionGates(config, { ...person, approved: true }), { blocked: ["delete"], ask: ["network"] });
  assert.deepEqual(evaluateActionGates(config, { ...person, approved: false }).blocked, ["delete", "network"], "a no");
  assert.deepEqual(evaluateActionGates(config, { interactive: false, approved: true }).blocked, ["delete", "network"], "an approval that nobody gave");
  assert.deepEqual(evaluateActionGates(config, { interactive: "yes", approved: 1 }).blocked, ["delete", "network"], "only real booleans count");
  assert.deepEqual(evaluateActionGates(config, { readOnly: true }), { blocked: [], ask: [] });
});

test("an invalid action setting is explained and switches everything off", () => {
  for (const value of ["Deny", "", null, true, 0, {}, { default: "deny" }, ["deny"]]) {
    const config = { approvalGates: { push: value } };
    assert.match(approvalGateError(config) ?? "", /^approvalGates\.push in agents\.config\.json has an invalid value/, JSON.stringify(value));
    assert.deepEqual(evaluateActionGates(config).blocked, [...ACTION_GATES], JSON.stringify(value));
  }
  assert.match(approvalGateError({ approvalGates: { shell: "deny" } }), /Allowed keys: edit, delete, network, push\./);
});

test("nothing changes when nothing is blocked", () => {
  assert.deepEqual(blockActions(shipped.codex, []), { agent: shipped.codex, env: {} });
});

test("the shipped agents lose the shell and the tools for the blocked actions", () => {
  const claude = (blocked) => editArgs(blockActions(shipped.claude, blocked).agent);
  const toolsOf = (args) => args[args.indexOf("--tools") + 1].split(",");
  assert.deepEqual(toolsOf(claude(["network"])), ["Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite"]);
  assert.deepEqual(toolsOf(claude(["delete"])), ["Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite", "WebFetch", "WebSearch"]);
  assert.ok(claude(["delete"]).includes("--strict-mcp-config"), "the user's own MCP servers could do the same");
  assert.deepEqual(claude(["network"]).slice(0, shipped.claude.modeArgs.edit.length), editArgs(shipped.claude), "the rest stays");

  const codex = blockActions(shipped.codex, ["network", "push"]).agent.modeArgs.edit;
  assert.equal(codex.includes("--approve-for-me"), false);
  assert.deepEqual(codex.slice(0, 2), ["--sandbox", "workspace-write"]);
  for (const setting of ["approval_policy=never", "sandbox_workspace_write.network_access=false", "web_search=disabled", "features.apps=false"]) {
    assert.equal(codex[codex.indexOf(setting) - 1], "-c", setting);
  }

  for (const name of ["deepseek", "qwen", "glm"]) {
    const args = editArgs(blockActions(shipped[name], ["delete", "network"]).agent);
    assert.equal(args[0], "--patch", "dsh takes its own options before those of the app");
    assert.deepEqual(args.slice(2), shipped[name].modeArgs.edit);
    const patch = readFileSync(args[1], "utf8");
    const allowed = patch.slice(0, patch.indexOf("- id: tool-bash")).match(/^ {6}- .+$/gm).map((line) => line.trim().slice(2).replaceAll('"', ""));
    assert.deepEqual(allowed.filter((tool) => !tool.startsWith("mcp__agent-hub__")), ["read", "read_image", "write", "edit", "glob", "grep", "todo_write"]);
    assert.ok(allowed.includes("mcp__agent-hub__get_skills") && allowed.includes("mcp__agent-hub__hybrid_search"));
    for (const id of ["tool-bash", "tool-pwsh", "tool-jobs", "tool-web"]) assert.match(patch, new RegExp(`- id: ${id}\n {2}disabled: true\n`));
    assert.match(patch, /- id: tool-fs\n {2}config:\n {4}applyPatch: false\n/);
  }

  const settingsOf = (blocked) => {
    const args = editArgs(blockActions(shipped.antigravity, blocked).agent);
    return JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8")).permissions;
  };
  const normal = JSON.parse(readFileSync(editArgs(shipped.antigravity).at(-1), "utf8")).permissions;
  const offline = settingsOf(["network"]);
  assert.deepEqual(offline.deny.slice(0, normal.deny.length), normal.deny, "the shipped rules stay");
  for (const rule of ["run_command(*)", "command(*)", "search_web", "webview_browser(**)"]) assert.ok(offline.deny.includes(rule), rule);
  assert.equal(offline.deny.includes("delete_file"), false);
  assert.ok(settingsOf(["delete"]).deny.includes("delete_file"));
  assert.equal(settingsOf(["delete"]).deny.includes("search_web"), false);
});

test("DeepSeek keeps the tools of the actions that stay allowed", () => {
  assert.ok(dshAllowedTools(["network"]).includes("apply_patch"));
  assert.equal(dshAllowedTools(["network"]).includes("web_fetch"), false);
  assert.ok(dshAllowedTools(["delete"]).includes("web_search"));
  assert.equal(dshAllowedTools(["delete"]).includes("apply_patch"), false);
  assert.equal(agyDenyRules(["push"]).includes("delete_file"), false);
});

test("an agent that cannot be limited is a problem, never a silent pass", () => {
  const cases = [
    ["Codex deletes with a command it needs", shipped.codex, ["delete"]],
    ["another program", { args: ["{mode}"], modeArgs: { edit: ["--rw"] } }, ["network"]],
    ["no editing mode", { ...shipped.claude, modeArgs: {} }, ["network"]],
    ["a mode that never reaches the command line", { ...shipped.claude, args: ["-p"] }, ["network"]],
    ["Codex with full access", { ...shipped.codex, modeArgs: { edit: ["--sandbox", "danger-full-access"] } }, ["network"]],
    ["Antigravity without the hub's settings file", { ...shipped.antigravity, modeArgs: { edit: ["--mode", "accept-edits"] } }, ["delete"]],
  ];
  for (const [label, agent, blocked] of cases) {
    const result = blockActions(agent, blocked, "x");
    assert.match(result.problem ?? "", /has no way to switch off (deleting files|network access), which approvalGates/, label);
    assert.equal(result.agent, undefined, label);
  }
  assert.throws(() => hubArgument("{dshTools:everything}"), /Unknown blocked action/);
  assert.throws(() => hubArgument("{dshTools:../x}"), /Malformed dsh tools placeholder/);
  assert.throws(() => parseActions("delete,,network"), /Unknown blocked action/);
});

test("options of the user that could lift a limit are a problem", () => {
  const { claude, codex, deepseek, antigravity } = shipped;
  const withEdit = (agent, ...more) => ({ ...agent, modeArgs: { ...agent.modeArgs, edit: [...agent.modeArgs.edit, ...more] } });
  const withArgs = (agent, ...more) => ({ ...agent, args: agent.args.flatMap((arg) => (arg === "{mode}" ? [arg, ...more] : [arg])) });
  for (const add of [withEdit, withArgs]) {
    for (const [agent, ...options] of [
      [codex, "-c", "sandbox_workspace_write.network_access=true"], [codex, "--config=web_search=live"], [codex, "-cfeatures.apps=true"], [codex, "-c=features.apps=true"],
      [codex, "-c", " approval_policy = on-request"], [codex, "-c", '"web_search"="live"'], [codex, "--sandbox=danger-full-access"], [codex, "-p", "mine"], [codex, "--search"],
      [codex, "--dangerously-bypass-approvals-and-sandbox"], [codex, "--enable", "browser_use"], [codex, "-c", "mcp_servers.notes.enabled=true"],
      [claude, "--tools", "Read,Edit"], [claude, "--mcp-config", "mine.json"], [claude, "--plugin-dir=x"],
      [deepseek, "--patch", "mine.yml"], [antigravity, "--settings", "mine.json"],
    ]) {
      const { problem, agent: started } = blockActions(add(agent, ...options), ["network"], "x");
      assert.match(problem ?? "", /its own options in agents\.config\.json set the same things/, options.join(" "));
      assert.equal(started, undefined);
    }
    for (const [agent, ...options] of [
      [codex, "-c", "model_verbosity=low"], [codex, "--add-dir", "../web_search"], [claude, "--append-system-prompt", "Be short"], [antigravity, "--verbose"],
    ]) assert.equal(blockActions(add(agent, ...options), ["network"]).problem, undefined, options.join(" "));
    // Inside the mode the hub's settings file gets the limits, after it the placeholder would bring back the open one.
    const { problem, agent: started } = blockActions(add(antigravity, "--settings", "{agySettings:edit}"), ["network"]);
    if (add === withArgs) assert.match(problem ?? "", /set the same things/, "the settings file without limits");
    else assert.equal(started.modeArgs.edit.includes("{agySettings:edit}"), false);
    assert.equal(blockActions(add(codex, "-c", "sandbox_workspace_write.network_access=true"), ["push"]).problem, undefined, "the push gate changes no options");
  }
});

/** A program that behaves like the Claude CLI and keeps the arguments, the prompt and one variable it was given. */
function fakeClaude(name) {
  const script = join(base, `${name}.cjs`);
  const seen = join(base, `${name}.json`);
  writeFileSync(script, `let input = ""; process.stdin.on("data", (part) => { input += part; }).on("end", () => {
    require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), input, protocol: process.env.GIT_ALLOW_PROTOCOL ?? null }));
    console.log(JSON.stringify({ type: "result", subtype: "success", result: "done", session_id: "s" }));
  });`);
  const agent = {
    enabled: true, title: "Fake", command: "node", args: [script, "{mode}"], promptVia: "stdin", responseFormat: "claude",
    modeArgs: { edit: ["--rw"], read: ["--ro"] },
  };
  return { agent, read: () => JSON.parse(readFileSync(seen, "utf8")), wasStarted: () => existsSync(seen) };
}

const hubConfig = (agent, approvalGates) => ({
  maxDepth: 2, maxInFlight: 50, defaultTimeoutSec: 60, includeSharedSkills: false, approvalGates, agents: { fake: agent },
});

test("a call starts its helper with the limits, and only a person at the terminal can lift a confirm", async () => {
  const fake = fakeClaude("limits");
  const config = hubConfig(fake.agent, { network: "deny", push: "confirm" });
  const ask = (options) => askAgent(config, "fake", { prompt: "do it", cwd: work, fresh: true, ...options });

  await ask();
  let seen = fake.read();
  assert.deepEqual(seen.args, ["--rw", "--strict-mcp-config", "--tools", "Read,Edit,Write,NotebookEdit,Glob,Grep,TodoWrite"]);
  assert.equal(seen.protocol, "blocked-by-agent-hub");
  assert.match(seen.input, /Switched off for this task by the user's settings: network access, contact with Git servers\./);
  assert.ok(seen.input.trimEnd().endsWith("do it"));

  await ask({ approval: { interactive: true, approved: true, actions: true } });
  seen = fake.read();
  assert.equal(seen.protocol, null);
  assert.match(seen.input, /settings: network access\./);
  assert.ok(seen.args.includes("--tools"), "deny stays");

  await ask({ approval: { interactive: true, approved: true, actions: false } });
  assert.equal(fake.read().protocol, "blocked-by-agent-hub", "a no to the actions");

  await ask({ readOnly: true });
  seen = fake.read();
  assert.deepEqual(seen.args, ["--ro"]);
  assert.equal(seen.input.includes("Switched off"), false);
});

test("a helper that cannot be limited is never started", async () => {
  const fake = fakeClaude("refused");
  const config = hubConfig({ ...fake.agent, responseFormat: undefined }, { delete: "confirm" });
  await assert.rejects(askAgent(config, "fake", { prompt: "do it", cwd: work }), (error) => {
    assert.ok(error instanceof HubRefusal && !(error instanceof AgentFailure));
    assert.equal(error.code, "action_gate");
    assert.match(error.message, /Fake has no way to switch off deleting files/);
    return true;
  });
  assert.equal(fake.wasStarted(), false);
});

test("the Git guard stops every remote but no local work", (t) => {
  const repo = join(base, "repo");
  const bare = join(base, "remote.git");
  const git = (cwd, args, env = {}) => spawnSync("git", args, {
    cwd, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "none"), GIT_TERMINAL_PROMPT: "0", ...env },
  });
  if (git(base, ["init", "--bare", bare]).error) return t.skip("git is not installed");
  git(base, ["init", repo]);
  writeFileSync(join(repo, "a.txt"), "x");
  const { env } = blockActions(shipped.codex, ["push"]);
  git(repo, ["remote", "add", "origin", bare]);
  git(repo, ["remote", "set-url", "--push", "origin", bare]);
  assert.equal(git(repo, ["add", "."], env).status, 0);
  const committed = git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "one"], env);
  assert.equal(committed.status, 0, committed.stderr);
  const blocked = git(repo, ["push", "origin", "HEAD:refs/heads/main"], env);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /transport '\w+' not allowed/);
  assert.equal(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/main"]).status, 1, "nothing arrived");
  assert.equal(git(repo, ["push", "origin", "HEAD:refs/heads/main"]).status, 0, "the same push works without the guard");
});

test("the blocked action list is normalized to a fixed order", () => {
  assert.throws(() => parseActions(""), /Unknown blocked action/);
  assert.deepEqual(parseActions("push,delete,delete"), ["delete", "push"]);
  assert.deepEqual(parseActions("network,push,delete,network"), ["delete", "network", "push"]);
});
