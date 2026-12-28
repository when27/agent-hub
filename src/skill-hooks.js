import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { HUB_ROOT, currentDepth, readHelperSettings } from "./config.js";
import { harnessOf, isSubagent } from "./harness-report.js";
import { findFilesAvailable, readOperationPresetGuide, skillContext, workspaceCompactContext } from "./skill-context.js";

// Antigravity has no compact event. Inspect only recent step metadata, never
// echo transcript text, and claim each completed checkpoint once. Accept any
// source so automatic (SYSTEM) and manual compactions are both caught.
function latestCheckpoint(path) {
  if (typeof path !== "string" || !/[\\/]transcript\.jsonl$/.test(path)) return;
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    const count = readSync(fd, buf, 0, buf.length, size - buf.length);
    for (const line of buf.toString("utf8", 0, count).split("\n").reverse()) {
      if (!line.includes("CHECKPOINT")) continue;
      let step;
      try { step = JSON.parse(line); } catch { continue; } // partial line
      if (step && typeof step === "object" && step.type === "CHECKPOINT" && step.status === "DONE"
          && Number.isInteger(step.step_index) && step.step_index >= 0) return step.step_index;
    }
  } finally {
    closeSync(fd);
  }
}

// A helper the hub started already has the index in its prompt, so its own startup hook
// stays quiet; it still gets the reload notice after compaction, unless shared skills are off.
function helperProcess() {
  return currentDepth() > 0;
}

const CHECKPOINT_KEPT_MS = 30 * 24 * 60 * 60 * 1000; // a chat that was opened again later gets one more notice

function removeOldCheckpoints(state, now) {
  for (const name of readdirSync(state)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const file = join(state, name);
    try {
      if (now - statSync(file).mtimeMs > CHECKPOINT_KEPT_MS) rmSync(file, { force: true });
    } catch { /* another hook removed it, or it is in use: the next checkpoint tries again */ }
  }
}

function contextFor(source, caller, event) {
  if (!helperProcess()) return skillContext(source, { caller, withPreset: !isSubagent(event) });
  if (source !== "compact") return null;
  if (process.env.AGENT_HUB_SHARED_SKILLS !== "0") return skillContext("compact", { caller });
  if (!findFilesAvailable()) return null;
  return workspaceCompactContext({ management: false, tools: readHelperSettings() });
}

export function hookOutput(event, state = join(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, "local", "skill-checkpoints")) {
  if (event.hook_event_name === "SessionStart") {
    // Claude Code and Codex report startup, resume, clear or compact.
    const source = ["compact", "resume"].includes(event.source) ? event.source : "startup";
    const message = contextFor(source, harnessOf(event, process.env), event);
    if (!message) return {};
    return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message } };
  }
  if (event.hook_event_name === "UserPromptSubmit") {
    if (helperProcess() || process.env.AGENT_HUB_MODE === "skills-only" || isSubagent(event)) return {};
    const note = readOperationPresetGuide(undefined, { caller: harnessOf(event, process.env) });
    if (!note) return {};
    return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note } };
  }
  if (event.hookEventName === "PreInvocation") {
    const parts = [];
    if (!helperProcess() && process.env.AGENT_HUB_MODE !== "skills-only" && event.invocationNum === 0 && !isSubagent(event)) {
      const presetNote = readOperationPresetGuide(undefined, { caller: "antigravity" });
      if (presetNote) parts.push(presetNote);
    }
    let step;
    try { step = latestCheckpoint(event.transcriptPath); } catch { step = undefined; }
    if (step !== undefined) {
      const key = createHash("sha256").update(JSON.stringify([event.transcriptPath, event.conversationId, step])).digest("hex");
      const claim = join(state, key);
      // Already handled: skip the catalog read, so a broken catalog cannot fail every later turn.
      if (!existsSync(claim)) {
        // Build before claiming, so a read error leaves the checkpoint for the next turn.
        const message = contextFor("compact", "antigravity", event);
        if (message) {
          mkdirSync(state, { recursive: true });
          let claimed = true;
          try {
            writeFileSync(claim, "", { flag: "wx" });
          } catch (err) {
            if (err.code === "EEXIST") claimed = false;
            else throw err;
          }
          if (claimed) {
            parts.push(message);
            try { removeOldCheckpoints(state, Date.now()); } catch { /* the notice matters more */ }
          }
        }
      }
    }
    return parts.length ? inject(parts.join("\n\n")) : {};
  }
  if (event.hookEventName === "SessionStart") {
    const message = contextFor("startup", "antigravity", event);
    return message ? inject(message) : {};
  }
  return {};
}

function inject(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}
