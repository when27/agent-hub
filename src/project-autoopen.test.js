// Opening an existing index without activation, and the note about files that differ from the index.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHelperIndex, createProjectIndex, formatSemanticResult, indexDatabasePath } from "./project-index.js";
import { skillContext, workspaceBrief, workspaceLookupGuide } from "./skill-context.js";
import { readHelperSettings } from "./config.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const options = { skip: !sqlite };

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-autoopen-"));
  const root = path.join(base, "demo");
  const open = [];
  const write = (file, text) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  write("alpha.js", "export function alphaQuery() {\n  return 1;\n}\n");
  write("beta.js", "export function betaQuery() {}\n");
  write("sub/gamma.js", "export function gammaQuery() {}\n");
  const embeddings = {
    EMBEDDING_MODEL: "fixture-v1",
    embedTexts: async texts => texts.map(text => new Float32Array(text.includes("alpha") ? [1, 0] : [0, 1])),
  };
  const create = (factory, extra) => {
    const index = factory({ root, stateBase: base, env: {}, embeddings, staleMs: 60000, ...extra });
    open.push(index);
    return index;
  };
  t.after(async () => {
    for (const index of open) await index.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    base, root, write,
    remove: file => fs.rmSync(path.join(root, file)),
    full: extra => create(createProjectIndex, extra),
    helper: extra => create(createHelperIndex, extra),
    dbPath: folder => indexDatabasePath(folder ?? root, { stateBase: base }),
  };
}

async function buildIndex(f, activation = { embeddings: true }) {
  const writer = f.full();
  const result = await writer.activate(".", activation);
  assert.ifError(result.error);
  await writer.close();
}

const search = (index, query = "alphaQuery") => index.advanced("keyword_search", { query });

test("a new connection opens the startup folder's existing index on its first indexed search", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  f.write("alpha.js", "export function editedWhileClosed() {}\n");

  const index = f.full();
  const before = (await index.status()).text;
  assert.match(before, /No active project[\s\S]*first indexed search opens it/);
  assert.equal(index.active, null, "status must not open it");
  assert.match(await search(index, "editedWhileClosed"), /^alpha\.js/, "opening refreshes changed files");
  assert.match((await index.status()).text, /Active project: \.[\s\S]*Embeddings opt-in: on/, "stored settings are kept");

  const semantic = await f.full().semanticSearch({ query: "alpha" });
  assert.ifError(semantic.error);
  assert.equal(semantic.matches[0].path, "alpha.js");
  assert.match((await f.full().refresh()).text, /Active project: \./);
});

test("without an active project, the error names the command and the projects already indexed", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  fs.mkdirSync(path.join(f.base, "unindexed"));
  const parent = f.full({ root: f.base });
  await assert.rejects(search(parent), err => {
    assert.match(err.message, /project_index \{"action":"activate","path":"demo"\}/);
    assert.match(err.message, /Already indexed here: demo\./);
    assert.doesNotMatch(err.message, /unindexed/);
    return true;
  });
  assert.equal(parent.active, null, "it suggests a project but never picks one");
  await assert.rejects(search(f.full({ root: path.join(f.base, "unindexed") })), /"path":"<project folder>"/);
});

test("list says whether the startup folder itself is indexed", options, async t => {
  const f = fixture(t);
  assert.match((await f.full().list()).text, /^- \. \(not indexed\)$/m);
  await buildIndex(f);
  assert.match((await f.full().list()).text, /^- \. \(indexed\): 3 files/m);
});

test("concurrent first searches open the index once", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const index = f.full();
  let opens = 0;
  const activateNow = index.activateNow.bind(index);
  index.activateNow = (...args) => { opens += 1; return activateNow(...args); };
  const results = await Promise.all([search(index), search(index), index.semanticSearch({ query: "alpha" })]);
  assert.equal(opens, 1);
  assert.match(results[1], /^alpha\.js/);
  assert.ifError(results[2].error);
});

