import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "../hub-server.js";
import { listHubTools } from "./tool-list.js";

function tempDir(t, prefix = "hub-tool-list-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeConfig(extra = {}) {
  return {
    maxDepth: 2,
    maxInFlight: 3,
    defaultTimeoutSec: 60,
    maxOutputChars: 60000,
    includeSharedSkills: true,
    agents: {
      fake: {
        enabled: true,
        title: "Fake Agent",
        command: "node",
        description: "A fake helper for listing tools. " + "d".repeat(2000),
        promptVia: "stdin",
        args: ["{mode}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
      },
      gemini: { enabled: true, provider: "gemini", description: "Paid API reader." },
    },
    ...extra,
  };
}

function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function allTools(list) {
  return list.groups.flatMap((group) => group.tools);
}

test("listHubTools builds ordered groups with exact titles, clipped text and schema params", async (t) => {
  const stateDir = tempDir(t);
  const config = makeConfig({
    workQueue: { enabled: true },
  });
  mkdirSync(join(stateDir, "local"), { recursive: true });
  writeFileSync(join(stateDir, "local", "connections.json"), JSON.stringify({
    version: 1,
    connections: {
      comfy: { url: "http://127.0.0.1:8188", allow: ["GET /x"], description: "local image server" },
    },
  }));
  const beforeFiles = readdirSync(stateDir, { recursive: true }).sort();

  const list = await listHubTools({
    config,
    stateDir,
  });

  assert.deepEqual(readdirSync(stateDir, { recursive: true }).sort(), beforeFiles, "listing writes nothing");
  assert.deepEqual(list.groups.map((group) => [group.id, group.title]), [
    ["search", "Search and read"],
    ["skills", "Skills"],
    ["helpers", "Helpers and panels"],
    ["plans", "Presets and pipeline"],
    ["connections", "Your connections"],
  ]);
  for (const group of list.groups) {
    assert.ok(group.tools.length > 0, group.id);
    const names = group.tools.map((tool) => tool.name);
    assert.deepEqual(names, [...names].sort(), `${group.id} tools are sorted by name`);
  }

  const search = list.groups.find((group) => group.id === "search").tools;
  const searchNames = search.map((tool) => tool.name);
  for (const name of ["find_files", "find_symbol", "hybrid_search", "keyword_search", "semantic_search",
    "text_search", "project_index", "inspect_file", "changed_symbols"]) {
    assert.ok(searchNames.includes(name), name);
  }
  const findFiles = search.find((tool) => tool.name === "find_files");
  assert.equal(findFiles.title, "Find files by path");
  assert.deepEqual(findFiles.params.map((param) => param.name), ["query", "limit", "refresh"]);
  assert.equal(findFiles.params.find((param) => param.name === "query").isRequired, true);
  assert.equal(findFiles.params.find((param) => param.name === "limit").isRequired, false);
  assert.match(findFiles.params.find((param) => param.name === "query").description, /Partial\/fuzzy path/);

  const skills = list.groups.find((group) => group.id === "skills").tools;
  assert.deepEqual(skills.map((tool) => tool.name), ["get_skills"]);
  assert.equal(skills[0].title, "Read shared skills");
  assert.ok(skills[0].params.some((param) => param.name === "names" && param.isRequired === false));

  const helpers = list.groups.find((group) => group.id === "helpers").tools;
  assert.deepEqual(helpers.map((tool) => tool.name), [
    "ask_fake", "ask_gemini", "ask_panel", "delegate_search", "list_agents", "list_models", "wait_jobs",
  ]);
  const askFake = helpers.find((tool) => tool.name === "ask_fake");
  assert.ok(askFake.description.length <= 1500);
  assert.ok(askFake.description.endsWith("…"), "long descriptions are clipped");
  assert.equal(askFake.title, "Ask Fake Agent");
  assert.equal(askFake.params.find((param) => param.name === "prompt").isRequired, true);
  assert.equal(askFake.params.find((param) => param.name === "skills").isRequired, false);
  const delegate = helpers.find((tool) => tool.name === "delegate_search");
  assert.equal(delegate.title, "Delegate one broad search");
  assert.equal(delegate.params[0].name, "question");
  assert.equal(delegate.params[0].isRequired, true);

  const plans = list.groups.find((group) => group.id === "plans").tools;
  assert.deepEqual(plans.map((tool) => tool.name), ["pipeline"]);
  assert.equal(plans[0].title, "Operation presets and DevOps pipeline");
  assert.equal(plans[0].params.find((param) => param.name === "action").isRequired, true);

  const connections = list.groups.find((group) => group.id === "connections").tools;
  assert.deepEqual(connections.map((tool) => tool.name), ["app_request", "work"]);
  assert.equal(connections.find((tool) => tool.name === "work").title, "Work");
  assert.equal(connections.find((tool) => tool.name === "app_request").title, "App request");
  const appRequest = connections.find((tool) => tool.name === "app_request");
  assert.equal(appRequest.params.find((param) => param.name === "path").isRequired, true);
  assert.equal(appRequest.params.find((param) => param.name === "method").isRequired, false);
  for (const tool of allTools(list)) {
    assert.ok(tool.title.length > 0, tool.name);
    assert.ok(tool.description.length <= 1500, tool.name);
    for (const param of tool.params) {
      assert.ok(param.description.length <= 300, `${tool.name}.${param.name}`);
      assert.equal(typeof param.isRequired, "boolean");
    }
  }
});

test("listHubTools gives the same list whatever the caller, depth and read-only environment", async (t) => {
  const stateDir = tempDir(t);
  const config = makeConfig();
  const baseEnv = { AGENT_HUB_CALLER: undefined, AGENT_HUB_DEPTH: undefined, AGENT_HUB_READ_ONLY: undefined };
  const before = {
    caller: process.env.AGENT_HUB_CALLER,
    depth: process.env.AGENT_HUB_DEPTH,
    readOnly: process.env.AGENT_HUB_READ_ONLY,
  };
  const baseline = await withEnv(baseEnv, () => listHubTools({ config, stateDir }));
  const cases = [
    ["an agent of the config as caller", { AGENT_HUB_CALLER: "fake" }],
    ["depth 1", { AGENT_HUB_DEPTH: "1" }],
    ["read-only", { AGENT_HUB_READ_ONLY: "1" }],
    ["all three", { AGENT_HUB_CALLER: "fake", AGENT_HUB_DEPTH: "1", AGENT_HUB_READ_ONLY: "1" }],
  ];
  for (const [label, env] of cases) {
    const listed = await withEnv({ ...baseEnv, ...env }, () => listHubTools({ config, stateDir }));
    assert.deepEqual(listed, baseline, label);
  }
  assert.deepEqual({
    caller: process.env.AGENT_HUB_CALLER,
    depth: process.env.AGENT_HUB_DEPTH,
    readOnly: process.env.AGENT_HUB_READ_ONLY,
  }, before, "the environment is restored afterwards");
});

test("listHubTools names match a real in-process full createHubServer", async (t) => {
  const stateDir = tempDir(t);
  const cwd = tempDir(t);
  writeFileSync(join(cwd, "note.txt"), "note");
  const config = makeConfig();
  const listed = await listHubTools({ config, stateDir });
  const listedNames = allTools(listed).map((tool) => tool.name).sort();

  await withEnv({ AGENT_HUB_DEPTH: undefined, AGENT_HUB_READ_ONLY: undefined, AGENT_HUB_CALLER: "tester" }, async () => {
    const hub = await createHubServer({
      requested: "full", depth: 0, cwd, config,
      stateBase: join(stateDir, "statebase"),
      env: { AGENT_HUB_STATE_DIR: stateDir },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "tool-list-test", version: "1" });
    try {
      await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      const realNames = tools.map((tool) => tool.name).sort();
      assert.deepEqual(listedNames, [...new Set([...realNames, "delegate_search"])].sort());
    } finally {
      await client.close().catch(() => {});
      await hub.server.close().catch(() => {});
      await hub.closeWorkspace().catch(() => {});
    }
  });
});
