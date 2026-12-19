// Background job registry and long-poll continuation for ask_* and ask_panel calls.
// Keeps long-running helpers alive across host MCP tool-call timeouts (e.g. Antigravity's 3-minute cap).
import { randomBytes } from "node:crypto";

export const DEFAULT_ANTIGRAVITY_YIELD_SEC = 150;
export const DEFAULT_WAIT_SEC = 120;
export const DEFAULT_ANTIGRAVITY_WAIT_SEC = 150;
export const MAX_ANTIGRAVITY_RPC_SEC = 165;

const DISABLED_YIELD = /^(?:0|off|false|none)$/i;

/**
 * Default auto-yield threshold in seconds for a caller, or null when auto-yield is off.
 * AGENT_HUB_YIELD_AFTER_SEC overrides the default (pass "0" or "off" to disable; decimals allowed for tests).
 */
export function defaultYieldAfterSec(caller, env = process.env) {
  const raw = env?.AGENT_HUB_YIELD_AFTER_SEC;
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (DISABLED_YIELD.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 3600) return parsed;
  }
  if (String(caller || "").trim().toLowerCase() === "antigravity") {
    return DEFAULT_ANTIGRAVITY_YIELD_SEC;
  }
  return null;
}

/** Default wait_sec for wait_jobs, staying safely inside Antigravity's 3-minute MCP RPC ceiling. */
export function defaultWaitSec(caller) {
  return String(caller || "").trim().toLowerCase() === "antigravity"
    ? DEFAULT_ANTIGRAVITY_WAIT_SEC
    : DEFAULT_WAIT_SEC;
}

/** Convert background / yieldAfterSec / defaultYieldSec into milliseconds (0 = immediate, null = sync). */
export function resolveYieldMs({ background = false, yieldAfterSec, defaultYieldSec, maxYieldSec = null } = {}) {
  if (background === true) return 0;
  const clamp = (sec) => (typeof maxYieldSec === "number" && Number.isFinite(maxYieldSec) && maxYieldSec > 0
    ? Math.min(sec, maxYieldSec)
    : sec);
  if (typeof yieldAfterSec === "number" && Number.isFinite(yieldAfterSec) && yieldAfterSec > 0) {
    return Math.round(clamp(yieldAfterSec) * 1000);
  }
  if (typeof defaultYieldSec === "number" && Number.isFinite(defaultYieldSec) && defaultYieldSec > 0) {
    return Math.round(clamp(defaultYieldSec) * 1000);
  }
  return null;
}

/** Clamp wait_sec to a host-safe maximum when applicable. */
export function resolveWaitMs({ waitSec, defaultSec, maxWaitSec = null } = {}) {
  const chosen = typeof waitSec === "number" && Number.isFinite(waitSec) && waitSec > 0 ? waitSec : defaultSec;
  const clamped = typeof maxWaitSec === "number" && Number.isFinite(maxWaitSec) && maxWaitSec > 0
    ? Math.min(chosen, maxWaitSec)
    : chosen;
  return Math.round(clamped * 1000);
}

function makeJobId(label) {
  const slug = String(label || "job")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20) || "job";
  return `job_${slug}_${randomBytes(4).toString("hex")}`;
}

function safeDescribe(fn) {
  if (typeof fn !== "function") return "";
  try {
    const value = fn();
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

/**
 * Wait for `promise` to settle, or stop waiting early if `waitMs` elapses or any abort signal fires.
 * Aborting the wait signals NEVER aborts the underlying jobs.
 */
function raceWait(promise, { waitMs, signals = [] }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const cleanups = [];
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      for (const off of cleanups) off();
      resolve();
    };
    for (const sig of signals) {
      if (!sig) continue;
      if (sig.aborted) return finish();
      sig.addEventListener("abort", finish, { once: true });
      cleanups.push(() => sig.removeEventListener("abort", finish));
    }
    if (Number.isFinite(waitMs) && waitMs > 0) {
      timer = setTimeout(finish, waitMs);
      timer.unref?.();
    }
    promise.then(finish, finish);
  });
}