test("searching never creates an index, and baseline lookups do not open one", options, async t => {
  const f = fixture(t);
  const index = f.full();
  await assert.rejects(search(index), /Activate a project/);
  assert.match((await index.semanticSearch({ query: "alpha" })).error, /active project/);
  assert.match((await index.refresh()).error, /No active project/);
  assert.equal(fs.existsSync(f.dbPath()), false);
  assert.doesNotMatch((await index.status()).text, /first indexed search/);

  await buildIndex(f);
  const baseline = f.full();
  assert.deepEqual((await baseline.findFiles({ query: "alpha" })).matches, ["alpha.js"]);
  assert.equal((await baseline.findSymbol({ name: "alphaQuery" })).matches.length, 1);
  assert.equal(baseline.active, null);
});

test("an explicit choice turns automatic opening off, even when that activation fails", options, async t => {
  const f = fixture(t);
  await buildIndex(f);

  const deactivated = f.full();
  await search(deactivated);
  await deactivated.deactivate();
  await assert.rejects(search(deactivated), /Activate a project/);
  assert.doesNotMatch((await deactivated.status()).text, /first indexed search/);

  const failed = f.full();
  assert.ok((await failed.activate("missing")).error);
  await assert.rejects(search(failed), /Activate a project/, "must not silently search the startup folder instead");

  const chosen = f.full();
  assert.ifError((await chosen.activate("sub")).error);
  assert.doesNotMatch(await search(chosen), /alpha\.js/);
});

test("an index that belongs to another folder or is corrupt is reported, not rebuilt", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const { DatabaseSync } = sqlite;
  const db = new DatabaseSync(f.dbPath());
  db.prepare("UPDATE meta SET value = 'other' WHERE key = 'root_ino'").run();
  db.close();
  const tampered = f.full();
  assert.doesNotMatch((await tampered.status()).text, /first indexed search/);
  await assert.rejects(search(tampered), /different folder[\s\S]*activate/);
  assert.match((await tampered.semanticSearch({ query: "alpha" })).error, /different folder/);
  await assert.rejects(search(f.helper()), err => !/files differ/.test(err.message), "no note from a mismatched index");
  const check = new DatabaseSync(f.dbPath(), { readOnly: true });
  assert.equal(check.prepare("SELECT value FROM meta WHERE key = 'root_ino'").get().value, "other");
  check.close();
  assert.ifError((await tampered.activate(".")).error);
  assert.match(await search(tampered), /^alpha\.js/);
  await tampered.close();

  fs.writeFileSync(f.dbPath(), "not a database");
  await assert.rejects(search(f.full()), /Could not open the existing project index: cannot open/);
});

test("helpers are told which files differ from the index, on results and on errors", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const helper = f.helper();
  assert.doesNotMatch(await search(helper), /agent-hub:/, "a current index gets no note");

  f.write("alpha.js", "export function alphaQuery() {\n  return 2;\n}\n");
  f.write("new.js", "export function newQuery() {}\n");
  f.remove("sub/gamma.js");
  const note = /\[agent-hub: files differ from the index \(1 changed, 1 new, 1 deleted\).*check directly: alpha\.js, new\.js\]$/;
  assert.match(await search(helper, "betaQuery"), note);
  await assert.rejects(helper.advanced("get_symbol_source", { symbol: "alphaQuery" }), err => {
    assert.match(err.message, /^Symbol not found/);
    assert.match(err.message, note);
    return true;
  });
  assert.match(formatSemanticResult(await helper.semanticSearch({ query: "beta" })), note);
  assert.match(formatSemanticResult({ query: "q", matches: [], total: 0, note: "[note]" }), /No semantic.*\n\[note\]$/);
});

test("the note never names ignored files and lists only a few paths", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const helper = f.helper();
  f.write(".gitignore", "alpha.js\nprivate-notes.js\n");
  f.write("private-notes.js", "export function hidden() {}\n");
  assert.doesNotMatch(await search(helper, "betaQuery"), /alpha|private-notes|differ/);

  f.remove("alpha.js");
  const deleted = await search(helper, "betaQuery");
  assert.match(deleted, /\(1 deleted\)/);
  assert.doesNotMatch(deleted, /alpha/);

  for (let i = 0; i < 9; i++) f.write(`extra${i}.js`, `export const extra${i} = ${i};\n`);
  const capped = await search(helper, "betaQuery");
  assert.match(capped, /9 new/);
  assert.equal(capped.match(/extra\d\.js/g).length, 5);
  assert.match(capped, /, \.\.\.\]$/);
});

