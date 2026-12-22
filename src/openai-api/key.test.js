import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadOrCreateApiKey } from "./key.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-openai-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const keyFile = (dir) => join(dir, "local", "openai-api.key");

test("starts at the same time and later ones all get the same private key", async (t) => {
  const dir = tempDir(t);
  const [first, second] = await Promise.all([loadOrCreateApiKey(dir), loadOrCreateApiKey(dir)]);
  assert.match(first.key, /^ahk_[A-Za-z0-9_-]{43}$/);
  assert.equal(first.path, keyFile(dir));
  assert.deepEqual(second, first);
  assert.equal(readFileSync(first.path, "utf8"), `${first.key}\n`);
  if (process.platform !== "win32") assert.equal(statSync(first.path).mode & 0o777, 0o600);
  assert.deepEqual(await loadOrCreateApiKey(dir), first);
  assert.notEqual((await loadOrCreateApiKey(tempDir(t))).key, first.key);
});

test("a malformed key file is an error that shows no content and changes nothing", async (t) => {
  const dir = tempDir(t);
  mkdirSync(dirname(keyFile(dir)), { recursive: true });
  for (const bad of ["", "SECRET\n", `ahk_${"a".repeat(42)}\n`, `ahk_${"a".repeat(43)}\n\n`, ` ahk_${"a".repeat(43)}\n`, `ahk_${"a".repeat(43)}\nahk_${"b".repeat(43)}\n`]) {
    writeFileSync(keyFile(dir), bad);
    await assert.rejects(loadOrCreateApiKey(dir), (error) => /malformed/.test(error.message) && !/SECRET|aaaa/.test(error.message), JSON.stringify(bad));
    assert.equal(readFileSync(keyFile(dir), "utf8"), bad);
  }
});
