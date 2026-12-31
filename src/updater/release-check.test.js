import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RELEASE_API,
  RELEASES_PAGE,
} from "./source.js";
import {
  classifyUpdateEvents,
  checkGitHubRelease,
  runUpdateSubprocess,
} from "./release-check.js";

const FIXED_NOW = Date.UTC(2025, 0, 1);
const UPDATE_FAILED = "Could not complete update. Run agent-hub doctor for details.";
const MALFORMED_WARNING = "GitHub returned unexpected release information.";
const RESPONSE_KEYS = [
  "available",
  "checkedAt",
  "currentVersion",
  "latestTag",
  "latestVersion",
  "message",
  "packaged",
  "releaseUrl",
  "warning",
];

function tempRoot(t, name = "hub-release-check-") {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), name)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  return base;
}

function gitCheckoutRoot(t, version = "0.5.2") {
  const base = tempRoot(t);
  if (version !== null) {
    fs.writeFileSync(join(base, "package.json"), JSON.stringify({ name: "agent-hub", version }));
  }
  return base;
}

function packagedRoot(t, marker = { version: "0.5.2", commit: "abcdef1234567890" }, pkgVersion = "0.5.2") {
  const base = tempRoot(t, "hub-release-check-packaged-");
  fs.writeFileSync(join(base, ".agent-hub-package.json"), JSON.stringify(marker));
  if (pkgVersion !== null) {
    fs.writeFileSync(join(base, "package.json"), JSON.stringify({ name: "agent-hub", version: pkgVersion }));
  }
  return base;
}

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      if (body instanceof Error) throw body;
      return body;
    },
  };
}

function release(overrides = {}) {
  return {
    tag_name: "v0.6.0",
    html_url: "https://github.com/when27/agent-hub/releases/tag/v0.6.0",
    ...overrides,
  };
}

function mockedExecFile({ stdout, error, onRun }) {
  const calls = [];
  const impl = (command, args, options, callback) => {
    const call = { command, args, options, stdin: null };
    calls.push(call);
    return {
      stdin: {
        on() {},
        end(data) {
          call.stdin = data;
          if (onRun) onRun(call);
          if (error) callback(error, stdout ?? "", "");
          else callback(null, stdout ?? "", "");
        },
      },
    };
  };
  return { calls, impl };
}

test("git checkout: newer release is available", async (t) => {
  const base = gitCheckoutRoot(t, "0.5.2");
  const requests = [];
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return response(200, release());
    },
  });
  assert.deepEqual(Object.keys(result).sort(), RESPONSE_KEYS);
  assert.equal(result.checkedAt, FIXED_NOW);
  assert.equal(result.currentVersion, "0.5.2");
  assert.equal(result.latestVersion, "0.6.0");
  assert.equal(result.latestTag, "v0.6.0");
  assert.equal(result.available, true);
  assert.equal(result.packaged, false);
  assert.equal(result.releaseUrl, "https://github.com/when27/agent-hub/releases/tag/v0.6.0");
  assert.equal(result.message, "Agent Hub 0.6.0 is available");
  assert.equal(result.warning, null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, RELEASE_API);
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(requests[0].options.headers["User-Agent"], "agent-hub");
  assert.deepEqual(Object.keys(requests[0].options.headers).sort(), ["Accept", "User-Agent"]);
  assert(requests[0].options.signal, "release check has a timeout signal");
});

test("git checkout: same release is up to date", async (t) => {
  const base = gitCheckoutRoot(t, "0.5.2");
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(200, release({ tag_name: "v0.5.2" })),
  });
  assert.equal(result.available, false);
  assert.equal(result.latestVersion, "0.5.2");
  assert.equal(result.latestTag, "v0.5.2");
  assert.equal(result.message, "Up to date");
  assert.equal(result.warning, null);
});

test("git checkout: older release is not offered", async (t) => {
  const base = gitCheckoutRoot(t, "0.5.2");
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(200, release({ tag_name: "v0.5.0" })),
  });
  assert.equal(result.available, false);
  assert.equal(result.latestVersion, "0.5.0");
  assert.equal(result.latestTag, "v0.5.0");
  assert.equal(result.message, "Up to date");
});