/** Per-connection registry for backgrounded or auto-yielded helper and panel jobs. */
export function createJobRegistry({
  stoppingSignal,
  maxCompleted = 50,
  completedTtlMs = 30 * 60 * 1000,
  now = Date.now,
} = {}) {
  // Only yielded / backgrounded jobs live in `jobs`, so wait_jobs / cancel never interfere with foreground calls.
  const jobs = new Map();
  // Tracks all running jobs (foreground + background) so close() aborts everything on shutdown.
  const runningJobs = new Set();

  function elapsedSec(job) {
    const end = job.finishedAt ?? now();
    return Math.max(0, Math.round((end - job.startedAt) / 1000));
  }

  function snapshot(job) {
    return {
      id: job.id,
      label: job.label,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      elapsedSec: elapsedSec(job),
      delivered: job.delivered,
      statusText: job.status === "running" ? safeDescribe(job.describeStatus) : "",
      result: job.result,
    };
  }

  function prune() {
    const t = now();
    const completed = [];
    for (const job of jobs.values()) {
      if (job.status === "running") continue;
      if (job.finishedAt !== null && t - job.finishedAt > completedTtlMs) {
        jobs.delete(job.id);
      } else {
        completed.push(job);
      }
    }
    if (completed.length <= maxCompleted) return;
    // Evict already-delivered completed jobs first, then oldest finishedAt.
    completed.sort((a, b) => {
      if (a.delivered !== b.delivered) return a.delivered ? -1 : 1;
      return (a.finishedAt ?? 0) - (b.finishedAt ?? 0);
    });
    const excess = completed.length - maxCompleted;
    for (let i = 0; i < excess; i += 1) {
      jobs.delete(completed[i].id);
    }
  }

  function selectTargets(jobIds) {
    if (Array.isArray(jobIds) && jobIds.length > 0) {
      const seen = new Set();
      const targets = [];
      const missing = [];
      for (const rawId of jobIds) {
        const id = String(rawId || "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const job = jobs.get(id);
        if (job) targets.push(job);
        else missing.push(id);
      }
      return { targets, missing };
    }
    const targets = [];
    for (const job of jobs.values()) {
      if (job.status === "running" || !job.delivered) targets.push(job);
    }
    return { targets, missing: [] };
  }

  async function startAndAwait({ label, describeStatus, run, yieldMs = null, requestSignal } = {}) {
    prune();
    const controller = new AbortController();
    const job = {
      id: makeJobId(label),
      label: String(label || "helper"),
      status: "running",
      startedAt: now(),
      finishedAt: null,
      delivered: false,
      cancelRequested: false,
      result: null,
      describeStatus,
      controller,
      promise: null,
    };

    const requestCancel = () => {
      job.cancelRequested = true;
      controller.abort();
    };

    let onStop = null;
    if (stoppingSignal) {
      if (stoppingSignal.aborted) {
        requestCancel();
      } else {
        onStop = () => requestCancel();
        stoppingSignal.addEventListener("abort", onStop, { once: true });
      }
    }

    let onReqAbort = null;
    const detachRequest = () => {
      if (requestSignal && onReqAbort) {
        requestSignal.removeEventListener("abort", onReqAbort);
        onReqAbort = null;
      }
    };
    if (yieldMs !== 0 && requestSignal) {
      if (requestSignal.aborted) {
        requestCancel();
      } else {
        onReqAbort = () => requestCancel();
        requestSignal.addEventListener("abort", onReqAbort, { once: true });
      }
    }

    runningJobs.add(job);
    job.promise = Promise.resolve()
      .then(() => run(controller.signal))
      .then(
        (res) => {
          const isError = Boolean(res?.isError);
          const text = typeof res?.text === "string" ? res.text : String(res?.text ?? "");
          job.result = { isError, text };
          job.status = job.cancelRequested ? "cancelled" : (isError ? "error" : "done");
        },
        (err) => {
          const text = err?.message ? String(err.message) : String(err);
          job.result = { isError: true, text };
          job.status = (job.cancelRequested || err?.cancelled) ? "cancelled" : "error";
        },
      )
      .finally(() => {
        job.finishedAt = now();
        runningJobs.delete(job);
        if (stoppingSignal && onStop) {
          stoppingSignal.removeEventListener("abort", onStop);
          onStop = null;
        }
      });

    if (yieldMs === null) {
      try {
        await job.promise;
      } finally {
        detachRequest();
      }
      job.delivered = true;
      return { yielded: false, job: snapshot(job), result: job.result };
    }

    if (yieldMs === 0) {
      // Allow synchronous validation / HubRefusal errors to settle immediately instead of yielding a dead job.
      await Promise.race([job.promise, new Promise((resolve) => setImmediate(resolve))]);
      if (job.status !== "running") {
        job.delivered = true;
        return { yielded: false, job: snapshot(job), result: job.result };
      }
      jobs.set(job.id, job);
      return { yielded: true, job: snapshot(job) };
    }

    try {
      await raceWait(job.promise, { waitMs: yieldMs, signals: [requestSignal, stoppingSignal] });
    } finally {
      detachRequest();
    }

    if (job.status !== "running") {
      job.delivered = true;
      return { yielded: false, job: snapshot(job), result: job.result };
    }
    if (requestSignal?.aborted || stoppingSignal?.aborted) {
      // The caller cancelled during the yield window: do not register a zombie background job.
      job.status = "cancelled";
      job.delivered = true;
      return {
        yielded: false,
        job: snapshot(job),
        result: job.result ?? { isError: true, text: `${job.label} was cancelled by the caller.` },
      };
    }
    jobs.set(job.id, job);
    return { yielded: true, job: snapshot(job) };
  }

  async function waitJobs({ jobIds, mode = "any", waitMs = DEFAULT_WAIT_SEC * 1000, requestSignal } = {}) {
    prune();
    const { targets, missing } = selectTargets(jobIds);
    if (targets.length === 0) return { completed: [], running: [], missing };

    const isReady = () => (mode === "all"
      ? targets.every((job) => job.status !== "running")
      : targets.some((job) => job.status !== "running"));

    if (!isReady() && waitMs > 0 && !requestSignal?.aborted && !stoppingSignal?.aborted) {
      const runningPromises = targets.filter((job) => job.status === "running").map((job) => job.promise);
      if (runningPromises.length > 0) {
        const completion = mode === "all"
          ? Promise.all(runningPromises)
          : Promise.race(runningPromises);
        await raceWait(completion, { waitMs, signals: [requestSignal, stoppingSignal] });
      }
    }

    const callerAborted = Boolean(requestSignal?.aborted || stoppingSignal?.aborted);
    const completed = [];
    const running = [];
    for (const job of targets) {
      if (job.status === "running") {
        running.push(snapshot(job));
      } else {
        if (!callerAborted) job.delivered = true;
        completed.push(snapshot(job));
      }
    }
    return { completed, running, missing };
  }

  function listStatus({ jobIds } = {}) {
    prune();
    const { targets, missing } = selectTargets(jobIds);
    const completed = [];
    const running = [];
    for (const job of targets) {
      if (job.status === "running") running.push(snapshot(job));
      else completed.push(snapshot(job));
    }
    return { completed, running, missing };
  }

  async function cancelJobs({ jobIds, settleMs = 250 } = {}) {
    prune();
    const { targets, missing } = Array.isArray(jobIds) && jobIds.length > 0
      ? selectTargets(jobIds)
      : { targets: [...jobs.values()].filter((job) => job.status === "running"), missing: [] };
    const aborted = [];
    const alreadyFinished = [];
    for (const job of targets) {
      if (job.status === "running") {
        job.cancelRequested = true;
        job.controller.abort();
        aborted.push(job);
      } else {
        alreadyFinished.push(job);
      }
    }
    if (aborted.length > 0 && settleMs > 0) {
      await raceWait(Promise.all(aborted.map((job) => job.promise)), { waitMs: settleMs });
    }
    return {
      cancelled: aborted.map(snapshot),
      alreadyFinished: alreadyFinished.map(snapshot),
      missing,
    };
  }

  function describeWaitProgress(jobIds) {
    const { targets } = selectTargets(jobIds);
    const running = targets.filter((job) => job.status === "running");
    if (running.length === 0) return "Background jobs settled.";
    if (running.length === 1) {
      const s = safeDescribe(running[0].describeStatus);
      return s || `Waiting on ${running[0].id} (${running[0].label}, ${elapsedSec(running[0])}s).`;
    }
    const items = running.map((job) => `${job.label} (${elapsedSec(job)}s)`);
    return `Waiting on ${running.length} background jobs: ${items.join(", ")}.`;
  }

  function close() {
    for (const job of runningJobs) {
      if (job.status === "running") {
        job.cancelRequested = true;
        job.controller.abort();
      }
    }
    for (const job of jobs.values()) {
      if (job.status === "running") {
        job.cancelRequested = true;
        job.controller.abort();
      }
    }
    runningJobs.clear();
    jobs.clear();
  }

  return {
    startAndAwait,
    waitJobs,
    listStatus,
    cancelJobs,
    describeWaitProgress,
    close,
    size: () => jobs.size,
  };
}

/** Format a yielded background job handle for the caller to continue with wait_jobs. */
export function formatYieldedJob(job) {
  const lines = [
    `[agent-hub background job] Job ${job.id} (${job.label}) is running (${job.elapsedSec}s elapsed).`,
  ];
  if (job.statusText) lines.push(`Status: ${job.statusText}`);
  lines.push(
    `Call wait_jobs {"job_ids":[${JSON.stringify(job.id)}]} to wait for completion and retrieve the full result, ` +
    `or wait_jobs {"action":"cancel","job_ids":[${JSON.stringify(job.id)}]} to stop it.`,
  );
  return lines.join("\n");
}

/** Format wait_jobs result. Single completed job returns its output directly like a synchronous ask_* call. */
export function formatWaitResult({ completed, running, missing, requestedIds } = {}) {
  const doneList = Array.isArray(completed) ? completed : [];
  const runList = Array.isArray(running) ? running : [];
  const missList = Array.isArray(missing) ? missing : [];

  if (doneList.length === 1 && runList.length === 0 && missList.length === 0 && (!requestedIds || requestedIds.length <= 1)) {
    const only = doneList[0];
    return {
      isError: Boolean(only.result?.isError),
      text: only.result?.text || `(${only.label} returned no output)`,
    };
  }

  if (doneList.length === 0 && runList.length === 0) {
    if (missList.length > 0) {
      return { isError: true, text: `Unknown job ID(s): ${missList.join(", ")}.` };
    }
    return { isError: false, text: "No active or unretrieved background jobs." };
  }

  const sections = [];
  for (const job of doneList) {
    const body = job.result?.text || `(${job.label} returned no output)`;
    sections.push(`## ${job.id} (${job.label}) — ${job.status} (${job.elapsedSec}s)\n\n${body}`);
  }
  if (runList.length > 0) {
    const idsJson = JSON.stringify(runList.map((j) => j.id));
    const lines = ["## Still running"];
    for (const job of runList) {
      lines.push(`- ${job.id} (${job.label}, ${job.elapsedSec}s)${job.statusText ? `: ${job.statusText}` : ""}`);
    }
    lines.push("", `Call wait_jobs {"job_ids":${idsJson}} to continue waiting.`);
    sections.push(lines.join("\n"));
  }
  if (missList.length > 0) {
    sections.push(`Unknown job ID(s): ${missList.join(", ")}.`);
  }

  const isError = runList.length === 0 && doneList.length > 0 && doneList.every((job) => job.result?.isError);
  return { isError, text: sections.join("\n\n") };
}

/** Format wait_jobs {"action":"status"} result without dumping full completed outputs. */
export function formatStatusResult({ completed, running, missing } = {}) {
  const doneList = Array.isArray(completed) ? completed : [];
  const runList = Array.isArray(running) ? running : [];
  const missList = Array.isArray(missing) ? missing : [];

  if (doneList.length === 0 && runList.length === 0) {
    if (missList.length > 0) return { isError: true, text: `Unknown job ID(s): ${missList.join(", ")}.` };
    return { isError: false, text: "No active or unretrieved background jobs." };
  }

  const lines = [];
  for (const job of runList) {
    lines.push(`- ${job.id} (${job.label}): running (${job.elapsedSec}s)${job.statusText ? ` — ${job.statusText}` : ""}`);
  }
  for (const job of doneList) {
    lines.push(`- ${job.id} (${job.label}): ${job.status} (${job.elapsedSec}s)${job.delivered ? " [retrieved]" : " [ready — call wait_jobs to retrieve]"}`);
  }
  if (missList.length > 0) lines.push(`Unknown job ID(s): ${missList.join(", ")}.`);
  return { isError: false, text: lines.join("\n") };
}

/** Format wait_jobs {"action":"cancel"} result. */
export function formatCancelResult({ cancelled, alreadyFinished, missing } = {}) {
  const cList = Array.isArray(cancelled) ? cancelled : [];
  const fList = Array.isArray(alreadyFinished) ? alreadyFinished : [];
  const mList = Array.isArray(missing) ? missing : [];

  if (cList.length === 0 && fList.length === 0) {
    if (mList.length > 0) return { isError: true, text: `Unknown job ID(s): ${mList.join(", ")}.` };
    return { isError: false, text: "No running background jobs to cancel." };
  }

  const lines = [];
  for (const job of cList) {
    lines.push(`- ${job.id} (${job.label}): ${job.status} (cancel requested at ${job.elapsedSec}s)`);
  }
  for (const job of fList) {
    lines.push(`- ${job.id} (${job.label}): already ${job.status} (${job.elapsedSec}s)`);
  }
  if (mList.length > 0) lines.push(`Unknown job ID(s): ${mList.join(", ")}.`);
  return { isError: false, text: lines.join("\n") };
}
