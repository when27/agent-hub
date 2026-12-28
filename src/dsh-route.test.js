import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  ALIBABA_EFFORTS, ALIBABA_MODELS, dshDefaultModelPatch, dshRoutePatch, dshRoutePath,
  dshSavedRoutePaths, parseRoutePlaceholder, resolveDshRoute,
} from "./dsh-route.js";
import { dshProfiles } from "./dsh-models.js";
import { effortArgs, hubArgument, loadConfig, HUB_ROOT } from "./config.js";
import { openSession } from "./sessions.js";
import { panelMembers } from "./panel.js";

const outDir = mkdtempSync(join(tmpdir(), "hub-dsh-route-"));
// Generated route files go under the state folder; keep them out of the repository.
process.env.AGENT_HUB_STATE_DIR = join(outDir, "state");
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));

test("the route patch names the Alibaba provider, the model and the effort, and nothing else", () => {
  const text = dshRoutePatch("qwen4-max", "medium");
  assert.match(text, /^- id: agent-default-model$/m);
  assert.match(text, /^ {4}provider: alibaba-deepseek$/m);
  assert.match(text, /^ {4}model: qwen4-max$/m);
  assert.match(text, /^ {4}reasoningEffort: medium$/m);
  // Without an effort the layer leaves reasoning to the model's own default.
  assert.doesNotMatch(dshRoutePatch("glm-5.4"), /reasoningEffort/);
  // No key or URL ever ends up in a generated file.
  assert.doesNotMatch(text, /apiKey|baseURL|https?:/i);
});

test("the route patch fails closed on a model or effort it does not know", () => {
  for (const model of ["gpt-9", "", "qwen4-max\n- id: x", undefined]) assert.throws(() => dshRoutePatch(model), /Unknown Alibaba model/, String(model));
  for (const effort of ["xhigh", "--evil", "high\n"]) assert.throws(() => dshRoutePatch("qwen4-max", effort), /Unknown Alibaba effort/, effort);
});

test("a route file is written once per content and is stable between calls", () => {
  const first = dshRoutePath("glm-5.4", "high", outDir);
  assert.match(first.split(/[\\/]/).at(-1), /^[a-f0-9]{64}\.patch\.yml$/);
  assert.equal(dshRoutePath("glm-5.4", "high", outDir), first);
  assert.equal(readFileSync(first, "utf8"), dshRoutePatch("glm-5.4", "high"));
  assert.notEqual(dshRoutePath("glm-5.4", "low", outDir), first);
  assert.notEqual(dshRoutePath("glm-5.4", undefined, outDir), first);
  assert.deepEqual(readdirSync(outDir).filter((name) => name.endsWith(".tmp")), []);
});

test("the placeholder parses a model with an optional effort and nothing looser", () => {
  assert.deepEqual(parseRoutePlaceholder("{dshRoute:qwen4-max}"), { model: "qwen4-max", effort: undefined });
  assert.deepEqual(parseRoutePlaceholder("{dshRoute:glm-5.4:max}"), { model: "glm-5.4", effort: "max" });
  for (const bad of ["{dshRoute}", "{dshRoute:}", "{dshRoute:a:b:c}", "dshRoute:a", "{dshRoute:a}x"]) {
    assert.equal(parseRoutePlaceholder(bad), undefined, bad);
  }
  assert.throws(() => hubArgument("{dshRoute:a:b:c}"), /Malformed dsh route placeholder/);
  assert.throws(() => hubArgument("{dshRoute:unknown-model}"), /Unknown Alibaba model/);
});

