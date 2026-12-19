import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { classifyProcesses, openHarnesses, parsePsOutput, startHarnessWatcher } from "./harness-watch.js";

const win = (overrides) => ({ pid: 100, name: "", path: "", window: false, ...overrides });

test("Windows command line harnesses count while they run, whatever their window state", () => {
  assert.deepEqual(classifyProcesses([
    win({
      pid: 1, name: "claude",
      path: "C:\\Users\\me\\AppData\\Local\\Programs\\claude\\claude.exe", window: false,
    }),
  ]), ["claude"]);
  assert.deepEqual(classifyProcesses([
    win({
      pid: 2, name: "codex",
      path: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe", window: false,
    }),
  ]), ["codex"]);
  assert.deepEqual(classifyProcesses([
    win({ pid: 3, name: "dsh", path: "C:\\tools\\dsh.exe", window: false }),
  ]), ["deepseek"]);
  assert.deepEqual(classifyProcesses([
    win({ pid: 4, name: "agy", path: "C:\\tools\\agy.exe", window: false }),
  ]), ["antigravity"]);
});

test("desktop apps count only while one of their processes has a window", () => {
  const claudeApp = "C:\\Program Files\\WindowsApps\\Claude_19.2.3\\app\\Claude.exe";
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Claude", path: claudeApp, window: false }),
    win({ pid: 2, name: "Claude", path: claudeApp, window: false }),
  ]), [], "the tray-like processes without a window do not count");
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Claude", path: claudeApp, window: false }),
    win({ pid: 2, name: "Claude", path: claudeApp, window: true }),
  ]), ["claude"]);

  const codexApp = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1\\app\\Codex.exe";
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Codex", path: codexApp, window: false }),
  ]), []);
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Codex", path: codexApp, window: true }),
  ]), ["codex"]);

  const dshApp = "C:\\Users\\me\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe";
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "DeepSeek Harness", path: dshApp, window: false }),
  ]), [], "in the tray without a window");
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "DeepSeek Harness", path: dshApp, window: true }),
  ]), ["deepseek"]);

  const antigravity = "C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe";
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Antigravity", path: antigravity, window: false }),
  ]), []);
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Antigravity", path: antigravity, window: true }),
  ]), ["antigravity"]);
});

test("Claude Code processes started by the Claude desktop app belong to the app", () => {
  const child = "C:\\Users\\me\\AppData\\Local\\Claude-Data\\claude_x\\claude-code\\2.1.353\\abc\\claude.exe";
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "claude", path: child, window: false }),
  ]), [], "it does not count as a command line tool while the app has no window");
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "Claude", path: "C:\\Program Files\\WindowsApps\\Claude_19\\app\\Claude.exe", window: true }),
    win({ pid: 2, name: "claude", path: child, window: false }),
  ]), ["claude"]);
});

test("exact process names only: services and helper binaries with similar names are ignored", () => {
  assert.deepEqual(classifyProcesses([
    win({ pid: 1, name: "codex-windows-sandbox-service.exe", path: "C:\\Windows\\codex-windows-sandbox-service.exe", window: false }),
    win({ pid: 2, name: "CodexHelper.exe", path: "C:\\tmp\\CodexHelper.exe", window: true }),
    win({ pid: 3, name: "claude-code", path: "C:\\tmp\\claude-code.exe", window: false }),
    win({ pid: 4, name: "node", path: "C:\\Program Files\\nodejs\\node.exe", window: false }),
    win({ pid: 5, name: "dsh-helper.exe", path: "C:\\tmp\\dsh-helper.exe", window: false }),
  ]), []);
});

test("ps output of macOS and Linux is classified by exact executable basename", () => {
  const mac = parsePsOutput([
    "  /sbin/launchd",
    "  /Applications/Antigravity.app/Contents/MacOS/Antigravity",
    "  /usr/local/bin/claude",
    "  /opt/homebrew/bin/codex",
    "  /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].join("\n"));
  assert.deepEqual(classifyProcesses(mac), ["claude", "codex", "antigravity"]);

  const linux = parsePsOutput([
    "/usr/lib/systemd/systemd",
    "/home/me/.local/bin/dsh",
    "/usr/bin/agy",
    "/opt/tools/codex-windows-sandbox-service.exe",
    "codex",
  ].join("\n"));
  assert.deepEqual(classifyProcesses(linux), ["codex", "antigravity", "deepseek"]);

  assert.deepEqual(classifyProcesses(parsePsOutput("DeepSeek Harnes\n")), ["deepseek"], "Linux cuts names after 15 characters");

  // A pid column is accepted too.
  assert.deepEqual(classifyProcesses(parsePsOutput("  12 /usr/bin/claude\n")), ["claude"]);
  assert.deepEqual(classifyProcesses(parsePsOutput("  13 node\n")), []);
  assert.deepEqual(parsePsOutput(""), []);
  assert.deepEqual(classifyProcesses(null), []);
  assert.deepEqual(classifyProcesses([null, 3, { name: "nope" }]), []);
});

test("a chat whose process lives and is not in the process list counts as open", () => {
  const chats = [
    { harness: "claude", pid: 500 },
    { harness: "codex", pid: 501 },
    { harness: "deepseek", pid: 502 },
  ];
  const alive = new Set([500, 501, 502]);
  const isAlive = (pid) => alive.has(pid);
  // The process list only has a node process (not a harness), so all chats count through their pids.
  const processes = [{ pid: 900, name: "node", path: "/usr/bin/node", window: false }];
  assert.deepEqual(openHarnesses({ processes, chats: [...chats, { harness: "claude", pid: 900 }], isAlive }), ["claude", "codex", "deepseek"],
    "a chat running as node counts even when the pid is in the raw process list under another name");

  alive.delete(501);
  assert.deepEqual(openHarnesses({ processes, chats, isAlive }), ["claude", "deepseek"]);

  // A desktop process that is listed without a window does not count through its chat either.
  const listed = [{ pid: 500, name: "Claude", path: "C:\\Program Files\\WindowsApps\\Claude\\app\\Claude.exe", window: false }];
  assert.deepEqual(openHarnesses({ processes: listed, chats: [{ harness: "claude", pid: 500 }], isAlive: () => true }), []);
});

test("several harnesses come back in the fixed harness order", () => {
  const processes = [
    win({ pid: 1, name: "DeepSeek Harness", path: "C:\\x\\DeepSeek Harness\\DeepSeek Harness.exe", window: true }),
    win({ pid: 2, name: "agy", path: "C:\\x\\agy.exe", window: false }),
    win({ pid: 3, name: "codex", path: "C:\\x\\codex.exe", window: false }),
    win({ pid: 4, name: "claude", path: "C:\\x\\claude.exe", window: false }),
  ];
  assert.deepEqual(classifyProcesses(processes), ["claude", "codex", "antigravity", "deepseek"]);
});
test("on macOS and Linux the list is only read once ps has sent all of it", async (t) => {
  const seen = [];
  const ps = new EventEmitter();
  ps.stdout = new PassThrough();
  ps.kill = () => {};
  const watcher = startHarnessWatcher({
    platform: "linux", spawnImpl: () => ps, pollMs: 60000, getChats: () => [], onOpen: (open) => seen.push(open),
  });
  t.after(() => watcher.stop());
  ps.emit("exit", 0);
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(seen, [], "the process has ended but its output has not arrived");
  ps.stdout.end("/usr/bin/claude\n");
  await new Promise((done) => ps.stdout.once("end", done));
  ps.emit("close", 0);
  assert.deepEqual(seen, [["claude"]]);
});
