import test from "node:test";
import assert from "node:assert/strict";
import { LocalLsp } from "./local-lsp.js";

test("LSP resolves imports, tracks edits, disambiguates same-name fields and forgets closed files", async t => {
  const service = await LocalLsp.open();
  t.after(() => service.close());
  const files = new Map([["lib.ts", "export const x = 3;"], ["main.ts", "import {x} from './lib'; x;"]]);
  const lookup = (kind, column = 26) => service.query(files, {path:"main.ts",line:1,column,kind});
  assert.deepEqual(await lookup("definition"), ["lib.ts:1:14"]);
  assert.ok((await lookup("references")).includes("lib.ts:1:14"));
  files.set("lib.ts","\nexport const x = 3;");
  assert.deepEqual(await lookup("definition"), ["lib.ts:2:14"]);
  files.delete("lib.ts");
  assert.ok(!(await lookup("definition")).some(x => x.startsWith("lib.ts")));
  files.set("main.ts", "const a={key:1}, b={key:2}; b.key;");
  assert.deepEqual(await lookup("definition",31), ["main.ts:1:21"]);
  await assert.rejects(lookup("references",2000), /outside document/);
});
