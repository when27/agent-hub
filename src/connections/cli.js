// The `connections` CLI command, callable without child processes. Returns an exit code:
// 0 ok, 1 failed, 2 wrong usage. Nothing here calls process.exit.
import { readStdinText } from "../stdin-text.js";
import { sendRequest } from "./client.js";
import { buildWebhookPayload } from "./notify.js";
import { answerText, formatConnections } from "./present.js";
import { MAX_BODY_BYTES, checkUrlAddress } from "./rules.js";
import { readConnections, removeConnection, saveConnection } from "./store.js";

const ADD_USAGE = "Usage: agent-hub connections add NAME URL [--allow \"GET /x\"]... [--header \"Name: value\"]... [--secret-header \"Name=ENV_VAR\"]... [--secret-prefix \"Bearer \"] [--description T] [--timeout S]";
const ADD_WEBHOOK_USAGE = "Usage: agent-hub connections add NAME --url-env ENV_VAR --events a,b [--format json|slack|discord] [--description T] [--timeout S]";
const LIST_USAGE = "Usage: agent-hub connections list [--json]";
const REMOVE_USAGE = "Usage: agent-hub connections remove NAME";
const TEST_USAGE = "Usage: agent-hub connections test NAME [--send]";
const CALL_USAGE = "Usage: agent-hub connections call NAME METHOD PATH [--query k=v]... [--body JSON|-]";
const ROOT_USAGE = "Usage: agent-hub connections <list|add|remove|test|call> ...";

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function usage(stream, text) {
  writeLine(stream, text);
  return 2;
}

function parsePositiveNumber(text) {
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function runList(extra, { stateDir, env, stdout, stderr }) {
  let json = false;
  for (const arg of extra) {
    if (arg === "--json") json = true;
    else return usage(stderr, LIST_USAGE);
  }
  const result = readConnections(stateDir);
  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    writeLine(stdout, formatConnections(result, { env }));
    for (const problem of result.problems) writeLine(stderr, problem);
  }
  return result.problems.length > 0 ? 1 : 0;
}

async function runAdd(extra, { stateDir, stdout, stderr }) {
  const positionals = [];
  const allow = [];
  const headers = [];
  const secretHeaders = [];
  let secretPrefix;
  let description;
  let timeoutSec;
  let urlEnv;
  let events;
  let format;
  const valueFlags = new Set([
    "allow", "header", "secret-header", "secret-prefix", "description", "timeout", "url-env", "events", "format",
  ]);
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index];
    if (arg.startsWith("--")) {
      const flag = arg.slice(2);
      if (!valueFlags.has(flag) || index + 1 >= extra.length) {
        return usage(stderr, `${ADD_USAGE}\n${ADD_WEBHOOK_USAGE}`);
      }
      const value = extra[++index];
      if (flag === "allow") allow.push(value);
      else if (flag === "header") {
        const colon = value.indexOf(":");
        if (colon <= 0) return usage(stderr, ADD_USAGE);
        headers.push([value.slice(0, colon).trim(), value.slice(colon + 1).trim()]);
      } else if (flag === "secret-header") {
        const equals = value.indexOf("=");
        if (equals <= 0) return usage(stderr, ADD_USAGE);
        const headerName = value.slice(0, equals).trim();
        const envName = value.slice(equals + 1).trim();
        if (!headerName || !envName) return usage(stderr, ADD_USAGE);
        secretHeaders.push([headerName, envName]);
      } else if (flag === "secret-prefix") {
        secretPrefix = value;
      } else if (flag === "description") {
        description = value;
      } else if (flag === "timeout") {
        timeoutSec = parsePositiveNumber(value);
        if (timeoutSec === undefined) return usage(stderr, ADD_USAGE);
      } else if (flag === "url-env") {
        urlEnv = value;
      } else if (flag === "events") {
        events = value.split(",").map((event) => event.trim()).filter(Boolean);
      } else if (flag === "format") {
        format = value;
      }
    } else {
      positionals.push(arg);
    }
  }
  const [name, url, ...rest] = positionals;
  if (!name || rest.length > 0) return usage(stderr, `${ADD_USAGE}\n${ADD_WEBHOOK_USAGE}`);
  const hasNormalFlags = url !== undefined || allow.length > 0 || headers.length > 0 || secretHeaders.length > 0 || secretPrefix !== undefined;
  const isWebhook = urlEnv !== undefined || events !== undefined || format !== undefined;
  if (hasNormalFlags && isWebhook) return usage(stderr, `${ADD_USAGE}\n${ADD_WEBHOOK_USAGE}`);
  let connection;
  if (isWebhook) {
    if (urlEnv === undefined || events === undefined) return usage(stderr, ADD_WEBHOOK_USAGE);
    connection = { urlEnv, events };
    if (format !== undefined) connection.format = format;
  } else {
    if (url === undefined) return usage(stderr, `${ADD_USAGE}\n${ADD_WEBHOOK_USAGE}`);
    connection = { url };
    if (allow.length > 0) connection.allow = allow;
    if (headers.length > 0) {
      connection.headers = {};
      for (const [headerName, value] of headers) connection.headers[headerName] = value;
    }
    if (secretHeaders.length > 0) {
      connection.secretHeaders = {};
      for (const [headerName, envName] of secretHeaders) {
        connection.secretHeaders[headerName] = secretPrefix !== undefined
          ? { env: envName, prefix: secretPrefix }
          : { env: envName };
      }
    }
  }
  if (description !== undefined) connection.description = description;
  if (timeoutSec !== undefined) connection.timeoutSec = timeoutSec;
  try {
    await saveConnection(stateDir, name, connection);
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
  const next = isWebhook
    ? "Notifications go out from now on."
    : "Agent apps must be restarted before they see the new app_request tool.";
  writeLine(stdout, `Saved connection "${name}". ${next}`);
  return 0;
}

