import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveCommand } from "./cli.js";
import { DEFAULT_API_PORT } from "./key.js";

const config = {
  agents: {
    gemini: { enabled: true, provider: "gemini", title: "Gemini" },
  },
};

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-openai-cli-"));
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

function request(port, { path = "/v1/models", auth, timeoutMs = 3000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path,
      agent: false,
      headers: auth ? { Authorization: auth } : {},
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
    req.end();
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
