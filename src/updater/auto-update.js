// Updates the agent apps that are connected to the hub when Harness Hub opens. One that is in use gets its turn when it closes.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestRun, root } from "./platform.js";
import { isHelperRunning } from "./runtime.js";
import { atomic, read } from "./transaction.js";

const PAUSE_MS = 60 * 60 * 1000; // between two rounds, for a window that is opened again and again
const COSTLY_PAUSE_MS = 24 * PAUSE_MS; // after a whole program was downloaded, whether or not that helped
const ROUND_MS = 20 * 60 * 1000; // a round that takes longer was interrupted

/** Whether the agent apps are updated by themselves: yes, until the user turns it off. `dir` is the manager's state folder. */
export function autoUpdateOn(dir) {
  try {
    return (read(join(dir, "autoupdate")) ?? "on") === "on";
  } catch {
    return false;
  }
}

export function saveAutoUpdate(dir, on) {
  atomic(join(dir, "autoupdate"), on ? "on" : "off");
}

/**
 * Time and results of the last automatic update, the apps that were in use then as { id, isApp }, and while one runs its
 * start. Null when there is none or the file is damaged.
 */
export function lastAutoUpdate(dir) {
  try {
    const { at, results, waiting = [], startedAt } = JSON.parse(read(join(dir, "autoupdate-last")));
    if (!Number.isFinite(at) || !Array.isArray(results) || !Array.isArray(waiting)) return null;
    return {
      at, startedAt,
      results: results.filter((result) => typeof result?.id === "string" && typeof result.message === "string"),
      waiting: waiting.filter((app) => typeof app?.id === "string"),
    };
  } catch {
    return null;
  }
}

function saveLast(dir, last) {
  atomic(join(dir, "autoupdate-last"), JSON.stringify(last) + "\n");
}

function isUninstalled(dir) {
  try {
    return JSON.parse(read(join(dir, "state.json"))).uninstalled === true;
  } catch {
    return false; // the manager never ran here
  }
}

const isRunning = (last, now) => Math.abs(now - last.startedAt) < ROUND_MS;

/** What to update now: "all", "waiting" (only the apps that were in use last time) or null. */
export function dueAutoUpdate(dir, now = Date.now()) {
  if (!autoUpdateOn(dir) || isUninstalled(dir)) return null;
  const last = lastAutoUpdate(dir);
  if (last && isRunning(last, now)) return null;
  // Also due when the saved time is far in the future, because the clock was wrong then.
  if (!last || Math.abs(now - last.at) >= PAUSE_MS) return "all";
  return last.waiting.length ? "waiting" : null;
}

/** The last automatic update in one line for people, or "" when there was none. */
export function describeAutoUpdate(dir, now = Date.now()) {
  if (!autoUpdateOn(dir)) return "Turned off in the manager.";
  const last = lastAutoUpdate(dir);
  if (!last) return "";
  if (isRunning(last, now)) return "Looking for updates…";
  const time = new Date(last.at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return `Last check ${time}: ${last.results.map((result) => result.message).join(" ") || "nothing to update."}`;
}

/** Runs under the manager's lock, with its context. Tests replace the functions it calls. */
export async function runDueClientUpdates(ctx) {
  // Loaded here, because the manager also starts from a copy that has no Harness Hub yet.
  const [clients, use] = await Promise.all([import("./clients.js"), import("./app-use.js")]);
  const { listClients, updateClients, findClientProgram, listRunning } = { ...clients, listRunning: use.listRunningPrograms, ...ctx };
  const now = ctx.now ?? Date.now();
  const due = dueAutoUpdate(ctx.dir, now);
  if (!due) return;
  const isFull = due === "all";
  const last = lastAutoUpdate(ctx.dir) ?? { results: [], waiting: [] };
  const at = isFull ? now : last.at;
  let left = isFull ? [] : last.waiting; // had no turn yet, and keeps its place when this round breaks off
  let results = isFull ? [] : last.results.filter(({ id }) => id !== "clients");
  const inUse = [];
  const save = (extra) => saveLast(ctx.dir, { at, results, waiting: [...inUse, ...left], ...extra });
  const finish = (id, result) => {
    left = left.filter((app) => app.id !== id);
    results = [...results.filter((entry) => entry.id !== id), ...result];
  };
  const skip = (id, message, status) => {
    ctx.report(id, message, status);
    finish(id, [{ id, updated: false, message }]);
  };
  const { selected, disabled = [] } = ctx.previous;
  const wanted = isFull ? null : new Set(left.map(({ id }) => id));
  const isWanted = ({ id, installed, canInstall }) =>
    installed && canInstall && !disabled.includes(id) && (!selected || selected.includes(id)) && (!wanted || wanted.has(id));

  // Saved before the work, so a crash or a second window does not start it again right away.
  save({ startedAt: now });
  try {
    for (const client of (await listClients(ctx)).filter(isWanted)) {
      const earlier = last.results.find(({ id }) => id === client.id);
      if (Math.abs(now - earlier?.costlyAt) < COSTLY_PAUSE_MS) {
        finish(client.id, [earlier]);
        continue;
      }
      const app = { id: client.id, isApp: use.isDesktopApp({ path: await findClientProgram(client.id, ctx) }) };
      let running;
      try {
        // Looked up again for every app: one can be opened while another is updated.
        running = await listRunning(ctx);
      } catch (error) {
        skip("clients", `${error.message} No more agent apps were updated.`, "warning");
        return;
      }
      if (isHelperRunning(ctx.stateBase)) {
        inUse.push(app);
        skip(client.id, `${client.title} gets its turn when the running helpers are done.`, "info");
      } else if (use.isInUse(app, running)) {
        inUse.push(app);
        skip(client.id, `${client.title} is in use and gets its turn when you close it.`, "info");
      } else {
        const done = await updateClients([client.id], ctx);
        finish(client.id, done.map(({ isCostly, ...result }) => (isCostly ? { ...result, costlyAt: now } : result)));
      }
    }
    left = []; // whatever remains was removed or disconnected meanwhile
  } finally {
    save();
  }
}

/** Starts the update as its own program, so closing the window does not stop an installer halfway. */
export function startDueClientUpdate(dir, { env = process.env, spawnImpl = spawn } = {}) {
  if ((isTestRun() && spawnImpl === spawn) || !dueAutoUpdate(dir)) return false;
  const child = spawnImpl(process.execPath, [join(root, "bin", "updater.js"), "clients", "update", "--due"], {
    cwd: tmpdir(), env, detached: true, stdio: "ignore", windowsHide: true,
  });
  child.once("error", () => { /* the open window tries again */ });
  child.unref();
  return true;
}
