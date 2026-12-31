import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { payloadId } from "./payload.js";
import { root } from "./platform.js";

const bootstrapScript = fileURLToPath(new URL("../../packaging/bootstrap.mjs", import.meta.url));
const runtimeManifest = fs.readFileSync(join(root, "packaging", "node-runtime.json"), "utf8");
let runCounter = 0;
const runningChildren = new Set();

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

function baseFixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub installer ")));
  t.after(async () => {
    // A test that failed before awaiting its launcher still has it running here, holding the folder.
    for (const child of runningChildren) child.kill();
    await Promise.all([...runningChildren].map((child) => new Promise((resolve) => child.once("close", resolve))));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const home = join(base, "home with space");
  fs.mkdirSync(home, { recursive: true });
  return { base, home };
}

function makePayload(files, options = {}) {
  const entries = Object.entries(files)
    .map(([path, content]) => {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
      return { path, sha256: hash(bytes), data: bytes.toString("base64") };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: 1,
    name: "agent-hub",
    version: options.version ?? "1.0.0",
    commit: options.commit ?? "unknown",
    builtAt: options.builtAt ?? "2026-01-01T00:00:00.000Z",
    id: payloadId(entries),
    files: entries,
  };
}

function payloadFiles(payload) {
  return Object.fromEntries(payload.files.map((file) => [file.path, file.sha256]));
}

function writePayload(base, payload) {
  const file = join(base, "payload-" + ++runCounter + ".json.gz");
  fs.writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(payload), "utf8")));
  return file;
}

function bootstrapEnvironment(home, env = {}) {
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv))
    if (key.startsWith("AGENT_HUB_")) delete childEnv[key];
  Object.assign(childEnv, { USERPROFILE: home, HOME: home }, env);
  return childEnv;
}

function startBootstrap(base, home, payload, nodeArguments = []) {
  const payloadFile = writePayload(base, payload);
  const errFile = join(base, "err-" + runCounter + ".txt");
  const errFd = fs.openSync(errFile, "w");
  const child = spawn(process.execPath, [...nodeArguments, bootstrapScript, "--payload", payloadFile], {
    cwd: home,
    env: bootstrapEnvironment(home),
    stdio: ["ignore", "ignore", errFd],
    windowsHide: true,
    timeout: 60000,
  });
  fs.closeSync(errFd);
  runningChildren.add(child);
  return new Promise((resolve, reject) => {
    child.on("error", (error) => { runningChildren.delete(child); reject(error); });
    child.on("close", (status) => {
      runningChildren.delete(child);
      resolve({ status, stderr: fs.readFileSync(errFile, "utf8") });
    });
  });
}

function runBootstrap(base, home, payload, env = {}) {
  const payloadFile = writePayload(base, payload);
  const outFile = join(base, "out-" + runCounter + ".txt");
  const errFile = join(base, "err-" + runCounter + ".txt");
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  const childEnv = bootstrapEnvironment(home, env);
  let result;
  try {
    result = spawnSync(process.execPath, [bootstrapScript, "--payload", payloadFile], {
      cwd: home,
      env: childEnv,
      stdio: ["ignore", outFd, errFd],
      windowsHide: true,
      timeout: 30000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: fs.readFileSync(outFile, "utf8"),
    stderr: fs.readFileSync(errFile, "utf8"),
  };
}

function ok(result) {
  assert.equal(
    result.status,
    0,
    "bootstrap failed: " + result.stderr + (result.error ? result.error.message : ""),
  );
  return result;
}

function appFile(home, relativePath) {
  return join(home, ".agent-hub", "app", ...relativePath.split("/"));
}

function readMarker(home) {
  return JSON.parse(
    fs.readFileSync(join(home, ".agent-hub", "app", ".agent-hub-package.json"), "utf8"),
  );
}

function baseFiles(overrides = {}) {
  return {
    "bin/agent-hub.js": "console.log('hub');\n",
    "package.json": '{"name":"agent-hub","version":"1.0.0"}\n',
    "packaging/node-runtime.json": runtimeManifest,
    ...overrides,
  };
}

/** The record of an installed app, as text. */
function installRecord(overrides = {}) {
  return JSON.stringify({
    schema: 1,
    id: "a".repeat(64),
    version: "0.9.0",
    commit: "unknown",
    builtAt: "2026-01-01T00:00:00.000Z",
    status: "complete",
    files: {},
    ...overrides,
  });
}

function snapshotTree(dir, relative = "") {
  const entries = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const target = join(dir, name);
    const key = relative ? relative + "/" + name : name;
    if (fs.lstatSync(target).isDirectory()) Object.assign(entries, snapshotTree(target, key));
    else entries[key] = hash(fs.readFileSync(target));
  }
  return entries;
}

test("fresh install writes files, marker and relative terminal command; rerun does nothing", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "hello\n" }));
  const first = ok(runBootstrap(base, home, payload));
  assert.equal(first.stdout, "");
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "hello\n");
  assert.equal(
    fs.readFileSync(appFile(home, "bin/agent-hub.js"), "utf8"),
    "console.log('hub');\n",
  );
  const marker = readMarker(home);
  assert.equal(marker.schema, 1);
  assert.equal(marker.id, payload.id);
  assert.equal(marker.version, payload.version);
  assert.equal(marker.commit, payload.commit);
  assert.equal(marker.builtAt, payload.builtAt);
  assert.equal(marker.status, "complete");
  assert.deepEqual(marker.files, payloadFiles(payload));
  const wrapper = join(
    home,
    ".agent-hub",
    "bin",
    process.platform === "win32" ? "agent-hub.cmd" : "agent-hub",
  );
  assert.ok(fs.existsSync(wrapper));
  const wrapperText = fs.readFileSync(wrapper, "utf8");
  assert.ok(!wrapperText.includes(home));
  if (process.platform === "win32") {
    assert.match(wrapperText, /%~dp0/);
    assert.match(wrapperText, /app\\bin\\agent-hub\.js/);
    assert.match(wrapperText, /runtime/);
  } else {
    assert.match(wrapperText, /app\/bin\/agent-hub\.js/);
    assert.notEqual(fs.statSync(wrapper).mode & 0o111, 0);
  }
  const markerText = fs.readFileSync(
    join(home, ".agent-hub", "app", ".agent-hub-package.json"),
    "utf8",
  );
  const second = ok(runBootstrap(base, home, payload));
  assert.equal(second.stdout, "");
  assert.equal(second.stderr, "");
  assert.equal(
    fs.readFileSync(join(home, ".agent-hub", "app", ".agent-hub-package.json"), "utf8"),
    markerText,
  );
});

