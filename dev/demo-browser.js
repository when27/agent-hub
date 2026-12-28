// One page in an invisible Edge or Chrome, for the pictures and measurements of dev/demo-page.js.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser } from "../src/harness-hub/browser.js";

/** Sends one browser command and waits for its answer. */
function connect(url, onEvent) {
  const socket = new WebSocket(url);
  const waiting = new Map();
  let lastId = 0;
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method) onEvent(method, params);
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

/**
 * Opens `link` in a window of its own and calls `use({ send, run })`: `send` sends a browser command to the page, `run`
 * runs a script in it and returns its result. The browser is closed afterwards.
 */
export async function withPage(link, { width, height, scale = 1, onEvent = () => {} }, use) {
  const program = findBrowser();
  if (!program) throw new Error("This needs Edge or Chrome, and neither was found.");
  const profile = mkdtempSync(join(tmpdir(), "hub-demo-browser-"));
  // Extensions that belong to every profile on a computer open tabs of their own. The page is hidden then and gets no frames.
  const browser = spawn(program, [
    "--headless=new", "--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", `--force-device-scale-factor=${scale}`, "about:blank",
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
    const sendToBrowser = await connect(address, onEvent);
    // Emulating the size instead can give a picture of repeated tiles.
    const { targetId } = await sendToBrowser("Target.createTarget", { url: "about:blank", width, height, newWindow: true });
    const { sessionId } = await sendToBrowser("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params) => sendToBrowser(method, params, sessionId);
    const run = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    await send("Runtime.enable");
    await send("Page.navigate", { url: link });
    const result = await use({ send, run });
    await sendToBrowser("Browser.close").catch(() => {});
    await exited;
    return result;
  } finally {
    browser.kill();
    await exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}
