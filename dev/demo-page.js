// Opens the Harness Hub page on the real window server with made-up chats, helpers and programs, for trying out a change
// or for the picture in the README. It reads no real chat or setting.
//   node dev/demo-page.js [--seconds 600]                        prints a link for any browser
//   node dev/demo-page.js --shot docs/images/harness-hub.png     saves a picture with an invisible Edge or Chrome
//   node dev/demo-page.js --new-look                              the sample sheet of the new look instead (plan.md)
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { findBrowser } from "../src/harness-hub/browser.js";
import { WINDOW_VERSION } from "../src/harness-hub/protocol.js";
import { createWindowServer, loadPageFiles } from "../src/harness-hub/server.js";
import { saveSettings } from "../src/harness-hub/settings.js";

const { values } = parseArgs({
  options: {
    seconds: { type: "string", default: "600" },
    theme: { type: "string", default: "dark" },
    shot: { type: "string" },
    "new-look": { type: "boolean", default: false },
    width: { type: "string", default: "1300" },
    height: { type: "string", default: "830" },
  },
});
const stateDir = mkdtempSync(join(tmpdir(), "hub-demo-page-"));
saveSettings(stateDir, { theme: values.theme, preset: "medium" });
const pageDir = fileURLToPath(new URL("../src/harness-hub/page/", import.meta.url));

/** The page's own files with the sample sheet as the page, so it has the real server, cookie and security rule. */
function sampleSheet() {
  const read = (name) => readFileSync(new URL(`new-look/${name}`, import.meta.url), "utf8");
  const { files } = loadPageFiles(pageDir);
  files.set("new-look/samples.css", { body: read("samples.css"), type: "text/css; charset=utf-8" });
  return { index: read("samples.html").replace("<html", `<html data-theme="${values.theme}"`), files };
}

const hubWindow = createWindowServer({
  pageDir,
  pages: values["new-look"] ? sampleSheet() : undefined,
  stateDir,
  version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
  isAlive: () => true,
  onClientUpdate: async () => {
    await sleep(1500);
    return { ok: true, message: "This is a demo, so nothing was updated." };
  },
});
const { port } = await hubWindow.listen();
const base = `http://127.0.0.1:${port}`;

async function post(path, body) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${hubWindow.hubToken}` },
    body: JSON.stringify({ v: WINDOW_VERSION, ...body }),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
}

const at = Date.now();
const minutes = (count) => at - count * 60_000;
const pids = { app: 5120, claude: 5204, cart: 7001, payment: 7002, audit: 7003 };
const shop = "C:/work/web-shop";
const origin = { harness: "claude", id: "shop", pid: pids.claude };
await post("/session", { session: { ...origin, at: minutes(7), event: "prompt", folder: shop, model: "Opus", effort: "high", prompt: "Add a checkout page with saved cards." } });

const helper = (id, started, info, steps, rest) => ({
  id, reset: true, info: { caller: "claude", folder: shop, origin, started: minutes(started), ...info },
  items: steps.map((text, index) => ({ key: `x${index}`, kind: "tool", text, state: rest.end || index < steps.length - 1 ? "done" : "running" })), ...rest,
});
await post("/feed", { hub: "demo", pid: pids.claude, calls: [
  helper("reader", 6, { agent: "antigravity", role: "reader", readOnly: true, model: "Gemini", effort: "medium", title: "Find the payment code", prompt: "Where does the shop handle payments?" },
    ["search payment provider", "read src/orders/order.js", "read src/api/routes.js"],
    { end: { status: "done", at: minutes(5), answer: "Payments start in src/orders/order.js, in submitOrder. Nothing stores cards yet." } }),
  helper("cart", 4, { agent: "deepseek", role: "implementor", model: "DeepSeek", effort: "high", title: "Build the checkout form", pid: pids.cart, prompt: "Build the checkout form in src/checkout/." },
    ["read src/cart/cart.js", "write src/checkout/form.js", "edit src/checkout/form.css"], { doing: "Styling the card fields" }),
  helper("payment", 4, { agent: "deepseek", role: "implementor", model: "DeepSeek", effort: "high", title: "Save cards safely", pid: pids.payment, prompt: "Store saved cards as provider tokens in src/payments/." },
    ["read src/payments/provider.js", "edit src/payments/tokens.js", "npm test payments"], { doing: "Running the payment tests" }),
  helper("audit", 1, { agent: "codex", role: "auditor", readOnly: true, model: "GPT", effort: "high", title: "Review the changes", pid: pids.audit, prompt: "Review the diff for mistakes." },
    ["git diff", "read src/payments/tokens.js"], { doing: "Checking how cards are stored" }),
] });

const program = (pid, parents, name, path, window = false) => ({ pid, parents, name, path, window });
hubWindow.setProcesses([
  program(pids.app, [1], "Claude", "C:\\Program Files\\WindowsApps\\Claude_1.0_x64__demo\\app\\Claude.exe", true),
  program(pids.claude, [pids.app, 1], "claude", "C:\\claude-code\\claude.exe"),
  program(pids.cart, [pids.claude, pids.app, 1], "dsh", "C:\\dsh\\dsh.exe"),
  program(pids.payment, [pids.claude, pids.app, 1], "dsh", "C:\\dsh\\dsh.exe"),
  program(pids.audit, [pids.claude, pids.app, 1], "codex", "C:\\codex\\codex.exe"),
  program(8100, [1], "Cursor", "C:\\Cursor\\Cursor.exe", true),
]);

// The page only opens with a one-time code, sent without a referrer, as the real window does from a local file.
const opener = http.createServer((req, res) => {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>Harness Hub demo</title><form method="post" action="${base}/open">`
    + `<input type="hidden" name="code" value="${hubWindow.armOpen()}"></form><script>document.forms[0].submit();</script>`);
});
await new Promise((done) => opener.listen(0, "127.0.0.1", done));
const link = `http://127.0.0.1:${opener.address().port}/`;