async function runRemove(extra, { stateDir, stdout, stderr }) {
  if (extra.length !== 1 || extra[0].startsWith("-")) return usage(stderr, REMOVE_USAGE);
  const name = extra[0];
  try {
    const removed = await removeConnection(stateDir, name);
    if (!removed) {
      writeLine(stderr, `Connection "${name}" was not found.`);
      return 1;
    }
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
  writeLine(stdout, `Removed connection "${name}".`);
  return 0;
}

async function sendWebhookTest(name, connection, { env, fetch, stdout, stderr }) {
  const rawUrl = env?.[connection.urlEnv];
  if (typeof rawUrl !== "string" || rawUrl === "") {
    writeLine(stderr, `Connection "${name}": environment variable ${connection.urlEnv} is not set.`);
    return 1;
  }
  const checked = checkUrlAddress(rawUrl, { allowQuery: true, checkSecret: false });
  if (checked.error) {
    writeLine(stderr, `Connection "${name}": ${checked.error}`);
    return 1;
  }
  const url = checked.url;
  const events = Array.isArray(connection.events) ? connection.events : [];
  const event = events.find((item) => item !== "*") ?? "work.done";
  const payload = JSON.stringify(buildWebhookPayload(connection, event, {
    title: `Connection test for ${name}`,
    text: `Test message from agent-hub for connection "${name}".`,
    data: { test: true },
    at: new Date().toISOString(),
  }));
  const timeoutMs = Math.max(1, Math.round((connection.timeoutSec ?? 30) * 1000));
  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout;
  const timeout = new Promise((_, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout(new Error("timeout"));
  }, timeoutMs);
  timer.unref?.();
  let response;
  try {
    response = await Promise.race([
      fetch(url.href, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "agent-hub" },
        body: payload,
        redirect: "manual",
        signal: controller.signal,
      }),
      timeout,
    ]);
  } catch {
    writeLine(stderr, timedOut
      ? `Connection "${name}" to ${url.host} timed out.`
      : `Connection "${name}" to ${url.host}: the connection failed.`);
    return 1;
  } finally {
    clearTimeout(timer);
  }
  try { await response?.body?.cancel?.(); } catch { /* the answer is not used */ }
  if (response.status >= 200 && response.status < 300) {
    writeLine(stdout, `Connection "${name}" sent a test webhook message (status ${response.status}).`);
    return 0;
  }
  writeLine(stderr, `Connection "${name}" to ${url.host} answered with status ${response.status}.`);
  return 1;
}

