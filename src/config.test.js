import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  callableAgents, commandExists, hubEnv, loadConfig, harnessHubError, harnessHubSettings,
  presetGuideOptions,
} from "./config.js";
import { buildHubPath, envValue, pathKey } from "./hub-path.js";
import { findCommand } from "./executable-lookup.js";
import { formatLookupReminder, formatPresetGuide } from "./pipeline/presets.js";

test("hubPath appends POSIX folders when they exist without moving user entries", () => {
  const home = "/home/tester";
  const user = "/custom/bin";
  const extras = [
    posix.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    posix.join(home, ".agent-hub", "bin"),
  ];
  const execDir = "/opt/private-node/bin";
  const existing = new Set([...extras, execDir]);
  const exists = (value) => existing.has(value);
  const path = buildHubPath({
    current: ["/usr/bin", user, "/usr/local/bin"].join(":"),
    platform: "linux",
    env: {},
    home,
    execPath: posix.join(execDir, "node"),
    exists,
  });
  const parts = path.split(":");
  assert.deepEqual(parts, [
    "/usr/bin",
    user,
    "/usr/local/bin",
    posix.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    posix.join(home, ".agent-hub", "bin"),
    execDir,
  ]);
  const darwin = buildHubPath({
    current: "/usr/bin",
    platform: "darwin",
    env: {},
    home,
    execPath: posix.join(execDir, "node"),
    exists,
  });
  assert.deepEqual(darwin.split(":"), ["/usr/bin", ...extras, execDir]);
});

test("the caller is left out of callableAgents whatever the letter case of its config key", () => {
  const config = { agents: { Fake: { enabled: true }, Other: { enabled: true } } };
  assert.deepEqual(callableAgents(config, "fake").map(([name]) => name), ["Other"]);
  assert.deepEqual(callableAgents(config, "FAKE").map(([name]) => name), ["Other"]);
});

