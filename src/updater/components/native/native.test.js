import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { buildTar } from "../../tar.js";
import {
  NATIVE_LICENSES_NAME,
  nativeBundleFilename,
  nativeSearchFilename,
  nativeUiFilename,
} from "../../../native-files.js";
import { plan } from "./index.js";

const PLATFORM = "linux";
const ARCH = "x64";
const TARGET = "linux-x64";
const ADDON = nativeSearchFilename(PLATFORM, ARCH);
const WINDOW = nativeUiFilename(PLATFORM);

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function fixture(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "hub native component "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function makeArchive() {
  return gzipSync(
    buildTar(
      [
        { name: ADDON, mode: 0o644, type: "0", data: Buffer.from("addon") },
        { name: WINDOW, mode: 0o755, type: "0", data: Buffer.from("window") },
        { name: NATIVE_LICENSES_NAME, mode: 0o644, type: "0", data: Buffer.from("licenses") },
      ],
      1700000000,
    ),
  );
}

function writePins(root, bytes, version = "1.0.0") {
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agent-hub", version }));
  fs.mkdirSync(join(root, "packaging"), { recursive: true });
  fs.writeFileSync(
    join(root, "packaging", "native-bundles.json"),
    JSON.stringify({
      version,
      bundles: {
        [TARGET]: {
          file: nativeBundleFilename(PLATFORM, ARCH),
          sha256: sha256(bytes),
          size: bytes.length,
        },
      },
    }),
  );
}

function makeContext(root, extra = {}) {
  const reports = [];
  const tasks = [];
  const ctx = {
    root,
    platform: PLATFORM,
    arch: ARCH,
    env: {},
    fetch: undefined,
    nativeProbe: async () => true,
    report(id, message, status = "info") {
      reports.push({ id, message, status });
    },
    task(id, label, apply) {
      tasks.push({ id, label, apply });
    },
    ...extra,
  };
  return { ctx, reports, tasks };
}

function errorResponse(status) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url: "https://github.com/when27/agent-hub/releases/download/v1.0.0/x",
    headers: { get: () => null },
    body: null,
  };
}

test("native component reports disabled, missing, local and unsupported states", (t) => {
  const root = fixture(t);
  fs.writeFileSync(join(root, "package.json"), '{"name":"agent-hub","version":"1.0.0"}');
  {
    const { ctx, reports, tasks } = makeContext(root, { env: { AGENT_HUB_NATIVE: "0" } });
    plan(ctx);
    assert.equal(tasks.length, 0);
    assert.deepEqual(reports, [{ id: "native", message: "Native files are turned off", status: "info" }]);
  }
  {
    const { ctx, reports, tasks } = makeContext(root);
    plan(ctx);
    assert.equal(tasks.length, 0);
    assert.equal(
      reports[0].message,
      "No prebuilt native files for this copy. JavaScript search and the browser window are used.",
    );
    assert.equal(reports[0].status, "info");
  }
  fs.mkdirSync(join(root, "native", "0.9.0"), { recursive: true });
  fs.writeFileSync(join(root, "native", "0.9.0", "bundle.json"), "{}");
  fs.mkdirSync(join(root, "native", ".old-1234"));
  {
    const { ctx, reports, tasks } = makeContext(root);
    plan(ctx);
    assert.equal(tasks.length, 0);
    assert.equal(reports[0].status, "warning");
    assert.match(reports[0].message, /^The native files here were built for 0\.9\.0, but this copy is 1\.0\.0\. .*npm run build:native -- --install$/);
  }
  fs.mkdirSync(join(root, "native", "1.0.0"), { recursive: true });
  {
    const { ctx, reports, tasks } = makeContext(root);
    plan(ctx);
    assert.equal(tasks.length, 0);
    assert.equal(reports[0].message, "Native files built on this computer are in use");
  }

  const bytes = makeArchive();
  writePins(root, bytes);
  {
    const { ctx, reports, tasks } = makeContext(root, { platform: "darwin", arch: "arm64" });
    plan(ctx);
    assert.equal(tasks.length, 0);
    assert.match(reports[0].message, /No prebuilt native files for this system/);
    assert.equal(reports[0].status, "info");
  }
});

