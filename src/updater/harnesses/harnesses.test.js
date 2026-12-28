import test from "node:test";
import assert from "node:assert/strict";
import {
  closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parseDocument } from "yaml";
import { planHarnesses } from "./index.js";
import { discoverAdapters } from "./adapters.js";
import { collectManagedDshRoots } from "./dsh-profiles.js";
import {
  buildHookHandler, collectMarkedHookRoots, createAntigravityHooksTransform,
  createJsonHooksTransform, windowsShortPath,
} from "./json-hooks.js";

const buildHookCommand = (input) => buildHookHandler(input).command;

const pointer = [
  "<!-- agent-hub:skills -->",
  "## Shared skills",
  "Use get_skills.",
  "<!-- /agent-hub:skills -->",
  "",
].join("\n");

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-harnesses-"));
  const home = join(dir, "home");
  const root = join(dir, "hub");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "dsh"), { recursive: true });
  writeFileSync(join(root, "bin", "skill-hook.js"), "");
  writeFileSync(join(root, "src", "server.js"), "");
  writeFileSync(join(root, "dsh", "skills.js"), "");
  writeFileSync(join(root, "dsh", "helper-skills.js"), "");
  const reports = [];
  const edits = [];
  function edit(path, id, label, transform) {
    assert(isAbsolute(path), "edit path must be absolute");
    assert(path.startsWith(dir), "test edit stayed under the temporary workspace");
    const exists = existsSync(path);
    if (exists) assert(lstatSync(path).isFile(), "edit targets regular files");
    const current = exists ? readFileSync(path, "utf8") : "";
    const next = transform(current);
    assert.equal(typeof next, "string");
    if (next !== current) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, next, "utf8");
    }
    edits.push({ path, id, label, changed: next !== current });
  }
  const report = (id, message, status) => reports.push({ id, message, status });
  return { dir, home, root, edit, report, reports, edits };
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function read(path) {
  return readFileSync(path, "utf8");
}

