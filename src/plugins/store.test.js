import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlugin } from "./manifest.js";
import {
  addPlugin, disablePlugin, enablePlugin, enabledPlugins, listPlugins, pluginStateError, pluginsFolder,
  removePlugin, pluginStatePath,
} from "./store.js";

function tempDir(t, prefix = "hub-plugins-store-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const validManifest = (overrides = {}) => ({
  version: 1,
  id: "unity-tools",
  title: "Unity tools",
  description: "Tools for Unity projects.",
  skills: ["shader-notes"],
  roles: [{
    id: "shader-reviewer",
    title: "Shader reviewer",
    base: "auditor",
    instructions: "Review shader code.",
  }],
  parsers: ["save-game"],
  presets: ["unity"],
  ...overrides,
});

const validLayout = () => ({
  version: 1,
  id: "save-game",
  title: "My game save file",
  extensions: [".sav"],
  fields: [{ name: "Version", type: "u32" }],
});

function writePlugin(root, { manifest = validManifest(), markdown = "# Shader notes\n\nUse for shader work.\n" } = {}) {
  mkdirSync(root, { recursive: true });
  const manifestText = typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2);
  writeFileSync(join(root, "plugin.json"), manifestText);
  const skillDir = join(root, "skills", "shader-notes");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "description.txt"), "Shader notes for agents.");
  writeFileSync(join(skillDir, "SKILL.md"), markdown);
  mkdirSync(join(root, "parsers"), { recursive: true });
  writeFileSync(join(root, "parsers", "save-game.json"), JSON.stringify(validLayout(), null, 2));
  mkdirSync(join(root, "presets"), { recursive: true });
  writeFileSync(join(root, "presets", "unity.json"), JSON.stringify({ version: 1, preset: null, overrides: {} }, null, 2));
  return root;
}

function sourcePlugin(t, options) {
  return writePlugin(join(tempDir(t), "source"), options);
}

test("empty or missing state has no plugins and never throws", (t) => {
  const stateDir = tempDir(t);
  assert.deepEqual(listPlugins(stateDir), []);
  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.equal(pluginStateError(stateDir), undefined);
  for (const bad of [undefined, null, 42, ""]) {
    assert.deepEqual(listPlugins(bad), []);
    assert.deepEqual(enabledPlugins(bad), []);
  }
});

test("add copies a checked plugin, keeps it disabled and lists plugins by id", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  const sourceHash = readPlugin(source).plugin.hash;
  const installed = await addPlugin(stateDir, source);
  assert.equal(installed.id, "unity-tools");
  assert.equal(installed.hash, sourceHash);
  assert.equal(installed.folder, join(pluginsFolder(stateDir), "unity-tools"));
  assert.equal(existsSync(join(source, "plugin.json")), true, "the source folder is left alone");
  const listed = listPlugins(stateDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "unity-tools");
  assert.equal(listed[0].state, "disabled");
  assert.equal(listed[0].title, "Unity tools");
  assert.equal(listed[0].description, "Tools for Unity projects.");
  assert.equal(listed[0].plugin.folder, join(pluginsFolder(stateDir), "unity-tools"));
  assert.deepEqual(enabledPlugins(stateDir), []);
  const state = JSON.parse(readFileSync(pluginStatePath(stateDir), "utf8"));
  assert.deepEqual(state, { version: 1, plugins: {} });

  const secondSource = sourcePlugin(t, { manifest: validManifest({ id: "alpha-tools" }) });
  await addPlugin(stateDir, secondSource);
  assert.deepEqual(listPlugins(stateDir).map((entry) => entry.id), ["alpha-tools", "unity-tools"]);

  await assert.rejects(addPlugin(stateDir, source), /already installed/);
  assert.equal(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".tmp-")).length, 0);
});

