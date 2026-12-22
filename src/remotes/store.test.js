import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_REMOTES,
  MAX_SETTINGS_BYTES,
  hubArgumentError,
  readRemotes,
  remoteError,
  removeRemote,
  saveRemote,
  settingsFile,
  tokenError,
} from "./store.js";

function tempState(t, prefix = "hub-remotes-store-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const VALID_SSH = {
  ssh: "me@host.example",
  port: 2222,
  folder: "/home/me/game",
  command: "agent-hub",
  description: "build server",
};
const VALID_WSL = { wsl: "Ubuntu", folder: "/home/me/game" };
const VALID_DOCKER = { docker: "dev-box", engine: "podman", folder: "C:/work" };

const ATTACKS = [
  "a b", 'a"b', "a'b", "a;b", "a&b", "a|b", "a$b", "a`b", "a%b", "a^b",
  "a\nb", "a\rb", "a\tb", "a\u0000b", "a\u2028b", "-flag", "--flag", "-",
  "..", "../x", "a/../b", "a\\b", "a<b", "a>b", "a(b)", "a?b", "a*b", "a~b",
  "$(id)", "`id`", "{x}", "[x]", "é",
];

test("remoteError accepts valid ssh, wsl and docker remotes", () => {
  assert.equal(remoteError("build-server", VALID_SSH), undefined);
  assert.equal(remoteError("wsl-box", VALID_WSL), undefined);
  assert.equal(remoteError("work", VALID_DOCKER), undefined);
  assert.equal(remoteError("minimal-ssh", { ssh: "host", folder: "/work" }), undefined);
  assert.equal(remoteError("minimal-docker", { docker: "c1", folder: "/work" }), undefined);
  assert.equal(remoteError("max-root", { ssh: "host", folder: "/" }), undefined);
  assert.equal(remoteError("windows-root", { docker: "c1", folder: "C:/" }), undefined);
  assert.equal(remoteError("a".repeat(40), { wsl: "Ubuntu", folder: "/home/me" }), undefined);
  assert.equal(remoteError("desc-ok", { ...VALID_SSH, description: "x".repeat(200) }), undefined);
  assert.equal(remoteError("desc-empty", { ...VALID_SSH, description: "" }), undefined);
});

test("remoteError rejects bad names", () => {
  const badNames = ["", "Comfy", "-comfy", "comfy_1", "a".repeat(41), "a b", "__proto__", 1, null, undefined];
  for (const name of badNames) {
    const error = remoteError(name, VALID_SSH);
    assert.match(error ?? "", /name/i, String(name));
  }
});

test("remoteError refuses malformed remote shapes and unknown keys", () => {
  assert.match(remoteError("box", null) ?? "", /JSON object/i);
  assert.match(remoteError("box", []) ?? "", /JSON object/i);
  assert.match(remoteError("box", "ssh") ?? "", /JSON object/i);
  assert.match(remoteError("box", { folder: "/work" }) ?? "", /exactly one of ssh, wsl or docker/i);
  assert.match(remoteError("box", { ssh: "h", wsl: "Ubuntu", folder: "/work" }) ?? "", /exactly one|not several/i);
  assert.match(remoteError("box", { ...VALID_SSH, bogus: 1 }) ?? "", /Unknown setting "bogus"/);
  assert.match(remoteError("box", { ...VALID_WSL, port: 22 }) ?? "", /port is only allowed for ssh/i);
  assert.match(remoteError("box", { ...VALID_DOCKER, port: 22 }) ?? "", /port is only allowed for ssh/i);
  assert.match(remoteError("box", { ...VALID_WSL, engine: "docker" }) ?? "", /engine is only allowed for docker/i);
  assert.match(remoteError("box", { ...VALID_SSH, engine: "podman" }) ?? "", /engine is only allowed for docker/i);
  assert.match(remoteError("box", { ...VALID_DOCKER, engine: "nomad" }) ?? "", /engine must be "docker" or "podman"/i);
  assert.match(remoteError("box", { ssh: "host" }) ?? "", /needs an absolute folder/i);
  assert.match(remoteError("box", { ssh: "host", folder: "work" }) ?? "", /absolute path/i);
  assert.match(remoteError("box", { ssh: "host", folder: "C:work" }) ?? "", /absolute path/i);
  assert.match(remoteError("box", { ssh: "host", folder: "/a/../b" }) ?? "", /\.\./);
  assert.match(remoteError("box", { ssh: "host", folder: "C:/a/../b" }) ?? "", /\.\./);
});

