// Persistent agent CLI processes owned by one MCP server. Each worker holds one conversation slot
// (a stable session key) and is reused only while its native conversation id still matches.
import { spawn } from "cross-spawn";
import { createWriteStream } from "node:fs";
import { SUB_HELPER_ENV, WORKSPACE_ROOT_ENV } from "./config.js";
import { programFile } from "./executable-lookup.js";
import { guardHelper, releaseHelper } from "./helper-guard.js";
import { stopWindowsTree } from "./process-tree.js";
import { createProtocol, protocolKind } from "./protocols.js";
import { noteEvent } from "./progress.js";

const traceStreams = new Map();

/**
 * With AGENT_HUB_TRACE set to a file path, every line a helper prints is appended there as
 * "<agent>\t<line>" (debugging). It holds raw output, file contents included: keep it private.
 * Helpers the hub starts do not inherit the variable, so one process writes the file.
 */
export function trace(name, line) {
  const file = process.env.AGENT_HUB_TRACE;
  if (!file) return;
  try {
    let stream = traceStreams.get(file);
    if (!stream) {
      stream = createWriteStream(file, { flags: "a" });
      stream.on("error", () => { /* tracing must never break a call */ });
      traceStreams.set(file, stream);
    }
    stream.write(`${name}\t${line}\n`);
  } catch { /* tracing must never break a call */ }
}

/**
 * Split a text stream into trimmed, non-empty lines. Each chunk is scanned once, so a long line
 * that arrives in many chunks costs linear time. A line longer than maxLine is dropped whole (up to
 * its newline) and sets hasSkipped; pass Infinity when every line matters. flush() hands over a last line with no newline.
 */
export function lineSplitter(onLine, maxLine = Infinity) {
  let pending = [];
  let pendingLength = 0;
  let skipping = false;
  const emit = (line) => {
    const text = line.trim();
    if (text) onLine(text);
  };
  const push = (chunk) => {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf("\n", start)) >= 0) {
      const piece = chunk.slice(start, nl);
      start = nl + 1;
      if (skipping) skipping = false;
      else emit(pending.length ? pending.join("") + piece : piece);
      pending = [];
      pendingLength = 0;
    }
    if (skipping || start >= chunk.length) return;
    pending.push(chunk.slice(start));
    pendingLength += chunk.length - start;
    if (pendingLength > maxLine) {
      pending = [];
      pendingLength = 0;
      skipping = true;
      push.hasSkipped = true;
    }
  };
  push.flush = () => {
    if (!skipping && pending.length) emit(pending.join(""));
    pending = [];
    pendingLength = 0;
    skipping = false;
  };
  return push;
}

/** The error a cancelled call fails with. */
export function cancelledError() {
  const err = new Error("was cancelled by the caller.");
  err.cancelled = true;
  return err;
}

const GRACE_MS = 3000;
const TAIL = 2000;
const live = new Set(); // children started by any pool in this process that have not exited yet
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Last resort: the hub is going away, so take every remaining worker tree with it.
  process.on("exit", () => { for (const child of live) killTree(child); });
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

// Force-stop a helper and everything it started. On Windows the pid is usually cmd.exe running an
// npm .cmd shim, so the whole tree has to go (taskkill needs the root alive to find the tree).
// Elsewhere helpers lead their own process group, which may outlive its leader, so it is always
// signalled.
export function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      if (!exited(child)) stopWindowsTree(child.pid);
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { if (!exited(child)) child.kill("SIGKILL"); }
    }
  } catch { /* already gone */ }
}

