import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTrigger } from "../triggers/store.js";
import { createWorkQueue } from "../work-queue/store.js";
import { serveCommand } from "./cli.js";
import { DEFAULT_API_PORT } from "./key.js";

const config = {
  agents: {
    gemini: { enabled: true, provider: "gemini", title: "Gemini" },
  },
};

function tempDir(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-openai-cli-"))); // on a Mac, /var is a link
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture() {
  const stream = {
    text: "",
    write(chunk) { stream.text += String(chunk); },
  };
  return stream;
}

function withTimeout(promise, ms, label) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolvePromise(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function request(port, { path = "/v1/models", auth, timeoutMs = 3000, method = "GET", headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      agent: false,
      headers: { ...headers, ...(auth ? { Authorization: auth } : {}) },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolvePromise({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

test("--help prints usage and creates nothing", async (t) => {
  const stateDir = tempDir(t);
  const out = capture();
  const err = capture();
  const code = await serveCommand(["--help"], { config, stateDir, stdout: out, stderr: err });
  assert.equal(code, 0);
  assert.equal(err.text, "");
  assert.match(out.text, /--port/);
  assert.match(out.text, /--cwd/);
  assert.match(out.text, /8791/);
  assert.match(out.text, /read-only/i);
  assert.match(out.text, /Ctrl\+C/);
  assert.equal(existsSync(join(stateDir, "local", "openai-api.key")), false);
});

test("invalid options and folders return exit code 2", async (t) => {
  const folder = tempDir(t);
  const file = join(folder, "not-a-folder.txt");
  writeFileSync(file, "x");
  const cases = [
    [["--bogus"], /Unknown option/],
    [["extra"], /Unexpected argument/],
    [["--port"], /--port.*argument missing/],
    [["--port", "abc"], /Invalid --port/],
    [["--port", ""], /Invalid --port/],
    [["--port", "-1"], /--port/],
    [["--port", "65536"], /Invalid --port/],
    [["--cwd"], /--cwd.*argument missing/],
    [["--cwd", join(folder, "does-not-exist")], /does-not-exist is not a folder/],
    [["--cwd", file], /not-a-folder\.txt is not a folder/],
  ];
  for (const [args, pattern] of cases) {
    const out = capture();
    const err = capture();
    const code = await serveCommand(args, { config, stateDir: tempDir(t), cwd: folder, stdout: out, stderr: err });
    assert.equal(code, 2, args.join(" "));
    assert.match(err.text, pattern, args.join(" "));
    assert.equal(out.text, "", args.join(" "));
  }
});

test("a port in use names the port and --port", async (t) => {
  const folder = tempDir(t);
  const stateDir = tempDir(t);
  const blocker = net.createServer();
  await new Promise((resolvePromise) => blocker.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => new Promise((resolvePromise) => blocker.close(() => resolvePromise())));
  const port = blocker.address().port;
  const out = capture();
  const err = capture();
  const controller = new AbortController();
  const code = await withTimeout(serveCommand(["--port", String(port), "--cwd", folder], {
    config, stateDir, cwd: folder, stdout: out, stderr: err, signal: controller.signal,
  }), 3000, "port-in-use error");
  assert.equal(code, 1);
  assert.match(err.text, new RegExp(`\\b${port}\\b`));
  assert.match(err.text, /--port/);
  assert.equal(out.text, "");
  const key = readFileSync(join(stateDir, "local", "openai-api.key"), "utf8").trim();
  assert.match(key, /^ahk_/);
  assert.ok(!out.text.includes(key));
  assert.ok(!err.text.includes(key));
});

test("an autostart serve on a busy port ends cleanly with a clear message and writes no record", async (t) => {
  const folder = tempDir(t);
  const stateDir = tempDir(t);
  const root = tempDir(t);
  const blocker = net.createServer();
  await new Promise((resolvePromise) => blocker.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => new Promise((resolvePromise) => blocker.close(() => resolvePromise())));
  const port = blocker.address().port;
  const out = capture();
  const err = capture();
  const code = await withTimeout(serveCommand(["--port", String(port), "--cwd", folder], {
    config, stateDir, cwd: folder, stdout: out, stderr: err, autostart: true, root,
  }), 3000, "autostart port-in-use error");
  assert.equal(code, 0, "a login start that loses the port must not look like a crash to launchd or systemd");
  assert.match(err.text, /already in use/);
  assert.match(err.text, /startup copy stops/);
  assert.equal(existsSync(join(root, "local", "serve-autostart.json")), false);
  assert.equal(out.text, "");
});

test("an autostart serve records its pid and start time until it stops cleanly", async (t) => {
  const folder = tempDir(t);
  const stateDir = tempDir(t);
  const root = tempDir(t);
  const out = capture();
  const err = capture();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const running = serveCommand(["--port", "0", "--cwd", folder], {
    config, stateDir, cwd: folder, stdout: out, stderr: err, signal: controller.signal,
    autostart: true, root, getStartTime: () => "1700000000000",
  });
  const recordPath = join(root, "local", "serve-autostart.json");
  await waitFor(() => existsSync(recordPath), "the record, which comes after the startup banner");
  assert.deepEqual(JSON.parse(readFileSync(recordPath, "utf8")), {
    v: 1, pid: process.pid, startTime: "1700000000000", port: Number(/127\.0\.0\.1:(\d+)/.exec(out.text)[1]), cwd: folder,
  });
  controller.abort();
  assert.equal(await withTimeout(running, 5000, "serve to stop"), 0);
  assert.equal(existsSync(recordPath), false);
});

test("starts, prints the banner without the key, serves models and stops on abort", async (t) => {
  const folder = tempDir(t);
  const stateDir = tempDir(t);
  const out = capture();
  const err = capture();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const running = serveCommand(["--port", "0", "--cwd", folder], {
    config, stateDir, cwd: folder, stdout: out, stderr: err, signal: controller.signal,
  });
  await waitFor(() => /Base URL: http:\/\/127\.0\.0\.1:\d+\/v1/.test(out.text), "startup banner");
  const match = /Base URL: http:\/\/127\.0\.0\.1:(\d+)\/v1/.exec(out.text);
  const port = Number(match[1]);
  assert.ok(port > 0);
  assert.equal(DEFAULT_API_PORT, 8791);
  assert.match(out.text, new RegExp(`Folder: ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(out.text, /read-only/i);
  assert.match(out.text, /Ctrl\+C/);
  const keyPath = join(stateDir, "local", "openai-api.key");
  assert.ok(out.text.includes(`API key file: ${keyPath}`));
  const key = readFileSync(keyPath, "utf8").trim();
  assert.match(key, /^ahk_[A-Za-z0-9_-]{43}$/);
  assert.ok(!out.text.includes(key));
  assert.ok(!err.text.includes(key));

  const models = await request(port, { auth: `Bearer ${key}` });
  assert.equal(models.status, 200);
  assert.equal(JSON.parse(models.text).object, "list");

  controller.abort();
  const code = await withTimeout(running, 3000, "serveCommand to resolve");
  assert.equal(code, 0);
  await assert.rejects(request(port, { auth: `Bearer ${key}`, timeoutMs: 500 }), /ECONNREFUSED|timed out/);
});

test("a malformed key file stops the CLI with a clear message and no key text", async (t) => {
  const folder = tempDir(t);
  const stateDir = tempDir(t);
  mkdirSync(join(stateDir, "local"), { recursive: true });
  writeFileSync(join(stateDir, "local", "openai-api.key"), "broken-key\n");
  const out = capture();
  const err = capture();
  const code = await serveCommand(["--port", "0", "--cwd", folder], {
    config, stateDir, cwd: folder, stdout: out, stderr: err, signal: new AbortController().signal,
  });
  assert.equal(code, 1);
  assert.match(err.text, /malformed/i);
  assert.equal(out.text, "");
  assert.ok(!out.text.includes("broken-key"));
  assert.ok(!err.text.includes("broken-key"));
});

/** A running `serve` whose agent is the given function. */
async function startServe(t, { ask, stateDir = tempDir(t), stop = new AbortController(), pruneMs } = {}) {
  const folder = tempDir(t);
  const out = capture();
  const err = capture();
  const running = serveCommand(["--port", "0", "--cwd", folder], { config, stateDir, cwd: folder, stdout: out, stderr: err, signal: stop.signal, ask, pruneMs });
  t.after(async () => {
    stop.abort();
    await running;
  });
  await waitFor(() => /Press Ctrl\+C/.test(out.text), "startup banner");
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(out.text)[1]);
  const auth = `Bearer ${readFileSync(join(stateDir, "local", "openai-api.key"), "utf8").trim()}`;
  const post = async (path, body, { headers = { "Content-Type": "application/json" }, ...options } = {}) => {
    const answer = await request(port, { path, method: "POST", body, headers, ...options });
    return { status: answer.status, body: JSON.parse(answer.text) };
  };
  return { folder, stateDir, out, err, port, auth, post, stop, running, queue: createWorkQueue({ stateDir }) };
}

const job = (extra = {}) => JSON.stringify({ title: "Look", source: "test", task: "Check the log.", ...extra });

test("work sent to /v1/work is answered by the named agent, read-only and in the folder of serve", async (t) => {
  const calls = [];
  const { auth, post, folder, port } = await startServe(t, {
    ask: async (_config, agent, options) => {
      calls.push({ agent, ...options });
      return "The log is fine.";
    },
  });
  const sent = await post("/v1/work", job({ agent: "gemini" }), { auth });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const answer = await request(port, { path: `/v1/work/${sent.body.id}?wait=3`, auth, timeoutMs: 5000 });
  assert.equal(JSON.parse(answer.text).state, "done");
  assert.equal(JSON.parse(answer.text).answer, "The log is fine.");
  assert.equal(calls.length, 1);
  assert.deepEqual({ agent: calls[0].agent, readOnly: calls[0].readOnly, cwd: calls[0].cwd }, { agent: "gemini", readOnly: true, cwd: folder });
  assert.match(calls[0].prompt, /Check the log\./);
});

test("/v1/work refuses a missing or wrong key, another content type, a page's request and too much text", async (t) => {
  const { auth, post, queue } = await startServe(t);
  assert.equal((await post("/v1/work", job())).status, 401);
  assert.equal((await post("/v1/work", job(), { auth: "Bearer ahk_wrong" })).status, 401);
  assert.equal((await post("/v1/work", job(), { auth, headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await post("/v1/work", job(), { auth, headers: { "Content-Type": "application/json", Origin: "https://example.com" } })).status, 403);
  assert.equal((await post("/v1/work", job({ task: "x".repeat(5 * 1024 * 1024) }), { auth })).status, 413);
  assert.equal((await post("/v1/work", job({ readOnly: false }), { auth })).status, 400, "a request cannot choose permissions");
  assert.deepEqual(queue.list({}), [], "nothing was saved");
});

test("a signed web hook starts its trigger without the key; a wrong signature does not", async (t) => {
  const stateDir = tempDir(t);
  const secret = "test-secret-for-hooks";
  process.env.AGENT_HUB_TEST_HOOK = secret;
  t.after(() => delete process.env.AGENT_HUB_TEST_HOOK);
  await saveTrigger(stateDir, "issue", { enabled: true, when: { webhook: { secretEnv: "AGENT_HUB_TEST_HOOK" } }, task: "Look at the issue." });
  const { post, queue, out } = await startServe(t, { stateDir });
  assert.match(out.text, /Triggers: issue\./);
  const body = JSON.stringify({ action: "opened" });
  const sign = (key) => ({ "Content-Type": "application/json", "X-GitHub-Event": "issues", "X-Hub-Signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}` });
  assert.equal((await post("/hooks/issue", body, { headers: sign("another secret") })).status, 401);
  assert.equal(queue.list({}).length, 0);
  const accepted = await post("/hooks/issue", body, { headers: sign(secret) });
  assert.equal(accepted.status, 202);
  assert.equal(queue.get(accepted.body.job).state, "open", "without an agent it waits for a chat");
  assert.equal((await post("/hooks/issue", "x".repeat(257 * 1024), { headers: sign(secret) })).status, 413);
});

test("stopping serve ends a running job and says so", async (t) => {
  let started;
  const isStarted = new Promise((resolvePromise) => (started = resolvePromise));
  const { auth, post, queue, stop, running } = await startServe(t, {
    ask: (_config, _agent, { signal }) => new Promise((_, reject) => {
      started();
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  });
  const { body } = await post("/v1/work", job({ agent: "gemini" }), { auth });
  await withTimeout(isStarted, 3000, "the agent to start");
  stop.abort();
  assert.equal(await withTimeout(running, 5000, "serve to stop"), 0);
  assert.equal(queue.get(body.id).state, "failed");
  assert.equal(queue.get(body.id).error.code, "stopped");
});

test("finished jobs over the limits are also removed while serve stays open", async (t) => {
  const stateDir = tempDir(t);
  const { queue } = await startServe(t, { stateDir, pruneMs: 20 });
  const add = async (task) => {
    const { id } = await queue.submit({ task });
    await queue.take({ id, by: "me" });
    return queue.finish(id, { by: "me", answer: "ok" });
  };
  const recent = await add("recent");
  const old = await add("old");
  writeFileSync(join(stateDir, "local", "work", `${old.id}.json`), JSON.stringify({ ...old, finishedAt: 1 }));
  await waitFor(() => queue.get(old.id) === undefined, "the old job to be removed");
  assert.equal(queue.get(recent.id).state, "done");
});
