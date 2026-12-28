import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { manage } from "./manager.js";
import { managerHome, realHome } from "./platform.js";
import { dshProfileSnapshot } from "../dsh-models.js";
import { addDshProviderEntry } from "./harnesses/dsh-profiles.js";
import { forRounds } from "../../dev/generated-input.js";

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

function dshProfileFile(dshHome, profile, text = null) {
  const dir = join(dshHome, "profiles", profile);
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "cordis.patch.yml");
  if (text !== null) fs.writeFileSync(file, text);
  return file;
}

function addOptions(home, dshHome, extra = {}) {
  return doctorOptions(home, {
    provider: "ollama",
    add: true,
    env: { DSH_HOME: dshHome },
    findLocalModelServers: async () => [
      server("running", ["llama4:8b", "clean/model", "clean/model"]),
    ],
    ...extra,
  });
}

function ollamaProvider() {
  return {
    apiKeyEnv: "OLLAMA_API_KEY",
    api: "openai-completions",
    baseURL: "http://127.0.0.1:11434/v1",
    models: [{ id: "llama4:8b" }, { id: "clean/model" }],
  };
}

function expectOldLinesKept(before, after, message) {
  const oldLines = before === "" ? [] : before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let index = 0;
  for (const line of newLines) {
    if (index < oldLines.length && line === oldLines[index]) index += 1;
  }
  assert.equal(index, oldLines.length, message ?? "every old line is kept in the same order");
}

function expectedWithProvider(oldValue, providerId, provider) {
  const expected = structuredClone(oldValue ?? []);
  const entry = expected.find((item) => item?.id === "llm-pi-ai");
  if (entry) entry.config.providers[providerId] = provider;
  else expected.push({
    id: "llm-pi-ai",
    name: "@deepseek-ai/dsh-llm-pi-ai",
    config: { providers: { [providerId]: provider } },
  });
  return expected;
}

function parseProfile(text) {
  // The yaml package used by these tests rejects a byte order mark directly before a list dash.
  return parse(text.replace(/^\uFEFF/, "")) ?? [];
}

test("doctor --provider --add creates the headless profile file, reports it and can be undone", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const file = dshProfileFile(dshHome, "headless");
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "provider");
  assert.equal(events[0].status, "info");
  assert.ok(events[0].message.startsWith(`Added the ollama provider to ${file}.`), events[0].message);
  assert.match(events[0].message, /OLLAMA_API_KEY/);
  assert.match(events[0].message, /any text/);
  assert.match(events[0].message, /restart/i);
  assert.match(events[0].message, /agent-hub rollback/);
  assert.equal(fs.existsSync(join(dshHome, "profiles", "desktop")), false);
  const snapshot = await dshProfileSnapshot(dshHome);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].profile, "headless");
  assert.equal(snapshot[0].unavailable, undefined);
  assert.deepEqual(
    snapshot[0].providers.map((item) => [item.provider, item.models.map((model) => model.id)]),
    [["ollama", ["llama4:8b", "clean/model"]]],
  );
  assert.equal(snapshot[0].skipped, false);

  const restored = await manage(doctorOptions(home, {
    action: "rollback",
    env: { DSH_HOME: dshHome },
  }));
  assert.ok(restored.some((event) => event.id === "rollback" && event.message === "1 changes restored"));
  assert.equal(fs.existsSync(file), false, "rollback removes the file it created");
  assert.equal(fs.existsSync(join(dshHome, "profiles", "headless")), true, "existing profile folder stays");
});

test("doctor --provider --add --profile picks desktop or headless and the default folder when DSH_HOME is unset", async (t) => {
  for (const profile of ["desktop", "headless"]) {
    const home = tempDir(t);
    const dshHome = tempDir(t, "hub-provider-dsh-");
    const file = dshProfileFile(dshHome, profile);
    const events = await manage(addOptions(home, dshHome, { profile }));
    assert.equal(events[0].status, "info", profile);
    assert.ok(events[0].message.includes(file), profile);
    assert.equal(fs.existsSync(file), true, profile);
  }
  const home = tempDir(t);
  const file = join(realHome(home), ".dsh", "profiles", "headless", "cordis.patch.yml");
  fs.mkdirSync(join(realHome(home), ".dsh", "profiles", "headless"), { recursive: true });
  const events = await manage(doctorOptions(home, {
    provider: "ollama",
    add: true,
    findLocalModelServers: async () => [server("running", ["llama4:8b"])],
  }));
  assert.equal(events[0].status, "info");
  assert.ok(events[0].message.includes(file));
  assert.equal(fs.existsSync(file), true);
});