test("shipped config: each Alibaba route layers provider, then model, then effort, after the hub's patch", () => {
  const routes = [
    ["qwen", shipped.agents.qwen, "qwen4-max"],
    ["glm", shipped.agents.glm, "glm-5.4"],
    ["deepseek alibaba", { ...shipped.agents.deepseek, ...shipped.agents.deepseek.alibaba }, "deepseek-v4.1-flash-1214"],
  ];
  assert.deepEqual(routes.map(([, , model]) => model).sort(), [...ALIBABA_MODELS].sort());
  for (const [name, agent, model] of routes) {
    assert.equal(agent.model, model, name);
    assert.deepEqual(agent.efforts, ALIBABA_EFFORTS, name);
    const layers = agent.args.flatMap((arg, i) => (agent.args[i - 1] === "--patch" ? [arg] : []));
    assert.deepEqual(layers.slice(0, 3).map((layer) => layer.replace("{hubRoot}/", "")),
      ["dsh/headless.patch.yml", "dsh/lean.patch.yml", "dsh/alibaba.patch.yml"], name);
    assert.equal(layers[3], `{dshRoute:${model}}`, name);
    assert.ok(agent.args.includes("{effort}") && agent.args.includes("{mode}"), name);
    for (const level of agent.efforts) {
      const [flag, file] = effortArgs(agent, level);
      assert.equal(flag, "--patch");
      const text = readFileSync(file, "utf8");
      assert.match(text, new RegExp(`^ {4}model: ${model.replaceAll(".", "\\.")}$`, "m"), `${name} ${level}`);
      assert.match(text, new RegExp(`^ {4}reasoningEffort: ${level}$`, "m"), `${name} ${level}`);
    }
  }
});

test("shipped config: the provider patch defines the three models and names the DSH credential", () => {
  const text = readFileSync(join(HUB_ROOT, "dsh", "alibaba.patch.yml"), "utf8").replaceAll("\r\n", "\n");
  assert.match(text, /^- id: llm-pi-ai$/m);
  assert.match(text, /^ {6}alibaba-deepseek:$/m);
  assert.match(text, /^ {8}apiKeyEnv: ALIBABA_DEEPSEEK_API_KEY$/m);
  assert.match(text, /^ {8}api: openai-responses$/m);
  assert.match(text, /^ {8}baseURL: https:\/\/token-plan\.ap-southeast-1\.maas\.aliyuncs\.com\/compatible-mode\/v1$/m);
  for (const model of ALIBABA_MODELS) {
    assert.match(text, new RegExp(`- id: ${model.replaceAll(".", "\\.")}\\n\\s+name: ${model.replaceAll(".", "\\.")}\\n`), model);
  }
  assert.equal(text.match(/reasoningEfforts: \{ low: low, medium: medium, high: high, max: max \}/g).length, ALIBABA_MODELS.length);
  // The key itself must never be written here: only the variable that holds it.
  assert.doesNotMatch(text, /apiKey: /);
});

test("shipped config: the native DeepSeek route is untouched and the Alibaba routes are one-shot and off the default panel", () => {
  const { args, efforts, model } = shipped.agents.deepseek;
  assert.equal(model, "deepseek-flash");
  assert.equal(shipped.agents.deepseek.dynamicRoutes, true);
  assert.deepEqual(efforts, ["low", "high", "max"]);
  assert.ok(!args.some((arg) => /alibaba|dshRoute/.test(arg)), args.join(" "));
  const nativeLayers = args.flatMap((arg, i) => (args[i - 1] === "--patch" ? [arg] : []));
  assert.deepEqual(nativeLayers.slice(0, 2).map((layer) => layer.replace("{hubRoot}/", "")),
    ["dsh/headless.patch.yml", "dsh/lean.patch.yml"]);
  assert.equal(shipped.agents.deepseek.oneShot, undefined, "native DeepSeek keeps its persistent worker");
  for (const name of ["qwen", "glm"]) {
    assert.equal(shipped.agents[name].oneShot, true, name);
    assert.equal(shipped.agents[name].modelArgs, undefined, name);
  }
  const names = panelMembers(shipped, "codex").map((member) => member.name);
  assert.ok(names.includes("deepseek"));
  assert.ok(!names.includes("qwen") && !names.includes("glm"), names.join(","));
  // Still available when named.
  assert.deepEqual(panelMembers(shipped, "codex", ["qwen"]), [{ name: "qwen" }]);
});

test("the Alibaba conversation of an agent is separate from its native one", () => {
  const dir = mkdtempSync(join(outDir, "sessions-"));
  const policy = { maxCalls: 12, idleMinutes: 20, maxMinutes: 90 };
  const open = (agentName) => openSession({ policy, caller: "codex", agentName, model: "m", cwd: outDir, scope: "s", dir });
  const native = open("deepseek");
  const alibaba = open("deepseek:alibaba");
  assert.notEqual(native.slot, alibaba.slot);
  native.abandon();
  alibaba.abandon();
});

