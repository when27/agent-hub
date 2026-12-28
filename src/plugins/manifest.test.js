import test from "node:test";
import assert from "node:assert/strict";
import {
  lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_LIST_ITEMS, MAX_SKILLS, readPlugin } from "./manifest.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "hub-plugins-manifest-"));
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
    instructions: "Review shader code.\nBe precise.\tKeep it short.",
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
  endian: "little",
  fields: [{ name: "Version", type: "u32" }],
});

const validPreset = () => ({ version: 1, preset: null, overrides: {} });

function writePlugin(root, {
  manifest = validManifest(), layout = validLayout(), preset = validPreset(),
  skill = true, parser = true, presetFile = true,
} = {}) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "plugin.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2));
  if (skill) {
    const dir = join(root, "skills", "shader-notes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "description.txt"), "Shader notes for agents.");
    writeFileSync(join(dir, "SKILL.md"), "# Shader notes\n\nUse for shader work.\n");
  }
  if (parser) {
    mkdirSync(join(root, "parsers"), { recursive: true });
    writeFileSync(join(root, "parsers", "save-game.json"), typeof layout === "string" ? layout : JSON.stringify(layout, null, 2));
  }
  if (presetFile) {
    mkdirSync(join(root, "presets"), { recursive: true });
    writeFileSync(join(root, "presets", "unity.json"), typeof preset === "string" ? preset : JSON.stringify(preset, null, 2));
  }
  return root;
}

function pluginIn(t, options) {
  return writePlugin(join(tempDir(t), "plugin"), options);
}

function removeLink(path) {
  try {
    unlinkSync(path);
  } catch {
    try { rmdirSync(path); } catch { /* the parent cleanup handles it */ }
  }
}

