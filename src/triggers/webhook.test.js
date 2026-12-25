import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonFile } from "../harness-hub/protocol.js";
import {
  SEEN_MAX,
  createSeenStore,
  handleWebhook,
  triggerSeenFile,
} from "./webhook.js";

const secret = "hook-secret-value";
const bodyText = JSON.stringify({ ref: "refs/heads/main", action: "opened" });
const body = Buffer.from(bodyText, "utf8");

function githubHeader(raw, value = secret) {
  return `sha256=${createHmac("sha256", value).update(raw).digest("hex")}`;
}

function agentHeader(timestamp, raw, value = secret) {
  return `sha256=${createHmac("sha256", value).update(`${timestamp}.`).update(raw).digest("hex")}`;
}

function setup(overrides = {}) {
  const trigger = {
    enabled: true,
    when: { webhook: { secretEnv: "HOOK_SECRET", events: ["push"] } },
    task: "Handle a push",
  };
  const triggers = { build: trigger, ...(overrides.triggers ?? {}) };
  const env = { HOOK_SECRET: secret, ...(overrides.env ?? {}) };
  const fired = [];
  const fire = async (name, event) => {
    fired.push({ name, event });
    return { fired: true, job: "work_0123456789abcdef" };
  };
  return { triggers, env, fired, fire };
}

