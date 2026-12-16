#!/usr/bin/env node
import { parseArgs } from "node:util";
import fs from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { manage, actions } from "../src/updater/manager.js";

function isCleanupItem(event) {
  return event?.id === "cleanup" && event?.status === "planned";
}

function isInteractive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function confirmCleanup() {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await readline.question("Remove these old files? [y/N] ");
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    readline.close();
  }
}

function printEvents(events, asJson) {
  if (asJson) console.log(JSON.stringify(events, null, 2));
  else
    for (const { id, message, status } of events)
      console.log(id.padEnd(16) + (status === "info" ? "" : status + "  ") + message);
}

export async function cli(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      local: { type: "boolean" },
      embeddings: { type: "boolean" },
      "force-deps": { type: "boolean" },
      harness: { type: "string" },
      component: { type: "string" },
      projects: { type: "string" },
      "no-open": { type: "boolean" },
      help: { type: "boolean" },
      node: { type: "string" },
    },
  });
  const [action, setting] = positionals;
  if (values.help || !action) {
    console.log(
      "agent-hub <" +
        [...actions, "gui"].join("|") +
        "> [--dry-run] [--json] [--local] [--harness ID] [--component ID] [--projects DIR] [--embeddings] [--force-deps] [--node PATH]\nnotifications on|off  •  clients [install ID...]  •  cleanup [--dry-run]  •  gui [--no-open]",
    );
    return;
  }
  if (action === "clients") {
    if (positionals.length > 1 && positionals[1] !== "install") {
      throw new Error("Use agent-hub clients or agent-hub clients install <ids>.");
    }
    if (positionals[1] === "install" && positionals.length < 3) {
      throw new Error("Specify one or more client ids.");
    }
  } else if (positionals.length > (action === "notifications" ? 2 : 1)) {
    throw new Error("Unexpected argument.");
  }
  if (action === "gui") {
    const { launch } = await import("../src/updater/gui.js");
    return launch(!values["no-open"]);
  }
  const projectsDir = values.projects && resolve(values.projects);
  if (projectsDir && !fs.statSync(projectsDir).isDirectory()) throw new Error("Expected a projects folder.");
  const nodeCommand = values.node && resolve(values.node);
  if (nodeCommand && !fs.statSync(nodeCommand).isFile()) throw new Error("Expected a Node executable.");
  const options = {
    action,
    setting,
    projectsDir,
    nodeCommand,
    dryRun: values["dry-run"],
    local: values.local,
    only: values.harness,
    component: values.component,
    embeddings: values.embeddings,
    forceDeps: values["force-deps"],
    clientIds: action === "clients" && positionals[1] === "install"
      ? positionals.slice(2)
      : undefined,
  };
  const events = await manage(options);
  printEvents(events, values.json);
  const planId = events.find(isCleanupItem)?.planId;
  if (planId && !values["dry-run"] && !values.json && isInteractive() && await confirmCleanup()) {
    printEvents(await manage({ action: "cleanup", confirmed: true, nodeCommand, planId }), false);
  }
  if (action === "doctor" && events.some((x) => ["planned", "warning"].includes(x.status)))
    process.exitCode = 2;
}
export async function main(args = process.argv.slice(2)) {
  try {
    await cli(args);
  } catch (error) {
    console.error(
      "Agent Hub:",
      error instanceof SyntaxError
        ? "Invalid configuration. Check file syntax."
        : error.message.split("\n")[0].slice(0, 240),
    );
    process.exitCode = 1;
  }
}
import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
