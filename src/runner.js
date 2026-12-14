// Runs one agent CLI for one prompt, with the loop guards, the folder edit lock and a call log.
import { GeminiReader } from "./gemini-client.js";
import { openSession, readReply } from "./sessions.js";
import { takeEditLock, takeSlot } from "./locks.js";
import { killTree, trackChild } from "./workers.js";
import { spawn } from "cross-spawn";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { HUB_ROOT, commandExists, currentCaller, currentDepth, hubEnv } from "./config.js";

// AGENT_HUB_STATE_DIR moves the call log, sessions, in-flight slots and locks (tests use a temp folder).
const STATE_DIR = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
const LOG_DIR = join(STATE_DIR, "logs");
const INFLIGHT_DIR = join(STATE_DIR, "run");
const LOCK_DIR = join(STATE_DIR, "locks");
// cmd.exe, which runs npm's .cmd shims, refuses command lines past 8191 characters.
const WINDOWS_CMD_LIMIT = 8191;
// After a timeout kill, give the helper this long to close its pipes before giving up on them.
const CLOSE_GRACE_MS = 3000;
// Edit tokens of persistent workers: stable per conversation slot within this hub process, so a
// reused worker (whose environment was fixed when it started) still matches its own lock.
const WORKER_TOKEN_SECRET = randomUUID();

export class HubRefusal extends Error {}

/** True when this agent can be started in a no-edit mode. Gemini is always read-only. */
export function supportsReadOnly(agent) {
  if (agent?.provider === "gemini") return true;
  const read = agent?.modeArgs?.read;
  return Boolean(agent?.args?.includes("{mode}") && Array.isArray(read) && read.length);
}

/** True when a hub above this one was started read-only, so everything below it must be too. */
export function inheritedReadOnly() {
  return process.env.AGENT_HUB_READ_ONLY === "1";
}

/** Edit tokens of the calls above this one, outermost first. */
function inheritedTokens() {
  return (process.env.AGENT_HUB_EDIT_TOKEN || "").split(",").filter(Boolean);
}

/**
 * Ask `agentName` the prompt and resolve with its answer.
 * Throws HubRefusal when a guard says no, and Error when the CLI fails.
 * `activity` ({ last }) is updated whenever the helper prints something, for progress reports.
 */
