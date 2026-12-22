// Opens the manager when an agent app starts, if the user turned that on. Each agent app starts the hub's MCP
// server, so that start is the signal: nothing has to run in the background to watch for apps.
// Only the MCP server loads this file. The manager itself must also work before the npm packages are installed.
import fs from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { currentDepth } from "../config.js";
import { isAlive as defaultIsAlive } from "../locks.js";
import { appOfServer } from "../harness-hub/process-inventory.js";
import { startHarnessWatcher } from "../harness-hub/harness-watch.js";
import { HARNESSES } from "../harness-hub/protocol.js";
import { autoLaunchOn, openManager } from "./app.js";
import { managerHome } from "./platform.js";
import { readManagerPresence } from "./presence.js";
import { activeServers } from "./runtime.js";

const LIST_TIMEOUT_MS = 15_000;

/** One reading of the AI processes, or null when the system does not give it in time. */
function listProcesses(watch) {
  return new Promise((done) => {
    let watcher;
    const finish = (list) => {
      clearTimeout(timer);
      queueMicrotask(() => watcher?.stop());
      done(list);
    };
    const timer = setTimeout(finish, LIST_TIMEOUT_MS, null);
    timer.unref();
    watcher = watch({ getChats: () => [], onOpen() {}, onProcesses: finish });
  });
}

/**
 * Note that this start of an app was handled. False when another chat of it did that already. The app may outlive
 * all its chats, so the note stays until the app closes.
 */
function claimStart(dir, app, isAlive) {
  const folder = join(dir, "autolaunch-seen");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const booted = Date.now() - uptime() * 1000;
  for (const name of fs.readdirSync(folder)) {
    const file = join(folder, name);
    // Process ids are used again, above all after the computer was restarted.
    if (!isAlive(Number(name)) || fs.statSync(file).mtimeMs < booted) fs.rmSync(file, { force: true });
  }
  try {
    fs.writeFileSync(join(folder, String(app)), "", { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Called by each MCP server after it wrote its own record. Opens the manager once per start of an agent app:
 * more chats of an app that is already running do not open it again, even after the user closed it.
 */
export async function openManagerForHarness({
  home, caller = process.env.AGENT_HUB_CALLER, depth = currentDepth(), pid = process.pid, ppid = process.ppid,
  servers, watch = startHarnessWatcher, isAlive = defaultIsAlive, open = openManager,
} = {}) {
  try {
    const dir = managerHome(home);
    if (depth > 0 || !Object.hasOwn(HARNESSES, caller ?? "") || !autoLaunchOn(dir)) return false;
    const list = await listProcesses(watch) ?? [];
    const appOf = (server) => appOfServer(list, { ...server, harness: caller }) ?? server.ppid;
    const app = appOf({ pid, ppid });
    // Older chats mean that the app was already open before this was turned on.
    const chats = (servers ?? activeServers(dir)).filter((server) => server.caller === caller && appOf(server) === app);
    const own = chats.find((server) => server.pid === pid)?.started ?? Date.now();
    if (chats.some((server) => server.started < own)) return false;
    if (!claimStart(dir, app, isAlive) || readManagerPresence(home).state === "running") return false;
    return await open({ home });
  } catch {
    return false; // Opening a window must never disturb the MCP server.
  }
}
