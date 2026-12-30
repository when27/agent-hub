// Fresh-machine end-to-end check. Downloads Node.js and npm packages, so it is
// not part of `npm test`. Never touches the real user's clients or ~/.agent-hub.
import fs from "node:fs";
import os from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { parse as parseToml } from "smol-toml";
import {
  nativeBundleFilename,
  nativeSearchFilename,
  nativeTarget,
  nativeUiFilename,
} from "../src/native-files.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
const POSIX_TOOLS = [
  "sh", "uname", "tr", "sed", "head", "cut", "cat", "rm", "mkdir", "mktemp",
  "mv", "dirname", "pwd", "grep", "chmod", "env", "curl", "wget", "sha256sum",
  "shasum", "tar", "gzip", "ldd", "sysctl", "ls", "cp", "sleep",
];

function parseArguments(argv) {
  const options = {
    dist: join(root, "dist"),
    existingHome: null,
    launcher: null,
    workDir: null,
    powershell: false,
    homeName: "home with space",
  };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--help") {
      console.log(
        "node bin/check-fresh-install.js [--dist DIR] [--launcher PATH] [--powershell] [--home-name NAME] " +
          "[--existing-home DIR --work-dir DIR]",
      );
      process.exit(0);
    }
    const value = () => {
      if (index + 1 >= argv.length) throw new Error("Missing value for " + argument);
      return argv[++index];
    };
    if (argument === "--dist") options.dist = resolve(value());
    else if (argument === "--launcher") options.launcher = resolve(value());
    else if (argument === "--existing-home") options.existingHome = resolve(value());
    else if (argument === "--work-dir") options.workDir = resolve(value());
    else if (argument === "--powershell") options.powershell = true;
    else if (argument === "--home-name") options.homeName = value();
    else throw new Error("Unknown argument: " + argument);
  }
  return options;
}

function shellSingleQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function makeCleanPath(workDir) {
  const bin = join(workDir, "clean-path");
  fs.mkdirSync(bin, { recursive: true });
  const search = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin"];
  for (const tool of POSIX_TOOLS) {
    const target = join(bin, tool);
    if (fs.existsSync(target)) continue;
    for (const directory of search) {
      const candidate = join(directory, tool);
      if (!fs.existsSync(candidate)) continue;
      // Use exec wrappers rather than symlinks so location- or argv[0]-sensitive shims
      // (such as macOS /usr/bin/shasum) see their real path.
      fs.writeFileSync(
        target,
        `#!/bin/sh\nexec ${shellSingleQuote(candidate)} "$@"\n`,
        { mode: 0o755 },
      );
      fs.chmodSync(target, 0o755);
      break;
    }
  }
  return bin;
}

function cleanEnvironment(home, workDir, options) {
  const temp = join(workDir, "temp");
  fs.mkdirSync(temp, { recursive: true });
  let env;
  if (isWindows) {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const localAppData = join(home, "AppData", "Local");
    const appData = join(home, "AppData", "Roaming");
    fs.mkdirSync(localAppData, { recursive: true });
    fs.mkdirSync(appData, { recursive: true });
    env = {
      SystemRoot: systemRoot,
      windir: systemRoot,
      ComSpec: join(systemRoot, "System32", "cmd.exe"),
      TEMP: temp,
      TMP: temp,
      USERPROFILE: home,
      LOCALAPPDATA: localAppData,
      APPDATA: appData,
      PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE || "AMD64",
      ...(process.env.PROCESSOR_ARCHITEW6432
        ? { PROCESSOR_ARCHITEW6432: process.env.PROCESSOR_ARCHITEW6432 }
        : {}),
      // Every real Windows sets PATHEXT; without it PowerShell opens .exe files detached, with no output.
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      PATH: [
        join(systemRoot, "System32"),
        systemRoot,
        join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
      ].join(";"),
    };
  } else {
    env = {
      HOME: home,
      TMPDIR: temp,
      PATH: makeCleanPath(workDir),
    };
  }
  if (process.env.AGENT_HUB_NODE_ARCHIVE) {
    env.AGENT_HUB_NODE_ARCHIVE = process.env.AGENT_HUB_NODE_ARCHIVE;
  }
  const nativeBundleName = nativeBundleFilename(process.platform, process.arch);
  const localNativeArchive = nativeBundleName
    ? join(options?.dist ?? join(root, "dist"), nativeBundleName)
    : null;
  if (localNativeArchive && fs.existsSync(localNativeArchive)) {
    env.AGENT_HUB_NATIVE_ARCHIVE = resolve(localNativeArchive);
  } else if (process.env.AGENT_HUB_NATIVE_ARCHIVE) {
    env.AGENT_HUB_NATIVE_ARCHIVE = process.env.AGENT_HUB_NATIVE_ARCHIVE;
  }
  env.AGENT_HUB_WINDOW = "0";
  if (options?.powershell) {
    const payloadArchive = join(options.dist, "AgentHub-Windows.tar.gz");
    if (!fs.existsSync(payloadArchive)) {
      throw new Error("Payload archive not found: " + payloadArchive);
    }
    env.AGENT_HUB_PAYLOAD_ARCHIVE = payloadArchive;
  }
  return env;
}

