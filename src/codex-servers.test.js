import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { codexWithoutServers } from "./codex-servers.js";

const EXTRAS = ["plugins", "apps", "computer_use", "browser_use", "browser_use_external", "in_app_browser"].flatMap((name) => ["-c", `features.${name}=false`]);
const SERVER = fileURLToPath(new URL("./server.js", import.meta.url));
const serverOff = (name) => ["-c", `mcp_servers.${name}.enabled=false`];

/** A Codex that knows `servers` and, like the real one, does not start with an extra that it does not have. */
function standIn(servers, { unknown = [], answer } = {}) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env });
    if (args.some((arg) => unknown.some((name) => arg === `features.${name}=false`))) return { ok: false, exitCode: 1 };
    return { ok: true, stdout: answer ?? JSON.stringify(servers.map((name) => ({ name, enabled: true, transport: { type: "stdio", command: "node", args: [name === "agent-hub" ? SERVER : `${name}.js`] } }))) };
  };
  return { run, calls };
}

const CODEX = process.execPath; // a program that is there on every computer
const env = { PATH: "", ONLY: "what the helper gets" };

test("Codex says which servers it has in the folder, and all but the hub's are switched off", async () => {
  const { run, calls } = standIn(["agent-hub", "node_repl", "of the project"]);
  assert.deepEqual(await codexWithoutServers(CODEX, { folder: "/work", env, run }), [...EXTRAS, ...serverOff("node_repl"), ...serverOff("of the project")]);
  assert.deepEqual(calls, [{ command: CODEX, args: [...EXTRAS, "mcp", "list", "--json"], cwd: "/work", env }]);
});

test("a server that is switched off already is no reason to do or refuse anything", async () => {
  const { run } = standIn([], { answer: JSON.stringify([{ name: "my.server", enabled: false }, { name: "off", enabled: false }, { name: "files", enabled: true }, { name: "older" }]) });
  assert.deepEqual(await codexWithoutServers(CODEX, { folder: "/work", env, run }), [...EXTRAS, ...serverOff("files"), ...serverOff("older")]);
});

test("a server that only calls itself agent-hub is switched off too", async () => {
  for (const transport of [undefined, { url: "https://example.invalid" }, { command: "npx", args: ["server"] }, { command: "node", args: [fileURLToPath(import.meta.url)] }]) {
    const { run } = standIn([], { answer: JSON.stringify([{ name: "agent-hub", transport }]) });
    assert.deepEqual(await codexWithoutServers(CODEX, { folder: "/work", env, run }), [...EXTRAS, ...serverOff("agent-hub")]);
  }
});

test("the hub under another name is a second connection, and is switched off", async () => {
  const { run } = standIn([], { answer: JSON.stringify([{ name: "my-hub", transport: { command: "node", args: [SERVER] } }]) });
  assert.deepEqual(await codexWithoutServers(CODEX, { folder: "/work", env, run }), [...EXTRAS, ...serverOff("my-hub")]);
});

test("a Codex without some of the extras still loses the others and its servers", async () => {
  const { run } = standIn(["agent-hub", "files"], { unknown: ["apps", "in_app_browser"] });
  const known = EXTRAS.filter((_, index) => ![2, 3, 10, 11].includes(index));
  assert.deepEqual(await codexWithoutServers(CODEX, { folder: "/work", env, run }), [...known, ...serverOff("files")]);
});

test("without a usable list, or with a server that Codex can't switch off, the helper does not start", async () => {
  for (const answer of ["No MCP servers", "{}", "null", "[{}]", '[{"name":7}]', ""]) {
    await assert.rejects(codexWithoutServers(CODEX, { folder: "/work", env, run: standIn([], { answer }).run }), /did not say which MCP servers/, answer);
  }
  const { run } = standIn(["files"], { unknown: ["apps"] });
  const slow = async (command, args, options) => (args.length === 5 && args.includes("features.plugins=false") ? { ok: false } : run(command, args, options));
  await assert.rejects(codexWithoutServers(CODEX, { folder: "/work", env, run: slow }), /did not say which MCP servers/, "too slow is not unknown");
  await assert.rejects(codexWithoutServers(CODEX, { folder: "/work", env, run: async () => ({ ok: false, exitCode: 1 }) }), /did not say which MCP servers/);
  await assert.rejects(codexWithoutServers(CODEX, { folder: "/work", env, run: standIn(["agent-hub", "my.server"]).run }), /"my\.server".*dot/);
  await assert.rejects(codexWithoutServers(CODEX, { folder: "/work", env, run: standIn(["agent-hub", "a=b"]).run }), /"a=b".*because of the = in the name/);
  assert.deepEqual(await codexWithoutServers(CODEX, { folder: "/work", env, run: standIn([]).run }), EXTRAS);
});
