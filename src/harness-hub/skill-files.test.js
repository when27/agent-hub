import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MY_SKILLS, SKILL_TEXT_LIMIT, listSkillFiles, readSkillFile, removeSkillFile, saveSkillFile, skillProblem,
} from "./skill-files.js";
import {
  addPlugin, disablePlugin, enablePlugin, listPlugins, pluginLockReason, pluginsFolder,
} from "../plugins/store.js";
import { pluginSkillFolders } from "../plugins/extensions.js";
import { CORE_LIMIT } from "../skills.js";
import { MANIFEST_FILE } from "../plugins/manifest.js";

function tempDir(t, prefix = "hub-skill-files-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makePlaces(t) {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const skillsRoot = join(root, "skills");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(skillsRoot, { recursive: true });
  return { root, stateDir, skillsRoot };
}

function writeSkill(root, name, { description, main, files = {}, topics = {} } = {}) {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  if (description !== undefined) writeFileSync(join(folder, "description.txt"), description);
  if (main !== undefined) writeFileSync(join(folder, "SKILL.md"), main);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(folder, file), text);
  for (const [topic, text] of Object.entries(topics)) {
    mkdirSync(join(folder, "topics"), { recursive: true });
    writeFileSync(join(folder, "topics", `${topic}.md`), text);
  }
  return folder;
}

function writePluginSource(root, { id, title, description = "Tools.", skills = ["shader-notes"] }) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, MANIFEST_FILE), JSON.stringify({
    version: 1, id, title, description, skills,
  }, null, 2));
  for (const skill of skills) {
    const folder = join(root, "skills", skill);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "description.txt"), "Shader notes for agents.\n");
    writeFileSync(join(folder, "SKILL.md"), "# Shader notes\n\nUse for shader work.\n");
  }
  return root;
}

async function installedPlugin(t, places, options) {
  const source = writePluginSource(join(tempDir(t), "source"), options);
  await addPlugin(places.stateDir, source);
  await enablePlugin(places.stateDir, options.id);
  return {
    source,
    folder: join(pluginsFolder(places.stateDir), options.id),
  };
}

function installedFolder(places, id) {
  return join(pluginsFolder(places.stateDir), id);
}

function removeLink(path) {
  try {
    unlinkSync(path);
  } catch {
    try { rmdirSync(path); } catch { /* cleanup */ }
  }
}

test("listSkillFiles groups my, hub and plugins with file keys, names and titles", async (t) => {
  const places = makePlaces(t);
  writeSkill(places.skillsRoot, "beta", {
    description: "Beta skill.\n",
    main: "# Beta\n",
    files: { "notes.md": "Notes.\n", "SKILL.md.new": "Stale.\n" },
    topics: { rust: "# Rust\n", go: "# Go\n" },
  });
  writeSkill(places.skillsRoot, "alpha", { main: "# Alpha\n" });
  writeSkill(places.skillsRoot, "core", { description: "Core rules.\n", main: "# Core\n" });
  writeSkill(places.skillsRoot, "Bad_Name", { main: "# Ignored\n" });
  writeFileSync(join(places.skillsRoot, "loose.md"), "Loose\n");
  writeSkill(places.skillsRoot, "beta-not-topics", { main: "# Fine\n" });
  mkdirSync(join(places.skillsRoot, "beta", "topics"), { recursive: true });
  writeFileSync(join(places.skillsRoot, "beta", "topics", "Not a topic.md"), "Ignored\n");

  await installedPlugin(t, places, { id: "zeta", title: "Alpha tools", description: "Alpha desc." });
  await installedPlugin(t, places, { id: "alpha", title: "Zeta tools", description: "Zeta desc." });

  const list = listSkillFiles(places);
  assert.deepEqual(list.groups.map((group) => group.id), ["my", "hub", "plugin:zeta", "plugin:alpha"]);
  assert.deepEqual(list.groups[0], {
    id: "my",
    title: "My skills",
    description: "Skills that you added in Harness Hub.",
    canAdd: true,
    locked: "",
  });
  assert.equal(list.groups[1].id, "hub");
  assert.equal(list.groups[1].title, "Agent Hub");
  assert.equal(list.groups[1].canAdd, false);
  assert.equal(list.groups[1].locked, "");
  assert.deepEqual(list.groups[2], {
    id: "plugin:zeta",
    title: "Alpha tools",
    description: "Alpha desc.",
    canAdd: false,
    locked: "",
  });
  assert.equal(list.groups[3].title, "Zeta tools");

  const byKey = new Map(list.files.map((file) => [file.key, file]));
  assert.deepEqual(byKey.get("hub/beta/SKILL.md"), {
    key: "hub/beta/SKILL.md",
    group: "hub",
    name: "beta",
    title: "beta",
    topic: "",
    file: "SKILL.md",
    description: "Beta skill.",
    bytes: 7,
    isCore: false,
    canRemove: false,
  });
  assert.equal(byKey.get("hub/beta/notes.md").title, "notes");
  assert.equal(byKey.get("hub/beta/notes.md").description, "");
  assert.deepEqual(byKey.get("hub/beta/topics/go.md"), {
    key: "hub/beta/topics/go.md",
    group: "hub",
    name: "beta/go",
    title: "go",
    topic: "go",
    file: "topics/go.md",
    description: "",
    bytes: 5,
    isCore: false,
    canRemove: false,
  });
  assert.equal(byKey.has("hub/beta/SKILL.md.new"), false);
  assert.equal(byKey.has("hub/beta/topics/Not a topic.md"), false);
  assert.equal(list.files.some((file) => file.key.startsWith("hub/Bad_Name/")), false);
  assert.equal(list.files.some((file) => file.key.includes("loose")), false);
  assert.equal(byKey.get("hub/core/SKILL.md").isCore, true);
  assert.equal(byKey.get("hub/beta/SKILL.md").isCore, false);
  assert.equal(byKey.get("hub/alpha/SKILL.md").description, "");

  assert.deepEqual(byKey.get("plugin:zeta/shader-notes/SKILL.md"), {
    key: "plugin:zeta/shader-notes/SKILL.md",
    group: "plugin:zeta",
    name: "zeta-shader-notes",
    title: "shader-notes",
    topic: "",
    file: "SKILL.md",
    description: "Shader notes for agents.",
    bytes: Buffer.byteLength("# Shader notes\n\nUse for shader work.\n"),
    isCore: false,
    canRemove: false,
  });

  const hubSkills = list.files.filter((file) => file.group === "hub").map((file) => file.key);
  assert.deepEqual(hubSkills.slice(0, 8), [
    "hub/alpha/SKILL.md",
    "hub/beta/SKILL.md",
    "hub/beta/notes.md",
    "hub/beta/topics/go.md",
    "hub/beta/topics/rust.md",
    "hub/beta-not-topics/SKILL.md",
    "hub/core/SKILL.md",
  ]);
});

