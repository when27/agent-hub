// Incoming web hooks at /hooks/NAME. Secrets come only from the environment, every failed check gives the same
// answer, and a repeated request does not start its trigger twice.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject, retryWhileBusy, writeJsonFile } from "../harness-hub/protocol.js";
import { withMutex } from "../locks.js";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
// What our own form signs in front of the body: a Unix or ISO time.
const TIMESTAMP = "[0-9][0-9TZ:.+-]{9,39}";
const IS_TIMESTAMP = new RegExp(`^${TIMESTAMP}$`);
const STARTS_WITH_TIMESTAMP = new RegExp(`^${TIMESTAMP}\\.`);
const SEEN_TTL_MS = 60 * 60 * 1000;
export const SEEN_MAX = 10_000;
const SEEN_DIGEST_CHARS = 22;
const MAX_SEEN_BYTES = 4 * 1024 * 1024;
const UNAUTHORIZED = Object.freeze({ status: 401, body: Object.freeze({ error: "Unauthorized." }) });
const STATUS_BY_REASON = Object.freeze({ unfinished: 409, limit: 429, queue_full: 503 });

export function triggerSeenFile(stateDir) {
  return join(stateDir, "local", "triggers-seen.json");
}

const isSeenEntry = (entry) => isPlainObject(entry) && typeof entry.digest === "string" && /^[\w-]{1,64}$/.test(entry.digest) &&
  Number.isFinite(entry.at) && (entry.expiresAt === null || Number.isFinite(entry.expiresAt));

function readSeenFile(file) {
  try {
    if (statSync(file).size > MAX_SEEN_BYTES) throw new Error("it is too large");
    const raw = JSON.parse(retryWhileBusy(() => readFileSync(file, "utf8")));
    if (raw?.version !== 1 || !Array.isArray(raw.entries) || !raw.entries.every(isSeenEntry)) throw new Error("it has an unexpected shape");
    return raw.entries;
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    const reason = error instanceof SyntaxError ? "it is not valid JSON" : error?.code ?? error.message;
    throw new Error(`The list of used web hook signatures cannot be read (${reason}). Delete this file to start a new one: ${file}`);
  }
}

/**
 * Remembers used signatures in local/triggers-seen.json, so that a copied request starts nothing after a restart or at a
 * second hub either. Only a short hash is kept. A damaged file refuses every request: without it a repeat would go unnoticed.
 */
export function createSeenStore({ stateDir, now = Date.now, ttlMs = SEEN_TTL_MS, max = SEEN_MAX }) {
  const file = triggerSeenFile(stateDir);
  const digestOf = (key) => createHash("sha256").update(key).digest("base64url").slice(0, SEEN_DIGEST_CHARS);
  const locked = (change) => withMutex(join(stateDir, "locks"), () => change(readSeenFile(file)));
  const save = (entries) => writeJsonFile(file, { version: 1, entries });
  return {
    /** False for a signature that is already known. One without a time (`timed: false`) is kept until `max` newer ones push it out. */
    add: (key, { timed }) => locked((entries) => {
      const at = now();
      const digest = digestOf(key);
      const known = entries.filter((entry) => entry.expiresAt === null || entry.expiresAt > at);
      if (known.some((entry) => entry.digest === digest)) return false;
      save([...known, { digest, at, expiresAt: timed ? at + ttlMs : null }].slice(-max));
      return true;
    }),
    forget: (key) => locked((entries) => save(entries.filter((entry) => entry.digest !== digestOf(key)))),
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
  if (!isOurs && hasSignature(github, secret, [body])) return { signature: github.trim().toLowerCase(), timed: false };
  const own = headerValue(headers, "x-agent-hub-signature");
  const timestamp = String(headerValue(headers, "x-agent-hub-timestamp") ?? "").trim();
  const isRecent = Math.abs(nowMs - timestampMs(timestamp)) <= MAX_CLOCK_SKEW_MS;
  return isRecent && hasSignature(own, secret, [`${timestamp}.`, body])
    ? { signature: own.trim().toLowerCase(), timed: true }
    : undefined;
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
export async function handleWebhook({ method, pathname, headers, readBody, triggers, env = process.env, fire, seen, now = Date.now, log = () => {} }) {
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
  const verified = verifiedSignature(headers, body, secret, now());
  if (!verified) return UNAUTHORIZED;

  const event = headerValue(headers, "x-github-event") ?? headerValue(headers, "x-agent-hub-event");
  // GitHub sends "ping" once after a hook is set up. It says nothing about the project.
  if (webhook.events ? !webhook.events.includes(event) : event === "ping") return { status: 200, body: { ignored: true } };

  // The signature, not the delivery ID: that header is not signed, so a copied request could carry a new one.
  const key = `${name}:${verified.signature}`;
  // The sender only learns that it failed: the message names a file on this computer.
  const notChecked = (error) => {
    log(`Web hook "${name}": ${error?.message ?? error}`);
    return { status: 500, body: { error: "The hub could not check whether this request is new. Its log says why." } };
  };
  let isNew;
  try {
    isNew = await seen.add(key, { timed: verified.timed });
  } catch (error) {
    return notChecked(error);
  }
  if (!isNew) return { status: 200, body: { duplicate: true } };
  const result = await fire(name, {
    type: "webhook", event, delivery: headerValue(headers, "x-github-delivery"), payload: parsePayload(body),
  });
  if (result.fired) return { status: 202, body: { fired: true, job: result.job } };
  try {
    await seen.forget(key); // so the sender can deliver it again
  } catch (error) {
    return notChecked(error);
  }
  return { status: STATUS_BY_REASON[result.reason] ?? 500, body: { fired: false, reason: result.reason } };
}
