import test from "node:test";
import assert from "node:assert/strict";
import { ROLES } from "../harness-hub/protocol.js";
import { askArgs, remoteCommand, remoteKind, remoteTarget } from "./command.js";
import { SAFE_TOKEN_PATTERN } from "./store.js";
import { damageText, forRounds, randomJson } from "../../dev/generated-input.js";

const SSH = { ssh: "me@host.example", port: 2222, folder: "/home/me/game", command: "agent-hub" };
const WSL = { wsl: "Ubuntu", folder: "/home/me/game" };
const DOCKER = { docker: "dev-box", folder: "/work" };

const ATTACKS = [
  "a b", 'a"b', "a'b", "a;b", "a&b", "a|b", "a$b", "a`b", "a%b", "a^b",
  "a\nb", "a\rb", "a\tb", "a\u0000b", "a\u2028b", "-flag", "--flag", "-",
  "..", "../x", "a/../b", "a\\b", "a<b", "a>b", "a(b)", "a?b", "a*b", "a~b",
  "$(id)", "`id`", "{x}", "[x]", "é",
];

test("askArgs builds the exact arguments for a default read-only call", () => {
  assert.deepEqual(askArgs("deepseek", { folder: "/home/me/game" }), [
    "ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only",
  ]);
});

test("askArgs spells every option the way bin/hub.js reads it", () => {
  assert.deepEqual(askArgs("deepseek", {
    folder: "/home/me/game",
    model: "deepseek-v4.1",
    effort: "high",
    alibaba: true,
    role: "test-writer",
    readOnly: false,
    timeoutSec: 120,
    skills: ["programming-principles", "testing"],
    fresh: true,
  }), [
    "ask", "deepseek", "-", "--cwd", "/home/me/game",
    "--model", "deepseek-v4.1",
    "--effort", "high",
    "--alibaba",
    "--role", "test-writer",
    "--timeout", "120",
    "--skills", "programming-principles,testing",
    "--fresh",
  ]);
  assert.deepEqual(askArgs("claude", {
    folder: "C:/work/src", alibaba: false, fresh: false, skills: [], timeoutSec: 0.5,
  }), ["ask", "claude", "-", "--cwd", "C:/work/src", "--read-only", "--timeout", "0.5"]);
});

test('askArgs keeps "-" right after the agent and refuses a prompt option', () => {
  const args = askArgs("codex", { folder: "/work" });
  assert.equal(args.indexOf("-"), 2);
  assert.equal(args[0], "ask");
  assert.equal(args[1], "codex");
  assert.throws(() => askArgs("codex", { folder: "/work", prompt: "hello" }), /Unknown ask option "prompt"/);
  assert.throws(() => askArgs("codex", { folder: "/work", bogus: 1 }), /Unknown ask option "bogus"/);
});

test("askArgs refuses attack values for every field that becomes an argument", () => {
  for (const attack of ATTACKS) {
    assert.throws(() => askArgs(attack, { folder: "/work" }), Error, `agent ${JSON.stringify(attack)}`);
    assert.throws(() => askArgs("deepseek", { folder: attack }), Error, `folder ${JSON.stringify(attack)}`);
    assert.throws(() => askArgs("deepseek", { folder: "/work", model: attack }), Error, `model ${JSON.stringify(attack)}`);
    assert.throws(() => askArgs("deepseek", { folder: "/work", effort: attack }), Error, `effort ${JSON.stringify(attack)}`);
    assert.throws(() => askArgs("deepseek", { folder: "/work", role: attack }), Error, `role ${JSON.stringify(attack)}`);
    assert.throws(() => askArgs("deepseek", { folder: "/work", skills: [attack] }), Error, `skill ${JSON.stringify(attack)}`);
  }
});

test("askArgs refuses bad folders, roles, timeouts and option types", () => {
  assert.throws(() => askArgs("deepseek", {}), /folder is required/i);
  for (const folder of ["work", "C:work", "relative/path", "/a/../b", "../up"]) {
    assert.throws(() => askArgs("deepseek", { folder }), Error, folder);
  }
  assert.equal(askArgs("deepseek", { folder: "/" })[4], "/");
  assert.equal(askArgs("deepseek", { folder: "C:/" })[4], "C:/");
  assert.throws(() => askArgs("deepseek", { folder: "/work", role: "boss" }), /Invalid role/i);
  for (const role of ROLES) {
    assert.equal(askArgs("deepseek", { folder: "/work", role })[5], "--role", role);
  }
  for (const timeoutSec of [0, -1, 5401, Number.NaN, Number.POSITIVE_INFINITY, "600", null, true]) {
    assert.throws(() => askArgs("deepseek", { folder: "/work", timeoutSec }), Error, String(timeoutSec));
  }
  for (const bad of [1, "yes", null]) {
    assert.throws(() => askArgs("deepseek", { folder: "/work", alibaba: bad }), /alibaba/i);
    assert.throws(() => askArgs("deepseek", { folder: "/work", readOnly: bad }), /readOnly/i);
    assert.throws(() => askArgs("deepseek", { folder: "/work", fresh: bad }), /fresh/i);
  }
  assert.throws(() => askArgs("deepseek", { folder: "/work", skills: "testing" }), /must be a list of skill names/i);
  assert.throws(() => askArgs("deepseek", { folder: "/work", skills: [""] }), /skill/i);
  assert.throws(() => askArgs("deepseek", null), /options/i);
  assert.throws(() => askArgs(undefined, { folder: "/work" }), /agent/i);
});

