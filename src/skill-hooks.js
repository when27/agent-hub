import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { HUB_ROOT } from "./config.js";
import { skillContext } from "./skill-context.js";

// Antigravity has no compact event. Inspect only recent step metadata, never
// echo transcript text, and claim each completed checkpoint once.
function latestCheckpoint(path) {
  if (!path || !/[\\/]transcript\.jsonl$/.test(path)) return;
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    const count = readSync(fd, buf, 0, buf.length, size - buf.length);
    for (const line of buf.toString("utf8", 0, count).split("\n").reverse()) {
      if (!line.includes("CHECKPOINT")) continue;
      let step;
      try { step = JSON.parse(line); } catch { continue; } // partial line
      if (step.type === "CHECKPOINT" && step.source === "SYSTEM" && step.status === "DONE"
          && Number.isInteger(step.step_index)) return step.step_index;
    }
  } finally {
    closeSync(fd);
  }
}

export function hookOutput(event, state = join(HUB_ROOT, "local", "skill-checkpoints")) {
  if (event.hook_event_name === "SessionStart") {
    return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: skillContext() } };
  }
  if (event.hookEventName === "PreInvocation") {
    let step;
    try { step = latestCheckpoint(event.transcriptPath); } catch { return {}; }
    if (step === undefined) return {};
    const message = skillContext();
    const key = createHash("sha256").update(JSON.stringify([event.transcriptPath, event.conversationId, step])).digest("hex");
    mkdirSync(state, { recursive: true });
    try {
      writeFileSync(join(state, key), "", { flag: "wx" });
    } catch (err) {
      if (err.code === "EEXIST") return {};
      throw err;
    }
    return inject(message);
  }
  return event.hookEventName === "SessionStart" ? inject(skillContext()) : {};
}

function inject(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}
