// Incoming web hooks at /hooks/NAME. Secrets come only from the environment, every failed check gives the same
// answer, and a repeated request does not start its trigger twice.
import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
// What our own form signs in front of the body: a Unix or ISO time.
const TIMESTAMP = "[0-9][0-9TZ:.+-]{9,39}";
const IS_TIMESTAMP = new RegExp(`^${TIMESTAMP}$`);
const STARTS_WITH_TIMESTAMP = new RegExp(`^${TIMESTAMP}\\.`);
const SEEN_TTL_MS = 60 * 60 * 1000;
const SEEN_MAX = 1000;
const UNAUTHORIZED = Object.freeze({ status: 401, body: Object.freeze({ error: "Unauthorized." }) });
const STATUS_BY_REASON = Object.freeze({ unfinished: 409, limit: 429, queue_full: 503 });

/** Remembers requests for an hour. add() is false for one that is already known. */
export function createSeenStore({ now = Date.now, ttlMs = SEEN_TTL_MS, max = SEEN_MAX } = {}) {
  const entries = new Map();
  return {
    add(key) {
      const time = now();
      for (const [known, expiresAt] of entries) if (expiresAt <= time) entries.delete(known);
      if (entries.has(key)) return false;
      entries.set(key, time + ttlMs);
      if (entries.size > max) entries.delete(entries.keys().next().value);
      return true;
    },
    forget(key) {
      entries.delete(key);
    },
  };
}

function headerValue(headers, name) {
  const found = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(found) ? found[0] : found;
}

function hasSignature(header, secret, parts) {
  const given = /^sha256=([0-9a-f]{64})$/i.exec(String(header ?? "").trim());
  if (!given) return false;
  const expected = createHmac("sha256", secret);
  for (const part of parts) expected.update(part);
  return timingSafeEqual(expected.digest(), Buffer.from(given[1], "hex"));
}

/** Time of a Unix timestamp in seconds or milliseconds, or of an ISO date; NaN for anything else. */
function timestampMs(text) {
  if (!IS_TIMESTAMP.test(text)) return NaN;
  if (/^\d{10}$/.test(text)) return Number(text) * 1000;
  return /^\d{13}$/.test(text) ? Number(text) : Date.parse(text);
}

/** The signature that proves this request, in one spelling, or undefined. */
function verifiedSignature(headers, body, secret, nowMs) {
  const github = headerValue(headers, "x-hub-signature-256");
  // GitHub signs no time. A request in our own form is only good for some minutes, and must not come back as this one.
  const isOurs = STARTS_WITH_TIMESTAMP.test(body.subarray(0, 50).toString("latin1"));
  if (!isOurs && hasSignature(github, secret, [body])) return github.trim().toLowerCase();
  const own = headerValue(headers, "x-agent-hub-signature");
  const timestamp = String(headerValue(headers, "x-agent-hub-timestamp") ?? "").trim();
  const isRecent = Math.abs(nowMs - timestampMs(timestamp)) <= MAX_CLOCK_SKEW_MS;
  return isRecent && hasSignature(own, secret, [`${timestamp}.`, body]) ? own.trim().toLowerCase() : undefined;
}

function parsePayload(body) {
  const text = body.toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Answers one request to /hooks/NAME with { status, body }, or undefined for another path. `readBody()` resolves with
 * the raw bytes and throws a RangeError when there are too many.
 */
export async function handleWebhook({ method, pathname, headers, readBody, triggers, env = process.env, fire, seen = createSeenStore(), now = Date.now }) {
  const name = /^\/hooks\/([^/]+)$/.exec(pathname)?.[1];
  if (name === undefined) return undefined;
  if (method !== "POST") return { status: 405, body: { error: "Use POST." } };
  const trigger = Object.hasOwn(triggers, name) ? triggers[name] : undefined;
  const webhook = trigger?.enabled === true ? trigger.when.webhook : undefined;
  const secret = webhook && env[webhook.secretEnv];
  if (!secret) return UNAUTHORIZED;

  let body;
  try {
    body = await readBody();
    if (body.length > MAX_BODY_BYTES) throw new RangeError("The request body is too large.");
  } catch (error) {
    return error instanceof RangeError
      ? { status: 413, body: { error: "Request body is too large." } }
      : { status: 400, body: { error: "Could not read the request body." } };
  }
  const signature = verifiedSignature(headers, body, secret, now());
  if (!signature) return UNAUTHORIZED;

  const event = headerValue(headers, "x-github-event") ?? headerValue(headers, "x-agent-hub-event");
  // GitHub sends "ping" once after a hook is set up. It says nothing about the project.
  if (webhook.events ? !webhook.events.includes(event) : event === "ping") return { status: 200, body: { ignored: true } };

  // The signature, not the delivery ID: that header is not signed, so a copied request could carry a new one.
  const key = `${name}:${signature}`;
  if (!seen.add(key)) return { status: 200, body: { duplicate: true } };
  const result = await fire(name, {
    type: "webhook", event, delivery: headerValue(headers, "x-github-delivery"), payload: parsePayload(body),
  });
  if (result.fired) return { status: 202, body: { fired: true, job: result.job } };
  seen.forget(key); // so the sender can deliver it again
  return { status: STATUS_BY_REASON[result.reason] ?? 500, body: { fired: false, reason: result.reason } };
}
