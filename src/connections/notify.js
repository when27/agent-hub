// Sends webhook messages in the background: never throws, never blocks the caller, retries
// network errors, 429 and 5xx, and keeps at most 100 waiting messages.
import { DEFAULT_TIMEOUT_SEC, checkUrlAddress } from "./rules.js";
import { readConnections } from "./store.js";

const MAX_WAITING = 100;
const MAX_RETRY_AFTER_MS = 30_000;
const CLOSE_WAIT_MS = 3000;

function composeText(event, title, text) {
  const parts = [title, text].filter((part) => typeof part === "string" && part.trim() !== "");
  return parts.length > 0 ? parts.join("\n") : event;
}

function truncateText(value, max) {
  if (value.length <= max) return value;
  let cut = value.slice(0, max - 1);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** The JSON body for one webhook connection in its configured format. */
export function buildWebhookPayload(connection, event, { title, text, data, at } = {}) {
  const safeTitle = title === undefined || title === null ? "" : String(title);
  const safeText = text === undefined || text === null ? "" : String(text);
  const format = connection.format ?? "json";
  if (format === "slack") return { text: composeText(event, safeTitle, safeText) };
  if (format === "discord") {
    return {
      content: truncateText(composeText(event, safeTitle, safeText), 2000),
      allowed_mentions: { parse: [] },
    };
  }
  return { event, at, title: safeTitle, text: safeText, data: data === undefined ? null : data };
}

function parseRetryAfter(headers, now = Date.now()) {
  const raw = headers?.get?.("retry-after");
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  if (!value) return undefined;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(Math.max(0, seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - now), MAX_RETRY_AFTER_MS);
  return undefined;
}

/** One notifier per hub process. notify() queues, close() drains for at most three seconds. */
export function createNotifier({
  stateDir,
  env = process.env,
  fetch = globalThis.fetch,
  log = () => {},
  retryDelaysMs = [1000, 5000],
} = {}) {
  const logLine = (text) => {
    try {
      log(String(text));
    } catch {
      // Logging must never break a notification.
    }
  };
  const delays = (Array.isArray(retryDelaysMs) ? retryDelaysMs : [])
    .filter((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const queue = [];
  const lifetime = new AbortController();
  let active = null;
  let closing = false;
  let closePromise;
  let dropped = 0;

  function wait(ms) {
    return new Promise((resolve) => {
      if (lifetime.signal.aborted) {
        resolve(false);
        return;
      }
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(true);
      }, Math.max(0, ms));
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        lifetime.signal.removeEventListener("abort", onAbort);
      };
      lifetime.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function deliver({ name, connection, event, payloadText }) {
    const rawUrl = env?.[connection.urlEnv];
    if (typeof rawUrl !== "string" || rawUrl === "") {
      logLine(`Connection "${name}": URL environment variable ${connection.urlEnv} is not set; ${event} was not sent.`);
      return;
    }
    const checked = checkUrlAddress(rawUrl, { allowQuery: true, checkSecret: false });
    if (checked.error) {
      logLine(`Connection "${name}": URL environment variable ${connection.urlEnv} is not usable (${checked.error}); ${event} was not sent.`);
      return;
    }
    const url = checked.url;
    const attempts = 1 + delays.length;
    // Messages go out one after another, so a server that never answers must not hold up the rest.
    const timeoutMs = Math.max(1, Math.round((connection.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (lifetime.signal.aborted) {
        logLine(`Connection "${name}": ${event} was dropped while closing.`);
        return;
      }
      let response;
      try {
        response = await fetch(url.href, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "agent-hub" },
          body: payloadText,
          redirect: "manual",
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]),
        });
      } catch {
        if (lifetime.signal.aborted) {
          logLine(`Connection "${name}": ${event} was dropped while closing.`);
          return;
        }
        if (attempt + 1 < attempts) {
          const delayMs = delays[attempt];
          logLine(`Connection "${name}": ${event} failed (network error); retrying in ${delayMs} ms.`);
          if (!await wait(delayMs)) {
            logLine(`Connection "${name}": ${event} was dropped while closing.`);
            return;
          }
          continue;
        }
        logLine(`Connection "${name}": ${event} failed (network error) after ${attempts} attempt(s).`);
        return;
      }
      const status = typeof response?.status === "number" ? response.status : 0;
      const retryAfter = status === 429 ? parseRetryAfter(response.headers) : undefined;
      try { await response?.body?.cancel?.(); } catch { /* best effort; the answer is not used */ }
      if (status >= 200 && status < 300) return;
      const retryable = status === 429 || (status >= 500 && status <= 599);
      if (retryable && attempt + 1 < attempts) {
        const delayMs = status === 429 && retryAfter !== undefined ? retryAfter : delays[attempt];
        logLine(`Connection "${name}": ${event} got status ${status}; retrying in ${delayMs} ms.`);
        if (!await wait(delayMs)) {
          logLine(`Connection "${name}": ${event} was dropped while closing.`);
          return;
        }
        continue;
      }
      if (status >= 300 && status < 400) {
        logLine(`Connection "${name}": ${event} was not delivered (redirects are not followed).`);
      } else if (retryable && attempt + 1 >= attempts) {
        logLine(`Connection "${name}": ${event} was not delivered (status ${status}) after ${attempts} attempt(s).`);
      } else {
        logLine(`Connection "${name}": ${event} was not delivered (status ${status}).`);
      }
      return;
    }
  }

  function startWorker() {
    if (active) return;
    active = Promise.resolve().then(async () => {
      try {
        while (queue.length > 0) {
          if (lifetime.signal.aborted) break;
          await deliver(queue.shift());
        }
      } finally {
        active = null;
        if (queue.length > 0 && !lifetime.signal.aborted) startWorker();
      }
    });
  }

  function enqueue(delivery) {
    if (closing) {
      logLine(`Notification queue is closing; dropped ${delivery.event} for connection "${delivery.name}".`);
      return;
    }
    if (queue.length >= MAX_WAITING) {
      const oldest = queue.shift();
      dropped += 1;
      logLine(`Notification queue is full (${MAX_WAITING} waiting); dropped the oldest message for connection "${oldest.name}" (${oldest.event}); ${dropped} dropped in total.`);
    }
    queue.push(delivery);
    startWorker();
  }

  function notify(event, message = {}) {
    try {
      if (closing) {
        logLine(`Notification queue is closing; dropped ${String(event)}.`);
        return;
      }
      if (typeof event !== "string" || !event) {
        logLine("Dropped a notification without an event name.");
        return;
      }
      const { connections, problems } = readConnections(stateDir);
      for (const problem of problems) logLine(problem);
      const { title, text, data } = message ?? {};
      const at = new Date().toISOString();
      for (const [name, connection] of Object.entries(connections)) {
        if (!connection || typeof connection !== "object" || typeof connection.urlEnv !== "string") continue;
        const events = Array.isArray(connection.events) ? connection.events : [];
        if (!events.includes(event) && !events.includes("*")) continue;
        let payloadText;
        try {
          payloadText = JSON.stringify(buildWebhookPayload(connection, event, { title, text, data, at }));
        } catch (error) {
          logLine(`Connection "${name}": ${event} was skipped because its message could not be prepared (${error?.name ?? "error"}).`);
          continue;
        }
        enqueue({ name, connection, event, payloadText });
      }
    } catch (error) {
      logLine(`Notification failed (${error?.name ?? "error"}).`);
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      if (active) {
        let timer;
        let deadlineReached = false;
        const deadline = new Promise((resolve) => {
          timer = setTimeout(() => {
            deadlineReached = true;
            lifetime.abort();
            resolve();
          }, CLOSE_WAIT_MS);
          timer.unref?.();
        });
        await Promise.race([active.then(() => {}, () => {}), deadline]);
        clearTimeout(timer);
        if (!deadlineReached) lifetime.abort();
      }
      if (queue.length > 0) {
        const count = queue.length;
        dropped += count;
        queue.length = 0;
        logLine(`Notifier closed with ${count} waiting message(s) dropped; ${dropped} dropped in total.`);
      }
    })();
    return closePromise;
  }

  return { notify, close };
}