test("the note survives the response size cap", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const helper = f.helper();
  f.write("new.js", "export function newQuery() {}\n");
  helper.searchSnapshot = async () => "x".repeat(50000);
  const text = await search(helper);
  assert.equal(text.length, 16384);
  assert.match(text, /check directly: new\.js\]$/);
});

test("a full connection notes edits inside the freshness window and refreshes after it", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  let clock = 1000;
  const index = f.full({ now: () => clock });
  await search(index);
  f.write("sub/gamma.js", "export function renamedQuery() {}\n");
  assert.match(await search(index, "renamedQuery"), /1 changed.*sub\/gamma\.js\]$/);
  clock += 60000;
  const fresh = await search(index, "renamedQuery");
  assert.match(fresh, /^sub\/gamma\.js/);
  assert.doesNotMatch(fresh, /agent-hub:/);
});

test("a first refresh uses the caller's settings once and never opens a different project", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const index = f.full();
  assert.match((await index.refresh("sub")).error, /No active project/);
  assert.equal(index.active, null);

  let refreshes = 0;
  const refreshContext = index.refreshContext.bind(index);
  index.refreshContext = (...args) => { refreshes += 1; return refreshContext(...args); };
  assert.match((await index.refresh(undefined, { embeddings: false })).text, /Embeddings opt-in: off/);
  assert.equal(refreshes, 1);

  const searching = f.full({ staleMs: 0 });
  let scans = 0;
  searching.driftNote = () => { scans += 1; return ""; };
  await search(searching);
  assert.equal(scans, 0, "opening already refreshed, so there is nothing to compare");
});

test("closing during a first search neither reopens the database nor breaks queued calls", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  const index = f.full();
  const calls = [search(index), search(index)].map(call => call.then(() => "done", err => err.message));
  await index.close();
  for (const outcome of await Promise.all(calls)) assert.match(outcome, /^done$|closing/);
  assert.equal(index.active, null);

  let finish;
  const embeddings = { EMBEDDING_MODEL: "fixture-v1", embedTexts: () => new Promise(resolve => { finish = resolve; }) };
  const helper = f.helper({ embeddings });
  const pending = helper.semanticSearch({ query: "alpha" });
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  await helper.close();
  finish([new Float32Array([1, 0])]);
  await pending;
  assert.equal(helper.readOnlyDb, null);
  assert.match((await helper.semanticSearch({ query: "alpha" })).error, /closed/);
});

test("one deep folder does not hide new files, but a capped scan does not guess", options, async t => {
  const f = fixture(t);
  f.write(Array(14).fill("d").join("/") + "/deep.js", "export const deep = 1;\n");
  await buildIndex(f);
  f.write("top.js", "export const top = 1;\n");
  assert.match(await search(f.helper()), /1 new.*top\.js\]$/);
  assert.doesNotMatch(await search(f.helper({ limits: { maxFiles: 2 } })), /new/);
});

test("an indexed file replaced by a folder is counted without losing the rest of the note", options, async t => {
  const f = fixture(t);
  await buildIndex(f);
  f.remove("beta.js");
  fs.mkdirSync(path.join(f.root, "beta.js"));
  f.write("new.js", "export const added = 1;\n");
  assert.match(await search(f.helper()), /1 new, 1 deleted.*new\.js\]$/);
});