test("reads a valid plugin with its skills, roles, parsers, presets and stable hash", (t) => {
  const root = pluginIn(t);
  writeFileSync(join(root, "LICENSE"), "MIT\n");
  writeFileSync(join(root, "README.md"), "# Unity tools\n\nRead me.\n");
  const result = readPlugin(root);
  assert.equal(result.ok, true, result.error);
  const { plugin } = result;
  assert.equal(plugin.id, "unity-tools");
  assert.equal(plugin.title, "Unity tools");
  assert.equal(plugin.description, "Tools for Unity projects.");
  assert.equal(plugin.folder, root);
  assert.match(plugin.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(plugin.skills, [{ name: "shader-notes", folder: join(root, "skills", "shader-notes") }]);
  assert.deepEqual(plugin.roles, [{
    id: "shader-reviewer",
    title: "Shader reviewer",
    base: "auditor",
    instructions: "Review shader code.\nBe precise.\tKeep it short.",
  }]);
  assert.deepEqual(plugin.parsers, [validLayout()]);
  assert.equal(plugin.presets.length, 1);
  assert.equal(plugin.presets[0].name, "unity");
  assert.equal(plugin.presets[0].document.version, 1);
  assert.equal(plugin.presets[0].document.preset, null);
  assert.equal(plugin.presets[0].document.overrides.reader, null);
  assert.equal(typeof plugin.presets[0].document.overrides, "object");
});

test("refuses missing folders, bad manifests and every manifest rule", (t) => {
  assert.equal(readPlugin(join(tempDir(t), "missing")).ok, false);
  for (const bad of [undefined, null, 42, ""]) {
    assert.equal(readPlugin(bad).ok, false);
  }
  const filePath = join(tempDir(t), "file.txt");
  writeFileSync(filePath, "not a folder");
  assert.match(readPlugin(filePath).error, /not a directory/);

  const noManifest = join(tempDir(t), "empty");
  mkdirSync(noManifest);
  assert.match(readPlugin(noManifest).error, /missing plugin\.json/);
  assert.match(readPlugin(pluginIn(t, { manifest: "{bad" })).error, /valid JSON/);
  assert.match(readPlugin(pluginIn(t, { manifest: "[]" })).error, /plain JSON object/);
  const bigManifest = JSON.stringify({ ...validManifest(), description: "x".repeat(70 * 1024) });
  assert.match(readPlugin(pluginIn(t, { manifest: bigManifest })).error, /plugin\.json is larger/);

  const refusals = [
    [validManifest({ extra: 1 }), /unknown key/],
    [validManifest({ version: 2 }), /version/],
    [validManifest({ version: "1" }), /version/],
    [validManifest({ id: "Bad Id" }), /id/],
    [validManifest({ id: ".." }), /id/],
    [validManifest({ id: "a".repeat(41) }), /id/],
    [validManifest({ id: null }), /id/],
    [validManifest({ title: "" }), /title/],
    [validManifest({ title: "a\nb" }), /control/],
    [validManifest({ title: "x".repeat(201) }), /title/],
    [validManifest({ description: "" }), /description/],
    [validManifest({ description: "a\nb" }), /control/],
    [validManifest({ description: "x".repeat(301) }), /at most 300/],
    [validManifest({ skills: "shader-notes" }), /skills/],
    [validManifest({ skills: Array.from({ length: 51 }, (_, i) => `s${i}`) }), /at most 50/],
    [validManifest({ parsers: Array.from({ length: 21 }, (_, i) => `p${i}`) }), /at most 20/],
    [validManifest({ presets: Array.from({ length: 21 }, (_, i) => `p${i}`) }), /at most 20/],
    [validManifest({ skills: ["shader-notes", "shader-notes"] }), /repeats/],
    [validManifest({ skills: ["../evil"] }), /skills entry/],
    [validManifest({ parsers: ["save-game", "save-game"] }), /repeats/],
    [validManifest({ presets: ["unity", "unity"] }), /repeats/],
    [validManifest({ roles: "shader-reviewer" }), /roles/],
    [validManifest({ roles: [{ id: "r", title: "R", base: "auditor" }] }), /missing required field/],
    [validManifest({ roles: [{ id: "r", title: "R", base: "auditor", instructions: "x", extra: 1 }] }), /unknown key/],
    [validManifest({ roles: [{ id: "Bad", title: "R", base: "auditor", instructions: "x" }] }), /id/],
    [validManifest({ roles: [{ id: "r", title: "", base: "auditor", instructions: "x" }] }), /title/],
    [validManifest({ roles: [{ id: "r", title: "R", base: "wizard", instructions: "x" }] }), /base must be one of/],
    [validManifest({ roles: [{ id: "r", title: "R", base: "auditor", instructions: "  " }] }), /instructions/],
    [validManifest({ roles: [{ id: "r", title: "R", base: "auditor", instructions: "x".repeat(2001) }] }), /at most 2000/],
    [validManifest({ roles: [{ id: "r", title: "R", base: "auditor", instructions: "a\u0001b" }] }), /control characters/],
    [validManifest({ roles: [
      { id: "r", title: "R", base: "auditor", instructions: "x" },
      { id: "r", title: "S", base: "reader", instructions: "y" },
    ] }), /repeats/],
    [validManifest({ roles: Array.from({ length: 21 }, (_, i) => ({ id: `r${i}`, title: "R", base: "reader", instructions: "x" })) }), /at most 20/],
  ];
  for (const [manifest, pattern] of refusals) {
    const result = readPlugin(pluginIn(t, { manifest }));
    assert.equal(result.ok, false, JSON.stringify(manifest).slice(0, 120));
    assert.match(result.error, pattern, JSON.stringify(manifest).slice(0, 120));
  }
  const limits = readPlugin(pluginIn(t, { manifest: validManifest({
    roles: [{ id: "r", title: "R", base: "reader", instructions: "x".repeat(2000) }],
  }) }));
  assert.equal(limits.ok, true, limits.error);

  assert.equal(MAX_SKILLS, 50);
  assert.equal(MAX_LIST_ITEMS, 20);
  const fiftySkills = readPlugin(pluginIn(t, { manifest: validManifest({
    skills: Array.from({ length: 50 }, (_, i) => `s${i}`),
  }) }));
  assert.equal(fiftySkills.ok, false);
  assert.match(fiftySkills.error, /missing/, "50 skills pass the list limit and reach the folder check");
});

test("checks every listed skill, parser and preset, and validates text files", (t) => {
  assert.match(readPlugin(pluginIn(t, { skill: false })).error, /missing/);
  assert.match(readPlugin(pluginIn(t, { parser: false })).error, /missing/);
  assert.match(readPlugin(pluginIn(t, { presetFile: false })).error, /missing/);
  assert.match(readPlugin(pluginIn(t, { layout: "{oops" })).error, /invalid/);
  assert.match(readPlugin(pluginIn(t, { layout: { ...validLayout(), fields: [] } })).error, /invalid/);
  const badPreset = { version: 99, preset: null, overrides: {} };
  assert.match(readPlugin(pluginIn(t, { preset: badPreset })).error, /invalid/);

  const skillRoot = pluginIn(t);
  const skillDir = join(skillRoot, "skills", "shader-notes");
  rmSync(join(skillDir, "description.txt"));
  assert.match(readPlugin(skillRoot).error, /missing description\.txt/);

  for (const [text, pattern] of [
    ["   ", /must not be empty/],
    ["x".repeat(181), /at most 180/],
    ["a\nb", /control characters/],
    ["a\u0007b", /control characters/],
  ]) {
    const root = pluginIn(t);
    writeFileSync(join(root, "skills", "shader-notes", "description.txt"), text);
    assert.match(readPlugin(root).error, pattern, JSON.stringify(text.slice(0, 20)));
  }

  const emptyDescription = pluginIn(t);
  writeFileSync(join(emptyDescription, "skills", "shader-notes", "description.txt"), "x".repeat(180));
  assert.equal(readPlugin(emptyDescription).ok, true);
  writeFileSync(join(emptyDescription, "skills", "shader-notes", "description.txt"), "  Valid description.\n");
  assert.equal(readPlugin(emptyDescription).ok, true, "a trailing newline is trimmed");

  const multiline = pluginIn(t);
  writeFileSync(join(multiline, "notes.txt"), "first line\nsecond line\twith tab\n");
  assert.equal(readPlugin(multiline).ok, true, "a text file may span several lines");
  const badText = pluginIn(t);
  writeFileSync(join(badText, "notes.txt"), "ok\u0007bad");
  assert.match(readPlugin(badText).error, /control characters/);

  const noMarkdown = pluginIn(t);
  rmSync(join(noMarkdown, "skills", "shader-notes", "SKILL.md"));
  assert.match(readPlugin(noMarkdown).error, /at least one \.md/);

  const emptyMarkdown = pluginIn(t);
  writeFileSync(join(emptyMarkdown, "skills", "shader-notes", "SKILL.md"), "  \n");
  assert.match(readPlugin(emptyMarkdown).error, /empty Markdown/);

  const badMarkdown = pluginIn(t);
  writeFileSync(join(badMarkdown, "skills", "shader-notes", "SKILL.md"), "ok\u0008bad");
  assert.match(readPlugin(badMarkdown).error, /control characters/);

  const duplicateLayout = pluginIn(t);
  writeFileSync(join(duplicateLayout, "parsers", "other.json"), JSON.stringify(validLayout()));
  writeFileSync(join(duplicateLayout, "plugin.json"), JSON.stringify(validManifest({ parsers: ["save-game", "other"] })));
  assert.match(readPlugin(duplicateLayout).error, /repeats the layout id/);
});

test("file types, depth, count and size limits are enforced", (t) => {
  const badType = pluginIn(t);
  writeFileSync(join(badType, "run.js"), "export default 1;");
  assert.match(readPlugin(badType).error, /not allowed/);
  assert.match(readPlugin(pluginIn(t, { manifest: validManifest() })).error ?? "", /^$/);

  const deep = pluginIn(t);
  mkdirSync(join(deep, "a", "b", "c", "d"), { recursive: true });
  writeFileSync(join(deep, "a", "b", "c", "d", "e.txt"), "too deep");
  assert.match(readPlugin(deep).error, /nested deeper/);
  const atLimit = pluginIn(t);
  mkdirSync(join(atLimit, "a", "b", "c"), { recursive: true });
  writeFileSync(join(atLimit, "a", "b", "c", "file.txt"), "depth four");
  assert.equal(readPlugin(atLimit).ok, true, "a file at depth four is allowed");

  const manyFiles = pluginIn(t);
  for (let index = 0; index < 196; index += 1) writeFileSync(join(manyFiles, `file${index}.txt`), "x");
  assert.match(readPlugin(manyFiles).error, /at most 200 files/);
  const justUnder = pluginIn(t);
  for (let index = 0; index < 195; index += 1) writeFileSync(join(justUnder, `file${index}.txt`), "x");
  assert.equal(readPlugin(justUnder).ok, true, "200 files in total are allowed");

  const large = pluginIn(t);
  writeFileSync(join(large, "big.txt"), "x".repeat(2 * 1024 * 1024));
  assert.match(readPlugin(large).error, /larger than/);
});

test("hash is stable across folder location and file order, and changes with a rename", (t) => {
  const parent = tempDir(t);
  const first = writePlugin(join(parent, "first"));
  const second = writePlugin(join(parent, "second"));
  const fromFirst = readPlugin(first);
  const fromSecond = readPlugin(second);
  assert.equal(fromFirst.ok, true);
  assert.equal(fromSecond.ok, true);
  assert.equal(fromFirst.plugin.hash, fromSecond.plugin.hash, "same contents in another folder and write order");

  writeFileSync(join(first, "notes.txt"), "same");
  writeFileSync(join(second, "notes.txt"), "same");
  const withFile = readPlugin(first).plugin.hash;
  renameSync(join(second, "notes.txt"), join(second, "renamed.txt"));
  const renamed = readPlugin(second).plugin.hash;
  assert.notEqual(withFile, renamed, "a renamed file changes the hash");
  writeFileSync(join(first, "notes.txt"), "changed");
  assert.notEqual(readPlugin(first).plugin.hash, withFile, "changed content changes the hash");
});

test("refuses a link or junction inside the plugin folder", (t) => {
  const parent = tempDir(t);
  const root = writePlugin(join(parent, "plugin"));
  const target = join(parent, "outside");
  mkdirSync(target);
  writeFileSync(join(target, "secret.txt"), "outside");
  const link = join(root, "linked");
  let made = false;
  try {
    symlinkSync(target, link, "junction");
    made = true;
  } catch {
    try {
      symlinkSync(join(target, "secret.txt"), link, "file");
      made = true;
    } catch {
      made = false;
    }
  }
  if (!made) {
    t.skip("This system does not allow creating links or junctions in the test folder.");
    return;
  }
  try {
    const result = readPlugin(root);
    assert.equal(result.ok, false);
    assert.match(result.error, /links or junctions/);
  } finally {
    removeLink(link);
  }
  const rootLink = join(parent, "plugin-link");
  let rootLinkMade = false;
  try {
    symlinkSync(root, rootLink, "junction");
    rootLinkMade = true;
  } catch {
    rootLinkMade = false;
  }
  if (rootLinkMade) {
    try {
      const result = readPlugin(rootLink);
      assert.equal(result.ok, false);
      assert.match(result.error, /link or junction/);
    } finally {
      removeLink(rootLink);
    }
  }
  assert.equal(lstatSync(root).isDirectory(), true);
});
