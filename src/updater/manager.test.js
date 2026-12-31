import test from "node:test";
import { Script } from "node:vm";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { manage } from "./manager.js";
import { launch } from "./gui.js";
import { isPrivateRuntime, managerHome, selectNodeCommand, system } from "./platform.js";
import { Transaction, lock, read } from "./transaction.js";
import { discover } from "./components.js";
import { activeServers, isUpdateCheckDue } from "./runtime.js";

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-manager-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const file = join(home, ".claude", "CLAUDE.md");
  fs.mkdirSync(join(home, ".claude"));
  fs.writeFileSync(file, "User instructions\n");
  const claude = join(home, ".claude.json");
  fs.writeFileSync(claude, JSON.stringify({ unrelated: "private fixture text" }));
  const dir = managerHome(home);
  const tempDir = join(home, "temp");
  fs.mkdirSync(tempDir, { recursive: true });
  return {
    home,
    dir,
    file,
    claude,
    tempDir,
    run: (action, args = {}) => manage({
      action, home, tempDir, env: {}, stateBase: home, local: true, commandExists: () => false,
      findLocalModelServers: async () => [], checkPortFree: async () => true, ...args,
    }),
  };
}
test("dry run, install, doctor, repair, rollback and uninstall preserve personal settings", async (t) => {
  const { home, dir, file, claude, run } = fixture(t);
  const preview = await run("install", { dryRun: true });
  assert.ok(preview.some((r) => r.status === "planned"));
  assert.ok(!fs.existsSync(dir));
  assert.equal(read(file), "User instructions\n");
  const events = await run("install");
  assert.ok(!JSON.stringify(events).includes("private fixture text"));
  assert.ok(read(file).includes("allow_large:true"));
  assert.ok(JSON.parse(read(claude)).mcpServers["agent-hub"]);
  assert.equal(
    (await run("doctor")).some((r) => r.status === "planned"),
    false,
  );
  const snapshot = read(join(dir, "last"));
  await run("update");
  assert.equal(read(join(dir, "last")), snapshot);
  fs.writeFileSync(file, "My edits");
  await run("repair");
  assert.match(read(file), /^My edits.*agent-hub:skills/s);
  await run("rollback", { dryRun: true });
  assert.match(read(file), /agent-hub:skills/);
  await run("rollback");
  assert.equal(read(file), "My edits");
  await run("uninstall");
  assert.equal(JSON.parse(read(claude)).unrelated, "private fixture text");
  assert.equal(JSON.parse(read(claude)).mcpServers?.["agent-hub"], undefined);
  assert.equal(read(file), "My edits");
  assert.ok(!fs.existsSync(join(home, ".codex")));
});
test("equivalent trusted hooks stay byte-identical while incomplete hooks are repaired", async (t) => {
  const { home, run } = fixture(t);
  fs.mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(join(home, ".codex"));
  const files = [
    join(home, ".claude", "settings.json"),
    join(home, ".codex", "hooks.json"),
    join(home, ".gemini", "config", "hooks.json"),
  ];
  await run("install");
  const legacy = files.map((file) => {
    const text = read(file);
    assert.match(text, / --agent-hub-managed/);
    const trusted = text.replaceAll(" --agent-hub-managed", "");
    fs.writeFileSync(file, trusted);
    return trusted;
  });
  await run("update");
  assert.deepEqual(files.map((file) => read(file)), legacy);
  const broken = JSON.parse(legacy[2]);
  delete broken["agent-hub-skills"].PreInvocation;
  fs.writeFileSync(files[2], JSON.stringify(broken));
  await run("repair");
  assert.equal(JSON.parse(read(files[2]))["agent-hub-skills"].PreInvocation.length, 1);
});
test("retired harness preferences cannot expand a scoped update", async (t) => {
  const { dir, run, file } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ selected: ["retired"], disabled: ["gone"] }));
  await run("update");
  assert.equal(read(file), "User instructions\n");
  await assert.rejects(run("install", { only: "retired" }), /Unknown harness/);
});
test("invalid config fails before any write, and external edits block rollback", async (t) => {
  const { file, claude, run } = fixture(t);
  fs.writeFileSync(claude, "{");
  await assert.rejects(run("install"), /JSON/);
  assert.equal(read(file), "User instructions\n");
  fs.writeFileSync(claude, "{}");
  await run("install");
  fs.writeFileSync(file, "Newer text");
  await assert.rejects(run("rollback"), /newer changes/);
  assert.equal(read(file), "Newer text");
  assert.ok(JSON.parse(read(claude)).mcpServers["agent-hub"]);
});
test("a settings file in another encoding is refused and nothing changes", async (t) => {
  const { file, claude, dir, run } = fixture(t);
  const before = fs.readFileSync(claude);
  const bytes = Buffer.from("My notes from the caf\u00e9\n", "latin1");
  fs.writeFileSync(file, bytes);
  await assert.rejects(run("install"), /not UTF-8 text: CLAUDE\.md/);
  assert.ok(fs.readFileSync(file).equals(bytes));
  assert.ok(fs.readFileSync(claude).equals(before), "what was written before it is put back");
  assert.equal(fs.existsSync(join(dir, "pending")), false);
  fs.writeFileSync(file, "\uFEFFMy notes from the caf\u00e9\n");
  await run("install");
  await run("rollback");
  assert.equal(read(file), "\uFEFFMy notes from the caf\u00e9\n", "UTF-8 with its mark stays as it was");
});

