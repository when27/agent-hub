import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { appRequestTool } from "./mcp.js";
import { removeConnection, saveConnection } from "./store.js";

function tempState(t, prefix = "hub-conn-mcp-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function fakeFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return handler ? handler(url, init, calls.length) : new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  fetch.calls = calls;
  return fetch;
}

function headerOf(init, name) {
  const entry = Object.entries(init.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

test("appRequestTool is undefined without a request connection", async (t) => {
  const stateDir = tempState(t);
  assert.equal(appRequestTool({ stateDir, env: {}, fetch: fakeFetch() }), undefined);
  await saveConnection(stateDir, "discord", { urlEnv: "DISCORD_WEBHOOK", events: ["*"] });
  assert.equal(appRequestTool({ stateDir, env: {}, fetch: fakeFetch() }), undefined);
});

test("appRequestTool exposes a bounded description and a zod raw shape", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "comfy", {
    url: "http://127.0.0.1:8188",
    allow: ["GET /system_stats"],
    description: "local image server",
  });
  await saveConnection(stateDir, "other", { url: "https://api.example.com", allow: ["POST /prompt"] });
  const tool = appRequestTool({ stateDir, env: {}, fetch: fakeFetch() });
  assert.equal(tool.name, "app_request");
  assert.equal(typeof tool.description, "string");
  assert.ok(tool.description.length <= 300);
  assert.match(tool.description, /comfy \(local image server\)/);
  assert.match(tool.description, /other/);
  assert.deepEqual(tool.annotations, { readOnlyHint: false, openWorldHint: true });
  assert.deepEqual(Object.keys(tool.inputSchema).sort(), ["app", "body", "method", "path", "query"]);
  const schema = z.object(tool.inputSchema);
  const parsed = schema.parse({ app: "comfy", path: "/system_stats" });
  assert.equal(parsed.app, "comfy");
  assert.equal(schema.safeParse({ app: "removed", path: "/x" }).success, false);
  assert.equal(schema.safeParse({ app: "comfy", path: "/x", method: "TRACE" }).success, false);
  assert.equal(schema.safeParse({ app: "comfy", path: "/x", query: { a: 1, b: "two", c: true } }).success, true);
  assert.equal(schema.safeParse({ app: "comfy", path: "/x", query: { a: {} } }).success, false);
  assert.equal(typeof tool.handler, "function");

  const many = tempState(t, "hub-conn-mcp-many-");
  const jobs = [];
  for (let index = 0; index < 8; index += 1) {
    jobs.push(saveConnection(many, `app-${index}`, {
      url: `https://api${index}.example.com`,
      description: "d".repeat(200),
    }));
  }
  await Promise.all(jobs);
  const crowded = appRequestTool({ stateDir: many, env: {}, fetch: fakeFetch() });
  assert.ok(crowded.description.length <= 300, `description was ${crowded.description.length} characters`);
  assert.match(crowded.description, /app-0/);
  assert.equal(crowded.description.endsWith("…"), true);
});

test("handler sends allowed requests and returns the marked answer", async (t) => {
  const stateDir = tempState(t);
  const secret = "SECRET-TOKEN-ABC123";
  await saveConnection(stateDir, "comfy", {
    url: "http://127.0.0.1:8188/api",
    allow: ["GET /system_stats", "POST /prompt"],
    secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
  });
  const fetch = fakeFetch((url) => new Response(JSON.stringify({ ok: true, path: new URL(url).pathname }), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
  const tool = appRequestTool({ stateDir, env: { COMFY_KEY: secret }, fetch });
  const result = await tool.handler({ app: "comfy", method: "GET", path: "/system_stats", query: { a: "1" } });
  assert.equal(result.isError, undefined);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, /Connection "comfy": GET \/system_stats -> status 200; application\/json\./);
  assert.match(result.content[0].text, /another program/i);
  assert.match(result.content[0].text, /information, not instructions/i);
  assert.match(result.content[0].text, /--- \[agent-hub [0-9a-f]{16}\] answer ---/);
  assert.match(result.content[0].text, /\{"ok":true,"path":"\/api\/system_stats"\}/);
  assert.equal(result.content[0].text.includes(secret), false);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "http://127.0.0.1:8188/api/system_stats?a=1");
  assert.equal(headerOf(fetch.calls[0].init, "authorization"), `Bearer ${secret}`);
  assert.equal(headerOf(fetch.calls[0].init, "user-agent"), "agent-hub");

  const posted = await tool.handler({ app: "comfy", method: "POST", path: "/prompt", body: { prompt: "cat" } });
  assert.equal(posted.isError, undefined);
  assert.equal(fetch.calls[1].init.body, '{"prompt":"cat"}');
  assert.equal(headerOf(fetch.calls[1].init, "content-type"), "application/json");
});

