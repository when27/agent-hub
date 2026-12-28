import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  LIMITS, createReader, isAllowedFileName, isLocalSearchFileName, isPrivateDirName, isSecretFileName, isSensitiveFileName, isWithinRoot,
} from "./gemini-files.js";

function writeFixture(root, relPath, content) {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe("file name rules", () => {
  it("allows password-named code for local search only", () => {
    for (const name of ["PasswordInput.tsx", "password-errors.ts", "reset_password.py"]) {
      assert.equal(isLocalSearchFileName(name), true, name);
      assert.equal(isAllowedFileName(name), false, `${name} must stay out of the paid Gemini reader`);
    }
  });

  it("keeps every other sensitive name blocked for local search", () => {
    for (const name of [
      "passwords.txt", "password.json", "password.yml", "password.md", "password.sql", "password.sh", "password",
      "passwd.py", "password-secret.ts", "passwordCredentials.js", "password_api_key.ts", "password.env.ts",
      "password.min.js", ".password.ts", "secret.ts", "secpasswordret.ts",
    ]) assert.equal(isLocalSearchFileName(name), false, name);
    assert.equal(isLocalSearchFileName("app.js"), true);
  });

  it("recognizes files that hold keys, also as a packed or saved copy", () => {
    for (const name of [
      ".env", ".ENV.local", ".env.gz", "id_rsa", "id_rsa.bak", "server.key", "server.key.gz", "Server.PEM.old",
      "credentials.json", "credentials.json.gz", ".npmrc", ".netrc", ".pgpass", ".auth.json", "cert.pem",
    ]) {
      assert.equal(isSecretFileName(name), true, name);
      assert.equal(isSensitiveFileName(name), true, name);
    }
    for (const name of ["key.js", "tokens.js", "keyboard.ts", "keyboard.js", "level.pak", "monkey.png", "data.gz", "environment.ts", "readme.md"]) {
      assert.equal(isSecretFileName(name), false, name);
      assert.equal(isSensitiveFileName(name), false, name);
    }
    for (const name of [".ssh", ".AWS", ".gnupg"]) assert.equal(isPrivateDirName(name), true, name);
    for (const name of ["src", "aws", "ssh"]) assert.equal(isPrivateDirName(name), false, name);
  });
});

describe("isWithinRoot", () => {
  it("keeps folders whose names begin with two dots inside their root", (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-files-within-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = path.join(base, "a");
    const dotdot = path.join(root, "..b");
    const dots = path.join(root, "...");
    const sibling = path.join(base, "b");
    for (const dir of [root, dotdot, dots, sibling]) fs.mkdirSync(dir, { recursive: true });
    assert.equal(isWithinRoot(root, root), true);
    assert.equal(isWithinRoot(root, dotdot), true);
    assert.equal(isWithinRoot(root, path.join(dotdot, "file.js")), true);
    assert.equal(isWithinRoot(root, dots), true);
    assert.equal(isWithinRoot(root, path.join(root, "..", "b")), false);
    assert.equal(isWithinRoot(root, sibling), false);
  });
});

describe("createReader", () => {
  let root;
  let outside;
  let run;
  let hasDirLink = false;
  let hasFileLink = false;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-files-root-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-files-outside-"));

    // Allowed nonsecret source fixtures.
    writeFixture(root, "README.md", "# Demo Project\nHello reader.\n");
    writeFixture(root, "Makefile", "all:\n\techo ok\n");
    writeFixture(root, "package.json", '{"name":"fixture-demo"}\n');
    writeFixture(root, "src/app.js", [
      "export function greet(name) {",
      "  const pattern = 'a[0]+(b).*';",
      "  return `hello ${name} ${pattern}`;",
      "}",
      "",
    ].join("\n"));
    writeFixture(root, "src/empty.txt", "");
    writeFixture(root, "src/run.js", "export const runner = 'allowed-file-named-run';\n");
    writeFixture(root, "src/binary.js", Buffer.from([0x61, 0x00, 0x62]));

    // Blocked directories and sensitive/non-allowlisted nonsecret fixtures.
    writeFixture(root, ".env", "PLACEHOLDER_VAR=fixture_only\n");
    writeFixture(root, ".hidden/secret.js", "export const x = 'needle-blocked';\n");
    writeFixture(root, "node_modules/pkg/index.js", "export const x = 'needle-blocked';\n");
    writeFixture(root, "vendor/lib/mod.js", "export const x = 'needle-blocked';\n");
    writeFixture(root, "logs/app.txt", "needle-blocked\n");
    writeFixture(root, "run/state.txt", "needle-blocked\n");
    writeFixture(root, "generated/schema.js", "export const x = 'needle-blocked';\n");
    writeFixture(root, "dist/bundle.js", "export const x = 'needle-blocked';\n");
    writeFixture(root, "secrets.json", '{"placeholder":"needle-blocked"}\n');
    writeFixture(root, "credentials.yaml", "placeholder: needle-blocked\n");
    writeFixture(root, "api_key.txt", "needle-blocked\n");
    writeFixture(root, "env.json", '{"placeholder":"needle-blocked"}\n');
    writeFixture(root, "prod.env", "PLACEHOLDER=needle-blocked\n");
    writeFixture(root, "package-lock.json", '{"name":"needle-blocked"}\n');
    writeFixture(root, "cert.pem", "needle-blocked\n");
    writeFixture(root, "image.png", "needle-blocked\n");

    // Outside-of-root fixture for traversal & symlink/junction escape tests.
    writeFixture(outside, "escape.js", "export const escaped = 'needle-outside';\n");

    // Create a directory junction (Windows) or directory symlink (POSIX) pointing outside.
    try {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(outside, path.join(root, "linked-outside"), linkType);
      fs.symlinkSync(path.join(root, "src"), path.join(root, "linked-inside"), linkType);
      hasDirLink = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
    }

    // Create a file symlink where permissions permit.
    try {
      fs.symlinkSync(path.join(outside, "escape.js"), path.join(root, "linked-file.js"), "file");
      hasFileLink = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
    }

    run = createReader(root);
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it("validates cwd and returns a sync tool dispatcher returning plain JSON objects", () => {
    assert.throws(() => createReader(""), /requires a non-empty/);
    assert.throws(() => createReader(path.join(root, "does-not-exist")));
    assert.throws(() => createReader(path.join(root, "README.md")));

    const unknown = run("delete_file", { path: "README.md" });
    assert.equal(typeof unknown.error, "string");
    assert.deepEqual(JSON.parse(JSON.stringify(unknown)), unknown);

    const badArgs = run("list_files", ["not", "an", "object"]);
    assert.equal(typeof badArgs.error, "string");
  });

  it("list_files returns only allowed relative source files and skips blocked dirs/files", () => {
    const res = run("list_files");
    assert.equal(res.error, undefined);
    assert.equal(res.path, ".");
    assert.equal(res.truncated, false);
    assert.deepEqual(res.files, [
      "Makefile",
      "README.md",
      "package.json",
      "src/app.js",
      "src/binary.js",
      "src/empty.txt",
      "src/run.js",
    ]);

    const sub = run("list_files", { path: "./src/" });
    assert.equal(sub.error, undefined);
    assert.equal(sub.path, "src");
    assert.deepEqual(sub.files, [
      "src/app.js",
      "src/binary.js",
      "src/empty.txt",
      "src/run.js",
    ]);

    for (const blocked of [".hidden", "node_modules", "vendor", "logs", "run", "generated", "dist"]) {
      const blockedRes = run("list_files", { path: blocked });
      assert.equal(typeof blockedRes.error, "string", `expected error for ${blocked}`);
    }
  });

  it("read_file reads allowed files with line slicing and validates line arguments", () => {
    const full = run("read_file", { path: "src/app.js" });
    assert.equal(full.error, undefined);
    assert.equal(full.path, "src/app.js");
    assert.equal(full.startLine, 1);
    assert.equal(full.endLine, 4);
    assert.equal(full.totalLines, 4);
    assert.equal(full.truncated, false);
    assert.match(full.content, /export function greet/);

    const slice = run("read_file", { path: "src/app.js", startLine: 2, endLine: 3 });
    assert.equal(slice.error, undefined);
    assert.equal(slice.startLine, 2);
    assert.equal(slice.endLine, 3);
    assert.equal(slice.truncated, false);
    assert.equal(slice.content.split("\n").length, 2);

    const empty = run("read_file", { path: "src/empty.txt" });
    assert.equal(empty.error, undefined);
    assert.equal(empty.totalLines, 0);
    assert.equal(empty.content, "");

    const pastEnd = run("read_file", { path: "README.md", startLine: 50 });
    assert.equal(pastEnd.error, undefined);
    assert.equal(pastEnd.content, "");
    assert.equal(pastEnd.endLine, pastEnd.totalLines);
    assert.equal(run("read_file", { path: "README.md", startLine: 3 }).endLine, 2);

    assert.equal(typeof run("read_file", { path: "src/app.js", startLine: 0 }).error, "string");
    assert.equal(typeof run("read_file", { path: "src/app.js", startLine: 3, endLine: 2 }).error, "string");
    assert.equal(typeof run("read_file", { path: "src/binary.js" }).error, "string");
    assert.equal(typeof run("read_file", { path: "src" }).error, "string");
    assert.equal(typeof run("read_file", { path: "README.md/" }).error, "string");
  });

  it("rejects traversal, absolute paths, Windows aliases/ADS, dotfiles, and sensitive files", () => {
    const forbiddenPaths = [
      "../escape.js",
      "src/../../escape.js",
      "src/../src/app.js",
      "/etc/hosts",
      "\\windows\\win.ini",
      "\\\\server\\share\\file.js",
      "C:\\Windows\\win.ini",
      "C:src/app.js",
      path.join(root, "README.md"),
      "src/app.js:ads",
      "src/app.js:$DATA",
      "CON.js",
      "NUL.txt",
      "AUX",
      "COM1.js",
      "LPT1.txt",
      "SECRET~1.JS",
      "src/app.js.",
      "src/app.js ",
      ".env",
      ".hidden/secret.js",
      "node_modules/pkg/index.js",
      "vendor/lib/mod.js",
      "logs/app.txt",
      "run/state.txt",
      "generated/schema.js",
      "secrets.json",
      "credentials.yaml",
      "api_key.txt",
      "env.json",
      "prod.env",
      "package-lock.json",
      "cert.pem",
      "image.png",
    ];

    for (const p of forbiddenPaths) {
      const res = run("read_file", { path: p });
      assert.equal(typeof res.error, "string", `read_file should reject: ${p}`);
    }
  });

  it("rejects symlinks and junctions on direct access and skips them during traversal", () => {
    if (hasDirLink) {
      assert.equal(typeof run("list_files", { path: "linked-outside" }).error, "string");
      assert.equal(typeof run("read_file", { path: "linked-outside/escape.js" }).error, "string");
      assert.equal(typeof run("search_code", { query: "needle", path: "linked-outside" }).error, "string");

      assert.equal(typeof run("list_files", { path: "linked-inside" }).error, "string");
      assert.equal(typeof run("read_file", { path: "linked-inside/app.js" }).error, "string");

      const listed = run("list_files");
      assert.equal(listed.files.some((f) => f.startsWith("linked-")), false);

      const searched = run("search_code", { query: "needle-outside" });
      assert.deepEqual(searched.matches, []);
    }

    if (hasFileLink) {
      assert.equal(typeof run("read_file", { path: "linked-file.js" }).error, "string");
      const listed = run("list_files");
      assert.equal(listed.files.includes("linked-file.js"), false);
    }
  });

  it("search_code performs literal substring search only across allowed files", () => {
    const literal = run("search_code", { query: "a[0]+(b).*" });
    assert.equal(literal.error, undefined);
    assert.equal(literal.matches.length, 1);
    assert.equal(literal.matches[0].path, "src/app.js");
    assert.equal(literal.matches[0].line, 2);
    assert.equal(literal.matches[0].column, 20);

    const singleFile = run("search_code", { query: "allowed-file-named-run", path: "src/run.js" });
    assert.equal(singleFile.error, undefined);
    assert.equal(singleFile.filesScanned, 1);
    assert.equal(singleFile.matches.length, 1);

    // Blocked files/dirs must never surface matches.
    const blocked = run("search_code", { query: "needle-blocked" });
    assert.equal(blocked.error, undefined);
    assert.deepEqual(blocked.matches, []);

    assert.equal(typeof run("search_code", { query: "" }).error, "string");
    assert.equal(typeof run("search_code", { query: "x".repeat(LIMITS.MAX_QUERY_LENGTH + 1) }).error, "string");
    assert.equal(typeof run("search_code", { query: "x", path: "logs" }).error, "string");
  });

  it("enforces recursion depth, file count, file size, line count, and output length bounds", () => {
    const boundedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-files-bounds-"));
    try {
      // 1. Recursion depth bound.
      const deepSegs = Array.from({ length: LIMITS.MAX_DEPTH + 2 }, (_, i) => `d${i}`);
      writeFixture(boundedRoot, `${deepSegs.join("/")}/too-deep.js`, "export const deep = true;\n");
      const atLimitPath = `${deepSegs.slice(0, LIMITS.MAX_DEPTH).join("/")}/at-limit.js`;
      writeFixture(boundedRoot, atLimitPath, "export const limit = true;\n");
      const twelvePath = `${deepSegs.slice(0, LIMITS.MAX_DEPTH + 1).join("/")}/twelve.js`;
      writeFixture(boundedRoot, twelvePath, "export const over = true;\n");

      // 2. File count bound.
      for (let i = 0; i < LIMITS.MAX_LIST_FILES + 5; i++) {
        writeFixture(boundedRoot, `many/f${String(i).padStart(4, "0")}.js`, `export const n = ${i};\n`);
      }

      // 3. File size bound.
      writeFixture(boundedRoot, "oversized.js", "a".repeat(LIMITS.MAX_FILE_BYTES + 10));

      // 4. Line count & output length bounds.
      const manyLines = Array.from({ length: LIMITS.MAX_READ_LINES + 50 }, (_, i) => `line-${i + 1}-match-me`).join("\n");
      writeFixture(boundedRoot, "many-lines.txt", manyLines);

      const longOutput = Array.from({ length: 50 }, (_, i) => `${i}: ${"x".repeat(500)}`).join("\n");
      writeFixture(boundedRoot, "long-output.txt", longOutput);

      const boundedRun = createReader(boundedRoot);

      // Depth check.
      // Depth is counted from the project root, also when starting below it.
      const deepList = boundedRun("list_files", { path: "d0" });
      assert.equal(deepList.truncated, true);
      assert.equal(deepList.files.includes(atLimitPath), true);
      assert.equal(deepList.files.some((f) => f.endsWith("too-deep.js") || f.endsWith("twelve.js")), false);
      assert.equal(typeof boundedRun("read_file", { path: `${deepSegs.join("/")}/too-deep.js` }).error, "string");
      assert.equal(typeof boundedRun("read_file", { path: twelvePath }).error, "string");
      assert.equal(boundedRun("read_file", { path: atLimitPath }).error, undefined);
      const deepStart = deepSegs.slice(0, LIMITS.MAX_DEPTH + 1).join("/");
      const fromDeep = boundedRun("list_files", { path: deepStart });
      assert.deepEqual([fromDeep.files, fromDeep.truncated], [[], true]);
      const searchFromDeep = boundedRun("search_code", { query: "over", path: deepStart });
      assert.deepEqual([searchFromDeep.matches, searchFromDeep.truncated], [[], true]);

      // File count check.
      const manyList = boundedRun("list_files", { path: "many" });
      assert.equal(manyList.files.length, LIMITS.MAX_LIST_FILES);
      assert.equal(manyList.truncated, true);

      // File size check.
      const bigRead = boundedRun("read_file", { path: "oversized.js" });
      assert.equal(typeof bigRead.error, "string");

      const bigSearch = boundedRun("search_code", { query: "aaaa", path: "oversized.js" });
      assert.equal(bigSearch.matches.length, 0);
      assert.equal(bigSearch.truncated, true);

      // Line count check.
      const linesRead = boundedRun("read_file", { path: "many-lines.txt" });
      assert.equal(linesRead.endLine, LIMITS.MAX_READ_LINES);
      assert.equal(linesRead.truncated, true);

      // Output length check.
      const longRead = boundedRun("read_file", { path: "long-output.txt" });
      assert.equal(longRead.truncated, true);
      assert.ok(longRead.content.length <= LIMITS.MAX_OUTPUT_CHARS);

      // Search match count check.
      const manyMatches = boundedRun("search_code", { query: "match-me", path: "many-lines.txt" });
      assert.equal(manyMatches.matches.length, LIMITS.MAX_SEARCH_MATCHES);
      assert.equal(manyMatches.truncated, true);
    } finally {
      fs.rmSync(boundedRoot, { recursive: true, force: true });
    }
  });

  it("keeps password-named code out of list_files, read_file, and search_code", () => {
    const passRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-files-pass-"));
    try {
      writeFixture(passRoot, "src/PasswordInput.tsx", "export function PasswordInput() { return 'unique-pass-marker'; }\n");
      writeFixture(passRoot, "src/app.ts", "export const ok = 'visible-marker';\n");
      const passRun = createReader(passRoot);
      const listed = passRun("list_files");
      assert.deepEqual(listed.files, ["src/app.ts"]);
      assert.equal(typeof passRun("read_file", { path: "src/PasswordInput.tsx" }).error, "string");
      assert.equal(typeof passRun("search_code", { query: "unique-pass-marker", path: "src/PasswordInput.tsx" }).error, "string");
      const searched = passRun("search_code", { query: "unique-pass-marker" });
      assert.deepEqual(searched.matches, []);
    } finally {
      fs.rmSync(passRoot, { recursive: true, force: true });
    }
  });
});
