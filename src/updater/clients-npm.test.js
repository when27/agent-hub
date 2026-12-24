// Runs the real npm against a small registry on this computer: its options change between versions, and npm 12 leaves
// a program without its install script unless that is allowed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { updateClients } from "./clients.js";
import { findNpm } from "./platform.js";

const NAME = "@anthropic-ai/claude-code";
const npm = findNpm();
let lastErrors = "";
const run = (command, args, options) => new Promise((resolve) => {
  execFile(command, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
    if (error && stderr) lastErrors = stderr;
    resolve({ status: error ? error.code ?? 1 : 0, stdout, stderr });
  });
});

test("real npm updates a command, runs its install script and repairs one that lacks it", { skip: !npm && "npm is not installed" }, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-npm-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const isWindows = process.platform === "win32";
  const env = {
    // Outside Windows, npm starts install scripts with `sh` from the PATH.
    PATH: [dirname(process.execPath), ...(isWindows ? [] : ["/usr/bin", "/bin"])].join(delimiter), SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, HOME: home, USERPROFILE: home,
    TEMP: home, TMP: home, TMPDIR: home, npm_config_cache: join(home, "cache"), npm_config_userconfig: join(home, "npmrc"),
    npm_config_globalconfig: join(home, "global-npmrc"), npm_config_update_notifier: "false",
  };
  const versions = {};
  const tarballs = new Map();
  const registry = createServer((req, res) => {
    const path = decodeURIComponent(req.url);
    if (tarballs.has(path)) return void res.end(tarballs.get(path));
    if (path !== `/${NAME}`) return void res.writeHead(404).end("{}");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ name: NAME, "dist-tags": { latest: Object.keys(versions).at(-1) }, versions }));
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  t.after(() => registry.close());
  env.npm_config_registry = `http://127.0.0.1:${registry.address().port}/`;

  const publish = async (version) => {
    const source = join(home, `source-${version}`);
    fs.mkdirSync(source);
    const manifest = { name: NAME, version, bin: { claude: "claude.js" }, scripts: { postinstall: "node install.js" } };
    fs.writeFileSync(join(source, "package.json"), JSON.stringify(manifest));
    fs.writeFileSync(join(source, "install.js"), "require('fs').writeFileSync(__dirname + '/ready', '');");
    fs.writeFileSync(join(source, "claude.js"), "#!/usr/bin/env node\nprocess.exit(require('fs').existsSync(__dirname + '/ready') ? 0 : 1);");
    const packed = await run(process.execPath, [npm, "pack", "--ignore-scripts"], { cwd: source, env });
    assert.equal(packed.status, 0, packed.stderr);
    const data = fs.readFileSync(join(source, packed.stdout.trim()));
    tarballs.set(`/${version}.tgz`, data);
    versions[version] = {
      ...manifest, hasInstallScript: true,
      dist: {
        tarball: `${env.npm_config_registry}${version}.tgz`, shasum: createHash("sha1").update(data).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(data).digest("base64")}`,
      },
    };
  };

  const prefix = join(home, "prefix");
  const folder = join(prefix, ...(isWindows ? [] : ["lib"]), "node_modules", ...NAME.split("/"));
  const update = async () => (await updateClients(["claude"], {
    home, env, path: env.PATH, commandExists: () => true, runner: run,
    programPath: () => (isWindows ? join(prefix, "claude.cmd") : join(folder, "claude.js")),
    findNpm: () => npm, fetch: async () => assert.fail("only npm downloads"),
  }))[0];

  await publish("1.0.0");
  const first = await run(process.execPath, [npm, "install", "--global", "--prefix", prefix, "--ignore-scripts", `${NAME}@1.0.0`], { env, cwd: home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.existsSync(join(folder, "ready")), false, "the install script was skipped");
  assert.equal((await update()).message, "Claude Code was updated to 1.0.0.", `repaired\n${lastErrors}`);
  assert.equal(fs.existsSync(join(folder, "ready")), true);

  assert.equal((await update()).message, "Claude Code is already up to date.");
  await publish("1.0.1");
  assert.deepEqual(await update(), { id: "claude", updated: true, message: "Claude Code was updated to 1.0.1." });
  assert.equal(JSON.parse(fs.readFileSync(join(folder, "package.json"), "utf8")).version, "1.0.1");
  assert.equal(fs.existsSync(join(folder, "ready")), true);

  fs.writeFileSync(env.npm_config_userconfig, "ignore-scripts=true\n");
  await publish("1.0.2");
  assert.match((await update()).message, /ignore-scripts setting is on/);
});