test("upgrade adds, changes and deletes files while preserving unlisted files", (t) => {
  const { base, home } = baseFixture(t);
  const v1 = makePayload(
    baseFiles({
      "src/a.js": "a1\n",
      "src/b.js": "b1\n",
      "src/c.js": "c1\n",
    }),
    { version: "1.0.0", builtAt: "2026-01-01T00:00:00.000Z" },
  );
  const v2 = makePayload(
    baseFiles({
      "src/a.js": "a2\n",
      "src/b.js": "b1\n",
      "src/d.js": "d2\n",
      "package.json": '{"name":"agent-hub","version":"2.0.0"}\n',
    }),
    { version: "2.0.0", builtAt: "2026-02-01T00:00:00.000Z" },
  );
  ok(runBootstrap(base, home, v1));
  fs.mkdirSync(appFile(home, "local"), { recursive: true });
  fs.writeFileSync(appFile(home, "local/keep.txt"), "keep local");
  fs.mkdirSync(appFile(home, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(appFile(home, "node_modules/pkg/index.js"), "keep module");
  fs.writeFileSync(appFile(home, "user.txt"), "keep user");
  ok(runBootstrap(base, home, v2));
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a2\n");
  assert.equal(fs.readFileSync(appFile(home, "src/b.js"), "utf8"), "b1\n");
  assert.equal(fs.existsSync(appFile(home, "src/c.js")), false);
  assert.equal(fs.readFileSync(appFile(home, "src/d.js"), "utf8"), "d2\n");
  assert.equal(fs.readFileSync(appFile(home, "local/keep.txt"), "utf8"), "keep local");
  assert.equal(
    fs.readFileSync(appFile(home, "node_modules/pkg/index.js"), "utf8"),
    "keep module",
  );
  assert.equal(fs.readFileSync(appFile(home, "user.txt"), "utf8"), "keep user");
  const marker = readMarker(home);
  assert.equal(marker.status, "complete");
  assert.equal(marker.version, "2.0.0");
  assert.equal(marker.id, v2.id);
  assert.deepEqual(marker.files, payloadFiles(v2));
});

test("an interrupted install is repaired by running the same payload again", (t) => {
  const { base, home } = baseFixture(t);
  const v1 = makePayload(
    baseFiles({
      "src/a.js": "a1\n",
      "src/b.js": "b1\n",
      "src/c.js": "c1\n",
    }),
    { version: "1.0.0", builtAt: "2026-01-01T00:00:00.000Z" },
  );
  const v2 = makePayload(
    baseFiles({
      "src/a.js": "a2\n",
      "src/b.js": "b1\n",
      "src/d.js": "d2\n",
      "package.json": '{"name":"agent-hub","version":"2.0.0"}\n',
    }),
    { version: "2.0.0", builtAt: "2026-02-01T00:00:00.000Z" },
  );
  ok(runBootstrap(base, home, v1));
  const v1Marker = readMarker(home);
  const v2Files = payloadFiles(v2);
  const installingFiles = { ...v1Marker.files };
  for (const file of v2.files)
    if (!Object.hasOwn(installingFiles, file.path)) installingFiles[file.path] = file.sha256;
  fs.writeFileSync(
    appFile(home, ".agent-hub-package.json"),
    JSON.stringify(
      {
        schema: 1,
        id: v2.id,
        version: v2.version,
        commit: v2.commit,
        builtAt: v2.builtAt,
        status: "installing",
        files: installingFiles,
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(appFile(home, "src/a.js"), "a2\n");
  fs.unlinkSync(appFile(home, "src/b.js"));
  fs.rmSync(appFile(home, "src/d.js"), { force: true });
  const repaired = ok(runBootstrap(base, home, v2));
  assert.equal(repaired.stdout, "");
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a2\n");
  assert.equal(fs.readFileSync(appFile(home, "src/b.js"), "utf8"), "b1\n");
  assert.equal(fs.readFileSync(appFile(home, "src/d.js"), "utf8"), "d2\n");
  assert.equal(fs.existsSync(appFile(home, "src/c.js")), false);
  const marker = readMarker(home);
  assert.equal(marker.status, "complete");
  assert.equal(marker.id, v2.id);
  assert.deepEqual(marker.files, v2Files);
  assert.equal(fs.existsSync(appFile(home, "local/replaced")), false);
});

test("an interrupted fresh install is repaired without changing other files", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a1\n", "src/b.js": "b1\n" }));
  const files = payloadFiles(payload);
  fs.mkdirSync(join(home, ".agent-hub", "app"), { recursive: true });
  fs.writeFileSync(
    join(home, ".agent-hub", "app", ".agent-hub-package.json"),
    JSON.stringify(
      {
        schema: 1,
        id: payload.id,
        version: payload.version,
        commit: payload.commit,
        builtAt: payload.builtAt,
        status: "installing",
        files,
      },
      null,
      2,
    ) + "\n",
  );
  fs.mkdirSync(join(home, ".agent-hub", "app", "src"), { recursive: true });
  fs.writeFileSync(appFile(home, "src/a.js"), "a1\n");
  ok(runBootstrap(base, home, payload));
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a1\n");
  assert.equal(fs.readFileSync(appFile(home, "src/b.js"), "utf8"), "b1\n");
  assert.equal(readMarker(home).status, "complete");
});

test("a fresh app folder with only the marker's own temporary file installs normally", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a1\n" }));
  const appDir = join(home, ".agent-hub", "app");
  fs.mkdirSync(appDir, { recursive: true });
  const temporary = join(
    appDir,
    ".agent-hub-package.json.12345.11111111-1111-1111-1111-111111111111.tmp",
  );
  fs.writeFileSync(temporary, '{"schema":1');
  ok(runBootstrap(base, home, payload));
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a1\n");
  assert.equal(readMarker(home).status, "complete");
  assert.equal(fs.existsSync(temporary), false, "the launcher's own temporary marker file is removed");
});

test("a fresh app folder with a marker temporary file and another file is refused and left alone", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a1\n" }));
  const appDir = join(home, ".agent-hub", "app");
  fs.mkdirSync(appDir, { recursive: true });
  const temporary = join(
    appDir,
    ".agent-hub-package.json.12345.11111111-1111-1111-1111-111111111111.tmp",
  );
  const other = join(appDir, "notes.txt");
  fs.writeFileSync(temporary, "partial");
  fs.writeFileSync(other, "keep");
  const result = runBootstrap(base, home, payload);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Move the app folder aside/);
  assert.equal(fs.readFileSync(temporary, "utf8"), "partial");
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
});

test("a fresh app folder is refused for a marker temporary name that is not a regular own file", (t) => {
  const { base } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a1\n" }));
  const cases = [
    ["a directory", ".agent-hub-package.json.12345.11111111-1111-1111-1111-111111111111.tmp", "dir"],
    ["a near-miss file", ".agent-hub-package.json.12345.not-a-uuid.tmp", "file"],
  ];
  for (let index = 0; index < cases.length; index++) {
    const [what, name, kind] = cases[index];
    const home = join(base, "case-" + index);
    const appDir = join(home, ".agent-hub", "app");
    fs.mkdirSync(appDir, { recursive: true });
    const target = join(appDir, name);
    if (kind === "dir") fs.mkdirSync(target);
    else fs.writeFileSync(target, "keep");
    const result = runBootstrap(base, home, payload);
    assert.equal(result.status, 1, what);
    assert.match(result.stderr, /Move the app folder aside/, what);
    assert.equal(fs.existsSync(target), true, what + " is left alone");
  }
});

test("a newer installed copy is kept and reported", (t) => {
  const { base, home } = baseFixture(t);
  const newer = makePayload(baseFiles({ "src/a.js": "newer\n" }), {
    version: "2.0.0",
    builtAt: "2026-02-01T00:00:00.000Z",
  });
  const older = makePayload(baseFiles({ "src/a.js": "older\n" }), {
    version: "1.0.0",
    builtAt: "2026-01-01T00:00:00.000Z",
  });
  ok(runBootstrap(base, home, newer));
  const result = ok(runBootstrap(base, home, older));
  assert.match(result.stdout, /2\.0\.0/);
  assert.match(result.stdout, /keeping/i);
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "newer\n");
  assert.equal(readMarker(home).version, "2.0.0");
  const sameVersionNewerBuild = makePayload(baseFiles({ "src/a.js": "other\n" }), {
    version: "2.0.0",
    builtAt: "2026-01-01T00:00:00.000Z",
  });
  const kept = ok(runBootstrap(base, home, sameVersionNewerBuild));
  assert.match(kept.stdout, /keeping/i);
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "newer\n");
});

