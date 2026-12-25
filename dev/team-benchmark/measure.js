// Reads the logs of one benchmark run and compares runs. Nothing here starts a program or writes a file.
import { tokenCost } from "../../bin/benchmark-tasks.js";

export const WAYS = Object.freeze(["today", "chain"]);

function jsonLines(text) {
  return text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" ? [value] : [];
    } catch {
      return []; // an empty line, or one cut off when the program was stopped
    }
  });
}

const noTokens = () => ({ newInput: 0, cached: 0, generated: 0 });

function addTokens(sum, tokens) {
  for (const key of Object.keys(sum)) sum[key] += tokens[key];
  return sum;
}

/** Weighted use: new input 1, cached input 0.1, output 4. */
export function weigh({ newInput, cached, generated }) {
  return Math.round(tokenCost({ inputTokens: newInput, cachedTokens: cached, outputTokens: generated }));
}

function fromUsage(usage) {
  return {
    newInput: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    cached: usage.cache_read_input_tokens ?? 0,
    generated: usage.output_tokens ?? 0,
  };
}

/** What the architect's chat did, from Claude Code's `stream-json` output. `isComplete` is false when it was stopped before its end. */
export function readChat(text) {
  const events = jsonLines(text);
  const tools = {};
  const perMessage = new Map();
  let limits = {};
  for (const event of events) {
    if (event.type === "rate_limit_event") limits = event.rate_limit_info?.unifiedWindows ?? limits;
    if (event.type !== "assistant" || !event.message) continue;
    if (event.message.usage) perMessage.set(event.message.id, fromUsage(event.message.usage));
    for (const block of event.message.content ?? []) {
      if (block.type !== "tool_use") continue;
      const name = block.input?.action && block.name.endsWith("__pipeline") ? `${block.name} ${block.input.action}` : block.name;
      tools[name] = (tools[name] ?? 0) + 1;
    }
  }
  // Every turn after a background task ends with a result of its own, and each counts from the start of the chat.
  const result = events.findLast((event) => event.type === "result");
  const models = Object.values(result?.modelUsage ?? {});
  const tokens = models.length
    ? models.reduce((sum, model) => addTokens(sum, {
      newInput: (model.inputTokens ?? 0) + (model.cacheCreationInputTokens ?? 0), cached: model.cacheReadInputTokens ?? 0, generated: model.outputTokens ?? 0,
    }), noTokens())
    : [...perMessage.values()].reduce(addTokens, noTokens());
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  return {
    isComplete: Boolean(result) && result.is_error !== true, hasTokens: models.length > 0, tokens, turns: perMessage.size, tools,
    model: init?.model, answer: result?.result ?? "", denied: (result?.permission_denials ?? []).map((entry) => entry.tool_name),
    subagents: result?.subagent_stats?.spawned ?? 0, limits,
  };
}

/** The helper calls of a run from the hub's call log. */
export function readCalls(text) {
  const calls = jsonLines(text).map(({ at, agent, role, readOnly, effort, ms, exitCode, timedOut, failed, refused, cancelled, tokens }) => ({
    at, agent, role: role ?? (readOnly ? "reader" : "worker"), effort, ms, tokens, isRefused: Boolean(refused),
    isFailed: Boolean(timedOut || failed || refused || cancelled || exitCode),
  }));
  const byRole = {};
  for (const call of calls) byRole[call.role] = (byRole[call.role] ?? 0) + 1;
  return {
    calls, byRole, failed: calls.filter((call) => call.isFailed).length,
    withoutTokens: calls.filter((call) => !call.tokens && !call.isRefused).length, // a refused call never started an agent
    tokens: calls.filter((call) => call.tokens).reduce((sum, call) => addTokens(sum, call.tokens), noTokens()),
  };
}

/** Which tests of a TAP report failed, and how many ran. */
export function readTap(text) {
  const count = (name) => Number(text.match(new RegExp(`^# ${name} (\\d+)$`, "m"))?.[1] ?? 0);
  return {
    tests: count("tests"), passed: count("pass"),
    failed: [...text.matchAll(/^not ok \d+ - (.*)$/gm)].map((match) => match[1].trim()),
  };
}

export function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The numbers of one way over its runs. Usage is null as long as one call has no token numbers, bugs until every run was looked at. */
export function summarizeWay(runs) {
  const hasUsage = runs.every((run) => run.hasTokens);
  return {
    runs: runs.length, right: runs.filter((run) => run.isRight).length,
    bugs: runs.every((run) => Number.isInteger(run.bugs)) ? runs.reduce((sum, run) => sum + run.bugs, 0) : null,
    seconds: median(runs.map((run) => run.seconds)), architect: median(runs.map((run) => run.architect)),
    usage: hasUsage ? median(runs.map((run) => run.usage)) : null,
    calls: median(runs.map((run) => run.calls)),
  };
}

/** The limits from plans/3-comparison.md, fixed before the first run. `undefined` means that the numbers do not answer it. */
export function checkLimits(today, chain) {
  if (!chain.runs || chain.runs !== today.runs) return undefined;
  return {
    isRightOften: chain.right * 6 >= chain.runs * 5 && chain.right >= today.right,
    hasNoMoreBugs: today.bugs === null || chain.bugs === null ? undefined : chain.bugs <= today.bugs,
    savesTimeOrArchitect: chain.seconds <= today.seconds * 0.75 || chain.architect <= today.architect * 0.7,
    isAffordable: today.usage === null || chain.usage === null ? undefined : chain.usage <= today.usage * 2,
  };
}