test("remoteError refuses attack values in every field that becomes an argument", () => {
  const fields = [
    ["ssh", (value) => ({ ...VALID_SSH, ssh: value })],
    ["wsl", (value) => ({ wsl: value, folder: "/work" })],
    ["docker", (value) => ({ docker: value, folder: "/work" })],
    ["folder", (value) => ({ ...VALID_WSL, folder: value })],
    ["command", (value) => ({ ...VALID_SSH, command: value })],
  ];
  for (const [field, make] of fields) {
    for (const attack of ATTACKS) {
      const error = remoteError("box", make(attack));
      assert.equal(typeof error, "string", `${field} accepted ${JSON.stringify(attack)}`);
      assert.ok(error.length > 0, `${field} had an empty error for ${JSON.stringify(attack)}`);
    }
  }
  // Targets are names, not paths.
  for (const [field, make] of fields.slice(0, 3)) {
    assert.match(remoteError("box", make("/etc/passwd")) ?? "", /not a path/i, field);
  }
});

test("remoteError checks port type and bounds", () => {
  for (const port of [0, -1, 65536, 22.5, "22", null, true, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.match(remoteError("box", { ...VALID_SSH, port }) ?? "", /port/i, JSON.stringify(port));
  }
  assert.equal(remoteError("box", { ...VALID_SSH, port: 1 }), undefined);
  assert.equal(remoteError("box", { ...VALID_SSH, port: 65535 }), undefined);
});

test("remoteError refuses control characters and long descriptions", () => {
  assert.match(remoteError("box", { ...VALID_SSH, description: 1 }) ?? "", /text/i);
  assert.match(remoteError("box", { ...VALID_SSH, description: "two\nlines" }) ?? "", /one line/i);
  assert.match(remoteError("box", { ...VALID_SSH, description: "tab\there" }) ?? "", /one line/i);
  assert.match(remoteError("box", { ...VALID_SSH, description: "x".repeat(201) }) ?? "", /too long/i);
});

test("remoteError names the right target field and shortens long unknown keys", () => {
  assert.match(remoteError("box", { ssh: "bad host", folder: "/work" }) ?? "", /ssh host/i);
  assert.match(remoteError("box", { wsl: "bad host", folder: "/work" }) ?? "", /wsl distribution/i);
  assert.match(remoteError("box", { docker: "bad host", folder: "/work" }) ?? "", /docker container/i);
  const error = remoteError("box", { ...VALID_WSL, ["k".repeat(500)]: 1 });
  assert.match(error ?? "", /Unknown setting/);
  assert.ok((error ?? "").length <= 77, `unknown key label was not shortened: ${(error ?? "").length}`);
  // A 58-character key (60 with JSON quotes) is short enough to show whole.
  const exactKey = "k".repeat(58);
  const exactError = remoteError("box", { ...VALID_WSL, [exactKey]: 1 });
  assert.equal(exactError, `Unknown setting "${exactKey}".`);
});

test("tokenError and hubArgumentError enforce length, dot-dot and leading dash at the boundaries", () => {
  assert.equal(tokenError("a".repeat(1024), "field"), undefined);
  assert.match(tokenError("a".repeat(1025), "field") ?? "", /too long/i);
  assert.match(tokenError("..", "field") ?? "", /\.\./);
  assert.match(tokenError("-x", "field") ?? "", /start with "-"/);
  assert.equal(hubArgumentError("a".repeat(1024)), undefined);
  assert.match(hubArgumentError("a".repeat(1025)) ?? "", /too long/i);
  assert.match(hubArgumentError("") ?? "", /non-empty strings/i);
  assert.match(hubArgumentError("..") ?? "", /\.\./);
  assert.match(hubArgumentError("-e") ?? "", /single "-"/);
  assert.equal(hubArgumentError("-"), undefined);
  assert.equal(hubArgumentError("--cwd"), undefined);
});

test("readRemotes returns empty for a missing file and never throws", (t) => {
  const state = tempState(t);
  assert.deepEqual(readRemotes(state), { remotes: {}, problems: [] });
  mkdirSync(join(state, "local"), { recursive: true });
  mkdirSync(settingsFile(state)); // a folder where the file should be is a broken file
  const result = readRemotes(state);
  assert.deepEqual(result.remotes, {});
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /not a file/i);
});