const looseStores = mkdtempSync(join(tmpdir(), "agent-hub-triggers-loose-"));
test.after(() => rmSync(looseStores, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

/** A store of its own for a call that is not about repeats. */
const looseStore = () => createSeenStore({ stateDir: mkdtempSync(join(looseStores, "s-")) });

function makeSeenDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-triggers-seen-"));
  mkdirSync(join(dir, "local"), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}

function call(context, {
  method = "POST",
  pathname = "/hooks/build",
  headers = {},
  raw = body,
  readBody = async () => raw,
  seen = looseStore(),
  now,
  log,
} = {}) {
  return handleWebhook({
    method,
    pathname,
    headers,
    readBody,
    triggers: context.triggers,
    env: context.env,
    fire: context.fire,
    seen,
    now,
    log,
  });
}

test("valid GitHub and agent-hub signatures fire once and return 202 with the job id", async () => {
  const context = setup();
  const github = await call(context, {
    headers: {
      "X-Hub-Signature-256": githubHeader(body),
      "X-GitHub-Event": "push",
      "X-GitHub-Delivery": "delivery-1",
    },
  });
  assert.equal(github.status, 202);
  assert.deepEqual(github.body, { fired: true, job: "work_0123456789abcdef" });
  assert.equal(context.fired.length, 1);
  assert.equal(context.fired[0].name, "build");
  assert.equal(context.fired[0].event.type, "webhook");
  assert.equal(context.fired[0].event.event, "push");
  assert.deepEqual(context.fired[0].event.payload, JSON.parse(bodyText));

  const timestamp = "1767225600";
  const now = (Number(timestamp) + 10) * 1000;
  const agent = await call(context, {
    now: () => now,
    headers: {
      "X-Agent-Hub-Signature": agentHeader(timestamp, body),
      "X-Agent-Hub-Timestamp": timestamp,
      "X-Agent-Hub-Event": "push",
      "X-Agent-Hub-Delivery": "delivery-2",
    },
  });
  assert.equal(agent.status, 202);
  assert.equal(context.fired.length, 2);
});

test("all authentication failures return the exact same 401", async () => {
  const context = setup({
    triggers: {
      disabled: { enabled: false, when: { webhook: { secretEnv: "HOOK_SECRET" } }, task: "off" },
      missingSecret: { enabled: true, when: { webhook: { secretEnv: "NO_SUCH_SECRET" } }, task: "no secret" },
    },
  });
  const timestamp = "1767225600";
  const bad = [
    await call(context, { pathname: "/hooks/unknown", headers: { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push" } }),
    await call(context, { pathname: "/hooks/disabled", headers: { "X-Hub-Signature-256": githubHeader(body) } }),
    await call(context, { pathname: "/hooks/missingSecret", headers: { "X-Hub-Signature-256": githubHeader(body) } }),
    await call(context, { headers: { "X-Hub-Signature-256": githubHeader(body, "wrong") , "X-GitHub-Event": "push" } }),
    await call(context, { headers: { "X-Hub-Signature-256": "sha256=abcd", "X-GitHub-Event": "push" } }),
    await call(context, { headers: { "X-Hub-Signature-256": githubHeader(Buffer.from("other body")), "X-GitHub-Event": "push" } }),
    await call(context, { headers: { "X-Hub-Signature-256": "not-a-signature", "X-GitHub-Event": "push" } }),
    await call(context, { headers: {} }),
    await call(context, {
      now: () => (Number(timestamp) + 360) * 1000,
      headers: {
        "X-Agent-Hub-Signature": agentHeader(timestamp, body),
        "X-Agent-Hub-Timestamp": timestamp,
        "X-Agent-Hub-Event": "push",
      },
    }),
  ];
  for (const result of bad) {
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: "Unauthorized." });
  }
  assert.equal(context.fired.length, 0);
});

test("events filter returns 200 ignored, and non-POST or other paths are handled separately", async () => {
  const context = setup();
  const ignored = await call(context, {
    headers: { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "ping" },
  });
  assert.equal(ignored.status, 200);
  assert.deepEqual(ignored.body, { ignored: true });
  const noEvent = await call(context, { headers: { "X-Hub-Signature-256": githubHeader(body) } });
  assert.deepEqual(noEvent, { status: 200, body: { ignored: true } });
  assert.equal(context.fired.length, 0);

  const get = await call(context, { method: "GET", headers: {} });
  assert.equal(get.status, 405);
  assert.equal(await call(context, { pathname: "/other" }), undefined);
  assert.equal(await call(context, { pathname: "/hooks/build/extra" }), undefined);
  assert.equal(await call(context, { pathname: "/hooks/" }), undefined);
});

test("repeated delivery or signature answers 200, and a GitHub signature does not expire after an hour", async (t) => {
  const context = setup();
  let nowMs = 1_767_225_600_000;
  const seen = createSeenStore({ stateDir: makeSeenDir(t), now: () => nowMs });
  const headers = {
    "X-Hub-Signature-256": githubHeader(body),
    "X-GitHub-Event": "push",
    "X-GitHub-Delivery": "same-delivery",
  };
  const first = await call(context, { headers, seen, now: () => nowMs });
  assert.equal(first.status, 202);
  const second = await call(context, { headers, seen, now: () => nowMs + 1000 });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { duplicate: true });
  assert.equal(context.fired.length, 1);

  nowMs += 60 * 60 * 1000 + 1;
  const third = await call(context, { headers, seen, now: () => nowMs });
  assert.equal(third.status, 200);
  assert.deepEqual(third.body, { duplicate: true });
  assert.equal(context.fired.length, 1, "a GitHub signature does not expire after an hour");

  const signatureOnly = { "X-Hub-Signature-256": githubHeader(Buffer.from("signature body")), "X-GitHub-Event": "push" };
  const raw = Buffer.from("signature body");
  const firstSig = await call(context, { headers: signatureOnly, raw, seen, now: () => nowMs });
  assert.equal(firstSig.status, 202);
  const secondSig = await call(context, { headers: signatureOnly, raw, seen, now: () => nowMs + 1000 });
  assert.equal(secondSig.status, 200);
  assert.equal(secondSig.body.duplicate, true);
  assert.equal(context.fired.length, 2);
});

test("a copied request does not fire again under another delivery ID or with its signature in capitals", async () => {
  const context = setup();
  const seen = looseStore();
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push", "X-GitHub-Delivery": "one" };
  assert.equal((await call(context, { headers, seen })).status, 202);
  const capitals = githubHeader(body).replace(/[0-9a-f]{64}/, (hex) => hex.toUpperCase());
  for (const changed of [{ "X-GitHub-Delivery": "two" }, { "X-Hub-Signature-256": capitals, "X-GitHub-Delivery": "three" }]) {
    assert.deepEqual((await call(context, { headers: { ...headers, ...changed }, seen })).body, { duplicate: true });
  }
  assert.equal(context.fired.length, 1);
});

test("a delivery that could not start a job can be sent again", async () => {
  const context = setup();
  const seen = looseStore();
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push", "X-GitHub-Delivery": "one" };
  let answer = { fired: false, reason: "unfinished" };
  const busy = { ...context, fire: async () => answer };
  assert.equal((await call(busy, { headers, seen })).status, 409);
  answer = { fired: true, job: "work_0123456789abcdef" };
  assert.equal((await call(busy, { headers, seen })).status, 202);
});

test("GitHub's ping after a hook is set up does not start a job", async () => {
  const context = setup({ triggers: { all: { enabled: true, when: { webhook: { secretEnv: "HOOK_SECRET" } }, task: "Any event" } } });
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "ping" };
  assert.deepEqual(await call(context, { pathname: "/hooks/all", headers }), { status: 200, body: { ignored: true } });
  assert.equal(context.fired.length, 0);
});

test("body limit returns 413 for large bytes or rejected reads, and 400 for unreadable bodies", async () => {
  const context = setup();
  const big = await call(context, {
    headers: { "X-Hub-Signature-256": githubHeader(Buffer.alloc(1)) },
    raw: Buffer.alloc(256 * 1024 + 1),
  });
  assert.equal(big.status, 413);
  const rejectedLarge = await call(context, {
    readBody: async () => { throw new RangeError("body is too large"); },
  });
  assert.equal(rejectedLarge.status, 413);
  const rejectedOther = await call(context, {
    readBody: async () => { throw new Error("socket closed"); },
  });
  assert.equal(rejectedOther.status, 400);
  assert.equal(context.fired.length, 0);
});

test("the replay store is bounded and expires entries", async (t) => {
  let nowMs = 1000;
  const store = createSeenStore({ stateDir: makeSeenDir(t), now: () => nowMs, max: 2, ttlMs: 100 });
  assert.equal(await store.add("a", { timed: true }), true);
  assert.equal(await store.add("a", { timed: true }), false);
  assert.equal(await store.add("b", { timed: true }), true);
  assert.equal(await store.add("c", { timed: true }), true);
  assert.equal(await store.add("b", { timed: true }), false);
  assert.equal(await store.add("a", { timed: true }), true, "the oldest entry was dropped");
  assert.equal(await store.add("c", { timed: true }), false);
  nowMs += 101;
  assert.equal(await store.add("c", { timed: true }), true, "entries expire");
  await store.forget("c");
  assert.equal(await store.add("c", { timed: true }), true);
});

test("a request in our own form is not accepted later as one from GitHub", async () => {
  const context = setup({ triggers: { build: { enabled: true, when: { webhook: { secretEnv: "HOOK_SECRET" } }, task: "Handle a push" } } });
  const now = () => Date.UTC(2026, 0, 1, 12);
  const old = now() - 24 * 60 * 60 * 1000;
  for (const timestamp of [String(old / 1000), String(old), new Date(old).toISOString(), "2025-12-31T12:00+00:00"]) {
    const signature = agentHeader(timestamp, body);
    const ownForm = { "x-agent-hub-timestamp": timestamp, "x-agent-hub-signature": signature };
    assert.equal((await call(context, { headers: ownForm, now })).status, 401, `${timestamp} is too old`);
    // The same signature over the same bytes, sent as if GitHub had signed them.
    const raw = Buffer.concat([Buffer.from(`${timestamp}.`), body]);
    assert.equal(githubHeader(raw), signature);
    assert.equal((await call(context, { headers: { "x-hub-signature-256": signature }, raw, now })).status, 401, timestamp);
  }
  assert.equal(context.fired.length, 0);
  const plain = Buffer.from("3.5 is a number");
  assert.equal((await call(context, { headers: { "x-hub-signature-256": githubHeader(plain) }, raw: plain, now })).status, 202, "other text is fine");
});

test("a second engine on the same folder refuses a signature the first one remembered", async (t) => {
  const dir = makeSeenDir(t);
  const nowMs = 1_767_225_600_000;
  const clock = () => nowMs;
  const first = createSeenStore({ stateDir: dir, now: clock });
  const second = createSeenStore({ stateDir: dir, now: clock });
  const context = setup();
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push" };
  assert.equal((await call(context, { headers, seen: first, now: clock })).status, 202);
  const duplicate = await call(context, { headers, seen: second, now: clock });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, { duplicate: true });
  assert.equal(context.fired.length, 1);
});

