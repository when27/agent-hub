import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { root } from "../src/updater/platform.js";
import { buildTar } from "../src/updater/tar.js";
import {
  NATIVE_BUNDLES_PATH,
  NATIVE_LICENSES_NAME,
  nativeSearchFilename,
  nativeUiFilename,
} from "../src/native-files.js";

let runCounter = 0;

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

function makeTemp(t) {
  const base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "hub-build-manager-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

function cleanEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^nodefaultcurrentdirectoryinexepath$/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function runBuildManager(base, args) {
  const outFile = join(base, `run-${++runCounter}.out`);
  const errFile = join(base, `run-${runCounter}.err`);
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  let result;
  try {
    result = spawnSync(process.execPath, [join(root, "bin", "build-manager.js"), ...args], {
      cwd: root,
      env: cleanEnv(),
      stdio: ["ignore", outFd, errFd],
      windowsHide: true,
      timeout: 300000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  return {
    status: result.status,
    error: result.error,
    stdout: fs.readFileSync(outFile, "utf8"),
    stderr: fs.readFileSync(errFile, "utf8"),
  };
}

function findCsc() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return [
    join(systemRoot, "Microsoft.NET", "FrameworkArm64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find((candidate) => fs.existsSync(candidate));
}

function makeBundle(target, label) {
  const split = target.lastIndexOf("-");
  const platform = target.slice(0, split);
  const arch = target.slice(split + 1);
  const entries = [
    {
      name: nativeSearchFilename(platform, arch),
      mode: 0o644,
      type: "0",
      data: Buffer.from(label + " addon"),
    },
    {
      name: nativeUiFilename(platform),
      mode: 0o755,
      type: "0",
      data: Buffer.from(label + " window"),
    },
    {
      name: NATIVE_LICENSES_NAME,
      mode: 0o644,
      type: "0",
      data: Buffer.from("Licences for " + label + "\n"),
    },
  ];
  return gzipSync(buildTar(entries, 1700000000));
}

test("build-manager refuses bad arguments and bad --native input before building", (t) => {
  const base = makeTemp(t);
  const out = join(base, "out");
  for (const args of [
    ["--out", out, "--native"],
    ["--out", out, "--out", out],
    ["--native", base, "--native", base],
    ["--out", out, "--unknown"],
  ]) {
    const result = runBuildManager(base, args);
    assert.notEqual(result.status, 0, "expected failure for " + args.join(" "));
    assert.match(result.stderr, /Usage: node bin\/build-manager\.js \[--out DIR\] \[--native DIR\]/);
  }

  const empty = join(base, "empty-native");
  fs.mkdirSync(empty);
  const noBundles = runBuildManager(base, ["--out", out, "--native", empty]);
  assert.notEqual(noBundles.status, 0);
  assert.match(noBundles.stderr, /No agent-hub-native-<target>\.tar\.gz bundles were found/);

  const unknown = join(base, "unknown-native");
  fs.mkdirSync(unknown);
  fs.writeFileSync(join(unknown, "agent-hub-native-mars-x64.tar.gz"), makeBundle("win32-x64", "good"));
  const unknownResult = runBuildManager(base, ["--out", out, "--native", unknown]);
  assert.notEqual(unknownResult.status, 0);
  assert.match(unknownResult.stderr, /Unknown native bundle agent-hub-native-mars-x64\.tar\.gz/);

  const damaged = join(base, "damaged-native");
  fs.mkdirSync(damaged);
  fs.writeFileSync(join(damaged, "agent-hub-native-win32-x64.tar.gz"), Buffer.from("not a gzip file"));
  const damagedResult = runBuildManager(base, ["--out", out, "--native", damaged]);
  assert.notEqual(damagedResult.status, 0);
  assert.match(damagedResult.stderr, /Native bundle agent-hub-native-win32-x64\.tar\.gz is damaged/);

  const brokenTar = join(base, "broken-tar-native");
  fs.mkdirSync(brokenTar);
  fs.writeFileSync(
    join(brokenTar, "agent-hub-native-win32-x64.tar.gz"),
    gzipSync(Buffer.from("short broken tar")),
  );
  const brokenResult = runBuildManager(base, ["--out", out, "--native", brokenTar]);
  assert.notEqual(brokenResult.status, 0);
  assert.match(brokenResult.stderr, /Native bundle agent-hub-native-win32-x64\.tar\.gz is invalid/);

  const missingEntry = join(base, "missing-entry-native");
  fs.mkdirSync(missingEntry);
  const incomplete = gzipSync(
    buildTar(
      [
        {
          name: nativeSearchFilename("win32", "x64"),
          mode: 0o644,
          type: "0",
          data: Buffer.from("addon"),
        },
        { name: nativeUiFilename("win32"), mode: 0o755, type: "0", data: Buffer.from("window") },
      ],
      1700000000,
    ),
  );
  fs.writeFileSync(join(missingEntry, "agent-hub-native-win32-x64.tar.gz"), incomplete);
  const missingResult = runBuildManager(base, ["--out", out, "--native", missingEntry]);
  assert.notEqual(missingResult.status, 0);
  assert.match(missingResult.stderr, /Native bundle agent-hub-native-win32-x64\.tar\.gz is missing LICENSES\.txt/);
  assert.equal(fs.existsSync(out), false, "refused --native input must not touch the output folder");
});

test("build-manager --native writes pins, copies bundles and lists checksums", (t) => {
  if (process.platform === "win32" && !findCsc()) {
    t.skip("The .NET Framework 4 C# compiler is not installed.");
    return;
  }
  const base = makeTemp(t);
  const nativeDir = join(base, "native");
  const out = join(base, "dist");
  fs.mkdirSync(nativeDir);
  const first = makeBundle("win32-x64", "windows");
  const second = makeBundle("linux-arm64", "linux");
  fs.writeFileSync(join(nativeDir, "agent-hub-native-win32-x64.tar.gz"), first);
  fs.writeFileSync(join(nativeDir, "agent-hub-native-linux-arm64.tar.gz"), second);

  const built = runBuildManager(base, ["--native", nativeDir, "--out", out]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  assert.match(
    built.stdout,
    /Built and checked .*agent-hub-native-linux-arm64\.tar\.gz, agent-hub-native-win32-x64\.tar\.gz/,
  );

  assert.deepEqual(fs.readFileSync(join(out, "agent-hub-native-win32-x64.tar.gz")), first);
  assert.deepEqual(fs.readFileSync(join(out, "agent-hub-native-linux-arm64.tar.gz")), second);
  const checksums = fs.readFileSync(join(out, "checksums.txt"), "utf8");
  assert.ok(checksums.includes(hash(first) + "  agent-hub-native-win32-x64.tar.gz\n"));
  assert.ok(checksums.includes(hash(second) + "  agent-hub-native-linux-arm64.tar.gz\n"));
  assert.ok(checksums.includes(hash(fs.readFileSync(join(out, "agent-hub.json.gz"))) + "  agent-hub.json.gz\n"));

  const payload = JSON.parse(gunzipSync(fs.readFileSync(join(out, "agent-hub.json.gz"))).toString("utf8"));
  const { version } = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
  const pinsEntry = payload.files.find((file) => file.path === NATIVE_BUNDLES_PATH);
  assert.ok(pinsEntry, "the payload must carry packaging/native-bundles.json");
  const pinsBytes = Buffer.from(pinsEntry.data, "base64");
  assert.equal(pinsEntry.sha256, hash(pinsBytes));
  const pinsText = pinsBytes.toString("utf8");
  assert.ok(!pinsText.includes("\r"), "pins file must use LF line ends");
  const pins = JSON.parse(pinsText);
  assert.equal(pins.version, version);
  assert.deepEqual(Object.keys(pins.bundles), ["linux-arm64", "win32-x64"]);
  assert.deepEqual(pins.bundles["win32-x64"], {
    file: "agent-hub-native-win32-x64.tar.gz",
    sha256: hash(first),
    size: first.length,
  });
  assert.deepEqual(pins.bundles["linux-arm64"], {
    file: "agent-hub-native-linux-arm64.tar.gz",
    sha256: hash(second),
    size: second.length,
  });
});

test("build-manager without --native leaves out pins and native bundles", (t) => {
  if (process.platform === "win32" && !findCsc()) {
    t.skip("The .NET Framework 4 C# compiler is not installed.");
    return;
  }
  const base = makeTemp(t);
  const out = join(base, "dist");
  const built = runBuildManager(base, ["--out", out]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  assert.doesNotMatch(built.stdout, /agent-hub-native-/);
  assert.equal(
    fs.readdirSync(out).some((name) => name.startsWith("agent-hub-native-")),
    false,
    "no native bundles may be copied without --native",
  );
  const checksums = fs.readFileSync(join(out, "checksums.txt"), "utf8");
  assert.doesNotMatch(checksums, /agent-hub-native-/);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(join(out, "agent-hub.json.gz"))).toString("utf8"));
  assert.equal(
    payload.files.some((file) => file.path === NATIVE_BUNDLES_PATH),
    false,
    "the payload must not carry pins without --native",
  );
});
