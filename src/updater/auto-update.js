// Updates the agent apps that are connected to the hub when Harness Hub opens. One that is in use gets its turn when it closes.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestRun, root } from "./platform.js";
import { isHelperRunning } from "./runtime.js";
import { atomic, isLocked, read } from "./transaction.js";

const PAUSE_MS = 60 * 60 * 1000; // between two rounds, for a window that is opened again and again
const COSTLY_PAUSE_MS = 24 * PAUSE_MS; // after a whole program was downloaded, whether or not that helped
const ROUND_MS = 20 * 60 * 1000; // a round that takes longer was interrupted
const OUTPUT_LIMIT = 64 * 1024; // from each pipe of the update that the window starts
const ERROR_LINE_LIMIT = 200;
const UPDATE_TIMEOUT_MS = 15 * 60 * 1000;
const NOT_STARTED_MESSAGE = "The update could not be started.";
const NO_MESSAGE = "The update finished without a message.";

/** Whether an agent app is connected to the hub: not disabled, and selected when a selection exists. */
export function isClientConnected(id, previous) {
  const selected = previous?.selected;
  const disabled = Array.isArray(previous?.disabled) ? previous.disabled : [];
  return !disabled.includes(id) && (!Array.isArray(selected) || selected.includes(id));
}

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

