import test from "node:test";
import assert from "node:assert/strict";
import { formatRemotes, remoteAnswer } from "./present.js";

test("remoteAnswer names the remote and the agent, then keeps the answer intact", () => {
  const answer = "first line\nsecond line with 'quotes' and `ticks`\n\nlast";
  const text = remoteAnswer("build-server", "deepseek", answer);
  const lines = text.split("\n");
  assert.equal(lines[0], "[agent-hub remote build-server]");
  assert.equal(lines[1], "The agent deepseek on build-server gave this answer:");
  assert.ok(text.includes(answer));
  assert.match(text, /--- \[agent-hub [0-9a-f]+\] remote answer ---/);
  assert.match(text, /--- \[agent-hub [0-9a-f]+\] end ---/);
  // The text cannot fake a heading because the heading carries a random mark.
  assert.ok(!answer.includes("--- [agent-hub"));
});

test("remoteAnswer keeps the header on one line when name or agent has control characters", () => {
  const text = remoteAnswer("bad\nname", "agent\r\nname", "body");
  const lines = text.split("\n");
  assert.equal(lines[0], "[agent-hub remote bad name]");
  assert.equal(lines[1], "The agent agent name on bad name gave this answer:");
  assert.ok(text.includes("body"));
});

test("remoteAnswer turns missing or non-string answers into text", () => {
  const missing = remoteAnswer("box", "deepseek", null);
  assert.ok(missing.startsWith("[agent-hub remote box]\n"));
  assert.ok(!missing.includes("null"), missing);
  const number = remoteAnswer("box", "deepseek", 0);
  assert.match(number, /--- \[agent-hub [0-9a-f]+\] remote answer ---\n0\n/);
  const object = remoteAnswer("box", "deepseek", { toString: () => "text-value" });
  assert.ok(object.includes("text-value"));
});

test("remoteAnswer keeps a long remote name within 60 characters", () => {
  const text = remoteAnswer("n".repeat(100), "a".repeat(100), "body");
  const lines = text.split("\n");
  assert.equal(lines[0], `[agent-hub remote ${"n".repeat(60)}]`);
  assert.equal(lines[1], `The agent ${"a".repeat(80)} on ${"n".repeat(60)} gave this answer:`);
});

test("formatRemotes prints a clear line for each transport, sorted by name", () => {
  const text = formatRemotes({
      zed: { ssh: "host.example", folder: "/srv/game" },
      alpha: { ssh: "me@host.example", port: 2222, folder: "/home/me/game", command: "npx", description: "build box" },
      wslbox: { wsl: "Ubuntu", folder: "/home/me/game" },
      podbox: { docker: "container-name", engine: "podman", folder: "/work" },
      dockbox: { docker: "container-two", folder: "/work" },
  });
  const lines = text.split("\n");
  assert.match(lines[0], /^alpha: ssh me@host\.example port 2222 — build box$/);
  assert.equal(lines[1], "  folder: /home/me/game");
  assert.equal(lines[2], "  command: npx");
  assert.ok(text.indexOf("alpha:") < text.indexOf("dockbox:"));
  assert.ok(text.indexOf("dockbox:") < text.indexOf("podbox:"));
  assert.ok(text.includes("dockbox: docker container-two"));
  assert.ok(text.includes("podbox: podman container-name"));
  assert.ok(text.includes("wslbox: wsl Ubuntu"));
  assert.ok(text.includes("zed: ssh host.example"));
  assert.ok(text.includes("  command: agent-hub"));
  const order = ["alpha:", "dockbox:", "podbox:", "wslbox:", "zed:"].map((name) => text.indexOf(name));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "remotes are sorted by name");
});

test("formatRemotes says when there is none, and leaves out a missing description", () => {
  assert.equal(formatRemotes({}), "No remotes configured.");
  assert.equal(formatRemotes({ box: { ssh: "host", folder: "/work" } }), "box: ssh host\n  folder: /work\n  command: agent-hub");
});