test("the whole life of an own skill: create, read, edit, topic, remove, and agents see it", async (t) => {
  const places = makePlaces(t);
  assert.deepEqual(listSkillFiles(places).files, []);
  assert.equal(listSkillFiles(places).groups[0].locked, "");

  const created = await saveSkillFile(places, {
    key: "",
    name: "release-notes",
    description: "Release notes for releases.",
    text: "# Release notes\n\nFirst version.\n",
    revision: "",
  });
  assert.deepEqual(created, { key: "my/release-notes/SKILL.md" });
  const pluginFolder = installedFolder(places, "my");
  assert.equal(existsSync(join(pluginFolder, "skills", "release-notes", "SKILL.md")), true);
  assert.equal(readFileSync(join(pluginFolder, "skills", "release-notes", "description.txt"), "utf8").trim(), "Release notes for releases.");
  assert.deepEqual(JSON.parse(readFileSync(join(pluginFolder, MANIFEST_FILE), "utf8")).skills, ["release-notes"]);
  assert.deepEqual(pluginSkillFolders(places.stateDir).map((entry) => entry.name), ["my-release-notes"]);
  assert.deepEqual(listPlugins(places.stateDir).map((entry) => [entry.id, entry.state]), [["my", "enabled"]]);

  let list = listSkillFiles(places);
  assert.equal(list.groups[0].locked, "");
  assert.equal(list.files.length, 1);
  assert.deepEqual(list.files[0], {
    key: "my/release-notes/SKILL.md",
    group: "my",
    name: "my-release-notes",
    title: "release-notes",
    topic: "",
    file: "SKILL.md",
    description: "Release notes for releases.",
    bytes: Buffer.byteLength("# Release notes\n\nFirst version.\n"),
    isCore: false,
    canRemove: true,
  });

  let file = readSkillFile(places, "my/release-notes/SKILL.md");
  assert.equal(file.key, "my/release-notes/SKILL.md");
  assert.equal(file.text, "# Release notes\n\nFirst version.\n");
  assert.equal(file.description, "Release notes for releases.");
  assert.match(file.revision, /^[a-f0-9]{32}$/);
  const firstRevision = file.revision;

  const edited = await saveSkillFile(places, {
    key: "my/release-notes/SKILL.md",
    name: "release-notes",
    description: "Better release notes.",
    text: "# Release notes\n\nSecond version.\n",
    revision: firstRevision,
  });
  assert.deepEqual(edited, { key: "my/release-notes/SKILL.md" });
  file = readSkillFile(places, "my/release-notes/SKILL.md");
  assert.equal(file.text, "# Release notes\n\nSecond version.\n");
  assert.equal(file.description, "Better release notes.");
  assert.notEqual(file.revision, firstRevision);
  assert.equal(readFileSync(join(pluginFolder, "skills", "release-notes", "description.txt"), "utf8").trim(), "Better release notes.");
  const secondRevision = file.revision;

  await assert.rejects(saveSkillFile(places, {
    key: "my/release-notes/SKILL.md",
    name: "release-notes",
    description: "Stale.",
    text: "# Stale\n",
    revision: firstRevision,
  }), (error) => {
    assert.equal(error.code, "CONFLICT");
    assert.equal(error.message, "This skill was changed somewhere else since you opened it. Open it again to see the new text.");
    return true;
  });
  assert.equal(readSkillFile(places, "my/release-notes/SKILL.md").text, "# Release notes\n\nSecond version.\n");

  const topic = await saveSkillFile(places, {
    key: "",
    name: "release-notes/german",
    description: "",
    text: "# German\n\nHinweise.\n",
    revision: "",
  });
  assert.deepEqual(topic, { key: "my/release-notes/topics/german.md" });
  list = listSkillFiles(places);
  const topicEntry = list.files.find((entry) => entry.key === "my/release-notes/topics/german.md");
  assert.deepEqual(topicEntry, {
    key: "my/release-notes/topics/german.md",
    group: "my",
    name: "my-release-notes/german",
    title: "german",
    topic: "german",
    file: "topics/german.md",
    description: "",
    bytes: Buffer.byteLength("# German\n\nHinweise.\n"),
    isCore: false,
    canRemove: true,
  });
  let topicFile = readSkillFile(places, "my/release-notes/topics/german.md");
  assert.equal(topicFile.text, "# German\n\nHinweise.\n");
  assert.equal(topicFile.description, "");
  assert.deepEqual(JSON.parse(readFileSync(join(pluginFolder, MANIFEST_FILE), "utf8")).skills, ["release-notes"]);

  await saveSkillFile(places, {
    key: "my/release-notes/topics/german.md",
    name: "release-notes",
    description: "ignored for topics",
    text: "# German\n\nNeu.\n",
    revision: topicFile.revision,
  });
  topicFile = readSkillFile(places, "my/release-notes/topics/german.md");
  assert.equal(topicFile.text, "# German\n\nNeu.\n");
  assert.equal(topicFile.description, "");
  assert.equal(readFileSync(join(pluginFolder, "skills", "release-notes", "description.txt"), "utf8").trim(), "Better release notes.");

  for (const name of ["release-notes", "release-notes/german", "missing/german"]) {
    await assert.rejects(saveSkillFile(places, {
      key: "", name, description: "x", text: "# x\n", revision: "",
    }), (error) => {
      assert.equal(error.code, "REFUSED");
      return true;
    }, name);
  }

  const second = await saveSkillFile(places, {
    key: "",
    name: "second",
    description: "Second skill.",
    text: "# Second\n",
    revision: "",
  });
  assert.equal(second.key, "my/second/SKILL.md");
  assert.deepEqual(JSON.parse(readFileSync(join(pluginFolder, MANIFEST_FILE), "utf8")).skills, ["release-notes", "second"]);

  const french = await saveSkillFile(places, {
    key: "",
    name: "release-notes/french",
    description: "",
    text: "# French\n",
    revision: "",
  });
  assert.equal(french.key, "my/release-notes/topics/french.md");
  const germanNow = readSkillFile(places, "my/release-notes/topics/german.md");
  await removeSkillFile(places, { key: "my/release-notes/topics/german.md", revision: germanNow.revision });
  assert.equal(readSkillFile(places, "my/release-notes/topics/german.md"), undefined);
  assert.equal(existsSync(join(pluginFolder, "skills", "release-notes", "topics", "german.md")), false);
  assert.equal(existsSync(join(pluginFolder, "skills", "release-notes", "topics", "french.md")), true);
  assert.deepEqual(JSON.parse(readFileSync(join(pluginFolder, MANIFEST_FILE), "utf8")).skills, ["release-notes", "second"]);

  const main = { key: "my/release-notes/SKILL.md", revision: secondRevision };
  assert.equal(readSkillFile(places, main.key).revision, secondRevision, "a topic does not change the main file's revision");
  await assert.rejects(removeSkillFile(places, main), {
    code: "REFUSED", message: "Remove what belongs to it first: topics/french.md.",
  });
  const french2 = readSkillFile(places, french.key);
  await removeSkillFile(places, { key: french.key, revision: french2.revision });
  assert.deepEqual(await removeSkillFile(places, main), { key: main.key });
  assert.equal(existsSync(join(pluginFolder, "skills", "release-notes")), false);
  assert.deepEqual(JSON.parse(readFileSync(join(pluginFolder, MANIFEST_FILE), "utf8")).skills, ["second"]);
  assert.deepEqual(pluginSkillFolders(places.stateDir).map((entry) => entry.name), ["my-second"]);

  const secondNow = readSkillFile(places, "my/second/SKILL.md");
  await removeSkillFile(places, { key: "my/second/SKILL.md", revision: secondNow.revision });
  assert.deepEqual(JSON.parse(readFileSync(join(pluginFolder, MANIFEST_FILE), "utf8")).skills, []);
  assert.deepEqual(listPlugins(places.stateDir).map((entry) => [entry.id, entry.state]), [["my", "enabled"]]);
  assert.deepEqual(pluginSkillFolders(places.stateDir), []);
  list = listSkillFiles(places);
  assert.deepEqual(list.groups[0], { ...MY_SKILLS, canAdd: true, locked: "" });
  assert.deepEqual(list.files, []);
});

