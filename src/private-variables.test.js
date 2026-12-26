import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConnection } from "./connections/store.js";
import { hiddenVariables, hideFromHelpersError, privateVariables } from "./private-variables.js";
import { saveTrigger } from "./triggers/store.js";

function stateFolder(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-private-variables-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}

test("variables of saved connections and web hooks are found, those of switched-off ones too", async (t) => {
  const stateDir = stateFolder(t);
  assert.deepEqual(privateVariables(stateDir), []);
  await saveConnection(stateDir, "comfy", {
    url: "http://127.0.0.1:8188", secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } }, allow: [],
  });
  await saveConnection(stateDir, "chat", { urlEnv: "TEAM_HOOK_URL", format: "slack", events: ["work.done"] });
  await saveTrigger(stateDir, "issues", { when: { webhook: { secretEnv: "ISSUE_HOOK_SECRET" } }, task: "Look at it", enabled: false });
  assert.deepEqual(privateVariables(stateDir), ["COMFY_KEY", "ISSUE_HOOK_SECRET", "TEAM_HOOK_URL"]);
});

test("a broken settings file still gives its names, and an agent keeps its own variables", (t) => {
  const stateDir = stateFolder(t);
  mkdirSync(join(stateDir, "local"));
  writeFileSync(join(stateDir, "local", "connections.json"),
    `{ "version": 1, "connections": { "a": { "urlEnv" : "HOOK_URL" }, "b": { "env": "OPENAI_API_KEY" }, "c": { "env": "agent_hub_state_dir" }, "d": { "env": "GOOGLE_API_KEY" },
      "e": { "urlEnv": "GOOGLE_CHAT_URL" }, "f": { "secretEnv": "OPENAI_SECRET" }, "g": { "urlEnv": "CODEX_NOTIFY_URL" },
      "h": { "urlEnv": "agent_hub_config" }, "i": { "secretEnv": "PATH" }, `);
  assert.deepEqual(privateVariables(stateDir), ["CODEX_NOTIFY_URL", "GOOGLE_CHAT_URL", "HOOK_URL", "OPENAI_SECRET"]);
  rmSync(join(stateDir, "local", "connections.json"));
  mkdirSync(join(stateDir, "local", "connections.json"));
  assert.throws(() => privateVariables(stateDir), /local\/connections\.json of the hub could not be read \(E[A-Z]+\)/, "a file that can't be read is not an empty one");
});

test("the user can hide more variables by name, start, end or a part in the middle", () => {
  const env = { AWS_KEY: "1", aws_region: "2", MY_AWS_KEY: "3", DB_PASSWORD: "4", PASSWORD_FILE: "5", NPM_TOKEN: "6", MY_TOKENS: "7", PATH: "8" };
  const hidden = (...hideFromHelpers) => {
    assert.equal(hideFromHelpersError({ hideFromHelpers }), undefined);
    return hiddenVariables({ hideFromHelpers }, env);
  };
  assert.deepEqual(hidden("aws_*"), ["AWS_KEY", "aws_region"]);
  assert.deepEqual(hidden("*_password", "NPM_TOKEN"), ["DB_PASSWORD", "NPM_TOKEN"]);
  assert.deepEqual(hidden("*TOKEN*"), ["NPM_TOKEN", "MY_TOKENS"]);
  assert.deepEqual(hidden("NPM"), []);
  assert.deepEqual(hidden(), []);
  assert.deepEqual(hiddenVariables({}, env), []);
});

test("a setting that is no list of names, or would hide what every program needs, is refused", () => {
  assert.equal(hideFromHelpersError({}), undefined);
  for (const value of ["AWS_*", null, {}, 1]) assert.match(hideFromHelpersError({ hideFromHelpers: value }), /must be a list/);
  for (const value of ["", "*", "**", "A*B", "A B", "A=1", "1A", 5, null]) assert.match(hideFromHelpersError({ hideFromHelpers: ["OK", value] }), /is not the name of a variable/, String(value));
  for (const [value, name] of [["path", "PATH"], ["*HOME", "HOME"], ["*_*", "AGENT_HUB_CALLER"], ["AGENT_*", "AGENT_HUB_CALLER"], ["agent_hub_config", "AGENT_HUB_CONFIG"], ["SYSTEM*", "SYSTEMROOT"]]) {
    assert.match(hideFromHelpersError({ hideFromHelpers: [value] }), new RegExp(`would hide ${name} `), value);
  }
});
