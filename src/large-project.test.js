import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { clearFileIndexes } from "./file-index.js";
import {
  LARGE_PROJECT_FILE_THRESHOLD,
  PROJECT_INDEX_LIMITS,
  createProjectIndex,
  indexDatabasePath,
} from "./project-index.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const options = { skip: !sqlite };

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function writeManyFiles(root, count, prefix = "file") {
  const dir = path.join(root, "src");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(dir, `${prefix}${String(i).padStart(6, "0")}.txt`), "");
  }
}

function textOf(result) {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), text: textOf(result) };
}

async function connectHub(t, { cwd, state, now, limits }) {
  const hub = await createHubServer({
    registerAgentTools: () => {},
    requested: "full",
    depth: 0,
    cwd,
    env: { AGENT_HUB_STATE_DIR: state },
    limits,
    staleMs: 60000,
    now,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "large-project-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
    clearFileIndexes();
  });
  return { ...hub, client };
}

async function readDbInfo(dbPath) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      files: Number(db.prepare("SELECT COUNT(*) AS c FROM files").get().c),
      meta: Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((row) => [row.key, row.value])),
    };
  } finally {
    db.close();
  }
}

async function setMetaValue(dbPath, key, value) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  } finally {
    db.close();
  }
}

const fastFeatures = { ast: false, graph: false, fts: false };

test("10,000 eligible files index, 10,001 pauses without replacing the index, and approval persists", options, async (t) => {
  assert.equal(LARGE_PROJECT_FILE_THRESHOLD, 10000);
  for (const key of [
    "MAX_FILES", "MAX_ENTRIES", "MAX_PATH_CHARS", "MAX_DB_FILES", "MAX_TOTAL_CHUNKS", "MAX_TOTAL_VECTORS",
    "MAX_LOADED_VECTORS", "MAX_SYMBOL_QUERY_ROWS",
  ]) {
    assert.equal(PROJECT_INDEX_LIMITS[key], Infinity, `${key} must have no default ceiling`);
  }

  const base = tempDir(t, "hub-large-");
  const project = path.join(base, "project");
  const state = path.join(base, "state");
  writeManyFiles(project, LARGE_PROJECT_FILE_THRESHOLD);
  const dbPath = indexDatabasePath(project, { stateBase: state });

  // Exactly 10,000 eligible files is the allowed boundary, with no approval needed.
  const manager = createProjectIndex({ root: project, stateBase: state, staleMs: 60000, now: () => 1000 });
  try {
    const activated = await manager.activate(".", { embeddings: false, features: fastFeatures });
    assert.equal(activated.error, undefined, activated.error);
    assert.match(activated.text, /Files: 10000;/);
    assert.match(activated.text, /Large project approval: off/);
    assert.match(activated.text, /Truncated: no$/m);
    assert.ok(fs.existsSync(dbPath));
    assert.equal((await readDbInfo(dbPath)).files, 10000);

    // Growth to 10,001 pauses before writing, leaving the previous index usable.
    fs.writeFileSync(path.join(project, "src", "extra.txt"), "");
    const blocked = await manager.findFiles({ query: "extra", refresh: true });
    assert.match(blocked.error, /10,000 eligible files/);
    assert.match(blocked.error, /10,001/);
    assert.match(blocked.error, /paused/i);
    assert.match(blocked.error, /Ask the user/i);
    assert.match(blocked.error, /allow_large:true/);
    const afterBlock = await readDbInfo(dbPath);
    assert.equal(afterBlock.files, 10000);
    assert.equal(afterBlock.meta.allow_large, "0");
    assert.match((await manager.status()).text, /Files: 10000;/);
  } finally {
    await manager.close();
  }

  // A new connection auto-opening the startup folder's index also pauses instead of bypassing approval.
  const autoOpen = createProjectIndex({ root: project, stateBase: state, staleMs: 60000, now: () => 2000 });
  try {
    await assert.rejects(
      autoOpen.advanced("keyword_search", { query: "extra" }),
      err => {
        assert.match(err.message, /10,000 eligible files/);
        assert.match(err.message, /allow_large:true/);
        return true;
      },
    );
    assert.equal(autoOpen.active, null);
    assert.equal((await readDbInfo(dbPath)).files, 10000);
  } finally {
    await autoOpen.close();
  }

  // MCP refresh accepts allow_large:true, writes the 10,001-file index, and saves the approval.
  const hub = await connectHub(t, { cwd: project, state, now: () => 3000 });
  const approved = await call(hub.client, "project_index", { action: "refresh", allow_large: true });
  assert.equal(approved.isError, false, approved.text);
  assert.match(approved.text, /Files: 10001;/);
  assert.match(approved.text, /Large project approval: on/);
  assert.match(approved.text, /Truncated: no$/m);
  assert.equal((await call(hub.client, "find_files", { query: "extra" })).text, "src/extra.txt");
  const approvedOptions = await hub.client.listTools();
  const projectIndexTool = approvedOptions.tools.find(tool => tool.name === "project_index");
  assert.ok(projectIndexTool.inputSchema.properties.allow_large, "project_index exposes allow_large");
  for (const toolName of ["find_files", "find_symbol", "semantic_search", "keyword_search"]) {
    const searchTool = approvedOptions.tools.find(tool => tool.name === toolName);
    assert.equal(searchTool.inputSchema.properties.allow_large, undefined, `${toolName} cannot grant approval`);
  }
  await hub.closeWorkspace();
  const saved = await readDbInfo(dbPath);
  assert.equal(saved.files, 10001);
  assert.equal(saved.meta.allow_large, "1");

  // The saved approval survives restart and covers later growth without asking again.
  const restarted = createProjectIndex({ root: project, stateBase: state, staleMs: 60000, now: () => 4000 });
  try {
    const reactivated = await restarted.activate(".", { embeddings: false });
    assert.equal(reactivated.error, undefined, reactivated.error);
    assert.match(reactivated.text, /Files: 10001;/);
    assert.match(reactivated.text, /Large project approval: on/);
    fs.writeFileSync(path.join(project, "src", "extra2.txt"), "");
    const refreshed = await restarted.refresh(undefined, {});
    assert.equal(refreshed.error, undefined, refreshed.error);
    assert.match(refreshed.text, /Files: 10002;/);
    assert.match(refreshed.text, /Large project approval: on/);
    assert.match(refreshed.text, /Truncated: no$/m);
    assert.equal((await readDbInfo(dbPath)).files, 10002);
  } finally {
    await restarted.close();
  }
});

