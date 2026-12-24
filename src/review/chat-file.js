// Where hooks keep their small files about a chat. Apart from the rest, so that a hook on a tool call loads almost nothing.
import { createHash } from "node:crypto";
import { join } from "node:path";

/** Files here are removed after two days without a change. */
export function chatFileDir(stateDir) {
  return join(stateDir, "local", "review-work");
}

export function chatFile(stateDir, chatKey, extension) {
  return join(chatFileDir(stateDir), `${createHash("sha256").update(chatKey).digest("hex").slice(0, 32)}.${extension}`);
}
