import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT, SUB_HELPER_ENV, WORKSPACE_ROOT_ENV } from "./config.js";
import { clearFileIndexes } from "./file-index.js";
import { createHubServer } from "./hub-server.js";
import { isAlive, takeEditLock } from "./locks.js";
import {
  DELEGATE_SEARCH_INSTRUCTION,
  delegateTimeoutSec,
  subHelperError,
  subHelperNote,
  subHelperSettings,
} from "./sub-helper.js";

const root = mkdtempSync(join(tmpdir(), "hub-sub-helper-"));
const bin = join(root, "bin");
const pidsPath = join(root, "pids.json");
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, "hubsubfake.cjs"), `
const { spawn } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
let input = "";
process.stdin.on("data", d => (input += d));
process.stdin.on("end", () => {
  if (input.includes("HANG")) {
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    if (process.env.HUBFAKE_PIDS) writeFileSync(process.env.HUBFAKE_PIDS, JSON.stringify([process.pid, grandchild.pid]));
    setInterval(() => {}, 1000);
    return;
  }
  if (input.includes("FAIL")) {
    console.error("fake boom");
    process.exit(3);
  }
  if (input.includes("SLOW")) {
    // Runs until the test creates the release file, so nothing depends on how fast the machine is.
    writeFileSync(process.env.HUBFAKE_PIDS + ".started", "");
    const waiting = setInterval(() => {
      if (!existsSync(process.env.HUBFAKE_PIDS + ".release")) return;
      clearInterval(waiting);
      console.log(JSON.stringify({ slow: true }));
    }, 50);
    return;
  }
  if (input.includes("LONG-ANSWER")) {
    console.log("x".repeat(7000));
    return;
  }
  console.log(JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    stdin: input,
    env: {
      mode: process.env.AGENT_HUB_MODE,
      depth: process.env.AGENT_HUB_DEPTH,
      readOnly: process.env.AGENT_HUB_READ_ONLY,
      workspaceRoot: process.env.AGENT_HUB_WORKSPACE_ROOT,
      editToken: process.env.AGENT_HUB_EDIT_TOKEN,
      subHelper: process.env.AGENT_HUB_SUB_HELPER,
    },
  }));
});
`);
if (process.platform === "win32") {
  writeFileSync(join(bin, "hubsubfake.cmd"), '@echo off\r\nnode "%~dp0hubsubfake.cjs" %*\r\n');
} else {
  writeFileSync(join(bin, "hubsubfake"), '#!/bin/sh\nexec node "$(dirname "$0")/hubsubfake.cjs" "$@"\n', { mode: 0o755 });
}
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") || "PATH";
const savedPath = process.env[pathKey];
process.env[pathKey] = bin + delimiter + (process.env[pathKey] || "");
process.env.HUBFAKE_PIDS = pidsPath;