test("native component turns malformed or foreign pins into warnings", (t) => {
  const root = fixture(t);
  fs.writeFileSync(join(root, "package.json"), '{"name":"agent-hub","version":"1.0.0"}');
  fs.mkdirSync(join(root, "packaging"), { recursive: true });
  fs.writeFileSync(join(root, "packaging", "native-bundles.json"), "{not json");
  {
    const { ctx, reports, tasks } = makeContext(root);
    assert.doesNotThrow(() => plan(ctx));
    assert.equal(tasks.length, 0);
    assert.equal(reports[0].status, "warning");
    assert.match(reports[0].message, /damaged/);
  }
  const bytes = makeArchive();
  writePins(root, bytes, "2.0.0");
  fs.writeFileSync(join(root, "package.json"), '{"name":"agent-hub","version":"1.0.0"}');
  {
    const { ctx, reports, tasks } = makeContext(root);
    assert.doesNotThrow(() => plan(ctx));
    assert.equal(tasks.length, 0);
    assert.equal(reports[0].status, "warning");
    assert.match(reports[0].message, /version/);
  }
});

test("native component installs from the local archive and a second run changes nothing", async (t) => {
  const root = fixture(t);
  const bytes = makeArchive();
  writePins(root, bytes);
  const archivePath = join(root, "bundle.tar.gz");
  fs.writeFileSync(archivePath, bytes);
  const { ctx, reports, tasks } = makeContext(root, {
    env: { AGENT_HUB_NATIVE_ARCHIVE: archivePath },
  });
  plan(ctx);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, "native");
  assert.equal(tasks[0].label, "Verify and install native search and window from AGENT_HUB_NATIVE_ARCHIVE");
  await tasks[0].apply({});
  assert(reports.some((item) => item.status === "info" && /Installed native files/.test(item.message)));
  assert.equal(reports.some((item) => item.status === "warning"), false);
  const versionDir = join(root, "native", "1.0.0");
  const before = Object.fromEntries(
    fs.readdirSync(versionDir).map((name) => [
      name,
      fs.statSync(join(versionDir, name)).mtimeMs,
    ]),
  );

  const second = makeContext(root, { env: { AGENT_HUB_NATIVE_ARCHIVE: archivePath } });
  plan(second.ctx);
  assert.equal(second.tasks.length, 0);
  assert(second.reports.some((item) => item.message === "Native search and window installed"));
  const after = Object.fromEntries(
    fs.readdirSync(versionDir).map((name) => [
      name,
      fs.statSync(join(versionDir, name)).mtimeMs,
    ]),
  );
  assert.deepEqual(after, before);
});