test("a preset names a reader that can be called", () => {
  const settings = (gemini, antigravity) => ({ agents: { gemini: { enabled: gemini }, antigravity: { enabled: antigravity }, claude: { enabled: true } } });
  const readerIn = (config) => {
    const options = presetGuideOptions("claude", () => config);
    const texts = [formatPresetGuide("medium", {}, options), formatLookupReminder("medium", {}, { ...options, count: 6 })];
    return texts.map((text) => text.match(/ask_(gemini|antigravity)(?= \{"read_only"| \{\}| |\.)/)?.[1]);
  };
  assert.deepEqual(readerIn(settings(true, true)), ["gemini", "gemini"]);
  assert.equal(readerIn(settings(false, true))[1], "antigravity");
  assert.doesNotMatch(formatPresetGuide("medium", {}, presetGuideOptions("claude", () => settings(false, true))), /ask_gemini/);
  assert.equal(readerIn(settings(false, false))[1], undefined, "nobody can read, so the reminder names nobody");
  const unreadable = presetGuideOptions("claude", () => { throw new Error("broken settings"); });
  assert.deepEqual(unreadable, { caller: "claude", hasChain: false });
});

test("PATH and path are separate variables off Windows; only Windows ignores the case", () => {
  assert.equal(pathKey({ path: "/lower", PATH: "/upper" }, "linux"), "PATH");
  assert.equal(pathKey({ path: "/lower" }, "darwin"), "PATH");
  assert.equal(pathKey({ Path: "C:\\Windows" }, "win32"), "Path");
  assert.equal(envValue({ PATH: "/upper", path: "/lower" }, "PATH", "linux"), "/upper");
  assert.equal(envValue({ path: "/lower" }, "PATH", "linux"), undefined);
  assert.equal(envValue({ Path: "C:\\Windows" }, "PATH", "win32"), "C:\\Windows");
});

test("hubEnv keeps a separate lowercase path variable on Linux and macOS", { skip: process.platform === "win32" }, (t) => {
  const saved = process.env.path;
  process.env.path = "/lower/bin";
  t.after(() => {
    if (saved === undefined) delete process.env.path;
    else process.env.path = saved;
  });
  const env = hubEnv();
  assert.equal(env.path, "/lower/bin");
  assert.equal(typeof env.PATH, "string");
});

test("hubPath adds Windows client folders and saved registry entries after the user PATH", () => {
  const home = "C:\\Users\\Tester";
  const localAppData = "C:\\Users\\Tester\\AppData\\Local";
  const expectedExtras = [
    win32.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
    win32.join(localAppData, "Microsoft", "WinGet", "Links"),
    win32.join(localAppData, "agy", "bin"),
    win32.join(home, ".local", "bin"),
  ];
  const execDir = "C:\\Private Node\\bin";
  const savedEntry = "C:\\Saved\\bin";
  const existing = new Set([...expectedExtras, execDir]);
  const path = buildHubPath({
    current: "C:\\Windows",
    platform: "win32",
    env: { LOCALAPPDATA: localAppData, USERPROFILE: home, Path: "C:\\Windows" },
    home,
    execPath: win32.join(execDir, "node.exe"),
    exists: (value) => existing.has(value),
    saved: [savedEntry, "%LOCALAPPDATA%\\Microsoft\\WinGet\\Links"],
  });
  assert.deepEqual(path.split(";"), [
    "C:\\Windows",
    savedEntry,
    expectedExtras[1],
    expectedExtras[0],
    expectedExtras[2],
    expectedExtras[3],
    execDir,
  ]);
});

// A Windows temp folder has a drive colon, which is the POSIX PATH separator.
test("commandExists scans PATH on POSIX without running which", { skip: process.platform === "win32" }, (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-config-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(commandExists("fake-agent-cli", { platform: "linux", path: dir }), false);
  const executable = join(dir, "fake-agent-cli");
  fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(executable, 0o755);
  assert.equal(findCommand("fake-agent-cli", { platform: "linux", path: dir }), join(dir, "fake-agent-cli"));
  assert.equal(commandExists("fake-agent-cli", { platform: "linux", path: dir }), true);
});

test("a settings file saved with a byte order mark still loads", (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "hub-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "agents.config.json");
  fs.writeFileSync(file, '\uFEFF{"maxInFlight": 7}');
  assert.equal(loadConfig(file).maxInFlight, 7);
});

test("window setting validation turns bad values off and the shipped setting stays on", () => {
  assert.equal(harnessHubError({}), undefined, "a missing window key is valid and off");
  assert.deepEqual(harnessHubSettings({}), { enabled: false, renderer: "auto" });
  assert.equal(harnessHubError({ harnessHub: { enabled: true } }), undefined);
  assert.equal(harnessHubError({ harnessHub: { enabled: false } }), undefined);
  assert.deepEqual(harnessHubSettings({ harnessHub: { enabled: true } }), { enabled: true, renderer: "auto" });
  assert.deepEqual(harnessHubSettings({ harnessHub: { enabled: false } }), { enabled: false, renderer: "auto" });
  for (const renderer of ["auto", "native", "browser"]) {
    const config = { harnessHub: { enabled: true, renderer } };
    assert.equal(harnessHubError(config), undefined, renderer);
    assert.deepEqual(harnessHubSettings(config), { enabled: true, renderer });
  }

  for (const bad of [
    null, [], true, "on", 10,
    { enabled: "yes" }, { enabled: 1 },
    { enabled: true, renderer: "webkit" }, { enabled: true, renderer: null }, { enabled: true, renderer: true },
    { enabled: true, lingerSec: 10 }, { enabled: true, lingerSec: 0 },
    { lingerSec: 10 }, { enabled: true, extra: 1 }, { typos: true },
  ]) {
    const message = harnessHubError({ harnessHub: bad });
    assert.equal(typeof message, "string", JSON.stringify(bad));
    assert.match(message, /^harnessHub in agents\.config\.json/);
    assert.equal(harnessHubSettings({ harnessHub: bad }).enabled, false, JSON.stringify(bad));
  }
  const shipped = loadConfig(join(import.meta.dirname, "..", "agents.config.json"));
  assert.deepEqual(shipped.harnessHub, { enabled: true, renderer: "auto" });
  assert.equal(harnessHubError(shipped), undefined);
});
