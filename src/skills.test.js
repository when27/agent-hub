import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT } from "./config.js";
import { getSkills } from "./skills.js";

test("required files refresh and optional skills load only by name", t => {
  const root = mkdtempSync(join(tmpdir(), "hub-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const principles = join(root, "programming-principles");
  assert.throws(() => getSkills([], root), /programming-principles/);
  mkdirSync(principles);
  assert.throws(() => getSkills([], root), /No Markdown/);
  writeFileSync(join(principles, "a.md"), "first");
  writeFileSync(join(principles, "b.md"), "second");
  mkdirSync(join(root, "testing"));
  writeFileSync(join(root, "testing", "SKILL.md"), "optional body");
  writeFileSync(join(root, "testing", "description.txt"), "Test edge cases");
  const initial = getSkills([], root);
  assert.match(initial, /testing.*first.*second/s);
  assert.doesNotMatch(initial, /optional body/);
  assert.match(initial, /testing — Test edge cases/);
  const body = getSkills(["testing"], root, { optionalOnly: true });
  assert.match(body, /optional body/);
  assert.doesNotMatch(body, /first|second|Test edge cases/);
  assert.throws(() => getSkills([], root, { optionalOnly: true }), /optional_only/);
  writeFileSync(join(principles, "a.md"), "updated");
  const selected = getSkills(["testing", "testing"], root);
  assert.match(selected, /updated.*second.*optional body/s);
  assert.equal(selected.match(/optional body/g).length, 1);
  assert.throws(() => getSkills(["../testing"], root), /unknown skill/);
});

test("MCP forwards selected Markdown to individual and panel helpers without exposing skills on ask_gemini", async t => {
  // Isolate the catalog while resolving the SDK from the checkout's node_modules.
  const root = mkdtempSync(join(HUB_ROOT, "local", "skills-test-"));
  const client = new Client({ name: "skills-test", version: "1" });
  t.after(async () => { await client.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  cpSync(join(HUB_ROOT, "src"), join(root, "src"), { recursive: true, filter: path => !path.endsWith(".test.js") });
  for (const name of ["programming-principles", "testing", "unrelated"]) {
    const dir = join(root, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "BODY-" + name);
  }
  const echo = {
    enabled: true, command: "node", promptVia: "stdin",
    args: ["{mode}", "-e", "process.stdin.pipe(process.stdout)"], modeArgs: { read: ["--no-warnings"] },
  };
  writeFileSync(join(root, "agents.config.json"), JSON.stringify({
    includeSharedSkills: true, agents: { echo, gemini: { enabled: true, provider: "gemini" } },
  }));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, "src/server.js")], cwd: root,
    env: process.platform === "win32" ? { PATHEXT: process.env.PATHEXT } : {},
  }));
  const { tools } = await client.listTools();
  const inputs = name => tools.find(tool => tool.name === name).inputSchema.properties;
  assert.equal(inputs("ask_gemini").skills, undefined);
  assert.ok(inputs("list_agents"));
  const selection = await client.callTool({ name: "get_skills", arguments: { names: ["testing"], optional_only: true } });
  assert.equal(selection.content[0].text, "## testing/SKILL.md\nBODY-testing");
  for (const name of ["ask_echo", "ask_panel"]) {
    assert.equal(inputs(name).skills.type, "array");
    const call = skills => client.callTool({ name, arguments: { prompt: "review", skills } });
    const missing = await call(["missing"]);
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /unknown skill/);
    const result = await call(["testing", "testing"]);
    const text = result.content[0].text;
    assert.match(text, /BODY-programming-principles.*BODY-testing.*review/s);
    assert.equal(text.match(/BODY-testing/g).length, 1);
    assert.doesNotMatch(text, /BODY-unrelated/);
  }
});

test("an unrecognized mode fails before serving tools", () => {
  const result = spawnSync(process.execPath, [join(HUB_ROOT, "src/server.js")], {
    env: { ...process.env, AGENT_HUB_MODE: "skills-ony" }, encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /AGENT_HUB_MODE must be/);
});

for (const env of [
  { AGENT_HUB_MODE: "skills-only" },
  { AGENT_HUB_MODE: "full", AGENT_HUB_DEPTH: "1" },
  { AGENT_HUB_DEPTH: "2", AGENT_HUB_READ_ONLY: "1" },
]) test("MCP serves only skills without loading agent config " + JSON.stringify(env), async t => {
  const client = new Client({ name: "skills-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(HUB_ROOT, "src/server.js")],
    env: { ...env, AGENT_HUB_CONFIG: join(HUB_ROOT, "absent-config.json") },
  }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["get_skills"]);
  for (const name of ["ask_panel", "list_agents", "ask_codex"]) {
    const result = await client.callTool({ name, arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not found|unknown tool/i);
  }
  const call = args => client.callTool({ name: "get_skills", arguments: args });
  assert.equal((await call({})).content[0].text, getSkills());
  assert.equal((await call({ names: ["../outside"] })).isError, true);
});
