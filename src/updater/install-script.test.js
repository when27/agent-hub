import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { root } from "./platform.js";

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

let runCounter = 0;

function runFiles(base, command, args, options = {}) {
  const outFile = join(base, `run-${++runCounter}.out`);
  const errFile = join(base, `run-${runCounter}.err`);
  const inFile = options.input !== undefined ? join(base, `run-${runCounter}.in`) : null;
  if (inFile) fs.writeFileSync(inFile, options.input);
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  const inFd = inFile ? fs.openSync(inFile, "r") : null;
  try {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [inFd ?? "ignore", outFd, errFd],
      windowsHide: true,
      timeout: options.timeout ?? 120000,
    });
    return {
      status: result.status,
      signal: result.signal,
      error: result.error,
      stdout: fs.readFileSync(outFile, "utf8"),
      stderr: fs.readFileSync(errFile, "utf8"),
    };
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    if (inFd !== null) fs.closeSync(inFd);
    if (inFile) fs.rmSync(inFile, { force: true });
  }
}

function findCsc(systemRoot) {
  return [
    join(systemRoot, "Microsoft.NET", "FrameworkArm64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find((candidate) => fs.existsSync(candidate));
}

function windowsTools(t) {
  if (process.platform !== "win32") {
    t.skip("The PowerShell installer runs on Windows only.");
    return null;
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const powershell = join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const tar = join(systemRoot, "System32", "tar.exe");
  const csc = findCsc(systemRoot);
  if (!fs.existsSync(powershell)) {
    t.skip("Windows PowerShell is not installed.");
    return null;
  }
  if (!fs.existsSync(tar)) {
    t.skip("Windows tar.exe is not installed.");
    return null;
  }
  if (!csc) {
    t.skip("The .NET Framework 4 C# compiler is not installed.");
    return null;
  }
  return { systemRoot, powershell, tar, csc };
}

function createBase(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub-install-ps-")));
  // A program that was just made or run can stay locked for some seconds.
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return base;
}

function stripPipes(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

function readTemplate() {
  return fs.readFileSync(join(root, "packaging", "install.ps1"), "utf8");
}

function renderInstallScript(values) {
  const replacements = {
    __VERSION__: values.version ?? "0.1.0",
    __PAYLOAD_SHA256__: values.payloadSha,
    __NODE_VERSION__: values.nodeVersion ?? "24.24.0",
    __NODE_X64_FILE__: values.nodeFile,
    __NODE_X64_SHA256__: values.nodeSha,
    __NODE_ARM64_FILE__: values.nodeArmFile ?? "node-v24.24.0-win-arm64.zip",
    __NODE_ARM64_SHA256__: values.nodeArmSha ?? values.nodeSha,
  };
  let text = readTemplate();
  for (const [placeholder, value] of Object.entries(replacements)) {
    assert.ok(text.includes(placeholder), "install.ps1 template is missing " + placeholder);
    text = text.split(placeholder).join(value);
  }
  assert.doesNotMatch(text, /__[A-Za-z0-9_]+__/);
  return text;
}

function createFixture(t, tools) {
  const base = createBase(t);
  const nodeDirName = "node-v24.24.0-win-x64";
  const nodeFile = nodeDirName + ".zip";
  const staging = join(base, "node-stage");
  const nodeFolder = join(staging, nodeDirName);
  fs.mkdirSync(nodeFolder, { recursive: true });
  const source = join(base, "FakeNode.cs");
  fs.writeFileSync(
    source,
    [
      "using System;",
      "using System.IO;",
      "class FakeNode {",
      "  static int Main(string[] args) {",
      "    string home = Environment.GetEnvironmentVariable(\"USERPROFILE\");",
      "    string log = Environment.GetEnvironmentVariable(\"FAKE_NODE_LOG\");",
      "    if (!string.IsNullOrEmpty(log)) {",
      "      try {",
      "        File.AppendAllText(log, \"CWD=\" + Directory.GetCurrentDirectory() + \"\\nARGS=\" + string.Join(\"|\", args) + \"\\n\");",
      "      } catch {}",
      "    }",
      "    if (args.Length > 0 && args[0] == \"--version\") {",
      "      Console.WriteLine(\"v24.24.0\");",
      "      return 0;",
      "    }",
      "    if (args.Length > 0 && args[0].EndsWith(\"bootstrap.mjs\", StringComparison.OrdinalIgnoreCase)) {",
      "      string app = Path.Combine(home, \".agent-hub\", \"app\");",
      "      Directory.CreateDirectory(Path.Combine(app, \"bin\"));",
      "      File.WriteAllText(Path.Combine(app, \"bin\", \"updater.js\"), \"// stand-in updater\\n\");",
      "      string payload = args.Length > 2 ? args[2] : \"\";",
      "      File.WriteAllText(Path.Combine(app, \"payload-seen.txt\"), payload + \"\\n\");",
      "      File.WriteAllText(Path.Combine(app, \"payload-exists.txt\"), (payload.Length > 0 && File.Exists(payload)) ? \"yes\" : \"no\");",
      "      return 0;",
      "    }",
      "    string command = args.Length > 1 ? args[1] : \"\";",
      "    if (command == \"doctor\") {",
      "      Console.WriteLine(\"[]\");",
      "      return 0;",
      "    }",
      "    if (command == \"fail\") {",
      "      Console.WriteLine(\"manager:fail\");",
      "      return 7;",
      "    }",
      "    if (command == \"gui\") {",
      "      return 0;",
      "    }",
      "    if (command == \"install\") {",
      "      Console.WriteLine(\"installed\");",
      "      return 0;",
      "    }",
      "    Console.WriteLine(\"manager:\" + command);",
      "    return 0;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  const nodeExe = join(nodeFolder, "node.exe");
  const compiled = runFiles(
    base,
    tools.csc,
    ["/nologo", "/target:exe", "/optimize+", "/reference:System.dll", "/out:" + nodeExe, source],
    { cwd: base, env: process.env },
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  const nodeZip = join(base, nodeFile);
  const zipped = runFiles(
    base,
    tools.tar,
    ["-a", "-c", "-f", nodeZip, "-C", staging, nodeDirName],
    { cwd: base, env: process.env },
  );
  assert.equal(zipped.status, 0, "cannot create the test Node zip: " + zipped.stderr);
  const nodeSha = hash(fs.readFileSync(nodeZip));

  const payloadStage = join(base, "payload-stage");
  const payloadFolder = join(payloadStage, "payload");
  fs.mkdirSync(payloadFolder, { recursive: true });
  fs.writeFileSync(join(payloadFolder, "bootstrap.mjs"), "// stand-in bootstrap\n");
  fs.writeFileSync(join(payloadFolder, "agent-hub.json.gz"), "stand-in payload\n");
  fs.writeFileSync(join(payloadFolder, "node-runtime.json"), "{}\n");
  const payloadArchive = join(base, "payload-archive.tar.gz");
  const archived = runFiles(
    base,
    tools.tar,
    ["-czf", payloadArchive, "-C", payloadStage, "payload"],
    { cwd: base, env: process.env },
  );
  assert.equal(archived.status, 0, "cannot create the test payload archive: " + archived.stderr);
  const payloadSha = hash(fs.readFileSync(payloadArchive));

  return {
    base,
    nodeDirName,
    nodeFile,
    nodeExe,
    nodeZip,
    nodeSha,
    payloadArchive,
    payloadSha,
  };
}

function makeEnvironment(base, home, extra) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const temp = join(base, "temp");
  fs.mkdirSync(temp, { recursive: true });
  const localAppData = join(home, "AppData", "Local");
  const appData = join(home, "AppData", "Roaming");
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  return {
    SystemRoot: systemRoot,
    windir: systemRoot,
    ComSpec: join(systemRoot, "System32", "cmd.exe"),
    TEMP: temp,
    TMP: temp,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    PROCESSOR_ARCHITECTURE: "AMD64",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: [
      join(systemRoot, "System32"),
      systemRoot,
      join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
    ].join(";"),
    ...extra,
  };
}

function writeInstallScript(fixture, values, base) {
  const folder = join(base, "launcher files");
  fs.mkdirSync(folder, { recursive: true });
  const scriptPath = join(folder, "install.ps1");
  fs.writeFileSync(scriptPath, renderInstallScript(values), "utf8");
  return scriptPath;
}

function psQuote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function runPowerShell(tools, base, scriptPath, args, env, cwd) {
  return runFiles(
    base,
    tools.powershell,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args],
    { cwd, env, timeout: 120000 },
  );
}

async function waitFor(predicate, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  return false;
}

function findPowerShell7() {
  const folder = join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7");
  return fs.existsSync(join(folder, "pwsh.exe")) ? join(folder, "pwsh.exe") : null;
}

for (const shell of ["Windows PowerShell", "PowerShell 7"])
test(`install.ps1 installs and returns exit codes and JSON in ${shell}, in a home with unusual letters`, (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  if (shell === "PowerShell 7") {
    tools.powershell = findPowerShell7();
    if (!tools.powershell) return t.skip("PowerShell 7 is not installed.");
  }
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "Zo\u00eb's home \u65e5\u672c");
  fs.mkdirSync(home, { recursive: true });
  const log = join(fixture.base, "fake-node.log");
  const values = {
    payloadSha: fixture.payloadSha,
    nodeFile: fixture.nodeFile,
    nodeSha: fixture.nodeSha,
  };
  const scriptPath = writeInstallScript(fixture, values, fixture.base);
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    FAKE_NODE_LOG: log,
  });

  const installed = runPowerShell(tools, fixture.base, scriptPath, ["install"], env, home);
  assert.equal(installed.status, 0, stripPipes(installed.stderr) + installed.stdout);
  assert.match(installed.stdout, /^installed\r?$/m);

  const runtimeDir = join(home, ".agent-hub", "runtime", fixture.nodeDirName);
  assert.ok(fs.existsSync(join(runtimeDir, "node.exe")));
  assert.equal(fs.readFileSync(join(runtimeDir, ".complete"), "utf8").trim(), fixture.nodeSha);
  const appDir = join(home, ".agent-hub", "app");
  assert.ok(fs.existsSync(join(appDir, "bin", "updater.js")));
  assert.equal(fs.readFileSync(join(appDir, "payload-exists.txt"), "utf8").trim(), "yes");
  assert.equal(
    fs.readdirSync(join(fixture.base, "temp")).filter((name) => name.startsWith("agenthub-")).length,
    0,
  );
  assert.equal(
    fs.readdirSync(join(home, ".agent-hub", "runtime")).filter((name) => name.startsWith(".tmp-")).length,
    0,
  );
  const logText = fs.readFileSync(log, "utf8");
  assert.match(logText, /ARGS=.*bootstrap\.mjs\|--payload\|/);
  assert.match(logText, /ARGS=.*updater\.js\|install/);

  const doctor = runPowerShell(tools, fixture.base, scriptPath, ["doctor", "--json"], env, home);
  assert.equal(doctor.status, 0, stripPipes(doctor.stderr) + doctor.stdout);
  assert.deepEqual(JSON.parse(doctor.stdout), []);

  const failed = runPowerShell(tools, fixture.base, scriptPath, ["fail"], env, home);
  assert.equal(failed.status, 7, stripPipes(failed.stderr) + failed.stdout);
  assert.match(failed.stdout, /^manager:fail\r?$/m);
});

test("install.ps1 runs nothing when a checksum does not match", (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);

  for (const kind of ["node", "payload"]) {
    const values = {
      payloadSha: fixture.payloadSha,
      nodeFile: fixture.nodeFile,
      nodeSha: fixture.nodeSha,
    };
    if (kind === "node") values.nodeSha = hash("wrong node checksum");
    else values.payloadSha = hash("wrong payload checksum");
    const scriptPath = writeInstallScript(fixture, values, fixture.base);
    const home = join(fixture.base, `home '${kind}' name`);
    fs.mkdirSync(home, { recursive: true });
    const log = join(fixture.base, `fake-${kind}.log`);
    const env = makeEnvironment(fixture.base, home, {
      AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
      AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
      FAKE_NODE_LOG: log,
    });
    const result = runPowerShell(tools, fixture.base, scriptPath, ["install"], env, home);
    assert.notEqual(result.status, 0, kind + " checksum failure must exit nonzero");
    assert.match(
      result.stdout,
      kind === "node" ? /Node\.js download checksum did not match/ : /Agent Hub download checksum did not match/,
      result.stderr + result.stdout,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /CategoryInfo/, "errors must be plain sentences");
    assert.equal(fs.existsSync(join(home, ".agent-hub", "app")), false, kind + " installed the app");
    // A verified Node.js may stay for the next try; an unverified one must not.
    const runtime = join(home, ".agent-hub", "runtime");
    assert.deepEqual(fs.readdirSync(runtime), kind === "node" ? [] : [fixture.nodeDirName]);
    assert.equal(fs.existsSync(log), false, kind + " ran the stand-in Node program");
    assert.equal(
      fs.readdirSync(join(fixture.base, "temp")).filter((name) => name.startsWith("agenthub-")).length,
      0,
    );
  }
});

test("install.ps1 runs through iex without closing the session or leaking variables", async (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "iex home's name");
  fs.mkdirSync(home, { recursive: true });
  const log = join(fixture.base, "iex-node.log");
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    FAKE_NODE_LOG: log,
  });
  const wrapper = join(fixture.base, "iex-wrapper.ps1");
  fs.writeFileSync(
    wrapper,
    [
      "$text = Get-Content -LiteralPath " + psQuote(scriptPath) + " -Raw",
      "$locationBefore = (Get-Location).Path",
      "$baseline = @(Get-Variable | ForEach-Object { $_.Name })",
    // LASTEXITCODE is PowerShell's own and appears after any native program.
      "$baseline += 'baseline', 'LASTEXITCODE'",
      "iex $text",
      "Write-Output 'SESSION_ALIVE'",
      "$after = @(Get-Variable | ForEach-Object { $_.Name })",
      "$leaked = @($after | Where-Object { $baseline -notcontains $_ -and @('after','leaked') -notcontains $_ })",
      "if ($leaked.Count -eq 0) { Write-Output 'NO_LEAKED_VARS' } else { Write-Output ('LEAKED=' + ($leaked -join ',')) }",
      "if ((Get-Location).Path -eq $locationBefore) { Write-Output 'LOCATION_SAME' } else { Write-Output 'LOCATION_CHANGED' }",
      "",
    ].join("\n"),
    "utf8",
  );
  const result = runPowerShell(tools, fixture.base, wrapper, [], env, home);
  assert.equal(result.status, 0, stripPipes(result.stderr) + result.stdout);
  assert.match(result.stdout, /SESSION_ALIVE/);
  assert.match(result.stdout, /NO_LEAKED_VARS/, result.stdout);
  assert.match(result.stdout, /LOCATION_SAME/);
  assert.match(result.stdout, /opening in your browser/i);
  assert.ok(fs.existsSync(join(home, ".agent-hub", "app", "bin", "updater.js")));
  assert.ok(
    await waitFor(() => fs.existsSync(log) && /ARGS=.*updater\.js\|gui/.test(fs.readFileSync(log, "utf8"))),
    "the hidden GUI manager did not start",
  );
});