test("git checkout: 404 reports no published release", async (t) => {
  const base = gitCheckoutRoot(t);
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(404, {}),
  });
  assert.equal(result.available, false);
  assert.equal(result.message, "No published release yet");
  assert.equal(result.warning, null);
  assert.equal(result.latestVersion, null);
  assert.equal(result.latestTag, null);
  assert.equal(result.releaseUrl, RELEASES_PAGE);
});

test("git checkout: server failure reports a warning without throwing", async (t) => {
  const base = gitCheckoutRoot(t);
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(500, {}),
  });
  assert.equal(result.available, false);
  assert.equal(result.warning, "Cannot check for a new release (GitHub answered 500).");
  assert.equal(result.packaged, false);
  assert.deepEqual(Object.keys(result).sort(), RESPONSE_KEYS);
});

test("git checkout: network failure reports a warning without throwing", async (t) => {
  const base = gitCheckoutRoot(t);
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(result.available, false);
  assert.match(result.warning, /Cannot reach GitHub/);
  assert.equal(result.warning.includes("offline"), false);
});

test("git checkout: malformed JSON reports a warning without throwing", async (t) => {
  const base = gitCheckoutRoot(t);
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(200, new SyntaxError("bad json")),
  });
  assert.equal(result.available, false);
  assert.equal(result.warning, MALFORMED_WARNING);
});

test("git checkout: draft and prerelease releases are ignored", async (t) => {
  const base = gitCheckoutRoot(t);
  for (const flag of ["draft", "prerelease"]) {
    const result = await checkGitHubRelease({
      hubRoot: base,
      now: () => FIXED_NOW,
      fetchImpl: async () => response(200, release({ tag_name: "v9.0.0", [flag]: true })),
    });
    assert.equal(result.available, false);
    assert.equal(result.warning, MALFORMED_WARNING);
    assert.equal(result.latestTag, null);
    assert.equal(result.latestVersion, null);
  }
});

test("git checkout: untrusted release URL falls back to the releases page", async (t) => {
  const base = gitCheckoutRoot(t);
  for (const url of [
    "https://evil.example/when27/agent-hub/releases/tag/v0.6.0",
    "https://github.com/someone-else/agent-hub/releases/tag/v0.6.0",
    "http://github.com/when27/agent-hub/releases/tag/v0.6.0",
  ]) {
    const result = await checkGitHubRelease({
      hubRoot: base,
      now: () => FIXED_NOW,
      fetchImpl: async () => response(200, release({ html_url: url })),
    });
    assert.equal(result.available, true);
    assert.equal(result.releaseUrl, RELEASES_PAGE);
  }
});

test("packaged install: uses marker version and normalizes the release check", async (t) => {
  const base = packagedRoot(t);
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () =>
      response(200, release({
        assets: [{
          name: "agent-hub.json.gz",
          state: "uploaded",
          digest: "sha256:" + "a".repeat(64),
        }],
      })),
  });
  assert.deepEqual(Object.keys(result).sort(), RESPONSE_KEYS);
  assert.equal(result.packaged, true);
  assert.equal(result.checkedAt, FIXED_NOW);
  assert.equal(result.currentVersion, "0.5.2");
  assert.equal(result.latestVersion, "0.6.0");
  assert.equal(result.latestTag, "v0.6.0");
  assert.equal(result.available, true);
  assert.equal(result.releaseUrl, "https://github.com/when27/agent-hub/releases/tag/v0.6.0");
  assert.match(result.message, /Agent Hub 0\.6\.0 is available/);
  assert.equal(result.warning, null);
});

