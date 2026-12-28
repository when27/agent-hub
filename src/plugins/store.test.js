import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlugin } from "./manifest.js";
import {
  addPlugin, disablePlugin, editPlugin, enablePlugin, enabledPlugins, listPlugins, pluginLockReason,
  pluginStateError, pluginsFolder, removePlugin, pluginStatePath, repairPlugins,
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

test("editPlugin changes an enabled plugin, pins the edited copy and leaves no leftovers", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  const first = await addPlugin(stateDir, source);
  await enablePlugin(stateDir, "unity-tools");
  const folder = join(pluginsFolder(stateDir), "unity-tools");
  const result = await editPlugin(stateDir, "unity-tools", async (tempFolder, plugin) => {
    assert.equal(plugin.id, "unity-tools");
    assert.equal(plugin.title, "Unity tools");
    assert.equal(tempFolder.startsWith(folder + "-"), false, "the copy is beside the installed folder");
    assert.notEqual(tempFolder, folder);
    await Promise.resolve();
    writeFileSync(join(tempFolder, "skills", "shader-notes", "SKILL.md"), "# Shader notes\n\nEdited.\n");
  });
  assert.equal(result.id, "unity-tools");
  assert.equal(result.folder, folder);
  assert.equal(readFileSync(join(folder, "skills", "shader-notes", "SKILL.md"), "utf8"), "# Shader notes\n\nEdited.\n");
  assert.equal(readFileSync(join(source, "skills", "shader-notes", "SKILL.md"), "utf8"), "# Shader notes\n\nUse for shader work.\n");
  const listed = listPlugins(stateDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].state, "enabled");
  const installed = readPlugin(folder);
  assert.equal(installed.ok, true, installed.error);
  assert.equal(listed[0].plugin.hash, installed.plugin.hash);
  assert.equal(result.hash, installed.plugin.hash);
  assert.notEqual(installed.plugin.hash, first.hash);
  assert.deepEqual(enabledPlugins(stateDir).map((plugin) => plugin.id), ["unity-tools"]);
  const stateEntry = JSON.parse(readFileSync(pluginStatePath(stateDir), "utf8")).plugins["unity-tools"];
  assert.equal(stateEntry.hash, installed.plugin.hash, "the hash of the validated copy is pinned");
  assert.deepEqual(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".")), []);
});

test("editPlugin refuses off, changed and broken plugins, and names the reason the same way", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  const folder = join(pluginsFolder(stateDir), "unity-tools");
  const stateBefore = readFileSync(pluginStatePath(stateDir), "utf8");
  await assert.rejects(editPlugin(stateDir, "unity-tools", () => {}), (error) => {
    assert.equal(error.message, '"Unity tools" is off. Turn it on first: agent-hub plugins enable unity-tools');
    assert.equal(error.code, "REFUSED");
    return true;
  });
  assert.equal(readFileSync(pluginStatePath(stateDir), "utf8"), stateBefore);
  assert.equal(pluginLockReason(listPlugins(stateDir)[0]), '"Unity tools" is off. Turn it on first: agent-hub plugins enable unity-tools');

  await enablePlugin(stateDir, "unity-tools");
  const enabledState = readFileSync(pluginStatePath(stateDir), "utf8");
  const skillFile = join(folder, "skills", "shader-notes", "SKILL.md");
  writeFileSync(skillFile, "# Changed outside.\n");
  const changedMessage = "The files of \"Unity tools\" were changed outside this window, so it is off. Read them, then run: agent-hub plugins enable unity-tools";
  await assert.rejects(editPlugin(stateDir, "unity-tools", () => {}), (error) => {
    assert.equal(error.message, changedMessage);
    assert.equal(error.code, "REFUSED");
    return true;
  });
  assert.equal(readFileSync(pluginStatePath(stateDir), "utf8"), enabledState);
  assert.equal(listPlugins(stateDir)[0].state, "changed");
  assert.deepEqual(enabledPlugins(stateDir), []);
  assert.equal(pluginLockReason(listPlugins(stateDir)[0]), changedMessage);
  assert.equal(readFileSync(skillFile, "utf8"), "# Changed outside.\n");

  writeFileSync(join(folder, "plugin.json"), "{broken");
  await assert.rejects(editPlugin(stateDir, "unity-tools", () => {}), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.match(error.message, /valid JSON/);
    return true;
  });
  assert.equal(listPlugins(stateDir)[0].state, "invalid");
  assert.equal(pluginLockReason(listPlugins(stateDir)[0]), listPlugins(stateDir)[0].error);
});