test("install.ps1 works in Constrained Language Mode", (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "clm home");
  fs.mkdirSync(home, { recursive: true });
  const log = join(fixture.base, "clm-node.log");
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    FAKE_NODE_LOG: log,
  });
  const wrapper = join(fixture.base, "clm-wrapper.ps1");
  fs.writeFileSync(
    wrapper,
    [
      "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
      "& " + psQuote(scriptPath) + " install",
      "exit $LASTEXITCODE",
      "",
    ].join("\n"),
    "utf8",
  );
  const result = runPowerShell(tools, fixture.base, wrapper, [], env, home);
  assert.equal(result.status, 0, stripPipes(result.stderr) + result.stdout);
  assert.match(result.stdout, /^installed\r?$/m);
  assert.ok(fs.existsSync(join(home, ".agent-hub", "runtime", fixture.nodeDirName, "node.exe")));
  assert.ok(fs.existsSync(join(home, ".agent-hub", "app", "bin", "updater.js")));
});

test("the built Windows installer script and archive are clean", (t) => {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    if (!findCsc(systemRoot)) {
      t.skip("The .NET Framework 4 C# compiler is not installed.");
      return;
    }
  }
  const base = createBase(t);
  const dist = join(base, "dist");
  const built = runFiles(base, process.execPath, [join(root, "bin", "build-manager.js"), "--out", dist], {
    cwd: root,
    env: process.env,
    timeout: 300000,
  });
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const installText = fs.readFileSync(join(dist, "install.ps1"), "utf8");
  assert.doesNotMatch(installText, /AgentHub\.exe/i);
  assert.match(installText, /^[\x00-\x7f]*$/);
  assert.doesNotMatch(installText, /__[A-Za-z0-9_]+__/);
  assert.match(installText, /Get-FileHash/);
  const archive = fs.readFileSync(join(dist, "AgentHub-Windows.tar.gz"));
  assert.ok(archive.length > 0);
  assert.ok(installText.includes(hash(archive)), "install.ps1 must embed the archive checksum");
  const checksums = fs.readFileSync(join(dist, "checksums.txt"), "utf8");
  assert.ok(checksums.includes(hash(archive) + "  AgentHub-Windows.tar.gz"));
  assert.ok(checksums.includes(hash(fs.readFileSync(join(dist, "install.ps1"))) + "  install.ps1"));
  const universal = fs.readFileSync(join(dist, "agent-hub.json.gz"));
  const payload = JSON.parse(gunzipSync(universal).toString("utf8"));
  assert.equal(payload.schema, 1);
  assert.equal(payload.name, "agent-hub");
  assert.ok(payload.files.some((file) => file.path === "packaging/bootstrap.mjs"));
  assert.ok(checksums.includes(hash(universal) + "  agent-hub.json.gz"));
});

