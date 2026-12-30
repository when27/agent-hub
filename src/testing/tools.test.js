// The testing tools on a real hub connection: who gets them, and that a run is a job like any other.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { connectHub } from "../../dev/test-kit.js";

const NAMES = ["affected_tests", "replay_failure", "run_tests"];

// After all tests, because a connection closes its database only in the cleanup of its own test.
const folders = [];
after(() => {
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function createProject() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub test tools ")));
  folders.push(base);
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, "a.test.js"), 'import test from "node:test";\nimport "./a.js";\ntest("a", () => {});\n');
  for (const args of [["init", "-b", "main"], ["add", "-A"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "first"]]) {
    execFileSync("git", args, { cwd: root, stdio: "ignore", windowsHide: true });
  }
  return { root, options: { cwd: root, stateBase: path.join(base, "index"), env: { AGENT_HUB_STATE_DIR: path.join(base, "state") }, config: { agents: {} } } };
}

test("a full connection plans, runs in the background and hands over the result through wait_jobs", async (t) => {
  const { root, options } = createProject();
  const { client } = await connectHub(t, { requested: "full", depth: 0, registerAgentTools: undefined, ...options });
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert.deepEqual(NAMES.filter((name) => names.includes(name)), NAMES);
  const call = async (name, args) => {
    const { isError = false, content: [{ text }] } = await client.callTool({ name, arguments: args });
    return { isError, text };
  };
  assert.match((await call("affected_tests", {})).text, /project_index/, "without an index it says what to do");
  assert.equal((await call("project_index", { action: "activate", path: "." })).isError, false);
  fs.writeFileSync(path.join(root, "a.js"), "export const a = 2;\n");
  const plan = JSON.parse((await call("affected_tests", {})).text);
  assert.deepEqual([plan.status, plan.targets], ["ready", [{ target: "a.test.js", reason: "matching_test_file" }]]);

  const started = await call("run_tests", { plan_id: plan.plan_id, background: true });
  const [job] = /job_run_tests_\w+/.exec(started.text) ?? [];
  assert.ok(job, started.text);
  const { isError, text } = await call("wait_jobs", { job_ids: [job], wait_sec: 60 });
  assert.equal(isError, false);
  assert.match(text, /"status":"passed"/);
  assert.deepEqual(await call("run_tests", { targets: ["a.test.js"], run_id: "run_000000000000" }), {
    isError: true, text: "Pass exactly one of plan_id, targets or run_id.",
  });
});

test("helpers and connections that only serve skills get none of the testing tools", async (t) => {
  const { root, options } = createProject();
  for (const [requested, depth, env] of [["skills-only", 0, {}], ["full", 1, { AGENT_HUB_WORKSPACE_ROOT: root }]]) {
    const { client } = await connectHub(t, { requested, depth, ...options, env: { ...options.env, ...env }, config: { agents: {}, helperTools: "all" } });
    const names = (await client.listTools()).tools.map(({ name }) => name);
    assert.ok(names.includes("get_skills"));
    assert.deepEqual(names.filter((name) => NAMES.includes(name)), [], `${requested}, depth ${depth}`);
  }
});