test("editPlugin never pins a file changed outside, also while the change callback runs", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  await enablePlugin(stateDir, "unity-tools");
  const folder = join(pluginsFolder(stateDir), "unity-tools");
  const skillFile = join(folder, "skills", "shader-notes", "SKILL.md");
  const stateBefore = readFileSync(pluginStatePath(stateDir), "utf8");
  let changed = false;
  await assert.rejects(editPlugin(stateDir, "unity-tools", (tempFolder) => {
    // Someone changes the installed plugin while the copy is being edited.
    writeFileSync(skillFile, "# Someone else wrote this.\n");
    changed = true;
    writeFileSync(join(tempFolder, "README.md"), "# Edited\n");
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.match(error.message, /were changed outside this window/);
    return true;
  });
  assert.equal(changed, true, "the callback ran before the swap");
  assert.equal(readFileSync(skillFile, "utf8"), "# Someone else wrote this.\n", "the outside change is kept");
  assert.equal(readFileSync(pluginStatePath(stateDir), "utf8"), stateBefore, "state is unchanged");
  assert.equal(listPlugins(stateDir)[0].state, "changed");
  assert.deepEqual(enabledPlugins(stateDir), [], "the unseen change was never enabled");
  assert.equal(existsSync(join(folder, "README.md")), false, "the edit was not installed");
  assert.deepEqual(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".")), []);
});

test("editPlugin leaves the installed plugin and its state untouched when the change fails", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  await enablePlugin(stateDir, "unity-tools");
  const folder = join(pluginsFolder(stateDir), "unity-tools");
  const skillFile = join(folder, "skills", "shader-notes", "SKILL.md");
  const stateBefore = readFileSync(pluginStatePath(stateDir), "utf8");
  const contentBefore = readFileSync(skillFile, "utf8");

  await assert.rejects(editPlugin(stateDir, "unity-tools", (tempFolder) => {
    writeFileSync(join(tempFolder, "skills", "shader-notes", "SKILL.md"), "# Half done.\n");
    throw new Error("boom");
  }), /boom/);
  assert.equal(readFileSync(skillFile, "utf8"), contentBefore);
  assert.equal(readFileSync(pluginStatePath(stateDir), "utf8"), stateBefore);
  assert.equal(listPlugins(stateDir)[0].state, "enabled");
  assert.deepEqual(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".")), []);

  await assert.rejects(editPlugin(stateDir, "unity-tools", (tempFolder) => {
    writeFileSync(join(tempFolder, "skills", "shader-notes", "SKILL.md"), "   \n");
  }), (error) => {
    assert.equal(error.code, "REFUSED");
    assert.match(error.message, /empty Markdown/);
    return true;
  });
  assert.equal(readFileSync(skillFile, "utf8"), contentBefore);
  assert.equal(readFileSync(pluginStatePath(stateDir), "utf8"), stateBefore);
  assert.equal(listPlugins(stateDir)[0].state, "enabled");
  assert.deepEqual(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".")), []);
});

test("editPlugin with create starts a missing plugin from a manifest and enables it", async (t) => {
  const stateDir = tempDir(t);
  const manifest = { title: "My skills", description: "Skills that you added in Harness Hub." };
  const created = await editPlugin(stateDir, "my", (tempFolder, plugin) => {
    assert.equal(plugin.id, "my");
    assert.deepEqual(plugin.skills, []);
    writeFileSync(join(tempFolder, "plugin.json"), JSON.stringify({
      version: 1, id: "my", ...manifest, skills: ["release-notes"],
    }));
    mkdirSync(join(tempFolder, "skills", "release-notes"), { recursive: true });
    writeFileSync(join(tempFolder, "skills", "release-notes", "description.txt"), "Release notes.\n");
    writeFileSync(join(tempFolder, "skills", "release-notes", "SKILL.md"), "# Release notes\n");
  }, { create: manifest });
  assert.equal(created.id, "my");
  assert.equal(created.title, "My skills");
  assert.deepEqual(listPlugins(stateDir).map((entry) => [entry.id, entry.state]), [["my", "enabled"]]);
  const installed = readPlugin(join(pluginsFolder(stateDir), "my"));
  assert.equal(installed.ok, true, installed.error);
  assert.deepEqual(installed.plugin.skills.map((skill) => skill.name), ["release-notes"]);
  assert.deepEqual(enabledPlugins(stateDir).map((plugin) => plugin.id), ["my"]);
  assert.deepEqual(readdirSync(pluginsFolder(stateDir)).filter((name) => name.startsWith(".")), []);

  const emptyState = tempDir(t);
  const empty = await editPlugin(emptyState, "my", () => {}, { create: manifest });
  assert.deepEqual(empty.skills, [], "readPlugin allows a plugin without skills");
  assert.equal(listPlugins(emptyState)[0].state, "enabled");
  assert.equal(listPlugins(emptyState)[0].id, "my");
});

