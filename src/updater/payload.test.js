import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import {
  buildPayload,
  collectPayloadFiles,
  encodePayload,
  isSafePayloadPath,
  payloadFileName,
  payloadId,
} from "./payload.js";

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub payload ")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

function write(base, relativePath, content) {
  const file = join(base, ...relativePath.split("/"));
  fs.mkdirSync(join(file, ".."), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function baseFixture(base, lineEnding = "\n") {
  write(base, "package.json", '{"name":"agent-hub","version":"1.2.3"}' + lineEnding);
  write(base, "src/a.js", "const a = 1;" + lineEnding + "export default a;" + lineEnding);
  write(base, "src/a.test.js", "test excluded" + lineEnding);
  write(base, "bin/tool.js", "#!/usr/bin/env node" + lineEnding);
  write(base, "docs/guide.md", "# Guide" + lineEnding);
  write(base, "packaging/launch.sh", "#!/bin/sh" + lineEnding + "echo ok" + lineEnding);
  write(base, "local/.env.example", "EXAMPLE=1" + lineEnding);
  write(base, "README.md", "# Read me" + lineEnding);
  write(base, "LICENSE", "MIT License" + lineEnding);
  write(base, "outside.txt", "not shipped" + lineEnding);
}

test("payload uses the explicit allowlist, excludes tests, and normalizes text line endings", (t) => {
  const base = fixture(t);
  baseFixture(base);
  const binary = Buffer.from([0, 1, 2, 13, 10, 255, 0]);
  write(base, "src/data.bin", binary);
  write(base, "local/.env", "SECRET=never-read");
  const payload = buildPayload(base, { commit: "abc123", builtAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(payload.schema, 1);
  assert.equal(payload.name, "agent-hub");
  assert.equal(payload.version, "1.2.3");
  assert.equal(payload.commit, "abc123");
  assert.equal(payload.id, payloadId(payload.files));
  const paths = payload.files.map((file) => file.path);
  assert.deepEqual(paths, [...paths].sort());
  for (const expected of [
    "bin/tool.js",
    "docs/guide.md",
    "local/.env.example",
    "package.json",
    "packaging/launch.sh",
    "README.md",
    "LICENSE",
    "src/a.js",
    "src/data.bin",
  ])
    assert.ok(paths.includes(expected), expected + " should be shipped");
  assert.ok(!paths.includes("src/a.test.js"));
  assert.ok(!paths.includes("outside.txt"));
  assert.ok(!paths.includes("local/.env"));
  const byPath = new Map(payload.files.map((file) => [file.path, file]));
  for (const file of payload.files) {
    const bytes = Buffer.from(file.data, "base64");
    assert.equal(hash(bytes), file.sha256);
  }
  assert.equal(
    Buffer.from(byPath.get("src/a.js").data, "base64").toString("utf8"),
    "const a = 1;\nexport default a;\n",
  );
  assert.equal(
    Buffer.from(byPath.get("packaging/launch.sh").data, "base64").toString("utf8"),
    "#!/bin/sh\necho ok\n",
  );
  assert.ok(Buffer.from(byPath.get("src/data.bin").data, "base64").equals(binary));
  const encoded = encodePayload(payload);
  assert.ok(encoded.length > 0);
  assert.deepEqual(JSON.parse(gunzipSync(encoded).toString("utf8")), payload);
  assert.equal(gzipSync(Buffer.from(JSON.stringify(payload))).length > 0, true);
  assert.match(payloadFileName, /\.json\.gz$/);
});

test("Windows and Linux line endings produce the same payload id", (t) => {
  const lf = fixture(t);
  const crlf = fixture(t);
  baseFixture(lf, "\n");
  baseFixture(crlf, "\r\n");
  const left = buildPayload(lf, { commit: "same", builtAt: "2026-01-01T00:00:00.000Z" });
  const right = buildPayload(crlf, { commit: "same", builtAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(left.id, right.id);
  assert.deepEqual(
    left.files.map((file) => [file.path, file.sha256]),
    right.files.map((file) => [file.path, file.sha256]),
  );
  write(crlf, "src/a.js", "changed\n");
  const changed = buildPayload(crlf, { commit: "same", builtAt: "2026-01-01T00:00:00.000Z" });
  assert.notEqual(changed.id, left.id);
});

test("payload refuses links and private environment files", (t) => {
  const base = fixture(t);
  baseFixture(base);
  const outside = fixture(t);
  write(outside, "secret.txt", "outside");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outside, join(base, "src", "linked"), linkType);
  assert.throws(() => collectPayloadFiles(base), /linked/i);
  fs.rmSync(join(base, "src", "linked"), { recursive: true, force: true });
  write(base, "src/.env", "PRIVATE=1");
  assert.throws(() => collectPayloadFiles(base), /environment/i);
  fs.unlinkSync(join(base, "src", ".env"));
  write(base, "src/.env.local", "PRIVATE=1");
  assert.throws(() => collectPayloadFiles(base), /environment/i);
});

test("payload reports unknown without Git and accepts an injected commit", (t) => {
  const base = fixture(t);
  baseFixture(base);
  const payload = buildPayload(base, { commit: "custom-commit", builtAt: "fixed" });
  assert.equal(payload.commit, "custom-commit");
  assert.equal(payload.builtAt, "fixed");
  const withoutGit = buildPayload(base);
  assert.equal(withoutGit.commit, "unknown");
});

test("payload path validator rejects Windows device names and alternate data streams", () => {
  assert.equal(isSafePayloadPath("src/index.js"), true);
  assert.equal(isSafePayloadPath("local/.env.example"), true);
  for (const unsafe of [
    "con",
    "nul",
    "aux",
    "prn",
    "src/CON.js",
    "src/com1.txt",
    "src/lpt9/file.js",
    "a:b",
    "src/index.js:stream",
    "src/bad?.js",
    "src/bad*.js",
  ]) {
    assert.equal(isSafePayloadPath(unsafe), false, unsafe + " should be rejected");
  }
});

test("buildPayload includes validated extra files sorted with the rest", (t) => {
  const base = fixture(t);
  baseFixture(base);
  const extraBytes = Buffer.from('{"bundle":"data"}\n', "utf8");
  const extraBinary = Buffer.from([0, 255, 13, 10, 1]);
  const payload = buildPayload(base, {
    commit: "abc123",
    builtAt: "2026-01-01T00:00:00.000Z",
    extraFiles: [
      { path: "packaging/native-bundles.json", bytes: extraBytes },
      { path: "packaging/extra.bin", bytes: extraBinary },
    ],
  });
  const paths = payload.files.map((file) => file.path);
  assert.deepEqual(paths, [...paths].sort());
  const byPath = new Map(payload.files.map((file) => [file.path, file]));
  const bundles = byPath.get("packaging/native-bundles.json");
  assert.ok(bundles);
  assert.equal(bundles.sha256, hash(extraBytes));
  assert.ok(Buffer.from(bundles.data, "base64").equals(extraBytes), "extra bytes are kept exactly");
  const binary = byPath.get("packaging/extra.bin");
  assert.equal(binary.sha256, hash(extraBinary));
  assert.ok(Buffer.from(binary.data, "base64").equals(extraBinary));
  assert.equal(payload.id, payloadId(payload.files));
  assert.ok(paths.indexOf("packaging/extra.bin") < paths.indexOf("packaging/native-bundles.json"));
  assert.ok(paths.indexOf("packaging/launch.sh") < paths.indexOf("packaging/native-bundles.json"));

  for (const extraFiles of [
    [{ path: "src/a.js", bytes: Buffer.from("duplicate") }],
    [{ path: "SRC/A.JS", bytes: Buffer.from("duplicate by case") }],
    [
      { path: "packaging/new.json", bytes: Buffer.from("one") },
      { path: "PACKAGING/NEW.JSON", bytes: Buffer.from("two") },
    ],
    [{ path: "../escape.js", bytes: Buffer.from("unsafe") }],
    [{ path: "/absolute.js", bytes: Buffer.from("unsafe") }],
    [{ path: "src/bad?.js", bytes: Buffer.from("unsafe") }],
    [{ path: "src/.env", bytes: Buffer.from("private") }],
    [{ path: "packaging/no-bytes.txt", bytes: "text is not bytes" }],
  ]) {
    assert.throws(() => buildPayload(base, { commit: "abc", builtAt: "fixed", extraFiles }), /payload/);
  }
  assert.throws(
    () => buildPayload(base, { commit: "abc", builtAt: "fixed", extraFiles: "not an array" }),
    /extra payload files/,
  );
  assert.equal(
    buildPayload(base, { commit: "abc", builtAt: "fixed", extraFiles: [] }).files.length,
    payload.files.length - 2,
  );
});