test.after(() => {
  if (savedPath === undefined) delete process.env[pathKey];
  else process.env[pathKey] = savedPath;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// Removed with root after all tests: hooks run in order, so removing it per test would come before
// the test's server is closed, and Windows refuses to delete a folder a process is working in.
function tempDir(prefix) {
  return mkdtempSync(join(root, prefix));
}

function fakeAgent(extra = {}) {
  return {
    enabled: true,
    title: "Fake CLI",
    command: "hubsubfake",
    promptVia: "stdin",
    args: ["{mode}", "{model}", "{effort}"],
    modeArgs: { edit: ["--rw"], read: ["--ro"] },
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
    model: "default-model",
    ...extra,
  };
}

function configFor(agent = fakeAgent(), extra = {}) {
  return {
    maxDepth: 2,
    maxInFlight: 50,
    defaultTimeoutSec: 30,
    maxOutputChars: 60000,
    editLocks: true,
    includeSharedSkills: false,
    agents: { fake: agent },
    ...extra,
  };
}

function textOf(result) {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

async function connectHub(t, options) {
  const hub = await createHubServer({ registerAgentTools: () => {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "sub-helper-inmemory", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
    clearFileIndexes();
  });
  return { ...hub, client };
}

async function connectStdio(t, { config = configFor(), env = {}, cwd } = {}) {
  const base = tempDir("case-");
  const workspace = join(base, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "target.js"), "export const target = 1;\n");
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const stateDir = join(base, "state");
  const childEnv = {
    AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_CALLER: "fake",
    AGENT_HUB_STATE_DIR: stateDir,
    AGENT_HUB_MANAGER_PROBE: "1",
    AGENT_HUB_DEPTH: "1",
    AGENT_HUB_MODE: "skills-only",
    AGENT_HUB_WORKSPACE_ROOT: workspace,
    AGENT_HUB_SUB_HELPER: "fake",
    HUBFAKE_PIDS: pidsPath,
    ...(process.platform === "win32" ? { PATHEXT: process.env.PATHEXT } : {}),
    ...env,
  };
  const client = new Client({ name: "sub-helper-stdio", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(HUB_ROOT, "src", "server.js")],
    cwd: cwd ?? base,
    env: childEnv,
    stderr: "ignore",
  });
  await client.connect(transport);
  t.after(async () => { await client.close().catch(() => {}); });
  return { client, base, workspace, configPath, stateDir, transport };
}

test("subHelper settings validate shape, model, effort, read-only support and excluded agents", () => {
  const agent = fakeAgent({ subHelper: { model: "gemini-helium-low", effort: "low" } });
  assert.equal(subHelperError(agent, "fake"), undefined);
  assert.deepEqual(subHelperSettings(agent, "fake"), { model: "gemini-helium-low", effort: "low" });
  assert.match(subHelperNote(agent, "fake"), /^can hand searches to gemini-helium-low/);

  assert.deepEqual(subHelperSettings(fakeAgent({ subHelper: { model: "cheap" } }), "fake"), { model: "cheap" });
  assert.deepEqual(subHelperSettings(fakeAgent({ subHelper: { effort: "low" } }), "fake"), { effort: "low" });
  assert.equal(subHelperSettings(fakeAgent(), "fake"), undefined);
  assert.equal(subHelperError(fakeAgent(), "fake"), undefined);

  for (const [badAgent, pattern] of [
    [fakeAgent({ subHelper: "cheap" }), /must be an object/],
    [fakeAgent({ subHelper: [] }), /must be an object/],
    [fakeAgent({ subHelper: {} }), /needs "model", "effort", or both/],
    [fakeAgent({ subHelper: { model: "cheap", other: 1 } }), /unknown key "other"/],
    [fakeAgent({ subHelper: { model: "has space" } }), /invalid model/],
    [fakeAgent({ subHelper: { model: "x".repeat(101) } }), /invalid model/],
    [fakeAgent({ subHelper: { model: "cheap" }, modelArgs: undefined }), /has no model option/],
    [fakeAgent({ subHelper: { model: "cheap" }, modelArgs: [] }), /has no model option/],
    [fakeAgent({ subHelper: { model: "cheap" }, args: ["{mode}", "{effort}"] }), /has no model option.*\{model\}" in args/s],
    [fakeAgent({ subHelper: { effort: "max" } }), /invalid effort "max".*allows: low, high/s],
    [fakeAgent({ subHelper: { effort: 1 } }), /invalid effort/],
    [fakeAgent({ subHelper: { effort: "low" }, effortArgs: undefined }), /has no effort setting/],
    [fakeAgent({ subHelper: { effort: "low" }, args: ["{mode}", "{model}"] }), /has no effort setting/],
    [fakeAgent({ subHelper: { model: "cheap" }, modeArgs: {} }), /needs an agent with a read-only mode/],
    [fakeAgent({ provider: "gemini", subHelper: { model: "cheap" } }), /not allowed for the Gemini API reader/],
    [fakeAgent({ responseFormat: "dsh", subHelper: { effort: "low" } }), /DSH agents.*DeepSeek Harness has its own subagent tool/s],
    [null, /not in agents\.config\.json/],
  ]) {
    const error = subHelperError(badAgent, "fake");
    assert.equal(typeof error, "string", JSON.stringify(badAgent));
    assert.match(error, pattern);
    assert.equal(subHelperSettings(badAgent, "fake"), undefined);
    assert.equal(subHelperNote(badAgent, "fake"), undefined);
  }
  assert.doesNotThrow(() => subHelperError({ get subHelper() { throw new Error("boom"); } }, "fake"));
  assert.equal(subHelperSettings({ get subHelper() { throw new Error("boom"); } }, "fake"), undefined);
});

test("delegate_search caps and sanitises the nested call timeout", () => {
  assert.equal(delegateTimeoutSec(600), 300);
  assert.equal(delegateTimeoutSec(30), 30);
  assert.equal(delegateTimeoutSec("45"), 45);
  for (const invalid of [undefined, null, 0, -5, NaN, Infinity, "abc", "", "   ", true, [], {}]) {
    assert.equal(delegateTimeoutSec(invalid), 300, JSON.stringify(invalid));
  }
});

test("delegate_search is registered only for a restricted depth-1 helper with a workspace root and valid signal", async (t) => {
  const workspace = tempDir("workspace-");
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }));
  const baseEnv = {
    AGENT_HUB_MODE: "skills-only",
    AGENT_HUB_DEPTH: "1",
    AGENT_HUB_CALLER: "fake",
    [WORKSPACE_ROOT_ENV]: workspace,
    [SUB_HELPER_ENV]: "fake",
  };
  const positive = await connectHub(t, {
    requested: "skills-only", depth: 1, cwd: workspace, env: baseEnv, config,
  });
  const positiveNames = (await positive.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(positiveNames.includes("delegate_search"));
  assert.ok(positiveNames.every((name) => !name.startsWith("ask_")));

  const cases = [
    { label: "depth 0", requested: "skills-only", depth: 0, env: { ...baseEnv, AGENT_HUB_DEPTH: "0" }, config },
    { label: "depth 2", requested: "skills-only", depth: 2, env: { ...baseEnv, AGENT_HUB_DEPTH: "2" }, config },
    {
      label: "no signal", requested: "skills-only", depth: 1,
      env: { ...baseEnv, [SUB_HELPER_ENV]: "" }, config,
    },
    {
      label: "missing workspace root", requested: "skills-only", depth: 1,
      env: { ...baseEnv, [WORKSPACE_ROOT_ENV]: "" }, config,
    },
    {
      label: "agent without subHelper", requested: "skills-only", depth: 1,
      env: { ...baseEnv, AGENT_HUB_CALLER: "plain", [SUB_HELPER_ENV]: "plain" },
      config: {
        ...config,
        agents: {
          fake: fakeAgent({ subHelper: { model: "cheap", effort: "low" } }),
          plain: fakeAgent(),
        },
      },
    },
    {
      label: "invalid setting", requested: "skills-only", depth: 1, env: baseEnv,
      config: configFor(fakeAgent({ subHelper: { model: "cheap" }, modelArgs: undefined })),
    },
    {
      label: "DSH agent", requested: "skills-only", depth: 1, env: baseEnv,
      config: configFor(fakeAgent({ responseFormat: "dsh", subHelper: { effort: "low" } })),
    },
  ];
  for (const item of cases) {
    const hub = await connectHub(t, {
      requested: item.requested, depth: item.depth, cwd: workspace, env: item.env, config: item.config,
    });
    const names = (await hub.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(!names.includes("delegate_search"), item.label);
    assert.ok(names.every((name) => !name.startsWith("ask_")), item.label);
  }

  // A depth-2 child never sees delegate_search or ask tools, even with a faked signal.
  const child = await connectHub(t, {
    requested: "skills-only", depth: 2, cwd: workspace,
    env: { ...baseEnv, AGENT_HUB_DEPTH: "2" }, config,
  });
  const childNames = (await child.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(childNames.includes("get_skills"));
  assert.ok(childNames.includes("find_files"));
  assert.ok(!childNames.includes("delegate_search"));
  assert.ok(childNames.every((name) => !name.startsWith("ask_")));
});

test("delegate_search needs the signalled agent to be this connection's enabled caller", async (t) => {
  const workspace = tempDir("workspace-");
  const valid = { model: "cheap", effort: "low" };
  const config = configFor(fakeAgent({ subHelper: valid }), {
    agents: {
      fake: fakeAgent({ subHelper: valid }),
      plain: fakeAgent(),
      off: fakeAgent({ enabled: false, subHelper: valid }),
    },
  });
  const cases = [
    { label: "forged signal from another agent", caller: "plain", signal: "fake", requested: "skills-only", depth: 1 },
    { label: "disabled agent", caller: "off", signal: "off", requested: "skills-only", depth: 1 },
    { label: "full-mode depth-0 forged signal", caller: "fake", signal: "fake", requested: "full", depth: 0 },
  ];
  for (const item of cases) {
    const hub = await connectHub(t, {
      requested: item.requested,
      depth: item.depth,
      cwd: workspace,
      env: {
        AGENT_HUB_MODE: item.requested,
        AGENT_HUB_DEPTH: String(item.depth),
        AGENT_HUB_CALLER: item.caller,
        [WORKSPACE_ROOT_ENV]: workspace,
        [SUB_HELPER_ENV]: item.signal,
      },
      config,
    });
    const names = (await hub.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(!names.includes("delegate_search"), item.label);
  }
});

test("delegate_search runs the same agent read-only with fixed config values and the assigned folder", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "gemini-helium-low", effort: "low" } }));
  const { client, workspace } = await connectStdio(t, { config });
  const [tool] = (await client.listTools()).tools.filter((entry) => entry.name === "delegate_search");
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["question"]);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.match(tool.description, /broad search.*file:line.*300 words.*Do small lookups yourself/s);

  // Extra fields are ignored: only the config setting and assigned root apply.
  const result = await client.callTool({
    name: "delegate_search",
    arguments: {
      question: "Where is target defined?",
      model: "evil-model",
      effort: "high",
      cwd: tmpdir(),
      allowSelfCall: true,
      allow_self_call: true,
    },
  });
  assert.ok(!result.isError, textOf(result));
  const answer = JSON.parse(textOf(result));
  assert.deepEqual(answer.argv, ["--ro", "--model", "gemini-helium-low", "--effort", "low"]);
  assert.equal(realpathSync.native(answer.cwd), realpathSync.native(workspace));
  assert.equal(answer.env.mode, "skills-only");
  assert.equal(answer.env.depth, "2");
  assert.equal(answer.env.readOnly, "1");
  assert.equal(answer.env.workspaceRoot, realpathSync.native(workspace));
  assert.equal(answer.env.editToken, "");
  assert.equal(answer.env.subHelper, "");
  assert.ok(answer.stdin.includes(DELEGATE_SEARCH_INSTRUCTION));
  assert.match(answer.stdin, /Where is target defined\?$/);
  assert.doesNotMatch(answer.stdin, /If you expect to open more than five files/);
});

