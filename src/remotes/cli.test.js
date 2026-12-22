import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { remotesCommand } from "./cli.js";
import { readRemotes, saveRemote, settingsFile } from "./store.js";

function tempState(t, prefix = "hub-remotes-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function capture() {
  let text = "";
  return {
    write(chunk) { text += String(chunk); },
    get text() { return text; },
  };
}

function fakeChild({
  code = 0, stdout = [], stderr = [], hang = false,
} = {}) {
  const child = new EventEmitter();
  child.stdin = {
    written: "",
    ended: false,
    on() { return this; },
    write(chunk) { this.written += String(chunk); },
    end() { this.ended = true; },
  };
  for (const name of ["stdout", "stderr"]) {
    const stream = new EventEmitter();
    stream.destroy = () => {};
    child[name] = stream;
  }
  child.kill = () => {};
  setImmediate(() => {
    for (const chunk of stdout) child.stdout.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    for (const chunk of stderr) child.stderr.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    if (hang) return;
    child.emit("close", code, null);
  });
  return child;
}

function recorder(behavior = {}) {
  const calls = [];
  const children = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = fakeChild(typeof behavior === "function" ? behavior(command, args, options) : behavior);
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}

const SSH = {
  ssh: "me@host.example", port: 2222, folder: "/home/me/game", command: "agent-hub", description: "build box",
};

test("usage errors return 2 and usage lines start with Usage: agent-hub remotes", async (t) => {
  const state = tempState(t);
  const cases = [
    [[], "Usage: agent-hub remotes <list|add|remove|test|ask>"],
    [["bogus"], "Usage: agent-hub remotes <list|add|remove|test|ask>"],
    [["list", "--bogus"], "Usage: agent-hub remotes list [--json]"],
    [["add"], "Usage: agent-hub remotes add"],
    [["add", "box"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--wsl", "Ubuntu", "--folder", "/work"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--folder"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--folder", "/work", "--port", "abc"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--folder", "/work", "--port", "0"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--folder", "/work", "--port", "65536"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--folder", "/work", "--port", "70000"], "Usage: agent-hub remotes add"],
    [["add", "box", "--wsl", "Ubuntu", "--folder", "/work", "--port", "22"], "Usage: agent-hub remotes add"],
    [["add", "box", "--ssh", "host", "--folder", "/work", "--engine", "podman"], "Usage: agent-hub remotes add"],
    [["add", "box", "--docker", "c", "--folder", "/work", "--engine", "podman", "extra"], "Usage: agent-hub remotes add"],
    [["remove"], "Usage: agent-hub remotes remove NAME"],
    [["remove", "a", "b"], "Usage: agent-hub remotes remove NAME"],
    [["remove", "-x"], "Usage: agent-hub remotes remove NAME"],
    [["test"], "Usage: agent-hub remotes test NAME"],
    [["test", "a", "b"], "Usage: agent-hub remotes test NAME"],
    [["ask"], 'Usage: agent-hub remotes ask NAME AGENT "<prompt>"|-'],
    [["ask", "box", "deepseek"], "Usage: agent-hub remotes ask NAME AGENT"],
    [["ask", "box", "deepseek", "hi", "extra"], "Usage: agent-hub remotes ask NAME AGENT"],
    [["ask", "box", "deepseek", "hi", "--bogus", "1"], "Usage: agent-hub remotes ask NAME AGENT"],
    [["ask", "box", "deepseek", "hi", "--timeout"], "Usage: agent-hub remotes ask NAME AGENT"],
    [["ask", "box", "deepseek", "hi", "--timeout", "0"], "Invalid --timeout"],
    [["ask", "box", "deepseek", "hi", "--timeout", "5401"], "Invalid --timeout"],
    [["ask", "box", "deepseek", "hi", "--timeout", "abc"], "Invalid --timeout"],
    [["ask", "box", "deepseek", "hi", "--role", "boss"], "Invalid --role"],
    [["ask", "box", "deepseek", "hi", "--skills", "a,,b"], "Invalid --skills"],
  ];
  for (const [args, prefix] of cases) {
    const stdout = capture();
    const stderr = capture();
    const code = await remotesCommand(args, { stateDir: state, stdout, stderr, stdin: "" });
    assert.equal(code, 2, `${JSON.stringify(args)} -> ${stderr.text}`);
    assert.ok(stderr.text.startsWith(prefix), `${JSON.stringify(args)} wrote ${JSON.stringify(stderr.text)}`);
  }
});

