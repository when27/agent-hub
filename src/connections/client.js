// Sends one HTTP request to a configured program. Never follows redirects, never leaks the
// full address or secret values, and stops reading the answer at the size limit.
import { isPlainObject } from "../harness-hub/protocol.js";
import {
  DEFAULT_TIMEOUT_SEC,
  MAX_BODY_BYTES,
  MAX_TIMEOUT_SEC,
  METHODS,
  checkUrlAddress,
  headerNameProblem,
  headerValueProblem,
  isRequestAllowed,
  looksLikeSecret,
  normalizeRequestPath,
  requiresSecretHeader,
  stripTrailingSlash,
  validEnvName,
} from "./rules.js";

export class ConnectionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "ConnectionError";
    this.code = code;
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const TEXTUAL_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/x-www-form-urlencoded",
  "application/graphql",
  "application/yaml",
  "application/x-yaml",
  "application/ndjson",
  "application/x-ndjson",
  "application/csv",
  "application/sql",
  "application/x-json",
]);

function textualKind(mediaType) {
  if (!mediaType) return undefined;
  if (mediaType.startsWith("text/")) return true;
  if (TEXTUAL_EXACT.has(mediaType) || mediaType.endsWith("+json") || mediaType.endsWith("+xml") || mediaType.endsWith("+yaml")) {
    return true;
  }
  return false;
}

function decodePath(pathname) {
  let current = pathname;
  for (let round = 0; round < 8; round += 1) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return undefined;
    }
    if (next === current) return current;
    current = next;
  }
  return undefined;
}

function pathIsUnder(pathname, basePath) {
  const decoded = decodePath(pathname);
  const decodedBase = decodePath(basePath);
  if (decoded === undefined || decodedBase === undefined) return false;
  if (!decoded.startsWith("/") || decoded.includes("\\") || decoded.includes("//") || CONTROL_RE.test(decoded)) return false;
  if (decoded.split("/").some((segment) => segment === "." || segment === "..")) return false;
  if (decodedBase === "" || decodedBase === "/") return true;
  return decoded === decodedBase || decoded.startsWith(`${decodedBase}/`);
}

function connectionName(connection) {
  return typeof connection?.name === "string" && connection.name ? connection.name : "connection";
}

function notAllowed(message) {
  return new ConnectionError("not_allowed", message);
}

async function readAnswer(response, limit) {
  const body = response.body;
  if (body === null || body === undefined) {
    if (typeof response.text === "function") {
      const text = await response.text();
      const bytes = Buffer.from(text, "utf8");
      return bytes.length > limit ? { bytes: bytes.subarray(0, limit), truncated: true } : { bytes, truncated: false };
    }
    return { bytes: Buffer.alloc(0), truncated: false };
  }
  const chunks = [];
  let size = 0;
  let truncated = false;
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        const remaining = limit - size;
        if (chunk.length > remaining) {
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            size += remaining;
          }
          truncated = true;
          try { await reader.cancel(); } catch { /* the stream is already being closed after the cut */ }
          break;
        }
        chunks.push(chunk);
        size += chunk.length;
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* the reader is finished or cancelled */ }
    }
  } else if (typeof body[Symbol.asyncIterator] === "function") {
    const iterator = body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const { done, value } = await iterator.next();
        if (done) break;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (chunk.length === 0) continue;
        const remaining = limit - size;
        if (chunk.length > remaining) {
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            size += remaining;
          }
          truncated = true;
          try { await iterator.return?.(); } catch { /* the iterator is already closing */ }
          break;
        }
        chunks.push(chunk);
        size += chunk.length;
      }
    } finally {
      try { await iterator.return?.(); } catch { /* the iterator is already done */ }
    }
  }
  return { bytes: Buffer.concat(chunks, size), truncated };
}

/**
 * Send one request through a connection. `connection.name` is used in messages when present.
 * Returns { status, contentType, text, truncated } or throws ConnectionError.
 */
