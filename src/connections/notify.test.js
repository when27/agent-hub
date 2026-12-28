import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createNotifier } from "./notify.js";
import { saveConnection } from "./store.js";

function tempState(t, prefix = "hub-conn-notify-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function captureFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return handler ? handler(url, init, calls.length) : new Response("ok", { status: 200 });
  };
  fetch.calls = calls;
  return fetch;
}

function headerOf(init, name) {
  const entry = Object.entries(init.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("sends every matching webhook in its format and never touches normal connections", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "discord", { urlEnv: "DISCORD_WEBHOOK", format: "discord", events: ["work.done", "work.failed"] });
  await saveConnection(stateDir, "slack", { urlEnv: "SLACK_WEBHOOK", format: "slack", events: ["*"] });
  await saveConnection(stateDir, "json-hook", { urlEnv: "JSON_WEBHOOK", events: ["work.done"] });
  await saveConnection(stateDir, "quiet", { urlEnv: "QUIET_WEBHOOK", events: ["work.failed"] });
  await saveConnection(stateDir, "comfy", { url: "https://api.example.com", allow: ["GET /**"] });
  const env = {
    DISCORD_WEBHOOK: "https://discord.example/api/webhook?wait=1",
    SLACK_WEBHOOK: "https://slack.example/hook",
    JSON_WEBHOOK: "https://json.example/hook",
    QUIET_WEBHOOK: "https://quiet.example/hook",
  };
  const fetch = captureFetch();
  const logs = [];
  const notifier = createNotifier({ stateDir, env, fetch, log: (line) => logs.push(line), retryDelaysMs: [] });
  const returned = notifier.notify("work.done", { title: "Done", text: "All good", data: { n: 1 } });
  assert.equal(returned, undefined, "notify does not block the caller or return a promise");
  assert.equal(fetch.calls.length, 0, "fetch must not start synchronously inside notify");
  notifier.notify("work.done", { title: "Long", text: "😀".repeat(1500) });
  await notifier.close();
  assert.equal(logs.length, 0, `unexpected logs: ${logs.join(" | ")}`);

  const hosts = fetch.calls.map((call) => new URL(call.url).host).sort();
  assert.deepEqual(hosts, [
    "discord.example", "discord.example",
    "json.example", "json.example",
    "slack.example", "slack.example",
  ]);
  for (const call of fetch.calls) {
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.redirect, "manual");
    assert.equal(headerOf(call.init, "content-type"), "application/json");
    assert.equal(headerOf(call.init, "user-agent"), "agent-hub");
    assert.equal(call.init.signal instanceof AbortSignal, true);
  }

  const discordCalls = fetch.calls.filter((call) => new URL(call.url).host === "discord.example");
  const firstDiscord = JSON.parse(discordCalls[0].init.body);
  assert.deepEqual(Object.keys(firstDiscord).sort(), ["allowed_mentions", "content"]);
  assert.deepEqual(firstDiscord.allowed_mentions, { parse: [] });
  assert.match(firstDiscord.content, /Done/);
  assert.match(firstDiscord.content, /All good/);
  const longDiscord = JSON.parse(discordCalls[1].init.body);
  assert.ok(longDiscord.content.length <= 2000, "discord content is at most 2000 characters");
  assert.equal(/[\ud800-\udbff]$/.test(longDiscord.content), false, "truncation must not split a surrogate pair");
  assert.equal(longDiscord.content.endsWith("…"), true);

  const slackBody = JSON.parse(fetch.calls.find((call) => new URL(call.url).host === "slack.example").init.body);
  assert.deepEqual(Object.keys(slackBody), ["text"]);
  assert.match(slackBody.text, /Done/);
  assert.match(slackBody.text, /All good/);

  const jsonBody = JSON.parse(fetch.calls.find((call) => new URL(call.url).host === "json.example").init.body);
  assert.deepEqual(Object.keys(jsonBody).sort(), ["at", "data", "event", "text", "title"]);
  assert.equal(jsonBody.event, "work.done");
  assert.equal(jsonBody.title, "Done");
  assert.equal(jsonBody.text, "All good");
  assert.deepEqual(jsonBody.data, { n: 1 });
  assert.equal(Number.isFinite(Date.parse(jsonBody.at)), true);
  assert.equal(fetch.calls.filter((call) => new URL(call.url).host === "quiet.example").length, 0);
  assert.equal(fetch.calls.some((call) => initialHost(call) === "api.example.com"), false);
});

function initialHost(call) {
  return new URL(call.url).host;
}

