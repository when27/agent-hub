import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HUB_ROOT } from "./config.js";

const directory = join(HUB_ROOT, "logs", "sessions");
const validId = id => typeof id === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$/.test(id);

export function readReply(format, stdout) {
  if (!format) return { text: stdout };
  let id, text;
  if (format === "claude" || format === "agy") {
    const result = JSON.parse(stdout);
    if (result.is_error || result.status === "error") throw new Error("Helper reported an error.");
    id = result.session_id ?? result.conversation_id;
    text = result.result ?? result.response;
  } else {
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (format === "dsh" && event.type === "final") {
        id = event.sessionId;
        text = event.text;
      }
      if (format === "codex") {
        if (event.type === "thread.started") id = event.thread_id;
        if (event.type === "item.completed" && event.item?.type === "agent_message") text = event.item.text;
        if (event.type === "turn.failed") throw new Error("Codex turn failed.");
      }
    }
  }
  if (typeof text !== "string") throw new Error(`Missing final reply from ${format}.`);
  return { id: validId(id) ? id : undefined, text };
}

// Only one call at a time can borrow a conversation. Parallel calls get
// independent scratch sessions and cannot replace the main conversation.
export function openSession({
  policy, caller, agentName, model, cwd, scope = process.env.AGENT_HUB_SCOPE || "cli",
  sessionId, fresh, dir = directory, now = Date.now,
}) {
  const standalone = { id: sessionId, scope: randomUUID(), finish() {} };
  if (sessionId || !policy || !policy.maxCalls) return standalone;
  const folder = resolve(cwd);
  const key = createHash("sha256").update(JSON.stringify([
    scope, caller, agentName, model, process.platform === "win32" ? folder.toLowerCase() : folder,
  ])).digest("hex");
  const file = join(dir, key + ".json");
  const lock = join(dir, key + ".lock");
  const start = now();
  const lifetime = policy.maxMinutes * 60000;
  mkdirSync(dir, { recursive: true });
  // Sweep expired metadata, including locks left by crashed processes.
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.(json|lock)$/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (start - statSync(path).mtimeMs > Math.max(lifetime, 7200000)) unlinkSync(path);
    } catch { /* Another process may have finished. */ }
  }
  try {
    writeFileSync(lock, "", { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") return standalone;
    throw error;
  }
  let previous;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (!fresh && validId(saved.id) && saved.calls < policy.maxCalls &&
        start - saved.updated < policy.idleMinutes * 60000 && start - saved.created < lifetime) {
      previous = saved;
    }
  } catch { /* Missing or malformed metadata starts a new session. */ }
  const childScope = previous?.scope || randomUUID();
  return {
    id: previous?.id,
    scope: childScope,
    finish(id) {
      try {
        // Never replay a failed task automatically. It may already have edited files.
        if (!validId(id)) {
          try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
          return;
        }
        writeFileSync(file, JSON.stringify({
          id, scope: childScope, created: previous?.created ?? start, updated: now(),
          calls: (previous?.calls ?? 0) + 1,
        }), { mode: 0o600 });
      } finally {
        unlinkSync(lock);
      }
    },
  };
}