test("rollback leaves a Claude file alone that got other bytes than UTF-8", async (t) => {
  const { run, claude } = fixture(t);
  await run("install");
  const [start, end] = JSON.stringify({ ...JSON.parse(read(claude)), note: "@" }).split("@");
  const bytes = Buffer.concat([Buffer.from(start), Buffer.from([0xe9]), Buffer.from(end)]);
  fs.writeFileSync(claude, bytes);
  await assert.rejects(run("rollback"), /no longer UTF-8 text: \.claude\.json/);
  assert.ok(fs.readFileSync(claude).equals(bytes));
});

test("rollback preserves newer unrelated Claude fields and notification preferences", async (t) => {
  const { run, claude, dir } = fixture(t);
  await run("install");
  const edited = JSON.parse(read(claude));
  edited.preferences = { theme: "dark" };
  fs.writeFileSync(claude, JSON.stringify(edited));
  await run("notifications", { setting: "on" });
  await run("rollback");
  assert.equal(read(join(dir, "notifications")), "on");
  const restored = JSON.parse(read(claude));
  assert.equal(restored.preferences.theme, "dark");
  assert.equal(restored.mcpServers?.["agent-hub"], undefined);
});
test("selective install and uninstall persist across later updates", async (t) => {
  const { run, home, file, dir } = fixture(t);
  const codex = join(home, ".codex", "config.toml");
  fs.mkdirSync(join(home, ".codex"));
  await run("install", { only: "codex" });
  await run("update");
  assert.match(read(codex), /mcp_servers/);
  assert.equal(read(file), "User instructions\n");
  await run("install");
  await run("uninstall", { only: "codex" });
  await run("repair");
  assert.doesNotMatch(read(codex), /mcp_servers/);
  const state = JSON.parse(read(join(dir, "state.json")));
  assert.ok(state.harnesses.claude);
  assert.equal(state.harnesses.codex, undefined);
  assert.ok(state.components.skills);
});
test("a broken index is reported without blocking independent setup", async (t) => {
  const { home, run } = fixture(t);
  const folder = join(home, "local", "indexes", "a".repeat(32));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(join(folder, "index.sqlite"), "broken");
  assert.ok((await run("install", { component: "indexes" })).some((e) => e.status === "warning"));
  assert.equal(read(join(folder, "index.sqlite")), "broken");
});
test("repair can recover a crashed transaction and competing updates are refused", async (t) => {
  const { file, dir, run } = fixture(t);
  const unlock = lock(dir);
  try {
    await assert.rejects(run("install"), /running/);
    const tx = new Transaction(dir);
    tx.write(file, read(file), "partial");
  } finally {
    unlock();
  }
  await assert.rejects(run("notifications", { setting: "on" }), /Interrupted/, "a small setting does not start a recovery");
  const preview = await run("install", { dryRun: true });
  assert.ok(preview.some((e) => e.message.startsWith("Interrupted transaction")));
  assert.equal(read(file), "partial", "a dry run changes nothing");
  const events = await run("repair");
  assert.ok(events.some((e) => e.message === "Recovered interrupted transaction"));
  assert.match(read(file), /^User instructions\n.*agent-hub:skills/s, "it takes the half step back and then does the whole repair");
  assert.equal(fs.existsSync(join(dir, "pending")), false);
});
test("install and update go on by themselves after a run that was cut off", async (t) => {
  const { claude, file, dir, run } = fixture(t);
  for (const action of ["install", "update"]) {
    fs.writeFileSync(file, "User instructions\n");
    fs.mkdirSync(dir, { recursive: true });
    new Transaction(dir).write(file, read(file), "partial");
    const events = await run(action);
    assert.ok(events.some((e) => e.message === "Recovered interrupted transaction"), action);
    assert.match(read(file), /^User instructions\n.*agent-hub:skills/s, action);
    assert.ok(JSON.parse(read(claude)).mcpServers["agent-hub"], action);
  }
});
test("a file that changed after a crash is kept and does not block the next run", async (t) => {
  const { file, dir, home, run } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  const other = join(home, "other.txt");
  fs.writeFileSync(other, "before");
  const tx = new Transaction(dir);
  tx.write(file, read(file), "partial");
  tx.write(other, "before", "partial");
  fs.writeFileSync(file, "My newer text\n");
  const events = await run("repair");
  const kept = events.filter((e) => /^Left /.test(e.message));
  assert.deepEqual(kept.map((e) => [e.message, e.status]), [
    ["Left CLAUDE.md as it is, because it changed since then.", "warning"],
  ]);
  assert.match(read(file), /^My newer text\n/);
  assert.equal(read(other), "before", "the rest is taken back");
  await run("doctor");

  const failing = fixture(t);
  fs.mkdirSync(failing.dir, { recursive: true });
  new Transaction(failing.dir).write(failing.file, read(failing.file), "partial");
  fs.writeFileSync(failing.file, "My newer secret text\n");
  fs.writeFileSync(failing.claude, '{"secret": "private-claude-content');
  await assert.rejects(failing.run("install"), (error) => {
    assert.match(error.message, /Left as they are, because they changed meanwhile: CLAUDE\.md\.$/);
    assert.equal(error.message.includes("My newer secret text"), false);
    assert.equal(error.message.includes("private-claude-content"), false);
    return true;
  });
  assert.equal(read(failing.file), "My newer secret text\n");
});
test("damaged notes of the manager are reported and written again", async (t) => {
  const { dir, claude, run } = fixture(t);
  await run("install");
  const stateFile = join(dir, "state.json");
  for (const text of [
    '{"schema":1,"comp', "[]", "null", "\"text\"", "",
    '{"components":null}', '{"selected":"codex"}',
  ]) {
    fs.writeFileSync(stateFile, text);
    const warned = (events) => events.some((e) => e.status === "warning" && e.message.includes("notes were damaged"));
    assert.ok(warned(await run("doctor")), text);
    assert.ok(warned(await run("repair")), text);
    assert.equal(JSON.parse(read(stateFile)).schema, 1, text);
    assert.equal(warned(await run("doctor")), false, text);
  }
  assert.ok(JSON.parse(read(claude)).mcpServers["agent-hub"]);
});
test("a rollback waits until agent calls are finished", async (t) => {
  const { dir, file, home, run } = fixture(t);
  await run("install");
  const installed = read(file);
  const callNote = join(home, "run", process.ppid + "-1.json");
  fs.mkdirSync(join(home, "run"));
  fs.writeFileSync(callNote, "");
  await assert.rejects(run("rollback"), /Agent calls in progress/);
  await assert.rejects(run("rollback", { component: "skills" }), /Agent calls in progress/);
  new Transaction(dir).write(file, installed, "partial");
  await assert.rejects(run("repair"), /Agent calls in progress/);
  assert.equal(read(file), "partial");
  fs.rmSync(callNote);
  await run("repair");
  assert.equal(read(file), installed);
});
test("two hub folders do not change the settings of the agent apps at the same time", async (t) => {
  const { dir, run } = fixture(t);
  const unlock = lock(join(dir, "..")); // what the manager of another hub folder holds
  try {
    await assert.rejects(run("install"), /Another update is running/);
    assert.equal(fs.existsSync(join(dir, "manager.lock")), false, "its own lock is free again");
    await run("doctor");
  } finally {
    unlock();
  }
  await run("install");
  assert.equal(fs.existsSync(join(dir, "..", "manager.lock")), false);
});
test("doctor says why the last run failed until one succeeds", async (t) => {
  const { claude, run } = fixture(t);
  const good = read(claude);
  fs.writeFileSync(claude, '{"unrelated": "private fixture text');
  await assert.rejects(run("install"));
  const note = async () => (await run("doctor", { only: "codex" })).find((e) => e.message.startsWith("The last install stopped on"));
  const failure = await note();
  assert.equal(failure.status, "warning");
  assert.ok(!failure.message.includes("private"), "a settings file can hold keys");
  fs.writeFileSync(claude, good);
  await run("install");
  assert.equal(await note(), undefined);
});
test("a lock that a crash left behind does not block the manager for good", (t) => {
  const { dir } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "manager.lock");
  const leave = (text, ageMs) => {
    fs.writeFileSync(file, text);
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  };
  const inUse = JSON.stringify({ pid: process.pid, nonce: "other" });
  for (const text of ["", '{"pid":', "null"]) {
    leave(text, 0);
    assert.throws(() => lock(dir), /running/, `just being written: ${text}`);
    leave(text, 60_000);
    lock(dir)();
    assert.equal(fs.existsSync(file), false, text);
  }
  leave(inUse, 60_000);
  assert.throws(() => lock(dir), /running/, "a long update keeps its lock");
  leave(inUse, 3 * 3600_000);
  lock(dir)();
  assert.equal(fs.existsSync(file), false, "another program has the number by now");
});
test("an empty or marked Claude settings file can be written and rolled back", async (t) => {
  const { claude, dir } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  for (const before of ["  \n", '\uFEFF{"mine":1}']) {
    fs.writeFileSync(claude, before);
    const tx = new Transaction(dir);
    tx.write(claude, before, JSON.stringify({ mcpServers: { "agent-hub": { command: "node" } } }));
    await tx.rollback();
    assert.equal(JSON.parse(read(claude)).mcpServers?.["agent-hub"], undefined, JSON.stringify(before));
  }
});
test("a server looks for updates at most once a day, and only when that is on", (t) => {
  const { dir } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  const set = (name, text) => fs.writeFileSync(join(dir, name), text);
  assert.equal(isUpdateCheckDue(dir), false, "never switched on");
  set("notifications", "on");
  assert.equal(isUpdateCheckDue(dir), true, "never looked");
  for (const [last, isDue] of [[String(Date.now() - 1000), false], [String(Date.now() - 90000000), true], ["", true], ["damaged", true]]) {
    set("last-check", last);
    assert.equal(isUpdateCheckDue(dir), isDue, last);
  }
  set("state.json", '{"uninstalled":true}');
  assert.equal(isUpdateCheckDue(dir), false, "uninstalled");
});
test("metadata migration is reversible and preserves explicit approval", async (t) => {
  const { run, home } = fixture(t);
  const path = join(home, "local", "indexes", "a".repeat(32));
  fs.mkdirSync(path, { recursive: true });
  const db = new DatabaseSync(join(path, "index.sqlite"));
  try {
    db.exec(
      "CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES('schema_version','1')",
    );
    const get = () => db.prepare("SELECT value FROM meta WHERE key='allow_large'").get()?.value;
    await run("repair", { component: "indexes" });
    assert.equal(get(), "0");
    await run("rollback");
    assert.equal(get(), undefined);
    db.exec("INSERT INTO meta VALUES('allow_large','1')");
    await run("repair", { component: "indexes" });
    assert.equal(get(), "1");
  } finally {
    db.close();
  }
});
test("component discovery rejects unsafe manifests and recognizes new features", (t) => {
  const { home } = fixture(t);
  const folder = join(home, "sample");
  fs.mkdirSync(folder);
  const file = join(folder, "manifest.json");
  fs.writeFileSync(file, JSON.stringify({ id: "sample", version: 1, order: 4 }));
  assert.equal(discover(home)[0].id, "sample");
  fs.writeFileSync(file, JSON.stringify({ id: "../test", version: 1, order: 4 }));
  assert.throws(() => discover(home), /Invalid component/);
  for (const platform of ["win32", "darwin", "linux"]) assert.ok(system(platform).open.length);
});
test("runtime probes identify live outdated clients and ignore stale records", async (t) => {
  const { dir, run } = fixture(t);
  const servers = join(dir, "servers");
  fs.mkdirSync(servers, { recursive: true });
  const file = join(servers, "old.json");
  fs.writeFileSync(file, JSON.stringify({ caller: "codex", pid: process.pid, version: "old" }));
  assert.equal(activeServers(dir).length, 1);
  assert.ok((await run("doctor")).some((e) => e.id === "codex" && e.status === "restart"));
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal(activeServers(dir).length, 0);
});
test("local manager accepts only same-origin authenticated actions", async (t) => {
  const calls = [];
  const { url, server } = await launch(
    false,
    async (opts) => {
      calls.push(opts);
      return [];
    },
    false,
  );
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  const page = await (await fetch(origin)).text();
  new Script(page.match(/<script>([\s\S]+)<\/script>/)[1]);
  const request = (headers, action = "doctor") =>
    fetch(origin + "/run", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ action, home: "untrusted" }),
    });
  assert.equal((await request({ origin })).status, 403);
  const authorization = "Bearer " + hash.slice(1);
  assert.equal((await request({ authorization, origin: "https://example.invalid" })).status, 403);
  assert.equal((await request({ authorization, origin }, "unknown")).status, 400);
  assert.equal((await request({ authorization, origin })).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, undefined);
});