test("packaged install: up to date, offline and missing release are normalized", async (t) => {
  const base = packagedRoot(t);
  const same = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(200, release({ tag_name: "v0.5.2" })),
  });
  assert.equal(same.packaged, true);
  assert.equal(same.available, false);
  assert.equal(same.latestVersion, "0.5.2");
  assert.equal(same.latestTag, "v0.5.2");
  assert.equal(same.message, "Up to date");
  assert.equal(same.warning, null);

  const offline = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(offline.packaged, true);
  assert.equal(offline.available, false);
  assert.match(offline.warning, /Cannot reach GitHub/);
  assert.equal(offline.releaseUrl, null);

  const missing = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(404, {}),
  });
  assert.equal(missing.packaged, true);
  assert.equal(missing.available, false);
  assert.equal(missing.message, "No published release yet");
  assert.equal(missing.warning, null);
});

test("packaged install: marker without a version uses the one in package.json", async (t) => {
  for (const marker of [{}, { version: "  " }]) {
    const base = packagedRoot(t, marker, "0.5.2");
    const result = await checkGitHubRelease({
      hubRoot: base,
      now: () => FIXED_NOW,
      fetchImpl: async () => response(200, release()),
    });
    assert.equal(result.packaged, true);
    assert.equal(result.currentVersion, "0.5.2");
    assert.equal(result.warning, null);
  }
});

test("git checkout: missing or unparseable installed version does not blame GitHub", async (t) => {
  const missing = gitCheckoutRoot(t, null);
  const unparseable = gitCheckoutRoot(t, "not-a-version");
  const malformed = tempRoot(t);
  fs.writeFileSync(join(malformed, "package.json"), "{ not json");
  const cases = [
    { base: missing, currentVersion: "" },
    { base: unparseable, currentVersion: "not-a-version" },
    { base: malformed, currentVersion: "" },
  ];
  for (const { base, currentVersion } of cases) {
    const result = await checkGitHubRelease({
      hubRoot: base,
      now: () => FIXED_NOW,
      fetchImpl: async () => response(200, release()),
    });
    assert.deepEqual(Object.keys(result).sort(), RESPONSE_KEYS);
    assert.equal(result.currentVersion, currentVersion);
    assert.equal(result.latestVersion, "0.6.0");
    assert.equal(result.latestTag, "v0.6.0");
    assert.equal(result.releaseUrl, "https://github.com/when27/agent-hub/releases/tag/v0.6.0");
    assert.equal(result.available, false);
    assert.equal(result.packaged, false);
    assert.equal(result.warning, "Could not determine the installed Agent Hub version.");
    assert.notEqual(result.warning, MALFORMED_WARNING);
  }
});

test("git checkout: malformed latest release tag still blames GitHub", async (t) => {
  const base = gitCheckoutRoot(t, "0.5.2");
  const result = await checkGitHubRelease({
    hubRoot: base,
    now: () => FIXED_NOW,
    fetchImpl: async () => response(200, release({ tag_name: "not-a-tag" })),
  });
  assert.equal(result.available, false);
  assert.equal(result.warning, MALFORMED_WARNING);
});

test("runUpdateSubprocess: returns events from the request script", async () => {
  const events = [{ type: "step", name: "check" }, { type: "done" }];
  const { calls, impl } = mockedExecFile({ stdout: JSON.stringify(events) });
  const result = await runUpdateSubprocess({
    hubRoot: "C:\\fake-root",
    nodeCommand: "fake-node",
    timeoutMs: 12345,
    execFileImpl: impl,
  });
  assert.deepEqual(result, { ok: true, events });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "fake-node");
  assert.deepEqual(calls[0].args, [fileURLToPath(new URL("./request.js", import.meta.url))]);
  assert.equal(calls[0].options.cwd, "C:\\fake-root");
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.timeout, 12345);
  assert.equal(calls[0].stdin, JSON.stringify({ action: "update" }));
});

test("runUpdateSubprocess: returns the error message from the request script", async () => {
  const { impl } = mockedExecFile({
    stdout: JSON.stringify({ error: "Cannot check origin/main. Check Git access or use --local." }),
  });
  const result = await runUpdateSubprocess({ execFileImpl: impl });
  assert.deepEqual(result, {
    ok: false,
    error: "Cannot check origin/main. Check Git access or use --local.",
  });
});

