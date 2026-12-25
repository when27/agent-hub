import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { manage } from "./manager.js";
import { managerHome } from "./platform.js";
import { dshProfileSnapshot } from "../dsh-models.js";

function tempDir(t, prefix = "hub-provider-entry-") {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function doctorOptions(home, extra = {}) {
  return {
    action: "doctor",
    home,
    tempDir: join(home, "temp"),
    env: {},
    stateBase: home,
    local: true,
    commandExists: () => false,
    ...extra,
  };
}

function server(state, models = [], port = 11434, title = "Ollama") {
  return {
    title,
    port,
    url: `http://127.0.0.1:${port}/v1`,
    state,
    models,
  };
}

test("doctor --provider prints a YAML entry that DSH reads", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const events = await manage(doctorOptions(home, {
    provider: "ollama",
    env: { DSH_HOME: dshHome },
    findLocalModelServers: async () => [
      server("running", ["llama4:8b", 'say "hi"', "hash #1", "clean/model", "clean/model"]),
    ],
  }));
  assert.equal(events.length, 1);
  const event = events[0];
  assert.equal(event.id, "provider");
  assert.equal(event.status, "info");
  const text = event.message;
  assert.ok(text.includes(dshHome), "it names the folder in use");
  assert.match(text, /profiles\/headless\/cordis\.patch\.yml/);
  assert.match(text, /profiles\/desktop\/cordis\.patch\.yml/);
  assert.match(text, /OLLAMA_API_KEY/);
  const parsed = parse(text);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "llm-pi-ai");
  assert.equal(parsed[0].name, "@deepseek-ai/dsh-llm-pi-ai");
  const provider = parsed[0].config.providers.ollama;
  assert.equal(provider.apiKeyEnv, "OLLAMA_API_KEY");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.baseURL, "http://127.0.0.1:11434/v1");
  assert.deepEqual(provider.models.map((model) => model.id), [
    "llama4:8b",
    'say "hi"',
    "hash #1",
    "clean/model",
  ]);
  assert.deepEqual(fs.readdirSync(dshHome), [], "doctor only printed the entry and wrote no DSH file");

  const dir = join(dshHome, "profiles", "headless");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "cordis.patch.yml"), text);
  assert.equal(fs.existsSync(join(dshHome, "profiles", "desktop")), false, "doctor wrote no DSH profile itself");
  const snapshot = await dshProfileSnapshot(dshHome);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].profile, "headless");
  assert.equal(snapshot[0].unavailable, undefined);
  const saved = snapshot[0].providers.find((item) => item.provider === "ollama");
  assert.ok(saved);
  assert.equal(saved.baseURL, "http://127.0.0.1:11434/v1");
  assert.ok(saved.models.some((model) => model.id === "llama4:8b"));
  assert.equal(snapshot[0].skipped, true, "DSH skips model IDs with a quote or #");
});

test("a plain LM Studio provider entry is accepted by DSH discovery", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const events = await manage(doctorOptions(home, {
    provider: "lmstudio",
    findLocalModelServers: async () => [
      server("running", ["plain/model", "llama:3"], 1234, "LM Studio"),
    ],
  }));
  assert.equal(events[0].status, "info");
  const text = events[0].message;
  const parsed = parse(text);
  const provider = parsed[0].config.providers.lmstudio;
  assert.equal(provider.apiKeyEnv, "LMSTUDIO_API_KEY");
  assert.equal(provider.baseURL, "http://127.0.0.1:1234/v1");
  assert.match(text, /LMSTUDIO_API_KEY/);
  const dir = join(dshHome, "profiles", "desktop");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "cordis.patch.yml"), text);
  const snapshot = await dshProfileSnapshot(dshHome);
  assert.equal(snapshot[0].unavailable, undefined);
  assert.equal(snapshot[0].skipped, false);
  assert.deepEqual(
    snapshot[0].providers.map((item) => [item.provider, item.models.map((model) => model.id)]),
    [["lmstudio", ["plain/model", "llama:3"]]],
  );
});

test("doctor --provider reports a missing or empty server and rejects unknown names", async (t) => {
  const home = tempDir(t);
  const run = (provider, servers) => manage(doctorOptions(home, {
    provider,
    findLocalModelServers: async () => servers,
  }));
  const off = await run("ollama", [server("off")]);
  assert.equal(off.length, 1);
  assert.equal(off[0].status, "warning");
  assert.match(off[0].message, /does not answer/);
  const other = await run("ollama", [server("other")]);
  assert.equal(other[0].status, "warning");
  assert.match(other[0].message, /does not answer/);
  const empty = await run("ollama", [server("running", [])]);
  assert.equal(empty[0].status, "warning");
  assert.match(empty[0].message, /no models/i);
  await assert.rejects(
    () => run("nope", [server("running", ["model"])]),
    /Use --provider ollama or --provider lmstudio/,
  );
});

test("doctor --provider returns only the provider entry when the saved Node path is gone", async (t) => {
  const home = tempDir(t);
  const dir = managerHome(home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "state.json"), JSON.stringify({
    schema: 1,
    nodeCommand: join(home, "missing-node", "node.exe"),
    components: {},
    harnesses: {},
  }));
  const provider = await manage(doctorOptions(home, {
    provider: "ollama",
    findLocalModelServers: async () => [server("running", ["llama4:8b"])],
  }));
  assert.equal(provider.length, 1);
  assert.equal(provider[0].id, "provider");
  assert.equal(provider[0].status, "info");
  assert.match(provider[0].message, /providers:/);

  const plain = await manage(doctorOptions(home, {
    component: "settings", // keeps doctor to the checks without starting the MCP probe
    findLocalModelServers: async () => [],
    isPortFree: async () => true,
  }));
  assert.ok(plain.some((event) => event.id === "node" && event.status === "warning" &&
    /Configured runtime missing/.test(event.message)));
});