test("list shows sorted remotes, supports --json and reports broken files", async (t) => {
  const state = tempState(t);
  let stdout = capture();
  let stderr = capture();
  assert.equal(await remotesCommand(["list"], { stateDir: state, stdout, stderr }), 0);
  assert.equal(stdout.text, "No remotes configured.\n");
  assert.equal(stderr.text, "");

  await saveRemote(state, "box", SSH);
  await saveRemote(state, "wslbox", { wsl: "Ubuntu", folder: "/home/me/game" });
  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand(["list"], { stateDir: state, stdout, stderr }), 0);
  assert.match(stdout.text, /box: ssh me@host\.example port 2222 — build box/);
  assert.match(stdout.text, /wslbox: wsl Ubuntu/);
  assert.ok(stdout.text.indexOf("box:") < stdout.text.indexOf("wslbox:"));

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand(["list", "--json"], { stateDir: state, stdout, stderr }), 0);
  assert.deepEqual(JSON.parse(stdout.text), readRemotes(state));

  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(settingsFile(state), "{broken");
  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand(["list"], { stateDir: state, stdout, stderr }), 1);
  assert.match(stderr.text, /not valid JSON/i);
  assert.match(stdout.text, /No remotes configured/);
});

test("add saves ssh, wsl and docker remotes and refuses unsafe values", async (t) => {
  const state = tempState(t);
  let stdout = capture();
  let stderr = capture();
  assert.equal(await remotesCommand([
    "add", "box", "--ssh", "me@host.example", "--port", "2222", "--folder", "/home/me/game",
    "--command", "agent-hub", "--description", "build box",
  ], { stateDir: state, stdout, stderr }), 0);
  assert.match(stdout.text, /Saved remote "box"/);
  assert.deepEqual(readRemotes(state).remotes.box, SSH);

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand([
    "add", "wslbox", "--wsl", "Ubuntu", "--folder", "/home/me/game",
  ], { stateDir: state, stdout, stderr }), 0);
  assert.deepEqual(readRemotes(state).remotes.wslbox, { wsl: "Ubuntu", folder: "/home/me/game" });

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand([
    "add", "podbox", "--docker", "container-name", "--engine", "podman", "--folder", "C:/work",
  ], { stateDir: state, stdout, stderr }), 0);
  assert.deepEqual(readRemotes(state).remotes.podbox, {
    docker: "container-name", engine: "podman", folder: "C:/work",
  });
  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand([
    "add", "maxport", "--ssh", "host", "--port", "65535", "--folder", "/work",
  ], { stateDir: state, stdout, stderr }), 0, stderr.text);
  assert.equal(readRemotes(state).remotes.maxport.port, 65535);
  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand([
    "add", "minport", "--ssh", "host", "--port", "1", "--folder", "/work",
  ], { stateDir: state, stdout, stderr }), 0, stderr.text);
  assert.equal(readRemotes(state).remotes.minport.port, 1);

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand([
    "add", "bad host", "--ssh", "host", "--folder", "/work",
  ], { stateDir: state, stdout, stderr }), 1);
  assert.match(stderr.text, /name/i);

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand([
    "add", "evil", "--ssh", "host; rm -rf /", "--folder", "/work",
  ], { stateDir: state, stdout, stderr }), 1);
  assert.match(stderr.text, /ssh host/i);
  assert.equal(readRemotes(state).remotes.evil, undefined);
});

test("remove deletes a remote and reports missing ones", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  let stdout = capture();
  let stderr = capture();
  assert.equal(await remotesCommand(["remove", "box"], { stateDir: state, stdout, stderr }), 0);
  assert.match(stdout.text, /Removed remote "box"/);
  assert.deepEqual(readRemotes(state).remotes, {});

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand(["remove", "box"], { stateDir: state, stdout, stderr }), 1);
  assert.match(stderr.text, /was not found/i);
});