test("add refuses an invalid source and leaves no temporary folder", async (t) => {
  const stateDir = tempDir(t);
  const broken = sourcePlugin(t, { manifest: "{not json" });
  await assert.rejects(addPlugin(stateDir, broken), /Cannot add plugin/);
  if (existsSync(pluginsFolder(stateDir))) {
    assert.deepEqual(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".tmp-")), []);
    assert.deepEqual(listPlugins(stateDir), []);
  }
  await assert.rejects(addPlugin(stateDir, join(tempDir(t), "missing")), /Cannot add plugin/);
});

test("replacing a plugin updates the copy and disables an enabled plugin", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  const first = await addPlugin(stateDir, source);
  await enablePlugin(stateDir, first.id);
  assert.equal(listPlugins(stateDir)[0].state, "enabled");
  assert.equal(enabledPlugins(stateDir).length, 1);

  writeFileSync(join(source, "skills", "shader-notes", "SKILL.md"), "# Shader notes\n\nA new version.\n");
  await assert.rejects(addPlugin(stateDir, source), /already installed/);
  const replaced = await addPlugin(stateDir, source, { replace: true });
  assert.notEqual(replaced.hash, first.hash);
  const listed = listPlugins(stateDir);
  assert.equal(listed[0].state, "disabled", "an enabled plugin that is replaced becomes disabled");
  assert.equal(listed[0].plugin.hash, replaced.hash);
  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.match(readFileSync(join(replaced.folder, "skills", "shader-notes", "SKILL.md"), "utf8"), /new version/);
  assert.equal(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".old-")).length, 0);
});

test("enable and disable save and check the file hash, and a changed plugin counts as disabled", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  await assert.rejects(enablePlugin(stateDir, "missing-plugin"), /not installed|invalid/);
  for (const bad of ["..", "a/b", "Bad", ""]) {
    await assert.rejects(enablePlugin(stateDir, bad), /Invalid plugin id/);
    await assert.rejects(disablePlugin(stateDir, bad), /Invalid plugin id/);
    await assert.rejects(removePlugin(stateDir, bad), /Invalid plugin id/);
  }

  const installed = await enablePlugin(stateDir, "unity-tools");
  assert.equal(installed.id, "unity-tools");
  assert.equal(listPlugins(stateDir)[0].state, "enabled");
  assert.deepEqual(enabledPlugins(stateDir).map((plugin) => plugin.id), ["unity-tools"]);
  assert.equal(await disablePlugin(stateDir, "unity-tools"), true);
  assert.equal(listPlugins(stateDir)[0].state, "disabled");
  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.equal(await disablePlugin(stateDir, "unity-tools"), false, "disabling twice is harmless");
  assert.equal(await disablePlugin(stateDir, "other-plugin"), false, "disabling an unknown id is harmless");

  await enablePlugin(stateDir, "unity-tools");
  const file = join(installed.folder, "skills", "shader-notes", "SKILL.md");
  writeFileSync(file, "# Shader notes\n\nChanged after enabling.\n");
  assert.equal(listPlugins(stateDir)[0].state, "changed");
  assert.deepEqual(enabledPlugins(stateDir), [], "a changed plugin is not enabled");
  await enablePlugin(stateDir, "unity-tools");
  assert.equal(listPlugins(stateDir)[0].state, "enabled");
  assert.equal(enabledPlugins(stateDir).length, 1);

  writeFileSync(join(installed.folder, "plugin.json"), "{broken");
  assert.equal(listPlugins(stateDir)[0].state, "invalid");
  assert.match(listPlugins(stateDir)[0].error, /valid JSON/);
  assert.deepEqual(enabledPlugins(stateDir), []);
});

