import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { z } from "zod";
import { hidePersonalGitSettings, listFiles, makeProject, refusal, writeFiles } from "../../dev/parts-fixture.js";
import { finding, handoff, pretendServices, result } from "../../dev/pretend-helpers.js";
import { createJobRegistry } from "../async-jobs.js";
import { saveSettings } from "../harness-hub/settings.js";
import { landedContents } from "../review/landed.js";
import { createPartsActions, partsFields } from "./tools.js";

const AGENT = { enabled: true, command: "node", args: ["{mode}"], modeArgs: { edit: [], read: ["--read"] }, modelArgs: ["{model}"] };
const TEAM = { presetWorker: { agent: "qwen" }, presetAuditor: { agent: "codex" }, presetTestWriter: { agent: "qwen" }, presetDebloater: { agent: "deepseek" } };

let base, counter = 0;
const open = [];
before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "parts-tools-")));
  hidePersonalGitSettings(base);
});
after(() => {
  for (const actions of open) actions.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A project with a Medium team of pretend agents. `connect()` is another chat on the same hub folder. */
function setUp({ settings = {}, commands, config = {}, caller = "claude", ...pretend } = {}) {
  const folder = path.join(base, String(counter += 1));
  const stateDir = path.join(folder, "hub"), root = path.join(folder, "parts");
  const project = makeProject(folder, { "app.txt": "one\n", "web/index.txt": "page\n" });
  saveSettings(stateDir, { preset: "medium", ...TEAM, ...settings });
  if (commands) writeFiles(stateDir, { "local/workspaces.json": JSON.stringify({ version: 1, workspaces: { it: { path: project, settings: commands } } }) });
  const hubConfig = {
    maxDepth: 2, maxInFlight: 6, defaultTimeoutSec: 600, includeSharedSkills: true,
    agents: { codex: AGENT, claude: AGENT, deepseek: AGENT, qwen: AGENT }, ...config,
  };
  const { services, calls } = pretendServices({ context: { config: hubConfig, stateDir, root }, ...pretend });
  const connect = () => {
    const jobRegistry = createJobRegistry();
    const actions = createPartsActions({ config: hubConfig, stateDir, caller, jobRegistry, root, ask: services.ask, runCommand: services.runCommand });
    open.push(actions);
    /** Calls an action as the tool does. A job is waited for, and JSON is parsed. */
    const call = async (action, args = {}, extra) => {
      const { isError, text } = await actions.handle({ action, ...args }, extra);
      if (!text.startsWith("[agent-hub background job]")) return isError ? Promise.reject(new Error(text)) : JSON.parse(text);
      const { completed: [job] } = await jobRegistry.waitJobs({ waitMs: 60_000 });
      return job.result.isError ? Promise.reject(new Error(job.result.text)) : JSON.parse(job.result.text);
    };
    return { actions, jobRegistry, call };
  };
  return { project, stateDir, root, calls, connect, ...connect() };
}

const PARTS = [{ name: "api", task: "Build the api", files: ["app.txt"] }, { name: "web", task: "Build the page" }];

test("a run goes from its parts to landed changes that need no second review", async () => {
  const place = setUp({ commands: { testCommand: "npm test" }, play: { debloater: () => handoff([finding("minor", "too long")]) } });
  const started = await place.call("parts_start", { cwd: place.project, parts: PARTS });
  assert.match(started.run_id, /^[\w-]+$/);
  assert.match(started.tests, /The hub runs `npm test`/);
  assert.ok(started.next.includes(started.run_id));
  const run_id = started.run_id;
  await assert.rejects(place.call("parts_land", { run_id }), /not ready/);
  const origin = { harness: "claude", id: "chat-1" };
  const ready = await place.call("parts_run", { run_id }, { origin });
  assert.equal(ready.state, "ready", JSON.stringify(ready));
  assert.match(ready.simplifications, /too long/);
  assert.deepEqual(listFiles(place.project), { "app.txt": "one\n", "web/index.txt": "page\n" }, "nothing has landed yet");
  assert.deepEqual((await place.call("parts_status", { cwd: place.project })).runs.map(({ run_id: id, state, parts }) => [id, state, parts]), [[run_id, "ready", ["api", "web"]]]);
  assert.ok(place.calls.length >= 6);
  const landed = await place.call("parts_land", { run_id });
  assert.deepEqual([landed.outcome, landed.files], ["landed", ["api.txt", "web.txt"]]);
  assert.match(landed.review, /Audited and debloated/);
  assert.equal(listFiles(place.project)["api.txt"], "api is built\n");
  const isReviewed = landedContents(place.stateDir, place.project);
  assert.deepEqual(["api.txt", "web.txt", "app.txt"].map(isReviewed).map(Boolean), [true, true, false]);
  assert.deepEqual(await place.call("parts_end", { run_id }), { run_id, outcome: "ended" });
  assert.deepEqual((await place.call("parts_status", { cwd: place.project })).runs, []);
  await assert.rejects(place.call("parts_status", { run_id }), refusal("no_run"));
});

test("a landed file with older or newer work of somebody else still counts as not reviewed", async () => {
  const place = setUp({ commands: { testCommand: "npm test" }, play: { implementor: ({ write, read }) => {
    write("app.txt", `${read("app.txt")}from the worker\n`);
    write("web/index.txt", `${read("web/index.txt")}from the worker\n`);
    write("api.txt", "new\n");
    return result();
  } } });
  writeFiles(place.project, { "app.txt": "one\ngroundwork\n" });
  const { run_id } = await place.call("parts_start", { cwd: place.project, parts: PARTS.slice(0, 1) });
  assert.equal((await place.call("parts_run", { run_id })).state, "ready");
  writeFiles(place.project, { "web/index.txt": "meanwhile\npage\n" });
  const again = await place.call("parts_land", { run_id });
  assert.match(again.outcome, /not landed yet/);
  assert.equal((await place.call("parts_run", { run_id })).state, "ready");
  const landed = await place.call("parts_land", { run_id });
  assert.deepEqual(landed.files, ["api.txt", "app.txt", "web/index.txt"]);
  assert.match(landed.review, /did not review: app\.txt, web\/index\.txt\./);
  assert.deepEqual(landed.files.map(landedContents(place.stateDir, place.project)).map(Boolean), [true, false, false]);
  assert.equal(listFiles(place.project)["web/index.txt"], "meanwhile\npage\nfrom the worker\n");
});

test("a question is answered through the tool, and a skipped review is not called one", async () => {
  const place = setUp({ commands: { testCommand: "npm test" }, play: { "implementor api": ({ prompt, write }) => {
    if (!/port 81/.test(prompt)) return result({ status: "stuck", question: "Which port?" });
    write("api.txt", "81");
    return result();
  }, auditor: () => "no block" } });
  const { run_id } = await place.call("parts_start", { cwd: place.project, parts: PARTS.slice(0, 1) });
  let state = await place.call("parts_run", { run_id });
  assert.match(state.state, /asking|with questions/);
  assert.match(state.questions[0].question, /Which port\?/);
  await assert.rejects(place.call("parts_run", { run_id, answers: { 99: "again" } }), /99/);
  state = await place.call("parts_run", { run_id, answers: { [state.questions[0].number]: "Take port 81" } });
  for (let round = 0; state.questions && round < 4; round += 1) {
    state = await place.call("parts_run", { run_id, answers: { [state.questions[0].number]: "skip" } });
  }
  assert.equal(state.state, "ready", JSON.stringify(state));
  assert.ok(state.skipped.length);
  const landed = await place.call("parts_land", { run_id });
  assert.match(landed.review, /not reviewed/);
  assert.equal(landedContents(place.stateDir, place.project)("api.txt"), undefined);
});

test("a run that cannot work is refused before anything is copied", async () => {
  const cases = [
    [{ settings: { preset: "high" } }, {}, /Low or Medium/],
    [{ settings: { preset: null } }, {}, /Low or Medium/],
    [{ caller: "codex" }, {}, /auditor \(codex\).*cannot call itself/],
    [{ config: { agents: { codex: AGENT, qwen: AGENT, deepseek: { ...AGENT, enabled: false } } } }, {}, /debloater \(deepseek\).*disabled/],
    [{ config: { agents: { codex: AGENT, qwen: { ...AGENT, command: "no-such-agent" }, deepseek: AGENT } } }, {}, /implementor \(qwen\).*not on PATH/],
    [{ config: { approvalGates: { edit: { roles: { implementor: "deny" } } } } }, {}, /implementor: [^]*merger: /],
    [{ config: { approvalGates: { network: "deny" } } }, {}, /qwen has no way to switch off/],
    [{}, { parts: [{ ...PARTS[0], skills: ["no-such-skill"] }] }, /no-such-skill/],
    [{ config: { includeSharedSkills: false } }, {}, /auditor[^]*Shared skills are disabled/],
    [{ config: { agents: { codex: AGENT, qwen: { enabled: true, provider: "gemini" }, deepseek: AGENT } } }, {}, /implementor \(qwen\): it can only read[^]*merger/],
    [{}, { parts: [] }, /Pass parts/], [{}, { parts: undefined }, /Pass parts/],
    [{}, { parts: [PARTS[0], PARTS[0]] }, /name of its own/], [{}, { parts: [{ name: "merged", task: "x" }] }, /merged/],
  ];
  for (const [options, args, pattern] of cases) {
    const place = setUp(options);
    await assert.rejects(place.call("parts_start", { cwd: place.project, parts: PARTS, untested: true, ...args }), pattern, String(pattern));
    assert.equal(fs.existsSync(place.root) ? fs.readdirSync(place.root).length : 0, 0, `${pattern}: nothing is left`);
  }
});

test("without anybody to run the tests a run starts only when that is said on purpose", async () => {
  // The delete gate takes the shell away from an agent, and with it the merger's way to test.
  const agents = { codex: AGENT, qwen: { ...AGENT, responseFormat: "claude" }, deepseek: AGENT };
  const place = setUp({ config: { approvalGates: { delete: "deny" }, agents } });
  const parts = PARTS.slice(0, 1);
  await assert.rejects(place.call("parts_start", { cwd: place.project, parts }), (error) => {
    assert.match(error.message, /Nobody could test this run[^]*workspaces set NAME testCommand[^]*untested: true/);
    return true;
  });
  assert.equal((await place.call("parts_start", { cwd: place.project, parts, untested: true })).tests, "Nobody runs tests.");
});

test("a run in a subfolder uses the commands of that folder", async () => {
  const place = setUp();
  writeFiles(place.stateDir, { "local/workspaces.json": JSON.stringify({
    version: 1, workspaces: { web: { path: path.join(place.project, "web"), settings: { testCommand: "npm run web" } } },
  }) });
  assert.match((await place.call("parts_start", { cwd: path.join(place.project, "web"), parts: PARTS.slice(0, 1) })).tests, /npm run web/);
  assert.match((await place.call("parts_start", { cwd: place.project, parts: PARTS.slice(0, 1) })).tests, /The merger runs/);
});

test("cancelling the wait pauses the run, and closing the chat lets another one take over", async () => {
  let hasStarted;
  const waiting = new Promise((resolve) => { hasStarted = resolve; });
  let isBlocking = true;
  const place = setUp({ commands: { testCommand: "npm test" }, play: { implementor: ({ options, write, place: part }) => {
    if (!isBlocking) { write(`${part}.txt`, "x"); return result(); }
    hasStarted();
    return new Promise((_, reject) => { options.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }); });
  } } });
  const { run_id } = await place.call("parts_start", { cwd: place.project, parts: PARTS.slice(0, 1) });
  const request = new AbortController();
  const running = place.call("parts_run", { run_id }, { signal: request.signal });
  await waiting;
  const other = place.connect();
  await assert.rejects(other.call("parts_run", { run_id }), /Another chat/);
  assert.equal((await other.call("parts_status", { run_id })).state, "working", "looking is always possible");
  request.abort();
  await assert.rejects(running);
  await assert.rejects(other.call("parts_run", { run_id }), /Another chat/, "a paused run still belongs to its chat");
  place.actions.close();
  isBlocking = false;
  assert.equal((await other.call("parts_run", { run_id })).state, "ready");
});

