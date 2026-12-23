// Tells whether an agent app is in use, so that an automatic update never replaces a program that runs.
import { harnessOf, isDesktopApp, listProcessesOnce } from "../harness-hub/harness-watch.js";
import { dueAutoUpdate, lastAutoUpdate, startDueClientUpdate } from "./auto-update.js";
import { managerHome } from "./platform.js";
import { activeServers, isHelperRunning } from "./runtime.js";

const START_PAUSE_MS = 60 * 1000;
// Inside a macOS app, and where the Claude app from the web keeps itself and its Claude Code.
const DESKTOP_COPY = /\.app\/contents\/|[\\/]claude[\\/]claude-code[\\/]|[\\/]anthropicclaude[\\/]/i;

export { isDesktopApp };

/** The running programs with an AI name and the hub's connections. Rejects when they cannot be listed. */
export async function listRunningPrograms({ dir, env }) {
  const processes = await listProcessesOnce({ env });
  if (!processes) throw new Error("The running programs could not be listed.");
  return { processes, servers: activeServers(dir) };
}

/**
 * Whether the program that an update replaces is running. A desktop app brings its own copy of the command line
 * program, so it only counts when the command is part of that app (`isApp`).
 */
export function isInUse({ id, isApp }, { processes, servers }) {
  const own = processes.filter((entry) => harnessOf(entry) === id);
  if (own.some((entry) => isApp || !(isDesktopApp(entry) || DESKTOP_COPY.test(entry.path ?? "")))) return true;
  // A program that runs through Node.js has no name of its own, but its connection to the hub shows it. With only the
  // desktop app open, the connection is that app's.
  return !own.length && servers.some((server) => server.caller === id);
}

/**
 * For the open window, which calls the result every few seconds with the newest process list: starts the update that
 * belongs to this opening, and later updates the apps that were in use and have closed since. Neither starts while a
 * helper runs.
 */
export function createUpdateStarter({
  dir = managerHome(), stateBase, now = Date.now, start = startDueClientUpdate, listServers = activeServers,
}) {
  let isOpening = true;
  let lastStart = -Infinity;
  return (processes) => {
    if (now() - lastStart < START_PAUSE_MS) return false;
    const due = dueAutoUpdate(dir, now());
    if (due !== "all") isOpening = false; // done, or done by a window shortly before
    if (!due || isHelperRunning(stateBase)) return false;
    if (!isOpening) {
      const waiting = lastAutoUpdate(dir)?.waiting ?? [];
      if (!waiting.length || !Array.isArray(processes)) return false;
      const running = { processes, servers: listServers(dir) };
      if (waiting.every((app) => isInUse(app, running))) return false;
    }
    if (!start(dir)) return false;
    lastStart = now();
    return true;
  };
}