test("doctor --provider --add keeps comments, other entries and other providers around llm-pi-ai", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const original = `# before everything
- id: other-entry
  name: other-plugin
  config:
    untouched: true
# before llm-pi-ai
- id: llm-pi-ai
  # inside before name
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    # inside before providers
    providers:
      # before other provider
      other:
        apiKeyEnv: OTHER_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:9999/v1
        models:
          - id: other-model
        # inside other provider
      # after other provider
    # after providers
  # after config
# after llm-pi-ai
- id: last-entry
  name: last-plugin
# final comment
`;
  const file = dshProfileFile(dshHome, "headless", original);
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events[0].status, "info", events[0].message);
  const next = fs.readFileSync(file, "utf8");
  expectOldLinesKept(original, next);
  for (const comment of [
    "# before everything", "# before llm-pi-ai", "# inside before name", "# inside before providers",
    "# before other provider", "# inside other provider", "# after other provider", "# after providers",
    "# after config", "# after llm-pi-ai", "# final comment",
  ]) {
    assert.ok(next.includes(comment), comment);
  }
  assert.deepEqual(parse(next), expectedWithProvider(parse(original), "ollama", ollamaProvider()));
  const parsed = parse(next);
  const pi = parsed.find((item) => item.id === "llm-pi-ai");
  assert.deepEqual(pi.config.providers.other, {
    apiKeyEnv: "OTHER_API_KEY",
    api: "openai-completions",
    baseURL: "http://127.0.0.1:9999/v1",
    models: [{ id: "other-model" }],
  });
  assert.deepEqual(pi.config.providers.ollama, ollamaProvider());
});

test("doctor --provider --add keeps CRLF, BOM and whether the file ended with a newline", async (t) => {
  const llmEntry = [
    `- id: llm-pi-ai`,
    `  name: "@deepseek-ai/dsh-llm-pi-ai"`,
    `  config:`,
    `    providers:`,
    `      other:`,
    `        apiKeyEnv: OTHER_API_KEY`,
    `        api: openai-completions`,
    `        baseURL: http://127.0.0.1:9999/v1`,
    `        models:`,
    `          - id: other-model`,
  ].join("\n");
  const otherEntry = `- id: other\n  name: other-plugin`;
  const cases = [
    { name: "BOM, CRLF and newline", text: `\uFEFF# mine\r\n- id: other\r\n  name: other-plugin\r\n`, eol: "\r\n" },
    { name: "BOM, CRLF and no newline", text: `\uFEFF${otherEntry.replaceAll("\n", "\r\n")}`, eol: "\r\n" },
    { name: "no BOM, LF and newline", text: `${otherEntry}\n`, eol: "\n" },
    { name: "no BOM, LF and no newline", text: otherEntry, eol: "\n" },
    {
      name: "BOM, CRLF llm-pi-ai entry",
      text: `\uFEFF${llmEntry.replaceAll("\n", "\r\n")}\r\n`,
      eol: "\r\n",
    },
    {
      name: "LF llm-pi-ai entry without final newline",
      text: llmEntry,
      eol: "\n",
    },
  ];
  for (const item of cases) {
    const home = tempDir(t);
    const dshHome = tempDir(t, "hub-provider-dsh-");
    const file = dshProfileFile(dshHome, "headless", item.text);
    const events = await manage(addOptions(home, dshHome));
    assert.equal(events[0].status, "info", `${item.name}: ${events[0].message}`);
    const next = fs.readFileSync(file, "utf8");
    assert.equal(next.startsWith("\uFEFF"), item.text.startsWith("\uFEFF"), `${item.name}: BOM`);
    assert.equal(/(?:\r?\n)$/.test(next), /(?:\r?\n)$/.test(item.text), `${item.name}: final newline`);
    if (item.eol === "\r\n") assert.equal(/(?<!\r)\n/.test(next), false, `${item.name}: no lone LF`);
    expectOldLinesKept(item.text, next, item.name);
    assert.deepEqual(parseProfile(next), expectedWithProvider(parseProfile(item.text), "ollama", ollamaProvider()), item.name);
  }
});

