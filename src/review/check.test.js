import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveSettings } from "../harness-hub/settings.js";
import { reviewAtStop } from "./check.js";
import { rememberLanding } from "./landed.js";
import { readWork, startWork } from "./work.js";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-check-")));
const configFile = path.join(root, "config.json");
fs.writeFileSync(configFile, "{}");
const savedConfig = process.env.AGENT_HUB_CONFIG;
process.env.AGENT_HUB_CONFIG = configFile;
test.after(() => {
  if (savedConfig === undefined) delete process.env.AGENT_HUB_CONFIG;
  else process.env.AGENT_HUB_CONFIG = savedConfig;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const chat = { harness: "claude", id: "chat-1" };
const PAST = "2020-01-01T00:00:00Z";
const lines = (count) => "x\n".repeat(count);

function write(folder, name, text) {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function repository(folder) {
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false", "-c", "core.hooksPath=no-hooks", ...args,
  ], { cwd: folder, stdio: "ignore", windowsHide: true, env: { ...process.env, GIT_AUTHOR_DATE: PAST, GIT_COMMITTER_DATE: PAST } });
  fs.mkdirSync(folder, { recursive: true });
  git("init", "-b", "main");
  write(folder, "seed.txt", "seed\n");
  git("add", "-A");
  git("commit", "-m", "one");
  return folder;
}

/** A state folder with the Medium preset, a repository, and work of `chat` that began a minute ago. */
function setup({ preset = "medium", changed = lines(30), who = chat } = {}) {
  const base = fs.mkdtempSync(path.join(root, "case-"));
  const stateDir = path.join(base, "state");
  const project = repository(path.join(base, "project"));
  if (preset) saveSettings(stateDir, { preset });
  const since = Date.now() - 60_000;
  startWork(stateDir, { ...who, folders: [project] }, since);
  if (changed) write(project, "a.js", changed);
  const stop = (options = {}, as = who) => reviewAtStop(as, { stateDir, folders: [project], ...options });
  return { base, stateDir, project, since, stop };
}

function logCall(state, fields = {}) {
  const entry = {
    at: new Date().toISOString(), caller: "claude", depth: 0, cwd: state.project, chat: "chat-1",
    exitCode: 0, timedOut: false, changedFiles: 1, ...fields,
  };
  write(state.stateDir, "logs/calls.jsonl", "");
  const file = path.join(state.stateDir, "logs", "calls.jsonl");
  state.log = `${state.log ?? ""}${JSON.stringify(entry)}\n`;
  fs.writeFileSync(file, state.log);
}

const both = (state, fields) => {
  logCall(state, { role: "auditor", ...fields });
  logCall(state, { role: "debloater", ...fields });
};
const MISSING = { audit: "missing", debloat: "missing" };
const DONE = { audit: "done", debloat: "done" };

test("nothing is said without a preset, for High, or when the check is switched off", async (t) => {
  for (const preset of [null, "high"]) assert.equal(await setup({ preset }).stop(), undefined, String(preset));
  const off = setup();
  fs.writeFileSync(configFile, JSON.stringify({ reviewCheck: false }));
  t.after(() => fs.writeFileSync(configFile, "{}"));
  assert.equal(await off.stop(), undefined);
  assert.equal(readWork(off.stateDir, chat).wasReminded, false);
});

test("a settings file or repository that cannot be read lets the agent stop", async (t) => {
  t.after(() => fs.writeFileSync(configFile, "{}"));
  const state = setup();
  fs.writeFileSync(configFile, "{ damaged");
  assert.equal(await state.stop(), undefined);
  fs.writeFileSync(configFile, "{}");
  fs.writeFileSync(path.join(state.project, ".git", "HEAD"), "damaged\n");
  assert.equal(await state.stop(), undefined);
});

test("Low asks too, and an unknown chat is left alone", async () => {
  assert.deepEqual((await setup({ preset: "low" }).stop()).review, MISSING);
  assert.equal(await setup().stop({}, { harness: "claude", id: "someone-else" }), undefined);
});

test("three files and twenty lines are a small edit; one line or one file more is not", async () => {
  const change = async (counts) => {
    const state = setup({ changed: "" });
    counts.forEach((count, i) => write(state.project, `f${i}.js`, lines(count)));
    const result = await state.stop();
    return { result, work: readWork(state.stateDir, chat) };
  };
  const small = await change([7, 7, 6]);
  assert.equal(small.result, undefined);
  assert.equal(small.work.isSettled, true);
  assert.match((await change([7, 7, 7])).result.reason, /21 lines in 3 code files/);
  assert.match((await change([1, 1, 1, 1])).result.reason, /4 lines in 4 code files/);
  assert.match((await change([21])).result.reason, /21 lines in 1 code file\)/);
});