test("save and remove refuse a stale revision on an own skill without changing anything", async (t) => {
  const places = makePlaces(t);
  await saveSkillFile(places, {
    key: "", name: "notes", description: "Notes.", text: "# Notes\n", revision: "",
  });
  const file = readSkillFile(places, "my/notes/SKILL.md");
  const before = readSkillFile(places, "my/notes/SKILL.md");
  await assert.rejects(removeSkillFile(places, { key: "my/notes/SKILL.md", revision: "0".repeat(32) }), (error) => {
    assert.equal(error.code, "CONFLICT");
    return true;
  });
  assert.deepEqual(readSkillFile(places, "my/notes/SKILL.md"), before);
  await removeSkillFile(places, { key: "my/notes/SKILL.md", revision: file.revision });
  assert.equal(readSkillFile(places, "my/notes/SKILL.md"), undefined);
});

test("own skills stay readable and locked when the my plugin is off, changed or broken", async (t) => {
  const places = makePlaces(t);
  await saveSkillFile(places, {
    key: "", name: "release-notes", description: "Notes.", text: "# Notes\n", revision: "",
  });
  const key = "my/release-notes/SKILL.md";
  const folder = installedFolder(places, "my");
  const skillFile = join(folder, "skills", "release-notes", "SKILL.md");

  await disablePlugin(places.stateDir, "my");
  let list = listSkillFiles(places);
  const offMessage = '"My skills" is off. Turn it on first: agent-hub plugins enable my';
  assert.equal(list.groups[0].locked, offMessage);
  assert.equal(list.groups[0].canAdd, true);
  assert.equal(list.files.length, 1);
  assert.equal(list.files[0].canRemove, false);
  assert.equal(readSkillFile(places, key).text, "# Notes\n");
  await assert.rejects(saveSkillFile(places, {
    key, name: "release-notes", description: "Notes.", text: "# Changed\n", revision: readSkillFile(places, key).revision,
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.equal(error.message, offMessage);
    return true;
  });
  await assert.rejects(removeSkillFile(places, { key, revision: readSkillFile(places, key).revision }), (error) => {
    assert.equal(error.message, offMessage);
    return true;
  });

  await enablePlugin(places.stateDir, "my");
  writeFileSync(skillFile, "# Changed outside.\n");
  const changedState = readFileSync(join(places.stateDir, "local", "plugins.json"), "utf8");
  list = listSkillFiles(places);
  const changedMessage = 'The files of "My skills" were changed outside this window, so it is off. Read them, then run: agent-hub plugins enable my';
  assert.equal(list.groups[0].locked, changedMessage);
  assert.equal(list.files.length, 1);
  assert.equal(list.files[0].canRemove, false);
  assert.equal(readSkillFile(places, key).text, "# Changed outside.\n");
  await assert.rejects(saveSkillFile(places, {
    key, name: "release-notes", description: "Notes.", text: "# Another\n", revision: "0".repeat(32),
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.equal(error.message, changedMessage);
    return true;
  });
  assert.equal(readFileSync(skillFile, "utf8"), "# Changed outside.\n");
  assert.equal(readFileSync(join(places.stateDir, "local", "plugins.json"), "utf8"), changedState);
  assert.deepEqual(pluginSkillFolders(places.stateDir), [], "a changed own skill does not reach agents");

  writeFileSync(join(folder, MANIFEST_FILE), "{broken");
  list = listSkillFiles(places);
  assert.equal(list.groups[0].id, "my");
  assert.equal(list.groups[0].locked, listPlugins(places.stateDir)[0].error);
  assert.match(list.groups[0].locked, /valid JSON/);
  assert.deepEqual(list.files, []);
});

test("a file of a plugin changed outside is refused by a save, and the plugin stays off", async (t) => {
  const places = makePlaces(t);
  await savedOwnSkill(places, "notes");
  const folder = installedFolder(places, "my");
  writeFileSync(join(folder, "skills", "notes", "topics.md"), "# extra\n");
  await enablePlugin(places.stateDir, "my");
  await saveSkillFile(places, {
    key: "", name: "notes/german", description: "", text: "# German\n", revision: "",
  });

  const topicPath = join(folder, "skills", "notes", "topics", "german.md");
  const revision = readSkillFile(places, "my/notes/SKILL.md").revision;
  writeFileSync(topicPath, "# Someone else\n");
  const stateBefore = readFileSync(join(places.stateDir, "local", "plugins.json"), "utf8");
  await assert.rejects(saveSkillFile(places, {
    key: "my/notes/SKILL.md",
    name: "notes",
    description: "Notes.",
    text: "# Edited main\n",
    revision,
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.match(error.message, /were changed outside this window/);
    return true;
  });
  assert.equal(readFileSync(join(folder, "skills", "notes", "SKILL.md"), "utf8"), "# Notes\n");
  assert.equal(readFileSync(topicPath, "utf8"), "# Someone else\n");
  assert.equal(readFileSync(join(places.stateDir, "local", "plugins.json"), "utf8"), stateBefore);
  assert.deepEqual(pluginSkillFolders(places.stateDir), []);
});

async function savedOwnSkill(places, name) {
  await saveSkillFile(places, {
    key: "", name, description: "Notes.", text: "# Notes\n", revision: "",
  });
  return `my/${name}/SKILL.md`;
}

test("hub files keep their own line endings, only changed files are written, and BOM is dropped", async (t) => {
  const places = makePlaces(t);
  const folder = writeSkill(places.skillsRoot, "notes", { main: "\uFEFF# Notes\r\n\r\nLine.\r\n" });
  writeFileSync(join(folder, "description.txt"), "Notes skill.\r\n");
  writeFileSync(join(folder, "other.md"), "# Other\n");
  const skillPath = join(folder, "SKILL.md");
  const descriptionPath = join(folder, "description.txt");
  const otherPath = join(folder, "other.md");
  const old = new Date(2020, 0, 1);
  for (const path of [skillPath, descriptionPath, otherPath]) utimesSync(path, old, old);

  let file = readSkillFile(places, "hub/notes/SKILL.md");
  assert.equal(file.text, "# Notes\n\nLine.\n");
  assert.equal(file.description, "Notes skill.");
  assert.equal(readSkillFile(places, "hub/notes/SKILL.md").revision.length, 32);

  const unchanged = await saveSkillFile(places, {
    key: "hub/notes/SKILL.md",
    name: "notes",
    description: "Notes skill.",
    text: "# Notes\n\nLine.\n",
    revision: file.revision,
  });
  assert.deepEqual(unchanged, { key: "hub/notes/SKILL.md" });
  assert.equal(statSync(skillPath).mtimeMs, old.getTime(), "an unchanged text is not written");
  assert.equal(statSync(descriptionPath).mtimeMs, old.getTime(), "an unchanged description is not written");

  await saveSkillFile(places, {
    key: "hub/notes/SKILL.md",
    name: "notes",
    description: "New description.",
    text: "# Notes\n\nLine.\n",
    revision: file.revision,
  });
  assert.equal(statSync(skillPath).mtimeMs, old.getTime(), "only the changed description file is written");
  assert.notEqual(statSync(descriptionPath).mtimeMs, old.getTime());
  assert.equal(readFileSync(descriptionPath, "utf8").trim(), "New description.");

  file = readSkillFile(places, "hub/notes/SKILL.md");
  assert.equal(file.description, "New description.");
  await saveSkillFile(places, {
    key: "hub/notes/SKILL.md",
    name: "notes",
    description: "New description.",
    text: "# Notes\n\nUpdated.\nMore.\n",
    revision: file.revision,
  });
  const raw = readFileSync(skillPath, "utf8");
  assert.equal(raw, "# Notes\r\n\r\nUpdated.\r\nMore.\r\n", "CRLF style is kept and the BOM stays gone");
  assert.equal(statSync(otherPath).mtimeMs, old.getTime(), "another file is not written");

  const other = readSkillFile(places, "hub/notes/other.md");
  assert.equal(other.description, "");
  await saveSkillFile(places, {
    key: "hub/notes/other.md",
    name: "notes",
    description: "ignored\n",
    text: "# Other changed\n",
    revision: other.revision,
  });
  assert.equal(readFileSync(otherPath, "utf8"), "# Other changed\n");
  assert.equal(readFileSync(descriptionPath, "utf8").trim(), "New description.");

  const lfFolder = writeSkill(places.skillsRoot, "plain", { main: "# Plain\n" });
  const lf = readSkillFile(places, "hub/plain/SKILL.md");
  await saveSkillFile(places, {
    key: "hub/plain/SKILL.md", name: "plain", description: "Plain skill.", text: "# Changed\n", revision: lf.revision,
  });
  assert.deepEqual(readdirSync(folder).filter((name) => name.startsWith(".")), []);

  const plain = readSkillFile(places, "hub/plain/SKILL.md");
  assert.equal(readFileSync(join(lfFolder, "SKILL.md"), "utf8"), "# Changed\n");
  await saveSkillFile(places, {
    key: "hub/plain/SKILL.md", name: "plain", description: "Plain skill.", text: "# Changed\n", revision: plain.revision,
  });
  assert.equal(plain.revision, readSkillFile(places, "hub/plain/SKILL.md").revision);
});

test("hub save refuses a stale revision, including a changed description", async (t) => {
  const places = makePlaces(t);
  const folder = writeSkill(places.skillsRoot, "notes", { main: "# Notes\n" });
  const file = readSkillFile(places, "hub/notes/SKILL.md");
  await saveSkillFile(places, {
    key: "hub/notes/SKILL.md", name: "notes", description: "Notes.", text: "# Notes\n", revision: file.revision,
  });
  const savedRevision = readSkillFile(places, "hub/notes/SKILL.md").revision;
  assert.notEqual(savedRevision, file.revision, "the description is part of the revision");
  await saveSkillFile(places, {
    key: "hub/notes/SKILL.md", name: "notes", description: "Notes.", text: "# Notes\n", revision: savedRevision,
  });
  assert.equal(readSkillFile(places, "hub/notes/SKILL.md").revision, savedRevision, "an identical save keeps the revision");

  writeFileSync(join(folder, "SKILL.md"), "# Someone changed it.\n");
  const externallyChanged = readSkillFile(places, "hub/notes/SKILL.md");
  assert.notEqual(externallyChanged.revision, savedRevision);
  await assert.rejects(saveSkillFile(places, {
    key: "hub/notes/SKILL.md", name: "notes", description: "Notes.", text: "# Mine\n", revision: savedRevision,
  }), (error) => {
    assert.equal(error.code, "CONFLICT");
    assert.equal(error.message, "This skill was changed somewhere else since you opened it. Open it again to see the new text.");
    return true;
  });
  assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "# Someone changed it.\n");

  writeFileSync(join(folder, "description.txt"), "Changed description.\n");
  await assert.rejects(saveSkillFile(places, {
    key: "hub/notes/SKILL.md",
    name: "notes",
    description: "Notes.",
    text: "# Someone changed it.\n",
    revision: externallyChanged.revision,
  }), (error) => {
    assert.equal(error.code, "CONFLICT");
    return true;
  });
  assert.equal(readFileSync(join(folder, "description.txt"), "utf8"), "Changed description.\n");
});

test("a hub save that cannot write description.txt fails and puts the old SKILL.md bytes back", async (t) => {
  const places = makePlaces(t);
  const folder = writeSkill(places.skillsRoot, "notes", { main: "\uFEFF# Notes\r\n\r\nOld.\r\n" });
  mkdirSync(join(folder, "description.txt"));
  const skillPath = join(folder, "SKILL.md");
  const before = readFileSync(skillPath);
  const file = readSkillFile(places, "hub/notes/SKILL.md");
  await assert.rejects(saveSkillFile(places, {
    key: "hub/notes/SKILL.md",
    name: "notes",
    description: "Notes skill.",
    text: "# Changed\n",
    revision: file.revision,
  }), (error) => {
    assert.equal(typeof error.code, "string");
    assert.notEqual(error.code, "REFUSED");
    return true;
  });
  assert.deepEqual(readFileSync(skillPath), before, "the old bytes are back");
  assert.equal(statSync(join(folder, "description.txt")).isDirectory(), true);
  assert.deepEqual(readdirSync(folder).filter((name) => name.startsWith(".")), [], "no temporary file is left behind");
});

test("core edits stay within CORE_LIMIT and say the limit and how much it is over", async (t) => {
  const places = makePlaces(t);
  const folder = writeSkill(places.skillsRoot, "core", { description: "Core rules.\n", main: "# x\n" });
  writeFileSync(join(folder, "extra.md"), "y".repeat(100) + "\n");
  const list = listSkillFiles(places);
  assert.equal(list.files.find((entry) => entry.key === "hub/core/SKILL.md").isCore, true);
  assert.equal(list.files.find((entry) => entry.key === "hub/core/extra.md").isCore, true);

  let file = readSkillFile(places, "hub/core/SKILL.md");
  const exactLen = CORE_LIMIT - 2 - 100;
  await saveSkillFile(places, {
    key: "hub/core/SKILL.md",
    name: "core",
    description: "Core rules.",
    text: "x".repeat(exactLen),
    revision: file.revision,
  });
  assert.equal(Buffer.byteLength(readFileSync(join(folder, "SKILL.md"), "utf8").trim()) + 2 + 100, CORE_LIMIT);

  file = readSkillFile(places, "hub/core/SKILL.md");
  await assert.rejects(saveSkillFile(places, {
    key: "hub/core/SKILL.md",
    name: "core",
    description: "Core rules.",
    text: "x".repeat(exactLen + 1),
    revision: file.revision,
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.match(error.message, new RegExp(`${CORE_LIMIT}`));
    assert.match(error.message, /1 byte over/);
    return true;
  });
  assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "x".repeat(exactLen));
});

test("the core rules need no description, and saving them adds none", async (t) => {
  const places = makePlaces(t);
  const folder = writeSkill(places.skillsRoot, "core", { main: "# Old rules\n" });
  const { revision } = readSkillFile(places, "hub/core/SKILL.md");
  await saveSkillFile(places, {
    key: "hub/core/SKILL.md", name: "core", description: "", text: "# New rules\n", revision,
  });
  assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "# New rules\n");
  assert.equal(existsSync(join(folder, "description.txt")), false);
});

test("skillProblem checks names, descriptions, text and every limit", () => {
  const problem = (fields) => skillProblem({ name: "release-notes", description: "A description.", text: "# Text\n", ...fields });
  assert.equal(problem({}), "");
  assert.equal(problem({ description: "d".repeat(180) }), "");
  assert.equal(problem({ name: "a".repeat(40) }), "");
  assert.equal(problem({ name: "release-notes/german", description: undefined }), "", "a topic needs no description");
  assert.equal(problem({ name: undefined }), "", "an existing file keeps its name");
  assert.equal(problem({ text: "x".repeat(SKILL_TEXT_LIMIT) }), "");
  assert.equal(problem({ text: "a\tb\nc" }), "");

  for (const name of ["", "Bad", "-bad", "a".repeat(41), "a/b/c", "a/B", "a/", "/a"]) {
    assert.match(problem({ name }), /small letters, digits and dashes/, JSON.stringify(name));
  }
  for (const description of ["", "   ", "x".repeat(181), "a\nb", "a\tb", "a\u0001b"]) {
    assert.match(problem({ description }), /one line of at most 180 characters/, JSON.stringify(description));
  }
  for (const text of ["", "  \n"]) assert.equal(problem({ text }), "Write the text of the skill.");
  for (const text of ["a\u0000b", "a\u0001b", "a\u007fb"]) assert.match(problem({ text }), /control characters/);
  assert.equal(problem({ text: "x".repeat(SKILL_TEXT_LIMIT + 1) }), "The text is too long. 256 KB fit.");
});

test("Windows reserved names are refused with the name in the message, and console is fine", async (t) => {
  const places = makePlaces(t);
  await saveSkillFile(places, {
    key: "", name: "notes", description: "Notes.", text: "# Notes\n", revision: "",
  });
  const reserved = [["nul", "nul"], ["con", "con"], ["com1", "com1"], ["notes/aux", "aux"]];
  for (const [name, word] of reserved) {
    await assert.rejects(saveSkillFile(places, {
      key: "", name, description: "A description.", text: "# Text\n", revision: "",
    }), (error) => {
      assert.equal(error.code, "REFUSED", name);
      assert.match(error.message, /Windows can't have files called/, name);
      assert.ok(error.message.includes(word), `${name}: ${error.message}`);
      return true;
    }, name);
  }
  assert.deepEqual(listSkillFiles(places).files.map((file) => file.key), ["my/notes/SKILL.md"]);

  const saved = await saveSkillFile(places, {
    key: "", name: "console", description: "Console skill.", text: "# Console\n", revision: "",
  });
  assert.deepEqual(saved, { key: "my/console/SKILL.md" });
  assert.deepEqual(listSkillFiles(places).files.map((file) => file.key).sort(), [
    "my/console/SKILL.md", "my/notes/SKILL.md",
  ]);
});

test("unsafe keys and names never reach a path, and links are not followed", async (t) => {
  const places = makePlaces(t);
  const folder = writeSkill(places.skillsRoot, "safe", { description: "Safe.\n", main: "# Safe\n" });
  const outside = join(places.root, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.md"), "OUTSIDE");
  writeFileSync(join(outside, "outside.md"), "OUTSIDE");

  let linkMade = false;
  const linkFile = join(folder, "linked.md");
  try {
    symlinkSync(join(outside, "secret.md"), linkFile, "file");
    linkMade = true;
  } catch {
    try {
      symlinkSync(outside, join(folder, "linked"), "junction");
      linkMade = true;
    } catch {
      linkMade = false;
    }
  }
  let skillLink = join(places.skillsRoot, "linked-skill");
  let skillLinkMade = false;
  try {
    symlinkSync(outside, skillLink, "junction");
    skillLinkMade = true;
  } catch {
    skillLinkMade = false;
  }
  try {
    const list = listSkillFiles(places);
    assert.equal(list.files.some((file) => file.key.includes("linked")), false);
    assert.equal(list.files.some((file) => file.key.includes("outside")), false);
    if (linkMade) assert.equal(readSkillFile(places, "hub/safe/linked.md"), undefined);
    if (skillLinkMade) assert.equal(readSkillFile(places, "hub/linked-skill/SKILL.md"), undefined);
    assert.equal(readSkillFile(places, "hub/safe/SKILL.md").text, "# Safe\n");

    const weirdKeys = [
      "hub/../../x", "hub/safe/../../x", "my/../plugin.json", "../x", "__proto__", "constructor",
      "hub/safe/linked.md", "x".repeat(10_000), null, 42,
    ];
    for (const key of weirdKeys) {
      assert.equal(readSkillFile(places, key), undefined, String(key).slice(0, 40));
      await assert.rejects(saveSkillFile(places, {
        key, name: "safe", description: "Safe.", text: "# Hack\n", revision: "0".repeat(32),
      }), (error) => error.code === "REFUSED", String(key).slice(0, 40));
      await assert.rejects(removeSkillFile(places, { key, revision: "0".repeat(32) }),
        (error) => error.code === "REFUSED", String(key).slice(0, 40));
    }
    assert.equal(readSkillFile(places, ""), undefined);
    await assert.rejects(removeSkillFile(places, { key: "", revision: "0".repeat(32) }),
      (error) => error.code === "REFUSED");
    await assert.rejects(removeSkillFile(places, {
      key: "hub/safe/SKILL.md", revision: readSkillFile(places, "hub/safe/SKILL.md").revision,
    }), (error) => {
      assert.equal(error.code, "REFUSED");
      assert.match(error.message, /Only skills that you added/);
      return true;
    });

    for (const name of ["../evil", "a/b/c", "Bad", "release-notes/Bad", "a".repeat(41), ""]) {
      await assert.rejects(saveSkillFile(places, {
        key: "", name, description: "A description.", text: "# x\n", revision: "",
      }), (error) => error.code === "REFUSED", JSON.stringify(name));
    }
    assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "# Safe\n");
    assert.equal(readFileSync(join(outside, "outside.md"), "utf8"), "OUTSIDE");
    assert.equal(existsSync(join(places.root, "evil")), false);
    assert.equal(existsSync(join(places.stateDir, "local", "plugins", "my")), false);
  } finally {
    if (skillLinkMade) removeLink(skillLink);
    if (linkMade) {
      removeLink(linkFile);
      removeLink(join(folder, "linked"));
    }
  }
});

test("plugin skills can be edited and stay enabled with the new hash; off and changed plugins are locked", async (t) => {
  const places = makePlaces(t);
  const { folder } = await installedPlugin(t, places, { id: "unity-tools", title: "Unity tools", description: "Tools." });
  const key = "plugin:unity-tools/shader-notes/SKILL.md";
  let list = listSkillFiles(places);
  assert.equal(list.groups.find((group) => group.id === "plugin:unity-tools").locked, "");
  assert.equal(list.files.length, 1);
  assert.equal(list.files[0].key, key);
  assert.equal(list.files[0].canRemove, false);

  let file = readSkillFile(places, key);
  assert.equal(file.description, "Shader notes for agents.");
  assert.equal(readSkillFile(places, "plugin:unity-tools/shader-notes/SKILL.md").text, "# Shader notes\n\nUse for shader work.\n");

  const saved = await saveSkillFile(places, {
    key,
    name: "shader-notes",
    description: "Edited notes.",
    text: "# Shader notes\n\nEdited.\n",
    revision: file.revision,
  });
  assert.deepEqual(saved, { key });
  assert.equal(readFileSync(join(folder, "skills", "shader-notes", "SKILL.md"), "utf8"), "# Shader notes\n\nEdited.\n");
  assert.equal(readFileSync(join(folder, "skills", "shader-notes", "description.txt"), "utf8").trim(), "Edited notes.");
  assert.deepEqual(listPlugins(places.stateDir).map((entry) => [entry.id, entry.state]), [["unity-tools", "enabled"]]);
  assert.deepEqual(pluginSkillFolders(places.stateDir).map((entry) => entry.name), ["unity-tools-shader-notes"]);
  assert.equal(listSkillFiles(places).files[0].description, "Edited notes.");

  await assert.rejects(saveSkillFile(places, {
    key, name: "shader-notes", description: "Stale.", text: "# Stale\n", revision: file.revision,
  }), (error) => {
    assert.equal(error.code, "CONFLICT");
    return true;
  });
  await assert.rejects(removeSkillFile(places, { key, revision: readSkillFile(places, key).revision }), (error) => {
    assert.equal(error.code, "REFUSED");
    return true;
  });

  await disablePlugin(places.stateDir, "unity-tools");
  list = listSkillFiles(places);
  const offMessage = '"Unity tools" is off. Turn it on first: agent-hub plugins enable unity-tools';
  assert.equal(list.groups.find((group) => group.id === "plugin:unity-tools").locked, offMessage);
  assert.equal(list.files.length, 1, "an off plugin's skills stay listed for reading");
  assert.equal(readSkillFile(places, key).text, "# Shader notes\n\nEdited.\n");
  await assert.rejects(saveSkillFile(places, {
    key, name: "shader-notes", description: "Edited notes.", text: "# Off\n", revision: readSkillFile(places, key).revision,
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.equal(error.message, offMessage);
    return true;
  });

  await enablePlugin(places.stateDir, "unity-tools");
  writeFileSync(join(folder, "skills", "shader-notes", "SKILL.md"), "# Changed outside.\n");
  list = listSkillFiles(places);
  const changedMessage = 'The files of "Unity tools" were changed outside this window, so it is off. Read them, then run: agent-hub plugins enable unity-tools';
  assert.equal(list.groups.find((group) => group.id === "plugin:unity-tools").locked, changedMessage);
  assert.equal(list.groups.find((group) => group.id === "plugin:unity-tools").locked, pluginLockReason(listPlugins(places.stateDir)[0]));
  assert.equal(list.files.length, 1);
  assert.equal(readSkillFile(places, key).text, "# Changed outside.\n");
  await assert.rejects(saveSkillFile(places, {
    key, name: "shader-notes", description: "Edited notes.", text: "# Again\n", revision: readSkillFile(places, key).revision,
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.equal(error.message, changedMessage);
    return true;
  });
  assert.deepEqual(pluginSkillFolders(places.stateDir), []);
  assert.equal(readFileSync(join(folder, "skills", "shader-notes", "SKILL.md"), "utf8"), "# Changed outside.\n");
});

test("limits: at most 500 files, oversized files cannot be read, and descriptions are trimmed", async (t) => {
  const places = makePlaces(t);
  writeSkill(places.skillsRoot, "big", { main: "x".repeat(SKILL_TEXT_LIMIT + 1) });
  writeSkill(places.skillsRoot, "exact", { main: "y".repeat(SKILL_TEXT_LIMIT) });
  const big = listSkillFiles(places).files.find((file) => file.key === "hub/big/SKILL.md");
  assert.equal(big.bytes, SKILL_TEXT_LIMIT + 1);
  assert.equal(readSkillFile(places, "hub/big/SKILL.md"), undefined);
  assert.equal(readSkillFile(places, "hub/exact/SKILL.md").text.length, SKILL_TEXT_LIMIT);

  const trimmed = writeSkill(places.skillsRoot, "spacey", {
    description: "  Spaced description.  \n",
    main: "# Spacey\n",
  });
  const entry = listSkillFiles(places).files.find((file) => file.key === "hub/spacey/SKILL.md");
  assert.equal(entry.description, "Spaced description.");
  assert.equal(readSkillFile(places, "hub/spacey/SKILL.md").description, "Spaced description.");

  const tooLongDescription = "d".repeat(5000);
  writeFileSync(join(trimmed, "description.txt"), tooLongDescription);
  assert.equal(listSkillFiles(places).files.find((file) => file.key === "hub/spacey/SKILL.md").description, "");

  const limited = makePlaces(t);
  const many = writeSkill(limited.skillsRoot, "many", { main: "# Many\n" });
  for (let index = 0; index < 510; index += 1) {
    writeFileSync(join(many, `file${String(index).padStart(3, "0")}.md`), "# File\n");
  }
  const capped = listSkillFiles(limited);
  assert.equal(capped.files.length, 500);
  assert.equal(capped.files[0].key, "hub/many/SKILL.md");
  assert.equal(capped.files[1].key, "hub/many/file000.md");
  assert.equal(capped.files[499].key, "hub/many/file498.md");
});

test("editing a skill through the my plugin leaves an invalid change out and keeps the plugin enabled", async (t) => {
  const places = makePlaces(t);
  await saveSkillFile(places, {
    key: "", name: "release-notes", description: "Notes.", text: "# Notes\n", revision: "",
  });
  const folder = installedFolder(places, "my");
  const stateBefore = readFileSync(join(places.stateDir, "local", "plugins.json"), "utf8");
  await assert.rejects(saveSkillFile(places, {
    key: "", name: "release-notes", description: "Other.", text: "# Other\n", revision: "",
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    return true;
  });
  assert.equal(readFileSync(join(places.stateDir, "local", "plugins.json"), "utf8"), stateBefore);
  assert.equal(readFileSync(join(folder, "skills", "release-notes", "SKILL.md"), "utf8"), "# Notes\n");
  assert.deepEqual(listPlugins(places.stateDir).map((entry) => [entry.id, entry.state]), [["my", "enabled"]]);
});
