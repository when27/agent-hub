// Runs `agent-hub ...` on another computer through ssh, wsl or docker and returns what it printed.
//
// The remote hub applies its own rules, limits and approvals, so this client can only classify the
// local program's failure and tell the user what to do. No environment variables of this hub are
// passed to the transport program: they could hold keys. A timeout or cancel stops only the local
// process tree, so the work on the other side may still go on.
import { spawn as defaultSpawn } from "cross-spawn";
import { programFile } from "../executable-lookup.js";
import { utf16beText } from "../file-inspect/format.js";
import { maskKeys } from "../progress.js";
import { killTree, trackChild } from "../workers.js";
import { DEFAULT_COMMAND, askArgs, remoteCommand, remoteKind } from "./command.js";

export const MAX_ANSWER_CHARS = 200000;
export const MAX_STDERR_BYTES = 64 * 1024;
export const MAX_ERROR_CHARS = 500;
export const CHECK_TIMEOUT_MS = 30000;

const MAX_STDOUT_BYTES = 1024 * 1024;
// The hub on the other side has the same limit and says more about what happened, so its answer gets time to arrive.
const TIMEOUT_GRACE_MS = 15000;
const PROMPT_LIMIT_CHARS = 20 * 1024 * 1024;

// Only the environment the transport needs to find the user's own configuration and keys.
const ALLOWED_ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "SSH_AUTH_SOCK", "SSH_AGENT_PID",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "WINDIR", "COMSPEC",
  "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "LANG", "LC_ALL", "LC_CTYPE",
  "DOCKER_HOST", "DOCKER_CONFIG", "CONTAINER_HOST",
]);

/** A remote call that could not produce an answer. `code` names the kind of failure. */
export class RemoteError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
  }
}

/** The hub environment reduced to the variables a transport may need. Never passes hub secrets on. */
export function cleanEnvironment(source = process.env) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  for (const key of Object.keys(source)) {
    if (!ALLOWED_ENV_NAMES.has(key.toUpperCase())) continue;
    const value = source[key];
    if (typeof value !== "string") continue;
    const duplicate = Object.keys(out).find((existing) => existing.toUpperCase() === key.toUpperCase());
    if (duplicate !== undefined) delete out[duplicate];
    out[key] = value;
  }
  return out;
}

/** One line, control characters removed, obvious credentials masked, at most `max` characters. */
export function cleanErrorText(value, max = MAX_ERROR_CHARS) {
  const flattened = String(value ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  const oneLine = maskKeys(flattened).replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
}

function secondsText(ms) {
  const value = ms / 1000;
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

function timeoutMessage(name, timeoutMs) {
  return `The remote request to "${cleanErrorText(name, 60)}" timed out after ${secondsText(timeoutMs)}s; the work on the other side may still be going on, so check it there before retrying.`;
}

function cancelledMessage(name) {
  return `The remote request to "${cleanErrorText(name, 60)}" was cancelled; the work on the other side may still be going on, so check it there before retrying.`;
}

function looksUtf16le(buffer) {
  if (buffer.length < 2 || buffer.length % 2 !== 0) return false;
  const sample = Math.min(buffer.length, 4096);
  let pairs = 0;
  let zerosOdd = 0;
  let zerosEven = 0;
  for (let i = 0; i + 1 < sample; i += 2) {
    pairs += 1;
    if (buffer[i] === 0) zerosEven += 1;
    if (buffer[i + 1] === 0) zerosOdd += 1;
  }
  return pairs > 0 && zerosOdd >= pairs * 0.4 && zerosOdd > zerosEven * 4;
}

// wsl.exe writes its own errors in UTF-16. Detect the BOM or the NUL pattern of UTF-16LE and decode it.
function decodeBuffer(buffer) {
  if (!buffer || buffer.length === 0) return "";
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return utf16beText(buffer.subarray(2));
  }
  if (looksUtf16le(buffer)) return buffer.toString("utf16le");
  return buffer.toString("utf8");
}

function makeCapture(maxBytes) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (chunk === undefined || chunk === null) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (buffer.length === 0) return;
      if (size >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - size;
      if (buffer.length > room) {
        chunks.push(buffer.subarray(0, room));
        size += room;
        truncated = true;
      } else {
        chunks.push(buffer);
        size += buffer.length;
      }
    },
    text() {
      return decodeBuffer(Buffer.concat(chunks, size));
    },
    get truncated() {
      return truncated;
    },
  };
}

/** Cut an answer to the public limit and add a note, keeping the whole result within the limit. */
export function cutAnswer(text) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (value.length <= MAX_ANSWER_CHARS) return value;
  const note = `\n\n[agent-hub: remote answer cut at ${MAX_ANSWER_CHARS} characters]`;
  return value.slice(0, MAX_ANSWER_CHARS - note.length) + note;
}

