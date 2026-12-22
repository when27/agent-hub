// Updates the agent apps that are connected to the hub once a day when Harness Hub opens. An app that is open is left alone.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestRun, root } from "./platform.js";
import { activeServers } from "./runtime.js";
import { atomic, read } from "./transaction.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PROCESS_LIST_MS = 15_000;

/** Whether the agent apps are updated by themselves. `dir` is the manager's state folder. */
export function autoUpdateOn(dir) {
  try {
    return read(join(dir, "autoupdate")) === "on";
  } catch {
    return false;
  }
}

export function saveAutoUpdate(dir, on) {
  atomic(join(dir, "autoupdate"), on ? "on" : "off");
}

/** Time and result of the last automatic update, or null when there is none or the file is damaged. */
export function lastAutoUpdate(dir) {
  try {
    const { at, results } = JSON.parse(read(join(dir, "autoupdate-last")));
    return Number.isFinite(at) && Array.isArray(results) ? { at, results } : null;
  } catch {
    return null;
  }
}

function saveLast(dir, at, results) {
  atomic(join(dir, "autoupdate-last"), JSON.stringify({ at, results }) + "\n");
}

export function isAutoUpdateDue(dir, now = Date.now()) {
  if (!autoUpdateOn(dir)) return false;
  const last = lastAutoUpdate(dir);
  // Also due when the saved time is far in the future, because the clock was wrong then.
  return !last || Math.abs(now - last.at) >= DAY_MS;
}

/** The agent apps that are open now. Rejects when the running programs cannot be listed. */
async function findOpenApps({ dir, env }) {
  const { startHarnessWatcher } = await import("../harness-hub/harness-watch.js");
  return new Promise((resolve, reject) => {
    const finish = (open) => {
      clearTimeout(timer);
      setImmediate(() => watcher.stop());
      if (open) resolve(open);
      else reject(new Error("The running programs could not be listed."));
    };
    const timer = setTimeout(finish, PROCESS_LIST_MS, null);
    const getChats = () => activeServers(dir).map((server) => ({ harness: server.caller, pid: server.pid }));
    const watcher = startHarnessWatcher({ env, getChats, onOpen: finish });
  });
}

/** Runs under the manager's lock, with its context. Tests replace the three functions. */
export async function runDueClientUpdates(ctx) {
  const clients = await import("./clients.js");
  const { listClients, updateClients, listOpenApps } = { ...clients, listOpenApps: findOpenApps, ...ctx };
  const now = ctx.now ?? Date.now();
  if (ctx.previous.uninstalled || !isAutoUpdateDue(ctx.dir, now)) return;
  // Saved before the work, so a crash or a second window does not start it again today.
  saveLast(ctx.dir, now, []);
  const results = [];
  const skip = (id, message, status) => {
    ctx.report(id, message, status);
    results.push({ id, updated: false, message });
  };
  const { selected, disabled = [] } = ctx.previous;
  const isConnected = (id) => !disabled.includes(id) && (!selected || selected.includes(id));
  for (const client of await listClients(ctx)) {
    if (!client.installed || !client.canInstall || !isConnected(client.id)) continue;
    let open;
    try {
      // Looked up again for every app: one can be opened while another is updated.
      open = await listOpenApps(ctx);
    } catch (error) {
      skip("clients", `${error.message} No more agent apps were updated.`, "warning");
      break;
    }
    if (open.includes(client.id)) skip(client.id, `${client.title} is open and was left alone.`, "info");
    else results.push(...await updateClients([client.id], ctx));
  }
  saveLast(ctx.dir, now, results);
}

/** Starts the update as its own program, so closing the window does not stop an installer halfway. */
export function startDueClientUpdate(dir, { env = process.env, spawnImpl = spawn } = {}) {
  if ((isTestRun() && spawnImpl === spawn) || !isAutoUpdateDue(dir)) return false;
  const child = spawnImpl(process.execPath, [join(root, "bin", "updater.js"), "clients", "update", "--due"], {
    cwd: tmpdir(), env, detached: true, stdio: "ignore", windowsHide: true,
  });
  child.once("error", () => { /* tried again when Harness Hub opens next time */ });
  child.unref();
  return true;
}
