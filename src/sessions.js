import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HUB_ROOT } from "./config.js";
import { agyProblem, agyTurnTracker } from "./protocols.js";

const directory = join(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, "logs", "sessions");
const validId = id => typeof id === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$/.test(id);
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;

// Defaults used when agents.config.json leaves a context setting out. 0 disables a limit.
export const CONTEXT_DEFAULTS = { maxContextTokens: 100000, fallbackTokenBudget: 50000, fallbackTokensPerCall: 2000 };
const CHARS_PER_TOKEN = 3; // Deliberately low, so the estimate errs towards rotating early.

// Size of the conversation as of the last model request, only from fields that report it directly.
// Aggregate usage (Claude's result.usage totals, agy's result usage, Codex's turn.completed usage)
// sums every request of the turn and counts cached prefixes again, so it is never treated as context size.
function contextSnapshot(event) {
  const last = event?.info?.last_token_usage ?? event?.last_token_usage;
  if (last) {
    // cached_input_tokens is part of input_tokens and reasoning tokens are part of output_tokens.
    const input = count(last.input_tokens), output = count(last.output_tokens);
    if (input !== undefined) return input + (output ?? 0);
  }
  return count(event?.context_tokens ?? event?.contextTokens);
}

// Claude reports each API request of the run in usage.iterations. The last one is the current
// context; its four fields are disjoint, so they are added once.
function claudeSnapshot(result) {
  const iterations = result.usage?.iterations;
  const last = Array.isArray(iterations) ? iterations.at(-1) : undefined;
  if (!last) return undefined;
  const parts = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"]
    .map(key => count(last[key])).filter(n => n !== undefined);
  return parts.length ? parts.reduce((a, b) => a + b, 0) : undefined;
}

// One JSON value per line. Lines that are not JSON (a warning a CLI printed to stdout) are skipped;
// each format still insists on its own final event, so a broken reply is still an error.
function jsonLines(stdout) {
  const events = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; } // not an event
    if (event && typeof event === "object" && !Array.isArray(event)) events.push(event);
  }
  return events;
}

// total_tokens can leave out cached input on resumed conversations. When cache_read_tokens is
// larger than input_tokens it cannot be part of the input, so add it once. Otherwise it may already
// be included, so it is not added.
function agyStepTokens(usage) {
  const total = count(usage?.total_tokens);
  if (total === undefined) return undefined;
  const input = count(usage.input_tokens), cached = count(usage.cache_read_tokens);
  return input !== undefined && cached !== undefined && cached > input ? total + cached : total;
}

// agy prints either one JSON result (--output-format json) or NDJSON events (stream-json).
function parseAgy(stdout) {
  let single;
  try { single = JSON.parse(stdout); } catch { /* NDJSON */ }
  if (single && typeof single === "object" && !single.event) return { result: single, contextTokens: contextSnapshot(single) };
  let result, contextTokens;
  const tracker = agyTurnTracker();
  for (const event of single ? [single] : jsonLines(stdout)) {
    const step = event.step_update;
    if (event.event === "step_update") tracker.step(step);
    if (event.event === "step_update" && step?.state === "DONE" && step.step_type === "agent_response") {
      contextTokens = agyStepTokens(step.usage) ?? contextTokens;
    }
    if (event.event === "result") result = event.result;
  }
  if (!result) throw new Error("Missing final reply from agy.");
  return { result, incomplete: tracker.problem(), contextTokens: contextTokens ?? contextSnapshot(result) };
}

// claude prints one JSON result (--output-format json) or NDJSON events ending in a result event
// (stream-json, which the hub uses so progress can say what it is doing).
function parseClaude(stdout) {
  let single;
  try { single = JSON.parse(stdout); } catch { /* NDJSON */ }
  if (single && typeof single === "object" && !Array.isArray(single)) return single;
  const events = Array.isArray(single) ? single : jsonLines(stdout);
  const result = events.filter((e) => e?.type === "result").pop();
  if (!result) throw new Error("Missing final reply from claude.");
  return result;
}

