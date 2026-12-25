import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HUB_ROOT } from "./config.js";
import { askGemini } from "./gemini.js";
import { createBudget } from "./gemini-budget.js";

const local = join(HUB_ROOT, "local");

// Parse only the hub's dedicated file. Never export a key into child process environments.
function localKey() {
  let key;
  try {
    const line = readFileSync(join(local, ".env"), "utf8").match(/^\s*GEMINI_API_KEY\s*=\s*([^\r\n]*)$/m);
    key = line?.[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  } catch { /* Give the same setup instructions for missing and inaccessible files. */ }
  if (!key || key === "REPLACE_WITH_YOUR_GEMINI_API_KEY" || /\s/.test(key)) {
    throw new Error("Set GEMINI_API_KEY in agent-hub/local/.env. On a new device run npm run setup:gemini first.");
  }
  return key;
}

// Gemini's REST API is stateless. Only this MCP server keeps the conversation in memory.
// No prompts, source snippets or answers are written to the budget or session metadata.
export class GeminiReader {
  #chats = new Map();
  #shutdown = new AbortController();

  constructor({ key = localKey, dir = join(local, "usage"), fetchImpl } = {}) {
    this.key = key;
    this.dir = dir;
    this.fetchImpl = fetchImpl;
  }

  async run({ cwd, prompt, model, session, monthlyUsd, timeoutMs, idleMinutes, signal: callerSignal, onStep, onUsage }) {
    const slot = session.slot;
    const old = this.#chats.get(slot);
    const previous = old && old.id === session.id ? old : undefined;
    if (old) {
      clearTimeout(old.timer);
      this.#chats.delete(slot);
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([this.#shutdown.signal, timeoutSignal, ...(callerSignal ? [callerSignal] : [])]);
    try {
      const { text, history } = await askGemini({
        cwd, prompt, model, signal, apiKey: this.key(), history: previous?.history ?? [],
        budget: createBudget({ dir: this.dir, monthlyUsd }), fetchImpl: this.fetchImpl,
        ...(onStep ? { onStep } : {}),
        onUsage,
      });
      signal.throwIfAborted();
      const id = previous?.id ?? randomUUID();
      if (slot) {
        const timer = setTimeout(() => this.#chats.delete(slot), idleMinutes * 60000);
        timer.unref();
        this.#chats.set(slot, { id, history, timer });
      }
      return { id, text };
    } catch (err) {
      if (callerSignal?.aborted) {
        const cancelled = new Error("was cancelled by the caller.");
        cancelled.name = "AbortError";
        cancelled.cancelled = true;
        throw cancelled;
      }
      if (timeoutSignal.aborted && !this.#shutdown.signal.aborted) {
        const timeout = new Error(`timed out after ${timeoutMs / 1000}s.`);
        timeout.name = "TimeoutError";
        timeout.timedOut = true;
        throw timeout;
      }
      throw err;
    }
  }

  close() {
    this.#shutdown.abort();
    for (const chat of this.#chats.values()) clearTimeout(chat.timer);
    this.#chats.clear();
  }
}
