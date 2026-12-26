import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCleanup, cleanupPlanId, cleanupMessage, planCleanup } from "./cleanup.js";
import { manage } from "./manager.js";
import { launch } from "./gui.js";
import { applyEvent, newRun, newRunFolder, partsRoot, runPaths, writeRun } from "../parts/store.js";
import { managerHome } from "./platform.js";
import { Transaction, lock, read } from "./transaction.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-cleanup-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(base, "home");
  const root = join(base, "root");
  const dir = join(home, ".agent-hub", "manager", "checkout");
  const tempDir = join(base, "temp");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { base, home, root, dir, tempDir };
}

function write(file, text = "") {
  fs.mkdirSync(join(file, ".."), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeSnapshot(dir, name) {
  const tx = new Transaction(dir);
  tx.entries = [];
  tx.save();
  const source = join(dir, "pending");
  const target = join(dir, name);
  fs.renameSync(source, target);
  return tx.id;
}

function linkDirectory(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

test("cleanup preview selects obsolete runtimes and staging while protecting references and rollback data", (t) => {
  const { base, home, root, dir, tempDir } = fixture(t);
  const runtimeRoot = join(home, ".agent-hub", "runtime");
  const oldRuntime = join(runtimeRoot, "node-v22.0.0-win-x64");
  write(join(oldRuntime, "node.exe"), "old");
  write(join(oldRuntime, ".complete"), "a".repeat(64));
  write(join(oldRuntime, "nested", "file"), "data");
  const savedRuntime = join(runtimeRoot, "node-v24.0.0-win-x64");
  write(join(savedRuntime, "node.exe"), "saved");
  write(join(savedRuntime, ".complete"), "a".repeat(64));
  const manifestRuntime = join(runtimeRoot, "node-v25.0.0-win-x64");
  write(join(manifestRuntime, "node.exe"), "manifest");
  write(join(manifestRuntime, ".complete"), "a".repeat(64));
  const wrapperRuntime = join(runtimeRoot, "node-v23.0.0-win-x64");
  write(join(wrapperRuntime, "node.exe"), "wrapper");
  write(join(wrapperRuntime, ".complete"), "a".repeat(64));
  const requestedRuntime = join(runtimeRoot, "node-v21.0.0-win-x64");
  write(join(requestedRuntime, "node.exe"), "requested");
  write(join(requestedRuntime, ".complete"), "a".repeat(64));
  write(join(runtimeRoot, "tmp.Ab12Cd", "partial"), "partial");
  write(join(runtimeRoot, ".tmp-12ab34cd", "partial"), "partial");
  write(join(runtimeRoot, "unrelated", "note.txt"), "keep");
  write(join(runtimeRoot, "node-v22.0.0-win-x64.zip"), "not a directory");
  write(join(home, ".agent-hub", "bin", "agent-hub.cmd"),
    '@echo off\n"%~dp0..\\runtime\\node-v23.0.0-win-x64\\node.exe" "%~dp0..\\app\\bin\\agent-hub.js" %*\n');
  write(join(root, "packaging", "node-runtime.json"), JSON.stringify({
    version: "25.0.0",
    archives: {
      "win-x64": { file: "node-v25.0.0-win-x64.zip", sha256: "a".repeat(64) },
    },
  }));
  write(join(dir, "state.json"), JSON.stringify({
    schema: 1,
    components: {},
    harnesses: {},
    nodeCommand: join(savedRuntime, "node.exe"),
  }));

  const lastId = makeSnapshot(dir, "last");
  const pendingId = makeSnapshot(dir, "pending");
  const orphanId = "11111111-1111-4111-8111-111111111111";
  const stageRoot = join(root, ".agent-hub-stage");
  write(join(stageRoot, lastId, "package.json"), '{"name":"agent-hub"}');
  write(join(stageRoot, lastId, "package-lock.json"), '{"lockfileVersion":3}');
  write(join(stageRoot, lastId, "previous", "old"), "rollback");
  write(join(stageRoot, pendingId, "package.json"), '{"name":"agent-hub"}');
  write(join(stageRoot, pendingId, "package-lock.json"), '{"lockfileVersion":3}');
  write(join(stageRoot, pendingId, "previous", "old"), "pending");
  write(join(stageRoot, orphanId, "package.json"), '{"name":"agent-hub"}');
  write(join(stageRoot, orphanId, "package-lock.json"), '{"lockfileVersion":3}');
  write(join(stageRoot, orphanId, "previous", "old"), "orphan");
  write(join(stageRoot, "not-a-transaction", "old"), "keep");
  const modelDir = join(root, "local", "models", "minilm-751bff37");
  write(join(modelDir, "model_quantized.onnx"), "current");
  write(join(modelDir, "model_quantized.onnx." + lastId + ".bak"), "current");
  write(join(modelDir, "model_quantized.onnx." + pendingId + ".bak"), "current");
  write(join(modelDir, "model_quantized.onnx." + orphanId + ".bak"), "current");
  write(join(modelDir, "tokenizer.json"), "current");
  write(join(modelDir, "tokenizer.json." + orphanId + ".bak"), "unique!");
  write(join(root, "local", "replaced", "1.0.0", "src", "a.js"), "user change");
  write(join(root, "agents.config.json.new"), "new shipped");
  write(join(dir, "update-22222222-2222-4222-8222-222222222222.json.gz"), "temp");
  write(join(dir, "state.json.33333333-3333-4333-8333-333333333333.tmp"), "temp");
  write(join(dir, "unrelated.json"), "keep");

  const outside = join(base, "outside");
  write(join(outside, "keep.txt"), "outside");
  const linkedRuntime = join(runtimeRoot, "node-v19.0.0-win-x64");
  const madeLink = linkDirectory(outside, linkedRuntime);

  const candidates = planCleanup({
    home,
    root,
    dir,
    tempDir,
    nodeCommand: join(requestedRuntime, "node.exe"),
  });
  const paths = new Set(candidates.map((item) => item.path));
  assert(paths.has(oldRuntime));
  assert(paths.has(join(runtimeRoot, "tmp.Ab12Cd")));
  assert(paths.has(join(runtimeRoot, ".tmp-12ab34cd")));
  assert(paths.has(join(stageRoot, orphanId)));
  assert(paths.has(join(modelDir, "model_quantized.onnx." + orphanId + ".bak")));
  assert(paths.has(join(dir, "update-22222222-2222-4222-8222-222222222222.json.gz")));
  assert(paths.has(join(dir, "state.json.33333333-3333-4333-8333-333333333333.tmp")));
  for (const protectedPath of [
    savedRuntime,
    manifestRuntime,
    wrapperRuntime,
    requestedRuntime,
    join(stageRoot, lastId),
    join(stageRoot, pendingId),
    join(modelDir, "model_quantized.onnx." + lastId + ".bak"),
    join(modelDir, "model_quantized.onnx." + pendingId + ".bak"),
    join(modelDir, "tokenizer.json." + orphanId + ".bak"),
    join(runtimeRoot, "unrelated"),
    join(runtimeRoot, "node-v22.0.0-win-x64.zip"),
    join(stageRoot, "not-a-transaction"),
    join(root, "local", "replaced"),
    join(root, "agents.config.json.new"),
    join(dir, "unrelated.json"),
  ])
    assert.equal(paths.has(protectedPath), false, protectedPath);
  if (madeLink) assert.equal(paths.has(linkedRuntime), false);
  assert(!JSON.stringify(candidates).includes("secret"));
  assert.match(cleanupMessage(candidates.find((item) => item.kind === "runtime")), /Old private Node runtime/);
});

test("runtime cleanup requires an older launcher-managed version and no installer lock", t => {
  const options = fixture(t);
  const runtimes = join(options.home, ".agent-hub", "runtime");
  const old = join(runtimes, "node-v19.0.1-win-x64");
  for (const name of ["node-v19.0.1-win-x64", "node-v999.0.0-win-x64", "node-v1-data"]) {
    write(join(runtimes, name, "node.exe"), "fixture");
    write(join(runtimes, name, ".complete"), "a".repeat(64));
  }
  write(join(runtimes, "node-v18.1.0-win-x64", "node.exe"), "unmarked");
  write(join(runtimes, "tmp.personal-files", "keep.txt"), "unrelated");
  const candidates = planCleanup(options);
  assert.deepEqual(candidates.map(item => item.path), [old]);
  write(join(runtimes, ".install.lock"), String(process.pid));
  assert.deepEqual(planCleanup(options), []);
  assert.ok(applyCleanup({ ...options, confirmed: true, planId: cleanupPlanId(candidates) }).changed);
  assert.ok(fs.existsSync(old));
});

test("cleanup rejects linked candidates and missing rollback snapshots stay protected", (t) => {
  const { base, home, root, dir, tempDir } = fixture(t);
  const runtimeRoot = join(home, ".agent-hub", "runtime");
  const obsolete = join(runtimeRoot, "node-v20.0.0-win-x64");
  write(join(obsolete, "node.exe"), "old");
  write(join(obsolete, ".complete"), "a".repeat(64));
  const outside = join(base, "outside");
  write(join(outside, "keep.txt"), "outside");
  const linked = join(runtimeRoot, "node-v19.0.0-win-x64");
  const madeLink = linkDirectory(outside, linked);
  const linkedInside = join(runtimeRoot, "node-v18.0.0-win-x64");
  fs.mkdirSync(linkedInside, { recursive: true });
  const insideLink = join(linkedInside, "link");
  const madeInsideLink = linkDirectory(outside, insideLink);

  const stageRoot = join(root, ".agent-hub-stage");
  const orphan = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  write(join(stageRoot, orphan, "package.json"), '{"name":"agent-hub"}');
  write(join(stageRoot, orphan, "package-lock.json"), '{"lockfileVersion":3}');
  write(join(stageRoot, orphan, "previous", "old"), "orphan");
  const modelDir = join(root, "local", "models", "minilm-751bff37");
  write(join(modelDir, "model_quantized.onnx"), "current");
  write(join(modelDir, "model_quantized.onnx." + orphan + ".bak"), "current");
  write(join(dir, "last"), "damaged rollback snapshot");

  const candidates = planCleanup({ home, root, dir, tempDir });
  assert(candidates.some((item) => item.path === obsolete));
  if (madeLink) assert.equal(candidates.some((item) => item.path === linked), false);
  if (madeInsideLink) assert.equal(candidates.some((item) => item.path === linkedInside), false);
  assert.equal(candidates.some((item) => item.path === join(stageRoot, orphan)), false);
  assert.equal(candidates.some((item) => item.kind === "model-backup"), false);
  if (madeInsideLink) assert.ok(fs.existsSync(join(outside, "keep.txt")));
});

test("apply cleanup removes safe candidates and preserves user changes, links and latest rollback data", (t) => {
  const { base, home, root, dir, tempDir } = fixture(t);
  const runtimeRoot = join(home, ".agent-hub", "runtime");
  const obsolete = join(runtimeRoot, "node-v22.0.0-win-x64");
  write(join(obsolete, "node.exe"), "old");
  write(join(obsolete, ".complete"), "a".repeat(64));
  const staging = join(runtimeRoot, "tmp.Ab12Cd");
  write(join(staging, "partial"), "partial");
  const active = join(runtimeRoot, "node-v24.0.0-win-x64");
  write(join(active, "node.exe"), "active");
  write(join(active, ".complete"), "a".repeat(64));
  write(join(dir, "state.json"), JSON.stringify({
    schema: 1,
    components: {},
    harnesses: {},
    nodeCommand: join(active, "node.exe"),
  }));
  const outside = join(base, "outside");
  write(join(outside, "keep.txt"), "outside");
  const linkedRuntime = join(runtimeRoot, "node-v19.0.0-win-x64");
  const madeLink = linkDirectory(outside, linkedRuntime);
  const lastId = makeSnapshot(dir, "last");
  const orphan = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const stageRoot = join(root, ".agent-hub-stage");
  write(join(stageRoot, lastId, "package.json"), '{"name":"agent-hub"}');
  write(join(stageRoot, lastId, "package-lock.json"), '{"lockfileVersion":3}');
  write(join(stageRoot, lastId, "previous", "old"), "rollback");
  write(join(stageRoot, orphan, "package.json"), '{"name":"agent-hub"}');
  write(join(stageRoot, orphan, "package-lock.json"), '{"lockfileVersion":3}');
  write(join(stageRoot, orphan, "previous", "old"), "orphan");
  const modelDir = join(root, "local", "models", "minilm-751bff37");
  write(join(modelDir, "model_quantized.onnx"), "current");
  write(join(modelDir, "model_quantized.onnx." + lastId + ".bak"), "current");
  write(join(modelDir, "model_quantized.onnx." + orphan + ".bak"), "current");
  write(join(root, "local", "replaced", "1.0.0", "src", "a.js"), "unique user change");
  write(join(root, "skills", "demo", "SKILL.md.new"), "pending merge");

  const options = { home, root, dir, tempDir };
  const planId = cleanupPlanId(planCleanup(options));
  assert.equal(applyCleanup(options).removed.length, 0);
  const result = applyCleanup({ ...options, confirmed: true, planId });
  const removed = new Set(result.removed.map((item) => item.path));
  assert(removed.has(obsolete));
  assert(removed.has(staging));
  assert(removed.has(join(stageRoot, orphan)));
  assert(removed.has(join(modelDir, "model_quantized.onnx." + orphan + ".bak")));
  assert.equal(fs.existsSync(obsolete), false);
  assert.equal(fs.existsSync(staging), false);
  assert.equal(fs.existsSync(join(stageRoot, orphan)), false);
  assert.equal(fs.existsSync(join(modelDir, "model_quantized.onnx." + orphan + ".bak")), false);
  assert.equal(fs.existsSync(join(stageRoot, lastId, "previous", "old")), true);
  assert.equal(fs.existsSync(join(modelDir, "model_quantized.onnx." + lastId + ".bak")), true);
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(join(outside, "keep.txt")), true);
  assert.equal(read(join(root, "local", "replaced", "1.0.0", "src", "a.js")), "unique user change");
  assert.equal(read(join(root, "skills", "demo", "SKILL.md.new")), "pending merge");
  if (madeLink) assert.equal(fs.existsSync(linkedRuntime), true);
  assert.deepEqual(planCleanup({ home, root, dir, tempDir }).map((item) => item.path), []);
});

test("manager cleanup requires confirmation, recomputes under lock, and install/update only preview candidates", async (t) => {
  const { home, root, tempDir } = fixture(t);
  const runtimeRoot = join(home, ".agent-hub", "runtime");
  const obsolete = join(runtimeRoot, "node-v22.0.0-win-x64");
  write(join(obsolete, "node.exe"), "old");
  write(join(obsolete, ".complete"), "a".repeat(64));
  const baseOptions = {
    home,
    tempDir,
    env: {},
    stateBase: home,
    local: true,
    commandExists: () => false,
  };
  const preview = await manage({ ...baseOptions, action: "cleanup" });
  assert(preview.some((event) =>
    event.id === "cleanup" && event.status === "planned" && event.message.includes(obsolete)));
  assert.equal(fs.existsSync(join(obsolete, "node.exe")), true);
  const release = lock(managerHome(home));
  try {
    await assert.rejects(
      manage({ ...baseOptions, action: "cleanup", confirmed: true }),
      /Another update is running/,
    );
  } finally {
    release();
  }
  assert.equal(fs.existsSync(join(obsolete, "node.exe")), true);
  const planId = preview.find(e => e.id === "cleanup" && e.status === "planned").planId;
  write(join(obsolete, "changed"), "unexpected");
  const refused = await manage({ ...baseOptions, action: "cleanup", confirmed: true, planId });
  assert.ok(refused.some(e => e.status === "warning" && /list changed/.test(e.message)));
  assert.ok(fs.existsSync(join(obsolete, "changed")));
  const install = await manage({
    ...baseOptions,
    action: "install",
    dryRun: true,
  });
  assert.equal(install.some((event) => event.id === "cleanup"), false);
  assert.equal(fs.existsSync(join(obsolete, "node.exe")), true);
  const installed = await manage({ ...baseOptions, action: "install" });
  assert(installed.some((event) =>
    event.id === "cleanup" && event.status === "planned" && event.message.includes(obsolete)));
  assert.equal(fs.existsSync(join(obsolete, "node.exe")), true);
});

test("GUI asks only after install/update and confirms cleanup without accepting paths", async (t) => {
  const { home } = fixture(t);
  const calls = [];
  const { url, server } = await launch(
    false,
    async (options) => {
      calls.push(options);
      return options.action === "cleanup"
        ? [{ id: "cleanup", status: "info", message: "Removed old files" }]
        : [{ id: "cleanup", status: "planned", message: "Old private Node runtime: /tmp/old" }];
    },
    false,
    { home, env: {}, commandExists: () => false },
  );
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  const post = (body) => fetch(origin + "/run", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      authorization: "Bearer " + hash.slice(1),
    },
    body: JSON.stringify(body),
  });
  const page = await (await fetch(origin)).text();
  assert(page.includes('id="cleanup-section"'));
  assert(page.includes('id="cleanup-keep"'));
  assert(page.includes('id="cleanup-remove"'));
  assert(page.includes("No, keep files"));
  assert(page.includes("Yes, remove old files"));
  assert(page.includes('data-a="cleanup"'));
  assert(page.includes('payload.confirmed = true'));
  assert(page.includes("showCleanup(completed)"));
  assert.equal((await post({ action: "install", dryRun: false })).status, 200);
  assert.equal(calls.at(-1).action, "install");
  assert.equal(calls.at(-1).confirmed, undefined);
  assert.equal((await post({ action: "cleanup", dryRun: true })).status, 200);
  assert.equal(calls.at(-1).action, "cleanup");
  assert.equal(calls.at(-1).confirmed, undefined);
  assert.equal((await post({
    action: "cleanup",
    confirmed: true,
    planId: "a".repeat(64),
    paths: ["/tmp/untrusted"],
    candidates: ["/tmp/untrusted"],
  })).status, 200);
  assert.equal(calls.at(-1).action, "cleanup");
  assert.equal(calls.at(-1).confirmed, true);
  assert.equal(calls.at(-1).planId, "a".repeat(64));
  assert.equal((await post({ action: "cleanup", confirmed: true })).status, 400);
  assert.equal(calls.at(-1).paths, undefined);
  assert.equal(calls.at(-1).candidates, undefined);
});

