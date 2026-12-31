import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRelease, installedVersionMessage, isPackaged, packageMarker, updateSource,
} from "./source.js";

function packagedRoot(t, marker = { version: "0.1.0", commit: "abcdef1234567890" }) {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-release-check-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  fs.writeFileSync(join(base, ".agent-hub-package.json"), JSON.stringify(marker));
  fs.writeFileSync(join(base, "package.json"), JSON.stringify({ name: "agent-hub", version: "0.1.0" }));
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

test("packaged release checks report newer, current, missing and offline results", async (t) => {
  const base = packagedRoot(t);
  assert.equal(isPackaged(base), true);
  assert.equal(packageMarker(base).version, "0.1.0");
  assert.equal(installedVersionMessage(packageMarker(base)), "Installed version 0.1.0, commit abcdef123456");
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    return response(200, {
      tag_name: "v0.2.0",
      html_url: "https://github.com/when27/agent-hub/releases/tag/v0.2.0",
      assets: [
        {
          name: "agent-hub.json.gz",
          state: "uploaded",
          digest: "sha256:" + "a".repeat(64),
          browser_download_url:
            "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
        },
      ],
    });
  };
  const newer = await checkRelease({ cwd: base, fetch: fetcher });
  assert.equal(newer.available, true);
  assert.equal(newer.installed, "0.1.0");
  assert.equal(newer.latest, "v0.2.0");
  assert.equal(
    newer.asset.url,
    "https://github.com/when27/agent-hub/releases/download/v0.2.0/agent-hub.json.gz",
  );
  assert.equal(newer.asset.digest, "a".repeat(64));
  assert.equal(requests[0].url, "https://api.github.com/repos/when27/agent-hub/releases/latest");
  assert.equal(requests[0].options.headers["User-Agent"], "agent-hub");
  assert.deepEqual(Object.keys(requests[0].options.headers).sort(), ["Accept", "User-Agent"]);
  assert(requests[0].options.signal, "release check has a timeout signal");
  assert.match(newer.message, /0\.2\.0/);
  assert(newer.message.includes("https://github.com/when27/agent-hub/releases/tag/v0.2.0"));
  assert.match(newer.message, /Run update/);
  assert.match(newer.message, /settings and indexes/);

  const same = await checkRelease({
    cwd: base,
    fetch: async () => response(200, {
      tag_name: "v0.1.0",
      html_url: "https://github.com/when27/agent-hub/releases/tag/v0.1.0",
    }),
  });
  assert.equal(same.available, false);
  assert.equal(same.message, "Up to date");

  const missing = await checkRelease({ cwd: base, fetch: async () => response(404, {}) });
  assert.equal(missing.available, false);
  assert.equal(missing.notFound, true);
  assert.equal(missing.message, "No published release yet");

  const offline = await checkRelease({
    cwd: base,
    fetch: async () => {
      throw new TypeError("network down");
    },
  });
  assert.equal(offline.available, false);
  assert.match(offline.warning, /Cannot reach GitHub/);

  const spoofedUrl = await checkRelease({
    cwd: base,
    fetch: async () => response(200, {
      tag_name: "v0.9.0",
      html_url: "https://evil.example/fake-release",
    }),
  });
  assert.equal(spoofedUrl.available, true);
  assert.equal(spoofedUrl.url, "https://github.com/when27/agent-hub/releases/latest");
  assert(!spoofedUrl.message.includes("evil.example"));

  for (const malformed of [
    response(200, { html_url: "https://github.com/when27/agent-hub/releases/tag/v0.2.0" }),
    response(200, new Error("bad json")),
    response(200, { tag_name: "not-a-version" }),
    response(500, {}),
  ]) {
    const result = await checkRelease({ cwd: base, fetch: async () => malformed });
    assert.equal(result.available, false);
    assert.equal(typeof result.warning, "string");
  }
});

test("packaged update reports offline as a warning and lets local reconciliation continue", async (t) => {
  const base = packagedRoot(t);
  const reports = [];
  const ctx = {
    action: "update",
    root: base,
    fetch: async () => {
      throw new TypeError("offline");
    },
    report: (id, message, status) => reports.push({ id, message, status }),
  };
  await updateSource(ctx, { record() {} });
  assert(reports.some(report =>
    report.id === "source" && report.status === "warning" && /Cannot reach GitHub/.test(report.message)));

  reports.length = 0;
  await updateSource({
    ...ctx,
    preview: true,
    fetch: async () => response(200, {
      tag_name: "v0.3.0",
      html_url: "https://github.com/when27/agent-hub/releases/tag/v0.3.0",
    }),
  }, { record() {} });
  assert(reports.some(report =>
    report.id === "source" && report.status === "available" &&
    report.message.includes("0.3.0") &&
    report.message.includes("https://github.com/when27/agent-hub/releases/tag/v0.3.0")));
  assert(reports.some(report =>
    report.id === "source" && report.status === "info" &&
    /Preview does not download/.test(report.message)));

  reports.length = 0;
  await assert.rejects(
    updateSource({
      ...ctx,
      fetch: async () => response(200, {
        tag_name: "v0.3.0",
        html_url: "https://github.com/when27/agent-hub/releases/tag/v0.3.0",
      }),
    }, { record() {} }),
    /update package is missing or cannot be verified/,
  );
});

test("packaged release checks use package.json when the marker has no version", async (t) => {
  const release = {
    tag_name: "v0.5.0",
    html_url: "https://github.com/when27/agent-hub/releases/tag/v0.5.0",
  };
  const base = packagedRoot(t, { commit: "abcdef1234567890" });
  fs.writeFileSync(join(base, "package.json"), JSON.stringify({ name: "agent-hub", version: "0.4.0" }));
  const result = await checkRelease({ cwd: base, fetch: async () => response(200, release) });
  assert.equal(result.installed, "0.4.0");
  assert.equal(result.available, true);
  assert.equal(result.latest, "v0.5.0");
});

test("packaged release checks warn when no installed version is usable and do not blame GitHub", async (t) => {
  const release = {
    tag_name: "v0.5.0",
    html_url: "https://github.com/when27/agent-hub/releases/tag/v0.5.0",
  };
  for (const pkg of [{ name: "agent-hub" }, { name: "agent-hub", version: "not a version" }]) {
    const base = packagedRoot(t, { commit: "abcdef1234567890" });
    fs.writeFileSync(join(base, "package.json"), JSON.stringify(pkg));
    const result = await checkRelease({ cwd: base, fetch: async () => response(200, release) });
    assert.equal(result.installed, "unknown");
    assert.equal(result.available, false);
    assert.match(result.warning, /^The installed version is not known/);
    assert.equal(result.warning.includes("GitHub"), false);
  }
});
