import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bufferReader } from "../file-inspect/reader.js";
import {
  pluginParsers, pluginPresets, pluginRoles, pluginSkillFolders, resolveRole,
} from "./extensions.js";
import { addPlugin, disablePlugin, enablePlugin } from "./store.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "hub-plugins-ext-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function writePluginSource(t, id) {
  const root = join(tempDir(t), "source");
  mkdirSync(join(root, "skills", "shader-notes"), { recursive: true });
  writeFileSync(join(root, "plugin.json"), JSON.stringify({
    version: 1,
    id,
    title: "Unity tools",
    description: "Tools for Unity projects.",
    skills: ["shader-notes"],
    roles: [{
      id: "shader-reviewer",
      title: "Shader reviewer",
      base: "auditor",
      instructions: "Review shader code.\nBe precise.",
    }],
    parsers: ["save-game"],
    presets: ["unity"],
  }));
  writeFileSync(join(root, "skills", "shader-notes", "description.txt"), "Shader notes for agents.");
  writeFileSync(join(root, "skills", "shader-notes", "SKILL.md"), "# Shader notes\n");
  mkdirSync(join(root, "parsers"), { recursive: true });
  writeFileSync(join(root, "parsers", "save-game.json"), JSON.stringify({
    version: 1,
    id: "save-game",
    title: "My game save file",
    extensions: [".sav"],
    magic: [{ offset: 0, hex: "53415645" }],
    fields: [{ name: "Version", type: "u8" }],
  }));
  mkdirSync(join(root, "presets"), { recursive: true });
  writeFileSync(join(root, "presets", "unity.json"), JSON.stringify({ version: 1, preset: null, overrides: {} }));
  return root;
}

async function enabledState(t, id = "unity-tools") {
  const stateDir = tempDir(t);
  await addPlugin(stateDir, writePluginSource(t, id));
  await enablePlugin(stateDir, id);
  return stateDir;
}

test("extensions are empty when no plugin is enabled or the state is missing", (t) => {
  const stateDir = tempDir(t);
  assert.deepEqual(pluginSkillFolders(stateDir), []);
  assert.deepEqual(pluginRoles(stateDir), []);
  assert.deepEqual(pluginParsers(stateDir), []);
  assert.deepEqual(pluginPresets(stateDir), []);
  for (const bad of [undefined, null, 42]) {
    assert.deepEqual(pluginSkillFolders(bad), []);
    assert.deepEqual(pluginRoles(bad), []);
    assert.deepEqual(pluginParsers(bad), []);
    assert.deepEqual(pluginPresets(bad), []);
  }
});

test("skills become folders named <plugin>-<skill>, minus reserved names", async (t) => {
  const stateDir = await enabledState(t);
  const folders = pluginSkillFolders(stateDir);
  assert.equal(folders.length, 1);
  assert.equal(folders[0].name, "unity-tools-shader-notes");
  assert.equal(folders[0].folder, join(stateDir, "local", "plugins", "unity-tools", "skills", "shader-notes"));
  assert.deepEqual(pluginSkillFolders(stateDir, { reserved: ["unity-tools-shader-notes"] }), []);
  assert.equal(pluginSkillFolders(stateDir, { reserved: ["other-skill"] }).length, 1);

  await disablePlugin(stateDir, "unity-tools");
  assert.deepEqual(pluginSkillFolders(stateDir), []);
});

test("two plugins whose joined skill names are the same give one skill, not two with one name", async (t) => {
  const stateDir = tempDir(t);
  const ids = { "unity": "tools-shader-notes", "unity-tools": "shader-notes" };
  for (const [id, skill] of Object.entries(ids)) {
    const source = writePluginSource(t, id);
    if (skill !== "shader-notes") {
      renameSync(join(source, "skills", "shader-notes"), join(source, "skills", skill));
      const manifest = JSON.parse(readFileSync(join(source, "plugin.json"), "utf8"));
      writeFileSync(join(source, "plugin.json"), JSON.stringify({ ...manifest, skills: [skill] }));
    }
    await addPlugin(stateDir, source);
    await enablePlugin(stateDir, id);
  }
  const folders = pluginSkillFolders(stateDir);
  assert.deepEqual(folders.map(({ name }) => name), ["unity-tools-shader-notes"]);
  assert.match(folders[0].folder, /unity[\\/]skills[\\/]tools-shader-notes$/);
});