export async function askAgent(config, agentName, {
  prompt, cwd, sessionId, fresh, scope, model, timeoutSec, pool, reader, readOnly, activity = {},
} = {}) {
  const agent = config.agents[agentName];
  const caller = currentCaller();
  const depth = currentDepth();

  if (!agent) throw new HubRefusal(`Unknown agent "${agentName}".`);
  if (!agent.enabled) throw new HubRefusal(`${agent.title || agentName} is disabled in agents.config.json.`);
  if (agentName === caller) throw new HubRefusal(`${agentName} cannot call itself through the hub.`);
  if (!prompt || !prompt.trim()) throw new HubRefusal("The prompt is empty.");
  if (fresh && sessionId) throw new HubRefusal("Choose either fresh or session_id.");

  const api = agent.provider === "gemini";
  // A read-only helper must not get edits done by asking someone else.
  const readOnlyCall = api || Boolean(readOnly) || inheritedReadOnly();
  if (readOnlyCall && !supportsReadOnly(agent)) {
    throw new HubRefusal(
      `${agent.title || agentName} has no read-only mode in agents.config.json (needs "{mode}" in args and modeArgs.read)` +
      (inheritedReadOnly() ? ", and this request comes from a read-only helper." : "."),
    );
  }

  // Guard 1: depth travels through env (works when the agent passes its env on to the MCP servers it starts).
  if (depth >= config.maxDepth) {
    throw new HubRefusal(
      `Refused: this request is already ${depth} hub hops deep (maxDepth ${config.maxDepth}). Answer it yourself instead of delegating again.`,
    );
  }
  if (api && sessionId) throw new HubRefusal("Gemini uses automatic in-memory MCP conversations only.");
  if (!api && !commandExists(agent.command)) {
    throw new HubRefusal(`"${agent.command}" is not on PATH, so ${agent.title || agentName} cannot be called yet.`);
  }

  // Preamble, then the agent's own note (e.g. agy cannot get approvals), then the read-only note.
  const notes = [
    config.preamble?.replaceAll("{caller}", caller),
    agent.promptNote,
    readOnlyCall && !api ? config.readOnlyNote : undefined,
  ].filter(Boolean);
  const fullPrompt = notes.length ? `${notes.join(" ")}\n\n${prompt}` : prompt;
  // Use the canonical workspace for permission checks and locks, including Windows 8.3 aliases.
  let folder;
  try {
    folder = realpathSync.native(cwd || process.cwd());
  } catch {
    throw new HubRefusal(`The folder ${cwd || process.cwd()} does not exist. Pass an existing cwd.`);
  }
  const chosenModel = model || agent.model;
  const timeoutMs = (timeoutSec ?? config.defaultTimeoutSec) * 1000;
  const callId = randomUUID();
  const started = Date.now();

  // Guard 2: in-flight cap across every hub process on this machine. A call loop is a chain of
  // calls that are all running at once, so this bounds it even when the env depth gets lost.
  // Counting and registering happen under one lock, so simultaneous calls cannot both slip in.
  const slot = await takeSlot({
    lockDir: LOCK_DIR, slotDir: INFLIGHT_DIR, max: config.maxInFlight, callId,
    info: { caller, agent: agentName, depth, readOnly: readOnlyCall },
  });
  if (!slot.release) {
    throw new HubRefusal(
      `Refused: ${slot.running} hub calls are already running (maxInFlight ${config.maxInFlight}). Answer it yourself or try again later.`,
    );
  }

  let editLock, session, result, reply, worker, failure, refusal, pooled = false;
  try {
    session = openSession({
      policy: (api ? reader : agent.responseFormat) && config.sessions, scope, caller, agentName,
      cwd: folder, model: chosenModel, fresh, sessionId, readOnly: readOnlyCall,
    });
    // Persistent workers only for tracked conversations in an MCP server that opted in. The standalone
    // CLI, explicit session ids and parallel scratch sessions (no slot) stay one-shot.
    pooled = Boolean(!api && pool && session.slot && agent.responseFormat);

    // Guard 3: one editing helper per folder tree, so two agents never overwrite each other's work.
    if (!readOnlyCall && config.editLocks !== false) {
      editLock = await takeEditLock({
        lockDir: LOCK_DIR, folder, info: { caller, agent: agentName, callId },
        inheritedTokens: inheritedTokens(),
        token: pooled ? createHash("sha256").update(WORKER_TOKEN_SECRET + session.slot).digest("hex") : undefined,
      });
      if (!editLock.release) {
        session.abandon();
        const h = editLock.holder;
        throw new HubRefusal(
          `Refused: ${h.agent} (asked by ${h.caller}) has been editing ${h.folder} since ${h.since}. ` +
          "Two agents editing the same files would overwrite each other's work. Wait for that call to finish, " +
          "pass read_only for questions and reviews, or give a different cwd.",
        );
      }
    }

    const env = !api && hubEnv({
      AGENT_HUB_DEPTH: String(depth + 1),
      AGENT_HUB_PARENT_CALL: callId,
      AGENT_HUB_SCOPE: session.scope,
      AGENT_HUB_READ_ONLY: readOnlyCall ? "1" : "",
      // Lets helpers this call starts edit inside the folders held by this call and the calls above
      // it, which are all waiting on them. Read-only calls hold nothing and pass nothing on.
      AGENT_HUB_EDIT_TOKEN: readOnlyCall ? "" : [...inheritedTokens(), editLock?.token].filter(Boolean).join(","),
    });

    let args;
    if (!api && !pooled) {
      args = buildArgs(agent, fullPrompt, session.id, chosenModel, readOnlyCall);
      const length = [agent.command, ...args].reduce((n, a) => n + a.length * 2 + 3, 0); // worst-case cmd escaping
      if (agent.promptVia === "arg" && process.platform === "win32" && length > WINDOWS_CMD_LIMIT) {
        session.abandon();
        throw new HubRefusal(
          `The prompt is ${fullPrompt.length} characters, too long for a Windows command line. Set promptVia to "stdin" or "stdin-json" for ${agentName}, or shorten it.`,
        );
      }
    }

    try {
      if (api) {
        reply = await (reader ?? new GeminiReader()).run({
          cwd: folder, prompt: fullPrompt, model: chosenModel, session,
          monthlyUsd: agent.monthlyUsd, timeoutMs, idleMinutes: config.sessions?.idleMinutes ?? 20,
        });
      } else if (pooled) {
        try {
          const out = await pool.run({
            agent: { ...agent, name: agentName }, cwd: folder, model: chosenModel, sessionId: session.id,
            readOnly: readOnlyCall, scope: session.slot, env, prompt: fullPrompt, timeoutMs, activity,
          });
          worker = { pid: out.pid, reused: out.reused };
          reply = { id: out.id, text: out.text };
        } catch (err) {
          worker = { pid: err?.pid, reused: err?.reused };
          throw err;
        }
      } else {
        result = await run(agent.command, args, {
          cwd: folder, stdin: stdinFor(agent, fullPrompt), timeoutMs, env, activity,
        });
        if (!result.timedOut && result.exitCode === 0) {
          reply = readReply(agent.responseFormat, result.stdout);
        }
      }
    } catch (err) {
      failure = err;
    } finally {
      // A failed turn clears the pointer, so the prompt is never replayed automatically.
      session.finish(reply?.id, reply && { contextTokens: reply.contextTokens, chars: fullPrompt.length + reply.text.length + (reply.toolChars ?? 0) });
    }
  } catch (err) {
    if (err instanceof HubRefusal) refusal = err;
    else failure = err;
  } finally {
    editLock?.release?.();
    slot.release();
    logCall({
      id: callId,
      at: new Date(started).toISOString(),
      caller,
      agent: agentName,
      depth,
      cwd: folder,
      readOnly: readOnlyCall,
      ms: Date.now() - started,
      exitCode: result ? result.exitCode : null,
      timedOut: result ? result.timedOut : Boolean(failure?.timedOut),
      ...(api ? {} : { prompt: prompt.slice(0, 500) }),
      resumed: Boolean(session?.id),
      outputChars: result ? result.stdout.length : reply?.text.length ?? 0,
      ...(pooled ? { worker: worker?.pid ?? null, reused: worker?.reused ?? false } : {}),
      ...(refusal ? { refused: refusal.message.slice(0, 300) } : {}),
      ...(failure ? { failed: true, error: String(failure?.message ?? failure).slice(0, 300) } : {}),
    });
  }

  if (refusal) throw refusal;
  if (failure) throw new Error(`${agentName} ${failure?.message ?? failure}`);
  if (result?.timedOut) throw new Error(`${agentName} timed out after ${timeoutMs / 1000}s.\n${tail(result.stderr)}`);
  if (result && result.exitCode !== 0) {
    throw new Error(`${agentName} exited with code ${result.exitCode}.\n${tail(result.stderr) || tail(result.stdout)}`);
  }
  return truncate(reply.text.trim(), config.maxOutputChars);
}

