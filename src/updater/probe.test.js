import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probe } from "./probe.js";

function probeRoot(t, serverSource) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-probe-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(join(base, "src"), { recursive: true });
  fs.writeFileSync(join(base, "package.json"), JSON.stringify({ name: "fake-hub", type: "module" }));
  fs.writeFileSync(join(base, "src", "server.js"), serverSource);
  return base;
}

function context(root, reports = []) {
  return {
    root,
    nodeCommand: process.execPath,
    report: (id, message) => reports.push({ id, message }),
  };
}

const errorServer = `
process.stderr.write([
  "node:internal/modules/cjs/loader:1215",
  "  throw err;",
  "  ^",
  "",
  "Error: Cannot find module 'left-pad'",
  "Require stack:",
  "- /tmp/hub/src/server.js",
  "    at Module._resolveFilename (node:internal/modules/cjs/loader:1215:15)",
  "",
].join("\\r\\n"));
process.exitCode = 1;
`;

const silentServer = "process.exit(1);\n";

const jsonSecret = "SyntaxError: Unexpected token 'a', \"apiKey\": SECRET is not valid JSON\n";
const jsonErrorServer = `process.stderr.write(${JSON.stringify(jsonSecret)});\nprocess.exitCode = 1;\n`;

const hangingServer = `
setInterval(() => {}, 1000);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

const workingServer = `
import readline from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined || message.id === null) return;
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-hub", version: "1.0.0" },
      },
    });
  } else if (message.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          { name: "get_skills", inputSchema: { type: "object", properties: {} } },
          {
            name: "project_index",
            inputSchema: { type: "object", properties: { allow_large: { type: "boolean" } } },
          },
        ],
      },
    });
  }
});
lines.on("close", () => process.exit(0));
`;

test("probe reports the hub's error line, silence or a missing answer", { timeout: 60_000 }, async (t) => {
  const broken = probeRoot(t, errorServer);
  const brokenReports = [];
  await assert.rejects(probe(context(broken, brokenReports)), (error) => {
    assert.equal(error.message, "MCP health check failed. The hub said: Error: Cannot find module 'left-pad'");
    assert(!error.message.includes("throw err"));
    assert(!error.message.includes("Module._resolveFilename"));
    return true;
  });
  assert.deepEqual(brokenReports, []);

  const jsonRoot = probeRoot(t, jsonErrorServer);
  await assert.rejects(probe(context(jsonRoot)), (error) => {
    assert.equal(error.message, "MCP health check failed. One of its settings files has wrong syntax.");
    assert.equal(error.message.includes("SECRET"), false);
    return true;
  });

  const silent = probeRoot(t, silentServer);
  await assert.rejects(
    probe(context(silent)),
    { message: "MCP health check failed. Verify the Node path and dependencies." },
  );

  const hanging = probeRoot(t, hangingServer);
  const hangingReports = [];
  const started = performance.now();
  await assert.rejects(
    probe(context(hanging, hangingReports), { answerLimitMs: 300 }),
    /MCP health check failed\. The hub did not answer in time\./,
  );
  assert.ok(performance.now() - started < 30_000, "gave up near answerLimitMs, not after the default limit");
  assert.deepEqual(hangingReports, []);
});

test("probe reports the tools of a hub that answers", { timeout: 60_000 }, async (t) => {
  const working = probeRoot(t, workingServer);
  const reports = [];
  await probe(context(working, reports), { answerLimitMs: 30_000 });
  assert.deepEqual(reports, [{ id: "mcp", message: "Initialized server and verified 2 tools" }]);
});
