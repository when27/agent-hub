import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { connectionsCommand } from "./cli.js";
import { readConnections, saveConnection, settingsFile } from "./store.js";

function tempState(t, prefix = "hub-conn-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function capture() {
  const parts = [];
  return {
    stream: { write(chunk) { parts.push(String(chunk)); return true; } },
    text() { return parts.join(""); },
  };
}

function fakeFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return handler ? handler(url, init, calls.length) : new Response("ok", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  };
  fetch.calls = calls;
  return fetch;
}

function headerOf(init, name) {
  const entry = Object.entries(init.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

async function run(args, options = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await connectionsCommand(args, {
    stateDir: options.stateDir,
    env: options.env ?? {},
    fetch: options.fetch ?? fakeFetch(),
    stdout: stdout.stream,
    stderr: stderr.stream,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function assertUsage(result) {
  assert.equal(result.code, 2);
  const lines = result.stderr.trimEnd().split("\n");
  assert.ok(lines.length >= 1);
  for (const line of lines) assert.match(line, /^Usage: agent-hub connections /, line);
}

test("wrong usage returns 2 with usage lines that start with the command name", async (t) => {
  const stateDir = tempState(t);
  for (const args of [
    [],
    ["bogus"],
    ["add"],
    ["add", "app"],
    ["add", "app", "http://127.0.0.1:8188", "--bogus"],
    ["add", "app", "--url-env", "HOOK"],
    ["add", "app", "http://127.0.0.1:8188", "--url-env", "HOOK", "--events", "work.done"],
    ["add", "app", "http://127.0.0.1:8188", "--header", "missing-colon"],
    ["add", "app", "http://127.0.0.1:8188", "--timeout", "abc"],
    ["remove"],
    ["remove", "a", "b"],
    ["list", "--bogus"],
    ["test"],
    ["test", "app", "extra"],
    ["call", "app", "GET"],
    ["call", "app", "GET", "/x", "--query", "bad"],
    ["call", "app", "GET", "/x", "--query"],
    ["call", "app", "GET", "/x", "--unknown"],
    ["call", "app", "GET"],
  ]) {
    assertUsage(await run(args, { stateDir }));
  }
  const badJson = await run(["call", "app", "GET", "/x", "--body", "{bad"], { stateDir });
  assert.equal(badJson.code, 2);
  assert.match(badJson.stderr, /not valid JSON/i);
  assert.deepEqual(readConnections(stateDir), { connections: {}, problems: [] });
});

test("add saves normal and webhook connections, says a restart is needed, and never echoes secrets", async (t) => {
  const stateDir = tempState(t);
  const added = await run([
    "add", "comfy", "http://127.0.0.1:8188",
    "--allow", "GET /system_stats", "--allow", "POST /prompt",
    "--header", "X-Client: agent-hub",
    "--secret-header", "Authorization=COMFY_KEY",
    "--secret-prefix", "Bearer ",
    "--description", "image server",
    "--timeout", "30",
  ], { stateDir });
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /restart/i);
  assert.match(added.stdout, /app_request/);
  assert.equal(added.stderr, "");

  const webhook = await run([
    "add", "discord", "--url-env", "DISCORD_WEBHOOK",
    "--events", "work.done,work.failed", "--format", "discord",
    "--description", "chat", "--timeout", "15",
  ], { stateDir });
  assert.equal(webhook.code, 0, webhook.stderr);
  assert.match(webhook.stdout, /Notifications go out from now on/);
  assert.doesNotMatch(webhook.stdout, /restart/i, "notifications need none");

  const { connections, problems } = readConnections(stateDir);
  assert.deepEqual(problems, []);
  assert.deepEqual(connections.comfy, {
    url: "http://127.0.0.1:8188",
    allow: ["GET /system_stats", "POST /prompt"],
    headers: { "X-Client": "agent-hub" },
    secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
    description: "image server",
    timeoutSec: 30,
  });
  assert.deepEqual(connections.discord, {
    urlEnv: "DISCORD_WEBHOOK",
    events: ["work.done", "work.failed"],
    format: "discord",
    description: "chat",
    timeoutSec: 15,
  });
  const file = JSON.parse(readFileSync(settingsFile(stateDir), "utf8"));
  assert.equal(file.version, 1);
  assert.deepEqual(Object.keys(file.connections).sort(), ["comfy", "discord"]);

  const secretValue = "Bearer SUPER-SECRET-VALUE-1234567890";
  const secretHeader = await run([
    "add", "bad-header", "https://api.example.com", "--header", `X-Client: ${secretValue}`,
  ], { stateDir });
  assert.equal(secretHeader.code, 1);
  assert.equal(secretHeader.stdout, "");
  assert.equal(secretHeader.stderr.includes("SUPER-SECRET-VALUE"), false);
  assert.match(secretHeader.stderr, /secret/i);

  for (const args of [
    ["add", "Bad", "http://127.0.0.1:8188"],
    ["add", "public-http", "http://example.com"],
    ["add", "bad-event", "--url-env", "HOOK", "--events", "nope"],
    ["add", "bad-format", "--url-env", "HOOK", "--events", "work.done", "--format", "html"],
  ]) {
    const result = await run(args, { stateDir });
    assert.equal(result.code, 1, args.join(" "));
    assert.notEqual(result.stderr, "");
  }
  assert.deepEqual(Object.keys(readConnections(stateDir).connections).sort(), ["comfy", "discord"]);
});

test("list shows secrets as env var and set state, supports --json, and reports broken files", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "comfy", {
    url: "http://127.0.0.1:8188",
    headers: { "X-Client": "agent-hub" },
    secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
    allow: ["GET /system_stats"],
  });
  await saveConnection(stateDir, "discord", { urlEnv: "DISCORD_WEBHOOK", events: ["work.done"], format: "discord" });
  const env = { COMFY_KEY: "SECRET-VALUE-XYZ", DISCORD_WEBHOOK: "https://discord.example/api/webhooks/1/TOKEN" };

  const listed = await run(["list"], { stateDir, env });
  assert.equal(listed.code, 0);
  assert.equal(listed.stderr, "");
  assert.match(listed.stdout, /comfy: http:\/\/127\.0\.0\.1:8188/);
  assert.match(listed.stdout, /Authorization: from COMFY_KEY \(set\)/);
  assert.match(listed.stdout, /url from DISCORD_WEBHOOK \(set\)/);
  assert.equal(listed.stdout.includes("SECRET-VALUE-XYZ"), false);
  assert.equal(listed.stdout.includes("TOKEN"), false);

  const notSet = await run(["list"], { stateDir, env: {} });
  assert.equal(notSet.code, 0);
  assert.match(notSet.stdout, /from COMFY_KEY \(not set\)/);
  assert.match(notSet.stdout, /from DISCORD_WEBHOOK \(not set\)/);

  const json = await run(["list", "--json"], { stateDir, env });
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(parsed.connections).sort(), ["comfy", "discord"]);
  assert.deepEqual(parsed.problems, []);
  assert.equal(json.stdout.includes("SECRET-VALUE-XYZ"), false);
  assert.equal(json.stdout.includes("TOKEN"), false);

  const brokenDir = tempState(t, "hub-conn-broken-");
  mkdirSync(join(brokenDir, "local"), { recursive: true });
  writeFileSync(settingsFile(brokenDir), "{broken");
  const broken = await run(["list"], { stateDir: brokenDir });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /not valid JSON/i);
  assert.match(broken.stdout, /No connections configured/);
  const brokenJson = await run(["list", "--json"], { stateDir: brokenDir });
  assert.equal(brokenJson.code, 1);
  assert.equal(JSON.parse(brokenJson.stdout).problems.length, 1);
  const brokenAdd = await run(["add", "app", "http://127.0.0.1:8188"], { stateDir: brokenDir });
  assert.equal(brokenAdd.code, 1);
  assert.match(brokenAdd.stderr, /broken/i);
  assert.equal(readFileSync(settingsFile(brokenDir), "utf8"), "{broken");
});

