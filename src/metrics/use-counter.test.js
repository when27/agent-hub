import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { HUB_ROOT } from "../config.js";
import { createHubServer } from "../hub-server.js";
import {
  USE_COUNTS_MAX_BYTES,
  USE_COUNTS_MAX_DAYS,
  USE_COUNTS_MAX_NAMES,
  createUseCounter,
  readUses,
} from "./use-counter.js";

function tempDir(t, prefix = "hub-use-counter-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function localTime(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour).getTime();
}

function localDate(ms) {
  const date = new Date(ms);
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function waitFor(predicate, timeout = 3000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("counts add up across chats, helpers and counters", async (t) => {
  const stateDir = tempDir(t);
  const clock = localTime(2026, 12, 28);
  const chat = createUseCounter({ stateDir, isHelper: false, now: () => clock, flushMs: 60_000 });
  const helper = createUseCounter({ stateDir, isHelper: true, now: () => clock, flushMs: 60_000 });

  chat.countTool("find_files");
  chat.countTool("find_files");
  helper.countTool("find_files");
  chat.countSkills(["testing", "testing", "language-notes/rust"]);
  helper.countSkills(["testing"]);
  await Promise.all([chat.flush(), helper.flush()]);

  const file = join(stateDir, "local", "use-counts.json");
  assert.equal(existsSync(file), true);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.since, clock);
  assert.deepEqual(raw.tools.find_files, {
    chats: 2, helpers: 1, last: clock, days: { [localDate(clock)]: 3 },
  });

  const uses = readUses(stateDir, { now: () => clock });
  assert.equal(uses.since, clock);
  assert.deepEqual(uses.tools.find_files, {
    total: 3, chats: 2, helpers: 1, week: 3, month: 3, last: clock,
  });
  assert.deepEqual(uses.skills.testing, {
    total: 2, chats: 1, helpers: 1, week: 2, month: 2, last: clock,
  });
  assert.equal(uses.skills["language-notes/rust"].total, 1);
  assert.equal(uses.skills["language-notes"], undefined);

  chat.countTool("find_files");
  await chat.flush();
  assert.equal(readUses(stateDir, { now: () => clock }).tools.find_files.total, 4);

  // A normal close flushes even when the timer has not fired.
  const late = createUseCounter({ stateDir, isHelper: false, now: () => clock, flushMs: 3_600_000 });
  late.countTool("late_tool");
  await late.flush();
  assert.equal(readUses(stateDir, { now: () => clock }).tools.late_tool.total, 1);
});

test("days keep the newest 30 across a month end, and a clock that goes back", async (t) => {
  const stateDir = tempDir(t);
  let clock = localTime(2026, 12, 31);
  const counter = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
  counter.countTool("t");
  counter.countTool("t");
  clock = localTime(2027, 1, 2);
  counter.countTool("t");
  await counter.flush();

  let uses = readUses(stateDir, { now: () => clock });
  assert.equal(uses.tools.t.total, 3);
  assert.equal(uses.tools.t.week, 3, "Dec 31 and Jan 2 are both in the last 7 days");
  assert.equal(uses.tools.t.month, 3);

  // The computer's clock moves back: the use on Dec 30 is added, but Jan 2 is now in the future.
  clock = localTime(2026, 12, 30);
  counter.countTool("t");
  await counter.flush();
  uses = readUses(stateDir, { now: () => clock });
  assert.equal(uses.tools.t.total, 4);
  assert.equal(uses.tools.t.week, 1, "on Dec 30, Dec 31 and Jan 2 are in the future");
  assert.equal(uses.tools.t.month, 1);
  const raw = JSON.parse(readFileSync(join(stateDir, "local", "use-counts.json"), "utf8"));
  assert.deepEqual(Object.keys(raw.tools.t.days).sort(), ["2026-12-30", "2026-12-31", "2027-01-02"]);

  // Forty consecutive days keep the newest 30 day buckets while the all-time total stays.
  const rollingDir = tempDir(t);
  clock = localTime(2026, 12, 1);
  const rolling = createUseCounter({ stateDir: rollingDir, now: () => clock, flushMs: 60_000 });
  for (let index = 0; index < 40; index += 1) {
    rolling.countTool("daily");
    clock += 24 * 60 * 60 * 1000;
  }
  clock -= 24 * 60 * 60 * 1000;
  await rolling.flush();
  const stored = JSON.parse(readFileSync(join(rollingDir, "local", "use-counts.json"), "utf8"));
  const days = Object.keys(stored.tools.daily.days).sort();
  assert.equal(days.length, USE_COUNTS_MAX_DAYS);
  assert.equal(days[0], "2026-12-11");
  assert.equal(days.at(-1), "2027-01-09");
  uses = readUses(rollingDir, { now: () => clock });
  assert.equal(uses.tools.daily.total, 40);
  assert.equal(uses.tools.daily.month, 30);
  assert.equal(uses.tools.daily.week, 7);
});

test("more than USE_COUNTS_MAX_NAMES names keep the ones used last", async (t) => {
  for (const kind of ["tools", "skills"]) {
    const stateDir = tempDir(t);
    let clock = localTime(2026, 12, 28);
    const counter = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
    const count = (name) => {
      if (kind === "tools") counter.countTool(name);
      else counter.countSkills([name]);
    };
    const total = USE_COUNTS_MAX_NAMES + 3;
    for (let index = 0; index < total; index += 1) {
      clock += 1000;
      count(`name-${String(index).padStart(3, "0")}`);
    }
    await counter.flush();
    let uses = readUses(stateDir, { now: () => clock });
    let names = Object.keys(uses[kind]);
    assert.equal(names.length, USE_COUNTS_MAX_NAMES, kind);
    for (const gone of ["name-000", "name-001", "name-002"]) {
      assert.equal(uses[kind][gone], undefined, `${kind} ${gone}`);
    }
    assert.equal(uses[kind]["name-003"].total, 1, kind);
    assert.equal(uses[kind][`name-${String(total - 1).padStart(3, "0")}`].total, 1, kind);

    clock += 1000;
    count("name-000");
    await counter.flush();
    uses = readUses(stateDir, { now: () => clock });
    names = Object.keys(uses[kind]);
    assert.equal(names.length, USE_COUNTS_MAX_NAMES, kind);
    assert.equal(uses[kind]["name-000"].total, 1, `${kind} used again is kept`);
    assert.equal(uses[kind]["name-003"], undefined, `${kind} the oldest kept one goes`);
  }
});

test("readUses reads the clock once, even across midnight", async (t) => {
  const stateDir = tempDir(t);
  const day = localTime(2026, 12, 22);
  const counter = createUseCounter({ stateDir, now: () => day, flushMs: 60_000 });
  counter.countTool("daily");
  await counter.flush();
  let calls = 0;
  const times = [localTime(2026, 12, 28, 23), localTime(2026, 12, 29, 1)];
  const uses = readUses(stateDir, {
    now: () => {
      const value = times[Math.min(calls, times.length - 1)];
      calls += 1;
      return value;
    },
  });
  assert.equal(calls, 1, "the clock is read once");
  assert.equal(uses.tools.daily.week, 1, "Dec 22 is still within 7 days on Dec 28");
  assert.equal(uses.tools.daily.month, 1);
  assert.equal(uses.tools.daily.last, day);
});

test("two counters flushing at the same time never lose a count", async (t) => {
  const stateDir = tempDir(t);
  const clock = localTime(2026, 12, 28);
  const first = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
  const second = createUseCounter({ stateDir, isHelper: true, now: () => clock, flushMs: 60_000 });
  for (let round = 1; round <= 8; round += 1) {
    first.countTool("shared");
    second.countTool("shared");
    first.countSkills(["testing"]);
    second.countSkills(["testing"]);
    await Promise.all([first.flush(), second.flush()]);
    const uses = readUses(stateDir, { now: () => clock });
    assert.equal(uses.tools.shared.total, round * 2, `round ${round}`);
    assert.equal(uses.tools.shared.chats, round);
    assert.equal(uses.tools.shared.helpers, round);
    assert.equal(uses.skills.testing.total, round * 2);
  }
});

test("several real processes writing at once add up", async (t) => {
  const stateDir = tempDir(t);
  const script = `
    const { createUseCounter } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "use-counter.js")).href)});
    const id = process.argv[1];
    const counter = createUseCounter({ stateDir: process.argv[2], flushMs: 60000 });
    for (let i = 0; i < 25; i += 1) {
      counter.countTool("shared_tool");
      counter.countTool("only_" + id);
      counter.countSkills(["testing"]);
    }
    await counter.flush();
  `;
  const children = 4;
  const results = await Promise.all(Array.from({ length: children }, (_, index) => new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawn(process.execPath, ["--input-type=module", "-e", script, String(index), stateDir], {
        stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      });
    } catch (error) {
      if (error?.code === "EPERM" || error?.code === "EACCES") resolvePromise({ blocked: true, error });
      else reject(error);
      return;
    }
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolvePromise({ blocked: error?.code === "EPERM" || error?.code === "EACCES", error }));
    child.on("close", (code) => resolvePromise({ code, stderr }));
    if (stderr.length > 1_000_000) child.kill();
    setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 20_000).unref?.();
  })));
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr ?? String(result.error));
  }
  const uses = readUses(stateDir, { now: () => Date.now() });
  assert.equal(uses.tools.shared_tool.total, children * 25);
  assert.equal(uses.skills.testing.total, children * 25);
  for (let index = 0; index < children; index += 1) {
    assert.equal(uses.tools[`only_${index}`].total, 25);
  }
});

