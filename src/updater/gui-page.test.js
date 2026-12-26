// The address a browser is started with is visible to other accounts of the computer, so it must not hold the key.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { launch } from "./gui.js";

async function openManager(t, open = true, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "hub-gui-page-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const opened = [];
  const { url, server } = await launch(open, async () => [], false, {
    home, env: {}, commandExists: () => false, openBrowser: (address) => opened.push(address), ...options,
  });
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  const post = (path, token, headers = {}) =>
    fetch(origin + path, { method: "POST", headers: { origin, authorization: "Bearer " + token, ...headers } });
  return { origin, key: hash.slice(1), opened, post };
}

test("the browser is started with a code that gets the key once", async (t) => {
  const { origin, key, opened, post } = await openManager(t);
  assert.equal(opened.length, 1);
  assert.ok(!opened[0].includes(key));
  const code = opened[0].slice(`${origin}/#open=`.length);
  assert.match(code, /^[0-9a-f]{64}$/);

  assert.equal((await post("/key", "0".repeat(64))).status, 403, "another code");
  assert.equal((await post("/key", code, { origin: "http://127.0.0.1:1" })).status, 403, "another page");
  assert.equal((await post("/run", code, { "content-type": "application/json" })).status, 403, "the code is not the key");
  assert.deepEqual(await (await post("/key", code)).json(), { key });
  assert.equal((await post("/key", code)).status, 403, "a second use");
});

test("a program of another account that read the code gets nothing, and the browser still gets the key", async (t) => {
  const asked = [];
  let own = false;
  const { origin, key, opened, post } = await openManager(t, true, {
    isOwnConnection: ({ remotePort, localPort }) => { asked.push([remotePort, localPort]); return own; },
  });
  const code = opened[0].slice(`${origin}/#open=`.length);
  assert.equal((await post("/key", code)).status, 403);
  assert.ok(asked[0][0] > 0 && asked[0][1] === Number(new URL(origin).port));
  own = true;
  assert.deepEqual(await (await post("/key", code)).json(), { key });
});

test("a manager that starts no browser has no code to guess", async (t) => {
  const { opened, post } = await openManager(t, false);
  assert.deepEqual(opened, []);
  for (const token of ["", "null", "undefined"]) assert.equal((await post("/key", token)).status, 403);
});

test("the page gets its key from the code, from the address or from an earlier visit", async (t) => {
  const { origin, key, opened } = await openManager(t);
  const page = await (await fetch(origin)).text();
  const source = page.slice(page.indexOf("const start = location.hash"), page.indexOf("let status = null;"));
  const visit = async (address, saved = {}) => {
    const context = {
      location: new URL(address), history: { replaceState() {} },
      sessionStorage: { getItem: (name) => saved[name] ?? null, setItem: (name, value) => { saved[name] = value; } },
      fetch: (path, options) => fetch(origin + path, { ...options, headers: { ...options.headers, origin } }),
    };
    return { key: await vm.runInNewContext(`${source}; readKey().then(() => key)`, context), saved };
  };
  assert.deepEqual(await visit(opened[0]), { key, saved: { manager: key } });
  assert.deepEqual(await visit(`${origin}/#${key}`), { key, saved: { manager: key } });
  assert.deepEqual(await visit(origin, { manager: key }), { key, saved: { manager: key } }, "after a reload");
  await assert.rejects(visit(opened[0]), /used before/);
});