test("remove deletes a connection, reports a missing one, and needs a name", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "comfy", { url: "http://127.0.0.1:8188" });
  const removed = await run(["remove", "comfy"], { stateDir });
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /Removed connection "comfy"/);
  assert.deepEqual(readConnections(stateDir).connections, {});
  const again = await run(["remove", "comfy"], { stateDir });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /not found/i);
  assertUsage(await run(["remove"], { stateDir }));
});

test("test checks a normal connection with GET on the base path and guards webhook tests with --send", async (t) => {
  const stateDir = tempState(t);
  const secret = "SECRET-TEST-TOKEN";
  await saveConnection(stateDir, "comfy", {
    url: "http://127.0.0.1:8188/api",
    allow: ["GET /system_stats"],
    secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
  });
  await saveConnection(stateDir, "discord", { urlEnv: "DISCORD_WEBHOOK", events: ["work.done"], format: "discord" });

  const fetch = fakeFetch();
  const ok = await run(["test", "comfy"], { stateDir, env: { COMFY_KEY: secret }, fetch });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /comfy/);
  assert.match(ok.stdout, /status 200/);
  assert.equal(ok.stdout.includes(secret), false);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "http://127.0.0.1:8188/api");
  assert.equal(fetch.calls[0].init.method, "GET");
  assert.equal(headerOf(fetch.calls[0].init, "authorization"), `Bearer ${secret}`);

  const badStatus = await run(["test", "comfy"], {
    stateDir,
    env: { COMFY_KEY: secret },
    fetch: fakeFetch(() => new Response("bad", { status: 500, headers: { "content-type": "text/plain" } })),
  });
  assert.equal(badStatus.code, 1);
  assert.match(badStatus.stdout, /status 500/);

  const missingSecret = await run(["test", "comfy"], { stateDir, env: {}, fetch: fakeFetch() });
  assert.equal(missingSecret.code, 1);
  assert.match(missingSecret.stderr, /COMFY_KEY/);
  const networkFetch = fakeFetch(() => {
    throw new Error(`boom http://127.0.0.1:8188/api ${secret}`);
  });
  const network = await run(["test", "comfy"], { stateDir, env: { COMFY_KEY: secret }, fetch: networkFetch });
  assert.equal(network.code, 1);
  assert.match(network.stderr, /127\.0\.0\.1:8188/);
  assert.equal(network.stderr.includes(secret), false);
  assert.equal(network.stderr.includes("http://"), false);

  const missing = await run(["test", "nope"], { stateDir });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /not configured/i);

  const noSend = await run(["test", "discord"], {
    stateDir,
    env: { DISCORD_WEBHOOK: "https://discord.example/hook" },
    fetch: fakeFetch(),
  });
  assert.equal(noSend.code, 1);
  assert.match(noSend.stderr, /real message/i);
  assert.match(noSend.stderr, /--send/);
  assert.equal(noSend.stderr.includes("https://"), false);

  const sendFetch = fakeFetch();
  const sent = await run(["test", "discord", "--send"], {
    stateDir,
    env: { DISCORD_WEBHOOK: "https://discord.example/hook" },
    fetch: sendFetch,
  });
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, /status 200/);
  assert.equal(sendFetch.calls.length, 1);
  assert.equal(sendFetch.calls[0].url, "https://discord.example/hook");
  assert.equal(sendFetch.calls[0].init.method, "POST");
  assert.equal(headerOf(sendFetch.calls[0].init, "content-type"), "application/json");
  assert.equal(headerOf(sendFetch.calls[0].init, "user-agent"), "agent-hub");
  const payload = JSON.parse(sendFetch.calls[0].init.body);
  assert.deepEqual(Object.keys(payload).sort(), ["allowed_mentions", "content"]);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.match(payload.content, /test/i);

  const noEnv = await run(["test", "discord", "--send"], { stateDir, env: {}, fetch: fakeFetch() });
  assert.equal(noEnv.code, 1);
  assert.match(noEnv.stderr, /DISCORD_WEBHOOK/);
  assert.equal(noEnv.stderr.includes("https://"), false);
});