test("a process that ends right after a call still counts it", (t) => {
  const stateDir = tempDir(t);
  const script = `import { createUseCounter } from ${JSON.stringify(new URL("./use-counter.js", import.meta.url).href)};
    createUseCounter({ stateDir: process.argv[1], flushMs: 50 }).countTool("find_files");`;
  const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script, stateDir], { encoding: "utf8", timeout: 30_000 });
  assert.equal(status, 0, stderr);
  assert.equal(readUses(stateDir).tools.find_files.total, 1);
});

test("damaged, foreign and huge files are replaced and kept once as .damaged", async (t) => {
  const root = tempDir(t);
  const clock = localTime(2026, 12, 28);
  const cases = [
    ["damaged", "{"],
    ["foreign", JSON.stringify({ version: 2, since: 1, tools: { old_tool: {} }, skills: {} })],
    ["huge", Buffer.alloc(USE_COUNTS_MAX_BYTES + 1, "x")],
  ];
  for (const [label, content] of cases) {
    const stateDir = join(root, label);
    mkdirSync(join(stateDir, "local"), { recursive: true });
    const file = join(stateDir, "local", "use-counts.json");
    writeFileSync(file, content);
    const before = readFileSync(file);
    assert.deepEqual(readUses(stateDir, { now: () => clock }), { since: 0, tools: {}, skills: {} }, label);
    assert.equal(existsSync(join(stateDir, "local", "use-counts.json.damaged")), false, "readUses never writes");

    const counter = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
    counter.countTool("fresh_tool");
    await counter.flush();
    const damaged = join(stateDir, "local", "use-counts.json.damaged");
    assert.equal(existsSync(damaged), true, label);
    assert.deepEqual(readFileSync(damaged), before, label);
    const uses = readUses(stateDir, { now: () => clock });
    assert.equal(uses.tools.fresh_tool.total, 1, label);
    assert.equal(uses.tools.old_tool, undefined, label);
  }
});

