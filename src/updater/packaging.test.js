import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { root } from "./platform.js";

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

test("the macOS build does not ad-hoc sign the shell-script launcher bundle", () => {
  const source = fs.readFileSync(join(root, "bin", "build-manager.js"), "utf8");
  assert.doesNotMatch(source, /\bcodesign\b/);
  assert.doesNotMatch(source, /--sign/);
  assert.match(source, /FrameworkArm64/);
});

test("POSIX launcher, fresh check and CI workflow avoid known cross-platform pitfalls", () => {
  const launch = fs.readFileSync(join(root, "packaging", "launch.sh"), "utf8");
  assert.doesNotMatch(launch, /printf '%s'[^\\n]*\|\s*sed/);
  assert.match(launch, /sha256sum < "\$archive"/);
  assert.match(launch, /shasum -a 256 < "\$archive"/);
  assert.match(launch, /tar -xzf - -C "\$tempDir" < "\$archive"/);
  assert.doesNotMatch(launch, /export PATH="\$\{PATH:-\}:/);
  assert.match(launch, /\.install\.lock/);

  const fresh = fs.readFileSync(join(root, "bin", "check-fresh-install.js"), "utf8");
  assert.doesNotMatch(fresh, /symlinkSync\(candidate, target\)/);
  assert.match(fresh, /exec \$\{shellSingleQuote\(candidate\)\}/);
  assert.match(fresh, /fs\.realpathSync\.native\(fs\.mkdtempSync/);

  const workflow = fs.readFileSync(join(root, ".github", "workflows", "manager.yml"), "utf8");
  assert.match(workflow, /dnf install -y --allowerasing curl/);
});

test("build and release publish the universal payload with checksums and bootstrap", () => {
  const build = fs.readFileSync(join(root, "bin", "build-manager.js"), "utf8");
  assert.match(build, /agent-hub\.json\.gz/);
  assert.match(build, /packaging\/bootstrap\.mjs/);
  const workflow = fs.readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
  assert.match(workflow, /dist\/agent-hub\.json\.gz/);
  assert.match(workflow, /sha256sum[^\n]*agent-hub\.json\.gz/);
  assert.match(workflow, /gh release create[^\n]*release\/agent-hub\.json\.gz/);
  assert.match(workflow, /gh release create[^\n]*--notes-file notes\.md/);
});

test("the change log describes the current version, because releases use that section as their notes", () => {
  const { version } = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
  const sections = fs.readFileSync(join(root, "CHANGELOG.md"), "utf8").split(/^## /m).slice(1);
  const currentIndex = sections.findIndex((section) => section.startsWith(version + " ("));
  assert.ok(currentIndex >= 0, "CHANGELOG.md must have a section for " + version);
  assert.ok(
    sections.slice(0, currentIndex).every((section) => /^Unreleased\b/.test(section)),
    "only unreleased sections may come before " + version,
  );
  const current = sections[currentIndex].replaceAll("\r\n", "\n");
  assert.match(current, /^- \S/m, "the section needs written changes");
  assert.doesNotMatch(current, /\/(compare|commits)\//, "describe the changes instead of linking to the commits");
});

test("Windows launcher separates read and disk errors and extracts paths over MAX_PATH", {
  skip: process.platform !== "win32",
}, (t) => {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const csc = [
    join(systemRoot, "Microsoft.NET", "FrameworkArm64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find((candidate) => fs.existsSync(candidate));
  if (!csc) {
    t.skip("The .NET Framework 4 C# compiler is not installed.");
    return;
  }
  const base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "hub-cs-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const harness = join(base, "Harness.cs");
  fs.writeFileSync(harness, [
    "using System;",
    "using System.IO;",
    "using System.IO.Compression;",
    "using System.Reflection;",
    "class Harness {",
    "  class FailingReadStream : Stream {",
    "    public override bool CanRead { get { return true; } }",
    "    public override bool CanSeek { get { return false; } }",
    "    public override bool CanWrite { get { return false; } }",
    "    public override long Length { get { return 0; } }",
    "    public override long Position { get { return 0; } set {} }",
    "    public override void Flush() {}",
    "    public override int Read(byte[] buffer, int offset, int count) { throw new IOException(\"network dropped\"); }",
    "    public override long Seek(long offset, SeekOrigin origin) { return 0; }",
    "    public override void SetLength(long value) {}",
    "    public override void Write(byte[] buffer, int offset, int count) {}",
    "  }",
    "  class FailingWriteStream : Stream {",
    "    public override bool CanRead { get { return true; } }",
    "    public override bool CanSeek { get { return false; } }",
    "    public override bool CanWrite { get { return true; } }",
    "    public override long Length { get { return 0; } }",
    "    public override long Position { get { return 0; } set {} }",
    "    public override void Flush() {}",
    "    public override int Read(byte[] buffer, int offset, int count) { return 0; }",
    "    public override long Seek(long offset, SeekOrigin origin) { return 0; }",
    "    public override void SetLength(long value) {}",
    "    public override void Write(byte[] buffer, int offset, int count) { throw new IOException(\"disk full\"); }",
    "  }",
    "  static MethodInfo Private(string name) {",
    "    return typeof(AgentHub).GetMethod(name, BindingFlags.NonPublic | BindingFlags.Static);",
    "  }",
    "  static string InvokeMessage(MethodInfo method, object[] args) {",
    "    try { method.Invoke(null, args); return \"NO ERROR\"; }",
    "    catch (TargetInvocationException error) { return error.InnerException.Message; }",
    "  }",
    "  static int Main(string[] args) {",
    "    if (args.Length == 2 && args[1] == \"write-test\") {",
    "      Console.WriteLine(InvokeMessage(Private(\"CheckHomeWritable\"), new object[] { args[0] }));",
    "      return 0;",
    "    }",
    "    Private(\"EnableLongPaths\").Invoke(null, null);",
    "    string baseDir = args[0];",
    "    string network = InvokeMessage(Private(\"CopyDownload\"), new object[] {",
    "      new FailingReadStream(), new MemoryStream(), 100L, null, null",
    "    });",
    "    string disk = InvokeMessage(Private(\"CopyDownload\"), new object[] {",
    "      new MemoryStream(new byte[] { 1, 2, 3 }), new FailingWriteStream(), 100L, null, null",
    "    });",
    "    string openDisk = InvokeMessage(Private(\"OpenDownloadFile\"), new object[] {",
    "      Path.Combine(baseDir, \"missing\", \"node.zip\")",
    "    });",
    "    string truncated = InvokeMessage(Private(\"CopyDownload\"), new object[] {",
    "      new MemoryStream(new byte[] { 1, 2, 3 }), new MemoryStream(), 100L, null, null",
    "    });",
    "    string progressLabel = null;",
    "    Private(\"CopyDownload\").Invoke(null, new object[] {",
    "      new MemoryStream(new byte[] { 1, 2, 3 }), new MemoryStream(), -1L,",
    "      new Action<string, int>(delegate(string t, int p) { progressLabel = t; }), null",
    "    });",
    "    string cancelledType = \"NONE\";",
    "    try {",
    "      Private(\"CopyDownload\").Invoke(null, new object[] {",
    "        new FailingReadStream(), new MemoryStream(), 100L, null,",
    "        new Func<bool>(delegate { return true; })",
    "      });",
    "    } catch (TargetInvocationException error) {",
    "      cancelledType = error.InnerException.GetType().Name;",
    "    }",
    "    using (ProgressForm form = new ProgressForm()) {",
    "      form.SetProgress(\"before handle\", 50);",
    "      form.MarkDone();",
    "    }",
    "    string arch = (string)Private(\"GetArch\").Invoke(null, null);",
    "    if (arch != \"x64\" && arch != \"arm64\") { Console.WriteLine(\"arch: \" + arch); return 1; }",
    "    if (!truncated.Contains(\"could not download Node.js\")) {",
    "      Console.WriteLine(\"truncated: \" + truncated);",
    "      return 1;",
    "    }",
    "    if (progressLabel == null || progressLabel.Contains(\"0%\")) {",
    "      Console.WriteLine(\"unknown length label: \" + progressLabel);",
    "      return 1;",
    "    }",
    "    if (cancelledType != \"CancelledException\") {",
    "      Console.WriteLine(\"cancel: \" + cancelledType);",
    "      return 1;",
    "    }",
    "    if (!network.Contains(\"could not download Node.js\") || network.Contains(\"cannot write the Node.js download\")) {",
    "      Console.WriteLine(\"network: \" + network);",
    "      return 1;",
    "    }",
    "    if (!disk.Contains(\"cannot write the Node.js download\")) {",
    "      Console.WriteLine(\"disk write: \" + disk);",
    "      return 1;",
    "    }",
    "    if (!openDisk.Contains(\"cannot write the Node.js download\")) {",
    "      Console.WriteLine(\"disk open: \" + openDisk);",
    "      return 1;",
    "    }",
    "    string zipPath = Path.Combine(baseDir, \"long.zip\");",
    "    string longEntry = \"node-v24.24.0-win-x64/\" +",
    "      string.Concat(System.Linq.Enumerable.Repeat(\"nested_folder_name/\", 8)) + \"file.txt\";",
    "    using (FileStream fs = File.Create(zipPath))",
    "    using (ZipArchive zip = new ZipArchive(fs, ZipArchiveMode.Create)) {",
    "      ZipArchiveEntry entry = zip.CreateEntry(longEntry);",
    "      using (StreamWriter writer = new StreamWriter(entry.Open())) writer.Write(\"LONG_OK\");",
    "    }",
    "    string extract = Path.Combine(baseDir, new string('x', 70));",
    "    Directory.CreateDirectory(extract);",
    "    try {",
    "      Private(\"ExtractZip\").Invoke(null, new object[] { zipPath, extract, null });",
    "    } catch (TargetInvocationException error) {",
    "      Console.WriteLine(\"extract: \" + error.InnerException.Message);",
    "      return 1;",
    "    }",
    "    string expected = Path.Combine(extract, longEntry.Replace('/', Path.DirectorySeparatorChar));",
    "    string prefixed = @\"\\\\?\\\" + Path.GetFullPath(expected);",
    "    if (!File.Exists(prefixed)) {",
    "      Console.WriteLine(\"extract missing len=\" + expected.Length);",
    "      return 1;",
    "    }",
    "    if (File.ReadAllText(prefixed) != \"LONG_OK\") return 1;",
    "    string lockDir = Path.Combine(baseDir, \"lock-test\");",
    "    Directory.CreateDirectory(lockDir);",
    "    string lockFile = Path.Combine(lockDir, \".install.lock\");",
    "    File.WriteAllText(lockFile, \"999999999\\n\");",
    "    bool acquired = (bool)Private(\"AcquireRuntimeLock\").Invoke(null, new object[] {",
    "      lockFile, Path.Combine(lockDir, \"missing-node.exe\"), Path.Combine(lockDir, \".complete\"), \"abc\", null",
    "    });",
    "    if (!acquired || !File.Exists(lockFile)) { Console.WriteLine(\"lock acquire failed\"); return 1; }",
    "    Private(\"ReleaseRuntimeLock\").Invoke(null, new object[] { lockFile });",
    "    if (File.Exists(lockFile)) { Console.WriteLine(\"lock release failed\"); return 1; }",
    // A lock that vanished while a starter looked at it is not an old one: Windows gives it a date in the year 1601.
    "    if ((bool)Private(\"IsOldLock\").Invoke(null, new object[] { lockFile }) ||",
    "        (double)Private(\"FileAgeSeconds\").Invoke(null, new object[] { lockFile }) >= 0) {",
    "      Console.WriteLine(\"a missing lock counts as old\");",
    "      return 1;",
    "    }",
    // Several starters over old locks, and one mark of a starter that was stopped while it removed a lock.
    "    File.WriteAllText(lockFile + \".clear\", \"\");",
    "    File.SetLastWriteTimeUtc(lockFile + \".clear\", DateTime.UtcNow.AddMinutes(-5));",
    "    int holders = 0, most = 0, finished = 0;",
    "    System.Threading.Thread[] starters = new System.Threading.Thread[6];",
    "    File.WriteAllText(lockFile, \"999999999\\n\");",
    "    for (int i = 0; i < starters.Length; i++) {",
    "      starters[i] = new System.Threading.Thread(delegate() {",
    "        Private(\"AcquireRuntimeLock\").Invoke(null, new object[] {",
    "          lockFile, Path.Combine(lockDir, \"missing-node.exe\"), Path.Combine(lockDir, \".complete\"), \"abc\", null",
    "        });",
    "        int now = System.Threading.Interlocked.Increment(ref holders);",
    "        if (now > most) most = now;",
    "        System.Threading.Thread.Sleep(30);",
    "        System.Threading.Interlocked.Decrement(ref holders);",
    "        System.Threading.Interlocked.Increment(ref finished);",
    "        File.WriteAllText(lockFile, \"999999999\\n\");",
    "      });",
    "    }",
    "    foreach (System.Threading.Thread starter in starters) starter.Start();",
    "    foreach (System.Threading.Thread starter in starters) starter.Join();",
    "    if (most != 1 || finished != starters.Length || File.Exists(lockFile + \".clear\")) {",
    "      Console.WriteLine(\"starters: \" + most + \" at once, \" + finished + \" finished\");",
    "      return 1;",
    "    }",
    "    Console.WriteLine(\"OK\");",
    "    return 0;",
    "  }",
    "}",
    "",
  ].join("\n"));
  const exe = join(base, "Harness.exe");
  const outFile = join(base, "csc.out");
  const errFile = join(base, "csc.err");
  const run = (command, args) => {
    const outFd = fs.openSync(outFile, "w");
    const errFd = fs.openSync(errFile, "w");
    let result;
    try {
      result = spawnSync(command, args, {
        cwd: base,
        stdio: ["ignore", outFd, errFd],
        windowsHide: true,
        timeout: 120000,
      });
    } finally {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    }
    return {
      status: result.status,
      stdout: fs.readFileSync(outFile, "utf8"),
      stderr: fs.readFileSync(errFile, "utf8"),
    };
  };
  const compiled = run(csc, [
    "/nologo",
    "/target:exe",
    "/main:Harness",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.Drawing.dll",
    "/reference:System.IO.Compression.dll",
    "/reference:System.dll",
    "/out:" + exe,
    harness,
    join(root, "packaging", "AgentHub.cs"),
  ]);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  const ran = run(exe, [base]);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^OK$/m);

  const home = join(base, "home");
  fs.mkdirSync(home);
  assert.equal(run(exe, [home, "write-test"]).stdout.trim(), "NO ERROR");
  assert.deepEqual(fs.readdirSync(join(home, ".agent-hub")), []);
  // Windows gives a program from a low-integrity folder reduced rights: the reason must be named.
  const lowExe = join(base, "HarnessLow.exe");
  fs.copyFileSync(exe, lowExe);
  const labelled = run(join(systemRoot, "System32", "icacls.exe"), [lowExe, "/setintegritylevel", "Low"]);
  assert.equal(labelled.status, 0, labelled.stdout + labelled.stderr);
  assert.match(run(lowExe, [home, "write-test"]).stdout, /Move the launcher to your Downloads folder/);
});

test("launch.sh prints progress notes to stderr and refuses a Node binary that cannot run", {
  skip: process.platform === "win32",
}, (t) => {
  const required = ["/bin/sh", "tar", "gzip"];
  for (const name of required) {
    if (name.startsWith("/")) continue;
    const probe = spawnSync(name, ["--version"], { stdio: "ignore", windowsHide: true });
    if (probe.error) {
      t.skip(`Missing ${name} for the POSIX launcher test.`);
      return;
    }
  }
  const base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "hub launch ")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(base, "home with space");
  const launcherDir = join(base, "launcher files");
  const payloadDir = join(launcherDir, "payload");
  const staging = join(base, "staging");
  const archiveDir = "node-v24.24.0-linux-x64";
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(payloadDir, { recursive: true });
  fs.mkdirSync(join(staging, archiveDir, "bin"), { recursive: true });
  const fakeNode = join(staging, archiveDir, "bin", "node");
  fs.writeFileSync(fakeNode, "#!/bin/sh\necho 'libstdc++ missing on this system' >&2\nexit 127\n");
  fs.chmodSync(fakeNode, 0o755);
  const archive = join(base, "node archive.tar.gz");
  const made = spawnSync("tar", ["-czf", archive, "-C", staging, archiveDir], {
    stdio: "ignore",
    windowsHide: true,
  });
  assert.equal(made.status, 0, "cannot create the test archive");
  const sha = hash(fs.readFileSync(archive));
  const runtime = {
    version: "24.24.0",
    archives: {
      "linux-x64": { file: archiveDir + ".tar.gz", sha256: sha },
    },
  };
  fs.writeFileSync(join(payloadDir, "node-runtime.json"), JSON.stringify(runtime));
  fs.writeFileSync(join(payloadDir, "bootstrap.mjs"), "");
  fs.writeFileSync(join(payloadDir, "agent-hub.json.gz"), "");
  const launcher = join(launcherDir, "agent-hub");
  fs.copyFileSync(join(root, "packaging", "launch.sh"), launcher);
  fs.chmodSync(launcher, 0o755);
  const fakeBin = join(base, "fake bin");
  fs.mkdirSync(fakeBin);
  const fakeUname = join(fakeBin, "uname");
  fs.writeFileSync(fakeUname, [
    "#!/bin/sh",
    "case \"$1\" in",
    "  -s) printf 'Linux\\n' ;;",
    "  -m) printf 'x86_64\\n' ;;",
    "  *) printf 'Linux\\n' ;;",
    "esac",
    "",
  ].join("\n"));
  fs.chmodSync(fakeUname, 0o755);
  const env = { ...process.env, HOME: home, AGENT_HUB_NODE_ARCHIVE: archive };
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_HUB_") && key !== "AGENT_HUB_NODE_ARCHIVE") delete env[key];
  }
  env.PATH = fakeBin + ":" + (process.env.PATH || "/usr/bin:/bin");
  const outFile = join(base, "out.txt");
  const errFile = join(base, "err.txt");
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  let result;
  try {
    result = spawnSync("/bin/sh", [launcher, "install"], {
      env,
      cwd: base,
      stdio: ["ignore", outFd, errFd],
      windowsHide: true,
      timeout: 60000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.readFileSync(outFile, "utf8");
  const stderr = fs.readFileSync(errFile, "utf8");
  assert.equal(result.status, 1, stdout + stderr);
  assert.match(stderr, /libstdc\+\+ missing on this system/);
  assert.match(stderr, /libstdc\+\+6 and libatomic1 with your package manager/);
  assert.match(stderr, /Verifying Node\.js/);
  assert.match(stderr, /Extracting Node\.js/);
  assert.equal(fs.existsSync(join(home, ".agent-hub", "runtime", archiveDir)), false);
});