/** As killTree, and lets go of the output: something that the helper started may live on and keep it open. */
export function killAndLetGo(child) {
  killTree(child);
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Stop this program with the hub if it is still running then. When the hub is killed, too, except for one that `isBrief`. */
export function trackChild(child, { isBrief = false } = {}) {
  installExitHook();
  live.add(child);
  if (!isBrief) guardHelper(child.pid);
  const forget = () => {
    live.delete(child);
    releaseHelper(child.pid);
  };
  child.on("exit", forget);
  child.on("error", forget); // a failed spawn may never emit exit
}

/** How many helpers this process started have not exited yet (worker grace periods included). */
export function liveChildCount() {
  return live.size;
}

/** Kill every helper tree this process started that is still running (hub shutdown, Ctrl+C). */
export function killAllChildren() {
  for (const child of live) killTree(child);
  live.clear();
}

// Process-wide shutdown callbacks, installed on first use so test servers do not pile up listeners.
const SHUTDOWN_EXIT_MS = 10000;
const shutdownCallbacks = new Set();
let shutdownInstalled = false;
let shuttingDown = false;

function runAllShutdownCallbacks() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const callback of [...shutdownCallbacks]) {
    try { callback(); } catch { /* shutdown must continue for the others */ }
  }
  shutdownCallbacks.clear();
  // Handling a signal turns off Node's own exit, so leave once the helpers had time to stop.
  setTimeout(() => process.exit(0), SHUTDOWN_EXIT_MS).unref();
}

/**
 * Run `callback` once when the MCP client closes this process (stdin end/close) or the process
 * gets SIGINT, SIGTERM or SIGHUP. Returns an idempotent trigger for an earlier connection close.
 */
export function onShutdown(callback) {
  let active = true;
  const trigger = () => {
    if (!active) return;
    active = false;
    shutdownCallbacks.delete(trigger);
    try { callback(); } catch { /* shutdown must still stop the process */ }
  };
  if (shuttingDown) {
    trigger();
    return trigger;
  }
  shutdownCallbacks.add(trigger);
  if (!shutdownInstalled) {
    shutdownInstalled = true;
    process.stdin.on("end", runAllShutdownCallbacks);
    process.stdin.on("close", runAllShutdownCallbacks);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, runAllShutdownCallbacks);
  }
  return trigger;
}

/** Signal for one tool call: the hub's stop signal, plus the client's cancel signal when present. */
export function callSignal(stoppingSignal, extra) {
  return extra?.signal ? AbortSignal.any([stoppingSignal, extra.signal]) : stoppingSignal;
}

function tail(text, n = TAIL) {
  const t = (text || "").trim();
  return t.length > n ? "…" + t.slice(-n) : t;
}