test("linked files are not trusted and leave the linked target alone", async (t) => {
  const root = tempDir(t);
  const clock = localTime(2026, 12, 28);
  const oldDocument = JSON.stringify({
    version: 1, since: 1,
    tools: { old_tool: { chats: 7, helpers: 0, last: 1, days: { "2026-12-27": 7 } } },
    skills: {},
  });

  // Hard links work everywhere; a symlink is tried too when the platform allows making one.
  const links = [["hard", (target, link) => linkSync(target, link)]];
  try {
    const probe = join(root, "symlink-probe");
    const probeTarget = join(root, "symlink-target");
    writeFileSync(probeTarget, "x");
    symlinkSync(probeTarget, probe, "file");
    links.push(["symlink", (target, link) => symlinkSync(target, link, "file")]);
  } catch {
    // Creating file symlinks needs a privilege on Windows; the hard-link case still covers links.
  }

  for (const [label, makeLink] of links) {
    const stateDir = join(root, label);
    mkdirSync(join(stateDir, "local"), { recursive: true });
    const outside = join(root, `${label}-outside.json`);
    writeFileSync(outside, oldDocument);
    const file = join(stateDir, "local", "use-counts.json");
    makeLink(outside, file);
    assert.deepEqual(readUses(stateDir, { now: () => clock }), { since: 0, tools: {}, skills: {} }, label);
    assert.equal(readFileSync(outside, "utf8"), oldDocument, "reading leaves the target alone");

    const counter = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
    counter.countTool("fresh_tool");
    await counter.flush();
    assert.equal(readFileSync(outside, "utf8"), oldDocument, `${label} target unchanged`);
    const uses = readUses(stateDir, { now: () => clock });
    assert.equal(uses.tools.fresh_tool.total, 1, label);
    assert.equal(uses.tools.old_tool, undefined, label);
    assert.equal(existsSync(join(stateDir, "local", "use-counts.json.damaged")), true, label);
  }
});