test("editPlugin with create leaves an existing plugin alone and refuses a bad manifest", async (t) => {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t);
  await addPlugin(stateDir, source);
  await assert.rejects(
    editPlugin(stateDir, "unity-tools", () => {}, { create: { title: "Other", description: "Other." } }),
    /is off\. Turn it on first/,
  );
  assert.equal(listPlugins(stateDir)[0].id, "unity-tools");

  const fresh = tempDir(t);
  await assert.rejects(
    editPlugin(fresh, "my", () => {}, { create: { title: "", description: "x" } }),
    /title/,
  );
  assert.deepEqual(listPlugins(fresh), []);
  const leftovers = existsSync(pluginsFolder(fresh))
    ? readdirSync(pluginsFolder(fresh)).filter((name) => name.startsWith(".")) : [];
  assert.deepEqual(leftovers, []);
  assert.equal(existsSync(join(fresh, "local")), false, "a failed create leaves no state folders behind");

  await assert.rejects(editPlugin(fresh, "Bad Id", () => {}), /Invalid plugin id/);
  mkdirSync(join(fresh, "local"), { recursive: true });
  writeFileSync(pluginStatePath(fresh), "{broken");
  await assert.rejects(editPlugin(fresh, "my", () => {}, { create: { title: "My skills", description: "x" } }), /Fix or remove/);
});

const oldFolderName = (id) => `.old-${id}-4242-11111111-1111-1111-1111-111111111111`;

async function installedAndEnabled(t, id = "unity-tools") {
  const stateDir = tempDir(t);
  const source = sourcePlugin(t, { manifest: validManifest({ id }) });
  const installed = await addPlugin(stateDir, source);
  await enablePlugin(stateDir, id);
  return { stateDir, installed, folder: join(pluginsFolder(stateDir), id) };
}

test("repairPlugins puts back a plugin left under its .old name with its enabled hash", async (t) => {
  for (const id of ["unity-tools", "my-12"]) {
    const { stateDir, installed, folder } = await installedAndEnabled(t, id);
    const old = join(pluginsFolder(stateDir), oldFolderName(id));
    renameSync(folder, old);
    assert.deepEqual(listPlugins(stateDir), [], "a crash between the two moves leaves no plugin under its id");
    assert.deepEqual(enabledPlugins(stateDir), []);

    await repairPlugins(stateDir);
    assert.equal(existsSync(folder), true);
    assert.equal(existsSync(old), false);
    const listed = listPlugins(stateDir);
    assert.deepEqual(listed.map((entry) => [entry.id, entry.state]), [[id, "enabled"]]);
    assert.equal(listed[0].plugin.hash, installed.hash);
    assert.deepEqual(enabledPlugins(stateDir).map((plugin) => plugin.id), [id]);
    assert.equal(
      readFileSync(join(folder, "skills", "shader-notes", "SKILL.md"), "utf8"),
      "# Shader notes\n\nUse for shader work.\n",
    );
  }
});

test("editPlugin with create finds a plugin left under its .old name instead of starting empty", async (t) => {
  const { stateDir, folder } = await installedAndEnabled(t);
  const old = join(pluginsFolder(stateDir), oldFolderName("unity-tools"));
  renameSync(folder, old);
  let seen;
  const result = await editPlugin(stateDir, "unity-tools", (tempFolder, plugin) => {
    seen = plugin;
    writeFileSync(join(tempFolder, "README.md"), "# Edited\n");
  }, { create: { title: "My skills", description: "Skills that you added." } });
  assert.deepEqual(seen.skills.map((skill) => skill.name), ["shader-notes"]);
  assert.equal(result.title, "Unity tools");
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(join(folder, "README.md")), true);
  assert.equal(existsSync(join(folder, "skills", "shader-notes", "SKILL.md")), true);
  assert.equal(listPlugins(stateDir)[0].state, "enabled");
});

test("repairPlugins leaves a leftover .old folder beside an existing plugin alone", async (t) => {
  const { stateDir, folder } = await installedAndEnabled(t);
  const leftover = join(pluginsFolder(stateDir), oldFolderName("unity-tools"));
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, "marker.txt"), "leftover");
  await repairPlugins(stateDir);
  assert.equal(existsSync(folder), true);
  assert.equal(existsSync(leftover), true);
  assert.equal(readFileSync(join(leftover, "marker.txt"), "utf8"), "leftover");
  assert.deepEqual(listPlugins(stateDir).map((entry) => [entry.id, entry.state]), [["unity-tools", "enabled"]]);
});
