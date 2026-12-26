import test from "node:test";
import assert from "node:assert/strict";
import { processStartedAt, processStartTime } from "./process-start.js";

const BOOT_ID = "/proc/sys/kernel/random/boot_id";

function linuxStat(startTime, comm = "node") {
  // Fields 3..22 after the command name; starttime is field 22, the 20th field in this list.
  const rest = ["S", ...Array.from({ length: 18 }, (_, i) => i + 1), String(startTime)];
  return `4242 (${comm}) ${rest.join(" ")} 0 0\n`;
}

test("processStartTime reads a Windows start time through PowerShell and rejects empty or bad output", () => {
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    return "1700000000123\r\n";
  };
  assert.equal(processStartTime(4242, { platform: "win32", run }), "1700000000123");
  assert.equal(calls.length, 1);
  assert.match(calls[0].command, /powershell\.exe$/i);
  assert.deepEqual(calls[0].args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(calls[0].args[3], /ProcessId = 4242/);
  assert.equal(processStartTime(4242, { platform: "win32", run: () => "" }), null);
  assert.equal(processStartTime(4242, { platform: "win32", run: () => "not a number" }), null);
  assert.equal(processStartTime(4242, { platform: "win32", run: () => { throw new Error("no PowerShell"); } }), null);
});

test("processStartTime reads the starttime field of /proc/<pid>/stat, even with a messy command name", () => {
  const reads = [];
  const readFile = (path, encoding) => {
    reads.push({ path, encoding });
    return path === BOOT_ID ? "boot-1\n" : linuxStat(987654, "node (worker) name");
  };
  assert.equal(processStartTime(4242, { platform: "linux", readFile }), "987654 boot-1", "another boot counts from 0 again");
  assert.deepEqual(reads, [{ path: "/proc/4242/stat", encoding: "utf8" }, { path: BOOT_ID, encoding: "utf8" }]);
  assert.equal(processStartTime(4242, { platform: "linux", readFile: (path) => Buffer.from(path === BOOT_ID ? "b" : linuxStat(42)) }), "42 b");
  assert.equal(processStartTime(4242, { platform: "linux", readFile: (path) => path === BOOT_ID ? assert.fail() : linuxStat(42) }), null);
  assert.equal(processStartTime(4242, { platform: "linux", readFile: () => "no parentheses" }), null);
  assert.equal(processStartTime(4242, { platform: "linux", readFile: () => "4242 (node) S 1 2" }), null);
  assert.equal(processStartTime(4242, { platform: "linux", readFile: () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); } }), null);
});

test("processStartTime reads the lstart line from ps on macOS", () => {
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    return "Fri Dec 26 10:00:00 2026\n";
  };
  assert.equal(processStartTime(777, { platform: "darwin", run }), "Fri Dec 26 10:00:00 2026");
  assert.deepEqual(calls[0], { command: "/bin/ps", args: ["-o", "lstart=", "-p", "777"] });
  assert.equal(processStartTime(777, { platform: "darwin", run: () => " \n" }), null);
  assert.equal(processStartTime(777, { platform: "darwin", run: () => "ps: no such option\n" }), null, "not a time");
  assert.equal(processStartTime(777, { platform: "darwin", run: () => { throw new Error("no ps"); } }), null);
});

test("processStartedAt gives the start as milliseconds on every system", () => {
  assert.equal(processStartedAt(42, { platform: "win32", run: () => "1766700000123\r\n" }), 1766700000123);
  assert.equal(processStartedAt(42, { platform: "darwin", run: () => "Fri Dec 26 10:00:00 2026\n" }), new Date(2026, 11, 26, 10).getTime());
  const files = { "/proc/42/stat": linuxStat(987654), [BOOT_ID]: "boot-1\n", "/proc/stat": "cpu  1 2 3\nbtime 1766690000\nprocesses 5\n" };
  const readFile = (path) => files[path] ?? assert.fail(path);
  assert.equal(processStartedAt(42, { platform: "linux", readFile }), 1766690000000 + 9876540);
  files["/proc/stat"] = "cpu  1 2 3\n";
  assert.equal(processStartedAt(42, { platform: "linux", readFile }), null);
  assert.equal(processStartedAt(42, { platform: "win32", run: () => "" }), null);
});

test("processStartTime returns null for an invalid process id or unsupported system", () => {
  for (const pid of [0, -1, 1.5, "42", null, undefined, NaN]) {
    assert.equal(processStartTime(pid, { platform: "linux", readFile: () => linuxStat(1) }), null);
  }
  assert.equal(processStartTime(42, { platform: "plan9" }), null);
});