test("native component downloads from GitHub and reports skipped programs", async (t) => {
  const root = fixture(t);
  const bytes = makeArchive();
  writePins(root, bytes);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    return {
      status: 200,
      ok: true,
      url,
      headers: { get: () => null },
      body: [bytes],
    };
  };
  const { ctx, reports, tasks } = makeContext(root, {
    fetch: fetcher,
    nativeProbe: async (name) => name !== WINDOW,
  });
  plan(ctx);
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].label, /^Download and verify native search and window \(.+ MB\)$/);
  await tasks[0].apply({});
  assert.equal(
    calls[0].url,
    "https://github.com/when27/agent-hub/releases/download/v1.0.0/agent-hub-native-linux-x64.tar.gz",
  );
  assert.equal(calls[0].options.headers["User-Agent"], "agent-hub");
  assert(reports.some((item) => item.status === "warning") === false);
  assert(
    reports.some(
      (item) =>
        item.status === "info" &&
        /Harness Hub window cannot run here\. The browser window is used instead\./.test(item.message),
    ),
  );

  const second = makeContext(root);
  plan(second.ctx);
  assert.equal(second.tasks.length, 0);
  assert(second.reports.some((item) => item.message === "Native search and window installed"));

  // A repair tries the program that could not run again.
  const repair = makeContext(root, { action: "repair", fetch: fetcher });
  plan(repair.ctx);
  assert.equal(repair.tasks.length, 1, "a repair installs again when a program was left out");
  assert(
    second.reports.some(
      (item) =>
        item.status === "info" &&
        /Harness Hub window cannot run here\. The browser window is used instead\./.test(item.message),
    ),
  );

  const addonRoot = fixture(t);
  writePins(addonRoot, bytes);
  const addonArchive = join(addonRoot, "bundle.tar.gz");
  fs.writeFileSync(addonArchive, bytes);
  const addon = makeContext(addonRoot, {
    env: { AGENT_HUB_NATIVE_ARCHIVE: addonArchive },
    nativeProbe: async (name) => name !== ADDON,
  });
  plan(addon.ctx);
  await addon.tasks[0].apply({});
  assert(
    addon.reports.some(
      (item) =>
        item.status === "info" &&
        /Native search cannot run here\. JavaScript search is used instead\./.test(item.message),
    ),
  );
});

test("native component reports download and archive failures as warnings without throwing", async (t) => {
  const root = fixture(t);
  const bytes = makeArchive();
  writePins(root, bytes);

  const cases = [
    {
      label: "offline",
      extra: { fetch: async () => { throw new Error("offline"); } },
      pattern: /Check the internet connection\. JavaScript search and the browser window are used\. Run agent-hub repair to try again\.$/,
    },
    {
      label: "404",
      extra: { fetch: async () => errorResponse(404) },
      pattern: /GitHub answered 404.*JavaScript search and the browser window are used\. Run agent-hub repair to try again\.$/,
    },
    {
      label: "missing local archive",
      extra: { env: { AGENT_HUB_NATIVE_ARCHIVE: join(root, "missing.tar.gz") } },
      pattern: /Cannot read the native bundle archive\. JavaScript search and the browser window are used\./,
    },
  ];
  for (const item of cases) {
    const { ctx, reports, tasks } = makeContext(root, item.extra);
    plan(ctx);
    assert.equal(tasks.length, 1, item.label);
    await assert.doesNotReject(tasks[0].apply({}));
    const warning = reports.find((entry) => entry.status === "warning");
    assert.ok(warning, item.label + " should report a warning");
    assert.match(warning.message, item.pattern, item.label);
    assert.equal(fs.existsSync(join(root, "native", "1.0.0")), false, item.label);
  }

  const sameSize = Buffer.from(bytes);
  sameSize[0] ^= 0xff;
  const badArchive = join(root, "bad.tar.gz");
  fs.writeFileSync(badArchive, sameSize);
  const { ctx, reports, tasks } = makeContext(root, {
    env: { AGENT_HUB_NATIVE_ARCHIVE: badArchive },
  });
  plan(ctx);
  await tasks[0].apply({});
  assert.match(
    reports.find((entry) => entry.status === "warning").message,
    /failed its integrity check\. JavaScript search and the browser window are used\./,
  );
  assert.equal(fs.existsSync(join(root, "native", "1.0.0")), false);

  // A pin that names more bytes than the release has is wrong even when the hash matches.
  const pinsPath = join(root, "packaging", "native-bundles.json");
  const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
  pins.bundles[TARGET].size = bytes.length + 10;
  fs.writeFileSync(pinsPath, JSON.stringify(pins));
  const short = makeContext(root, {
    fetch: async (url) => ({ status: 200, ok: true, url, headers: { get: () => null }, body: [bytes] }),
  });
  plan(short.ctx);
  await short.tasks[0].apply({});
  assert.match(
    short.reports.find((entry) => entry.status === "warning").message,
    /does not match its pinned size/,
  );
  assert.equal(fs.existsSync(join(root, "native", "1.0.0")), false);
});