test("install.ps1 runs via piped iex under StrictMode and Stop without closing on errors", async (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "strict iex home");
  fs.mkdirSync(home, { recursive: true });
  const log = join(fixture.base, "strict-node.log");
  const goodScript = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  const badFolder = join(fixture.base, "bad-launcher");
  fs.mkdirSync(badFolder, { recursive: true });
  const badScript = join(badFolder, "install.ps1");
  fs.writeFileSync(
    badScript,
    renderInstallScript({
      payloadSha: hash("wrong payload"),
      nodeFile: fixture.nodeFile,
      nodeSha: fixture.nodeSha,
    }),
    "utf8",
  );
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    FAKE_NODE_LOG: log,
  });
  const wrapper = join(fixture.base, "strict-iex-wrapper.ps1");
  fs.writeFileSync(
    wrapper,
    [
      "Set-StrictMode -Version Latest",
      "$ErrorActionPreference = 'Stop'",
      "$locationBefore = (Get-Location).Path",
      "$baseline = @(Get-Variable | ForEach-Object { $_.Name })",
      "$baseline += 'baseline', 'LASTEXITCODE', 'goodText', 'badText'",
      "$badText = Get-Content -LiteralPath " + psQuote(badScript) + " -Raw",
      "$badText | iex",
      "Write-Output 'ALIVE_AFTER_ERROR'",
      "$goodText = Get-Content -LiteralPath " + psQuote(goodScript) + " -Raw",
      "$goodText | iex",
      "Write-Output 'ALIVE_AFTER_SUCCESS'",
      "$after = @(Get-Variable | ForEach-Object { $_.Name })",
      "$leaked = @($after | Where-Object { $baseline -notcontains $_ -and @('after','leaked') -notcontains $_ })",
      "if ($leaked.Count -eq 0) { Write-Output 'NO_LEAKED_VARS' } else { Write-Output ('LEAKED=' + ($leaked -join ',')) }",
      "if ((Get-Location).Path -eq $locationBefore) { Write-Output 'LOCATION_SAME' } else { Write-Output 'LOCATION_CHANGED' }",
      "",
    ].join("\n"),
    "utf8",
  );
  // Pass outer arguments (--json) to confirm piped iex ignores the calling script's $args.
  const result = runPowerShell(tools, fixture.base, wrapper, ["--json"], env, home);
  assert.equal(result.status, 0, stripPipes(result.stderr) + result.stdout);
  assert.match(result.stdout, /ALIVE_AFTER_ERROR/);
  assert.match(result.stdout, /ALIVE_AFTER_SUCCESS/);
  assert.match(result.stdout, /NO_LEAKED_VARS/, result.stdout);
  assert.match(result.stdout, /LOCATION_SAME/);
  assert.ok(
    await waitFor(() => fs.existsSync(log) && /ARGS=.*updater\.js\|gui/.test(fs.readFileSync(log, "utf8"))),
    "the hidden GUI manager did not start under StrictMode",
  );
  const logText = fs.readFileSync(log, "utf8");
  assert.ok(
    logText.toLowerCase().includes("cwd=" + join(home, ".agent-hub", "app").toLowerCase()),
    "GUI manager should start with .agent-hub\\app as working directory: " + logText,
  );
});