test("delegate_search stays read-only with an empty edit token while the folder lock is held", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }));
  const token = "first-helper-edit-token";
  const { client, workspace, stateDir } = await connectStdio(t, {
    config,
    env: { AGENT_HUB_EDIT_TOKEN: token },
  });
  const holder = await takeEditLock({
    lockDir: join(stateDir, "locks"), folder: workspace, token,
    info: { caller: "user", agent: "fake", callId: "first-helper" },
  });
  t.after(() => holder.release?.());
  assert.ok(holder.release, "the folder edit lock should have been free");
  const result = await client.callTool({ name: "delegate_search", arguments: { question: "Where is target defined?" } });
  assert.ok(!result.isError, textOf(result));
  const answer = JSON.parse(textOf(result));
  assert.deepEqual(answer.argv, ["--ro", "--model", "cheap", "--effort", "low"]);
  assert.equal(answer.env.readOnly, "1");
  assert.equal(answer.env.editToken, "");
  assert.equal(answer.env.depth, "2");
  assert.equal(answer.env.mode, "skills-only");
});

test("delegate_search cuts answers, validates question length and reports a failed nested helper", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }));
  const { client, configPath } = await connectStdio(t, { config });

  for (const args of [{ question: "" }, { question: "x".repeat(4001) }, {}]) {
    const invalid = await client.callTool({ name: "delegate_search", arguments: args }).catch((error) => ({
      isError: true, content: [{ type: "text", text: error.message }],
    }));
    assert.equal(invalid.isError, true, JSON.stringify(args));
  }

  const long = await client.callTool({ name: "delegate_search", arguments: { question: "LONG-ANSWER" } });
  assert.ok(!long.isError, textOf(long));
  assert.equal(textOf(long).length, 6000);

  const failed = await client.callTool({ name: "delegate_search", arguments: { question: "FAIL" } });
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /could not get an answer from fake.*exited with code 3.*fake boom/s);

  // maxDepth still applies to the nested call even though it is the same agent.
  const shallow = await connectStdio(t, {
    config: { ...config, maxDepth: 1 },
  });
  const refused = await shallow.client.callTool({ name: "delegate_search", arguments: { question: "Where?" } });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /maxDepth 1|1 hub hops deep/);
  assert.ok(existsSync(configPath));
});

