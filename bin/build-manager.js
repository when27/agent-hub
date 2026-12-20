import fs from "node:fs";
import os from "node:os";
import { join, dirname, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { root, hash } from "../src/updater/platform.js";
import { buildPayload, encodePayload, payloadFileName } from "../src/updater/payload.js";
import {
  NATIVE_BUNDLES_PATH,
  NATIVE_LICENSES_NAME,
  NATIVE_TARGETS,
  nativeBundleFilename,
  nativeSearchFilename,
  nativeUiFilename,
} from "../src/native-files.js";
import { buildTar, readFlatTar } from "../src/updater/tar.js";

// Tests build into their own empty folder; only dist/ itself is ever cleared.
const USAGE = "Usage: node bin/build-manager.js [--out DIR] [--native DIR]";

function parseArguments(argv) {
  let customOut;
  let nativeDir;
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument !== "--out" && argument !== "--native") throw new Error(USAGE);
    if (seen.has(argument) || index + 1 >= argv.length) throw new Error(USAGE);
    seen.add(argument);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(USAGE);
    if (argument === "--out") customOut = value;
    else nativeDir = value;
  }
  return { customOut, nativeDir };
}

const { customOut, nativeDir } = parseArguments(process.argv.slice(2));
const out = customOut ? resolve(customOut) : join(root, "dist");
if (customOut && fs.existsSync(out) && fs.readdirSync(out).length)
  throw new Error("The --out folder must be empty.");
const src = join(root, "packaging");
const windows = process.platform === "win32";
const releaseNames = [
  "agent-hub.json.gz",
  "AgentHub.exe",
  "AgentHub-macOS.tar.gz",
  "AgentHub-Linux.tar.gz",
  "AgentHub-Windows.tar.gz",
  "install.ps1",
];

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function splitTarget(target) {
  const index = target.lastIndexOf("-");
  if (index <= 0) throw new Error("Invalid native target: " + target);
  return { platform: target.slice(0, index), arch: target.slice(index + 1) };
}

const targetByBundleName = new Map(
  NATIVE_TARGETS.map((target) => {
    const { platform, arch } = splitTarget(target);
    return [nativeBundleFilename(platform, arch), target];
  }),
);

function loadNativeBundles(directory) {
  let info;
  try {
    info = fs.lstatSync(directory);
  } catch (error) {
    throw new Error("Cannot read the --native folder " + directory + ": " + error.message);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("The --native path is not a regular folder: " + directory);
  }
  const bundles = [];
  for (const name of fs.readdirSync(directory).sort(compareStrings)) {
    if (!name.startsWith("agent-hub-native-")) continue;
    const target = targetByBundleName.get(name);
    if (!target) {
      throw new Error(
        "Unknown native bundle " +
          name +
          ". Expected agent-hub-native-<target>.tar.gz for " +
          NATIVE_TARGETS.join(", ") +
          ".",
      );
    }
    const full = join(directory, name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Native bundle is not a regular file: " + name);
    }
    const bytes = fs.readFileSync(full);
    const { platform, arch } = splitTarget(target);
    const expected = [
      nativeSearchFilename(platform, arch),
      nativeUiFilename(platform),
      NATIVE_LICENSES_NAME,
    ];
    let archive;
    try {
      archive = gunzipSync(bytes);
    } catch (error) {
      throw new Error("Native bundle " + name + " is damaged: " + error.message);
    }
    let files;
    try {
      files = readFlatTar(archive, expected);
    } catch (error) {
      throw new Error("Native bundle " + name + " is invalid: " + error.message);
    }
    for (const entry of expected) {
      if (!files.has(entry)) throw new Error("Native bundle " + name + " is missing " + entry + ".");
    }
    bundles.push({
      target,
      file: name,
      bytes,
      sha256: hash(bytes),
      size: bytes.length,
    });
  }
  if (bundles.length === 0) {
    throw new Error("No agent-hub-native-<target>.tar.gz bundles were found in " + directory + ".");
  }
  bundles.sort((a, b) => compareStrings(a.target, b.target));
  return bundles;
}

function nativePinsBytes(bundles, version) {
  const bundlesByTarget = {};
  for (const bundle of bundles) {
    bundlesByTarget[bundle.target] = {
      file: bundle.file,
      sha256: bundle.sha256,
      size: bundle.size,
    };
  }
  return Buffer.from(JSON.stringify({ version, bundles: bundlesByTarget }, null, 2) + "\n", "utf8");
}

const nativeBundles = nativeDir ? loadNativeBundles(resolve(nativeDir)) : [];

function readTextLf(file) {
  return fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
}