test("doctor --provider --add run twice says it is already there and keeps the file", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const file = dshProfileFile(dshHome, "headless", "# mine\n");
  const first = await manage(addOptions(home, dshHome));
  assert.equal(first[0].status, "info");
  const afterFirst = fs.readFileSync(file, "utf8");
  const second = await manage(addOptions(home, dshHome));
  assert.equal(second.length, 1);
  assert.equal(second[0].status, "info");
  assert.match(second[0].message, /The ollama provider is already there in /);
  assert.match(second[0].message, /Nothing was changed\./);
  assert.equal(fs.readFileSync(file, "utf8"), afterFirst);
  assert.equal((parse(afterFirst)[0].config.providers.ollama.models).length, 2);
});

test("doctor --provider --add reports a differing provider and changes nothing", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const original = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      ollama:
        apiKeyEnv: OLLAMA_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:9999/v1
        models:
          - id: old-model
`;
  const file = dshProfileFile(dshHome, "headless", original);
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events[0].status, "warning");
  assert.match(events[0].message, /The ollama provider is already in /);
  assert.match(events[0].message, /differs/);
  assert.match(events[0].message, /by hand/);
  assert.ok(events[0].message.includes("- id: llm-pi-ai"), "it prints the snippet");
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("doctor --provider --add refuses malformed or unsafe files, prints the snippet and changes nothing", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const plugin = `name: "@deepseek-ai/dsh-llm-pi-ai"`;
  const cases = [
    ["invalid YAML", "- [bad\n", /not valid YAML/],
    ["not a list", "id: llm-pi-ai\n", /not a YAML list/],
    ["flow empty list", "[]\n", /flow-style YAML list/],
    ["flow list", "[{ id: llm-pi-ai }]\n", /flow-style YAML list/],
    ["anchor", `- id: llm-pi-ai\n  ${plugin}\n  config:\n    providers: &all\n      other:\n        apiKeyEnv: X\n`, /anchors, aliases or tags/],
    ["alias", "- id: other\n  name: &shared x\n- id: second\n  name: *shared\n", /anchors, aliases or tags/],
    ["tag", `- id: llm-pi-ai\n  name: !custom "@deepseek-ai/dsh-llm-pi-ai"\n`, /anchors, aliases or tags/],
    ["flow providers", `- id: llm-pi-ai\n  ${plugin}\n  config:\n    providers: {}\n`, /no plain config\.providers mapping/],
    ["flow config", `- id: llm-pi-ai\n  ${plugin}\n  config: { providers: {} }\n`, /no plain config mapping/],
    ["missing providers", `- id: llm-pi-ai\n  ${plugin}\n  config:\n    other: 1\n`, /no plain config\.providers mapping/],
    ["middle name", `- id: other\n  ${plugin}\n  config:\n    providers:\n      a:\n        apiKeyEnv: A\n`, /shape this command does not support/],
    ["two llm-pi-ai entries", `- id: llm-pi-ai\n  ${plugin}\n  config:\n    providers:\n      a:\n        apiKeyEnv: A\n- id: llm-pi-ai\n  ${plugin}\n  config:\n    providers:\n      b:\n        apiKeyEnv: B\n`, /more than one llm-pi-ai entry/],
    ["an entry that is a number", "- 42\n", /list entry without any fields/],
    ["an empty entry", `- id: other\n  ${plugin.replace("llm-pi-ai", "x")}\n-\n`, /list entry without any fields/],
    ["another encoding", Buffer.from("# caf\u00e9\n- id: other\n", "latin1"), /not UTF-8 text/],
    ["cut in the middle of a letter", Buffer.from("- id: other # \u00e9").subarray(0, -1), /not UTF-8 text/],
    ["too long afterwards", `#${"x".repeat(4 * 1024 * 1024 - 2)}\n`, /would be larger than 4 MiB/],
    ["too long already", `#${"x".repeat(4 * 1024 * 1024)}\n`, /is larger than 4 MiB/],
  ];
  for (const [name, text, reason] of cases) {
    const file = dshProfileFile(dshHome, "headless", text);
    const events = await manage(addOptions(home, dshHome));
    assert.equal(events.length, 1, name);
    assert.equal(events[0].status, "warning", `${name}: ${events[0].message}`);
    assert.match(events[0].message, reason, name);
    assert.ok(events[0].message.includes("Paste this into profiles/headless/cordis.patch.yml"), `${name}: snippet`);
    assert.ok(events[0].message.includes("OLLAMA_API_KEY"), `${name}: snippet`);
    assert.ok(fs.readFileSync(file).equals(Buffer.from(text)), `${name}: file unchanged`);
  }
});