test("delegate_search refuses a whitespace-only question without using a call", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }));
  const { client } = await connectStdio(t, { config });
  for (const question of [" ", "\n\t ", "   ", "   ", "   ", "   ", "   ", "   "]) {
    const result = await client.callTool({ name: "delegate_search", arguments: { question } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /question is empty/i);
  }
  const ok = await client.callTool({ name: "delegate_search", arguments: { question: "Where?" } });
  assert.ok(!ok.isError, textOf(ok));
});

test("delegate_search allows one call at a time and five calls per helper connection", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }));
  const { client } = await connectStdio(t, { config });

  let finished = false;
  const first = client.callTool({ name: "delegate_search", arguments: { question: "SLOW" } })
    .finally(() => { finished = true; });
  for (let i = 0; i < 200 && !existsSync(pidsPath + ".started"); i++) await delay(50);
  assert.ok(existsSync(pidsPath + ".started"), "the first search did not start");
  const busy = await client.callTool({ name: "delegate_search", arguments: { question: "Where?" } });
  assert.equal(busy.isError, true);
  assert.match(textOf(busy), /already running.*Do the search yourself/is);
  assert.equal(finished, false, "the busy answer must not wait for the running search");
  writeFileSync(pidsPath + ".release", "");
  const completed = await first;
  assert.ok(!completed.isError, textOf(completed));
  assert.deepEqual(JSON.parse(textOf(completed)), { slow: true });

  // The busy attempt counted as one of the five calls for this connection.
  for (let index = 0; index < 3; index++) {
    const result = await client.callTool({ name: "delegate_search", arguments: { question: `call ${index}` } });
    assert.ok(!result.isError, textOf(result));
  }
  const limited = await client.callTool({ name: "delegate_search", arguments: { question: "last" } });
  assert.equal(limited.isError, true);
  assert.match(textOf(limited), /used all 5.*Do the search yourself/is);
});