test("readRemotes reports a broken file and bad entries while keeping usable remotes", (t) => {
  const state = tempState(t);
  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(settingsFile(state), "{not json");
  let result = readRemotes(state);
  assert.deepEqual(result.remotes, {});
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /not valid JSON/i);

  writeFileSync(settingsFile(state), JSON.stringify({ version: 2, remotes: {} }));
  result = readRemotes(state);
  assert.match(result.problems[0], /version 1/i);

  writeFileSync(settingsFile(state), JSON.stringify({ version: 1, remotes: {}, extra: true }));
  assert.match(readRemotes(state).problems[0], /unknown top-level/i);

  writeFileSync(settingsFile(state), JSON.stringify({ version: 1, remotes: [] }));
  assert.match(readRemotes(state).problems[0], /remotes object/i);

  const many = Object.fromEntries(Array.from({ length: MAX_REMOTES + 1 }, (_, i) => [`box-${i}`, VALID_WSL]));
  writeFileSync(settingsFile(state), JSON.stringify({ version: 1, remotes: many }));
  assert.match(readRemotes(state).problems[0], /more than/i);

  writeFileSync(settingsFile(state), JSON.stringify({
    version: 1,
    remotes: {
      good: VALID_SSH,
      "Bad Name": VALID_WSL,
      broken: { ssh: "host", folder: "relative" },
    },
  }));
  result = readRemotes(state);
  assert.deepEqual(Object.keys(result.remotes), ["good"]);
  assert.equal(result.problems.length, 2);
  assert.match(result.problems[0], /name/i);
  assert.match(result.problems[1], /absolute path/i);
});

test("readRemotes reports a settings file over 1 MiB as too large", (t) => {
  const state = tempState(t);
  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(settingsFile(state), `{"pad":"${"x".repeat(1024 * 1024)}"}`);
  const result = readRemotes(state);
  assert.deepEqual(result.remotes, {});
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /too large/i);

  // Exactly at the limit is still read.
  const head = '{"version":1,"remotes":{}}';
  const exact = head + " ".repeat(MAX_SETTINGS_BYTES - head.length);
  writeFileSync(settingsFile(state), exact);
  assert.equal(Buffer.byteLength(exact, "utf8"), MAX_SETTINGS_BYTES);
  assert.deepEqual(readRemotes(state), { remotes: {}, problems: [] });
});

test("saveRemote and removeRemote round-trip and validate input", async (t) => {
  const state = tempState(t);
  await saveRemote(state, "build-server", VALID_SSH);
  const file = JSON.parse(readFileSync(settingsFile(state), "utf8"));
  assert.deepEqual(file, { version: 1, remotes: { "build-server": VALID_SSH } });

  await saveRemote(state, "wsl-box", VALID_WSL);
  assert.deepEqual(Object.keys(readRemotes(state).remotes).sort(), ["build-server", "wsl-box"]);

  await saveRemote(state, "build-server", { ...VALID_SSH, description: "updated" });
  assert.equal(readRemotes(state).remotes["build-server"].description, "updated");

  await assert.rejects(saveRemote(state, "Bad", VALID_SSH), /name/i);
  await assert.rejects(saveRemote(state, "bad", { ssh: "host", folder: "relative" }), /absolute path/i);
  assert.deepEqual(Object.keys(readRemotes(state).remotes).sort(), ["build-server", "wsl-box"]);

  assert.equal(await removeRemote(state, "wsl-box"), true);
  assert.equal(await removeRemote(state, "wsl-box"), false);
  assert.deepEqual(Object.keys(readRemotes(state).remotes), ["build-server"]);
  await assert.rejects(removeRemote(state, "Bad"), /name/i);
});

test("saveRemote enforces the maximum of 50 remotes and allows replacing one at the cap", async (t) => {
  const state = tempState(t);
  for (let index = 0; index < MAX_REMOTES; index += 1) {
    await saveRemote(state, `box-${index}`, VALID_WSL);
  }
  await assert.rejects(saveRemote(state, "one-more", VALID_WSL), /At most 50/i);
  await saveRemote(state, "box-0", { ...VALID_WSL, folder: "/new" });
  assert.equal(readRemotes(state).remotes["box-0"].folder, "/new");
});

test("a broken file is never overwritten or removed", async (t) => {
  const state = tempState(t);
  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(settingsFile(state), "{broken");
  await assert.rejects(saveRemote(state, "box", VALID_SSH), /broken; nothing was saved/i);
  await assert.rejects(removeRemote(state, "box"), /broken; nothing was removed/i);
  assert.equal(readFileSync(settingsFile(state), "utf8"), "{broken");
});

test("two parallel saves keep both remotes", async (t) => {
  const state = tempState(t);
  await Promise.all([
    saveRemote(state, "one", VALID_SSH),
    saveRemote(state, "two", VALID_WSL),
  ]);
  assert.deepEqual(Object.keys(readRemotes(state).remotes).sort(), ["one", "two"]);

  // Two different save orders running many times still never lose a write.
  for (let round = 0; round < 5; round += 1) {
    await Promise.all([
      saveRemote(state, `a-${round}`, VALID_SSH),
      saveRemote(state, `b-${round}`, VALID_DOCKER),
      saveRemote(state, `c-${round}`, VALID_WSL),
    ]);
  }
  const names = Object.keys(readRemotes(state).remotes).sort();
  assert.equal(names.length, 2 + 15);
  assert.ok(names.includes("a-4") && names.includes("b-4") && names.includes("c-4"));
});
