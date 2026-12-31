import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { checkRelease } from "./source.js";
import { payloadId } from "./payload.js";
import { root } from "./platform.js";
import {
  downloadVerified,
  downloadReleasePayload,
  findReleaseAsset,
  releasePackageUrl,
  releaseVersionFromTag,
} from "./self-update.js";

const bootstrapScript = join(root, "packaging", "bootstrap.mjs");
const runtimeManifest = fs.readFileSync(join(root, "packaging", "node-runtime.json"), "utf8");
const RELEASE_API = "https://api.github.com/repos/when27/agent-hub/releases/latest";
let runCounter = 0;

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub self update ")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 }));
  const home = join(base, "home with space");
  fs.mkdirSync(home, { recursive: true });
  return { base, home };
}

function makePayload(files, options = {}) {
  const entries = Object.entries(files)
    .map(([path, content]) => {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
      return { path, sha256: hash(bytes), data: bytes.toString("base64") };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: 1,
    name: "agent-hub",
    version: options.version ?? "0.1.0",
    commit: options.commit ?? "a".repeat(40),
    builtAt: options.builtAt ?? "2026-01-01T00:00:00.000Z",
    id: payloadId(entries),
    files: entries,
  };
}

function encode(payload) {
  return gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
}

function writePayloadFile(base, bytes) {
  const file = join(base, "payload-" + ++runCounter + ".json.gz");
  fs.writeFileSync(file, bytes);
  return file;
}

function bootstrapEnv(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

function installPayload(base, home, payloadBytes) {
  const payloadFile = writePayloadFile(base, payloadBytes);
  const outFile = join(base, "bootstrap-" + runCounter + ".out");
  const errFile = join(base, "bootstrap-" + runCounter + ".err");
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  let result;
  try {
    result = spawnSync(process.execPath, [bootstrapScript, "--payload", payloadFile], {
      cwd: home,
      env: bootstrapEnv(home),
      stdio: ["ignore", outFd, errFd],
      windowsHide: true,
      timeout: 60000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stderr = fs.readFileSync(errFile, "utf8");
  assert.equal(result.status, 0, stderr);
  return fs.readFileSync(outFile, "utf8");
}

function response(status, body, url) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: { get: () => null },
    async json() {
      if (body instanceof Error) throw body;
      return body;
    },
    body: Buffer.isBuffer(body) ? [body] : null,
  };
}

function releaseFor(tag, payloadBytes, extra = {}) {
  const digest = hash(payloadBytes);
  return {
    tag_name: tag,
    html_url: "https://github.com/when27/agent-hub/releases/tag/" + tag,
    draft: false,
    prerelease: false,
    assets: [
      {
        name: "agent-hub.json.gz",
        state: "uploaded",
        digest: "sha256:" + digest,
        browser_download_url:
          "https://github.com/when27/agent-hub/releases/download/" + tag + "/agent-hub.json.gz",
      },
    ],
    ...extra,
  };
}

function fakeFetch(release, payloadBytes, calls = []) {
  const assetUrl = "https://github.com/when27/agent-hub/releases/download/" + release.tag_name +
    "/agent-hub.json.gz";
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    if (url === RELEASE_API) return response(200, release);
    if (url === assetUrl)
      return response(200, payloadBytes, "https://github.com/when27/agent-hub/releases/download/" +
        release.tag_name + "/agent-hub.json.gz");
    return response(404, {});
  };
  return fetcher;
}

function baseFiles(version, extra = {}) {
  return {
    "packaging/bootstrap.mjs": fs.readFileSync(bootstrapScript, "utf8"),
    "packaging/node-runtime.json": runtimeManifest,
    "bin/agent-hub.js": "console.log('" + version + "');\n",
    "package.json": JSON.stringify({ name: "agent-hub", version }) + "\n",
    "package-lock.json":
      JSON.stringify({
        name: "agent-hub",
        version,
        lockfileVersion: 3,
        packages: { "": { name: "agent-hub", version } },
      }) + "\n",
    "agents.config.json": '{"shipped":' + (version === "0.1.0" ? 1 : 2) + "}\n",
    "skills/demo/SKILL.md": "skill " + version + "\n",
    "local/.env.example": "GEMINI_API_KEY=\n",
    ...extra,
  };
}

test("release checks accept only stable official tags and select the verified package asset", async (t) => {
  const { base } = fixture(t);
  fs.writeFileSync(join(base, ".agent-hub-package.json"), JSON.stringify({
    version: "0.1.0",
    commit: "a".repeat(40),
  }));
  const payload = encode(makePayload(baseFiles("0.2.0"), { version: "0.2.0" }));
  const valid = releaseFor("v0.2.0", payload);
  assert.deepEqual(
    findReleaseAsset(valid, "v0.2.0"),
    {
      name: "agent-hub.json.gz",
      digest: hash(payload),
      url: "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
    },
  );
  assert.equal(releaseVersionFromTag("v0.2.0"), "0.2.0");
  assert.equal(releaseVersionFromTag("v0.2.0-rc.1"), null);
  assert.equal(
    releasePackageUrl("v0.2.0"),
    "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
  );
  assert.equal(releasePackageUrl("v0.2.0/evil"), null);

  for (const release of [
    { ...valid, draft: true },
    { ...valid, prerelease: true },
    { ...valid, tag_name: "v0.2.0-rc.1" },
  ]) {
    const result = await checkRelease({ cwd: base, fetch: async () => response(200, release) });
    assert.equal(result.available, false);
    assert.equal(result.malformed, true);
    assert.match(result.warning, /unexpected release/);
  }
  const accepted = await checkRelease({ cwd: base, fetch: async () => response(200, valid) });
  assert.equal(accepted.available, true);
  assert.equal(accepted.asset.url, "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz");

  for (const mutate of [
    (release) => delete release.assets,
    (release) => (release.assets = [release.assets[0], { ...release.assets[0] }]),
    (release) => (release.assets[0].digest = "sha256:" + "z".repeat(64)),
    (release) => (release.assets[0].digest = "md5:abc"),
    (release) => (release.assets[0].state = "starter"),
    (release) => (release.assets[0].name = "AgentHub.exe"),
  ]) {
    const release = structuredClone(valid);
    mutate(release);
    assert.equal(findReleaseAsset(release, "v0.2.0"), null);
  }
  const spoofed = structuredClone(valid);
  spoofed.assets[0].browser_download_url = "https://evil.example/agent-hub.json.gz";
  assert.equal(
    findReleaseAsset(spoofed, "v0.2.0").url,
    "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
  );
});

test("release downloads fail closed on integrity, version, transport and archive problems", async () => {
  const payload = makePayload(baseFiles("0.2.0"), { version: "0.2.0" });
  const payloadBytes = encode(payload);
  const release = releaseFor("v0.2.0", payloadBytes);
  const asset = findReleaseAsset(release, "v0.2.0");
  const calls = [];
  const ok = await downloadReleasePayload({
    tag: "v0.2.0",
    asset,
    fetch: fakeFetch(release, payloadBytes, calls),
  });
  assert.equal(ok.bytes.length, payloadBytes.length);
  assert.equal(ok.metadata.id, payload.id);
  const future = encode(makePayload(baseFiles("0.2.0", {
    "package.json": JSON.stringify({ name: "agent-hub", version: "0.2.0", engines: { node: ">=999" } }),
  }), { version: "0.2.0" }));
  await assert.rejects(downloadReleasePayload({
    tag: "v0.2.0",
    asset: { ...asset, digest: hash(future) },
    fetch: async () => response(200, future),
  }), /compatible Node runtime/);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
  );

  await assert.rejects(
    downloadReleasePayload({
      tag: "v0.2.0",
      asset,
      fetch: async () => response(200, Buffer.concat([payloadBytes, Buffer.from("x")])),
    }),
    /failed its integrity check/,
  );
  const other = makePayload(baseFiles("0.3.0"), { version: "0.3.0" });
  await assert.rejects(
    downloadReleasePayload({
      tag: "v0.2.0",
      asset: { ...asset, digest: hash(encode(other)) },
      fetch: async () => response(200, encode(other)),
    }),
    /does not match the release/,
  );
  await assert.rejects(
    downloadReleasePayload({
      tag: "v0.2.0",
      asset: { ...asset, digest: hash(Buffer.from("not gzip")) },
      fetch: async () => response(200, Buffer.from("not gzip")),
    }),
    /package is damaged/,
  );
  await assert.rejects(
    downloadReleasePayload({
      tag: "v0.2.0",
      asset,
      fetch: async () => response(200, payloadBytes, "http://evil.example/agent-hub.json.gz"),
    }),
    /not downloaded over HTTPS/,
  );
  await assert.rejects(
    downloadReleasePayload({
      tag: "v0.2.0",
      asset,
      fetch: async () => response(503, {}),
    }),
    /GitHub answered 503/,
  );
  await assert.rejects(
    downloadReleasePayload({
      tag: "v0.2.0",
      asset: { ...asset, url: "https://evil.example/agent-hub.json.gz" },
      fetch: async () => response(200, payloadBytes),
    }),
    /cannot be verified/,
  );
});

test("downloadVerified applies the same checks with a fitting label", async () => {
  const bytes = Buffer.from("verified bundle bytes");
  const digest = hash(bytes);
  const url = "https://github.com/when27/agent-hub/releases/download/v0.2.0/native.tar.gz";
  const calls = [];
  const ok = await downloadVerified({
    url,
    sha256: digest,
    maxBytes: 1024,
    label: "Test bundle",
    fetch: async (target, options) => {
      calls.push({ target, options });
      return {
        status: 200,
        ok: true,
        url: target,
        headers: { get: () => null },
        body: [bytes],
      };
    },
  });
  assert.ok(ok.equals(bytes));
  assert.equal(calls[0].target, url);
  assert.equal(calls[0].options.headers["User-Agent"], "agent-hub");
  assert.ok(calls[0].options.signal instanceof AbortSignal);

  const response = (overrides = {}) => ({
    status: 200,
    ok: true,
    url,
    headers: { get: () => null },
    body: [bytes],
    ...overrides,
  });
  const rejectWith = async (options, pattern) => {
    await assert.rejects(
      downloadVerified({ url, sha256: digest, maxBytes: 1024, label: "Test bundle", ...options }),
      pattern,
    );
  };
  await rejectWith({ fetch: async () => { throw new Error("offline"); } }, /Cannot download the Test bundle\. Check the internet connection\./);
  await rejectWith({ fetch: null }, /Cannot download the Test bundle\. Check the internet connection\./);
  await rejectWith({ fetch: async () => response({ status: 404, ok: false }) }, /Cannot download the Test bundle \(GitHub answered 404\)\./);
  await rejectWith({ fetch: async () => response({ url: "http://evil.example/native.tar.gz" }) }, /Test bundle was not downloaded over HTTPS/);
  await rejectWith(
    { fetch: async () => response({ headers: { get: () => "9999" } }) },
    /The Test bundle package is unreasonably large\. Nothing was changed\./,
  );
  await rejectWith(
    { fetch: async () => response({ body: [bytes, Buffer.from("extra")] }), maxBytes: bytes.length + 1 },
    /The Test bundle package is empty or unreasonably large\. Nothing was changed\./,
  );
  await rejectWith(
    { fetch: async () => response({ body: [] }) },
    /The Test bundle package is empty or unreasonably large\. Nothing was changed\./,
  );
  await rejectWith(
    { sha256: "0".repeat(64), fetch: async () => response() },
    /The Test bundle package failed its integrity check\. Nothing was changed\./,
  );
  await rejectWith(
    { sha256: "bad", fetch: async () => response() },
    /The Test bundle package cannot be verified\. Nothing was changed\./,
  );
  await rejectWith(
    { fetch: async () => ({ status: "bad" }) },
    /Cannot download the Test bundle\. GitHub returned an unexpected response\./,
  );
  await rejectWith(
    { fetch: async () => response({ body: (function* () { throw new Error("reset"); })() }) },
    /Cannot download the Test bundle\. Check the internet connection\./,
  );
});

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function slowBody(chunks, intervalMs, signal) {
  return (async function* () {
    for (const chunk of chunks) {
      await wait(intervalMs, signal);
      yield chunk;
    }
  })();
}

function stalledBody(signal) {
  return (async function* () {
    yield Buffer.from("first");
    await new Promise((_, reject) => {
      if (signal.aborted) return reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  })();
}

test("downloadVerified keeps reading small chunks longer than stallMs", { timeout: 15000 }, async () => {
  const chunks = Array.from({ length: 20 }, (_, index) => Buffer.from([index]));
  const bytes = Buffer.concat(chunks);
  const url = "https://github.com/when27/agent-hub/releases/download/v0.2.0/native.tar.gz";
  const stallMs = 200;
  const started = performance.now();
  const result = await downloadVerified({
    url,
    sha256: hash(bytes),
    maxBytes: 1024,
    label: "Test bundle",
    stallMs,
    fetch: async (target, options) => ({
      status: 200,
      ok: true,
      url: target,
      headers: { get: () => null },
      body: slowBody(chunks, stallMs / 10, options.signal),
    }),
  });
  const elapsed = performance.now() - started;
  assert.ok(result.equals(bytes));
  assert.ok(elapsed > stallMs, `download took ${elapsed} ms, expected more than ${stallMs} ms`);
});

test("downloadVerified gives up when the stream stops sending", { timeout: 15000 }, async () => {
  const url = "https://github.com/when27/agent-hub/releases/download/v0.2.0/native.tar.gz";
  const stallMs = 150;
  const started = performance.now();
  let signal;
  await assert.rejects(
    downloadVerified({
      url,
      sha256: "0".repeat(64),
      maxBytes: 1024,
      label: "Test bundle",
      stallMs,
      fetch: async (target, options) => {
        signal = options.signal;
        return {
          status: 200,
          ok: true,
          url: target,
          headers: { get: () => null },
          body: stalledBody(options.signal),
        };
      },
    }),
    { message: "Cannot download the Test bundle. Check the internet connection." },
  );
  const elapsed = performance.now() - started;
  assert.equal(signal.aborted, true);
  assert.ok(elapsed >= stallMs / 2, `gave up after ${elapsed} ms, expected about ${stallMs} ms`);
});

test("packaged update verifies, applies and preserves user files before reporter returns", async (t) => {
  const { base, home } = fixture(t);
  const oldPayload = makePayload(baseFiles("0.1.0"), { version: "0.1.0" });
  installPayload(base, home, encode(oldPayload));
  const appRoot = join(home, ".agent-hub", "app");
  fs.writeFileSync(join(appRoot, "agents.config.json"), '{"mine":true}\n');
  fs.writeFileSync(join(appRoot, "skills", "demo", "SKILL.md"), "my skill\n");
  fs.writeFileSync(join(appRoot, "local", "keep.txt"), "keep me\n");

  const newPayload = makePayload(baseFiles("0.2.0"), {
    version: "0.2.0",
    commit: "b".repeat(40),
    builtAt: "2026-06-01T00:00:00.000Z",
  });
  const newBytes = encode(newPayload);
  const release = releaseFor("v0.2.0", newBytes);
  const calls = [];
  const reports = [];
  const entries = [];
  const workDir = join(base, "manager-state");
  await (await import("./source.js")).updateSource({
    action: "update",
    root: appRoot,
    home,
    dir: workDir,
    env: {},
    fetch: fakeFetch(release, newBytes, calls),
    report: (id, message, status) => reports.push({ id, message, status }),
  }, { record: (entry) => entries.push(entry) });

  assert.deepEqual(calls.map((call) => call.url), [
    RELEASE_API,
    "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "package");
  assert.equal(entries[0].before.version, "0.1.0");
  assert.equal(entries[0].after.version, "0.2.0");
  assert.equal(entries[0].after.id, newPayload.id);
  assert.equal(
    JSON.parse(fs.readFileSync(join(appRoot, ".agent-hub-package.json"), "utf8")).version,
    "0.2.0",
  );
  assert.equal(
    fs.readFileSync(join(appRoot, "package.json"), "utf8"),
    JSON.stringify({ name: "agent-hub", version: "0.2.0" }) + "\n",
  );
  assert.equal(fs.readFileSync(join(appRoot, "agents.config.json"), "utf8"), '{"mine":true}\n');
  assert.equal(fs.readFileSync(join(appRoot, "agents.config.json.new"), "utf8"), '{"shipped":2}\n');
  assert.equal(fs.readFileSync(join(appRoot, "skills", "demo", "SKILL.md"), "utf8"), "my skill\n");
  assert.equal(fs.readFileSync(join(appRoot, "skills", "demo", "SKILL.md.new"), "utf8"), "skill 0.2.0\n");
  assert.equal(fs.readFileSync(join(appRoot, "local", "keep.txt"), "utf8"), "keep me\n");
  assert.deepEqual(fs.readdirSync(workDir), []);
  assert(reports.some((report) => /Downloading and verifying Agent Hub 0\.2\.0/.test(report.message)));
  assert(reports.some((report) => /Installed Agent Hub 0\.2\.0 release package/.test(report.message)));

  // The same release with tampered bytes must not change the installed copy.
  const { base: base2, home: home2 } = fixture(t);
  installPayload(base2, home2, encode(oldPayload));
  const appRoot2 = join(home2, ".agent-hub", "app");
  const calls2 = [];
  const entries2 = [];
  await assert.rejects(
    (await import("./source.js")).updateSource({
      action: "update",
      root: appRoot2,
      home: home2,
      dir: join(base2, "manager-state"),
      env: {},
      fetch: fakeFetch(release, Buffer.concat([newBytes, Buffer.from("tampered")]), calls2),
      report: () => {},
    }, { record: (entry) => entries2.push(entry) }),
    /failed its integrity check/,
  );
  assert.equal(entries2.length, 0);
  assert.equal(
    JSON.parse(fs.readFileSync(join(appRoot2, ".agent-hub-package.json"), "utf8")).version,
    "0.1.0",
  );
  assert.equal(fs.readFileSync(join(appRoot2, "package.json"), "utf8").includes("0.2.0"), false);
  assert.equal(calls2.length, 2);
  assert.equal(fs.existsSync(join(base2, "manager-state")), false);

  // An installed copy without its bootstrap script refuses before downloading the asset.
  const { base: base3, home: home3 } = fixture(t);
  installPayload(base3, home3, encode(oldPayload));
  const appRoot3 = join(home3, ".agent-hub", "app");
  fs.rmSync(join(appRoot3, "packaging", "bootstrap.mjs"));
  const calls3 = [];
  await assert.rejects(
    (await import("./source.js")).updateSource({
      action: "update",
      root: appRoot3,
      home: home3,
      dir: join(base3, "manager-state"),
      env: {},
      fetch: fakeFetch(release, newBytes, calls3),
      report: () => {},
    }, { record() {} }),
    /packaging\/bootstrap\.mjs is missing/,
  );
  assert.equal(calls3.length, 1);
  assert.equal(calls3[0].url, RELEASE_API);
});

test("an interrupted package install resumes the same release version", async (t) => {
  const { base, home } = fixture(t);
  const oldPayload = makePayload(baseFiles("0.1.0"), { version: "0.1.0" });
  installPayload(base, home, encode(oldPayload));
  const appRoot = join(home, ".agent-hub", "app");
  const markerPath = join(appRoot, ".agent-hub-package.json");
  const partial = {
    ...JSON.parse(fs.readFileSync(markerPath, "utf8")),
    version: "0.2.0",
    status: "installing",
    previousVersion: "0.1.0",
  };
  fs.writeFileSync(markerPath, JSON.stringify(partial));
  const newPayload = makePayload(baseFiles("0.2.0"), {
    version: "0.2.0",
    commit: "c".repeat(40),
    builtAt: "2026-06-01T00:00:00.000Z",
  });
  const newBytes = encode(newPayload);
  const release = releaseFor("v0.2.0", newBytes);
  const checked = await checkRelease({
    cwd: appRoot,
    fetch: fakeFetch(release, newBytes),
  });
  assert.equal(checked.available, true);
  assert.equal(checked.resume, true);
  const older = await checkRelease({
    cwd: appRoot,
    fetch: fakeFetch(releaseFor("v0.1.5", newBytes), newBytes),
  });
  assert.equal(older.available, false);
  assert.match(older.warning, /Interrupted/);
  const entries = [];
  await (await import("./source.js")).updateSource({
    action: "update",
    root: appRoot,
    home,
    dir: join(base, "manager-state"),
    env: {},
    fetch: fakeFetch(release, newBytes),
    report: () => {},
  }, { record: (entry) => entries.push(entry) });
  assert.equal(entries[0].before.version, "0.1.0");
  assert.equal(entries[0].after.version, "0.2.0");
  const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  assert.equal(marker.version, "0.2.0");
  assert.equal(marker.status, "complete");
  assert.equal(fs.readFileSync(join(appRoot, "package.json"), "utf8").includes("0.2.0"), true);
});

function packagedAppFixture(t) {
  const { base, home } = fixture(t);
  const files = {
    "packaging/bootstrap.mjs": fs.readFileSync(bootstrapScript, "utf8"),
    "packaging/node-runtime.json": runtimeManifest,
    "package.json": JSON.stringify({ name: "agent-hub", version: "1.0.0", type: "module" }) + "\n",
    "package-lock.json":
      JSON.stringify({
        name: "agent-hub",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: { "": { name: "agent-hub", version: "1.0.0" } },
      }) + "\n",
    "agents.config.json": '{"shipped":1}\n',
    "bin/agent-hub.js": "// v1\n",
    "dsh/helper.js": "// v1\n",
    "skills/core.md": "v1\n",
    "local/.env.example": "GEMINI_API_KEY=\n",
    "src/locks.js": fs.readFileSync(join(root, "src", "locks.js"), "utf8"),
    "src/runtime-mode.js": fs.readFileSync(join(root, "src", "runtime-mode.js"), "utf8"),
    "src/native-files.js": fs.readFileSync(join(root, "src", "native-files.js"), "utf8"),
    "src/limited-body.js": fs.readFileSync(join(root, "src", "limited-body.js"), "utf8"),
    "src/openai-api/key.js": fs.readFileSync(join(root, "src", "openai-api", "key.js"), "utf8"),
    "src/updater/probe.js": "export async function probe(){}\n",
    "src/updater/components/sample/manifest.json": '{"id":"sample","order":1,"version":1}\n',
    "src/updater/components/sample/index.js":
      'export function plan(ctx){ctx.report("sample","old component release")}\n',
  };
  for (const name of [
    "manager.js",
    "phase.js",
    "transaction.js",
    "runtime.js",
    "source.js",
    "self-update.js",
    "payload.js",
    "platform.js",
    "origin.js",
    "components.js",
    "cleanup.js",
    "checks.js",
    "autostart.js",
    "process-start.js",
    "own-connection.js",
    "failure.js",
    "actions.js",
    "auto-update.js",
    "local-models.js",
    "terminal.js",
    "app.js",
    "app-unix.js",
    "app-icon.js",
    "windows-shortcut.js",
  ]) {
    files["src/updater/" + name] = fs.readFileSync(join(root, "src", "updater", name), "utf8");
  }
  const oldPayload = makePayload(files, {
    version: "1.0.0",
    commit: "1".repeat(40),
    builtAt: "2026-01-01T00:00:00.000Z",
  });
  installPayload(base, home, encode(oldPayload));
  const appRoot = join(home, ".agent-hub", "app");
  fs.writeFileSync(join(appRoot, "agents.config.json"), '{"mine":true}\n');
  return { base, home, appRoot, files };
}

test("packaged manager update re-enters the NEW manager and reports restart guidance", async (t) => {
  const { base, home, appRoot, files } = packagedAppFixture(t);
  const newFiles = {
    ...files,
    "package.json": JSON.stringify({ name: "agent-hub", version: "2.0.0", type: "module" }) + "\n",
    "package-lock.json":
      JSON.stringify({
        name: "agent-hub",
        version: "2.0.0",
        lockfileVersion: 3,
        packages: { "": { name: "agent-hub", version: "2.0.0" } },
      }) + "\n",
    "agents.config.json": '{"shipped":2}\n',
    "bin/agent-hub.js": "// v2\n",
    "src/updater/components/sample/index.js":
      'export function plan(ctx){ctx.report("sample","new component release")}\n',
  };
  // Match the release builder's newline normalization on Windows checkouts.
  const currentManager = files["src/updater/manager.js"].replace(/\r\n?/g, "\n");
  const oldResume = "  await phase(ctx, tx);\n  return events;";
  assert.ok(currentManager.includes(oldResume));
  newFiles["src/updater/manager.js"] = currentManager.replace(
    oldResume,
    '  await phase(ctx, tx);\n  events.push({ id: "engine", message: "new manager resumed", status: "info" });\n  return events;',
  );
  const newPayload = makePayload(newFiles, {
    version: "2.0.0",
    commit: "2".repeat(40),
    builtAt: "2026-06-01T00:00:00.000Z",
  });
  const newBytes = encode(newPayload);
  const release = releaseFor("v2.0.0", newBytes);
  const calls = [];
  const fetcher = fakeFetch(release, newBytes, calls);
  const { manage } = await import(pathToFileURL(join(appRoot, "src", "updater", "manager.js")).href);

  const options = {
    action: "update",
    home,
    env: { HOME: home, USERPROFILE: home },
    fetch: fetcher,
    commandExists: () => false,
    nodeCommand: process.execPath,
    stateBase: join(base, "state"),
    tempDir: join(base, "temp"),
  };
  const preview = await manage({ ...options, dryRun: true });
  assert(preview.some((event) => event.status === "available"));
  assert(preview.some((event) => /Preview does not download/.test(event.message)));
  assert.equal(
    JSON.parse(fs.readFileSync(join(appRoot, ".agent-hub-package.json"), "utf8")).version,
    "1.0.0",
  );
  assert.equal(calls.length, 1);

  // The manager app of this hub, added while version 1.0.0 was installed.
  const bin = join(home, ".agent-hub", "bin");
  fs.writeFileSync(join(bin, "Agent Hub Manager.exe"), "program 1");
  fs.writeFileSync(join(bin, "Agent Hub Manager.json"), JSON.stringify({ v: 1, node: process.execPath, root: appRoot }));
  fs.mkdirSync(join(appRoot, "native", "2.0.0"), { recursive: true });
  fs.writeFileSync(join(appRoot, "native", "2.0.0", "harness-hub-ui.exe"), "program 2");

  calls.length = 0;
  const events = await manage({ ...options, platform: "win32" });
  for (const name of ["Harness Hub.exe", "Agent Hub Manager.exe"]) {
    assert.equal(fs.readFileSync(join(bin, name), "utf8"), "program 2", "an update renews the app");
  }
  assert.deepEqual(calls.map((call) => call.url), [
    RELEASE_API,
    "https://github.com/when27/agent-hub/releases/download/v2.0.0/agent-hub.json.gz",
  ]);
  assert(events.some((event) => event.id === "engine" && event.message === "new manager resumed"));
  assert(events.some((event) => event.id === "sample" && event.message === "new component release"));
  assert(events.some(
    (event) =>
      event.id === "source" &&
      /Updated to Agent Hub 2\.0\.0\./.test(event.message) &&
      /Restart open agent apps and shells/.test(event.message),
  ));
  const marker = JSON.parse(fs.readFileSync(join(appRoot, ".agent-hub-package.json"), "utf8"));
  assert.equal(marker.version, "2.0.0");
  assert.equal(marker.status, "complete");
  assert.equal(fs.readFileSync(join(appRoot, "bin", "agent-hub.js"), "utf8"), "// v2\n");
  assert.equal(fs.readFileSync(join(appRoot, "agents.config.json"), "utf8"), '{"mine":true}\n');
  assert.equal(fs.readFileSync(join(appRoot, "agents.config.json.new"), "utf8"), '{"shipped":2}\n');
  const managerDirs = fs.readdirSync(join(home, ".agent-hub", "manager"));
  for (const dir of managerDirs) {
    const filesInDir = fs.readdirSync(join(home, ".agent-hub", "manager", dir));
    assert.equal(filesInDir.includes("pending"), false, "transaction pending file was committed");
    assert.equal(filesInDir.includes("manager.lock"), false, "manager lock was released");
  }
});

test("a failed new-manager reconciliation keeps the release and gives repair guidance", async (t) => {
  const { base, home, appRoot, files } = packagedAppFixture(t);
  const newFiles = {
    ...files,
    "package.json": JSON.stringify({ name: "agent-hub", version: "2.0.0", type: "module" }) + "\n",
    "package-lock.json":
      JSON.stringify({
        name: "agent-hub",
        version: "2.0.0",
        lockfileVersion: 3,
        packages: { "": { name: "agent-hub", version: "2.0.0" } },
      }) + "\n",
    "agents.config.json": '{"shipped":2}\n',
    "src/updater/phase.js": 'throw new Error("broken new release");\n',
  };
  const newPayload = makePayload(newFiles, {
    version: "2.0.0",
    commit: "3".repeat(40),
    builtAt: "2026-06-01T00:00:00.000Z",
  });
  const newBytes = encode(newPayload);
  const release = releaseFor("v2.0.0", newBytes);
  const calls = [];
  const { manage } = await import(pathToFileURL(join(appRoot, "src", "updater", "manager.js")).href);
  await assert.rejects(
    manage({
      action: "update",
      home,
      env: { HOME: home, USERPROFILE: home },
      fetch: fakeFetch(release, newBytes, calls),
      commandExists: () => false,
      nodeCommand: process.execPath,
      stateBase: join(base, "state"),
    }),
    /installed the new release but could not finish integration\. Run repair to finish\.$/,
  );
  const marker = JSON.parse(fs.readFileSync(join(appRoot, ".agent-hub-package.json"), "utf8"));
  assert.equal(marker.version, "2.0.0");
  assert.equal(marker.status, "complete");
  assert.equal(fs.readFileSync(join(appRoot, "agents.config.json"), "utf8"), '{"mine":true}\n');
  const managerDirs = fs.readdirSync(join(home, ".agent-hub", "manager"));
  for (const dir of managerDirs) {
    const filesInDir = fs.readdirSync(join(home, ".agent-hub", "manager", dir));
    assert.equal(filesInDir.includes("pending"), false);
    assert.equal(filesInDir.includes("manager.lock"), false);
  }
});

test("packaged rollback restores an interrupted swap but keeps completed dependencies", async (t) => {
  const { base, appRoot } = packagedAppFixture(t);
  const { Transaction } = await import(pathToFileURL(join(appRoot, "src/updater/transaction.js")).href);
  const dir = join(base, "manager");
  fs.mkdirSync(dir, { recursive: true });
  const tx = new Transaction(dir);
  tx.record({
    kind: "package",
    before: { version: "1.0.0" },
    after: { version: "2.0.0" },
  });
  tx.record({ kind: "dependencies", existed: true, installed: "stage-missing" });
  const stage = join(appRoot, ".agent-hub-stage", tx.id);
  const target = join(appRoot, "node_modules");
  fs.mkdirSync(join(stage, "previous"), { recursive: true });
  fs.writeFileSync(join(stage, "previous", "old"), "original");
  assert.equal(await tx.rollback(), 1);
  assert.equal(fs.readFileSync(join(target, "old"), "utf8"), "original");
  fs.renameSync(target, join(stage, "previous"));
  fs.mkdirSync(target);
  fs.writeFileSync(join(target, "new"), "updated");
  assert.equal(await tx.rollback(), 0);
  assert.equal(fs.readFileSync(join(target, "new"), "utf8"), "updated");
});
