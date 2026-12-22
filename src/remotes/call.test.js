import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  CHECK_TIMEOUT_MS,
  MAX_ANSWER_CHARS,
  MAX_ERROR_CHARS,
  RemoteError,
  askRemote,
  checkRemote,
  cleanEnvironment,
  cleanErrorText,
  cutAnswer,
} from "./call.js";

const SSH = { ssh: "me@host.example", port: 2222, folder: "/home/me/game", command: "agent-hub" };
const WSL = { wsl: "Ubuntu", folder: "/home/me/game" };
const DOCKER = { docker: "dev-box", folder: "/work" };

// A sandbox may allow spawning only with stdio "ignore"; these tests need pipes, so probe that.
const SPAWN_BLOCKED = await new Promise((resolve) => {
  let settled = false;
  const finish = (blocked) => {
    if (settled) return;
    settled = true;
    resolve(blocked);
  };
  try {
    const child = nodeSpawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(true);
    }, 3000);
    timer.unref?.();
    child.on("error", (error) => {
      clearTimeout(timer);
      finish(error?.code === "EPERM" || error?.code === "EACCES");
    });
    child.on("close", () => {
      clearTimeout(timer);
      finish(false);
    });
  } catch (error) {
    finish(error?.code === "EPERM" || error?.code === "EACCES");
  }
});

function fakeStream() {
  const stream = new EventEmitter();
  stream.destroy = () => { stream.destroyed = true; };
  return stream;
}