test("doctor --provider --add does not guess what a relative DSH_HOME means", async (t) => {
  const home = tempDir(t);
  const file = dshProfileFile(join(home, "dsh"), "headless", "- id: other\n");
  const [event] = await manage(addOptions(home, "dsh"));
  assert.equal(event.status, "warning");
  assert.match(event.message, /DSH_HOME is "dsh".*Set it to a full path/);
  assert.ok(event.message.includes("Paste this into"));
  assert.equal(fs.readFileSync(file, "utf8"), "- id: other\n");
  if (process.platform !== "win32") return;
  for (const folder of ["\\profiles", "/profiles"]) { // on whichever drive is the current one
    assert.match((await manage(addOptions(home, folder)))[0].message, /Set it to a full path/);
  }
});

test("doctor --provider --add needs an existing profile folder and says to open DeepSeek Harness once", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "warning");
  assert.match(events[0].message, /Open DeepSeek Harness once/);
  assert.ok(events[0].message.includes("- id: llm-pi-ai"), "it prints the snippet");
  assert.equal(fs.existsSync(join(dshHome, "profiles")), false, "it creates no profile folder");
});

test("doctor --provider --add refuses a linked profile file", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const dir = join(dshHome, "profiles", "headless");
  fs.mkdirSync(dir, { recursive: true });
  const target = join(dshHome, "target.yml");
  const original = "# untouched\n";
  fs.writeFileSync(target, original);
  const file = join(dir, "cordis.patch.yml");
  try {
    fs.symlinkSync(target, file, "file");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(error.code)) throw error;
    if (process.platform === "win32") {
      fs.rmSync(dir, { recursive: true, force: true });
      const realDir = join(dshHome, "real-profile");
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(join(realDir, "cordis.patch.yml"), original);
      fs.mkdirSync(join(dshHome, "profiles"), { recursive: true });
      fs.symlinkSync(realDir, dir, "junction");
      if (!fs.lstatSync(dir).isSymbolicLink()) return t.skip("this environment did not create a usable junction");
      const events = await manage(addOptions(home, dshHome));
      assert.equal(events[0].status, "warning");
      assert.match(events[0].message, /link/);
      assert.ok(events[0].message.includes("OLLAMA_API_KEY"), "it prints the snippet");
      assert.equal(fs.readFileSync(join(realDir, "cordis.patch.yml"), "utf8"), original);
      assert.equal(fs.lstatSync(dir).isSymbolicLink(), true);
      return;
    }
    return t.skip("this system does not allow creating symbolic links for the test: " + error.code);
  }
  if (!fs.lstatSync(file).isSymbolicLink()) return t.skip("this environment did not create a usable symbolic link");
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events[0].status, "warning");
  assert.match(events[0].message, /link/);
  assert.ok(events[0].message.includes("OLLAMA_API_KEY"), "it prints the snippet");
  assert.equal(fs.readFileSync(target, "utf8"), original);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
});