class Worker {
  constructor({ agent, cwd, model, effort, sessionId, readOnly, env, switchedOff, signature, graceMs, onGone }) {
    this.name = agent.name || agent.command;
    this.kind = protocolKind(agent);
    this.signature = signature;
    this.id = sessionId;
    this.graceMs = graceMs;
    this.onGone = onGone;
    this.busy = false;
    this.alive = true;
    this.retired = false;
    this.started = false;
    this.pending = null;
    this.stderr = "";
    this.lastUsed = Date.now();
    this.activity = null; // { last } of the current turn, updated on every line the agent prints
    this.exited = new Promise(resolve => { this.markExited = resolve; });

    this.protocol = createProtocol({
      agent, cwd, model, effort, sessionId, readOnly, helperEnv: env, switchedOff,
      send: obj => this.send(obj),
      done: reply => this.done(reply),
      fail: err => this.fail(err),
    });

    const child = spawn(programFile(agent.command, env), this.protocol.args, {
      cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    this.child = child;
    this.pid = child.pid;
    trackChild(child);

    child.stdin.on("error", () => { /* EPIPE after exit is reported through close */ });
    // Protocol events can be large (a whole file in a tool result), so no line is dropped here.
    child.stdout.setEncoding("utf8").on("data", lineSplitter(line => this.line(line)));
    child.stderr.setEncoding("utf8").on("data", d => { this.stderr = (this.stderr + d).slice(-TAIL * 2); });
    child.on("error", err => this.gone(`could not run: ${err.message}`));
    child.on("close", (code, signal) => this.gone(`exited with code ${code ?? signal}`));
  }

  line(line) {
    trace(this.name, line);
    if (this.activity) this.activity.last = Date.now();
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      // Banners and other non-protocol output, or a damaged event.
      if (this.activity && line.trim()) this.activity.hasUnreadEvents = true;
      return;
    }
    if (!event || typeof event !== "object") return;
    if (event.modelUsage) { // Claude's running total of this process, so the call needs the one before it
      event.modelUsageBefore = this.modelUsage;
      this.modelUsage = event.modelUsage;
    }
    // Loading an old dsh session replays its history first; that is not this call's work.
    if (this.protocol.inTurn?.() ?? true) noteEvent(this.activity, this.kind, event);
    try { this.protocol.receive(event); } catch (err) { this.fail(err); }
  }

  send(obj) {
    if (!this.alive || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new Error("worker input is closed");
    }
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  turn(text, timeoutMs, activity, signal) {
    if (!this.alive || this.retired) return Promise.reject(new Error("worker is not running."));
    if (signal?.aborted) return Promise.reject(cancelledError());
    this.busy = true;
    this.activity = activity ?? null;
    if (activity) {
      activity.pid = this.pid;
      activity.live?.process?.(this.pid);
    }
    this.lastUsed = Date.now();
    clearTimeout(this.idleTimer);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.timer = setTimeout(() => {
        const err = new Error(`timed out after ${timeoutMs / 1000}s.`);
        err.timedOut = true;
        this.fail(err);
      }, timeoutMs);
      // Cancelling stops the worker like a timeout does: it may be mid-edit, so the tree goes.
      if (signal) {
        const onAbort = () => this.fail(cancelledError());
        signal.addEventListener("abort", onAbort, { once: true });
        this.stopListening = () => signal.removeEventListener("abort", onAbort);
      }
      try {
        if (!this.started) {
          this.started = true;
          this.protocol.start();
        }
        this.protocol.prompt(text);
      } catch (err) {
        this.fail(err);
      }
    });
  }

  settle() {
    const pending = this.pending;
    clearTimeout(this.timer);
    this.stopListening?.();
    this.stopListening = null;
    this.pending = null;
    this.busy = false;
    // A reused worker must not feed a previous turn's live window call.
    if (this.activity && typeof this.activity === "object") {
      try { delete this.activity.live; } catch { /* frozen test double */ }
    }
    this.activity = null;
    this.lastUsed = Date.now();
    return pending;
  }

  done({ id, text } = {}) {
    if (!this.pending) return;
    if (typeof text !== "string") return this.fail(new Error("worker finished without a reply."));
    if (typeof id === "string" && id) this.id = id;
    this.settle().resolve({ id: this.id, text });
  }

  // Terminal: the turn (if any) fails and the worker is retired, never retried. A failed agent may
  // still be editing, so its whole tree is stopped before the caller hears back (and the folder's
  // edit lock is released).
  fail(err) {
    if (this.alive) killTree(this.child);
    const pending = this.pending && this.settle();
    if (pending) {
      const error = err instanceof Error ? err : new Error(String(err));
      const detail = tail(this.stderr);
      if (detail) error.message += `\n${detail}`;
      pending.reject(error);
    }
    this.retire();
  }

  gone(reason) {
    if (!this.alive) return;
    this.alive = false;
    live.delete(this.child);
    clearTimeout(this.forceTimer);
    clearTimeout(this.idleTimer);
    const pending = this.pending && this.settle();
    if (pending) pending.reject(new Error(`worker ${reason}.\n${tail(this.stderr)}`.trim()));
    this.retired = true;
    this.markExited();
    this.onGone(this);
  }

  armIdle(idleMs) {
    clearTimeout(this.idleTimer);
    if (!idleMs) return;
    this.idleTimer = setTimeout(() => this.retire(), idleMs);
    this.idleTimer.unref?.();
  }

  // Ask politely with stdin EOF, then force the whole tree down if it is still running.
  retire() {
    if (this.retired) return;
    this.retired = true;
    clearTimeout(this.idleTimer);
    const pending = this.pending && this.settle();
    if (pending) pending.reject(new Error("worker was stopped."));
    this.onGone(this);
    if (!this.alive) return;
    try { this.child.stdin.end(); } catch { /* already closed */ }
    this.forceTimer = setTimeout(() => killAndLetGo(this.child), this.graceMs);
  }
}