test("tampered hashes and hostile paths are refused before any write", (t) => {
  const { base } = baseFixture(t);
  const tampered = makePayload(baseFiles({ "src/a.js": "a\n" }));
  tampered.files[0].sha256 = "0".repeat(64);
  const tamperedId = makePayload(baseFiles({ "src/a.js": "a\n" }));
  tamperedId.id = "f".repeat(64);
  const cases = [
    tampered,
    tamperedId,
    makePayload(baseFiles({ "../x": "x" })),
    makePayload(baseFiles({ "C:\\x": "x" })),
    makePayload(baseFiles({ "C:/x": "x" })),
    makePayload(baseFiles({ "/absolute": "x" })),
    makePayload(baseFiles({ "local/.env": "x" })),
    makePayload(baseFiles({ "local/other.txt": "x" })),
    makePayload(baseFiles({ "src/A.js": "a", "src/a.js": "b" })),
    makePayload({ ...baseFiles(), "src/a.js": "a", "src/../b.js": "b" }),
    makePayload(baseFiles({ "con": "x" })),
    makePayload(baseFiles({ "src/nul.js": "x" })),
    makePayload(baseFiles({ "src/aux/a.js": "x" })),
    makePayload(baseFiles({ "src/com1.txt": "x" })),
    makePayload(baseFiles({ "a:b": "x" })),
    makePayload(baseFiles({ "src/a.js:stream": "x" })),
    { schema: 2, name: "agent-hub", version: "1", commit: "x", builtAt: "x", id: "0".repeat(64), files: [] },
    { schema: 1, name: "not-agent-hub", version: "1", commit: "x", builtAt: "x", id: "0".repeat(64), files: [] },
  ];
  for (let index = 0; index < cases.length; index++) {
    const home = join(base, "hostile-" + index);
    fs.mkdirSync(home, { recursive: true });
    const result = runBootstrap(base, home, cases[index]);
    assert.equal(result.status, 1, "case " + index + " should fail");
    assert.ok(result.stderr.trim().length > 0);
    assert.ok(!result.stderr.includes("\n    at "));
    assert.equal(fs.existsSync(join(home, ".agent-hub", "app")), false);
    assert.equal(fs.existsSync(join(home, ".agent-hub", "x")), false);
    assert.equal(fs.existsSync(join(base, "x")), false);
  }
});