function destroyStreams(child) {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    try { stream?.destroy?.(); } catch { /* already closed */ }
  }
}

function killChild(child) {
  try {
    if (child && typeof child.spawnfile === "string" && typeof child.pid === "number" && child.pid > 0) {
      killTree(child);
    } else {
      child?.kill?.();
    }
  } catch { /* already gone */ }
}

function localSpawnError(command, name, error) {
  const code = error?.code;
  const label = cleanErrorText(name, 60);
  if (code === "ENOENT") {
    return new RemoteError(
      cleanErrorText(`"${command}" was not found on this computer for remote "${label}"; install it or add it to PATH, then try again.`),
      "not_installed",
    );
  }
  const reason = cleanErrorText(error?.message || code || "error", 160);
  return new RemoteError(
    cleanErrorText(`"${command}" could not be started for remote "${label}" (${reason}); check that it is installed and runnable, then try again.`),
    "failed",
  );
}

function runTransport({ remote, name, hubArgs, prompt, timeoutMs, signal, spawn, env }) {
  return new Promise((resolvePromise, reject) => {
    let built;
    try {
      built = remoteCommand(remote, hubArgs);
    } catch (error) {
      reject(new RemoteError(cleanErrorText(error?.message || String(error)), "failed"));
      return;
    }
    if (signal?.aborted) {
      reject(new RemoteError(cleanErrorText(cancelledMessage(name)), "cancelled"));
      return;
    }
    const spawnFn = spawn ?? defaultSpawn;
    const spawnEnv = cleanEnvironment(env ?? process.env);
    let child;
    try {
      // A test double gets the plain name: which programs this computer has must not matter to it.
      const program = spawn ? built.command : programFile(built.command, spawnEnv);
      child = spawnFn(program, built.args, {
        env: spawnEnv,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        shell: false,
      });
    } catch (error) {
      reject(localSpawnError(built.command, name, error));
      return;
    }
    if (!child || typeof child.on !== "function") {
      reject(new RemoteError(cleanErrorText(`Could not start "${built.command}" for remote "${cleanErrorText(name, 60)}".`), "failed"));
      return;
    }
    // A real ChildProcess has both spawnfile and pid; an injected test double only needs kill().
    if (typeof child.spawnfile === "string" && typeof child.pid === "number" && child.pid > 0) {
      try { trackChild(child); } catch { /* an injected double may not support tracking */ }
    }
    const out = makeCapture(MAX_STDOUT_BYTES);
    const errOut = makeCapture(MAX_STDERR_BYTES);
    let settled = false;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) destroyStreams(child);
      if (error) reject(error);
      else resolvePromise(value);
    };
    const timer = setTimeout(() => {
      killChild(child);
      finish(undefined, new RemoteError(cleanErrorText(timeoutMessage(name, timeoutMs)), "timeout"));
    }, timeoutMs);
    timer.unref?.();
    function onAbort() {
      killChild(child);
      finish(undefined, new RemoteError(cleanErrorText(cancelledMessage(name)), "cancelled"));
    }

    child.stdout?.on?.("data", (chunk) => out.push(chunk));
    child.stderr?.on?.("data", (chunk) => errOut.push(chunk));
    child.stdin?.on?.("error", () => { /* EPIPE when the other side exits early; close reports it */ });
    child.on("error", (error) => finish(undefined, localSpawnError(built.command, name, error)));
    child.on("close", (exitCode, exitSignal) => {
      if (settled) return;
      finish({
        stdout: out.text(),
        stderr: errOut.text(),
        exitCode: exitCode ?? null,
        signal: exitSignal ?? undefined,
      });
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    if (child.stdin) {
      try {
        if (typeof prompt === "string") child.stdin.write(prompt);
        child.stdin.end();
      } catch { /* stdin already gone; close reports the failure */ }
    }
  });
}

// Only messages of ssh, wsl, docker and the shell on the other side count here. The hub there prints errors too, and
// one such as "connection refused" from an agent's own service says nothing about the way to that computer.
const TRANSPORT_FAILURES = [
  {
    kind: "ssh", exitCode: 255, code: "host_key",
    pattern: /host key verification failed|remote host identification has changed|no matching host key type/,
    text: (label) => `ssh refused the host key for remote "${label}"; compare the host key out-of-band and update your known_hosts file`,
  },
  {
    kind: "ssh", exitCode: 255, code: "unreachable", pattern: /permission denied/,
    text: (label) => `ssh could not log in to remote "${label}" with your keys; check your SSH configuration and that your key or ssh-agent is loaded`,
  },
  {
    kind: "ssh", exitCode: 255, code: "unreachable", pattern: /(?:)/,
    text: (label) => `Could not reach remote "${label}" over SSH; check that the computer is on and your SSH configuration works`,
  },
  {
    kind: "docker", code: "unreachable", pattern: /no such container|no container with name|container \S+ is not running|can only create exec sessions on running containers/,
    text: (label) => `The container for remote "${label}" was not found or is not running; check its name and start it`,
  },
  {
    kind: "docker", code: "unreachable", pattern: /cannot connect to (?:the docker daemon|podman)|error during connect/,
    text: (label) => `Could not talk to the container engine for remote "${label}"; check that Docker or Podman is running and that you can use it`,
  },
  {
    kind: "wsl", code: "unreachable", pattern: /no distribution with the supplied name|no installed distributions|wsl_e_distro_not_found/,
    text: (label) => `The WSL distribution for remote "${label}" was not found; check its name with "wsl -l -v"`,
  },
];

