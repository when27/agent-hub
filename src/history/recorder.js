// Records one helper call as a history run: bounded steps, optional file checkpoint, parsed handoff
// and a saved run file. Nothing here may ever throw into the call.
import { randomUUID } from "node:crypto";
import { isPlainObject } from "../harness-hub/protocol.js";
import { parseHandoff } from "../handoff.js";
import { createLiveTranscript } from "../live-transcript.js";
import { maskKeys } from "../progress.js";
import { beginCheckpoint, finishCheckpoint } from "./checkpoints.js";
import { readHistorySettings } from "./settings.js";
import { createHistory } from "./store.js";

export const RUN_STATUSES = Object.freeze(["done", "failed", "timeout", "cancelled", "refused"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROMPT_MAX = 200000;
const ANSWER_MAX = 200000;
const ERROR_MAX = 20000;
const STEP_MAX = 500;
const STEP_TEXT_MAX = 300;
const STEP_STATE_MAX = 40;

function cut(value, max) {
  if (typeof value !== "string") return value;
  return value.length > max ? value.slice(0, max) : value;
}

/** Text for a saved run. A key in a prompt or an answer must not end up in a file. */
function savedText(value, max) {
  return cut(maskKeys(value), max);
}

function stringOrNull(value) {
  return typeof value === "string" ? value : null;
}

function statusOrFailed(value) {
  return RUN_STATUSES.includes(value) ? value : "failed";
}

function cleanSkills(skills) {
  if (!Array.isArray(skills)) return [];
  return skills.filter((skill) => typeof skill === "string").slice(0, 50).map((skill) => cut(skill, 100));
}

function cleanHandoff(answer) {
  if (typeof answer !== "string" || !answer.trim()) return null;
  try {
    const parsed = parseHandoff(answer);
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  }
}

function cleanCheckpoint(checkpoint) {
  if (!isPlainObject(checkpoint)) return null;
  return {
    state: checkpoint.state,
    files: Array.isArray(checkpoint.files) ? checkpoint.files : [],
    notCovered: Array.isArray(checkpoint.notCovered) ? checkpoint.notCovered : [],
    newFolders: Array.isArray(checkpoint.newFolders) ? checkpoint.newFolders : [],
    reason: checkpoint.reason ?? null,
  };
}

/**
 * Start recording a call. Returns undefined when history is off. For an editing call with
 * checkpoints on, the first folder scan happens synchronously here.
 */
export function startRecording({ stateDir, call, now = Date.now, fs: fsOverride } = {}) {
  try {
    const settings = readHistorySettings(stateDir);
    if (!settings.enabled) return undefined;
    if (!isPlainObject(call)) return undefined;
    const started = now();
    const id = typeof call.id === "string" && UUID_RE.test(call.id) ? call.id : randomUUID();
    const prompt = typeof call.prompt === "string" ? savedText(call.prompt, PROMPT_MAX) : "";
    const transcript = createLiveTranscript();
    const steps = [];
    const byKey = new Map();
    let nextAuto = 0;
    let finished = false;
    let finishPromise;
    let savedRun;

    let token = null;
    if (call.readOnly !== true && settings.checkpoints && typeof call.folder === "string" && call.folder) {
      token = beginCheckpoint({ stateDir, folder: call.folder, now, fs: fsOverride });
    }
    const editToken = token;

    /** One step, or an update of an earlier step with the same key, in the form the live window takes. */
    function item(entry) {
      try {
        if (finished || !isPlainObject(entry)) return;
        const key = entry.key === undefined || entry.key === null ? `auto ${nextAuto++}` : `key ${cut(String(entry.key), 200)}`;
        let step = byKey.get(key);
        if (!step) {
          // Thinking is never stored.
          if ((entry.kind !== "tool" && entry.kind !== "text") || steps.length >= STEP_MAX) return;
          step = { kind: entry.kind, text: "", state: "" };
          byKey.set(key, step);
          steps.push(step);
        }
        if (typeof entry.text === "string") step.text = savedText(entry.append === true ? step.text + entry.text : entry.text, STEP_TEXT_MAX);
        if (typeof entry.state === "string") step.state = cut(entry.state, STEP_STATE_MAX);
      } catch {
        // recording steps must never break a call
      }
    }

    /** One raw output event of an agent program. */
    function event(kind, value) {
      try {
        if (!finished) for (const op of transcript.event(kind, value)) item(op);
      } catch {
        // recording steps must never break a call
      }
    }

    function finish({ status = "done", answer, error, ms } = {}) {
      if (finishPromise) return finishPromise;
      for (const op of transcript.finish()) item(op);
      finished = true;
      finishPromise = (async () => {
        try {
          const checkpoint = editToken ? cleanCheckpoint(finishCheckpoint(editToken, { now, fs: fsOverride })) : null;
          const answerText = typeof answer === "string" ? savedText(answer, ANSWER_MAX) : null;
          const errorText = error === undefined || error === null ? null : savedText(String(error), ERROR_MAX);
          const elapsed = Number.isFinite(ms) && ms >= 0 ? ms : Math.max(0, now() - started);
          const run = {
            v: 1,
            id,
            parent: stringOrNull(call.parent),
            panel: stringOrNull(call.panel),
            at: typeof call.at === "string" && call.at ? call.at : new Date(started).toISOString(),
            ms: elapsed,
            caller: stringOrNull(call.caller),
            agent: stringOrNull(call.agent),
            model: stringOrNull(call.model),
            effort: stringOrNull(call.effort),
            // What the caller chose, without the defaults: a replay asks for the same again.
            asked: { model: stringOrNull(call.asked?.model), effort: stringOrNull(call.asked?.effort) },
            role: stringOrNull(call.role),
            readOnly: call.readOnly === true,
            alibaba: call.alibaba === true,
            provider: stringOrNull(call.provider),
            profile: stringOrNull(call.profile),
            skills: cleanSkills(call.skills),
            timeoutSec: Number.isFinite(call.timeoutSec) ? call.timeoutSec : null,
            folder: stringOrNull(call.folder),
            prompt,
            status: statusOrFailed(status),
            answer: answerText,
            error: errorText,
            handoff: cleanHandoff(answerText),
            steps: steps.map((step) => ({ ...step })),
            checkpoint,
          };
          savedRun = run;
          try {
            const history = createHistory({ stateDir, now });
            await history.saveRun(run);
            await history.pruneIfDue();
          } catch {
            // a failed history write must never fail the call
          }
          return run;
        } catch {
          return savedRun ?? null;
        }
      })();
      return finishPromise;
    }

    return { item, event, finish };
  } catch {
    return undefined;
  }
}