test("linked app folder and linked write target are refused", (t) => {
  const { base } = baseFixture(t);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const home1 = join(base, "linked-home");
  const target1 = join(base, "linked-target");
  fs.mkdirSync(join(home1, ".agent-hub"), { recursive: true });
  fs.mkdirSync(target1);
  const appLink = join(home1, ".agent-hub", "app");
  fs.symlinkSync(target1, appLink, linkType);
  try {
    const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
    const result = runBootstrap(base, home1, payload);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /link/i);
    assert.deepEqual(fs.readdirSync(target1), []);
  } finally {
    fs.rmSync(appLink, { recursive: true, force: true });
  }
  const home2 = join(base, "linked-sub-home");
  const target2 = join(base, "linked-sub-target");
  fs.mkdirSync(join(home2, ".agent-hub", "app"), { recursive: true });
  fs.mkdirSync(target2);
  fs.writeFileSync(
    join(home2, ".agent-hub", "app", ".agent-hub-package.json"),
    JSON.stringify({
      schema: 1,
      id: "a".repeat(64),
      version: "0.9.0",
      commit: "unknown",
      builtAt: "2026-01-01T00:00:00.000Z",
      status: "complete",
      files: {},
    }),
  );
  const subLink = join(home2, ".agent-hub", "app", "src");
  fs.symlinkSync(target2, subLink, linkType);
  try {
    const payload = makePayload(baseFiles({ "src/a.js": "a\n" }), { version: "2.0.0" });
    const result = runBootstrap(base, home2, payload);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /link/i);
    assert.equal(fs.existsSync(join(target2, "a.js")), false);
  } finally {
    fs.rmSync(subLink, { recursive: true, force: true });
  }
});

test("user-modified shipped file is backed up and replaced; modified agents.config.json is kept", (t) => {
  const { base, home } = baseFixture(t);
  const v1 = makePayload(
    baseFiles({
      "src/a.js": "old\n",
      "agents.config.json": '{"a":1}\n',
    }),
    { version: "1.0.0", builtAt: "2026-01-01T00:00:00.000Z" },
  );
  const v2 = makePayload(
    baseFiles({
      "src/a.js": "new\n",
      "agents.config.json": '{"a":2}\n',
      "package.json": '{"name":"agent-hub","version":"2.0.0"}\n',
    }),
    { version: "2.0.0", builtAt: "2026-02-01T00:00:00.000Z" },
  );
  ok(runBootstrap(base, home, v1));
  fs.writeFileSync(appFile(home, "src/a.js"), "mine\n");
  fs.writeFileSync(appFile(home, "agents.config.json"), '{"user":true}\n');
  const result = ok(runBootstrap(base, home, v2));
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 2);
  assert(lines.some(line => /agents\.config\.json\.new/.test(line)));
  assert(lines.some(line => /local\/replaced\/1\.0\.0\/src\/a\.js/.test(line)));
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "new\n");
  assert.equal(
    fs.readFileSync(appFile(home, "local/replaced/1.0.0/src/a.js"), "utf8"),
    "mine\n",
  );
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json"), "utf8"), '{"user":true}\n');
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json.new"), "utf8"), '{"a":2}\n');
  assert.equal(
    fs.existsSync(appFile(home, "local/replaced/1.0.0/agents.config.json")),
    false,
  );
  const marker = readMarker(home);
  assert.equal(marker.status, "complete");
  const expected = payloadFiles(v2);
  assert.equal(marker.files["agents.config.json"], expected["agents.config.json"]);
});

