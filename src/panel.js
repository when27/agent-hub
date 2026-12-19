// Ask several agents the same question at once, read-only, and collect their answers side by side.
// Each member is an ordinary read-only askAgent call, so every guard (depth, in-flight cap, read-only
// inheritance, logging) applies to it unchanged.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { callableAgents, currentDepth } from "./config.js";
import { HubRefusal, askAgent, helperSkillsPrompt, supportsReadOnly } from "./runner.js";

const BUSY_RETRY_MS = 5000;

/**
 * Who sits on the panel. Without a list: every callable subscription agent that has a read-only mode.
 * The Gemini reader bills the API per call, so it joins only when named. Named agents that cannot
 * take part come back with a `problem` instead of being dropped silently.
 */
export function panelMembers(config, caller, requested) {
  const callable = new Map(callableAgents(config, caller));
  if (!requested?.length) {
    return [...callable]
      .filter(([, agent]) => agent.provider !== "gemini" && agent.defaultPanel !== false && supportsReadOnly(agent))
      .map(([name]) => ({ name }));
  }
  return [...new Set(requested)].map((name) => {
    const agent = config.agents[name];
    const problem = !agent ? "unknown agent"
      : name === caller ? "that is you"
      : !callable.has(name) ? "disabled in agents.config.json"
      : !supportsReadOnly(agent) ? "has no read-only mode"
      : undefined;
    return problem ? { name, problem } : { name };
  });
}

/**
 * Run the panel. Resolves one entry per member: { name, answer } or { name, error, refused }, with
 * `ms`. `activity.members[name]` is each member's activity object, for progress reports, and
 * `onAnswer(entry)` fires as each member finishes.
 */
export async function askPanel(config, {
  prompt, agents, skills, cwd, scope, fresh, timeoutSec, pool, reader, caller, activity = {}, onAnswer, signal, ask = askAgent,
  role, origin,
} = {}) {
  // A helper the hub started could otherwise fan out into panels of panels, each waiting for slots
  // its parents hold.
  if (currentDepth() > 0) throw new HubRefusal("Panels can only be started directly, not by a helper the hub started.");
  const members = panelMembers(config, caller, agents);
  const results = members.map((m) => (m.problem ? { name: m.name, error: m.problem, refused: true } : { name: m.name }));
  const queue = results.filter((r) => !r.error);
  if (!queue.length) {
    throw new HubRefusal(
      members.length ? `No panel member can answer: ${results.map((r) => `${r.name} (${r.error})`).join(", ")}.`
        : "No other agent with a read-only mode is available for a panel.",
    );
  }
  // Validate before starting any member, especially a paid reader in a mixed panel.
  const acceptsSkills = name => config.agents[name].provider !== "gemini";
  if (skills?.length) {
    if (!config.includeSharedSkills) throw new HubRefusal("Shared skills are disabled in the hub configuration.");
    if (!queue.some(r => acceptsSkills(r.name))) throw new HubRefusal("The Gemini API reader does not accept skills; it gets the core rules only.");
  }
  // Build every member's skills note once now (members are read-only), so a bad helperSkills
  // floor, unknown pick or broken catalog fails here, not after the paid reader has run.
  for (const api of new Set(queue.map(r => !acceptsSkills(r.name)))) {
    helperSkillsPrompt(config, { api, readOnly: true, skills });
  }
  activity.members = {};
  for (const r of queue) activity.members[r.name] = r.activity = {};
  const panel = randomUUID();

  // Run up to the in-flight cap at once. Other hubs may hold slots too: a member refused only because
  // the machine is busy waits and tries again, within its own time budget.
  const wanted = Number(config.panel?.concurrency ?? config.maxInFlight ?? 3);
  const limit = Math.max(1, Math.min(Number.isFinite(wanted) ? Math.floor(wanted) : 3, queue.length));
  const budgetMs = (timeoutSec ?? config.defaultTimeoutSec ?? 600) * 1000;
  const runOne = async (r) => {
    const started = Date.now();
    r.activity.started = started;
    for (;;) {
      try {
        // Time spent waiting for a slot comes out of the member's budget.
        const leftSec = Math.max(1, Math.ceil((budgetMs - (Date.now() - started)) / 1000));
        r.answer = await ask(config, r.name, {
          ...(acceptsSkills(r.name) && { skills }),
          prompt, cwd, scope, fresh, timeoutSec: leftSec, pool, reader, readOnly: true, activity: r.activity, signal, panel,
          role, origin,
        });
        break;
      } catch (err) {
        if (err?.code === "busy" && !signal?.aborted && Date.now() - started + BUSY_RETRY_MS < budgetMs) {
          r.activity.doing = "waiting for a free slot";
          try { await sleep(BUSY_RETRY_MS, undefined, { signal }); } catch { /* cancelled; the next try says so */ }
          delete r.activity.doing;
          continue;
        }
        r.error = err?.message ?? String(err);
        r.refused = err instanceof HubRefusal;
        break;
      }
    }
    r.ms = Date.now() - started;
    r.activity.finished = true;
    r.activity.failed = r.answer === undefined;
    delete r.activity;
    onAnswer?.(r);
  };
  const pending = [...queue];
  await Promise.all(Array.from({ length: limit }, async () => {
    while (pending.length) {
      const next = pending.shift();
      if (signal?.aborted) {
        // Cancelled or shutting down: members not started yet never start.
        Object.assign(next, { error: "cancelled before it started", refused: true });
        next.activity.finished = next.activity.failed = true;
        delete next.activity;
        continue;
      }
      await runOne(next);
    }
  }));
  return results;
}

/** One readable document: a section per member, answers first, then anyone who could not answer. */
export function formatPanel(results) {
  const ordered = [...results.filter((r) => r.answer !== undefined), ...results.filter((r) => r.answer === undefined)];
  const answered = ordered.filter((r) => r.answer !== undefined).length;
  const sections = ordered.map((r) => {
    const time = r.ms !== undefined ? ` (${Math.round(r.ms / 1000)}s)` : "";
    const body = r.answer !== undefined ? (r.answer.trim() || "(empty answer)") : `No answer: ${r.error}`;
    return `## ${r.name}${time}\n\n${body}`;
  });
  return [`Panel: ${answered} of ${results.length} answered.`, ...sections].join("\n\n---\n\n");
}