test("event matching uses listed events and the * wildcard", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "discord", { urlEnv: "A", format: "json", events: ["work.done", "work.failed"] });
  await saveConnection(stateDir, "slack", { urlEnv: "B", events: ["*"] });
  const env = { A: "https://a.example/hook", B: "https://b.example/hook" };
  const fetch = captureFetch();
  const notifier = createNotifier({ stateDir, env, fetch, retryDelaysMs: [] });
  notifier.notify("work.failed", { title: "Failed", text: "bad" });
  notifier.notify("trigger.fired", { title: "Fired", text: "go" });
  notifier.notify("unknown.event", { title: "?", text: "?" });
  await notifier.close();
  const failures = fetch.calls.filter((call) => JSON.parse(call.init.body).event === "work.failed").map((call) => new URL(call.url).host).sort();
  assert.deepEqual(failures, ["a.example", "b.example"]);
  const fired = fetch.calls.filter((call) => JSON.parse(call.init.body).event === "trigger.fired").map((call) => new URL(call.url).host);
  assert.deepEqual(fired, ["b.example"]);
  assert.equal(fetch.calls.length, 4);
});

test("retries network errors, 5xx and 429 with injected delays, then gives up safely", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "hook", { urlEnv: "HOOK_URL", events: ["work.done"] });
  const env = { HOOK_URL: "https://hooks.example/secret-path-TOKEN" };

  const flaky = captureFetch((url, init, count) => {
    if (count === 1) throw new Error(`network down ${url} ${init.body}`);
    if (count === 2) return new Response("oops", { status: 500 });
    return new Response("ok", { status: 200 });
  });
  const logs = [];
  const notifier = createNotifier({ stateDir, env, fetch: flaky, log: (line) => logs.push(line), retryDelaysMs: [5, 10] });
  notifier.notify("work.done", { title: "Retry", text: "please" });
  await notifier.close();
  assert.equal(flaky.calls.length, 3);
  assert.ok(logs.some((line) => /network error/i.test(line) && /retrying in 5 ms/.test(line)));
  assert.ok(logs.some((line) => /status 500/.test(line) && /retrying in 10 ms/.test(line)));
  assert.equal(logs.join("\n").includes("secret-path-TOKEN"), false);

  const failing = captureFetch(() => new Response("down", { status: 503 }));
  const failingLogs = [];
  const failingNotifier = createNotifier({ stateDir, env, fetch: failing, log: (line) => failingLogs.push(line), retryDelaysMs: [0, 0] });
  failingNotifier.notify("work.done");
  await failingNotifier.close();
  assert.equal(failing.calls.length, 3);
  assert.ok(failingLogs.some((line) => /not delivered \(status 503\) after 3 attempt/.test(line)));

  const badRequest = captureFetch(() => new Response("nope", { status: 400 }));
  const badLogs = [];
  const badNotifier = createNotifier({ stateDir, env, fetch: badRequest, log: (line) => badLogs.push(line), retryDelaysMs: [0, 0] });
  badNotifier.notify("work.done");
  await badNotifier.close();
  assert.equal(badRequest.calls.length, 1);
  assert.ok(badLogs.some((line) => /status 400/.test(line)));

  for (const retryAfter of ["0", new Date(Date.now() - 5000).toUTCString()]) {
    const started = performance.now();
    const limited = captureFetch((url, init, count) => (count === 1
      ? new Response("slow down", { status: 429, headers: { "retry-after": retryAfter } })
      : new Response("ok", { status: 200 })));
    const limitedLogs = [];
    const limitedNotifier = createNotifier({
      stateDir,
      env,
      fetch: limited,
      log: (line) => limitedLogs.push(line),
      retryDelaysMs: [2000],
    });
    limitedNotifier.notify("work.done");
    await limitedNotifier.close();
    assert.equal(limited.calls.length, 2, retryAfter);
    assert.ok(performance.now() - started < 1000, `Retry-After ${retryAfter} must be honoured before the 2000 ms delay`);
    assert.ok(limitedLogs.some((line) => /status 429/.test(line) && /retrying in 0 ms/.test(line)), retryAfter);
  }
});

test("missing webhook env and unprintable messages are logged without leaking or throwing", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "hook", { urlEnv: "HOOK_URL", events: ["work.done"] });
  const fetch = captureFetch();
  const logs = [];
  const notifier = createNotifier({ stateDir, env: {}, fetch, log: (line) => logs.push(line), retryDelaysMs: [] });
  notifier.notify("work.done", { title: "Hi", text: "There" });
  const circular = { self: null };
  circular.self = circular;
  notifier.notify("work.done", { title: "Bad", data: circular });
  assert.doesNotThrow(() => notifier.notify("work.done", { title: "Bad", data: 1n }));
  await notifier.close();
  assert.equal(fetch.calls.length, 0);
  assert.ok(logs.some((line) => /HOOK_URL/.test(line) && /is not set/.test(line) && /hook/.test(line)));
  assert.ok(logs.some((line) => /could not be prepared/.test(line)));
});

