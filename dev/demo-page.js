// Opens the Harness Hub page on the real window server with made-up chats, helpers and programs, for trying out a change
// or for the picture in the README. It reads no real chat or setting.
//   node dev/demo-page.js [--seconds 600]                        prints a link for any browser
//   node dev/demo-page.js --shot docs/images/harness-hub.png     saves a picture with an invisible Edge or Chrome
//   node dev/demo-page.js --check                                 measures its bars and cards at many sizes
//   node dev/demo-page.js --samples                               its colours, text, icons and controls on one sheet
// --page presets (or plugins, skills, tools, indexes, rea, changelog, settings) opens that page first, --preset high sets the preset (none, low, medium or high)
// --theme, --width, --height, --helpers and --select set the picture: node dev/demo-page.js --shot a.png --helpers 30
// --empty shows it as it is before the first chat
// --run runs a script in the page first: --run "document.querySelector('.uml-node').focus()"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WINDOW_VERSION } from "../src/harness-hub/protocol.js";
import { createWindowServer, loadPageFiles } from "../src/harness-hub/server.js";
import { saveSettings } from "../src/harness-hub/settings.js";
import { REA_CREDIT } from "../src/rea/constants.js";
import { withPage } from "./demo-browser.js";
import { makeDemoIndexes } from "./demo-indexes.js";
import { makeDemoLibrary } from "./demo-library.js";
import { DEMO_APP_PLUGINS, makeDemoPlugins } from "./demo-plugins.js";
import { DEMO_MODELS, makeDemoRuns } from "./demo-teams.js";
import { checkFrame } from "./new-look/frame-check.js";

const { values } = parseArgs({
  options: {
    seconds: { type: "string", default: "600" },
    theme: { type: "string", default: "dark" },
    shot: { type: "string" },
    samples: { type: "boolean", default: false },
    helpers: { type: "string", default: "4" },
    select: { type: "string" },
    run: { type: "string" },
    page: { type: "string" },
    preset: { type: "string", default: "medium" },
    check: { type: "boolean", default: false },
    empty: { type: "boolean", default: false },
    width: { type: "string", default: "1300" },
    height: { type: "string", default: "830" },
  },
});
const stateDir = mkdtempSync(join(tmpdir(), "hub-demo-page-"));
saveSettings(stateDir, { theme: values.theme, preset: values.preset === "none" ? null : values.preset });
await makeDemoPlugins(stateDir);
const { places, listTools } = await makeDemoLibrary(stateDir);
const pageDir = fileURLToPath(new URL("../src/harness-hub/page/", import.meta.url));

/** The page's own files with the sample sheet as the page, so it has the real server, cookie and security rule. */
function sampleSheet() {
  const read = (name) => readFileSync(new URL(`new-look/${name}`, import.meta.url), "utf8");
  const { files } = loadPageFiles(pageDir);
  files.set("new-look/samples.css", { body: read("samples.css"), type: "text/css; charset=utf-8" });
  return { index: read("samples.html").replace("<html", `<html data-theme="${values.theme}"`), files };
}

/** Made-up REA status and a sample identification so `--page rea` shows every part of the page. */
const DEMO_REA_SAMPLE = {
  ok: true,
  cached: false,
  inputHash: "8f2c1d7b5e4a6c9d0f1e2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f",
  filePath: "C:/work/samples/example-game.exe",
  reaVersion: "7.2.0",
  providerVersions: { rea: "7.2.0", ghidra: "11.2.1" },
  fileType: "PE32+ executable (GUI) x86-64",
  observations: [
    "Windows PE image with a single .text section and a .rsrc resource table.",
    "Imports user32.dll and d3d11.dll, which suggests a native game client.",
  ],
  evidence: [
    { source: "bytes 0-63", note: "DOS MZ header followed by a PE signature at 0x80." },
    { source: "imports table", note: "d3d11.dll!D3D11CreateDevice" },
  ],
  warnings: ["Symbols are stripped, so function names are synthetic."],
  unresolvedQuestions: ["Which engine built the executable?"],
  credit: REA_CREDIT,
};
const reaDemo = {
  getStatus: async () => ({
    credit: REA_CREDIT,
    enabled: true,
    managedBy: "hub",
    activeVersion: "7.2.0",
    previousVersion: "7.1.0",
    pinnedVersion: null,
    autoUpdate: true,
    node: { ok: true, version: "24.22.1", required: "24.22.1", message: "Node.js 24.22.1 is compatible with REA." },
    installedVersions: ["7.1.0", "7.2.0"],
    registrations: [
      { client: "dsh", profile: "default", file: "C:/Users/demo/.dsh/cordis.patch.yml", created: false, skipped: false },
      { client: "claude_code", profile: "user", file: "C:/Users/demo/.claude.json", created: false, skipped: true },
    ],
    providers: [
      { id: "ghidra", available: true },
      { id: "radare2", available: false },
    ],
    capabilities: { tools: ["identify_file", "decompile_function"], providers: ["ghidra", "radare2"], availableProviders: ["ghidra"], doctorOk: true, sampleOk: true, runtime: "24.22.1", permissions: [] },
    lastCheckAt: Date.now() - 3600_000,
    pendingActivation: null,
    pendingReview: null,
    rejectedVersions: [],
    lastError: null,
    licensePresent: true,
  }),
  action: async (payload) => ({
    ok: true,
    action: payload.action,
    message: "This is a demo, so REA was not changed.",
    credit: REA_CREDIT,
  }),
  identify: async ({ filePath }) => ({ ...DEMO_REA_SAMPLE, filePath, cached: filePath === DEMO_REA_SAMPLE.filePath }),
};

