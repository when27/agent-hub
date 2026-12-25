// Compact structured handoff shared by specialist roles. It carries evidence and suggested
// actions between an auditor, test writer, debloater, and the orchestrator; it never grants
// permissions or executes anything.
import { LOCATION_PATTERN, SEVERITIES } from "./pipeline/billboard.js";

export const HANDOFF_VERSION = 1;
export const HANDOFF_MAX_BYTES = 32 * 1024;
export const HANDOFF_MAX_FINDINGS = 100;
export const HANDOFF_ROLES = Object.freeze(["none", "test-writer", "debloater"]);
export const HANDOFF_KEYS = Object.freeze(["version", "requestedRole", "findings"]);
export const HANDOFF_FINDING_KEYS = Object.freeze(["location", "severity", "issue", "action", "evidence"]);

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cleanText(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL.test(value);
}

/** Why a handoff object is invalid, or undefined when it is valid. Never throws. */
export function handoffError(value) {
  try {
    if (!isPlainObject(value)) return "Handoff must be a JSON object.";
    let size;
    try { size = Buffer.byteLength(JSON.stringify(value), "utf8"); } catch { return "Handoff could not be serialized."; }
    if (size > HANDOFF_MAX_BYTES) return `Handoff is ${size} bytes, above the ${HANDOFF_MAX_BYTES}-byte limit.`;
    const unknown = Object.keys(value).find((key) => !HANDOFF_KEYS.includes(key));
    if (unknown !== undefined) return `Handoff has unknown key ${JSON.stringify(unknown)}. Allowed keys: ${HANDOFF_KEYS.join(", ")}.`;
    if (value.version !== HANDOFF_VERSION) return `Handoff version must be ${HANDOFF_VERSION}.`;
    if (!HANDOFF_ROLES.includes(value.requestedRole)) {
      return `Handoff requestedRole must be one of: ${HANDOFF_ROLES.join(", ")}.`;
    }
    if (!Array.isArray(value.findings)) return "Handoff findings must be an array.";
    if (value.findings.length > HANDOFF_MAX_FINDINGS) {
      return `Handoff has ${value.findings.length} findings; the limit is ${HANDOFF_MAX_FINDINGS}.`;
    }
    for (let index = 0; index < value.findings.length; index += 1) {
      const finding = value.findings[index];
      const label = `findings[${index}]`;
      if (!isPlainObject(finding)) return `${label} must be an object.`;
      const extra = Object.keys(finding).find((key) => !HANDOFF_FINDING_KEYS.includes(key));
      if (extra !== undefined) {
        return `${label} has unknown key ${JSON.stringify(extra)}. Allowed keys: ${HANDOFF_FINDING_KEYS.join(", ")}.`;
      }
      if (typeof finding.location !== "string" || finding.location.length > 400 || !LOCATION_PATTERN.test(finding.location)) {
        return `${label}.location must be a relative path with a line, such as "src/file.js:42".`;
      }
      if (!SEVERITIES.includes(finding.severity)) {
        return `${label}.severity must be one of: ${SEVERITIES.join(", ")}.`;
      }
      for (const [key, max] of [["issue", 1000], ["action", 1000], ["evidence", 2000]]) {
        if (!cleanText(finding[key], max)) {
          return `${label}.${key} must be non-empty text up to ${max} characters without control characters.`;
        }
      }
    }
    return undefined;
  } catch {
    return "Handoff could not be read.";
  }
}

function fencedBlocks(text) {
  const blocks = [];
  let open = null;
  for (const line of text.split(/\r?\n/)) {
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!match) continue;
      if (match[1][0] === "`" && match[2].includes("`")) continue;
      open = {
        marker: match[1][0],
        length: match[1].length,
        language: match[2].trim().split(/\s+/)[0].toLowerCase(),
        lines: [],
      };
      continue;
    }
    const closing = new RegExp(`^ {0,3}${open.marker}{${open.length},}[ \\t]*$`);
    if (closing.test(line)) {
      blocks.push({ language: open.language, content: open.lines.join("\n") });
      open = null;
    } else {
      open.lines.push(line);
    }
  }
  return blocks;
}

/** The value of the last fenced JSON block, or of the whole text when it has no blocks. Undefined when that is no JSON. */
export function lastJsonBlock(text) {
  const blocks = fencedBlocks(text);
  const explicitJson = blocks.filter((block) => block.language === "json");
  const candidates = explicitJson.length ? explicitJson : blocks.filter((block) => block.language === "");
  const raw = candidates.length ? candidates[candidates.length - 1].content.trim() : (blocks.length ? "" : text.trim());
  try { return JSON.parse(raw); } catch { return undefined; }
}

/** Extract the last fenced JSON block, or parse the whole text as JSON. */
export function parseHandoff(text) {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "Handoff text is empty." };
  if (text.length > HANDOFF_MAX_BYTES * 2) return { ok: false, error: "Handoff text is too large." };
  const value = lastJsonBlock(text);
  if (value === undefined) return { ok: false, error: "Handoff is not valid JSON." };
  const error = handoffError(value);
  return error ? { ok: false, error } : { ok: true, value };
}
