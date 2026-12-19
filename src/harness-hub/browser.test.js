import test from "node:test";
import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
  browserArgs, browserCandidates, closeBrowser, findBrowser, launchBrowser, saneBounds,
} from "./browser.js";

test("browser lookup on Windows checks Edge, Chrome, Brave and Chromium paths from the environment", () => {
  const env = {
    ProgramFiles: "D:\\Program Files",
    "ProgramFiles(x86)": "D:\\Program Files (x86)",
    LOCALAPPDATA: "D:\\Users\\me\\AppData\\Local",
  };
  const candidates = browserCandidates({ platform: "win32", env, home: "D:\\Users\\me" });
  assert.equal(candidates[0], "D:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
  assert.ok(candidates.includes("D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"));
  assert.ok(candidates.includes("D:\\Users\\me\\AppData\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"));
  assert.equal(candidates.at(-1), "D:\\Users\\me\\AppData\\Local\\Chromium\\Application\\chrome.exe");

  const chrome = "D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  assert.equal(
    findBrowser({ platform: "win32", env, home: "D:\\Users\\me", exists: (path) => path === chrome }),
    chrome,
  );
  assert.equal(
    findBrowser({ platform: "win32", env, home: "D:\\Users\\me", exists: () => false }),
    undefined,
  );
  const edge = candidates[0];
  assert.equal(
    findBrowser({ platform: "win32", env, home: "D:\\Users\\me", exists: (path) => path === edge || path === chrome }),
    edge,
    "Edge wins when more than one browser exists",
  );
});

test("browser lookup on macOS checks both Applications folders", () => {
  const home = "/Users/me";
  const env = {};
  const brave = "/Users/me/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
  assert.equal(findBrowser({ platform: "darwin", env, home, exists: (path) => path === brave }), brave);
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.equal(
    findBrowser({ platform: "darwin", env, home, exists: (path) => path === brave || path === chrome }),
    chrome,
  );
  assert.equal(findBrowser({ platform: "darwin", env, home, exists: () => false }), undefined);
});

test("browser lookup on Linux scans PATH in browser preference order", () => {
  const env = { PATH: ["/usr/local/bin", "/usr/bin"].join(":") };
  const chromium = posix.join("/usr/local/bin", "chromium");
  const chrome = posix.join("/usr/bin", "google-chrome");
  assert.equal(
    findBrowser({ platform: "linux", env, home: "/home/me", exists: (path) => path === chromium }),
    chromium,
  );
  assert.equal(
    findBrowser({ platform: "linux", env, home: "/home/me", exists: (path) => path === chromium || path === chrome }),
    chrome,
    "Chrome is preferred over Chromium regardless of PATH order",
  );
  const lowerPath = { Path: "/opt/bin" };
  const brave = posix.join("/opt/bin", "brave-browser");
  assert.equal(
    findBrowser({ platform: "linux", env: lowerPath, home: "/home/me", exists: (path) => path === brave }),
    brave,
  );
  assert.equal(findBrowser({ platform: "linux", env: { PATH: "" }, home: "/home/me", exists: () => true }), undefined);
});

