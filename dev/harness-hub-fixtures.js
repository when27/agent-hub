// Shared fixtures for the tests of bin/harness-hub.js and the native window it starts.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const INDEX = '<html lang="en"><head><title>tiny</title></head><body>tiny page</body></html>';
export const APP_JS = "export const app = 1;\n";

export async function waitFor(predicate, timeout = 10000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "AGENT_HUB_DEPTH", "AGENT_HUB_PARENT_CALL", "AGENT_HUB_WINDOW", "AGENT_HUB_READ_ONLY",
    "AGENT_HUB_STATE_DIR", "AGENT_HUB_CONFIG", "AGENT_HUB_NATIVE", "AGENT_HUB_NATIVE_UI",
    "AGENT_HUB_WINDOW_BROWSER", "NoDefaultCurrentDirectoryInExePath",
  ]) delete env[key];
  return { ...env, NODE_TEST_CONTEXT: "child-v8", ...extra };
}

export function makePage(root, { testFile = false } = {}) {
  const pageDir = join(root, "page");
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "index.html"), INDEX);
  writeFileSync(join(pageDir, "app.js"), APP_JS);
  if (testFile) writeFileSync(join(pageDir, "app.test.js"), "throw new Error('test file');\n");
  return pageDir;
}

export function makeFakeBrowser(root, argsFile, pidFile) {
  const script = join(root, "fake-browser.cjs");
  writeFileSync(script, `
const { mkdirSync, writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(argv));
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const profile = argv.find((arg) => arg.startsWith("--user-data-dir="));
if (profile) { try { mkdirSync(profile.slice("--user-data-dir=".length), { recursive: true }); } catch {} }
setInterval(() => {}, 1000);
`);
  if (process.platform === "win32") {
    const shim = join(root, "fake-browser.cmd");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0fake-browser.cjs" %*\r\n`);
    return shim;
  }
  chmodSync(script, 0o755);
  const wrapper = join(root, "fake-browser");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}
