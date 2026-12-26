import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
import {
  AUTOSTART_ENV, DESKTOP_FILE, LAUNCHD_LABEL, SERVE_LOG_LIMIT_BYTES, SYSTEMD_UNIT, WINDOWS_SHORTCUT,
  autostartStatus, disableAutostart, enableAutostart, removeServeRecord, rotateServeLog, serveLogPath,
  serveLogStreams, serveRecordPath, windowsStartupDirectory, writeServeRecord,
} from "./autostart.js";
import { healthChecks } from "./checks.js";
import { collectHubStatus, formatHubStatus } from "./status.js";
import { shortcutArguments } from "./windows-shortcut.js";
import { serveAutostartCommand } from "../openai-api/cli.js";
import { saveTrigger } from "../triggers/store.js";

function tempDir(t, prefix = "hub-autostart-") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function hubFixture(t) {
  const root = tempDir(t, "hub-autostart-root-");
  fs.mkdirSync(join(root, "bin"), { recursive: true });
  fs.writeFileSync(join(root, "bin", "agent-hub.js"), "// hub\n");
  return root;
}

function capture() {
  const stream = { text: "", write(chunk) { stream.text += String(chunk); } };
  return stream;
}

function snapshot(dir) {
  const rows = [];
  const visit = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        rows.push(`d:${path}`);
        visit(path);
      } else {
        rows.push(`f:${path}:${fs.readFileSync(path, "utf8")}`);
      }
    }
  };
  if (fs.existsSync(dir)) visit(dir);
  return rows;
}