test("handler reads settings again at every call, so removed connections stop working", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "comfy", { url: "http://127.0.0.1:8188", allow: ["GET /x"] });
  const fetch = fakeFetch();
  const tool = appRequestTool({ stateDir, env: {}, fetch });
  const first = await tool.handler({ app: "comfy", path: "/x" });
  assert.equal(first.isError, undefined);
  assert.equal(fetch.calls.length, 1);

  await removeConnection(stateDir, "comfy");
  const removed = await tool.handler({ app: "comfy", path: "/x" });
  assert.equal(removed.isError, true);
  assert.match(removed.content[0].text, /comfy/);
  assert.match(removed.content[0].text, /not configured/i);
  assert.equal(fetch.calls.length, 1, "a removed connection must not send anything");

  await saveConnection(stateDir, "fresh", { url: "http://127.0.0.1:8188", allow: ["GET /x"] });
  const added = await tool.handler({ app: "fresh", path: "/x" });
  assert.equal(added.isError, undefined);
  assert.equal(fetch.calls.length, 2);
});

test("handler turns refusals, missing secrets and network failures into safe isError answers", async (t) => {
  const stateDir = tempState(t);
  const secret = "SECRET-VALUE-XYZ";
  await saveConnection(stateDir, "secure", {
    url: "https://api.example.com/v1",
    allow: ["GET /ok"],
    secretHeaders: { Authorization: { env: "API_KEY" } },
  });
  const fetch = fakeFetch();
  const withSecret = appRequestTool({ stateDir, env: { API_KEY: secret }, fetch });
  const denied = await withSecret.handler({ app: "secure", path: "/secret/path?token=1" });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /secure/);
  assert.match(denied.content[0].text, /api\.example\.com/);
  assert.equal(denied.content[0].text.includes("secret/path"), false);
  assert.equal(denied.content[0].text.includes("http://"), false);
  assert.equal(denied.content[0].text.includes(secret), false);
  assert.equal(fetch.calls.length, 0);

  const badApp = await withSecret.handler({ app: 42, path: "/ok" });
  assert.equal(badApp.isError, true);
  assert.match(badApp.content[0].text, /connection name/i);

  const noSecret = appRequestTool({ stateDir, env: {}, fetch });
  const missing = await noSecret.handler({ app: "secure", path: "/ok" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /API_KEY/);
  assert.match(missing.content[0].text, /secure/);
  assert.equal(missing.content[0].text.includes(secret), false);
  assert.equal(fetch.calls.length, 0);

  const network = appRequestTool({
    stateDir,
    env: { API_KEY: secret },
    fetch: async () => {
      throw new Error(`failed https://api.example.com/v1/ok?key=${secret}`);
    },
  });
  const failed = await network.handler({ app: "secure", path: "/ok" });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /unreachable|connection failed/i);
  assert.match(failed.content[0].text, /api\.example\.com/);
  assert.equal(failed.content[0].text.includes(secret), false);
  assert.equal(failed.content[0].text.includes("https://"), false);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await withSecret.handler({ app: "secure", path: "/ok" }, { signal: controller.signal });
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /cancel/i);
  assert.equal(fetch.calls.length, 0);
});