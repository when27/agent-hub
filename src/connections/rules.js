// Shared rules for outgoing connections: addresses, headers, secrets, paths and the allow list.
// Nothing here touches the network or the settings file.
import { BlockList, isIP } from "node:net";

export const METHODS = Object.freeze(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
export const EVENTS = Object.freeze(["work.done", "work.failed", "work.open", "trigger.fired", "*"]);
export const FORMATS = Object.freeze(["json", "slack", "discord"]);
export const MAX_CONNECTIONS = 50;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_DESCRIPTION_CHARS = 200;
export const DEFAULT_TIMEOUT_SEC = 30;
export const MAX_TIMEOUT_SEC = 600;
export const MAX_URL_CHARS = 2000;

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const BAD_URL_CHARS_RE = /[\u0000-\u0020\u007f]/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "cookie"]);

// This computer and private networks; IPv4 rules also match IPv4 mapped to IPv6.
const privateAddresses = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10]]) privateAddresses.addSubnet(network, prefix, "ipv6");

export function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.+$/, "").replace(/^\[(.*)\]$/, "$1");
  const family = isIP(host);
  if (family) return privateAddresses.check(host, family === 4 ? "ipv4" : "ipv6");
  return /(?:^|\.)(?:localhost|local)$/.test(host);
}

export function validName(name) {
  return typeof name === "string" && NAME_RE.test(name);
}

export function validEnvName(name) {
  return typeof name === "string" && ENV_NAME_RE.test(name);
}

export function headerNameProblem(name) {
  if (typeof name !== "string" || !HEADER_NAME_RE.test(name)) return "Header name is not a valid HTTP header name.";
  const lower = name.toLowerCase();
  if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith("proxy-")) return `Header "${name}" cannot be set.`;
  return undefined;
}

export function headerValueProblem(value) {
  if (typeof value !== "string") return "Header value must be text.";
  if (CONTROL_RE.test(value)) return "Header values cannot contain control characters or line breaks.";
  return undefined;
}

/** Authorization, X-Api-Key and any name containing token, secret or key must live in secretHeaders. */
export function requiresSecretHeader(name) {
  const lower = name.toLowerCase();
  return lower === "authorization" || lower === "x-api-key" || /token|secret|key/.test(lower);
}

const AUTH_SCHEME_RE = /\b(?:bearer|basic|token|digest|apikey|api-key)\s+\S+/i;
const TOKEN_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
];
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{24,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isOpaqueToken(part) {
  return OPAQUE_TOKEN_RE.test(part) && !UUID_RE.test(part) && /[A-Za-z]/.test(part) && /\d/.test(part);
}

/** Whether a key itself stands in the text; a scheme such as "Token token=" alone does not count. */
export function containsToken(value) {
  return TOKEN_PATTERNS.some((pattern) => pattern.test(value)) || value.split(/[\s,;]+/).some(isOpaqueToken);
}

/** A value that looks like a credential must come from an environment variable instead. */
export function looksLikeSecret(value) {
  return typeof value === "string" && (AUTH_SCHEME_RE.test(value) || containsToken(value));
}

export function urlLooksLikeSecret(url) {
  const host = url.hostname.toLowerCase();
  if (host === "hooks.slack.com") return true;
  if (/(?:^|\.)discord(?:app)?\.com$/.test(host) && /\/api\/webhooks\//i.test(url.pathname)) return true;
  if (/(?:^|\.)webhook\.office\.com$/.test(host)) return true;
  let decoded = url.pathname;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // An invalid escape is refused earlier by the path check; keep the raw text for the secret check.
  }
  for (const candidate of [url.pathname, decoded]) {
    if (candidate.split("/").some(looksLikeSecret)) return true;
  }
  return false;
}

export function stripTrailingSlash(path) {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

// Refuse traversal, encoded separators/dots, backslashes, empty segments, controls and whitespace.
// Walking repeated decodes catches double-encoded forms such as %252e%252e.
function pathProblem(path, { wildcards = false } = {}) {
  if (typeof path !== "string" || !path) return "Path must be text.";
  if (path.length > MAX_URL_CHARS) return "Path is too long.";
  if (!path.startsWith("/")) return "Path must start with / and stay below the connection base path.";
  if (BAD_URL_CHARS_RE.test(path) || CONTROL_RE.test(path)) return "Path cannot contain spaces or control characters.";
  if (path.includes("\\")) return "Path cannot contain backslashes.";
  if (path.includes("//")) return "Path cannot contain empty segments.";
  if (path.includes("?") || path.includes("#")) return "Put query values in query, not in the path.";
  let current = path;
  for (let round = 0; round < 8; round += 1) {
    if (/%(?:2e|2f|5c)/i.test(current)) return "Path cannot contain encoded dots or slashes.";
    if (current.includes("\\")) return "Path cannot contain backslashes.";
    if (current.includes("//")) return "Path cannot contain empty segments.";
    if (CONTROL_RE.test(current)) return "Path cannot contain control characters.";
    if (!current.startsWith("/")) return "Path must stay below the connection base path.";
    if (current.split("/").some((segment) => segment === "." || segment === "..")) return "Path cannot contain dot segments.";
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return "Path has an invalid percent escape.";
    }
    if (next === current) break;
    current = next;
    if (round === 7) return "Path is encoded too many times.";
  }
  if (wildcards) {
    const segments = stripTrailingSlash(path).split("/").slice(1);
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (segment === "**" && index !== segments.length - 1) return "Only a final /** wildcard is allowed.";
      if (segment.includes("*") && segment !== "*" && segment !== "**") return "A wildcard must be a whole path segment.";
    }
  }
  return undefined;
}