export function buildArgs(agent, prompt, sessionId, model, readOnly = false) {
  const hub = (a) => a.replaceAll("{hubRoot}", HUB_ROOT);
  const out = [];
  for (const arg of agent.args || []) {
    if (arg === "{session}") {
      if (sessionId) out.push(...(agent.sessionArgs || []).map((a) => a.replaceAll("{sessionId}", sessionId)));
    } else if (arg === "{model}") {
      if (model) out.push(...(agent.modelArgs || []).map((a) => a.replaceAll("{model}", model)));
    } else if (arg === "{mode}") {
      out.push(...(agent.modeArgs?.[readOnly ? "read" : "edit"] || []).map(hub));
    } else if (arg === "{prompt}") {
      out.push(prompt);
    } else {
      out.push(hub(arg));
    }
  }
  return out;
}

/** What to write to the helper's stdin: the prompt, one JSON message holding it, or nothing. */
export function stdinFor(agent, prompt) {
  if (agent.promptVia === "stdin") return prompt;
  if (agent.promptVia === "stdin-json") {
    const fill = (v) => v === "{prompt}" ? prompt
      : Array.isArray(v) ? v.map(fill)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]))
      : v;
    return JSON.stringify(fill(agent.stdinJson ?? { prompt: "{prompt}" })) + "\n";
  }
  return null;
}

export function run(command, args, { cwd, stdin, timeoutMs, env, activity }) {
  return new Promise((resolvePromise, reject) => {
    // Its own process group outside Windows, so a timeout can stop everything it started.
    const child = spawn(command, args, {
      cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    trackChild(child); // killed with the hub on shutdown or Ctrl+C
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let closeTimer;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      if (error) reject(error);
      else resolvePromise(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // On Windows the child is usually cmd.exe running an npm shim: kill the whole tree, or the
      // agent itself keeps running (and editing) after the hub has reported the timeout.
      killTree(child);
      // A process that escaped the tree can keep our pipes open forever; stop waiting for it.
      closeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ stdout, stderr, exitCode: child.exitCode, timedOut: true });
      }, CLOSE_GRACE_MS);
    }, timeoutMs);

    const seen = () => { if (activity) activity.last = Date.now(); };
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; seen(); });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; seen(); });
    child.stdin.on("error", () => { /* EPIPE when the helper exits early; reported through close */ });
    child.on("error", (err) => finish(undefined, err));
    child.on("close", (exitCode) => finish({ stdout, stderr, exitCode, timedOut }));

    if (stdin != null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

// --- helpers ---

function logCall(entry) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, "calls.jsonl"), JSON.stringify(entry) + "\n");
  } catch {
    // logging must never break a call
  }
}

function tail(text, n = 2000) {
  const t = (text || "").trim();
  return t.length > n ? "…" + t.slice(-n) : t;
}

function truncate(text, n) {
  return text.length > n ? text.slice(0, n) + `\n\n[agent-hub: output cut at ${n} characters]` : text;
}