test("test runs COMMAND list through the remote and reports callable agents", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  const rec = recorder({
    stdout: [
      "deepseek     callable  deepseek (on PATH)\n",
      "codex        disabled  codex (NOT on PATH)\n",
      "claude       callable  claude (on PATH)\n",
    ],
  });
  const stdout = capture();
  const stderr = capture();
  const code = await remotesCommand(["test", "box"], {
    stateDir: state, stdout, stderr,
    deps: { spawn: rec.spawn, env: { PATH: "/bin", SECRET_VALUE: "nope" } },
  });
  assert.equal(code, 0);
  assert.equal(stdout.text, 'Remote "box" is reachable; callable agents: deepseek, claude.\n');
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].command, "ssh");
  assert.deepEqual(rec.calls[0].args.slice(-2), ["agent-hub", "list"]);
  assert.equal(rec.calls[0].options.env.PATH, "/bin");
  assert.equal(rec.calls[0].options.env.SECRET_VALUE, undefined);

  const failing = recorder({ code: 127, stderr: ["sh: 1: agent-hub: not found\n"] });
  const failOut = capture();
  const failErr = capture();
  assert.equal(await remotesCommand(["test", "box"], {
    stateDir: state, stdout: failOut, stderr: failErr, deps: { spawn: failing.spawn },
  }), 1);
  assert.match(failErr.text, /was not found on remote/i);

  const hang = recorder({ hang: true });
  const hangOut = capture();
  const hangErr = capture();
  assert.equal(await remotesCommand(["test", "box"], {
    stateDir: state, stdout: hangOut, stderr: hangErr, deps: { spawn: hang.spawn, timeoutMs: 50 },
  }), 1);
  assert.match(hangErr.text, /timed out after 0\.05s/);
  assert.match(hangErr.text, /may still be going on/);

  const missingOut = capture();
  const missingErr = capture();
  const unused = recorder({});
  assert.equal(await remotesCommand(["test", "nope"], {
    stateDir: state, stdout: missingOut, stderr: missingErr, deps: { spawn: unused.spawn },
  }), 1);
  assert.match(missingErr.text, /not configured/i);
  assert.equal(unused.calls.length, 0);
});

test("ask is read-only by default and passes model, effort, role, skills and timeout through", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);

  const readRec = recorder({ stdout: ["the answer"] });
  let stdout = capture();
  let stderr = capture();
  let code = await remotesCommand(["ask", "box", "deepseek", "hello world"], {
    stateDir: state, stdout, stderr, deps: { spawn: readRec.spawn },
  });
  assert.equal(code, 0, stderr.text);
  assert.match(stdout.text, /^\[agent-hub remote box\]\n/);
  assert.match(stdout.text, /The agent deepseek on box gave this answer:/);
  assert.ok(stdout.text.includes("the answer"));
  assert.deepEqual(readRec.calls[0].args, [
    "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
    "-p", "2222", "--", "me@host.example", "agent-hub",
    "ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only", "--timeout", "600",
  ]);
  assert.equal(readRec.children[0].stdin.written, "hello world");

  const editRec = recorder({ stdout: ["done"] });
  stdout = capture();
  stderr = capture();
  code = await remotesCommand([
    "ask", "box", "deepseek", "edit it", "--edit", "--folder", "/home/me/game/sub",
    "--model", "my-model", "--effort", "high", "--role", "test-writer",
    "--skills", "a,b", "--timeout", "30",
  ], { stateDir: state, stdout, stderr, deps: { spawn: editRec.spawn, env: { PATH: "/bin", SECRET: "x" } } });
  assert.equal(code, 0, stderr.text);
  assert.deepEqual(editRec.calls[0].args.slice(-15), [
    "ask", "deepseek", "-", "--cwd", "/home/me/game/sub",
    "--model", "my-model", "--effort", "high", "--role", "test-writer",
    "--timeout", "30", "--skills", "a,b",
  ]);
  assert.equal(editRec.calls[0].args.includes("--read-only"), false);
  assert.equal(editRec.calls[0].options.env.SECRET, undefined);

  // The maximum timeout is accepted.
  const maxRec = recorder({ stdout: ["ok"] });
  stdout = capture();
  stderr = capture();
  code = await remotesCommand(["ask", "box", "deepseek", "hi", "--timeout", "5400"], {
    stateDir: state, stdout, stderr, deps: { spawn: maxRec.spawn },
  });
  assert.equal(code, 0, stderr.text);
  assert.ok(maxRec.calls[0].args.includes("5400"));
});