test("a timestamped signature is remembered for an hour and then expires", async (t) => {
  const dir = makeSeenDir(t);
  let nowMs = 1_767_225_600_000;
  const clock = () => nowMs;
  const store = createSeenStore({ stateDir: dir, now: clock });
  const key = "build:sha256=timestamped";
  assert.equal(await store.add(key, { timed: true }), true);
  assert.equal(await store.add(key, { timed: true }), false);
  nowMs += 60 * 60 * 1000 - 1;
  assert.equal(await store.add(key, { timed: true }), false, "still remembered just before the hour");
  nowMs += 1;
  assert.equal(await store.add(key, { timed: true }), true, "expired at the hour");
});

test("two stores adding the same signature at the same moment start exactly one job", async (t) => {
  const dir = makeSeenDir(t);
  const first = createSeenStore({ stateDir: dir });
  const second = createSeenStore({ stateDir: dir });
  const context = setup();
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push" };
  const [a, b] = await Promise.all([
    call(context, { headers, seen: first }),
    call(context, { headers, seen: second }),
  ]);
  assert.deepEqual([a.status, b.status].sort((x, y) => x - y), [200, 202]);
  assert.equal(context.fired.length, 1);
});

test("a refused request is forgotten on disk so another engine can start it", async (t) => {
  const dir = makeSeenDir(t);
  const first = createSeenStore({ stateDir: dir });
  const second = createSeenStore({ stateDir: dir });
  const context = setup();
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push" };
  let answer = { fired: false, reason: "unfinished" };
  let submissions = 0;
  const busy = { ...context, fire: async () => { submissions += 1; return answer; } };
  assert.equal((await call(busy, { headers, seen: first })).status, 409);
  answer = { fired: true, job: "work_0123456789abcdef" };
  assert.equal((await call(busy, { headers, seen: second })).status, 202);
  assert.equal(submissions, 2);
});

