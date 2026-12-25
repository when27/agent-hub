import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConnection } from "./connections/store.js";
import { privateVariables } from "./private-variables.js";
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
    `{ "version": 1, "connections": { "a": { "urlEnv" : "HOOK_URL" }, "b": { "env": "OPENAI_API_KEY" }, "c": { "env": "agent_hub_state_dir" }, `);
  assert.deepEqual(privateVariables(stateDir), ["HOOK_URL"]);
});