test("with parent ignore rules, helpers report edits and new files, but never an ignored one", options, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.base, ".gitignore"), "# a private remark\nsecret*.js\n/demo/sub/old/\n");
  const writer = f.full({ root: f.base });
  assert.ifError((await writer.activate("demo")).error);
  // In a subfolder: a change directly in the project folder makes a full connection refresh at once.
  f.write("sub/secret-plan.js", "export function secret() {}\n");
  f.write("sub/old/gone.js", "export function gone() {}\n");
  f.write("sub/new.js", "export function added() {}\n");
  f.write("sub/gamma.js", "export function edited() {}\n");
  const client = f.helper();
  const helper = await search(client);
  assert.match(helper, /\(1 changed, 1 new\).*sub\/gamma\.js.*sub\/new\.js\]$/);
  assert.doesNotMatch(helper, /secret|gone/);
  const found = async query => (await client.findFiles({ query, refresh: true })).matches;
  assert.deepEqual([await found("new.js"), await found("secret"), await found("gone")], [["sub/new.js"], [], []]);
  const declared = async name => (await client.findSymbol({ name, refresh: true })).matches.length;
  assert.deepEqual([await declared("added"), await declared("secret"), await declared("gone")], [1, 0, 0]);
  const db = new sqlite.DatabaseSync(f.dbPath());
  const rules = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'parent_rules'").get().value);
  assert.deepEqual(rules, [{ prefix: "demo/", content: "secret*.js\n/demo/sub/old/" }], "without the remark");

  // An index from before the rules were kept: a helper cannot tell what is ignored, so it asks for a new one.
  db.exec("DELETE FROM meta WHERE key = 'parent_rules'");
  db.close();
  assert.match((await f.helper().findFiles({ query: "new.js" })).error, /older version.*refresh/);
  const full = await search(writer);
  assert.match(full, /1 changed, 1 new/);
  assert.doesNotMatch(full, /secret/);
});

test("MCP instructions carry a short pointer while hooks carry the guide", t => {
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["AGENT_HUB_DEPTH", "AGENT_HUB_MODE"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  process.env.AGENT_HUB_DEPTH = "0";
  process.env.AGENT_HUB_MODE = "full";
  const fullBrief = workspaceBrief({ management: true });
  const fullGuide = workspaceLookupGuide({ management: true });
  assert.ok(fullBrief.length < fullGuide.length / 2, `${fullBrief.length} vs ${fullGuide.length}`);
  const fullTools = fullGuide.match(/\b(?:find|get|keyword|semantic|hybrid|impact|lsp|file|text|symbol|changed)_[a-z_]+/g);
  for (const name of new Set(fullTools)) assert.ok(fullBrief.includes(name), name);
  assert.ok(fullBrief.includes("project_index"));
  const fullContext = skillContext("startup", { findFiles: true });
  assert.ok(fullContext.includes(fullGuide));
  assert.ok(fullContext.includes("allow_large"));
  const firstSearch = /make hybrid_search your first search/;
  assert.match(fullContext, firstSearch);
  assert.match(skillContext("compact", { findFiles: true }), firstSearch);

  process.env.AGENT_HUB_DEPTH = "1";
  process.env.AGENT_HUB_MODE = "skills-only";
  const helperTools = readHelperSettings();
  const helperBrief = workspaceBrief({
    management: false,
    tools: helperTools,
  });
  const helperGuide = workspaceLookupGuide({
    management: false,
    tools: helperTools,
  });
  assert.ok(helperGuide.length <= 900, `expected <= 900 chars for the shipped helper guide, got ${helperGuide.length}`);
  const namedTools = helperGuide.match(/\b(?:find|get|keyword|semantic|hybrid|impact|lsp|file|text|symbol|changed)_[a-z_]+/g);
  for (const name of new Set(namedTools)) assert.ok(helperBrief.includes(name), name);
  assert.ok(!helperBrief.includes("project_index") && !helperGuide.includes("project_index"));
  const helperContext = skillContext("startup", { findFiles: true });
  assert.ok(helperContext.includes(helperGuide));
  assert.match(helperGuide, firstSearch);
  assert.doesNotMatch(workspaceLookupGuide({ tools: ["text_search"] }), /hybrid_search/);
  assert.ok(!helperContext.includes("allow_large"));

  const allGuide = workspaceLookupGuide({ management: false, tools: "all" });
  assert.ok(allGuide.includes("lsp_lookup") && allGuide.includes("find_symbol"));
  assert.match(allGuide, firstSearch);
  assert.equal(workspaceLookupGuide({ management: false }), allGuide);
});