test("install.ps1 falls back to certutil.exe on Unicode paths when Get-FileHash fails", (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "Zo\u00eb \u592a\u90ce certutil");
  fs.mkdirSync(home, { recursive: true });
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
  });
  const wrapper = join(fixture.base, "certutil-wrapper.ps1");
  fs.writeFileSync(
    wrapper,
    [
      "function Get-FileHash { throw 'Get-FileHash blocked' }",
      "& " + psQuote(scriptPath) + " install",
      "exit $LASTEXITCODE",
      "",
    ].join("\n"),
    "utf8",
  );
  const result = runPowerShell(tools, fixture.base, wrapper, [], env, home);
  assert.equal(result.status, 0, stripPipes(result.stderr) + result.stdout);
  assert.match(result.stdout, /^installed\r?$/m);
  assert.ok(fs.existsSync(join(home, ".agent-hub", "runtime", fixture.nodeDirName, "node.exe")));
});

test("install.ps1 recovers stale locks and coordinates concurrent runs", async (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );

  // 1. Stale lock (dead PID) + leftover .tmp-* + incomplete runtime folder.
  const recoveryHome = join(fixture.base, "recovery home");
  const recoveryRuntime = join(recoveryHome, ".agent-hub", "runtime");
  fs.mkdirSync(join(recoveryRuntime, ".tmp-killed", fixture.nodeDirName), { recursive: true });
  fs.mkdirSync(join(recoveryRuntime, fixture.nodeDirName), { recursive: true });
  fs.writeFileSync(join(recoveryRuntime, fixture.nodeDirName, "node.exe"), "half written");
  fs.writeFileSync(join(recoveryRuntime, ".install.lock"), "999999999\n");
  // One that was stopped while it removed an old lock leaves this behind.
  const clearing = join(recoveryRuntime, ".install.lock.clear"), old = new Date(Date.now() - 5 * 60_000);
  fs.writeFileSync(clearing, "");
  fs.utimesSync(clearing, old, old);
  // Removing the leftovers must not delete files behind a folder link inside them.
  const linkedFolder = join(fixture.base, "someone else's files");
  fs.mkdirSync(linkedFolder);
  fs.writeFileSync(join(linkedFolder, "precious.txt"), "keep me");
  for (const leftover of [".tmp-killed", fixture.nodeDirName])
    fs.symlinkSync(linkedFolder, join(recoveryRuntime, leftover, "link"), "junction");
  const recoveryEnv = makeEnvironment(fixture.base, recoveryHome, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
  });
  const recovered = runPowerShell(tools, fixture.base, scriptPath, ["install"], recoveryEnv, recoveryHome);
  assert.equal(recovered.status, 0, stripPipes(recovered.stderr) + recovered.stdout);
  assert.deepEqual(fs.readdirSync(recoveryRuntime), [fixture.nodeDirName]);
  assert.equal(fs.readFileSync(join(linkedFolder, "precious.txt"), "utf8"), "keep me");
  assert.equal(
    fs.readFileSync(join(recoveryRuntime, fixture.nodeDirName, ".complete"), "utf8").trim(),
    fixture.nodeSha,
  );

  // 2. Two concurrent install.ps1 runs over the lock of one that is gone.
  const raceHome = join(fixture.base, "concurrent home");
  fs.mkdirSync(join(raceHome, ".agent-hub", "runtime"), { recursive: true });
  fs.writeFileSync(join(raceHome, ".agent-hub", "runtime", ".install.lock"), "999999999\n");
  const raceEnv = makeEnvironment(fixture.base, raceHome, {
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
  });
  const spawnPs = (args) =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(
        tools.powershell,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args],
        { cwd: raceHome, env: raceEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 120000 },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
    });
  const results = await Promise.all([spawnPs(["install"]), spawnPs(["install"])]);
  for (const res of results) {
    assert.equal(res.status, 0, stripPipes(res.stderr) + res.stdout);
    assert.match(res.stdout, /^installed\r?$/m);
  }
  const raceRuntime = join(raceHome, ".agent-hub", "runtime");
  assert.deepEqual(fs.readdirSync(raceRuntime), [fixture.nodeDirName]);
  assert.equal(fs.existsSync(join(raceRuntime, fixture.nodeDirName, fixture.nodeDirName)), false);
});

