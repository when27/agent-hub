import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlugin } from "./manifest.js";
import { pluginsCommand } from "./cli.js";
import { pluginStatePath } from "./store.js";

function tempDir(t, prefix = "hub-plugins-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function capture() {
  const parts = [];
  return {
    stream: { write(chunk) { parts.push(String(chunk)); return true; } },
    text() { return parts.join(""); },
  };
}

async function run(args, options = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await pluginsCommand(args, {
    cwd: options.cwd ?? process.cwd(),
    stdout: stdout.stream,
    stderr: stderr.stream,
    ...options,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function writeSourcePlugin(root) {
  mkdirSync(join(root, "skills", "shader-notes"), { recursive: true });
  writeFileSync(join(root, "plugin.json"), JSON.stringify({
    version: 1,
    id: "unity-tools",
    title: "Unity tools",
    description: "Tools for Unity projects.",
    skills: ["shader-notes"],
    roles: [{
      id: "shader-reviewer",
      title: "Shader reviewer",
      base: "auditor",
      instructions: "Review shader code carefully.\nCheck every branch.",
    }],
  }));
  writeFileSync(join(root, "skills", "shader-notes", "description.txt"), "Shader notes for agents.");
  writeFileSync(join(root, "skills", "shader-notes", "SKILL.md"), "# Shader notes\n");
  return root;
}

test("every wrong usage prints a Usage line starting with agent-hub plugins and exits 2", async (t) => {
  const stateDir = tempDir(t);
  const cwd = tempDir(t);
  const cases = [
    [["unknown"], "Usage: agent-hub plugins <"],
    [["list", "--bad"], "Usage: agent-hub plugins list [--json]"],
    [["list", "extra"], "Usage: agent-hub plugins list"],
    [["show"], "Usage: agent-hub plugins show ID"],
    [["show", "one", "two"], "Usage: agent-hub plugins show"],
    [["show", ".."], null],
    [["check"], "Usage: agent-hub plugins check FOLDER"],
    [["check", "a", "b"], "Usage: agent-hub plugins check"],
    [["add"], "Usage: agent-hub plugins add FOLDER [--replace] [--enable]"],
    [["add", "x", "--bad"], "Usage: agent-hub plugins add"],
    [["enable"], "Usage: agent-hub plugins enable ID"],
    [["disable"], "Usage: agent-hub plugins disable ID"],
    [["remove"], "Usage: agent-hub plugins remove ID"],
    [["new"], "Usage: agent-hub plugins new FOLDER"],
    [["new", "--flag"], "Usage: agent-hub plugins new"],
  ];
  for (const [args, prefix] of cases) {
    const result = await run(args, { stateDir, cwd });
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    if (prefix === null) {
      assert.match(result.stderr, /Invalid plugin id/);
    } else {
      assert.ok(result.stderr.startsWith(prefix), `${args.join(" ")}: ${result.stderr}`);
    }
  }
  const noState = await run(["list"]);
  assert.equal(noState.code, 1);
  assert.match(noState.stderr, /State folder is required/);
});

test("new writes a valid example plugin into a new or empty folder only", async (t) => {
  const cwd = tempDir(t);
  const folder = join(cwd, "example");
  const created = await run(["new", "example"], { cwd });
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /Created example plugin "example-plugin"/);
  assert.equal(existsSync(join(folder, "plugin.json")), true);
  assert.equal(readFileSync(join(folder, "skills", "example-skill", "description.txt"), "utf8").length > 0, true);
  const checked = readPlugin(folder);
  assert.equal(checked.ok, true, checked.error);
  assert.equal(checked.plugin.skills.length, 1);
  assert.equal(checked.plugin.roles.length, 1);
  assert.equal(checked.plugin.parsers.length, 1);
  assert.equal(checked.plugin.skills[0].name, "example-skill");
  assert.equal(checked.plugin.roles[0].id, "example-role");
  assert.equal(checked.plugin.parsers[0].id, "example");

  const check = await run(["check", "example"], { cwd });
  assert.equal(check.code, 0, check.stderr);
  assert.match(check.stdout, /Plugin "example-plugin" is valid/);
  assert.match(check.stdout, /example-skill/);

  const emptyFolder = join(cwd, "empty");
  mkdirSync(emptyFolder);
  const intoEmpty = await run(["new", "empty"], { cwd });
  assert.equal(intoEmpty.code, 0, intoEmpty.stderr);
  assert.equal(readPlugin(emptyFolder).ok, true);

  const nonEmpty = await run(["new", "example"], { cwd });
  assert.equal(nonEmpty.code, 1);
  assert.match(nonEmpty.stderr, /not empty/);
  writeFileSync(join(cwd, "a-file"), "x");
  const notFolder = await run(["new", "a-file"], { cwd });
  assert.equal(notFolder.code, 1);
  assert.match(notFolder.stderr, /not a folder/);
});

test("check, add, show, enable, disable, remove and list work through the CLI", async (t) => {
  const stateDir = tempDir(t);
  const cwd = tempDir(t);
  writeSourcePlugin(join(cwd, "source"));

  const checked = await run(["check", "source"], { cwd });
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /Plugin "unity-tools" is valid/);
  assert.match(checked.stdout, /shader-notes/);
  assert.match(checked.stdout, /shader-reviewer/);
  const badCheck = await run(["check", "missing"], { cwd });
  assert.equal(badCheck.code, 1);
  assert.match(badCheck.stderr, /does not exist/);

  const empty = await run(["list"], { stateDir });
  assert.equal(empty.code, 0);
  assert.equal(empty.stdout, "No plugins installed.\n");
  const emptyJson = await run(["list", "--json"], { stateDir });
  assert.equal(emptyJson.code, 0);
  assert.deepEqual(JSON.parse(emptyJson.stdout), []);

  const added = await run(["add", "source"], { stateDir, cwd });
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /Added plugin "unity-tools"/);
  assert.equal((await run(["add", "source"], { stateDir, cwd })).code, 1);
  assert.match((await run(["add", "source"], { stateDir, cwd })).stderr, /already installed/);

  const shown = await run(["show", "unity-tools"], { stateDir });
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /State: disabled/);
  assert.match(shown.stdout, /- shader-notes/);
  assert.match(shown.stdout, /- shader-reviewer: Shader reviewer/);
  assert.ok(shown.stdout.includes("Review shader code carefully.\nCheck every branch."), "full role text is shown");
  assert.match(shown.stdout, /- none/, "parsers and presets are shown even when empty");

  const list = await run(["list"], { stateDir });
  assert.equal(list.code, 0);
  assert.match(list.stdout, /unity-tools  disabled  Unity tools - Tools for Unity projects\./);
  const listJson = await run(["list", "--json"], { stateDir });
  assert.equal(JSON.parse(listJson.stdout)[0].state, "disabled");

  const enabled = await run(["enable", "unity-tools"], { stateDir });
  assert.equal(enabled.code, 0, enabled.stderr);
  assert.match(enabled.stdout, /Enabled plugin "unity-tools"/);
  assert.match(enabled.stdout, /Restart agent apps to load it/);
  assert.equal(JSON.parse((await run(["list", "--json"], { stateDir })).stdout)[0].state, "enabled");
  const enableUnknown = await run(["enable", "missing-plugin"], { stateDir });
  assert.equal(enableUnknown.code, 1);

  const replaced = await run(["add", "source", "--replace"], { stateDir, cwd });
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.equal(JSON.parse((await run(["list", "--json"], { stateDir })).stdout)[0].state, "disabled");

  const disabled = await run(["disable", "unity-tools"], { stateDir });
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.match(disabled.stdout, /was not enabled/);
  await run(["enable", "unity-tools"], { stateDir });
  const disabledAgain = await run(["disable", "unity-tools"], { stateDir });
  assert.match(disabledAgain.stdout, /Disabled plugin "unity-tools"/);

  const removed = await run(["remove", "unity-tools"], { stateDir });
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout, /Removed plugin "unity-tools"/);
  assert.deepEqual(JSON.parse((await run(["list", "--json"], { stateDir })).stdout), []);
  const removedAgain = await run(["remove", "unity-tools"], { stateDir });
  assert.equal(removedAgain.code, 0);
  assert.match(removedAgain.stdout, /not installed/);

  const showMissing = await run(["show", "unity-tools"], { stateDir });
  assert.equal(showMissing.code, 1);
  assert.match(showMissing.stderr, /not installed/);
});

