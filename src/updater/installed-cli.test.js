import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { buildPayload, encodePayload, payloadFileName } from "./payload.js";
import { root, hash } from "./platform.js";
import { RELEASE_API, packageMarker } from "./source.js";

test("installed CLI upgrades in place and runs the new component without repeating setup", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub upgrade ")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const app = join(home, ".agent-hub", "app");
  const stage = join(home, "source");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  env.AGENT_HUB_NODE = process.execPath;
  function write(file, text) {
    const target = join(stage, file);
    fs.mkdirSync(dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  // Exercise the real CLI, manager, transaction and bootstrap with one offline component.
  for (const dir of ["packaging", "src/updater"]) {
    for (const file of fs.readdirSync(join(root, dir))) {
      if (/\.(m?js|json)$/.test(file) && !file.endsWith(".test.js"))
        write(dir + "/" + file, fs.readFileSync(join(root, dir, file)));
    }
  }
  for (const file of [
    "bin/agent-hub.js",
    "bin/updater.js",
    "src/locks.js",
    "src/limited-body.js",
    "src/openai-api/key.js",
    "src/runtime-mode.js",
    "src/native-files.js",
    "src/hub-path.js",
    "src/executable-lookup.js",
    "src/harness-hub/protocol.js",
  ])
    write(file, fs.readFileSync(join(root, file)));
  write("src/updater/probe.js", "export async function probe() {}");
  write("src/updater/components/sample/manifest.json", '{"id":"sample","order":1,"version":1}');
  write("dsh/helper", "");
  write("skills/sample.md", "original");
  const payload = join(home, payloadFileName);
  function build(version) {
    write("package.json", JSON.stringify({ name: "agent-hub", type: "module", version }));
    write("package-lock.json", JSON.stringify({ version, lockfileVersion: 3, packages: { "": { version } } }));
    write("agents.config.json", JSON.stringify({ version }));
    write("src/updater/components/sample/index.js", `
      export function plan(ctx) {
        ctx.state.harnesses.sample = true;
        ctx.report("sample", "running ${version}");
      }`);
    const bytes = encodePayload(buildPayload(stage, { commit: "a".repeat(40) }));
    fs.writeFileSync(payload, bytes);
    return bytes;
  }
  function run(args, input) {
    return execFileSync(process.execPath, args, {
      cwd: home, env, input, windowsHide: true, encoding: "utf8", timeout: 60000,
    });
  }
  build("1.0.0");
  run([join(stage, "packaging/bootstrap.mjs"), "--payload", payload]);
  delete env.AGENT_HUB_NODE;
  const wrapper = join(home, ".agent-hub", "bin", process.platform === "win32" ? "agent-hub.cmd" : "agent-hub");
  const command = fs.readFileSync(wrapper, "utf8");
  const mock = join(home, "offline.cjs");
  function publish(version) {
    const bytes = build(version);
    const url = "https://github.com/when27/agent-hub/releases/download/v" + version + "/" + payloadFileName;
    const asset = {
      name: payloadFileName, size: bytes.length, digest: "sha256:" + hash(bytes),
      state: "uploaded", browser_download_url: url,
    };
    const release = { tag_name: "v" + version, draft: false, prerelease: false, assets: [asset] };
    fs.writeFileSync(mock, `
    const fs = require("node:fs");
    global.fetch = async url => {
      if (String(url) === ${JSON.stringify(RELEASE_API)}) return Response.json(${JSON.stringify(release)});
      if (String(url) !== ${JSON.stringify(url)}) throw Error("Unexpected request");
      fs.appendFileSync("downloads", "x");
      return new Response(fs.readFileSync(${JSON.stringify(payload)}));
    };`);
  }
  publish("2.0.0");
  const cli = (...args) => JSON.parse(run(["--require", mock, join(app, "bin/agent-hub.js"), ...args, "--json"]));
  cli("install");
  const config = join(app, "agents.config.json");
  fs.writeFileSync(config, '{"custom":true}');
  cli("check");
  cli("update", "--dry-run");
  cli("update", "--local");
  assert.equal(fs.existsSync(join(home, "downloads")), false);
  assert.equal(packageMarker(app).version, "1.0.0");
  const events = cli("update");
  assert.ok(events.some(e => e.id === "dependencies" && e.message === "Pinned packages installed"));
  assert.equal(packageMarker(app).version, "2.0.0");
  assert.ok(events.some(e => e.message === "running 2.0.0"));
  assert.ok(events.some(e => e.id === "sample" && e.status === "restart"));
  assert.equal(fs.readFileSync(config, "utf8"), '{"custom":true}');
  assert.equal(JSON.parse(fs.readFileSync(config + ".new")).version, "2.0.0");
  cli("update");
  assert.equal(fs.readFileSync(join(home, "downloads"), "utf8"), "x");
  // A second release through the same worker used by Apply update in the browser.
  publish("3.0.0");
  // Simulate interruption just after bootstrap records the new target version.
  const partial = { ...packageMarker(app), version: "3.0.0", status: "installing", previousVersion: "2.0.0" };
  fs.writeFileSync(join(app, ".agent-hub-package.json"), JSON.stringify(partial));
  const worker = ["--require", mock, join(app, "src/updater/request.js")];
  const results = JSON.parse(run(worker, JSON.stringify({ action: "update", local: false, dryRun: false })));
  assert.ok(results.some(e => e.message === "running 3.0.0"));
  assert.equal(packageMarker(app).version, "3.0.0");
  assert.equal(packageMarker(app).status, "complete");
  assert.equal(fs.readFileSync(wrapper, "utf8"), command);
  assert.equal(fs.readFileSync(config, "utf8"), '{"custom":true}');
  assert.equal(fs.readFileSync(join(home, "downloads"), "utf8"), "xx");
  assert.ok(cli("rollback", "--dry-run").some(e => e.status === "warning" && /keeps/.test(e.message)));
});

test("the updater CLI refuses --provider without doctor", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub provider refusal ")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  const result = spawnSync(process.execPath, [join(root, "bin/updater.js"), "status", "--provider", "ollama"], {
    cwd: home, env, windowsHide: true, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--provider only works with doctor\./);
  assert.equal(result.stdout, "");
});