test("browser confirmation removes only the reviewed runtime and rejects an outdated preview", async (t) => {
  const { home, tempDir } = fixture(t);
  const runtime = join(home, ".agent-hub", "runtime");
  const old = join(runtime, "node-v18.0.1-win-x64");
  const other = join(runtime, "node-v18.0.2-win-x64");
  for (const path of [old, other]) {
    write(join(path, "node.exe"), "fixture");
    write(join(path, ".complete"), "a".repeat(64));
  }
  write(join(home, ".agent-hub/manager/0123456789abcdef/state.json"),
    JSON.stringify({ nodeCommand: join(other, "node.exe") }));
  const { url, server } = await launch(
    false,
    options => manage({ ...options, home, stateBase: home, tempDir }),
    false,
    { home, tempDir, env: {}, commandExists: () => false },
  );
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  async function request(options) {
    const response = await fetch(origin + "/run", {
      method: "POST",
      headers: { "content-type": "application/json", origin, authorization: "Bearer " + hash.slice(1) },
      body: JSON.stringify({ action: "cleanup", ...options }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const preview = await request({ dryRun: true });
  assert.equal(preview.length, 1);
  assert.ok(preview[0].message.includes(old));
  const stale = { confirmed: true, planId: preview[0].planId };
  write(join(runtime, ".tmp-aabbccdd", "partial"), "new");
  assert.ok((await request(stale)).some(e => e.status === "warning"));
  assert.ok(fs.existsSync(old));
  const fresh = await request({ dryRun: true });
  assert.equal(fresh.length, 2);
  const confirmation = { confirmed: true, planId: fresh[0].planId, paths: [other] };
  await request({ ...confirmation, dryRun: true });
  assert.ok(fs.existsSync(old));
  const results = await request(confirmation);
  assert.equal(results.filter(e => e.message.startsWith("Removed ")).length, 2);
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(other));
});

test("CLI cleanup preview is non-destructive when noninteractive and JSON", (t) => {
  const { home, tempDir } = fixture(t);
  const obsolete = join(home, ".agent-hub", "runtime", "node-v22.0.0-win-x64");
  write(join(obsolete, "node.exe"), "old");
  write(join(obsolete, ".complete"), "a".repeat(64));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
  };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL("../../bin/agent-hub.js", import.meta.url)), "cleanup", "--json"],
    { cwd: home, env, input: "yes\n", encoding: "utf8", windowsHide: true, timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const events = JSON.parse(result.stdout);
  assert(events.some((event) =>
    event.id === "cleanup" && event.message.includes(obsolete) && event.status === "planned"));
  assert.equal(fs.existsSync(join(obsolete, "node.exe")), true);
});

const HELPER_TEMP_DAY_MS = 24 * 60 * 60 * 1000;

function ageTree(target, when) {
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const child = join(target, entry.name);
    if (entry.isDirectory()) ageTree(child, when);
    else fs.utimesSync(child, when, when);
  }
  fs.utimesSync(target, when, when);
}