test("add --enable enables at once and tells the user to restart agent apps", async (t) => {
  const stateDir = tempDir(t);
  const source = writeSourcePlugin(join(tempDir(t), "source"));
  const result = await run(["add", source, "--enable"]);
  assert.equal(result.code, 1, "no state folder is a failure");
  const added = await run(["add", source, "--enable"], { stateDir });
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /Enabled plugin "unity-tools"/);
  assert.match(added.stdout, /Restart agent apps to load it/);
  const listed = JSON.parse((await run(["list", "--json"], { stateDir })).stdout);
  assert.equal(listed[0].state, "enabled");
});

test("list reports a broken plugins.json without overwriting it", async (t) => {
  const stateDir = tempDir(t);
  const source = writeSourcePlugin(join(tempDir(t), "source"));
  await run(["add", source, "--enable"], { stateDir });
  const stateFile = pluginStatePath(stateDir);
  writeFileSync(stateFile, "{broken");
  const before = readFileSync(stateFile, "utf8");

  const listed = await run(["list"], { stateDir });
  assert.equal(listed.code, 0);
  assert.match(listed.stderr, /not valid JSON/);
  assert.match(listed.stdout, /unity-tools  disabled/);
  const listedJson = await run(["list", "--json"], { stateDir });
  assert.equal(JSON.parse(listedJson.stdout)[0].state, "disabled");
  assert.match(listedJson.stderr, /not valid JSON/);

  const enable = await run(["enable", "unity-tools"], { stateDir });
  assert.equal(enable.code, 1);
  assert.match(enable.stderr, /Fix or remove/);
  assert.equal(readFileSync(stateFile, "utf8"), before);
});

test("show and list mark an invalid installed folder", async (t) => {
  const stateDir = tempDir(t);
  const folder = join(stateDir, "local", "plugins", "broken-plugin");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "plugin.json"), "{not json");
  const listed = await run(["list"], { stateDir });
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /broken-plugin  invalid/);
  const shown = await run(["show", "broken-plugin"], { stateDir });
  assert.equal(shown.code, 1);
  assert.match(shown.stderr, /invalid/);
});