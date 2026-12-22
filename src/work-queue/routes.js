// HTTP routes for the work queue, mounted inside the local OpenAI-compatible endpoint. The server
// already checks Host, Origin and the API key; these routes only validate their own input and map WorkError.
import { isPlainObject } from "../harness-hub/protocol.js";
import { FINISHED_STATES, WorkError, sanitizeErrorText } from "./store.js";

const DEFAULT_LIMITS = Object.freeze({ waitMaxSec: 55, listLimit: 50, maxListLimit: 500 });
const STATUS_BY_CODE = Object.freeze({ invalid: 400, not_found: 404, conflict: 409, full: 429 });
const TYPE_BY_CODE = Object.freeze({
  invalid: "invalid_request_error",
  not_found: "invalid_request_error",
  conflict: "conflict",
  full: "rate_limit_error",
});

function getParam(searchParams, name) {
  if (!searchParams) return undefined;
  if (typeof searchParams.get === "function") return searchParams.get(name) ?? undefined;
  if (typeof searchParams === "object" && Object.hasOwn(searchParams, name)) {
    const value = searchParams[name];
    if (Array.isArray(value)) return value[0] === undefined ? undefined : String(value[0]);
    return value === undefined || value === null ? undefined : String(value);
  }
  return undefined;
}

function publicJob(job) {
  if (!job || typeof job !== "object") return job;
  const { owner, ...rest } = job;
  return rest;
}

function errorBody(message, code, type = TYPE_BY_CODE[code] ?? "invalid_request_error") {
  return {
    error: {
      message: sanitizeErrorText(message, "The work request failed."),
      type,
      code,
    },
  };
}

function mapError(err) {
  const status = STATUS_BY_CODE[err.code] ?? 400;
  return { status, body: errorBody(err.message, err.code, TYPE_BY_CODE[err.code]) };
}

/** Create the /v1/work handler. Returns undefined for paths that are not the work queue's own. */
export function createWorkRoutes({ queue, runner, limits: limitOverrides } = {}) {
  if (!queue) throw new TypeError("queue is required.");
  const limits = { ...DEFAULT_LIMITS, ...(limitOverrides ?? {}) };

  function pokeRunner() {
    try {
      runner?.poke?.();
    } catch { /* the runner must never break a queue request */ }
  }

  async function readBody(readJson) {
    if (typeof readJson !== "function") throw new WorkError("invalid", "A JSON request body is required.");
    try {
      return await readJson();
    } catch (err) {
      // The server's own refusals (too large, wrong content type) keep their status.
      if (err instanceof WorkError || Number.isInteger(err?.status)) throw err;
      const message = typeof err?.message === "string" && err.message.trim()
        ? err.message
        : "The request body is not valid JSON.";
      throw new WorkError("invalid", sanitizeErrorText(message, "The request body is not valid JSON."));
    }
  }

  async function createJob(readJson) {
    const body = await readBody(readJson);
    const job = await queue.submit(body);
    if (job.state === "queued") pokeRunner();
    return { status: 201, body: publicJob(job) };
  }

  async function listJobs(searchParams) {
    const rawState = getParam(searchParams, "state");
    const state = rawState === undefined || rawState === "" ? undefined : rawState;
    const rawLimit = getParam(searchParams, "limit");
    let limit = limits.listLimit;
    if (rawLimit !== undefined && rawLimit !== "") {
      if (!/^\d+$/.test(rawLimit)) throw new WorkError("invalid", '"limit" must be a whole number.');
      limit = Number(rawLimit);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > limits.maxListLimit) {
      throw new WorkError("invalid", `"limit" must be a whole number from 1 to ${limits.maxListLimit}.`);
    }
    const jobs = queue.list({ state, limit });
    return { status: 200, body: { jobs } };
  }

  async function getJob(id, searchParams, signal) {
    const rawWait = getParam(searchParams, "wait");
    let waitSec = 0;
    if (rawWait !== undefined && rawWait !== "") {
      if (!/^\d+(?:\.\d+)?$/.test(rawWait)) {
        throw new WorkError("invalid", `"wait" must be a number of seconds from 0 to ${limits.waitMaxSec}.`);
      }
      waitSec = Number(rawWait);
      if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > limits.waitMaxSec) {
        throw new WorkError("invalid", `"wait" must be a number of seconds from 0 to ${limits.waitMaxSec}.`);
      }
    }
    const first = queue.get(id);
    if (!first) throw new WorkError("not_found", `Work job ${id} was not found.`);
    if (waitSec > 0 && !FINISHED_STATES.includes(first.state)) {
      const waited = await queue.waitFor(id, { timeoutMs: Math.round(waitSec * 1000), signal });
      if (!waited) throw new WorkError("not_found", `Work job ${id} was not found.`);
      return { status: 200, body: publicJob(waited) };
    }
    return { status: 200, body: publicJob(first) };
  }

  async function cancelJob(id) {
    const job = await queue.cancel(id);
    pokeRunner();
    return { status: 200, body: publicJob(job) };
  }

  async function takeJob(readJson) {
    const body = await readBody(readJson);
    if (!isPlainObject(body)) throw new WorkError("invalid", "The request body must be a JSON object.");
    const job = await queue.take(body);
    if (!job) return { status: 204, body: undefined };
    return { status: 200, body: publicJob(job) };
  }

  async function finishJob(id, readJson) {
    const body = await readBody(readJson);
    const job = await queue.finish(id, body);
    return { status: 200, body: publicJob(job) };
  }

  async function releaseJob(id, readJson) {
    const body = await readBody(readJson);
    const job = await queue.release(id, body);
    return { status: 200, body: publicJob(job) };
  }

  function methodNotAllowed(allow) {
    return {
      status: 405,
      body: {
        error: {
          message: `Use ${allow} for this path.`,
          type: "invalid_request_error",
          code: "method_not_allowed",
        },
      },
    };
  }

  async function route({ method, pathname, searchParams, readJson, signal }) {
    if (typeof pathname !== "string" || typeof method !== "string") return undefined;
    if (pathname === "/v1/work") {
      const verb = method.toUpperCase();
      if (verb === "POST") return createJob(readJson);
      if (verb === "GET") return listJobs(searchParams);
      return methodNotAllowed("GET or POST");
    }
    if (!pathname.startsWith("/v1/work/")) return undefined;
    const rest = pathname.slice("/v1/work/".length);
    const parts = rest.split("/");
    if (rest === "take") {
      if (method.toUpperCase() !== "POST") return methodNotAllowed("POST");
      return takeJob(readJson);
    }
    if (parts.length === 1) {
      const id = parts[0];
      const verb = method.toUpperCase();
      if (verb === "GET") return getJob(id, searchParams, signal);
      if (verb === "DELETE") return cancelJob(id);
      return methodNotAllowed("GET or DELETE");
    }
    if (parts.length === 2 && (parts[1] === "finish" || parts[1] === "release")) {
      const verb = method.toUpperCase();
      if (verb !== "POST") return methodNotAllowed("POST");
      return parts[1] === "finish" ? finishJob(parts[0], readJson) : releaseJob(parts[0], readJson);
    }
    return undefined;
  }

  async function handle(request) {
    try {
      return await route(request ?? {});
    } catch (err) {
      if (err instanceof WorkError) return mapError(err);
      throw err;
    }
  }

  return { handle };
}