function isHubMissing(command, output, exitCode) {
  const name = command.toLowerCase();
  return exitCode === 127
    || [`${name}: not found`, `${name}: command not found`, `execvpe(${name}) failed`].some((text) => output.includes(text))
    || (output.includes(name) && /is not recognized as (?:an internal|the name of)|executable file not found/.test(output));
}

function classifyExit({ remote, name, result }) {
  const kind = remoteKind(remote);
  const label = cleanErrorText(name, 60);
  const command = remote.command ?? DEFAULT_COMMAND;
  // wsl.exe writes its own errors to stdout. For the others, stdout is the answer of an agent.
  const output = (kind === "wsl" ? `${result.stderr}\n${result.stdout}` : result.stderr).toLowerCase();
  const known = TRANSPORT_FAILURES.find((failure) => failure.kind === kind
    && (failure.exitCode === undefined || failure.exitCode === result.exitCode) && failure.pattern.test(output));
  if (known) return new RemoteError(cleanErrorText(`${known.text(label)}, then try again.`), known.code);
  if (isHubMissing(command, output, result.exitCode)) {
    return new RemoteError(cleanErrorText(
      `"${command}" was not found on remote "${label}"; install agent-hub there or set its command in remotes.json, then try again.`,
    ), "hub_missing");
  }
  const reason = cleanErrorText(result.stderr || result.stdout, 220);
  const ending = result.exitCode === null ? `signal ${result.signal}` : `exit code ${result.exitCode}`;
  return new RemoteError(cleanErrorText(
    `agent-hub on remote "${label}" failed with ${ending}${reason ? `: ${reason}` : ""}; check the agent and configuration there, then try again.`,
  ), "failed");
}

/**
 * Ask `agent` on the remote. Resolves with the answer text, or rejects with a RemoteError.
 * `spawn` and `env` can be injected by tests; options other than the listed ones belong to askArgs.
 */
export async function askRemote(remote, name, agent, options = {}) {
  const {
    prompt, readOnly = true, timeoutSec = 600, graceMs = TIMEOUT_GRACE_MS, signal, spawn, env, ...askOptions
  } = options ?? {};
  if (typeof prompt !== "string") {
    throw new RemoteError(cleanErrorText("The prompt must be text."), "failed");
  }
  if (prompt.length > PROMPT_LIMIT_CHARS) {
    throw new RemoteError(cleanErrorText("The prompt is too large to send to a remote."), "failed");
  }
  let args;
  try {
    args = askArgs(agent, {
      ...askOptions,
      folder: askOptions.folder ?? remote?.folder,
      readOnly,
      timeoutSec,
    });
  } catch (error) {
    throw new RemoteError(cleanErrorText(error?.message || String(error)), "failed");
  }
  const timeoutMs = timeoutSec * 1000 + graceMs;
  const result = await runTransport({
    remote, name, hubArgs: args, prompt, timeoutMs, signal, spawn, env,
  });
  if (result.exitCode !== 0) throw classifyExit({ remote, name, result });
  return cutAnswer(result.stdout);
}

function parseAgentList(text) {
  const names = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const match = /^(\S+)\s+callable(?:\s|$)/.exec(rawLine.trim());
    if (match && !names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

/**
 * Check that the other side is reachable and its agent-hub runs: `COMMAND list` with a 30-second limit.
 * Resolves { ok: true, agents } or { ok: false, agents: [], error }.
 */
export async function checkRemote(remote, name, deps = {}) {
  const { signal, spawn, env, timeoutMs } = deps ?? {};
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CHECK_TIMEOUT_MS;
  try {
    const result = await runTransport({
      remote, name, hubArgs: ["list"], prompt: undefined, timeoutMs: limitMs, signal, spawn, env,
    });
    if (result.exitCode !== 0) throw classifyExit({ remote, name, result });
    return { ok: true, agents: parseAgentList(result.stdout) };
  } catch (error) {
    const message = error instanceof RemoteError
      ? error.message
      : cleanErrorText(error?.message || String(error));
    return { ok: false, agents: [], error: message };
  }
}