function fakeChild({
  code = 0, signal = null, stdout = [], stderr = [], error = undefined, hang = false, onSpawn = undefined,
} = {}) {
  const child = new EventEmitter();
  child.stdin = {
    written: "",
    ended: false,
    on() { return this; },
    write(chunk) { this.written += String(chunk); },
    end() { this.ended = true; },
  };
  child.stdout = fakeStream();
  child.stderr = fakeStream();
  child.killed = false;
  child.killCount = 0;
  child.kill = () => {
    child.killed = true;
    child.killCount += 1;
  };
  if (onSpawn) onSpawn(child);
  setImmediate(() => {
    if (error) {
      child.emit("error", error);
      return;
    }
    for (const chunk of stdout) {
      child.stdout.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    for (const chunk of stderr) {
      child.stderr.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    if (hang) return;
    child.emit("close", code, signal);
  });
  return child;
}

function recorder(makeChild) {
  const calls = [];
  const children = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = typeof makeChild === "function" ? makeChild(command, args, options) : makeChild;
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}

function assertCleanError(error) {
  assert.ok(error instanceof RemoteError, `expected RemoteError, got ${error}`);
  assert.equal(typeof error.code, "string");
  assert.ok(error.message.length > 0 && error.message.length <= MAX_ERROR_CHARS, `message length ${error.message.length}`);
  assert.equal(/[\u0000-\u001f\u007f\u2028\u2029]/.test(error.message), false, `control character in ${JSON.stringify(error.message)}`);
  assert.equal(error.message.includes("\n"), false);
}

test("cleanEnvironment keeps only transport variables and drops hub secrets", () => {
  const env = cleanEnvironment({
    PATH: "/usr/bin", Path: "C:\\bin", HOME: "/home/me", SSH_AUTH_SOCK: "/tmp/ssh.sock",
    SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\me",
    OPENAI_API_KEY: "sk-x", AGENT_HUB_STATE_DIR: "/state", DEEPSEEK_API_KEY: "x", GITHUB_TOKEN: "ghp_x",
    WSLENV: "PATH", RANDOM_SECRET: "y",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "Path", "SSH_AUTH_SOCK", "SystemRoot", "USERPROFILE"]);
  assert.equal(env.Path, "C:\\bin");
  assert.equal(env.PATH, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.AGENT_HUB_STATE_DIR, undefined);
  assert.equal(env.WSLENV, undefined);
  assert.equal(env.RANDOM_SECRET, undefined);
  assert.equal(cleanEnvironment({ path: "/a", OPENAI_API_KEY: "x" }).path, "/a");
});

test("askRemote runs the exact ssh ask, sends the prompt on stdin and keeps hub env out", async () => {
  const rec = recorder(() => fakeChild({ stdout: ["the answer\n"] }));
  const secretEnv = {
    PATH: "/usr/bin", HOME: "/home/me", SSH_AUTH_SOCK: "/tmp/agent.sock", SystemRoot: "C:\\Windows",
    AGENT_HUB_STATE_DIR: "/secret/state", OPENAI_API_KEY: "sk-should-not-leave", GITHUB_TOKEN: "ghp_secret",
    DEEPSEEK_API_KEY: "nope", RANDOM_SECRET: "nope",
  };
  const answer = await askRemote(SSH, "box", "deepseek", {
    prompt: "hello\r\nworld", spawn: rec.spawn, env: secretEnv,
  });
  assert.equal(answer, "the answer\n");
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.equal(call.command, "ssh");
  assert.deepEqual(call.args, [
    "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
    "-p", "2222", "--", "me@host.example", "agent-hub",
    "ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only", "--timeout", "600",
  ]);
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(Object.keys(call.options.env).sort(), ["HOME", "PATH", "SSH_AUTH_SOCK", "SystemRoot"].sort());
  assert.equal(call.options.env.OPENAI_API_KEY, undefined);
  assert.equal(call.options.env.AGENT_HUB_STATE_DIR, undefined);
  assert.equal(call.options.env.GITHUB_TOKEN, undefined);
  const child = rec.children[0];
  assert.equal(child.stdin.written, "hello\r\nworld");
  assert.equal(child.stdin.ended, true);
});

test("askRemote keeps the prompt out of the arguments and sends every nasty character unchanged on stdin", async () => {
  const rec = recorder(() => fakeChild({ stdout: ["ok"] }));
  const nasty = "PROMPT-MARKER '\" ; & | $ ` % ^ \n\r\t\0 --cwd --edit .. 日本 😀 \u2028 \u2029";
  await askRemote(SSH, "box", "deepseek", { prompt: nasty, spawn: rec.spawn });
  const call = rec.calls[0];
  assert.equal(call.args.some((arg) => arg.includes("PROMPT-MARKER") || arg.includes("日本") || arg.includes("😀")), false);
  assert.equal(rec.children[0].stdin.written, nasty);
  assert.equal(rec.children[0].stdin.ended, true);
});

test("askRemote wraps validation failures in a RemoteError and never spawns", async () => {
  const rec = recorder(() => fakeChild({}));
  const failures = [
    [SSH, "deepseek", { prompt: 123, spawn: rec.spawn }, /prompt/i],
    [SSH, "deepseek", { prompt: "hi", spawn: rec.spawn, bogus: 1 }, /Unknown ask option "bogus"/],
    [SSH, "deepseek", { prompt: "hi", folder: "relative", spawn: rec.spawn }, /absolute path/i],
    [SSH, "deep seek", { prompt: "hi", folder: "/work", spawn: rec.spawn }, /agent/i],
    [{ ssh: "bad host", folder: "/work" }, "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn }, /ssh host/i],
    [{ ssh: "host", folder: "relative" }, "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn }, /absolute path/i],
  ];
  for (const [remote, agent, options, pattern] of failures) {
    await assert.rejects(askRemote(remote, "box", agent, options), (error) => {
      assertCleanError(error);
      assert.equal(error.code, "failed");
      assert.match(error.message, pattern);
      return true;
    });
  }
  assert.equal(rec.calls.length, 0);
});

test("missing ssh, wsl, docker or podman programs report not_installed", async () => {
  const cases = [
    [SSH, "ssh"],
    [WSL, "wsl.exe"],
    [DOCKER, "docker"],
    [{ docker: "dev-box", engine: "podman", folder: "/work" }, "podman"],
  ];
  for (const [remote, command] of cases) {
    const rec = recorder(() => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    await assert.rejects(askRemote(remote, "box", "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn }), (error) => {
      assertCleanError(error);
      assert.equal(error.code, "not_installed");
      assert.ok(error.message.includes(command), error.message);
      return true;
    });
  }
  // The same failure can arrive as an asynchronous "error" event.
  await assert.rejects(askRemote(SSH, "box", "deepseek", {
    prompt: "hi", folder: "/work",
    spawn: () => fakeChild({ error: Object.assign(new Error("missing"), { code: "ENOENT" }) }),
  }), (error) => {
    assertCleanError(error);
    assert.equal(error.code, "not_installed");
    return true;
  });
});

test("exit codes and well-known messages map to the right RemoteError codes", async () => {
  const cases = [
    [{ code: 255, stderr: ["Host key verification failed.\r\n"] }, SSH, "host_key", /known_hosts/i],
    [{ code: 255, stderr: ["Permission denied (publickey,keyboard-interactive).\n"] }, SSH, "unreachable", /could not log in/i],
    [{ code: 255, stderr: ["ssh: connect to host host.example port 22: Connection refused\n"] }, SSH, "unreachable", /Could not reach/i],
    [{ code: 127, stderr: ["sh: 1: agent-hub: command not found\n"] }, SSH, "hub_missing", /was not found on remote/i],
    [{ code: 1, stderr: ["'agent-hub' is not recognized as an internal or external command,\n"] }, SSH, "hub_missing", /was not found on remote/i],
    [{ code: 1, stderr: ["sh: 1: agent-hub: not found\n"] }, WSL, "hub_missing", /was not found on remote/i],
    [{ code: 1, stderr: ["Error response from daemon: No such container: dev-box\n"] }, DOCKER, "unreachable", /container/i],
    [{ code: 1, stderr: ["Error response from daemon: container dev-box is not running\n"] }, DOCKER, "unreachable", /not found or is not running/i],
    [{ code: 1, stderr: ["<3>WSL (9) ERROR: CreateProcessCommon:640: execvpe(agent-hub) failed: No such file or directory\n"] }, WSL, "hub_missing", /was not found on remote/i],
    [{ code: 126, stderr: ['OCI runtime exec failed: exec: "agent-hub": executable file not found in $PATH\n'] }, DOCKER, "hub_missing", /was not found on remote/i],
    [{ code: 1, stderr: ["Error: agent deepseek is disabled in agents.config.json.\n"] }, SSH, "failed", /exit code 1/i],
    // What the hub there says about its own agents is not about the way to it.
    [{ code: 1, stderr: ["Error: connect ECONNREFUSED 127.0.0.1:11434 - connection refused\n"] }, SSH, "failed", /connection refused/i],
    [{ code: 1, stderr: ["Error: dsh: command not found\n"] }, SSH, "failed", /dsh: command not found/i],
    [{ code: 1, stderr: ["Error: Ollama is not running\n"] }, DOCKER, "failed", /Ollama is not running/i],
    [{ code: 1, stdout: ["Permission denied (publickey)"], stderr: ["Error: no answer\n"] }, SSH, "failed", /no answer/i],
    [{ code: 2, stderr: ["Usage: node bin/hub.js ask <agent>"] }, SSH, "failed", /exit code 2/i],
  ];
  for (const [behavior, remote, expectedCode, pattern] of cases) {
    const rec = recorder(() => fakeChild(behavior));
    await assert.rejects(askRemote(remote, "box", "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn }), (error) => {
      assertCleanError(error);
      assert.equal(error.code, expectedCode, `${JSON.stringify(behavior)} -> ${error.message}`);
      assert.match(error.message, pattern);
      return true;
    });
  }
});

test("wsl UTF-16 errors (with and without BOM) are decoded and classified", async () => {
  const utf16le = Buffer.from("There is no distribution with the supplied name.\r\n", "utf16le");
  const bomLe = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le]);
  const text = "Host key verification failed.\r\n";
  const bigEndian = Buffer.alloc(text.length * 2);
  for (let index = 0; index < text.length; index += 1) {
    bigEndian[index * 2] = text.charCodeAt(index) >> 8;
    bigEndian[index * 2 + 1] = text.charCodeAt(index) & 0xff;
  }
  const bomBe = Buffer.concat([Buffer.from([0xfe, 0xff]), bigEndian]);
  const cases = [
    [WSL, { code: 1, stderr: [utf16le] }, "unreachable", /WSL distribution/i],
    [WSL, { code: 1, stderr: [bomLe] }, "unreachable", /WSL distribution/i],
    [SSH, { code: 255, stderr: [bomBe] }, "host_key", /refused the host key/i],
  ];
  for (const [remote, behavior, expectedCode, pattern] of cases) {
    const rec = recorder(() => fakeChild(behavior));
    await assert.rejects(askRemote(remote, "box", "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn }), (error) => {
      assertCleanError(error);
      assert.equal(error.code, expectedCode, error.message);
      assert.match(error.message, pattern);
      assert.equal(error.message.includes("\0"), false);
      return true;
    });
  }
});

test("error text is one line, masked and bounded even for long stderr", async () => {
  const rec = recorder(() => fakeChild({
    code: 1,
    stderr: [
      "fatal: secret sk-abcdefghijklmnopqrstuvwxyz at https://user:pass@example.com/x\n",
      "second line\r\n",
      "x".repeat(100 * 1024),
    ],
  }));
  await assert.rejects(askRemote(SSH, "box", "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn }), (error) => {
    assertCleanError(error);
    assert.equal(error.code, "failed");
    assert.equal(error.message.includes("sk-abcdefghijklmnopqrstuvwxyz"), false, error.message);
    assert.equal(error.message.includes("user:pass"), false, error.message);
    return true;
  });
  assert.ok(cleanErrorText("a".repeat(900)).length <= MAX_ERROR_CHARS);
  assert.equal(cleanErrorText("line1\r\nline2\t\x00\x07end").includes("\n"), false);
});

test("cutAnswer keeps exactly the limit and notes a cut answer", () => {
  const exact = "a".repeat(MAX_ANSWER_CHARS);
  assert.equal(cutAnswer(exact), exact);
  const longer = cutAnswer("b".repeat(MAX_ANSWER_CHARS + 1));
  assert.equal(longer.length, MAX_ANSWER_CHARS);
  assert.match(longer, /\[agent-hub: remote answer cut at 200000 characters\]$/);
  assert.ok(longer.startsWith("b".repeat(1000)));
});

test("askRemote cuts an answer over 200000 characters and bounds huge output", async () => {
  const rec = recorder(() => fakeChild({ stdout: ["a".repeat(250000)] }));
  const answer = await askRemote(SSH, "box", "deepseek", { prompt: "hi", folder: "/work", spawn: rec.spawn });
  assert.equal(answer.length, MAX_ANSWER_CHARS);
  assert.match(answer, /remote answer cut at 200000 characters\]$/);

  const huge = recorder(() => fakeChild({ stdout: [Buffer.alloc(2 * 1024 * 1024, "h")] }));
  const hugeAnswer = await askRemote(SSH, "box", "deepseek", { prompt: "hi", folder: "/work", spawn: huge.spawn });
  assert.equal(hugeAnswer.length, MAX_ANSWER_CHARS);
  assert.match(hugeAnswer, /remote answer cut at 200000 characters\]$/);
});

test("a timeout kills the local child and reports timeout", async () => {
  const rec = recorder(() => fakeChild({ hang: true }));
  const started = Date.now();
  await assert.rejects(askRemote(SSH, "box", "deepseek", {
    prompt: "hi", folder: "/work", timeoutSec: 0.05, graceMs: 0, spawn: rec.spawn,
  }), (error) => {
    assertCleanError(error);
    assert.equal(error.code, "timeout");
    assert.match(error.message, /timed out after 0\.05s/);
    assert.match(error.message, /may still be going on/);
    return true;
  });
  assert.ok(Date.now() - started < 2000, "timeout did not fire promptly");
  assert.ok(rec.children[0].killCount >= 1, "the local child was not killed");
});

test("a cancel before, during spawn or while running kills the child and reports cancelled", async () => {
  const before = recorder(() => fakeChild({}));
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(askRemote(SSH, "box", "deepseek", {
    prompt: "hi", folder: "/work", signal: preAborted.signal, spawn: before.spawn,
  }), (error) => {
    assertCleanError(error);
    assert.equal(error.code, "cancelled");
    assert.match(error.message, /may still be going on/);
    return true;
  });
  assert.equal(before.calls.length, 0);

  const duringSpawn = new AbortController();
  const duringSpawnRec = recorder(() => fakeChild({ hang: true, onSpawn: () => duringSpawn.abort() }));
  await assert.rejects(askRemote(SSH, "box", "deepseek", {
    prompt: "hi", folder: "/work", signal: duringSpawn.signal, spawn: duringSpawnRec.spawn,
  }), (error) => {
    assertCleanError(error);
    assert.equal(error.code, "cancelled");
    return true;
  });
  assert.ok(duringSpawnRec.children[0].killCount >= 1);

  const running = new AbortController();
  const runningRec = recorder(() => fakeChild({ hang: true, onSpawn: () => setImmediate(() => running.abort()) }));
  await assert.rejects(askRemote(SSH, "box", "deepseek", {
    prompt: "hi", folder: "/work", timeoutSec: 30, signal: running.signal, spawn: runningRec.spawn,
  }), (error) => {
    assertCleanError(error);
    assert.equal(error.code, "cancelled");
    assert.match(error.message, /may still be going on/);
    return true;
  });
  assert.ok(runningRec.children[0].killCount >= 1);
});

test("checkRemote runs COMMAND list with a 30s default limit and returns callable agents", async () => {
  assert.equal(CHECK_TIMEOUT_MS, 30000);
  const rec = recorder(() => fakeChild({
    stdout: [
      "deepseek     callable  deepseek (on PATH)\r\n",
      "codex        disabled  codex (NOT on PATH)\n",
      "  claude     callable  claude (on PATH)\n",
      "deepseek     callable  deepseek (on PATH)\n",
      "self         self      self (on PATH)\n",
      "gemini       callable  Gemini API (API)\n",
    ],
  }));
  const result = await checkRemote({ ssh: "host.example", folder: "/home/me/game" }, "box", { spawn: rec.spawn });
  assert.deepEqual(result, { ok: true, agents: ["deepseek", "claude", "gemini"] });
  assert.deepEqual(rec.calls[0].args, [
    "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
    "--", "host.example", "agent-hub", "list",
  ]);
  assert.equal(rec.children[0].stdin.written, "");
  assert.equal(rec.children[0].stdin.ended, true);
});

test("checkRemote reports failures and a shortened timeout as { ok: false, agents: [], error }", async () => {
  const missing = recorder(() => fakeChild({ code: 127, stderr: ["sh: 1: agent-hub: not found\n"] }));
  const failed = await checkRemote(SSH, "box", { spawn: missing.spawn });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.agents, []);
  assert.equal(typeof failed.error, "string");
  assert.ok(failed.error.length <= MAX_ERROR_CHARS);
  assert.match(failed.error, /was not found on remote/i);

  const branch = await checkRemote({ ssh: "bad host", folder: "/work" }, "box", { spawn: missing.spawn });
  assert.equal(branch.ok, false);
  assert.deepEqual(branch.agents, []);
  assert.match(branch.error, /ssh host/i);
  assert.equal(missing.calls.length, 1, "an invalid remote never spawns");

  const hang = recorder(() => fakeChild({ hang: true }));
  const timedOut = await checkRemote(SSH, "box", { spawn: hang.spawn, timeoutMs: 50 });
  assert.equal(timedOut.ok, false);
  assert.deepEqual(timedOut.agents, []);
  assert.match(timedOut.error, /timed out after 0\.05s/);
  assert.match(timedOut.error, /may still be going on/);
  assert.ok(hang.children[0].killCount >= 1);
});

