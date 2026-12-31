import fs from "node:fs";
import { basename, join } from "node:path";
import { atomic, read } from "./transaction.js";

const FAILURE_FILE = "last-failure.json";

/**
 * Why an action failed, in one line. The hub's own errors say it best. A parser quotes the file it read, which can hold
 * keys, and a failed program its whole command, so those only get a short text.
 */
export function failureText(error) {
  if (error instanceof SyntaxError) return "Invalid configuration. Check file syntax.";
  const code = String(error?.code ?? "");
  if (error?.syscall && error.path) {
    const advice = code === "ENOSPC" ? " The disk is full."
      : ["EPERM", "EBUSY", "EACCES"].includes(code) ? " Close programs that use it and try again." : "";
    return `Could not use ${basename(String(error.path))} (${code}).${advice}`;
  }
  const isOwn = Object.getPrototypeOf(error ?? {}) === Error.prototype && !code && error.status === undefined;
  const isMistypedCommand = code.startsWith("ERR_PARSE_ARGS");
  if ((isOwn && error.message) || isMistypedCommand) return error.message.split("\n")[0].slice(0, 500);
  return `Something unexpected went wrong (${code || error?.name || "unknown error"}).`;
}

/** Keeps the reason for `doctor`: the window that showed it is closed by then. */
export function noteFailure(dir, action, error) {
  try {
    atomic(join(dir, FAILURE_FILE), JSON.stringify({ action, at: Date.now(), message: failureText(error) }) + "\n");
  } catch {
    // The error itself still reaches the user.
  }
}

export function forgetFailure(dir) {
  try {
    fs.rmSync(join(dir, FAILURE_FILE), { force: true });
  } catch {
    // In use right now. An old reason in doctor does no harm, a finished run that counts as failed would.
  }
}

/** One line about the last install, update or repair when it failed, or null. */
export function lastFailure(dir) {
  try {
    const { action, at, message } = JSON.parse(read(join(dir, FAILURE_FILE)));
    return `The last ${action} stopped on ${new Date(at).toLocaleString()}: ${message}`;
  } catch {
    return null; // none, or not readable
  }
}
