import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { applyMessage, callStatus, createState } from "./page/model.js";
import { createWindowServer, loadPageFiles } from "./server.js";
import { readSettings, saveSettings, settingsPath } from "./settings.js";
import { snapshotPath } from "./snapshot.js";
import { addPlugin, enablePlugin } from "../plugins/store.js";
import { defaultReaState, identifyFile, writeReaState } from "../rea/index.js";
import { SKILLS_BODY_LIMIT } from "./skill-routes.js";
import { SKILL_TEXT_LIMIT } from "./skill-files.js";
import { PRESET_OVERRIDE_SETTING_KEYS } from "../pipeline/presets.js";
import { openStream } from "../../dev/test-kit.js";

const INDEX = '<html lang="en"><head><title>tiny</title></head><body>tiny page</body></html>';
const APP_JS = "export const app = 1;\n";
const APP_CSS = "body { color: #123; }\n";
// Bytes that are not valid UTF-8, as in every font.
const FONT = Buffer.from([0, 1, 0, 0, 0xff, 0xfe, 0x80, 0x0d, 0x0a]);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async function waitFor(predicate, timeout = 5000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeFiles(root) {
  const pageDir = join(root, "page");
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "index.html"), INDEX);
  writeFileSync(join(pageDir, "app.js"), APP_JS);
  writeFileSync(join(pageDir, "style.css"), APP_CSS);
  writeFileSync(join(pageDir, "app.test.js"), "throw new Error('served test file');\n");
  mkdirSync(join(pageDir, "fonts"));
  writeFileSync(join(pageDir, "fonts", "text.ttf"), FONT);
  writeFileSync(join(pageDir, "fonts", "text-LICENSE.txt"), "free\n");
  mkdirSync(join(pageDir, "other"));
  writeFileSync(join(pageDir, "other", "app.js"), APP_JS);
  const hubRoot = join(root, "hub");
  mkdirSync(hubRoot, { recursive: true });
  writeFileSync(join(hubRoot, "package.json"), JSON.stringify({ name: "hub", version: "9.9.9" }));
  writeFileSync(join(hubRoot, "CHANGELOG.md"), "# Changes\n\n- something\n");
  return { pageDir, hubRoot };
}

async function start(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "harness-server-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const files = makeFiles(root);
  const skillsRoot = options.skillsRoot ?? join(root, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  let time = 1_000_000;
  const hubWindow = createWindowServer({
    pageDir: files.pageDir,
    hubRoot: files.hubRoot,
    stateDir,
    skillsRoot,
    platform: "win32",
    now: () => time,
    checkMs: 0,
    pingMs: 0,
    probeMs: 0,
    sleepJumpMs: 1_000_000_000,
    openTtlMs: 60,
    ...options,
  });
  const address = await hubWindow.listen();
  const port = address.port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    try { await hubWindow.close(); } catch { /* already closed */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* handle closing */ }
  });
  const ctx = {
    root,
    stateDir,
    pageDir: files.pageDir,
    hubRoot: files.hubRoot,
    skillsRoot,
    hubWindow,
    port,
    base,
    host: `127.0.0.1:${port}`,
    now: () => time,
    advance: (ms) => { time += ms; },
    setTime: (value) => { time = value; },
    check: () => hubWindow.check(),
  };
  return ctx;
}

async function withCookie(t, options = {}) {
  const ctx = await start(t, options);
  const code = ctx.hubWindow.armOpen();
  const response = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: new URLSearchParams({ code }).toString(),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  ctx.cookie = cookie;
  ctx.viewToken = cookie.slice("ah_view=".length);
  return ctx;
}

function rawRequest(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function feed(ctx, calls, extra = {}) {
  const response = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
    body: JSON.stringify({ v: 2, hub: "hub-1", pid: process.pid, calls, ...extra }),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* empty body */ }
  return { status: response.status, json, text };
}

async function report(ctx, session, extra = {}) {
  const response = await fetch(`${ctx.base}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
    body: JSON.stringify({ v: 2, session, ...extra }),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* empty body */ }
  return { status: response.status, json, text };
}

function pageHeaders(ctx, extra = {}) {
  return { "Content-Type": "application/json", Cookie: ctx.cookie, Origin: ctx.base, ...extra };
}

async function postSkill(ctx, path, body, headers = pageHeaders(ctx)) {
  const response = await fetch(`${ctx.base}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* plain or empty answer */ }
  return { status: response.status, json, text };
}

test("every response has the security headers; wrong Host and unknown routes are refused", async (t) => {
  const ctx = await start(t);
  const badHost = await rawRequest(ctx.port, { headers: { Host: `localhost:${ctx.port}` } });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.headers["cache-control"], "no-store");
  assert.equal(badHost.headers["x-content-type-options"], "nosniff");
  assert.equal(badHost.headers["referrer-policy"], "no-referrer");
  assert.equal(badHost.headers["content-security-policy"], CSP);
  assert.equal(badHost.headers["access-control-allow-origin"], undefined);

  const root = await fetch(`${ctx.base}/`);
  assert.equal(root.status, 403);
  assert.equal(root.headers.get("cache-control"), "no-store");
  assert.equal(root.headers.get("content-security-policy"), CSP);
  assert.equal((await fetch(`${ctx.base}/unknown`)).status, 404);
  assert.equal((await fetch(`${ctx.base}/open`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/stream`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/window`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/settings`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/clear`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/changelog`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/pipeline`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/models`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/plugins`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/plugins`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/feed`, { method: "GET" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/session`, { method: "GET" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/show`, { method: "GET" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/update`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/update`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/restart`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/manager`, { method: "POST" })).status, 403);
  const wrongMethod = await rawRequest(ctx.port, { method: "PUT", path: "/", headers: { Host: ctx.host } });
  assert.equal(wrongMethod.status, 403);
});

test("the real page finds every file it names and needs nothing that the page rules forbid", () => {
  const pageDir = fileURLToPath(new URL("./page/", import.meta.url));
  const { index, files } = loadPageFiles(pageDir);
  const styles = [...files].filter(([name]) => name.endsWith(".css")).map(([, { body }]) => body.toString("utf8"));
  const inStyles = styles.flatMap((style) => [...style.matchAll(/["'(]\/page\/([^"')]+)/g)].map((match) => match[1]));
  assert.equal(inStyles.filter((name) => name.endsWith(".ttf")).length, 5);
  for (const name of inStyles) assert.ok(files.has(name), name);
  const named = [...index.matchAll(/(?:src|href)="([^"#]*)"/g)].map((match) => match[1]);
  assert.ok(named.length > 5);
  for (const path of named) assert.ok(path.startsWith("/page/") && files.has(path.slice("/page/".length)), path);
  assert.doesNotMatch(index, /<style|\sstyle=|\son[a-z]+=|<script(?![^>]*\ssrc=)/i);
  const ids = new Set([...index.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));

  const read = new Set();
  const readScript = (name) => {
    if (read.has(name)) return;
    read.add(name);
    assert.ok(files.has(name), name);
    const script = files.get(name).body.toString("utf8");
    for (const [, path] of script.matchAll(/^(?:import|export)\s[^;]*?from "(\.[^"]+)";/gm)) {
      readScript(new URL(path, `file:///${name}`).pathname.slice(1));
    }
    if (!name.startsWith("new-look/")) return;
    assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|outerHTML/, name);
    for (const [, id] of script.matchAll(/(?:getElementById|\bbyId|\$)\("([^"]+)"\)/g)) assert.ok(ids.has(id), `${name}: ${id}`);
  };
  readScript("new-look/app.js");
  assert.ok(read.size > 5);
});

test("open codes work once, expire, need the local page origin, and page files come from memory", async (t) => {
  const ctx = await start(t);
  const code = ctx.hubWindow.armOpen();
  assert.match(code, /^[0-9a-f]{32}$/);
  const wrongOrigin = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://evil.example" },
    body: `code=${code}`,
  });
  assert.equal(wrongOrigin.status, 403);
  const wrongCode = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: "code=deadbeef",
  });
  assert.equal(wrongCode.status, 403);
  const tooBig = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: `code=${code}&pad=${"x".repeat(3000)}`,
  });
  assert.equal(tooBig.status, 413);

  const ok = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: `code=${code}`,
  });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), INDEX);
  const setCookie = ok.headers.get("set-cookie");
  assert.match(setCookie, /^ah_view=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal(ok.headers.get("x-hub-window"), "1");
  const cookie = setCookie.split(";")[0];
  const again = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: `code=${code}`,
  });
  assert.equal(again.status, 403);
  const lateCode = ctx.hubWindow.armOpen();
  ctx.advance(61);
  const expired = await fetch(`${ctx.base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "null" },
    body: `code=${lateCode}`,
  });
  assert.equal(expired.status, 403);

  const page = await fetch(`${ctx.base}/`, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(await page.text(), INDEX);
  assert.equal((await fetch(`${ctx.base}/`, { headers: { Cookie: `ah_view=${ctx.hubWindow.hubToken}` } })).status, 403);
  assert.equal((await fetch(`${ctx.base}/`)).status, 403);

  const js = await fetch(`${ctx.base}/page/app.js`, { headers: { Cookie: cookie } });
  assert.equal(js.status, 200);
  assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await js.text(), APP_JS);
  const css = await fetch(`${ctx.base}/page/style.css`, { headers: { Cookie: cookie } });
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(await css.text(), APP_CSS);
  const font = await fetch(`${ctx.base}/page/fonts/text.ttf`, { headers: { Cookie: cookie } });
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/ttf");
  assert.deepEqual(Buffer.from(await font.arrayBuffer()), FONT);
  assert.equal((await fetch(`${ctx.base}/page/fonts/text.ttf`)).status, 403);
  for (const name of ["fonts/text-LICENSE.txt", "fonts", "fonts/", "other/app.js", "fonts%2ftext.ttf"]) {
    assert.equal((await fetch(`${ctx.base}/page/${name}`, { headers: { Cookie: cookie } })).status, 404, name);
  }
  assert.equal((await fetch(`${ctx.base}/page/app.test.js`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${ctx.base}/page/../../package.json`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${ctx.base}/page/none.js`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${ctx.base}/page/app.js`)).status, 403);

  const changelog = await (await fetch(`${ctx.base}/changelog`, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(changelog, { version: "9.9.9", markdown: "# Changes\n\n- something\n" });

  // Files on disk changing later do not change what this window serves.
  writeFileSync(join(ctx.pageDir, "app.js"), "export const app = 2;\n");
  writeFileSync(join(ctx.pageDir, "new.js"), "export const added = 1;\n");
  assert.equal(await (await fetch(`${ctx.base}/page/app.js`, { headers: { Cookie: cookie } })).text(), APP_JS);
  assert.equal((await fetch(`${ctx.base}/page/new.js`, { headers: { Cookie: cookie } })).status, 404);
});

test("missing package.json and CHANGELOG.md give empty changelog text", async (t) => {
  const emptyRoot = mkdtempSync(join(tmpdir(), "harness-empty-hub-"));
  t.after(() => rmSync(emptyRoot, { recursive: true, force: true }));
  const ctx = await withCookie(t, { hubRoot: emptyRoot });
  const changelog = await (await fetch(`${ctx.base}/changelog`, { headers: { Cookie: ctx.cookie } })).json();
  assert.deepEqual(changelog, { version: "", markdown: "" });
});

test("hub and page tokens are never accepted in place of each other", async (t) => {
  const ctx = await withCookie(t);
  const feedWithViewToken = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.viewToken}` },
    body: JSON.stringify({ v: 2, hub: "h", pid: process.pid, calls: [] }),
  });
  assert.equal(feedWithViewToken.status, 403);
  const feedWithOrigin = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.hubWindow.hubToken}`, Origin: "http://127.0.0.1" },
    body: JSON.stringify({ v: 2, hub: "h", pid: process.pid, calls: [] }),
  });
  assert.equal(feedWithOrigin.status, 403);
  const feedNoAuth = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ v: 2, hub: "h", pid: process.pid, calls: [] }),
  });
  assert.equal(feedNoAuth.status, 403);
  for (const path of ["/settings", "/clear", "/window"]) {
    const response = await fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `ah_view=${ctx.hubWindow.hubToken}`, Origin: ctx.base },
      body: "{}",
    });
    assert.equal(response.status, 403, path);
  }
  const badOrigin = await fetch(`${ctx.base}/window`, {
    method: "POST",
    headers: pageHeaders(ctx, { Origin: "http://evil.example" }),
    body: JSON.stringify({ bounds: { x: 1, y: 2, w: 800, h: 600 } }),
  });
  assert.equal(badOrigin.status, 403);
  const streamWithHubCookie = await rawRequest(ctx.port, {
    headers: { Host: ctx.host, Cookie: `ah_view=${ctx.hubWindow.hubToken}` }, path: "/stream",
  });
  assert.equal(streamWithHubCookie.status, 403);
});