test("remoteKind and remoteTarget identify each transport", () => {
  assert.equal(remoteKind(null), undefined);
  assert.equal(remoteKind(undefined), undefined);
  assert.equal(remoteKind({}), undefined);
  assert.equal(remoteKind({ ssh: "host" }), "ssh");
  assert.equal(remoteKind({ wsl: "Ubuntu" }), "wsl");
  assert.equal(remoteKind({ docker: "box" }), "docker");
  assert.equal(remoteTarget({ ssh: "host" }), "host");
  assert.equal(remoteTarget({ wsl: "Ubuntu" }), "Ubuntu");
  assert.equal(remoteTarget({ docker: "box" }), "box");
  assert.equal(remoteTarget(null), "");
});

test("remoteCommand builds the exact ssh, wsl and docker argument lists", () => {
  const ask = ["ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only"];
  assert.deepEqual(remoteCommand(SSH, ask), {
    command: "ssh",
    args: [
      "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
      "-p", "2222", "--", "me@host.example", "agent-hub",
      "ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only",
    ],
  });
  assert.deepEqual(remoteCommand({ ssh: SSH.ssh, folder: SSH.folder, command: SSH.command }, ask).args, [
    "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
    "--", "me@host.example", "agent-hub",
    "ask", "deepseek", "-", "--cwd", "/home/me/game", "--read-only",
  ]);
  assert.deepEqual(remoteCommand(WSL, ask), {
    command: "wsl.exe",
    args: ["-d", "Ubuntu", "--cd", "/home/me/game", "--exec", "agent-hub", ...ask],
  });
  assert.deepEqual(remoteCommand(DOCKER, ask), {
    command: "docker",
    args: ["exec", "-i", "-w", "/work", "dev-box", "agent-hub", ...ask],
  });
  assert.deepEqual(remoteCommand({ ...DOCKER, engine: "podman", command: "npx" }, ["list"]), {
    command: "podman",
    args: ["exec", "-i", "-w", "/work", "dev-box", "npx", "list"],
  });
  assert.deepEqual(remoteCommand(SSH, ["list"]).args.slice(-2), ["agent-hub", "list"]);
});

test("remoteCommand refuses attack values in hubArgs and invalid remotes", () => {
  const badHubArgs = [
    "a b", 'a"b', "a'b", "a;b", "a&b", "a|b", "a$b", "a`b", "a%b", "a^b", "a\nb", "a\rb", "a\tb",
    "a\u0000b", "-flag", "-e", "..", "../x", "a/../b", "a\\b", "a<b", "a>b", "a(b)", "a?b", "a*b", "a~b",
    "$(id)", "`id`", "{x}", "[x]", "é",
  ];
  for (const attack of badHubArgs) {
    assert.throws(() => remoteCommand(SSH, ["ask", "deepseek", "-", attack]), Error, JSON.stringify(attack));
  }
  assert.throws(() => remoteCommand(SSH, []), /non-empty/i);
  assert.throws(() => remoteCommand(SSH, "ask"), /non-empty/i);
  assert.throws(() => remoteCommand(SSH, [1]), /non-empty strings/i);
  assert.throws(() => remoteCommand(SSH, ["ask", "deepseek", "-", ""]), /non-empty strings/i);
  assert.throws(() => remoteCommand(SSH, ["ask", "deepseek", "-", "a".repeat(1025)]), /too long/i);
  assert.throws(() => remoteCommand({ ssh: "host", folder: "relative" }, ["list"]), /absolute path/i);
  assert.throws(() => remoteCommand({ ssh: "bad host", folder: "/work" }, ["list"]), /ssh host/i);
  assert.throws(() => remoteCommand({ ssh: "host", wsl: "Ubuntu", folder: "/work" }, ["list"]), /exactly one/i);
  assert.throws(() => remoteCommand(null, ["list"]), /JSON object/i);
});

function pickMaybeAttack(random, valid) {
  return random.chance(0.55) ? random.pick(valid) : damageText(random, random.pick(valid));
}

