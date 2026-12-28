import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { damageText, forRounds } from "../../dev/generated-input.js";
import { addPlugin, enablePlugin, pluginsFolder } from "../plugins/store.js";
import { isClientConnected } from "../updater/auto-update.js";
import { managerHome } from "../updater/platform.js";
import {
  cleanText,
  compareVersionNumbers,
  listHubPlugins,
  parseAntigravityPluginList,
  parseClaudePluginList,
  parseCodexConfig,
  parseDshProfile,
  readAntigravityPlugins,
  readAppPlugins,
  readClaudePlugins,
  readCodexPlugins,
  readDshPlugins,
} from "./plugin-list.js";

function tempDir(t, prefix = "hub-plugins-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Best effort on Windows when a scanner still holds a file.
    }
  });
  return dir;
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 2));
}

function validManifest(overrides = {}) {
  return {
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
  };
}

function pluginSource(t, overrides = {}) {
  const root = join(tempDir(t), "source");
  writeJson(join(root, "plugin.json"), validManifest(overrides));
  writeText(join(root, "skills", "shader-notes", "description.txt"), "Shader notes for agents.");
  writeText(join(root, "skills", "shader-notes", "SKILL.md"), "# Shader notes\n");
  writeJson(join(root, "parsers", "save-game.json"), {
    version: 1,
    id: "save-game",
    title: "My game save file",
    extensions: [".sav"],
    fields: [{ name: "Version", type: "u32" }],
  });
  writeJson(join(root, "presets", "unity.json"), { version: 1, preset: null, overrides: {} });
  return root;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

test("cleanText turns control characters into one space, trims and cuts", () => {
  assert.equal(cleanText("a\nb\tc\u0000d", 40), "a b c d");
  assert.equal(cleanText("  \r\n  ", 40), "");
  assert.equal(cleanText(42, 40), "");
  assert.equal(cleanText("x".repeat(100), 80).length, 80);
  assert.equal([...cleanText("😀".repeat(100), 80)].length, 80);
  assert.equal(CONTROL.test(cleanText("a\u0001b\u2028c")), false);
});

test("listHubPlugins maps states, counts parts and never throws", async (t) => {
  assert.deepEqual(listHubPlugins(undefined), []);
  const stateDir = tempDir(t);
  assert.deepEqual(listHubPlugins(stateDir), []);

  const source = pluginSource(t);
  await addPlugin(stateDir, source);
  assert.deepEqual(listHubPlugins(stateDir), [{
    id: "unity-tools",
    title: "Unity tools",
    description: "Tools for Unity projects.",
    version: "",
    state: "off",
    parts: ["1 skill", "1 role", "1 file format", "1 preset"],
    source: "",
    problem: "",
  }]);

  await enablePlugin(stateDir, "unity-tools");
  assert.equal(listHubPlugins(stateDir)[0].state, "on");

  const installedManifest = join(pluginsFolder(stateDir), "unity-tools", "plugin.json");
  writeJson(installedManifest, validManifest({ description: "Changed description." }));
  const changed = listHubPlugins(stateDir)[0];
  assert.equal(changed.state, "changed");
  assert.equal(changed.description, "Changed description.");

  writeText(join(pluginsFolder(stateDir), "broken", "plugin.json"), "{not json");
  writeText(join(stateDir, "local", "plugins.json"), "{damaged");
  const listed = listHubPlugins(stateDir);
  const broken = listed.find((plugin) => plugin.id === "broken");
  assert.equal(broken.state, "broken");
  assert.equal(broken.title, "broken", "its folder is the only name it has");
  assert.match(broken.problem, /valid JSON/);
  assert.deepEqual(broken.parts, []);
  assert.equal(listed.find((plugin) => plugin.id === "unity-tools").state, "off");
  assert.deepEqual(listed.map(({ id }) => id), ["broken", "unity-tools"]);
});

test("readClaudePlugins lists fields, manifest fallback, builtin source and states", async (t) => {
  const home = tempDir(t);
  const install = join(tempDir(t), "claude-install");
  writeJson(join(install, ".claude-plugin", "plugin.json"), {
    name: "Manifest Alpha",
    description: "From manifest.",
  });
  const entries = [
    { id: "alpha@market-one", version: "2.3.4", enabled: true, displayName: "Alpha", summary: "Alpha summary" },
    { id: "beta@builtin", version: "unknown", enabled: false, installPath: install },
    { id: "gamma@market-two", version: "0.1.0", installPath: "relative/path" },
    { id: 7 },
    null,
  ];
  let seen;
  const answer = await readClaudePlugins({
    config: { agents: { claude: { command: "claude-test" } } },
    env: { PATH: "" },
    home,
    run: async (command, args, options) => {
      seen = { command, args, options };
      return { ok: true, stdout: JSON.stringify(entries) };
    },
  });
  assert.equal(seen.command, "claude-test");
  assert.deepEqual(seen.args, ["plugin", "list", "--json"]);
  assert.equal(seen.options.timeoutMs, 15000);
  assert.equal(seen.options.maxBytes, 1024 * 1024);
  assert.equal(answer.error, "");
  assert.deepEqual(answer.plugins.map((plugin) => [
    plugin.id, plugin.state, plugin.source, plugin.title, plugin.version, plugin.description,
  ]), [
    ["alpha@market-one", "on", "market-one", "Alpha", "2.3.4", "Alpha summary"],
    ["gamma@market-two", "installed", "market-two", "gamma", "0.1.0", ""],
    ["beta@builtin", "off", "Built in", "Manifest Alpha", "", "From manifest."],
  ]);
});

test("readClaudePlugins reports timeouts and unreadable output as plain sentences", async (t) => {
  const home = tempDir(t);
  const base = { config: { agents: { claude: { command: "claude" } } }, env: {}, home };
  assert.deepEqual(
    await readClaudePlugins({ ...base, run: async () => ({ ok: false, reason: "CLI discovery timed out after 15s" }) }),
    { plugins: [], error: "Claude Code did not list its plugins in time." },
  );
  const failed = await readClaudePlugins({
    ...base, run: async () => ({ ok: false, reason: "CLI discovery exited with code 1" }),
  });
  assert.deepEqual(failed, { plugins: [], error: "Claude Code could not list its plugins." });
  const thrown = await readClaudePlugins({
    ...base, run: async () => { throw new Error("raw path C:\\Users\\me\\secret"); },
  });
  assert.deepEqual(thrown, { plugins: [], error: "Claude Code could not list its plugins." });
  const unreadable = await readClaudePlugins({
    ...base, run: async () => ({ ok: true, stdout: "secret program output\nnot json" }),
  });
  assert.deepEqual(unreadable, { plugins: [], error: "Claude Code could not list its plugins." });
});

test("readAntigravityPlugins lists skills, MCP servers, manifest titles and states", async (t) => {
  const base = tempDir(t);
  const alpha = join(base, "alpha");
  writeJson(join(alpha, "plugin.json"), { displayName: "Alpha Display", description: "Alpha description." });
  const beta = join(base, "beta");
  writeJson(join(beta, "plugin.json"), { title: "Beta Title", description: "Beta description." });
  const entries = [
    { name: "alpha", enabled: true, version: "1.2.0", source: "market-one", path: alpha, skills: ["a", "b"], mcpServers: ["srv"] },
    { name: "beta", enabled: false, version: "0.4.0", source: "", path: beta, skills: [], mcpServers: ["x", "y", "z"] },
    { name: "gamma", enabled: true, version: "unknown", source: "built-in", path: "relative/dir", skills: ["only"] },
    { name: "delta", version: "0.1.0", source: "market-two", skills: [], mcpServers: [] },
  ];
  let seen;
  const answer = await readAntigravityPlugins({
    config: { agents: { antigravity: { command: "agy-test" } } },
    env: { PATH: "" },
    home: base,
    run: async (command, args, options) => {
      seen = { command, args, options };
      return { ok: true, stdout: JSON.stringify(entries) };
    },
  });
  assert.equal(seen.command, "agy-test");
  assert.deepEqual(seen.args, ["plugin", "list", "--json"]);
  assert.equal(seen.options.timeoutMs, 15000);
  assert.equal(seen.options.maxBytes, 1024 * 1024);
  assert.equal(answer.error, "");
  assert.deepEqual(answer.plugins, [
    {
      id: "alpha", title: "Alpha Display", description: "Alpha description.", version: "1.2.0", state: "on",
      parts: ["2 skills", "1 MCP server"], source: "market-one", problem: "",
    },
    {
      id: "beta", title: "Beta Title", description: "Beta description.", version: "0.4.0", state: "off",
      parts: ["3 MCP servers"], source: "", problem: "",
    },
    {
      id: "delta", title: "delta", description: "", version: "0.1.0", state: "installed",
      parts: [], source: "market-two", problem: "",
    },
    {
      id: "gamma", title: "gamma", description: "", version: "", state: "on",
      parts: ["1 skill"], source: "built-in", problem: "",
    },
  ]);
});

test("readCodexPlugins reads config.toml and cache, keeps marketplaces and picks 1.10.0 over 1.9.0", async (t) => {
  assert.ok(compareVersionNumbers("1.9.0", "1.10.0") < 0);
  assert.ok(compareVersionNumbers("1.10.0", "1.9.0") > 0);
  assert.equal(compareVersionNumbers("2.0.0", "2.0.0"), 0);

  const home = tempDir(t);
  const codexHome = join(home, "custom-codex");
  writeText(join(codexHome, "config.toml"), [
    '[plugins."alpha@market-one"]',
    "enabled = true",
    '[plugins."beta@market-one"]',
    "enabled = false",
    '[plugins."ghost@market-two"]',
    "enabled = true",
  ].join("\n"));

  const alphaOld = join(codexHome, "plugins", "cache", "market-one", "alpha", "1.9.0");
  writeJson(join(alphaOld, ".codex-plugin", "plugin.json"), {
    name: "alpha", version: "1.9.0", description: "Old description",
    interface: { displayName: "Old Alpha", shortDescription: "Old short" },
    skills: "./skills/", mcpServers: "./.mcp.json",
  });
  writeText(join(alphaOld, "skills", "old-skill", "SKILL.md"), "# old");
  writeJson(join(alphaOld, ".mcp.json"), { mcpServers: { old: {} } });

  const alphaNew = join(codexHome, "plugins", "cache", "market-one", "alpha", "1.10.0");
  writeJson(join(alphaNew, ".codex-plugin", "plugin.json"), {
    name: "alpha", version: "1.10.0", description: "Long description",
    interface: { displayName: "Alpha New", shortDescription: "New short" },
    skills: "./skills/", mcpServers: "./.mcp.json",
  });
  writeText(join(alphaNew, "skills", "one", "SKILL.md"), "# one");
  writeText(join(alphaNew, "skills", "two", "SKILL.md"), "# two");
  writeText(join(alphaNew, "skills", "no-skill", "README.md"), "not a skill");
  writeJson(join(alphaNew, ".mcp.json"), { mcpServers: { one: {}, two: {} } });

  writeJson(join(codexHome, "plugins", "cache", "market-one", "alpha", ".2.0.0", ".codex-plugin", "plugin.json"), {
    name: "alpha", version: "2.0.0", interface: { displayName: "Dot Version" },
  });

  writeJson(join(codexHome, "plugins", "cache", "market-one", "beta", "1.0.0", ".codex-plugin", "plugin.json"), {
    name: "beta", version: "1.0.0", description: "Beta description",
    skills: ["./skills/a", "./skills/b"], mcpServers: { first: {}, second: {} },
  });
  writeJson(join(codexHome, "plugins", "cache", "market-two", "alpha", "1.0.0", ".codex-plugin", "plugin.json"), {
    name: "alpha", version: "1.0.0", description: "Other market",
  });
  writeJson(join(codexHome, "plugins", "cache", "market-one", "delta", "3.0.0", ".codex-plugin", "plugin.json"), {
    name: "delta", version: "3.0.0", description: "Delta description",
    interface: { displayName: "Delta", shortDescription: "Delta short" },
  });

  const answer = await readCodexPlugins({ env: { CODEX_HOME: codexHome }, home });
  assert.equal(answer.error, "");
  const byId = new Map(answer.plugins.map((plugin) => [plugin.id, plugin]));
  assert.equal(answer.plugins.length, 5);
  assert.deepEqual(byId.get("alpha@market-one"), {
    id: "alpha@market-one", title: "Alpha New", description: "New short", version: "1.10.0", state: "on",
    parts: ["2 skills", "2 MCP servers"], source: "market-one", problem: "",
  });
  assert.deepEqual(byId.get("beta@market-one"), {
    id: "beta@market-one", title: "beta", description: "Beta description", version: "1.0.0", state: "off",
    parts: ["2 skills", "2 MCP servers"], source: "market-one", problem: "",
  });
  assert.deepEqual(byId.get("ghost@market-two"), {
    id: "ghost@market-two", title: "ghost", description: "", version: "", state: "on",
    parts: [], source: "market-two", problem: "",
  });
  assert.deepEqual(byId.get("alpha@market-two"), {
    id: "alpha@market-two", title: "alpha", description: "Other market", version: "1.0.0", state: "installed",
    parts: [], source: "market-two", problem: "",
  });
  assert.deepEqual(byId.get("delta@market-one"), {
    id: "delta@market-one", title: "Delta", description: "Delta short", version: "3.0.0", state: "installed",
    parts: [], source: "market-one", problem: "",
  });
  assert.deepEqual(answer.plugins.map((plugin) => plugin.title), ["alpha", "Alpha New", "beta", "Delta", "ghost"]);
});

test("a link that leads out of a plugin's folder is not read", async (t) => {
  const home = tempDir(t);
  const outside = join(home, "outside");
  writeJson(join(outside, "plugin.json"), { name: "Outside", description: "Not for this page" });
  const folder = join(home, ".codex", "plugins", "cache", "market", "linked", "1.0.0");
  mkdirSync(folder, { recursive: true });
  symlinkSync(outside, join(folder, ".codex-plugin"), "junction"); // an ordinary link away from Windows
  const { plugins } = await readCodexPlugins({ env: {}, home });
  assert.deepEqual(plugins.map(({ title, description }) => [title, description]), [["linked", ""]]);
});

test("readCodexPlugins ignores damaged config, damaged manifests, missing folders and escaping paths", async (t) => {
  const home = tempDir(t);
  assert.deepEqual(await readCodexPlugins({ env: {}, home }), { plugins: [], error: "" });

  const codexHome = join(home, ".codex");
  writeText(join(codexHome, "config.toml"), "this is = [not toml");
  const broken = join(codexHome, "plugins", "cache", "market", "broken", "2.5.0");
  writeText(join(broken, ".codex-plugin", "plugin.json"), "{bad json");

  const escape = join(codexHome, "plugins", "cache", "market", "escape", "1.0.0");
  writeJson(join(escape, ".codex-plugin", "plugin.json"), {
    name: "escape", version: "1.0.0", description: "Escape test",
    skills: "../../../../../outside-skills", mcpServers: "../../../../../outside.json",
  });
  writeText(join(codexHome, "outside-skills", "skill", "SKILL.md"), "# outside");
  writeJson(join(codexHome, "outside.json"), { mcpServers: { a: {}, b: {} } });

  const huge = join(codexHome, "plugins", "cache", "market", "huge", "1.0.0");
  writeJson(join(huge, ".codex-plugin", "plugin.json"), {
    name: "huge", version: "1.0.0", description: "x".repeat(300 * 1024),
  });

  const answer = await readCodexPlugins({ env: {}, home });
  assert.equal(answer.error, "");
  const byId = new Map(answer.plugins.map((plugin) => [plugin.id, plugin]));
  assert.equal(answer.plugins.length, 3);
  assert.deepEqual(byId.get("broken@market"), {
    id: "broken@market", title: "broken", description: "", version: "2.5.0", state: "installed",
    parts: [], source: "market", problem: "",
  });
  assert.deepEqual(byId.get("escape@market").parts, []);
  assert.equal(byId.get("huge@market").description, "", "a manifest over 256 KiB is ignored");
});

test("readDshPlugins reads dependencies and bundles, skipping app scope and unsafe names", async (t) => {
  const home = tempDir(t);
  const dshHome = join(home, "dsh-home");
  const profile = join(dshHome, "profiles", "desktop");
  writeJson(join(profile, "package.json"), {
    dependencies: {
      "@deepseek-ai/dsh-base": "1.0.0",
      "good-plugin": "1",
      "off-plugin": "1",
      "@local/scoped": "file:../x",
      "../evil": "1",
      "@scope/../evil": "1",
      "..": "1",
    },
    dsh: { profile: { bundles: ["good-plugin", "@local/scoped"] } },
  });
  writeJson(join(profile, "node_modules", "good-plugin", "package.json"), {
    name: "good-plugin", version: "1.2.3", description: "Good plugin.",
  });
  writeJson(join(profile, "node_modules", "off-plugin", "package.json"), {
    name: "off-plugin", version: "0.9.0", description: "Off plugin.",
  });
  writeJson(join(profile, "node_modules", "@local", "scoped", "package.json"), {
    name: "@local/scoped", version: "2.0.0", description: "Scoped plugin.",
  });
  writeJson(join(dshHome, "profiles", "evil", "package.json"), {
    name: "evil", version: "9.9.9", description: "Must not be read.",
  });

  const answer = await readDshPlugins({ env: { DSH_HOME: dshHome }, home });
  assert.equal(answer.error, "");
  assert.deepEqual(answer.plugins, [
    {
      id: "@local/scoped", title: "@local/scoped", description: "Scoped plugin.", version: "2.0.0", state: "on",
      parts: [], source: "", problem: "",
    },
    {
      id: "good-plugin", title: "good-plugin", description: "Good plugin.", version: "1.2.3", state: "on",
      parts: [], source: "", problem: "",
    },
    {
      id: "off-plugin", title: "off-plugin", description: "Off plugin.", version: "0.9.0", state: "off",
      parts: [], source: "", problem: "",
    },
  ]);
  assert.equal(parseDshProfile({ dependencies: { "ok": "1" } }, () => undefined).length, 1);
  assert.equal(parseDshProfile(null), null);
});

test("readDshPlugins falls back to headless and ignores missing or damaged profiles", async (t) => {
  const root = tempDir(t);
  assert.deepEqual(await readDshPlugins({ env: {}, home: join(root, "home") }), { plugins: [], error: "" });

  const headlessHome = join(root, "headless-dsh");
  const headless = join(headlessHome, "profiles", "headless");
  writeJson(join(headless, "package.json"), {
    dependencies: { "headless-plugin": "1", "missing-info": "1" },
    dsh: { profile: { bundles: ["headless-plugin"] } },
  });
  writeJson(join(headless, "node_modules", "headless-plugin", "package.json"), {
    version: "4.5.6", description: "Headless desc.",
  });
  const found = await readDshPlugins({ env: { DSH_HOME: headlessHome }, home: root });
  assert.deepEqual(found.plugins, [
    {
      id: "headless-plugin", title: "headless-plugin", description: "Headless desc.", version: "4.5.6", state: "on",
      parts: [], source: "", problem: "",
    },
    {
      id: "missing-info", title: "missing-info", description: "", version: "", state: "off",
      parts: [], source: "", problem: "",
    },
  ]);

  const damagedHome = join(root, "damaged-dsh");
  writeText(join(damagedHome, "profiles", "desktop", "package.json"), "{not json");
  assert.deepEqual(await readDshPlugins({ env: { DSH_HOME: damagedHome }, home: root }), { plugins: [], error: "" });
});

test("plugin texts are cleaned, cut and capped at 200 per app", () => {
  const many = Array.from({ length: 201 }, (_, index) => ({
    id: `plugin-${String(index).padStart(3, "0")}@market`,
    version: "1.0.0",
    enabled: true,
    displayName: `Plugin ${String(index).padStart(3, "0")}`,
    summary: "Description.",
  }));
  const capped = parseClaudePluginList(JSON.stringify(many));
  assert.equal(capped.length, 200);
  assert.equal(capped[0].title, "Plugin 000");
  assert.equal(capped.at(-1).title, "Plugin 199");

  const plugins = parseClaudePluginList(JSON.stringify([
    {
      id: "odd@market", version: "1\n2", enabled: true,
      displayName: "x".repeat(100), summary: "a\u0000b\nc\r\td" + "e".repeat(400),
    },
    { id: "\u0000bad\n@market", version: 42, enabled: "yes", displayName: "Bad\u0007Name" },
  ]));
  const odd = plugins.find((plugin) => plugin.id.startsWith("odd"));
  assert.equal(odd.version, "1 2");
  assert.equal(odd.title.length, 80);
  assert.equal(odd.description.length, 300);
  assert.ok(odd.description.startsWith("a b c d"));
  for (const plugin of plugins) {
    for (const field of ["id", "title", "description", "version", "source", "problem"]) {
      assert.equal(typeof plugin[field], "string");
      assert.equal(CONTROL.test(plugin[field]), false, field);
    }
    assert.ok(plugin.id.length <= 80);
    assert.ok(plugin.title.length <= 80);
    assert.ok(plugin.version.length <= 80);
    assert.ok(plugin.source.length <= 80);
    assert.ok(plugin.description.length <= 300);
  }
  const bad = plugins.find((plugin) => plugin.id.startsWith("bad"));
  assert.equal(bad.id, "bad @market");
  assert.equal(bad.title, "Bad Name");
  assert.equal(bad.state, "installed");
  assert.equal(bad.version, "");
  assert.equal(bad.source, "market");

  assert.equal(parseClaudePluginList("not json"), null);
  assert.equal(parseAntigravityPluginList("{}"), null);
  assert.deepEqual(parseAntigravityPluginList("[]"), []);
  assert.equal(parseCodexConfig("not = [toml"), null);
  assert.deepEqual(parseCodexConfig(""), []);
});

test("readAppPlugins keeps connected apps only, in HARNESSES order, and one timeout leaves others", async (t) => {
  const home = tempDir(t);
  writeJson(join(home, ".codex", "plugins", "cache", "market", "codex-plugin", "1.0.0", ".codex-plugin", "plugin.json"), {
    name: "codex-plugin", version: "1.0.0", description: "Codex plugin.",
  });
  writeJson(join(home, ".dsh", "profiles", "desktop", "package.json"), {
    dependencies: { "dsh-plugin": "1" },
    dsh: { profile: { bundles: ["dsh-plugin"] } },
  });
  writeJson(join(home, ".dsh", "profiles", "desktop", "node_modules", "dsh-plugin", "package.json"), {
    version: "1.0.0", description: "DSH plugin.",
  });

  const clients = [
    { id: "deepseek", title: "DeepSeek Harness", installed: true, hasProfile: false },
    { id: "antigravity", title: "Google Antigravity", installed: false, hasProfile: true },
    { id: "codex", title: "OpenAI Codex", installed: true, hasProfile: false },
    { id: "claude", title: "Claude Code", installed: true, hasProfile: false },
  ];
  const started = [];
  const run = async (command) => {
    started.push(command);
    if (command === "claude-cmd") {
      return {
        ok: true,
        stdout: JSON.stringify([{ id: "claude-plugin@market", version: "1.0.0", enabled: true, displayName: "Claude Plugin" }]),
      };
    }
    if (command === "agy-cmd") return { ok: false, reason: "CLI discovery timed out after 15s" };
    return { ok: false, reason: "unexpected" };
  };
  const apps = await readAppPlugins({
    env: {},
    home,
    config: { agents: { claude: { command: "claude-cmd" }, antigravity: { command: "agy-cmd" } } },
    listClients: async () => clients,
    run,
  });
  assert.deepEqual(started.sort(), ["agy-cmd", "claude-cmd"]);
  assert.deepEqual(apps.map((app) => [app.id, app.title]), [
    ["claude", "Claude Code"],
    ["codex", "OpenAI Codex"],
    ["antigravity", "Google Antigravity"],
    ["deepseek", "DeepSeek Harness"],
  ]);
  assert.deepEqual(apps[0].plugins.map((plugin) => plugin.id), ["claude-plugin@market"]);
  assert.equal(apps[0].error, "");
  assert.deepEqual(apps[1].plugins.map((plugin) => plugin.id), ["codex-plugin@market"]);
  assert.deepEqual(apps[2], {
    id: "antigravity",
    title: "Google Antigravity",
    plugins: [],
    error: "Google Antigravity did not list its plugins in time.",
  });
  assert.deepEqual(apps[3].plugins.map((plugin) => plugin.id), ["dsh-plugin"]);
  assert.equal(apps[3].error, "");
});

test("readAppPlugins honors saved manager selection and counts all apps without saved state", async (t) => {
  assert.equal(isClientConnected("claude", {}), true);
  assert.equal(isClientConnected("claude", { disabled: ["claude"] }), false);
  assert.equal(isClientConnected("claude", { selected: ["codex"] }), false);
  assert.equal(isClientConnected("claude", { selected: [] }), false);
  assert.equal(isClientConnected("claude", { selected: ["claude"] }), true);

  const home = tempDir(t);
  const stateFile = join(managerHome(home), "state.json");
  writeText(stateFile, JSON.stringify({ schema: 1, disabled: ["codex"], selected: ["claude", "antigravity"] }));
  const clients = ["claude", "codex", "antigravity", "deepseek"].map((id) => ({ id, installed: true, hasProfile: false }));
  const config = { agents: { claude: { command: "claude" }, antigravity: { command: "agy" } } };
  const run = async () => ({ ok: true, stdout: "[]" });

  const selected = await readAppPlugins({ env: {}, home, config, listClients: async () => clients, run });
  assert.deepEqual(selected.map((app) => app.id), ["claude", "antigravity"]);

  rmSync(stateFile);
  const all = await readAppPlugins({ env: {}, home, config, listClients: async () => clients, run });
  assert.deepEqual(all.map((app) => app.id), ["claude", "codex", "antigravity", "deepseek"]);

  const absent = await readAppPlugins({
    env: {}, home, config, run, listClients: async () => [{ id: "claude", installed: false, hasProfile: false }],
  });
  assert.deepEqual(absent, []);

  const profileOnly = await readAppPlugins({
    env: {}, home, config, run, listClients: async () => [{ id: "claude", installed: false, hasProfile: true }],
  });
  assert.deepEqual(profileOnly.map((app) => app.id), ["claude"]);
});

test("a damaged manager state.json does not break readAppPlugins", async (t) => {
  const home = tempDir(t);
  const stateFile = join(managerHome(home), "state.json");
  const clients = ["claude", "codex", "antigravity", "deepseek"].map((id) => ({ id, installed: true, hasProfile: false }));
  const config = { agents: { claude: { command: "claude" }, antigravity: { command: "agy" } } };
  const run = async () => ({ ok: true, stdout: "[]" });
  const damagedStates = ["{ damaged", "[]", JSON.stringify({ schema: 1, disabled: "codex", selected: 7 })];
  for (const damaged of damagedStates) {
    writeText(stateFile, damaged);
    const apps = await readAppPlugins({ env: {}, home, config, listClients: async () => clients, run });
    assert.deepEqual(apps.map((app) => app.id), ["claude", "codex", "antigravity", "deepseek"], damaged);
    assert.deepEqual(apps.map((app) => app.error), ["", "", "", ""], damaged);
  }
});

test("fuzzed program output and TOML stay bounded and keep the plugin shape", async (t) => {
  const seed = Number(process.env.FUZZ_SEED || 20261228);
  t.diagnostic(`plugin-list fuzz seed ${seed}`);
  const samples = [
    JSON.stringify([
      { id: "alpha@market", version: "1.0.0", enabled: true, displayName: "Alpha", summary: "Desc", installPath: "/plugins/alpha" },
      { id: "beta@builtin", version: "unknown", enabled: false },
    ]),
    JSON.stringify([
      { name: "alpha", enabled: true, version: "1.0", source: "market", path: "/plugins/alpha", skills: ["a", "b"], mcpServers: ["m"] },
    ]),
  ];
  const toml = '[plugins."alpha@market"]\nenabled = true\n[plugins."beta@market"]\nenabled = false\n';
  const fakeManifest = () => ({ name: "Name", description: "Desc", displayName: "Display", title: "Title" });
  const allowedStates = new Set(["on", "off", "installed"]);
  const checkPlugin = (plugin, random, round) => {
    const message = `seed ${seed + round}`;
    for (const field of ["id", "title", "description", "version", "source", "problem"]) {
      assert.equal(typeof plugin[field], "string", `${message}: ${field}`);
      assert.equal(CONTROL.test(plugin[field]), false, `${message}: control in ${field}`);
    }
    assert.ok(plugin.id.length > 0 && plugin.id.length <= 80, message);
    assert.ok(plugin.title.length <= 80, message);
    assert.ok(plugin.version.length <= 80, message);
    assert.ok(plugin.source.length <= 80, message);
    assert.ok(plugin.description.length <= 300, message);
    assert.ok(plugin.problem.length <= 300, message);
    assert.ok(allowedStates.has(plugin.state), `${message}: ${plugin.state}`);
    assert.ok(Array.isArray(plugin.parts), message);
    for (const part of plugin.parts) assert.equal(typeof part, "string", message);
  };
  const rounds = await forRounds(40, (random, round) => {
    const text = damageText(random, random.pick(samples));
    const claude = parseClaudePluginList(text, fakeManifest);
    if (claude !== null) {
      assert.ok(claude.length <= 200);
      for (const plugin of claude) checkPlugin(plugin, random, round);
    }
    const antigravity = parseAntigravityPluginList(text, fakeManifest);
    if (antigravity !== null) {
      assert.ok(antigravity.length <= 200);
      for (const plugin of antigravity) checkPlugin(plugin, random, round);
    }
    const entries = parseCodexConfig(damageText(random, toml));
    if (entries !== null) {
      assert.ok(Array.isArray(entries));
      for (const entry of entries) {
        assert.equal(typeof entry.id, "string");
        assert.equal(typeof entry.name, "string");
        assert.equal(typeof entry.marketplace, "string");
        assert.ok(entry.enabled === undefined || typeof entry.enabled === "boolean");
      }
    }
  }, { seed });
  t.diagnostic(`plugin-list fuzz ran ${rounds} rounds`);
});
