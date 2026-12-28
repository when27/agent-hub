import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedHookCommand, managedHookHandler } from "./check-fresh-install.js";

function withHooks(t, hooks) {
  const dir = mkdtempSync(join(tmpdir(), "check-fresh-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(dir, "hooks.json");
  writeFileSync(file, JSON.stringify(hooks));
  return file;
}

test("a managed hook is found by the marker in its command", (t) => {
  const handler = { type: "command", command: "node hook.js --agent-hub-managed", timeout: 10 };
  const file = withHooks(t, { hooks: { SessionStart: [{ hooks: [handler] }] } });
  assert.deepEqual(managedHookHandler(file, "SessionStart"), handler);
  assert.equal(managedHookCommand(file, "SessionStart"), handler.command);
});

test("a managed hook is found by the marker in its args and keeps both parts in its command", (t) => {
  const expectedCommand = process.platform === "win32"
    ? '"C:/Program Files/node/node.exe" "C:/hub with space/bin/skill-hook.js" "--agent-hub-managed"'
    : "'C:/Program Files/node/node.exe' 'C:/hub with space/bin/skill-hook.js' '--agent-hub-managed'";
  const handler = {
    type: "command",
    command: "C:/Program Files/node/node.exe",
    args: ["C:/hub with space/bin/skill-hook.js", "--agent-hub-managed"],
    timeout: 10,
  };
  const file = withHooks(t, { hooks: { SessionStart: [{ hooks: [handler] }] } });
  assert.deepEqual(managedHookHandler(file, "SessionStart"), handler);
  assert.equal(managedHookCommand(file, "SessionStart"), expectedCommand);
});