// Runs the bootstrap with a faulty install.lock. `faults` is the source of an object whose functions run before
// each create, read or remove of the lock, get the number of that call, and can throw refuse(code).
function runWithLockFaults(base, home, faults) {
  const script = join(base, "faults-" + ++runCounter + ".mjs");
  const report = join(base, "faults-" + runCounter + ".json");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
const lock = ${JSON.stringify(join(home, ".agent-hub", "install.lock"))};
const { writeFileSync: create, readFileSync: read, unlinkSync: remove } = fs;
const seen = { create: 0, read: 0, remove: 0 };
const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
const otherLock = JSON.stringify({ pid: process.ppid, nonce: "other launcher" });
const otherStarts = () => { remove(lock); create(lock, otherLock); };
const otherFinishes = () => { seen.otherKeptItsLock = read(lock, "utf8") === otherLock; remove(lock); };
const faults = ${faults};
const watch = (step, original) => (target, ...rest) => {
  if (target === lock) {
    seen[step]++;
    faults[step]?.(seen[step]);
  }
  return original(target, ...rest);
};
fs.writeFileSync = watch("create", create);
fs.readFileSync = watch("read", read);
fs.unlinkSync = watch("remove", remove);
process.on("exit", () => create(${JSON.stringify(report)}, JSON.stringify(seen)));
`,
  );
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const result = runBootstrap(base, home, payload, { NODE_OPTIONS: "--import=" + pathToFileURL(script).href });
  return { ...result, seen: JSON.parse(fs.readFileSync(report, "utf8")) };
}

for (const code of ["EPERM", "EACCES", "EBUSY"])
  test("a launcher tries again when Windows answers " + code + " for a lock that is just being deleted", (t) => {
    const { base, home } = baseFixture(t);
    const result = ok(
      runWithLockFaults(base, home, `{ create(call) { if (call <= 2) refuse("${code}"); } }`),
    );
    assert.equal(result.seen.create, 3);
    assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a\n");
    assert.equal(fs.existsSync(join(home, ".agent-hub", "install.lock")), false);
  });

test("a folder that stays unwritable is still reported after a few tries", (t) => {
  for (const [code, mostTries] of [["EPERM", 10], ["EACCES", 10], ["EBUSY", 10], ["EROFS", 1]]) {
    const { base, home } = baseFixture(t);
    const result = runWithLockFaults(base, home, `{ create() { refuse("${code}"); } }`);
    assert.equal(result.status, 1, code);
    assert.match(result.stderr, /^Cannot update install\.lock\. .*check permissions/, code);
    assert.ok(result.seen.create <= mostTries, code + " was tried " + result.seen.create + " times");
    assert.equal(fs.existsSync(join(home, ".agent-hub", "app")), false, code);
  }
});

test("an old lock that cannot be removed is still reported after a few tries", (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock");
  fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: -1 }));
  const result = runWithLockFaults(base, home, `{ remove() { refuse("EPERM"); } }`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Cannot clear an old install lock\./);
  assert.ok(result.seen.remove > 1 && result.seen.remove <= 10, "tried " + result.seen.remove + " times");
  assert.equal(fs.existsSync(lock), true);
});

for (const [moment, step, call, code] of [
  ["first reads the old one", "read", 1, "ENOENT"],
  ["first reads the old one", "read", 1, "EPERM"],
  ["checks the old one again", "read", 2, "ENOENT"],
  ["checks the old one again", "read", 2, "EPERM"],
  ["removes the old one", "remove", 1, "EPERM"],
])
  test("a new lock of another launcher is kept when it appears as this one " + moment + " (" + code + ")", (t) => {
    const { base, home } = baseFixture(t);
    const lock = join(home, ".agent-hub", "install.lock");
    fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: -1 }));
    const old = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(lock, old, old);
    const result = ok(
      runWithLockFaults(
        base,
        home,
        `{
          ${step}(call) { if (call === ${call}) { otherStarts(); refuse("${code}"); } },
          create(call) { if (call === 3) otherFinishes(); },
        }`,
      ),
    );
    assert.equal(result.seen.otherKeptItsLock, true);
    assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a\n");
    assert.equal(fs.existsSync(lock), false);
  });

test("a launcher removes its own lock even when Windows refuses that at first", (t) => {
  const { base, home } = baseFixture(t);
  const result = ok(runWithLockFaults(base, home, `{ remove(call) { if (call === 1) refuse("EBUSY"); } }`));
  assert.equal(result.seen.remove, 2);
  assert.equal(fs.existsSync(join(home, ".agent-hub", "install.lock")), false);
});

test("an existing lock that cannot be read is reported and kept", (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock");
  fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
  const oldContent = JSON.stringify({ pid: -1 });
  fs.writeFileSync(lock, oldContent);
  const old = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(lock, old, old);
  const result = runWithLockFaults(base, home, `{ read() { refuse("EACCES"); } }`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Cannot update install\.lock\./);
  assert.ok(result.seen.read > 1 && result.seen.read <= 10, "tried " + result.seen.read + " times");
  assert.equal(result.seen.remove, 0);
  assert.equal(fs.existsSync(lock), true);
  assert.equal(fs.readFileSync(lock, "utf8"), oldContent);
});

test("a launcher does not remove a lock that replaced its own", (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock");
  const result = ok(
    runWithLockFaults(
      base,
      home,
      `{ remove(call) { if (call === 1) { otherStarts(); refuse("EPERM"); } } }`,
    ),
  );
  assert.equal(result.seen.remove, 1);
  assert.equal(fs.existsSync(lock), true);
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).nonce, "other launcher");
});

test("an active installer lock is refused and a stale lock is recovered", (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock");
  fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const busy = runBootstrap(base, home, payload, { AGENT_HUB_INSTALL_LOCK_WAIT_MS: "0" });
  assert.equal(busy.status, 1);
  assert.equal(busy.stdout, "");
  assert.equal(
    busy.stderr,
    "Another Agent Hub install is running. Wait for it to finish and run the launcher again. If no other launcher is open, delete " +
      lock +
      " first.\n",
  );
  assert.ok(fs.existsSync(lock));
  fs.writeFileSync(lock, JSON.stringify({ pid: -1 }));
  ok(runBootstrap(base, home, payload));
  assert.equal(fs.existsSync(lock), false);
});

test("a launcher waiting for another prints one waiting line after two seconds", (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock");
  fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const busy = runBootstrap(base, home, payload, { AGENT_HUB_INSTALL_LOCK_WAIT_MS: "2500" });
  assert.equal(busy.status, 1);
  assert.equal(busy.stdout, "Another Agent Hub install is running. Waiting for it to finish...\n");
  assert.match(busy.stderr, /If no other launcher is open, delete .*install\.lock first\./);
  assert.ok(fs.existsSync(lock));
});

test("damaged installation records are repaired and keep user files and local data", (t) => {
  const cases = [
    ["truncated record", '{"schema":1,"id":"' + "a".repeat(64)],
    ["empty record file", ""],
    ["array record", JSON.stringify([])],
    ["bad file hash", installRecord({ files: { "src/a.js": "not-a-hash" } })],
    ["unsafe file path", installRecord({ files: { "../outside.js": "a".repeat(64) } })],
  ];
  for (const [label, markerText] of cases) {
    const { base, home } = baseFixture(t);
    const payload = makePayload(
      baseFiles({
        "src/a.js": "shipped new\n",
        "agents.config.json": '{"shipped":2}\n',
      }),
      { version: "2.0.0", builtAt: "2026-02-01T00:00:00.000Z" },
    );
    const appDir = join(home, ".agent-hub", "app");
    fs.mkdirSync(join(appDir, "local"), { recursive: true });
    fs.mkdirSync(join(appDir, "src"), { recursive: true });
    const localBytes = Buffer.from([0, 1, 2, 10, 13, 255]);
    const userBytes = Buffer.from("keep my own file\r\n", "utf8");
    const configBytes = Buffer.from('{"mine":true}\r\n', "utf8");
    const oldShippedBytes = Buffer.from("I changed this shipped file\r\n", "utf8");
    fs.writeFileSync(join(appDir, "local", "keep.txt"), localBytes);
    fs.writeFileSync(join(appDir, "user.txt"), userBytes);
    fs.writeFileSync(join(appDir, "src", "a.js"), oldShippedBytes);
    fs.writeFileSync(join(appDir, "agents.config.json"), configBytes);
    fs.writeFileSync(join(appDir, ".agent-hub-package.json"), markerText);
    const result = ok(runBootstrap(base, home, payload));
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    assert.equal(
      lines[0],
      "The installation record was damaged and is written again. Files that differ from this version are kept in local/replaced.",
      label,
    );
    assert(lines.some((line) => line.includes("agents.config.json.new")), label);
    assert(lines.some((line) => line.includes("local/replaced/unknown/src/a.js")), label);
    assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "shipped new\n", label);
    assert(
      fs.readFileSync(appFile(home, "local/replaced/unknown/src/a.js")).equals(oldShippedBytes),
      label,
    );
    assert(fs.readFileSync(appFile(home, "local/keep.txt")).equals(localBytes), label);
    assert(fs.readFileSync(appFile(home, "user.txt")).equals(userBytes), label);
    assert(fs.readFileSync(appFile(home, "agents.config.json")).equals(configBytes), label);
    assert.equal(
      fs.readFileSync(appFile(home, "agents.config.json.new"), "utf8"),
      '{"shipped":2}\n',
      label,
    );
    assert.equal(readMarker(home).status, "complete", label);
    assert.deepEqual(readMarker(home).files, payloadFiles(payload), label);
    const before = snapshotTree(join(home, ".agent-hub"));
    const second = ok(runBootstrap(base, home, payload));
    assert.equal(second.stdout, "", label);
    assert.equal(second.stderr, "", label);
    assert.deepEqual(snapshotTree(join(home, ".agent-hub")), before, label);
  }
});

test("an installation record from a newer launcher is refused and nothing changes", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const appDir = join(home, ".agent-hub", "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    join(appDir, ".agent-hub-package.json"),
    installRecord({ schema: 2, version: "9.0.0" }),
  );
  const before = snapshotTree(join(home, ".agent-hub"));
  const result = runBootstrap(base, home, payload);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    "This Agent Hub installation was made by a newer launcher. Download the latest launcher.\n",
  );
  assert.deepEqual(snapshotTree(join(home, ".agent-hub")), before);
});

test("an unreadable installation record tells the user to check permissions, not to delete the folder", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const appDir = join(home, ".agent-hub", "app");
  const marker = join(appDir, ".agent-hub-package.json");
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(marker, installRecord());
  const script = join(base, "unreadable-marker.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
const marker = ${JSON.stringify(marker)};
const original = fs.readFileSync;
fs.readFileSync = (target, ...rest) => {
  if (target === marker) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  return original(target, ...rest);
};
`,
  );
  const result = runBootstrap(base, home, payload, {
    NODE_OPTIONS: "--import=" + pathToFileURL(script).href,
  });
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    "Cannot read the Agent Hub installation record. Check folder permissions and run the launcher again.\n",
  );
});