test("install.ps1 never removes the lock of an installer that took over while it looked at an old one", async (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  await Promise.all([1, 2, 3, 4, 5, 6].map(async (look) => {
    const home = join(fixture.base, "home " + look);
    const lock = join(home, ".agent-hub", "runtime", ".install.lock"), taken = join(home, "taken");
    fs.mkdirSync(join(home, ".agent-hub", "runtime"), { recursive: true });
    fs.writeFileSync(lock, "999999999\n");
    // The old lock goes away right after this look at it, and the other installer's lock is there before the next command.
    // In between, Windows says that the file is from the year 1601. From the fifth look on, this installer holds the .clear file.
    const wrapper = join(fixture.base, "take over " + look + ".ps1");
    fs.writeFileSync(wrapper, [
      "$global:looks = 0",
      "function Step-Lock([string]$Path, [scriptblock]$Command) {",
      "  $isLock = $Path -like '*.install.lock'",
      "  if ($isLock -and $global:looks -eq " + look + " -and -not (Test-Path -LiteralPath " + psQuote(taken) + ")) {",
      "    [IO.File]::WriteAllText($Path, '" + process.pid + "')",
      "    [IO.File]::WriteAllText(" + psQuote(taken) + ", '')",
      "  }",
      "  & $Command",
      "  if ($isLock -and ++$global:looks -eq " + look + ") { [IO.File]::Delete($Path) }",
      "}",
      "function Get-Item([string]$LiteralPath, [switch]$Force, $ErrorAction) {",
      "  $given = $PSBoundParameters",
      "  Step-Lock $LiteralPath { Microsoft.PowerShell.Management\\Get-Item @given }",
      "}",
      "function Get-Content([string]$LiteralPath, [int]$TotalCount, $ErrorAction) {",
      "  $given = $PSBoundParameters",
      "  Step-Lock $LiteralPath { Microsoft.PowerShell.Management\\Get-Content @given }",
      "}",
      "function New-Item([string]$Path, [string]$ItemType, [string]$Value, [switch]$Force, $ErrorAction) {",
      "  $given = $PSBoundParameters",
      "  $before = $global:looks",
      "  try { Step-Lock $Path { Microsoft.PowerShell.Management\\New-Item @given } } finally { $global:looks = $before }",
      "}",
      "& " + psQuote(scriptPath) + " install",
      "exit $LASTEXITCODE",
      "",
    ].join("\n"));
    const env = makeEnvironment(fixture.base, home, {
      AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
      AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    });
    const child = spawn(tools.powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", wrapper],
      { cwd: home, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
    t.after(() => child.kill());
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (printed += chunk));
    const ended = new Promise((resolve) => child.on("close", resolve));
    // In an empty home, PowerShell 5.1 reads all installed modules anew. That took GitHub's computers 25 seconds, for one at a time.
    const isWaiting = () => fs.existsSync(taken) && /Waiting for another/.test(printed);
    await waitFor(() => isWaiting() || child.exitCode !== null, 240_000);
    assert.ok(isWaiting(), "look " + look + ": " + printed);
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid), "look " + look);
    fs.unlinkSync(lock);
    assert.equal(await ended, 0, printed);
  }));
});