test("remove deletes only the installed plugin folder and cleans its state, even when the folder is missing", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  await enablePlugin(stateDir, "unity-tools");
  assert.equal(await removePlugin(stateDir, "unity-tools"), true);
  assert.equal(existsSync(join(pluginsFolder(stateDir), "unity-tools")), false);
  assert.deepEqual(listPlugins(stateDir), []);
  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.deepEqual(JSON.parse(readFileSync(pluginStatePath(stateDir), "utf8")).plugins, {});
  assert.equal(await removePlugin(stateDir, "unity-tools"), false);

  await addPlugin(stateDir, source);
  await enablePlugin(stateDir, "unity-tools");
  rmSync(join(pluginsFolder(stateDir), "unity-tools"), { recursive: true, force: true });
  assert.equal(await removePlugin(stateDir, "unity-tools"), false, "the folder was already missing");
  assert.deepEqual(JSON.parse(readFileSync(pluginStatePath(stateDir), "utf8")).plugins, {});
  assert.deepEqual(enabledPlugins(stateDir), []);
});

test("remove never follows a link or junction", async (t) => {
  const stateDir = tempDir(t);
  const parent = tempDir(t);
  const outside = join(parent, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep me");
  mkdirSync(pluginsFolder(stateDir), { recursive: true });
  const link = join(pluginsFolder(stateDir), "linked-plugin");
  try {
    symlinkSync(outside, link, "junction");
  } catch {
    t.skip("This system does not allow creating links or junctions in the test folder.");
    return;
  }
  try {
    assert.equal(listPlugins(stateDir)[0].state, "invalid");
    assert.equal(await removePlugin(stateDir, "linked-plugin"), true);
    assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep me");

    const nested = join(pluginsFolder(stateDir), "nested-link");
    mkdirSync(nested, { recursive: true });
    symlinkSync(outside, join(nested, "inner-link"), "junction");
    assert.equal(await removePlugin(stateDir, "nested-link"), true);
    assert.equal(lstatSync(nested, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep me");
  } finally {
    const stat = lstatSync(link, { throwIfNoEntry: false });
    if (stat !== undefined) {
      try { unlinkSync(link); } catch { try { rmdirSync(link); } catch { /* test cleanup */ } }
    }
  }
});

test("a broken plugins.json enables nothing, is reported, and is never overwritten silently", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  await enablePlugin(stateDir, "unity-tools");
  const stateFile = pluginStatePath(stateDir);
  writeFileSync(stateFile, "{ this is not json");
  const before = readFileSync(stateFile, "utf8");

  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.equal(listPlugins(stateDir)[0].state, "disabled");
  assert.match(pluginStateError(stateDir), /not valid JSON/);
  await assert.rejects(enablePlugin(stateDir, "unity-tools"), /Fix or remove/);
  await assert.rejects(disablePlugin(stateDir, "unity-tools"), /Fix or remove/);
  await assert.rejects(removePlugin(stateDir, "unity-tools"), /Fix or remove/);
  await assert.rejects(addPlugin(stateDir, source, { replace: true }), /Fix or remove/);
  assert.equal(readFileSync(stateFile, "utf8"), before, "the broken file was left untouched");

  writeFileSync(stateFile, JSON.stringify({ version: 1, plugins: { "unity-tools": { enabled: true, hash: "short" } } }));
  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.match(pluginStateError(stateDir), /invalid plugin entry/);
});

test("two adds of the same plugin run one after the other without damage", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  const results = await Promise.allSettled([
    addPlugin(stateDir, source),
    addPlugin(stateDir, source),
  ]);
  const fulfilled = results.filter((entry) => entry.status === "fulfilled");
  const rejected = results.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1, "one add wins");
  assert.equal(rejected.length, 1, "the other sees the installed id");
  assert.match(String(rejected[0].reason?.message), /already installed/);
  assert.equal(listPlugins(stateDir).length, 1);
  assert.equal(listPlugins(stateDir)[0].state, "disabled");
  const leftovers = readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith("."));
  assert.deepEqual(leftovers, []);

  const other = sourcePlugin(t, { manifest: validManifest({ id: "alpha-tools" }) });
  const both = await Promise.all([addPlugin(stateDir, other), addPlugin(stateDir, source, { replace: true })]);
  assert.equal(both.length, 2);
  assert.deepEqual(listPlugins(stateDir).map((entry) => entry.id), ["alpha-tools", "unity-tools"]);
});