export async function sendRequest(connection, request = {}, options = {}) {
  const { env = process.env, fetch = globalThis.fetch, signal, maxAnswerBytes = 262144 } = options;
  const name = connectionName(connection);
  if (!isPlainObject(connection)) throw notAllowed(`Connection "${name}" is not configured.`);
  const checkedUrl = checkUrlAddress(connection.url);
  if (checkedUrl.error) throw notAllowed(`Connection "${name}": ${checkedUrl.error}`);
  const base = checkedUrl.url;
  const host = base.host;

  const headerMap = new Map();
  const setHeader = (headerName, headerValue) => {
    headerMap.set(headerName.toLowerCase(), { name: headerName, value: headerValue });
  };
  const secrets = [];

  if (Object.hasOwn(connection, "headers")) {
    if (!isPlainObject(connection.headers)) throw notAllowed(`Connection "${name}" to ${host}: headers are not valid.`);
    for (const [headerName, headerValue] of Object.entries(connection.headers)) {
      const nameProblem = headerNameProblem(headerName);
      if (nameProblem) throw notAllowed(`Connection "${name}" to ${host}: ${nameProblem}`);
      if (requiresSecretHeader(headerName)) {
        throw notAllowed(`Connection "${name}" to ${host}: header "${headerName}" must be stored in secretHeaders.`);
      }
      const valueProblem = headerValueProblem(headerValue);
      if (valueProblem) throw notAllowed(`Connection "${name}" to ${host}: ${valueProblem}`);
      if (looksLikeSecret(headerValue)) {
        throw notAllowed(`Connection "${name}" to ${host}: header "${headerName}" looks like it contains a secret; use secretHeaders.`);
      }
      if (headerMap.has(headerName.toLowerCase())) {
        throw notAllowed(`Connection "${name}" to ${host}: header "${headerName}" is set twice.`);
      }
      setHeader(headerName, headerValue);
    }
  }

  if (Object.hasOwn(connection, "secretHeaders")) {
    if (!isPlainObject(connection.secretHeaders)) {
      throw notAllowed(`Connection "${name}" to ${host}: secretHeaders are not valid.`);
    }
    for (const [headerName, spec] of Object.entries(connection.secretHeaders)) {
      const nameProblem = headerNameProblem(headerName);
      if (nameProblem) throw notAllowed(`Connection "${name}" to ${host}: ${nameProblem}`);
      if (headerMap.has(headerName.toLowerCase())) {
        throw notAllowed(`Connection "${name}" to ${host}: header "${headerName}" is set twice.`);
      }
      if (!isPlainObject(spec) || !validEnvName(spec.env)) {
        throw notAllowed(`Connection "${name}" to ${host}: secret header "${headerName}" needs an environment variable name.`);
      }
      if (Object.hasOwn(spec, "prefix") && (typeof spec.prefix !== "string" || CONTROL_RE.test(spec.prefix))) {
        throw notAllowed(`Connection "${name}" to ${host}: secret header "${headerName}" has an invalid prefix.`);
      }
      const secretValue = env?.[spec.env];
      if (typeof secretValue !== "string" || secretValue === "") {
        throw new ConnectionError(
          "missing_secret",
          `Connection "${name}" to ${host}: environment variable ${spec.env} for header "${headerName}" is not set.`,
        );
      }
      if (CONTROL_RE.test(secretValue)) {
        throw notAllowed(`Connection "${name}" to ${host}: header "${headerName}" cannot contain control characters.`);
      }
      const prefix = Object.hasOwn(spec, "prefix") ? spec.prefix : "";
      secrets.push(secretValue);
      setHeader(headerName, prefix + secretValue);
    }
  }

  // The hub always identifies itself, even if a connection tries to set another agent string.
  setHeader("User-Agent", "agent-hub");

  const methodInput = request.method === undefined ? "GET" : request.method;
  if (typeof methodInput !== "string" || !/^[A-Za-z]+$/.test(methodInput)) {
    throw notAllowed(`Connection "${name}" to ${host}: method is not allowed.`);
  }
  const method = methodInput.toUpperCase();
  if (!METHODS.includes(method)) throw notAllowed(`Connection "${name}" to ${host}: method is not allowed.`);

  const pathInput = request.path === undefined ? "/" : request.path;
  const checkedPath = normalizeRequestPath(pathInput);
  if (checkedPath.error) throw notAllowed(`Connection "${name}" to ${host}: ${checkedPath.error}`);
  const requestPath = checkedPath.path;
  if (!isRequestAllowed(connection, method, requestPath)) {
    throw notAllowed(`Connection "${name}" to ${host}: ${method} is not allowed on that path by the allow list.`);
  }

  let queryString = "";
  if (request.query !== undefined) {
    if (!isPlainObject(request.query)) {
      throw notAllowed(`Connection "${name}" to ${host}: query must be an object of strings, numbers and booleans.`);
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(request.query)) {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw notAllowed(`Connection "${name}" to ${host}: query values must be strings, numbers or booleans.`);
      }
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw notAllowed(`Connection "${name}" to ${host}: query numbers must be finite.`);
      }
      params.append(key, String(value));
    }
    queryString = params.toString();
  }

  let bodyText;
  let isJsonBody = false;
  if (request.body !== undefined) {
    if (method === "GET" || method === "HEAD") {
      throw notAllowed(`Connection "${name}" to ${host}: a ${method} request cannot have a body.`);
    }
    if (typeof request.body === "string") {
      bodyText = request.body;
    } else {
      try {
        bodyText = JSON.stringify(request.body);
      } catch {
        bodyText = undefined;
      }
      if (bodyText === undefined) throw notAllowed(`Connection "${name}" to ${host}: request body is not valid JSON.`);
      isJsonBody = true;
    }
    if (Buffer.byteLength(bodyText, "utf8") > MAX_BODY_BYTES) {
      throw new ConnectionError("too_large", `Connection "${name}" to ${host}: request body is larger than ${MAX_BODY_BYTES} bytes.`);
    }
  }

  if (request.contentType !== undefined) {
    if (typeof request.contentType !== "string" || !request.contentType || CONTROL_RE.test(request.contentType)) {
      throw notAllowed(`Connection "${name}" to ${host}: contentType must be text without control characters.`);
    }
    setHeader("Content-Type", request.contentType);
  } else if (isJsonBody && !headerMap.has("content-type")) {
    setHeader("Content-Type", "application/json");
  }

  const basePath = base.pathname === "/" ? "" : stripTrailingSlash(base.pathname);
  const finalPath = requestPath === "/" ? (basePath || "/") : `${basePath}${requestPath}`;
  let finalUrl;
  try {
    finalUrl = new URL(base.origin);
    finalUrl.pathname = finalPath;
    if (queryString) finalUrl.search = `?${queryString}`;
  } catch {
    throw notAllowed(`Connection "${name}" to ${host}: the request address could not be built.`);
  }
  if (
    finalUrl.origin !== base.origin
    || finalUrl.username
    || finalUrl.password
    || !pathIsUnder(finalUrl.pathname, basePath)
  ) {
    throw notAllowed(`Connection "${name}" to ${host}: the request must stay below the connection base path.`);
  }

  const headers = {};
  for (const { name: headerName, value } of headerMap.values()) headers[headerName] = value;

  const timeoutSec = typeof connection.timeoutSec === "number" && Number.isFinite(connection.timeoutSec) && connection.timeoutSec > 0
    ? Math.min(connection.timeoutSec, MAX_TIMEOUT_SEC)
    : DEFAULT_TIMEOUT_SEC;
  const timeoutMs = Math.max(1, Math.round(timeoutSec * 1000));
  const limit = Number.isSafeInteger(maxAnswerBytes) && maxAnswerBytes >= 0 ? maxAnswerBytes : 262144;
  const fetchFn = fetch;
  if (typeof fetchFn !== "function") {
    throw new ConnectionError("unreachable", `Connection "${name}" to ${host}: the connection failed.`);
  }

  const timeoutMessage = `Connection "${name}" to ${host} timed out after ${timeoutSec} seconds.`;
  const cancelledMessage = `Connection "${name}" to ${host}: the request was cancelled.`;
  if (signal?.aborted) throw new ConnectionError("timeout", cancelledMessage);

  const stop = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let rejectAbort;
  const aborted = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => { /* handled through Promise.race; later aborts after success must stay quiet */ });
  const triggerAbort = () => {
    stop.abort();
    rejectAbort(new ConnectionError("timeout", timedOut ? timeoutMessage : cancelledMessage));
  };
  const timer = setTimeout(() => {
    timedOut = true;
    triggerAbort();
  }, timeoutMs);
  const onExternalAbort = () => {
    cancelled = true;
    if (!timedOut) triggerAbort();
  };
  if (signal) {
    if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onExternalAbort, { once: true });
    else if (typeof signal.on === "function") signal.on("abort", onExternalAbort);
  }

  const work = (async () => {
    const init = { method, headers, redirect: "manual", signal: stop.signal };
    if (bodyText !== undefined) init.body = bodyText;
    const response = await fetchFn(finalUrl.href, init);
    if (!response || typeof response.status !== "number") {
      throw new ConnectionError("unreachable", `Connection "${name}" to ${host}: the connection failed.`);
    }
    const location = response.headers?.get?.("location");
    if (response.type === "opaqueredirect" || REDIRECT_STATUSES.has(response.status) || (response.status === 300 && location)) {
      try { await response.body?.cancel?.(); } catch { /* best effort before failing */ }
      let targetHost;
      if (location) {
        try { targetHost = new URL(location, finalUrl).host; } catch { targetHost = undefined; }
      }
      const where = targetHost && targetHost !== host ? ` to ${targetHost}` : "";
      throw new ConnectionError("redirect", `Connection "${name}" to ${host} was redirected${where}; redirects are not followed.`);
    }
    const contentType = response.headers?.get?.("content-type") ?? "";
    const { bytes, truncated } = await readAnswer(response, limit);
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    const kind = textualKind(mediaType);
    let decoded;
    if (kind !== false && !(kind === undefined && bytes.includes(0))) {
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        decoded = truncated && kind !== false ? new TextDecoder("utf-8", { fatal: false }).decode(bytes) : undefined;
      }
    }
    const orderedSecrets = [...secrets].sort((a, b) => b.length - a.length);
    const scrub = (value) => {
      let out = value;
      for (const secret of orderedSecrets) {
        if (secret) out = out.split(secret).join("[hidden]");
      }
      return out;
    };
    const safeContentType = scrub(contentType);
    let text;
    if (decoded === undefined) {
      const type = safeContentType || mediaType || "unknown";
      text = `Binary answer of type ${type}: ${bytes.length} bytes${truncated ? " (truncated)" : ""}.`;
    } else {
      text = scrub(decoded);
    }
    return { status: response.status, contentType: safeContentType, text, truncated };
  })();
  work.catch(() => { /* reported through Promise.race; a late failure after an abort must stay quiet */ });

  try {
    return await Promise.race([aborted, work]);
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    if (timedOut) throw new ConnectionError("timeout", timeoutMessage);
    if (cancelled) throw new ConnectionError("timeout", cancelledMessage);
    throw new ConnectionError("unreachable", `Connection "${name}" to ${host}: the connection failed.`);
  } finally {
    clearTimeout(timer);
    if (signal) {
      if (typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onExternalAbort);
      else if (typeof signal.off === "function") signal.off("abort", onExternalAbort);
    }
    stop.abort();
  }
}