for (const shell of ["Windows PowerShell", "PowerShell 7"])
test(`install.ps1 uses AGENT_HUB_NODE and needs no Node.js archive in ${shell}`, (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  if (shell === "PowerShell 7") {
    tools.powershell = findPowerShell7();
    if (!tools.powershell) return t.skip("PowerShell 7 is not installed.");
  }
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "custom node home");
  fs.mkdirSync(home, { recursive: true });
  const log = join(fixture.base, "custom-node.log");
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE: fixture.nodeExe,
    AGENT_HUB_NODE_ARCHIVE: join(fixture.base, "missing-node.zip"),
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    FAKE_NODE_LOG: log,
  });
  const result = runPowerShell(tools, fixture.base, scriptPath, ["install"], env, home);
  assert.equal(result.status, 0, stripPipes(result.stderr) + result.stdout);
  assert.match(result.stdout, /^installed\r?$/m);
  const logText = fs.readFileSync(log, "utf8");
  assert.match(logText, /ARGS=--version/);
  assert.match(logText, /ARGS=.*updater\.js\|install/);
  assert.equal(fs.existsSync(join(home, ".agent-hub", "runtime")), false);
  assert.ok(fs.existsSync(join(home, ".agent-hub", "app", "bin", "updater.js")));
});

test("install.ps1 refuses a missing or relative AGENT_HUB_NODE path and writes nothing", (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const fixture = createFixture(t, tools);
  for (const [label, value] of [
    ["missing", join(fixture.base, "missing-node.exe")],
    ["relative", "missing-node.exe"],
  ]) {
    const home = join(fixture.base, label + " node home");
    fs.mkdirSync(home, { recursive: true });
    const scriptPath = writeInstallScript(
      fixture,
      { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
      fixture.base,
    );
    const env = makeEnvironment(fixture.base, home, {
      AGENT_HUB_NODE: value,
      AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
      AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
    });
    const result = runPowerShell(tools, fixture.base, scriptPath, ["install"], env, home);
    assert.notEqual(result.status, 0, label + " AGENT_HUB_NODE must fail");
    assert.equal(
      result.stdout.trim(),
      "The Node path in AGENT_HUB_NODE was not found. Set it to Node.js 24 or newer, or clear it and run the installer again.",
      label + ": " + result.stderr + result.stdout,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /CategoryInfo/, "errors must be plain sentences");
    assert.equal(fs.existsSync(join(home, ".agent-hub")), false, label + " wrote into the home folder");
    assert.equal(
      fs.readdirSync(join(fixture.base, "temp")).filter((name) => name.startsWith("agenthub-")).length,
      0,
      label + " wrote into the temp folder",
    );
  }
});

for (const shell of ["Windows PowerShell", "PowerShell 7"])
test(`install.ps1 refuses a too old AGENT_HUB_NODE .cmd in ${shell}`, (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  if (shell === "PowerShell 7") {
    tools.powershell = findPowerShell7();
    if (!tools.powershell) return t.skip("PowerShell 7 is not installed.");
  }
  const fixture = createFixture(t, tools);
  const home = join(fixture.base, "old node home");
  fs.mkdirSync(home, { recursive: true });
  const oldNode = join(fixture.base, "old-node.cmd");
  fs.writeFileSync(oldNode, "@echo v18.0.0\r\n");
  const scriptPath = writeInstallScript(
    fixture,
    { payloadSha: fixture.payloadSha, nodeFile: fixture.nodeFile, nodeSha: fixture.nodeSha },
    fixture.base,
  );
  const env = makeEnvironment(fixture.base, home, {
    AGENT_HUB_NODE: oldNode,
    AGENT_HUB_NODE_ARCHIVE: fixture.nodeZip,
    AGENT_HUB_PAYLOAD_ARCHIVE: fixture.payloadArchive,
  });
  const result = runPowerShell(tools, fixture.base, scriptPath, ["install"], env, home);
  assert.notEqual(result.status, 0, "an old AGENT_HUB_NODE must fail");
  assert.equal(
    result.stdout.trim(),
    "The Node.js in AGENT_HUB_NODE is too old or does not start. Set it to Node.js 24 or newer, or clear it and run the installer again.",
    result.stderr + result.stdout,
  );
  assert.doesNotMatch(result.stdout + result.stderr, /CategoryInfo/, "errors must be plain sentences");
  assert.equal(fs.existsSync(join(home, ".agent-hub")), false, "the old Node wrote into the home folder");
  assert.equal(
    fs.readdirSync(join(fixture.base, "temp")).filter((name) => name.startsWith("agenthub-")).length,
    0,
    "the old Node wrote into the temp folder",
  );
});

test("install.ps1 names the lock file when another installer holds it", (t) => {
  const tools = windowsTools(t);
  if (!tools) return;
  const base = createBase(t);
  const home = join(base, "locked home");
  const lockFile = join(home, ".agent-hub", "runtime", ".install.lock");
  fs.mkdirSync(join(home, ".agent-hub", "runtime"), { recursive: true });
  fs.writeFileSync(lockFile, String(process.pid) + "\n");
  const scriptPath = writeInstallScript(
    {},
    { payloadSha: hash("payload"), nodeFile: "node-v24.24.0-win-x64.zip", nodeSha: hash("node") },
    base,
  );
  // Skipping the sleep keeps the 600 tries below a few seconds; the lock logic itself stays the same.
  const wrapper = join(base, "lock-message-wrapper.ps1");
  fs.writeFileSync(
    wrapper,
    [
      "function Start-Sleep { param([int]$Milliseconds) }",
      "& " + psQuote(scriptPath) + " install",
      "exit $LASTEXITCODE",
      "",
    ].join("\n"),
    "utf8",
  );
  const env = makeEnvironment(base, home, {});
  const result = runPowerShell(tools, base, wrapper, [], env, home);
  assert.notEqual(result.status, 0, "a live lock must fail");
  const expected =
    "Another Agent Hub installer is installing Node.js. Wait for it to finish and run the installer again. " +
    "If no other installer is open, delete " + lockFile + " first.";
  assert.ok(result.stdout.split(/\r?\n/).includes(expected), result.stderr + result.stdout);
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(process.pid) + "\n");
  const launcher = fs.readFileSync(join(root, "packaging", "AgentHub.cs"), "utf8");
  assert.ok(
    launcher.includes('If no other launcher is open, delete " + lockPath + " first.'),
    "the launcher lock message must name the lock file",
  );
});

test("build-manager.js refuses missing or invalid --out arguments", (t) => {
  const base = createBase(t);
  for (const args of [["--out"], ["--out", ""], ["--out=other"], ["--unknown"]]) {
    const result = runFiles(base, process.execPath, [join(root, "bin", "build-manager.js"), ...args], {
      cwd: root,
      env: process.env,
      timeout: 30000,
    });
    assert.notEqual(result.status, 0, "expected failure for " + args.join(" "));
    assert.match(result.stderr, /Usage: node bin\/build-manager\.js \[--out DIR\]/);
  }
});