/** Sends one browser command and waits for its answer. */
function connect(url) {
  const socket = new WebSocket(url);
  const waiting = new Map();
  let lastId = 0;
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    waiting.get(id)?.(error ? Promise.reject(new Error(error.message)) : result);
    waiting.delete(id);
  });
  socket.addEventListener("close", () => {
    for (const done of waiting.values()) done(Promise.reject(new Error("The browser closed.")));
    waiting.clear();
  });
  const send = (method, params = {}, sessionId) => new Promise((done) => {
    lastId += 1;
    waiting.set(lastId, done);
    socket.send(JSON.stringify({ id: lastId, method, params, sessionId }));
  });
  return new Promise((done, fail) => {
    socket.addEventListener("open", () => done(send));
    socket.addEventListener("error", () => fail(new Error("The browser refused the connection.")));
  });
}

async function takePicture(file) {
  const profile = mkdtempSync(join(tmpdir(), "hub-demo-browser-"));
  const browser = spawn(findBrowser(), [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--force-device-scale-factor=1.5", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise((done) => browser.once("exit", done));
  try {
    const address = await new Promise((done, fail) => {
      let text = "";
      browser.stderr.on("data", (chunk) => {
        text += chunk;
        const found = /DevTools listening on (ws:\S+)/.exec(text);
        if (found) done(found[1]);
      });
      browser.once("error", fail);
      browser.once("exit", () => fail(new Error("The browser closed at once.")));
    });
    const send = await connect(address);
    // Emulating the size instead can give a picture of repeated tiles.
    const { targetId } = await send("Target.createTarget", { url: "about:blank", width: Number(values.width), height: Number(values.height), newWindow: true });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });

    await send("Page.navigate", { url: link }, sessionId);
    await sleep(2500);
    const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
    writeFileSync(file, Buffer.from(data, "base64"));
    await send("Browser.close").catch(() => {});
    await exited;
  } finally {
    browser.kill();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

try {
  if (values.shot) {
    await takePicture(resolve(values.shot));
    console.log(`Saved ${resolve(values.shot)}`);
  } else {
    console.log(`Open ${link}`);
    await Promise.race([sleep(Number(values.seconds) * 1000, undefined, { ref: false }), new Promise((done) => process.once("SIGINT", done))]);
  }
} finally {
  opener.close();
  opener.closeAllConnections();
  await hubWindow.close();
  rmSync(stateDir, { recursive: true, force: true });
}
