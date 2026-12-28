// Reads the model and thinking effort from the end of a harness transcript.
// Never reads more than the last 256 KB and never throws.
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { LIMITS } from "./protocol.js";

const MAX_BYTES = 256 * 1024;

function nothing() {
  return { model: null, effort: null };
}

function clamp(value, max) {
  if (typeof value !== "string" || !value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max - 1) + "…" : trimmed;
}

function readTail(path) {
  if (typeof path !== "string" || !path || !isAbsolute(path) || !/\.jsonl$/i.test(path)) return undefined;
  const link = lstatSync(path);
  if (link.isSymbolicLink() || !link.isFile()) return undefined;
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size <= 0) return { text: "", cut: false };
    const length = Math.min(stat.size, MAX_BYTES);
    const offset = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, offset + read);
      if (count <= 0) break;
      read += count;
    }
    return { text: buffer.subarray(0, read).toString("utf8"), cut: offset > 0 };
  } finally {
    closeSync(fd);
  }
}

function effortOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.level === "string") return value.level;
  return null;
}

function fromLine(line) {
  if (!line || typeof line !== "object" || Array.isArray(line)) return undefined;
  if (line.type === "assistant") {
    if (line.isSidechain === true) return undefined;
    const model = line.message && typeof line.message === "object" ? line.message.model : undefined;
    if (model === "<synthetic>") return undefined;
    return { model: typeof model === "string" ? model : null, effort: effortOf(line.effort) };
  }
  if (line.type === "turn_context") {
    const payload = line.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    return {
      model: typeof payload.model === "string" ? payload.model : null,
      effort: effortOf(payload.effort),
    };
  }
  return undefined;
}

/** The newest model and effort in the last 256 KB of a regular .jsonl transcript. */
export function readModel(path) {
  try {
    const tail = readTail(path);
    if (!tail) return nothing();
    const lines = tail.text.split("\n");
    if (tail.cut) lines.shift();
    let model = null;
    let effort = null;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const raw = lines[index].trim();
      if (!raw) continue;
      let parsed;
      try {
        parsed = JSON.parse(raw.replace(/\r$/, ""));
      } catch {
        continue;
      }
      const found = fromLine(parsed);
      if (!found) continue;
      if (!model) model = clamp(found.model, LIMITS.model);
      if (!effort) effort = clamp(found.effort, LIMITS.effort);
      if (model && effort) break;
    }
    return { model, effort };
  } catch {
    return nothing();
  }
}