test("stream hello and snapshots; feed v2 calls match chats; origin and transcript stay out of the page", async (t) => {
  const ctx = await withCookie(t);
  const stream = openStream(t, ctx.port, ctx.cookie);
  const hello = await stream.waitFor((line) => line.type === "hello");
  assert.deepEqual(hello, {
    type: "hello",
    v: 2,
    version: "9.9.9",
    platform: "win32",
    settings: {
      open: "prompt", reopen: "new-chat", theme: "system", show: "task",
      closeWithHarnesses: true, alwaysOnTop: false, minimap: true,
      preset: null,
      presetWorker: null, presetReader: null, presetAuditor: null,
      presetOrchestrator: null, presetArchitect: null, presetCompiler: null,
      presetBillboardGlm: null, presetBillboardQwen: null, presetBillboardOpus: null, presetBillboardNeon: null,
      presetTestWriter: null, presetDebloater: null,
    },
    settingsRev: 0,
    canPin: true,
  });
  assert.deepEqual(await stream.waitFor((line) => line.type === "harnesses"), { type: "harnesses", open: null });

  const reportResponse = await report(ctx, {
    harness: "claude", id: "s1", event: "prompt", pid: 100, folder: "C:\\work\\alpha",
    model: "claude-sonnet", effort: "high", prompt: "hello", transcript: "/tmp/t.jsonl", at: 900_000,
  });
  assert.deepEqual([reportResponse.status, reportResponse.json], [200, { ok: true }]);
  const sessionLine = await stream.waitFor((line) => line.type === "session" && line.session.key === "claude:s1");
  assert.equal(sessionLine.session.title, "Claude Code");
  assert.equal(sessionLine.session.folder, "work/alpha");
  assert.equal(Object.hasOwn(sessionLine.session, "transcript"), false);
  assert.equal(sessionLine.session.status, "working");

  const info = {
    caller: "claude", agent: "codex", title: "OpenAI Codex", model: null, effort: "high",
    readOnly: true, folder: "work/alpha", parent: null, panel: null, started: 100,
    resumed: false, prompt: "question", role: "auditor",
    origin: { harness: "claude", id: "s1", pid: 100 },
  };
  let response = await feed(ctx, [
    { id: "call-a", reset: true, info, doing: "reading src/a.js", items: [{ key: "t1", kind: "text", text: "first" }] },
    { id: "call-b", reset: true, info: { ...info, origin: { harness: "claude", id: "s1", pid: 100 } } },
  ]);
  assert.deepEqual([response.status, response.json], [200, { ok: true }]);
  const changeA = await stream.waitFor((line) => line.type === "change" && line.change.id === "call-a");
  assert.equal(changeA.change.info.session, "claude:s1");
  assert.equal(changeA.change.info.role, "auditor");
  assert.equal(Object.hasOwn(changeA.change.info, "origin"), false);
  assert.equal(changeA.change.doing, "reading src/a.js");
  assert.equal(changeA.change.items[0].text, "first");

  response = await feed(ctx, [
    { id: "call-a", doing: "next", items: [{ key: "t1", kind: "text", text: " more", append: true }] },
  ]);
  assert.equal(response.status, 200);
  const delta = await stream.waitFor((line) => line.type === "change" && line.change.id === "call-a" && !line.change.reset);
  assert.equal(delta.change.doing, "next");
  assert.equal(delta.change.items[0].append, true);

  const unknown = await feed(ctx, [{ id: "nope", doing: "x" }]);
  assert.deepEqual([unknown.status, unknown.json], [409, { resync: true }]);
  assert.equal((await feed(ctx, [{ id: "nope", reset: true }])).status, 200);

  const oldVersion = await feed(ctx, [], { v: 1 });
  assert.deepEqual([oldVersion.status, oldVersion.json], [410, { exiting: true }]);
  const malformed = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  const wrongType = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
    body: "{}",
  });
  assert.equal(wrongType.status, 400);
  assert.equal((await feed(ctx, [], { hub: "", pid: 1 })).status, 400);
  assert.equal((await feed(ctx, [{ id: "call-a", end: { status: "weird" } }])).status, 400);
  assert.equal((await feed(ctx, [])).status, 200);
  const huge = await fetch(`${ctx.base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
    body: JSON.stringify({ v: 2, hub: "h", pid: process.pid, calls: [], padding: "x".repeat(8 * 1024 * 1024) }),
  });
  assert.equal(huge.status, 413);

  const ids = stream.lines.filter((line) => ["hello", "synced"].includes(line.type)).map((line) => line.type);
  assert.deepEqual(ids, ["hello", "synced"]);
  // On a new stream the session snapshot comes first, then the call snapshots.
  const second = openStream(t, ctx.port, ctx.cookie);
  await second.waitFor((line) => line.type === "hello");
  const kinds = second.lines.map((line) => line.type);
  assert.ok(kinds.indexOf("session") < kinds.indexOf("change"));
  const snap = second.lines.find((line) => line.type === "change" && line.change.id === "call-a");
  assert.equal(snap.change.info.session, "claude:s1");
  assert.equal(Object.hasOwn(snap.change.info, "origin"), false);
  const sessionSnapshot = second.lines.find((line) => line.type === "session").session;
  assert.equal(Object.hasOwn(sessionSnapshot, "transcript"), false);
});

test("session route validates and reports, takes over the implicit chat, and moves calls before session-gone", async (t) => {
  const ctx = await withCookie(t);
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");

  const info = { caller: "terminal", folder: "C:\\work\\alpha", started: 1_000_000, origin: { harness: "claude", pid: 100 } };
  await feed(ctx, [{ id: "call-1", reset: true, info }]);
  const implicit = await stream.waitFor((line) => line.type === "change" && line.change.id === "call-1");
  const implicitKey = implicit.change.info.session;
  assert.match(implicitKey, /^claude:/);

  assert.equal((await report(ctx, { harness: "claude", id: "s1", event: "prompt", pid: 100 })).status, 200);
  const moveLine = await stream.waitFor((line) => line.type === "change" && line.change.id === "call-1" && line.change.info.session === "claude:s1");
  const goneLine = await stream.waitFor((line) => line.type === "session-gone" && line.key === implicitKey);
  assert.ok(stream.lines.indexOf(moveLine) < stream.lines.indexOf(goneLine), "move before session-gone");

  const bad = await report(ctx, { harness: "nope", id: "x", event: "prompt" });
  assert.equal(bad.status, 400);
  assert.equal((await report(ctx, { harness: "claude", id: "s1", event: "prompt" }, { v: 1 })).status, 410);
  const tooBig = await fetch(`${ctx.base}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
    body: JSON.stringify({ v: 2, session: { harness: "claude", id: "s1", event: "prompt" }, padding: "x".repeat(70 * 1024) }),
  });
  assert.equal(tooBig.status, 413);

  // A stop report probes the transcript once and updates model and effort.
  const probed = [];
  const ctx2 = await withCookie(t, {
    readModel: (path) => { probed.push(path); return { model: "claude-opus", effort: "high" }; },
    transcriptMtime: () => 42,
  });
  await report(ctx2, { harness: "claude", id: "s2", event: "prompt", pid: 101, transcript: "/tmp/s2.jsonl", at: 1 });
  const stop = await report(ctx2, { harness: "claude", id: "s2", event: "stop", pid: 101, at: 2 });
  assert.equal(stop.status, 200);
  assert.deepEqual(probed, ["/tmp/s2.jsonl"]);
  const s2 = ctx2.hubWindow.sessions().find((session) => session.key === "claude:s2");
  assert.equal(s2.model, "claude-opus");
  assert.equal(s2.effort, "high");
});

test("one feed request with several calls sends the process list once", async (t) => {
  const ctx = await withCookie(t, { isAlive: () => true });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  ctx.advance(5);
  const info = { origin: { harness: "claude", id: "s1", pid: 100 } };
  await feed(ctx, ["c1", "c2", "c3"].map((id) => ({ id, reset: true, info })), { hub: "hubA", pid: process.pid });
  await stream.waitFor((line) => line.type === "change" && line.change.id === "c3");
  await stream.waitFor((line) => line.type === "processes" && line.processes.length);
  assert.equal(stream.lines.filter((line) => line.type === "processes" && line.processes.length).length, 1);
});

test("settings are validated, saved, applied, broadcast, and alwaysOnTop is announced", async (t) => {
  const seen = [];
  const ctx = await withCookie(t, { onSettings: (next, change, previous) => seen.push({ next, change, previous }) });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");

  const invalid = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ theme: "pink" }),
  });
  assert.equal(invalid.status, 400);
  assert.ok((await invalid.json()).error);
  const unknown = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ command: "x" }),
  });
  assert.equal(unknown.status, 400);
  assert.ok((await unknown.json()).error);
  const tooBig = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ theme: "dark", pad: "x".repeat(16 * 1024) }),
  });
  assert.equal(tooBig.status, 413);
  assert.equal((await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx, { Origin: "http://evil.example" }), body: JSON.stringify({ theme: "dark" }),
  })).status, 403);

  const response = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ theme: "dark", alwaysOnTop: true }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.settings.theme, "dark");
  assert.equal(body.settings.alwaysOnTop, true);
  assert.equal(readSettings(ctx.stateDir).theme, "dark");
  assert.equal(ctx.hubWindow.settings().alwaysOnTop, true);
  const broadcast = await stream.waitFor((line) => line.type === "settings");
  assert.equal(broadcast.settings.theme, "dark");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].previous.alwaysOnTop, false);
  assert.equal(seen[0].next.alwaysOnTop, true);
  assert.deepEqual(seen[0].change, { theme: "dark", alwaysOnTop: true });
});

test("POST /settings accepts overrides for every role at their largest valid sizes", async (t) => {
  const ctx = await withCookie(t);
  const change = {};
  for (const key of PRESET_OVERRIDE_SETTING_KEYS) {
    change[key] = {
      agent: "a".repeat(32),
      model: "m".repeat(120),
      effort: "e".repeat(32),
      provider: "p".repeat(64),
      profile: "desktop",
      label: "中".repeat(120),
    };
  }
  const body = JSON.stringify(change);
  assert.ok(Buffer.byteLength(body, "utf8") > 2048, "larger than the limit for the other routes");
  const response = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body,
  });
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.equal(answer.ok, true);
  for (const key of PRESET_OVERRIDE_SETTING_KEYS) {
    assert.equal(answer.settings[key].agent, "a".repeat(32), key);
    assert.equal(answer.settings[key].model, "m".repeat(120), key);
    assert.equal(answer.settings[key].provider, "p".repeat(64), key);
    assert.equal(answer.settings[key].profile, "desktop", key);
    assert.equal(answer.settings[key].label, "中".repeat(120), key);
  }
  assert.equal(ctx.hubWindow.settings().presetWorker.label, "中".repeat(120));
});

test("settingsRev starts at 0 in hello, increments on POST /settings and disk sync, and matches broadcasts", async (t) => {
  const ctx = await withCookie(t);
  const stream = openStream(t, ctx.port, ctx.cookie);
  const hello = await stream.waitFor((line) => line.type === "hello");
  assert.equal(hello.settingsRev, 0);

  const first = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ theme: "light" }),
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.settingsRev, 1);
  const firstBroadcast = await stream.waitFor((line) => line.type === "settings" && line.settings.theme === "light");
  assert.equal(firstBroadcast.settingsRev, firstBody.settingsRev);
  assert.deepEqual(firstBroadcast.settings, firstBody.settings);

  const second = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ alwaysOnTop: true }),
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.equal(secondBody.settingsRev, 2);
  const secondBroadcast = await stream.waitFor((line) => line.type === "settings" &&
    line.settingsRev === secondBody.settingsRev);
  assert.equal(secondBroadcast.settings.alwaysOnTop, true);

  // A settings change written on disk reaches open streams through the periodic sync.
  saveSettings(ctx.stateDir, { theme: "dark" });
  ctx.check();
  const synced = await stream.waitFor((line) => line.type === "settings" && line.settings.theme === "dark");
  assert.equal(synced.settingsRev, 3);
  assert.deepEqual(synced.settings, readSettings(ctx.stateDir));

  // An identical disk state does not bump the revision again.
  ctx.check();
  await delay(20);
  assert.equal(stream.lines.filter((line) => line.type === "settings").length, 3);
});