test("private runtime selection follows precedence and upgrades to a newer private Node", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-node-select-")));
  const outside = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-node-outside-")));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 4 });
  });
  const oldRuntime = join(home, ".agent-hub", "runtime", "node-v24", "node.exe");
  const newRuntime = join(home, ".agent-hub", "runtime", "node-v25", "node.exe");
  for (const file of [oldRuntime, newRuntime]) {
    fs.mkdirSync(join(file, ".."), { recursive: true });
    fs.writeFileSync(file, "");
  }
  const saved = join(outside, "node.exe");
  fs.writeFileSync(saved, "");
  const sibling = join(home, ".agent-hub", "runtime-other", "node.exe");
  fs.mkdirSync(join(sibling, ".."), { recursive: true });
  fs.writeFileSync(sibling, "");
  assert.equal(isPrivateRuntime(oldRuntime, home), true);
  assert.equal(isPrivateRuntime(saved, home), false);
  assert.equal(isPrivateRuntime(sibling, home), false);
  const chosen = join(outside, "chosen.exe");
  fs.writeFileSync(chosen, "");
  assert.equal(selectNodeCommand({
    requested: "C:\\requested\\node.exe",
    chosen: undefined,
    saved,
    home,
    running: oldRuntime,
  }), "C:\\requested\\node.exe");
  assert.equal(selectNodeCommand({ chosen: undefined, saved, home, running: oldRuntime }), saved);
  assert.equal(selectNodeCommand({ chosen: undefined, saved: "node", home, running: oldRuntime }), oldRuntime);
  assert.equal(selectNodeCommand({ chosen: undefined, saved: oldRuntime, home, running: newRuntime }), newRuntime);
  assert.equal(selectNodeCommand({
    chosen: undefined,
    saved: oldRuntime,
    home,
    running: saved,
    defaultCommand: "fallback-node",
  }), "fallback-node");
  assert.equal(selectNodeCommand({
    chosen: undefined,
    saved: join(outside, "gone.exe"),
    home,
    running: saved,
    defaultCommand: "fallback-node",
  }), "fallback-node");
  assert.equal(selectNodeCommand({ chosen, saved, home, running: oldRuntime }), chosen);
  assert.equal(selectNodeCommand({
    requested: "C:\\requested\\node.exe",
    chosen,
    saved,
    home,
    running: oldRuntime,
  }), "C:\\requested\\node.exe");
  assert.equal(selectNodeCommand({ chosen: join("relative", "node.exe"), saved, home, running: oldRuntime }), saved);
  assert.equal(selectNodeCommand({
    chosen: join(outside, "missing-chosen.exe"),
    saved,
    home,
    running: oldRuntime,
  }), saved);
  const link = join(outside, "home-link");
  try {
    fs.symlinkSync(home, link, process.platform === "win32" ? "junction" : "dir");
    assert.equal(managerHome(link), managerHome(home));
  } catch {
    // Some CI filesystems do not allow linking; managerHome still resolves existing paths.
  }
});

