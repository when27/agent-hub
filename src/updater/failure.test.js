import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { failureText, forgetFailure, lastFailure, noteFailure } from "./failure.js";

function errorOf(action) {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("it did not fail");
}

test("the hub's own errors are shown, on their first line only", () => {
  const ours = "Expected a JSON object in /home/user/.claude.json";
  assert.equal(failureText(new Error(ours + "\nPRIVATE")), ours);
  assert.equal(failureText(new Error("x".repeat(900))).length, 500);
  assert.match(failureText(errorOf(() => parseArgs({ args: ["--wrong"], options: {} }))), /--wrong/);
});

test("an error that can quote a file or a command is not shown", () => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-failure-")));
  class ParserError extends Error {}
  const errors = [
    errorOf(() => JSON.parse('{"key": PRIVATE}')),
    errorOf(() => execFileSync(process.execPath, ["-e", "process.exit(3) // PRIVATE"], { stdio: "ignore", windowsHide: true })),
    errorOf(() => fs.readFileSync(join(folder, "PRIVATE", "settings.json"))),
    new ParserError("line 1: PRIVATE"),
    new TypeError("PRIVATE is not a function"),
  ];
  fs.rmdirSync(folder);
  const texts = errors.map(failureText);
  for (const text of texts) assert.doesNotMatch(text, /PRIVATE/);
  assert.match(texts[0], /file syntax/);
  assert.equal(texts[2], "Could not use settings.json (ENOENT).");
  for (const odd of [undefined, null, "text", {}]) assert.match(failureText(odd), /unexpected/);
});

test("a file in use and a full disk come with advice", () => {
  const refused = (code) => failureText(Object.assign(new Error(code), { code, syscall: "rename", path: "/a/hooks.json" }));
  assert.equal(refused("EBUSY"), "Could not use hooks.json (EBUSY). Close programs that use it and try again.");
  assert.equal(refused("ENOSPC"), "Could not use hooks.json (ENOSPC). The disk is full.");
});

test("the last failure is kept until it is forgotten, and damage to the note does no harm", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-failure-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(lastFailure(dir), null);
  noteFailure(dir, "update", new Error("Cannot stage pinned dependencies."));
  assert.match(lastFailure(dir), /^The last update stopped on .+: Cannot stage pinned dependencies\.$/);
  forgetFailure(dir);
  forgetFailure(dir);
  assert.equal(lastFailure(dir), null);
  fs.writeFileSync(join(dir, "last-failure.json"), "{");
  assert.equal(lastFailure(dir), null);
});
