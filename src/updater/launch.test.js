// Runs packaging/launch.sh for real with a stand-in Node archive: /bin/sh on macOS and Linux,
// and the dash that ships with Git on Windows (dash is /bin/sh on Debian and Ubuntu).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { delimiter, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { root } from "./platform.js";

const windows = process.platform === "win32";
const archiveFolder = "node-v24.24.0-linux-x64";

function findShell() {
  if (!windows) return { shell: "/bin/sh", tools: [] };
  const folders = [process.env.ProgramFiles, process.env["ProgramFiles(Arm)"], join(process.env.LOCALAPPDATA || "", "Programs")]
    .filter(Boolean)
    .map((folder) => join(folder, "Git", "usr", "bin"));
  const tools = folders.find((folder) => fs.existsSync(join(folder, "dash.exe")));
  return tools ? { shell: join(tools, "dash.exe"), tools: [tools] } : null;
}
const posix = findShell();

// Stands in for Node: reports a version, "installs" the app, then prints the manager's arguments.
const fakeNode = `#!/bin/sh
case "$1" in
  --version) echo v24.24.0 ;;
  *bootstrap.mjs) mkdir -p "$HOME/.agent-hub/app/bin"; : > "$HOME/.agent-hub/app/bin/updater.js" ;;
  *) shift; for argument in "$@"; do printf '<%s>\\n' "$argument"; done ;;
esac
`;
const fakeUname = `#!/bin/sh
case "\${1:-}" in -m) echo x86_64 ;; *) echo Linux ;; esac
`;

// Like mkdir in recent Ubuntu versions: a folder that someone else creates in between counts as success.
const racyMkdir = `#!/bin/sh
PATH=\${PATH#*:}
[ "$1" != -p ] || exec mkdir "$@"
[ ! -d "$1" ] || exit 1
sleep 0.3
mkdir "$1" 2>/dev/null || [ -d "$1" ]
`;

// Takes its time to remove the lock, so that a second launcher can put its own there first.
const slowRm = `#!/bin/sh
PATH=\${PATH#*:}
case "$*" in *.install.lock) sleep 0.4 ;; esac
exec rm "$@"
`;

function writeScript(file, text) {
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0o755);
}

function makeFixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub launch ")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 }));
  const home = join(base, "home with 'quote");
  const payload = join(base, "launcher files", "payload");
  const tools = join(base, "fake tools");
  const nodeBin = join(base, "staging", archiveFolder, "bin");
  for (const folder of [home, payload, tools, nodeBin]) fs.mkdirSync(folder, { recursive: true });
  writeScript(join(nodeBin, "node"), fakeNode);
  writeScript(join(tools, "uname"), fakeUname);
  const launcher = join(base, "launcher files", "agent-hub");
  writeScript(launcher, fs.readFileSync(join(root, "packaging", "launch.sh"), "utf8").replaceAll("\r\n", "\n"));

  const env = { ...process.env, HOME: home, TMPDIR: base };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_") || key.toUpperCase() === "PATH") delete env[key];
  env.PATH = [tools, ...posix.tools, process.env.PATH].join(delimiter);
  const archive = join(base, "node archive.tar.gz");
  const packed = spawnSync(posix.shell, ["-c", 'tar -czf - "$1" > "../$2"', "sh", archiveFolder, "node archive.tar.gz"], {
    cwd: join(base, "staging"), env, windowsHide: true, encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr);
  env.AGENT_HUB_NODE_ARCHIVE = archive;
  const writeManifest = (sha256) => fs.writeFileSync(join(payload, "node-runtime.json"), JSON.stringify({
    version: "24.24.0",
    archives: {
      "darwin-arm64": { file: "node-v24.24.0-darwin-arm64.tar.gz", sha256: "0".repeat(64) },
      "linux-x64": { file: archiveFolder + ".tar.gz", sha256 },
    },
  }, null, 2));
  writeManifest(createHash("sha256").update(fs.readFileSync(archive)).digest("hex"));
  for (const name of ["bootstrap.mjs", "agent-hub.json.gz"]) fs.writeFileSync(join(payload, name), "");

  const runtime = join(home, ".agent-hub", "runtime");
  const start = (args) => new Promise((resolve, reject) => {
    const child = spawn(posix.shell, [launcher, ...args], {
      cwd: base, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 120000,
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const assertOnlyRuntime = () => assert.deepEqual(fs.readdirSync(runtime), [archiveFolder]);
  return { home, runtime, tools, start, writeManifest, assertOnlyRuntime };
}

const options = { skip: posix ? false : "Git for Windows with dash is not installed" };

test("launch.sh installs its runtime once and passes arguments through unchanged", options, async (t) => {
  const { start, assertOnlyRuntime } = makeFixture(t);
  const first = await start(["install", "two words", "a'b\"c", "$HOME", ""]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "<install>\n<two words>\n<a'b\"c>\n<$HOME>\n<>\n");
  assert.match(first.stderr, /Verifying Node\.js/);
  assertOnlyRuntime();

  const second = await start([]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "<gui>\n");
  assert.doesNotMatch(second.stderr, /Verifying Node\.js/);
  assertOnlyRuntime();
});

for (const mkdir of ["this system's mkdir", "a mkdir that is not atomic"])
test(`launch.sh started several times at once installs one runtime and leaves no lock, with ${mkdir}`, options, async (t) => {
  const { tools, start, assertOnlyRuntime } = makeFixture(t);
  if (mkdir === "a mkdir that is not atomic") writeScript(join(tools, "mkdir"), racyMkdir);
  const results = await Promise.all(["one", "two", "three", "four", "five"].map((name) => start([name])));
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.equal(results.filter((result) => /Extracting Node\.js/.test(result.stderr)).length, 1);
  assertOnlyRuntime();
});

test("launch.sh recovers from a launcher that was killed half-way", options, async (t) => {
  const { runtime, start, assertOnlyRuntime } = makeFixture(t);
  fs.mkdirSync(join(runtime, "tmp.killed", archiveFolder), { recursive: true });
  fs.writeFileSync(join(runtime, ".install.lock"), "999999999\n");
  fs.mkdirSync(join(runtime, archiveFolder, "bin"), { recursive: true });
  fs.writeFileSync(join(runtime, archiveFolder, "bin", "node"), "half a download");
  const result = await start(["doctor"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "<doctor>\n");
  assertOnlyRuntime();
});

for (const lock of ["999999999\n", ""])
test(`launch.sh started several times over an old ${lock ? "" : "empty "}lock installs one runtime`, options, async (t) => {
  const { runtime, tools, start, assertOnlyRuntime } = makeFixture(t);
  writeScript(join(tools, "rm"), slowRm);
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(join(runtime, ".install.lock"), lock);
  // One that was stopped while it removed an old lock leaves this behind.
  fs.writeFileSync(join(runtime, ".install.lock.clear"), "");
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(join(runtime, ".install.lock.clear"), old, old);
  const results = await Promise.all(["one", "two", "three", "four", "five"].map((name) => start([name])));
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.equal(results.filter((result) => /Extracting Node\.js/.test(result.stderr)).length, 1);
  assertOnlyRuntime();
});

test("launch.sh leaves a lock alone that gets its number while it is about to be cleared", options, async (t) => {
  const { runtime, start, assertOnlyRuntime } = makeFixture(t);
  const lock = join(runtime, ".install.lock");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(lock, "");
  const owner = spawn(posix.shell, ["-c", "echo $$; read line"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  t.after(() => owner.kill());
  const pid = String(await new Promise((resolve) => owner.stdout.once("data", resolve))).trim();
  const running = start(["one"]);
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(lock + ".clear") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 400));
  fs.writeFileSync(lock, pid + "\n", { flag: "r+" });
  while (fs.existsSync(lock + ".clear") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(fs.readFileSync(lock, "utf8"), pid + "\n");
  fs.unlinkSync(lock);
  const result = await running;
  assert.equal(result.status, 0, result.stderr);
  assertOnlyRuntime();
});

test("launch.sh refuses a Node archive with the wrong checksum", options, async (t) => {
  const { home, runtime, start, writeManifest } = makeFixture(t);
  writeManifest("f".repeat(64));
  const result = await start(["install"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checksum did not match/);
  assert.deepEqual(fs.readdirSync(runtime), []);
  assert.equal(fs.existsSync(join(home, ".agent-hub", "app")), false);
});
