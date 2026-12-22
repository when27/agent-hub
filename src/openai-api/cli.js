// `agent-hub serve`: runs the local OpenAI-compatible endpoint until the user stops it.
import { once } from "node:events";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createNotifier } from "../connections/notify.js";
import { askWithFallback } from "../fallback.js";
import { createTriggerEngine } from "../triggers/engine.js";
import { announcedQueue } from "../work-queue/announce.js";
import { createWorkRoutes } from "../work-queue/routes.js";
import { createWorkRunner } from "../work-queue/runner.js";
import { createWorkQueue } from "../work-queue/store.js";
import { DEFAULT_API_PORT, loadOrCreateApiKey } from "./key.js";
import { createOpenAiServer } from "./server.js";

/** How often finished jobs over the limits are removed while the endpoint stays open. */
const PRUNE_JOBS_MS = 10 * 60 * 1000;

const HELP = `agent-hub serve - a local OpenAI-compatible endpoint for the hub's agents,
the work queue (/v1/work) and the triggers

Usage:
  agent-hub serve [--port N] [--cwd DIR]

  --port N     Port on 127.0.0.1 (default ${DEFAULT_API_PORT}; 0 picks a free one)
  --cwd DIR    Folder that the agents may read (default: the current folder)

Every call is read-only: agents started through it cannot edit files.
It answers on this computer only, needs the key from its key file, and stops with Ctrl+C.
`;

function listenProblem(error, port) {
  if (error.code === "EADDRINUSE") return `Port ${port} is already in use. Stop the program that uses it or choose another port with --port.`;
  if (error.code === "EACCES") return `Port ${port} cannot be opened here. Choose another port with --port.`;
  return `Could not listen on 127.0.0.1:${port}: ${error.message}`;
}

/** The work queue with its runner, the notifications and the triggers, which all live as long as the endpoint. */
async function startBackground({ config, stateDir, folder, ask, log, pruneMs }) {
  const notifier = createNotifier({ stateDir, log });
  const queue = announcedQueue(createWorkQueue({ stateDir }), notifier);
  await queue.recover();
  await queue.prune();
  const pruning = setInterval(() => {
    queue.prune().catch((error) => log(`Finished jobs could not be cleaned up: ${error?.message ?? error}`));
  }, pruneMs);
  pruning.unref();
  const runner = createWorkRunner({ queue, config, cwd: folder, ask, log });
  const engine = createTriggerEngine({ stateDir, queue, notifier, log });
  runner.start();
  engine.start().catch((error) => log(`Triggers could not start: ${error?.message ?? error}`));
  return {
    workRoutes: createWorkRoutes({ queue, runner }),
    webhook: engine.webhook,
    status: engine.status,
    async stop() {
      clearInterval(pruning);
      engine.stop();
      await runner.stop();
      await notifier.close();
    },
  };
}

function triggerLine({ triggers, message }) {
  const on = Object.entries(triggers).filter(([, trigger]) => trigger.enabled).map(([name]) => name);
  return on.length ? `Triggers: ${on.join(", ")}. ${message}` : "Triggers: none are on.";
}

/** Resolves with the exit code when `signal` aborts. The key itself is never printed, only where it is. */
export async function serveCommand(args, {
  config, stateDir, cwd, stdout = process.stdout, stderr = process.stderr, signal, ask = askWithFallback,
  pruneMs = PRUNE_JOBS_MS,
}) {
  const fail = (message, code) => {
    stderr.write(`${message}\n`);
    return code;
  };
  let options;
  try {
    options = parseArgs({ args, options: { port: { type: "string" }, cwd: { type: "string" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (error) {
    return fail(`${error.message} Run "agent-hub serve --help" for usage.`, 2);
  }
  if (options.help) {
    stdout.write(HELP);
    return 0;
  }
  const port = Number(options.port ?? DEFAULT_API_PORT);
  if (!/^\d+$/.test(options.port ?? "0") || port > 65535) return fail("Invalid --port value. Use a whole number from 0 to 65535.", 2);
  const folder = resolve(cwd, options.cwd ?? ".");
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return fail(`${folder} is not a folder.`, 2);
  let server;
  let apiKey;
  let address;
  // Attached after listening, so a second start on a port in use never takes work away from the first one.
  let background;
  try {
    apiKey = await loadOrCreateApiKey(stateDir);
    server = createOpenAiServer({
      config, cwd: folder, key: apiKey.key, ask,
      workRoutes: { handle: (request) => background?.workRoutes.handle(request) },
      webhook: (request) => background?.webhook(request),
    });
  } catch (error) {
    return fail(error.message, 1);
  }
  try {
    address = await server.listen(port);
  } catch (error) {
    await server.close();
    return fail(listenProblem(error, port), 1);
  }
  try {
    background = await startBackground({ config, stateDir, folder, ask, log: (line) => stderr.write(`[agent-hub] ${line}\n`), pruneMs });
  } catch (error) {
    await server.close();
    return fail(`The work queue could not start: ${error.message}`, 1);
  }
  stdout.write(`agent-hub OpenAI-compatible API (read-only)
Base URL: http://127.0.0.1:${address.port}/v1
Work queue: http://127.0.0.1:${address.port}/v1/work
${triggerLine(background.status())}
Folder: ${folder}
API key file: ${apiKey.path}
Send the key as an Authorization header: Bearer <key>
Press Ctrl+C to stop.
`);
  if (!signal) return new Promise(() => {}); // the open server keeps the program running until Ctrl+C
  if (!signal.aborted) await once(signal, "abort");
  await server.close();
  await background.stop();
  return 0;
}