test("a fresh project over the threshold pauses before creating a database and MCP activate can approve it", options, async (t) => {
  const base = tempDir(t, "hub-large-fresh-");
  const project = path.join(base, "project");
  const state = path.join(base, "state");
  const limits = { LARGE_PROJECT_FILE_THRESHOLD: 2 };
  writeManyFiles(project, 3);
  const dbPath = indexDatabasePath(project, { stateBase: state });

  const manager = createProjectIndex({ root: project, stateBase: state, limits, staleMs: 60000, now: () => 1000 });
  try {
    const denied = await manager.activate(".", { embeddings: false, features: fastFeatures });
    assert.match(denied.error, /more than 2 eligible files/);
    assert.match(denied.error, /at least 3/);
    assert.match(denied.error, /Ask the user/i);
    assert.match(denied.error, /allow_large:true/);
    assert.equal(manager.active, null);
    assert.equal(fs.existsSync(dbPath), false, "denial must not create or replace the index database");
  } finally {
    await manager.close();
  }

  const hub = await connectHub(t, { cwd: project, state, limits, now: () => 2000 });
  const activated = await call(hub.client, "project_index", {
    action: "activate", path: ".", embeddings: false, features: fastFeatures, allow_large: true,
  });
  assert.equal(activated.isError, false, activated.text);
  assert.match(activated.text, /Files: 3;/);
  assert.match(activated.text, /Large project approval: on/);
  assert.match(activated.text, /Truncated: no$/m);
  await hub.closeWorkspace();
  const saved = await readDbInfo(dbPath);
  assert.equal(saved.files, 3);
  assert.equal(saved.meta.allow_large, "1");

  // Restarting and activating without allow_large uses the saved setting even above the custom threshold.
  const restarted = createProjectIndex({ root: project, stateBase: state, limits, staleMs: 60000, now: () => 3000 });
  try {
    const reactivated = await restarted.activate(".", { embeddings: false });
    assert.equal(reactivated.error, undefined, reactivated.error);
    assert.match(reactivated.text, /Files: 3;/);
    assert.match(reactivated.text, /Large project approval: on/);
    const found = await restarted.findFiles({ query: "file000002" });
    assert.equal(found.error, undefined);
    assert.ok(found.matches.includes("src/file000002.txt"), JSON.stringify(found));
    assert.equal(found.indexed, 3);
    assert.equal(found.indexTruncated, false);

    // Read-only tools cannot grant approval, even if a caller adds the management flag.
    await setMetaValue(dbPath, "allow_large", "0");
    fs.writeFileSync(path.join(project, "src", "file000003.txt"), "");
    const blocked = await restarted.findFiles({ query: "file000003", refresh: true });
    assert.match(blocked.error, /allow_large:true/);
    assert.equal((await readDbInfo(dbPath)).files, 3);
    const bypass = await restarted.findFiles({ query: "file000003", refresh: true, allow_large: true });
    assert.match(bypass.error, /allow_large:true/);
    const refresh = await restarted.refresh(".", { allowLarge: true });
    assert.equal(refresh.error, undefined);
    const approvedAgain = await restarted.findFiles({ query: "file000003" });
    assert.equal(approvedAgain.error, undefined, approvedAgain.error);
    assert.ok(approvedAgain.matches.includes("src/file000003.txt"), JSON.stringify(approvedAgain));
    const savedAgain = await readDbInfo(dbPath);
    assert.equal(savedAgain.files, 4);
    assert.equal(savedAgain.meta.allow_large, "1");
  } finally {
    await restarted.close();
  }
});
