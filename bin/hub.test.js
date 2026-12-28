// The commands of bin/hub.js for the parts with their own folder in src, run as real programs with a state folder of
// their own. No agent is ever started.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const HUB = fileURLToPath(new URL("hub.js", import.meta.url));
const PATH_KEY = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

function setup(t, config = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hub commands ")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const project = join(base, "a project");
  mkdirSync(project);
  // A preview only looks whether the program exists. It fails at once should anything start it.
  const programs = join(base, "programs");
  mkdirSync(programs);
  writeFileSync(join(programs, process.platform === "win32" ? "hubfake.cmd" : "hubfake"), process.platform === "win32" ? "@exit /b 9\r\n" : "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({
    agents: {
      helper: {
        enabled: true, title: "Helper", command: "hubfake", promptVia: "stdin", responseFormat: "claude", model: "standard",
        args: ["{mode}", "{model}"], modeArgs: { edit: ["--rw"], read: ["--ro"] }, modelArgs: ["--model", "{model}"],
      },
    },
    ...config,
  }));
  const run = (args, { input = "", env = {}, cwd = base } = {}) => {
    const { AGENT_HUB_DEPTH, AGENT_HUB_CALLER, ...inherited } = process.env;
    const result = spawnSync(process.execPath, [HUB, ...args], {
      encoding: "utf8", input, cwd, windowsHide: true,
      env: { ...inherited, AGENT_HUB_WINDOW: "0", AGENT_HUB_STATE_DIR: join(base, "state"), AGENT_HUB_CONFIG: configPath, [PATH_KEY]: `${programs}${delimiter}${process.env[PATH_KEY]}`, ...env },
    });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  mkdirSync(join(base, "state"));
  return { base, project, run };
}

test("a workspace is saved, listed, used by ask --workspace, and removed", (t) => {
  const { project, run } = setup(t);
  const added = run(["workspaces", "add", "game", project]);
  assert.equal(added.code, 0, added.err);
  const set = run(["workspaces", "set", "game", "agents", '{"helper":{"model":"special"}}']);
  assert.equal(set.code, 0, set.err);
  assert.ok(run(["workspaces", "list"]).out.includes(project));

  const preview = run(["ask", "helper", "why?", "--workspace", "game", "--dry-run", "--json"]);
  const { cwd, model } = JSON.parse(preview.out);
  assert.deepEqual({ cwd, model }, { cwd: project, model: "special" });
  assert.equal(JSON.parse(run(["ask", "helper", "why?", "--dry-run", "--json"]).out).model, "standard", "other folders keep the hub's model");

  const both = run(["ask", "helper", "why?", "--workspace", "game", "--cwd", project, "--dry-run"]);
  assert.equal(both.code, 2);
  assert.match(both.err, /either --cwd or --workspace/);
  assert.equal(run(["workspaces", "remove", "game"]).code, 0);
  const gone = run(["ask", "helper", "why?", "--workspace", "game", "--dry-run"]);
  assert.equal(gone.code, 2);
  assert.match(gone.err, /Unknown workspace "game"/);
});

test("work goes in, is taken, finished and shown", (t) => {
  const { run } = setup(t);
  const added = run(["work", "add", "-", "--title", "Look here"], { input: "Check the log.\nThen report." });
  assert.equal(added.code, 0, added.err);
  const [id] = /work_[0-9a-f]{16}/.exec(added.out);
  assert.match(run(["work", "list"]).out, /Look here/);
  const shown = run(["work", "show", id]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /Then report\./);
});

test("connections, triggers, plugins, remotes and history keep their settings in the state folder", (t) => {
  const { base, project, run } = setup(t);
  for (const [args, shown] of [
    [["connections", "add", "tracker", "http://127.0.0.1:9/api", "--allow", "GET /issues"], "tracker"],
    [["triggers", "add", "nightly", "--task", "Look for old notes", "--schedule", "every 1d"], "nightly"],
    [["remotes", "add", "box", "--ssh", "me@host.example", "--folder", "/srv/game"], "box"],
  ]) {
    const added = run(args);
    assert.equal(added.code, 0, `${args.join(" ")}: ${added.err}`);
    const listed = run([args[0], "list"]);
    assert.equal(listed.code, 0, listed.err);
    assert.ok(listed.out.includes(shown), listed.out);
  }
  assert.equal(run(["history", "on"], { cwd: project }).code, 0);
  assert.equal(run(["history", "list"], { cwd: project }).code, 0);
  assert.equal(run(["plugins", "list"]).code, 0);
  for (const file of ["connections.json", "triggers.json", "remotes.json"]) assert.ok(existsSync(join(base, "state", "local", file)), file);
});

test("a helper cannot use the commands that change settings or start other work", (t) => {
  const { base, run } = setup(t);
  for (const command of [
    "plugins", "history", "workspaces", "triggers", "connections", "remotes", "work", "parts", "presets", "serve",
  ]) {
    const refused = run([command, "list"], { env: { AGENT_HUB_DEPTH: "1" } });
    assert.equal(refused.code, 1, command);
    assert.match(refused.err, /not for a helper/);
    assert.equal(refused.out, "");
  }
  for (const args of [["presets", "export"], ["presets", "import", "file.json", "--dry-run"], ["serve", "autostart", "status"]]) {
    const refused = run(args, { env: { AGENT_HUB_DEPTH: "1" } });
    assert.equal(refused.code, 1, args.join(" "));
    assert.match(refused.err, /not for a helper/);
    assert.equal(refused.out, "");
  }
  assert.equal(existsSync(join(base, "state", "local")), false, "nothing was written");
});

test("an unknown role names the ones that exist", (t) => {
  const { run } = setup(t);
  const result = run(["ask", "helper", "why?", "--role", "pirate", "--dry-run"]);
  assert.equal(result.code, 2);
  assert.match(result.err, /Invalid --role "pirate"\. Choose one of: .*auditor/);
});

test("remotes ask --edit keeps to the approval settings of this hub", (t) => {
  const { run } = setup(t, { approvalGates: { edit: { default: "confirm" } } });
  run(["remotes", "add", "box", "--ssh", "me@host.example", "--folder", "/srv/game"]);
  const result = run(["remotes", "ask", "box", "deepseek", "Tidy up", "--edit"]);
  assert.equal(result.code, 1);
  assert.match(result.err, /approval_required/);
});

test("inspect describes a file without an index and refuses the hub's private folders", (t) => {
  const { base, project, run } = setup(t);
  writeFileSync(join(project, "table.csv"), "name,size\nmap,3\n");
  const shown = run(["inspect", join(project, "table.csv")]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /name/);
  mkdirSync(join(base, ".ssh"));
  writeFileSync(join(base, ".ssh", "notes.csv"), "secret,value\nx,1\n");
  const refused = run(["inspect", join(base, ".ssh", "notes.csv")]);
  assert.notEqual(refused.code, 0);
  assert.equal(refused.out.includes("secret"), false);
});
