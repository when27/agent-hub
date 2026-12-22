import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { announcedQueue } from "./announce.js";
import { createWorkQueue } from "./store.js";

function setUp(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-announce-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const sent = [];
  return { sent, queue: announcedQueue(createWorkQueue({ stateDir }), { notify: (event, message) => sent.push({ event, ...message }) }) };
}

test("a job is announced when it opens and when it ends, without its task or answer", async (t) => {
  const { sent, queue } = setUp(t);
  const open = await queue.submit({ task: "private task", title: "Check it", source: "ci" });
  await queue.take({ by: "chat" });
  await queue.finish(open.id, { by: "chat", answer: "private answer" });
  const queued = await queue.submit({ task: "private task", title: "Ask", source: "ci", agent: "deepseek" });
  await queue.claimQueued();
  await queue.complete(queued.id, { error: { code: "failed", message: "private reason" } });
  assert.deepEqual(sent.map(({ event, title, data }) => [event, title, data.id, data.agent]), [
    ["work.open", "Check it", open.id, undefined],
    ["work.done", "Check it", open.id, undefined],
    ["work.failed", "Ask", queued.id, "deepseek"],
  ]);
  assert.doesNotMatch(JSON.stringify(sent), /private/);
});

test("a job that was cancelled while it ran is not announced as finished", async (t) => {
  const { sent, queue } = setUp(t);
  const job = await queue.submit({ task: "x", title: "x", source: "ci", agent: "deepseek" });
  await queue.claimQueued();
  await queue.cancel(job.id);
  assert.equal((await queue.complete(job.id, { answer: "late" })).state, "cancelled");
  assert.deepEqual(sent, []);
});