export class WorkerPool {
  constructor({ idleMs = 600000, maxWorkers = 4, graceMs = GRACE_MS } = {}) {
    this.idleMs = idleMs;
    this.maxWorkers = Math.max(1, maxWorkers);
    this.graceMs = graceMs;
    this.workers = new Map(); // scope -> Worker
    this.closed = false;
  }

  async run({ agent, cwd, model, effort, sessionId, readOnly = false, scope, env, switchedOff = [], prompt, timeoutMs, activity, signal }) {
    if (this.closed) throw new Error("worker pool is closed.");
    if (!scope) throw new Error("worker needs a session scope.");
    const signature = JSON.stringify([
      agent.name ?? null, agent.command, agent.responseFormat ?? null, cwd,
      model ?? null, effort ?? null, Boolean(readOnly), env?.[WORKSPACE_ROOT_ENV] ?? null,
      env?.AGENT_HUB_STATE_DIR ?? null, env?.[SUB_HELPER_ENV] ?? null, switchedOff,
      Object.keys(env ?? {}).sort(), // a variable that is hidden now would still be in the old process
    ]);
    let worker = this.workers.get(scope);
    if (worker?.busy) throw new Error("worker for this conversation is already busy.");
    const reused = Boolean(worker && worker.alive && !worker.retired && sessionId &&
      worker.id === sessionId && worker.signature === signature);
    if (worker && !reused) {
      // Fresh request, rotation, or a different conversation: the old process must not linger.
      // The same conversation with new settings (another effort) resumes its session in a new process,
      // so wait until the old one has let go of it (at most the grace period, then it is killed).
      const sameSession = Boolean(sessionId && worker.id === sessionId && worker.alive);
      worker.retire();
      if (sameSession) await this.waitUntilExited(worker, signal);
      if (this.closed) throw new Error("worker pool is closed.");
      worker = undefined;
    }
    if (!worker) {
      this.makeRoom();
      worker = new Worker({
        agent, cwd, model, effort, sessionId, readOnly, env, switchedOff, signature, graceMs: this.graceMs,
        onGone: w => { if (this.workers.get(scope) === w) this.workers.delete(scope); },
      });
      this.workers.set(scope, worker);
    }
    const pid = worker.pid;
    let id, text;
    try {
      ({ id, text } = await worker.turn(prompt, timeoutMs, activity, signal));
    } catch (err) {
      Object.assign(err, { pid, reused });
      throw err;
    }
    if (this.closed) worker.retire();
    else worker.armIdle(this.idleMs);
    return { id, text, reused, pid };
  }

  // Wait for a retired worker to exit, at most its grace period plus one close grace. Its pipes
  // can stay open after a kill, and the caller's signal must still cancel the wait.
  waitUntilExited(worker, signal) {
    if (signal?.aborted) return Promise.reject(cancelledError());
    const limitMs = this.graceMs + GRACE_MS;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        killAndLetGo(worker.child);
        finish(new Error(`Worker did not exit within ${limitMs} ms.`));
      }, limitMs);
      timer.unref?.();
      const onAbort = () => {
        killAndLetGo(worker.child);
        finish(cancelledError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.exited.then(() => finish());
    });
  }

  // Keep at most maxWorkers processes: drop the least recently used idle one.
  makeRoom() {
    while (this.workers.size >= this.maxWorkers) {
      let oldest;
      for (const w of this.workers.values()) if (!w.busy && (!oldest || w.lastUsed < oldest.lastUsed)) oldest = w;
      if (!oldest) throw new Error(`worker pool is full (${this.maxWorkers} busy).`);
      oldest.retire();
    }
  }

  close() {
    this.closed = true;
    for (const worker of [...this.workers.values()]) worker.retire();
    this.workers.clear();
  }
}