test("window bounds, clear, and show routes behave and broadcast", async (t) => {
  const boundsSeen = [];
  let shown = 0;
  const ctx = await withCookie(t, { onBounds: (bounds) => boundsSeen.push(bounds), onShow: () => { shown += 1; } });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");

  const badBounds = await fetch(`${ctx.base}/window`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ bounds: { x: 1, y: 2, w: "wide", h: 4 } }),
  });
  assert.equal(badBounds.status, 400);
  const tooBig = await fetch(`${ctx.base}/window`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ bounds: { x: 1, y: 2, w: 3, h: 4 }, pad: "x".repeat(3000) }),
  });
  assert.equal(tooBig.status, 413);
  const okBounds = await fetch(`${ctx.base}/window`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ bounds: { x: 10, y: 20, w: 1180, h: 760 } }),
  });
  assert.equal(okBounds.status, 200);
  assert.deepEqual(boundsSeen, [{ x: 10, y: 20, w: 1180, h: 760 }]);
  assert.deepEqual(ctx.hubWindow.bounds(), { x: 10, y: 20, w: 1180, h: 760 });

  const showResponse = await fetch(`${ctx.base}/show`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ctx.hubWindow.hubToken}` },
  });
  assert.equal(showResponse.status, 200);
  assert.equal(shown, 1);

  // Calls: grandparent -> parent -> running child, plus an unrelated finished call.
  const origin = { harness: "claude", id: "s1", pid: 100 };
  await feed(ctx, [
    { id: "grand", reset: true, info: { origin, started: 1 }, end: { status: "done", at: 2 } },
    { id: "parent", reset: true, info: { origin, parent: "grand", started: 3 }, end: { status: "done", at: 4 } },
    { id: "running", reset: true, info: { origin, parent: "parent", started: 5 } },
    { id: "unrelated", reset: true, info: { origin, started: 6 }, end: { status: "done", at: 7 } },
  ]);
  const cleared = await fetch(`${ctx.base}/clear`, {
    method: "POST", headers: pageHeaders(ctx), body: "{}",
  });
  assert.equal(cleared.status, 200);
  const dropped = await stream.waitFor((line) => line.type === "drop");
  assert.deepEqual(dropped.ids, ["unrelated"]);
  const snapshot = openStream(t, ctx.port, ctx.cookie);
  await snapshot.waitFor((line) => line.type === "hello");
  const ids = snapshot.lines.filter((line) => line.type === "change").map((line) => line.change.id);
  assert.deepEqual([...ids].sort(), ["grand", "parent", "running"]);
});

test("clear keeps finished calls named in keep with their parents, and refuses bad or oversized bodies", async (t) => {
  const ctx = await withCookie(t);
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  const origin = { harness: "claude", id: "s1", pid: 100 };
  await feed(ctx, [
    { id: "root", reset: true, info: { origin, started: 1 }, end: { status: "done", at: 2 } },
    { id: "parent", reset: true, info: { origin, parent: "root", started: 3 }, end: { status: "done", at: 4 } },
    { id: "pinned", reset: true, info: { origin, parent: "parent", started: 5 }, end: { status: "done", at: 6 } },
    { id: "other", reset: true, info: { origin, started: 7 }, end: { status: "done", at: 8 } },
  ]);

  const clear = (body) => fetch(`${ctx.base}/clear`, { method: "POST", headers: pageHeaders(ctx), body });
  for (const ids of ["pinned", [1], {}]) {
    assert.equal((await clear(JSON.stringify({ keep: ids }))).status, 400, JSON.stringify(ids));
    assert.equal((await clear(JSON.stringify({ only: ids }))).status, 400, JSON.stringify(ids));
  }
  // SESSION_LIMIT is 64 KiB; the JSON wrapper around this string is already over it.
  const oversized = await clear(JSON.stringify({ keep: ["x".repeat(64 * 1024)] }));
  assert.equal(oversized.status, 413);

  const before = openStream(t, ctx.port, ctx.cookie);
  await before.waitFor((line) => line.type === "synced");
  assert.deepEqual(
    before.lines.filter((line) => line.type === "change").map((line) => line.change.id).sort(),
    ["other", "parent", "pinned", "root"],
  );

  const kept = await clear(JSON.stringify({ keep: ["pinned"] }));
  assert.equal(kept.status, 200);
  const dropped = await stream.waitFor((line) => line.type === "drop");
  assert.deepEqual(dropped.ids, ["other"]);
  const after = openStream(t, ctx.port, ctx.cookie);
  await after.waitFor((line) => line.type === "synced");
  assert.deepEqual(
    after.lines.filter((line) => line.type === "change").map((line) => line.change.id).sort(),
    ["parent", "pinned", "root"],
  );
  assert.equal((await clear(JSON.stringify({ only: ["pinned", "root"] }))).status, 200);
  await stream.waitFor((line) => line.type === "drop" && line.ids.includes("pinned"));
  const last = openStream(t, ctx.port, ctx.cookie);
  await last.waitFor((line) => line.type === "synced");
  assert.deepEqual(last.lines.filter((line) => line.type === "change").map((line) => line.change.id).sort(), ["parent", "root"]);
});

async function postSettings(ctx, patch, write) {
  const response = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx, write ? { "X-Hub-Write": write } : {}), body: JSON.stringify(patch),
  });
  return { status: response.status, body: await response.json() };
}

test("numbered window writes skip one older than the newest applied; the page's unnumbered writes always apply", async (t) => {
  const boundsSeen = [];
  const ctx = await withCookie(t, { onBounds: (bounds) => boundsSeen.push(bounds.x) });
  const save = (patch, write) => postSettings(ctx, patch, write);
  const place = async (x, write) => (await fetch(`${ctx.base}/window`, {
    method: "POST", headers: pageHeaders(ctx, { "X-Hub-Write": write }), body: JSON.stringify({ bounds: { x, y: 0, w: 800, h: 600 } }),
  })).status;

  assert.equal((await save({ theme: "light", minimap: false }, "1-5")).body.settingsRev, 1);
  // An older write that arrives second is answered with the newer settings and changes nothing.
  for (const write of ["1-4", "1-5"]) {
    const skipped = await save({ theme: "dark" }, write);
    assert.equal(skipped.status, 200);
    assert.deepEqual([skipped.body.settings.theme, skipped.body.settingsRev], ["light", 1]);
  }
  assert.equal(readSettings(ctx.stateDir).theme, "light");
  // A window opened later starts its numbers again, and the earlier window's late writes are older.
  assert.equal((await save({ theme: "dark" }, "2-1")).body.settings.theme, "dark");
  assert.equal((await save({ theme: "light" }, "1-9")).body.settings.theme, "dark");
  assert.equal((await save({ theme: "light" })).body.settings.theme, "light");
  for (const write of ["1", "x-2", "1-2-3", "-1-2", "1-", "1234567890123456-1"]) {
    const refused = await save({ theme: "dark" }, write);
    assert.equal(refused.status, 400, write);
    assert.equal(readSettings(ctx.stateDir).theme, "light");
  }

  // Bounds keep numbers of their own, apart from settings.
  assert.equal(await place(10, "1-1"), 200);
  assert.equal(await place(20, "1-1"), 200);
  assert.equal(await place(30, "1-2"), 200);
  assert.equal(await place(40, "0-9"), 200);
  assert.equal(await place(50, "1-x"), 400);
  assert.deepEqual(boundsSeen, [10, 30]);
  assert.equal(ctx.hubWindow.bounds().x, 30);
});

test("simultaneous numbered settings writes always keep the newest value", async (t) => {
  const ctx = await withCookie(t);
  const save = (patch, write) => postSettings(ctx, patch, write);
  for (let round = 1; round <= 8; round += 1) {
    const olderWrite = `2-${round * 2 - 1}`;
    const newerWrite = `2-${round * 2}`;
    const olderRequest = () => save({ theme: "light" }, olderWrite);
    const newerRequest = () => save({ theme: "dark" }, newerWrite);
    let olderAnswer;
    let newerAnswer;
    if (round % 2) [olderAnswer, newerAnswer] = await Promise.all([olderRequest(), newerRequest()]);
    else [newerAnswer, olderAnswer] = await Promise.all([newerRequest(), olderRequest()]);
    assert.equal(olderAnswer.status, 200, `round ${round} older`);
    assert.equal(newerAnswer.status, 200, `round ${round} newer`);
    assert.equal(newerAnswer.body.settings.theme, "dark", `round ${round}`);
    assert.equal(readSettings(ctx.stateDir).theme, "dark", `round ${round}`);
  }
});

test("server enforces text, item, hub and signature limits", async (t) => {
  const ctx = await withCookie(t);
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  await feed(ctx, [{
    id: "big",
    reset: true,
    info: { prompt: "p".repeat(25000), folder: "f".repeat(200), caller: "c".repeat(200) },
    doing: "d".repeat(300),
    items: [{ key: "k".repeat(100), kind: "text", text: "t".repeat(20000), detail: "x".repeat(1000) }],
  }]);
  const change = await stream.waitFor((line) => line.type === "change" && line.change.id === "big");
  assert.equal(change.change.info.prompt.length, 20000);
  assert.ok(change.change.info.prompt.endsWith("…"));
  assert.equal(change.change.info.folder.length, 120);
  assert.equal(change.change.info.caller.length, 64);
  assert.equal(change.change.doing.length, 120);
  const big = change.change.items[0];
  assert.equal(big.key.length, 64);
  assert.equal(big.text.length, 16000);
  assert.equal(big.detail.length, 500);
  assert.ok(big.text.endsWith("…"));

  await feed(ctx, [{
    id: "big",
    items: Array.from({ length: 401 }, (_, index) => ({ key: `n${index}`, kind: "text", text: "x" })),
  }]);
  const later = openStream(t, ctx.port, ctx.cookie);
  const laterChange = await later.waitFor((line) => line.type === "change" && line.change.id === "big");
  assert.equal(laterChange.change.items.length, 400);
  assert.equal(laterChange.change.items[0].key, "n1");

  const ctx2 = await withCookie(t);
  const calls = Array.from({ length: 81 }, (_, index) => ({
    id: `c${index}`, reset: true, end: { status: "done", at: index },
  }));
  const response = await feed(ctx2, calls);
  assert.equal(response.status, 200);
  const snapshot = openStream(t, ctx2.port, ctx2.cookie);
  await snapshot.waitFor((line) => line.type === "change" && line.change.id === "c80");
  const kept = snapshot.lines.filter((line) => line.type === "change").map((line) => line.change.id);
  assert.equal(kept.length, 80);
  assert.equal(kept.includes("c0"), false);
  assert.equal(kept.at(-1), "c80");
});

test("a hub whose pid died or went quiet has its calls stopped, and a later record revives them", async (t) => {
  let alive = true;
  const ctx = await withCookie(t, { isAlive: (pid) => (pid === 111 ? alive : true), feedStaleMs: 100 });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  await feed(ctx, [{ id: "c1", reset: true, info: { origin: { harness: "claude", id: "s1", pid: 100 } } }], { hub: "hubA", pid: 111 });
  await stream.waitFor((line) => line.type === "change" && line.change.id === "c1");
  alive = false;
  ctx.check();
  const stopped = await stream.waitFor((line) => line.type === "change" && line.change.end?.status === "stopped");
  assert.equal(stopped.change.id, "c1");
  assert.equal(ctx.hubWindow.runningCount(), 0);

  await feed(ctx, [{ id: "c1", doing: "back" }], { hub: "hubB", pid: process.pid });
  const revived = await stream.waitFor((line) => line.type === "change" && line.change.id === "c1" && line.change.doing === "back");
  assert.equal(Object.hasOwn(revived.change, "end"), false);
  assert.equal(ctx.hubWindow.runningCount(), 1);
  const page = createState();
  for (const line of stream.lines) applyMessage(page, line);
  assert.equal(callStatus(page.calls.get("c1")), "working", "the page takes back the stop it showed");
  await feed(ctx, [{ id: "c1", end: { status: "done", at: 3, answer: "ok" } }], { hub: "hubB", pid: process.pid });
  assert.equal(ctx.hubWindow.runningCount(), 0);

  const quiet = await withCookie(t, { isAlive: () => true, feedStaleMs: 60 });
  await feed(quiet, [{ id: "q1", reset: true, info: { origin: { harness: "claude", id: "s2", pid: 100 } } }], { hub: "quiet", pid: 222 });
  assert.equal(quiet.hubWindow.runningCount(), 1);
  quiet.advance(61);
  quiet.check();
  assert.equal(quiet.hubWindow.runningCount(), 0);
  const heartbeat = await feed(quiet, [], { hub: "quiet", pid: 222 });
  assert.deepEqual([heartbeat.status, heartbeat.json], [409, { resync: true }]);
  await feed(quiet, [{ id: "q1", reset: true, info: { origin: { harness: "claude", id: "s2", pid: 100 } } }], { hub: "quiet", pid: 222 });
  assert.equal((await feed(quiet, [], { hub: "quiet", pid: 222 })).status, 200);
});

test("the user closing the window ends it after three seconds without a stream, even while calls run", async (t) => {
  const reasons = [];
  let exited = 0;
  const ctx = await withCookie(t, {
    onExitRequest: (reason) => { reasons.push(reason); return true; },
    onExit: () => { exited += 1; },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  await feed(ctx, [{ id: "c1", reset: true, info: { origin: { harness: "claude", id: "s1", pid: 100 } } }]);
  assert.equal(ctx.hubWindow.runningCount(), 1);
  stream.close();
  await waitFor(() => ctx.hubWindow.streamCount() === 0, 3000, "the stream to close");
  ctx.advance(2999);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, [], "not before three seconds");
  ctx.advance(2);
  ctx.check();
  await waitFor(() => exited === 1, 2000, "the exit callback");
  assert.deepEqual(reasons, ["window-closed"]);
  assert.equal(ctx.hubWindow.exiting(), true);
  const late = await feed(ctx, []);
  assert.deepEqual([late.status, late.json], [410, { exiting: true }]);
});

test("a window that showed nothing is forgotten even before its stream has closed", async (t) => {
  const reasons = [];
  const ctx = await withCookie(t, {
    onExitRequest: (reason) => { reasons.push(reason); return true; },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  assert.equal(ctx.hubWindow.isPageConnected(), true);
  // Its process can be reported gone while the server still holds its stream.
  ctx.hubWindow.forgetPage();
  assert.equal(ctx.hubWindow.isPageConnected(), false, "forgotten while the stream is still open");
  stream.close();
  await waitFor(() => ctx.hubWindow.streamCount() === 0, 3000, "the stream to close");
  ctx.advance(5000);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, [], "the closed stream of a window that showed nothing is no window close");
  const next = openStream(t, ctx.port, ctx.cookie);
  await next.waitFor((line) => line.type === "hello");
  assert.equal(ctx.hubWindow.isPageConnected(), true, "the next window connects as usual");
});

test("a stream that reconnects within three seconds keeps the window open; a browser exit is not a close while connected", async (t) => {
  const reasons = [];
  const ctx = await withCookie(t, {
    onExitRequest: (reason) => { reasons.push(reason); return true; },
  });
  const first = openStream(t, ctx.port, ctx.cookie);
  await first.waitFor((line) => line.type === "hello");
  first.close();
  await waitFor(() => ctx.hubWindow.streamCount() === 0, 3000, "the first stream to close");
  ctx.advance(1000);
  ctx.check();
  const second = openStream(t, ctx.port, ctx.cookie);
  await second.waitFor((line) => line.type === "hello");
  ctx.advance(5000);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, [], "the reconnected stream cancelled the close");

  ctx.hubWindow.noteBrowserExited();
  await delay(10);
  assert.deepEqual(reasons, [], "the browser gone is ignored while a stream is connected");
  second.close();
  await waitFor(() => ctx.hubWindow.streamCount() === 0, 3000, "the second stream to close");
  ctx.advance(3001);
  ctx.check();
  await waitFor(() => reasons.includes("window-closed"), 2000, "the window close after the stream ended");
});

test("the browser exiting with no stream closes at once, and a refused exit is tried again", async (t) => {
  let attempts = 0;
  const reasons = [];
  let exited = 0;
  const ctx = await withCookie(t, {
    onExitRequest: (reason) => { attempts += 1; reasons.push(reason); return attempts > 1; },
    onExit: () => { exited += 1; },
  });
  ctx.hubWindow.noteBrowserExited();
  await waitFor(() => attempts === 1, 2000, "the first exit request");
  await delay(10);
  assert.equal(exited, 0, "refused the first time");
  ctx.check();
  await waitFor(() => exited === 1, 2000, "the retried exit");
  assert.deepEqual(reasons, ["window-closed", "window-closed"]);
});

test("closeWithHarnesses closes ten seconds after the last harness, call and working chat are gone", async (t) => {
  const reasons = [];
  const ctx = await withCookie(t, {
    harnessQuietMs: 100,
    onExitRequest: (reason) => { reasons.push(reason); return true; },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  // The watcher does not know the state yet.
  ctx.advance(5000);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, []);
  ctx.hubWindow.setHarnesses(["claude"]);
  await stream.waitFor((line) => line.type === "harnesses" && Array.isArray(line.open) && line.open.includes("claude"));
  ctx.hubWindow.setHarnesses([]);
  await stream.waitFor((line) => line.type === "harnesses" && Array.isArray(line.open) && line.open.length === 0);

  // A running call keeps it open.
  await feed(ctx, [{ id: "c1", reset: true, info: { origin: { harness: "claude", id: "s1", pid: 100 } } }]);
  ctx.advance(1000);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, []);
  await feed(ctx, [{ id: "c1", end: { status: "done", at: 1 } }]);
  ctx.advance(100);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, [], "the ten second wait starts now");
  ctx.advance(101);
  ctx.check();
  await waitFor(() => reasons.includes("harnesses"), 2000, "the harness close");
  assert.deepEqual(reasons, ["harnesses"]);

  // With the setting off it stays open, and without seeing an open harness it also does not close.
  const off = await withCookie(t, {
    harnessQuietMs: 10,
    onExitRequest: (reason) => { reasons.push(`off:${reason}`); return true; },
  });
  await fetch(`${off.base}/settings`, {
    method: "POST", headers: pageHeaders(off), body: JSON.stringify({ closeWithHarnesses: false }),
  });
  off.hubWindow.setHarnesses(["claude"]);
  off.hubWindow.setHarnesses([]);
  off.advance(1000);
  off.check();
  await delay(10);
  assert.equal(reasons.some((r) => r.startsWith("off:")), false);

  const never = await withCookie(t, {
    harnessQuietMs: 10,
    onExitRequest: (reason) => { reasons.push(`never:${reason}`); return true; },
  });
  never.hubWindow.setHarnesses([]);
  never.advance(1000);
  never.check();
  await delay(10);
  assert.equal(reasons.some((r) => r.startsWith("never:")), false, "it never saw a harness");
});

test("four hours without anyone sending anything closes when the watcher is unknown or never saw a harness", async (t) => {
  const reasons = [];
  const ctx = await withCookie(t, {
    quietMs: 1000,
    onExitRequest: (reason) => { reasons.push(reason); return true; },
  });
  ctx.advance(1000);
  ctx.check();
  await waitFor(() => reasons.includes("quiet"), 2000, "the quiet close");

  const seen = [];
  const seenCtx = await withCookie(t, {
    quietMs: 1000,
    onExitRequest: (reason) => { seen.push(reason); return true; },
  });
  seenCtx.hubWindow.setHarnesses(["claude"]);
  seenCtx.advance(5000);
  seenCtx.check();
  await delay(10);
  assert.deepEqual(seen, [], "an open harness that is watched keeps the window open");
  seenCtx.hubWindow.setHarnesses(null);
  seenCtx.check();
  await waitFor(() => seen.includes("quiet"), 2000, "the quiet close once nobody can tell");
});

test("sleep jumps restart the waiting times instead of closing or making hubs stale", async (t) => {
  const reasons = [];
  const ctx = await withCookie(t, {
    sleepJumpMs: 100_000,
    windowCloseMs: 50,
    feedStaleMs: 100,
    isAlive: () => true,
    onExitRequest: (reason) => { reasons.push(reason); return true; },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  await feed(ctx, [{ id: "c1", reset: true, info: { origin: { harness: "claude", id: "s1", pid: 100 } } }]);

  ctx.advance(3_600_000);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, [], "the jumped wait does not close the window");
  assert.equal(ctx.hubWindow.runningCount(), 1, "the slept hub is not stale immediately");
  ctx.advance(150);
  ctx.check();
  assert.equal(ctx.hubWindow.runningCount(), 0, "after a normal wait past nine seconds and the hub timeout it is stopped");

  await feed(ctx, [{ id: "c2", reset: true, info: { origin: { harness: "claude", id: "s1", pid: 100 } } }]);
  stream.close();
  await waitFor(() => ctx.hubWindow.streamCount() === 0, 3000, "the stream to close");
  const closedAt = ctx.now();
  ctx.advance(3_600_000);
  ctx.check();
  await delay(10);
  assert.deepEqual(reasons, [], "a sleep during the three second wait restarts it");
  ctx.setTime(closedAt + 3_600_000 + 60);
  ctx.check();
  await waitFor(() => reasons.includes("window-closed"), 2000, "the stream wait after wake");
});

test("model probing runs while working and once at stop", async (t) => {
  let model = "first-model";
  let calls = 0;
  const ctx = await withCookie(t, {
    probeMs: 5000,
    isAlive: () => true,
    readModel: () => { calls += 1; return { model, effort: "high" }; },
    transcriptMtime: () => 77,
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  await report(ctx, {
    harness: "claude", id: "s1", event: "prompt", pid: 100, transcript: "/tmp/probe.jsonl", at: 1,
  });
  ctx.check();
  const first = await stream.waitFor((line) => line.type === "session" && line.session.model === "first-model");
  assert.equal(first.session.effort, "high");
  assert.equal(calls, 1);

  model = "second-model";
  ctx.advance(1000);
  ctx.check();
  await delay(10);
  assert.equal(calls, 1, "not probed again before five seconds");
  ctx.advance(5000);
  ctx.check();
  const second = await stream.waitFor((line) => line.type === "session" && line.session.model === "second-model");
  assert.equal(second.session.status, "working");
  assert.equal(calls, 2);

  model = "stop-model";
  await report(ctx, { harness: "claude", id: "s1", event: "stop", pid: 100, at: 2 });
  assert.equal(calls, 3, "probed once at stop");
  assert.equal(ctx.hubWindow.sessions()[0].model, "stop-model");
});

test("process gone closes the chat and clears a hub's calls on a stale heartbeat", async (t) => {
  let alive = true;
  const ctx = await withCookie(t, { isAlive: (pid) => (pid === 500 ? alive : true) });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  await report(ctx, { harness: "claude", id: "s1", event: "prompt", pid: 500, at: 1 });
  await stream.waitFor((line) => line.type === "session" && line.session.status === "working");
  alive = false;
  ctx.check();
  const closed = await stream.waitFor((line) => line.type === "session" && line.session.status === "closed");
  assert.equal(closed.session.key, "claude:s1");
});

test("a request still arriving when the window closes is refused instead of getting lost", async (t) => {
  const ctx = await withCookie(t);
  await feed(ctx, [{ id: "before", reset: true }]);
  const body = JSON.stringify({ v: 2, hub: "hub-1", pid: process.pid, calls: [{ id: "late", reset: true }] });
  const response = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: ctx.port, method: "POST", path: "/feed",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.hubWindow.hubToken}`,
        "Content-Length": Buffer.byteLength(body),
      },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.write(body.slice(0, 20));
    setTimeout(() => {
      ctx.hubWindow.markExiting();
      req.end(body.slice(20));
    }, 30);
  });
  assert.equal(response, 410);
  assert.equal(ctx.hubWindow.runningCount(), 1, "only the earlier call exists, the late one was not taken");
});