test("first run status, packaged doctor hints and setup validation stay safe", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-gui-")));
  const rootFolder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-gui-root-")));
  const projects = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-gui-projects-")));
  t.after(() => {
    for (const folder of [home, rootFolder, projects]) {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  fs.writeFileSync(join(rootFolder, "package.json"), JSON.stringify({ name: "agent-hub", version: "9.9.9" }));
  fs.writeFileSync(join(rootFolder, ".agent-hub-package.json"), JSON.stringify({
    version: "9.9.9",
    commit: "deadbeefcafebabe",
  }));
  const calls = [];
  let gate = null;
  const run = async (options) => {
    calls.push(options);
    if (gate) await gate;
    return options.action === "clients"
      ? [{ id: "claude", message: "installed", status: "info" }]
      : [{ id: "skills", message: "done", status: "info" }];
  };
  const { url, server } = await launch(false, run, false, {
    home,
    env: {},
    root: rootFolder,
    commandExists: () => false,
  });
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  const authorization = "Bearer " + hash.slice(1);
  const post = (body) => fetch(origin + "/run", {
    method: "POST",
    headers: { "content-type": "application/json", origin, authorization },
    body: JSON.stringify(body),
  });
  const page = await (await fetch(origin)).text();
  const pageText = page.replace(/\s+/g, " ");
  assert(page.includes('for="projects"'));
  assert(page.includes('role="alert"'));
  assert(page.includes("Add an agent"));
  assert(page.includes("Set up Agent Hub"));
  assert(pageText.includes(
    "Pick the agents you use. Agent Hub needs at least two so they can ask each other for help."));
  assert(pageText.includes(
    "The folder that holds your projects. Antigravity and DeepSeek start outside your projects, so Agent Hub needs this to find them. You can leave it empty and add it later."));
  assert(!page.includes("Agent Hub indexes the projects in this folder"));
  assert(page.includes("input.checked = Boolean(client.installed);"));
  assert(page.includes("if (client.installed || !client.canInstall)"));
  assert(page.includes("Install from vendor"));
  assert(page.includes("open a NEW terminal and run "));
  assert(page.includes('document.createElement("code")'));
  assert(page.includes("could not be installed. Install it from "));
  assert(page.includes('id="autoupdate"'));
  assert(page.includes("Update the agent apps when Harness Hub opens"));
  assert(page.includes('autoupdate: "Saving automatic updates"'));
  assert(page.includes('firstRun ? "Set up Agent Hub" : "Agents"'));
  assert(page.includes("Choose the agents to add and install their integrations."));
  assert(page.includes('repair: "Repair integrations"'));
  assert(page.includes('rollback: "Roll back the last change"'));
  assert(page.includes('["update", "install", "repair"].includes(action)'));
  new Script(page.match(/<script>([\s\S]+)<\/script>/)[1]);

  const initial = await (await post({ action: "status" })).json();
  assert.equal(initial.firstRun, true);
  assert.equal(initial.packaged, true);
  assert.equal(initial.version, "9.9.9");
  assert.equal(initial.platform, process.platform);
  assert.equal(initial.notifications, false);
  assert.equal(initial.autoUpdate, true, "on until the user turns it off");
  assert.equal(initial.clients.length, 4);
  for (const client of initial.clients) {
    assert.deepEqual(Object.keys(client).sort(), ["canInstall", "docs", "hasProfile", "id", "installed", "signIn", "title"]);
    assert.equal(client.installed, false);
  }
  fs.mkdirSync(managerHome(home), { recursive: true });
  fs.writeFileSync(join(managerHome(home), "state.json"), JSON.stringify({
    schema: 1,
    components: { skills: 2 },
    harnesses: {},
    uninstalled: false,
  }));
  const normal = await (await post({ action: "status" })).json();
  assert.equal(normal.firstRun, false);

  const invalidClient = await post({ action: "setup", clients: ["evil"], projectsDir: projects });
  assert.equal(invalidClient.status, 400);
  assert.match((await invalidClient.json()).error, /Unknown client selection/);
  const duplicate = await post({ action: "setup", clients: ["claude", "claude"], projectsDir: projects });
  assert.equal(duplicate.status, 400);
  const filePath = join(projects, "not-a-folder");
  fs.writeFileSync(filePath, "");
  const invalidProjects = await post({ action: "setup", clients: ["claude"], projectsDir: filePath });
  assert.equal(invalidProjects.status, 400);
  assert.equal((await invalidProjects.json()).error, "Expected a projects folder.");
  assert.equal(calls.length, 0);

  const setup = await post({
    action: "setup",
    clients: ["claude"],
    projectsDir: projects,
    embeddings: true,
    home: "untrusted",
  });
  assert.equal(setup.status, 200);
  const events = await setup.json();
  assert.deepEqual(events.map(event => event.id), ["claude", "skills"]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { action: "clients", clientIds: ["claude"], dryRun: false });
  assert.equal(calls[1].action, "install");
  assert.equal(calls[1].projectsDir, projects);
  assert.equal(calls[1].embeddings, true);
  assert.equal(calls[1].home, undefined);

  let release;
  gate = new Promise(resolve => {
    release = resolve;
  });
  let started;
  const startedPromise = new Promise(resolve => {
    started = resolve;
  });
  const gated = await launch(false, async (options) => {
    started(options);
    await gate;
    return [];
  }, false, { home, env: {}, root: rootFolder, commandExists: () => false });
  t.after(() => gated.server.close());
  const gatedUrl = new URL(gated.url);
  const gatedHeaders = {
    "content-type": "application/json",
    origin: gatedUrl.origin,
    authorization: "Bearer " + gatedUrl.hash.slice(1),
  };
  const pending = fetch(gatedUrl.origin + "/run", {
    method: "POST",
    headers: gatedHeaders,
    body: JSON.stringify({ action: "doctor" }),
  });
  await startedPromise;
  const during = await (await fetch(gatedUrl.origin + "/run", {
    method: "POST",
    headers: gatedHeaders,
    body: JSON.stringify({ action: "status" }),
  })).json();
  assert.equal(during.progress.step, "Checking installation");
  const askProgress = async () => {
    const answer = await fetch(gatedUrl.origin + "/run", {
      method: "POST",
      headers: gatedHeaders,
      body: JSON.stringify({ action: "progress" }),
    });
    assert.equal(answer.status, 200, "progress does not wait for the running action");
    return answer.json();
  };
  const light = await askProgress();
  assert.deepEqual(Object.keys(light), ["progress"], "progress answers without the full status");
  assert.equal(light.progress.step, "Checking installation");
  assert.ok(Number.isFinite(light.progress.elapsedMs) && light.progress.elapsedMs >= 0);
  release();
  assert.equal((await pending).status, 200);
  assert.deepEqual(await askProgress(), { progress: null }, "nothing runs after the action");
  const noKey = await fetch(gatedUrl.origin + "/run", {
    method: "POST",
    headers: { "content-type": "application/json", origin: gatedUrl.origin },
    body: JSON.stringify({ action: "progress" }),
  });
  assert.notEqual(noKey.status, 200, "progress still needs the key");

  const failing = await launch(false, async () => {
    throw new Error("secret-token-xyz");
  }, false, { home, env: {}, root: rootFolder, commandExists: () => false });
  t.after(() => failing.server.close());
  const failingUrl = new URL(failing.url);
  const failed = await fetch(failingUrl.origin + "/run", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: failingUrl.origin,
      authorization: "Bearer " + failingUrl.hash.slice(1),
    },
    body: JSON.stringify({ action: "doctor" }),
  });
  assert.equal(failed.status, 500);
  const failedBody = await failed.json();
  assert(!failedBody.error.includes("secret-token-xyz"));
  assert(failedBody.error.includes("~/.agent-hub/bin/agent-hub doctor"));
});