function writeText(file, text, mode) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, text.replace(/\r\n?/g, "\n"), "utf8");
  fs.chmodSync(file, mode);
}

function writeBinary(file, bytes) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function collectTarEntries(folder) {
  const entries = [];
  const walk = (directory, prefix) => {
    const names = fs
      .readdirSync(directory)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const full = join(directory, name);
      const relative = prefix ? prefix + "/" + name : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error("Refusing link in build output: " + relative);
      if (stat.isDirectory()) {
        entries.push({ name: relative + "/", mode: 0o755, type: "5", data: Buffer.alloc(0) });
        walk(full, relative);
      } else if (stat.isFile()) {
        const executable = relative === "agent-hub" || relative === "AgentHub.app/Contents/MacOS/AgentHub";
        entries.push({
          name: relative,
          mode: executable ? 0o755 : 0o644,
          type: "0",
          data: fs.readFileSync(full),
        });
      } else {
        throw new Error("Refusing non-regular file in build output: " + relative);
      }
    }
  };
  walk(folder, "");
  return entries;
}

function buildWindowsExe(staging, runtimeJson, payloadBytes, bootstrapText) {
  const winStage = join(staging, "windows");
  const payloadResource = join(winStage, "payload.gz");
  const bootstrapResource = join(winStage, "bootstrap.mjs");
  const runtimeResource = join(winStage, "node-runtime.txt");
  writeBinary(payloadResource, payloadBytes);
  writeText(bootstrapResource, bootstrapText, 0o644);
  const runtimeLines = ["win-x64", "win-arm64"].map((archKey) => {
    const entry = windowsRuntimeEntry(runtimeJson, archKey);
    return archKey + " " + runtimeJson.version + " " + entry.file + " " + entry.sha256;
  });
  writeText(runtimeResource, runtimeLines.join("\n") + "\n", 0o644);
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const compiler = [
    join(systemRoot, "Microsoft.NET", "FrameworkArm64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find((candidate) => fs.existsSync(candidate));
  if (!compiler) throw new Error("Cannot find the .NET Framework 4 C# compiler (csc.exe).");
  execFileSync(
    compiler,
    [
      "/nologo",
      "/target:winexe",
      "/platform:anycpu",
      "/optimize+",
      "/reference:System.Windows.Forms.dll",
      "/reference:System.Drawing.dll",
      "/reference:System.IO.Compression.dll",
      "/resource:" + payloadResource + ",payload",
      "/resource:" + bootstrapResource + ",bootstrap",
      "/resource:" + runtimeResource + ",nodeRuntime",
      "/out:" + join(out, "AgentHub.exe"),
      join(src, "AgentHub.cs"),
    ],
    { stdio: "inherit", windowsHide: true },
  );
}

function windowsRuntimeEntry(runtimeJson, archKey) {
  const entry = runtimeJson.archives && runtimeJson.archives[archKey];
  if (!entry || !entry.file || !entry.sha256)
    throw new Error("Missing Windows runtime entry: " + archKey);
  return entry;
}

function buildInstallScript(template, values) {
  let text = template;
  for (const [placeholder, value] of Object.entries(values)) {
    if (!text.includes(placeholder))
      throw new Error("install.ps1 template is missing placeholder " + placeholder);
    text = text.split(placeholder).join(value);
  }
  const remaining = text.match(/__[A-Za-z0-9_]+__/g);
  if (remaining) {
    throw new Error(
      "install.ps1 has unreplaced placeholders: " + [...new Set(remaining)].join(", "),
    );
  }
  return text;
}

fs.mkdirSync(out, { recursive: true });
for (const name of fs.readdirSync(out)) {
  fs.rmSync(join(out, name), { recursive: true, force: true });
}

const staging = fs.mkdtempSync(join(os.tmpdir(), "agent-hub-build-"));
try {
  const manifest = JSON.parse(readTextLf(join(root, "package.json")));
  if (manifest.name !== "agent-hub") throw new Error("Expected an agent-hub checkout.");
  const payload = buildPayload(
    root,
    nativeBundles.length > 0
      ? { extraFiles: [{ path: NATIVE_BUNDLES_PATH, bytes: nativePinsBytes(nativeBundles, manifest.version) }] }
      : undefined,
  );
  if (!payload.files.some((file) => file.path === "packaging/bootstrap.mjs"))
    throw new Error("The Agent Hub payload must include packaging/bootstrap.mjs for self-update.");
  const payloadBytes = encodePayload(payload);
  writeBinary(join(out, payloadFileName), payloadBytes);
  for (const bundle of nativeBundles) writeBinary(join(out, bundle.file), bundle.bytes);
  const launchText = readTextLf(join(src, "launch.sh"));
  const bootstrapText = readTextLf(join(src, "bootstrap.mjs"));
  const runtimeJsonText = readTextLf(join(src, "node-runtime.json"));
  const runtimeJson = JSON.parse(runtimeJsonText);
  const infoPlist = readTextLf(join(src, "Info.plist")).replaceAll(
    "__VERSION__",
    String(manifest.version),
  );

  const linuxRoot = join(staging, "linux");
  writeText(join(linuxRoot, "agent-hub"), launchText, 0o755);
  writeText(join(linuxRoot, "payload", "bootstrap.mjs"), bootstrapText, 0o644);
  writeText(join(linuxRoot, "payload", "node-runtime.json"), runtimeJsonText, 0o644);
  writeBinary(join(linuxRoot, "payload", payloadFileName), payloadBytes);

  const macRoot = join(staging, "mac");
  const contents = join(macRoot, "AgentHub.app", "Contents");
  writeText(join(macRoot, "agent-hub"), launchText, 0o755);
  writeText(join(contents, "Info.plist"), infoPlist, 0o644);
  writeText(join(contents, "MacOS", "AgentHub"), launchText, 0o755);
  writeText(join(contents, "Resources", "bootstrap.mjs"), bootstrapText, 0o644);
  writeText(join(contents, "Resources", "node-runtime.json"), runtimeJsonText, 0o644);
  writeBinary(join(contents, "Resources", payloadFileName), payloadBytes);

  fs.writeFileSync(
    join(out, "AgentHub-macOS.tar.gz"),
    gzipSync(buildTar(collectTarEntries(macRoot))),
  );
  fs.writeFileSync(
    join(out, "AgentHub-Linux.tar.gz"),
    gzipSync(buildTar(collectTarEntries(linuxRoot))),
  );
  const windowsPayloadRoot = join(staging, "windows-payload");
  const windowsPayload = join(windowsPayloadRoot, "payload");
  writeText(join(windowsPayload, "bootstrap.mjs"), bootstrapText, 0o644);
  writeText(join(windowsPayload, "node-runtime.json"), runtimeJsonText, 0o644);
  writeBinary(join(windowsPayload, payloadFileName), payloadBytes);
  const windowsArchive = gzipSync(buildTar(collectTarEntries(windowsPayloadRoot)));
  writeBinary(join(out, "AgentHub-Windows.tar.gz"), windowsArchive);
  const winX64 = windowsRuntimeEntry(runtimeJson, "win-x64");
  const winArm64 = windowsRuntimeEntry(runtimeJson, "win-arm64");
  const installTemplate = readTextLf(join(src, "install.ps1"));
  const installText = buildInstallScript(installTemplate, {
    __VERSION__: String(manifest.version),
    __PAYLOAD_SHA256__: hash(windowsArchive),
    __NODE_VERSION__: String(runtimeJson.version),
    __NODE_X64_FILE__: winX64.file,
    __NODE_X64_SHA256__: winX64.sha256,
    __NODE_ARM64_FILE__: winArm64.file,
    __NODE_ARM64_SHA256__: winArm64.sha256,
  });
  if (/[^\x00-\x7f]/.test(installText))
    throw new Error("install.ps1 must contain ASCII characters only.");
  if (/AgentHub\.exe/i.test(installText))
    throw new Error("install.ps1 must not refer to AgentHub.exe.");
  writeText(join(out, "install.ps1"), installText, 0o644);
  if (windows) buildWindowsExe(staging, runtimeJson, payloadBytes, bootstrapText);

  const checkEnv = {
    ...process.env,
    AGENT_HUB_ROOT: root,
    AGENT_HUB_NODE: process.execPath,
  };
  if (windows) {
    execFileSync(join(out, "AgentHub.exe"), ["--help"], {
      cwd: root,
      env: checkEnv,
      stdio: "ignore",
      windowsHide: true,
    });
  } else {
    const checkLauncher = join(staging, "linux", "agent-hub");
    fs.chmodSync(checkLauncher, 0o755);
    execFileSync(checkLauncher, ["--help"], {
      cwd: root,
      env: checkEnv,
      stdio: "ignore",
      windowsHide: true,
    });
  }

  const built = [...releaseNames, ...nativeBundles.map((bundle) => bundle.file)].filter((name) =>
    fs.existsSync(join(out, name)),
  );
  fs.writeFileSync(
    join(out, "checksums.txt"),
    built.map((name) => hash(fs.readFileSync(join(out, name))) + "  " + name + "\n").join(""),
  );
  console.log("Built and checked " + built.join(", "));
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
