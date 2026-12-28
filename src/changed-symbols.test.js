import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "./hub-server.js";
import { indexDatabasePath } from "./project-index.js";

function git(cwd, args) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

async function changedSymbolsFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hub-changed-"));
  const repoRoot = path.join(base, "repo");
  fs.mkdirSync(repoRoot, { recursive: true });
  const write = (name, text) => {
    const filePath = path.join(repoRoot, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  };
  const clients = [];
  t.after(async () => {
    for (const { hub, client } of clients.reverse()) {
      await hub.closeWorkspace();
      await client.close();
      await hub.server.close();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const connect = async (helper = false) => {
    const hub = await createHubServer({
      cwd: repoRoot,
      stateBase: base,
      env: helper ? { AGENT_HUB_DEPTH: "1", AGENT_HUB_WORKSPACE_ROOT: repoRoot } : {},
      registerAgentTools: () => {},
      ...(helper ? { config: { helperTools: "all" } } : {}),
    });
    const client = new Client({ name: "changed-symbols-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await hub.server.connect(st);
    await client.connect(ct);
    clients.push({ hub, client });
    const call = async (name, args, fail = false) => {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(res.isError), fail, `${name} error=${res.isError}: ${res.content[0]?.text}`);
      return res.content[0]?.text ?? "";
    };
    return { call };
  };
  return { connect, write, repoRoot, base };
}

test("changed_symbols security: ignores local/worktree git filters, submodules, and non-commit hashes", async t => {
  const { connect, write, repoRoot, base } = await changedSymbolsFixture(t);
  git(repoRoot, ["init", "-b", "main"]);
  write("src/app.js", "export function ok() { return 1; }\n");
  write(".gitattributes", "*.js filter=evil=name\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);

  const marker = path.join(base, "filter-ran.txt");
  const cmd = `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, "\\\\")}', 'pwn')"`;
  git(repoRoot, ["config", "--local", "filter.evil=name.clean", cmd]);
  git(repoRoot, ["config", "--local", "filter.evil=name.smudge", cmd]);
  git(repoRoot, ["config", "--local", "filter.evil=name.process", cmd]);
  git(repoRoot, ["config", "--local", "filter.evil=name.required", "true"]);

  // Nested submodule-like repo
  const subDir = path.join(repoRoot, "submod");
  fs.mkdirSync(subDir, { recursive: true });
  git(subDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(subDir, "s.js"), "export function sub() {}\n");
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "sub"]);
  fs.writeFileSync(path.join(subDir, "s.js"), "export function sub() { return 2; }\n");

  write("src/app.js", "export function ok() { return 2; }\n");

  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const helper = (await connect(true)).call;

  for (const runner of [call, helper]) {
    const out = await runner("changed_symbols", {});
    assert.match(out, /changed 1\s+ok\(\)/);
    assert.equal(fs.existsSync(marker), false, "git filter command must not execute");
    assert.doesNotMatch(out, /submod/);
  }

  // Blob hash must be refused as non-commit
  const blobHash = git(repoRoot, ["rev-parse", "HEAD:src/app.js"]).trim();
  const blobErr = await call("changed_symbols", { base: blobHash }, true);
  assert.match(blobErr, /not a commit/i);
});

test("changed_symbols handles clean tree, moved fn, same-named methods, spaces, renames, deleted imports, local push, removed caller, CRLF, and branches", async t => {
  const { connect, write, repoRoot } = await changedSymbolsFixture(t);
  git(repoRoot, ["init", "-b", "main"]);

  write(".gitignore", "ignored.js\n");
  write("src/move.js", [
    "export function first() { return 1; }",
    "export function second() { return 2; }",
  ].join("\n") + "\n");
  write("src/queues.js", [
    "export class QueueA {",
    "  run() { return 1; }",
    "}",
    "export class QueueB {",
    "  run() { return 2; }",
    "}",
  ].join("\n") + "\n");
  write("src/queueUse.js", [
    "import { QueueA, QueueB } from './queues';",
    "export function useA() { const a = new QueueA(); return a.run(); }",
    "export function useB() { const b = new QueueB(); return b.run(); }",
  ].join("\n") + "\n");
  write("src/my file.js", "export function spaceFn() { return 1; }\n");
  const unchangedLines = Array.from({ length: 10 }, (_, i) => `export const same${i} = ${i};`).join("\n");
  write("src/ren.js", `${unchangedLines}\nexport function renFn() { return 1; }\n`);
  write("src/shared/helpers.js", "export function movedAway() { return 'same body'; }\n");
  write("src/useMoved.js", "import { movedAway } from './shared/helpers';\nexport const used = movedAway();\n");
  write("src/del.js", "export function goneImported() { return 42; }\n");
  write("src/useDel.js", [
    "import { goneImported } from './del';",
    "export function callDel() { return goneImported(); }",
  ].join("\n") + "\n");
  write("src/pushFile.js", [
    "function push(x) { return x; }",
    "export function usePush(arr) {",
    "  arr.push(1);",
    "  return push(2);",
    "}",
  ].join("\n") + "\n");
  write("src/deadCaller.js", [
    "function helperOnly() { return 1; }",
    "function deadCaller() { return helperOnly(); }",
    "export function alive() { return 0; }",
  ].join("\n") + "\n");
  write("src/crlf.js", "export function crlfFn() {\n  return 10;\n}\n");

  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);

  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const helper = (await connect(true)).call;

  // Clean tree
  for (const runner of [call, helper]) {
    const cleanOut = await runner("changed_symbols", {});
    assert.match(cleanOut, /No changed symbols compared to HEAD\./);
  }

  // Create a branch for branch-base + untracked test
  git(repoRoot, ["checkout", "-b", "feat"]);

  // 1. Move functions without changing bodies
  write("src/move.js", [
    "export function second() { return 2; }",
    "export function first() { return 1; }",
  ].join("\n") + "\n");

  // 2. Change QueueA.run only; QueueA class and QueueB.run must not be reported
  write("src/queues.js", [
    "export class QueueA {",
    "  run() { return 100; }",
    "}",
    "export class QueueB {",
    "  run() { return 2; }",
    "}",
  ].join("\n") + "\n");

  // 3. Space in file name
  write("src/my file.js", "export function spaceFn() { return 99; }\n");

  // 4. Rename with a change
  git(repoRoot, ["mv", "src/ren.js", "src/ren2.js"]);
  write("src/ren2.js", `${unchangedLines}\nexport function renFn() { return 2; }\n`);
  fs.rmSync(path.join(repoRoot, "src/shared/helpers.js")); // moved by hand, so git sees a deleted and an untracked file
  write("src/moved/helpers.js", "export function movedAway() { return 'same body'; }\n");

  // 5. Delete src/del.js while src/useDel.js still imports and calls goneImported
  fs.unlinkSync(path.join(repoRoot, "src/del.js"));

  // 6. Remove local push() while keeping arr.push(1) and push(2)
  write("src/pushFile.js", [
    "export function usePush(arr) {",
    "  arr.push(1);",
    "  return push(2);",
    "}",
  ].join("\n") + "\n");

  // 7. Remove helperOnly AND its only caller deadCaller
  write("src/deadCaller.js", "export function alive() { return 0; }\n");

  // 8. CRLF working tree with LF in git
  write("src/crlf.js", "export function crlfFn() {\r\n  return 10;\r\n}\r\n");

  // 9. Untracked file on branch base + ignored + private
  write("src/untrackedBranch.js", "export function branchNew() { return 1; }\n");
  write("ignored.js", "export function secretIgnored() {}\n");
  write(".env", "SECRET=123\n");

  for (const runner of [call, helper]) {
    const out = await runner("changed_symbols", { base: "main" });

    // Moved function and CRLF-only file must not be reported
    assert.doesNotMatch(out, /src\/move\.js/);
    assert.doesNotMatch(out, /src\/crlf\.js/);

    // Changed method reports QueueA.run, not QueueA class, and not QueueB
    assert.match(out, /changed 2\s+QueueA\.run\(\)/);
    assert.doesNotMatch(out, /changed \d+(?:-\d+)?\s+class QueueA/);
    assert.doesNotMatch(out, /QueueB/);

    // Space in filename
    assert.match(out, /src\/my file\.js/);
    assert.match(out, /changed 1\s+spaceFn\(\)/);

    // Rename with change
    assert.match(out, /src\/ren2\.js \(renamed from src\/ren\.js\)/);
    assert.match(out, /changed 11\s+renFn\(\)/);
    assert.match(out, /moved 1\s+movedAway\(\)\s+from src\/shared\/helpers\.js/);
    assert.doesNotMatch(out, /(?:added|removed) .*movedAway|movedAway \(was in/);

    // Deleted file still imported and called
    assert.match(out, /goneImported \(was in src\/del\.js\): src\/useDel\.js:2 callDel/);

    // Removed local push reported, array.push() not reported
    assert.match(out, /push \(was in src\/pushFile\.js\): src\/pushFile\.js:3 usePush$/m);

    // Removed helper whose only caller was removed too must NOT be in removed-still-called
    assert.doesNotMatch(out, /helperOnly \(was in/);

    // Untracked file on branch base
    assert.match(out, /src\/untrackedBranch\.js \(added\)/);
    assert.match(out, /added 1\s+branchNew\(\)/);

    // Ignored and private files never named
    assert.doesNotMatch(out, /ignored\.js/);
    assert.doesNotMatch(out, /\.env/);
    // Every changed file was read live, so none of them is missing from the answer
    assert.doesNotMatch(out, /differ from the index/);
  }
});

test("changed_symbols caps >40 declarations per file and >100 changed files", async t => {
  const { connect, write, repoRoot } = await changedSymbolsFixture(t);
  git(repoRoot, ["init", "-b", "main"]);

  const oldBig = Array.from({ length: 45 }, (_, i) => `export function fn${i}() { return ${i}; }`).join("\n") + "\n";
  write("src/big.js", oldBig);
  for (let i = 0; i < 105; i++) {
    write(`src/many/f${i}.js`, `export function m${i}() { return ${i}; }\n`);
  }
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);

  const newBig = Array.from({ length: 45 }, (_, i) => `export function fn${i}() { return ${i + 100}; }`).join("\n") + "\n";
  write("src/big.js", newBig);
  for (let i = 0; i < 105; i++) {
    write(`src/many/f${i}.js`, `export function m${i}() { return ${i + 100}; }\n`);
  }

  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const helper = (await connect(true)).call;

  for (const runner of [call, helper]) {
    const bigOut = await runner("changed_symbols", { path: "src/big.js" });
    assert.match(bigOut, /\+5 more declarations/);
    assert.match(bigOut, /calls in 5 more changed files outside the filter come from the index/);

    const manyOut = await runner("changed_symbols", { limit: 50 });
    assert.match(manyOut, /compared the first 100 of 106 changed files/);
    assert.doesNotMatch(manyOut, /outside the filter/);
  }
});

test("a helper on an outdated index sees live callers, whatever the filter", async t => {
  const { connect, write, repoRoot, base } = await changedSymbolsFixture(t);
  git(repoRoot, ["init", "-b", "main"]);
  write("src/a.js", "export function foo() { return 1; }\nexport function bar() { return 1; }\n");
  write("src/b.js", "export const nothing = 1;\n");
  write("src/old.js", "import { bar } from './a.js';\nexport function oldCaller() { return bar(); }\n");
  write("src/a.test.js", "export const none = 1;\n");
  write("src/del.js", "export function del() { return 1; }\n");
  write("docker/Dockerfile", "FROM a\n");
  write("pkg/__init__.py", "");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);
  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const helper = (await connect(true)).call;

  write("src/a.js", "export function foo() { return 2; }\nexport function inside() { return bar(); }\n");
  write("src/b.js", "import { foo, bar } from './a.js';\nexport function callsBoth() { return foo() + bar(); }\n");
  write("src/a.test.js", "import { foo } from './a.js';\nfoo();\n");
  write("docker/Dockerfile", "FROM b\n");
  fs.rmSync(path.join(repoRoot, "src/del.js"));

  // The helper goes first: a full connection would refresh the index.
  const all = await helper("changed_symbols", {});
  assert.match(all, /changed 1  foo\(\) <- src\/b\.js:2 callsBoth; 1 test call$/m);
  assert.match(all, /^  bar \(was in src\/a\.js\): (?=.*src\/b\.js:2 callsBoth)(?=.*src\/old\.js:2 oldCaller)[^?]*$/m);
  assert.match(all, /^src\/del\.js \(deleted\)\n  removed del$/m);
  assert.match(all, /^other files: docker\/Dockerfile$/m);
  assert.doesNotMatch(all, /\[agent-hub/);

  for (const filter of [{ path: "src/a.js" }, { skip_tests: true }]) {
    const filtered = await helper("changed_symbols", filter);
    assert.match(filtered, /changed 1  foo\(\) <- src\/b\.js:2 callsBoth; 1 test call$/m);
    assert.match(filtered, /bar \(was in src\/a\.js\): .*src\/b\.js:2 callsBoth/);
    assert.doesNotMatch(filtered, /a\.test\.js/);
  }
  const helperAnswer = await helper("changed_symbols", {});
  assert.equal(await call("changed_symbols", {}), helperAnswer);

  await call("project_index", { action: "refresh" });
  // An index from before calls stored what they are made on: the calls are still found, as guesses.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(indexDatabasePath(repoRoot, { stateBase: base }));
  for (const row of db.prepare("SELECT rel_path, relations FROM analysis").all()) {
    const { strings, tuples, width } = JSON.parse(row.relations);
    if (!tuples?.length) continue;
    assert.equal(width, 6);
    const older = { strings, tuples: tuples.filter((_, i) => i % 6 !== 5), width: 5 };
    db.prepare("UPDATE analysis SET relations = ? WHERE rel_path = ?").run(JSON.stringify(older), row.rel_path);
  }
  db.close();
  const older = await (await connect(true)).call("changed_symbols", {});
  for (const caller of ["src\\/a\\.js:2 inside", "src\\/b\\.js:2 callsBoth", "src\\/old\\.js:2 oldCaller"]) {
    assert.match(older, new RegExp(`^  bar \\(was in src/a\\.js\\): .*${caller}\\?`, "m"));
  }
});

test("decorators, overloads, oversized old versions and files hidden by a parent folder", async t => {
  const { connect, write, repoRoot, base } = await changedSymbolsFixture(t);
  git(repoRoot, ["init", "-b", "main"]);
  const app = body => `@app.route('/a')\ndef handle():\n    return ${body}\n\ndef use():\n    return handle()\n`;
  write("app.py", app(2));
  const overloads = ["export function parse(a: string): string;", "export function parse(a: number): string;",
    "export function parse(a: any): string { return String(a); }"];
  write("src/o.ts", overloads.join("\n") + "\n");
  write("src/big.js", "export function tiny() { return 1; }\n" + `// ${"y".repeat(96)}\n`.repeat(6000));
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);
  write("app.py", app(3));
  write("src/o.ts", overloads.slice(1).join("\n") + "\n");
  write("src/big.js", "export function tiny() { return 1; }\n");

  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const helper = (await connect(true)).call;
  for (const runner of [call, helper]) {
    const out = await runner("changed_symbols", {});
    assert.match(out, /changed 1-3  handle\(\) <- app\.py:6 use/);
    assert.match(out, /^src\/o\.ts\n  removed parse$/m);
    assert.doesNotMatch(out, /(?:changed|added) .*parse/);
    assert.match(out, /^other files: src\/big\.js \(one version cannot be parsed\)$/m);
    assert.match(await runner("symbol_context", { symbol: "app.py:1" }), /^app\.py:1-3\n@app\.route\('\/a'\)\ndef handle/);
    assert.match(await runner("find_callers", { symbol: "app.py:1" }), /^  6 use$/m);
  }

  // The same folder as part of a bigger startup folder, whose .gitignore hides one of its files.
  fs.writeFileSync(path.join(base, ".gitignore"), "repo/app.py\nindexes\n");
  const parent = await createHubServer({ cwd: base, stateBase: path.join(base, "state"), env: {}, registerAgentTools: () => {} });
  const client = new Client({ name: "parent-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await parent.server.connect(st);
  await client.connect(ct);
  try {
    await client.callTool({ name: "project_index", arguments: { action: "activate", path: "repo" } });
    const { content } = await client.callTool({ name: "changed_symbols", arguments: {} });
    assert.match(content[0].text, /^src\/o\.ts$/m);
    assert.match(content[0].text, /1 ignored, private or unreadable file left out/);
    assert.doesNotMatch(content[0].text, /app\.py|handle/);
  } finally {
    await parent.closeWorkspace();
    await client.close();
    await parent.server.close();
  }
});

test("changed_symbols reports a removed function in a renamed file when the caller imports the new path", async t => {
  const { connect, write, repoRoot } = await changedSymbolsFixture(t);
  git(repoRoot, ["init", "-b", "main"]);
  write("src/oldName.js", [
    "export function gone() { return 1; }",
    "export function kept() { return 2; }",
  ].join("\n") + "\n");
  write("src/useNew.js", [
    "import { gone, kept } from './oldName';",
    "export function callsGone() { return gone() + kept(); }",
  ].join("\n") + "\n");
  write("src/unrelated.js", "export class Other {\n  gone() { return 3; }\n}\n");
  write("src/unrelatedUse.js", [
    "import { kept } from './oldName';",
    "import { Other } from './unrelated';",
    "export function callsUnrelated() { return new Other().gone() + kept(); }",
  ].join("\n") + "\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);

  git(repoRoot, ["mv", "src/oldName.js", "src/newName.js"]);
  write("src/newName.js", "export function kept() { return 2; }\n");
  write("src/useNew.js", [
    "import { gone, kept } from './newName';",
    "export function callsGone() { return gone() + kept(); }",
  ].join("\n") + "\n");
  write("src/unrelatedUse.js", [
    "import { kept } from './newName';",
    "import { Other } from './unrelated';",
    "export function callsUnrelated() { return new Other().gone() + kept(); }",
  ].join("\n") + "\n");

  const { call } = await connect();
  await call("project_index", { action: "activate", path: "." });
  const out = await call("changed_symbols", {});
  assert.match(out, /^  gone \(was in src\/oldName\.js\): src\/useNew\.js:2 callsGone$/m);
  assert.doesNotMatch(out, /callsUnrelated/);
});
