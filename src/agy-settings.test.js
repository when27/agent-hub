import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agySettingsPath, expandAgySettings } from "./agy-settings.js";

test("templates expand {home} and {hubRoot} in every string, with forward slashes", () => {
  const out = expandAgySettings(
    { toolPermission: "always-proceed", permissions: { allow: ["read_file({home})"], deny: ["read_file({hubRoot}/local)", "command"] }, n: 1 },
    { home: "C:\\Users\\me\\", hubRoot: "D:\\hub" },
  );
  assert.deepEqual(out, {
    toolPermission: "always-proceed",
    permissions: { allow: ["read_file(C:/Users/me)"], deny: ["read_file(D:/hub/local)", "command"] }, n: 1,
  });
});

test("each template becomes one stable, content-named file; unknown names are refused", t => {
  const hubRoot = mkdtempSync(join(tmpdir(), "hub-agy-"));
  t.after(() => rmSync(hubRoot, { recursive: true, force: true }));
  mkdirSync(join(hubRoot, "agy"));
  writeFileSync(join(hubRoot, "agy", "edit.settings.json"), JSON.stringify({ permissions: { allow: ["read_file({home})"] } }));
  const first = agySettingsPath("edit", { hubRoot, home: "/home/me" });
  assert.equal(agySettingsPath("edit", { hubRoot, home: "/home/me" }), first);
  assert.deepEqual(JSON.parse(readFileSync(first, "utf8")).permissions.allow, ["read_file(/home/me)"]);
  // A changed template or home gets a new file; no temp files are left behind.
  assert.notEqual(agySettingsPath("edit", { hubRoot, home: "/home/other" }), first);
  assert.ok(readdirSync(join(hubRoot, "local", "agy")).every((name) => name.endsWith(".json")));
  for (const name of ["../agents.config", "read", "edit.settings"]) {
    assert.throws(() => agySettingsPath(name, { hubRoot }), /Unknown agy settings template/);
  }
});

test("an existing settings file is left alone, so a running agy never sees it replaced", t => {
  const hubRoot = mkdtempSync(join(tmpdir(), "hub-agy-"));
  t.after(() => rmSync(hubRoot, { recursive: true, force: true }));
  mkdirSync(join(hubRoot, "agy"));
  writeFileSync(join(hubRoot, "agy", "read-only.settings.json"), JSON.stringify({ permissions: { deny: ["command"] } }));
  const path = agySettingsPath("read-only", { hubRoot, home: "/h" });
  const before = statSync(path).mtimeMs;
  writeFileSync(path, readFileSync(path, "utf8")); // same bytes; a rename would change the inode on most systems
  const marker = statSync(path).mtimeMs;
  assert.equal(agySettingsPath("read-only", { hubRoot, home: "/h" }), path);
  assert.equal(statSync(path).mtimeMs, marker, "rewritten although it existed");
  assert.ok(marker >= before);
});

test("only an editing helper without blocked actions keeps the other MCP servers", t => {
  const base = mkdtempSync(join(tmpdir(), "hub-agy-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const [hubRoot, home, project] = ["hub", "home", "project"].map((name) => join(base, name));
  const save = (names, ...place) => {
    mkdirSync(join(...place), { recursive: true });
    writeFileSync(join(...place, "mcp_config.json"), JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, {}])) }));
  };
  mkdirSync(join(hubRoot, "agy"), { recursive: true });
  for (const name of ["edit", "read-only"]) {
    writeFileSync(join(hubRoot, "agy", `${name}.settings.json`), JSON.stringify({ permissions: { allow: ["mcp(agent-hub/find_files)"], deny: ["x"] } }));
  }
  const denied = (name, options = {}) => JSON.parse(readFileSync(agySettingsPath(name, { hubRoot, home, folder: join(project, "src"), ...options }), "utf8")).permissions.deny;
  assert.deepEqual(denied("read-only"), ["x"], "no settings, no servers");

  save(["agent-hub", "notes"], home, ".gemini", "config");
  save(["docs", "notes"], home, ".gemini", "config", "plugins", "docs-plugin");
  mkdirSync(join(home, ".gemini", "config", "plugins", "without-servers"));
  save(["agent-hub", "of-the-project"], project, ".agents");
  // A project can't pass its own server off as the hub's.
  writeFileSync(join(home, ".gemini", "config", "plugins", "docs-plugin", "plugin.json"), JSON.stringify({ name: "docs" }));
  const ofUser = ["docs", "docs-plugin_docs", "docs-plugin_notes", "docs_docs", "docs_notes", "notes"].map((name) => `mcp(${name}/*)`);
  assert.deepEqual(denied("read-only"), ["x", "mcp(agent-hub/*)", ...ofUser, "mcp(of-the-project/*)"]);
  assert.deepEqual(denied("read-only", { folder: base }), ["x", ...ofUser]);
  assert.deepEqual(denied("edit"), ["x"]);
  assert.deepEqual(denied("edit", { blocked: ["network"] }).slice(-8), ["mcp(agent-hub/*)", ...ofUser, "mcp(of-the-project/*)"]);

  save(["older"], project, ".agent");
  save(["tool"], project, "_agents", "plugins", "helper");
  assert.deepEqual(denied("read-only"), ["x", "mcp(agent-hub/*)", ...ofUser.slice(0, -1), "mcp(helper_tool/*)", ofUser.at(-1),
    "mcp(of-the-project/*)", "mcp(older/*)", "mcp(tool/*)"]);

  const file = join(project, ".agents", "mcp_config.json");
  writeFileSync(file, "\uFEFF" + JSON.stringify({ mcpServers: { marked: {} } }));
  assert.ok(denied("read-only").includes("mcp(marked/*)"), "with a byte order mark");
  writeFileSync(file, "");
  assert.ok(!denied("read-only").includes("mcp(marked/*)"), "Antigravity makes empty files");
  writeFileSync(file, "{ damaged");
  assert.throws(() => denied("read-only"), /mcp_config\.json could not be read/);
  writeFileSync(file, "");
  t.mock.method(fs, "readdirSync", () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
  syncBuiltinESMExports();
  assert.throws(() => denied("read-only"), /plugins could not be read/, "a folder that can't be opened is not an empty one");
  t.mock.restoreAll();
  syncBuiltinESMExports();
  writeFileSync(file, "{ damaged");
  assert.deepEqual(denied("edit"), ["x"], "an editing helper keeps them all, so nothing has to be known");
});

test("the hub refuses a malformed placeholder instead of passing it to agy", async () => {
  const { hubArgument } = await import("./config.js");
  for (const value of ["{agySettings:read_only}", "{agySettings:Read-Only}", "--settings={agySettings:read-only}", "{agySettings:}"]) {
    assert.throws(() => hubArgument(value), /Malformed agy settings placeholder/, value);
  }
  assert.throws(() => hubArgument("{agySettings:nope}"), /Unknown agy settings template/);
});
