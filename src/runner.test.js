import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// A fake agent CLI on PATH. On Windows it sits behind a .cmd shim, like npm-installed agents do.
const root = mkdtempSync(join(tmpdir(), "hub-runner-"));
const bin = join(root, "bin");
const work = join(root, "work");
process.env.AGENT_HUB_STATE_DIR = join(root, "state");
for (const dir of [bin, work]) (await import("node:fs")).mkdirSync(dir, { recursive: true });
writeFileSync(join(bin, "hubfake.cjs"), `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
let input = "";
process.stdin.on("data", d => (input += d));
process.stdin.on("end", () => {
  if (input.includes("HANG")) {
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(process.env.HUBFAKE_PIDS, JSON.stringify([process.pid, grandchild.pid]));
    setInterval(() => {}, 1000);
    return;
  }
  if (input.includes("GARBAGE")) return console.log("not json");
  if (input.includes("EVENTS")) {
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test --token abc123secret" } }] } }));
    return process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "done" })); // no final newline
  }
  console.log(JSON.stringify({
    argv: process.argv.slice(2), stdin: input,
    mode: process.env.AGENT_HUB_MODE, server: process.env.AGENT_HUB_SKILL_SERVER,
    readOnly: process.env.AGENT_HUB_READ_ONLY, editToken: process.env.AGENT_HUB_EDIT_TOKEN,
  }));
});
`);
if (process.platform === "win32") {
  writeFileSync(join(bin, "hubfake.cmd"), '@echo off\r\nnode "%~dp0hubfake.cjs" %*\r\n');
} else {
  writeFileSync(join(bin, "hubfake"), `#!/bin/sh\nexec node "$(dirname "$0")/hubfake.cjs" "$@"\n`, { mode: 0o755 });
}
const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === "PATH") || "PATH";
process.env[pathKey] = bin + delimiter + (process.env[pathKey] || "");
process.env.HUBFAKE_PIDS = join(root, "pids.json");
delete process.env.AGENT_HUB_READ_ONLY;
delete process.env.AGENT_HUB_EDIT_TOKEN;

const { HubRefusal, askAgent } = await import("./runner.js");
const { takeEditLock, isAlive } = await import("./locks.js");

const fake = (extra = {}) => ({
  enabled: true, command: "hubfake", promptVia: "stdin",
  args: ["{mode}", "--json"], modeArgs: { edit: ["--rw"], read: ["--ro"] }, ...extra,
});
const config = (agent = fake()) => ({
  maxDepth: 2, maxInFlight: 50, defaultTimeoutSec: 30, maxOutputChars: 60000, editLocks: true,
  agents: { fake: agent },
});
const ask = (prompt, options = {}, agent) => askAgent(config(agent), "fake", { prompt, cwd: work, ...options });
const lastLog = () => JSON.parse(readFileSync(join(root, "state", "logs", "calls.jsonl"), "utf8").trim().split("\n").at(-1));

test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

test("edit calls get edit flags and an edit token; read-only calls get neither", async () => {
  const edit = JSON.parse(await ask("hello"));
  assert.deepEqual(edit.argv, ["--rw", "--json"]);
  assert.ok(edit.editToken);
  assert.ok(!edit.readOnly);
  const read = JSON.parse(await ask("hello", { readOnly: true }));
  assert.deepEqual(read.argv, ["--ro", "--json"]);
  assert.equal(read.readOnly, "1");
  assert.ok(!read.editToken);
});

test("a second editor on a busy folder is refused, a reader is not", async t => {
  const holder = await takeEditLock({ lockDir: join(root, "state", "locks"), folder: work, info: { caller: "claude", agent: "codex" } });
  t.after(() => holder.release());
  await assert.rejects(ask("edit please"), err => err instanceof HubRefusal && /codex \(asked by claude\) has been editing/.test(err.message));
  assert.match(lastLog().refused, /has been editing/);
  assert.deepEqual(JSON.parse(await ask("just look", { readOnly: true })).argv, ["--ro", "--json"]);
});

test("a read-only parent forces read-only all the way down", async t => {
  process.env.AGENT_HUB_READ_ONLY = "1";
  t.after(() => delete process.env.AGENT_HUB_READ_ONLY);
  assert.deepEqual(JSON.parse(await ask("hello")).argv, ["--ro", "--json"]);
  const noReadMode = fake({ args: ["--json"], modeArgs: undefined });
  await assert.rejects(ask("hello", {}, noReadMode), err => err instanceof HubRefusal && /read-only helper/.test(err.message));
});

test("stdin-json sends the prompt as one JSON message", async () => {
  const agent = fake({ promptVia: "stdin-json", stdinJson: { event: "user", message: { content: "{prompt}" } } });
  const { stdin } = JSON.parse(await ask('say "hi"\nplease', {}, agent));
  assert.equal(stdin.split("\n").filter(Boolean).length, 1);
  assert.match(JSON.parse(stdin).message.content, /say "hi"\nplease$/);
});

test("a reply that cannot be parsed is logged as a failure", async () => {
  await assert.rejects(ask("GARBAGE", {}, fake({ responseFormat: "claude" })));
  const entry = lastLog();
  assert.equal(entry.failed, true);
  assert.ok(entry.error);
});

test("a timeout stops the agent and everything it started, then frees the folder", async () => {
  await assert.rejects(ask("HANG", { timeoutSec: 2 }), /timed out/);
  const pids = JSON.parse(readFileSync(process.env.HUBFAKE_PIDS, "utf8"));
  for (let i = 0; i < 20 && pids.some(isAlive); i++) await delay(100);
  assert.deepEqual(pids.filter(isAlive), [], "agent process tree still running");
  assert.ok(existsSync(join(root, "state", "locks")));
  assert.ok(JSON.parse(await ask("after the timeout")).editToken, "edit lock was released");
});

