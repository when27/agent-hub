import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agySettingsPath, expandAgySettings } from "./agy-settings.js";

test("templates expand {home} and {hubRoot} in every string, with forward slashes", () => {
  const out = expandAgySettings(
    { toolPermission: "proceed-in-sandbox", permissions: { allow: ["read_file({home})"], deny: ["read_file({hubRoot}/local)", "command"] }, n: 1 },
    { home: "C:\\Users\\me\\", hubRoot: "D:\\hub" },
  );
  assert.deepEqual(out, {
    toolPermission: "proceed-in-sandbox",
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

test("the hub refuses a malformed placeholder instead of passing it to agy", async () => {
  const { hubArgument } = await import("./config.js");
  for (const value of ["{agySettings:read_only}", "{agySettings:Read-Only}", "--settings={agySettings:read-only}", "{agySettings:}"]) {
    assert.throws(() => hubArgument(value), /Malformed agy settings placeholder/, value);
  }
  assert.throws(() => hubArgument("{agySettings:nope}"), /Unknown agy settings template/);
});