const SAFE_PROFILE = `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKeyEnv: LAB_KEY
        api: openai-responses
        baseURL: https://lab.invalid/v1
        models:
          - id: model/a
            name: 'Model: "A"'
            reasoningEfforts: { low: low, turbo: "Turbo: fast" }
          - id: noeff
            name: No Effort
      alt:
        apiKeyEnv: ALT_KEY
        api: openai-responses
        baseURL: https://alt.invalid/v1
        models:
          - id: model/a
            name: Alt A
      local:
        apiKeyEnv: LOCAL_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:11434/v1
        models:
          - id: local/model
      inline:
        apiKey: SECRET_INLINE_VALUE
        api: openai-responses
        baseURL: https://inline.invalid/v1
        models:
          - id: forbidden
      headers:
        apiKeyEnv: HEADERS_KEY
        api: openai-responses
        baseURL: https://headers.invalid/v1
        headers: { Authorization: SECRET_HEADER_VALUE }
        models:
          - id: forbidden
      remote:
        apiKeyEnv: REMOTE_KEY
        api: openai-responses
        baseURL: http://remote.invalid/v1
        models:
          - id: forbidden
      tagged:
        apiKeyEnv: TAGGED_KEY
        api: openai-responses
        baseURL: !!js process.exit(1)
        models:
          - id: forbidden
      anchored: &anchor
        apiKeyEnv: ANCHOR_KEY
        api: openai-responses
        baseURL: https://anchor.invalid/v1
        models:
          - id: forbidden
      aliased: *anchor
      badmodel:
        apiKeyEnv: BAD_KEY
        api: openai-responses
        baseURL: https://bad.invalid/v1
        models:
          - id: bad
            apiKey: SECRET_MODEL_VALUE
      disabled:
        disabled: true
        apiKeyEnv: DISABLED_KEY
        api: openai-responses
        baseURL: https://disabled.invalid/v1
        models:
          - id: hidden
`;