test("one part or the whole run can be given up", async () => {
  const place = setUp({ commands: { testCommand: "npm test" } });
  const { run_id } = await place.call("parts_start", { cwd: place.project, parts: PARTS });
  assert.match((await place.call("parts_end", { run_id, part: "web" })).parts.web, /drop/);
  assert.equal((await place.call("parts_run", { run_id })).state, "ready");
  await assert.rejects(place.call("parts_end", { run_id }), /discard/);
  assert.equal((await place.call("parts_end", { run_id, discard: true })).outcome, "ended");
  assert.deepEqual(listFiles(place.project), { "app.txt": "one\n", "web/index.txt": "page\n" });
});

test("only the parts actions are taken, and their fields refuse what does not belong", async () => {
  const { actions } = setUp();
  for (const action of ["lock_acquire", "constructor", "toString"]) assert.equal(await actions.handle({ action }), undefined);
  await assert.rejects(actions.handle({ action: "parts_run" }), refusal("no_run"));
  await assert.rejects(actions.handle({ action: "parts_run", run_id: "../../x" }), refusal("no_run"));
  const schema = z.object(partsFields);
  const isValid = (parts) => schema.safeParse({ parts }).success;
  assert.ok(isValid(PARTS));
  assert.ok(isValid([{ name: "a", task: "line one\n\tline two", files: ["src/a b"], skills: ["testing"] }]));
  for (const part of [
    { name: "a" }, { name: "", task: "x" }, { name: "a", task: "" }, { name: "a\nb", task: "x" }, { name: "a", task: "x".repeat(40_001) },
    { name: "a", task: "x", files: ["a\nb"] }, { name: "a", task: "x", files: ["a\u0007"] }, { name: "a", task: "x", owner: "me" }, { name: "a", task: "x", skills: ["../x"] },
  ]) assert.equal(isValid([part]), false, JSON.stringify(part).slice(0, 80));
});
