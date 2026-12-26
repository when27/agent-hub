// Runs the same question in several workspaces, each in its own folder and with its own settings.
import { HUB_ROOT } from "../config.js";
import { askWithFallback } from "../fallback.js";
import { markedSections } from "../marked-sections.js";
import { resolveWorkspace } from "./overlay.js";
import { readWorkspacesDetailed } from "./store.js";

function errorText(error) {
  return error?.message ?? String(error);
}

function runWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new Error("cancelled"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
  });
}

/**
 * Ask `agentName` the same question in each named workspace.
 * Returns one entry per asked name in that order: { name, path, answer } or { name, path, error }.
 * At most `parallel` calls run at once; one failure does not stop the others; abort stops all.
 */
export async function askWorkspaces(config, names, agentName, {
  prompt, readOnly = true, parallel = 3, ask = askWithFallback,
  stateDir = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, signal, onAnswer, ...options
} = {}) {
  const list = [];
  const seen = new Set();
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== "string" || seen.has(name)) continue;
    seen.add(name);
    list.push(name);
  }
  if (!list.length) return [];
  const state = readWorkspacesDetailed(stateDir, { cache: true });
  const brokenByName = new Map();
  for (const entry of state.broken) {
    if (typeof entry.name === "string" && !brokenByName.has(entry.name)) {
      brokenByName.set(entry.name, entry.reason);
    }
  }
  const results = list.map((name) => {
    if (state.fileProblem) return { name, path: undefined, error: state.fileProblem };
    if (brokenByName.has(name)) return { name, path: undefined, error: brokenByName.get(name) };
    if (!Object.hasOwn(state.workspaces, name)) {
      return { name, path: undefined, error: `Unknown workspace "${name}".` };
    }
    return { name, path: state.workspaces[name].path };
  });
  const configs = new Map();
  for (const [index, result] of results.entries()) {
    if (result.error !== undefined) continue;
    const resolved = resolveWorkspace(stateDir, config, result.path, { isEditing: !readOnly });
    if (resolved.problem) result.error = resolved.problem;
    else configs.set(index, resolved.config);
  }
  const queue = [...results.keys()].filter((index) => results[index].error === undefined);
  if (!queue.length) return results;
  const wanted = Number(parallel);
  const limit = Math.max(1, Math.min(Number.isFinite(wanted) ? Math.floor(wanted) : 3, queue.length));
  const pending = [...queue];
  await Promise.all(Array.from({ length: limit }, async () => {
    while (pending.length) {
      const index = pending.shift();
      const result = results[index];
      if (signal?.aborted) {
        result.error = "cancelled before it started";
        onAnswer?.(result);
        continue;
      }
      try {
        const answer = await runWithAbort(
          Promise.resolve(ask(configs.get(index), agentName, {
            ...options, prompt, cwd: result.path, readOnly, signal,
          })),
          signal,
        );
        result.answer = answer;
      } catch (error) {
        result.error = errorText(error);
      }
      onAnswer?.(result);
    }
  }));
  return results;
}

/** One document with a marked section per workspace, answers first, then anyone who could not answer. */
export function formatWorkspaceAnswers(results) {
  const list = Array.isArray(results) ? results : [];
  const ordered = [...list.filter((r) => r.answer !== undefined), ...list.filter((r) => r.answer === undefined)];
  const answered = ordered.filter((r) => r.answer !== undefined).length;
  const sections = ordered.map((r) => {
    const body = r.answer !== undefined
      ? (String(r.answer).trim() || "(empty answer)")
      : `No answer: ${r.error}`;
    const heading = `${r.name}${r.path ? ` (${r.path})` : ""}`;
    return [heading, body];
  });
  return `Workspaces: ${answered} of ${list.length} answered.\n\n${markedSections(sections)}`;
}