test("odd names such as __proto__ and constructor work as plain names", async (t) => {
  const stateDir = tempDir(t);
  const clock = localTime(2026, 12, 28);
  const counter = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
  for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty", "µnicode-😀"]) {
    counter.countTool(name);
  }
  counter.countSkills(["__proto__", "constructor"]);
  await counter.flush();

  const file = JSON.parse(readFileSync(join(stateDir, "local", "use-counts.json"), "utf8"));
  assert.equal(Object.hasOwn(file.tools, "__proto__"), true);
  assert.equal(file.tools["__proto__"].chats, 1);
  assert.equal(Object.hasOwn(file.tools, "constructor"), true);

  const uses = readUses(stateDir, { now: () => clock });
  assert.equal(Object.hasOwn(uses.tools, "__proto__"), true);
  assert.equal(uses.tools["__proto__"].total, 1);
  assert.equal(uses.tools.constructor.total, 1);
  assert.equal(uses.skills["__proto__"].total, 1);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(uses.tools), Object.prototype);
});

test("a folder that cannot be written keeps the counts and writes them when it can", async (t) => {
  const stateDir = tempDir(t);
  const clock = localTime(2026, 12, 28);
  // `local` is a file, so the counts file cannot be created.
  writeFileSync(join(stateDir, "local"), "not a folder");
  const counter = createUseCounter({ stateDir, now: () => clock, flushMs: 60_000 });
  assert.doesNotThrow(() => counter.countTool("find_files"));
  await counter.flush();
  assert.equal(existsSync(join(stateDir, "local", "use-counts.json")), false);

  rmSync(join(stateDir, "local"), { force: true });
  mkdirSync(join(stateDir, "local"), { recursive: true });
  await counter.flush();
  assert.equal(readUses(stateDir, { now: () => clock }).tools.find_files.total, 1);
  await counter.flush();
});

