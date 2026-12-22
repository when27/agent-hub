// Work queue runner: claims queued jobs for a named agent, always read-only, and keeps them in sync with
// cancellations and the runner's own stop. No request can choose permissions, a folder, an environment or skills.
import { askWithFallback } from "../fallback.js";
import { markedSections } from "../marked-sections.js";
import { FINISHED_STATES, sanitizeErrorText } from "./store.js";

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

const stoppedError = () => ({ code: "stopped", message: "The work queue runner stopped while this job was running." });
const cancelledError = () => ({ code: "cancelled", message: "The work job was cancelled while it was running." });

function runnerPrompt(job) {
  const source = String(job.source ?? "unknown").replace(CONTROL_CHARS, " ").trim() || "unknown";
  const task = typeof job.task === "string" ? job.task : String(job.task ?? "");
  return `This request came from another program (${source}) through the hub's work queue.\n\n`
    + markedSections([["task", task]]);
}

function normalizeAskError(err) {
  const raw = err?.code;
  const code = typeof raw === "string" && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(raw) ? raw : "failed";
  return { code, message: sanitizeErrorText(err?.message ?? err, "The agent failed without a message.") };
}

/**
 * Runs queued work with the configured agent through `ask` (askWithFallback in real use).
 * Returns { start(), poke(), stop() }; stop() resolves only after every running call has settled.
 */
export function createWorkRunner({
  queue,
  config,
  cwd,
  ask = askWithFallback,
  maxRunning = 2,
  onFinished,
  pollMs = 1000,
  log,
} = {}) {
  if (!queue || typeof queue.claimQueued !== "function") throw new TypeError("queue is required.");
  if (typeof ask !== "function") throw new TypeError("ask must be a function.");
  if (!Number.isInteger(maxRunning) || maxRunning < 1) throw new TypeError("maxRunning must be a positive whole number.");
  if (typeof pollMs !== "number" || !Number.isFinite(pollMs) || pollMs < 0) throw new TypeError("pollMs must be a number.");
  const folder = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
  const logLine = typeof log === "function" ? log : () => {};
  const waitMs = Math.max(1, pollMs);

  let started = false;
  let stopped = false;
  let timer = null;
  let currentTick = null;
  let wantTick = false;
  const running = new Map();
  const backoffUntil = new Map();

  function logError(err) {
    try {
      logLine(`work runner: ${sanitizeErrorText(err?.message ?? err, "unexpected error")}`);
    } catch { /* logging must never break the runner */ }
  }

  function notifyFinished(job) {
    if (typeof onFinished !== "function") return;
    try {
      const result = onFinished(job);
      if (result && typeof result.then === "function") {
        result.catch((err) => logError(err));
      }
    } catch (err) {
      logError(err);
    }
  }

  async function finishStopped(job) {
    let finalJob;
    try {
      finalJob = await queue.complete(job.id, { error: stoppedError() });
    } catch (err) {
      logError(err);
    }
    if (finalJob) notifyFinished(finalJob);
  }

  function launch(job) {
    const controller = new AbortController();
    const entry = { controller, done: null };
    running.set(job.id, entry);
    const options = {
      prompt: runnerPrompt(job),
      cwd: folder,
      model: job.model,
      effort: job.effort,
      alibaba: job.alibaba,
      role: job.role,
      timeoutSec: job.timeoutSec,
      readOnly: true,
      fresh: true,
      signal: controller.signal,
      origin: { harness: "terminal" },
      activity: {},
    };
    entry.done = (async () => {
      let answer;
      let error;
      let busy = false;
      try {
        try {
          const value = await ask(config, job.agent, options);
          answer = typeof value === "string" ? value : String(value ?? "");
        } catch (err) {
          if (stopped) error = stoppedError();
          else if (controller.signal.aborted) error = cancelledError();
          else if (err?.code === "busy") busy = true;
          else error = normalizeAskError(err);
        }
        if (busy) {
          backoffUntil.set(job.id, performance.now() + waitMs);
          try {
            const updated = await queue.requeue(job.id);
            if (updated && FINISHED_STATES.includes(updated.state)) notifyFinished(updated);
          } catch (err) {
            logError(err);
          }
          return;
        }
        if (stopped) error = stoppedError();
        let finalJob;
        try {
          finalJob = await queue.complete(job.id, error ? { error } : { answer });
        } catch (err) {
          logError(err);
        }
        if (finalJob) notifyFinished(finalJob);
      } finally {
        running.delete(job.id);
        if (!stopped && started) poke();
      }
    })();
  }

  async function checkRunning() {
    for (const [id, entry] of [...running]) {
      if (entry.controller.signal.aborted) continue;
      let job;
      try {
        job = queue.get(id);
      } catch (err) {
        logError(err);
        continue;
      }
      if (!job || job.state !== "running") entry.controller.abort();
    }
  }

  async function pump() {
    while (!stopped && running.size < maxRunning) {
      let job;
      try {
        job = await queue.claimQueued();
      } catch (err) {
        logError(err);
        break;
      }
      if (!job) break;
      if (stopped) {
        await finishStopped(job);
        break;
      }
      const until = backoffUntil.get(job.id);
      if (until !== undefined && performance.now() < until) {
        try {
          await queue.requeue(job.id);
        } catch (err) {
          logError(err);
        }
        break; // do not spin on the same oldest queued job within one tick
      }
      backoffUntil.delete(job.id);
      launch(job);
    }
    await checkRunning();
  }

  function schedulePoll() {
    if (stopped || !started || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, waitMs);
    timer.unref?.();
  }

  function tick() {
    if (stopped || !started) return Promise.resolve();
    if (currentTick) {
      wantTick = true;
      return currentTick;
    }
    currentTick = (async () => {
      try {
        await pump();
      } catch (err) {
        logError(err);
      } finally {
        currentTick = null;
        if (!stopped && started) {
          if (wantTick) {
            wantTick = false;
            void tick();
          } else {
            schedulePoll();
          }
        }
      }
    })();
    return currentTick;
  }

  function start() {
    if (started || stopped) return;
    started = true;
    void tick();
  }

  function poke() {
    if (stopped || !started) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (currentTick) {
      wantTick = true;
      return;
    }
    void tick();
  }

  async function stop() {
    stopped = true;
    started = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const entry of running.values()) {
      try { entry.controller.abort(); } catch { /* already aborted */ }
    }
    for (;;) {
      const pending = [];
      if (currentTick) pending.push(currentTick);
      for (const entry of running.values()) if (entry.done) pending.push(entry.done);
      if (!pending.length) break;
      await Promise.allSettled(pending);
      if (!currentTick && running.size === 0) break;
    }
  }

  return { start, poke, stop };
}
