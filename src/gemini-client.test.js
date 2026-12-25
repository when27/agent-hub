import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GeminiReader } from "./gemini-client.js";
import { askGemini } from "./gemini.js";
import { loadConfig } from "./config.js";

test("the API reader preserves context by slot, starts fresh on rotation and never falls back", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "gemini-integration-"));
  writeFileSync(join(cwd, "demo.js"), "export const answer = 42;");
  const requests = [];
  const reader = new GeminiReader({
    key: () => "fixture-only",
    dir: join(cwd, "budget"),
    fetchImpl: async (url, init) => {
      assert.equal(init.headers["x-goog-api-key"], "fixture-only");
      assert.equal(init.body.includes("fixture-only"), false);
      const { contents } = JSON.parse(init.body);
      requests.push(contents);
      const part = requests.length === 1
        ? { functionCall: { name: "read_file", args: { path: "demo.js" } } }
        : { text: "demo.js:1" };
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 200, totalTokenCount: 250, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
        }),
      };
    },
  });
  t.after(() => { reader.close(); rmSync(cwd, { recursive: true, force: true }); });
  const agent = loadConfig().agents.gemini;
  const base = { cwd, prompt: "Inspect demo.js", model: agent.model, idleMinutes: 20, timeoutMs: 5000, monthlyUsd: 10 };
  const usage = [];
  const first = await reader.run({ ...base, session: { slot: "A" }, onUsage: (u) => usage.push(u.totalTokenCount) });
  assert.equal(first.text, "demo.js:1");
  assert.deepEqual(usage, [250, 250], "every request of the call reports its use");
  assert.equal(requests[1].at(-1).parts[0].functionResponse.response.content, "export const answer = 42;");
  const next = await reader.run({ ...base, session: { slot: "A", id: first.id } });
  assert.equal(next.id, first.id);
  assert.equal(requests[2].length, 5);
  for (const session of [{ slot: "B", id: first.id }, { slot: "A" }]) {
    const fresh = await reader.run({ ...base, session });
    assert.notEqual(fresh.id, first.id);
    assert.equal(requests.at(-1).length, 1);
  }
  await assert.rejects(reader.run({ ...base, monthlyUsd: 0, session: {} }), { code: "BUDGET_EXCEEDED" });
  assert.equal(requests.length, 5);
});

test("the API reader reports timeouts in seconds with timedOut and keeps caller cancels as cancels", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "gemini-timeout-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const reader = new GeminiReader({
    key: () => "fixture-only",
    dir: join(cwd, "budget"),
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      const abort = () => reject(init.signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, { once: true });
    }),
  });
  t.after(() => reader.close());
  const agent = loadConfig().agents.gemini;
  const base = { cwd, prompt: "Inspect", model: agent.model, idleMinutes: 20, monthlyUsd: 10, session: {} };

  await assert.rejects(reader.run({ ...base, timeoutMs: 50 }), err => {
    assert.equal(err.timedOut, true);
    assert.match(err.message, /timed out after 0\.05s/);
    assert.notEqual(err.cancelled, true);
    return true;
  });

  const controller = new AbortController();
  const pending = reader.run({ ...base, timeoutMs: 5000, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, err => {
    assert.equal(err.cancelled, true);
    assert.match(err.message, /cancel/);
    assert.notEqual(err.timedOut, true);
    return true;
  });
});

test("askGemini ignores a throwing onUsage and still reports usage when budget settle throws", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "gemini-usage-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const model = loadConfig().agents.gemini.model;
  const usageMetadata = { promptTokenCount: 20, totalTokenCount: 25, candidatesTokenCount: 5 };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata,
    }),
  });

  const ok = await askGemini({
    cwd,
    prompt: "Check",
    model,
    apiKey: "fixture-only",
    budget: { reserve: () => () => {} },
    fetchImpl,
    onUsage: () => { throw new Error("usage boom"); },
  });
  assert.equal(ok.text, "ok");

  const reported = [];
  const settleError = new Error("ledger write failed");
  await assert.rejects(
    askGemini({
      cwd,
      prompt: "Check",
      model,
      apiKey: "fixture-only",
      budget: { reserve: () => () => { throw settleError; } },
      fetchImpl,
      onUsage: (u) => reported.push(u),
    }),
    (err) => err === settleError,
  );
  assert.deepEqual(reported, [usageMetadata]);
});
