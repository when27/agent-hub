// `agent-hub serve`: runs the local OpenAI-compatible endpoint until the user stops it.
import { once } from "node:events";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createNotifier } from "../connections/notify.js";
import { readConnections } from "../connections/store.js";
import { askWithFallback } from "../fallback.js";
import { processStartTime } from "../updater/process-start.js";
import { readTriggers } from "../triggers/store.js";
import { createTriggerEngine } from "../triggers/engine.js";
import { announcedQueue } from "../work-queue/announce.js";
import { createWorkRoutes } from "../work-queue/routes.js";
import { createWorkRunner } from "../work-queue/runner.js";
import { createWorkQueue } from "../work-queue/store.js";
import {
  autostartStatus, disableAutostart, enableAutostart, removeServeRecord, writeServeRecord,
} from "../updater/autostart.js";
import { root as defaultRoot } from "../updater/platform.js";
import { DEFAULT_API_PORT, loadOrCreateApiKey } from "./key.js";
import { createOpenAiServer } from "./server.js";

/** How often finished jobs over the limits are removed while the endpoint stays open. */
const PRUNE_JOBS_MS = 10 * 60 * 1000;

const HELP = `agent-hub serve - a local OpenAI-compatible endpoint for the hub's agents,
the work queue (/v1/work) and the triggers

Usage:
  agent-hub serve [--port N] [--cwd DIR]
  agent-hub serve autostart on [--no-start] [--port N] [--cwd DIR]
  agent-hub serve autostart off
  agent-hub serve autostart status [--json]

  --port N     Port on 127.0.0.1 (default ${DEFAULT_API_PORT}; 0 picks a free one)
  --cwd DIR    Folder that the agents may read (default: the current folder)

autostart puts a startup entry for this user in place, so serve, the work queue and the triggers start with
the computer. "on" starts serve now unless --no-start is given. "off" stops the serve that the entry started.

Every call is read-only: agents started through it cannot edit files.
It answers on this computer only, needs the key from its key file, and stops with Ctrl+C.
`;