/** The path of a base URL, checked before URL parsing can normalise traversal away. */
function rawPathOfUrl(text, allowQuery) {
  const scheme = text.indexOf("://");
  if (scheme < 0) return "";
  const rest = text.slice(scheme + 3);
  const slash = rest.indexOf("/");
  if (slash < 0) return "";
  let path = rest.slice(slash);
  if (allowQuery) {
    const stop = path.search(/[?#]/);
    if (stop >= 0) path = path.slice(0, stop);
  }
  return path;
}

/**
 * Check a configured URL. Stored URLs must not carry a query, fragment or secret-looking part;
 * a webhook URL read from the environment may carry a query because it is never stored.
 */
export function checkUrlAddress(value, { allowQuery = false, checkSecret = true } = {}) {
  if (typeof value !== "string" || !value) return { error: "URL must be text." };
  if (value.length > MAX_URL_CHARS) return { error: `URL is too long; maximum length is ${MAX_URL_CHARS} characters.` };
  if (BAD_URL_CHARS_RE.test(value) || CONTROL_RE.test(value)) return { error: "URL cannot contain spaces or control characters." };
  if (value.includes("\\")) return { error: "URL cannot contain backslashes." };
  if (value.includes("#")) return { error: "URL must not contain a fragment." };
  if (!allowQuery && value.includes("?")) {
    return { error: "URL must not contain a query or fragment; use connection fields or an environment variable." };
  }
  if (!URL.canParse(value)) return { error: "URL is not a valid http or https address." };
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return { error: "URL must use http or https." };
  if (url.username || url.password) return { error: `URL to ${url.host} must not include a user name or password.` };
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
    return { error: `Plain http to ${url.host} is only allowed for this computer and private networks; use https.` };
  }
  if (!allowQuery && (url.search || url.hash)) {
    return { error: "URL must not contain a query or fragment; use connection fields or an environment variable." };
  }
  const rawPath = rawPathOfUrl(value, allowQuery);
  if (rawPath) {
    const problem = pathProblem(rawPath);
    if (problem) return { error: `URL path is not allowed: ${problem}` };
  }
  if (checkSecret && urlLooksLikeSecret(url)) {
    return { error: "URL looks like it contains a secret; put the address in an environment variable and use a webhook connection (urlEnv)." };
  }
  return { url };
}

export function normalizeRequestPath(path) {
  const problem = pathProblem(path);
  if (problem) return { error: problem };
  return { path: stripTrailingSlash(path) };
}

/** Parse one allow entry: "METHOD /path" with * as one segment and a final /** as everything below. */
export function parseAllowEntry(entry) {
  if (typeof entry !== "string") return { error: "Allow entries must be text in the form \"METHOD /path\"." };
  const space = entry.indexOf(" ");
  if (space <= 0) return { error: "Allow entries must look like \"GET /path\"." };
  const method = entry.slice(0, space);
  const path = entry.slice(space + 1);
  if (!METHODS.includes(method)) return { error: `Allow method may only be one of: ${METHODS.join(", ")}.` };
  if (!path) return { error: "Allow entry needs a path." };
  const problem = pathProblem(path, { wildcards: true });
  if (problem) return { error: `Allow path is not allowed: ${problem}` };
  return { method, path: stripTrailingSlash(path) };
}

function splitSegments(path) {
  return path === "/" ? [] : path.split("/").slice(1);
}

export function pathMatchesPattern(patternPath, requestPath) {
  if (patternPath.endsWith("/**")) {
    const prefix = patternPath === "/**" ? "/" : patternPath.slice(0, -3);
    if (prefix === "/") return true;
    return requestPath === prefix || requestPath.startsWith(`${prefix}/`);
  }
  const patternSegments = splitSegments(patternPath);
  const requestSegments = splitSegments(requestPath);
  if (patternSegments.length !== requestSegments.length) return false;
  return patternSegments.every((segment, index) => segment === "*" || segment === requestSegments[index]);
}

/** Without allow only GET and HEAD are allowed on all paths; a present allow list is the whole rule. */
export function isRequestAllowed(connection, method, requestPath) {
  if (connection?.allow === undefined) return method === "GET" || method === "HEAD";
  if (!Array.isArray(connection.allow)) return false;
  for (const entry of connection.allow) {
    const parsed = parseAllowEntry(entry);
    if (parsed.error || parsed.method !== method) continue;
    if (pathMatchesPattern(parsed.path, requestPath)) return true;
  }
  return false;
}

export function sanitizeLabel(value, max = 40) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
}

export function isControlFreeText(value) {
  return typeof value === "string" && !CONTROL_RE.test(value);
}