export function readReply(format, stdout) {
  if (!format) return { text: stdout };
  let id, text, contextTokens, toolChars = 0;
  if (format === "claude" || format === "agy") {
    const parsed = format === "agy" ? parseAgy(stdout) : { result: parseClaude(stdout) };
    const { result } = parsed;
    // agy's own explanation first, so its status and error text reach the caller.
    const problem = format === "agy" && (agyProblem(result) ?? parsed.incomplete);
    if (problem) throw new Error(problem);
    if (result.is_error || /^(error|fail)/i.test(result.status ?? "")) throw new Error("Helper reported an error.");
    if (format === "claude" && result.subtype && result.subtype !== "success") throw new Error(`claude ended with ${result.subtype}.`);
    id = result.session_id ?? result.conversation_id;
    text = result.result ?? result.response;
    contextTokens = format === "claude" ? claudeSnapshot(result) ?? contextSnapshot(result) : parsed.contextTokens;
  } else {
    const seen = new Set();
    let stepTokens, finalText, turnDone = false;
    for (const event of jsonLines(stdout)) {
      if (format === "dsh") {
        // Each step_end reports that step's request; the last one before final is the current size.
        if (event.type === "status" && event.phase === "step_end") stepTokens = count(event.usage?.totalTokens) ?? stepTokens;
        if (event.type === "final") {
          id = event.sessionId;
          text = event.text;
          contextTokens = stepTokens ?? contextSnapshot(event) ?? contextTokens;
        }
      }
      if (format === "codex") {
        const item = event.item;
        if (event.type === "thread.started") id = event.thread_id;
        // Commentary narrates the next step; the final answer wins when the CLI labels it.
        if (event.type === "item.completed" && item?.type === "agent_message") {
          text = item.text;
          if (item.phase === "final_answer") finalText = item.text;
        }
        if (event.type === "turn.completed") turnDone = true;
        if (event.type === "error") throw new Error(`Codex error: ${String(event.message ?? "unknown").slice(0, 300)}`);
        // Visible command output enters the context; count its length once per item for the estimate.
        if (event.type === "item.completed" && item?.type === "command_execution" &&
            typeof item.aggregated_output === "string" && !(item.id && seen.has(item.id))) {
          if (item.id) seen.add(item.id);
          toolChars += item.aggregated_output.length;
        }
        if (event.type === "token_count") contextTokens = contextSnapshot(event) ?? contextTokens;
        if (event.type === "turn.failed") throw new Error("Codex turn failed.");
      }
    }
    if (format === "codex") {
      // Without turn.completed the stream was cut short; its last message may be commentary.
      if (!turnDone) throw new Error("Codex did not finish its turn.");
      text = finalText ?? text;
    }
  }
  if (typeof text !== "string") throw new Error(`Missing final reply from ${format}.`);
  const reply = { id: validId(id) ? id : undefined, text };
  if (contextTokens !== undefined) reply.contextTokens = contextTokens;
  if (toolChars) reply.toolChars = toolChars;
  return reply;
}

function limits(policy) {
  const pick = key => count(policy[key]) ?? CONTEXT_DEFAULTS[key];
  return {
    maxContextTokens: pick("maxContextTokens"),
    fallbackTokenBudget: pick("fallbackTokenBudget"),
    fallbackTokensPerCall: pick("fallbackTokensPerCall"),
  };
}

// True while the saved conversation is still under the limit that applies to how it was measured.
function withinContext(saved, policy) {
  const { maxContextTokens, fallbackTokenBudget } = limits(policy);
  const limit = saved.measured ? maxContextTokens : fallbackTokenBudget;
  const tokens = count(saved.tokens) ?? 0;
  return !limit || tokens < limit;
}