test("setup failures return the error with partial events so the page can try again", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-gui-error-")));
  const projects = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-gui-error-projects-")));
  t.after(() => {
    for (const folder of [home, projects]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  const calls = [];
  const run = async (options) => {
    calls.push(options);
    if (options.action === "clients") {
      return [{ id: "claude", message: "Claude Code installed.", status: "info" }];
    }
    if (options.action === "install") return { error: "Installation failed. Check the log." };
    return [];
  };
  const { url, server } = await launch(false, run, false, {
    home,
    env: {},
    commandExists: () => false,
  });
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  const response = await fetch(origin + "/run", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      authorization: "Bearer " + hash.slice(1),
    },
    body: JSON.stringify({ action: "setup", clients: ["claude"], projectsDir: projects }),
  });
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.error, "Installation failed. Check the log.");
  assert.deepEqual(body.events, [
    { id: "claude", message: "Claude Code installed.", status: "info" },
  ]);
  assert.deepEqual(calls.map(call => call.action), ["clients", "install"]);
  const page = await (await fetch(origin)).text();
  assert(page.includes("if (body && Array.isArray(body.events)) events = body.events;"));
  assert(page.includes("const partial = Array.isArray(error.events) ? error.events : [];"));
  assert(page.includes('$("#setup").hidden = false;'));
  assert(
    page.indexOf('id="next-steps"') < page.indexOf('id="results-section"'),
    "Next steps must appear before results",
  );
  assert(page.includes('id="warnings"'));
  assert(page.includes('<details id="details" hidden>'));
  assert(page.includes("<summary>Technical details</summary>"));
  assert(page.includes("detailsBox.open = false;"));
  assert(page.includes("section nav"));
});

