import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT } from "./config.js";
import { WORKSPACE_ROOT_ENV, clearFileIndexes, startupFolder } from "./file-index.js";
import { skillContext } from "./skill-context.js";

function writeFixture(root, relPath, content = "fixture\n") {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function textOf(result) {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

async function connectHub(t, options) {
  const hub = await createHubServer({ registerAgentTools: () => {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "find-files-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    clearFileIndexes();
  });
  return { ...hub, client };
}

function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("full-mode MCP exposes find_files without cwd, with hint, refresh and failure handling", async (t) => {
  const root = tempDir(t, "hub-find-mcp-full-");
  const outside = tempDir(t, "hub-find-mcp-outside-");
  writeFixture(root, "src/app.js");
  writeFixture(root, "src/app.test.js");
  writeFixture(root, "README.md");
  writeFixture(outside, "outside-target.js");
  clearFileIndexes();

  const hub = await connectHub(t, { requested: "full", depth: 0, cwd: root, env: {} });
  assert.equal(hub.mode, "full");
  assert.equal(hub.findFiles, true);

  const { tools } = await hub.client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes("find_files"));
  assert.ok(names.includes("find_symbol"));
  assert.ok(names.includes("semantic_search"));
  assert.ok(names.includes("project_index"));
  assert.ok(names.includes("get_skills"));
  const tool = tools.find((entry) => entry.name === "find_files");
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["limit", "query", "refresh"]);
  assert.equal(tool.inputSchema.properties.cwd, undefined);
  assert.match(hub.client.getInstructions(), /\[agent-hub workspace tools\].*find_files.*find_symbol.*hybrid_search.*lsp_lookup.*project_index \{/s);
  assert.doesNotMatch(hub.client.getInstructions(), /src\/app\.js|README\.md/, "no file manifest in instructions");

  const found = await hub.client.callTool({ name: "find_files", arguments: { query: "app" } });
  assert.ok(!found.isError);
  assert.equal(textOf(found), "src/app.js\nsrc/app.test.js");

  // The schema has no cwd parameter; even an extra cwd argument must not expand the scope.
  const escaped = await hub.client.callTool({
    name: "find_files",
    arguments: { query: "outside-target", cwd: outside },
  });
  assert.doesNotMatch(textOf(escaped), /outside-target\.js/);

  writeFixture(root, "fresh.js");
  const automatic = await hub.client.callTool({ name: "find_files", arguments: { query: "fresh" } });
  assert.equal(textOf(automatic), "fresh.js");

  writeFixture(root, "src/refreshed.js");
  const refreshed = await hub.client.callTool({ name: "find_files", arguments: { query: "refreshed", refresh: true } });
  assert.equal(textOf(refreshed), "src/refreshed.js");

  for (const args of [{ query: "" }, { query: "app", limit: 999 }, { query: "app", refresh: "yes" }]) {
    const invalid = await hub.client.callTool({ name: "find_files", arguments: args });
    assert.equal(invalid.isError, true, JSON.stringify(args));
  }
});

test("AGENT_HUB_PROJECTS_DIR replaces only a startup folder outside it", (t) => {
  const projects = fs.realpathSync.native(tempDir(t, "hub-projects-"));
  const appFolder = fs.realpathSync.native(tempDir(t, "hub-projects-app-"));
  const project = path.join(projects, "demo");
  fs.mkdirSync(project);
  const env = { AGENT_HUB_PROJECTS_DIR: projects };
  assert.equal(startupFolder({ env, cwd: appFolder }), projects);
  assert.equal(startupFolder({ env, cwd: project }), project, "a client started in a project stays there");
  assert.equal(startupFolder({ env, cwd: projects + "-other", depth: 1 }), projects + "-other", "helpers are unaffected");
  assert.equal(startupFolder({ env: {}, cwd: appFolder }), appFolder);
  for (const bad of ["relative/folder", path.join(projects, "missing")]) {
    assert.throws(() => startupFolder({ env: { AGENT_HUB_PROJECTS_DIR: bad }, cwd: appFolder }), /AGENT_HUB_PROJECTS_DIR/);
  }
});

test("a server started in an app folder serves the projects folder, or its own when the setting is wrong", async (t) => {
  const projects = tempDir(t, "hub-projects-");
  const appFolder = tempDir(t, "hub-projects-app-");
  const stateDir = tempDir(t, "hub-projects-state-");
  writeFixture(projects, "demo/inside-project.js");
  writeFixture(appFolder, "app-file.js");
  for (const [folder, expected] of [[projects, "demo/inside-project.js"], [path.join(projects, "missing"), "app-file.js"]]) {
    const client = new Client({ name: "projects-dir-test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(HUB_ROOT, "src", "server.js")], cwd: appFolder, stderr: "ignore",
      env: { AGENT_HUB_PROJECTS_DIR: folder, AGENT_HUB_STATE_DIR: stateDir },
    }));
    try {
      const found = await client.callTool({ name: "find_files", arguments: { query: ".js" } });
      assert.equal(textOf(found), expected);
    } finally {
      await client.close();
    }
  }
});

test("helper MCP gets find_files scoped to its assigned workspace root only", async (t) => {
  const assigned = tempDir(t, "hub-find-mcp-assigned-");
  const cwd = tempDir(t, "hub-find-mcp-cwd-");
  writeFixture(assigned, "inside-target.js");
  writeFixture(cwd, "outside-target.js");
  clearFileIndexes();

  const hub = await connectHub(t, {
    requested: "skills-only",
    depth: 1,
    cwd,
    env: { [WORKSPACE_ROOT_ENV]: assigned },
  });
  assert.equal(hub.mode, "skills-only");
  assert.equal(hub.findFiles, true);
  const names = (await hub.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "find_callers", "find_files", "get_skills", "get_symbol_source", "hybrid_search", "text_search",
  ]);
  assert.match(hub.client.getInstructions(),
    /\[agent-hub workspace tools\].*find_files.*hybrid_search.*text_search.*get_symbol_source.*find_callers/s);
  assert.doesNotMatch(hub.client.getInstructions(), /project_index \{/);
  assert.doesNotMatch(hub.client.getInstructions(), /find_symbol|lsp_lookup|changed_symbols/);
  assert.match(hub.client.getInstructions(), /read-only workspace tools/);
  assert.doesNotMatch(hub.client.getInstructions(), /inside-target\.js/, "no file manifest in instructions");

  const found = await hub.client.callTool({ name: "find_files", arguments: { query: "target" } });
  assert.equal(textOf(found), "inside-target.js");

  const outside = await hub.client.callTool({
    name: "find_files",
    arguments: { query: "outside-target", cwd: cwd },
  });
  assert.doesNotMatch(textOf(outside), /outside-target\.js/);
});

test("helper tools follow the config list, and unregistered tools fail", async (t) => {
  const assigned = tempDir(t, "hub-find-mcp-config-");
  writeFixture(assigned, "target.js");
  clearFileIndexes();
  const options = {
    requested: "skills-only",
    depth: 1,
    cwd: assigned,
    env: { [WORKSPACE_ROOT_ENV]: assigned },
  };
  const one = await connectHub(t, {
    ...options,
    config: { helperTools: ["text_search"] },
  });
  assert.deepEqual((await one.client.listTools()).tools.map((tool) => tool.name).sort(), ["get_skills", "text_search"]);
  const missing = await one.client.callTool({ name: "hybrid_search", arguments: { query: "target" } }).catch(error => error);
  assert.ok(missing instanceof Error || missing.isError === true);
  assert.match(one.client.getInstructions(), /text_search/);
  assert.doesNotMatch(one.client.getInstructions(), /hybrid_search|find_files|get_symbol_source|find_callers/);

  const all = await connectHub(t, { ...options, config: { helperTools: "all" } });
  const allNames = (await all.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.equal(allNames.length, 17);
  assert.ok(allNames.includes("get_skills") && allNames.includes("lsp_lookup") && allNames.includes("inspect_file"));
  assert.ok(!allNames.includes("project_index"));

  const full = await connectHub(t, { requested: "full", depth: 0, cwd: assigned, env: {}, config: { helperTools: ["text_search"] } });
  const fullNames = (await full.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.equal(fullNames.length, 18);
  assert.ok(fullNames.includes("project_index") && fullNames.includes("find_symbol") && fullNames.includes("get_skills"));
});

test("broken helper settings fall back to the shipped tools and still start", async (t) => {
  const assigned = tempDir(t, "hub-find-mcp-broken-");
  writeFixture(assigned, "target.js");
  clearFileIndexes();
  const shipped = ["find_callers", "find_files", "get_skills", "get_symbol_source", "hybrid_search", "text_search"];
  for (const config of [
    { helperTools: "bad" },
    { helperTools: [] },
    { helperTools: ["text_search", "not_a_tool"] },
  ]) {
    const hub = await connectHub(t, {
      requested: "skills-only",
      depth: 1,
      cwd: assigned,
      env: { [WORKSPACE_ROOT_ENV]: assigned },
      config,
    });
    assert.deepEqual((await hub.client.listTools()).tools.map((tool) => tool.name).sort(), shipped);
    assert.match(hub.client.getInstructions(), /hybrid_search/);
  }
  const previous = process.env.AGENT_HUB_CONFIG;
  process.env.AGENT_HUB_CONFIG = path.join(assigned, "missing-config.json");
  try {
    const hub = await connectHub(t, {
      requested: "skills-only",
      depth: 1,
      cwd: assigned,
      env: { [WORKSPACE_ROOT_ENV]: assigned },
    });
    assert.deepEqual((await hub.client.listTools()).tools.map((tool) => tool.name).sort(), shipped);
  } finally {
    if (previous === undefined) delete process.env.AGENT_HUB_CONFIG;
    else process.env.AGENT_HUB_CONFIG = previous;
  }
});

test("explicit skills-only and unassigned or invalid helper roots keep only get_skills", async (t) => {
  const root = tempDir(t, "hub-find-mcp-skills-");
  const assigned = tempDir(t, "hub-find-mcp-assigned2-");
  writeFixture(root, "app.js");
  writeFixture(assigned, "app.js");
  clearFileIndexes();

  const cases = [
    { requested: "skills-only", depth: 0, cwd: root, env: { [WORKSPACE_ROOT_ENV]: assigned } },
    { requested: "skills-only", depth: 1, cwd: root, env: {} },
    { requested: "full", depth: 1, cwd: root, env: {} },
    { requested: "skills-only", depth: 1, cwd: root, env: { [WORKSPACE_ROOT_ENV]: path.join(assigned, "missing") } },
  ];
  for (const options of cases) {
    const hub = await connectHub(t, options);
    assert.equal(hub.findFiles, false, JSON.stringify(options));
    assert.deepEqual((await hub.client.listTools()).tools.map((tool) => tool.name), ["get_skills"]);
    const instructions = hub.client.getInstructions();
    assert.doesNotMatch(instructions, /find_files|\[agent-hub workspace tools\]/);
    assert.match(instructions, /only serves skills\./);
    clearFileIndexes();
  }
});

test("helper find_files fails closed when the assigned workspace disappears", async (t) => {
  const assigned = fs.mkdtempSync(path.join(os.tmpdir(), "hub-find-mcp-gone-"));
  const cwd = tempDir(t, "hub-find-mcp-gone-cwd-");
  writeFixture(assigned, "target.js");
  clearFileIndexes();
  try {
    const hub = await connectHub(t, {
      requested: "skills-only",
      depth: 1,
      cwd,
      env: { [WORKSPACE_ROOT_ENV]: assigned },
    });
    assert.equal(textOf(await hub.client.callTool({ name: "find_files", arguments: { query: "target" } })), "target.js");
    fs.rmSync(assigned, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    const gone = await hub.client.callTool({ name: "find_files", arguments: { query: "target" } });
    assert.equal(gone.isError, true);
    assert.match(textOf(gone), /no longer available/);
    assert.doesNotMatch(textOf(gone), /^target\.js$/m);
  } finally {
    fs.rmSync(assigned, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("skill context injects the find_files hint only when a workspace tool is available", (t) => {
  const assigned = tempDir(t, "hub-find-context-");
  withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_MODE: "skills-only", [WORKSPACE_ROOT_ENV]: assigned }, () => {
    const helper = skillContext("compact");
    assert.match(helper, /find_files/);
    assert.match(helper, /read-only workspace tools only/);
  });
  withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_MODE: "skills-only", [WORKSPACE_ROOT_ENV]: "" }, () => {
    const helper = skillContext("compact");
    assert.doesNotMatch(helper, /find_files/);
    assert.match(helper, /Use this hub for skills only\./);
  });
  withEnv({ AGENT_HUB_MODE: "skills-only", AGENT_HUB_DEPTH: "0", [WORKSPACE_ROOT_ENV]: assigned }, () => {
    assert.doesNotMatch(skillContext("startup"), /find_files/);
  });
});

test("createHubServer derives mode and depth from an explicit env option", async (t) => {
  const assigned = tempDir(t, "hub-find-mcp-env-assigned-");
  const cwd = tempDir(t, "hub-find-mcp-env-cwd-");
  writeFixture(assigned, "from-assigned.js");
  writeFixture(cwd, "from-cwd.js");
  clearFileIndexes();

  const helperHub = await connectHub(t, {
    cwd,
    env: { AGENT_HUB_MODE: "full", AGENT_HUB_DEPTH: "1", [WORKSPACE_ROOT_ENV]: assigned },
  });
  assert.equal(helperHub.mode, "skills-only");
  assert.equal(helperHub.findFiles, true);
  assert.equal(
    textOf(await helperHub.client.callTool({ name: "find_files", arguments: { query: "from" } })),
    "from-assigned.js",
  );

  const skillsOnlyHub = await connectHub(t, {
    cwd,
    env: { AGENT_HUB_MODE: "skills-only", AGENT_HUB_DEPTH: "0", [WORKSPACE_ROOT_ENV]: assigned },
  });
  assert.equal(skillsOnlyHub.mode, "skills-only");
  assert.equal(skillsOnlyHub.findFiles, false);
  assert.deepEqual((await skillsOnlyHub.client.listTools()).tools.map((tool) => tool.name), ["get_skills"]);
});

test("a helper in a workspace gets the lookup tools of that workspace", async (t) => {
  const state = tempDir(t, "hub-find-mcp-state-");
  const assigned = tempDir(t, "hub-find-mcp-workspace-");
  const elsewhere = tempDir(t, "hub-find-mcp-other-");
  fs.mkdirSync(path.join(state, "local"));
  fs.writeFileSync(path.join(state, "local", "workspaces.json"), JSON.stringify({
    version: 1, workspaces: { game: { path: assigned, settings: { helperTools: ["find_files", "text_search"] } } },
  }));
  const toolsIn = async (root) => {
    const hub = await connectHub(t, {
      cwd: root, config: { agents: {}, helperTools: ["find_files", "find_symbol"] },
      env: { AGENT_HUB_MODE: "full", AGENT_HUB_DEPTH: "1", AGENT_HUB_STATE_DIR: state, [WORKSPACE_ROOT_ENV]: root },
    });
    return (await hub.client.listTools()).tools.map((tool) => tool.name).filter((name) => name !== "get_skills").sort();
  };
  assert.deepEqual(await toolsIn(assigned), ["find_files", "text_search"]);
  assert.deepEqual(await toolsIn(elsewhere), ["find_files", "find_symbol"]);
});
