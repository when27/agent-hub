import test from "node:test";
import assert from "node:assert/strict";
import { requestErrorMessage } from "./request-error.js";

test("request reports user-fixable errors on their first line only", () => {
  const cases = [
    "Malformed managed block: incomplete block",
    "Unsupported TOML layout for mcp_servers.agent-hub in /home/user/.codex/config.toml",
    "Unsupported YAML layout in /home/user/.dsh/profiles/desktop/cordis.patch.yml",
    "Refusing to change unrelated settings in /home/user/.claude/settings.json",
    "Expected a JSON object in /home/user/.claude.json",
  ];
  for (const message of cases) {
    assert.equal(requestErrorMessage(new Error(message + "\nPRIVATE_FILE_CONTENT")), message);
  }
  const other = requestErrorMessage(new Error("PRIVATE_FILE_CONTENT\nmore"));
  assert.equal(other.includes("PRIVATE_FILE_CONTENT"), false);
  assert.match(other, /^Update failed\. Run /);
});