test("helper temp cleanup finds old matching folders and refuses recent, deep recent, similar names, files and links", (t) => {
  const { base, home, root, dir, tempDir } = fixture(t);
  const now = Date.now();
  const old = new Date(now - 4 * HELPER_TEMP_DAY_MS);
  const recent = new Date(now - 60_000);
  const matching = [
    "dsh-Ab12Cd",
    "dsh-subprocess-Ab12Cd",
    "dsh-spill-Ab12Cd",
    "dsh-acl-skill-Ab12Cd",
    "agent-hub-git-Ab12Cd",
    "agent-hub-client-Ab12Cd",
    "agent-hub-build-Ab12Cd",
    "agent-hub-build-native-Ab12Cd",
    "agent-hub-fresh-Ab12Cd",
    "agent-hub-smoke-Ab12Cd",
    "agent-hub-benchmark-tasks-Ab12Cd",
  ];
  for (const name of matching) {
    write(join(tempDir, name, "nested", "file.txt"), "old helper data");
    ageTree(join(tempDir, name), old);
  }

  const recentFolder = join(tempDir, "agent-hub-client-Re1c2X");
  write(join(recentFolder, "file.txt"), "old file");
  ageTree(recentFolder, old);
  fs.utimesSync(recentFolder, recent, recent);

  const deepRecent = join(tempDir, "dsh-De1p2X");
  write(join(deepRecent, "level", "leaf.txt"), "retouched deep inside");
  ageTree(deepRecent, old);
  fs.utimesSync(join(deepRecent, "level", "leaf.txt"), recent, recent);

  const similar = [
    "dsh-acl-locks",
    "dsh-Ab12C",
    "dsh-Ab12Cde",
    "dsh-backup",
    "dsh-Backup",
    "dsh-BACKUP",
    "dsh-202501",
    "dsh-test01",
    "dsh-V20251",
    "agent-hub-build-config",
    "dsh-other-Ab12Cd",
    "dsh_Ab12Cd",
    "agent-hub-other-Ab12Cd",
    "agent-hub-client-Ab12C",
    "agent-hub-client-Ab12Cd2",
    "agent-hub-client-Ab-12Cd",
  ];
  for (const name of similar) {
    write(join(tempDir, name, "keep.txt"), "keep");
    ageTree(join(tempDir, name), old);
  }
  const matchingFile = join(tempDir, "agent-hub-client-Fi1e2X");
  write(matchingFile, "not a directory");
  fs.utimesSync(matchingFile, old, old);

  const outside = join(base, "outside-helper");
  write(join(outside, "keep.txt"), "outside");
  ageTree(outside, old);
  const linked = join(tempDir, "agent-hub-git-Li1k2X");
  const madeLink = linkDirectory(outside, linked);

  const candidates = planCleanup({ home, root, dir, tempDir, now });
  assert.deepEqual(
    candidates.map((item) => item.path),
    matching.map((name) => join(tempDir, name)).sort(),
  );
  assert(candidates.every((item) => item.kind === "helper-temp"));
  assert.match(cleanupMessage(candidates[0]), /Old temporary helper folder/);
  assert.equal(candidates.some((item) => item.path === join(tempDir, "dsh-acl-locks")), false);
  if (madeLink) assert.equal(candidates.some((item) => item.path === linked), false);
  assert.equal(candidates.some((item) => item.path === matchingFile), false);
  assert.equal(candidates.some((item) => item.path === recentFolder), false);
  assert.equal(candidates.some((item) => item.path === deepRecent), false);

  const linkRoot = join(base, "temp-link");
  if (linkDirectory(tempDir, linkRoot)) {
    const viaLink = planCleanup({ home, root, dir, tempDir: linkRoot, now });
    assert.deepEqual(viaLink.map((item) => item.path), candidates.map((item) => item.path));
  }
});

