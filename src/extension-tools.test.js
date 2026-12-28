// What plugins, workspaces, connections and the work queue add to a real connection, and that a helper gets none of it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT } from "./config.js";
import { saveConnection } from "./connections/store.js";
import { addPlugin, enablePlugin } from "./plugins/store.js";
import { createWorkQueue } from "./work-queue/store.js";
import { saveWorkspace } from "./workspaces/store.js";

function setup(t, extra = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hub-extension-tools-")));
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const project = join(base, "project");
  mkdirSync(project);
  const configPath = join(base, "agents.config.json");
  const config = {
    agents: {
      gemini: { enabled: true, provider: "gemini", title: "Gemini", model: "gemini-3.5-flash-lite" },
      helper: { enabled: true, title: "Helper", command: `agent-hub-no-such-program-${process.pid}`, args: [], modeArgs: { edit: [], read: [] } },
    },
    ...extra,
  };
  writeFileSync(configPath, JSON.stringify(config));
  const connect = async (env = {}) => {
    const client = new Client({ name: "extension-tools-test", version: "1" });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(HUB_ROOT, "src", "server.js")],
      cwd: project,
      env: {
        AGENT_HUB_CONFIG: configPath, AGENT_HUB_CALLER: "claude", AGENT_HUB_STATE_DIR: base, AGENT_HUB_MANAGER_PROBE: "1",
        ...(process.platform === "win32" ? { PATHEXT: process.env.PATHEXT } : {}), ...env,
      },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    return {
      transport,
      tools: new Map(tools.map((tool) => [tool.name, tool])),
      call: async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        return { isError: result.isError === true, text: result.content.map(({ text }) => text).join("\n") };
      },
    };
  };
  return { base, project, config, connect };
}

test("without settings there are no extra tools, roles or lines", async (t) => {
  const { connect } = setup(t);
  const { tools, call } = await connect();
  assert.equal(tools.has("work"), false);
  assert.equal(tools.has("app_request"), false);
  assert.doesNotMatch((await call("list_agents")).text, /workspaces/);
});

test("the work tool hands a waiting job to the chat and takes its answer", async (t) => {
  const { base, connect } = setup(t, { workQueue: { enabled: true } });
  const queue = createWorkQueue({ stateDir: base });
  const { id } = await queue.submit({ title: "Look", source: "test", task: "Check the log." });
  const { call } = await connect();
  const taken = await call("work", { action: "take" });
  assert.match(taken.text, /Check the log\./);
  assert.equal(queue.get(id).state, "taken");
  await call("work", { action: "finish", id, answer: "All fine." });
  assert.equal(queue.get(id).state, "done");
  assert.equal(queue.get(id).answer, "All fine.");
});

test("the hub ends with its chat, even while a notification waits for another try", async (t) => {
  const { base, connect } = setup(t, { workQueue: { enabled: true } });
  await saveConnection(base, "phone", { urlEnv: "HUB_TEST_HOOK", events: ["*"] });
  let asked = 0;
  const server = http.createServer((req, res) => {
    asked += 1;
    res.writeHead(429, { "Retry-After": "30" }).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const queue = createWorkQueue({ stateDir: base });
  const { id } = await queue.submit({ title: "Look", source: "test", task: "Check the log." });
  const { call, transport } = await connect({ HUB_TEST_HOOK: `http://127.0.0.1:${server.address().port}/` });
  await call("work", { action: "take" });
  await call("work", { action: "finish", id, answer: "All fine." });
  for (let tries = 0; tries < 250 && asked === 0; tries += 1) await delay(20);
  assert.equal(asked, 1);
  // Ended here, because client.close() would stop the process by force.
  const child = transport._process;
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.stdin.end();
  const late = delay(10_000, "still running", { ref: false });
  assert.notEqual(await Promise.race([ended, late]), "still running");
});

test("a saved connection gives app_request, limited to that connection", async (t) => {
  const { base, connect } = setup(t);
  await saveConnection(base, "tracker", { url: "http://127.0.0.1:9/api", allow: ["GET /issues"] });
  const { tools, call } = await connect();
  assert.deepEqual(tools.get("app_request").inputSchema.properties.app.enum, ["tracker"]);
  const refused = await call("app_request", { app: "tracker", path: "/users" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /not allowed|allow list/i);
});

test("a helper, and a read-only connection, get neither tool", async (t) => {
  const { base, project, connect } = setup(t, { workQueue: { enabled: true }, maxDepth: 2 });
  await saveConnection(base, "tracker", { url: "http://127.0.0.1:9/api", allow: ["GET /issues"] });
  assert.ok((await connect()).tools.has("work"), "the main chat has it");
  for (const env of [{ AGENT_HUB_DEPTH: "1", AGENT_HUB_WORKSPACE_ROOT: project }, { AGENT_HUB_READ_ONLY: "1" }]) {
    const { tools } = await connect(env);
    assert.equal(tools.has("work"), false, JSON.stringify(env));
    assert.equal(tools.has("app_request"), false, JSON.stringify(env));
  }
});

test("list_agents names the workspaces and uses the settings of the current one", async (t) => {
  const { base, project, config, connect } = setup(t);
  await saveWorkspace(base, "game", { path: project, settings: { agents: { helper: { enabled: false } } } }, { config });
  const { call } = await connect();
  const { text } = await call("list_agents");
  assert.match(text, /This folder uses the settings of the workspace "game"/);
  assert.ok(text.includes(`game (${project})`));
  assert.doesNotMatch(text, /^- helper .*callable/m);
});

test("an enabled plugin adds its skill and its role; a changed one adds nothing", async (t) => {
  const { base, connect } = setup(t);
  const source = join(base, "source");
  mkdirSync(join(source, "skills", "maps"), { recursive: true });
  writeFileSync(join(source, "plugin.json"), JSON.stringify({
    version: 1, id: "game", title: "Game", description: "Notes for one game.", skills: ["maps"],
    roles: [{ id: "map-reviewer", title: "Map reviewer", base: "auditor", instructions: "Review maps." }],
  }));
  writeFileSync(join(source, "skills", "maps", "description.txt"), "Use before editing maps.");
  writeFileSync(join(source, "skills", "maps", "SKILL.md"), "# Maps\n\nKeep maps small.\n");
  await addPlugin(base, source);
  const roles = ({ tools }) => tools.get("ask_helper").inputSchema.properties.role.enum;
  assert.equal(roles(await connect()).includes("game:map-reviewer"), false, "added is not enabled");
  await enablePlugin(base, "game");
  const on = await connect();
  assert.ok(roles(on).includes("game:map-reviewer"));
  assert.match((await on.call("get_skills")).text, /- game-maps: Use before editing maps\./);
  assert.match((await on.call("get_skills", { names: ["game-maps"] })).text, /Keep maps small\./);
  writeFileSync(join(base, "local", "plugins", "game", "skills", "maps", "SKILL.md"), "# Changed\n");
  const changed = await connect();
  assert.equal(roles(changed).includes("game:map-reviewer"), false);
  assert.doesNotMatch((await changed.call("get_skills")).text, /game-maps/);
});