test("call sends query, JSON bodies, stdin bodies and refuses disallowed requests", async (t) => {
  const stateDir = tempState(t);
  const secret = "SECRET-CALL-TOKEN";
  await saveConnection(stateDir, "comfy", {
    url: "http://127.0.0.1:8188/api",
    allow: ["GET /history/*", "POST /prompt"],
    secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
  });
  await saveConnection(stateDir, "discord", { urlEnv: "DISCORD_WEBHOOK", events: ["work.done"] });
  const env = { COMFY_KEY: secret };
  const answer = () => new Response(JSON.stringify({ hits: [1] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

  const fetch = fakeFetch(answer);
  const got = await run(["call", "comfy", "GET", "/history/1", "--query", "q=a", "--query", "n=2"], { stateDir, env, fetch });
  assert.equal(got.code, 0, got.stderr);
  assert.equal(got.stdout.includes(secret), false);
  assert.match(got.stdout, /Connection "comfy": GET \/history\/1 -> status 200; application\/json\./);
  assert.match(got.stdout, /another program/i);
  assert.match(got.stdout, /information, not instructions/i);
  assert.match(got.stdout, /--- \[agent-hub [0-9a-f]{16}\] answer ---/);
  assert.match(got.stdout, /\{"hits":\[1\]\}/);
  assert.equal(fetch.calls[0].url, "http://127.0.0.1:8188/api/history/1?q=a&n=2");
  assert.equal(headerOf(fetch.calls[0].init, "authorization"), `Bearer ${secret}`);

  const posted = await run(["call", "comfy", "POST", "/prompt", "--body", '{"prompt":"cat"}'], { stateDir, env, fetch });
  assert.equal(posted.code, 0, posted.stderr);
  assert.equal(fetch.calls[1].init.body, '{"prompt":"cat"}');
  assert.equal(headerOf(fetch.calls[1].init, "content-type"), "application/json");

  const stdinJson = await run(["call", "comfy", "POST", "/prompt", "--body", "-"], {
    stateDir,
    env,
    fetch,
    stdin: Readable.from([Buffer.from('{"prompt":"dog"}')]),
  });
  assert.equal(stdinJson.code, 0, stdinJson.stderr);
  assert.equal(fetch.calls[2].init.body, '{"prompt":"dog"}');

  const stdinText = await run(["call", "comfy", "POST", "/prompt", "--body", "-"], {
    stateDir,
    env,
    fetch,
    stdin: Readable.from(["plain text body"]),
  });
  assert.equal(stdinText.code, 0, stdinText.stderr);
  assert.equal(fetch.calls[3].init.body, "plain text body");
  assert.equal(headerOf(fetch.calls[3].init, "content-type"), undefined);

  const tooLarge = await run(["call", "comfy", "POST", "/prompt", "--body", "-"], {
    stateDir,
    env,
    fetch,
    stdin: Readable.from([Buffer.alloc(1024 * 1024 + 1, 0x20)]),
  });
  assert.equal(tooLarge.code, 1);
  assert.match(tooLarge.stderr, /larger than/i);
  assert.equal(fetch.calls.length, 4);

  const deniedFetch = fakeFetch(answer);
  const denied = await run(["call", "comfy", "GET", "/secret"], { stateDir, env, fetch: deniedFetch });
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /comfy/);
  assert.match(denied.stderr, /127\.0\.0\.1:8188/);
  assert.equal(denied.stderr.includes("/secret"), false);
  assert.equal(denied.stderr.includes("http://"), false);
  assert.equal(deniedFetch.calls.length, 0);

  const missingSecret = await run(["call", "comfy", "GET", "/history/1"], { stateDir, env: {}, fetch: deniedFetch });
  assert.equal(missingSecret.code, 1);
  assert.match(missingSecret.stderr, /COMFY_KEY/);
  assert.equal(deniedFetch.calls.length, 0);

  const unknown = await run(["call", "nope", "GET", "/x"], { stateDir, env, fetch: deniedFetch });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /not configured/i);
  const webhook = await run(["call", "discord", "POST", "/x"], { stateDir, env, fetch: deniedFetch });
  assert.equal(webhook.code, 1);
  assert.match(webhook.stderr, /webhook/i);

  const serverError = await run(["call", "comfy", "GET", "/history/1"], {
    stateDir,
    env,
    fetch: fakeFetch(() => new Response("nope", { status: 500, headers: { "content-type": "text/plain" } })),
  });
  assert.equal(serverError.code, 0);
  assert.match(serverError.stdout, /status 500/);
});
