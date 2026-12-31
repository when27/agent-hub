import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { root } from "./platform.js";
import { trustedOrigin } from "./origin.js";

test("only the official remote can supply an executable release", () => {
  assert.equal(trustedOrigin("https://github.com/when27/agent-hub.git"), true);
  assert.equal(trustedOrigin("git@github.com:when27/agent-hub.git"), true);
  for (const url of [
    "https://example.org/when27/agent-hub.git",
    "https://github.com/when27/agent-hub.git/other",
    "./local",
    "",
  ])
    assert.equal(trustedOrigin(url), false);
});

test("release update stages packages, re-enters the new engine and recovers failed releases", async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub release ")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(base, "home"),
    remote = join(base, "origin"),
    work = join(base, "checkout");
  const previous = {};
  for (const [key, value] of Object.entries({
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: remote.replaceAll("\\", "/"),
    GIT_CONFIG_KEY_1: "safe.directory",
    GIT_CONFIG_VALUE_1: work.replaceAll("\\", "/"),
  })) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const write = (file, text) => {
    fs.mkdirSync(join(remote, file, ".."), { recursive: true });
    fs.writeFileSync(join(remote, file), text);
  };
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8", windowsHide: true },
    ).trim();
  fs.mkdirSync(remote);
  git(remote, "init", "-q", "-b", "main");
  for (const name of [
    "manager",
    "phase",
    "transaction",
    "runtime",
    "source",
    "self-update",
    "payload",
    "platform",
    "components",
    "cleanup",
    "checks",
    "auto-update",
    "local-models",
    "terminal",
    "app",
    "app-unix",
    "app-icon",
    "windows-shortcut",
    "autostart",
    "process-start",
    "own-connection",
    "failure",
    "actions",
  ]) {
    const file = "src/updater/" + name + ".js";
    write(file, fs.readFileSync(join(root, file), "utf8"));
  }
  for (const file of ["locks", "runtime-mode", "native-files", "limited-body", "openai-api/key"]) {
    write(`src/${file}.js`, fs.readFileSync(join(root, `src/${file}.js`), "utf8"));
  }
  // A test-only origin policy pins this disposable fixture to one local repository.
  write(
    "src/updater/origin.js",
    'export const trustedOrigin = url => url.replaceAll("\\\\","/")===' +
      JSON.stringify(remote.replaceAll("\\", "/")),
  );
  write("src/updater/probe.js", "export async function probe(){}");
  write("src/updater/components/sample/manifest.json", '{"id":"sample","order":1,"version":1}');
  const module = "src/updater/components/sample/index.js";
  write(module, 'export function plan(ctx){ctx.report("sample","old release")}');
  write("package.json", '{"name":"agent-hub-fixture","version":"1.0.0","type":"module"}');
  const lock =
    '{"name":"agent-hub-fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"agent-hub-fixture","version":"1.0.0"}}}';
  write("package-lock.json", lock);
  write(".gitignore", "node_modules/\n.agent-hub-stage/\n");
  for (const file of ["skills/core", "dsh/helper", "bin/hub", "agents.config.json"]) write(file, "{}");
  const commit = () => {
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "fixture");
  };
  commit();
  git(base, "clone", "-q", remote, work);
  const { manage } = await import(pathToFileURL(join(work, "src/updater/manager.js")).href);
  const run = (action, extra = {}) => manage({ action, home, tempDir: join(base, "temp"), ...extra });
  await run("install");
  const marker = join(work, "node_modules", "before");
  fs.mkdirSync(join(work, "node_modules"));
  fs.writeFileSync(marker, "previous dependencies");
  const before = git(work, "rev-parse", "HEAD");
  write(module, 'export function plan(ctx){ctx.report("sample","new release")}');
  write("package-lock.json", lock + "\n");
  commit();
  await run("update", { dryRun: true });
  assert.equal(git(work, "rev-parse", "HEAD"), before);
  assert.ok((await run("update")).some((e) => e.message === "new release"));
  assert.equal(fs.existsSync(marker), false);
  const installedLock = join(work, "node_modules", ".package-lock.json");
  const original = fs.existsSync(installedLock) ? fs.readFileSync(installedLock) : null;
  fs.writeFileSync(installedLock, "changed");
  await assert.rejects(run("rollback"), /preserve newer dependencies/);
  assert.equal(fs.readFileSync(installedLock, "utf8"), "changed");
  if (original) fs.writeFileSync(installedLock, original);
  else fs.unlinkSync(installedLock);
  await run("rollback");
  assert.equal(git(work, "rev-parse", "HEAD"), before);
  assert.equal(fs.readFileSync(marker, "utf8"), "previous dependencies");
  write(module, 'export function plan(){throw new Error("broken release")}');
  commit();
  await assert.rejects(run("update"), /failed reconciliation\. Reverting update\. broken release/);
  assert.equal(git(work, "rev-parse", "HEAD"), before);
  assert.equal(fs.readFileSync(marker, "utf8"), "previous dependencies");
  fs.writeFileSync(join(work, "user.txt"), "keep");
  assert.ok((await run("update")).some((e) => e.status === "warning"));
  assert.equal(git(work, "rev-parse", "HEAD"), before);
});