/** A run as src/parts writes it, last touched `days` ago. */
function makeOldRun(home, { days, project = join(home, "my project"), events = [], state, now }) {
  const runDir = newRunFolder(partsRoot({ home }), project);
  const paths = runPaths(runDir);
  write(join(paths.part("login"), "a.txt"), "12345");
  fs.mkdirSync(paths.state, { recursive: true });
  let run = newRun({ id: "x", owner: "me", project, subfolder: "", branch: "main", hasFileModes: false, parts: ["login", "api"], createdAt: "" });
  for (const event of events) run = applyEvent(run, event);
  writeRun(runDir, { ...run, ...state });
  ageTree(runDir, new Date(now - days * HELPER_TEMP_DAY_MS));
  return runDir;
}

test("copies of old runs are offered with what never reached the project, and removed only after a yes", (t) => {
  const { base, home, root, dir, tempDir } = fixture(t);
  const now = Date.now();
  const options = { home, root, dir, tempDir, now };
  const project = join(home, "my project");
  const started = [{ type: "started", version: { commit: "c", tree: "t" } }];
  const notes = new Map([
    [makeOldRun(home, { days: 15, events: [...started, { type: "dropped", part: "api", reason: "not needed" }], now }),
      `From ${project}. This work never got there: login (working), api (dropped).`],
    [makeOldRun(home, { days: 15, state: { state: "landed", parts: { login: { state: "merged" }, api: { state: "merged" } } }, now }),
      `From ${project}. The merged work is in that folder.`],
    [makeOldRun(home, { days: 15, state: { state: "landed", parts: { login: { state: "merged" }, api: { state: "dropped" } } }, now }),
      `From ${project}. The merged work is in that folder. This work never got there: api (dropped).`],
    [makeOldRun(home, { days: 15, state: { state: "landing", parts: { login: { state: "merged" }, api: { state: "dropped" } } }, now }),
      /From .* stopped halfway.* This work never got there: api \(dropped\)\.$/],
  ]);
  const damaged = makeOldRun(home, { days: 15, project: join(home, "other"), now });
  const withoutNotes = makeOldRun(home, { days: 15, project: join(home, "other"), now });
  fs.writeFileSync(join(damaged, "state", "run.json"), "{ damaged");
  fs.rmSync(join(withoutNotes, "state", "run.json"));
  const withoutState = makeOldRun(home, { days: 15, project: join(home, "other"), now });
  fs.rmSync(join(withoutState, "state"), { recursive: true });
  fs.writeFileSync(join(withoutState, "state"), "a file");
  for (const run of [damaged, withoutNotes, withoutState]) {
    ageTree(run, new Date(now - 15 * HELPER_TEMP_DAY_MS));
    notes.set(run, /notes are missing or damaged/);
  }

  const recent = makeOldRun(home, { days: 13, now });
  const inUse = makeOldRun(home, { days: 15, now });
  fs.utimesSync(join(inUse, "parts", "login", "a.txt"), new Date(now), new Date(now));
  const elsewhere = join(home, ".agent-hub", "parts", "my own folder", "1224-abcdef");
  const otherName = join(damaged, "..", "backup");
  for (const folder of [elsewhere, otherName]) {
    write(join(folder, "keep.txt"), "keep");
    ageTree(folder, new Date(now - 99 * HELPER_TEMP_DAY_MS));
  }
  const outside = join(base, "outside");
  write(join(outside, "1224-abcdef", "keep.txt"), "keep");
  ageTree(outside, new Date(now - 99 * HELPER_TEMP_DAY_MS));
  linkDirectory(outside, join(home, ".agent-hub", "parts", "linked-01234567"));
  write(join(home, ".agent-hub", "parts", "a-file-01234567"), "not a folder");
  linkDirectory(outside, join(damaged, "..", "1224-fedcba"));

  const candidates = planCleanup(options);
  assert.deepEqual(candidates.map((item) => item.path), [...notes.keys()].sort());
  for (const item of candidates) {
    assert.equal(item.kind, "part-run");
    const note = notes.get(item.path);
    if (typeof note === "string") assert.equal(item.note, note);
    else assert.match(item.note, note);
    assert.ok(cleanupMessage(item).startsWith(`Old copies of a project: ${item.path} (`) && cleanupMessage(item).endsWith(item.note));
  }
  assert.ok(candidates.every((item) => item.bytes >= 5));

  assert.deepEqual(applyCleanup({ ...options, planId: cleanupPlanId(candidates) }).removed, [], "nothing goes without a yes");
  write(join(candidates[0].path, "parts", "login", "a.txt"), "still in use");
  assert.equal(applyCleanup({ ...options, confirmed: true, planId: cleanupPlanId(candidates) }).changed, true, "the list is another one now");
  const rest = planCleanup(options);
  const result = applyCleanup({ ...options, confirmed: true, planId: cleanupPlanId(rest) });
  assert.deepEqual([result.removed.length, result.failed], [candidates.length - 1, []]);
  for (const path of [candidates[0].path, recent, inUse, elsewhere, otherName, join(outside, "1224-abcdef", "keep.txt")]) assert.ok(fs.existsSync(path), path);
  for (const item of rest) assert.equal(fs.existsSync(item.path), false, item.path);
});