test("roles include the plugin id, base and exact note text, and unknown roles throw", async (t) => {
  const stateDir = await enabledState(t);
  const roles = pluginRoles(stateDir);
  assert.deepEqual(roles, [{
    id: "unity-tools:shader-reviewer",
    title: "Shader reviewer",
    base: "auditor",
    instructions: "Review shader code.\nBe precise.",
    plugin: "unity-tools",
  }]);
  assert.deepEqual(resolveRole(stateDir, "auditor"), { role: "auditor" });
  assert.deepEqual(resolveRole(stateDir, "test-writer"), { role: "test-writer" });
  assert.equal(resolveRole(stateDir, undefined).role, undefined);
  assert.deepEqual(resolveRole(stateDir, "unity-tools:shader-reviewer"), {
    role: "auditor",
    note: "Plugin role — Shader reviewer (from the plugin unity-tools): Review shader code.\nBe precise.",
  });
  for (const bad of ["wizard", "unity-tools:missing", 42, null]) {
    assert.throws(() => resolveRole(stateDir, bad), (error) => {
      assert.equal(error instanceof Error, true);
      assert.match(error.message, /Unknown role/);
      assert.match(error.message, /auditor/);
      return true;
    });
  }
  assert.throws(() => resolveRole(stateDir, "unity-tools:shader-reviewer".replace("unity-tools", "other")), /Unknown role/);
});

test("parsers and presets carry the plugin id and work as real extensions", async (t) => {
  const stateDir = await enabledState(t);
  const parsers = pluginParsers(stateDir);
  assert.equal(parsers.length, 1);
  assert.equal(parsers[0].id, "unity-tools:save-game");
  assert.equal(parsers[0].title, "My game save file");
  assert.deepEqual(parsers[0].extensions, [".sav"]);
  assert.equal(parsers[0].matches(bufferReader(Buffer.from("SAVE", "latin1")), "x.bin"), true);
  assert.equal(parsers[0].matches(bufferReader(Buffer.from("NOPE", "latin1")), "x.sav"), false);
  assert.deepEqual(parsers[0].inspect(bufferReader(Buffer.from([7]))).facts, [["Version", "7"]]);

  const presets = pluginPresets(stateDir);
  assert.equal(presets.length, 1);
  assert.equal(presets[0].id, "unity-tools:unity");
  assert.equal(presets[0].document.version, 1);
  assert.equal(presets[0].document.preset, null);
  assert.equal(presets[0].document.overrides.reader, null);
});

test("changed, disabled and invalid plugins add nothing until enabled again", async (t) => {
  const stateDir = await enabledState(t);
  const skillFile = join(stateDir, "local", "plugins", "unity-tools", "skills", "shader-notes", "SKILL.md");
  writeFileSync(skillFile, "# Shader notes\n\nChanged.\n");
  assert.deepEqual(pluginSkillFolders(stateDir), []);
  assert.deepEqual(pluginRoles(stateDir), []);
  assert.deepEqual(pluginParsers(stateDir), []);
  assert.deepEqual(pluginPresets(stateDir), []);
  assert.throws(() => resolveRole(stateDir, "unity-tools:shader-reviewer"), /Unknown role/);

  await enablePlugin(stateDir, "unity-tools");
  assert.equal(pluginSkillFolders(stateDir).length, 1);
  assert.equal(pluginRoles(stateDir).length, 1);
  await disablePlugin(stateDir, "unity-tools");
  assert.deepEqual(pluginSkillFolders(stateDir), []);
});

test("several enabled plugins come out sorted by plugin id", async (t) => {
  const stateDir = tempDir(t);
  await addPlugin(stateDir, writePluginSource(t, "unity-tools"));
  await addPlugin(stateDir, writePluginSource(t, "alpha-tools"));
  await enablePlugin(stateDir, "unity-tools");
  await enablePlugin(stateDir, "alpha-tools");
  assert.deepEqual(pluginSkillFolders(stateDir).map((entry) => entry.name), [
    "alpha-tools-shader-notes", "unity-tools-shader-notes",
  ]);
  assert.deepEqual(pluginRoles(stateDir).map((role) => role.id), [
    "alpha-tools:shader-reviewer", "unity-tools:shader-reviewer",
  ]);
  assert.deepEqual(pluginParsers(stateDir).map((parser) => parser.id), [
    "alpha-tools:save-game", "unity-tools:save-game",
  ]);
  assert.deepEqual(pluginPresets(stateDir).map((preset) => preset.id), [
    "alpha-tools:unity", "unity-tools:unity",
  ]);
});