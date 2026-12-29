import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT } from "./config.js";
import { CORE_LIMIT, DESCRIPTION_LIMIT, coreRules, getSkills, rawDescription, skillTopics } from "./skills.js";

test("the index lists every skill but core and never includes skill text", t => {
  const root = mkdtempSync(join(tmpdir(), "hub-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(getSkills([], root), /Skill index.*\n- none$/s);
  assert.doesNotMatch(getSkills([], root), /Core rules/);
  for (const name of ["coding", "writing", "core"]) mkdirSync(join(root, name));
  writeFileSync(join(root, "core", "SKILL.md"), "CORE-RULE");
  writeFileSync(join(root, "coding", "SKILL.md"), "CODING-BODY");
  writeFileSync(join(root, "coding", "description.txt"), "Use before\n  editing code");
  writeFileSync(join(root, "writing", "SKILL.md"), "WRITING-BODY");
  // Not a skill: bad folder names and loose files are ignored.
  mkdirSync(join(root, "Bad_Name"));
  writeFileSync(join(root, "loose.md"), "LOOSE");
  const index = getSkills([], root);
  assert.match(index, /Core rules.*CORE-RULE.*Skill index/s);
  assert.match(index, /^- coding: Use before editing code$/m);
  // An undescribed skill stays discoverable.
  assert.match(index, /^- writing: no description; load it/m);
  assert.doesNotMatch(index, /^- core:|Bad_Name|LOOSE|CODING-BODY|WRITING-BODY/m);
});

test("names return only those skills' text, once each, in filename order", t => {
  const root = mkdtempSync(join(tmpdir(), "hub-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "coding"));
  mkdirSync(join(root, "empty"));
  writeFileSync(join(root, "coding", "b.md"), "second");
  writeFileSync(join(root, "coding", "a.md"), "first");
  writeFileSync(join(root, "coding", "description.txt"), "DESCRIPTION");
  writeFileSync(join(root, "coding", "SKILL.md.new"), "STALE NEW VERSION");
  writeFileSync(join(root, "coding", "description.txt.new"), "STALE DESCRIPTION");
  const text = getSkills(["coding", "coding"], root);
  assert.equal(text, "## coding/a.md\nfirst\n\n## coding/b.md\nsecond");
  assert.doesNotMatch(getSkills([], root), /STALE/);
  assert.doesNotMatch(text, /STALE/);
  // Changes show up on the next read.
  writeFileSync(join(root, "coding", "a.md"), "updated");
  assert.match(getSkills(["coding"], root), /updated/);
  assert.throws(() => getSkills(["empty"], root), /No Markdown/);
  writeFileSync(join(root, "empty", "SKILL.md"), "  \n");
  assert.throws(() => getSkills(["empty"], root), /Empty skill file/);
  for (const name of ["../coding", "missing", "coding/a.md"]) {
    assert.throws(() => getSkills([name], root), /unknown skill/);
  }
});

test("a topic is loaded alone, and the skill itself only names its topics", t => {
  const root = mkdtempSync(join(tmpdir(), "hub-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["notes", "plain"]) {
    mkdirSync(join(root, name, "topics"), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), "BODY-" + name);
  }
  writeFileSync(join(root, "notes", "topics", "rust.md"), "RUST-BODY\n");
  writeFileSync(join(root, "notes", "topics", "go.md"), "GO-BODY");
  writeFileSync(join(root, "notes", "topics", "Not a topic.md"), "HIDDEN");
  writeFileSync(join(root, "notes", "topics", "empty.md"), " ");
  assert.equal(getSkills(["notes"], root), "## notes/SKILL.md\nBODY-notes\n\nTopics, each loaded alone with get_skills: notes/empty, notes/go, notes/rust");
  assert.equal(getSkills(["plain"], root), "## plain/SKILL.md\nBODY-plain");
  assert.equal(getSkills(["notes/rust", "notes/rust", "plain"], root), "## notes/rust\nRUST-BODY\n\n## plain/SKILL.md\nBODY-plain");
  assert.doesNotMatch(getSkills([], root), /rust|RUST/, "topics stay out of the index");
  assert.throws(() => getSkills(["notes/empty"], root), /Empty skill file: empty\.md/);
  assert.throws(() => getSkills(["notes/cobol"], root), /unknown skill: notes\/cobol\. Topics of notes: empty, go, rust\./);
  for (const name of ["notes/../plain", "notes/rust/x", "notes/rust.md", "notes/", "/rust", "core/rust", "plain/rust"]) {
    assert.throws(() => getSkills([name], root), /unknown skill|core is always included/, name);
  }
});

test("each language page is short enough to be worth loading", () => {
  const topics = skillTopics("language-notes");
  assert.ok(topics.length >= 14);
  for (const topic of topics) {
    const text = getSkills(["language-notes/" + topic]);
    assert.ok(Buffer.byteLength(text) <= 3072, topic + " has " + Buffer.byteLength(text) + " bytes");
    assert.match(text, /^Check/m, topic + " does not say how to check code");
  }
});

test("core is capped at runtime, counts every core file, and is never loaded by name", t => {
  const root = mkdtempSync(join(tmpdir(), "hub-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "core"));
  writeFileSync(join(root, "core", "a.md"), "x".repeat(CORE_LIMIT - 10));
  assert.equal(coreRules(root).length, CORE_LIMIT - 10);
  // A second file pushes the total over: every path that inlines core fails loudly.
  writeFileSync(join(root, "core", "b.md"), "y".repeat(20));
  assert.throws(() => coreRules(root), /over the 2048-byte limit/);
  assert.throws(() => getSkills([], root), /over the 2048-byte limit/);
  rmSync(join(root, "core", "b.md"));
  assert.throws(() => getSkills(["core"], root), /core is always included/);
  // An empty core folder is a broken catalog, not silently no rules.
  writeFileSync(join(root, "core", "a.md"), "\n");
  assert.throws(() => coreRules(root), /Empty skill file/);
});

test("an oversized description is ignored and a long one is cut to the index limit", t => {
  const root = mkdtempSync(join(tmpdir(), "hub-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["big", "long"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "SKILL.md"), "body");
  }
  writeFileSync(join(root, "big", "description.txt"), "x".repeat(1025));
  writeFileSync(join(root, "long", "description.txt"), "y".repeat(500));
  const index = getSkills([], root);
  assert.match(index, /^- big: no description/m);
  assert.match(index, new RegExp("^- long: y{180}$", "m"));
});

test("the installed core rules stay short and every shipped skill is indexed with a trigger", () => {
  assert.ok(Buffer.byteLength(coreRules()) <= CORE_LIMIT, "skills/core is over the inline limit");
  for (const name of ["programming-principles", "testing", "auditing", "debloating", "agent-hub-use", "agent-hub-development", "language-notes", "skill-writing", "rea"]) {
    assert.match(getSkills(), new RegExp("^- " + name + ": Use before \\S+", "m"));
    const { length } = rawDescription(join(HUB_ROOT, "skills"), name);
    assert.ok(length <= DESCRIPTION_LIMIT, name + " has a description the index would cut: " + length);
    assert.match(getSkills([name]), new RegExp("^## " + name + "/SKILL\\.md\\n# \\S"));
  }
  assert.doesNotMatch(getSkills(), /^## /m, "the index must not carry skill text");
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
    // A probe start leaves no server record of this copy in the real home folder.
    env: { AGENT_HUB_MANAGER_PROBE: "1", ...process.platform === "win32" && { PATHEXT: process.env.PATHEXT } },
  }));
  const { tools } = await client.listTools();
  const inputs = name => tools.find(tool => tool.name === name).inputSchema.properties;
  assert.equal(inputs("ask_gemini").skills, undefined);
  assert.ok(inputs("list_agents"));
  // optional_only is ignored now; older callers still get the named text.
  for (const args of [{ names: ["testing"] }, { names: ["testing"], optional_only: true }]) {
    const selection = await client.callTool({ name: "get_skills", arguments: args });
    assert.equal(selection.content[0].text, "## testing/SKILL.md\nBODY-testing");
  }
  const index = (await client.callTool({ name: "get_skills", arguments: {} })).content[0].text;
  assert.match(index, /^- programming-principles: .*^- testing: .*^- unrelated: /ms);
  assert.doesNotMatch(index, /BODY-/);
  for (const name of ["ask_echo", "ask_panel"]) {
    assert.equal(inputs(name).skills.type, "array");
    const call = skills => client.callTool({ name, arguments: { prompt: "review", skills } });
    const missing = await call(["missing"]);
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /unknown skill/);
    const result = await call(["testing", "testing"]);
    const text = result.content[0].text;
    // The helper gets the whole index but only the selected text; nothing is preloaded by default.
    assert.match(text, /- unrelated: .*BODY-testing.*review/s);
    assert.equal(text.match(/BODY-testing/g).length, 1);
    assert.doesNotMatch(text, /BODY-unrelated|BODY-programming-principles/);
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
  const stateDir = mkdtempSync(join(tmpdir(), "hub-skills-state-"));
  const oldStateDir = process.env.AGENT_HUB_STATE_DIR;
  process.env.AGENT_HUB_STATE_DIR = stateDir; // for the expected texts below, which name the skills of plugins as well
  t.after(async () => {
    if (oldStateDir === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = oldStateDir;
    await client.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(HUB_ROOT, "src/server.js")],
    // Without a folder of its own, it would count its skills on the real leader board.
    env: { ...env, AGENT_HUB_CONFIG: join(HUB_ROOT, "absent-config.json"), AGENT_HUB_STATE_DIR: stateDir },
  }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["get_skills"]);
  for (const name of ["ask_panel", "list_agents", "list_models", "ask_codex"]) {
    const result = await client.callTool({ name, arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not found|unknown tool/i);
  }
  // dsh can issue several requests concurrently. A rejected call still needs
  // its own MCP response, and the other IDs must get their respective results.
  const call = args => client.callTool({ name: "get_skills", arguments: args }, undefined, { timeout: 5000 });
  const [index, invalid, skill] = await Promise.all([
    call({}),
    call({ names: ["../outside"] }),
    call({ names: ["programming-principles"] }),
  ]);
  assert.equal(index.content[0].text, getSkills());
  assert.equal(invalid.isError, true);
  assert.equal(skill.content[0].text, getSkills(["programming-principles"]));
});
