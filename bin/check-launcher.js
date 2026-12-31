// Exercise the actual launcher in a disposable home. Never touch the user's clients.
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { root } from "../src/updater/platform.js";

const dist = join(root, "dist");
fs.mkdirSync(dist, { recursive: true });
const home = fs.realpathSync.native(fs.mkdtempSync(join(dist, "agent hub launcher ")));
let runCounter = 0;
try {
  const config = join(home, ".codex");
  fs.mkdirSync(config);
  const localAppData = join(home, "AppData", "Local");
  const appData = join(home, "AppData", "Roaming");
  const xdgConfig = join(home, ".config");
  const xdgData = join(home, ".local", "share");
  for (const dir of [localAppData, appData, xdgConfig, xdgData]) fs.mkdirSync(dir, { recursive: true });
  const inherited = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("AGENT_HUB_")) inherited[key] = value;
  const env = {
    ...inherited,
    USERPROFILE: home,
    HOME: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    CODEX_HOME: config,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    DSH_HOME: join(home, ".dsh"),
    AGENT_HUB_STATE_DIR: home,
    AGENT_HUB_ROOT: root,
    AGENT_HUB_NODE: process.execPath,
  };
  const launcher = findLauncher();
  const runWith = (launcherPath, runEnv, args) => {
    const outFile = join(home, "launcher-" + ++runCounter + ".out");
    const errFile = join(home, "launcher-" + runCounter + ".err");
    const outFd = fs.openSync(outFile, "w");
    const errFd = fs.openSync(errFile, "w");
    let result;
    try {
      result = spawnSync(launcherPath, args, {
        env: runEnv,
        cwd: home,
        stdio: ["ignore", outFd, errFd],
        windowsHide: true,
        timeout: 90000,
      });
    } finally {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    }
    return {
      status: result.status,
      signal: result.signal,
      error: result.error,
      stdout: fs.readFileSync(outFile, "utf8"),
      stderr: fs.readFileSync(errFile, "utf8"),
    };
  };
  const run = (...args) => {
    const result = runWith(launcher, env, args);
    assert.equal(
      result.status,
      0,
      "launcher " +
        args.join(" ") +
        " failed: " +
        result.stderr +
        (result.error ? result.error.message : ""),
    );
    return result;
  };
  const settings = join(config, "config.toml");
  const help = run("--help");
  assert.match(help.stdout, /on\|off  •  clients/, "piped output must stay UTF-8");
  assert.match(help.stdout, /agent-hub/);
  run("install", "--harness", "codex", "--dry-run");
  assert.equal(fs.existsSync(settings), false);
  run("install", "--harness", "codex");
  assert.match(fs.readFileSync(settings, "utf8"), /AGENT_HUB_STATE_DIR/);
  const doctor = runWith(launcher, env, ["doctor", "--json"]);
  assert.ok(
    [0, 2].includes(doctor.status),
    "launcher doctor failed: " + doctor.stderr + doctor.stdout,
  );
  const events = JSON.parse(doctor.stdout);
  assert.deepEqual(events.filter((event) => event.status === "planned"), []);
  assert.equal(
    doctor.status,
    events.some((event) => event.status === "warning") ? 2 : 0,
    "doctor exit code must match its warnings",
  );
  run("uninstall");
  assert.doesNotMatch(fs.readFileSync(settings, "utf8"), /mcp_servers\.agent-hub/);
  assert.equal(fs.existsSync(join(home, ".agent-hub", "app")), false);
  if (process.platform === "win32") {
    const envNoRoot = { ...env };
    delete envNoRoot.AGENT_HUB_ROOT;
    const detected = runWith(launcher, envNoRoot, ["--help"]);
    assert.equal(detected.status, 0, detected.stderr);
    assert.match(detected.stdout, /agent-hub/);
    assert.equal(fs.existsSync(join(home, ".agent-hub", "app")), false);
    // A double-click passes no arguments. A stand-in for Node.js notes what it is asked to start, so no window opens.
    const node = join(home, "node.cmd");
    fs.writeFileSync(node, '@if "%~1"=="--version" (echo v24.0.0) else (echo %* > "%~dp0started.txt")\r\n');
    const clicked = runWith(launcher, { ...env, AGENT_HUB_NODE: node }, []);
    assert.equal(clicked.status, 0, clicked.stderr);
    assert.match(fs.readFileSync(join(home, "started.txt"), "utf8"), /bin\\updater\.js"? "?gui"?\s*$/);
  }
  console.log("Launcher preview, install, doctor, uninstall and start without arguments passed.");
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
}

function findLauncher() {
  if (process.platform === "win32") return join(dist, "AgentHub.exe");
  const archive = join(
    dist,
    process.platform === "darwin" ? "AgentHub-macOS.tar.gz" : "AgentHub-Linux.tar.gz",
  );
  const extract = join(home, "launcher files");
  fs.mkdirSync(extract, { recursive: true });
  const result = spawnSync("tar", ["-xzf", archive, "-C", extract], {
    stdio: "ignore",
    windowsHide: true,
  });
  assert.equal(result.status, 0, "Cannot extract " + archive);
  if (process.platform === "darwin") {
    assert.ok(fs.existsSync(join(extract, "AgentHub.app", "Contents", "Info.plist")));
    assert.ok(fs.existsSync(join(extract, "AgentHub.app", "Contents", "MacOS", "AgentHub")));
  }
  return join(extract, "agent-hub");
}