test("delegate_search answers immediately when no hub call slot is free", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }), { maxInFlight: 1 });
  const { client, stateDir } = await connectStdio(t, { config });
  mkdirSync(join(stateDir, "run"), { recursive: true });
  const held = join(stateDir, "run", `${process.pid}-held.json`);
  writeFileSync(held, JSON.stringify({ caller: "test", agent: "held", since: new Date().toISOString() }));
  t.after(() => rmSync(held, { force: true }));
  const result = await client.callTool({ name: "delegate_search", arguments: { question: "Where?" } });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /No hub call slot is free.*Do the search yourself/is);
});

async function assertStopped(pids) {
  for (let i = 0; i < 30 && pids.some(isAlive); i++) await delay(100);
  assert.deepEqual(pids.filter(isAlive), [], "the nested helper process tree is still running");
}

test("cancelling the tool call and closing the connection stop the nested process tree", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }), { defaultTimeoutSec: 60 });
  {
    const { client } = await connectStdio(t, { config });
    rmSync(pidsPath, { force: true });
    const controller = new AbortController();
    const call = client.callTool({ name: "delegate_search", arguments: { question: "HANG" } },
      undefined, { signal: controller.signal, timeout: 60000 }).catch((error) => error);
    for (let i = 0; i < 100 && !existsSync(pidsPath); i++) await delay(50);
    assert.ok(existsSync(pidsPath), "nested helper did not start");
    const pids = JSON.parse(readFileSync(pidsPath, "utf8"));
    controller.abort();
    await call;
    await assertStopped(pids);
  }
  {
    const { client } = await connectStdio(t, { config });
    rmSync(pidsPath, { force: true });
    const call = client.callTool({ name: "delegate_search", arguments: { question: "HANG" } },
      undefined, { timeout: 60000 }).catch(() => undefined);
    for (let i = 0; i < 100 && !existsSync(pidsPath); i++) await delay(50);
    assert.ok(existsSync(pidsPath), "nested helper did not start");
    const pids = JSON.parse(readFileSync(pidsPath, "utf8"));
    await client.close();
    await call;
    await assertStopped(pids);
  }
});