test("the agent is asked once per prompt, with both calls, and again after a new prompt", async () => {
  const state = setup();
  const first = await state.stop();
  assert.deepEqual(first.review, MISSING);
  assert.ok(first.reason.includes(state.project));
  assert.match(first.reason, /Medium preset/);
  assert.match(first.reason, /the audit step or the debloat step/);
  assert.match(first.reason, /audit with ask_codex .*"role":"auditor"/);
  assert.match(first.reason, /debloat with ask_deepseek .*"role":"debloater"/);
  assert.match(first.reason, /If the user said to leave it out.* skip it .*audit with ask_codex/, "the way out comes before the calls");
  assert.deepEqual(await state.stop(), { review: { audit: "skipped", debloat: "skipped" } });
  assert.equal(await state.stop(), undefined, "settled");

  // The reminder was not answered and the next prompt arrives before the work was settled.
  const again = setup();
  await again.stop();
  startWork(again.stateDir, { ...chat, folders: [again.project] });
  assert.deepEqual((await again.stop()).review, MISSING);
});

test("a review of a worker's copy is no review of the project, and work in a copy counts for the project", async () => {
  const state = setup();
  both(state, { cwd: state.project, project: state.project });
  assert.deepEqual((await state.stop()).review, MISSING);

  // The chat runs elsewhere, and its workers only ever saw copies, which are gone by now.
  const away = setup();
  both(away, { cwd: path.join(away.base, "a copy that is gone"), project: away.project });
  startWork(away.stateDir, { ...chat, folders: [away.base] }, away.since);
  const answer = await reviewAtStop(chat, { stateDir: away.stateDir, folders: [away.base] });
  assert.deepEqual(answer.review, MISSING);
  assert.ok(answer.reason.includes(`${away.project} (30 lines`));
});

test("a continuation is never asked", async () => {
  const state = setup();
  assert.deepEqual(await state.stop({ isContinuation: true }), { review: { audit: "skipped", debloat: "skipped" } });
});

test("both logged reviews settle the work", async () => {
  const state = setup();
  both(state);
  assert.deepEqual(await state.stop(), { review: DONE });
  assert.equal(readWork(state.stateDir, chat).isSettled, true);
  const noId = setup();
  both(noId, { chat: undefined, changedFiles: null });
  assert.deepEqual(await noId.stop(), { review: DONE }, "a call without a chat id or a diff still counts");
});

test("what a run of parts landed was reviewed there, until somebody changes it again", async () => {
  const text = lines(30);
  const hash = createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex");
  for (const later of [undefined, lines(31)]) {
    const state = setup();
    const project = fs.realpathSync.native(state.project);
    const from = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
    rememberLanding(state.stateDir, project, [{ path: "a.js", hash }], { commit: from, changed: {} });
    if (later) write(state.project, "a.js", later);
    assert.equal(Boolean((await state.stop())?.reason), Boolean(later));
  }
});

test("calls that did not review this work do not count", async () => {
  const cases = {
    failed: { exitCode: 1 }, cancelled: { cancelled: true }, refused: { refused: "busy" }, timedOut: { timedOut: true },
    otherChat: { chat: "chat-2" }, otherCaller: { caller: "codex" }, otherProject: { cwd: path.join(root, "elsewhere") },
    helper: { depth: 1 }, early: { at: new Date(Date.now() - 3_600_000).toISOString() }, nothingChanged: { changedFiles: 0 },
    guessedRole: { changedFiles: undefined },
  };
  for (const [name, fields] of Object.entries(cases)) {
    const state = setup();
    both(state, fields);
    assert.deepEqual((await state.stop()).review, MISSING, name);
  }
});

test("only the missing step is named", async () => {
  const state = setup();
  logCall(state, { role: "auditor" });
  const result = await state.stop();
  assert.deepEqual(result.review, { audit: "done", debloat: "missing" });
  assert.match(result.reason, /not seen the debloat step\./);
  assert.doesNotMatch(result.reason, /audit with/);
});

test("a role saved for the calling agent itself is not asked for", async () => {
  const codex = { harness: "codex", id: "chat-1" };
  const state = setup({ who: codex });
  const result = await state.stop();
  assert.deepEqual(result.review, { debloat: "missing" });
  assert.doesNotMatch(result.reason, /audit with/);
});