function randomRemote(random) {
  const kind = random.pick(["ssh", "wsl", "docker"]);
  const remote = {};
  if (kind === "ssh") {
    remote.ssh = pickMaybeAttack(random, ["me@host.example", "build-server", "10.0.0.5"]);
    if (random.chance(0.5)) remote.port = random.chance(0.8) ? random.pick([22, 2222, 65535]) : randomJson(random);
  } else if (kind === "wsl") {
    remote.wsl = pickMaybeAttack(random, ["Ubuntu", "Debian-12", "archlinux"]);
  } else {
    remote.docker = pickMaybeAttack(random, ["dev-box", "container_1", "app.2"]);
    if (random.chance(0.3)) remote.engine = random.chance(0.8) ? random.pick(["docker", "podman"]) : randomJson(random);
  }
  remote.folder = random.chance(0.8) ? pickMaybeAttack(random, ["/home/me/game", "/work", "C:/work/src", "/"]) : randomJson(random);
  if (random.chance(0.4)) remote.command = pickMaybeAttack(random, ["agent-hub", "npx", "/usr/local/bin/agent-hub"]);
  if (random.chance(0.3)) {
    remote.description = random.chance(0.6) ? "a short description" : damageText(random, "description");
  }
  if (random.chance(0.05)) remote[random.pick(["extra", "password", "keyFile"])] = randomJson(random);
  return remote;
}

function randomOptions(random) {
  const options = {
    folder: random.chance(0.85) ? pickMaybeAttack(random, ["/home/me/game", "/work", "C:/work"]) : randomJson(random),
  };
  if (random.chance(0.4)) {
    options.model = random.chance(0.8) ? random.pick(["deepseek-v4.1", "opus", "openai/gpt-oss-120b", "llama3:8b"]) : randomJson(random);
  }
  if (random.chance(0.4)) options.effort = random.chance(0.8) ? random.pick(["low", "high", "max"]) : randomJson(random);
  if (random.chance(0.3)) options.alibaba = random.chance(0.9) ? random.chance(0.5) : randomJson(random);
  if (random.chance(0.4)) options.role = random.chance(0.8) ? random.pick(ROLES) : randomJson(random);
  if (random.chance(0.5)) options.readOnly = random.chance(0.95) ? random.chance(0.5) : randomJson(random);
  if (random.chance(0.4)) options.timeoutSec = random.chance(0.7) ? random.pick([1, 30, 600, 5400, 0.5]) : randomJson(random);
  if (random.chance(0.4)) {
    options.skills = random.chance(0.85)
      ? Array.from({ length: random.int(3) }, () => (random.chance(0.8)
        ? random.pick(["testing", "programming-principles", "language-notes/rust"])
        : randomJson(random)))
      : randomJson(random);
  }
  if (random.chance(0.3)) options.fresh = random.chance(0.95) ? random.chance(0.5) : randomJson(random);
  return options;
}

test("property: every finished argument list holds only safe tokens, or the call is refused", async () => {
  const rounds = 300;
  let accepted = 0;
  let refusedAsk = 0;
  let refusedTransport = 0;
  const ran = await forRounds(rounds, (random) => {
    const agent = pickMaybeAttack(random, ["deepseek", "claude", "codex", "test-agent", "agent_2"]);
    const options = randomOptions(random);
    let args;
    try {
      args = askArgs(agent, options);
    } catch (error) {
      assert.ok(error instanceof Error && error.message.length > 0);
      refusedAsk += 1;
      return;
    }
    assert.ok(Array.isArray(args) && args.length >= 5);
    assert.equal(args[0], "ask");
    assert.equal(args[1], agent);
    assert.equal(args[2], "-");
    assert.equal(args[3], "--cwd");
    for (const arg of args) {
      assert.match(arg, SAFE_TOKEN_PATTERN, `askArgs emitted unsafe token ${JSON.stringify(arg)}`);
      assert.equal(arg.includes(".."), false, `askArgs emitted "..": ${JSON.stringify(arg)}`);
    }
    const remote = randomRemote(random);
    let built;
    try {
      built = remoteCommand(remote, args);
    } catch (error) {
      assert.ok(error instanceof Error && error.message.length > 0);
      refusedTransport += 1;
      return;
    }
    accepted += 1;
    assert.match(built.command, SAFE_TOKEN_PATTERN);
    assert.equal(built.command.includes(".."), false);
    assert.ok(Array.isArray(built.args) && built.args.length > args.length);
    for (const arg of built.args) {
      assert.equal(typeof arg, "string");
      assert.match(arg, SAFE_TOKEN_PATTERN, `remoteCommand emitted unsafe token ${JSON.stringify(arg)}`);
      assert.equal(arg.includes(".."), false, `remoteCommand emitted "..": ${JSON.stringify(arg)}`);
    }
    assert.deepEqual(built.args.slice(-args.length), args);
  });
  assert.equal(ran, rounds);
  assert.ok(accepted > 0, "the property test never reached a finished argument list");
  assert.ok(refusedAsk > 0, "the property test never exercised askArgs refusal");
  assert.ok(refusedTransport > 0, "the property test never exercised remoteCommand refusal");
});
