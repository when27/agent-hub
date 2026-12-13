// Runs one agent CLI for one prompt, with the loop guards and a call log.
import { openSession, readReply } from "./sessions.js";
import { spawn } from "cross-spawn";
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { HUB_ROOT, commandExists, currentCaller, currentDepth, hubEnv } from "./config.js";

const LOG_DIR = join(HUB_ROOT, "logs");
const INFLIGHT_DIR = join(HUB_ROOT, "run");

export class HubRefusal extends Error {}

/**
 * Ask `agentName` the prompt and resolve with its answer.
 * Throws HubRefusal when a guard says no, and Error when the CLI fails.
 */
export async function askAgent(config, agentName, { prompt, cwd, sessionId, fresh, scope, model, timeoutSec } = {}) {
  const agent = config.agents[agentName];
  const caller = currentCaller();
  const depth = currentDepth();

  if (!agent) throw new HubRefusal(`Unknown agent "${agentName}".`);
  if (!agent.enabled) throw new HubRefusal(`${agent.title || agentName} is disabled in agents.config.json.`);
  if (agentName === caller) throw new HubRefusal(`${agentName} cannot call itself through the hub.`);
  if (!prompt || !prompt.trim()) throw new HubRefusal("The prompt is empty.");

  // Guard 1: depth travels through env (works when the agent passes its env on to the MCP servers it starts).
  if (depth >= config.maxDepth) {
    throw new HubRefusal(
      `Refused: this request is already ${depth} hub hops deep (maxDepth ${config.maxDepth}). Answer it yourself instead of delegating again.`,
    );
  }
  // Guard 2: in-flight cap across every hub process on this machine. A call loop is a chain of
  // calls that are all running at once, so this bounds it even when the env depth gets lost.
  const inFlight = countInFlight();
  if (inFlight >= config.maxInFlight) {
    throw new HubRefusal(
      `Refused: ${inFlight} hub calls are already running (maxInFlight ${config.maxInFlight}). Answer it yourself or try again later.`,
    );
  }
  if (!commandExists(agent.command)) {
    throw new HubRefusal(`"${agent.command}" is not on PATH, so ${agent.title || agentName} cannot be called yet.`);
  }

  const fullPrompt = config.preamble
    ? `${config.preamble.replaceAll("{caller}", caller)}\n\n${prompt}`
    : prompt;
  if (fresh && sessionId) throw new HubRefusal("Choose either fresh or session_id.");
  const session = openSession({
    policy: agent.responseFormat && config.sessions, scope, caller, agentName,
    cwd: cwd || process.cwd(), model: model || agent.model, fresh, sessionId,
  });
  const args = buildArgs(agent, fullPrompt, session.id, model || agent.model);
  const timeoutMs = (timeoutSec ?? config.defaultTimeoutSec) * 1000;
  const callId = randomUUID();
  const started = Date.now();

  let result, reply, releaseSlot;
  try {
    releaseSlot = takeSlot(callId, { caller, agent: agentName, depth });
    result = await run(agent.command, args, {
      cwd: cwd || process.cwd(),
      stdin: agent.promptVia === "stdin" ? fullPrompt : null,
      timeoutMs,
      env: hubEnv({ AGENT_HUB_DEPTH: String(depth + 1), AGENT_HUB_PARENT_CALL: callId, AGENT_HUB_SCOPE: session.scope }),
    });
    if (!result.timedOut && result.exitCode === 0) {
      reply = readReply(agent.responseFormat, result.stdout);
    }
  } finally {
    releaseSlot?.();
    session.finish(reply?.id);
  }

  logCall({
    id: callId,
    at: new Date(started).toISOString(),
    caller,
    agent: agentName,
    depth,
    cwd: cwd || process.cwd(),
    ms: Date.now() - started,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    prompt: prompt.slice(0, 500),
    resumed: Boolean(session.id),
    outputChars: result.stdout.length,
  });

  if (result.timedOut) throw new Error(`${agentName} timed out after ${timeoutMs / 1000}s.\n${tail(result.stderr)}`);
  if (result.exitCode !== 0) {
    throw new Error(`${agentName} exited with code ${result.exitCode}.\n${tail(result.stderr) || tail(result.stdout)}`);
  }
  return truncate(reply.text.trim(), config.maxOutputChars);
}

function buildArgs(agent, prompt, sessionId, model) {
  const out = [];
  for (const arg of agent.args || []) {
    if (arg === "{session}") {
      if (sessionId) out.push(...(agent.sessionArgs || []).map((a) => a.replaceAll("{sessionId}", sessionId)));
    } else if (arg === "{model}") {
      if (model) out.push(...(agent.modelArgs || []).map((a) => a.replaceAll("{model}", model)));
    } else if (arg === "{prompt}") {
      out.push(prompt);
    } else {
      out.push(arg.replaceAll("{hubRoot}", HUB_ROOT));
    }
  }
  return out;
}

function run(command, args, { cwd, stdin, timeoutMs, env }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode, timedOut });
    });

    if (stdin != null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

// --- in-flight slots: one file per running call, named after the hub process that owns it ---

function countInFlight() {
  mkdirSync(INFLIGHT_DIR, { recursive: true });
  let count = 0;
  for (const file of readdirSync(INFLIGHT_DIR)) {
    const pid = Number.parseInt(file.split("-")[0], 10);
    if (isAlive(pid)) count++;
    else rmSync(join(INFLIGHT_DIR, file), { force: true }); // left behind by a hub that crashed
  }
  return count;
}

function takeSlot(callId, info) {
  mkdirSync(INFLIGHT_DIR, { recursive: true });
  const file = join(INFLIGHT_DIR, `${process.pid}-${callId}.json`);
  writeFileSync(file, JSON.stringify({ ...info, since: new Date().toISOString() }));
  return () => rmSync(file, { force: true });
}

function isAlive(pid) {
  if (!Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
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