test("absent agents report Not installed once without duplicate skipped paths", async (t) => {
  const { run } = fixture(t);
  const events = await run("doctor");
  const skippedNotInstalled = events.filter(
    (event) => /^skipped: .* is not installed$/.test(event.message),
  );
  assert.deepEqual(skippedNotInstalled, []);
  const antigravity = events.filter((event) => event.id === "antigravity");
  assert.deepEqual(
    antigravity.map((event) => event.message),
    ["Not installed"],
  );
});

test("rollback removes newly created profile folders and uninstall cleans home Claude config without .claude", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-profile-rollback-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const tempDir = join(home, "temp");
  fs.mkdirSync(tempDir, { recursive: true });
  const run = (action, extra = {}) =>
    manage({
      action,
      home,
      tempDir,
      env: {},
      stateBase: home,
      local: true,
      commandExists: (command) => command === "codex" || command === "agy" || command === "claude",
      ...extra,
    });
  await run("install");
  assert.equal(fs.existsSync(join(home, ".codex", "config.toml")), true);
  assert.equal(fs.existsSync(join(home, ".gemini", "config", "hooks.json")), true);
  assert.equal(fs.existsSync(join(home, ".claude.json")), true);

  await run("rollback");
  assert.equal(fs.existsSync(join(home, ".codex")), false, "new .codex directory removed on rollback");
  assert.equal(fs.existsSync(join(home, ".gemini")), false, "new .gemini directory tree removed on rollback");
  assert.equal(fs.existsSync(join(home, ".claude")), false, "new .claude directory removed on rollback");
  assert.equal(fs.existsSync(join(home, ".claude.json")), false, "new .claude.json removed on rollback");

  // Reinstall, remove only ~/.claude, then uninstall: ~/.claude.json must still be cleaned.
  await run("install", { only: "claude" });
  fs.rmSync(join(home, ".claude"), { recursive: true, force: true });
  await run("uninstall", { only: "claude" });
  assert.equal(JSON.parse(read(join(home, ".claude.json"))).mcpServers?.["agent-hub"], undefined);
  assert.equal(fs.existsSync(join(home, ".claude")), false);
});

