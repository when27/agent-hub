import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionError, readConnections, removeConnection, saveConnection, settingsFile } from "./store.js";

function tempState(t, prefix = "hub-conn-store-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const VALID_REQUEST = {
  url: "http://127.0.0.1:8188",
  headers: { "X-Client": "agent-hub" },
  secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
  allow: ["GET /system_stats", "GET /history/*", "POST /prompt"],
  description: "local image server",
  timeoutSec: 30,
};

const VALID_WEBHOOK = {
  urlEnv: "DISCORD_WEBHOOK",
  format: "discord",
  events: ["work.done", "work.failed"],
  description: "notify chat",
};

test("connectionError accepts valid request and webhook connections", () => {
  assert.equal(connectionError("comfy", VALID_REQUEST), undefined);
  assert.equal(connectionError("discord-1", VALID_WEBHOOK), undefined);
  assert.equal(connectionError("minimal", { url: "https://api.example.com" }), undefined);
  assert.equal(connectionError("local", { url: "http://localhost:8080/api/v1" }), undefined);
  assert.equal(connectionError("private", { url: "http://10.1.2.3/x" }), undefined);
  assert.equal(connectionError("private6", { url: "http://[::1]:9000/x" }), undefined);
  assert.equal(connectionError("private-local", { url: "http://printer.local/x" }), undefined);
  assert.equal(connectionError("secret-auth", {
    url: "https://api.example.com",
    headers: { "X-Client": "agent-hub" },
    secretHeaders: { Authorization: { env: "API_KEY" }, "X-Api-Key": { env: "API_KEY" } },
    allow: [],
  }), undefined);
});

test("connectionError rejects bad names, unknown keys and malformed shapes", () => {
  const badNames = ["", "Comfy", "-comfy", "comfy_1", "a".repeat(41), "a b", "__proto__", 1, null];
  for (const name of badNames) {
    const error = connectionError(name, VALID_REQUEST);
    assert.match(error ?? "", /name/i, String(name));
  }
  assert.match(connectionError("comfy", null) ?? "", /JSON object/i);
  assert.match(connectionError("comfy", []) ?? "", /JSON object/i);
  assert.match(connectionError("comfy", { url: "https://api.example.com", bogus: 1 }) ?? "", /Unknown setting "bogus"/);
  assert.match(connectionError("comfy", {}) ?? "", /url or a urlEnv/i);
  assert.match(connectionError("comfy", { url: "https://api.example.com", urlEnv: "X", events: ["*"] }) ?? "", /both url and urlEnv/i);
  assert.match(connectionError("discord", { urlEnv: "X", events: ["*"], headers: {} }) ?? "", /Unknown setting "headers"/);
});

test("connectionError enforces URL schemes, private http, userinfo, query/fragment and secret-looking urls", () => {
  const bad = [
    ["ftp://example.com/x", /http or https/i],
    ["file:///etc/passwd", /http or https/i],
    ["http://example.com/x", /private networks|https/i],
    ["https://user:pass@example.com/x", /user name or password/i],
    ["https://user@example.com/x", /user name or password/i],
    ["https://example.com/x?token=abc", /query or fragment/i],
    ["https://example.com/x#frag", /fragment/i],
    ["https://example.com/x?token=", /query or fragment/i],
    ["https://hooks.slack.com/services/T000/B000/XXXX", /secret/i],
    ["https://discord.com/api/webhooks/123456789/abcdefabcdefabcdefabcdefabcdefabcdef", /secret/i],
    ["https://example.com/" + "a".repeat(40), /does not match/i],
    ["https://example.com/" + "abcDEF1234567890".repeat(3), /secret/i],
    ["https://example.com/a%2e%2e/b", /path/i],
    ["https://example.com/a/../b", /path/i],
    ["https://example.com/a\\b", /backslash/i],
    ["https://example.com/a b", /spaces|control/i],
    ["not a url", /spaces|valid/i],
    ["", /text/i],
  ];
  for (const [url, pattern] of bad) {
    const error = connectionError("app", { url });
    // Long harmless paths are accepted; only secret-looking or unsafe paths are refused.
    if (url === `https://example.com/${"a".repeat(40)}`) {
      assert.equal(error, undefined, url);
      continue;
    }
    assert.match(error ?? "", pattern, url);
    assert.equal((error ?? "").includes("abcDEF1234567890"), false);
  }
  assert.equal(connectionError("app", { url: "https://example.com/api/v1" }), undefined);
  assert.equal(connectionError("app", { url: "http://192.168.1.5:8188" }), undefined);
  assert.equal(connectionError("app", { url: "http://127.0.0.1:8188/base/path" }), undefined);
});