function prepareLauncher(options, workDir) {
  if (options.powershell) {
    const source = options.launcher
      ? resolve(options.launcher)
      : join(options.dist, "install.ps1");
    if (!fs.existsSync(source)) throw new Error("Launcher not found: " + source);
    const folder = join(workDir, "launcher files");
    fs.mkdirSync(folder, { recursive: true });
    const target = join(folder, "install.ps1");
    fs.copyFileSync(source, target);
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const powershell = join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    if (!fs.existsSync(powershell)) throw new Error("PowerShell not found: " + powershell);
    return {
      command: powershell,
      arguments: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", target],
    };
  }
  if (options.launcher) {
    const launcher = resolve(options.launcher);
    const rootPrefix = resolve(root) + sep;
    if (launcher === resolve(root) || launcher.startsWith(rootPrefix)) {
      throw new Error("Copy the launcher outside the checkout before testing it.");
    }
    if (!fs.existsSync(launcher)) throw new Error("Launcher not found: " + launcher);
    return launcher;
  }
  const folder = join(workDir, "launcher files");
  fs.mkdirSync(folder, { recursive: true });
  if (isWindows) {
    const source = join(options.dist, "AgentHub.exe");
    if (!fs.existsSync(source)) throw new Error("Launcher not found: " + source);
    const target = join(folder, "AgentHub.exe");
    fs.copyFileSync(source, target);
    return target;
  }
  const archive = join(
    options.dist,
    process.platform === "darwin" ? "AgentHub-macOS.tar.gz" : "AgentHub-Linux.tar.gz",
  );
  if (!fs.existsSync(archive)) throw new Error("Launcher archive not found: " + archive);
  const extracted = spawnSync("tar", ["-xzf", archive, "-C", folder], {
    windowsHide: true,
    stdio: "ignore",
  });
  assert.equal(extracted.status, 0, "Cannot extract " + archive);
  const launcher = join(folder, "agent-hub");
  if (!fs.existsSync(launcher)) throw new Error("The launcher archive has no agent-hub entry.");
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

let runCounter = 0;
function runToFiles(workDir, command, args, options = {}) {
  const outFile = join(workDir, `run-${++runCounter}.out`);
  const errFile = join(workDir, `run-${runCounter}.err`);
  const inFile = options.input !== undefined ? join(workDir, `run-${runCounter}.in`) : null;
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
      timeout: options.timeout ?? RUN_TIMEOUT_MS,
      ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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

function normalizePath(value) {
  const full = resolve(String(value));
  return isWindows ? full.toLowerCase() : full;
}

function slashPath(value) {
  return String(value).replaceAll("\\", "/");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function snapshotFiles(base, skipNames) {
  const result = new Map();
  const skip = new Set(skipNames);
  const walk = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const stat = fs.statSync(full);
        result.set(full.slice(base.length + 1), `${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(base);
  return result;
}

export function managedHookHandler(hooksFile, rootKey) {
  const config = readJson(hooksFile);
  const groups = Array.isArray(config.hooks?.[rootKey]) ? config.hooks[rootKey] : [];
  for (const group of groups) {
    if (!Array.isArray(group?.hooks)) continue;
    for (const handler of group.hooks) {
      const marked =
        (typeof handler?.command === "string" && handler.command.includes("--agent-hub-managed")) ||
        (Array.isArray(handler?.args) &&
          handler.args.some((arg) => typeof arg === "string" && arg.includes("--agent-hub-managed")));
      if (marked) return handler;
    }
  }
  return null;
}

export function managedHookCommand(hooksFile, rootKey) {
  const handler = managedHookHandler(hooksFile, rootKey);
  if (!handler) return null;
  if (!Array.isArray(handler.args)) return handler.command;
  const quote = (value) => (isWindows ? `"${value}"` : shellSingleQuote(value));
  return [handler.command, ...handler.args].map(quote).join(" ");
}

const SAMPLE_PROJECT = {
  "src/greet.ts": [
    'import { shout } from "./shout";',
    "export function greetVisitor(name: string) {",
    "  return shout(name);",
    "}",
  ],
  "src/shout.ts": ["export function shout(text: string) {", "  return text.toUpperCase();", "}"],
};
/** Every lookup tool with a call on the sample project and what a working answer holds. */
const LOOKUP_CALLS = [
  ["find_files", { query: "greet" }, /src\/greet\.ts/],
  ["find_symbol", { name: "greetVisitor" }, /src\/greet\.ts:2/],
  ["keyword_search", { query: "shout" }, /src\/shout\.ts:1-3  shout\(text: string\)/],
  ["hybrid_search", { query: "greet visitor", include_source: true }, /return shout\(name\)/],
  ["semantic_search", { query: "greeting" }, /embeddings/i], // the model is an optional download, so this explains it
  ["text_search", { pattern: "toUpper\\w+", regex: true }, /shout \(1-3\)\n\s+2: return text\.toUpperCase/],
  ["file_outline", { path: "src/greet.ts" }, /2-4 greetVisitor\(name: string\)/],
  ["symbol_context", { symbol: "src/greet.ts:2" }, /calls:\n  src\/shout\.ts:1/],
  ["get_symbol_source", { symbols: ["shout", "greetVisitor"], signature_only: true }, /shout\(text: string\)\n.*greetVisitor/],
  ["find_references", { symbol: "shout" }, /src\/greet\.ts/],
  ["find_callers", { symbol: "src/shout.ts:1" }, /3 greetVisitor/],
  ["find_dependencies", { symbol: "src/greet.ts:4" }, /src\/shout\.ts/],
  ["impact_analysis", { symbol: "shout" }, /greetVisitor/],
  ["lsp_lookup", { path: "src/greet.ts", line: 3, column: 10, kind: "definition" }, /src\/shout\.ts:1/],
  ["changed_symbols", {}, /Not a git repository/], // Git is optional, and the sample is no repository
  ["inspect_file", { path: "data/sample.zip" }, /ZIP archive[\s\S]*hello\.txt/i],
  ["inspect_file", { path: "data/sample.zip", entry: "hello.txt" }, /1: Hello from the archive/],
];

/** A ZIP file with one stored text file. */
const SAMPLE_ZIP = "UEsDBBQAAAAAAAAAIQBqGstnFwAAABcAAAAJAAAAaGVsbG8udHh0SGVsbG8gZnJvbSB0aGUgYXJjaGl2ZQpQSwECFAAUAAAAAAAAACEAahrLZxcAAAAXAAAACQAAAAAAAAAAAAAAAAAAAAAAaGVsbG8udHh0UEsFBgAAAAABAAEANwAAAD4AAAAAAA==";

function writeSampleProject(folder) {
  for (const [name, lines] of Object.entries(SAMPLE_PROJECT)) {
    fs.mkdirSync(dirname(join(folder, name)), { recursive: true });
    fs.writeFileSync(join(folder, name), lines.join("\n") + "\n");
  }
  fs.mkdirSync(join(folder, "data"), { recursive: true });
  fs.writeFileSync(join(folder, "data", "sample.zip"), Buffer.from(SAMPLE_ZIP, "base64"));
}

async function runFresh(options) {
  const { home, workDir, launcher, existingHome } = options;
  const base = join(home, ".agent-hub");
  const appDir = join(base, "app");
  const env = cleanEnvironment(home, workDir, options);
  let failed = false;
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      console.log("PASS " + name + (detail ? ": " + String(detail).replace(/\s+/g, " ").slice(0, 240) : ""));
      return true;
    } catch (error) {
      failed = true;
      console.log(
        "FAIL " + name + ": " + String(error?.message || error).replace(/\s+/g, " ").slice(0, 400),
      );
      return false;
    }
  };
  const launch = typeof launcher === "string" ? { command: launcher, arguments: [] } : launcher;
  const runLauncher = (args, timeout = RUN_TIMEOUT_MS) =>
    runToFiles(workDir, launch.command, [...launch.arguments, ...args], {
      cwd: home,
      env,
      timeout,
    });

  if (!existingHome) {
    fs.mkdirSync(join(home, ".codex"), { recursive: true });
    fs.mkdirSync(join(home, ".claude"), { recursive: true });
    const install = runLauncher(["install"]);
    const installed = await check("launcher install exits 0", () => {
      assert.equal(
        install.status,
        0,
        `exit ${install.status}: ${install.stderr || install.stdout}`,
      );
    });
    if (!installed) return true;
  }

  const runtimeManifest = readJson(join(root, "packaging", "node-runtime.json"));
  const platformKey = isWindows ? "win" : process.platform;
  const runtimeEntry = runtimeManifest.archives[`${platformKey}-${process.arch}`];
  const runtimeDir = runtimeEntry
    ? join(base, "runtime", runtimeEntry.file.replace(/\.(?:tar\.gz|zip)$/, ""))
    : null;
  const privateNode = runtimeDir
    ? join(runtimeDir, isWindows ? "node.exe" : join("bin", "node"))
    : null;

  await check("private Node runtime is downloaded and verified", () => {
    assert.ok(runtimeEntry, `no runtime archive for ${platformKey}-${process.arch}`);
    assert.ok(fs.existsSync(privateNode), "missing " + privateNode);
    const complete = fs.readFileSync(join(runtimeDir, ".complete"), "utf8").trim();
    assert.equal(complete.toLowerCase(), runtimeEntry.sha256.toLowerCase());
    if (!isWindows) assert.notEqual(fs.statSync(privateNode).mode & 0o111, 0);
    const version = runToFiles(workDir, privateNode, ["--version"], {
      cwd: home,
      env,
      timeout: 60000,
    });
    assert.equal(version.status, 0, version.stderr || version.stdout);
    assert.match(version.stdout, /^v24\./);
    return version.stdout.trim();
  });

  await check("app files, marker and terminal command are installed", () => {
    const marker = readJson(join(appDir, ".agent-hub-package.json"));
    const manifest = readJson(join(appDir, "package.json"));
    assert.equal(marker.status, "complete");
    assert.equal(marker.version, manifest.version);
    assert.ok(fs.existsSync(join(appDir, "bin", "agent-hub.js")));
    assert.ok(fs.existsSync(join(appDir, "node_modules", "@modelcontextprotocol", "sdk")));
    for (const path of ["src/models.js", "src/dsh-models.js", "src/dsh-route.js", "src/sub-helper.js", "src/rea/index.js", "dsh/alibaba.patch.yml",
      "dsh/headless.patch.yml", "dsh/lean.patch.yml", "docs/agents.md", "docs/configuration.md", "docs/rea.md", "skills/agent-hub-use/SKILL.md",
      "skills/agent-hub-development/SKILL.md", "skills/rea/SKILL.md"]) {
      assert.ok(fs.existsSync(join(appDir, path)), "missing installed file " + path);
    }
    for (const mode of ["edit", "read-only"]) {
      const settings = readJson(join(appDir, "agy", mode + ".settings.json"));
      assert.equal(settings.toolPermission, "always-proceed");
      assert.equal(settings.enableTerminalSandbox, false);
      assert.ok(settings.permissions.allow.includes("mcp(agent-hub/delegate_search)"),
        "missing delegate_search allow rule in " + mode + " settings");
      if (mode === "read-only") assert.ok(settings.permissions.deny.includes("write_file"));
    }
    const wrapper = join(base, "bin", isWindows ? "agent-hub.cmd" : "agent-hub");
    assert.ok(fs.existsSync(wrapper), "missing " + wrapper);
    if (!isWindows) assert.notEqual(fs.statSync(wrapper).mode & 0o111, 0);
    return "version " + manifest.version;
  });

  await check("native files are installed and used", () => {
    const pinsPath = join(appDir, "packaging", "native-bundles.json");
    const target = nativeTarget(process.platform, process.arch);
    const pins = fs.existsSync(pinsPath) ? readJson(pinsPath) : null;
    const pinned = pins && target ? pins.bundles?.[target] : null;
    if (!pinned) {
      assert.equal(fs.existsSync(join(appDir, "native")), false, "native folder exists without native pins");
      return "no native files in this build";
    }
    const version = readJson(join(appDir, "package.json")).version;
    assert.equal(pins.version, version, "native pins version differs from package.json");
    const versionDir = join(appDir, "native", version);
    const recordPath = join(versionDir, "bundle.json");
    assert.ok(fs.existsSync(recordPath), "missing " + recordPath);
    const record = readJson(recordPath);
    assert.equal(record.schema, 1, "unexpected native bundle.json schema");
    assert.equal(record.version, version, "native bundle.json version differs from package.json");
    assert.equal(record.sha256, pinned.sha256, "native bundle.json sha256 differs from pins");
    assert.deepEqual(record.skipped, [], "native bundle skipped a program: " + JSON.stringify(record.skipped));
    assert.ok(record.files && typeof record.files === "object" && !Array.isArray(record.files),
      "native bundle.json has no files");
    const addonName = nativeSearchFilename(process.platform, process.arch);
    const windowName = nativeUiFilename(process.platform);
    for (const name of [addonName, windowName]) {
      assert.ok(Object.hasOwn(record.files, name), "native bundle.json does not list " + name);
      assert.ok(fs.existsSync(join(versionDir, name)), "missing installed native file " + name);
    }
    const searchUrl = pathToFileURL(join(appDir, "src", "native-search.js")).href;
    const probe = runToFiles(
      workDir,
      privateNode,
      [
        "--input-type=module",
        "--eval",
        `const { loadNativeSearch } = await import(${JSON.stringify(searchUrl)}); if (!loadNativeSearch()) process.exit(1);`,
      ],
      { cwd: appDir, env, timeout: 60000 },
    );
    assert.equal(
      probe.status,
      0,
      "private Node could not load the native search addon: " + (probe.stderr || probe.stdout),
    );
    const windowResult = runToFiles(workDir, join(versionDir, windowName), ["--version"], {
      cwd: home,
      env,
      timeout: 60000,
    });
    assert.equal(
      windowResult.status,
      0,
      windowName + " --version failed: " + (windowResult.stderr || windowResult.stdout),
    );
    const windowOutput = windowResult.stdout + windowResult.stderr;
    assert.ok(
      windowOutput.includes(version),
      windowName + " --version did not report " + version + ": " + windowOutput,
    );
    return "search addon loaded; window version " + version;
  });

  let codexServer = null;
  await check("Codex and Claude registrations and hooks are written", () => {
    assert.ok(privateNode, "private Node path is known");
    const codexConfigPath = join(home, ".codex", "config.toml");
    const codexConfig = parseToml(fs.readFileSync(codexConfigPath, "utf8"));
    const codex = codexConfig.mcp_servers?.["agent-hub"];
    assert.ok(codex, "missing Codex MCP registration");
    assert.equal(normalizePath(codex.command), normalizePath(privateNode));
    assert.equal(
      normalizePath(slashPath(codex.args?.[0])),
      normalizePath(slashPath(join(appDir, "src", "server.js"))),
    );
    assert.equal(codex.env?.AGENT_HUB_CALLER, "codex");
    assert.ok(codex.env_vars?.includes("AGENT_HUB_SUB_HELPER"), "Codex must forward AGENT_HUB_SUB_HELPER");
    codexServer = codex;
    const claudeConfig = readJson(join(home, ".claude.json"));
    const claude = claudeConfig.mcpServers?.["agent-hub"];
    assert.ok(claude, "missing Claude MCP registration");
    assert.equal(normalizePath(claude.command), normalizePath(privateNode));
    assert.equal(claude.env?.AGENT_HUB_CALLER, "claude");
    for (const path of [
      join(home, ".codex", "hooks.json"),
      join(home, ".claude", "settings.json"),
    ]) {
      assert.ok(managedHookCommand(path, "SessionStart"), "missing managed hook in " + path);
      for (const event of ["UserPromptSubmit", "PostToolUse", "Stop"]) {
        const handler = managedHookHandler(path, event);
        assert.ok(handler, `missing managed ${event} hook in ${path}`);
        // Stop has to be able to send the agent back, and Claude Code delivers the text of a background hook one prompt late.
        const isBackground = event !== "Stop" && path.includes(".codex");
        assert.equal(handler.async, isBackground ? true : undefined, `${event} hook: async in ${path}`);
        assert.equal(handler.timeout, 10, `${event} hook timeout in ${path}`);
      }
    }
    for (const path of [
      join(home, ".codex", "AGENTS.md"),
      join(home, ".claude", "CLAUDE.md"),
    ]) {
      assert.match(fs.readFileSync(path, "utf8"), /<!-- agent-hub:skills -->/);
    }
    return "Codex and Claude";
  });

  const useMcpServer = async (use) => {
    assert.ok(codexServer, "Codex registration is available");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const transport = new StdioClientTransport({
      command: codexServer.command,
      args: codexServer.args,
      cwd: home,
      env: { ...env, ...(codexServer.env || {}) },
      stderr: "ignore",
    });
    const client = new Client({ name: "agent-hub-fresh-test", version: "1" });
    try {
      await client.connect(transport, { timeout: 30000 });
      return await use(client);
    } finally {
      await client.close().catch(() => {});
    }
  };

  await check("MCP server written in the Codex config lists tools", () => useMcpServer(async (client) => {
    const { tools } = await client.listTools(undefined, { timeout: 30000 });
    const names = tools.map((tool) => tool.name);
    const lookupTools = LOOKUP_CALLS.map(([name]) => name);
    const otherTools = ["get_skills", "project_index", "affected_tests", "run_tests", "replay_failure", "list_agents", "list_models", "ask_panel", "pipeline", "wait_jobs", "ask_claude",
      "ask_antigravity", "ask_gemini", "ask_deepseek", "ask_qwen", "ask_glm"];
    for (const expected of [...otherTools, ...lookupTools]) {
      assert.ok(names.includes(expected), "missing tool " + expected);
    }
    const unchecked = names.filter((name) => !name.startsWith("ask_") && ![...otherTools, ...lookupTools].includes(name));
    assert.deepEqual(unchecked, [], "add new lookup tools to LOOKUP_CALLS: " + unchecked);
    assert.ok(!names.includes("ask_codex"), "Codex must not be offered itself");
    assert.ok(!names.includes("delegate_search"), "delegate_search must not be offered at depth zero");
    const fields = tools.find(tool => tool.name === "ask_deepseek").inputSchema.properties;
    for (const key of ["provider", "model", "profile", "alibaba", "effort"]) {
      assert.ok(fields[key], "missing ask_deepseek field " + key);
    }
    for (const role of ["reader", "planner", "implementor", "auditor", "test-writer", "merger", "debloater"]) {
      assert.ok(fields.role?.enum?.includes(role), "missing ask role " + role);
    }
    assert.equal(fields.timeout_sec?.maximum, 5400, "ask timeout_sec maximum");
    const panel = tools.find(tool => tool.name === "ask_panel").inputSchema.properties;
    assert.equal(panel.timeout_sec?.maximum, 5400, "ask_panel timeout_sec maximum");
    const waitJobs = tools.find(tool => tool.name === "wait_jobs").inputSchema.properties;
    assert.equal(waitJobs.wait_sec?.maximum, 5400, "wait_jobs wait_sec maximum");
    const pipeline = tools.find(tool => tool.name === "pipeline").inputSchema.properties;
    for (const action of ["preflight", "submit_debloat"]) {
      assert.ok(pipeline.action?.enum?.includes(action), "missing pipeline action " + action);
    }
    for (const key of ["test_writer", "debloater"]) {
      assert.ok(pipeline[key], "missing pipeline field " + key);
    }
    // These catalogs never start a model or need credentials.
    for (const agent of ["deepseek", "glm", "qwen", "gemini"]) {
      const result = await client.callTool({ name: "list_models", arguments: { agent } });
      assert.ok(!result.isError, "could not list models for " + agent);
      const catalog = result.content[0].text;
      assert.match(catalog, /Default model: /);
      if (agent === "deepseek") assert.match(catalog, /alibaba: true/);
    }
    return names.length + " tools";
  }));

  await check("every search tool works on a new project", () => useMcpServer(async (client) => {
    writeSampleProject(join(home, "sample project"));
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
      return result.content.map((part) => part.text ?? "").join("\n");
    };
    const activated = await call("project_index", { action: "activate", path: "sample project", features: { lsp: true } });
    assert.match(activated, /Files: 2; Symbols: 2/);
    for (const [name, args, expected] of LOOKUP_CALLS) {
      const answer = await call(name, args);
      assert.match(answer, expected, name + " answered: " + answer);
    }
    return LOOKUP_CALLS.length + " tools used";
  }));

  await check("written hook command runs in every available shell", async () => {
    const codexHook = managedHookCommand(join(home, ".codex", "hooks.json"), "SessionStart");
    assert.ok(codexHook, "missing managed Codex hook");
    const claudeHandler = managedHookHandler(join(home, ".claude", "settings.json"), "SessionStart");
    assert.ok(claudeHandler, "missing managed Claude hook");
    const claudeHook = managedHookCommand(join(home, ".claude", "settings.json"), "SessionStart");
    if (Array.isArray(claudeHandler.args)) {
      assert.equal(claudeHandler.args.at(-1), "--agent-hub-managed");
      assert.equal(
        normalizePath(slashPath(claudeHandler.args[0])),
        normalizePath(slashPath(join(appDir, "bin", "skill-hook.js"))),
      );
    } else {
      assert.equal(claudeHook, codexHook);
    }
    const event = JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: "fresh-install-test",
      transcript_path: join(home, "transcript.jsonl"),
    });
    const shells = [];
    if (isWindows) {
      const cmd = env.ComSpec;
      if (cmd && fs.existsSync(cmd)) {
        shells.push({
          name: "cmd",
          run: () =>
            runToFiles(workDir, cmd, ["/d", "/s", "/c", codexHook], {
              cwd: home,
              env,
              input: event,
              windowsVerbatimArguments: true,
              timeout: 60000,
            }),
        });
      }
      const windows = env.SystemRoot;
      const powershell = join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (fs.existsSync(powershell)) {
        const encoded = Buffer.from(codexHook, "utf16le").toString("base64");
        shells.push({
          name: "PowerShell",
          run: () =>
            runToFiles(workDir, powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
              cwd: home,
              env,
              input: event,
              timeout: 60000,
            }),
        });
      }
      const gitBashCandidates = [
        process.env.ProgramFiles && join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
        process.env["ProgramFiles(Arm)"] && join(process.env["ProgramFiles(Arm)"], "Git", "bin", "bash.exe"),
        process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
        join(process.env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
      ].filter(Boolean);
      const bash = gitBashCandidates.find((candidate) => fs.existsSync(candidate));
      if (bash) {
        shells.push({
          name: "Git Bash",
          run: () =>
            runToFiles(workDir, bash, ["-c", codexHook], {
              cwd: home,
              env,
              input: event,
              timeout: 60000,
            }),
        });
      }
    } else {
      for (const [name, shell] of [
        ["sh", "/bin/sh"],
        ["bash", "/bin/bash"],
        ["zsh", "/bin/zsh"],
      ]) {
        if (!fs.existsSync(shell)) continue;
        shells.push({
          name,
          run: () =>
            runToFiles(workDir, shell, ["-c", codexHook], {
              cwd: home,
              env,
              input: event,
              timeout: 60000,
            }),
        });
      }
    }
    assert.ok(shells.length > 0, "no shell was found for the hook check");
    const tested = [];
    for (const shell of shells) {
      const result = shell.run();
      assert.equal(result.status, 0, `${shell.name}: ${result.stderr || result.stdout}`);
      assert.match(result.stdout, /hookSpecificOutput/, `${shell.name} printed no skills context`);
      tested.push(shell.name);
    }
    return tested.join(", ");
  });

  await check("launcher doctor reports a healthy installation", () => {
    const result = runLauncher(["doctor", "--json"], 5 * 60 * 1000);
    assert.ok([0, 2].includes(result.status), `exit ${result.status}: ${result.stderr || result.stdout}`);
    const events = JSON.parse(result.stdout);
    assert.deepEqual(events.filter((event) => event.status === "planned"), []);
    // Two warnings are correct here, any other is not. The saved Windows PATH comes from the registry, so a
    // developer's own dsh is found even though this temporary home has never opened DeepSeek Harness. And Git
    // is optional: the clean PATH of this check and the containers have none.
    const correct = [["Open DeepSeek Harness once", "DeepSeek not opened yet"], ["Git was not found.", "no Git"]];
    const warnings = events.filter((event) => event.status === "warning");
    const reasons = warnings.map((event) => correct.find(([start]) => event.message.startsWith(start))?.[1]);
    assert.deepEqual(warnings.filter((_, index) => !reasons[index]), []);
    assert.equal(result.status, warnings.length ? 2 : 0);
    return reasons.join(", ") || "clean";
  });

  await check("running the launcher again changes nothing", () => {
    const watched = [
      join(base, "app"),
      join(appDir, "native"),
      join(base, "bin"),
      join(home, ".codex"),
      join(home, ".claude"),
    ];
    const skipped = [
      "node_modules", "local", "logs", "run", "locks", ".agent-hub-stage",
    ];
    const before = new Map();
    for (const folder of watched) {
      for (const [name, value] of snapshotFiles(folder, skipped)) {
        before.set(folder + "|" + name, value);
      }
    }
    const result = runLauncher(["install"], 10 * 60 * 1000);
    assert.equal(
      result.status,
      0,
      `exit ${result.status}: ${result.stderr || result.stdout}`,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /Kept your modified/i);
    const after = new Map();
    for (const folder of watched) {
      for (const [name, value] of snapshotFiles(folder, skipped)) {
        after.set(folder + "|" + name, value);
      }
    }
    assert.deepEqual(Object.fromEntries(after), Object.fromEntries(before));
    return "no file changes";
  });

  await check("launcher uninstall removes managed integrations", () => {
    const result = runLauncher(["uninstall"], 5 * 60 * 1000);
    assert.equal(
      result.status,
      0,
      `exit ${result.status}: ${result.stderr || result.stdout}`,
    );
    const codexConfigPath = join(home, ".codex", "config.toml");
    const codexConfig = fs.existsSync(codexConfigPath) &&
      fs.readFileSync(codexConfigPath, "utf8").trim() !== ""
      ? parseToml(fs.readFileSync(codexConfigPath, "utf8"))
      : {};
    assert.equal(codexConfig.mcp_servers?.["agent-hub"], undefined);
    const claudeConfig = readJson(join(home, ".claude.json"));
    assert.equal(claudeConfig.mcpServers?.["agent-hub"], undefined);
    for (const path of [
      join(home, ".codex", "hooks.json"),
      join(home, ".claude", "settings.json"),
    ]) {
      if (!fs.existsSync(path)) continue;
      const text = fs.readFileSync(path, "utf8");
      assert(!text.includes("--agent-hub-managed"), "managed hook remains in " + path);
      const parsed = JSON.parse(text);
      assert.equal(parsed["agent-hub-skills"], undefined);
      for (const event of ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"]) {
        assert.equal(parsed.hooks?.[event], undefined, `managed ${event} hook remains in ${path}`);
      }
    }
    for (const path of [
      join(home, ".codex", "AGENTS.md"),
      join(home, ".claude", "CLAUDE.md"),
    ]) {
      if (!fs.existsSync(path)) continue;
      assert.doesNotMatch(fs.readFileSync(path, "utf8"), /<!-- agent-hub:skills -->/);
    }
    assert.ok(fs.existsSync(join(base, "app", "bin", "agent-hub.js")));
    return "registrations removed";
  });

  return failed;
}

async function main() {
  let base = null;
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.powershell && !isWindows) {
      throw new Error("--powershell is only supported on Windows.");
    }
    let home;
    let workDir;
    let launcher;
    let existingHome = false;
    if (options.existingHome) {
      existingHome = true;
      home = fs.realpathSync.native(options.existingHome);
      workDir = options.workDir ?? dirname(home);
      launcher = prepareLauncher(options, workDir);
    } else {
      base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "agent-hub-fresh-")));
      fs.mkdirSync(join(base, "temp"), { recursive: true });
      home = join(base, options.homeName);
      fs.mkdirSync(home, { recursive: true });
      workDir = base;
      launcher = prepareLauncher(options, workDir);
    }
    const failed = await runFresh({ ...options, home, workDir, launcher, existingHome });
    if (failed) process.exitCode = 1;
  } catch (error) {
    console.log("FAIL fresh install test: " + String(error?.message || error).replace(/\s+/g, " "));
    process.exitCode = 1;
  } finally {
    if (base) {
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
      } catch {}
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
