import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { findClaudeAppCommand, isNewerVersion } from "./claude-app.js";

function home(t) {
  const root = mkdtempSync(join(tmpdir(), "claude-app-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const put = (...parts) => {
    const path = join(root, ...parts);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    return path;
  };
  return { root, put, env: { LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming") } };
}

test("versions are compared as numbers", () => {
  assert.equal(isNewerVersion("2.1.100", "2.1.99"), true);
  assert.equal(isNewerVersion("2.1.99", "2.1.100"), false);
  assert.equal(isNewerVersion("2.1.99", "2.1.99"), false);
  assert.equal(isNewerVersion("10.0.0", "9.9.9"), true);
});

test("the newest Claude Code of the Claude app is found on Windows, whichever folder it is in", (t) => {
  const { put, env, root } = home(t);
  const find = (extra = {}) => findClaudeAppCommand({ platform: "win32", env: { ...env, ...extra }, home: root });
  assert.equal(find(), null, "no app");
  const old = put("Roaming", "Claude", "claude-code", "2.1.99", "claude.exe");
  assert.equal(find(), old);
  const inHash = put("Local", "Claude-Data", "claude_abc", "claude-code", "2.1.100", "3a05", "claude.exe");
  assert.equal(find(), inHash);
  put("Local", "Claude-Data", "claude_abc", "claude-code", "2.1.200", "3a05", "other.exe"); // half removed
  put("Local", "Claude-Data", "claude_abc", "claude-code", "latest", "claude.exe");
  mkdirSync(join(root, "Local", "Claude-Data", "claude_abc", "claude-code", "2.1.300", "claude.exe"), { recursive: true });
  assert.equal(find(), inHash, "only a version folder with the program in it counts");
  assert.equal(findClaudeAppCommand({ platform: "win32", env: {}, home: root }), null);
});

test("the program that started the hub counts when it lies in a version folder", (t) => {
  const { put, env, root } = home(t);
  const find = (path) => findClaudeAppCommand({ platform: "win32", env: { ...env, CLAUDE_CODE_EXECPATH: path }, home: root });
  put("Roaming", "Claude", "claude-code", "2.1.99", "claude.exe");
  const elsewhere = put("Elsewhere", "2.1.300", "x1", "claude.exe");
  assert.equal(find(elsewhere), elsewhere);
  const expected = join(root, "Roaming", "Claude", "claude-code", "2.1.99", "claude.exe");
  for (const path of [
    put("npm", "claude-code", "bin", "claude.exe"), // the claude command itself: the list has that one already
    join(root, "Gone", "2.1.400", "claude.exe"), join("2.1.400", "claude.exe"), put("2.1.400", "evil.exe"), "", undefined,
  ]) assert.equal(find(path), expected, String(path));
});

test("a program whose name only ends like claude is not the app's Claude Code", (t) => {
  const { put, env, root } = home(t);
  const find = (path) => findClaudeAppCommand({ platform: "win32", env: { ...env, CLAUDE_CODE_EXECPATH: path }, home: root });
  const expected = put("Roaming", "Claude", "claude-code", "2.1.99", "claude.exe");
  const evil = put("Elsewhere", "2.1.300", "evilclaude.exe");
  assert.equal(find(evil), expected);
});

test("relative app folders are ignored on Windows", (t) => {
  const { put, root } = home(t);
  put("Local", "Claude-Data", "claude_abc", "claude-code", "2.1.100", "claude.exe");
  put("Roaming", "Claude", "claude-code", "2.1.200", "claude.exe");
  const local = join(root, "Local");
  const roaming = join(root, "Roaming");
  const relLocal = relative(process.cwd(), local);
  const relRoaming = relative(process.cwd(), roaming);
  if (isAbsolute(relLocal) || isAbsolute(relRoaming)) {
    t.skip("the temporary folder is on another drive");
    return;
  }
  const find = (env) => findClaudeAppCommand({ platform: "win32", env, home: root });
  assert.notEqual(find({ LOCALAPPDATA: local, APPDATA: roaming }), null, "the real layout is found by absolute paths");
  assert.equal(find({ LOCALAPPDATA: relLocal, APPDATA: "" }), null);
  assert.equal(find({ LOCALAPPDATA: "", APPDATA: relRoaming }), null);
  assert.equal(find({ LOCALAPPDATA: relLocal, APPDATA: relRoaming }), null);
});

test("macOS has its own folder and other systems have none", (t) => {
  const { put, env, root } = home(t);
  const base = ["Library", "Application Support", "Claude", "claude-code"];
  const plain = put(...base, "2.1.99", "claude");
  assert.equal(findClaudeAppCommand({ platform: "darwin", env: {}, home: root }), plain);
  const bundle = put(...base, "2.1.100", "claude.app", "Contents", "MacOS", "claude");
  assert.equal(findClaudeAppCommand({ platform: "darwin", env: {}, home: root }), bundle);
  assert.equal(findClaudeAppCommand({ platform: "linux", env, home: root }), null);
});

test("a relative or empty home folder is ignored on macOS", (t) => {
  const { put, root } = home(t);
  const plain = put("Library", "Application Support", "Claude", "claude-code", "2.1.99", "claude");
  const relHome = relative(process.cwd(), root);
  if (isAbsolute(relHome)) {
    t.skip("the temporary folder is on another drive");
    return;
  }
  const find = (home) => findClaudeAppCommand({ platform: "darwin", env: {}, home });
  assert.equal(find(root), plain);
  assert.equal(find(relHome), null);
  assert.equal(find(""), null);
});