test("doctor --provider --add writes LM Studio with its own provider ID and key variable", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const file = dshProfileFile(dshHome, "headless");
  const events = await manage(doctorOptions(home, {
    provider: "lmstudio",
    add: true,
    env: { DSH_HOME: dshHome },
    findLocalModelServers: async () => [server("running", ["plain/model"], 1234, "LM Studio")],
  }));
  assert.equal(events[0].status, "info", events[0].message);
  assert.match(events[0].message, /LMSTUDIO_API_KEY/);
  const parsed = parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(parsed[0].config.providers.lmstudio, {
    apiKeyEnv: "LMSTUDIO_API_KEY",
    api: "openai-completions",
    baseURL: "http://127.0.0.1:1234/v1",
    models: [{ id: "plain/model" }],
  });
});

test("doctor --provider --add refuses a profile file that reports as a link", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const original = "# mine\n- id: other\n  name: x\n";
  const file = dshProfileFile(dshHome, "headless", original);
  const originalLstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (path, ...rest) => {
    if (path === file) return { isSymbolicLink: () => true };
    return originalLstat(path, ...rest);
  });
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "warning");
  assert.match(events[0].message, /link/);
  assert.ok(events[0].message.includes("OLLAMA_API_KEY"), "it prints the snippet");
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("doctor --provider --add refuses a folder where the profile file should be", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const file = join(dshHome, "profiles", "headless", "cordis.patch.yml");
  fs.mkdirSync(file, { recursive: true });
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "warning");
  assert.match(events[0].message, /link or not a regular file/);
  assert.ok(events[0].message.includes("OLLAMA_API_KEY"), "it prints the snippet");
  assert.equal(fs.statSync(file).isDirectory(), true);
});

test("doctor --provider --add --dry-run plans the change without writing or locking", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const original = "# mine\n- id: other\n  name: x\n";
  const file = dshProfileFile(dshHome, "headless", original);
  const events = await manage(addOptions(home, dshHome, { dryRun: true }));
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "planned");
  assert.ok(events[0].message.startsWith(`Would add the ollama provider to ${file}.`));
  assert.match(events[0].message, /OLLAMA_API_KEY/);
  assert.match(events[0].message, /agent-hub rollback/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.existsSync(managerHome(home)), false, "dry run takes no manager lock");

  const newDsh = tempDir(t, "hub-provider-dsh-");
  dshProfileFile(newDsh, "headless");
  const plannedNew = await manage(addOptions(home, newDsh, { dryRun: true }));
  assert.equal(plannedNew[0].status, "planned");
  assert.equal(fs.existsSync(join(newDsh, "profiles", "headless", "cordis.patch.yml")), false);
});

test("doctor --provider --add restores the old file and removes temporary files when a write fails", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const original = "# mine\n- id: other\n  name: x\n";
  const file = dshProfileFile(dshHome, "headless", original);
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args) => {
    if (args[1] === file) throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
    return originalRename(...args);
  });
  await assert.rejects(() => manage(addOptions(home, dshHome)), /injected rename failure/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(
    fs.readdirSync(join(dshHome, "profiles", "headless")),
    ["cordis.patch.yml"],
    "no temporary file stays beside the profile",
  );
  const managerDir = managerHome(home);
  assert.equal(fs.existsSync(join(managerDir, "pending")), false);
  assert.equal(fs.existsSync(join(managerDir, "last")), false);
});

test("doctor --provider --add removes the journal when the profile changed before the write", async (t) => {
  const home = tempDir(t);
  const dshHome = tempDir(t, "hub-provider-dsh-");
  const original = "# mine\n- id: other\n  name: x\n";
  const file = dshProfileFile(dshHome, "headless", original);
  const originalOpen = fs.openSync;
  let changed = false;
  t.mock.method(fs, "openSync", (path, ...rest) => {
    const fd = originalOpen(path, ...rest);
    if (!changed && typeof path === "string" && path.startsWith(file + ".") && path.endsWith(".tmp")) {
      changed = true;
      fs.writeFileSync(file, "# changed by another program\n");
    }
    return fd;
  });
  await assert.rejects(() => manage(addOptions(home, dshHome)), /File changed during update/);
  assert.equal(fs.readFileSync(file, "utf8"), "# changed by another program\n");
  const managerDir = managerHome(home);
  assert.equal(fs.existsSync(join(managerDir, "pending")), false, "the journal is gone");
  const events = await manage(addOptions(home, dshHome));
  assert.equal(events[0].status, "info", events[0].message);
});

