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

// Stops at two places until the test lets it go on: before HOLD_NOTE's launcher removes the old note of a stopped one, and
// before any launcher removes the old lock.
const gatedRm = `#!/bin/sh
PATH=\${PATH#*:}
hold() {
  : > "$GATES/$1"
  tries=0
  while [ ! -e "$GATES/$1.go" ] && [ "$tries" -lt 600 ]; do tries=$((tries + 1)); sleep 0.05; done
}
case "$*" in
  *.install.lock) hold lock ;;
  *.install.lock.clear)
    if [ -n "\${HOLD_NOTE:-}" ] && [ ! -e "$GATES/note.gone" ]; then
      hold note
      rm "$@"
      : > "$GATES/note.gone"
      exit 0
    fi ;;
esac
exec rm "$@"
`;

// Writes down each time that the launcher with COUNT_SLEEPS waits.
const countedSleep = `#!/bin/sh
PATH=\${PATH#*:}
[ -z "\${COUNT_SLEEPS:-}" ] || echo "$1" >> "$GATES/sleeps"
exec sleep "$@"
`;

function writeScript(file, text) {
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0o755);
}

function makeFixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub launch ")));
  const children = new Set();
  t.after(async () => {
    // A test that failed before awaiting its launcher still has it running here, holding the folder.
    for (const child of children) child.kill();
    await Promise.all([...children].map((child) => new Promise((resolve) => child.once("close", resolve))));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
  });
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
  const start = (args, extraEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(posix.shell, [launcher, ...args], {
      cwd: base, env: { ...env, ...extraEnv }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 120000,
    });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", (error) => { children.delete(child); reject(error); });
    child.on("close", (status) => { children.delete(child); resolve({ status, stdout, stderr }); });
  });
  const assertOnlyRuntime = () => assert.deepEqual(fs.readdirSync(runtime), [archiveFolder]);
  return { base, home, runtime, tools, start, writeManifest, assertOnlyRuntime };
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

test("launch.sh resolves a relative AGENT_HUB_NODE before changing folder", options, async (t) => {
  const { start } = makeFixture(t);
  const result = await start(["doctor"], {
    AGENT_HUB_NODE: "staging/" + archiveFolder + "/bin/node",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "<doctor>\n");
});

for (const [what, script] of [
  ["is too old", fakeNode.replace("v24.24.0", "v18.0.0")],
  ["does not start", "#!/bin/sh\nexit 1\n"],
])
test(`launch.sh refuses AGENT_HUB_NODE that ${what}`, options, async (t) => {
  const { base, start } = makeFixture(t);
  const node = join(base, "fake node").replaceAll("\\", "/");
  writeScript(node, script);
  const result = await start(["doctor"], { AGENT_HUB_NODE: node });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /The Node\.js in AGENT_HUB_NODE is too old or does not start\. Set it to Node\.js 24 or newer, or clear it and run the launcher again\./,
  );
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

test("launch.sh takes over a lock older than 15 minutes whose process number is still alive", options, async (t) => {
  const { runtime, tools, start, assertOnlyRuntime } = makeFixture(t);
  const owner = spawn(posix.shell, ["-c", "echo $$; read line"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  t.after(() => owner.kill());
  const pid = String(await new Promise((resolve) => owner.stdout.once("data", resolve))).trim();
  fs.mkdirSync(runtime, { recursive: true });
  const lock = join(runtime, ".install.lock");
  fs.writeFileSync(lock, pid + "\n");
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(lock, old, old);
  // A fake sleep keeps the old launcher's 300-round wait from taking minutes while it fails.
  writeScript(join(tools, "sleep"), "#!/bin/sh\nexit 0\n");
  const result = await start(["doctor"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "<doctor>\n");
  assertOnlyRuntime();
});

test("launch.sh reports a runtime folder that refuses the lock instead of waiting for another launcher", options, async (t) => {
  const { runtime, tools, start } = makeFixture(t);
  fs.mkdirSync(runtime, { recursive: true });
  try {
    // A broken link at the lock path makes creating the lock fail without a lock file or folder being there.
    fs.symlinkSync(join(runtime, "missing", "lock"), join(runtime, ".install.lock"), "file");
  } catch (error) {
    t.skip(`cannot make a lock that cannot be created: ${error.message}`);
    return;
  }
  writeScript(join(tools, "sleep"), "#!/bin/sh\nexit 0\n");
  const result = await start(["doctor"]);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Cannot write to the Agent Hub runtime folder\. Check folder permissions and free disk space, then run the launcher again\./,
  );
  assert.doesNotMatch(result.stderr, /Another Agent Hub launcher/);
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

test("launch.sh never removes the note of a launcher that is clearing the old lock right now", options, async (t) => {
  const { base, runtime, tools, start, assertOnlyRuntime } = makeFixture(t);
  const gates = join(base, "gates");
  const note = join(runtime, ".install.lock.clear");
  for (const folder of [gates, runtime]) fs.mkdirSync(folder, { recursive: true });
  writeScript(join(tools, "rm"), gatedRm);
  writeScript(join(tools, "sleep"), countedSleep);
  fs.writeFileSync(join(runtime, ".install.lock"), "999999999\n");
  fs.writeFileSync(note, "");
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(note, old, old);
  const isThere = (name) => fs.existsSync(join(gates, name));
  const waitFor = async (check, what) => {
    const deadline = Date.now() + 25_000;
    while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(check(), what);
  };
  const letGo = (name) => fs.writeFileSync(join(gates, `${name}.go`), "");

  const started = [start(["slow"], { GATES: gates, HOLD_NOTE: "1" })];
  try {
    await waitFor(() => isThere("note"), "the slow launcher finds the old note");
    started.push(start(["fast"], { GATES: gates, COUNT_SLEEPS: "1" }));
    // The fast one may try twice. If it could remove the old note, it would be clearing the lock by then.
    const triedTwice = () => isThere("sleeps") && fs.readFileSync(join(gates, "sleeps"), "utf8").split("\n").length > 2;
    await waitFor(() => isThere("lock") || triedTwice(), "the fast launcher tries");
    letGo("note");
    await waitFor(() => isThere("note.gone"), "the slow launcher removes the old note");
    await waitFor(() => isThere("lock"), "one of them clears the old lock");
    assert.ok(fs.existsSync(note), "its note is still there while it does");
  } finally {
    letGo("note");
    letGo("lock");
    await Promise.allSettled(started);
  }
  const results = await Promise.all(started);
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

test("launch.sh asks curl to give up on a stalled download", options, async (t) => {
  const { base, tools, start } = makeFixture(t);
  const log = join(base, "curl arguments");
  writeScript(join(tools, "curl"), `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_LOG"
exit 1
`);
  const result = await start(["doctor"], { AGENT_HUB_NODE_ARCHIVE: "", CURL_LOG: log });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not download Node\.js/);
  const args = fs.readFileSync(log, "utf8").trim().split(/\r?\n/);
  const valueAfter = (flag) => args[args.indexOf(flag) + 1];
  assert.ok(args.includes("--speed-limit"), `curl did not get --speed-limit: ${args.join(" ")}`);
  assert.equal(valueAfter("--speed-limit"), "1024");
  assert.ok(args.includes("--speed-time"), `curl did not get --speed-time: ${args.join(" ")}`);
  assert.equal(valueAfter("--speed-time"), "60");
  assert.ok(args.includes("--retry"), `curl did not get --retry: ${args.join(" ")}`);
  assert.equal(valueAfter("--retry"), "2");
});