async function runTest(extra, context) {
  const { stateDir, stdout, stderr } = context;
  let name;
  let send = false;
  for (const arg of extra) {
    if (arg === "--send") send = true;
    else if (arg.startsWith("-")) return usage(stderr, TEST_USAGE);
    else if (name === undefined) name = arg;
    else return usage(stderr, TEST_USAGE);
  }
  if (!name) return usage(stderr, TEST_USAGE);
  const { connections } = readConnections(stateDir);
  const connection = Object.hasOwn(connections, name) ? connections[name] : undefined;
  if (!connection) {
    writeLine(stderr, `Connection "${name}" is not configured.`);
    return 1;
  }
  if (typeof connection.urlEnv === "string") {
    if (!send) {
      writeLine(stderr, `Connection "${name}" is a webhook: a test sends a real message to it. Pass --send to send it.`);
      return 1;
    }
    return sendWebhookTest(name, connection, context);
  }
  let host = "";
  try { host = new URL(connection.url).host; } catch { host = ""; }
  try {
    // The connectivity test is a fixed GET on the base path, so a restricted allow list must not block it.
    const answer = await sendRequest({ ...connection, name, allow: undefined }, { method: "GET", path: "/" }, { env: context.env, fetch: context.fetch });
    writeLine(stdout, `Connection "${name}" to ${host}: GET / -> status ${answer.status}.`);
    return answer.status >= 200 && answer.status < 300 ? 0 : 1;
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
}

async function runCall(extra, { stateDir, env, fetch, stdout, stderr, stdin }) {
  const positionals = [];
  const query = Object.create(null);
  let hasQuery = false;
  let bodyFlag;
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index];
    if (arg === "--query") {
      if (index + 1 >= extra.length) return usage(stderr, CALL_USAGE);
      const pair = extra[++index];
      const equals = pair.indexOf("=");
      if (equals <= 0) return usage(stderr, CALL_USAGE);
      query[pair.slice(0, equals)] = pair.slice(equals + 1);
      hasQuery = true;
    } else if (arg === "--body") {
      if (index + 1 >= extra.length) return usage(stderr, CALL_USAGE);
      bodyFlag = extra[++index];
    } else if (arg.startsWith("--")) {
      return usage(stderr, CALL_USAGE);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length !== 3) return usage(stderr, CALL_USAGE);
  const [name, method, path] = positionals;
  let body;
  if (bodyFlag !== undefined) {
    if (bodyFlag === "-") {
      body = await readStdinText(stdin, { maxBytes: MAX_BODY_BYTES, tooLarge: `Request body is larger than ${MAX_BODY_BYTES} bytes.` });
      try {
        body = JSON.parse(body);
      } catch {
        // Text sent from a pipe is still valid; inline --body stays strict JSON.
      }
    } else {
      try {
        body = JSON.parse(bodyFlag);
      } catch {
        writeLine(stderr, "Body is not valid JSON.");
        return 2;
      }
    }
  }
  const { connections } = readConnections(stateDir);
  const connection = Object.hasOwn(connections, name) ? connections[name] : undefined;
  if (!connection) {
    writeLine(stderr, `Connection "${name}" is not configured.`);
    return 1;
  }
  if (typeof connection.url !== "string") {
    writeLine(stderr, `Connection "${name}" is a webhook and cannot be called.`);
    return 1;
  }
  try {
    const answer = await sendRequest(
      { ...connection, name },
      { method, path, query: hasQuery ? query : undefined, body },
      { env, fetch },
    );
    writeLine(stdout, answerText(name, { method, path }, answer));
    return 0;
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
}

/** The `connections` command. `args` are the words after it. */
export async function connectionsCommand(args, options = {}) {
  const {
    stateDir,
    env = process.env,
    fetch = globalThis.fetch,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
  } = options;
  const words = Array.isArray(args) ? args : [];
  const [command, ...extra] = words;
  const context = { stateDir, env, fetch, stdout, stderr, stdin };
  try {
    if (command === "list") return await runList(extra, context);
    if (command === "add") return await runAdd(extra, context);
    if (command === "remove") return await runRemove(extra, context);
    if (command === "test") return await runTest(extra, context);
    if (command === "call") return await runCall(extra, context);
    return usage(stderr, ROOT_USAGE);
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
}