function expectedHook(root, nodeCommand = "node") {
  const script = join(root, "bin", "skill-hook.js").replaceAll("\\", "/");
  const quote = value => process.platform === "win32"
    ? `"${value}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const executable = /^[A-Za-z0-9_.-]+$/.test(nodeCommand) ? nodeCommand : quote(nodeCommand);
  return `${executable} ${quote(script)} --agent-hub-managed`;
}

function expectedFallbackHandler(root, nodeCommand, client) {
  const script = join(root, "bin", "skill-hook.js").replaceAll("\\", "/");
  if (client === "claude") {
    return {
      type: "command",
      command: nodeCommand,
      args: [script, "--agent-hub-managed"],
      timeout: 10,
    };
  }
  return {
    type: "command",
    command: `cmd /d /c call "${nodeCommand}" "${script}" --agent-hub-managed`,
    timeout: 10,
  };
}

function snapshot(dir) {
  const result = {};
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else result[full.slice(dir.length + 1)] = read(full);
    }
  }
  walk(dir);
  return result;
}

function fixture(workspace) {
  const { home } = workspace;
  write(join(home, ".codex", "AGENTS.md"), "# My Codex rules\n");
  write(join(home, ".codex", "hooks.json"), JSON.stringify({
    model: "keep",
    hooks: {
      SessionStart: [{ matcher: "user", hooks: [{ type: "command", command: "echo foreign" }] }],
      Stop: [{ hooks: [{ type: "command", command: "echo other" }] }],
    },
  }, null, 2) + "\n");
  write(join(home, ".codex", "config.toml"), [
    "# user comment stays",
    "[other]",
    'value = "keep me"  # alignment',
    "",
  ].join("\n"));

  write(join(home, ".claude", "CLAUDE.md"), "# My Claude rules\n");
  write(join(home, ".claude", "settings.json"), JSON.stringify({ theme: "dark" }, null, 2) + "\n");
  write(join(home, ".claude.json"), JSON.stringify({
    numStartups: 5,
    mcpServers: { other: { command: "x", args: [] } },
  }, null, 2) + "\n");

  write(join(home, ".gemini", "GEMINI.md"), "# My Gemini rules\n");
  write(join(home, ".gemini", "config", "hooks.json"), JSON.stringify({
    "agent-hub-skills": {
      SessionStart: [{
        type: "command",
        command: `node "${workspace.root.replaceAll("\\", "/")}/bin/skill-hook.js"`,
        timeout: 10,
      }],
    },
    other: 1,
  }, null, 2) + "\n");
  write(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { other: { command: "x", args: [] } },
  }, null, 2) + "\n");

  write(join(home, ".dsh", "AGENTS.md"), "# My DeepSeek rules\n");
  write(join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), [
    "# fresh profile comments",
    "[]",
    "",
  ].join("\n"));
  write(join(home, ".dsh", "profiles", "headless", "cordis.patch.yml"), [
    "# keep this headless comment",
    "- id: credentials",
    "  disabled: false",
    "",
  ].join("\n"));
  write(join(home, ".dsh", "profiles", "acp", "cordis.patch.yml"), [
    "# keep this acp comment",
    "- insert:",
    "    - id: other-plugin",
    "      name: \"@example/keep\"",
    "",
  ].join("\n"));
}

test("installs instructions, lifecycle hooks and MCP registrations for all four harnesses", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const projectsDir = join(ws.dir, "projects");
    const results = await planHarnesses({
      home: ws.home, env: {}, root: ws.root, projectsDir, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    });
    assert.deepEqual(results.map(r => r.id).sort(), ["antigravity", "claude", "codex", "deepseek"]);
    assert(results.every(r => r.installed === true && r.version === "1"));

    for (const [dir, file, heading] of [
      [".codex", "AGENTS.md", "# My Codex rules"],
      [".claude", "CLAUDE.md", "# My Claude rules"],
      [".gemini", "GEMINI.md", "# My Gemini rules"],
      [".dsh", "AGENTS.md", "# My DeepSeek rules"],
    ]) {
      const text = read(join(ws.home, dir, file));
      assert(text.includes(heading));
      assert.equal(text.split("<!-- agent-hub:skills -->").length - 1, 1);
      assert(text.includes(pointer.trimEnd()));
    }

    const codexHooks = JSON.parse(read(join(ws.home, ".codex", "hooks.json")));
    assert.equal(codexHooks.model, "keep");
    assert.equal(codexHooks.hooks.Stop[0].hooks[0].command, "echo other");
    const commands = codexHooks.hooks.SessionStart.flatMap(g => g.hooks.map(h => h.command));
    assert(commands.includes("echo foreign"));
    const expected = expectedHook(ws.root);
    assert.equal(commands.filter(c => c === expected).length, 1);

    const codexTomlText = read(join(ws.home, ".codex", "config.toml"));
    assert(codexTomlText.includes("# user comment stays"));
    assert(codexTomlText.includes('value = "keep me"  # alignment'));
    const codexToml = parseToml(codexTomlText);
    assert.equal(codexToml.other.value, "keep me");
    const codexMcp = codexToml.mcp_servers["agent-hub"];
    assert.equal(codexMcp.command, "node");
    assert.deepEqual(codexMcp.args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(codexMcp.env.AGENT_HUB_CALLER, "codex");
    assert.equal(codexMcp.env.AGENT_HUB_PROJECTS_DIR, projectsDir);
    assert.equal(codexMcp.tool_timeout_sec, 900);
    assert(codexMcp.env_vars.includes("AGENT_HUB_WORKSPACE_ROOT"));

    const claudeSettings = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    assert.equal(claudeSettings.theme, "dark");
    assert.equal(claudeSettings.hooks.SessionStart[0].hooks[0].command, expected);
    const claudeJson = JSON.parse(read(join(ws.home, ".claude.json")));
    assert.equal(claudeJson.numStartups, 5);
    assert(claudeJson.mcpServers.other);
    assert.equal(claudeJson.mcpServers["agent-hub"].env.AGENT_HUB_CALLER, "claude");
    assert.equal(claudeJson.mcpServers["agent-hub"].env.AGENT_HUB_PROJECTS_DIR, projectsDir);

    const agyHooks = JSON.parse(read(join(ws.home, ".gemini", "config", "hooks.json")));
    assert.equal(agyHooks.other, 1);
    assert.equal(agyHooks["agent-hub-skills"].SessionStart[0].command, expected);
    assert.equal(agyHooks["agent-hub-skills"].PreInvocation[0].timeout, 10);
    const agyMcp = JSON.parse(read(join(ws.home, ".gemini", "config", "mcp_config.json")));
    assert(agyMcp.mcpServers.other);
    assert.equal(agyMcp.mcpServers["agent-hub"].env.AGENT_HUB_CALLER, "antigravity");
    assert.equal(agyMcp.mcpServers["agent-hub"].env.AGENT_HUB_PROJECTS_DIR, projectsDir);

    const desktop = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(!/^\[\][ \t]*$/m.test(desktop));
    assert(desktop.includes("# fresh profile comments"));
    assert(desktop.includes(`name: ${JSON.stringify(pathToFileURL(join(ws.root, "dsh", "skills.js")).href)}`));
    const desktopDoc = parseDocument(desktop);
    assert.equal(desktopDoc.errors.length, 0);
    const desktopValue = desktopDoc.toJS();
    assert(desktopValue.some(item => item.insert?.some(e => e.id === "agent-hub-skills")));
    const desktopMcp = desktopValue.flatMap(item => item.insert ?? [])
      .find(e => e.id === "mcp-agent-hub");
    assert.equal(desktopMcp.name, "@deepseek-ai/dsh-mcp-client");
    assert.equal(desktopMcp.config.serverName, "agent-hub");
    assert.equal(desktopMcp.config.transport, "stdio");
    assert.equal(desktopMcp.config.command, "node");
    assert.deepEqual(desktopMcp.config.args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(desktopMcp.config.env.AGENT_HUB_CALLER, "deepseek");
    assert.equal(desktopMcp.config.env.AGENT_HUB_PROJECTS_DIR, projectsDir);
    assert.equal(desktopMcp.config.toolCallTimeoutMs, 900000);

    const headless = read(join(ws.home, ".dsh", "profiles", "headless", "cordis.patch.yml"));
    assert(headless.includes("# keep this headless comment"));
    assert(headless.includes("- id: credentials\n  disabled: false"));
    assert(headless.includes(`name: ${JSON.stringify(pathToFileURL(join(ws.root, "dsh", "helper-skills.js")).href)}`));
    assert(!headless.includes("mcp-agent-hub"));
    const acp = read(join(ws.home, ".dsh", "profiles", "acp", "cordis.patch.yml"));
    assert(acp.includes("# keep this acp comment"));
    assert(acp.includes("other-plugin"));
    assert(!acp.includes("mcp-agent-hub"));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("is idempotent and reconciles moved paths and duplicate old hooks", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const oldRoot = join(ws.dir, "old hub");
    const oldHook = `node "${oldRoot.replaceAll("\\", "/")}/bin/skill-hook.js"`;
    const codexHooksPath = join(ws.home, ".codex", "hooks.json");
    const hooks = JSON.parse(read(codexHooksPath));
    hooks.hooks.SessionStart.push({ hooks: [{ type: "command", command: oldHook, timeout: 10 }] });
    hooks.hooks.SessionStart.push({ hooks: [{ type: "command", command: oldHook, timeout: 10 }] });
    write(codexHooksPath, JSON.stringify(hooks, null, 2) + "\n");
    write(join(ws.home, ".codex", "config.toml"), [
      "# old table",
      "[mcp_servers.agent-hub]",
      'command = "old-node"',
      `args = ["${oldRoot.replaceAll("\\", "/")}/src/server.js"]`,
      'env = { AGENT_HUB_CALLER = "codex", AGENT_HUB_PROJECTS_DIR = "C:/custom-projects" }',
      'tool_timeout_sec = 900',
      "",
      "[keep]",
      "x = 1",
      "",
    ].join("\n"));
    write(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), [
      "# agent-hub:skills",
      "- insert:",
      "    - id: agent-hub-skills",
      `      name: ${JSON.stringify(pathToFileURL(join(oldRoot, "dsh", "skills.js")).href)}`,
      "# /agent-hub:skills",
      "# agent-hub:skills",
      "- insert:",
      "    - id: agent-hub-skills",
      `      name: ${JSON.stringify(pathToFileURL(join(oldRoot, "dsh", "skills.js")).href)}`,
      "# /agent-hub:skills",
      "- insert:",
      "    - id: mcp-agent-hub",
      "      name: \"@deepseek-ai/dsh-mcp-client\"",
      "      config:",
      "        serverName: agent-hub",
      "        transport: stdio",
      "        command: node",
      `        args: ["${oldRoot.replaceAll("\\", "/")}/src/server.js"]`,
      "        env:",
      "          AGENT_HUB_CALLER: deepseek",
      '          AGENT_HUB_PROJECTS_DIR: "C:/dsh-projects"',
      "        toolCallTimeoutMs: 900000",
      "",
    ].join("\n"));
    write(join(ws.home, ".claude", "settings.json"), JSON.stringify({
      hooks: {
        SessionStart: [{
          matcher: "restricted",
          hooks: [{ type: "command", command: oldHook, timeout: 10 }],
        }, {
          matcher: "user",
          hooks: [
            { type: "command", command: "echo claude foreign" },
            { type: "command", command: oldHook, timeout: 10 },
          ],
        }],
      },
    }, null, 2) + "\n");
    write(join(ws.home, ".claude.json"), JSON.stringify({
      mcpServers: {
        other: { command: "x", args: [] },
        "agent-hub": {
          command: "old-node",
          args: [`${oldRoot.replaceAll("\\", "/")}/src/server.js`],
          env: { AGENT_HUB_CALLER: "claude", AGENT_HUB_PROJECTS_DIR: "C:/claude-projects" },
        },
      },
    }, null, 2) + "\n");
    write(join(ws.home, ".gemini", "config", "hooks.json"), JSON.stringify({
      "agent-hub-skills": {
        SessionStart: [{ type: "command", command: oldHook, timeout: 10 }],
      },
      other: 1,
    }, null, 2) + "\n");
    write(join(ws.home, ".gemini", "config", "mcp_config.json"), JSON.stringify({
      mcpServers: {
        other: { command: "x", args: [] },
        "agent-hub": {
          command: "old-node",
          args: [`${oldRoot.replaceAll("\\", "/")}/src/server.js`],
          env: { AGENT_HUB_CALLER: "antigravity", AGENT_HUB_PROJECTS_DIR: "C:/agy-projects" },
        },
      },
    }, null, 2) + "\n");

    const options = {
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    };
    await planHarnesses(options);
    const first = snapshot(ws.dir);
    const codexAfter = JSON.parse(read(codexHooksPath));
    const newHook = expectedHook(ws.root);
    const sessionCommands = codexAfter.hooks.SessionStart.flatMap(g => g.hooks.map(h => h.command));
    assert.equal(sessionCommands.filter(c => c === newHook).length, 1);
    assert.equal(sessionCommands.filter(c => c === oldHook).length, 0);
    assert.equal(sessionCommands.filter(c => c === "echo foreign").length, 1);
    const codexToml = parseToml(read(join(ws.home, ".codex", "config.toml")));
    assert.equal(codexToml.keep.x, 1);
    assert.equal(codexToml.mcp_servers["agent-hub"].command, "node");
    assert.deepEqual(codexToml.mcp_servers["agent-hub"].args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(codexToml.mcp_servers["agent-hub"].env.AGENT_HUB_PROJECTS_DIR, "C:/custom-projects");
    const claudeSettings = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    const claudeCommands = claudeSettings.hooks.SessionStart.flatMap(g => g.hooks.map(h => h.command));
    assert.equal(claudeCommands.filter(command => command === newHook).length, 1);
    assert.equal(claudeCommands.filter(command => command === oldHook).length, 0);
    assert.equal(claudeCommands.filter(command => command === "echo claude foreign").length, 1);
    const claudeMcp = JSON.parse(read(join(ws.home, ".claude.json")));
    assert.deepEqual(claudeMcp.mcpServers["agent-hub"].args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(claudeMcp.mcpServers["agent-hub"].env.AGENT_HUB_PROJECTS_DIR, "C:/claude-projects");
    const agyHooks = JSON.parse(read(join(ws.home, ".gemini", "config", "hooks.json")));
    assert.equal(agyHooks.other, 1);
    assert.equal(agyHooks["agent-hub-skills"].SessionStart[0].command, newHook);
    assert.equal(agyHooks["agent-hub-skills"].PreInvocation[0].command, newHook);
    const agyMcp = JSON.parse(read(join(ws.home, ".gemini", "config", "mcp_config.json")));
    assert.deepEqual(agyMcp.mcpServers["agent-hub"].args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(agyMcp.mcpServers["agent-hub"].env.AGENT_HUB_PROJECTS_DIR, "C:/agy-projects");
    const desktop = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert.equal(desktop.split("# agent-hub:skills").length - 1, 1);
    assert(desktop.includes(JSON.stringify(pathToFileURL(join(ws.root, "dsh", "skills.js")).href)));
    assert(!desktop.includes(oldRoot.replaceAll("\\", "/")));
    const desktopMcp = parseDocument(desktop).toJS()
      .flatMap(item => item.insert ?? []).find(entry => entry.id === "mcp-agent-hub");
    assert.deepEqual(desktopMcp.config.args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(desktopMcp.config.env.AGENT_HUB_PROJECTS_DIR, "C:/dsh-projects");

    const editsBefore = ws.edits.length;
    await planHarnesses(options);
    const second = snapshot(ws.dir);
    assert.deepEqual(second, first, "second install changes no files");
    assert(ws.edits.slice(editsBefore).every(entry => entry.changed === false));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("skillsOnly installs only instructions and lifecycle registrations", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const beforeMcp = {
      codex: read(join(ws.home, ".codex", "config.toml")),
      claude: read(join(ws.home, ".claude.json")),
      agy: read(join(ws.home, ".gemini", "config", "mcp_config.json")),
    };
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node", skillsOnly: true,
      pointer, edit: ws.edit, report: ws.report,
    });
    assert.equal(read(join(ws.home, ".codex", "config.toml")), beforeMcp.codex);
    assert.equal(read(join(ws.home, ".claude.json")), beforeMcp.claude);
    assert.equal(read(join(ws.home, ".gemini", "config", "mcp_config.json")), beforeMcp.agy);
    const desktop = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(desktop.includes("agent-hub-skills"));
    assert(!desktop.includes("mcp-agent-hub"));
    for (const dir of [".codex", ".claude", ".gemini", ".dsh"]) assert(existsSync(join(ws.home, dir)));
    assert(JSON.parse(read(join(ws.home, ".codex", "hooks.json"))).hooks.SessionStart.length >= 2);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("uninstall removes only identified managed entries and restores empty profile list", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const options = {
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    };
    await planHarnesses(options);
    // Add unrelated user data after install to verify removal never touches it.
    write(join(ws.home, ".dsh", "profiles", "desktop", "extra.txt"), "keep me");
    await planHarnesses({ ...options, uninstall: true });

    for (const [dir, file, heading] of [
      [".codex", "AGENTS.md", "# My Codex rules"],
      [".claude", "CLAUDE.md", "# My Claude rules"],
      [".gemini", "GEMINI.md", "# My Gemini rules"],
      [".dsh", "AGENTS.md", "# My DeepSeek rules"],
    ]) {
      const text = read(join(ws.home, dir, file));
      assert(text.includes(heading));
      assert(!text.includes("agent-hub:skills"));
    }
    const codexHooks = JSON.parse(read(join(ws.home, ".codex", "hooks.json")));
    assert.equal(codexHooks.model, "keep");
    assert.equal(codexHooks.hooks.Stop[0].hooks[0].command, "echo other");
    assert.equal(codexHooks.hooks.SessionStart.length, 1);
    assert.equal(codexHooks.hooks.SessionStart[0].hooks[0].command, "echo foreign");
    const claudeSettings = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    assert.deepEqual(claudeSettings, { theme: "dark" });
    const agyHooks = JSON.parse(read(join(ws.home, ".gemini", "config", "hooks.json")));
    assert.deepEqual(agyHooks, { other: 1 });

    const codexTomlText = read(join(ws.home, ".codex", "config.toml"));
    assert(!codexTomlText.includes("mcp_servers.agent-hub"));
    assert.equal(parseToml(codexTomlText).other.value, "keep me");
    assert(codexTomlText.includes('value = "keep me"  # alignment'));
    const claudeJson = JSON.parse(read(join(ws.home, ".claude.json")));
    assert(claudeJson.mcpServers.other);
    assert(!("agent-hub" in claudeJson.mcpServers));
    const agyMcp = JSON.parse(read(join(ws.home, ".gemini", "config", "mcp_config.json")));
    assert(agyMcp.mcpServers.other);
    assert(!("agent-hub" in agyMcp.mcpServers));

    const desktop = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(!desktop.includes("agent-hub-skills"));
    assert(!desktop.includes("mcp-agent-hub"));
    assert(desktop.includes("# fresh profile comments"));
    assert(desktop.includes("[]"));
    assert.equal(parseDocument(desktop).toJS().length, 0);
    const headless = read(join(ws.home, ".dsh", "profiles", "headless", "cordis.patch.yml"));
    assert(headless.includes("# keep this headless comment"));
    assert(headless.includes("- id: credentials\n  disabled: false"));
    assert(!headless.includes("agent-hub"));
    const acp = read(join(ws.home, ".dsh", "profiles", "acp", "cordis.patch.yml"));
    assert(acp.includes("other-plugin"));
    assert.equal(read(join(ws.home, ".dsh", "profiles", "desktop", "extra.txt")), "keep me");
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("preserves foreign registrations and custom projects dir without claiming them", async () => {
  const ws = makeWorkspace();
  try {
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "config.toml"), [
      "[mcp_servers.agent-hub]",
      'command = "python"',
      'args = ["foreign.py"]',
      "",
    ].join("\n"));
    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    write(join(ws.home, ".claude", "settings.json"), "{}\n");
    write(join(ws.home, ".claude.json"), JSON.stringify({
      mcpServers: { "agent-hub": { command: "python", args: ["foreign.py"] }, keep: { command: "x" } },
    }, null, 2) + "\n");
    write(join(ws.home, ".gemini", "GEMINI.md"), "# agy\n");
    write(join(ws.home, ".gemini", "config", "hooks.json"), "{}\n");
    write(join(ws.home, ".gemini", "config", "mcp_config.json"), JSON.stringify({
      mcpServers: { "agent-hub": { command: "python", args: ["foreign.py"] }, keep: { command: "x" } },
    }, null, 2) + "\n");
    write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
    write(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), [
      "- insert:",
      "    - id: mcp-agent-hub",
      "      name: \"@example/foreign\"",
      "      config:",
      "        serverName: agent-hub",
      "",
    ].join("\n"));
    const untouched = {
      codex: read(join(ws.home, ".codex", "config.toml")),
      claude: read(join(ws.home, ".claude.json")),
      agy: read(join(ws.home, ".gemini", "config", "mcp_config.json")),
      dsh: read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml")),
    };
    const options = {
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    };
    await planHarnesses(options);
    assert.equal(read(join(ws.home, ".codex", "config.toml")), untouched.codex);
    assert.equal(read(join(ws.home, ".claude.json")), untouched.claude);
    assert.equal(read(join(ws.home, ".gemini", "config", "mcp_config.json")), untouched.agy);
    const desktopAfterInstall = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(desktopAfterInstall.includes("@example/foreign"));
    assert(!desktopAfterInstall.includes("id: mcp-agent-hub\n      name: \"@deepseek-ai/dsh-mcp-client\""));
    assert(ws.reports.some(item => /skipped MCP/.test(item.message)));

    await planHarnesses({ ...options, uninstall: true });
    assert.equal(read(join(ws.home, ".codex", "config.toml")), untouched.codex);
    assert.equal(read(join(ws.home, ".claude.json")), untouched.claude);
    assert.equal(read(join(ws.home, ".gemini", "config", "mcp_config.json")), untouched.agy);
    const desktopAfterUninstall = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(desktopAfterUninstall.includes("@example/foreign"));
    assert(!desktopAfterUninstall.includes("mcp-agent-hub\n      name: \"@deepseek-ai/dsh-mcp-client\""));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("preserves custom projects dir in existing managed registrations when omitted", async () => {
  const ws = makeWorkspace();
  try {
    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    write(join(ws.home, ".claude", "settings.json"), "{}\n");
    write(join(ws.home, ".claude.json"), JSON.stringify({
      mcpServers: {
        "agent-hub": {
          command: "node",
          args: [join(ws.root, "src", "server.js").replaceAll("\\", "/")],
          env: { AGENT_HUB_CALLER: "claude", AGENT_HUB_PROJECTS_DIR: "C:/custom/projects" },
        },
      },
    }, null, 2) + "\n");
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "claude",
    });
    const claudeJson = JSON.parse(read(join(ws.home, ".claude.json")));
    assert.equal(claudeJson.mcpServers["agent-hub"].env.AGENT_HUB_PROJECTS_DIR, "C:/custom/projects");
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("merges unknown MCP fields and keeps only existing DeepSeek profiles", async () => {
  const ws = makeWorkspace();
  try {
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "hooks.json"), "{}\n");
    write(join(ws.home, ".codex", "config.toml"), [
      "# top comment",
      "[mcp_servers.agent-hub]",
      'command = "old-node"',
      `args = ["${join(ws.dir, "old", "src", "server.js").replaceAll("\\", "/")}"]`,
      'env = { AGENT_HUB_CALLER = "codex", AGENT_HUB_PROJECTS_DIR = "C:/custom/codex" }',
      'env_vars = ["EXTRA_VAR", "AGENT_HUB_DEPTH"]',
      "tool_timeout_sec = 900",
      "startup_timeout_sec = 12",
      "",
      "# keep next table comment",
      "[other]",
      'x = "keep"',
      "",
    ].join("\n"));
    write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
    write(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), [
      "# unrelated header comment",
      "- id: credentials",
      "  disabled: false",
      "",
      "- insert:",
      "    - id: keep-plugin",
      "      name: \"@example/keep\"",
      "    - id: mcp-agent-hub",
      "      name: \"@deepseek-ai/dsh-mcp-client\"",
      "      disabled: true",
      "      config:",
      "        serverName: agent-hub",
      "        transport: stdio",
      "        command: old-node",
      "        args: [\"C:/old/src/server.js\"]",
      "        customFlag: keep",
      "        env:",
      "          AGENT_HUB_CALLER: deepseek",
      "          AGENT_HUB_PROJECTS_DIR: \"C:/custom/dsh\"",
      "",
    ].join("\n"));
    const results = await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    });
    const deepseek = results.find(r => r.id === "deepseek");
    assert.equal(deepseek.installed, true);
    assert(!existsSync(join(ws.home, ".dsh", "profiles", "headless", "cordis.patch.yml")));
    assert(!existsSync(join(ws.home, ".dsh", "profiles", "acp", "cordis.patch.yml")));
    assert(ws.reports.some(r => r.id === "deepseek" && /profile headless/.test(r.message)));
    assert(ws.reports.some(r => r.id === "deepseek" && /profile acp/.test(r.message)));

    const codexText = read(join(ws.home, ".codex", "config.toml"));
    assert(codexText.includes("# top comment"));
    assert(codexText.includes("# keep next table comment"));
    const codex = parseToml(codexText);
    assert.equal(codex.other.x, "keep");
    const codexEntry = codex.mcp_servers["agent-hub"];
    assert.equal(codexEntry.startup_timeout_sec, 12);
    assert.equal(codexEntry.env.AGENT_HUB_PROJECTS_DIR, "C:/custom/codex");
    assert(codexEntry.env_vars.includes("EXTRA_VAR"));
    assert.equal(codexEntry.env.AGENT_HUB_PROJECTS_DIR, "C:/custom/codex");

    const desktop = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(desktop.includes("# unrelated header comment"));
    assert(desktop.includes("- id: credentials\n  disabled: false"));
    assert(desktop.includes("id: keep-plugin"));
    assert(desktop.includes('name: "@example/keep"'));
    const doc = parseDocument(desktop);
    assert.equal(doc.errors.length, 0);
    const value = doc.toJS();
    const entry = value.flatMap(item => item.insert ?? []).find(e => e.id === "mcp-agent-hub");
    assert.equal(entry.disabled, true);
    assert.equal(entry.config.customFlag, "keep");
    assert.equal(entry.config.env.AGENT_HUB_PROJECTS_DIR, "C:/custom/dsh");
    assert.equal(entry.config.command, "node");
    assert.equal(value.flatMap(item => item.insert ?? []).filter(e => e.id === "mcp-agent-hub").length, 1);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("detects env overrides and skips uninstalled harnesses with reports", async () => {
  const ws = makeWorkspace();
  try {
    const codexHome = join(ws.dir, "custom codex");
    const claudeDir = join(ws.dir, "custom claude");
    const dshHome = join(ws.dir, "custom dsh");
    write(join(codexHome, "AGENTS.md"), "# codex custom\n");
    write(join(claudeDir, "CLAUDE.md"), "# claude custom\n");
    write(join(dshHome, "AGENTS.md"), "# dsh custom\n");
    const env = { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, DSH_HOME: dshHome };
    const results = await planHarnesses({
      home: ws.home, env, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    });
    const byId = Object.fromEntries(results.map(r => [r.id, r]));
    assert.equal(byId.codex.installed, true);
    assert.equal(byId.claude.installed, true);
    assert.equal(byId.antigravity.installed, false);
    assert.equal(byId.deepseek.installed, true);
    assert(read(join(codexHome, "AGENTS.md")).includes(pointer.trimEnd()));
    assert(read(join(claudeDir, "CLAUDE.md")).includes(pointer.trimEnd()));
    assert(read(join(dshHome, "AGENTS.md")).includes(pointer.trimEnd()));
    const customClaudeJson = JSON.parse(read(join(claudeDir, ".claude.json")));
    assert.equal(customClaudeJson.mcpServers["agent-hub"].env.AGENT_HUB_CALLER, "claude");
    assert(!existsSync(join(ws.home, ".claude.json")));
    assert(!existsSync(join(ws.home, ".claude")));
    assert(ws.reports.some(item => item.id === "antigravity" && /skipped/.test(item.message)));
    assert(!existsSync(join(ws.home, ".codex", "AGENTS.md")));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("only filters harnesses and input validation fails closed", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const results = await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].id, "codex");
    assert(ws.edits.every(entry => entry.id === "codex"));
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, only: "missing",
    }), /Unknown harness/);
    await assert.rejects(planHarnesses({
      home: "relative", env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit,
    }), /home must be an absolute path/);
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "",
      pointer, edit: ws.edit,
    }), /nodeCommand/);
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, projectsDir: "relative", nodeCommand: "node",
      pointer, edit: ws.edit,
    }), /projectsDir/);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("invalid formats and malformed markers fail closed without leaking values", async () => {
  const cases = [
    {
      name: "json hooks",
      setup: ws => { write(join(ws.home, ".codex", "AGENTS.md"), "# x\n"); write(join(ws.home, ".codex", "hooks.json"), "{bad secret-token-xyz"); },
      id: "codex",
    },
    {
      name: "toml",
      setup: ws => { write(join(ws.home, ".codex", "AGENTS.md"), "# x\n"); write(join(ws.home, ".codex", "config.toml"), 'bad = "secret-token-xyz'); },
      id: "codex",
    },
    {
      name: "yaml",
      setup: ws => {
        write(join(ws.home, ".dsh", "AGENTS.md"), "# x\n");
        write(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), "- [bad secret-token-xyz\n");
      },
      id: "deepseek",
    },
    {
      name: "markers",
      setup: ws => { write(join(ws.home, ".codex", "AGENTS.md"), "<!-- agent-hub:skills -->\nno end\n"); },
      id: "codex",
    },
  ];
  for (const item of cases) {
    const ws = makeWorkspace();
    try {
      item.setup(ws);
      let error;
      try {
        await planHarnesses({
          home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
          pointer, edit: ws.edit, report: ws.report, only: item.id,
        });
      } catch (caught) {
        error = caught;
      }
      assert(error, `${item.name} fails closed`);
      assert(!String(error.message).includes("secret-token-xyz"), "errors omit private values");
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  }
});

test("reconciles Codex MCP sub-tables, approvals and noncontiguous layout", async () => {
  const ws = makeWorkspace();
  try {
    const oldRoot = join(ws.dir, "old hub");
    const projectsDir = join(ws.dir, "projects");
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex rules\n");
    write(join(ws.home, ".codex", "hooks.json"), "{}\n");
    const configPath = join(ws.home, ".codex", "config.toml");
    write(configPath, [
      "# top comment",
      "[mcp_servers.agent-hub]",
      'command = "old-node"',
      `args = ["${oldRoot.replaceAll("\\", "/")}/src/server.js"]`,
      'env_vars = ["EXTRA_VAR", "AGENT_HUB_DEPTH"]',
      "tool_timeout_sec = 60",
      "startup_timeout_sec = 12",
      'approval_mode = "on-request"',
      "# keep base comment",
      "[mcp_servers.agent-hub.env]",
      'AGENT_HUB_CALLER = "codex"',
      'AGENT_HUB_PROJECTS_DIR = "C:/custom/codex"',
      'CUSTOM_ENV = "keep-env" # custom env comment',
      "[other]",
      "x = 1 # other alignment",
      "[mcp_servers.agent-hub.tools.ask_panel]",
      'approval_mode = "approve"',
      "enabled = true",
      "[other2]",
      'y = "keep # literal" # trailing comment',
      "[mcp_servers.agent-hub.tools.write]",
      'approval_mode = "never"',
      'custom = "keep-tool"',
      "",
    ].join("\n"));
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, projectsDir, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    });
    const text = read(configPath);
    const codex = parseToml(text);
    assert.equal(codex.other.x, 1);
    assert.equal(codex.other2.y, "keep # literal");
    const entry = codex.mcp_servers["agent-hub"];
    assert.equal(entry.command, "node");
    assert.deepEqual(entry.args, [ws.root.replaceAll("\\", "/") + "/src/server.js"]);
    assert.equal(entry.startup_timeout_sec, 12);
    assert.equal(entry.approval_mode, "on-request");
    assert.equal(entry.env.AGENT_HUB_CALLER, "codex");
    assert.equal(entry.env.AGENT_HUB_PROJECTS_DIR, projectsDir);
    assert.equal(entry.env.CUSTOM_ENV, "keep-env");
    assert(entry.env_vars.includes("EXTRA_VAR"));
    for (const name of [
      "AGENT_HUB_DEPTH", "AGENT_HUB_SCOPE", "AGENT_HUB_PARENT_CALL", "AGENT_HUB_READ_ONLY",
      "AGENT_HUB_EDIT_TOKEN", "AGENT_HUB_WORKSPACE_ROOT", "AGENT_HUB_STATE_DIR", "AGENT_HUB_CONFIG",
      "AGENT_HUB_SUB_HELPER",
    ]) {
      assert(entry.env_vars.includes(name), `keeps required env var ${name}`);
    }
    assert.equal(entry.tools.ask_panel.approval_mode, "approve");
    assert.equal(entry.tools.ask_panel.enabled, true);
    assert.equal(entry.tools.write.approval_mode, "never");
    assert.equal(entry.tools.write.custom, "keep-tool");
    assert(text.includes("# top comment"));
    assert(text.includes("# keep base comment"));
    assert(text.includes("CUSTOM_ENV = \"keep-env\" # custom env comment"));
    assert(text.includes("x = 1 # other alignment"));
    assert(text.includes('y = "keep # literal" # trailing comment'));
    assert.equal(text.match(/^\[mcp_servers\.agent-hub\]$/gm)?.length, 1);
    assert.equal(text.match(/^\[mcp_servers\.agent-hub\.env\]$/gm)?.length, 1);
    assert.equal(text.match(/^\[mcp_servers\.agent-hub\.tools\.ask_panel\]$/gm)?.length, 1);
    assert.equal(text.match(/^\[mcp_servers\.agent-hub\.tools\.write\]$/gm)?.length, 1);

    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, projectsDir, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex", uninstall: true,
    });
    const removed = read(configPath);
    const after = parseToml(removed);
    assert(!after.mcp_servers || !Object.hasOwn(after.mcp_servers, "agent-hub"));
    assert(!removed.includes("mcp_servers.agent-hub"));
    assert.equal(after.other.x, 1);
    assert.equal(after.other2.y, "keep # literal");
    assert(removed.includes("# top comment"));
    assert(removed.includes("# keep base comment"));
    assert(removed.includes("x = 1 # other alignment"));
    assert(removed.includes('y = "keep # literal" # trailing comment'));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("does not rewrite semantically equivalent Codex TOML", async () => {
  const ws = makeWorkspace();
  try {
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "hooks.json"), "{}\n");
    const configPath = join(ws.home, ".codex", "config.toml");
    const server = ws.root.replaceAll("\\", "/") + "/src/server.js";
    const envVars = [
      "EXTRA_VAR", "AGENT_HUB_STATE_DIR", "AGENT_HUB_DEPTH", "AGENT_HUB_SCOPE",
      "AGENT_HUB_PARENT_CALL", "AGENT_HUB_READ_ONLY", "AGENT_HUB_EDIT_TOKEN",
      "AGENT_HUB_WORKSPACE_ROOT", "AGENT_HUB_CONFIG", "AGENT_HUB_SUB_HELPER",
    ];
    const original = [
      "# equivalent formatting",
      "[mcp_servers.agent-hub]",
      '"command" = "node"  # aligned',
      "args = [",
      `  "${server}",`,
      "]",
      'env = { AGENT_HUB_PROJECTS_DIR = "C:/custom/codex", AGENT_HUB_CALLER = "codex" }',
      `env_vars = [${envVars.map(value => JSON.stringify(value)).join(", ")}]`,
      "tool_timeout_sec = 900",
      "startup_timeout_sec = 12",
      "[other]",
      "x = 1",
      "",
    ].join("\n");
    write(configPath, original);
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    });
    assert.equal(read(configPath), original);
    assert(ws.edits.filter(entry => entry.path === configPath).every(entry => entry.changed === false));

    const subtableEquivalent = [
      "# subtable equivalent formatting",
      "[mcp_servers.agent-hub]",
      "command = 'node'",
      `args = ['${server}']`,
      `env_vars = [${envVars.map(value => `'${value}'`).join(", ")}]`,
      "tool_timeout_sec = 900",
      "startup_timeout_sec = 12",
      "[mcp_servers.agent-hub.env]",
      'AGENT_HUB_CALLER = "codex"',
      'AGENT_HUB_PROJECTS_DIR = "C:/custom/codex"',
      "[mcp_servers.agent-hub.tools.ask_panel]",
      'approval_mode = "approve"',
      "[other]",
      "x = 1",
      "",
    ].join("\n");
    write(configPath, subtableEquivalent);
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    });
    assert.equal(read(configPath), subtableEquivalent);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("does not rewrite semantically equal DeepSeek desktop YAML", async () => {
  const ws = makeWorkspace();
  try {
    const desktopPath = join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    const pluginUrl = pathToFileURL(join(ws.root, "dsh", "skills.js")).href;
    const server = ws.root.replaceAll("\\", "/") + "/src/server.js";
    const projectsDir = process.platform === "win32" ? "C:/projects" : "/projects";
    const original = [
      "# unrelated comment",
      "# agent-hub:skills",
      "- insert:",
      "    - id: agent-hub-skills",
      `      name: '${pluginUrl}'   # equivalent quoting`,
      "# /agent-hub:skills",
      "- insert:",
      "    - id: mcp-agent-hub",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      disabled: false",
      "      config:",
      "        toolCallTimeoutMs: 900000",
      "        env:",
      `          AGENT_HUB_PROJECTS_DIR: "${projectsDir}"`,
      "          AGENT_HUB_CALLER: deepseek",
      `        args: ["${server}"]`,
      "        command: node",
      "        transport: stdio",
      "        serverName: agent-hub",
      "        customFlag: keep",
      "# trailing comment",
      "",
    ].join("\n");
    write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
    write(desktopPath, original);
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, projectsDir, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "deepseek",
    });
    assert.equal(read(desktopPath), original);
    assert(ws.edits.filter(entry => entry.path === desktopPath).every(entry => entry.changed === false));
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "deepseek",
    });
    assert.equal(read(desktopPath), original);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