test("the folder of a project goes with its last old run", (t) => {
  const { home, root, dir, tempDir } = fixture(t);
  const now = Date.now();
  const run = makeOldRun(home, { days: 15, now });
  const options = { home, root, dir, tempDir, now, confirmed: true };
  assert.equal(applyCleanup({ ...options, planId: cleanupPlanId(planCleanup(options)) }).removed.length, 1);
  assert.equal(fs.existsSync(join(run, "..")), false);
  assert.deepEqual(planCleanup(options), []);
});

test("helper temp cleanup removes old folders and refuses a plan whose deep folder changed", (t) => {
  const { home, root, dir, tempDir } = fixture(t);
  const now = Date.now();
  const old = new Date(now - 4 * HELPER_TEMP_DAY_MS);
  const removedFolder = join(tempDir, "agent-hub-client-O1d2Xa");
  write(join(removedFolder, "a.txt"), "old");
  ageTree(removedFolder, old);
  const recentFolder = join(tempDir, "agent-hub-client-R1c2Xa");
  write(join(recentFolder, "a.txt"), "recent");
  ageTree(recentFolder, old);
  fs.utimesSync(recentFolder, new Date(now - 60_000), new Date(now - 60_000));
  const options = { home, root, dir, tempDir, now };
  const preview = planCleanup(options);
  assert.deepEqual(preview.map((item) => item.path), [removedFolder]);
  const result = applyCleanup({ ...options, confirmed: true, planId: cleanupPlanId(preview) });
  assert.deepEqual(result.removed.map((item) => item.path), [removedFolder]);
  assert.equal(fs.existsSync(removedFolder), false);
  assert.equal(fs.existsSync(recentFolder), true);
  assert.deepEqual(planCleanup(options), []);

  const changedFolder = join(tempDir, "dsh-C1a2Xa");
  write(join(changedFolder, "nested", "a.txt"), "old");
  ageTree(changedFolder, old);
  const changedPreview = planCleanup(options);
  assert.deepEqual(changedPreview.map((item) => item.path), [changedFolder]);
  const planId = cleanupPlanId(changedPreview);
  write(join(changedFolder, "nested", "a.txt"), "new contents");
  fs.utimesSync(join(changedFolder, "nested", "a.txt"), new Date(now - 60_000), new Date(now - 60_000));
  fs.utimesSync(changedFolder, old, old);
  fs.utimesSync(join(changedFolder, "nested"), old, old);
  const stale = applyCleanup({ ...options, confirmed: true, planId });
  assert.equal(stale.changed, true);
  assert.deepEqual(stale.removed, []);
  assert.equal(fs.existsSync(changedFolder), true);
});