test("a launcher leaves an old lock to another one that is removing it, unless that one was stopped", async (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock"), clearing = lock + ".clear";
  fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: -1 }));
  fs.writeFileSync(clearing, "");
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const waiting = startBootstrap(base, home, payload);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.deepEqual([fs.existsSync(lock), fs.existsSync(clearing)], [true, true]);
  const old = new Date(Date.now() - 2 * 60 * 1000);
  fs.utimesSync(clearing, old, old);
  assert.equal((await waiting).status, 0);
  assert.deepEqual([fs.existsSync(lock), fs.existsSync(clearing)], [false, false]);
});

test("a launcher never removes the lock of one that took over while it looked at yesterday's lock", async (t) => {
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  await Promise.all([1, 2, 3, 4, 5, 6].map(async (look) => {
    const { base, home } = baseFixture(t);
    const lock = join(home, ".agent-hub", "install.lock"), mine = JSON.stringify({ pid: process.pid });
    fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: -1 }));
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(lock, yesterday, yesterday);
    // The other launcher takes over right after one of this launcher's looks at the lock. From the fifth on, it holds the .clear file.
    const preload = join(base, "take-over.mjs");
    fs.writeFileSync(preload, `import fs from "node:fs";
      let looks = 0;
      for (const name of ["lstatSync", "readFileSync"]) {
        const original = fs[name];
        fs[name] = (path, ...rest) => {
          const result = original(path, ...rest);
          if (path === ${JSON.stringify(lock)} && ++looks === ${look}) {
            fs.unlinkSync(path);
            fs.writeFileSync(path, ${JSON.stringify(mine)});
            fs.writeFileSync(${JSON.stringify(join(base, "taken"))}, "");
          }
          return result;
        };
      }`);
    let isDone = false;
    const running = startBootstrap(base, home, payload, ["--import", pathToFileURL(preload).href]).finally(() => { isDone = true; });
    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(join(base, "taken")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(fs.existsSync(lock) && fs.readFileSync(lock, "utf8"), mine, "after look " + look);
    assert.equal(isDone, false, "it waits for the other one");
    fs.unlinkSync(lock);
    assert.equal((await running).status, 0);
  }));
});

