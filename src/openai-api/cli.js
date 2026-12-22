// `agent-hub serve`: runs the local OpenAI-compatible endpoint until the user stops it.
import { once } from "node:events";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_API_PORT, loadOrCreateApiKey } from "./key.js";
import { createOpenAiServer } from "./server.js";

const HELP = `agent-hub serve - a local OpenAI-compatible endpoint for the hub's agents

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

/** Resolves with the exit code when `signal` aborts. The key itself is never printed, only where it is. */
export async function serveCommand(args, { config, stateDir, cwd, stdout = process.stdout, stderr = process.stderr, signal }) {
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
  try {
    apiKey = await loadOrCreateApiKey(stateDir);
    server = createOpenAiServer({ config, cwd: folder, key: apiKey.key });
  } catch (error) {
    return fail(error.message, 1);
  }
  try {
    address = await server.listen(port);
  } catch (error) {
    await server.close();
    return fail(listenProblem(error, port), 1);
  }
  stdout.write(`agent-hub OpenAI-compatible API (read-only)
Base URL: http://127.0.0.1:${address.port}/v1
Folder: ${folder}
API key file: ${apiKey.path}
Send the key as an Authorization header: Bearer <key>
Press Ctrl+C to stop.
`);
  if (!signal) return new Promise(() => {}); // the open server keeps the program running until Ctrl+C
  if (!signal.aborted) await once(signal, "abort");
  await server.close();
  return 0;
}