test("browser flags build an app window with a throwaway profile and sane saved bounds", () => {
  const appUrl = pathToFileURL("C:\\state\\run\\harness-hub\\open-id.html").href;
  const args = browserArgs({
    appUrl,
    profileDir: "C:\\state\\run\\harness-hub\\profile-id",
    bounds: { x: 10, y: 20, w: 460, h: 640 },
  });
  assert.equal(args[0], `--app=${appUrl}`);
  assert.equal(args[1], "--user-data-dir=C:\\state\\run\\harness-hub\\profile-id");
  for (const flag of [
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions",
    "--disable-background-networking", "--disable-background-mode", "--disable-crash-reporter",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(args.includes("--window-size=460,640"));
  assert.ok(args.includes("--window-position=10,20"));

  const noBounds = browserArgs({ appUrl, profileDir: "p", bounds: { x: 0, y: 0, w: 10, h: 640 } });
  assert.deepEqual(
    noBounds.filter((arg) => arg.startsWith("--window-")),
    ["--window-size=1180,760"],
    "the default size, without a position so the browser places it",
  );
  assert.equal(saneBounds({ x: 0, y: 0, w: 10, h: 640 }), undefined);
  assert.equal(saneBounds({ x: 0, y: 0, w: 1180, h: 760 }).w, 1180);
  assert.equal(saneBounds(null), undefined);
  assert.equal(saneBounds({ x: 0, y: 0, w: "460", h: 640 }), undefined);
});

test("launchBrowser starts the explicit command detached and unrefs it", () => {
  const calls = [];
  let unreffed = false;
  const child = { pid: 4321, unref() { unreffed = true; }, once() {} };
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return child;
  };
  const openPage = "C:\\state\\run\\harness-hub\\open-id.html";
  const options = {
    openPage,
    profileDir: "C:\\state\\run\\harness-hub\\profile-id",
    bounds: { x: 1, y: 2, w: 460, h: 640 },
    browser: "C:\\fake\\browser.exe",
    platform: "win32",
    env: {},
    spawnImpl,
  };
  const result = launchBrowser({ ...options, testContext: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "C:\\fake\\browser.exe");
  assert.equal(calls[0].args[0], `--app=${pathToFileURL(openPage).href}`);
  assert.ok(calls[0].args.includes("--window-size=460,640"));
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, "ignore");
  assert.equal(calls[0].options.windowsHide, false, "the window itself must be shown");
  assert.equal(unreffed, true);
  assert.equal(result.pid, 4321);
  assert.equal(result.child, child);
  assert.equal(result.command, "C:\\fake\\browser.exe");

  launchBrowser({ ...options, testContext: true, allowInTest: true });
  assert.equal(calls[1].options.windowsHide, true, "a fake browser must not flash a console window");
});

test("launchBrowser refuses to start a real browser under NODE_TEST_CONTEXT", (t) => {
  const saved = process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = saved;
  });
  process.env.NODE_TEST_CONTEXT = "child-v8";
  const spawnImpl = () => {
    throw new Error("a real browser must never be spawned in tests");
  };
  assert.throws(
    () => launchBrowser({
      openPage: "/tmp/open.html",
      profileDir: "/tmp/profile",
      platform: "linux",
      env: { PATH: "/bin" },
      exists: () => true,
      spawnImpl,
    }),
    /refusing to start a real browser/,
  );
  // An injected fake browser command is allowed, so the window entry point can be tested.
  let seen;
  assert.throws(
    () => launchBrowser({
      openPage: "/tmp/open.html",
      profileDir: "/tmp/profile",
      browser: "/tmp/fake browser",
      platform: "linux",
      env: {},
      spawnImpl: () => { throw new Error("must refuse"); },
    }),
    /refusing to start a real browser/,
    "an explicit command is still refused without the test override",
  );
  const result = launchBrowser({
    openPage: "/tmp/open.html",
    profileDir: "/tmp/profile",
    browser: "/tmp/fake browser",
    platform: "linux",
    env: {},
    allowInTest: true,
    spawnImpl: (command, args, options) => {
      seen = { command, args, options };
      return { pid: 99, unref() {}, once() {} };
    },
  });
  assert.equal(seen.command, "/tmp/fake browser");
  assert.equal(result.pid, 99);
  assert.doesNotThrow(() => {
    closeBrowser(null);
    closeBrowser({ child: { pid: 0 } });
  });
});

test("launchBrowser returns undefined when no browser exists", () => {
  const result = launchBrowser({
    openPage: "/tmp/open.html",
    profileDir: "/tmp/profile",
    platform: "linux",
    env: { PATH: "" },
    exists: () => false,
    spawnImpl: () => { throw new Error("must not spawn"); },
    testContext: false,
  });
  assert.equal(result, undefined);
  assert.equal(findBrowser({ platform: "win32", env: {}, home: "C:\\Users\\me", exists: () => false }), undefined);
  assert.equal(typeof win32.join, "function");
});
