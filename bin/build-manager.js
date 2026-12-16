import fs from "node:fs";
import os from "node:os";
import { join, dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { root, hash } from "../src/updater/platform.js";
import { buildPayload, encodePayload, payloadFileName } from "../src/updater/payload.js";

// Tests build into their own empty folder; only dist/ itself is ever cleared.
const cliArgs = process.argv.slice(2);
let customOut;
if (cliArgs.length === 0) {
  customOut = undefined;
} else if (cliArgs.length === 2 && cliArgs[0] === "--out" && cliArgs[1]) {
  customOut = cliArgs[1];
} else {
  throw new Error("Usage: node bin/build-manager.js [--out DIR]");
}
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

function writeHeaderField(header, offset, length, value) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new Error("Tar header field is too long.");
  bytes.copy(header, offset);
}

function writeOctalField(header, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  header.write(text + "\0", offset, length, "ascii");
}

function tarHeader(entry, mtime) {
  const header = Buffer.alloc(512, 0);
  const fullName = entry.name;
  let name = fullName;
  let prefix = "";
  if (Buffer.byteLength(fullName, "utf8") > 100) {
    let split = -1;
    for (let index = fullName.length - 1; index > 0; index--) {
      if (fullName[index] !== "/") continue;
      const candidatePrefix = fullName.slice(0, index);
      const candidateName = fullName.slice(index + 1);
      if (
        Buffer.byteLength(candidatePrefix, "utf8") <= 155 &&
        Buffer.byteLength(candidateName, "utf8") <= 100
      ) {
        split = index;
        break;
      }
    }
    if (split < 0) throw new Error("Tar path is too long: " + fullName);
    prefix = fullName.slice(0, split);
    name = fullName.slice(split + 1);
  }
  writeHeaderField(header, 0, 100, name);
  writeOctalField(header, 100, 8, entry.mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, entry.data.length);
  writeOctalField(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header.write(entry.type, 156, 1, "ascii");
  writeHeaderField(header, 257, 6, "ustar\0");
  writeHeaderField(header, 263, 2, "00");
  if (prefix) writeHeaderField(header, 345, 155, prefix);
  let checksum = 0;
  for (let index = 0; index < 512; index++) checksum += header[index];
  const checksumText = checksum.toString(8).padStart(6, "0").slice(-6) + "\0 ";
  header.write(checksumText, 148, 8, "ascii");
  return header;
}

function buildTar(entries) {
  const mtime = Math.floor(Date.now() / 1000);
  const chunks = [];
  for (const entry of entries) {
    chunks.push(tarHeader(entry, mtime));
    if (entry.data.length > 0) {
      chunks.push(entry.data);
      const remainder = entry.data.length % 512;
      if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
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
  const payload = buildPayload(root);
  if (!payload.files.some((file) => file.path === "packaging/bootstrap.mjs"))
    throw new Error("The Agent Hub payload must include packaging/bootstrap.mjs for self-update.");
  const payloadBytes = encodePayload(payload);
  writeBinary(join(out, payloadFileName), payloadBytes);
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

  const built = releaseNames.filter((name) => fs.existsSync(join(out, name)));
  fs.writeFileSync(
    join(out, "checksums.txt"),
    built.map((name) => hash(fs.readFileSync(join(out, name))) + "  " + name + "\n").join(""),
  );
  console.log("Built and checked " + built.join(", "));
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