test("helper temp cleanup changed plan between preview and apply removes nothing", (t) => {
  const { home, root, dir, tempDir } = fixture(t);
  const now = Date.now();
  const old = new Date(now - 4 * HELPER_TEMP_DAY_MS);
  const first = join(tempDir, "dsh-F1r2Xa");
  write(join(first, "a.txt"), "old");
  ageTree(first, old);
  const options = { home, root, dir, tempDir, now };
  const preview = planCleanup(options);
  const planId = cleanupPlanId(preview);
  const added = join(tempDir, "dsh-A1d2Xa");
  write(join(added, "a.txt"), "new old candidate");
  ageTree(added, old);
  const result = applyCleanup({ ...options, confirmed: true, planId });
  assert.equal(result.changed, true);
  assert.deepEqual(result.removed, []);
  assert.equal(fs.existsSync(first), true);
  assert.equal(fs.existsSync(added), true);
});

test("what a closed Harness Hub window left behind goes after three days, but nothing of an open one", (t) => {
  const { base, home, root, dir, tempDir } = fixture(t);
  const now = Date.now();
  const stateBase = join(base, "state");
  const folder = join(stateBase, "run", "harness-hub");
  const id = (digit) => `${String(digit).repeat(8)}-0000-4000-8000-000000000000`;
  const make = (name, days) => {
    const path = join(folder, name);
    if (name.endsWith(".html")) write(path, "page");
    else write(join(path, "Default", "Preferences"), "{}");
    if (!name.endsWith(".html")) ageTree(path, new Date(now - days * HELPER_TEMP_DAY_MS));
    else fs.utimesSync(path, new Date(now - days * HELPER_TEMP_DAY_MS), new Date(now - days * HELPER_TEMP_DAY_MS));
    return path;
  };
  const old = [make(`open-${id(1)}.html`, 4), make(`profile-${id(1)}`, 4)];
  if (process.platform !== "win32") {
    const lock = join(old[1], "SingletonLock");
    const time = new Date(now - 4 * HELPER_TEMP_DAY_MS);
    fs.symlinkSync("this-computer-4242", lock);
    fs.lutimesSync(lock, time, time);
    fs.utimesSync(old[1], time, time);
  }
  const kept = [make(`profile-${id(2)}`, 2), make("profile-mine", 9), make("open-notes.html", 9), make(`profile-${id(3)}`, 9), make(`open-${id(3)}.html`, 9)];
  const record = (value) => write(join(folder, "window.json"), value);
  const paths = () => planCleanup({ home, root, dir, tempDir, now, stateBase }).map((item) => item.path);

  record(JSON.stringify({ v: 2, id: id(3), state: "ready", pid: 1, at: now }));
  assert.deepEqual(paths(), old);
  record("{");
  assert.deepEqual(paths(), [], "a damaged note may be about any of them");
  record(JSON.stringify({ v: 2, id: id(3), state: "closed", at: now }));
  assert.deepEqual(paths(), [old[0], kept[4], old[1], kept[3]].sort());

  record(JSON.stringify({ v: 2, id: id(3), state: "ready", pid: 1, at: now }));
  const options = { home, root, dir, tempDir, now, stateBase, confirmed: true };
  const result = applyCleanup({ ...options, planId: cleanupPlanId(planCleanup(options)) });
  assert.deepEqual([result.removed.map((item) => item.path), result.failed], [old, []]);
  assert.deepEqual([...old, ...kept].filter((path) => fs.existsSync(path)), kept);
});
