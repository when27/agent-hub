// Counts the tokens one helper call used, from the events the helper prints. Only numbers are kept.
//
// Every agent reports something else, so all are brought into one shape without overlap:
//   newInput   input that was not read from a cache
//   cached     input read from a cache
//   generated  output, including reasoning
// The total of a conversation counts only when the conversation is new, because a resumed one brings the tokens of
// earlier calls with it. DeepSeek's ACP worker only says how full its context is, so it has no count.

import { validateUsageMetadata } from "../gemini-budget.js";
import { normalizeKind } from "./tool-counter.js";

// Every model request leaves one short key, so a real call stays far below both limits.
export const TOKEN_COUNTER_LIMITS = Object.freeze({ keys: 50_000, keyChars: 300 });

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

const mapParts = (valueOf) => ({ newInput: valueOf("newInput"), cached: valueOf("cached"), generated: valueOf("generated") });

/** The parts as one record, or undefined when a number is missing or odd. The cache parts may be missing. */
function usage({ input, cached, cacheWrite, output }) {
  const parts = [input, cached ?? 0, cacheWrite ?? 0, output];
  if (!parts.every(isCount)) return undefined;
  return { newInput: parts[0] + parts[2], cached: parts[1], generated: parts[3] };
}

/** The same for agents whose input already includes what came from the cache. */
function usageWithCacheInside({ input, cached, output }) {
  if (!isCount(input) || !isCount(cached ?? 0)) return undefined; // subtracting would turn text into a number
  return usage({ input: input - (cached ?? 0), cached, output });
}

const fromClaude = (u) => usage({
  input: u.input_tokens, cached: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, output: u.output_tokens,
});
/** What all models used, with the subagents, since Claude started: a running total, also over several turns. */
function fromClaudeModels(models) {
  const all = isObject(models) ? Object.values(models).map((u) => isObject(u) ? usage({
    input: u.inputTokens, cached: u.cacheReadInputTokens, cacheWrite: u.cacheCreationInputTokens, output: u.outputTokens,
  }) : undefined) : [];
  if (!all.length || !all.every(Boolean)) return undefined;
  return mapParts((name) => all.reduce((sum, used) => sum + used[name], 0));
}
const fromCodexExec = (u) => usageWithCacheInside({ input: u.input_tokens, cached: u.cached_input_tokens, output: u.output_tokens });
const fromCodexServer = (u) => usageWithCacheInside({ input: u.inputTokens, cached: u.cachedInputTokens, output: u.outputTokens });
const fromAntigravity = (u) => usage({ input: u.input_tokens, cached: u.cache_read_tokens, output: u.output_tokens });
const fromDsh = (u) => usage({ input: u.inputTokens, cached: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens, output: u.outputTokens });
function fromGemini(u) {
  const valid = validateUsageMetadata(u);
  return valid && usageWithCacheInside({
    input: Number(valid.inputTokens), cached: u.cachedContentTokenCount, output: Number(valid.outputTokens),
  });
}

/** One counter per call. */
export function createTokenCounter() {
  let sum; // of the requests or turns seen so far
  let conversation; // the newest total of the whole conversation
  let claudeTotal, claudeBefore; // running totals of the Claude process: the newest, and the one before this call
  let isOverLimit = false;
  const seen = new Set();

  const isNew = (key) => {
    if (seen.has(key)) return false;
    if (seen.size >= TOKEN_COUNTER_LIMITS.keys || key.length > TOKEN_COUNTER_LIMITS.keyChars) {
      isOverLimit = true;
      return false;
    }
    seen.add(key);
    return true;
  };

  /** Adds one report. With an `id`, a repeat of the same report is not added again. */
  const add = (used, name, id) => {
    if (!used || (id !== undefined && !isNew(`${name}:${id}`))) return;
    sum = mapParts((name) => (sum?.[name] ?? 0) + used[name]);
  };

  const observeClaude = (event) => {
    if (isObject(event.usage)) add(fromClaude(event.usage), "result", event.uuid);
    if (!claudeTotal) claudeBefore = fromClaudeModels(event.modelUsageBefore);
    claudeTotal = fromClaudeModels(event.modelUsage);
  };

  /**
   * This call's part of the running total, or undefined when it does not fit: a resumed conversation can bring its
   * earlier turns into the total, and a cleared or crashed one starts it again.
   */
  const claudeWithSubagents = (isResumed) => {
    if (!claudeTotal || (isResumed && !claudeBefore)) return undefined;
    const used = mapParts((name) => claudeTotal[name] - (claudeBefore?.[name] ?? 0));
    return Object.keys(used).every((name) => used[name] >= (sum?.[name] ?? 0)) ? used : undefined;
  };

  const observeCodex = (event) => {
    if (event.type === "token_count" && isObject(event.info?.last_token_usage)) {
      add(fromCodexExec(event.info.last_token_usage), "total", event.info.total_token_usage?.total_tokens);
    }
    if (event.type === "turn.completed" && isObject(event.usage)) conversation = fromCodexExec(event.usage);
    const { threadId, turnId, turn, tokenUsage } = isObject(event.params) ? event.params : {};
    if (event.method === "turn/started") isNew(`turn:${threadId}:${turn?.id}`);
    // Resuming a thread repeats the last numbers of its earlier turn, before a turn of this call starts.
    if (event.method === "thread/tokenUsage/updated" && isObject(tokenUsage?.last) && seen.has(`turn:${threadId}:${turnId}`)) {
      add(fromCodexServer(tokenUsage.last), `total:${threadId}`, tokenUsage.total?.totalTokens);
    }
  };

  const observeAntigravity = (event) => {
    const step = event.step_update;
    if (event.event === "step_update" && step?.state === "DONE" && isObject(step.usage)) {
      add(fromAntigravity(step.usage), "step", step.step_index);
    }
    if (event.event === "result" && isObject(event.result?.usage)) conversation = fromAntigravity(event.result.usage);
  };

  return {
    /** `kind` is the agent's response format or worker kind, or "gemini" with the usageMetadata of one API answer. */
    observe(kind, event) {
      if (!isObject(event)) return;
      if (kind === "gemini") return add(fromGemini(event));
      const agent = normalizeKind(kind);
      if (agent === "codex") observeCodex(event);
      else if (agent === "antigravity") observeAntigravity(event);
      else if (agent === "claude" && event.type === "result") observeClaude(event);
      else if (agent === "deepseek" && event.type === "status" && event.phase === "step_end" && isObject(event.usage)) add(fromDsh(event.usage));
    },
    /** { newInput, cached, generated } so far, or undefined when the agent did not say what this call used. */
    snapshot({ isResumed = false } = {}) {
      const used = claudeWithSubagents(isResumed) ?? sum ?? (isResumed ? undefined : conversation);
      return isOverLimit || !used ? undefined : { ...used };
    },
  };
}
