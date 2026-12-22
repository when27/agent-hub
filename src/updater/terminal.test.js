import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { EventEmitter } from "node:events";
import { join, resolve, win32 } from "node:path";
import {
  LINUX_TERMINALS,
  MAX_TERMINAL_PATH,
  launchTerminal,
  planTerminal,
  validateTerminalDirectory,
} from "./terminal.js";

function tempDir(t, prefix = "hub-terminal-") {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

class FakeChild extends EventEmitter {
  constructor(pid = 4321) {
    super();
    this.pid = pid;
    this.unrefCalls = 0;
  }
  unref() {
    this.unrefCalls += 1;
  }
}

function fakeSpawn(calls = [], exitCode = 0) {
  return (...args) => {
    const [command, commandArgs, options] = args;
    calls.push({ command, args: commandArgs, options });
    const child = new FakeChild();
    queueMicrotask(() => {
      child.emit("spawn");
      child.emit("exit", exitCode);
    });
    return child;
  };
}

test("terminal validation accepts existing folders and rejects bad paths", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "not-a-folder");
  fs.writeFileSync(file, "x");
  assert.equal(validateTerminalDirectory(`  ${dir}  `), resolve(dir));
  assert.throws(() => validateTerminalDirectory(null), /Expected a valid folder for the terminal/);
  assert.throws(() => validateTerminalDirectory(42), /Expected a valid folder for the terminal/);
  assert.throws(() => validateTerminalDirectory("   "), /Expected a valid folder for the terminal/);
  assert.throws(() => validateTerminalDirectory(dir + "\0evil"), /Expected a valid folder for the terminal/);
  assert.throws(
    () => validateTerminalDirectory("a".repeat(MAX_TERMINAL_PATH + 1)),
    /Expected a valid folder for the terminal/,
  );
  assert.throws(() => validateTerminalDirectory(join(dir, "missing")), /Terminal folder was not found/);
  assert.throws(() => validateTerminalDirectory(file), /Terminal folder is not a directory/);
  assert.throws(() => validateTerminalDirectory(undefined), /Expected a valid folder for the terminal/);
});

test("Windows terminal is fixed to the system PowerShell with the folder only as cwd", async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const result = await launchTerminal({
    dir,
    platform: "win32",
    env: {},
    exists: () => true,
    spawnImpl: fakeSpawn(calls),
    // Unknown options must never become a command or arguments.
    command: "calc.exe",
    args: ["/c", "whoami"],
    shell: true,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  assert.equal(win32.isAbsolute(calls[0].command), true);
  // A detached PowerShell gets no console and closes at once, so a hidden launcher opens the window.
  assert.deepEqual(calls[0].args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(calls[0].args[3], /Start-Process -FilePath \(Join-Path \$PSHOME 'powershell\.exe'\) -ArgumentList '-NoExit'$/);
  assert.equal(calls[0].args.join(" ").includes(dir), false, "the folder never becomes command text");
  assert.equal(calls[0].options.cwd, resolve(dir));
  assert.equal(calls[0].options.detached, false);
  assert.equal(calls[0].options.stdio, "ignore");
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.shell, false);
  assert.equal(result.launched, true);
  assert.equal(result.dir, resolve(dir));
  assert.equal(result.pid, 4321);
});

test("Windows reports a launcher that could not open the window", async (t) => {
  await assert.rejects(
    launchTerminal({ dir: tempDir(t), platform: "win32", env: {}, exists: () => true, spawnImpl: fakeSpawn([], 1) }),
    /Could not open a terminal window/,
  );
});

test("macOS uses open -a Terminal with the validated folder as a separate argument", async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const result = await launchTerminal({ dir, platform: "darwin", env: {}, spawnImpl: fakeSpawn(calls) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "open");
  assert.deepEqual(calls[0].args, ["-a", "Terminal", resolve(dir)]);
  assert.equal(calls[0].options.cwd, resolve(dir));
  assert.equal(calls[0].options.shell, false);
  assert.equal(result.launched, true);
});

test("Linux searches only the allowlisted terminals on absolute PATH folders", async (t) => {
  const dir = tempDir(t);
  assert.deepEqual(
    LINUX_TERMINALS.map((terminal) => terminal.name),
    ["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "xterm"],
  );
  const checked = [];
  const calls = [];
  const spawnImpl = fakeSpawn(calls);
  const result = await launchTerminal({
    dir,
    platform: "linux",
    env: { PATH: "relative/bin:/usr/bin:/bin" },
    exists: (path) => {
      checked.push(path);
      return path === "/usr/bin/konsole";
    },
    spawnImpl,
  });
  assert.ok(checked.includes("/usr/bin/konsole"));
  assert.ok(!checked.some((path) => path.startsWith("relative/bin")));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/usr/bin/konsole");
  assert.deepEqual(calls[0].args, ["--workdir", resolve(dir)]);
  assert.equal(calls[0].options.cwd, resolve(dir));
  assert.equal(result.command, "/usr/bin/konsole");

  const none = [];
  await assert.rejects(
    async () =>
      launchTerminal({
        dir,
        platform: "linux",
        env: { PATH: "/usr/bin:/bin" },
        exists: () => false,
        spawnImpl: fakeSpawn(none),
      }),
    /No supported terminal was found/,
  );
  assert.equal(none.length, 0);
  assert.throws(
    () => planTerminal({ dir, platform: "freebsd", env: {} }),
    /Opening a terminal is not supported/,
  );
});

test("a dry run validates and plans without starting anything, and spawn failures are friendly", async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const planned = await launchTerminal({ dir, platform: "win32", env: {}, dryRun: true, exists: () => true, spawnImpl: fakeSpawn(calls) });
  assert.equal(planned.launched, false);
  assert.equal(planned.command, win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  assert.equal(calls.length, 0);
  await assert.rejects(
    async () =>
      launchTerminal({
        dir,
        platform: "win32",
        exists: () => true,
        spawnImpl: () => {
          throw new Error("spawn EPERM");
        },
      }),
    /Could not open a terminal window/,
  );
  let unrefCalls = 0;
  const child = new FakeChild();
  const originalUnref = child.unref.bind(child);
  child.unref = () => {
    unrefCalls += 1;
    originalUnref();
  };
  queueMicrotask(() => child.emit("spawn"));
  const started = await launchTerminal({ dir, platform: "darwin", spawnImpl: () => child });
  assert.equal(started.launched, true);
  assert.equal(unrefCalls, 1);
  const failing = new EventEmitter();
  queueMicrotask(() => failing.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
  await assert.rejects(
    () => launchTerminal({ dir, platform: "darwin", spawnImpl: () => failing }),
    /Could not open a terminal window/,
  );
  await assert.rejects(
    () => launchTerminal({ dir, platform: "win32", exists: () => false, spawnImpl: fakeSpawn(calls) }),
    /Could not open a terminal window/,
  );
  // The caller's folder may come from root when no explicit folder is supplied.
  assert.equal((await launchTerminal({ root: dir, platform: "win32", dryRun: true, exists: () => true })).dir, resolve(dir));
  await assert.rejects(() => launchTerminal({ platform: "win32", dryRun: true, exists: () => true }), /Expected a valid folder/);
});