test("after the MCP client disconnects during delegate_search the server process exits", async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }), { defaultTimeoutSec: 60 });
  const { client, transport } = await connectStdio(t, { config });
  const serverPid = transport.pid;
  assert.ok(serverPid > 0, "the server process should have a pid");
  rmSync(pidsPath, { force: true });
  const call = client.callTool({ name: "delegate_search", arguments: { question: "HANG" } },
    undefined, { timeout: 60000 }).catch(() => undefined);
  for (let i = 0; i < 100 && !existsSync(pidsPath); i++) await delay(50);
  assert.ok(existsSync(pidsPath), "nested helper did not start");
  const pids = JSON.parse(readFileSync(pidsPath, "utf8"));
  // End the server's stdin directly: client.close() would send SIGKILL itself after two waits.
  const child = transport._process;
  assert.ok(child?.stdin, "the server process stdin should be open");
  child.stdin.end();
  await call;
  await assertStopped(pids);
  for (let i = 0; i < 150 && isAlive(serverPid); i++) await delay(100);
  assert.equal(isAlive(serverPid), false, "the server process did not exit after its client disconnected");
});

test("a shutdown signal stops the nested process tree", { skip: process.platform === "win32" }, async (t) => {
  const config = configFor(fakeAgent({ subHelper: { model: "cheap", effort: "low" } }), { defaultTimeoutSec: 60 });
  const { client, transport } = await connectStdio(t, { config });
  rmSync(pidsPath, { force: true });
  const call = client.callTool({ name: "delegate_search", arguments: { question: "HANG" } },
    undefined, { timeout: 60000 }).catch(() => undefined);
  for (let i = 0; i < 100 && !existsSync(pidsPath); i++) await delay(50);
  assert.ok(existsSync(pidsPath), "nested helper did not start");
  const pids = JSON.parse(readFileSync(pidsPath, "utf8"));
  const serverPid = transport.pid;
  process.kill(serverPid, "SIGTERM");
  // The server's stdin is still open, so only its own exit after the signal can end it.
  for (let i = 0; i < 150 && isAlive(serverPid); i++) await delay(100);
  assert.equal(isAlive(serverPid), false, "the server process did not exit after the signal");
  await call;
  await assertStopped(pids);
});