function tempDir(t, prefix = "hub-remotes-call-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitFor(check, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(20);
  }
}

test("real Node script as the other side receives the nasty prompt unchanged and no hub environment", async (t) => {
  if (SPAWN_BLOCKED) {
    t.skip("sandbox blocks child processes");
    return;
  }
  const dir = tempDir(t);
  const script = join(dir, "other-side.mjs");
  writeFileSync(script, `
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
process.stdout.write(JSON.stringify({
  input,
  argv: process.argv.slice(2),
  secret: process.env.REMOTE_TEST_SECRET ?? null,
  hubCaller: process.env.AGENT_HUB_CALLER ?? null,
  hubState: process.env.AGENT_HUB_STATE_DIR ?? null,
}));
`);
  const savedSecret = process.env.REMOTE_TEST_SECRET;
  const savedCaller = process.env.AGENT_HUB_CALLER;
  const savedState = process.env.AGENT_HUB_STATE_DIR;
  t.after(() => {
    for (const [key, value] of [
      ["REMOTE_TEST_SECRET", savedSecret],
      ["AGENT_HUB_CALLER", savedCaller],
      ["AGENT_HUB_STATE_DIR", savedState],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.REMOTE_TEST_SECRET = "must-not-arrive";
  process.env.AGENT_HUB_CALLER = "claude";
  process.env.AGENT_HUB_STATE_DIR = "C:/secret/state";

  const spawn = (command, args, options) => nodeSpawn(process.execPath, [script, ...args], options);
  const nasty = "PROMPT-MARKER '\" ; & | $ ` % ^ \n\r\t\0 --cwd --edit .. 日本 😀 \u2028 \u2029";
  const output = await askRemote({ ssh: "host.example", folder: "/home/me/game" }, "box", "deepseek", {
    prompt: nasty, folder: "/home/me/game", spawn,
  });
  const seen = JSON.parse(output);
  assert.equal(seen.input, nasty);
  assert.equal(seen.secret, null);
  assert.equal(seen.hubCaller, null);
  assert.equal(seen.hubState, null);
  assert.deepEqual(seen.argv, [
    "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
    "--", "host.example", "agent-hub",
    "ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only", "--timeout", "600",
  ]);
  assert.equal(seen.argv.some((arg) => arg.includes("PROMPT-MARKER")), false);
});

test("real hanging other side: timeout and cancel leave no local process behind", async (t) => {
  if (SPAWN_BLOCKED) {
    t.skip("sandbox blocks child processes");
    return;
  }
  const dir = tempDir(t);
  const hanger = join(dir, "hanger.mjs");
  writeFileSync(hanger, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const pidFile = process.argv[2];
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(pidFile, JSON.stringify([process.pid, grandchild.pid]));
setInterval(() => {}, 1000);
`);
  const remote = { ssh: "host.example", folder: "/work" };
  const makeSpawn = (pidFile) => (command, args, options) => nodeSpawn(process.execPath, [hanger, pidFile, ...args], options);
  const waitGone = async (pids) => {
    await waitFor(() => pids.every((pid) => !isAlive(pid)), 5000, `processes ${pids.join(", ")} to exit`);
  };

  // Timeout: the local tree is stopped and the error says the remote work may go on.
  const timeoutPidFile = join(dir, "timeout.pids");
  const timeoutPromise = askRemote(remote, "box", "deepseek", {
    prompt: "hi", folder: "/work", timeoutSec: 1, graceMs: 1000, spawn: makeSpawn(timeoutPidFile),
  }).then(() => ({ ok: true }), (error) => ({ error }));
  await waitFor(() => existsSync(timeoutPidFile), 5000, "the timed-out other side to start");
  const timeoutPids = JSON.parse(readFileSync(timeoutPidFile, "utf8"));
  const timeoutOutcome = await timeoutPromise;
  assert.equal(timeoutOutcome.error?.code, "timeout");
  assert.match(timeoutOutcome.error.message, /may still be going on/);
  await waitGone(timeoutPids);

  // Cancel: abort once the other side is running, then wait until its process and grandchild are gone.
  const cancelPidFile = join(dir, "cancel.pids");
  const controller = new AbortController();
  const cancelPromise = askRemote(remote, "box", "deepseek", {
    prompt: "hi", folder: "/work", timeoutSec: 30, signal: controller.signal, spawn: makeSpawn(cancelPidFile),
  }).then(() => ({ ok: true }), (error) => ({ error }));
  await waitFor(() => existsSync(cancelPidFile), 5000, "the cancelled other side to start");
  const cancelPids = JSON.parse(readFileSync(cancelPidFile, "utf8"));
  controller.abort();
  const cancelOutcome = await cancelPromise;
  assert.equal(cancelOutcome.error?.code, "cancelled");
  assert.match(cancelOutcome.error.message, /may still be going on/);
  await waitGone(cancelPids);
});