test("runUpdateSubprocess: process failure returns the generic error", async () => {
  const { impl } = mockedExecFile({ error: new Error("timed out") });
  const result = await runUpdateSubprocess({ execFileImpl: impl });
  assert.deepEqual(result, { ok: false, error: UPDATE_FAILED });
});

test("runUpdateSubprocess: malformed output and synchronous throws return the generic error", async () => {
  const malformed = mockedExecFile({ stdout: "not json" });
  const first = await runUpdateSubprocess({ execFileImpl: malformed.impl });
  assert.deepEqual(first, { ok: false, error: UPDATE_FAILED });

  const second = await runUpdateSubprocess({
    execFileImpl: () => {
      throw new Error("spawn failed");
    },
  });
  assert.deepEqual(second, { ok: false, error: UPDATE_FAILED });
});

test("classifyUpdateEvents requires a positively confirmed applied update", () => {
  const cases = [
    ["packaged update", [{ id: "source", status: "info", message: "Updated to Agent Hub 1.2.0 successfully." }], "updated"],
    ["git fast-forward", [{ id: "source", status: "info", message: "Fast-forward 11111111 → 22222222" }], "updated"],
    ["up to date", [{ id: "source", status: "info", message: "Up to date" }], "current"],
    ["no published release", [{ id: "source", status: "info", message: "No published release yet" }], "current"],
    ["source warning", [{ id: "source", status: "warning", message: "Cannot reach GitHub." }], "warning"],
    ["manager warning", [{ id: "manager", status: "warning", message: "Recovered interrupted transaction" }], "warning"],
    ["error status", [{ id: "source", status: "error", message: "Update failed." }], "warning"],
  ];
  for (const [name, events, outcome] of cases) {
    const result = classifyUpdateEvents(events);
    assert.equal(result.outcome, outcome, name);
    if (outcome === "warning") assert.equal(typeof result.error, "string", name);
  }
  for (const events of [
    [],
    undefined,
    null,
    "not an array",
    [{}],
    [{ id: "source", status: "available", message: "Update available" }],
    [{ id: "source", status: "info", message: "Something else happened" }],
  ]) {
    const result = classifyUpdateEvents(events);
    assert.equal(result.outcome, "warning", JSON.stringify(events));
    assert.equal(result.error, "Update did not install a new version.", JSON.stringify(events));
  }
});

function fakeUpdateChild() {
  const child = new EventEmitter();
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const inputs = [];
  stdin.end = (data) => { inputs.push(data); };
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  const kills = [];
  child.kill = (...args) => { kills.push(args); return true; };
  const write = (stream, chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length) stream.emit("data", buf);
  };
  return {
    child, stdin, stdout, stderr, inputs, kills, write,
    close: (code = 0) => child.emit("close", code),
  };
}

test("runUpdateSubprocess: streaming progress decodes a split multibyte character", async () => {
  const fake = fakeUpdateChild();
  const progress = [];
  const run = runUpdateSubprocess({
    nodeCommand: "fake-node",
    hubRoot: "C:\\fake-root",
    spawnImpl: () => fake.child,
    onProgress: (item) => progress.push(item),
  });
  assert.equal(fake.inputs.length, 1);
  assert.deepEqual(JSON.parse(fake.inputs[0]), { action: "update", reportProgress: true });
  const line = `AGENT_HUB_PROGRESS ${JSON.stringify({ stage: "Downloading Agent Hub 1.2.0…", percent: 42.4 })}\n`;
  const bytes = Buffer.from(line, "utf8");
  const splitAt = bytes.indexOf(Buffer.from("…", "utf8")) + 1;
  assert.ok(splitAt > 0);
  fake.write(fake.stderr, bytes.subarray(0, splitAt));
  fake.write(fake.stderr, bytes.subarray(splitAt));
  fake.write(fake.stdout, "[]");
  fake.close(0);
  assert.deepEqual(await run, { ok: true, events: [] });
  assert.deepEqual(progress, [{ stage: "Downloading Agent Hub 1.2.0…", percent: 42 }]);
  assert.equal(JSON.stringify(progress).includes("\uFFFD"), false);
});