for (const start of ["", " over an old lock"])
test("launchers started together" + start + " wait for each other and all succeed", async (t) => {
  const { base, home } = baseFixture(t);
  if (start) {
    fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
    fs.writeFileSync(join(home, ".agent-hub", "install.lock"), JSON.stringify({ pid: -1 }));
  }
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  const results = await Promise.all(
    Array.from({ length: 4 }, () => startBootstrap(base, home, payload)),
  );
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a\n");
  assert.equal(readMarker(home).status, "complete");
  assert.equal(fs.existsSync(join(home, ".agent-hub", "install.lock")), false);
});

test("a lock older than 15 minutes is stale even when its pid was reused", (t) => {
  const { base, home } = baseFixture(t);
  const lock = join(home, ".agent-hub", "install.lock");
  fs.mkdirSync(join(home, ".agent-hub"), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const old = new Date(Date.now() - 16 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  ok(runBootstrap(base, home, payload));
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a\n");
});

test("same-version edits to customisable files are kept silently and other files are repaired with a backup", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(
    baseFiles({
      "src/a.js": "shipped\n",
      "agents.config.json": '{"shipped":1}\n',
      "skills/demo/SKILL.md": "shipped skill\n",
      "skills/demo/description.txt": "Use when testing.\n",
    }),
  );
  ok(runBootstrap(base, home, payload));
  fs.writeFileSync(appFile(home, "agents.config.json"), '{"mine":1}\n');
  fs.writeFileSync(appFile(home, "skills/demo/SKILL.md"), "my skill edit\n");
  const markerBefore = fs.readFileSync(
    join(home, ".agent-hub", "app", ".agent-hub-package.json"),
    "utf8",
  );
  const same = ok(runBootstrap(base, home, payload));
  assert.equal(same.stdout, "");
  assert.equal(same.stderr, "");
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json"), "utf8"), '{"mine":1}\n');
  assert.equal(fs.readFileSync(appFile(home, "skills/demo/SKILL.md"), "utf8"), "my skill edit\n");
  assert.equal(fs.existsSync(appFile(home, "agents.config.json.new")), false);
  assert.equal(fs.existsSync(appFile(home, "skills/demo/SKILL.md.new")), false);
  assert.equal(
    fs.readFileSync(join(home, ".agent-hub", "app", ".agent-hub-package.json"), "utf8"),
    markerBefore,
  );
  assert.deepEqual(readMarker(home).files, payloadFiles(payload));

  fs.writeFileSync(appFile(home, "src/a.js"), "my replacement\n");
  const repaired = ok(runBootstrap(base, home, payload));
  assert.match(repaired.stdout, /local\/replaced\/1\.0\.0\/src\/a\.js/);
  assert.equal(repaired.stdout.trim().split("\n").length, 1);
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "shipped\n");
  assert.equal(
    fs.readFileSync(appFile(home, "local/replaced/1.0.0/src/a.js"), "utf8"),
    "my replacement\n",
  );
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json"), "utf8"), '{"mine":1}\n');
  assert.equal(fs.readFileSync(appFile(home, "skills/demo/SKILL.md"), "utf8"), "my skill edit\n");
});

test("upgrade saves .new beside modified customisable files only when their shipped content changed", (t) => {
  const { base, home } = baseFixture(t);
  const v1 = makePayload(
    baseFiles({
      "src/a.js": "a1\n",
      "agents.config.json": '{"a":1}\n',
      "skills/demo/SKILL.md": "skill v1\n",
    }),
    { version: "1.0.0", builtAt: "2026-01-01T00:00:00.000Z" },
  );
  const v2 = makePayload(
    baseFiles({
      "src/a.js": "a2\n",
      "agents.config.json": '{"a":2}\n',
      "skills/demo/SKILL.md": "skill v2\n",
      "package.json": '{"name":"agent-hub","version":"2.0.0"}\n',
    }),
    { version: "2.0.0", builtAt: "2026-02-01T00:00:00.000Z" },
  );
  ok(runBootstrap(base, home, v1));
  fs.writeFileSync(appFile(home, "agents.config.json"), '{"mine":true}\n');
  fs.writeFileSync(appFile(home, "skills/demo/SKILL.md"), "my skill\n");
  const upgraded = ok(runBootstrap(base, home, v2));
  const lines = upgraded.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 2);
  assert(lines.some(line => /agents\.config\.json\.new/.test(line)));
  assert(lines.some(line => /skills\/demo\/SKILL\.md\.new/.test(line)));
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json"), "utf8"), '{"mine":true}\n');
  assert.equal(fs.readFileSync(appFile(home, "skills/demo/SKILL.md"), "utf8"), "my skill\n");
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json.new"), "utf8"), '{"a":2}\n');
  assert.equal(fs.readFileSync(appFile(home, "skills/demo/SKILL.md.new"), "utf8"), "skill v2\n");
  assert.deepEqual(readMarker(home).files, payloadFiles(v2));
  assert.equal(fs.existsSync(appFile(home, "local/replaced/1.0.0/agents.config.json")), false);
  assert.equal(fs.existsSync(appFile(home, "local/replaced/1.0.0/skills/demo/SKILL.md")), false);

  fs.rmSync(appFile(home, "agents.config.json.new"));
  fs.rmSync(appFile(home, "skills/demo/SKILL.md.new"));
  const v3 = makePayload(
    baseFiles({
      "src/a.js": "a3\n",
      "agents.config.json": '{"a":2}\n',
      "skills/demo/SKILL.md": "skill v2\n",
      "package.json": '{"name":"agent-hub","version":"3.0.0"}\n',
    }),
    { version: "3.0.0", builtAt: "2026-03-01T00:00:00.000Z" },
  );
  const unchanged = ok(runBootstrap(base, home, v3));
  assert.equal(unchanged.stdout, "");
  assert.equal(fs.existsSync(appFile(home, "agents.config.json.new")), false);
  assert.equal(fs.existsSync(appFile(home, "skills/demo/SKILL.md.new")), false);
  assert.equal(fs.readFileSync(appFile(home, "agents.config.json"), "utf8"), '{"mine":true}\n');
  assert.equal(fs.readFileSync(appFile(home, "skills/demo/SKILL.md"), "utf8"), "my skill\n");
  assert.equal(fs.readFileSync(appFile(home, "src/a.js"), "utf8"), "a3\n");
});