// A real snapshot replaces the running total. Without one, add a conservative estimate of what this
// call appended, on top of the last known size, so nothing is counted twice.
export function nextContext(previous, { contextTokens, chars = 0 } = {}, policy = {}) {
  if (count(contextTokens) !== undefined) return { tokens: contextTokens, measured: true };
  const estimate = Math.ceil(chars / CHARS_PER_TOKEN) + limits(policy).fallbackTokensPerCall;
  return { tokens: (count(previous?.tokens) ?? 0) + estimate, measured: Boolean(previous?.measured) };
}

// Only one call at a time can borrow a conversation. Parallel calls get
// independent scratch sessions and cannot replace the main conversation.
// Read-only calls keep their own conversation, so a question never resumes (or, by failing, clears)
// the conversation an editing call is using, and never swaps out its warm worker. Each effort level
// is its own conversation too, like each model: Codex stores effort in the thread, so resuming a "high"
// thread without an effort would keep running at high instead of the user's default (verified live).
export function openSession({
  policy, caller, agentName, model, effort, endpoint, cwd, scope = process.env.AGENT_HUB_SCOPE || "cli",
  sessionId, fresh, readOnly = false, dir = directory, now = Date.now,
}) {
  const standalone = { id: sessionId, scope: randomUUID(), finish() {}, abandon() {} };
  if (sessionId || !policy || !policy.maxCalls) return standalone;
  const folder = resolve(cwd);
  const key = createHash("sha256").update(JSON.stringify([
    scope, caller, agentName, model, process.platform === "win32" ? folder.toLowerCase() : folder,
    ...(readOnly ? ["read-only"] : []),
    ...(effort ? ["effort", effort] : []), // absent when unset, so existing conversations keep their keys
    ...(endpoint ? ["endpoint", endpoint] : []), // absent for existing routes, so their conversations keep their keys
  ])).digest("hex");
  const file = join(dir, key + ".json");
  const lock = join(dir, key + ".lock");
  const start = now();
  const lifetime = policy.maxMinutes * 60000;
  mkdirSync(dir, { recursive: true });
  // Sweep expired metadata, including locks left by crashed processes.
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.(json|lock)$/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (start - statSync(path).mtimeMs > Math.max(lifetime, 7200000)) unlinkSync(path);
    } catch { /* Another process may have finished. */ }
  }
  try {
    writeFileSync(lock, "", { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") return standalone;
    throw error;
  }
  let previous;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (!fresh && validId(saved.id) && saved.calls < policy.maxCalls &&
        start - saved.updated < policy.idleMinutes * 60000 && start - saved.created < lifetime &&
        withinContext(saved, policy)) {
      previous = saved;
    }
  } catch { /* Missing or malformed metadata starts a new session. */ }
  const childScope = previous?.scope || randomUUID();
  let settled = false;
  return {
    id: previous?.id,
    scope: childScope,
    // Stable across rotation for this client/caller/agent/model/folder; only tracked sessions have one,
    // so explicit ids and parallel scratch sessions never get a persistent worker.
    slot: key,
    // usage: { contextTokens } when the helper reported a snapshot, and { chars } of prompt plus reply.
    finish(id, usage) {
      if (settled) return;
      settled = true;
      try {
        // Never replay a failed task automatically. It may already have edited files.
        if (!validId(id)) {
          try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
          return;
        }
        // A different id means the helper started a new conversation, so its size starts over.
        const base = previous?.id === id ? previous : undefined;
        writeFileSync(file, JSON.stringify({
          id, scope: childScope, created: previous?.created ?? start, updated: now(),
          calls: (previous?.calls ?? 0) + 1, ...nextContext(base, usage, policy),
        }), { mode: 0o600 });
      } catch {
        // Session bookkeeping must never turn an answered call into a failure.
      } finally {
        try { unlinkSync(lock); } catch { /* already gone, or held: the sweep clears an old lock */ }
      }
    },
    // The call never started (a guard refused it): give the conversation back untouched.
    // Safe to call after finish: it never removes a lock a later call has taken since.
    abandon() {
      if (settled) return;
      settled = true;
      try { unlinkSync(lock); } catch { /* already gone */ }
    },
  };
}
