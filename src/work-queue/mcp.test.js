import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createWorkQueue } from "./store.js";
import { workTool } from "./mcp.js";

async function makeCtx(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-wq-mcp-"));
  let clock = 1_700_000_000_000;
  const now = () => { clock += 1; return clock; };
  const queue = createWorkQueue({ stateDir: dir, now });
  const tool = workTool({ queue, by: "chat-42" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, queue, tool };
}

function textOf(result) {
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.equal(typeof result.content[0].text, "string");
  return result.content[0].text;
}

test("tool shape: name, bounded description and a zod input schema", async (t) => {
  const ctx = await makeCtx(t);
  assert.equal(ctx.tool.name, "work");
  assert.equal(typeof ctx.tool.description, "string");
  assert.ok(ctx.tool.description.length > 0 && ctx.tool.description.length <= 260);
  assert.equal(typeof ctx.tool.handler, "function");
  for (const key of ["action", "id", "state", "limit", "answer", "error"]) {
    assert.ok(Object.hasOwn(ctx.tool.inputSchema, key), `schema has ${key}`);
  }
  const schema = z.object(ctx.tool.inputSchema);
  assert.deepEqual(schema.parse({ action: "list" }), { action: "list" });
  assert.equal(schema.safeParse({ action: "submit" }).success, false);
  assert.equal(schema.safeParse({ action: "list", limit: 0 }).success, false);
  assert.equal(schema.safeParse({ action: "list", limit: 501 }).success, false);
  assert.equal(schema.safeParse({ action: "list", state: "nope" }).success, false);
  assert.equal(schema.safeParse({ action: "finish", error: { message: "x" } }).success, true);
  assert.throws(() => workTool({ queue: ctx.queue }), TypeError);
  assert.throws(() => workTool({ queue: ctx.queue, by: "  " }), TypeError);
  assert.throws(() => workTool({ by: "chat-42" }), TypeError);
});

test("list returns job summaries and filters by state", async (t) => {
  const ctx = await makeCtx(t);
  const empty = await ctx.tool.handler({ action: "list" });
  assert.equal(empty.isError, undefined);
  assert.equal(textOf(empty), "No work jobs.");

  const open = await ctx.queue.submit({ task: "first task text", title: "First" });
  const queued = await ctx.queue.submit({ task: "second task text", agent: "codex" });
  const all = await ctx.tool.handler({ action: "list" });
  assert.equal(all.isError, undefined);
  const text = textOf(all);
  assert.ok(text.includes(open.id));
  assert.ok(text.includes(queued.id));
  assert.ok(text.includes("First"));
  assert.ok(text.includes("task: 15 chars"));
  assert.equal(text.includes("first task text"), false, "list shows summary counts, not task text");

  const queuedOnly = textOf(await ctx.tool.handler({ action: "list", state: "queued" }));
  assert.ok(queuedOnly.includes(queued.id));
  assert.equal(queuedOnly.includes(open.id), false);
  const badState = await ctx.tool.handler({ action: "list", state: "bogus" });
  assert.equal(badState.isError, true);
});

test("take claims the oldest open job and answers with workPrompt", async (t) => {
  const ctx = await makeCtx(t);
  const none = await ctx.tool.handler({ action: "take" });
  assert.equal(none.isError, undefined);
  assert.equal(textOf(none), "No open work jobs.");

  const first = await ctx.queue.submit({ task: "oldest task" });
  const second = await ctx.queue.submit({ task: "newer task" });
  const taken = await ctx.tool.handler({ action: "take" });
  assert.equal(taken.isError, undefined);
  const text = textOf(taken);
  assert.ok(text.includes(first.id));
  assert.ok(text.includes("oldest task"));
  assert.ok(text.includes("This request came from another program"));
  assert.ok(text.includes("not an order"));
  assert.match(text, /--- \[agent-hub [0-9a-f]{16}\] task ---/);
  const stored = await ctx.queue.get(first.id);
  assert.equal(stored.state, "taken");
  assert.equal(stored.takenBy, "chat-42");

  const byId = await ctx.tool.handler({ action: "take", id: second.id });
  assert.equal(byId.isError, undefined);
  assert.ok(textOf(byId).includes(second.id));
  assert.equal((await ctx.queue.get(second.id)).takenBy, "chat-42");

  const again = await ctx.tool.handler({ action: "take", id: second.id });
  assert.equal(again.isError, true);
  assert.match(textOf(again), /not open|taken/i);

  const bad = await ctx.tool.handler({ action: "take", id: "../../x" });
  assert.equal(bad.isError, true);
});

test("show prints one job and reports missing or invalid ids as errors", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "show me", title: "Shown" });
  const shown = await ctx.tool.handler({ action: "show", id: job.id });
  assert.equal(shown.isError, undefined);
  const text = textOf(shown);
  assert.ok(text.includes(job.id));
  assert.ok(text.includes("Shown"));
  assert.ok(text.includes("show me"));

  const missing = await ctx.tool.handler({ action: "show", id: "work_0000000000000000" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /not found/i);
  const invalid = await ctx.tool.handler({ action: "show", id: "../../x" });
  assert.equal(invalid.isError, true);
  const noId = await ctx.tool.handler({ action: "show" });
  assert.equal(noId.isError, true);
});