test("preset setting defaults to null, validates choices, and /pipeline returns sanitized runs without leaking blind notes", async (t) => {
  const { initRun, compileRun } = await import("../pipeline/run.js");
  const { submitBillboardNote } = await import("../pipeline/billboard.js");
  const projectDir = mkdtempSync(join(tmpdir(), "hub-pipeline-proj-"));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));

  initRun(projectDir, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Build feature X",
    assignments: [{ workerId: "worker_01", paths: ["src/a"], task: "Task A" }],
  });
  await compileRun(projectDir, "run_01", {
    compiledBrief: "Compiled brief",
    diffText: "diff --git a/src/a.js b/src/a.js\n+export const x = 1;\n",
  });
  submitBillboardNote(join(projectDir, "temporary", "run_01"), {
    slot: "glm",
    vaultDir: join(projectDir, "vault"),
    model: "glm-5.4",
    summary: "SECRET_BLIND_NOTE_TEXT",
    findings: [{
      location: "src/a.js:1",
      issue: "SECRET_FINDING_ISSUE",
      severity: "minor",
      evidence: "Calling x without guard throws ReferenceError on startup.",
    }],
  });

  const ctx = await withCookie(t, { projectRoots: [projectDir] });
  assert.equal(ctx.hubWindow.settings().preset, null);

  const badPreset = await fetch(`${ctx.base}/settings`, {
    method: "POST",
    headers: { Cookie: ctx.cookie, Origin: ctx.base, "Content-Type": "application/json" },
    body: JSON.stringify({ preset: "ultra" }),
  });
  assert.equal(badPreset.status, 400);

  const setHigh = await fetch(`${ctx.base}/settings`, {
    method: "POST",
    headers: { Cookie: ctx.cookie, Origin: ctx.base, "Content-Type": "application/json" },
    body: JSON.stringify({ preset: "high" }),
  });
  assert.equal(setHigh.status, 200);
  assert.equal((await setHigh.json()).settings.preset, "high");

  const pipeRes = await fetch(`${ctx.base}/pipeline`, { headers: { Cookie: ctx.cookie } });
  assert.equal(pipeRes.status, 200);
  const pipeText = await pipeRes.text();
  assert.doesNotMatch(pipeText, /SECRET_BLIND_NOTE_TEXT|SECRET_FINDING_ISSUE/, "blind notes never leak over /pipeline");
  const pipeData = JSON.parse(pipeText);
  assert.equal(pipeData.preset, "high");
  assert.equal(pipeData.presetWorker, null);
  assert.equal(pipeData.presetReader, null);
  assert.equal(pipeData.presetAuditor, null);
  assert.equal(pipeData.presetOrchestrator, null);
  assert.equal(pipeData.presetArchitect, null);
  assert.equal(pipeData.presetCompiler, null);
  assert.equal(pipeData.presetBillboardGlm, null);
  assert.equal(pipeData.presetBillboardQwen, null);
  assert.equal(pipeData.presetBillboardOpus, null);
  assert.equal(pipeData.presetBillboardNeon, null);
  assert.equal(pipeData.runs.length, 1);
  assert.equal(pipeData.runs[0].id, "run_01");
  assert.equal(pipeData.runs[0].debloat, "pending");
  assert.equal(pipeData.runs[0].billboard.unlocked, false);
  assert.equal(pipeData.runs[0].billboard.lockedCount, 1);
  assert.equal(pipeData.runs[0].billboard.slots[0].findingCount, null, "findingCount stays hidden while blind");
  assert.equal(pipeData.runs[0].billboard.slots[0].blockingCount, null, "blockingCount stays hidden while blind");

  const unset = await fetch(`${ctx.base}/settings`, {
    method: "POST",
    headers: { Cookie: ctx.cookie, Origin: ctx.base, "Content-Type": "application/json" },
    body: JSON.stringify({ preset: null }),
  });
  assert.equal(unset.status, 200);
  assert.equal((await unset.json()).settings.preset, null);
});

test("presetWorker/presetAuditor settings validate and /models caches and refreshes discovered models", async (t) => {
  let calls = 0;
  const ctx = await withCookie(t, {
    discoverModels: async () => {
      calls += 1;
      return {
        generatedAt: 1000 + calls,
        workers: [{ key: "deepseek::alibaba", agent: "deepseek", alibaba: true, efforts: ["low", "high", "max"], label: "DeepSeek Alibaba", override: { agent: "deepseek", alibaba: true } }],
        auditors: [{ key: "codex::model:gpt-6.3-astra", agent: "codex", model: "gpt-6.3-astra", efforts: ["high"], label: "GPT-6.3 Astra", override: { agent: "codex", model: "gpt-6.3-astra" } }],
        agents: [{ agent: "deepseek", source: "configured", fallback: false, count: 1 }],
      };
    },
  });

  const m1 = await fetch(`${ctx.base}/models`, { headers: { Cookie: ctx.cookie } });
  assert.equal(m1.status, 200);
  assert.equal((await m1.json()).workers.length, 1);
  assert.equal(calls, 1);

  // Cached on second request
  const m2 = await fetch(`${ctx.base}/models`, { headers: { Cookie: ctx.cookie } });
  assert.equal(m2.status, 200);
  assert.equal(calls, 1);

  // ?refresh=1 forces fresh discovery
  const m3 = await fetch(`${ctx.base}/models?refresh=1`, { headers: { Cookie: ctx.cookie } });
  assert.equal(m3.status, 200);
  assert.equal(calls, 2);

  // Invalid override rejected (alibaba + model conflict)
  const badOverride = await fetch(`${ctx.base}/settings`, {
    method: "POST",
    headers: { Cookie: ctx.cookie, Origin: ctx.base, "Content-Type": "application/json" },
    body: JSON.stringify({ presetWorker: { agent: "deepseek", alibaba: true, model: "foo" } }),
  });
  assert.equal(badOverride.status, 400);

  // Valid worker + auditor overrides saved and persisted
  const goodOverride = await fetch(`${ctx.base}/settings`, {
    method: "POST",
    headers: { Cookie: ctx.cookie, Origin: ctx.base, "Content-Type": "application/json" },
    body: JSON.stringify({
      presetWorker: { agent: "deepseek", alibaba: true, effort: "max" },
      presetAuditor: { agent: "qwen", effort: "high" },
    }),
  });
  assert.equal(goodOverride.status, 200);
  const saved = (await goodOverride.json()).settings;
  assert.deepEqual(saved.presetWorker, { agent: "deepseek", alibaba: true, effort: "max" });
  assert.deepEqual(saved.presetAuditor, { agent: "qwen", effort: "high" });

  const pipelineRes = await fetch(`${ctx.base}/pipeline`, { headers: { Cookie: ctx.cookie } });
  assert.equal(pipelineRes.status, 200);
  const pipelineData = await pipelineRes.json();
  assert.deepEqual(pipelineData.presetWorker, { agent: "deepseek", alibaba: true, effort: "max" });
  assert.deepEqual(pipelineData.presetAuditor, { agent: "qwen", effort: "high" });

  // A template from the same answer replaces the preset and every role model in one save.
  const template = pipelineData.templates.find((entry) => entry.id === "no-alibaba");
  const applied = await fetch(`${ctx.base}/settings`, {
    method: "POST",
    headers: { Cookie: ctx.cookie, Origin: ctx.base, "Content-Type": "application/json" },
    body: JSON.stringify(template.settings),
  });
  assert.equal(applied.status, 200);
  const settings = (await applied.json()).settings;
  assert.equal(settings.preset, "medium");
  assert.deepEqual(settings.presetWorker, { agent: "deepseek", effort: "high" });
  assert.equal(settings.presetAuditor, null, "the earlier auditor is replaced too");
});

test("a save keeps the settings that a newer version stored in the same file", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-settings-newer-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  saveSettings(stateDir, { theme: "dark" });
  const saved = JSON.parse(readFileSync(settingsPath(stateDir), "utf8"));
  writeFileSync(settingsPath(stateDir), JSON.stringify({ ...saved, futureSetting: { a: 1 }, theme: "neon" }));
  const returned = saveSettings(stateDir, { preset: "low" });
  const after = JSON.parse(readFileSync(settingsPath(stateDir), "utf8"));
  assert.deepEqual(after.futureSetting, { a: 1 });
  assert.equal(after.preset, "low");
  assert.equal(after.theme, "system", "an invalid value of a known setting goes back to its default");
  assert.equal("futureSetting" in returned, false, "unknown settings are not sent to the window");
  writeFileSync(settingsPath(stateDir), "[1,2]");
  assert.equal(saveSettings(stateDir, { theme: "dark" }).theme, "dark");
  assert.equal(Array.isArray(JSON.parse(readFileSync(settingsPath(stateDir), "utf8"))), false);
});

test("all preset role override settings validate, persist, and update /pipeline billboard slot labels", async (t) => {
  const { initRun, compileRun } = await import("../pipeline/run.js");
  const { PRESET_OVERRIDE_SETTING_KEYS } = await import("../pipeline/presets.js");
  const projectDir = mkdtempSync(join(tmpdir(), "hub-pipeline-proj-"));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));

  initRun(projectDir, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Build feature X",
    assignments: [{ workerId: "worker_01", paths: ["src/a"], task: "Task A" }],
  });
  await compileRun(projectDir, "run_01", {
    compiledBrief: "Compiled brief",
    diffText: "diff --git a/src/a.js b/src/a.js\n+export const x = 1;\n",
  });

  const ctx = await withCookie(t, { projectRoots: [projectDir] });
  assert.equal(PRESET_OVERRIDE_SETTING_KEYS.length, 12);
  for (const key of PRESET_OVERRIDE_SETTING_KEYS) {
    assert.equal(ctx.hubWindow.settings()[key], null, `${key} defaults to null`);
    assert.equal(readSettings(ctx.stateDir)[key], null, `${key} stored default is null`);
  }
  const defaultPipe = await (await fetch(`${ctx.base}/pipeline`, { headers: { Cookie: ctx.cookie } })).json();
  for (const key of PRESET_OVERRIDE_SETTING_KEYS) {
    assert.equal(defaultPipe[key], null, `/pipeline ${key} defaults to null`);
  }

  for (const key of ["presetReader", "presetArchitect", "presetBillboardGlm"]) {
    const invalid = await fetch(`${ctx.base}/settings`, {
      method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ [key]: { agent: "Bad Agent!" } }),
    });
    assert.equal(invalid.status, 400, key);
    assert.ok((await invalid.json()).error, key);
  }

  const changes = {
    presetReader: { agent: "gemini", model: "gemini-2.5-pro", effort: "high" },
    presetArchitect: { agent: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
    presetOrchestrator: { agent: "claude", model: "opus", effort: "high" },
    presetCompiler: { agent: "antigravity", model: "gemini-helium-high", effort: "high" },
    presetBillboardGlm: { agent: "glm", model: "glm-9", effort: "high" },
    presetBillboardQwen: { agent: "qwen", model: "qwen5-max", effort: "high", label: "Qwen Custom" },
    presetBillboardOpus: { agent: "claude", model: "opus-5.6", effort: "xhigh" },
    presetBillboardNeon: { agent: "antigravity", model: "gemini-4-neon-max", effort: "high", label: "Neon Custom" },
    presetTestWriter: { agent: "codex", model: "gpt-5", effort: "medium" },
    presetDebloater: { agent: "claude", model: "haiku", effort: "low" },
  };
  const saved = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify(changes),
  });
  assert.equal(saved.status, 200);
  const savedSettings = (await saved.json()).settings;
  for (const [key, value] of Object.entries(changes)) {
    assert.deepEqual(savedSettings[key], value, key);
    assert.deepEqual(readSettings(ctx.stateDir)[key], value, key);
    assert.deepEqual(ctx.hubWindow.settings()[key], value, key);
  }
  assert.equal(savedSettings.presetWorker, null, "untouched override stays null");
  assert.equal(savedSettings.presetAuditor, null, "untouched override stays null");

  const pipeRes = await fetch(`${ctx.base}/pipeline`, { headers: { Cookie: ctx.cookie } });
  assert.equal(pipeRes.status, 200);
  const pipeData = await pipeRes.json();
  for (const key of PRESET_OVERRIDE_SETTING_KEYS) {
    if (Object.hasOwn(changes, key)) assert.deepEqual(pipeData[key], changes[key], key);
    else assert.equal(pipeData[key], null, key);
  }
  assert.equal(pipeData.runs.length, 1);
  const labels = Object.fromEntries(pipeData.runs[0].billboard.slots.map((slot) => [slot.slot, slot.model]));
  assert.equal(labels.glm, "glm / glm-9 (high)");
  assert.equal(labels.qwen, "Qwen Custom (high)");
  assert.equal(labels.opus, "claude / opus-5.6 (xhigh)");
  assert.equal(labels.neon, "Neon Custom (high)");

  const cleared = await fetch(`${ctx.base}/settings`, {
    method: "POST", headers: pageHeaders(ctx), body: JSON.stringify({ presetBillboardGlm: null }),
  });
  assert.equal(cleared.status, 200);
  const clearedPipe = await (await fetch(`${ctx.base}/pipeline`, { headers: { Cookie: ctx.cookie } })).json();
  const restored = clearedPipe.runs[0].billboard.slots.find((slot) => slot.slot === "glm");
  assert.equal(restored.model, "GLM-5.4", "unsetting a billboard override restores the preset label");
});

test("/models does not cache an empty discovery result, so the next request retries", async (t) => {
  let calls = 0;
  const ctx = await withCookie(t, {
    discoverModels: async () => {
      calls += 1;
      if (calls === 1) return { workers: [], auditors: [], agents: [] };
      return {
        generatedAt: 2000,
        workers: [{
          key: "deepseek::alibaba",
          agent: "deepseek",
          alibaba: true,
          efforts: ["low", "high"],
          label: "DeepSeek Alibaba",
          override: { agent: "deepseek", alibaba: true },
        }],
        auditors: [],
        agents: [{ agent: "deepseek", source: "configured", fallback: false, count: 1 }],
      };
    },
  });

  const first = await fetch(`${ctx.base}/models`, { headers: { Cookie: ctx.cookie } });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { workers: [], auditors: [], agents: [] });
  assert.equal(calls, 1);

  const second = await fetch(`${ctx.base}/models`, { headers: { Cookie: ctx.cookie } });
  assert.equal(second.status, 200);
  const secondData = await second.json();
  assert.equal(calls, 2, "an empty catalog is not cached");
  assert.equal(secondData.workers.length, 1);
});

test("/plugins caches app lists for five minutes, refreshes on request and reads hub plugins fresh", async (t) => {
  let reads = 0;
  const apps = [{
    id: "claude",
    title: "Claude Code",
    plugins: [{
      id: "alpha@market", title: "Alpha", description: "Alpha.", version: "1.0.0",
      state: "on", parts: ["1 skill"], source: "market", problem: "",
    }],
    error: "",
  }];
  const ctx = await withCookie(t, {
    readAppPlugins: async () => {
      reads += 1;
      return apps;
    },
  });
  const post = await fetch(`${ctx.base}/plugins`, { method: "POST", headers: { Cookie: ctx.cookie } });
  assert.equal(post.status, 403);

  const first = await fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(reads, 1);
  assert.equal(firstBody.readAt, ctx.now());
  assert.deepEqual(firstBody.apps, apps);
  assert.deepEqual(firstBody.hub, []);

  const cached = await fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } });
  assert.equal((await cached.json()).readAt, firstBody.readAt);
  assert.equal(reads, 1);
  ctx.advance(4 * 60 * 1000);
  await fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } });
  assert.equal(reads, 1, "still inside the five minutes");

  const refreshed = await fetch(`${ctx.base}/plugins?refresh=1`, { headers: { Cookie: ctx.cookie } });
  const refreshedBody = await refreshed.json();
  assert.equal(reads, 2);
  assert.equal(refreshedBody.readAt, ctx.now());
  assert.notEqual(refreshedBody.readAt, firstBody.readAt);

  const source = join(ctx.root, "hub-plugin");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "plugin.json"), JSON.stringify({
    version: 1, id: "example-plugin", title: "Example Plugin", description: "From disk.",
  }));
  await addPlugin(ctx.stateDir, source);
  await enablePlugin(ctx.stateDir, "example-plugin");
  const withHub = await fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } });
  const withHubBody = await withHub.json();
  assert.equal(reads, 2, "reading hub plugins does not refresh the apps");
  assert.deepEqual(withHubBody.hub.map((plugin) => [
    plugin.id, plugin.state, plugin.title, plugin.description,
  ]), [["example-plugin", "on", "Example Plugin", "From disk."]]);

  ctx.advance(5 * 60 * 1000);
  await fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } });
  assert.equal(reads, 3, "the apps are read again after five minutes");
});