test("terminal command maps the runtime manifest key and uses an external AGENT_HUB_NODE", (t) => {
  const { base, home } = baseFixture(t);
  const payload = makePayload(baseFiles({ "src/a.js": "a\n" }));
  ok(runBootstrap(base, home, payload));
  const wrapperPath = join(
    home,
    ".agent-hub",
    "bin",
    process.platform === "win32" ? "agent-hub.cmd" : "agent-hub",
  );
  const text = fs.readFileSync(wrapperPath, "utf8");
  const manifest = JSON.parse(runtimeManifest);
  const platformKey = process.platform === "win32" ? "win" : process.platform;
  const entry = manifest.archives[platformKey + "-" + process.arch];
  assert.ok(entry, "test platform has a runtime archive");
  const directory = entry.file.replace(/\.(?:tar\.gz|zip)$/, "");
  assert(text.includes(directory), text);
  assert(text.includes(process.platform === "win32" ? "node.exe" : "bin/node"), text);

  const secondHome = join(base, "home with external node");
  fs.mkdirSync(secondHome, { recursive: true });
  ok(runBootstrap(base, secondHome, payload, { AGENT_HUB_NODE: process.execPath }));
  const secondWrapper = join(
    secondHome,
    ".agent-hub",
    "bin",
    process.platform === "win32" ? "agent-hub.cmd" : "agent-hub",
  );
  const secondText = fs.readFileSync(secondWrapper, "utf8");
  assert(secondText.includes(process.execPath), secondText);
  assert(!secondText.includes("runtime" + (process.platform === "win32" ? "\\node" : "/node")), secondText);
});

test("upgrade backs up user-modified removed files and preserves previousVersion across interrupted retries", (t) => {
  const { base, home } = baseFixture(t);
  const v1 = makePayload(
    baseFiles({
      "src/a.js": "a1\n",
      "src/removed.js": "r1\n",
    }),
    { version: "1.0.0", builtAt: "2026-01-01T00:00:00.000Z" },
  );
  const v2 = makePayload(
    baseFiles({
      "src/a.js": "a2\n",
      "package.json": '{"name":"agent-hub","version":"2.0.0"}\n',
    }),
    { version: "2.0.0", builtAt: "2026-02-01T00:00:00.000Z" },
  );
  ok(runBootstrap(base, home, v1));
  fs.writeFileSync(appFile(home, "src/removed.js"), "my custom removed file\n");
  fs.writeFileSync(appFile(home, "src/a.js"), "my custom a\n");
  // Simulate an interrupted v2 install that recorded previousVersion: 1.0.0.
  const v1Marker = readMarker(home);
  fs.writeFileSync(
    appFile(home, ".agent-hub-package.json"),
    JSON.stringify(
      {
        schema: 1,
        id: v2.id,
        version: v2.version,
        previousVersion: "1.0.0",
        commit: v2.commit,
        builtAt: v2.builtAt,
        status: "installing",
        files: v1Marker.files,
      },
      null,
      2,
    ) + "\n",
  );
  const res = ok(runBootstrap(base, home, v2));
  assert.match(res.stdout, /local\/replaced\/1\.0\.0\/src\/a\.js/);
  assert.match(res.stdout, /local\/replaced\/1\.0\.0\/src\/removed\.js/);
  assert.equal(fs.existsSync(appFile(home, "src/removed.js")), false);
  assert.equal(
    fs.readFileSync(appFile(home, "local/replaced/1.0.0/src/removed.js"), "utf8"),
    "my custom removed file\n",
  );
  assert.equal(
    fs.readFileSync(appFile(home, "local/replaced/1.0.0/src/a.js"), "utf8"),
    "my custom a\n",
  );
});

test("an upgrade that only changes the case of a file name keeps the new file without spurious backups", (t) => {
  const { base, home } = baseFixture(t);
  ok(runBootstrap(base, home, makePayload(baseFiles({ "src/Helper.js": "old\n" }))));
  const upgraded = makePayload(baseFiles({ "src/helper.js": "new\n" }), { version: "1.1.0" });
  const result = ok(runBootstrap(base, home, upgraded));
  assert.equal(result.stdout, "", "unmodified case-only rename must not trigger a modified-file backup");
  assert.equal(fs.readFileSync(appFile(home, "src/helper.js"), "utf8"), "new\n");
  assert.equal(fs.existsSync(appFile(home, "local/replaced")), false);
  const srcEntries = fs.readdirSync(appFile(home, "src"));
  assert.equal(srcEntries.filter((name) => name.toLowerCase() === "helper.js").length, 1);
  assert.deepEqual(readMarker(home).files, payloadFiles(upgraded));
});