test("drops the oldest waiting messages beyond 100 and counts them in the log", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "hook", { urlEnv: "HOOK_URL", events: ["work.done"] });
  const env = { HOOK_URL: "https://hooks.example/hook" };
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fetch = captureFetch(async (url, init, count) => {
    if (count === 1) await gate;
    return new Response("ok", { status: 200 });
  });
  const logs = [];
  const notifier = createNotifier({ stateDir, env, fetch, log: (line) => logs.push(line), retryDelaysMs: [] });
  notifier.notify("work.done", { title: "m-000" });
  await waitFor(() => fetch.calls.length === 1);
  for (let index = 1; index <= 105; index += 1) {
    notifier.notify("work.done", { title: `m-${String(index).padStart(3, "0")}` });
  }
  assert.ok(logs.some((line) => /queue is full \(100 waiting\)/.test(line)));
  assert.ok(logs.some((line) => /5 dropped in total/.test(line)));
  release();
  await notifier.close();
  assert.equal(fetch.calls.length, 101);
  const titles = fetch.calls.map((call) => JSON.parse(call.init.body).title);
  assert.equal(titles.includes("m-000"), true);
  for (const dropped of ["m-001", "m-002", "m-003", "m-004", "m-005"]) {
    assert.equal(titles.includes(dropped), false, `${dropped} should have been dropped`);
  }
  for (const kept of ["m-006", "m-050", "m-105"]) {
    assert.equal(titles.includes(kept), true, `${kept} should have been kept`);
  }
});

test("close waits for the rest and stops taking new messages", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "hook", { urlEnv: "HOOK_URL", events: ["work.done"] });
  const env = { HOOK_URL: "https://hooks.example/hook" };
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fetch = captureFetch(async () => {
    await gate;
    return new Response("ok", { status: 200 });
  });
  const logs = [];
  const notifier = createNotifier({ stateDir, env, fetch, log: (line) => logs.push(line), retryDelaysMs: [] });
  notifier.notify("work.done", { title: "before close" });
  await waitFor(() => fetch.calls.length === 1);
  let closed = false;
  const closing = notifier.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false, "close must wait for queued messages");
  notifier.notify("work.done", { title: "after close" });
  release();
  await closing;
  assert.equal(closed, true);
  assert.equal(fetch.calls.length, 1, "notify after close must be dropped");
  assert.ok(logs.some((line) => /closing/.test(line)));
});
test("a server that never answers costs its time limit, not every later message", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "agent-hub-connections-notify-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  await saveConnection(stateDir, "dead", { urlEnv: "DEAD_HOOK", events: ["work.done"], timeoutSec: 0.05 });
  await saveConnection(stateDir, "live", { urlEnv: "LIVE_HOOK", events: ["work.done"] });
  const sent = [];
  const fetch = (url, { signal }) => {
    sent.push(new URL(url).hostname);
    if (!url.includes("dead")) return Promise.resolve(new Response("ok"));
    return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const lines = [];
  const notifier = createNotifier({
    stateDir, fetch, log: (line) => lines.push(line), retryDelaysMs: [],
    env: { DEAD_HOOK: "https://dead.example/hook", LIVE_HOOK: "https://live.example/hook" },
  });
  notifier.notify("work.done", { title: "Finished" });
  await notifier.close();
  assert.deepEqual(sent, ["dead.example", "live.example"]);
  assert.match(lines.join("\n"), /"dead": work\.done failed/);
});

test("retry waits and the close deadline keep the program alive until they are done", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "hook", { urlEnv: "HOOK_URL", events: ["work.done"] });
  const originalSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (callback, ms, ...args) => {
    const handle = originalSetTimeout(callback, ms, ...args);
    timers.push({ handle, ms });
    return handle;
  };
  t.after(() => { globalThis.setTimeout = originalSetTimeout; });
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    if (calls === 1) throw new Error("network down");
    return new Response("ok", { status: 200 });
  };
  try {
    const notifier = createNotifier({
      stateDir, env: { HOOK_URL: "https://hooks.example/hook" }, fetch, log: () => {}, retryDelaysMs: [1],
    });
    notifier.notify("work.done", { title: "Retry" });
    await notifier.close();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(calls, 2, "the retry ran after the first attempt failed");
  assert.ok(timers.length >= 2, "the retry wait and the close deadline timers were created");
  for (const { handle, ms } of timers) {
    assert.equal(handle.hasRef(), true, `timer of ${ms} ms must keep the program alive`);
  }
});

test("a time limit with a fraction of a millisecond still sends", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "short", { urlEnv: "HOOK", events: ["work.done"], timeoutSec: 1.23456 });
  const sent = [];
  const notifier = createNotifier({
    stateDir, retryDelaysMs: [], log: () => {}, env: { HOOK: "https://short.example/hook" },
    fetch: (url) => { sent.push(url); return Promise.resolve(new Response("ok")); },
  });
  notifier.notify("work.done", { title: "Finished" });
  await notifier.close();
  assert.equal(sent.length, 1);
});