test("in a test run without a state folder nothing is counted into the checkout", async (t) => {
  const saved = process.env.AGENT_HUB_STATE_DIR;
  const file = join(HUB_ROOT, "local", "use-counts.json");
  const hadFile = existsSync(file);
  const before = hadFile ? readFileSync(file) : undefined;
  try {
    delete process.env.AGENT_HUB_STATE_DIR;
    for (const flushMs of [0, 60_000]) {
      const counter = createUseCounter({ stateDir: HUB_ROOT, flushMs });
      assert.doesNotThrow(() => {
        counter.countTool("find_files");
        counter.countSkills(["testing"]);
      });
      await counter.flush();
      await counter.flush();
    }
    if (hadFile) assert.deepEqual(readFileSync(file), before, "existing file untouched");
    else assert.equal(existsSync(file), false, "no file written into the checkout");
  } finally {
    if (saved === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = saved;
  }
});

async function connectHub(t, options) {
  const hub = await createHubServer({ registerAgentTools: () => {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "use-counter-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
  });
  return { ...hub, client };
}

test("createHubServer counts every registered tool and flushes on close", async (t) => {
  const stateDir = tempDir(t);
  const cwd = tempDir(t);
  writeFileSync(join(cwd, "a.txt"), "hello");
  let handlerCalls = 0;
  const hub = await connectHub(t, {
    requested: "full", depth: 0, cwd, stateBase: join(stateDir, "statebase"),
    env: { AGENT_HUB_STATE_DIR: stateDir },
    registerAgentTools: (server) => {
      server.registerTool("probe_tool", {
        title: "Probe",
        description: "Probe result stays unchanged.",
        inputSchema: { value: z.string() },
      }, async function (args) {
        handlerCalls += 1;
        return { content: [{ type: "text", text: `value=${args.value}` }] };
      });
    },
  });

  const probe = await hub.client.callTool({ name: "probe_tool", arguments: { value: "x" } });
  assert.equal(probe.content[0].text, "value=x");
  assert.equal(handlerCalls, 1);
  // The SDK refuses wrong arguments before the handler, so that call does not count.
  const invalid = await hub.client.callTool({ name: "probe_tool", arguments: {} });
  assert.equal(invalid.isError, true);
  assert.equal(handlerCalls, 1);

  const indexed = await hub.client.callTool({ name: "find_files", arguments: { query: "a" } });
  assert.equal(indexed.isError, undefined);
  assert.match(indexed.content[0].text, /a\.txt/);

  const index = await hub.client.callTool({ name: "get_skills", arguments: {} });
  assert.equal(index.isError, undefined);
  const selection = await hub.client.callTool({ name: "get_skills", arguments: { names: ["testing", "testing"] } });
  assert.equal(selection.isError, undefined);
  const topic = await hub.client.callTool({ name: "get_skills", arguments: { names: ["language-notes/rust"] } });
  assert.equal(topic.isError, undefined);
  const failed = await hub.client.callTool({ name: "get_skills", arguments: { names: ["testing", "missing-skill"] } });
  assert.equal(failed.isError, true);
  const wrong = await hub.client.callTool({ name: "get_skills", arguments: { names: "testing" } });
  assert.equal(wrong.isError, true);

  await hub.client.close().catch(() => {});
  await hub.server.close().catch(() => {});
  const uses = await waitFor(() => {
    const current = readUses(stateDir, { now: Date.now });
    return current.tools.get_skills ? current : undefined;
  }, 3000, "counts flushed on close");

  assert.equal(uses.tools.probe_tool.chats, 1);
  assert.equal(uses.tools.find_files.chats, 1);
  assert.equal(uses.tools.get_skills.chats, 4, "index, selection, topic and failed call ran; wrong arguments did not");
  assert.equal(uses.skills.testing.chats, 1, "double names once; failed call counted nothing");
  assert.equal(uses.skills["language-notes/rust"].chats, 1);
  assert.equal(uses.skills["language-notes"], undefined);
  assert.equal(uses.skills["missing-skill"], undefined);
  assert.equal(uses.tools.probe_tool.helpers, 0);
});

test("a restricted helper connection counts tools and skills as helpers", async (t) => {
  const stateDir = tempDir(t);
  const hub = await connectHub(t, {
    requested: "skills-only", depth: 1, cwd: stateDir,
    env: { AGENT_HUB_STATE_DIR: stateDir },
  });
  const result = await hub.client.callTool({ name: "get_skills", arguments: { names: ["testing"] } });
  assert.equal(result.isError, undefined);
  await hub.client.close().catch(() => {});
  await hub.server.close().catch(() => {});
  const uses = await waitFor(() => {
    const current = readUses(stateDir, { now: Date.now });
    return current.tools.get_skills ? current : undefined;
  }, 3000, "helper counts flushed");
  assert.equal(uses.tools.get_skills.helpers, 1);
  assert.equal(uses.tools.get_skills.chats, 0);
  assert.equal(uses.skills.testing.helpers, 1);
  assert.equal(uses.skills.testing.chats, 0);
});

test("createHubServer keeps a tool without an input schema working and returns its handle", async (t) => {
  const stateDir = tempDir(t);
  const cwd = tempDir(t);
  let seenExtra;
  let handle;
  const hub = await connectHub(t, {
    requested: "full", depth: 0, cwd, stateBase: join(stateDir, "statebase"),
    env: { AGENT_HUB_STATE_DIR: stateDir },
    registerAgentTools: (server) => {
      handle = server.registerTool("plain_tool", {
        title: "Plain",
        description: "A tool without an input schema.",
      }, (extra) => {
        seenExtra = extra;
        return { content: [{ type: "text", text: "plain result" }] };
      });
    },
  });
  assert.equal(typeof handle?.disable, "function");
  assert.equal(typeof handle?.enable, "function");
  const result = await hub.client.callTool({ name: "plain_tool" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: "text", text: "plain result" }]);
  assert.equal(typeof seenExtra, "object");
  assert.notEqual(seenExtra, null);
  assert.ok(typeof seenExtra.requestId === "number" || typeof seenExtra.requestId === "string");
  assert.equal(typeof seenExtra.sendNotification, "function");
  handle.disable();
  const listed = await hub.client.listTools();
  assert.equal(listed.tools.some((tool) => tool.name === "plain_tool"), false, "disable() stops listing the tool");
});