const demoIndexes = makeDemoIndexes();
const hubWindow = createWindowServer({
  pageDir,
  pages: values.samples ? sampleSheet() : undefined,
  ...places,
  listTools,
  indexSources: { listIndexes: async () => demoIndexes.list.indexes, readIndexMap: async () => demoIndexes.map, stampOf: () => "demo" },
  version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
  isAlive: () => true,
  projectRoots: [await makeDemoRuns(stateDir)],
  discoverModels: async () => ({ ...DEMO_MODELS, generatedAt: Date.now() }),
  readAppPlugins: async () => DEMO_APP_PLUGINS,
  rea: reaDemo,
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
const pids = { app: 5120, claude: 5204, cart: 7001, payment: 7002, audit: 7003, codex: 7100 };
const shop = "C:/work/web-shop";
const origin = { harness: "claude", id: "shop", pid: pids.claude };
if (!values.empty) await post("/session", {
  session: {
    ...origin,
    at: minutes(7),
    event: "prompt",
    folder: shop,
    model: "Opus",
    effort: "high",
    prompt: "Add a checkout page with saved cards.",
    review: { audit: "done", debloat: "skipped" },
  },
});

/** A step is a tool's text, or an object with more than that: its kind, how it ended or what it said. */
const helper = (id, started, info, steps, rest) => ({
  id, reset: true, info: { caller: "claude", folder: shop, origin, started: minutes(started), ...info },
  items: steps.map((step, index) => ({
    key: `x${index}`,
    kind: "tool",
    state: rest.end || index < steps.length - 1 ? "done" : "running",
    ...(typeof step === "string" ? { text: step } : step),
  })),
  ...rest,
});
const calls = [
  helper("reader", 6, { agent: "antigravity", role: "reader", readOnly: true, model: "Gemini", effort: "medium", title: "Find the payment code", prompt: "Where does the shop handle payments?" },
    ["search payment provider", "read src/orders/order.js", "read src/api/routes.js"],
    { end: { status: "done", at: minutes(5), answer: "Payments start in src/orders/order.js, in submitOrder. Nothing stores cards yet." } }),
  helper("cart", 4, { agent: "deepseek", role: "implementor", model: "DeepSeek", effort: "high", title: "Build the checkout form", pid: pids.cart, prompt: "Build the checkout form in src/checkout/." },
    [
      "read src/cart/cart.js",
      { kind: "thinking", text: "The cart keeps the name and the address already.\nSo the form only asks for the card, and for a name when it differs." },
      "write src/checkout/form.js",
      { text: "npm test checkout", state: "failed", detail: "1 of 8 failed: the field for the expiry date has no label" },
      { kind: "text", text: "One test found a field without a label. I'm adding it." },
      "edit src/checkout/form.js",
      "edit src/checkout/form.css",
    ], { doing: "Styling the card fields" }),
  helper("payment", 4, { agent: "deepseek", role: "implementor", model: "DeepSeek", effort: "high", title: "Save cards safely", pid: pids.payment, prompt: "Store saved cards as provider tokens in src/payments/." },
    ["read src/payments/provider.js", "edit src/payments/tokens.js", "npm test payments"], { doing: "Running the payment tests" }),
  helper("audit", 1, { agent: "codex", role: "auditor", readOnly: true, model: "GPT", effort: "high", title: "Review the changes", pid: pids.audit, prompt: "Review the diff for mistakes." },
    ["git diff", "read src/payments/tokens.js"], { doing: "Checking how cards are stored" }),
];
const ROLES = ["reader", "implementor", "planner", "auditor", "test-writer", "merger", "debloater"];
const STATES = [undefined, "done", "failed", "timeout", "cancelled", "stopped"];
const LONG_TITLE = "Rewrite the checkout validation, saved-card recovery and payment retry flow so every failed card can be entered again";
const wanted = Number(values.helpers);
for (let number = calls.length; number < wanted; number += 1) {
  const status = STATES[(number - 4) % STATES.length];
  const folder = number === 11 ? "C:/work/shared-ui" : shop;
  const title = number === 12 ? LONG_TITLE : `Look after part ${number}`;
  const steps = number === 10
    ? Array.from({ length: 40 }, (_, index) => `read module ${index + 1}`)
    : ["read src/cart/cart.js"];
  const end = status
    ? { status, at: minutes(1), answer: "", ...(status === "failed" ? { error: "Two tests no longer pass" } : {}) }
    : undefined;
  calls.push(helper(`more-${number}`, 3, {
    agent: "deepseek",
    role: ROLES[number % ROLES.length],
    model: "DeepSeek",
    effort: "high",
    folder,
    title,
    prompt: "Read the cart.",
  }, steps, end ? { end } : { doing: "Reading the cart" }));
}

// A second, small chat for the idle state and a finished helper; only with more than 4 helpers asked for.
const extraCalls = [];
if (wanted > 4 && !values.empty) {
  const codexFolder = "C:/work/docs";
  const codexOrigin = { harness: "codex", id: "docs", pid: pids.codex };
  await post("/session", {
    session: { ...codexOrigin, at: minutes(24), event: "prompt", folder: codexFolder, model: "GPT", effort: "medium", prompt: "Tidy the release notes." },
  });
  await post("/session", {
    session: { ...codexOrigin, at: minutes(22), event: "stop", folder: codexFolder, model: "GPT", effort: "medium" },
  });
  extraCalls.push(helper("docs-writer", 21, {
    caller: "codex",
    folder: codexFolder,
    origin: codexOrigin,
    agent: "codex",
    role: "implementor",
    readOnly: false,
    model: "GPT",
    effort: "medium",
    title: "Update the release notes",
  }, ["read CHANGELOG.md", "edit docs/release-notes.md"], { end: { status: "done", at: minutes(20), answer: "Release notes updated." } }));
}
const sentCalls = values.empty ? [] : [...calls.slice(0, wanted), ...extraCalls];
await post("/feed", { hub: "demo", pid: pids.claude, calls: sentCalls });

const program = (pid, parents, name, path, window = false) => ({ pid, parents, name, path, window });
hubWindow.setHarnesses(["claude", "codex", "deepseek"]);
hubWindow.setProcesses([
  program(pids.app, [1], "Claude", "C:\\Program Files\\WindowsApps\\Claude_1.0_x64__demo\\app\\Claude.exe", true),
  program(pids.claude, [pids.app, 1], "claude", "C:\\claude-code\\claude.exe"),
  program(pids.cart, [pids.claude, pids.app, 1], "dsh", "C:\\dsh\\dsh.exe"),
  program(pids.payment, [pids.claude, pids.app, 1], "dsh", "C:\\dsh\\dsh.exe"),
  program(pids.audit, [pids.claude, pids.app, 1], "codex", "C:\\codex\\codex.exe"),
  program(pids.codex, [1], "codex", "C:\\codex\\codex.exe"),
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
const size = { width: Number(values.width), height: Number(values.height) };

const waitForCards = async (run) => {
  const deadline = Date.now() + 15_000;
  const isReady = values.empty
    ? "document.getElementById('version').textContent !== ''" // comes with the first message; the cards' text is there before
    : "document.querySelectorAll('.uml-node').length > 0";
  while (!(await run(isReady).catch(() => false))) {
    if (Date.now() > deadline) throw new Error("The page shows no cards.");
    await sleep(50);
  }
};

async function takePicture(file) {
  await withPage(link, { ...size, scale: 1.5 }, async ({ send, run }) => {
    if (!values.samples) await waitForCards(run);
    await sleep(1500);
    if (values.page) {
      await run(`document.querySelector('.page-row[data-page="${values.page}"], .nav-item[data-view="${values.page}"]').click()`);
      await sleep(500);
    }
    if (values.select) { // opens the details of a helper, such as "cart"
      await run(`document.querySelector('[data-node-id="call:${values.select}"]').click()`);
      await sleep(1200);
    }
    if (values.run) {
      // Taking the picture sends the page these two events, and they would close an open menu.
      await run(`for (const name of ["resize", "blur"]) window.addEventListener(name, (event) => event.stopImmediatePropagation(), true)`);
      await run(values.run);
      await sleep(600);
    }
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(data, "base64"));
  });
}

async function check() {
  const errors = [];
  const onEvent = (method, params) => {
    if (method === "Runtime.exceptionThrown") errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
  };
  const { checked, problems } = await withPage(link, { ...size, onEvent }, async (page) => {
    await waitForCards(page.run);
    return checkFrame(page);
  });
  for (const problem of [...errors, ...problems]) console.log(problem);
  console.log(`${checked} sizes and states with ${sentCalls.length} helpers, ${problems.length + errors.length} problems`);
  if (problems.length + errors.length > 0) process.exitCode = 1;
}

try {
  if (values.check) {
    await check();
  } else if (values.shot) {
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