test("/plugins shares one reading between requests that arrive together", async (t) => {
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = await withCookie(t, {
    readAppPlugins: async () => {
      reads += 1;
      await gate;
      return [{ id: "codex", title: "OpenAI Codex", plugins: [], error: "" }];
    },
  });
  const requests = [
    fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } }),
    fetch(`${ctx.base}/plugins`, { headers: { Cookie: ctx.cookie } }),
    fetch(`${ctx.base}/plugins?refresh=1`, { headers: { Cookie: ctx.cookie } }),
  ];
  await waitFor(() => reads === 1);
  await delay(50);
  assert.equal(reads, 1, "waiting requests share the reading that is already running");
  release();
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((response) => response.status), [200, 200, 200]);
  const bodies = await Promise.all(responses.map((response) => response.json()));
  assert.equal(reads, 1);
  assert.equal(new Set(bodies.map((body) => body.readAt)).size, 1);
  assert.ok(bodies.every((body) => body.apps.length === 1 && body.apps[0].id === "codex"));
});

test("launch update check broadcasts on the stream, shows in hello, caches, and refresh re-runs", async (t) => {
  let checks = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = await withCookie(t, {
    checkUpdateOnLaunch: true,
    checkUpdate: async ({ force }) => {
      checks += 1;
      if (checks === 1) await gate;
      return {
        checkedAt: 1000 + checks,
        currentVersion: "9.9.9",
        latestVersion: "10.0.0",
        latestTag: "v10.0.0",
        available: true,
        packaged: true,
        releaseUrl: "https://example.test/release",
        message: "Update available.",
        warning: null,
        forced: force,
      };
    },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  const hello = await stream.waitFor((line) => line.type === "hello");
  assert.equal(hello.type, "hello");
  assert.equal(Object.hasOwn(hello, "update"), false, "hello has no update before the check finishes");
  assert.equal(checks, 1, "the launch check started on listen");

  release();
  const updateLine = await stream.waitFor((line) => line.type === "update");
  assert.equal(updateLine.update.available, true);
  assert.equal(updateLine.update.latestTag, "v10.0.0");
  assert.equal(updateLine.update.forced, false);

  const second = openStream(t, ctx.port, ctx.cookie);
  const secondHello = await second.waitFor((line) => line.type === "hello");
  assert.equal(secondHello.update.latestVersion, "10.0.0");
  assert.equal(secondHello.update.available, true);

  const cached = await fetch(`${ctx.base}/update`, { headers: { Cookie: ctx.cookie } });
  assert.equal(cached.status, 200);
  assert.equal((await cached.json()).latestVersion, "10.0.0");
  assert.equal(checks, 1, "GET /update returns the cached result");

  const refreshed = await fetch(`${ctx.base}/update?refresh=1`, { headers: { Cookie: ctx.cookie } });
  assert.equal(refreshed.status, 200);
  const refreshedBody = await refreshed.json();
  assert.equal(checks, 2, "refresh=1 re-runs checkUpdate");
  assert.equal(refreshedBody.forced, true);
  assert.equal(refreshedBody.latestVersion, "10.0.0");
});

test("GET /update reports checkUpdate failures and non-object results as a 200 warning", async (t) => {
  let calls = 0;
  const throwing = await withCookie(t, {
    checkUpdate: async () => { calls += 1; throw new Error("network down"); },
  });
  const failed = await fetch(`${throwing.base}/update`, { headers: { Cookie: throwing.cookie } });
  assert.equal(failed.status, 200);
  const failedBody = await failed.json();
  assert.equal(failedBody.warning, "Could not check for updates.");
  assert.equal(failedBody.message, "Up to date");
  assert.equal(failedBody.available, false);
  assert.equal(failedBody.currentVersion, "9.9.9");
  assert.equal(calls, 1);

  let oddCalls = 0;
  const odd = await withCookie(t, {
    checkUpdate: async () => { oddCalls += 1; return "not an object"; },
  });
  const oddResponse = await fetch(`${odd.base}/update`, { headers: { Cookie: odd.cookie } });
  assert.equal(oddResponse.status, 200);
  const oddBody = await oddResponse.json();
  assert.equal(oddBody.warning, "Could not check for updates.");
  assert.equal(oddBody.available, false);
  assert.equal(oddCalls, 1);

  const missing = await withCookie(t);
  const unavailable = await fetch(`${missing.base}/update`, { headers: { Cookie: missing.cookie } });
  assert.equal(unavailable.status, 200);
  assert.deepEqual(await unavailable.json(), {
    checkedAt: null,
    currentVersion: "9.9.9",
    latestVersion: null,
    latestTag: null,
    available: false,
    packaged: false,
    releaseUrl: null,
    message: "Update checks are unavailable.",
    warning: null,
  });
});

test("POST /manager opens the manager for the page only and reports when it could not", async (t) => {
  const post = (ctx, headers) => fetch(`${ctx.base}/manager`, { method: "POST", headers });
  const without = await withCookie(t);
  assert.equal((await post(without, pageHeaders(without))).status, 501);

  let calls = 0;
  let answer = () => true;
  const ctx = await withCookie(t, { onManager: async () => { calls += 1; return answer(); } });
  assert.equal((await post(ctx, { Origin: ctx.base })).status, 403, "no cookie");
  assert.equal((await post(ctx, pageHeaders(ctx, { Origin: "http://evil.example" }))).status, 403);
  assert.equal((await fetch(`${ctx.base}/manager`, { headers: pageHeaders(ctx) })).status, 403, "reading opens nothing");
  assert.equal(calls, 0);

  const opened = await post(ctx, pageHeaders(ctx));
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { ok: true });
  assert.equal(calls, 1);
  for (const failure of [() => false, () => { throw new Error("C:\\private\\path"); }]) {
    answer = failure;
    const failed = await post(ctx, pageHeaders(ctx));
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { ok: false, error: "Could not open the manager. Run agent-hub gui." });
  }
});

