// Outgoing connection settings in <stateDir>/local/connections.json.
import { isPlainObject } from "../harness-hub/protocol.js";
import { createNamedSettings } from "../named-settings.js";
import {
  EVENTS,
  FORMATS,
  MAX_CONNECTIONS,
  MAX_DESCRIPTION_CHARS,
  MAX_TIMEOUT_SEC,
  checkUrlAddress,
  containsToken,
  headerNameProblem,
  headerValueProblem,
  isControlFreeText,
  looksLikeSecret,
  parseAllowEntry,
  requiresSecretHeader,
  sanitizeLabel,
  validEnvName,
  validName,
} from "./rules.js";

const NAME_RULE = "Connection name must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";
const REQUEST_KEYS = ["url", "headers", "secretHeaders", "allow", "description", "timeoutSec"];
const WEBHOOK_KEYS = ["urlEnv", "format", "events", "description", "timeoutSec"];

function checkDescription(connection) {
  if (!Object.hasOwn(connection, "description")) return undefined;
  const description = connection.description;
  if (typeof description !== "string") return "description must be text.";
  if (!isControlFreeText(description)) return "description must be one line without control characters.";
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return `description is too long; maximum length is ${MAX_DESCRIPTION_CHARS} characters.`;
  }
  return undefined;
}

function checkTimeout(connection) {
  if (!Object.hasOwn(connection, "timeoutSec")) return undefined;
  const value = connection.timeoutSec;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_SEC) {
    return `timeoutSec must be a number greater than 0 and at most ${MAX_TIMEOUT_SEC}.`;
  }
  return undefined;
}

function checkStaticHeaders(headers, seen) {
  if (!isPlainObject(headers)) return "headers must be an object of header names and text values.";
  for (const [name, value] of Object.entries(headers)) {
    const nameProblem = headerNameProblem(name);
    if (nameProblem) return nameProblem;
    if (requiresSecretHeader(name)) {
      return `Header "${name}" must be stored in secretHeaders with an environment variable.`;
    }
    const valueProblem = headerValueProblem(value);
    if (valueProblem) return `${name}: ${valueProblem}`;
    if (looksLikeSecret(value)) {
      return `Header "${name}" looks like it contains a secret; store it in secretHeaders with an environment variable.`;
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) return `Header "${name}" is set twice.`;
    seen.add(lower);
  }
  return undefined;
}

function checkSecretHeaders(secretHeaders, seen) {
  if (!isPlainObject(secretHeaders)) return "secretHeaders must be an object of header names and environment settings.";
  for (const [name, spec] of Object.entries(secretHeaders)) {
    const nameProblem = headerNameProblem(name);
    if (nameProblem) return nameProblem;
    const lower = name.toLowerCase();
    if (seen.has(lower)) return `Header "${name}" is set twice.`;
    seen.add(lower);
    if (!isPlainObject(spec)) return `Secret header "${name}" must be an object with env and optional prefix.`;
    for (const key of Object.keys(spec)) {
      if (key !== "env" && key !== "prefix") {
        return `Secret header "${name}" has an unknown setting "${sanitizeLabel(key, 80)}".`;
      }
    }
    if (!validEnvName(spec.env)) {
      return `Secret header "${name}" needs an environment variable name in env.`;
    }
    if (Object.hasOwn(spec, "prefix")) {
      if (typeof spec.prefix !== "string") return `Secret header "${name}" prefix must be text.`;
      if (!isControlFreeText(spec.prefix)) return `Secret header "${name}" prefix cannot contain control characters.`;
      if (spec.prefix.length > 200) return `Secret header "${name}" prefix is too long.`;
      if (containsToken(spec.prefix)) return `Secret header "${name}" prefix looks like it contains a secret; only the scheme belongs there.`;
    }
  }
  return undefined;
}

function checkAllow(allow) {
  if (!Array.isArray(allow)) return "allow must be an array of \"METHOD /path\" entries.";
  for (let index = 0; index < allow.length; index += 1) {
    const parsed = parseAllowEntry(allow[index]);
    if (parsed.error) return `Allow entry ${index + 1}: ${parsed.error}`;
  }
  return undefined;
}

function checkRequestConnection(connection) {
  const url = checkUrlAddress(connection.url);
  if (url.error) return url.error;
  const headerNames = new Set();
  if (Object.hasOwn(connection, "headers")) {
    const problem = checkStaticHeaders(connection.headers, headerNames);
    if (problem) return problem;
  }
  if (Object.hasOwn(connection, "secretHeaders")) {
    const problem = checkSecretHeaders(connection.secretHeaders, headerNames);
    if (problem) return problem;
  }
  if (Object.hasOwn(connection, "allow")) {
    const problem = checkAllow(connection.allow);
    if (problem) return problem;
  }
  return undefined;
}

function checkWebhookConnection(connection) {
  if (!validEnvName(connection.urlEnv)) {
    return "urlEnv must be an environment variable name such as DISCORD_WEBHOOK.";
  }
  if (!Object.hasOwn(connection, "events")) return "A webhook connection needs events.";
  const events = connection.events;
  if (!Array.isArray(events) || events.length === 0) {
    return "events must be a non-empty array of event names.";
  }
  for (const event of events) {
    if (typeof event !== "string" || !EVENTS.includes(event)) {
      return `events may only contain: ${EVENTS.join(", ")}.`;
    }
  }
  if (Object.hasOwn(connection, "format")) {
    if (typeof connection.format !== "string" || !FORMATS.includes(connection.format)) {
      return `format may only be one of: ${FORMATS.join(", ")}.`;
    }
  }
  return undefined;
}

/** What is wrong with one named connection, or undefined when it is usable. Never echoes secret values. */
export function connectionError(name, connection) {
  if (!validName(name)) return NAME_RULE;
  if (!isPlainObject(connection)) return "Connection must be a JSON object.";
  const hasUrl = Object.hasOwn(connection, "url");
  const hasUrlEnv = Object.hasOwn(connection, "urlEnv");
  if (hasUrl && hasUrlEnv) return "A connection cannot have both url and urlEnv.";
  const isWebhook = hasUrlEnv;
  const allowed = isWebhook ? WEBHOOK_KEYS : REQUEST_KEYS;
  for (const key of Object.keys(connection)) {
    if (!allowed.includes(key)) return `Unknown setting "${sanitizeLabel(key, 80)}".`;
  }
  if (!isWebhook && !hasUrl) return "A connection needs a url or a urlEnv.";
  const descriptionProblem = checkDescription(connection);
  if (descriptionProblem) return descriptionProblem;
  const timeoutProblem = checkTimeout(connection);
  if (timeoutProblem) return timeoutProblem;
  return isWebhook ? checkWebhookConnection(connection) : checkRequestConnection(connection);
}

const settings = createNamedSettings({
  kind: "connections", one: "Connection", max: MAX_CONNECTIONS, maxBytes: 1024 * 1024, entryError: connectionError,
});

export const { pathOf: settingsFile, read: readConnections, save: saveConnection } = settings;

/** Removes one connection. True when it existed. */
export async function removeConnection(stateDir, name) {
  if (!validName(name)) throw new Error(NAME_RULE);
  return settings.remove(stateDir, name);
}
