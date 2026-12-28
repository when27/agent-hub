// Small helpers that several tests of src/ share. Only tests import this file; dev/ is not shipped.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "../src/hub-server.js";

/** Runs fn with these environment variables and puts them back when fn returns or its promise settles. */
export function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

/** An in-memory hub connection whose client and server close when the test ends. */
export async function connectHub(t, options = {}) {
  const hub = await createHubServer({ registerAgentTools: () => {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hub-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
  });
  return { ...hub, client };
}

/** An open /stream request that collects its JSON lines; closed when the test ends. */
export function openStream(t, port, cookie) {
  const lines = [];
  const req = http.request({
    host: "127.0.0.1", port, method: "GET", path: "/stream",
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookie },
  }, (res) => {
    res.setEncoding("utf8");
    let buffer = "";
    res.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        try { lines.push(JSON.parse(line)); } catch { /* not our line */ }
      }
    });
    res.on("error", () => {});
  });
  req.on("error", () => {});
  req.end();
  const close = () => { try { req.destroy(); } catch { /* gone */ } };
  t.after(close);
  return {
    lines,
    close,
    async waitFor(predicate, timeout = 5000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const found = lines.find(predicate);
        if (found !== undefined) return found;
        await delay(5);
      }
      throw new Error("timed out waiting for a stream line; got " + JSON.stringify(lines));
    },
  };
}

/** A loopback HTTP server that records requests and answers {"ok":true} unless handler says otherwise. */
export async function fakeHttpServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      const entry = { at: Date.now(), method: req.method, url: req.url, headers: req.headers, body, raw };
      requests.push(entry);
      if (handler && handler({ req, res, entry, requests }) === true) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, port: server.address().port, requests, token: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "") };
}