function dshFixture(t, desktop = SAFE_PROFILE) {
  const home = mkdtempSync(join(outDir, "dsh-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const save = (profile, text) => {
    const dir = join(home, "profiles", profile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cordis.patch.yml"), text);
  };
  if (desktop) save("desktop", desktop);
  return { home, save };
}

test("saved DSH routes resolve fresh from safe literal llm-pi-ai entries and reject unsafe shapes", async t => {
  const { home, save } = dshFixture(t);
  const resolved = await resolveDshRoute({ provider: "lab", model: "model/a" }, { home });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.route.profile, "desktop");
  assert.deepEqual(resolved.route.model.efforts, ["low", "turbo"]);
  assert.equal(resolved.route.model.name, 'Model: "A"');
  assert.equal(resolved.route.provider.baseURL, "https://lab.invalid/v1");
  assert.match(resolved.route.endpoint, /^[a-f0-9]{64}$/);
  const alt = await resolveDshRoute({ provider: "alt", model: "model/a" }, { home });
  assert.equal(alt.ok, true);
  assert.notEqual(alt.route.endpoint, resolved.route.endpoint, "same model ID on another endpoint must be distinct");
  const local = await resolveDshRoute({ provider: "local", model: "local/model" }, { home });
  assert.equal(local.ok, true, "local HTTP base URLs are allowed");

  for (const provider of ["inline", "headers", "remote", "tagged", "anchored", "aliased"]) {
    const result = await resolveDshRoute({ provider, model: "forbidden" }, { home });
    assert.equal(result.ok, false, provider);
    assert.match(result.message, /not supported for routing/, provider);
    assert.doesNotMatch(result.message, /SECRET_|process\.exit|remote\.invalid|anchor\.invalid|inline\.invalid|headers\.invalid/, provider);
  }
  const badModel = await resolveDshRoute({ provider: "badmodel", model: "bad" }, { home });
  assert.equal(badModel.ok, false);
  assert.match(badModel.message, /not supported for routing/);
  assert.doesNotMatch(badModel.message, /SECRET_MODEL_VALUE/);
  assert.equal((await resolveDshRoute({ provider: "disabled", model: "hidden" }, { home })).ok, false);
  assert.equal((await resolveDshRoute({ provider: "lab", model: "model/a", profile: "acp" }, { home })).message,
    'profile must be "desktop" or "headless".');

  const listed = await dshProfiles(home);
  assert.ok(!JSON.stringify(listed).includes("SECRET_"));
  assert.ok(!JSON.stringify(listed).includes("inline"));
  assert.match(JSON.stringify(listed), /"skipped":true/);

  save("desktop", SAFE_PROFILE.replace("model/a", "new-model"));
  assert.equal((await resolveDshRoute({ provider: "lab", model: "model/a" }, { home })).ok, false);
  assert.equal((await resolveDshRoute({ provider: "lab", model: "new-model" }, { home })).ok, true);
});

test("a later disabled provider entry removes the earlier definition", async t => {
  const { home } = dshFixture(t, `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKeyEnv: LAB_KEY
        api: openai-responses
        baseURL: https://lab.invalid/v1
        models:
          - id: model/a
- id: llm-pi-ai
  config:
    providers:
      lab:
        disabled: true
`);
  assert.equal((await resolveDshRoute({ provider: "lab", model: "model/a" }, { home })).ok, false);
  assert.deepEqual(await dshProfiles(home), []);
});

test("saved DSH routes refuse ambiguity, missing profiles and malformed profiles without falling back", async t => {
  const { home, save } = dshFixture(t);
  save("headless", `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKeyEnv: HEADLESS_KEY
        api: openai-responses
        baseURL: https://headless.invalid/v1
        models:
          - id: model/a
`);
  const ambiguous = await resolveDshRoute({ provider: "lab", model: "model/a" }, { home });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.message, /ambiguous.*desktop, headless/s);
  const desktop = await resolveDshRoute({ provider: "lab", model: "model/a", profile: "desktop" }, { home });
  assert.equal(desktop.ok, true);
  assert.equal(desktop.route.provider.baseURL, "https://lab.invalid/v1");
  const headless = await resolveDshRoute({ provider: "lab", model: "model/a", profile: "headless" }, { home });
  assert.equal(headless.ok, true);
  assert.equal(headless.route.provider.baseURL, "https://headless.invalid/v1");
  assert.equal((await resolveDshRoute({ provider: "none", model: "model/a" }, { home })).message.includes("No saved DSH provider/model pair"), true);

  save("desktop", "- [bad SECRET_BROKEN_YAML");
  const broken = await resolveDshRoute({ provider: "lab", model: "model/a" }, { home });
  assert.equal(broken.ok, false);
  assert.match(broken.message, /Could not read the DSH desktop profile/);
  assert.doesNotMatch(broken.message, /SECRET_BROKEN_YAML/);
  assert.equal((await resolveDshRoute({ provider: "lab", model: "model/a", profile: "headless" }, { home })).ok, true);
  const brokeRequested = await resolveDshRoute({ provider: "lab", model: "model/a", profile: "desktop" }, { home });
  assert.equal(brokeRequested.ok, false);
  assert.match(brokeRequested.message, /Could not read the DSH desktop profile/);
});

