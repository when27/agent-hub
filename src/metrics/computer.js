// Computer-wide tool statistics from the chat logs kept by four agent apps.
//
// This complements the hub's own call log report (report.js): it counts tool calls in the
// chat logs of Claude Code, Codex, Antigravity and DeepSeek Harness, split into hub, other
// and unknown. Only tool names and opaque hashed ids are looked at. No prompts, arguments,
// paths, file names or chat text are kept, returned or logged, and nothing is sent anywhere.
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseSince } from "./report.js";
import {
  HARNESS_DEFINITIONS,
  collectHarnessLogs,
  createScanContext,
  resolveComputerLimits,
} from "./chat-logs.js";

export const COMPUTER_STATS_VERSION = 1;

function titleFor(id, fallback) {
  const known = HARNESS_DEFINITIONS.find((harness) => harness.id === id);
  if (known) return known.title;
  return typeof fallback === "string" && fallback.trim() ? fallback.trim() : String(id ?? "App");
}

/**
 * Count tool calls in the chat logs of Claude Code, Codex, Antigravity and DeepSeek Harness.
 *
 * `since` accepts the same ranges as readCallMetrics: "1h", "24h", "7d", "30d" or "all".
 * Only log files modified inside the window are read, newest first, and only log lines whose
 * own time is inside the window are counted (a missing or bad line time falls back to the
 * file's modification time). Limits are injectable through `limits`.
 */
export async function collectComputerStats(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("collectComputerStats expects an options object.");
  }
  const { home, env = process.env, since = "7d", now = Date.now(), limits } = options;
  let resolvedHome;
  if (home === undefined || home === null) {
    resolvedHome = homedir();
  } else if (typeof home === "string" && home.trim() !== "") {
    resolvedHome = resolve(home);
  } else {
    throw new Error("home must be a non-empty folder path.");
  }
  if (!resolvedHome) throw new Error("home must be a non-empty folder path.");
  if (!env || typeof env !== "object" || Array.isArray(env)) throw new Error("env must be an object.");
  if (typeof now !== "number" || !Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) {
    throw new Error("now must be a finite epoch time in milliseconds.");
  }
  if (typeof since !== "string") {
    // parseSince reports the documented range error without touching the filesystem.
    parseSince(since, { now });
  }
  const range = since.trim().toLowerCase();
  const sinceMs = parseSince(range, { now });
  const resolvedLimits = resolveComputerLimits(limits);
  const context = createScanContext({
    home: resolvedHome,
    env,
    sinceMs,
    now,
    limits: resolvedLimits,
  });
  const harnesses = collectHarnessLogs(context);
  const totals = { hub: 0, other: 0, unknown: 0 };
  let limited = false;
  for (const harness of harnesses) {
    totals.hub += harness.toolCalls.hub;
    totals.other += harness.toolCalls.other;
    totals.unknown += harness.toolCalls.unknown;
    if (harness.skipped.tooLarge > 0 || harness.skipped.notReached > 0) limited = true;
  }
  return {
    version: COMPUTER_STATS_VERSION,
    since: range,
    sinceMs,
    generatedAt: new Date(now).toISOString(),
    harnesses,
    totals,
    limited,
  };
}

function count(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function plural(value, word) {
  return `${value} ${word}${value === 1 ? "" : "s"}`;
}

function skippedParts(skipped) {
  const parts = [];
  const tooLarge = count(skipped?.tooLarge);
  const unreadable = count(skipped?.unreadable);
  const notReached = count(skipped?.notReached);
  if (tooLarge > 0) parts.push(`${tooLarge} too large`);
  if (unreadable > 0) parts.push(`${unreadable} unreadable`);
  if (notReached > 0) parts.push(`${notReached} not checked`);
  return parts;
}

/** Render a deterministic, plain-English summary from a collectComputerStats report. */
export function formatComputerStats(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new TypeError("formatComputerStats expects a report object.");
  }
  const range = typeof report.since === "string" && report.since ? report.since : "all";
  const harnesses = Array.isArray(report.harnesses)
    ? report.harnesses.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
    : [];
  const totals = report.totals && typeof report.totals === "object" ? report.totals : {};
  const hub = count(totals.hub);
  const other = count(totals.other);
  const unknown = count(totals.unknown);
  const all = hub + other + unknown;
  const share = all > 0 ? `${((hub / all) * 100).toFixed(1)}%` : "0%";

  const lines = [
    `Computer-wide tool statistics from chat logs (range: ${range})`,
    "Apps covered: four apps only (Claude Code, Codex, Antigravity, DeepSeek Harness).",
  ];
  const missing = [];
  const skipped = { tooLarge: 0, unreadable: 0, notReached: 0 };
  for (const harness of harnesses) {
    const title = titleFor(harness.id, harness.title);
    if (harness.status === "missing") {
      missing.push(title);
      lines.push(`${title}: no logs found on this computer`);
      continue;
    }
    const tools = harness.toolCalls && typeof harness.toolCalls === "object" ? harness.toolCalls : {};
    const skip = harness.skipped && typeof harness.skipped === "object" ? harness.skipped : {};
    skipped.tooLarge += count(skip.tooLarge);
    skipped.unreadable += count(skip.unreadable);
    skipped.notReached += count(skip.notReached);
    const parts = skippedParts(skip);
    const status = harness.status === "partial" ? "partial" : "ok";
    const suffix = parts.length > 0 ? ` | not fully read: ${parts.join(", ")}` : "";
    lines.push(
      `${title}: ${plural(count(harness.chats), "chat")} in ${plural(count(harness.files), "file")} | ` +
        `hub ${count(tools.hub)}, other ${count(tools.other)}, unknown ${count(tools.unknown)} | ${status}${suffix}`,
    );
  }

  lines.push(
    `Total: hub ${hub}, other ${other}, unknown ${unknown} (${all} tool calls)`,
    `Hub share: ${share} of all counted tool calls`,
  );

  const coverage = [];
  coverage.push("Coverage: this counts tool names in chat logs only, for the four apps above; other AI programs are not included.");
  if (harnesses.length === 0) {
    coverage.push("No app results were included in this report.");
  } else if (missing.length > 0) {
    coverage.push(`No logs found here for: ${missing.join(", ")}.`);
  } else {
    coverage.push("Log folders were found for all four apps.");
  }
  const skippedTotal = skipped.tooLarge + skipped.unreadable + skipped.notReached;
  if (skippedTotal > 0) {
    const parts = skippedParts(skipped);
    coverage.push(`Skipped or not checked: ${parts.join(", ")}. The counts may be incomplete.`);
  } else {
    coverage.push("No files were skipped or left unchecked.");
  }
  if (report.limited === true) coverage.push("Limits were hit, so this is not a complete count.");
  coverage.push("Unknown means the tool name could not be matched to the hub or a known tool.");
  coverage.push("Only tool names were counted. No prompts, arguments, paths or chat text were kept, and nothing was stored or sent.");
  lines.push(...coverage);
  return lines.join("\n");
}
