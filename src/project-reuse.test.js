import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHelperIndex, createProjectIndex, indexDatabasePath } from "./project-index.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-reuse-"));
  const root = path.join(base, "demo");
  fs.mkdirSync(root);
  const write = (file, content) => fs.writeFileSync(path.join(root, file), content);
  write("alpha.js", "export function alphaQuery() {}");
  write("beta.js", "export function betaQuery() {}");
  const embeddings = {
    EMBEDDING_MODEL: "fixture-v1",
    embedTexts: async texts => texts.map(text => new Float32Array(text.includes("alpha") ? [1, 0] : [0, 1])),
  };
  const options = { root, stateBase: base, embeddings };
  const full = createProjectIndex(options);
  const helper = createHelperIndex(options);
  t.after(async () => {
    await helper.close();
    await full.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { full, helper, write, db: indexDatabasePath(root, options), base };
}

test("parent ignores apply to subproject activation, nested overrides and assigned helpers", { skip: !sqlite }, async t => {
  const { helper, write, base } = workspace(t);
  const manager = createProjectIndex({ root: base, stateBase: base, staleMs: 60000 });
  t.after(() => manager.close());
  fs.writeFileSync(path.join(base, ".gitignore"), "demo/*.js\n");
  write(".gitignore", "!beta.js\n");
  assert.ifError((await manager.activate("demo")).error);
  for (const client of [manager, helper]) {
    assert.deepEqual((await client.findFiles({ query: ".js" })).matches, ["beta.js"]);
    assert.deepEqual((await client.findSymbol({ name: "alpha" })).matches, []);
  }
  fs.writeFileSync(path.join(base, ".gitignore"), "demo/\n");
  assert.match((await manager.findFiles({ query: "beta" })).error, /ignored/);
  await manager.close();
});

test("workers reread changed symbols and suppress obsolete semantic line ranges", { skip: !sqlite }, async t => {
  const { full, helper, write } = workspace(t);
  assert.ifError((await full.activate(".", { embeddings: true })).error);
  assert.equal((await helper.findSymbol({name:"alphaQuery"})).matches.length, 1);
  write("alpha.js", "\nexport function differentName() {}\n");
  assert.equal((await helper.findSymbol({name:"differentName"})).matches[0].line, 2);
  assert.equal((await helper.findSymbol({name:"alphaQuery"})).matches.length, 0);
  const semantic = await helper.semanticSearch({query:"alpha", refresh:true});
  assert.ok(!semantic.matches.some(item => item.path === "alpha.js"));
});

test("index storage refuses a redirected project directory", {skip: !sqlite}, async t => {
  const { full, db, base } = workspace(t);
  const target = path.join(base, "other");
  fs.mkdirSync(target);
  fs.mkdirSync(path.dirname(path.dirname(db)), { recursive: true });
  fs.symlinkSync(target, path.dirname(db), process.platform === "win32" ? "junction" : "dir");
  assert.match((await full.activate(".")).error, /unsafe index directory/i);
  assert.deepEqual(fs.readdirSync(target), []);
});

test("persisted results obey current ignore rules even before a writer refreshes", {skip: !sqlite}, async t => {
  const { full, helper, write, db } = workspace(t);
  const activated = await full.activate(".", { embeddings: true });
  assert.ifError(activated.error);
  assert.ok(fs.existsSync(db), "database must respect the supplied state base");
  assert.equal((await helper.semanticSearch({ query: "alpha" })).matches[0].path, "alpha.js");
  write(".gitignore", "alpha.js\n");
  for (const method of ["findFiles", "findSymbol", "semanticSearch"]) {
    const result = await helper[method]({ query: "alpha" });
    assert.ifError(result.error);
    assert.ok(!result.matches.some(item => (item.path ?? item) === "alpha.js"), method);
  }
});

test("a running reader sees new vectors after a writer refreshes paths", {skip: !sqlite}, async t => {
  const { full, helper, write, db } = workspace(t);
  assert.ifError((await full.activate(".", { embeddings: true })).error);
  assert.ok(fs.existsSync(db));
  assert.equal((await helper.semanticSearch({query:"alpha"})).matches.length, 2);
  write("gamma.js", "export function gammaQuery() {}");
  assert.ifError((await full.findFiles({query:"gamma",refresh:true})).error);
  for (const client of [full, helper]) {
    const found = await client.semanticSearch({query:"gamma"});
    assert.ifError(found.error);
    assert.ok(found.matches.some(item => item.path === "gamma.js"));
  }
});
