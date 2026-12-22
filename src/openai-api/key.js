// The API key of the local OpenAI-compatible endpoint: <stateDir>/local/openai-api.key.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withMutex } from "../locks.js";

/** Here and not in cli.js, because the doctor command must not load the npm packages that the server needs. */
export const DEFAULT_API_PORT = 8791;

function readKey(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Could not read the API key file at ${path}: ${error.code}.`);
  }
  if (/^ahk_[\w-]{43}\r?\n?$/.test(text)) return text.trimEnd();
  throw new Error(`The API key file at ${path} is malformed. Delete it to get a new key the next time.`);
}

/** Creates the key on the first start. The lock makes two starts at once agree on one key. */
export function loadOrCreateApiKey(stateDir) {
  const path = resolve(stateDir, "local", "openai-api.key");
  return withMutex(join(stateDir, "locks"), () => {
    const saved = readKey(path);
    if (saved) return { key: saved, path };
    const key = `ahk_${randomBytes(32).toString("base64url")}`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${key}\n`, { flag: "wx", mode: 0o600 });
    return { key, path };
  });
}