function readManagerState(dir, fallback) {
  try {
    const raw = read(join(dir, "state.json"));
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function isUninstalled(dir) {
  return readManagerState(dir, null)?.uninstalled === true;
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

/**
 * Runs under the manager's lock, with its context. Tests replace the functions it calls. `clientIds` are apps that the user
 * asked for: they are updated without a pause or switch in the way, unless they are in use.
 */
export async function runDueClientUpdates(ctx, clientIds) {
  // Loaded here, because the manager also starts from a copy that has no Harness Hub yet.
  const [clients, use] = await Promise.all([import("./clients.js"), import("./app-use.js")]);
  const { listClients, updateClients, findClientProgram, validateClientIds, listRunning } = {
    ...clients, listRunning: use.listRunningPrograms, ...ctx,
  };
  const now = ctx.now ?? Date.now();
  const isExplicit = clientIds?.length > 0;
  const requested = isExplicit ? await validateClientIds(clientIds) : [];
  const due = isExplicit ? "requested" : dueAutoUpdate(ctx.dir, now);
  if (!due) return;
  const isFull = due === "all";
  const last = lastAutoUpdate(ctx.dir) ?? { at: now, results: [], waiting: [] };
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
  const isConnected = (id) => isClientConnected(id, readManagerState(ctx.dir, ctx.previous));
  const wanted = isFull ? null : new Set(left.map(({ id }) => id));
  const isWanted = ({ id, installed, canInstall }) => (isExplicit
    ? requested.includes(id)
    : installed && canInstall && isConnected(id) && (!wanted || wanted.has(id)));
  const runUpdate = async (id) => {
    const done = await updateClients([id], ctx);
    finish(id, done.map(({ isCostly, ...result }) => (isCostly ? { ...result, costlyAt: now } : result)));
  };
  const holdApp = ({ id, title }, app, isHelper) => {
    // Without automatic updates or a connection to the hub nothing would come back to it later.
    if (autoUpdateOn(ctx.dir) && isConnected(id)) {
      inUse.push(app);
      skip(id, isHelper ? `${title} gets its turn when the running helpers are done.` : `${title} is in use and gets its turn when you close it.`, "info");
    } else {
      skip(id, isHelper ? `${title} can be updated when the running helpers are done.` : `${title} is in use. Close it and update again.`, "info");
    }
  };
  const updateOne = async (client) => {
    if (!isExplicit) {
      // Re-check saved settings before each automatic app because manager.lock is separate from clients.lock.
      if (!autoUpdateOn(ctx.dir) || isUninstalled(ctx.dir) || isLocked(ctx.dir, "manager.lock")) {
        return false;
      }
      if (!isConnected(client.id)) {
        left = left.filter((entry) => entry.id !== client.id);
        return true;
      }
    }
    if (isExplicit && (!client.installed || !client.canInstall)) {
      await runUpdate(client.id);
      return true;
    }
    if (!isExplicit) {
      const earlier = last.results.find(({ id }) => id === client.id);
      if (Math.abs(now - earlier?.costlyAt) < COSTLY_PAUSE_MS) {
        finish(client.id, [earlier]);
        return true;
      }
    }
    const app = { id: client.id, isApp: use.isDesktopApp({ path: await findClientProgram(client.id, ctx) }) };
    let running;
    try {
      // Looked up again for every app: one can be opened while another is updated.
      running = await listRunning(ctx);
    } catch (error) {
      skip("clients", `${error.message} No more agent apps were updated.`, "warning");
      return false;
    }
    if (isHelperRunning(ctx.stateBase)) {
      holdApp(client, app, true);
    } else if (use.isInUse(app, running)) {
      holdApp(client, app, false);
    } else {
      await runUpdate(client.id);
    }
    return true;
  };

  // Saved before the work, so a crash or a second window does not start it again right away.
  save({ startedAt: now });
  try {
    for (const client of (await listClients(ctx)).filter(isWanted)) {
      if (!(await updateOne(client))) return;
    }
    if (!isExplicit) left = []; // whatever remains was removed or disconnected meanwhile
  } finally {
    save();
  }
}

function startUpdaterProgram(args, { env, spawnImpl, stdio }) {
  return spawnImpl(process.execPath, [join(root, "bin", "updater.js"), ...args], {
    cwd: tmpdir(), env, detached: true, stdio, windowsHide: true,
  });
}

function isTestSpawn(spawnImpl) {
  return isTestRun() && spawnImpl === spawn;
}

/** Starts the update as its own program, so closing the window does not stop an installer halfway. */
export function startDueClientUpdate(dir, { env = process.env, spawnImpl = spawn } = {}) {
  if (isTestSpawn(spawnImpl) || !dueAutoUpdate(dir)) return false;
  const child = startUpdaterProgram(["clients", "update", "--due"], { env, spawnImpl, stdio: "ignore" });
  child.once("error", () => { /* the open window tries again */ });
  child.unref();
  return true;
}

function isJournalNotice(event) {
  return event.id === "clients" && event.status === "info" &&
    typeof event.message === "string" && /update journal/i.test(event.message);
}

function summarizeUpdate(text) {
  let events;
  try {
    events = JSON.parse(text);
  } catch {
    return { ok: true, message: NO_MESSAGE };
  }
  if (!Array.isArray(events)) return { ok: true, message: NO_MESSAGE };
  const list = events.filter((event) => event && typeof event === "object");
  const messages = list
    .filter((event) => !isJournalNotice(event))
    .map((event) => event.message)
    .filter((message) => typeof message === "string" && message.trim());
  const ok = !list.some((event) => event.status === "warning" || event.status === "error");
  return { ok, message: messages.length ? messages.join(" ") : NO_MESSAGE };
}

/** What bin/updater.js wrote last about an error, without the name it puts in front. */
function lastErrorLine(text) {
  const last = text.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? "";
  return last.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/^\s*(Agent Hub|Error):\s*/, "").trim().slice(0, ERROR_LINE_LIMIT);
}

/** Keeps the start of a stream and reads on, so that the program never waits for a full pipe. */
function collectText(stream) {
  const chunks = [];
  let size = 0;
  stream.on("data", (chunk) => {
    const kept = Buffer.from(chunk).subarray(0, OUTPUT_LIMIT - size);
    size += kept.length;
    if (kept.length) chunks.push(kept);
  });
  stream.unref?.();
  return () => Buffer.concat(chunks).toString("utf8");
}

/**
 * Updates one app that the user asked for and answers with what the updater reported, as { ok, message }. It runs as its own
 * program: closing the window neither stops it nor waits for it.
 */
export function updateClientNow(id, { env = process.env, spawnImpl = spawn, timeoutMs = UPDATE_TIMEOUT_MS } = {}) {
  if (isTestSpawn(spawnImpl)) return Promise.resolve({ ok: false, message: "Tests do not start updates." });
  return new Promise((resolve) => {
    let timer;
    const finish = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    try {
      const child = startUpdaterProgram(["clients", "update", id, "--due", "--json"], { env, spawnImpl, stdio: ["ignore", "pipe", "pipe"] });
      const [output, errors] = [collectText(child.stdout), collectText(child.stderr)];
      child.once("error", () => finish({ ok: false, message: NOT_STARTED_MESSAGE }));
      child.once("close", (code) => finish(code === 0
        ? summarizeUpdate(output())
        : { ok: false, message: lastErrorLine(errors()) || NOT_STARTED_MESSAGE }));
      child.unref();
      timer = setTimeout(() => finish({ ok: false, message: "The update is still running." }), timeoutMs);
      timer.unref();
    } catch {
      finish({ ok: false, message: NOT_STARTED_MESSAGE });
    }
  });
}