test("list_agents reports valid and invalid subHelper settings and the CLI still refuses self-calls", async (t) => {
  const config = configFor(fakeAgent(), {
    agents: {
      fake: fakeAgent({ subHelper: { model: "gemini-helium-low", effort: "low" } }),
      broken: fakeAgent({ subHelper: { model: "cheap" }, modelArgs: undefined }),
      plain: fakeAgent(),
    },
  });
  const base = tempDir("full-");
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({ ...config, includeSharedSkills: false }));
  const { client, workspace } = await connectStdio(t, {
    config,
    cwd: base,
    env: {
      AGENT_HUB_DEPTH: "0",
      AGENT_HUB_MODE: "full",
      AGENT_HUB_CALLER: "user",
      AGENT_HUB_WORKSPACE_ROOT: "",
      AGENT_HUB_SUB_HELPER: "",
    },
  });

  const { tools } = await client.listTools();
  const askFake = tools.find((tool) => tool.name === "ask_fake");
  assert.ok(askFake);
  assert.equal(Object.hasOwn(askFake.inputSchema.properties, "allowSelfCall"), false);
  assert.equal(Object.hasOwn(askFake.inputSchema.properties, "allow_self_call"), false);
  const askPanel = tools.find((tool) => tool.name === "ask_panel");
  assert.ok(askPanel);
  assert.equal(Object.hasOwn(askPanel.inputSchema.properties, "allowSelfCall"), false);
  assert.equal(Object.hasOwn(askPanel.inputSchema.properties, "allow_self_call"), false);
  assert.ok(!tools.some((tool) => tool.name === "delegate_search"));

  const listed = textOf(await client.callTool({ name: "list_agents", arguments: {} }));
  assert.match(listed, /- fake \(Fake CLI\): available as ask_fake; can hand searches to gemini-helium-low/);
  assert.match(listed, /\[agent-hub subHelper\] Left out:.*broken.*has no model option/);
  assert.match(listed, /- plain \(Fake CLI\): available as ask_plain(?!; can hand searches)/);

  // An invalid setting never refuses the main call, and its helper gets an empty signal.
  const answer = await client.callTool({ name: "ask_broken", arguments: { prompt: "hello", cwd: workspace } });
  assert.ok(!answer.isError, textOf(answer));
  const payload = JSON.parse(textOf(answer));
  assert.equal(payload.env.subHelper, "");
  assert.equal(payload.env.depth, "1");

  // An MCP server that belongs to fake never offers ask_fake, even with an injected option name.
  const self = await connectStdio(t, {
    config,
    env: {
      AGENT_HUB_DEPTH: "0",
      AGENT_HUB_MODE: "full",
      AGENT_HUB_CALLER: "fake",
      AGENT_HUB_WORKSPACE_ROOT: "",
      AGENT_HUB_SUB_HELPER: "",
    },
  });
  const selfTools = (await self.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(!selfTools.includes("ask_fake"));
  const refusedSelf = await self.client.callTool({
    name: "ask_fake",
    arguments: { prompt: "hello", read_only: true, allowSelfCall: true },
  }).catch((error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
  assert.equal(refusedSelf.isError, true);

  // The terminal CLI has no way to pass the internal self-call option.
  const cli = spawnSync(process.execPath, [join(HUB_ROOT, "bin", "hub.js"), "ask", "fake", "hello", "--as", "fake"], {
    env: { ...process.env, AGENT_HUB_CONFIG: configPath, AGENT_HUB_STATE_DIR: base },
    encoding: "utf8",
  });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /cannot call itself through the hub/);
});

test("the shipped agents.config.json turns on a valid subHelper for antigravity only", () => {
  const { agents } = JSON.parse(readFileSync(join(HUB_ROOT, "agents.config.json"), "utf8"));
  const withSubHelper = Object.keys(agents).filter((name) => Object.hasOwn(agents[name], "subHelper"));
  assert.deepEqual(withSubHelper, ["antigravity"]);
  assert.equal(subHelperError(agents.antigravity, "antigravity"), undefined);
  assert.deepEqual(subHelperSettings(agents.antigravity, "antigravity"), { model: "gemini-helium-low", effort: "low" });
});
