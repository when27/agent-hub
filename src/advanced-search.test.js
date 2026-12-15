import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { indexDatabasePath } from "./project-index.js";

async function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-search-"));
  const root = path.join(base, "workspace");
  const project = path.join(root, "one");
  fs.mkdirSync(project, {recursive:true});
  fs.mkdirSync(path.join(root, "two"));
  const write = (name, text) => fs.writeFileSync(path.join(project, name), text);
  write("lib.ts", "export function identity<T>(value: T): T {\n  return value;\n}\nexport function other() {}");
  write("main.ts", "import { identity } from './lib';\nexport function run() {\n  return identity(42);\n}");
  write("ignored.ts", "export function hiddenMarker() {}");
  write(".gitignore", "ignored.ts\n");
  const embeddings = { EMBEDDING_MODEL: "fixture", embedTexts: async texts =>
    texts.map(text => new Float32Array(text.includes("identity") ? [1,0] : [0,1])) };
  const clients = [];
  const connect = async (helper = false) => {
    const hub = await createHubServer({
      env: helper ? {AGENT_HUB_DEPTH:"1", AGENT_HUB_WORKSPACE_ROOT:project} : {},
      cwd:root, stateBase:base, registerAgentTools:()=>{}, embeddings, staleMs:60000,
    });
    const [a,b] = InMemoryTransport.createLinkedPair();
    const client = new Client({name:"search-tests", version:"1"});
    await Promise.all([hub.server.connect(a),client.connect(b)]);
    clients.push({hub,client});
    return async (name, args, fail=false) => {
      const result = await client.callTool({name,arguments:args});
      const text = result.content[0].text;
      assert.equal(Boolean(result.isError),fail,name + " " + text);
      return text;
    };
  };
  t.after(async () => {
    for (const {hub,client} of clients.reverse()) {
      await hub.closeWorkspace();
      await client.close();
      await hub.server.close();
    }
    fs.rmSync(base,{recursive:true,force:true});
  });
  return { connect, write, dbPath:indexDatabasePath(project,{stateBase:base}) };
}

test("MCP keyword, hybrid, HNSW, LSP, opt-outs, stale metadata and switching", async t => {
  const {connect,write,dbPath} = await fixture(t);
  const call = await connect();
  await call("keyword_search",{query:"identity"},true);
  await call("project_index",{action:"activate",path:"one",embeddings:true,features:{ast:false,lsp:true,hnsw:"on"}});
  const position = {path:"main.ts", line:3, column:12, kind:"definition"};
  assert.match(await call("lsp_lookup",position),/lib.ts:1:17/);
  await call("lsp_lookup",{...position,path:"../lib.ts"},true);
  await call("lsp_lookup",{...position,path:"ignored.ts"},true);
  assert.match(await call("keyword_search",{query:"identity"}),/lib.ts/);
  assert.match(await call("hybrid_search",{query:"identity"}),/bm25.*semantic/);
  const {DatabaseSync} = await import("node:sqlite");
  const db = new DatabaseSync(dbPath,{readOnly:true});
  try {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM vector_graph").get().n,1);
  } finally { db.close(); }
  const helper = await connect(true);
  assert.match(await helper("keyword_search",{query:"identity"}),/lib.ts/);
  write("lib.ts","export function changed() {}");
  const [staleResults, staleNote] = (await helper("keyword_search",{query:"identity"})).split("\n[agent-hub: ");
  assert.doesNotMatch(staleResults,/lib.ts/);
  assert.match(staleNote,/1 changed.*check directly: lib\.ts\]$/);
  await call("project_index",{action:"refresh",features:{fts:false,lsp:false}});
  await call("keyword_search",{query:"identity"},true);
  await call("lsp_lookup",position,true);
  await call("project_index",{action:"activate",path:"two"});
  assert.doesNotMatch(await call("hybrid_search",{query:"identity"}),/lib.ts/);
  const status = await call("project_index",{action:"activate",path:"one"});
  assert.match(status,/"fts":false/);
  await call("project_index",{action:"refresh",features:{fts:true}});
  assert.match(await call("keyword_search",{query:"changed"}),/lib.ts/);
});

test("AST lookup, declaration source, calls, references, dependencies, impact and removal", async t => {
  const {connect,write} = await fixture(t);
  const call = await connect();
  await call("project_index",{action:"activate",path:"one",embeddings:true});
  const helper = await connect(true);
  for (const search of [call,helper]) {
    assert.match(await search("find_symbol",{name:"identity"}),/lib.ts:1:17/);
    const src = await search("get_symbol_source",{symbol:"identity"});
    assert.match(src,/return value/);
    assert.doesNotMatch(src,/function other/);
    assert.match(await search("find_dependencies",{path:"main.ts"}),/lib/);
    for (const tool of ["find_callers","find_references","impact_analysis"]) {
      assert.match(await search(tool,{symbol:"identity"}),/main.ts/);
    }
  }
  write("main.ts","export function run() { return 45; }");
  await call("project_index",{action:"refresh"});
  assert.doesNotMatch(await helper("find_callers",{symbol:"identity"}),/main.ts/);
  write(".gitignore","lib.ts\nignored.ts\n");
  await helper("get_symbol_source",{symbol:"identity"},true);
  await call("project_index",{action:"deactivate"});
  await call("find_callers",{symbol:"identity"},true);
});

test("lsp_lookup skips unrelated oversized files, get_symbol_source normalizes ./, and hybrid_search ranks Class.method", async t => {
  const { connect, write } = await fixture(t);
  write("big.js", "// " + "x".repeat(270 * 1024));
  write("worker.ts", "export class WorkerPool {\n  run() {\n    return 1;\n  }\n}\n");
  const call = await connect();
  await call("project_index", { action: "activate", path: "one", features: { lsp: true } });
  const def = await call("lsp_lookup", { path: "main.ts", line: 3, column: 12, kind: "definition" });
  assert.match(def, /lib\.ts:1:17/);
  const src = await call("get_symbol_source", { symbol: "identity", path: "./lib.ts" });
  assert.match(src, /return value/);
  const hybrid = await call("hybrid_search", { query: "WorkerPool.run" });
  assert.match(hybrid.split("\n")[0], /worker\.ts/);
});