test("ask reads the prompt from stdin when the prompt is -", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  const nasty = "PROMPT-MARKER '\" ; & | $ ` % ^ \n\r\t\0 .. 日本 😀";
  const rec = recorder({ stdout: ["ok"] });
  let stdout = capture();
  let stderr = capture();
  assert.equal(await remotesCommand(["ask", "box", "deepseek", "-"], {
    stateDir: state, stdout, stderr, stdin: nasty, deps: { spawn: rec.spawn },
  }), 0, stderr.text);
  assert.equal(rec.children[0].stdin.written, nasty);
  assert.equal(rec.calls[0].args.some((arg) => arg.includes("PROMPT-MARKER")), false);

  const streamRec = recorder({ stdout: ["ok"] });
  stdout = capture();
  stderr = capture();
  const stdin = Readable.from([Buffer.from("part one "), Buffer.from("part two")]);
  assert.equal(await remotesCommand(["ask", "box", "deepseek", "-"], {
    stateDir: state, stdout, stderr, stdin, deps: { spawn: streamRec.spawn },
  }), 0, stderr.text);
  assert.equal(streamRec.children[0].stdin.written, "part one part two");

  // A prompt over the stdin limit is refused before anything is started.
  const bigRec = recorder({ stdout: ["ok"] });
  stdout = capture();
  stderr = capture();
  async function* bigChunks() {
    const chunk = Buffer.alloc(1024 * 1024, "x");
    for (let index = 0; index < 11; index += 1) yield chunk;
  }
  assert.equal(await remotesCommand(["ask", "box", "deepseek", "-"], {
    stateDir: state, stdout, stderr, stdin: Readable.from(bigChunks()), deps: { spawn: bigRec.spawn },
  }), 1);
  assert.match(stderr.text, /too large/i);
  assert.equal(bigRec.calls.length, 0);

  stdout = capture();
  stderr = capture();
  assert.equal(await remotesCommand(["ask", "box", "deepseek", "-"], {
    stateDir: state, stdout, stderr, stdin: "", deps: { spawn: streamRec.spawn },
  }), 2);
  assert.ok(stderr.text.startsWith('Usage: agent-hub remotes ask NAME AGENT "<prompt>"|-'));
});

test("ask validates the folder override stays at or below the remote folder", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  await saveRemote(state, "winbox", { docker: "c1", folder: "C:/Work" });
  await saveRemote(state, "slashbox", { docker: "c2", folder: "C:/Work/" });
  await saveRemote(state, "nixbox", { wsl: "Ubuntu", folder: "/home/me/game/" });
  const rec = recorder({ stdout: ["ok"] });

  for (const folder of ["/etc", "/home/me/game2", "/home/me/game/../etc", "relative", "C:/elsewhere"]) {
    const stdout = capture();
    const stderr = capture();
    const code = await remotesCommand(["ask", "box", "deepseek", "hi", "--folder", folder], {
      stateDir: state, stdout, stderr, deps: { spawn: rec.spawn },
    });
    assert.equal(code, 2, `${folder} -> ${stderr.text}`);
    assert.match(stderr.text, /--folder|absolute/i);
  }
  assert.equal(rec.calls.length, 0);

  for (const folder of ["C:/Work", "C:/Work/sub", "c:/work/SUB/"]) {
    const stdout = capture();
    const stderr = capture();
    const code = await remotesCommand(["ask", "winbox", "deepseek", "hi", "--folder", folder], {
      stateDir: state, stdout, stderr, deps: { spawn: rec.spawn },
    });
    assert.equal(code, 0, `${folder} -> ${stderr.text}`);
    assert.ok(rec.calls.at(-1).args.includes(folder));
  }
  const up = capture();
  const upErr = capture();
  assert.equal(await remotesCommand(["ask", "winbox", "deepseek", "hi", "--folder", "D:/Work"], {
    stateDir: state, stdout: up, stderr: upErr, deps: { spawn: rec.spawn },
  }), 2);
  assert.match(upErr.text, /--folder/i);

  // A folder saved with a trailing slash still contains its subfolders.
  for (const [remoteName, folder] of [["slashbox", "C:/Work/sub"], ["nixbox", "/home/me/game/sub"]]) {
    const okOut = capture();
    const okErr = capture();
    assert.equal(await remotesCommand(["ask", remoteName, "deepseek", "hi", "--folder", folder], {
      stateDir: state, stdout: okOut, stderr: okErr, deps: { spawn: rec.spawn },
    }), 0, `${remoteName} ${folder}: ${okErr.text}`);
  }
});