const LAUNCH_AGENT = ["Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`];
const PLATFORMS = ["win32", "darwin", "linux systemd", "linux desktop"];
const WEIRD = "a & % $x 'b' ’c“ [1] 王";
const WEIRDER = `${WEIRD} "q" \\ \`t\``; // no folder on Windows can have this name

/** A computer in memory: the commands of its system for startup entries, and the serve processes that run on it. */
class FakeComputer {
  calls = [];
  loaded = false;
  enabled = false;
  switchedOff = false;
  failing = null;
  processes = new Map(); // pid to start time
  nextPid = 4000;

  constructor(t, kind) {
    const [platform, linuxKind] = kind.split(" ");
    this.kind = { win32: "shortcut", darwin: "launchd" }[platform] ?? linuxKind;
    this.root = hubFixture(t);
    this.home = tempDir(t, "hub-autostart-home-");
    this.folder = join(tempDir(t, "hub-autostart-work-"), [process.platform, platform].includes("win32") ? WEIRD : WEIRDER);
    fs.mkdirSync(this.folder);
    const env = { win32: { SystemRoot: "C:\\Windows" }, darwin: {} }[platform] ?? { XDG_CONFIG_HOME: join(this.home, "config") };
    if (linuxKind === "systemd") env.XDG_RUNTIME_DIR = "/run/user/501";
    this.options = {
      platform, home: this.home, env, root: this.root, uid: 501, runner: (...args) => this.run(...args),
      spawnImpl: (command, args, options) => this.spawn(command, args, options), isListening: async () => false,
      isAlive: (pid) => this.processes.has(pid), getStartTime: (pid) => this.processes.get(pid) ?? null,
      kill: (pid, signal) => { this.calls.push(`kill ${pid} ${signal}`); this.processes.delete(pid); },
      startMs: 300, stopMs: 300, pollMs: 1,
    };
    this.entry = {
      shortcut: join(windowsStartupDirectory({ home: this.home, env }), WINDOWS_SHORTCUT),
      launchd: join(this.home, ...LAUNCH_AGENT),
      systemd: join(this.home, "config", "systemd", "user", SYSTEMD_UNIT),
      desktop: join(this.home, "config", "autostart", DESKTOP_FILE),
    }[this.kind];
  }

  on(options) {
    return enableAutostart({ ...this.options, port: 9012, cwd: this.folder, ...options });
  }

  off(options) { return disableAutostart({ ...this.options, ...options }); }

  status(options) { return autostartStatus({ ...this.options, ...options }); }

  text() {
    if (!fs.existsSync(this.entry)) return null;
    return this.kind === "shortcut" ? shortcutArguments(fs.readFileSync(this.entry)) : fs.readFileSync(this.entry, "utf8");
  }

  /** What serve does when it has opened its port. */
  serve(port = 9012) {
    const pid = this.nextPid++;
    this.processes.set(pid, `start ${pid}`);
    writeServeRecord(this.root, { v: 1, pid, startTime: `start ${pid}`, port, cwd: this.folder });
    return pid;
  }

  spawn(command, args, options) {
    this.calls.push(["spawn", command, ...args]);
    this.spawned = options;
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => {
      if (this.failing === "spawn") child.emit("error", new Error("no such node"));
      else if (this.failing === "serve") child.emit("exit", 1);
      else if (this.failing !== "silence") this.serve();
    });
    return child;
  }

  run(command, args, options) {
    if (/powershell\.exe$/i.test(command)) return this.saveLink(args.at(-1), options.env);
    if (command === "C:\\Windows\\System32\\reg.exe") {
      return { code: 0, stdout: `\r\nHKEY_CURRENT_USER\\x\r\n    ${WINDOWS_SHORTCUT}    REG_BINARY    0${this.switchedOff ? 3 : 2}0000\r\n` };
    }
    const words = args.filter((arg) => arg !== "--user");
    this.calls.push(words.join(" "));
    const [verb] = words;
    if (verb === this.failing) {
      if (verb !== "show-environment") this.failing = null; // the way back works
      return { code: 5, stdout: "", stderr: `${verb}: nope` };
    }
    const own = this.kind === "systemd" && !this.loaded ? [] : [...this.processes.keys()]; // systemd stops only what it started
    const stop = () => own.forEach((pid) => this.processes.delete(pid));
    if (verb === "bootout" || (verb === "disable" && this.kind === "systemd")) {
      if (verb === "bootout" && !this.loaded) return { code: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" };
      this.loaded = this.enabled = false;
      stop();
    }
    if (verb === "enable") this.enabled = true;
    if (verb === "bootstrap" || verb === "restart") {
      this.loaded = true;
      stop();
      this.serve();
    }
    if (verb === "is-enabled") return { code: 0, stdout: this.switchedOff ? "disabled\n" : "enabled\n" };
    if (verb === "print-disabled") return { code: 0, stdout: `"${LAUNCHD_LABEL}" => ${this.switchedOff ? "disabled" : "enabled"}\n` };
    return { code: 0, stdout: "", stderr: "" };
  }

  saveLink(script, env) {
    for (const own of [this.home, this.root]) assert.equal(script.includes(own), false, "paths travel in the environment");
    if (this.failing === "save") return { code: 1, stderr: "save: nope" };
    this.calls.push("save");
    assert.equal(env.AGENT_HUB_AUTOSTART_TARGET, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    fs.writeFileSync(env.AGENT_HUB_AUTOSTART_LINK, shortcutFile(env.AGENT_HUB_AUTOSTART_ARGS));
    return { code: 0 };
  }
}

/** The bytes of a shortcut, with the parts that come before its arguments. */
function shortcutFile(text) {
  const header = Buffer.alloc(76);
  header.writeUInt32LE(1 | 2 | 4 | 32 | 128, 20);
  const string = (value) => {
    const size = Buffer.alloc(2);
    size.writeUInt16LE(value.length);
    return Buffer.concat([size, Buffer.from(value, "utf16le")]);
  };
  return Buffer.concat([header, Buffer.from([3, 0, 9, 9, 9]), Buffer.from([6, 0, 0, 0, 9, 9]), string("text"), string(text)]);
}

const eachPlatform = (name, check) => {
  for (const kind of PLATFORMS) test(`${kind}: ${name}`, (t) => check(new FakeComputer(t, kind), t));
};

eachPlatform("on adds the entry and starts serve, status reads it back, off removes it and stops serve", async (computer) => {
  assert.equal(computer.status().on, false);
  assert.deepEqual(await computer.on(), { entry: { path: computer.entry, kind: computer.kind }, serve: "started", problem: null });
  const node = process.execPath;
  const bin = join(computer.root, "bin", "agent-hub.js");
  const before = [snapshot(computer.home), snapshot(computer.root)];
  assert.deepEqual(computer.status(), {
    supported: true, on: true, options: { port: 9012, cwd: computer.folder }, log: serveLogPath(computer.root),
    entry: { path: computer.entry, kind: computer.kind, exists: true, owned: true, node, bin, nodeExists: true, hubExists: true },
    warnings: [],
  });
  assert.deepEqual([snapshot(computer.home), snapshot(computer.root)], before, "status changes nothing");
  assert.equal(computer.processes.size, 1);
  const [pid] = computer.processes.keys();

  const done = await computer.off();
  assert.deepEqual(done, { removed: [computer.entry], serve: "stopped", pid });
  assert.equal(computer.processes.size, 0);
  assert.deepEqual([computer.text(), fs.existsSync(computer.entry), fs.existsSync(serveRecordPath(computer.root))], [null, false, false]);
  computer.calls.length = 0;
  assert.deepEqual(await computer.off(), { removed: [], serve: "none", pid: undefined });
  assert.deepEqual(computer.calls, [], "off with nothing there starts nothing");
});

eachPlatform("on again restarts serve only for other options, and --no-start leaves a running one alone", async (computer) => {
  await computer.on();
  const [first] = computer.processes.keys();
  assert.equal((await computer.on()).serve, "running");
  assert.deepEqual([...computer.processes.keys()], [first]);
  assert.equal((await computer.on({ port: 9013, start: false })).serve, "left");
  assert.deepEqual([...computer.processes.keys()], [first]);
  assert.equal(computer.status().options.port, 9013);
  assert.equal((await computer.on({ port: 9014 })).serve, "started");
  assert.equal(computer.processes.size, 1);
  assert.equal(computer.processes.has(first), false);
  assert.equal(computer.status().options.port, 9014);
  const other = join(computer.folder, "other");
  fs.mkdirSync(other);
  for (const options of [{ port: 9015 }, { port: 9015, cwd: other }]) {
    const [before] = computer.processes.keys();
    await computer.on({ ...options, start: false });
    assert.equal((await computer.on(options)).serve, "started", "the entry has the new options, the running serve does not");
    assert.equal(computer.processes.has(before), false);
  }
});

eachPlatform("off never stops a program that got the number of the ended serve", async (computer) => {
  await computer.on();
  const [pid] = computer.processes.keys();
  let asked = 0;
  const result = await computer.off({ getStartTime: () => (asked++ ? "another start" : `start ${pid}`) });
  assert.equal(result.serve, "stopped");
  assert.equal(computer.calls.some((call) => String(call).startsWith("kill")), false);
  assert.equal(fs.existsSync(serveRecordPath(computer.root)), false);
});

eachPlatform("off keeps what it knows about a serve that the system says nothing about", async (computer) => {
  await computer.on();
  const [pid] = computer.processes.keys();
  let asked = 0;
  await assert.rejects(computer.off({ isAlive: () => true, getStartTime: () => (asked++ ? null : `start ${pid}`) }), /does not say whether it is still serve/);
  assert.equal(computer.calls.some((call) => String(call).startsWith("kill")), false);
  assert.equal(fs.existsSync(serveRecordPath(computer.root)), true);
});

eachPlatform("off sees that the serve has ended when another program gets its number meanwhile", async (computer) => {
  await computer.on();
  const [pid] = computer.processes.keys();
  const endWith = (startTime) => computer.off({
    kill: () => computer.processes.set(pid, startTime), isAlive: () => true, getStartTime: () => computer.processes.get(pid), stopMs: 5,
    ...(computer.kind === "launchd" || computer.kind === "systemd" ? { runner: () => ({ code: 0, stdout: "", stderr: "" }) } : {}),
  });
  await assert.rejects(endWith(null), /still finishing its work/, "a system that does not say is no proof");
  computer.processes.set(pid, `start ${pid}`);
  assert.equal((await endWith("another start")).serve, "stopped");
  assert.equal(fs.existsSync(serveRecordPath(computer.root)), false);
});

eachPlatform("--no-start starts nothing", async (computer) => {
  assert.equal((await computer.on({ start: false })).serve, "left");
  assert.equal(computer.processes.size, 0);
  assert.equal(computer.status().on, true);
});

eachPlatform("a port that something else uses is reported, and nothing is started or stopped", async (computer) => {
  const result = await computer.on({ isListening: async (port) => port === 9012 });
  assert.equal(result.serve, "taken");
  assert.equal(computer.processes.size, 0);
  assert.equal(computer.status().on, true, "the entry is there for the next login");
});

eachPlatform("an entry that names this hub through a link is its own", async (computer, t) => {
  await computer.on({ start: false });
  const link = join(tempDir(t, "hub-autostart-link-"), "hub");
  fs.symlinkSync(computer.root, link, "junction");
  assert.equal(computer.status({ root: link }).on, true);
  assert.deepEqual((await computer.off({ root: link })).removed, [computer.entry]);
});

eachPlatform("an entry of another hub, a changed one and one of another program are never replaced or removed", async (computer, t) => {
  await computer.on({ start: false });
  const other = hubFixture(t);
  const refused = async (options) => {
    const before = computer.text();
    await assert.rejects(computer.on({ start: false, ...options }), /was left alone/);
    await assert.rejects(computer.off(options), /was left alone/);
    assert.equal(computer.text(), before);
    assert.equal(computer.status(options).on, false);
  };
  await refused({ root: other });
  const own = computer.text();
  for (const changed of [own.replace("9012", "09012"), own.replace("serve", "ask"), `${own} `, own.slice(0, -2), "notes", ""]) {
    fs.writeFileSync(computer.entry, computer.kind === "shortcut" ? shortcutFile(changed) : changed);
    await refused();
    assert.match(computer.status().warnings[0], /changed by hand or belongs to another program/);
  }
});

eachPlatform("the entry of a hub whose folder is gone can be replaced and removed by another one", async (computer, t) => {
  await computer.on({ start: false });
  const root = hubFixture(t);
  fs.rmSync(join(computer.root, "bin"), { recursive: true });
  const status = computer.status({ root });
  assert.deepEqual([status.on, status.entry.owned, status.entry.hubExists], [false, false, false]);
  assert.match(status.warnings[0], /no longer exists/);
  await computer.on({ root, start: false });
  assert.equal(computer.status({ root }).on, true);
  fs.rmSync(join(root, "bin"), { recursive: true });
  assert.deepEqual((await computer.off()).removed, [computer.entry]);
});

eachPlatform("status and on say when the system was told not to start it", async (computer) => {
  await computer.on({ start: false });
  computer.switchedOff = true;
  if (computer.kind === "desktop") return assert.equal(computer.status().on, true, "it has no such switch");
  const { on, entry, warnings } = computer.status();
  assert.deepEqual([on, entry.owned], [false, true]);
  assert.match(warnings.join(), computer.kind === "shortcut" ? /Task Manager/ : /was switched off/);
});

eachPlatform("serve that does not come up is reported and the entry stays", async (computer) => {
  const isService = ["launchd", "systemd"].includes(computer.kind);
  if (isService) computer.serve = () => {};
  for (const [failing, problem] of isService ? [["silence", /has not answered yet/]]
    : [["spawn", /no such node/], ["serve", /ended at once/], ["silence", /has not answered yet/]]) {
    computer.failing = failing;
    const result = await computer.on();
    assert.equal(result.serve, "failed");
    assert.match(result.problem, problem);
    assert.equal(computer.text() !== null, true);
  }
});

for (const [kind, steps] of [["darwin", ["bootstrap"]], ["linux systemd", ["daemon-reload", "enable", "restart"]]]) {
  test(`${kind}: a step that fails puts everything back as it was`, async (t) => {
    for (const step of steps) {
      const computer = new FakeComputer(t, kind);
      const tries = step === "bootstrap" ? 10 : 1;
      const run = computer.options.runner;
      let left = 0;
      computer.options.runner = (command, args, options) => {
        if (args.includes(step) && left > 0) {
          left -= 1;
          return { code: 5, stdout: "", stderr: "nope" };
        }
        return run(command, args, options);
      };
      left = tries;
      await assert.rejects(computer.on(), /nope$/, step);
      assert.equal(computer.text(), null, step);
      assert.deepEqual([computer.loaded, computer.processes.size], [false, 0], step);

      await computer.on();
      const before = computer.text();
      left = tries;
      await assert.rejects(computer.on({ port: 9013 }), /nope$/, step);
      assert.equal(computer.text(), before, step);
      assert.deepEqual([computer.loaded, computer.enabled, computer.processes.size], [true, true, 1], `the old serve runs again after ${step}`);

      left = 2 * tries;
      await assert.rejects(computer.on({ port: 9013 }), /nope The entry from before could not be put back either: .*nope$/, step);
      assert.equal(computer.text(), before, step);
    }
  });
}

test("darwin: loading is tried again while the old one is still stopping", async (t) => {
  const computer = new FakeComputer(t, "darwin");
  const run = computer.options.runner;
  let refusals = 3;
  computer.options.runner = (command, args, options) => {
    assert.equal(command, "/bin/launchctl");
    if (args[0] === "bootstrap" && refusals-- > 0) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
    return run(command, args, options);
  };
  assert.equal((await computer.on()).serve, "started");
  assert.deepEqual(computer.calls, [`enable gui/501/${LAUNCHD_LABEL}`, `bootout gui/501/${LAUNCHD_LABEL}`, `bootstrap gui/501 ${computer.entry}`]);
  const text = computer.text();
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(text, new RegExp(`<key>${AUTOSTART_ENV}</key>\\s*<string>1</string>`));
  assert.ok(text.includes("a &amp; % $x &apos;b&apos;"));
});

test("linux systemd: what systemd would read is escaped, and a login without systemctl changes nothing", async (t) => {
  const computer = new FakeComputer(t, "linux systemd");
  await computer.on();
  const line = /^ExecStart=(.*)$/m.exec(computer.text())[1];
  assert.ok(line.includes("a & %% $$x 'b'"), line);
  assert.match(computer.text(), /^Environment=AGENT_HUB_SERVE_AUTOSTART=1$/m);
  const before = computer.text();
  computer.failing = "show-environment";
  for (const env of [computer.options.env, { XDG_CONFIG_HOME: join(computer.home, "config") }]) {
    await assert.rejects(computer.on({ port: 9013, env }), /systemctl --user does not answer here/);
    await assert.rejects(computer.off({ env }), /systemctl --user does not answer here/);
  }
  assert.equal(computer.text(), before);
  assert.equal(computer.processes.size, 1);
});

test("linux: moving from a desktop entry to systemd keeps one of them, also when that fails", async (t) => {
  const computer = new FakeComputer(t, "linux desktop");
  await computer.on();
  const desktop = computer.entry;
  assert.match(computer.text(), /^\[Desktop Entry\]\nType=Application\n[^]*\nTerminal=false\nHidden=false\nX-GNOME-Autostart-enabled=true\n$/);
  assert.match(computer.text(), /^Exec="\/usr\/bin\/env" "AGENT_HUB_SERVE_AUTOSTART=1" /m);
  assert.deepEqual([computer.spawned.cwd, computer.spawned.detached, computer.spawned.windowsHide, computer.spawned.env[AUTOSTART_ENV]], [computer.root, true, true, "1"]);
  computer.options.env.XDG_RUNTIME_DIR = "/run/user/501";
  computer.kind = "systemd";
  computer.failing = "enable";
  await assert.rejects(computer.on(), /enable: nope$/);
  assert.equal(fs.existsSync(desktop), true);
  // With new options the serve of the desktop entry has to stop first, and then it has to come back.
  const [before] = computer.processes.keys();
  computer.calls.length = 0;
  computer.failing = "enable";
  await assert.rejects(computer.on({ port: 9013 }), /enable: nope$/);
  assert.equal(computer.processes.has(before), false);
  const [spawned] = computer.calls.filter(([word]) => word === "spawn");
  assert.equal(spawned[spawned.indexOf("--port") + 1], "9012");
  assert.equal(computer.processes.size, 1);
  assert.equal(fs.existsSync(desktop), true);
  assert.equal(fs.existsSync(join(computer.home, "config", "systemd", "user", SYSTEMD_UNIT)), false);
  assert.equal((await computer.on()).entry.kind, "systemd");
  assert.equal(fs.existsSync(desktop), false);
  assert.equal(computer.processes.size, 1);
});

test("off stops the recorded serve only when it is surely the same process", async (t) => {
  for (const [name, change, serve, isRecordKept] of [
    ["the same", () => {}, "stopped", false],
    ["another program has its number", (computer, pid) => computer.processes.set(pid, "later"), "gone", false],
    ["it has ended", (computer, pid) => computer.processes.delete(pid), "gone", false],
    ["the system does not say", (computer) => { computer.options.getStartTime = () => null; }, "unknown", true],
  ]) {
    const computer = new FakeComputer(t, "linux desktop");
    const pid = computer.serve();
    change(computer, pid);
    assert.deepEqual(await computer.off(), { removed: [], serve, pid }, name);
    assert.deepEqual(computer.calls, serve === "stopped" ? [`kill ${pid} SIGTERM`] : [], name);
    assert.equal(fs.existsSync(serveRecordPath(computer.root)), isRecordKept, name);
  }
  const busy = new FakeComputer(t, "linux desktop");
  busy.options.kill = () => {};
  busy.serve();
  await assert.rejects(busy.off(), /still finishing its work/);
  assert.equal(fs.existsSync(serveRecordPath(busy.root)), true, "off can be tried again");
});

test("a damaged shortcut is somebody else's, and one without arguments has none", async (t) => {
  const computer = new FakeComputer(t, "win32");
  await computer.on({ start: false });
  const whole = fs.readFileSync(computer.entry);
  for (let size = 0; size < whole.length; size += 1) {
    fs.writeFileSync(computer.entry, whole.subarray(0, size));
    assert.equal(computer.status().on, false, `cut to ${size} bytes`);
    await assert.rejects(computer.off(), /was left alone/);
  }
  const plain = Buffer.alloc(80);
  assert.equal(shortcutArguments(plain), "");
  plain.writeUInt32LE(32, 20);
  assert.equal(shortcutArguments(Buffer.concat([plain.subarray(0, 76), Buffer.from([2, 0, 65, 233])])), "A\u00e9", "one byte for each letter");
});

test("a shortcut that Windows could not save is reported", async (t) => {
  const computer = new FakeComputer(t, "win32");
  computer.failing = "save";
  await assert.rejects(computer.on(), /Could not add the startup shortcut\. save: nope/);
  await assert.rejects(computer.on({ cwd: join(computer.folder, "%TEMP%") }), /cannot use this path/);
  assert.deepEqual([computer.text(), computer.processes.size], [null, 0]);
});

test("a test without its own runner changes nothing, and bad values are refused", async (t) => {
  const computer = new FakeComputer(t, "linux desktop");
  await assert.rejects(computer.on({ runner: undefined }), /own runner/);
  assert.equal(computer.text(), null);
  for (const [options, message] of [
    [{ port: 65536 }, /Invalid --port/], [{ port: 1.5 }, /Invalid --port/], [{ nodeCommand: "node" }, /cannot use this path/],
    [{ cwd: join(computer.folder, "a\nb") }, /cannot use this path/], [{ root: computer.home }, /was not found/], [{ platform: "aix" }, /not supported/],
  ]) await assert.rejects(computer.on(options), message);
  assert.equal(computer.text(), null);
  await computer.on({ start: false });
  await assert.rejects(computer.off({ runner: undefined }), /own runner/);
  assert.notEqual(computer.text(), null);
});

test("Windows keeps every letter in the shortcut (real PowerShell, in a temporary folder)", {
  skip: process.platform !== "win32" && "Windows only",
}, async (t) => {
  const computer = new FakeComputer(t, "win32");
  const options = {
    env: process.env, start: false,
    runner: (command, args, { env }) => {
      const { status, stdout, stderr } = spawnSync(command, args, { env, encoding: "utf8", windowsHide: true });
      return { code: status, stdout, stderr };
    },
  };
  assert.ok(computer.entry.startsWith(computer.home), "never the real Startup folder");
  await computer.on(options);
  assert.equal(windowsStartupDirectory(computer.options), dirname(computer.entry));
  const { on, options: saved, entry } = computer.status(options);
  assert.deepEqual([on, saved, entry.path], [true, { port: 9012, cwd: computer.folder }, computer.entry]);
  await computer.on({ ...options, port: 9013 });
  assert.equal(computer.status(options).options.port, 9013);
  assert.deepEqual((await computer.off(options)).removed, [computer.entry]);
  assert.deepEqual(fs.readdirSync(dirname(computer.entry)), []);
});

test("serve records are removed only for their own pid, and the log rotates at 1 MiB keeping one older file", (t) => {
  const root = hubFixture(t);
  writeServeRecord(root, { v: 1, pid: 10, startTime: "aaa", port: 8791, cwd: root });
  assert.equal(JSON.parse(fs.readFileSync(serveRecordPath(root), "utf8")).pid, 10);
  removeServeRecord(root, 11);
  assert.equal(fs.existsSync(serveRecordPath(root)), true, "another pid leaves the record alone");
  removeServeRecord(root, 10);
  assert.equal(fs.existsSync(serveRecordPath(root)), false);

  const logs = join(root, "logs");
  fs.mkdirSync(logs);
  const log = serveLogPath(root);
  fs.writeFileSync(`${log}.1`, "older");
  fs.writeFileSync(log, "x".repeat(11));
  assert.equal(rotateServeLog(root, { maxBytes: 10 }), true);
  assert.equal(fs.readFileSync(log, "utf8"), "");
  assert.equal(fs.readFileSync(`${log}.1`, "utf8"), "x".repeat(11));
  fs.writeFileSync(log, "0123456789");
  assert.equal(rotateServeLog(root, { maxBytes: 10 }), false, "exactly the limit is kept");
  assert.equal(fs.readFileSync(`${log}.1`, "utf8"), "x".repeat(11));
  assert.equal(fs.existsSync(`${log}.2`), false, "only one older file is kept");
  assert.equal(SERVE_LOG_LIMIT_BYTES, 1024 * 1024);

  const streams = serveLogStreams(root);
  streams.stdout.write("one\n");
  streams.stderr.write("two\n");
  assert.equal(fs.readFileSync(log, "utf8"), "0123456789one\ntwo\n");
});

test("serve autostart command checks serve options, reports the key file and secret variables, and changes nothing on status", async (t) => {
  const root = hubFixture(t);
  const home = tempDir(t, "hub-autostart-home-");
  const config = tempDir(t, "hub-autostart-config-");
  const folder = tempDir(t, "hub-autostart-work-");
  const env = { XDG_CONFIG_HOME: config };
  const runner = () => ({ code: 0, stdout: "", stderr: "" });
  const context = {
    platform: "linux", home, env, root, stateDir: root, cwd: folder, runner, nodeCommand: process.execPath,
  };
  for (const [args, pattern] of [
    [["on", "--port", "abc"], /Invalid --port/],
    [["on", "--bogus"], /Unknown option/],
    [["on", "--cwd", join(folder, "missing")], /is not a folder/],
  ]) {
    const out = capture();
    const err = capture();
    assert.equal(await serveAutostartCommand(args, { ...context, stdout: out, stderr: err }), 2, args.join(" "));
    assert.match(err.text, pattern, args.join(" "));
    assert.equal(out.text, "");
  }
  const keyPath = join(root, "local", "openai-api.key");
  fs.mkdirSync(join(root, "local"), { recursive: true });
  const key = `ahk_${"a".repeat(43)}`;
  fs.writeFileSync(keyPath, `${key}\n`);
  await saveTrigger(root, "hook", {
    enabled: true, when: { webhook: { secretEnv: "MY_HOOK_SECRET" } }, task: "Look at the hook.",
  });
  const out = capture();
  const err = capture();
  const code = await serveAutostartCommand(["on", "--no-start", "--port", "9099", "--cwd", folder], {
    ...context, stdout: out, stderr: err,
  });
  assert.equal(code, 0, err.text);
  assert.match(out.text, /Added the startup entry:/);
  assert.match(out.text, /serve was not started \(--no-start\)/);
  assert.match(out.text, /API key is kept in/);
  assert.ok(out.text.includes(keyPath));
  assert.ok(out.text.includes("MY_HOOK_SECRET"));
  assert.match(out.text, /will not be there at login/);
  assert.equal(out.text.includes(key), false);
  assert.equal(err.text, "");

  const before = [snapshot(config), snapshot(home), snapshot(root)];
  const statusOut = capture();
  const statusErr = capture();
  assert.equal(await serveAutostartCommand(["status", "--json"], {
    ...context, stdout: statusOut, stderr: statusErr,
  }), 0);
  assert.deepEqual([snapshot(config), snapshot(home), snapshot(root)], before, "status changes nothing");
  const json = JSON.parse(statusOut.text);
  assert.equal(json.on, true);
  assert.deepEqual(json.options, { port: 9099, cwd: folder });
  assert.equal(json.entry.exists, true);
  assert.equal(json.entry.owned, true);
  assert.equal(json.entry.nodeExists, true);
  assert.equal(json.log, serveLogPath(root));

  const human = capture();
  assert.equal(await serveAutostartCommand(["status"], { ...context, stdout: human, stderr: capture() }), 0);
  for (const line of ["Autostart: on", "Options: --port 9099", "Entry: ", "Node.js: ", "Log: "]) {
    assert.ok(human.text.includes(line), line);
  }
  const offOut = capture();
  assert.equal(await serveAutostartCommand(["off"], { ...context, stdout: offOut, stderr: capture() }), 0);
  assert.match(offOut.text, /Removed the startup entry/);
  const offAgain = capture();
  assert.equal(await serveAutostartCommand(["off"], { ...context, stdout: offAgain, stderr: capture() }), 0);
  assert.match(offAgain.text, /No startup entry/);
  assert.equal(await serveAutostartCommand(["bogus"], { ...context, stdout: capture(), stderr: capture() }), 2);
});

test("hub status mentions autostart in one safe line and doctor warns about a missing Node.js or hub folder", async (t) => {
  const root = hubFixture(t);
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  fs.writeFileSync(join(root, "agents.config.json"), JSON.stringify({ agents: {} }));
  const home = tempDir(t, "hub-autostart-home-");
  const config = tempDir(t, "hub-autostart-config-");
  const folder = tempDir(t, "hub-autostart-work-");
  const env = { XDG_CONFIG_HOME: config };
  const runner = () => ({ code: 0, stdout: "", stderr: "" });
  await enableAutostart({
    platform: "linux", home, env, root, nodeCommand: process.execPath, port: 9101, cwd: folder, start: false, runner,
  });
  const status = collectHubStatus({
    root, home, env, platform: "linux", stateBase: tempDir(t, "hub-status-state-"),
    isAlive: () => false, commandExists: () => false, now: Date.now(),
  });
  assert.deepEqual(status.autostart, {
    state: "on", entryPresent: true, pointsToThisHub: true, nodeExists: true,
  });
  const serialized = JSON.stringify(status);
  for (const secret of [home, root, config, folder]) {
    assert.equal(serialized.includes(secret), false, "hub status has no paths");
  }
  const human = formatHubStatus(status);
  assert.match(human, /^Serve autostart: on$/m);
  assert.equal(human.includes(home), false);

  const ctx = {
    home, root: tempDir(t, "hub-checks-empty-"), tempDir: tempDir(t, "hub-checks-temp-"), configPath: join(root, "agents.config.json"),
    env, platform: "linux", nodeCommand: process.execPath, commandExists: () => true,
    autostartRunner: runner,
    statfsSync: () => ({ bsize: 1024, bavail: 98 * 1024 * 1024 }),
    findLocalModelServers: async () => [], isPortFree: async () => true,
    dir: tempDir(t, "hub-checks-manager-"),
  };
  const healthy = await healthChecks({
    ...ctx, home, root, env,
  });
  assert.equal(healthy.some((check) => check.id === "autostart"), false, "a healthy entry does not warn");

  fs.rmSync(join(root, "bin"), { recursive: true, force: true });
  const broken = await healthChecks({ ...ctx, home, root, env });
  const check = broken.find((item) => item.id === "autostart");
  assert.equal(check?.status, "warning");
  assert.match(check.message, /Node\.js or hub folder that no longer exists/);
  assert.match(check.message, /agent-hub serve autostart on/);

  const movedHome = tempDir(t, "hub-moved-home-");
  const movedConfig = tempDir(t, "hub-moved-config-");
  const movedEnv = { XDG_CONFIG_HOME: movedConfig };
  const movedRoot = tempDir(t, "hub-moved-");
  fs.mkdirSync(join(movedRoot, "bin"), { recursive: true });
  fs.writeFileSync(join(movedRoot, "bin", "agent-hub.js"), "// hub\n");
  await enableAutostart({
    platform: "linux", home: movedHome, env: movedEnv, root: movedRoot, nodeCommand: process.execPath, port: 9102, cwd: folder, start: false, runner,
  });
  const movedAway = tempDir(t, "hub-main-");
  fs.rmSync(join(movedRoot, "bin"), { recursive: true, force: true });
  const movedStatus = autostartStatus({ platform: "linux", home: movedHome, env: movedEnv, root: movedAway });
  assert.equal(movedStatus.entry.exists, true);
  assert.equal(movedStatus.entry.owned, false, "the entry points to the old hub folder");
  assert.equal(movedStatus.on, false);
  assert.equal(movedStatus.entry.hubExists, false);
  const movedDoctor = await healthChecks({ ...ctx, home: movedHome, root: movedAway, env: movedEnv });
  assert.equal(movedDoctor.find((item) => item.id === "autostart")?.status, "warning");
});
