#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startupFolder } from "./file-index.js";
import { createHubServer } from "./hub-server.js";
import { heartbeat } from "./updater/runtime.js";
import { managerHome, root } from "./updater/platform.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Move the whole process, so project lookup and a helper's default folder agree.
try {
  process.chdir(startupFolder());
} catch (err) {
  // A bad folder setting should not take skills and delegation down with it.
  console.error("[agent-hub] staying in " + process.cwd() + ": " + err.message);
}

const { server, mode } = await createHubServer({ watch: true });
await server.connect(new StdioServerTransport());
if (mode === "full" && process.env.AGENT_HUB_MANAGER_PROBE !== "1") {
  heartbeat(mode);
  import("./updater/autolaunch.js").then((m) => m.openManagerForHarness()).catch(() => {});
  try {
    const preferences = readFileSync(join(managerHome(), "notifications"), "utf8");
    if (preferences === "on") {
      const check = spawn(process.execPath, [join(root, "bin/check-update.js")],
        { detached: true, windowsHide: true, stdio: "ignore" });
      check.on("error", () => {});
      check.unref();
    }
  } catch { /* Optional manager settings may not exist yet. */ }
}
console.error("[agent-hub] ready in " + mode + " mode");
