import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { findLocalModelServers } from "./local-models.js";

const json = (value) => new Response(JSON.stringify(value));
const refused = () => Promise.reject(new TypeError("connection refused"));

/** Answers for Ollama and LM Studio by path; anything else is refused. */
const answers = ({ ollama = refused, lmStudio = refused }) => (url, options) =>
  (url.endsWith("/api/tags") ? ollama : url.endsWith("/v1/models") ? lmStudio : refused)(url, options);

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address();
  // Never asks a real LM Studio on this computer.
  const fetch = answers({ ollama: globalThis.fetch });
  return { port, find: (timeoutMs) => findLocalModelServers({ fetch, timeoutMs, env: { OLLAMA_HOST: `127.0.0.1:${port}` } }) };
}

test("running servers are listed with their address and cleaned model names", async () => {
  const servers = await findLocalModelServers({
    env: {},
    fetch: answers({
      ollama: () => json({ models: [{ name: "llama4:8b" }, { name: "bad\u0000\u001b\nname" }, { name: 5 }, null, { name: " " }] }),
      lmStudio: () => json({ data: [{ id: "x".repeat(300) }] }),
    }),
  });
  assert.deepEqual(servers, [
    { title: "Ollama", port: 11434, url: "http://127.0.0.1:11434/v1", state: "running", models: ["llama4:8b", "badname"] },
    { title: "LM Studio", port: 1234, url: "http://127.0.0.1:1234/v1", state: "running", models: ["x".repeat(120)] },
  ]);
});

test("another program on the port is told apart from no program", async () => {
  for (const answer of [json({}), json({ data: { id: "x" } }), json([]), json(null), new Response("<html>"), new Response(null, { status: 302 })]) {
    const [ollama, lmStudio] = await findLocalModelServers({ env: {}, fetch: answers({ lmStudio: () => answer }) });
    assert.deepEqual([ollama.state, lmStudio.state, lmStudio.models], ["off", "other", []]);
  }
});

test("redirects are not followed", async (t) => {
  const asked = [];
  const { find } = await serve(t, (request, response) => {
    asked.push(request.url);
    response.writeHead(302, { location: "/elsewhere" }).end();
  });
  assert.equal((await find(5000))[0].state, "other");
  assert.deepEqual(asked, ["/api/tags"]);
});

test("a server that never answers counts as off", async (t) => {
  const { find } = await serve(t, () => {});
  assert.equal((await find(100))[0].state, "off");
});

test("an endless answer is cut off", async (t) => {
  let sent = 0;
  const { find } = await serve(t, (request, response) => {
    const chunk = Buffer.alloc(64 * 1024, " ");
    const pump = () => {
      while (!response.destroyed && response.write(chunk)) sent += chunk.length;
      if (!response.destroyed) response.once("drain", pump);
    };
    pump();
  });
  assert.equal((await find(30_000))[0].state, "other", "stopped by its size, not by the time");
  assert.ok(sent < 64 * 1024 * 1024, String(sent));
});

test("OLLAMA_HOST moves the port but never leaves this computer", async () => {
  const standard = "http://127.0.0.1:11434";
  for (const [setting, expected] of [
    ["127.0.0.1:13001", "http://127.0.0.1:13001"],
    ["localhost:13002", "http://127.0.0.1:13002"],
    ["http://127.0.0.1:13003/", "http://127.0.0.1:13003"],
    ["0.0.0.0:13004", "http://127.0.0.1:13004"],
    ["0.0.0.0", standard],
    [":13005", "http://127.0.0.1:13005"],
    ["[::1]:13006", "http://[::1]:13006"],
    ["10.0.0.5:11434", standard],
    ["remote.example:13007", standard],
    ["127.0.0.1.example.com:13007", standard],
    ["http://127.0.0.1@example.com", standard],
    ["https://example.com", standard],
    ["", standard],
  ]) {
    let asked;
    await findLocalModelServers({
      env: { OLLAMA_HOST: setting },
      fetch: answers({ ollama: (url) => { asked = url; return refused(); } }),
    });
    assert.equal(asked, `${expected}/api/tags`, setting);
  }
});
