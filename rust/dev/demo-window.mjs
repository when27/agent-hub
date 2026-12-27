// Opens the native window on the real window server with made-up agents. It touches no real chat or setting.
//   node rust/dev/demo-window.mjs [--release] [--seconds 60] [--helpers 12] [--reconnect] [--theme dark] [--new-look] [--binary FILE]
// It ends with exit code 1 when the window never connected or did not close normally.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WINDOW_VERSION } from "../../src/harness-hub/protocol.js";
import { createWindowServer } from "../../src/harness-hub/server.js";
import { readSettings, saveSettings } from "../../src/harness-hub/settings.js";

const { values } = parseArgs({
  options: {
    uncapped: { type: "boolean", default: false },
    bench: { type: "boolean", default: false },
    release: { type: "boolean", default: false },
    reconnect: { type: "boolean", default: false },
    seconds: { type: "string", default: "60" },
    helpers: { type: "string", default: "12" },
    theme: { type: "string", default: "system" },
    "new-look": { type: "boolean", default: false },
    binary: { type: "string" },
  },
});
const rustDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const binary = values.binary ? resolve(values.binary) : join(rustDir, "target", values.release ? "release" : "debug", process.platform === "win32" ? "harness-hub-ui.exe" : "harness-hub-ui");
if (!existsSync(binary)) {
  console.error(`Build the window first: cargo build --manifest-path rust/Cargo.toml${values.release ? " --release" : ""}`);
  process.exit(1);
}

const pageDir = join(rustDir, "..", "src", "harness-hub", "page");
const stateDir = mkdtempSync(join(tmpdir(), "hub-demo-window-"));
saveSettings(stateDir, { theme: values.theme });
// Made-up programs: the Claude app runs one chat in a program of its own, and the program of its other chat has ended.
const pids = { app: 5120, chat: 5204, endedChat: 5310, codex: 6040, helper: 7001 };
const ended = new Set();
const hubWindow = createWindowServer({ pageDir, stateDir, version: "demo", isAlive: (pid) => !ended.has(pid), onBounds: (bounds) => console.log("bounds", bounds) });
const { port } = await hubWindow.listen();
const base = `http://127.0.0.1:${port}`;

let isClosing = false;
let hasConnected = false;

async function post(path, body) {
  try {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${hubWindow.hubToken}` },
      body: JSON.stringify({ v: WINDOW_VERSION, ...body }),
    });
    if (!response.ok) console.error(`${path}: HTTP ${response.status}`);
  } catch (err) {
    // An update can still be on its way when the server closes.
    if (!isClosing) throw err;
  }
}
const feed = (calls) => post("/feed", { hub: "demo", pid: pids.chat, calls });

const origin = { harness: "claude", id: "demo-chat", pid: pids.chat };
await post("/session", { session: { ...origin, event: "prompt", folder: "C:/work/demo", model: "opus", effort: "high", prompt: "Build the demo" } });
await post("/session", { session: { harness: "codex", id: "demo-two", pid: pids.codex, event: "prompt", folder: "C:/work/other", prompt: "Review it" } });
await post("/session", { session: { harness: "claude", id: "demo-old", pid: pids.endedChat, event: "prompt", folder: "C:/work/old", prompt: "Finished earlier" } });

const roles = ["implementor", "reader", "auditor", "planner"];
const count = Math.max(1, Number(values.helpers) || 12);
await feed(Array.from({ length: count }, (_, i) => ({
  id: `job-${i}`, reset: true, doing: "Reading files",
  info: {
    caller: "claude", agent: "deepseek", title: `Helper ${i + 1}`, role: roles[i % roles.length], readOnly: i % 2 === 1, folder: "C:/work/demo",
    model: "demo-model", effort: "max", started: Date.now() - i * 4000, origin, ...(i === 0 ? { pid: pids.helper } : {}), prompt: `Work on part ${i + 1}.`,
    ...(i % 5 === 4 ? { parent: `job-${i - 1}` } : {}),
  },
  items: [{ key: "t0", kind: "text", text: "Starting. " }, { key: "x0", kind: "tool", text: "read src/app.js", state: "running" }],
})));

const program = (pid, parents, name, path, window = false) => ({ pid, parents, name, path, window });
const app = program(pids.app, [1], "Claude", "C:\\Program Files\\WindowsApps\\Claude_1.0_x64__demo\\app\\Claude.exe", true);
const claudeCode = (pid) => program(pid, [pids.app, 1], "claude", "C:\\claude-code\\claude.exe");
const others = [
  program(pids.codex, [1], "codex", "C:\\codex\\codex.exe"),
  program(pids.helper, [pids.chat, pids.app, 1], "dsh", "C:\\dsh\\dsh.exe"),
  program(8100, [1], "Cursor", "C:\\Cursor\\Cursor.exe", true),
];
hubWindow.setProcesses([app, claudeCode(pids.chat), claudeCode(pids.endedChat), ...others]);
ended.add(pids.endedChat);
hubWindow.check();
hubWindow.setProcesses([app, claudeCode(pids.chat), ...others]);
hubWindow.setAgentApps("Last check 23 Dec, 11:45: Claude Code was updated to 2.1.357. OpenAI Codex is in use and gets its turn when you close it.");

const startedAt = performance.now();
const child = spawn(binary, values["new-look"] ? ["--window", "--new-look"] : [], {
  stdio: ["pipe", "inherit", "inherit"],
  env: values.bench || values.uncapped
    ? { ...process.env, AGENT_HUB_WINDOW_BENCH: "1", AGENT_HUB_WINDOW_UNCAPPED: values.uncapped ? "1" : "0" }
    : process.env,
});
child.stdin.end(JSON.stringify({ port, code: hubWindow.armOpen(), bounds: null, alwaysOnTop: false }) + "\n");
const waitForPage = setInterval(() => {
  if (!hubWindow.isPageConnected()) return;
  clearInterval(waitForPage);
  hasConnected = true;
  console.log(`connected after ${Math.round(performance.now() - startedAt)} ms`);
}, 2);

let tick = 0;
const updates = setInterval(() => {
  tick += 1;
  const id = `job-${tick % count}`;
  void feed([{ id, doing: `Step ${tick}`, items: [{ key: "t0", text: `Line ${tick}. `, append: true }, { key: `x${tick}`, kind: "tool", text: `edit file ${tick}`, state: tick % 9 ? "done" : "failed" }] }]);
  if (tick % 10 === 0) void feed([{ id, end: { status: tick % 20 ? "done" : "failed", at: Date.now(), answer: "Finished.", error: tick % 20 ? "" : "Demo failure" } }]);
}, 700);

const finish = async (reason, isNormal = false) => {
  isClosing = true;
  if (!isNormal || !hasConnected) process.exitCode = 1;
  clearTimeout(dropOnce);
  clearInterval(updates);
  clearInterval(waitForPage);
  clearTimeout(limit);
  console.log(reason);
  console.log(`saved Show mode: ${readSettings(stateDir).show}`);
  await hubWindow.close();
  rmSync(stateDir, { recursive: true, force: true });
};
// The window must keep its picture, say that it lost the connection, and be back after about a second.
const dropOnce = values.reconnect ? setTimeout(() => hubWindow.server.closeAllConnections(), 5000) : undefined;
const limit = setTimeout(() => { console.log("time is up: asking the window to close"); hubWindow.sendClose(); }, Math.max(1, Number(values.seconds) || 60) * 1000);
child.once("error", (err) => void finish(`could not start the window: ${err.message}`));
child.once("exit", (code) => void finish(`window exited with code ${code}`, code === 0));