const AUTOSTART_HELP = `agent-hub serve autostart - start serve, the work queue and the triggers with the computer

Usage:
  agent-hub serve autostart on [--no-start] [--port N] [--cwd DIR]
  agent-hub serve autostart off
  agent-hub serve autostart status [--json]

  --port N     Port on 127.0.0.1 (default ${DEFAULT_API_PORT})
  --cwd DIR    Folder that the agents may read (default: the current folder)
  --no-start   Add or replace the startup entry without starting serve now

The entry starts Node.js and this hub's bin/agent-hub.js with those options, for your user only, and needs no
administrator rights. Output goes to logs/serve.log in this hub's folder (one older file is kept when it grows
past 1 MiB). The API key stays in local/openai-api.key and is never part of the entry.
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

/** Parse the options that serve takes, so serve and `serve autostart on` refuse the same bad values. */
export function parseServeOptions(args, { cwd = process.cwd() } = {}) {
  let options;
  try {
    options = parseArgs({
      args,
      options: { port: { type: "string" }, cwd: { type: "string" }, help: { type: "boolean", short: "h" } },
    }).values;
  } catch (error) {
    return { error: `${error.message} Run "agent-hub serve --help" for usage.` };
  }
  if (options.help) return { help: true };
  const port = Number(options.port ?? DEFAULT_API_PORT);
  if (!/^\d+$/.test(options.port ?? "0") || port > 65535) {
    return { error: "Invalid --port value. Use a whole number from 0 to 65535." };
  }
  const folder = resolve(cwd, options.cwd ?? ".");
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return { error: `${folder} is not a folder.` };
  return { port, folder };
}

function failWith(stderr, message, code) {
  stderr.write(`${message}\n`);
  return code;
}

/** Resolves with the exit code when `signal` aborts. The key itself is never printed, only where it is. */
export async function serveCommand(args, {
  config, stateDir, cwd, stdout = process.stdout, stderr = process.stderr, signal, ask = askWithFallback,
  pruneMs = PRUNE_JOBS_MS, autostart = false, root = defaultRoot, getStartTime = () => processStartTime(process.pid),
}) {
  const fail = (message, code) => failWith(stderr, message, code);
  const parsed = parseServeOptions(args, { cwd });
  if (parsed.error) return fail(parsed.error, 2);
  if (parsed.help) {
    stdout.write(HELP);
    return 0;
  }
  const { port, folder } = parsed;
  let server;
  let apiKey;
  let address;
  // Attached after listening, so a second start on a port in use never takes work away from the first one.
  let background;
  try {
    apiKey = await loadOrCreateApiKey(stateDir);
    server = createOpenAiServer({
      config, cwd: folder, key: apiKey.key, ask, stateDir,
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
    if (autostart && error.code === "EADDRINUSE") {
      return fail(`Port ${port} is already in use, so this startup copy stops. Another agent-hub serve may already be running. Stop it or choose another port with --port.`, 0);
    }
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
  if (autostart) {
    try {
      const startTime = await getStartTime();
      if (startTime === null) {
        stderr.write("[agent-hub] Could not read this process's start time, so autostart off cannot stop it.\n");
      } else {
        writeServeRecord(root, { v: 1, pid: process.pid, startTime, port: address.port, cwd: folder });
      }
    } catch (error) {
      stderr.write(`[agent-hub] Could not write the serve record: ${error?.message ?? error}\n`);
    }
  }
  if (!signal) return new Promise(() => {}); // the open server keeps the program running until Ctrl+C
  if (!signal.aborted) await once(signal, "abort");
  try {
    await server.close();
    await background.stop();
  } finally {
    if (autostart) removeServeRecord(root, process.pid);
  }
  return 0;
}

function configuredSecretEnvNames(stateDir) {
  const names = new Set();
  try {
    const { triggers } = readTriggers(stateDir);
    for (const trigger of Object.values(triggers)) {
      const envName = trigger?.when?.webhook?.secretEnv;
      if (typeof envName === "string" && envName) names.add(envName);
    }
  } catch {
    // A damaged trigger file is reported by the triggers command, not here.
  }
  try {
    const { connections } = readConnections(stateDir);
    for (const connection of Object.values(connections)) {
      if (typeof connection?.urlEnv === "string" && connection.urlEnv) names.add(connection.urlEnv);
      if (connection?.secretHeaders && typeof connection.secretHeaders === "object") {
        for (const header of Object.values(connection.secretHeaders)) {
          if (typeof header?.env === "string" && header.env) names.add(header.env);
        }
      }
    }
  } catch {
    // A damaged connection file is reported by the connections command, not here.
  }
  return [...names].sort();
}

function formatAutostartStatus(status) {
  if (!status.supported) return `${status.warnings[0] ?? "Autostart is not supported on this system."}\n`;
  const lines = [`Autostart: ${status.on ? "on" : "off"}`];
  if (status.options) lines.push(`Options: --port ${status.options.port} --cwd ${status.options.cwd}`);
  if (!status.entry.exists) lines.push(`Entry: not there (${status.entry.path})`);
  else if (status.entry.owned) lines.push(`Entry: ${status.entry.path} (points to this hub)`);
  else lines.push(`Entry: ${status.entry.path} (does not belong to this hub)`);
  if (status.entry.exists && status.entry.node) {
    lines.push(`Node.js: ${status.entry.node} (${status.entry.nodeExists ? "found" : "missing"})`);
  }
  if (status.entry.exists && status.entry.bin) {
    lines.push(`Hub: ${status.entry.bin} (${status.entry.hubExists ? "found" : "missing"})`);
  }
  lines.push(`Log: ${status.log}`);
  for (const warning of status.warnings ?? []) lines.push(`Warning: ${warning}`);
  return lines.join("\n") + "\n";
}

/** `agent-hub serve autostart on|off|status`; no key, token or secret value is stored or printed. */
export async function serveAutostartCommand(args, {
  stateDir, root = defaultRoot, home, env = process.env, platform = process.platform, cwd = process.cwd(),
  stdout = process.stdout, stderr = process.stderr, nodeCommand = process.execPath, ...context
} = {}) {
  const target = { ...context, platform, home, env, root };
  const fail = (message, code) => failWith(stderr, message, code);
  const [action, ...rest] = args;
  if (!action || action === "--help" || action === "help") {
    stdout.write(AUTOSTART_HELP);
    return action ? 0 : 2;
  }
  try {
    if (action === "on") {
      let noStart = false;
      const serveArgs = [];
      for (const token of rest) {
        if (token === "--no-start") noStart = true;
        else serveArgs.push(token);
      }
      const parsed = parseServeOptions(serveArgs, { cwd });
      if (parsed.error) return fail(parsed.error, 2);
      if (parsed.help) {
        stdout.write(AUTOSTART_HELP);
        return 0;
      }
      const { entry, serve, problem } = await enableAutostart({
        ...target, nodeCommand, port: parsed.port, cwd: parsed.folder, start: !noStart,
      });
      const lines = [`Added the startup entry: ${entry.path}`, {
        left: "serve was not started (--no-start).",
        running: "serve is already running with these options.",
        taken: `Something already uses port ${parsed.port}, maybe a serve that you started yourself, so serve was not started now.`,
        started: "serve is running now.",
        failed: `serve did not start now. ${problem}`,
      }[serve]];
      lines.push(...autostartStatus(target).warnings.map((warning) => `Warning: ${warning}`));
      const keyPath = resolve(root, "local", "openai-api.key");
      lines.push(`The API key is kept in ${keyPath}, not in the startup entry, so it will be there at login.`);
      if (stateDir && resolve(stateDir) !== resolve(root)) {
        lines.push(`AGENT_HUB_STATE_DIR is set in this shell, but the startup entry keeps no environment variables; at login serve will use ${resolve(root)}.`);
      }
      if (typeof env?.AGENT_HUB_CONFIG === "string" && env.AGENT_HUB_CONFIG) {
        lines.push(`AGENT_HUB_CONFIG is set in this shell, but the startup entry keeps no environment variables; at login serve will use ${resolve(root, "agents.config.json")}.`);
      }
      const envNames = configuredSecretEnvNames(stateDir ?? root);
      lines.push(envNames.length
        ? `Web hooks and connections read secrets from environment variables (${envNames.join(", ")}); a value set only in your shell will not be there at login. Set it as a user environment variable.`
        : "Web hooks and connections that read secrets from environment variables get them from your login environment, not from the startup entry.");
      lines.push("The entry keeps no other environment variables from this shell; agents must be found from your login PATH.");
      stdout.write(lines.join("\n") + "\n");
      return serve === "failed" ? 1 : 0;
    }
    if (action === "off") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        stdout.write(AUTOSTART_HELP);
        return 0;
      }
      if (rest.length) return fail("Unexpected argument. Run \"agent-hub serve autostart --help\" for usage.", 2);
      const { removed, serve, pid } = await disableAutostart(target);
      const lines = removed.map((path) => `Removed the startup entry: ${path}`);
      if (!removed.length) lines.push("No startup entry for this hub was found.");
      if (serve === "stopped") lines.push(`Stopped the serve that the entry had started (process ${pid}).`);
      if (serve === "unknown") lines.push(`Could not tell whether process ${pid} is still the serve that the entry had started, so nothing was stopped.`);
      stdout.write(lines.join("\n") + "\n");
      return 0;
    }
    if (action === "status") {
      let options;
      try {
        options = parseArgs({ args: rest, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } }).values;
      } catch (error) {
        return fail(`${error.message} Run "agent-hub serve autostart --help" for usage.`, 2);
      }
      if (options.help) {
        stdout.write(AUTOSTART_HELP);
        return 0;
      }
      const status = autostartStatus(target);
      stdout.write(options.json ? JSON.stringify(status, null, 2) + "\n" : formatAutostartStatus(status));
      return 0;
    }
    return fail("Use agent-hub serve autostart on, off or status.", 2);
  } catch (error) {
    return fail(error?.message ?? String(error), 1);
  }
}