test("generated saved-route patches are safely serialized, minimal and hash-named", async t => {
  const { home } = dshFixture(t);
  const resolved = await resolveDshRoute({ provider: "lab", model: "model/a" }, { home });
  const dir = mkdtempSync(join(outDir, "patch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = dshSavedRoutePaths(resolved.route, "turbo", dir);
  for (const file of [files.providerPath, files.modelPath]) {
    const name = file.split(/[\\/]/).at(-1);
    assert.match(name, /^[a-f0-9]{64}\.patch\.yml$/);
    assert.doesNotMatch(name, /lab|model|turbo/i);
    assert.equal(readdirSync(dir).filter((entry) => entry.endsWith(".tmp")).length, 0);
  }
  const providerText = readFileSync(files.providerPath, "utf8");
  assert.match(providerText, /- id: llm-pi-ai/);
  assert.match(providerText, /name: "@deepseek-ai\/dsh-llm-pi-ai"/);
  assert.match(providerText, /baseURL: "https:\/\/lab\.invalid\/v1"/);
  assert.doesNotMatch(providerText, /noeff|alt\.invalid|local\/model|apiKey:/);
  assert.deepEqual(parse(providerText), [{
    id: "llm-pi-ai",
    name: "@deepseek-ai/dsh-llm-pi-ai",
    config: {
      providers: {
        lab: {
          apiKeyEnv: "LAB_KEY",
          api: "openai-responses",
          baseURL: "https://lab.invalid/v1",
          models: [{
            id: "model/a",
            name: 'Model: "A"',
            reasoningEfforts: { low: "low", turbo: "Turbo: fast" },
          }],
        },
      },
    },
  }]);
  const modelText = readFileSync(files.modelPath, "utf8");
  assert.deepEqual(parse(modelText), [{
    id: "agent-default-model",
    config: { provider: "lab", model: "model/a", reasoningEffort: "turbo" },
  }]);
  const plain = dshSavedRoutePaths(resolved.route, undefined, dir);
  assert.deepEqual(parse(readFileSync(plain.modelPath, "utf8"))[0].config, { provider: "lab", model: "model/a" });
  assert.notEqual(plain.modelPath, files.modelPath);
  assert.throws(() => dshSavedRoutePaths(resolved.route, "xhigh", dir), /Unknown DSH effort/);
  assert.throws(() => dshDefaultModelPatch({ provider: "lab", model: "x\n- id: evil" }), /Invalid DSH route value/);
  assert.match(dshDefaultModelPatch({ provider: "lab", model: "yes" }), /model: "yes"/);
});

test("CLI flags match the MCP provider, model and profile options without calling an agent", () => {
  const env = {
    ...process.env,
    AGENT_HUB_CONFIG: join(HUB_ROOT, "agents.config.json"),
    AGENT_HUB_STATE_DIR: join(outDir, "cli-state"),
    DSH_HOME: join(outDir, "absent-dsh-home"),
  };
  const run = (...args) => spawnSync(process.execPath, [join(HUB_ROOT, "bin", "hub.js"), ...args], {
    encoding: "utf8", windowsHide: true, env,
  });
  const usage = run();
  assert.match(usage.stdout, /--provider <id>/);
  assert.match(usage.stdout, /--profile <name>/);
  assert.match(usage.stdout, /--model <name>.*--provider.*saved DSH route/);
  const conflict = run("ask", "deepseek", "--provider", "lab", "--model", "m", "--alibaba", "q");
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Choose either alibaba or provider\/model\/profile selectors/);
  const missing = run("ask", "deepseek", "--provider", "lab", "--model", "m", "q");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No saved DSH provider\/model pair matches provider "lab" and model "m"/);
  const profile = run("ask", "deepseek", "--provider", "lab", "--model", "m", "--profile", "acp", "q");
  assert.equal(profile.status, 1);
  assert.match(profile.stderr, /profile must be "desktop" or "headless"/);
});

test("saved model metadata survives routing and incomplete profiles stay discoverable", async t => {
  const { home } = dshFixture(t, `- id: llm-pi-ai
  config:
    providers:
      lab:
        displayName: Test Provider
        apiKeyEnv: LAB_KEY
        api: openai-responses
        baseURL: https://example.invalid/v1
        defaultContextWindow: 8192
        models:
          - id: "0x123"
            maxTokens: 512
            input: [text, image]
            reasoningEfforts: false
          - id: minimal
            reasoningEfforts: { off: null }
      incomplete:
        models: [example/v1]`);
  const routeFor = model => resolveDshRoute({ provider: "lab", model }, { home });
  const configFor = async id => {
    const result = await routeFor(id);
    assert.equal(result.ok, true);
    const { providerPath } = dshSavedRoutePaths(result.route, undefined, outDir);
    return parse(readFileSync(providerPath, "utf8"))[0].config.providers.lab;
  };
  const lab = await configFor("0x123");
  assert.equal(lab.defaultContextWindow, 8192);
  assert.deepEqual(lab.models, [{ id: "0x123", name: "0x123", maxTokens: 512, input: ["text", "image"], reasoningEfforts: false }]);
  assert.deepEqual((await configFor("minimal")).models[0].reasoningEfforts, { off: null });
  assert.deepEqual((await dshProfiles(home))[0].discoveryOnly, [{ provider: "incomplete", ids: ["example/v1"] }]);
  assert.equal((await resolveDshRoute({ provider: "incomplete", model: "example/v1" }, { home })).ok, false);
});