test("GUI rejects multi-byte UTF-8 bodies over 2048 bytes and switching old private runtime emits no warning", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-gui-limit-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const { url, server } = await launch(false, async () => [], false, {
    home,
    env: {},
    commandExists: () => false,
  });
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  // 800 3-byte UTF-8 characters = 2400 bytes (> 2048) even though string length is < 900.
  const payload = JSON.stringify({ action: "doctor", projectsDir: "é".repeat(1200) });
  assert(Buffer.byteLength(payload, "utf8") > 2048);
  const res = await fetch(origin + "/run", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      authorization: "Bearer " + hash.slice(1),
    },
    body: payload,
  });
  assert.equal(res.status, 413);

  const dir = managerHome(home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      schema: 1,
      nodeCommand: join(home, ".agent-hub", "runtime", "node-v24.0.0-old", "node.exe"),
      components: {},
      harnesses: {},
    }),
  );
  const events = await manage({
    action: "doctor",
    home,
    tempDir: join(home, "temp-doctor"),
    env: {},
    stateBase: home,
    local: true,
    commandExists: () => false,
    findLocalModelServers: async () => [],
    checkPortFree: async () => true,
  });
  assert.equal(
    events.some((event) => event.id === "node" && /Configured runtime missing/.test(event.message)),
    false,
  );
});