for (const eol of ["\n", "\r\n"]) {
  test(`keeps entries the DeepSeek app saved inside our block (${eol === "\n" ? "LF" : "CRLF"})`, async () => {
    const ws = makeWorkspace();
    try {
      const desktopPath = join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
      const pluginUrl = pathToFileURL(join(ws.root, "dsh", "skills.js")).href;
      const provider = [
        "# my provider",
        "- id: llm-pi-ai",
        '  name: "@deepseek-ai/dsh-llm-pi-ai"',
        "  config:",
        "    providers:",
        "      my-provider:",
        "        apiKeyEnv: MY_KEY   # only the name of the variable",
        "        models:",
        "          - id: some-model",
      ];
      const own = ["# agent-hub:skills", "- insert:", "    - id: agent-hub-skills", `      name: "${pluginUrl}"`];
      write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
      write(desktopPath, ["# top", "- id: first", "", ...own, ...provider, "", "# /agent-hub:skills", ""].join(eol));
      const plan = options => planHarnesses({
        home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
        pointer, edit: ws.edit, report: ws.report, only: "deepseek", ...options,
      });

      await plan();
      const installed = read(desktopPath);
      assert(installed.includes([...own, "# /agent-hub:skills", ...provider].join(eol)));
      assert.equal(installed.split("# /agent-hub:skills").length - 1, 1);
      assert.equal(installed.replaceAll("\r\n", "").includes("\r"), false);
      if (eol === "\r\n") assert.equal(/[^\r]\n/.test(installed.slice(0, installed.indexOf("some-model"))), false);

      await plan();
      assert.equal(read(desktopPath), installed, "a second run changes nothing");

      await plan({ uninstall: true });
      const removed = read(desktopPath);
      assert(removed.includes(provider.join(eol)) && removed.includes("- id: first"));
      assert(!removed.includes("agent-hub"));
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  });
}

test("moves saved DeepSeek entries out of our block exactly as they were", async () => {
  const ws = makeWorkspace();
  try {
    const desktopPath = join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    const own = ["# agent-hub:skills", "- insert:", "    - id: agent-hub-skills", "      name: file:///old/dsh/skills.js"];
    const end = "# /agent-hub:skills";
    const saved = [
      ["      # an indented comment", "- id: someone-else"],
      ["- id: someone-else", "  prompt: |+", "    hello   ", "", ""],
      ["- id: someone-else", "  prompt: |", "    # /agent-hub is only text here", "# last comment"],
    ];
    write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
    const run = async (lines, uninstall) => {
      write(desktopPath, lines.join("\n"));
      await planHarnesses({
        home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
        pointer, edit: ws.edit, report: ws.report, only: "deepseek", uninstall,
      });
      return read(desktopPath);
    };
    for (const lines of saved) {
      const rest = lines.join("\n") + "\n";
      assert((await run([...own, ...lines, end, ""], false)).includes(`${end}\n${rest}`));
      assert.equal(await run([...own, ...lines, end, ""], true), rest);
      assert.equal(await run([...own, ...lines, end], true), rest, "no newline at the end of the file");
    }

    const twice = [...own, ...own.slice(1), end, ""];
    assert.equal((await run(twice, false)).split("id: agent-hub-skills").length - 1, 1);
    assert(!(await run(twice, true)).includes("agent-hub-skills"));
    const tagged = ["%TAG !u! tag:yaml.org,2002:", "---", ...own.slice(0, 3), '      name: !u!str "file:///old/dsh/skills.js"', end, ""];
    assert((await run(tagged, false)).includes("- id: agent-hub-skills"));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("still refuses a DeepSeek block whose own entry is mixed with another one", async () => {
  const ws = makeWorkspace();
  try {
    const desktopPath = join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    const ownLines = ["- insert:", "    - id: agent-hub-skills", "      name: file:///old/dsh/skills.js"];
    const layouts = [
      ["- id: someone-else", ...ownLines],
      [...ownLines, "    - id: someone-else", "      name: other"],
      ["- insert: []", "- id: someone-else"],
      ["- insert:", "    - id: &own agent-hub-skills", ownLines[2], "- id: someone-else", "  ref: *own"],
      [...ownLines, "- id: someone-else", "# /agent-hub:skills (note)", "- id: third"],
    ];
    write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
    for (const lines of layouts) {
      const original = ["# agent-hub:skills", ...lines, "# /agent-hub:skills", ""].join("\n");
      write(desktopPath, original);
      await assert.rejects(planHarnesses({
        home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
        pointer, edit: ws.edit, report: ws.report, only: "deepseek",
      }), /Refusing to change unrelated YAML entries|Malformed managed block/);
      assert.equal(read(desktopPath), original);
    }
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("preserves foreign MCP server.js registrations and foreign Antigravity hook groups", async () => {
  const ws = makeWorkspace();
  try {
    const foreignServer = "/other/project/src/server.js";
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "hooks.json"), "{}\n");
    const codexPath = join(ws.home, ".codex", "config.toml");
    const codexOriginal = [
      "[mcp_servers.agent-hub]",
      'command = "node"',
      `args = ["${foreignServer}"]`,
      'env = { FOO = "bar" }',
      "tool_timeout_sec = 900",
      "",
    ].join("\n");
    write(codexPath, codexOriginal);

    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    write(join(ws.home, ".claude", "settings.json"), "{}\n");
    const claudePath = join(ws.home, ".claude.json");
    const claudeOriginal = JSON.stringify({
      other: true,
      mcpServers: {
        other: { command: "x", args: [] },
        "agent-hub": { command: "node", args: [foreignServer], env: { FOO: "bar" } },
      },
    }, null, 2) + "\n";
    write(claudePath, claudeOriginal);

    write(join(ws.home, ".gemini", "GEMINI.md"), "# gemini\n");
    const agyHooksPath = join(ws.home, ".gemini", "config", "hooks.json");
    const agyHooksOriginal = JSON.stringify({
      other: 1,
      "agent-hub-skills": {
        SessionStart: [{ hooks: [{ type: "command", command: "echo foreign group" }] }],
      },
    }, null, 2) + "\n";
    write(agyHooksPath, agyHooksOriginal);
    const agyMcpPath = join(ws.home, ".gemini", "config", "mcp_config.json");
    const agyMcpOriginal = JSON.stringify({
      mcpServers: {
        other: { command: "x", args: [] },
        "agent-hub": { command: "node", args: [foreignServer], env: { FOO: "bar" } },
      },
    }, null, 2) + "\n";
    write(agyMcpPath, agyMcpOriginal);

    write(join(ws.home, ".dsh", "AGENTS.md"), "# dsh\n");
    const desktopPath = join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    write(desktopPath, [
      "- insert:",
      "    - id: mcp-agent-hub",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      "        serverName: agent-hub",
      "        transport: stdio",
      "        command: node",
      `        args: ["${foreignServer}"]`,
      "        env:",
      '          FOO: bar',
      "        toolCallTimeoutMs: 900000",
      "",
    ].join("\n"));
    const options = {
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
    };
    await planHarnesses(options);
    assert.equal(read(codexPath), codexOriginal);
    assert.equal(read(claudePath), claudeOriginal);
    assert.equal(read(agyMcpPath), agyMcpOriginal);
    assert.equal(read(agyHooksPath), agyHooksOriginal);
    assert(ws.reports.some(item => item.id === "codex" && /skipped MCP/.test(item.message)));
    assert(ws.reports.some(item => item.id === "claude" && /skipped MCP/.test(item.message)));
    assert(ws.reports.some(item => item.id === "antigravity" && /skipped MCP/.test(item.message)));
    assert(ws.reports.some(item => item.id === "antigravity" && /skipped Antigravity hooks/.test(item.message)));
    assert(ws.reports.some(item => item.id === "deepseek" && /skipped MCP/.test(item.message)));
    const desktopAfterInstall = parseDocument(read(desktopPath)).toJS();
    assert.equal(desktopAfterInstall.flatMap(item => item.insert ?? [])
      .filter(entry => entry.id === "mcp-agent-hub").length, 1);

    await planHarnesses({ ...options, uninstall: true });
    assert.equal(read(codexPath), codexOriginal);
    assert.equal(read(claudePath), claudeOriginal);
    assert.equal(read(agyMcpPath), agyMcpOriginal);
    assert.equal(read(agyHooksPath), agyHooksOriginal);
    const desktopAfterUninstall = parseDocument(read(desktopPath)).toJS();
    assert.equal(desktopAfterUninstall.flatMap(item => item.insert ?? [])
      .filter(entry => entry.id === "mcp-agent-hub").length, 1);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("reconciles hooks without inheriting restricted matchers and preserves unrelated hooks", async () => {
  const ws = makeWorkspace();
  try {
    const oldHook = `node "${ws.root.replaceAll("\\", "/")}/bin/skill-hook.js"`;
    const unrelated = `node "/other/tool/bin/skill-hook.js"`;
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "config.toml"), "# codex config\n");
    const hooksPath = join(ws.home, ".codex", "hooks.json");
    write(hooksPath, JSON.stringify({
      model: "keep",
      hooks: {
        SessionStart: [
          {
            matcher: "restricted",
            hooks: [{ type: "command", command: oldHook, timeout: 10 }],
          },
          {
            matcher: "user",
            hooks: [
              { type: "command", command: "echo foreign" },
              { type: "command", command: oldHook, timeout: 10 },
              { type: "command", command: unrelated },
            ],
          },
        ],
      },
    }, null, 2) + "\n");
    const options = {
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    };
    await planHarnesses(options);
    const newHook = expectedHook(ws.root);
    const installed = JSON.parse(read(hooksPath));
    assert.equal(installed.model, "keep");
    const groups = installed.hooks.SessionStart;
    const managedGroup = groups.find(group => group.hooks.some(handler => handler.command === newHook));
    assert(managedGroup);
    assert.equal(Object.hasOwn(managedGroup, "matcher"), false);
    const foreignGroup = groups.find(group => group.hooks.some(handler => handler.command === "echo foreign"));
    assert.equal(foreignGroup.matcher, "user");
    assert(foreignGroup.hooks.some(handler => handler.command === unrelated));
    assert.equal(groups.flatMap(group => group.hooks).filter(handler => handler.command === oldHook).length, 0);
    assert.equal(groups.flatMap(group => group.hooks).filter(handler => handler.command === newHook).length, 1);

    await planHarnesses({ ...options, uninstall: true });
    const removed = JSON.parse(read(hooksPath));
    const commands = removed.hooks.SessionStart.flatMap(group => group.hooks.map(handler => handler.command));
    assert(commands.includes("echo foreign"));
    assert(commands.includes(unrelated));
    assert(!commands.some(command => command.includes("agent-hub-managed")));
    assert.equal(removed.hooks.SessionStart.find(group =>
      group.hooks.some(handler => handler.command === "echo foreign")).matcher, "user");
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("recognizes moved hooks from the managed marker without old MCP state", async () => {
  const ws = makeWorkspace();
  try {
    const oldRoot = join(ws.dir, "moved-away");
    const oldMarked = expectedHook(oldRoot);
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "config.toml"), "# config\n");
    const hooksPath = join(ws.home, ".codex", "hooks.json");
    write(hooksPath, JSON.stringify({
      hooks: {
        SessionStart: [{
          matcher: "restricted",
          hooks: [{ type: "command", command: oldMarked, timeout: 10 }],
        }],
      },
    }, null, 2) + "\n");
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    });
    const hooks = JSON.parse(read(hooksPath));
    const commands = hooks.hooks.SessionStart.flatMap(group => group.hooks.map(handler => handler.command));
    assert.deepEqual(commands, [expectedHook(ws.root)]);
    assert.equal(Object.hasOwn(hooks.hooks.SessionStart[0], "matcher"), false);

    // The right command under a matcher would not run for every session either.
    hooks.hooks.SessionStart[0].matcher = "restricted";
    hooks.hooks.Stop[0].matcher = "restricted";
    const toolMatcher = hooks.hooks.PostToolUse[0].matcher;
    hooks.hooks.PostToolUse[0].matcher = "restricted";
    write(hooksPath, JSON.stringify(hooks, null, 2) + "\n");
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    });
    const repaired = JSON.parse(read(hooksPath)).hooks;
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      assert.equal(repaired[event].length, 1, event);
      assert.equal(Object.hasOwn(repaired[event][0], "matcher"), false, event);
    }
    assert.equal(repaired.PostToolUse.length, 1);
    assert.equal(repaired.PostToolUse[0].matcher, toolMatcher);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("honors nodeCommand and quotes hook paths with spaces and metacharacters", async () => {
  const ws = makeWorkspace();
  try {
    const customRoot = join(ws.dir, "hub & co (test)");
    mkdirSync(join(customRoot, "bin"), { recursive: true });
    mkdirSync(join(customRoot, "src"), { recursive: true });
    mkdirSync(join(customRoot, "dsh"), { recursive: true });
    writeFileSync(join(customRoot, "bin", "skill-hook.js"), "");
    writeFileSync(join(customRoot, "src", "server.js"), "");
    writeFileSync(join(customRoot, "dsh", "skills.js"), "");
    writeFileSync(join(customRoot, "dsh", "helper-skills.js"), "");
    const nodeCommand = join(ws.dir, "Program Files", "node 24",
      process.platform === "win32" ? "node.exe" : "node");
    write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
    write(join(ws.home, ".codex", "hooks.json"), "{}\n");
    write(join(ws.home, ".codex", "config.toml"), "# codex config\n");
    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    write(join(ws.home, ".claude", "settings.json"), "{}\n");
    write(join(ws.home, ".gemini", "GEMINI.md"), "# gemini\n");
    write(join(ws.home, ".gemini", "config", "hooks.json"), "{}\n");
    await planHarnesses({
      home: ws.home, env: {}, root: customRoot, nodeCommand,
      pointer, edit: ws.edit, report: ws.report,
    });
    const fallback = process.platform === "win32";
    const codex = JSON.parse(read(join(ws.home, ".codex", "hooks.json")));
    const expectedLine = codex.hooks.SessionStart.flatMap(g => g.hooks)[0].command;
    assert.equal(fallback ? encodedText(expectedLine) : expectedLine, fallback
      ? `& '${nodeCommand}' '${customRoot.replaceAll("\\", "/")}/bin/skill-hook.js' --agent-hub-managed; exit $LASTEXITCODE`
      : expectedHook(customRoot, nodeCommand));
    const claude = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    assert.deepEqual(
      claude.hooks.SessionStart[0].hooks[0],
      fallback
        ? expectedFallbackHandler(customRoot, nodeCommand, "claude")
        : { type: "command", command: expectedHook(customRoot, nodeCommand), timeout: 10 },
    );
    assert.equal(JSON.parse(read(join(ws.home, ".claude.json"))).mcpServers["agent-hub"].command, nodeCommand);
    const agy = JSON.parse(read(join(ws.home, ".gemini", "config", "hooks.json")));
    assert.equal(agy["agent-hub-skills"].SessionStart[0].command, expectedLine);
    assert.equal(agy["agent-hub-skills"].PreInvocation[0].command, expectedLine);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("rejects unsafe hook paths before modifying configuration", async () => {
  const ws = makeWorkspace();
  try {
    write(join(ws.home, ".codex", "AGENTS.md"), "# safe\n");
    write(join(ws.home, ".codex", "hooks.json"), '{"keep":true}\n');
    write(join(ws.home, ".codex", "config.toml"), "# safe config\n");
    const before = {
      instructions: read(join(ws.home, ".codex", "AGENTS.md")),
      hooks: read(join(ws.home, ".codex", "hooks.json")),
      config: read(join(ws.home, ".codex", "config.toml")),
    };
    const editsBefore = ws.edits.length;
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: join(ws.dir, "unsafe\nroot"), nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    }), /Unsafe/);
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: join(ws.dir, "bad\nnode"),
      pointer, edit: ws.edit, report: ws.report, only: "codex",
    }), /Unsafe/);
    assert.equal(ws.edits.length, editsBefore);
    assert.equal(read(join(ws.home, ".codex", "AGENTS.md")), before.instructions);
    assert.equal(read(join(ws.home, ".codex", "hooks.json")), before.hooks);
    assert.equal(read(join(ws.home, ".codex", "config.toml")), before.config);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("exclude skips selected harnesses while only still filters", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const results = await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, exclude: ["codex", "deepseek"],
    });
    assert.deepEqual(results.map(item => item.id).sort(), ["antigravity", "claude"]);
    assert(ws.edits.every(entry => entry.id === "claude" || entry.id === "antigravity"));
    assert.equal(read(join(ws.home, ".codex", "AGENTS.md")), "# My Codex rules\n");
    assert.equal(read(join(ws.home, ".dsh", "AGENTS.md")), "# My DeepSeek rules\n");

    const ws2 = makeWorkspace();
    try {
      fixture(ws2);
      const filtered = await planHarnesses({
        home: ws2.home, env: {}, root: ws2.root, nodeCommand: "node",
        pointer, edit: ws2.edit, report: ws2.report, only: "claude", exclude: ["antigravity"],
      });
      assert.deepEqual(filtered.map(item => item.id), ["claude"]);
      assert(ws2.edits.every(entry => entry.id === "claude"));
      const none = await planHarnesses({
        home: ws2.home, env: {}, root: ws2.root, nodeCommand: "node",
        pointer, edit: ws2.edit, report: ws2.report, only: "claude", exclude: ["claude"],
      });
      assert.deepEqual(none, []);
    } finally {
      rmSync(ws2.dir, { recursive: true, force: true });
    }
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, exclude: "codex",
    }), /exclude/);
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, exclude: ["BAD"],
    }), /exclude/);
    await assert.rejects(planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, exclude: ["missing"],
    }), /Unknown harness/);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("discovers adjacent custom adapter modules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-adapters-"));
  try {
    writeFileSync(join(dir, "sample.adapter.js"), [
      "export function createLifecycleTransform(options) {",
      "  return text => text + (options.uninstall ? '' : 'lifecycle\\n');",
      "}",
      "export default {",
      "  createMcpTransform() { return text => text + 'mcp\\n'; },",
      "};",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "ignored.js"), "export const nothing = 1;\n");
    const adapters = await discoverAdapters(dir);
    assert.deepEqual([...adapters.keys()], ["sample"]);
    assert.equal(typeof adapters.get("sample").lifecycle, "function");
    assert.equal(typeof adapters.get("sample").mcp, "function");
    assert.equal(adapters.get("sample").lifecycle({ uninstall: false })("x"), "xlifecycle\n");
    assert.equal(adapters.get("sample").mcp({})("x"), "xmcp\n");
    writeFileSync(join(dir, "bad.adapter.js"), "export const nothing = 1;\n");
    await assert.rejects(discoverAdapters(dir), /Invalid harness adapter bad\.adapter\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("builds Windows hook commands with forward slashes and falls back when 8.3 naming is unavailable", () => {
  assert.equal(
    buildHookCommand({ root: "C:\\hub", nodeCommand: "node", platform: "win32", shortPath: () => null }),
    'node "C:/hub/bin/skill-hook.js" --agent-hub-managed',
  );
  assert.equal(
    buildHookCommand({
      root: "C:\\hub",
      nodeCommand: "C:\\Tools\\node\\node.exe",
      platform: "win32",
      shortPath: () => null,
    }),
    'C:/Tools/node/node.exe "C:/hub/bin/skill-hook.js" --agent-hub-managed',
  );
  assert.equal(
    buildHookCommand({
      root: "C:\\hub",
      nodeCommand: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      shortPath: () => "C:\\PROGRA~1\\nodejs\\node.exe",
    }),
    'C:/PROGRA~1/nodejs/node.exe "C:/hub/bin/skill-hook.js" --agent-hub-managed',
  );
  assert.equal(
    buildHookCommand({
      root: "C:\\hub",
      nodeCommand: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      shortPath: () => null,
    }),
    `cmd /d /c call "C:\\Program Files\\nodejs\\node.exe" "C:/hub/bin/skill-hook.js" --agent-hub-managed`,
  );
  assert.equal(
    buildHookCommand({
      root: "C:\\Users\\O'Brien\\hub",
      nodeCommand: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      shortPath: () => null,
    }),
    `cmd /d /c call "C:\\Program Files\\nodejs\\node.exe" "C:/Users/O'Brien/hub/bin/skill-hook.js" --agent-hub-managed`,
  );
  assert.deepEqual(
    buildHookHandler({
      root: "C:\\Users\\O'Brien\\hub",
      nodeCommand: "C:\\Program Files\\nodejs\\node.exe",
      client: "claude",
      platform: "win32",
      shortPath: () => null,
    }),
    {
      type: "command",
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:/Users/O'Brien/hub/bin/skill-hook.js", "--agent-hub-managed"],
      timeout: 10,
    },
  );
  assert.equal(
    buildHookHandler({
      root: "C:\\Users\\O'Brien\\hub",
      nodeCommand: "C:\\Program Files\\nodejs\\node.exe",
      client: "antigravity",
      platform: "win32",
      shortPath: () => null,
    }).command,
    `cmd /d /c call "C:\\Program Files\\nodejs\\node.exe" "C:/Users/O'Brien/hub/bin/skill-hook.js" --agent-hub-managed`,
  );
  // Unicode letters (Zoë, 太郎) stay unquoted; PowerShell Unicode quotes and dashes must not.
  assert.equal(
    buildHookCommand({
      root: "C:\\hub",
      nodeCommand: "C:\\Users\\Zo\u00eb\\node.exe",
      platform: "win32",
      shortPath: () => null,
    }),
    'C:/Users/Zo\u00eb/node.exe "C:/hub/bin/skill-hook.js" --agent-hub-managed',
  );
  for (const special of ["\u2018", "\u2019", "\u2013", "\u2014"]) {
    const cmd = buildHookCommand({
      root: "C:\\hub",
      nodeCommand: `C:\\Users\\a${special}b\\node.exe`,
      platform: "win32",
      shortPath: () => null,
    });
    assert.equal(cmd, `cmd /d /c call "C:\\Users\\a${special}b\\node.exe" "C:/hub/bin/skill-hook.js" --agent-hub-managed`);
  }
});

const encodedText = (command) => {
  const [, program, encoded] = /^(\S+) -NoProfile -NonInteractive -EncodedCommand ([\w+/=]+)$/.exec(command) ?? [];
  assert.match(program ?? "", /^[A-Za-z]:\/.*\/powershell\.exe$/i, "never one from the opened project");
  return Buffer.from(encoded, "base64").toString("utf16le");
};

test("encodes the command only for paths that the Windows fallback line cannot carry", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const build = (value, client = "codex", field = "root") => buildHookHandler({
    root: field === "root" ? value : "C:\\hub", nodeCommand: field === "node" ? value : node, client, platform: "win32", shortPath: () => null,
  }).command;
  for (const bad of ["&", "^", "\u201c", "\u201d", "\u201e"]) {
    assert.equal(encodedText(build(`C:\\a${bad}b\\hub`)), `& '${node}' 'C:/a${bad}b/hub/bin/skill-hook.js' --agent-hub-managed; exit $LASTEXITCODE`, bad);
    assert.match(encodedText(build(`C:\\a${bad}b\\node.exe`, "antigravity", "node")), /^& 'C:\\a.b\\node\.exe' 'C:\/hub\/bin/, bad);
    // The Claude exec form has no shell and passes these characters directly.
    assert.equal(build(`C:\\a${bad}b\\hub`, "claude"), node, `claude ${bad}`);
  }
  // PowerShell takes every kind of single quote for the end of the text.
  assert.match(encodedText(build("C:\\O'B \u2018r\u2019 & \u201ai\u201b\\hub")), /'C:\/O''B \u2018\u2018r\u2019\u2019 & \u201a\u201ai\u201b\u201b\/hub\/bin/);
  // Windows PowerShell drops the quotes of a program path without a space, and cmd cuts it there.
  for (const cut of ["(", ";", ",", "="]) {
    encodedText(build(`C:\\Users\\a${cut}b\\node.exe`, "codex", "node"));
    assert.match(build(`C:\\Users\\a ${cut}b\\node.exe`, "codex", "node"), /^cmd \/d \/c call /, `${cut} next to a space`);
    assert.match(build(`C:\\Users\\a${cut}b\\hub`), /^cmd \/d \/c call /, `${cut} in the hub folder`);
  }
  for (const ok of [")", "'", "\u2018", "\u2019", "\u2013", "\u2014"]) {
    for (const field of ["root", "node"]) {
      const value = field === "root" ? `C:\\Users\\a${ok}b\\hub` : `C:\\Users\\a${ok}b\\node.exe`;
      assert.match(build(value, "codex", field), /^cmd \/d \/c call /, `${field} ${ok}`);
    }
  }
  // Characters that break the old and new Windows commands are still refused first.
  for (const blocked of ["%", "!", "$", "`", '"']) {
    assert.throws(() => build(`C:\\Users\\a${blocked}b\\hub`), /Unsafe characters/);
  }
});

for (const [root, place] of [["C:\\R&D 'x' \u2018y\u2019\\hub", "C:/R&D 'x' \u2018y\u2019/hub"], ["C:\\R&D 'x' 'y'\\hub", "C:/R&D 'x' 'y'/hub"]])
test(`an encoded hook is recognised, replaced and removed like the others: ${place}`, () => {
  const options = { path: "settings.json", root, nodeCommand: "C:\\R&D 'x'\\node.exe", platform: "win32", shortPath: () => null, id: "codex" };
  const text = createJsonHooksTransform(options)("{}\n");
  encodedText(JSON.parse(text).hooks.Stop[0].hooks[0].command);
  assert.deepEqual([...new Set(collectMarkedHookRoots(text, "settings.json"))], [place]);
  assert.equal(createJsonHooksTransform(options)(text), text, "a second install changes nothing");
  assert.deepEqual(JSON.parse(createJsonHooksTransform({ ...options, uninstall: true })(text)), {});
  const other = (command) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
  const encode = (script) => `C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
  for (const foreign of ["Get-Date", "& 'node' 'C:/other/bin/other.js' --agent-hub-managed; exit $LASTEXITCODE", ""]) {
    assert.deepEqual(collectMarkedHookRoots(other(encode(foreign)), "settings.json"), [], foreign);
  }
});

test("an encoded hook runs from any folder, with its input, output and exit code", { skip: process.platform !== "win32" }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "hub-hook-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "R&D ^ \u201cx\u201d '\u2019y");
  write(join(root, "bin", "skill-hook.js"), `
    let text = "";
    process.stdin.setEncoding("utf8").on("data", (part) => { text += part; }).on("end", () => {
      console.log(JSON.stringify({ text, args: process.argv.slice(2) })); process.exitCode = 2;
    });`);
  const { command } = buildHookHandler({ root, nodeCommand: process.execPath, platform: "win32", shortPath: () => null });
  encodedText(command);
  const ran = spawnSync(command, { shell: true, input: '{"prompt":"\u00e9 \u6f22"}', encoding: "utf8", windowsHide: true });
  assert.deepEqual([ran.status, JSON.parse(ran.stdout)], [2, { text: '{"prompt":"\u00e9 \u6f22"}', args: ["--agent-hub-managed"] }], ran.stderr);
});

test("keeps the single-quoted command outside Windows when a path has spaces and an apostrophe", () => {
  const root = "/Users/O'Brien/hub with space";
  const nodeCommand = "/opt/O'Brien/node 24/node";
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const expected = `${quote(nodeCommand)} ${quote(`${root}/bin/skill-hook.js`)} --agent-hub-managed`;
  for (const client of ["claude", "codex", "antigravity"]) {
    const handler = buildHookHandler({
      root, nodeCommand, client, platform: "linux", shortPath: () => null,
    });
    assert.deepEqual(handler, { type: "command", command: expected, timeout: 10 }, client);
  }
});

test("keeps the single-quoted command outside Windows when a path has curly quotes", () => {
  const root = "/Users/a\u201cq\u201d/hub";
  const nodeCommand = "/opt/node 24/node";
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const expected = `${quote(nodeCommand)} ${quote(`${root}/bin/skill-hook.js`)} --agent-hub-managed`;
  for (const platform of ["linux", "darwin"]) {
    for (const client of ["claude", "codex", "antigravity"]) {
      const handler = buildHookHandler({
        root, nodeCommand, client, platform, shortPath: () => null,
      });
      assert.deepEqual(handler, { type: "command", command: expected, timeout: 10 }, `${platform} ${client}`);
      const text = JSON.stringify({ hooks: { SessionStart: [{ hooks: [handler] }] } });
      assert.deepEqual(collectMarkedHookRoots(text, "settings.json"), [root], `${platform} ${client}`);
    }
  }
});

test("recognizes and removes every managed hook command form", async () => {
  const ws = makeWorkspace();
  try {
    const script = `${ws.root.replaceAll("\\", "/")}/bin/skill-hook.js`;
    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    const forms = [
      `node "${script}" --agent-hub-managed`,
      `"C:\\Program Files\\nodejs\\node.exe" "${script}" --agent-hub-managed`,
      `call "C:\\Program Files\\nodejs\\node.exe" "${script}" --agent-hub-managed`,
      `C:\\PROGRA~1\\nodejs\\node.exe "${script}" --agent-hub-managed`,
      `C:/PROGRA~1/nodejs/node.exe "${script}" --agent-hub-managed`,
      `cmd /d /c call "C:\\Program Files\\nodejs\\node.exe" "${script}" --agent-hub-managed`,
    ];
    const handlers = [
      ...forms.map(command => ({ type: "command", command, timeout: 10 })),
      {
        type: "command",
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [script, "--agent-hub-managed"],
        timeout: 10,
      },
    ];
    write(join(ws.home, ".claude", "settings.json"), JSON.stringify({
      theme: "dark",
      hooks: {
        SessionStart: handlers.map(handler => ({
          hooks: [handler],
        })),
      },
    }, null, 2) + "\n");
    const options = {
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "claude",
      commandExists: () => false,
    };
    await planHarnesses(options);
    const installed = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    const commands = installed.hooks.SessionStart.flatMap(group => group.hooks.map(handler => handler.command));
    assert.deepEqual(commands, [expectedHook(ws.root)]);
    assert.equal(installed.theme, "dark");
    await planHarnesses({ ...options, uninstall: true });
    assert.deepEqual(JSON.parse(read(join(ws.home, ".claude", "settings.json"))), { theme: "dark" });
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("writes and recognizes fallback hook forms, keeps foreign hooks, and removes them on uninstall", () => {
  const root = "C:\\Users\\O'Brien\\hub with space";
  const normalizedRoot = "C:/Users/O'Brien/hub with space";
  const script = `${normalizedRoot}/bin/skill-hook.js`;
  const nodeCommand = "C:\\Program Files\\nodejs\\node.exe";
  const reports = [];
  const report = (id, message, status) => reports.push({ id, message, status });
  const options = {
    path: "settings.json", root, nodeCommand, knownRoots: [], platform: "win32",
    shortPath: () => null, report,
  };
  const line = `cmd /d /c call "${nodeCommand}" "${script}" --agent-hub-managed`;
  const exec = {
    type: "command", command: nodeCommand, args: [script, "--agent-hub-managed"], timeout: 10,
  };
  const foreign = [
    { type: "command", command: "echo --agent-hub-managed", timeout: 10 },
    { type: "command", command: `node "C:/other/bin/other.js" --agent-hub-managed`, timeout: 10 },
    { type: "command", command: "node", args: ["C:/other/not-a-hook.js", "--agent-hub-managed"], timeout: 10 },
    { type: "command", command: "node", args: "not-an-array" },
    { type: "command", command: `cmd /d /c call "node" "C:/no-such-hub/bin/skill-hook.js"`, timeout: 10 },
    { type: "command", command: `cmd /d /c call "node" "C:/no-such-hub/bin/skill-hook.js" extra`, timeout: 10 },
  ];
  const initial = JSON.stringify({
    theme: "dark",
    hooks: {
      SessionStart: [{
        hooks: [
          { type: "command", command: `"C:\\Program Files\\nodejs\\node.exe" "${script}" --agent-hub-managed`, timeout: 10 },
          { type: "command", command: `node "${script}"`, timeout: 10 },
          { type: "command", command: line, timeout: 10 },
          { type: "command", command: `call "C:\\Program Files\\nodejs\\node.exe" "${script}" --agent-hub-managed`, timeout: 10 },
          exec,
          { type: "command", command: nodeCommand, args: [script], timeout: 10 },
          ...foreign,
        ],
      }],
    },
  }, null, 2) + "\n";

  const markedText = JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [
          { type: "command", command: line, timeout: 10 },
          exec,
          ...foreign,
        ],
      }],
    },
  });
  assert.deepEqual(collectMarkedHookRoots(markedText, "settings.json"), [normalizedRoot, normalizedRoot]);
  const unmarkedText = JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [
          { type: "command", command: `node "${script}"`, timeout: 10 },
          { type: "command", command: nodeCommand, args: [script], timeout: 10 },
        ],
      }],
    },
  });
  assert.deepEqual(collectMarkedHookRoots(unmarkedText, "settings.json"), []);

  const claudeOptions = { ...options, id: "claude" };
  const claudeText = createJsonHooksTransform(claudeOptions)(initial);
  const installed = JSON.parse(claudeText);
  const handlers = installed.hooks.SessionStart.flatMap(group => group.hooks);
  assert.equal(installed.theme, "dark");
  assert.equal(handlers.length, foreign.length + 1);
  assert.deepEqual(handlers.slice(0, foreign.length), foreign);
  assert.deepEqual(handlers.at(-1), exec);
  assert.deepEqual(collectMarkedHookRoots(claudeText, "settings.json"), Array(4).fill(normalizedRoot));
  assert.equal(createJsonHooksTransform(claudeOptions)(claudeText), claudeText, "a second install changes nothing");
  const uninstalled = JSON.parse(createJsonHooksTransform({ ...claudeOptions, uninstall: true })(claudeText));
  assert.equal(uninstalled.theme, "dark");
  assert.deepEqual(uninstalled.hooks.SessionStart[0].hooks, foreign);

  const codexOptions = { ...options, id: "codex" };
  const codexText = createJsonHooksTransform(codexOptions)(initial);
  const codex = JSON.parse(codexText);
  const codexLine = { type: "command", command: line, timeout: 10 };
  const codexPrompt = { ...codexLine, async: true };
  assert.deepEqual(codex.hooks.SessionStart[0].hooks, foreign);
  assert.deepEqual(codex.hooks.SessionStart[1].hooks, [codexLine]);
  for (const event of ["UserPromptSubmit", "PostToolUse", "Stop"]) {
    const group = codex.hooks[event][0];
    assert.deepEqual(group.hooks, [event === "Stop" ? codexLine : codexPrompt], event);
    if (event === "PostToolUse") {
      assert.equal(group.matcher, "^(Read|Grep|Glob|Bash|PowerShell|mcp__agent[-_]hub__.*)$");
    } else {
      assert.equal(Object.hasOwn(group, "matcher"), false, event);
    }
  }
  assert.deepEqual(collectMarkedHookRoots(codexText, "settings.json"), Array(4).fill(normalizedRoot));
  assert.equal(createJsonHooksTransform(codexOptions)(codexText), codexText, "a second codex install changes nothing");
  const codexRemoved = JSON.parse(createJsonHooksTransform({ ...codexOptions, uninstall: true })(codexText));
  assert.deepEqual(codexRemoved.hooks, { SessionStart: [{ hooks: foreign }] });

  const agyOptions = { ...options, path: "hooks.json", id: "antigravity" };
  const agyInitial = JSON.stringify({
    other: 1,
    "agent-hub-skills": {
      SessionStart: [
        { type: "command", command: line, timeout: 10 },
        exec,
      ],
    },
  }, null, 2) + "\n";
  const agyText = createAntigravityHooksTransform(agyOptions)(agyInitial);
  const agy = JSON.parse(agyText);
  assert.equal(agy.other, 1);
  for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
    assert.deepEqual(agy["agent-hub-skills"][event], [codexLine], event);
  }
  assert.equal(
    createAntigravityHooksTransform(agyOptions)(agyText), agyText, "a second antigravity install changes nothing",
  );
  assert.deepEqual(collectMarkedHookRoots(agyText, "hooks.json"), Array(3).fill(normalizedRoot));
  const agyRemoved = JSON.parse(
    createAntigravityHooksTransform({ ...agyOptions, uninstall: true })(agyText),
  );
  assert.deepEqual(agyRemoved, { other: 1 });

  const agyForeign = JSON.stringify({
    other: 1,
    "agent-hub-skills": {
      SessionStart: [{ type: "command", command: "echo keep", timeout: 10 }],
    },
  }, null, 2) + "\n";
  const reportsBefore = reports.length;
  assert.equal(createAntigravityHooksTransform(agyOptions)(agyForeign), agyForeign);
  assert(reports.slice(reportsBefore).some(entry => entry.message.includes("not managed by agent-hub")));

  const unmarkedExec = JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: nodeCommand, args: [script], timeout: 10 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: nodeCommand, args: [script], timeout: 10 }] }],
      PostToolUse: [{
        matcher: "^(Read|Grep|Glob|Bash|PowerShell|mcp__agent[-_]hub__.*)$",
        hooks: [{ type: "command", command: nodeCommand, args: [script], timeout: 10 }],
      }],
      Stop: [{ hooks: [{ type: "command", command: nodeCommand, args: [script], timeout: 10 }] }],
    },
  }, null, 2) + "\n";
  assert.equal(createJsonHooksTransform(claudeOptions)(unmarkedExec), unmarkedExec);
});

test("detected client commands create missing profile folders and DeepSeek warns until opened once", async () => {
  const ws = makeWorkspace();
  try {
    const results = await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
      commandExists: () => true,
    });
    assert.deepEqual(results.map(result => result.id).sort(), ["antigravity", "claude", "codex", "deepseek"]);
    assert(results.every(result => result.installed === true));
    for (const file of [
      ".codex/AGENTS.md", ".codex/hooks.json", ".codex/config.toml",
      ".claude/CLAUDE.md", ".claude/settings.json", ".claude.json",
      ".gemini/GEMINI.md", ".gemini/config/hooks.json", ".gemini/config/mcp_config.json",
      ".dsh/AGENTS.md",
    ]) assert(existsSync(join(ws.home, ...file.split("/"))), file + " should be created");
    assert.equal(existsSync(join(ws.home, ".dsh", "profiles", "desktop")), false);
    assert(ws.reports.some(report =>
      report.id === "deepseek" &&
      report.message === "Open DeepSeek Harness once, then run Install again." &&
      report.status === "warning"));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("creates DeepSeek cordis.patch.yml only inside an existing profile folder", async () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, ".dsh", "profiles", "desktop"), { recursive: true });
    await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report, only: "deepseek",
      commandExists: () => false,
    });
    const desktop = read(join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"));
    assert(desktop.includes("agent-hub-skills"));
    assert(desktop.includes("mcp-agent-hub"));
    assert.equal(existsSync(join(ws.home, ".dsh", "profiles", "headless")), false);
    assert.equal(existsSync(join(ws.home, ".dsh", "profiles", "acp")), false);
    assert(ws.reports.some(report => /profile headless/.test(report.message)));
    assert(ws.reports.some(report => /profile acp/.test(report.message)));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("reports one warning with install guidance when no client is found", async () => {
  const ws = makeWorkspace();
  try {
    const results = await planHarnesses({
      home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
      pointer, edit: ws.edit, report: ws.report,
      commandExists: () => false,
    });
    assert(results.every(result => result.installed === false));
    const warnings = ws.reports.filter(report =>
      report.id === "clients" && /No agent clients found/.test(report.message));
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].status, "warning");
    assert.match(warnings[0].message, /clients install/);
    assert.deepEqual(readdirSync(ws.home), []);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("generated Windows hook commands execute in cmd, PowerShell and Git Bash when available", {
  skip: process.platform !== "win32",
}, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hub-hook-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  if (/\s/.test(base)) {
    t.skip("Temporary folder contains spaces.");
    return;
  }
  let nodePath = process.execPath;
  if (/\s/.test(nodePath)) {
    const linked = join(base, "node.exe");
    try {
      linkSync(nodePath, linked);
      nodePath = linked;
    } catch {
      try {
        copyFileSync(nodePath, linked);
        nodePath = linked;
      } catch {
        t.skip("Cannot create a no-space Node path for the shell check.");
        return;
      }
    }
  }
  const hubRoot = join(base, "hub root with space");
  mkdirSync(join(hubRoot, "bin"), { recursive: true });
  writeFileSync(join(hubRoot, "bin", "skill-hook.js"), 'console.log("HOOK_OK");\n');
  const command = buildHookCommand({
    root: hubRoot,
    nodeCommand: nodePath,
    platform: "win32",
  });
  assert(command.startsWith(nodePath.replaceAll("\\", "/") + " "));

  let runCounter = 0;
  const run = (file, args, options = {}) => {
    const outFile = join(base, `shell-${++runCounter}.out`);
    const errFile = join(base, `shell-${runCounter}.err`);
    const outFd = openSync(outFile, "w");
    const errFd = openSync(errFile, "w");
    let result;
    try {
      result = spawnSync(file, args, {
        cwd: base,
        windowsHide: true,
        timeout: 30000,
        ...options,
        stdio: ["ignore", outFd, errFd],
      });
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    return {
      status: result.status,
      signal: result.signal,
      error: result.error,
      stdout: readFileSync(outFile, "utf8"),
      stderr: readFileSync(errFile, "utf8"),
    };
  };
  const checks = [];
  const cmdFile = process.env.ComSpec || join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  if (existsSync(cmdFile)) {
    checks.push({
      name: "cmd",
      run: () => run(cmdFile, ["/d", "/s", "/c", command], { windowsVerbatimArguments: true }),
    });
  }
  const psCandidates = [
    join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "pwsh.exe",
  ];
  for (const ps of psCandidates) {
    if (ps !== "pwsh.exe" && !existsSync(ps)) continue;
    const probe = run(ps, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"]);
    if (probe.status !== 0) continue;
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    checks.push({
      name: "PowerShell",
      run: () => run(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]),
    });
    break;
  }
  const gitBashCandidates = [
    process.env.ProgramFiles && join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
    process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
    join(process.env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
  ].filter(Boolean);
  const bash = gitBashCandidates.find(candidate => existsSync(candidate));
  if (bash) {
    const probe = run(bash, ["-c", "printf READY"]);
    if (probe.status === 0 && probe.stdout.includes("READY")) {
      checks.push({
        name: "Git Bash",
        run: () => run(bash, ["-c", command]),
      });
    } else {
      t.diagnostic(`Git Bash unavailable in this environment: ${probe.stderr.split(/\r?\n/)[0]}`);
    }
  }
  assert(checks.length > 0, "At least one Windows shell was found");
  for (const check of checks) {
    const result = check.run();
    t.diagnostic(`${check.name}: status ${result.status}`);
    assert.equal(result.status, 0, `${check.name} failed: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, /HOOK_OK/);
  }
});

test("Windows fallback hook commands run in cmd and PowerShell and the exec form runs without a shell", {
  skip: process.platform !== "win32",
}, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hub-hook-fallback-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const hubRoot = join(base, "O'Brien Test");
  mkdirSync(join(hubRoot, "bin"), { recursive: true });
  writeFileSync(join(hubRoot, "bin", "skill-hook.js"), [
    'const fs = require("node:fs");',
    'let input = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => { input += chunk; });',
    'process.stdin.on("end", () => {',
    "  fs.writeFileSync(process.env.HOOK_TEST_OUT, JSON.stringify({ argv: process.argv.slice(2), stdin: input }));",
    "});",
    "",
  ].join("\n"));
  let nodePath = process.execPath;
  if (!/\s/.test(nodePath)) {
    const nodeFolder = join(base, "node folder");
    mkdirSync(nodeFolder, { recursive: true });
    const linked = join(nodeFolder, "node.exe");
    try {
      linkSync(nodePath, linked);
      nodePath = linked;
    } catch {
      try {
        copyFileSync(nodePath, linked);
        nodePath = linked;
      } catch {
        t.skip("Cannot place node.exe in a folder with a space.");
        return;
      }
    }
  }
  const lineHandler = buildHookHandler({
    root: hubRoot, nodeCommand: nodePath, client: "codex", platform: "win32",
    shortPath: () => null,
  });
  assert.equal(lineHandler.args, undefined);
  assert(lineHandler.command.startsWith("cmd /d /c call "), lineHandler.command);
  assert.equal(
    buildHookHandler({
      root: hubRoot, nodeCommand: nodePath, client: "antigravity", platform: "win32",
      shortPath: () => null,
    }).command,
    lineHandler.command,
  );
  const execHandler = buildHookHandler({
    root: hubRoot, nodeCommand: nodePath, client: "claude", platform: "win32",
    shortPath: () => null,
  });
  assert.equal(execHandler.command, nodePath);
  assert.deepEqual(execHandler.args, [
    join(hubRoot, "bin", "skill-hook.js").replaceAll("\\", "/"),
    "--agent-hub-managed",
  ]);

  const stdinText = "stdin reaches the hook\n";
  const stdinFile = join(base, "stdin.txt");
  writeFileSync(stdinFile, stdinText, "utf8");
  // The opened project must not get to choose which cmd runs.
  writeFileSync(join(base, "cmd.bat"), "@exit /b 3\r\n");
  let runCounter = 0;
  const run = (file, args, options = {}) => {
    const count = ++runCounter;
    const outFile = join(base, `stdout-${count}.txt`);
    const errFile = join(base, `stderr-${count}.txt`);
    const scriptOut = join(base, `script-out-${count}.json`);
    const outFd = openSync(outFile, "w");
    const errFd = openSync(errFile, "w");
    const inFd = openSync(stdinFile, "r");
    let result;
    try {
      result = spawnSync(file, args, {
        cwd: base,
        windowsHide: true,
        timeout: 30000,
        ...options,
        env: { ...process.env, HOOK_TEST_OUT: scriptOut },
        stdio: [inFd, outFd, errFd],
      });
    } finally {
      closeSync(inFd);
      closeSync(outFd);
      closeSync(errFd);
    }
    return {
      status: result.status,
      error: result.error,
      stdout: readFileSync(outFile, "utf8"),
      stderr: readFileSync(errFile, "utf8"),
      scriptOut: existsSync(scriptOut) ? readFileSync(scriptOut, "utf8") : null,
    };
  };
  const cmdFile = process.env.ComSpec || join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  if (!existsSync(cmdFile)) {
    t.skip("cmd.exe is not available.");
    return;
  }
  const probe = run(cmdFile, ["/d", "/s", "/c", "exit 0"], { windowsVerbatimArguments: true });
  if (probe.error?.code === "EPERM") {
    t.skip("Child processes cannot be started in this sandbox (EPERM).");
    return;
  }
  const checks = [{
    name: "cmd",
    run: () => run(cmdFile, ["/d", "/s", "/c", lineHandler.command], { windowsVerbatimArguments: true }),
  }];
  const psCandidates = [
    join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "pwsh.exe",
  ];
  for (const ps of psCandidates) {
    if (ps !== "pwsh.exe" && !existsSync(ps)) continue;
    const psProbe = run(ps, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"]);
    if (psProbe.status !== 0) continue;
    checks.push({
      name: "PowerShell",
      run: () => run(ps, ["-NoProfile", "-Command", lineHandler.command]),
    });
    break;
  }
  if (!checks.some(check => check.name === "PowerShell")) {
    t.diagnostic("PowerShell is not available in this environment.");
  }
  checks.push({
    name: "Claude exec form",
    run: () => run(execHandler.command, execHandler.args),
  });
  for (const check of checks) {
    const result = check.run();
    t.diagnostic(`${check.name}: status ${result.status}`);
    assert.equal(result.status, 0, `${check.name} failed: ${result.stderr || result.stdout}`);
    assert.notEqual(result.scriptOut, null, `${check.name} did not run the hook: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.scriptOut), {
      argv: ["--agent-hub-managed"],
      stdin: stdinText,
    }, check.name);
  }
});

for (const folderName of ["node folder with space", "Jos\u00e9 Garc\u00eda", "\u65e5\u672c \u592a\u90ce", "Zo\u00eb", "\u592a\u90ce"])
test(`hook commands run in every Windows shell when Node is in a folder called ${folderName}`, {
  skip: process.platform !== "win32",
}, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hub-hook-short-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const spacedFolder = join(base, folderName);
  mkdirSync(spacedFolder, { recursive: true });
  const nodePath = join(spacedFolder, "node.exe");
  try {
    linkSync(process.execPath, nodePath);
  } catch {
    try {
      copyFileSync(process.execPath, nodePath);
    } catch {
      t.skip("Cannot place node.exe in the test folder.");
      return;
    }
  }
  const resolved = windowsShortPath(nodePath);
  assert.notEqual(resolved, null, "the real lookup should return a path");
  if (/\s/.test(resolved)) {
    t.skip("This volume has 8.3 short names disabled.");
    return;
  }
  const hubRoot = join(base, "hub root " + folderName);
  mkdirSync(join(hubRoot, "bin"), { recursive: true });
  writeFileSync(join(hubRoot, "bin", "skill-hook.js"), 'console.log("SHORT_HOOK_OK");\n');
  const command = buildHookCommand({
    root: hubRoot,
    nodeCommand: nodePath,
    platform: "win32",
  });
  assert(!/\s/.test(command.split(" ")[0]), command);
  const expected = /\s/.test(nodePath) ? resolved : nodePath;
  assert(command.startsWith(expected.replaceAll("\\", "/") + " "), command);

  let runCounter = 0;
  const run = (file, args, options = {}) => {
    const outFile = join(base, `short-shell-${++runCounter}.out`);
    const errFile = join(base, `short-shell-${runCounter}.err`);
    const outFd = openSync(outFile, "w");
    const errFd = openSync(errFile, "w");
    let result;
    try {
      result = spawnSync(file, args, {
        cwd: base,
        windowsHide: true,
        timeout: 30000,
        ...options,
        stdio: ["ignore", outFd, errFd],
      });
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    return {
      status: result.status,
      signal: result.signal,
      error: result.error,
      stdout: readFileSync(outFile, "utf8"),
      stderr: readFileSync(errFile, "utf8"),
    };
  };
  const checks = [];
  const cmdFile = process.env.ComSpec || join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  if (existsSync(cmdFile)) {
    checks.push({
      name: "cmd",
      run: () => run(cmdFile, ["/d", "/s", "/c", command], { windowsVerbatimArguments: true }),
    });
  }
  const psCandidates = [
    join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "pwsh.exe",
  ];
  for (const ps of psCandidates) {
    if (ps !== "pwsh.exe" && !existsSync(ps)) continue;
    const probe = run(ps, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"]);
    if (probe.status !== 0) continue;
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    checks.push({
      name: "PowerShell",
      run: () => run(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]),
    });
    break;
  }
  const gitBashCandidates = [
    process.env.ProgramFiles && join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
    process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
    join(process.env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
  ].filter(Boolean);
  const bash = gitBashCandidates.find(candidate => existsSync(candidate));
  if (bash) {
    const probe = run(bash, ["-c", "printf READY"]);
    if (probe.status === 0 && probe.stdout.includes("READY")) {
      checks.push({ name: "Git Bash", run: () => run(bash, ["-c", command]) });
    } else {
      t.diagnostic(`Git Bash unavailable in this environment: ${probe.stderr.split(/\r?\n/)[0]}`);
    }
  }
  assert(checks.length > 0, "At least one Windows shell was found");
  for (const check of checks) {
    const result = check.run();
    t.diagnostic(`${check.name}: status ${result.status}`);
    assert.equal(result.status, 0, `${check.name} failed: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, /SHORT_HOOK_OK/);
  }
});

function optionsFor(ws, extra = {}) {
  return {
    home: ws.home, env: {}, root: ws.root, nodeCommand: "node",
    pointer, edit: ws.edit, report: ws.report, ...extra,
  };
}

function managedHandlersOf(config, event) {
  const groups = Array.isArray(config.hooks?.[event]) ? config.hooks[event] : [];
  return groups.flatMap(group => (Array.isArray(group?.hooks) ? group.hooks : []))
    .filter(handler => typeof handler?.command === "string" && handler.command.includes("--agent-hub-managed"));
}

test("registers prompt and stop hooks for Claude and Codex and keeps Antigravity without async", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    await planHarnesses(optionsFor(ws));
    const expected = expectedHook(ws.root);
    for (const [dir, file] of [[".codex", "hooks.json"], [".claude", "settings.json"]]) {
      const config = JSON.parse(read(join(ws.home, dir, file)));
      for (const event of ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"]) {
        const handlers = managedHandlersOf(config, event);
        assert.equal(handlers.length, 1, `${dir} ${event}`);
        assert.equal(handlers[0].command, expected, `${dir} ${event}`);
        assert.equal(handlers[0].timeout, 10, `${dir} ${event}`);
        // A background hook cannot ask the agent to go on, and Claude Code delivers its text one prompt late.
        const isBackground = dir === ".codex" && ["UserPromptSubmit", "PostToolUse"].includes(event);
        assert.equal(handlers[0].async, isBackground ? true : undefined, `${dir} ${event}`);
      }
      // Only searches, reads and hub calls start the reminder hook, by their whole name.
      const matcher = new RegExp(config.hooks.PostToolUse[0].matcher);
      for (const tool of ["Read", "Grep", "Glob", "Bash", "PowerShell", "mcp__agent-hub__hybrid_search", "mcp__agent_hub__ask_gemini"]) {
        assert.match(tool, matcher, `${dir} ${tool}`);
      }
      for (const tool of ["Edit", "Write", "NotebookRead", "BashOutput", "mcp__other__Read"]) assert.doesNotMatch(tool, matcher, `${dir} ${tool}`);
    }
    const codex = JSON.parse(read(join(ws.home, ".codex", "hooks.json")));
    assert.equal(codex.model, "keep");
    assert.equal(codex.hooks.Stop[0].hooks[0].command, "echo other", "foreign stop hook stays first");
    assert(codex.hooks.SessionStart.some(group => group.hooks.some(h => h.command === "echo foreign")));
    const claude = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    assert.equal(claude.theme, "dark");

    const agy = JSON.parse(read(join(ws.home, ".gemini", "config", "hooks.json")));
    assert.equal(agy.other, 1);
    assert.deepEqual(Object.keys(agy["agent-hub-skills"]).sort(), ["PreInvocation", "SessionStart", "Stop"]);
    for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
      const [handler] = agy["agent-hub-skills"][event];
      assert.equal(handler.command, expected, event);
      assert.equal(handler.timeout, 10, event);
      assert.equal(Object.hasOwn(handler, "async"), false, `${event} must not be async`);
    }

    const before = snapshot(ws.dir);
    const editsBefore = ws.edits.length;
    await planHarnesses(optionsFor(ws));
    assert.deepEqual(snapshot(ws.dir), before, "a second install changes nothing");
    assert(ws.edits.slice(editsBefore).every(entry => entry.changed === false));
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("keeps a trusted SessionStart entry exactly in place and content while completing old registrations", async () => {
  for (const marked of [true, false]) {
    const ws = makeWorkspace();
    try {
      const oldHook = expectedHook(ws.root);
      const sessionHandler = marked
        ? { type: "command", command: oldHook, timeout: 10 }
        : { type: "command", command: oldHook.replace(/ --agent-hub-managed$/, ""), timeout: 10 };
      write(join(ws.home, ".codex", "AGENTS.md"), "# codex\n");
      write(join(ws.home, ".codex", "config.toml"), "# codex\n");
      const hooksPath = join(ws.home, ".codex", "hooks.json");
      const originalSession = [
        { matcher: "user", hooks: [{ type: "command", command: "echo before" }] },
        { hooks: [sessionHandler] },
        { hooks: [{ type: "command", command: "echo after" }] },
      ];
      write(hooksPath, JSON.stringify({
        model: "keep",
        hooks: {
          SessionStart: originalSession,
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo user hook" }] }],
          Stop: [{ hooks: [{ type: "command", command: "echo stop hook" }] }],
        },
      }, null, 2) + "\n");
      await planHarnesses(optionsFor(ws, { only: "codex" }));
      const installed = JSON.parse(read(hooksPath));
      assert.deepEqual(installed.hooks.SessionStart, originalSession, "SessionStart stays byte for byte");
      assert.equal(installed.model, "keep");
      assert.equal(installed.hooks.UserPromptSubmit[0].hooks[0].command, "echo user hook");
      assert.equal(installed.hooks.Stop[0].hooks[0].command, "echo stop hook");
      assert.equal(managedHandlersOf(installed, "UserPromptSubmit").length, 1);
      assert.equal(managedHandlersOf(installed, "Stop").length, 1);
      assert.equal(managedHandlersOf(installed, "UserPromptSubmit")[0].command, oldHook);
      assert.equal(managedHandlersOf(installed, "UserPromptSubmit")[0].async, true);
      assert.equal(Object.hasOwn(managedHandlersOf(installed, "Stop")[0], "async"), false);
      const before = snapshot(ws.dir);
      await planHarnesses(optionsFor(ws, { only: "codex" }));
      assert.deepEqual(snapshot(ws.dir), before, "a second run changes nothing");
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  }
});

test("an update makes the background hooks of older versions wait, once", async () => {
  for (const [dir, file, only, backgroundEvents] of [
    [".claude", "settings.json", "claude", []], [".codex", "hooks.json", "codex", ["UserPromptSubmit"]],
  ]) {
    const ws = makeWorkspace();
    try {
      fixture(ws);
      const path = join(ws.home, dir, file);
      await planHarnesses(optionsFor(ws, { only }));
      const config = JSON.parse(read(path));
      for (const event of ["UserPromptSubmit", "Stop"]) managedHandlersOf(config, event)[0].async = true; // as 0.9.1 wrote it
      write(path, JSON.stringify(config, null, 2) + "\n");
      await planHarnesses(optionsFor(ws, { only }));
      const updated = JSON.parse(read(path));
      for (const event of ["UserPromptSubmit", "Stop"]) {
        assert.equal(managedHandlersOf(updated, event).length, 1, `${dir} ${event}`);
        assert.equal(managedHandlersOf(updated, event)[0].async, backgroundEvents.includes(event) ? true : undefined, `${dir} ${event}`);
      }
      const before = snapshot(ws.dir);
      await planHarnesses(optionsFor(ws, { only }));
      assert.deepEqual(snapshot(ws.dir), before, "a second run changes nothing");
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  }
});

test("updates moved hub folders, collapses duplicates and repairs a deleted event", async () => {
  const ws = makeWorkspace();
  try {
    const oldRoot = join(ws.dir, "old hub");
    const oldHook = expectedHook(oldRoot);
    assert.notEqual(oldHook, expectedHook(ws.root));
    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    const settingsPath = join(ws.home, ".claude", "settings.json");
    write(settingsPath, JSON.stringify({
      theme: "dark",
      hooks: {
        SessionStart: [{
          matcher: "restricted",
          hooks: [{ type: "command", command: oldHook, timeout: 10 }],
        }],
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: "echo keep-user" }] },
          { hooks: [{ type: "command", command: oldHook, timeout: 10 }, { type: "command", command: oldHook, timeout: 10 }] },
        ],
        Stop: [{ hooks: [{ type: "command", command: oldHook, timeout: 10 }] }],
      },
    }, null, 2) + "\n");
    await planHarnesses(optionsFor(ws, { only: "claude" }));
    const installed = JSON.parse(read(settingsPath));
    const expected = expectedHook(ws.root);
    assert.equal(installed.hooks.SessionStart[0].matcher, undefined, "an outdated matcher is not inherited");
    assert.equal(installed.hooks.SessionStart[0].hooks[0].command, expected);
    assert.deepEqual(installed.hooks.UserPromptSubmit[0], { hooks: [{ type: "command", command: "echo keep-user" }] });
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const handlers = managedHandlersOf(installed, event);
      assert.equal(handlers.length, 1, event);
      assert.equal(handlers[0].command, expected, event);
      assert.equal(JSON.stringify(installed).includes("old hub"), false);
    }
    assert.equal(installed.hooks.Stop.length, 1);

    const beforeRepair = JSON.parse(read(settingsPath));
    delete beforeRepair.hooks.Stop;
    write(settingsPath, JSON.stringify(beforeRepair, null, 2) + "\n");
    await planHarnesses(optionsFor(ws, { only: "claude" }));
    const repaired = JSON.parse(read(settingsPath));
    assert.deepEqual(repaired.hooks.SessionStart, JSON.parse(read(settingsPath)).hooks.SessionStart);
    assert.deepEqual(repaired.hooks.SessionStart, installed.hooks.SessionStart, "SessionStart is untouched by repair");
    assert.deepEqual(repaired.hooks.UserPromptSubmit, installed.hooks.UserPromptSubmit);
    assert.equal(managedHandlersOf(repaired, "Stop").length, 1);

    await planHarnesses(optionsFor(ws, { only: "claude", uninstall: true }));
    const removed = JSON.parse(read(settingsPath));
    assert.equal(removed.theme, "dark");
    assert.deepEqual(removed.hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command: "echo keep-user" }] }]);
    assert.equal(removed.hooks.SessionStart, undefined);
    assert.equal(removed.hooks.Stop, undefined);
    assert.equal(managedHandlersOf(removed, "SessionStart").length, 0);
    assert.equal(managedHandlersOf(removed, "UserPromptSubmit").length, 0);
    assert.equal(managedHandlersOf(removed, "Stop").length, 0);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("uninstall removes every event and leaves foreign hooks, and broken shapes fail closed", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    const options = optionsFor(ws);
    await planHarnesses(options);
    await planHarnesses({ ...options, uninstall: true });
    const codex = JSON.parse(read(join(ws.home, ".codex", "hooks.json")));
    assert.equal(codex.model, "keep");
    assert.equal(codex.hooks.SessionStart.length, 1);
    assert.equal(codex.hooks.SessionStart[0].hooks[0].command, "echo foreign");
    assert.equal(codex.hooks.Stop.length, 1);
    assert.equal(codex.hooks.Stop[0].hooks[0].command, "echo other");
    assert.equal(codex.hooks.UserPromptSubmit, undefined);
    assert.equal(codex.hooks.PostToolUse, undefined);
    const claude = JSON.parse(read(join(ws.home, ".claude", "settings.json")));
    assert.deepEqual(claude, { theme: "dark" });
    const agy = JSON.parse(read(join(ws.home, ".gemini", "config", "hooks.json")));
    assert.deepEqual(agy, { other: 1 });
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }

  for (const event of ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"]) {
    const ws2 = makeWorkspace();
    try {
      write(join(ws2.home, ".claude", "CLAUDE.md"), "# claude\n");
      const path = join(ws2.home, ".claude", "settings.json");
      const original = JSON.stringify({ hooks: { [event]: "not a list" } }, null, 2) + "\n";
      write(path, original);
      await assert.rejects(planHarnesses(optionsFor(ws2, { only: "claude" })),
        new RegExp(`Expected hooks\\.${event} to be an array`));
      assert.equal(read(path), original);
    } finally {
      rmSync(ws2.dir, { recursive: true, force: true });
    }
  }
});

