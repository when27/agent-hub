// The Node side of the Agent Hub Manager window. The window starts `updater.js gui --app`, reads one JSON line per
// message from its stdout and keeps its stdin open. The key goes through that pipe, never through a command line.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { isAlive as defaultIsAlive, withMutex } from "../locks.js";
import { refreshApp } from "./app.js";
import { launch } from "./gui.js";
import { managerHome } from "./platform.js";
import { atomic, read } from "./transaction.js";

const RAISE_TIMEOUT_MS = 1500;

function readRecord(file) {
  try {
    const record = JSON.parse(read(file));
    const valid = Number.isSafeInteger(record?.pid) && Number.isInteger(record.port) && record.port > 0 &&
      record.port < 65536 && /^[a-f0-9]{64}$/.test(record.raiseKey);
    return valid ? record : null;
  } catch {
    return null;
  }
}

/** Bring an already open manager window to the front. False when none answers. */
async function raiseRunning(file, isAlive) {
  const record = readRecord(file);
  if (!record || !isAlive(record.pid)) return false;
  try {
    const answer = await fetch(`http://127.0.0.1:${record.port}/raise`, {
      method: "POST",
      headers: { Authorization: "Bearer " + record.raiseKey },
      redirect: "error",
      signal: AbortSignal.timeout(RAISE_TIMEOUT_MS),
    });
    // After a crash another program may have got the old port.
    return answer.ok && (await answer.json())?.raised === true;
  } catch {
    return false;
  }
}

/** Serve one manager window until it closes its end of the pipe. A running action still finishes. */
export async function serveApp({
  input = process.stdin, output = process.stdout, home, isAlive = defaultIsAlive, options = {}, run,
} = {}) {
  const say = (message) => output.write(JSON.stringify(message) + "\n");
  output.on?.("error", () => { /* the window closed first */ });
  const dir = managerHome(home);
  const file = join(dir, "app.json");
  const raiseKey = randomBytes(32).toString("hex");
  let server;
  let windowClosed = false;
  const close = () => {
    windowClosed = true;
    server?.close();
  };
  for (const event of ["end", "close", "error"]) input.once(event, close);
  input.resume();
  try {
    // Two clicks at once must not open two windows.
    await withMutex(join(dir, "app-lock"), async () => {
      if (await raiseRunning(file, isAlive)) return;
      const started = await launch(false, run, false, {
        ...options, home, keepOpen: true, raise: { key: raiseKey, run: () => say({ type: "raise" }) },
      });
      server = started.server;
      // After the window is gone, an answered action must not keep the server open on an idle connection.
      server.on("request", (_request, response) => response.once("finish", () => {
        if (windowClosed) setImmediate(() => server.closeIdleConnections());
      }));
      const { origin, hash } = new URL(started.url);
      atomic(file, JSON.stringify({ pid: process.pid, port: server.address().port, raiseKey }));
      say({ type: "ready", origin, key: hash.slice(1) });
    });
  } catch {
    server?.close();
    say({ type: "error", message: "The manager could not start. Run agent-hub doctor for details." });
    return null;
  }
  if (!server) {
    say({ type: "running" });
    return null;
  }
  // The record stays: nobody answers its key any more, and the next window replaces it.
  if (windowClosed || input.readableEnded || input.destroyed) server.close();
  try { await refreshApp({ home }); } catch { /* the next start tries again */ }
  return server;
}