test("runUpdateSubprocess: malformed and oversized progress lines are ignored", async () => {
  const fake = fakeUpdateChild();
  const progress = [];
  const run = runUpdateSubprocess({
    spawnImpl: () => fake.child,
    onProgress: (item) => progress.push(item),
  });
  const stage = (text, percent) => `AGENT_HUB_PROGRESS ${JSON.stringify({ stage: text, percent })}\n`;
  fake.write(
    fake.stderr,
    `${stage("Checking release…", 8)}AGENT_HUB_PROGRESS {not json}\n`
      + `AGENT_HUB_PROGRESS {"stage":5,"percent":50}\n`
      + `AGENT_HUB_PROGRESS {"stage":"   ","percent":50}\n`
      + `not a progress line\n${"x".repeat(9000)}`,
  );
  fake.write(fake.stderr, `\n${stage("Installing…", 58)}`);
  fake.write(fake.stdout, "[]");
  fake.close(0);
  assert.deepEqual(await run, { ok: true, events: [] });
  assert.deepEqual(progress, [
    { stage: "Checking release…", percent: 8 },
    { stage: "Installing…", percent: 58 },
  ]);
});

test("runUpdateSubprocess: nonzero exit and oversized stdout fail", async () => {
  const failed = fakeUpdateChild();
  const failedRun = runUpdateSubprocess({ spawnImpl: () => failed.child });
  failed.write(failed.stdout, "[]");
  failed.close(2);
  assert.deepEqual(await failedRun, { ok: false, error: UPDATE_FAILED });

  const huge = fakeUpdateChild();
  const hugeRun = runUpdateSubprocess({ spawnImpl: () => huge.child });
  huge.write(huge.stdout, Buffer.alloc(2 * 1024 * 1024, 0x78));
  huge.write(huge.stdout, Buffer.alloc(2 * 1024 * 1024 + 1, 0x78));
  huge.close(0);
  assert.deepEqual(await hugeRun, { ok: false, error: UPDATE_FAILED });
});

test("runUpdateSubprocess: timeout kills the child, waits for close, and ignores late progress", async (t) => {
  const guard = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(guard));
  const fake = fakeUpdateChild();
  const progress = [];
  const kills = [];
  let killSeenResolve;
  const killSeen = new Promise((resolve) => { killSeenResolve = resolve; });
  fake.child.kill = (...args) => { kills.push(args); killSeenResolve(); return true; };
  const run = runUpdateSubprocess({
    spawnImpl: () => fake.child,
    onProgress: (item) => progress.push(item),
    timeoutMs: 25,
    killGraceMs: 50,
  });
  await killSeen;
  assert.deepEqual(kills, [[]]);
  fake.write(fake.stderr, `AGENT_HUB_PROGRESS ${JSON.stringify({ stage: "Late progress", percent: 99 })}\n`);
  let settled = false;
  run.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, "waits for child close after kill");
  fake.close(0);
  assert.deepEqual(await run, { ok: false, error: UPDATE_FAILED });
  assert.deepEqual(progress, []);
});

test("runUpdateSubprocess: timeout resolves after the kill grace when no close arrives", async (t) => {
  const guard = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(guard));
  const fake = fakeUpdateChild();
  const progress = [];
  const kills = [];
  fake.child.kill = (...args) => { kills.push(args); return true; };
  const result = await runUpdateSubprocess({
    spawnImpl: () => fake.child,
    onProgress: (item) => progress.push(item),
    timeoutMs: 15,
    killGraceMs: 15,
  });
  assert.deepEqual(result, { ok: false, error: UPDATE_FAILED });
  assert.ok(kills.length >= 1);
  assert.deepEqual(kills[0], []);
  assert.deepEqual(progress, []);
});