test("ask refuses unsafe flag values as wrong usage and reports remote failures as exit 1", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  const rec = recorder({ stdout: ["ok"] });

  const badValue = capture();
  const badErr = capture();
  assert.equal(await remotesCommand(["ask", "box", "deepseek", "hi", "--model", "bad model"], {
    stateDir: state, stdout: badValue, stderr: badErr, deps: { spawn: rec.spawn },
  }), 2);
  assert.match(badErr.text, /^model may only contain/i);
  assert.equal(rec.calls.length, 0);

  const missing = capture();
  const missingErr = capture();
  assert.equal(await remotesCommand(["ask", "box", "deepseek", "hi"], {
    stateDir: state, stdout: missing, stderr: missingErr,
    deps: {
      spawn: () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    },
  }), 1);
  assert.match(missingErr.text, /was not found on this computer/i);
  assert.match(missingErr.text, /install it or add it to PATH/i);
});

test("remotesCommand catches unexpected errors from a command and returns 1", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  const rec = recorder({ stdout: ["deepseek     callable  deepseek (on PATH)\n"] });
  const stderr = capture();
  const stdout = {
    write() { throw new Error("boom"); },
  };
  const code = await remotesCommand(["test", "box"], {
    stateDir: state, stdout, stderr, deps: { spawn: rec.spawn },
  });
  assert.equal(code, 1);
  assert.match(stderr.text, /boom/);
});

test("a rule here for a role also holds for a remote editing call that names no role", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "box", SSH);
  const ask = async (edit, words, askYesNo) => {
    const { spawn, calls } = recorder({ stdout: ["done"] });
    const stdout = capture();
    const stderr = capture();
    const code = await remotesCommand(["ask", "box", "deepseek", "edit it", "--edit", ...words], {
      config: { approvalGates: { edit } }, stateDir: state, stdout, stderr, askYesNo, deps: { spawn, env: { PATH: "/bin" } },
    });
    return { code, started: calls.length, stderr: stderr.text };
  };
  for (const words of [[], ["--role", "implementor"]]) {
    const denied = await ask({ roles: { implementor: "deny" } }, words);
    assert.deepEqual([denied.code, denied.started], [1, 0], words.join(" "));
    assert.match(denied.stderr, /policy_denied/);
    const unanswered = await ask({ roles: { implementor: "confirm" } }, words);
    assert.deepEqual([unanswered.code, unanswered.started], [1, 0], words.join(" "));
    assert.match(unanswered.stderr, /approval_required/);
    const questions = [];
    const approved = await ask({ roles: { implementor: "confirm" } }, words, async (question) => questions.push(question) > 0);
    assert.deepEqual([approved.code, approved.started], [0, 1], words.join(" "));
    assert.match(questions[0], /as implementor/);
  }
  assert.equal((await ask({ roles: { implementor: "deny" } }, ["--role", "test-writer"])).code, 0, "the rule is for one role");
});