test("POST /client-update updates one known agent app at a time, for this page only", async (t) => {
  const post = (ctx, body, headers = pageHeaders(ctx)) => fetch(`${ctx.base}/client-update`, {
    method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const without = await withCookie(t);
  assert.equal((await post(without, { id: "claude" })).status, 501);

  const asked = [];
  let answer = async () => ({ ok: true, message: "Claude Code is up to date." });
  const ctx = await withCookie(t, { onClientUpdate: (id) => { asked.push(id); return answer(); } });
  assert.equal((await post(ctx, { id: "claude" }, { Origin: ctx.base })).status, 403, "no cookie");
  assert.equal((await post(ctx, { id: "claude" }, pageHeaders(ctx, { Origin: "http://evil.example" }))).status, 403);
  assert.equal((await fetch(`${ctx.base}/client-update`, { headers: pageHeaders(ctx) })).status, 403);
  for (const body of ["", "{", "null", {}, { id: 1 }, { id: "constructor" }, { id: "claude --force" }]) {
    assert.equal((await post(ctx, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(asked, []);

  assert.deepEqual(await (await post(ctx, { id: "claude" })).json(), { ok: true, message: "Claude Code is up to date." });
  answer = async () => ({ ok: false, message: "npm failed." });
  assert.deepEqual(await (await post(ctx, { id: "codex" })).json(), { ok: false, error: "npm failed." });

  let finish;
  answer = () => new Promise((resolve) => { finish = resolve; });
  const running = post(ctx, { id: "codex" });
  while (asked.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await post(ctx, { id: "claude" })).status, 409);
  finish({ ok: true, message: "Updated." });
  assert.equal((await running).status, 200);
  assert.deepEqual(asked, ["claude", "codex", "codex"]);
});

test("POST /restart needs cookie and origin, rejects concurrency, and reports 501/500/409/200", async (t) => {
  const noHandler = await withCookie(t);
  const missing = await fetch(`${noHandler.base}/restart`, {
    method: "POST", headers: pageHeaders(noHandler), body: "{}",
  });
  assert.equal(missing.status, 501);
  assert.deepEqual(await missing.json(), { ok: false, error: "Restart is not available." });

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let restarts = 0;
  const ctx = await withCookie(t, {
    onRestart: async () => {
      restarts += 1;
      await gate;
      return true;
    },
  });
  assert.equal((await fetch(`${ctx.base}/restart`, {
    method: "POST", headers: { Origin: ctx.base, "Content-Type": "application/json" }, body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${ctx.base}/restart`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `ah_view=${ctx.hubWindow.hubToken}`, Origin: ctx.base },
    body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${ctx.base}/restart`, {
    method: "POST", headers: pageHeaders(ctx, { Origin: "http://evil.example" }), body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${ctx.base}/restart`, {
    method: "POST", headers: pageHeaders(ctx), body: "not json",
  })).status, 400);
  assert.equal((await fetch(`${ctx.base}/restart`, {
    method: "POST", headers: pageHeaders(ctx), body: "[]",
  })).status, 400);
  assert.equal(restarts, 0);

  const first = fetch(`${ctx.base}/restart`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  await waitFor(() => restarts === 1, 2000, "the restart handler to start");
  for (const reason of ["harnesses", "quiet", "window-closed"]) {
    assert.equal(ctx.hubWindow.canEnd(reason), false, `${reason} never ends a window that is being replaced`);
  }
  const second = await fetch(`${ctx.base}/restart`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { ok: false, error: "A restart or update is already in progress." });
  release();
  const okResponse = await first;
  assert.equal(okResponse.status, 200);
  assert.deepEqual(await okResponse.json(), { ok: true, restarting: true });
  assert.equal(restarts, 1);

  let attempts = 0;
  const retry = await withCookie(t, {
    onRestart: async () => { attempts += 1; return attempts > 1; },
  });
  const failed = await fetch(`${retry.base}/restart`, { method: "POST", headers: pageHeaders(retry), body: "{}" });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { ok: false, error: "Could not restart Harness Hub." });
  const retried = await fetch(`${retry.base}/restart`, { method: "POST", headers: pageHeaders(retry), body: "{}" });
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { ok: true, restarting: true });
  assert.equal(attempts, 2);
});

test("POST /update needs cookie and origin, rejects concurrency, and reports 501/500/409/200", async (t) => {
  const noHandler = await withCookie(t);
  const missing = await fetch(`${noHandler.base}/update`, {
    method: "POST", headers: pageHeaders(noHandler), body: "{}",
  });
  assert.equal(missing.status, 501);
  assert.deepEqual(await missing.json(), { ok: false, error: "Updates are not available." });

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let updates = 0;
  const ctx = await withCookie(t, {
    onUpdate: async () => {
      updates += 1;
      if (updates === 1) return { ok: false };
      if (updates === 2) throw new Error("Download failed.");
      await gate;
      return { ok: true, restarting: true };
    },
  });
  assert.equal((await fetch(`${ctx.base}/update`, {
    method: "POST", headers: { Origin: ctx.base, "Content-Type": "application/json" }, body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${ctx.base}/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `ah_view=${ctx.hubWindow.hubToken}`, Origin: ctx.base },
    body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${ctx.base}/update`, {
    method: "POST", headers: pageHeaders(ctx, { Origin: "http://evil.example" }), body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${ctx.base}/update`, {
    method: "POST", headers: pageHeaders(ctx), body: "not json",
  })).status, 400);
  assert.equal((await fetch(`${ctx.base}/update`, {
    method: "POST", headers: pageHeaders(ctx), body: "[]",
  })).status, 400);
  assert.equal(updates, 0);

  const fallback = await fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  assert.equal(fallback.status, 500);
  assert.deepEqual(await fallback.json(), { ok: false, error: "Update failed." });
  const thrown = await fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  assert.equal(thrown.status, 500);
  assert.deepEqual(await thrown.json(), { ok: false, error: "Download failed." });
  assert.equal(updates, 2, "a failed update allows a retry");

  const first = fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  await waitFor(() => updates === 3, 2000, "the update handler to start");
  const second = await fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { ok: false, error: "An update or restart is already in progress." });
  release();
  const okResponse = await first;
  assert.equal(okResponse.status, 200);
  assert.deepEqual(await okResponse.json(), { ok: true, restarting: true });
  assert.equal(updates, 3);
});

test("POST /update broadcasts progress, sends it in hello mid-update, and rejects a concurrent update", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let onProgress;
  let updates = 0;
  const ctx = await withCookie(t, {
    onUpdate: async (report) => {
      updates += 1;
      onProgress = report;
      report({ stage: "Downloading Agent Hub 1.2.0…", percent: 42.6 });
      await gate;
      return { ok: true, restarting: false };
    },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  const from = stream.lines.length;
  const first = fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  await waitFor(() => updates === 1, 2000, "the update to start");
  assert.deepEqual(
    await stream.waitFor((line) => line.type === "updateProgress" && line.progress?.stage === "Starting update…"),
    { type: "updateProgress", progress: { stage: "Starting update…", percent: 5 } },
  );
  assert.deepEqual(
    await stream.waitFor((line) => line.type === "updateProgress" && line.progress?.stage === "Downloading Agent Hub 1.2.0…"),
    { type: "updateProgress", progress: { stage: "Downloading Agent Hub 1.2.0…", percent: 43 } },
  );

  const mid = openStream(t, ctx.port, ctx.cookie);
  const midHello = await mid.waitFor((line) => line.type === "hello");
  assert.deepEqual(midHello.updateProgress, { stage: "Downloading Agent Hub 1.2.0…", percent: 43 });

  const second = await fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { ok: false, error: "An update or restart is already in progress." });

  release();
  const response = await first;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, restarting: false });
  await waitFor(
    () => stream.lines.slice(from).some((line) => line.type === "updateProgress" && line.progress === null),
    2000,
    "progress cleared",
  );

  onProgress({ stage: "Late after finish", percent: 99 });
  ctx.hubWindow.setAgentApps("after-late-resolve");
  await stream.waitFor((line) => line.type === "agentApps" && line.text === "after-late-resolve");
  assert.equal(
    stream.lines.some((line) => line.type === "updateProgress" && line.progress?.stage === "Late after finish"),
    false,
  );
  const later = openStream(t, ctx.port, ctx.cookie);
  const laterHello = await later.waitFor((line) => line.type === "hello");
  assert.equal(Object.hasOwn(laterHello, "updateProgress"), false);
});

test("POST /update clears progress on failure and ignores late progress callbacks", async (t) => {
  const callbacks = [];
  let calls = 0;
  const ctx = await withCookie(t, {
    onUpdate: async (report) => {
      calls += 1;
      callbacks.push(report);
      report({ stage: `Working ${calls}`, percent: 30 });
      if (calls === 1) return { ok: false, error: "Download failed." };
      throw new Error("Download failed.");
    },
  });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  for (const label of ["returned failure", "thrown failure"]) {
    const from = stream.lines.length;
    const response = await fetch(`${ctx.base}/update`, { method: "POST", headers: pageHeaders(ctx), body: "{}" });
    assert.equal(response.status, 500, label);
    assert.deepEqual(await response.json(), { ok: false, error: "Download failed." }, label);
    await waitFor(
      () => stream.lines.slice(from).some((line) =>
        line.type === "updateProgress" && line.progress?.stage === `Working ${calls}` && line.progress?.percent === 30),
      2000,
      `${label} progress`,
    );
    await waitFor(
      () => stream.lines.slice(from).some((line) => line.type === "updateProgress" && line.progress === null),
      2000,
      `${label} progress clear`,
    );
  }
  for (const [index, callback] of callbacks.entries()) callback({ stage: `Late after failure ${index}`, percent: 90 });
  ctx.hubWindow.setAgentApps("after-late-failure");
  await stream.waitFor((line) => line.type === "agentApps" && line.text === "after-late-failure");
  assert.equal(
    stream.lines.some((line) => line.type === "updateProgress" && line.progress?.stage?.startsWith("Late after failure")),
    false,
  );
  const later = openStream(t, ctx.port, ctx.cookie);
  const laterHello = await later.waitFor((line) => line.type === "hello");
  assert.equal(Object.hasOwn(laterHello, "updateProgress"), false);
});

test("processes event follows harnesses in the initial stream, updates on live activity, and reports discovery failures", async (t) => {
  const alive = new Set([100, 200, 300]);
  const ctx = await withCookie(t, { isAlive: (pid) => alive.has(pid), snapshotDebounceMs: 60_000 });
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "hello");
  const initialHarnesses = await stream.waitFor((line) => line.type === "harnesses");
  const initialProcesses = await stream.waitFor((line) => line.type === "processes");
  assert.deepEqual(initialHarnesses, { type: "harnesses", open: null });
  assert.deepEqual(initialProcesses, { type: "processes", state: "loading", processes: [] });
  assert.ok(stream.lines.indexOf(initialHarnesses) < stream.lines.indexOf(initialProcesses),
    "the initial processes event comes after harnesses");

  ctx.hubWindow.setAgentApps("Looking for updates…");
  ctx.hubWindow.setAgentApps("Looking for updates…");
  ctx.hubWindow.setAgentApps("Last check: done.");
  await stream.waitFor((line) => line.type === "agentApps" && line.text === "Last check: done.");
  assert.deepEqual(stream.lines.filter((line) => line.type === "agentApps").map((line) => line.text),
    ["", "Looking for updates…", "Last check: done."], "sent on connecting and when it changes");
  const later = openStream(t, ctx.port, ctx.cookie);
  assert.deepEqual(await later.waitFor((line) => line.type === "agentApps"), { type: "agentApps", text: "Last check: done." });

  assert.equal((await report(ctx, {
    harness: "claude", id: "s1", event: "prompt", pid: 100, prompt: "SECRET PROMPT", at: 1_000_000,
  })).status, 200);
  ctx.hubWindow.setProcesses([
    { pid: 100, name: "claude", path: "C:\\private\\claude.exe", window: false, commandLine: "claude --token SECRET" },
    { pid: 200, name: "claude", path: "C:\\private\\claude.exe", window: false },
    { pid: 300, name: "ollama", path: "C:\\ollama\\ollama.exe", window: false },
  ]);
  const ready = await stream.waitFor((line) => line.type === "processes" && line.state === "ready" && line.processes.length === 3);
  const p100 = ready.processes.find((entry) => entry.pid === 100);
  const p200 = ready.processes.find((entry) => entry.pid === 200);
  const p300 = ready.processes.find((entry) => entry.pid === 300);
  assert.deepEqual([p100.source, p100.status, p100.description], ["mcp", "working", "Working · connected to Hub"]);
  assert.deepEqual([p200.source, p200.status, p200.description], ["foreign", "unknown", "Running externally · activity unavailable"]);
  assert.deepEqual([p300.source, p300.harness, p300.name], ["foreign", "ollama", "Ollama"]);
  const readyText = JSON.stringify(ready);
  for (const secret of ["SECRET", "private", "commandLine", "claude.exe", "path"]) {
    assert.equal(readyText.includes(secret), false, secret);
  }

  assert.equal((await feed(ctx, [{
    id: "c1", reset: true, doing: "building the engine",
    info: { origin: { harness: "claude", id: "s1", pid: 100 }, caller: "claude", prompt: "SECRET CALL", started: 1_000_000 },
    items: [{ key: "k1", kind: "text", text: "SECRET TRANSCRIPT" }],
  }])).status, 200);
  const active = await stream.waitFor((line) =>
    line.type === "processes" && line.processes?.some((entry) => entry.pid === 100 && entry.description.includes("building the engine")));
  assert.equal(active.processes.find((entry) => entry.pid === 100).description, "Working · building the engine · 1 helper");
  assert.equal(JSON.stringify(active).includes("SECRET"), false);

  assert.equal((await feed(ctx, [{ id: "c1", end: { status: "done", at: 1_000_100 } }])).status, 200);
  await stream.waitFor((line) =>
    line.type === "processes" && line.processes?.some((entry) => entry.pid === 100 && entry.description === "Working · connected to Hub"));
  assert.equal((await report(ctx, { harness: "claude", id: "s1", event: "stop", pid: 100, at: 1_000_200 })).status, 200);
  await stream.waitFor((line) =>
    line.type === "processes" && line.processes?.some((entry) => entry.pid === 100 && entry.status === "idle"));
  assert.equal(ctx.hubWindow.processes().processes.find((entry) => entry.pid === 100).description, "Idle · connected to Hub");

  ctx.hubWindow.setProcesses(null);
  await stream.waitFor((line) => line.type === "processes" && line.state === "unavailable" && line.processes.length === 0);
  assert.deepEqual(ctx.hubWindow.processes(), { state: "unavailable", processes: [] });

  alive.clear();
  ctx.hubWindow.check();
  ctx.hubWindow.setProcesses([]);
  await stream.waitFor((line) => line.type === "processes" && line.state === "empty" && line.processes.length === 0);
  ctx.hubWindow.setProcesses([{ pid: 300, name: "ollama", path: "C:\\ollama\\ollama.exe", window: false }]);
  const back = await stream.waitFor((line) => line.type === "processes" && line.state === "ready" && line.processes.length === 1);
  assert.equal(back.processes[0].harness, "ollama");
  assert.equal(back.processes[0].source, "foreign");
});

test("an open app keeps its closed chats until the app closes, and a helper's process names its call", async (t) => {
  const alive = new Set([10, 12, 60]);
  const ctx = await withCookie(t, { isAlive: (pid) => alive.has(pid), snapshotDebounceMs: 60_000 });
  const stream = openStream(t, ctx.port, ctx.cookie);
  const app = { pid: 10, parents: [1], name: "Claude", path: "C:\\Program Files\\WindowsApps\\Claude_1.0_x64__pz\\app\\Claude.exe", window: true };
  const own = { pid: 12, parents: [10, 1], name: "claude", path: "C:\\claude-code\\claude.exe", window: false };
  const helper = { pid: 60, parents: [12, 10, 1], name: "agy", path: "C:\\agy\\agy.exe", window: false };
  const links = () => ctx.hubWindow.processes().processes.map((entry) => [entry.pid, entry.chats, entry.calls]);

  assert.equal((await report(ctx, { harness: "claude", id: "s1", event: "prompt", pid: 12, at: 1_000_000 })).status, 200);
  assert.equal((await feed(ctx, [{
    id: "c1", reset: true, info: { origin: { harness: "claude", id: "s1", pid: 12 }, agent: "antigravity", started: 1_000_000 },
  }], { pid: 12 })).status, 200);
  assert.equal((await feed(ctx, [{ id: "c1", info: { origin: { harness: "claude", id: "s1", pid: 12 }, agent: "antigravity", started: 1_000_000, pid: 60 } }], { pid: 12 })).status, 200);
  ctx.hubWindow.setProcesses([app, own, helper]);
  assert.deepEqual(links(), [[12, ["claude:s1"], undefined], [60, undefined, ["c1"]]]);
  const shown = await stream.waitFor((line) => line.type === "change" && line.change.id === "c1");
  assert.equal("pid" in shown.change.info, false, "the page gets links, not the pid of a call");

  assert.equal((await feed(ctx, [{ id: "c1", end: { status: "done", at: 1_000_100 } }], { pid: 12 })).status, 200);
  alive.delete(12);
  ctx.hubWindow.check();
  ctx.hubWindow.setProcesses([app]);
  assert.deepEqual(links(), [[10, ["claude:s1"], undefined]], "the chat's own program ended, its app did not");

  ctx.hubWindow.setProcesses([]);
  ctx.hubWindow.setProcesses([app]);
  assert.deepEqual(links(), [[10, undefined, undefined]], "another app that gets the same pid later has no part in the chat");
});

test("a closed app's pid taken by another program drops its closed chats in the next process list", async (t) => {
  const alive = new Set([10, 12]);
  const ctx = await withCookie(t, { isAlive: (pid) => alive.has(pid), snapshotDebounceMs: 60_000 });
  const app = { pid: 10, parents: [1], name: "Claude", path: "C:\\Program Files\\WindowsApps\\Claude_1.0_x64__pz\\app\\Claude.exe", window: true };
  const own = { pid: 12, parents: [10, 1], name: "claude", path: "C:\\claude-code\\claude.exe", window: false };
  const codex = { pid: 10, parents: [1], name: "codex", path: "C:\\codex\\codex.exe", window: false };

  assert.equal((await report(ctx, { harness: "claude", id: "s1", event: "prompt", pid: 12, at: 1_000_000 })).status, 200);
  ctx.hubWindow.setProcesses([app, own]);
  alive.delete(12);
  ctx.hubWindow.check();
  ctx.hubWindow.setProcesses([codex]);
  const record = ctx.hubWindow.processes().processes.find((entry) => entry.pid === 10);
  assert.ok(record, "the other program gets a card of its own");
  assert.equal("chats" in record, false);
  assert.notEqual(record.source, "mcp");
});

test("restart restores sanitized sessions and process inventory, reconciles live data, and expires stale snapshots", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "harness-restart-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const files = makeFiles(root);
  const clock = { t: 1_000_000 };
  const alive = new Set([100, 200, 300, process.pid]);
  const booted = [];
  const boot = async () => {
    const hubWindow = createWindowServer({
      pageDir: files.pageDir,
      hubRoot: files.hubRoot,
      stateDir,
      platform: "win32",
      now: () => clock.t,
      checkMs: 0,
      pingMs: 0,
      probeMs: 0,
      sleepJumpMs: 1_000_000_000,
      isAlive: (pid) => alive.has(pid),
      snapshotDebounceMs: 60_000,
    });
    const address = await hubWindow.listen();
    const base = `http://127.0.0.1:${address.port}`;
    const ctx = {
      root, stateDir, pageDir: files.pageDir, hubRoot: files.hubRoot, hubWindow,
      port: address.port, base, host: `127.0.0.1:${address.port}`,
    };
    const code = hubWindow.armOpen();
    const response = await fetch(`${base}/open`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
      body: new URLSearchParams({ code }).toString(),
    });
    assert.equal(response.status, 200);
    ctx.cookie = response.headers.get("set-cookie").split(";")[0];
    booted.push(hubWindow);
    return ctx;
  };
  t.after(async () => {
    for (const hubWindow of booted) {
      try { await hubWindow.close(); } catch { /* already closed */ }
    }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* handle closing */ }
  });

  const a = await boot();
  await report(a, {
    harness: "claude", id: "s1", event: "prompt", pid: 100, prompt: "SECRET PROMPT",
    transcript: "C:\\private\\s1.jsonl", folder: "C:\\work\\alpha", at: 999_000,
  });
  await report(a, {
    harness: "codex", id: "s2", event: "prompt", pid: 200, prompt: "SECRET CODEX",
    folder: "C:\\work\\beta", at: 998_000,
  });
  await report(a, { harness: "codex", id: "s2", event: "stop", pid: 200, at: 999_500 });
  await report(a, { harness: "claude", id: "dead", event: "prompt", pid: 999, at: 999_000 });
  assert.equal((await feed(a, [
    {
      id: "c1", reset: true, doing: "building the engine",
      info: { origin: { harness: "claude", id: "s1", pid: 100 }, caller: "claude", prompt: "SECRET CALL", started: 999_000 },
      items: [{ key: "k1", kind: "text", text: "SECRET TRANSCRIPT" }],
    },
    {
      id: "c2", reset: true, doing: "writing tests",
      info: { origin: { harness: "codex", id: "s2", pid: 200 }, started: 999_000 },
    },
  ])).status, 200);
  assert.equal((await feed(a, [{ id: "c2", end: { status: "done", at: 999_600 } }])).status, 200);
  a.hubWindow.setProcesses([
    { pid: 100, name: "claude", path: "C:\\secret\\claude.exe", window: false, commandLine: "claude --token SECRET" },
    { pid: 200, name: "codex", path: "C:\\secret\\codex.exe", window: false },
    { pid: 300, name: "ollama", path: "C:\\ollama\\ollama.exe", window: false },
  ]);
  a.hubWindow.check();
  assert.equal(a.hubWindow.flushSnapshot(), true);
  const file = snapshotPath(stateDir);
  assert.equal(file, join(stateDir, "run", "harness-hub", "snapshot.json"));
  assert.equal(existsSync(file), true);
  const rawText = readFileSync(file, "utf8");
  for (const secret of ["SECRET", "private", "transcript", "commandLine", "prompt", "claude.exe", "C:"]) {
    assert.equal(rawText.includes(secret), false, secret);
  }
  const saved = JSON.parse(rawText);
  assert.equal(saved.v, 1);
  assert.equal(saved.savedAt, 1_000_000);
  assert.deepEqual(saved.sessions.map((entry) => entry.key).sort(), ["claude:s1", "codex:s2"]);
  assert.deepEqual(saved.processes.map((entry) => entry.pid).sort((x, y) => x - y), [100, 200, 300]);
  const savedByPid = new Map(saved.processes.map((entry) => [entry.pid, entry]));
  assert.equal(savedByPid.get(100).source, "mcp");
  assert.equal(savedByPid.get(100).description, "Working · connected to Hub");
  assert.equal(rawText.includes("building the engine"), false, "live activity text stays out of snapshots");
  assert.equal(savedByPid.get(200).source, "mcp");
  assert.equal(savedByPid.get(300).source, "foreign");

  await a.hubWindow.close();
  clock.t += 1000;
  const b = await boot();
  const streamB = openStream(t, b.port, b.cookie);
  await streamB.waitFor((line) => line.type === "synced");
  const restoredProcesses = streamB.lines.find((line) => line.type === "processes");
  assert.equal(restoredProcesses.state, "loading");
  assert.deepEqual(restoredProcesses.processes.map((entry) => entry.pid).sort((x, y) => x - y), [100, 200, 300]);
  assert.equal(restoredProcesses.processes.find((entry) => entry.pid === 100).source, "mcp");
  assert.equal(restoredProcesses.processes.find((entry) => entry.pid === 300).source, "foreign");
  const restoredSessions = streamB.lines.filter((line) => line.type === "session").map((line) => line.session);
  assert.deepEqual(restoredSessions.map((entry) => entry.key).sort(), ["claude:s1", "codex:s2"]);
  for (const entry of restoredSessions) {
    assert.equal(entry.prompt, null);
    assert.equal(Object.hasOwn(entry, "transcript"), false);
  }

  // The live OS list replaces stale cached process entries and never duplicates a connected pid.
  alive.delete(200);
  b.hubWindow.setProcesses([
    { pid: 100, name: "claude", path: "C:\\x\\claude.exe", window: false },
    { pid: 400, name: "claude", path: "C:\\x\\claude.exe", window: false },
    { pid: 300, name: "ollama", path: "C:\\x\\ollama.exe", window: false },
  ]);
  const live = await streamB.waitFor((line) => line.type === "processes" && line.state === "ready" && line.processes.length === 3);
  assert.deepEqual(live.processes.map((entry) => entry.pid), [100, 400, 300]);
  assert.equal(live.processes.find((entry) => entry.pid === 100).source, "mcp");
  assert.equal(live.processes.filter((entry) => entry.pid === 100).length, 1);
  assert.equal(live.processes.find((entry) => entry.pid === 400).source, "foreign");
  assert.equal(live.processes.find((entry) => entry.pid === 400).harness, "claude");

  // Incoming hook reports update restored sessions in place instead of creating duplicates.
  await report(b, { harness: "claude", id: "s1", event: "active", pid: 100, model: "claude-opus", at: clock.t });
  await report(b, { harness: "codex", id: "s2", event: "prompt", pid: 200, prompt: "SECRET AGAIN", at: clock.t });
  const afterReports = b.hubWindow.sessions();
  assert.equal(afterReports.filter((entry) => entry.key === "claude:s1").length, 1);
  assert.equal(afterReports.filter((entry) => entry.key === "codex:s2").length, 1);
  assert.equal(afterReports.find((entry) => entry.key === "claude:s1").model, "claude-opus");
  assert.equal(afterReports.find((entry) => entry.key === "codex:s2").turn, 2);
  await feed(b, [{
    id: "c9", reset: true, doing: "planning",
    info: { origin: { harness: "claude", id: "s1", pid: 100 }, started: clock.t },
  }]);
  const planned = await streamB.waitFor((line) =>
    line.type === "processes" && line.processes?.some((entry) => entry.pid === 100 && entry.description.includes("planning")));
  assert.equal(planned.processes.find((entry) => entry.pid === 100).description, "Working · planning · 1 helper");
  assert.equal(b.hubWindow.sessions().filter((entry) => entry.key === "claude:s1").length, 1);

  // A quiet window saves what still runs, even when nothing changed for longer than the lifetime.
  alive.add(400);
  clock.t += 31 * 60 * 1000;
  assert.equal(b.hubWindow.flushSnapshot(), true);
  await b.hubWindow.close();
  clock.t += 1000;
  const quiet = await boot();
  const streamQuiet = openStream(t, quiet.port, quiet.cookie);
  await streamQuiet.waitFor((line) => line.type === "synced");
  const quietProcesses = streamQuiet.lines.find((line) => line.type === "processes").processes;
  assert.deepEqual(quietProcesses.map((entry) => entry.pid).sort((x, y) => x - y), [100, 300, 400]);
  assert.equal(quietProcesses.find((entry) => entry.pid === 100).source, "mcp");
  assert.deepEqual(quiet.hubWindow.sessions().map((entry) => entry.key), ["claude:s1"], "the chat whose program ended is gone");
  assert.equal(quiet.hubWindow.flushSnapshot(), true);
  await quiet.hubWindow.close();

  // A snapshot older than its short lifetime is ignored on the next start.
  clock.t += 30 * 60 * 1000 + 1000;
  const c = await boot();
  const streamC = openStream(t, c.port, c.cookie);
  await streamC.waitFor((line) => line.type === "synced");
  assert.deepEqual(streamC.lines.find((line) => line.type === "processes"), { type: "processes", state: "loading", processes: [] });
  assert.equal(streamC.lines.some((line) => line.type === "session"), false);
});

test("snapshot write failures never break the window and clearSnapshot prevents stale restoration", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "harness-snapshot-fail-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const files = makeFiles(root);
  const clock = { t: 1_000_000 };
  const alive = new Set([100]);
  const booted = [];
  const boot = async () => {
    const hubWindow = createWindowServer({
      pageDir: files.pageDir,
      hubRoot: files.hubRoot,
      stateDir,
      platform: "win32",
      now: () => clock.t,
      checkMs: 0,
      pingMs: 0,
      probeMs: 0,
      sleepJumpMs: 1_000_000_000,
      isAlive: (pid) => alive.has(pid),
      snapshotDebounceMs: 20,
    });
    const address = await hubWindow.listen();
    const base = `http://127.0.0.1:${address.port}`;
    const ctx = {
      root, stateDir, pageDir: files.pageDir, hubRoot: files.hubRoot, hubWindow,
      port: address.port, base, host: `127.0.0.1:${address.port}`,
    };
    const code = hubWindow.armOpen();
    const response = await fetch(`${base}/open`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
      body: new URLSearchParams({ code }).toString(),
    });
    assert.equal(response.status, 200);
    ctx.cookie = response.headers.get("set-cookie").split(";")[0];
    booted.push(hubWindow);
    return ctx;
  };
  t.after(async () => {
    for (const hubWindow of booted) {
      try { await hubWindow.close(); } catch { /* already closed */ }
    }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* handle closing */ }
  });

  // A directory where the snapshot file belongs makes both restore and writing fail harmlessly.
  const file = snapshotPath(stateDir);
  mkdirSync(file, { recursive: true });
  const ctx = await boot();
  assert.equal((await report(ctx, {
    harness: "claude", id: "s1", event: "prompt", pid: 100, prompt: "SECRET PROMPT", at: 1_000_000,
  })).status, 200);
  ctx.hubWindow.setProcesses([{ pid: 100, name: "claude", path: "C:\\tools\\claude.exe", window: false }]);
  assert.equal(ctx.hubWindow.flushSnapshot(), false);
  assert.equal(ctx.hubWindow.processes().state, "ready");
  const stream = openStream(t, ctx.port, ctx.cookie);
  await stream.waitFor((line) => line.type === "processes" && line.state === "ready");
  await stream.waitFor((line) => line.type === "session" && line.session.key === "claude:s1");

  rmSync(file, { recursive: true, force: true });
  assert.equal((await report(ctx, {
    harness: "claude", id: "s1", event: "active", pid: 100, at: 1_000_000,
  })).status, 200);
  await waitFor(() => existsSync(file), 2000, "the debounced snapshot file");
  const debounced = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(debounced.sessions[0].key, "claude:s1");
  assert.equal(JSON.stringify(debounced).includes("SECRET"), false);

  ctx.hubWindow.clearSnapshot();
  assert.equal(existsSync(file), false);
  await delay(80);
  assert.equal(existsSync(file), false, "a cancelled debounce timer does not resurrect a cleared snapshot");
  await ctx.hubWindow.close();
  clock.t += 1000;
  const second = await boot();
  const secondStream = openStream(t, second.port, second.cookie);
  await secondStream.waitFor((line) => line.type === "synced");
  assert.equal(secondStream.lines.some((line) => line.type === "session"), false);
  assert.deepEqual(secondStream.lines.find((line) => line.type === "processes"),
    { type: "processes", state: "loading", processes: [] });
});

test("/skills and /skills/text need the page cookie, list hub files and read one by key", async (t) => {
  const ctx = await withCookie(t);
  const folder = join(ctx.skillsRoot, "alpha");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "description.txt"), "Alpha skill.\n");
  writeFileSync(join(folder, "SKILL.md"), "# Alpha\n");

  assert.equal((await fetch(`${ctx.base}/skills`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/skills`, { method: "POST", headers: pageHeaders(ctx), body: "{}" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/skills/text?key=hub%2Falpha%2FSKILL.md`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/skills/text`, { method: "POST", headers: pageHeaders(ctx), body: "" })).status, 403);

  const listed = await fetch(`${ctx.base}/skills`, { headers: { Cookie: ctx.cookie } });
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.deepEqual(body.groups.map((group) => group.id), ["my", "hub"]);
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].key, "hub/alpha/SKILL.md");
  assert.equal(body.files[0].description, "Alpha skill.");
  assert.equal(body.files[0].canRemove, false);
  assert.equal(body.readAt, ctx.now());
  ctx.advance(250);
  const later = await (await fetch(`${ctx.base}/skills`, { headers: { Cookie: ctx.cookie } })).json();
  assert.equal(later.readAt, ctx.now());
  assert.deepEqual(later.uses, { since: 0, tools: {}, skills: {} }, "nothing counted yet");
  mkdirSync(join(ctx.stateDir, "local"), { recursive: true });
  writeFileSync(join(ctx.stateDir, "local", "use-counts.json"), JSON.stringify({
    version: 1, since: 900_000, tools: {},
    skills: { alpha: { chats: 2, helpers: 3, last: 990_000, days: {} } },
  }));
  const counted = await (await fetch(`${ctx.base}/skills`, { headers: { Cookie: ctx.cookie } })).json();
  assert.deepEqual(counted.uses, {
    since: 900_000, tools: {},
    skills: { alpha: { total: 5, chats: 2, helpers: 3, week: 0, month: 0, last: 990_000 } },
  });

  const key = encodeURIComponent("hub/alpha/SKILL.md");
  const textResponse = await fetch(`${ctx.base}/skills/text?key=${key}`, { headers: { Cookie: ctx.cookie } });
  assert.equal(textResponse.status, 200);
  const file = await textResponse.json();
  assert.equal(file.key, "hub/alpha/SKILL.md");
  assert.equal(file.text, "# Alpha\n");
  assert.equal(file.description, "Alpha skill.");
  assert.match(file.revision, /^[a-f0-9]{32}$/);

  for (const missing of ["hub/missing/SKILL.md", "hub/../x", ""]) {
    const response = await fetch(`${ctx.base}/skills/text?key=${encodeURIComponent(missing)}`, {
      headers: { Cookie: ctx.cookie },
    });
    assert.equal(response.status, 404, missing);
    assert.deepEqual(await response.json(), { error: "This skill is gone." });
  }
  const noKey = await fetch(`${ctx.base}/skills/text`, { headers: { Cookie: ctx.cookie } });
  assert.equal(noKey.status, 404);
  assert.deepEqual(await noKey.json(), { error: "This skill is gone." });
});

test("POST /skills/save and /skills/remove create, edit, refuse and remove own skills", async (t) => {
  const ctx = await withCookie(t);
  const body = {
    key: "", name: "release-notes", description: "Release notes.", text: "# Release notes\n\nFirst.\n", revision: "",
  };
  assert.equal((await postSkill(ctx, "/skills/save", body, { "Content-Type": "application/json", Origin: ctx.base })).status, 403, "no cookie");
  assert.equal((await postSkill(ctx, "/skills/save", body, pageHeaders(ctx, { Origin: "http://evil.example" }))).status, 403);
  assert.equal((await fetch(`${ctx.base}/skills/save`, { method: "GET", headers: pageHeaders(ctx) })).status, 403);
  assert.equal((await postSkill(ctx, "/skills/save", "{bad")).status, 400);
  assert.equal((await postSkill(ctx, "/skills/save", "[]")).status, 400);
  assert.equal((await postSkill(ctx, "/skills/save", { ...body, text: 5 })).status, 400);
  assert.equal((await postSkill(ctx, "/skills/save", { ...body, name: 7 })).status, 400);
  assert.equal((await postSkill(ctx, "/skills/save", { key: "", name: "x", description: 7, text: "x", revision: "" })).status, 400);
  assert.equal((await postSkill(ctx, "/skills/save", { key: "my/x/SKILL.md", name: "x", description: "d", text: "x" })).status, 400);

  const created = await postSkill(ctx, "/skills/save", body);
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.key, "my/release-notes/SKILL.md");
  assert.equal(created.json.skills.readAt, ctx.now());
  assert.deepEqual(created.json.skills.uses, { since: 0, tools: {}, skills: {} });
  assert.ok(created.json.skills.files.some((file) => file.key === "my/release-notes/SKILL.md"));

  const getText = async (key) => {
    const response = await fetch(`${ctx.base}/skills/text?key=${encodeURIComponent(key)}`, {
      headers: { Cookie: ctx.cookie },
    });
    return { status: response.status, json: await response.json() };
  };
  let file = (await getText("my/release-notes/SKILL.md")).json;
  assert.equal(file.text, "# Release notes\n\nFirst.\n");

  const edited = await postSkill(ctx, "/skills/save", {
    key: "my/release-notes/SKILL.md",
    name: "release-notes",
    description: "Better.",
    text: "# Release notes\n\nSecond.\n",
    revision: file.revision,
  });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.key, "my/release-notes/SKILL.md");
  assert.equal(
    edited.json.skills.files.find((entry) => entry.key === "my/release-notes/SKILL.md").description,
    "Better.",
  );
  file = (await getText("my/release-notes/SKILL.md")).json;
  assert.equal(file.text, "# Release notes\n\nSecond.\n");
  assert.equal(file.description, "Better.");

  const conflict = await postSkill(ctx, "/skills/save", {
    key: "my/release-notes/SKILL.md",
    name: "release-notes",
    description: "Old.",
    text: "# Old\n",
    revision: "0".repeat(32),
  });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, {
    ok: false, error: "This skill was changed somewhere else since you opened it. Open it again to see the new text.",
  });

  const refused = await postSkill(ctx, "/skills/save", body);
  assert.equal(refused.status, 400);
  assert.equal(refused.json.ok, false);
  assert.equal(typeof refused.json.error, "string");
  assert.ok(refused.json.error.length > 0);
  const invalid = await postSkill(ctx, "/skills/save", { ...body, name: "Bad", description: "d", text: "x" });
  assert.equal(invalid.status, 400);

  const removeConflict = await postSkill(ctx, "/skills/remove", {
    key: "my/release-notes/SKILL.md", revision: "0".repeat(32),
  });
  assert.equal(removeConflict.status, 409);
  assert.equal(
    removeConflict.json.error,
    "This skill was changed somewhere else since you opened it. Open it again to see the new text.",
  );

  const removed = await postSkill(ctx, "/skills/remove", {
    key: "my/release-notes/SKILL.md", revision: file.revision,
  });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.json.key, "my/release-notes/SKILL.md");
  assert.deepEqual(removed.json.skills.files, []);
  assert.equal((await getText("my/release-notes/SKILL.md")).status, 404);

  assert.equal(
    (await postSkill(ctx, "/skills/remove", { key: "x", revision: "r" }, { "Content-Type": "application/json", Origin: ctx.base })).status,
    403,
    "no cookie",
  );
  assert.equal(
    (await postSkill(ctx, "/skills/remove", { key: "x", revision: "r" }, pageHeaders(ctx, { Origin: "http://evil.example" }))).status,
    403,
  );
  assert.equal((await fetch(`${ctx.base}/skills/remove`, { method: "GET", headers: pageHeaders(ctx) })).status, 403);
  assert.equal((await postSkill(ctx, "/skills/remove", { key: "x" })).status, 400);
  assert.equal((await postSkill(ctx, "/skills/remove", "[]")).status, 400);
  assert.equal((await postSkill(ctx, "/skills/remove", { key: "my/missing/SKILL.md", revision: "r" })).status, 400);
});

test("/skills/save fits a full text with JSON escapes and refuses a body over its own limit", async (t) => {
  const ctx = await withCookie(t);
  const escaped = "\"".repeat(SKILL_TEXT_LIMIT);
  const saved = await postSkill(ctx, "/skills/save", {
    key: "", name: "quoted", description: "Quoted.", text: escaped, revision: "",
  });
  assert.equal(saved.status, 200, saved.text);
  const read = await fetch(
    `${ctx.base}/skills/text?key=${encodeURIComponent("my/quoted/SKILL.md")}`,
    { headers: { Cookie: ctx.cookie } },
  );
  assert.equal(read.status, 200);
  assert.equal((await read.json()).text.length, SKILL_TEXT_LIMIT);

  const oversized = await postSkill(ctx, "/skills/save", {
    key: "", name: "large", description: "Large.", text: "x".repeat(SKILLS_BODY_LIMIT), revision: "",
  });
  assert.equal(oversized.status, 413);
});

test("skill routes answer 410 when exiting and hide internal failures", async (t) => {
  const exiting = await withCookie(t);
  exiting.hubWindow.markExiting();
  const stopped = await postSkill(exiting, "/skills/save", {
    key: "", name: "x", description: "d", text: "x", revision: "",
  });
  assert.equal(stopped.status, 410);
  assert.deepEqual(stopped.json, { exiting: true });

  const broken = await withCookie(t);
  mkdirSync(join(broken.stateDir, "local"), { recursive: true });
  writeFileSync(join(broken.stateDir, "local", "plugins.json"), "{broken");
  const failed = await postSkill(broken, "/skills/save", {
    key: "", name: "x", description: "d", text: "x", revision: "",
  });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json, { ok: false, error: "The skill could not be saved." });
  assert.equal(failed.text.includes("Fix or remove"), false, "inner details stay out of the answer");
});

test("two skill saves at once are queued and both land", async (t) => {
  const ctx = await withCookie(t);
  const create = (name) => ({
    key: "", name, description: `${name} skill.`, text: `# ${name}\n`, revision: "",
  });
  const [first, second] = await Promise.all([
    postSkill(ctx, "/skills/save", create("first")),
    postSkill(ctx, "/skills/save", create("second")),
  ]);
  assert.equal(first.status, 200, first.text);
  assert.equal(second.status, 200, second.text);
  assert.notEqual(first.json.key, second.json.key);
  const list = await (await fetch(`${ctx.base}/skills`, { headers: { Cookie: ctx.cookie } })).json();
  assert.deepEqual(list.files.map((file) => file.key).sort(), [
    "my/first/SKILL.md", "my/second/SKILL.md",
  ]);

  assert.equal((await postSkill(ctx, "/skills/save", create("third"))).status, 200);
  const key = "my/third/SKILL.md";
  const file = await (await fetch(`${ctx.base}/skills/text?key=${encodeURIComponent(key)}`, {
    headers: { Cookie: ctx.cookie },
  })).json();
  const [one, two] = await Promise.all([
    postSkill(ctx, "/skills/save", {
      key, name: "third", description: "third skill.", text: "# One\n", revision: file.revision,
    }),
    postSkill(ctx, "/skills/save", {
      key, name: "third", description: "third skill.", text: "# Two\n", revision: file.revision,
    }),
  ]);
  assert.deepEqual([one.status, two.status].sort((left, right) => left - right), [200, 409]);
  const after = await (await fetch(`${ctx.base}/skills/text?key=${encodeURIComponent(key)}`, {
    headers: { Cookie: ctx.cookie },
  })).json();
  assert.ok(after.text === "# One\n" || after.text === "# Two\n");
});

test("GET /tools returns cached groups and fresh use counts, and fails with 500", async (t) => {
  let loads = 0;
  const groups = [{
    id: "search",
    title: "Search and read",
    tools: [{ name: "find_files", title: "Find files by path", description: "Find files.", params: [] }],
  }];
  const ctx = await withCookie(t, {
    listTools: async () => {
      loads += 1;
      return { groups };
    },
  });
  const day = (ms) => {
    const date = new Date(ms);
    return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const today = day(ctx.now());
  const countsFile = join(ctx.stateDir, "local", "use-counts.json");
  mkdirSync(join(ctx.stateDir, "local"), { recursive: true });
  const writeCounts = (chats) => writeFileSync(countsFile, JSON.stringify({
    version: 1,
    since: 900_000,
    tools: {
      find_files: { chats, helpers: 1, last: 999_000, days: { [today]: chats + 1 } },
    },
    skills: {
      testing: { chats: 2, helpers: 0, last: 999_000, days: { [today]: 2 } },
    },
  }));
  writeCounts(2);

  assert.equal((await fetch(`${ctx.base}/tools`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/tools`, { method: "POST", headers: { Cookie: ctx.cookie } })).status, 403);

  const first = await fetch(`${ctx.base}/tools`, { headers: { Cookie: ctx.cookie } });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.deepEqual(firstBody.groups, groups);
  assert.equal(firstBody.readAt, ctx.now());
  assert.deepEqual(firstBody.uses, {
    since: 900_000,
    tools: {
      find_files: { total: 3, chats: 2, helpers: 1, week: 3, month: 3, last: 999_000 },
    },
    skills: {
      testing: { total: 2, chats: 2, helpers: 0, week: 2, month: 2, last: 999_000 },
    },
  });
  assert.equal(loads, 1);

  // The list stays cached, but the numbers are read fresh every time.
  writeCounts(4);
  const second = await fetch(`${ctx.base}/tools`, { headers: { Cookie: ctx.cookie } });
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.deepEqual(secondBody.groups, groups);
  assert.equal(secondBody.uses.tools.find_files.total, 5);
  assert.equal(secondBody.uses.tools.find_files.chats, 4);
  assert.equal(loads, 1);

  // After five minutes the list is asked for again.
  ctx.advance(5 * 60 * 1000 + 1);
  const third = await fetch(`${ctx.base}/tools`, { headers: { Cookie: ctx.cookie } });
  assert.equal(third.status, 200);
  assert.equal(loads, 2);

  const failing = await withCookie(t, {
    listTools: async () => { throw new Error("boom"); },
  });
  const failed = await fetch(`${failing.base}/tools`, { headers: { Cookie: failing.cookie } });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: "Could not list the tools." });
});

test("POST /skills/remove hides internal failures with 500", async (t) => {
  const ctx = await withCookie(t);
  const created = await postSkill(ctx, "/skills/save", {
    key: "", name: "notes", description: "Notes.", text: "# Notes\n", revision: "",
  });
  assert.equal(created.status, 200, created.text);
  writeFileSync(join(ctx.stateDir, "local", "plugins.json"), "{broken");
  const failed = await postSkill(ctx, "/skills/remove", {
    key: "my/notes/SKILL.md", revision: "0".repeat(32),
  });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json, { ok: false, error: "The skill could not be removed." });
  assert.equal(failed.text.includes("Fix or remove"), false, "inner details stay out of the answer");
});

async function postRea(ctx, path, body, headers = pageHeaders(ctx)) {
  const response = await fetch(`${ctx.base}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* plain or empty answer */ }
  return { status: response.status, json, text };
}

test("/rea needs the page cookie and returns local status with the original creator credit", async (t) => {
  const calls = [];
  const ctx = await withCookie(t, {
    rea: {
      getStatus: async (options) => {
        calls.push(["status", options.refresh]);
        return {
          enabled: false,
          managedBy: "none",
          activeVersion: null,
          node: { ok: true, message: "Node.js 24.22.1 is compatible with REA." },
          providers: [],
          registrations: [],
          installedVersions: [],
        };
      },
    },
  });
  assert.equal((await fetch(`${ctx.base}/rea`)).status, 403);
  assert.equal((await fetch(`${ctx.base}/rea/action`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${ctx.base}/rea/identify`, { method: "POST" })).status, 403);
  const response = await fetch(`${ctx.base}/rea?refresh=1`, { headers: { Cookie: ctx.cookie } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.credit, {
    name: "Reverse Engineer Anything (REA)",
    author: "morluto and contributors",
    copyright: "Copyright (c) 2026 morluto",
    license: "MIT",
    repoUrl: "https://github.com/morluto/rea",
    licenseUrl: "https://github.com/morluto/rea/blob/main/LICENSE",
    npmPackage: "rea-agents",
    npmUrl: "https://www.npmjs.com/package/rea-agents",
  });
  assert.equal(body.enabled, false);
  assert.deepEqual(body.recentIdentify, []);
  assert.deepEqual(calls, [["status", true]]);
  const noRefresh = await (await fetch(`${ctx.base}/rea`, { headers: { Cookie: ctx.cookie } })).json();
  assert.equal(noRefresh.credit.name, "Reverse Engineer Anything (REA)");
  assert.deepEqual(calls.at(-1), ["status", false]);

  const failed = await withCookie(t, {
    rea: { getStatus: async () => { throw new Error("secret-token"); } },
  });
  const broken = await fetch(`${failed.base}/rea`, { headers: { Cookie: failed.cookie } });
  assert.equal(broken.status, 500);
  const brokenBody = await broken.json();
  assert.equal(brokenBody.error, "Could not read REA status.");
  assert.ok(!JSON.stringify(brokenBody).includes("secret-token"));
});

test("POST /rea/action validates strictly, serializes actions and returns credit", async (t) => {
  const calls = [];
  const rea = {
    getStatus: async () => ({ enabled: false }),
    action: async (payload) => {
      calls.push(payload);
      return { ok: true, activeVersion: payload.version ?? "7.2.0" };
    },
  };
  const ctx = await withCookie(t, { rea });
  assert.equal((await postRea(ctx, "/rea/action", "{bad")).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", "[]")).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "bogus" })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "install", version: "@latest" })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "update", unknown: true })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "update", version: "7.2.0" })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "install", pin: "yes" })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "install", autoUpdate: "on" })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "install", clients: ["evil"] })).status, 400);
  assert.equal((await postRea(ctx, "/rea/action", { action: "install" }, pageHeaders(ctx, { Origin: "http://evil.example" }))).status, 403);
  assert.equal((await fetch(`${ctx.base}/rea/action`, { method: "GET", headers: pageHeaders(ctx) })).status, 403);
  assert.equal((await postRea(ctx, "/rea/action", JSON.stringify({ action: "update", pad: "x".repeat(5000) }))).status, 413);
  assert.equal(calls.length, 0);

  const ran = await postRea(ctx, "/rea/action", {
    action: "install", version: "7.2.0", pin: true, autoUpdate: false, clients: ["dsh", "dsh"],
  });
  assert.equal(ran.status, 200);
  assert.equal(ran.json.ok, true);
  assert.equal(ran.json.credit.name, "Reverse Engineer Anything (REA)");
  assert.deepEqual(calls, [{ action: "install", version: "7.2.0", pin: true, autoUpdate: false, clients: ["dsh"] }]);

  for (const payload of [
    { action: "update" },
    { action: "rollback" },
    { action: "remove" },
    { action: "settings", autoUpdate: true },
  ]) {
    const response = await postRea(ctx, "/rea/action", payload);
    assert.equal(response.status, 200, payload.action);
    assert.equal(response.json.ok, true);
  }

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const slow = await withCookie(t, {
    rea: {
      getStatus: async () => ({ enabled: false }),
      action: async () => { entered(); await gate; return { ok: true }; },
    },
  });
  const first = postRea(slow, "/rea/action", { action: "update" });
  await started;
  const second = await postRea(slow, "/rea/action", { action: "rollback" });
  assert.equal(second.status, 409);
  assert.equal(second.json.ok, false);
  release();
  assert.equal((await first).status, 200);

  const failing = await withCookie(t, {
    rea: { action: async () => { throw new Error("secret-token"); } },
  });
  const failed = await postRea(failing, "/rea/action", { action: "remove" });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.error, "The REA action failed.");
  assert.ok(!JSON.stringify(failed.json).includes("secret-token"));
});

test("POST /rea/identify returns the result and keeps a bounded recent list without file contents", async (t) => {
  const seen = [];
  const ctx = await withCookie(t, {
    rea: {
      getStatus: async () => ({ enabled: true, activeVersion: "7.2.0" }),
      identify: async ({ filePath }) => {
        seen.push(filePath);
        if (filePath.endsWith("missing.bin")) {
          const error = new Error("The file does not exist or cannot be read.");
          error.code = "REA_INVALID_FILE";
          throw error;
        }
        return {
          ok: true,
          cached: false,
          inputHash: "a".repeat(64),
          filePath,
          reaVersion: "7.2.0",
          providerVersions: { rea: "7.2.0" },
          fileType: "text",
          observations: ["SECRET_FILE_CONTENT_MARKER"],
          evidence: [{ source: "bytes 0-4" }],
          warnings: [],
          unresolvedQuestions: [],
        };
      },
    },
  });
  assert.equal((await postRea(ctx, "/rea/identify", { filePath: "" })).status, 400);
  assert.equal((await postRea(ctx, "/rea/identify", { filePath: "x", extra: 1 })).status, 400);
  assert.equal((await postRea(ctx, "/rea/identify", "{bad")).status, 400);
  assert.equal((await postRea(ctx, "/rea/identify", JSON.stringify({ filePath: "x".repeat(5000) }))).status, 413);
  assert.equal((await postRea(ctx, "/rea/identify", { filePath: join(ctx.root, "sample.txt") }, pageHeaders(ctx, { Origin: "http://evil.example" }))).status, 403);

  const first = await postRea(ctx, "/rea/identify", { filePath: join(ctx.root, "sample.txt") });
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.inputHash, "a".repeat(64));
  assert.equal(first.json.credit.name, "Reverse Engineer Anything (REA)");
  assert.deepEqual(first.json.observations, ["SECRET_FILE_CONTENT_MARKER"]);

  const missing = await postRea(ctx, "/rea/identify", { filePath: join(ctx.root, "missing.bin") });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.error, "The file does not exist or cannot be read.");

  for (let index = 0; index < 12; index += 1) {
    const response = await postRea(ctx, "/rea/identify", { filePath: join(ctx.root, `file-${index}.bin`) });
    assert.equal(response.status, 200);
  }
  const status = await (await fetch(`${ctx.base}/rea`, { headers: { Cookie: ctx.cookie } })).json();
  assert.equal(status.recentIdentify.length, 10, "the recent identify list is bounded to ten entries");
  assert.equal(status.recentIdentify.at(-1).fileName, "file-11.bin");
  const recentText = JSON.stringify(status.recentIdentify);
  assert.ok(!recentText.includes("SECRET_FILE_CONTENT_MARKER"), "recent history carries no file contents");
  assert.ok(!recentText.includes(ctx.root.replaceAll("\\", "/")), "recent history carries no full paths");
});

test("POST /rea/identify uses the real identifyFile cache and returns 400 for an incompatible Node.js", async (t) => {
  const reaStateDir = mkdtempSync(join(tmpdir(), "harness-rea-route-"));
  t.after(() => rmSync(reaStateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  writeReaState(reaStateDir, {
    ...defaultReaState(),
    enabled: true,
    managedBy: "hub",
    activeVersion: "7.2.0",
    installedVersions: ["7.2.0"],
    licensePresent: true,
  });
  mkdirSync(join(reaStateDir, "local", "rea", "versions", "7.2.0"), { recursive: true });
  const sample = join(reaStateDir, "sample.txt");
  writeFileSync(sample, "sample bytes for identify\n");
  let launches = 0;
  const launcher = {
    async identify() {
      launches += 1;
      return {
        ok: true,
        fileType: "text",
        observations: ["identified by real adapter"],
        evidence: [{ source: "bytes 0-5" }],
      };
    },
  };
  let ctx;
  ctx = await withCookie(t, {
    rea: {
      getStatus: async () => ({ enabled: true, activeVersion: "7.2.0" }),
      identify: ({ filePath }) => identifyFile({
        stateDir: reaStateDir, filePath, launcher, nodeVersion: "24.22.1", now: ctx.now,
      }),
    },
  });
  const first = await postRea(ctx, "/rea/identify", { filePath: sample });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.cached, false);
  assert.equal(first.json.fileType, "text");
  assert.deepEqual(first.json.observations, ["identified by real adapter"]);
  assert.equal(first.json.credit.name, "Reverse Engineer Anything (REA)");
  assert.equal(launches, 1);

  const second = await postRea(ctx, "/rea/identify", { filePath: sample });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.ok, true);
  assert.equal(second.json.cached, true);
  assert.equal(second.json.inputHash, first.json.inputHash);
  assert.equal(launches, 1, "the second request is served from the real REA cache");
  const cacheDir = join(reaStateDir, "local", "rea", "cache");
  const cacheFiles = readdirSync(cacheDir);
  assert.equal(cacheFiles.length, 1);
  assert.equal(JSON.parse(readFileSync(join(cacheDir, cacheFiles[0]), "utf8")).savedAt, ctx.now());

  const compatibility = "REA requires Node.js 24.22.1 or newer (Node 25 and newer also work); this computer has 24.18.0. For Node 24, REA requires 24.22.1 or newer. Leave the Hub's private Node installation alone.";
  const blocked = await withCookie(t, {
    rea: {
      getStatus: async () => ({ enabled: true }),
      identify: async () => {
        const error = new Error(compatibility);
        error.code = "REA_NODE_INCOMPATIBLE";
        throw error;
      },
    },
  });
  const refused = await postRea(blocked, "/rea/identify", { filePath: sample });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.ok, false);
  assert.equal(refused.json.error, compatibility);
  assert.notEqual(refused.json.error, "Could not identify the file.");
});

test("POST /rea/identify maps REA_FILE_CHANGED to 409 and records the safe failure summary", async (t) => {
  const message = "The file changed while REA was inspecting it. Try again.";
  const ctx = await withCookie(t, {
    rea: {
      getStatus: async () => ({ enabled: true, activeVersion: "7.2.0" }),
      identify: async () => {
        const error = new Error(message);
        error.code = "REA_FILE_CHANGED";
        throw error;
      },
    },
  });
  const response = await postRea(ctx, "/rea/identify", { filePath: join(ctx.root, "sample.txt") });
  assert.equal(response.status, 409);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.error, message);
  assert.equal(response.json.credit.name, "Reverse Engineer Anything (REA)");
  const status = await (await fetch(`${ctx.base}/rea`, { headers: { Cookie: ctx.cookie } })).json();
  assert.equal(status.recentIdentify.length, 1);
  assert.equal(status.recentIdentify[0].ok, false);
  assert.equal(status.recentIdentify[0].fileName, "sample.txt");
  assert.equal(status.recentIdentify[0].error, message);
  assert.ok(!status.recentIdentify[0].error.includes(ctx.root));
});
