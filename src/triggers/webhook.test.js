import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createSeenStore, handleWebhook } from "./webhook.js";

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

function call(context, {
  method = "POST",
  pathname = "/hooks/build",
  headers = {},
  raw = body,
  readBody = async () => raw,
  seen,
  now,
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

test("repeated delivery or signature within an hour answers 200 without firing again", async () => {
  const context = setup();
  let nowMs = 1_767_225_600_000;
  const seen = createSeenStore({ now: () => nowMs });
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
  assert.equal(third.status, 202);
  assert.equal(context.fired.length, 2);

  const signatureOnly = { "X-Hub-Signature-256": githubHeader(Buffer.from("signature body")), "X-GitHub-Event": "push" };
  const raw = Buffer.from("signature body");
  const firstSig = await call(context, { headers: signatureOnly, raw, seen, now: () => nowMs });
  assert.equal(firstSig.status, 202);
  const secondSig = await call(context, { headers: signatureOnly, raw, seen, now: () => nowMs + 1000 });
  assert.equal(secondSig.status, 200);
  assert.equal(secondSig.body.duplicate, true);
  assert.equal(context.fired.length, 3);
});

test("a copied request does not fire again under another delivery ID or with its signature in capitals", async () => {
  const context = setup();
  const seen = createSeenStore();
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
  const seen = createSeenStore();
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

test("the replay store is bounded and expires entries", () => {
  let nowMs = 1000;
  const store = createSeenStore({ now: () => nowMs, max: 2, ttlMs: 100 });
  assert.equal(store.add("a"), true);
  assert.equal(store.add("a"), false);
  assert.equal(store.add("b"), true);
  assert.equal(store.add("c"), true);
  assert.equal(store.add("b"), false);
  assert.equal(store.add("a"), true, "the oldest entry was dropped");
  assert.equal(store.add("c"), false);
  nowMs += 101;
  assert.equal(store.add("c"), true, "entries expire");
  store.forget("c");
  assert.equal(store.add("c"), true);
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