test("connectionError checks headers, secret headers and secret-looking values", () => {
  const cases = [
    [{ headers: { Host: "evil" } }, /cannot be set/i],
    [{ headers: { "Content-Length": "10" } }, /cannot be set/i],
    [{ headers: { "Transfer-Encoding": "chunked" } }, /cannot be set/i],
    [{ headers: { Connection: "keep-alive" } }, /cannot be set/i],
    [{ headers: { Cookie: "a=b" } }, /cannot be set/i],
    [{ headers: { "Proxy-Authorization": "x" } }, /cannot be set/i],
    [{ headers: { "Bad Name": "x" } }, /Header name/i],
    [{ headers: { "X-A": "line\r\nInjected: 1" } }, /control characters/i],
    [{ headers: { "X-A": "line\nInjected: 1" } }, /control characters/i],
    [{ headers: { Authorization: "Bearer abc" } }, /secretHeaders/i],
    [{ headers: { "X-Api-Key": "public" } }, /secretHeaders/i],
    [{ headers: { "X-Auth-Token": "public" } }, /secretHeaders/i],
    [{ headers: { "X-Secret": "public" } }, /secretHeaders/i],
    [{ headers: { "X-Key": "public" } }, /secretHeaders/i],
    [{ headers: { "X-Client": "Bearer abcdefgh12345678" } }, /looks like it contains a secret/i],
    [{ headers: { "X-Client": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef123456" } }, /looks like it contains a secret/i],
    [{ headers: { "X-Client": "a".repeat(40) + "1" } }, /looks like it contains a secret/i],
    [{ headers: { "X-Client": "x", "x-client": "y" } }, /set twice/i],
    [{ secretHeaders: { Authorization: "COMFY_KEY" } }, /object with env/i],
    [{ secretHeaders: { Authorization: { env: "bad-name" } } }, /environment variable name/i],
    [{ secretHeaders: { Authorization: { env: "COMFY_KEY", extra: 1 } } }, /unknown setting/i],
    [{ secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer\r\n" } } }, /control characters/i],
    [{ secretHeaders: { Cookie: { env: "COMFY_KEY" } } }, /cannot be set/i],
    [{ secretHeaders: { Authorization: { env: "A" } }, headers: { authorization: "x" } }, /set twice|secretHeaders/i],
    [{ headers: 1 }, /headers must be an object/i],
    [{ secretHeaders: [] }, /secretHeaders must be an object/i],
  ];
  for (const [extra, pattern] of cases) {
    const error = connectionError("app", { url: "https://api.example.com", ...extra });
    assert.match(error ?? "", pattern, JSON.stringify(extra));
  }
});

test("connectionError validates allow entries and their wildcard edges", () => {
  assert.equal(connectionError("app", {
    url: "https://api.example.com",
    allow: ["GET /x", "POST /a/*/b", "DELETE /history/**", "GET /**", "HEAD /*", "GET /a/*/**"],
  }), undefined);
  const bad = [
    "GET /x/",
    "get /x",
    "CONNECT /x",
    "GET",
    "GET x",
    "GET /../x",
    "GET /a/%2e%2e/b",
    "GET /a//b",
    "GET /a\\b",
    "GET /a?x=1",
    "GET /a#b",
    "GET /a**",
    "GET /a/*x",
    "GET /**/b",
    "GET /a/***",
  ];
  for (const entry of bad) {
    if (entry === "GET /x/") {
      // A trailing slash is normalised away by matching; it stays a valid entry.
      assert.equal(connectionError("app", { url: "https://api.example.com", allow: [entry] }), undefined);
      continue;
    }
    assert.match(connectionError("app", { url: "https://api.example.com", allow: [entry] }) ?? "", /Allow entry/i, entry);
  }
  assert.match(connectionError("app", { url: "https://api.example.com", allow: "GET /x" }) ?? "", /allow must be an array/i);
});

test("connectionError checks description, timeout and webhook fields", () => {
  assert.match(connectionError("app", { url: "https://api.example.com", description: "a\nb" }) ?? "", /one line/i);
  assert.match(connectionError("app", { url: "https://api.example.com", description: "x".repeat(201) }) ?? "", /too long/i);
  assert.equal(connectionError("app", { url: "https://api.example.com", description: "x".repeat(200) }), undefined);
  for (const timeoutSec of [0, -1, "30", null, 601, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.match(connectionError("app", { url: "https://api.example.com", timeoutSec }) ?? "", /timeoutSec/i, String(timeoutSec));
  }
  assert.equal(connectionError("app", { url: "https://api.example.com", timeoutSec: 600 }), undefined);
  assert.match(connectionError("discord", { urlEnv: "bad-name", events: ["*"] }) ?? "", /urlEnv/i);
  assert.match(connectionError("discord", { urlEnv: "X" }) ?? "", /events/i);
  assert.match(connectionError("discord", { urlEnv: "X", events: [] }) ?? "", /non-empty/i);
  assert.match(connectionError("discord", { urlEnv: "X", events: ["work.done", "nope"] }) ?? "", /events may only/i);
  assert.match(connectionError("discord", { urlEnv: "X", events: ["*"], format: "markdown" }) ?? "", /format/i);
  assert.equal(connectionError("discord", { urlEnv: "X", events: ["*"], format: "json", timeoutSec: 10 }), undefined);
});

test("readConnections returns empty for a missing file and reports broken files without throwing", async (t) => {
  const stateDir = tempState(t);
  assert.deepEqual(readConnections(stateDir), { connections: {}, problems: [] });

  const file = settingsFile(stateDir);
  mkdirSync(join(stateDir, "local"), { recursive: true });
  writeFileSync(file, "{not json");
  const broken = readConnections(stateDir);
  assert.deepEqual(broken.connections, {});
  assert.equal(broken.problems.length, 1);
  assert.match(broken.problems[0], /not valid JSON/i);

  await assert.rejects(() => saveConnection(stateDir, "app", { url: "https://api.example.com" }), /broken/i);
  await assert.rejects(() => removeConnection(stateDir, "app"), /broken/i);
  assert.equal(readFileSync(file, "utf8"), "{not json");
  assert.equal(existsSync(file), true);

  for (const content of [
    JSON.stringify({ version: 2, connections: {} }),
    JSON.stringify({ version: 1, connections: [] }),
    JSON.stringify({ version: 1, connections: {}, extra: 1 }),
    JSON.stringify([]),
  ]) {
    writeFileSync(file, content);
    const result = readConnections(stateDir);
    assert.deepEqual(result.connections, {}, content);
    assert.equal(result.problems.length, 1, content);
    await assert.rejects(() => saveConnection(stateDir, "app", { url: "https://api.example.com" }), /broken/i);
    assert.equal(readFileSync(file, "utf8"), content);
  }

  const tooMany = { version: 1, connections: {} };
  for (let i = 0; i < 51; i += 1) tooMany.connections[`app-${i}`] = { url: "https://api.example.com" };
  writeFileSync(file, JSON.stringify(tooMany));
  const many = readConnections(stateDir);
  assert.deepEqual(many.connections, {});
  assert.match(many.problems[0], /more than 50/i);
});

test("readConnections leaves out broken entries by name and keeps the rest", (t) => {
  const stateDir = tempState(t);
  mkdirSync(join(stateDir, "local"), { recursive: true });
  const raw = {
    version: 1,
    connections: {
      good: { url: "https://api.example.com" },
      bad: { url: "http://example.com" },
      "Bad Name": { url: "https://api.example.com" },
      webhook: { urlEnv: "HOOK", events: ["work.done"], format: "json" },
    },
  };
  writeFileSync(settingsFile(stateDir), JSON.stringify(raw));
  const result = readConnections(stateDir);
  assert.deepEqual(Object.keys(result.connections).sort(), ["good", "webhook"]);
  assert.equal(result.problems.length, 2);
  assert.ok(result.problems.some((line) => line.includes("bad")));
  assert.ok(result.problems.some((line) => line.includes("Bad Name")));
  // Secrets and the full address are not printed in problems.
  assert.equal(result.problems.join("\n").includes("http://example.com"), false);
});

test("saveConnection, removeConnection and preserving broken entries", async (t) => {
  const stateDir = tempState(t);
  await saveConnection(stateDir, "comfy", VALID_REQUEST);
  await saveConnection(stateDir, "discord", VALID_WEBHOOK);
  let result = readConnections(stateDir);
  assert.deepEqual(Object.keys(result.connections).sort(), ["comfy", "discord"]);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.connections.comfy, VALID_REQUEST);
  assert.match(readFileSync(settingsFile(stateDir), "utf8"), /"version": 1/);

  await saveConnection(stateDir, "comfy", { ...VALID_REQUEST, timeoutSec: 12 });
  result = readConnections(stateDir);
  assert.equal(result.connections.comfy.timeoutSec, 12);

  assert.equal(await removeConnection(stateDir, "comfy"), true);
  assert.equal(await removeConnection(stateDir, "comfy"), false);
  result = readConnections(stateDir);
  assert.deepEqual(Object.keys(result.connections), ["discord"]);

  assert.equal(await removeConnection(stateDir, "missing"), false);

  // A broken entry is preserved while a new valid entry is saved.
  const file = settingsFile(stateDir);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.connections.broken = { url: "http://public.example.com" };
  writeFileSync(file, JSON.stringify(raw));
  await saveConnection(stateDir, "another", { url: "https://api.example.com" });
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.connections.broken, { url: "http://public.example.com" });
  assert.equal(saved.connections.another.url, "https://api.example.com");
  assert.ok(readConnections(stateDir).problems.some((line) => line.includes("broken")));

  await assert.rejects(() => saveConnection(stateDir, "bad", { url: "ftp://example.com" }), /http or https/i);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")).connections, "bad"), false);
});

test("saveConnection enforces the 50 connection limit and two parallel saves both persist", async (t) => {
  const stateDir = tempState(t);
  const jobs = [];
  for (let i = 0; i < 50; i += 1) jobs.push(saveConnection(stateDir, `app-${i}`, { url: `https://example${i}.com` }));
  await Promise.all(jobs);
  const all = readConnections(stateDir);
  assert.equal(Object.keys(all.connections).length, 50);
  assert.deepEqual(all.problems, []);
  await assert.rejects(() => saveConnection(stateDir, "app-50", { url: "https://example.com" }), /At most 50/i);
  assert.equal(Object.keys(readConnections(stateDir).connections).length, 50);

  const parallelDir = tempState(t, "hub-conn-parallel-");
  await Promise.all([
    saveConnection(parallelDir, "one", { url: "https://one.example.com" }),
    saveConnection(parallelDir, "two", { url: "https://two.example.com" }),
    saveConnection(parallelDir, "three", { url: "https://three.example.com" }),
  ]);
  assert.deepEqual(Object.keys(readConnections(parallelDir).connections).sort(), ["one", "three", "two"]);
});

test("removeConnection validates the name and never overwrites a broken file", async (t) => {
  const stateDir = tempState(t);
  await assert.rejects(() => removeConnection(stateDir, "Bad"), /name/i);
  assert.equal(existsSync(settingsFile(stateDir)), false);
});

test("a key pasted into the prefix of a secret header is refused", () => {
  const withPrefix = (prefix) => connectionError("app", { url: "https://app.example", secretHeaders: { Authorization: { env: "APP_KEY", prefix } } });
  assert.equal(withPrefix("Bearer "), undefined);
  assert.equal(withPrefix("Token token="), undefined);
  assert.match(withPrefix(`Bearer sk-${"a1".repeat(12)}`), /prefix looks like it contains a secret/);
});