test("a dry-run preview sees a missing hook event as a planned change and writes nothing", async () => {
  const ws = makeWorkspace();
  try {
    const oldHook = expectedHook(ws.root).replace(/ --agent-hub-managed$/, "");
    write(join(ws.home, ".claude", "CLAUDE.md"), "# claude\n");
    const settingsPath = join(ws.home, ".claude", "settings.json");
    write(settingsPath, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: oldHook, timeout: 10 }] }] },
    }, null, 2) + "\n");
    const before = read(settingsPath);
    const planned = [];
    await planHarnesses({
      ...optionsFor(ws, { only: "claude" }),
      edit(path, id, label, transform) {
        const current = existsSync(path) ? read(path) : "";
        planned.push({ path, changed: transform(current) !== current });
      },
    });
    assert.ok(planned.some(entry => entry.changed), "the outdated registration is planned");
    assert.equal(read(settingsPath), before, "the dry run changed no file");
    await planHarnesses(optionsFor(ws, { only: "claude" }));
    const installed = JSON.parse(read(settingsPath));
    assert.equal(installed.hooks.SessionStart.length, 1);
    assert.equal(installed.hooks.SessionStart[0].hooks[0].command, oldHook, "the unmarked SessionStart entry stays");
    for (const event of ["UserPromptSubmit", "PostToolUse", "Stop"]) {
      assert.equal(managedHandlersOf(installed, event).length, 1, event);
    }
    const after = read(settingsPath);
    const secondPlanned = [];
    await planHarnesses({
      ...optionsFor(ws, { only: "claude" }),
      edit(path, id, label, transform) {
        const current = existsSync(path) ? read(path) : "";
        secondPlanned.push({ path, changed: transform(current) !== current });
      },
    });
    assert(secondPlanned.every(entry => entry.changed === false), "a healthy registration needs no change");
    assert.equal(read(settingsPath), after);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("unmarked equivalent hooks for every event stay byte-identical on the next install", async () => {
  const ws = makeWorkspace();
  try {
    fixture(ws);
    await planHarnesses(optionsFor(ws));
    const files = [
      join(ws.home, ".claude", "settings.json"),
      join(ws.home, ".codex", "hooks.json"),
      join(ws.home, ".gemini", "config", "hooks.json"),
    ];
    const stripped = files.map(file => {
      const text = read(file).replaceAll(" --agent-hub-managed", "");
      write(file, text);
      return text;
    });
    const before = snapshot(ws.dir);
    await planHarnesses(optionsFor(ws));
    assert.deepEqual(files.map(file => read(file)), stripped, "unmarked trusted hooks stay as they are");
    assert.deepEqual(snapshot(ws.dir), before, "a second run changes nothing");
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("fingerprint covers stylesheets", async () => {
  const { fingerprint } = await import("../runtime.js");
  const base = mkdtempSync(join(tmpdir(), "hub-runtime-css-"));
  try {
    for (const dir of ["src", "bin", "dsh", "skills"]) mkdirSync(join(base, dir), { recursive: true });
    writeFileSync(join(base, "package-lock.json"), "{");
    writeFileSync(join(base, "agents.config.json"), "{}");
    const css = join(base, "src", "page.css");
    writeFileSync(css, "body { color: red; }\n");
    const first = fingerprint(base);
    writeFileSync(css, "body { color: blue; }\n");
    assert.notEqual(fingerprint(base), first, "a stylesheet change changes the fingerprint");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a folder name that hook commands cannot hold stops only agents with such a command", async () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, ".dsh", "profiles", "desktop"), { recursive: true });
    const options = optionsFor(ws, { root: join(ws.dir, "unsafe\nroot"), commandExists: () => false });
    const isPathError = error => /Unsafe/.test(error.message);
    await planHarnesses({ ...options, edit: () => {} }).catch(error => assert.equal(isPathError(error), false, error.message));
    mkdirSync(join(ws.home, ".codex"));
    await assert.rejects(planHarnesses(options), isPathError);
    assert.equal(ws.edits.length, 0, "refused before the first edit");
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("settings that start with a byte order mark are updated and removed like others", async () => {
  const ws = makeWorkspace();
  const mark = "\uFEFF";
  try {
    fixture(ws);
    const options = optionsFor(ws, { commandExists: () => false });
    await planHarnesses(options);
    const files = [[".codex", "config.toml"], [".codex", "hooks.json"], [".claude", "settings.json"], [".claude.json"]]
      .map(parts => join(ws.home, ...parts));
    // The table of the hub on the first line, right after the mark.
    const table = read(files[0]).slice(read(files[0]).indexOf("[mcp_servers.agent-hub"));
    write(files[0], mark + table);
    for (const file of files.slice(1)) write(file, mark + read(file));
    await planHarnesses({ ...options, nodeCommand: join(ws.dir, "other-node") });
    for (const file of files) assert.match(read(file), /other-node/, file);
    await planHarnesses({ ...options, uninstall: true });
    for (const file of files) assert.doesNotMatch(read(file), /other-node/, file);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("DeepSeek profiles that start with a byte order mark install, update and uninstall", async () => {
  const ws = makeWorkspace();
  const mark = "\uFEFF";
  try {
    fixture(ws);
    const files = [
      join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml"),
      join(ws.home, ".dsh", "profiles", "headless", "cordis.patch.yml"),
    ];
    for (const file of files) write(file, mark + read(file));
    const options = optionsFor(ws, { commandExists: () => false });
    await planHarnesses(options);
    for (const file of files) {
      assert.equal(read(file).startsWith(mark), true, file);
      assert.match(read(file), /agent-hub:skills/, file);
    }
    assert.match(read(files[0]), /mcp-agent-hub/);
    await planHarnesses({ ...options, nodeCommand: join(ws.dir, "other-node") });
    assert.equal(read(files[0]).startsWith(mark), true, files[0]);
    assert.match(read(files[0]), /other-node/);
    assert.equal(read(files[1]).startsWith(mark), true, files[1]);
    await planHarnesses({ ...options, uninstall: true });
    for (const file of files) {
      assert.equal(read(file).startsWith(mark), true, file);
      assert.doesNotMatch(read(file), /agent-hub/, file);
    }
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("collectManagedDshRoots reads a DeepSeek profile that starts with a byte order mark", () => {
  const ws = makeWorkspace();
  try {
    const oldRoot = join(ws.dir, "old hub");
    const url = pathToFileURL(join(oldRoot, "dsh", "skills.js")).href;
    const text = [
      "\uFEFF- insert:",
      "    - id: agent-hub-skills",
      `      name: "${url}"`,
      "",
    ].join("\n");
    assert.deepEqual(
      collectManagedDshRoots(text, { path: "cordis.patch.yml", mcp: null, root: ws.root }),
      [oldRoot.replaceAll("\\", "/")],
    );
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("every way to write an empty DeepSeek profile list can be extended", async () => {
  for (const list of ["[]", "[ ]", "[] # nothing yet", "  [  ]"]) {
    const ws = makeWorkspace();
    try {
      const file = join(ws.home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
      write(file, `# mine\n${list}\n`);
      await planHarnesses(optionsFor(ws, { only: "deepseek", commandExists: () => false }));
      assert.match(read(file), /^# mine\n/, list);
      assert.match(read(file), /mcp-agent-hub/, list);
      if (list.includes("#")) assert.match(read(file), /# nothing yet/);
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  }
});