test("doctor refuses --add and --profile without --provider and unknown profiles", async (t) => {
  const { cli } = await import("../../bin/updater.js");
  await assert.rejects(
    () => cli(["doctor", "--add"]),
    /Use --add with --provider ollama or --provider lmstudio\./,
  );
  await assert.rejects(
    () => cli(["doctor", "--profile", "desktop"]),
    /Use --profile with --provider ollama or --provider lmstudio\./,
  );
  await assert.rejects(
    () => cli(["doctor", "--provider", "ollama", "--profile", "acp"]),
    /Use --profile headless or --profile desktop\./,
  );
  await assert.rejects(
    () => cli(["doctor", "--provider", "ollama", "--add", "--profile", "acp"]),
    /Use --profile headless or --profile desktop\./,
  );
  const home = tempDir(t);
  await assert.rejects(
    () => manage({ ...doctorOptions(home), add: true }),
    /Use --add with --provider ollama or --provider lmstudio\./,
  );
  await assert.rejects(
    () => manage({ ...doctorOptions(home), provider: "ollama", add: true, profile: "acp" }),
    /Use --profile headless or --profile desktop\./,
  );
  assert.equal(fs.existsSync(managerHome(home)), false, "refused options change nothing");
});

test("property: adding a provider with comments keeps every old line and the old data plus the provider (seeded)", async (t) => {
  const provider = ollamaProvider();
  const rounds = await forRounds(60, (random, round) => {
    const eol = random.chance(0.5) ? "\r\n" : "\n";
    const bom = random.chance(0.5) ? "\uFEFF" : "";
    const finalNewline = random.chance(0.7);
    const lines = [];
    if (random.chance(0.7)) lines.push("# header " + random.int(100));
    if (random.chance(0.6)) {
      if (random.chance(0.5)) lines.push("# before entry");
      lines.push("- id: llm-pi-ai");
      if (random.chance(0.5)) lines.push("  # inside entry");
      lines.push('  name: "@deepseek-ai/dsh-llm-pi-ai"');
      lines.push("  config:");
      if (random.chance(0.4)) lines.push("    # before providers");
      lines.push("    providers:");
      const count = 1 + random.int(4);
      for (let index = 0; index < count; index += 1) {
        if (random.chance(0.4)) lines.push("      # before provider");
        lines.push(`      other${index}:`);
        lines.push(`        apiKeyEnv: OTHER_${index}`);
        lines.push("        api: openai-completions");
        lines.push(`        baseURL: http://127.0.0.1:${2000 + index}/v1`);
        lines.push("        models:");
        lines.push(`          - id: model${index}`);
      }
      if (random.chance(0.4)) lines.push("      # after providers");
      if (random.chance(0.4)) lines.push("    # after config");
      if (random.chance(0.4)) lines.push("# after entry");
    } else {
      const count = random.int(3);
      for (let index = 0; index < count; index += 1) {
        if (random.chance(0.5)) lines.push("# before other entry");
        lines.push(`- id: other${index}`);
        lines.push("  name: other-plugin");
      }
    }
    if (lines.length === 0) lines.push("# only a comment");
    const body = lines.join(eol) + (finalNewline ? eol : "");
    const text = bom + body;
    const result = addDshProviderEntry(text, "ollama", provider);
    assert.equal(result.status, "added", `round ${round}: ${result.reason}\n${JSON.stringify(text)}`);
    const next = result.text;
    assert.equal(next.startsWith(bom), true, `round ${round}: BOM`);
    assert.equal(/(?:\r?\n)$/.test(next), finalNewline, `round ${round}: final newline`);
    if (eol === "\r\n" && body.includes("\r\n")) {
      assert.equal(/(?<!\r)\n/.test(next), false, `round ${round}: no lone LF`);
    }
    expectOldLinesKept(text, next, `round ${round}: old lines stay in order`);
    assert.deepEqual(parseProfile(next), expectedWithProvider(parseProfile(text), "ollama", provider), `round ${round}`);
  });
  assert.ok(rounds > 0);
});