test("waiting for background work passes twice, then asks", async () => {
  const state = setup();
  assert.equal(await state.stop({ isWaiting: true }), undefined);
  assert.equal(await state.stop({ isWaiting: true }), undefined);
  assert.equal(readWork(state.stateDir, chat).waits, 2);
  assert.deepEqual((await state.stop({ isWaiting: true })).review, MISSING);
});

test("a project below the chat's folder is found through a logged call", async () => {
  const state = setup();
  startWork(state.stateDir, { ...chat, folders: [state.base] });
  assert.equal(await state.stop({ folders: [state.base] }), undefined, "the folder above is no repository");
  const logged = setup();
  startWork(logged.stateDir, { ...chat, folders: [logged.base] });
  logCall(logged, { role: "auditor" });
  assert.deepEqual((await logged.stop({ folders: [logged.base] })).review, { audit: "done", debloat: "missing" });
});

test("a call that names no chat does not bring another project into the work", async () => {
  const state = setup({ changed: "" });
  const other = repository(path.join(state.base, "other"));
  write(other, "b.js", lines(30));
  logCall(state, { cwd: other, chat: undefined });
  assert.equal(await state.stop(), undefined, "it can be the call of another chat");
  assert.equal(readWork(state.stateDir, chat).isSettled, true);
});

test("a project below the chat's folder is found through the edits of a Claude transcript", async () => {
  const run = async (timestamp, name) => {
    const state = setup();
    startWork(state.stateDir, { ...chat, folders: [state.base] }, state.since);
    const transcript = path.join(state.base, "chat.jsonl");
    const part = { type: "tool_use", name, input: { file_path: path.join(state.project, "a.js") } };
    fs.writeFileSync(transcript, `{"cut":"tool_use\n${JSON.stringify({ timestamp, message: { content: [part] } })}\n`);
    return state.stop({ folders: [state.base], transcript });
  };
  assert.deepEqual((await run(new Date().toISOString(), "Edit")).review, MISSING);
  assert.equal(await run(PAST, "Edit"), undefined, "an edit from before the work");
  assert.equal(await run(new Date().toISOString(), "Read"), undefined, "reading is no edit");
});

test("two changed projects are both named", async () => {
  const state = setup();
  const other = repository(path.join(state.base, "other"));
  write(other, "b.js", lines(25));
  logCall(state, { role: "reader", cwd: other });
  const { reason } = await state.stop();
  assert.ok(reason.includes(`${state.project} (30 lines in 1 code file)`));
  assert.ok(reason.includes(`${other} (25 lines in 1 code file)`));
  assert.match(reason, /not seen the audit step or the debloat step for each of them\./);
});

test("each changed project needs its own review, or one that covers the folder above", async () => {
  const run = async (reviewed) => {
    const state = setup();
    const other = repository(path.join(state.base, "other"));
    write(other, "b.js", lines(25));
    logCall(state, { role: "reader", cwd: other });
    for (const name of reviewed) both(state, { cwd: path.join(state.base, name) });
    return (await state.stop()).review;
  };
  assert.deepEqual(await run(["project"]), MISSING);
  assert.deepEqual(await run(["project", "other"]), DONE);
  assert.deepEqual(await run(["."]), DONE);
});

test("a check that a new prompt or the end of its time overtakes says nothing and changes nothing", async () => {
  const overtaken = setup();
  const checking = overtaken.stop();
  startWork(overtaken.stateDir, { ...chat, folders: [overtaken.project] });
  const note = readWork(overtaken.stateDir, chat);
  assert.equal(await checking, undefined);
  assert.deepEqual(readWork(overtaken.stateDir, chat), note);
  const late = setup();
  assert.equal(await late.stop({ endsAt: Date.now() - 1 }), undefined);
  assert.deepEqual((await late.stop({ endsAt: Date.now() + 60_000 })).review, MISSING, "the next stop still asks");
});

test("it never asks without having saved that it asked", async (t) => {
  const state = setup();
  const original = fs.renameSync;
  const restore = () => {
    fs.renameSync = original;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fs.renameSync = (from, to) => {
    if (String(to).includes("review-work")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return original(from, to);
  };
  syncBuiltinESMExports();
  await assert.rejects(state.stop(), /disk full/);
  restore();
  assert.equal(readWork(state.stateDir, chat).wasReminded, false);
});