test("over-long command-line prompts are refused on Windows", { skip: process.platform !== "win32" }, async () => {
  const agent = fake({ promptVia: "arg", args: ["{prompt}"] });
  await assert.rejects(ask("x".repeat(9000), {}, agent), err => err instanceof HubRefusal && /too long/.test(err.message));
});

test("read-only calls carry the read-only note and agents their own note", async () => {
  const cfg = { ...config(fake({ promptNote: "AGENT-NOTE" })), preamble: "PRE {caller}", readOnlyNote: "RO-NOTE" };
  const edit = JSON.parse(await askAgent(cfg, "fake", { prompt: "q", cwd: work }));
  assert.match(edit.stdin, /^PRE \S+ AGENT-NOTE\n\nq$/);
  const read = JSON.parse(await askAgent(cfg, "fake", { prompt: "q", cwd: work, readOnly: true }));
  assert.match(read.stdin, /^PRE \S+ AGENT-NOTE RO-NOTE\n\nq$/);
});

test("helpers receive required skills inline when enabled", async () => {
  const cfg = { ...config(), includeSharedSkills: true };
  const result = JSON.parse(await askAgent(cfg, "fake", { prompt: "question", cwd: work }));
  assert.match(result.stdin, /programming-principles\/.*End of shared skills.*question$/s);
  assert.equal(result.mode, "skills-only");
  assert.ok(result.server.endsWith(join("src", "server.js")));
  assert.match(result.stdin, /Check the catalog independently/);
});

test("the Gemini API reader gets required skills only, refuses optional ones, and takes maxSteps from config", async t => {
  const { GeminiReader } = await import("./gemini-client.js");
  const { getSkills } = await import("./skills.js");
  const payloads = [];
  const reader = new GeminiReader({
    key: () => "fixture-only",
    dir: join(root, "gemini-budget"),
    fetchImpl: async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }) };
    },
  });
  t.after(() => reader.close());
  const cfg = {
    ...config(), includeSharedSkills: true,
    agents: { gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite", monthlyUsd: 1, maxSteps: 1 } },
  };
  const ask = options => askAgent(cfg, "gemini", { prompt: "question", cwd: work, reader, fresh: true, ...options });

  // Optional skills are refused before anything is sent, so nothing is paid for.
  for (const skills of [["programming-principles"], ["anything"]]) {
    await assert.rejects(ask({ skills }), err => err instanceof HubRefusal && /does not accept optional skills/.test(err.message));
  }
  assert.equal(payloads.length, 0);

  assert.equal(await ask({ skills: [] }), "ok");
  assert.equal(await ask({}), "ok");
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    const sent = payload.contents.at(-1).parts[0].text;
    // The whole required-only catalog read is inlined, and no skill body other than the required one.
    assert.ok(sent.includes(getSkills()), "required skills missing from the Gemini prompt");
    assert.deepEqual(sent.match(/^## [^\n]+\//gm), ["## programming-principles/"]);
    assert.match(sent, /question$/);
    // maxSteps 1 from config means the only step is the forced answer.
    assert.deepEqual(payload.toolConfig, { functionCallingConfig: { mode: "NONE" } });
  }
});

test("edit tokens chain down to helpers; read-only helpers get none", async t => {
  process.env.AGENT_HUB_EDIT_TOKEN = "outer";
  t.after(() => delete process.env.AGENT_HUB_EDIT_TOKEN);
  const edit = JSON.parse(await ask("hello"));
  assert.match(edit.editToken, /^outer,[\w-]+$/);
  const read = JSON.parse(await ask("hello", { readOnly: true }));
  assert.ok(!read.editToken);
});

test("a cwd that does not exist is refused and nothing runs", async () => {
  await assert.rejects(
    askAgent(config(), "fake", { prompt: "q", cwd: join(root, "missing") }),
    err => err instanceof HubRefusal && /does not exist/.test(err.message),
  );
});

test.beforeEach(() => rmSync(process.env.HUBFAKE_PIDS, { force: true }));

test("cancelling a call stops the agent's whole tree, releases the folder and logs it", async () => {
  const controller = new AbortController();
  const call = ask("HANG", { signal: controller.signal, timeoutSec: 30 });
  for (let i = 0; i < 100 && !existsSync(process.env.HUBFAKE_PIDS); i++) await delay(50);
  const pids = JSON.parse(readFileSync(process.env.HUBFAKE_PIDS, "utf8"));
  controller.abort();
  await assert.rejects(call, /cancelled by the caller/);
  for (let i = 0; i < 20 && pids.some(isAlive); i++) await delay(100);
  assert.deepEqual(pids.filter(isAlive), [], "agent process tree still running");
  assert.equal(lastLog().cancelled, true);
  assert.ok(JSON.parse(await ask("after the cancel")).editToken, "edit lock was released");
  await assert.rejects(ask("never runs", { signal: AbortSignal.abort() }), err => err instanceof HubRefusal && /cancelled before it started/.test(err.message));
});

test("one-shot output events feed progress descriptions, with credentials masked", async () => {
  const activity = {};
  assert.equal(await askAgent(config(fake({ responseFormat: "claude" })), "fake", { prompt: "EVENTS", cwd: work, activity }), "done");
  assert.ok(activity.last, "output time recorded");
  assert.equal(activity.doing, "running: npm test --token ***");
});