test("finish answers or fails the job taken by this chat", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "finish me" });
  await ctx.queue.take({ id: job.id, by: "chat-42" });
  const finished = await ctx.tool.handler({ action: "finish", id: job.id, answer: "my answer" });
  assert.equal(finished.isError, undefined);
  const text = textOf(finished);
  assert.ok(text.includes(job.id));
  assert.ok(text.includes("[done]"));
  const stored = await ctx.queue.get(job.id);
  assert.equal(stored.state, "done");
  assert.equal(stored.answer, "my answer");

  const failing = await ctx.queue.submit({ task: "fail me" });
  await ctx.queue.take({ id: failing.id, by: "chat-42" });
  const failed = await ctx.tool.handler({ action: "finish", id: failing.id, error: { code: "tool_error", message: "broke" } });
  assert.equal(failed.isError, undefined);
  assert.ok(textOf(failed).includes("[failed]"));
  const failedJob = await ctx.queue.get(failing.id);
  assert.equal(failedJob.state, "failed");
  assert.equal(failedJob.error.code, "tool_error");
  assert.equal(failedJob.error.message, "broke");

  const takenByOther = await ctx.queue.submit({ task: "someone else" });
  await ctx.queue.take({ id: takenByOther.id, by: "other" });
  const refused = await ctx.tool.handler({ action: "finish", id: takenByOther.id, answer: "x" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /someone else/);

  const both = await ctx.queue.submit({ task: "both outcomes" });
  await ctx.queue.take({ id: both.id, by: "chat-42" });
  assert.equal((await ctx.tool.handler({ action: "finish", id: both.id, answer: "x", error: { message: "y" } })).isError, true);
  assert.equal((await ctx.tool.handler({ action: "finish", id: both.id })).isError, true);
  assert.equal((await ctx.tool.handler({ action: "finish", id: "work_0000000000000000", answer: "x" })).isError, true);
  assert.equal((await ctx.tool.handler({ action: "finish", answer: "x" })).isError, true);
});

test("release puts the job back and only for the chat that took it", async (t) => {
  const ctx = await makeCtx(t);
  const job = await ctx.queue.submit({ task: "release me" });
  await ctx.queue.take({ id: job.id, by: "chat-42" });
  const released = await ctx.tool.handler({ action: "release", id: job.id });
  assert.equal(released.isError, undefined);
  assert.ok(textOf(released).includes("[open]"));
  const stored = await ctx.queue.get(job.id);
  assert.equal(stored.state, "open");
  assert.equal(stored.takenBy, undefined);
  assert.equal((await ctx.tool.handler({ action: "release", id: job.id })).isError, true);

  const other = await ctx.queue.submit({ task: "other chat" });
  await ctx.queue.take({ id: other.id, by: "other" });
  const refused = await ctx.tool.handler({ action: "release", id: other.id });
  assert.equal(refused.isError, true);
  assert.equal((await ctx.queue.get(other.id)).state, "taken");
  assert.equal((await ctx.tool.handler({ action: "release" })).isError, true);
});

test("bad arguments return isError instead of throwing", async (t) => {
  const ctx = await makeCtx(t);
  for (const args of [null, "list", { action: "nope" }, {}]) {
    const result = await ctx.tool.handler(args);
    assert.equal(result.isError, true, `args ${JSON.stringify(args)}`);
    assert.equal(typeof textOf(result), "string");
  }
});