test("the replay file keeps at most 10,000 signatures and drops the oldest", async (t) => {
  const dir = makeSeenDir(t);
  const file = triggerSeenFile(dir);
  assert.equal(SEEN_MAX, 10_000);
  const entries = Array.from({ length: 10_000 }, (_, index) => ({
    digest: String(index).padStart(22, "0"),
    at: index + 1,
    expiresAt: null,
  }));
  writeJsonFile(file, { version: 1, entries });
  const store = createSeenStore({ stateDir: dir, now: () => 20_000 });
  assert.equal(await store.add("build:sha256=new", { timed: false }), true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.entries.length, 10_000);
  assert.equal(saved.entries.some((entry) => entry.digest === "0000000000000000000000"), false, "oldest is gone");
  assert.equal(saved.entries.some((entry) => entry.digest === "0000000000000000000001"), true, "newer entries stay");
  assert.equal(saved.entries.some((entry) => entry.at === 20_000), true, "new entry is stored");
});

test("expired timestamped entries go before GitHub entries when the store is full", async (t) => {
  const dir = makeSeenDir(t);
  let nowMs = 1_000_000;
  const clock = () => nowMs;
  const store = createSeenStore({ stateDir: dir, now: clock, max: 2 });
  assert.equal(await store.add("build:github-one", { timed: false }), true);
  nowMs += 1;
  assert.equal(await store.add("build:timed", { timed: true }), true);
  nowMs += 60 * 60 * 1000;
  assert.equal(await store.add("build:github-two", { timed: false }), true);
  assert.equal(await store.add("build:github-one", { timed: false }), false, "the GitHub entry was not pushed out");
  assert.equal(await store.add("build:github-two", { timed: false }), false);
});

test("a broken or too large replay file refuses the web hook and stays unchanged", async (t) => {
  const dir = makeSeenDir(t);
  const file = triggerSeenFile(dir);
  const headers = { "X-Hub-Signature-256": githubHeader(body), "X-GitHub-Event": "push" };
  const broken = [
    "{ not json",
    JSON.stringify({ version: 2, entries: [] }),
    JSON.stringify({ version: 1, entries: "nope" }),
    JSON.stringify({ version: 1, entries: [{ at: 1, expiresAt: null }] }),
    JSON.stringify({ version: 1, entries: [{ digest: null, at: 1, expiresAt: null }] }),
    JSON.stringify({ version: 1, entries: [{ digest: 42, at: 1, expiresAt: null }] }),
    JSON.stringify({ version: 1, entries: [{ digest: true, at: 1, expiresAt: null }] }),
    JSON.stringify({ version: 1, entries: [{ digest: "abc", at: "later", expiresAt: null }] }),
    "x".repeat(4 * 1024 * 1024 + 1),
  ];
  for (const content of broken) {
    writeFileSync(file, content);
    const context = setup();
    const logged = [];
    const response = await call(context, { headers, seen: createSeenStore({ stateDir: dir }), log: (line) => logged.push(line) });
    assert.equal(response.status, 500);
    assert.doesNotMatch(response.body.error, /triggers-seen|[\\/]/, "the sender does not learn a path of this computer");
    assert.match(logged.join("\n"), /Delete this file.*triggers-seen\.json/);
    assert.equal(readFileSync(file, "utf8"), content, "the broken file is not overwritten");
    assert.equal(context.fired.length, 0);
  }
});

test("the replay file stores digests, not signatures", async (t) => {
  const dir = makeSeenDir(t);
  const context = setup();
  const signature = githubHeader(body);
  const headers = { "X-Hub-Signature-256": signature, "X-GitHub-Event": "push" };
  assert.equal((await call(context, { headers, seen: createSeenStore({ stateDir: dir }) })).status, 202);
  const text = readFileSync(triggerSeenFile(dir), "utf8");
  assert.equal(text.includes(signature), false);
  assert.equal(text.includes(signature.slice("sha256=".length)), false);
  const saved = JSON.parse(text);
  assert.equal(saved.version, 1);
  assert.equal(saved.entries.length, 1);
  assert.match(saved.entries[0].digest, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(typeof saved.entries[0].at, "number");
});
