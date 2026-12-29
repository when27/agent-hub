#!/usr/bin/env node
import { parseArgs } from "node:util";
import fs from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { manage, actions } from "../src/updater/manager.js";
import {
  collectGuiStatus,
  collectHubStatus,
  formatGuiStatus,
  formatHubStatus,
} from "../src/updater/status.js";
import { isRuntimeMode } from "../src/runtime-mode.js";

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
      // The provider entry is there to be copied, so it stands alone.
      console.log((id === "provider" ? "" : id.padEnd(16)) + (status === "info" ? "" : status + "  ") + message);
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
      browser: { type: "boolean" },
      app: { type: "boolean" },
      help: { type: "boolean" },
      node: { type: "string" },
      provider: { type: "string" },
      profile: { type: "string" },
      add: { type: "boolean" },
      due: { type: "boolean" },
      version: { type: "string" },
      pin: { type: "boolean" },
      "auto-update": { type: "string" },
      force: { type: "boolean" },
    },
  });
  const [action, setting] = positionals;
  if (values.help || !action) {
    console.log(
      "agent-hub <" +
        [...actions, "status", "gui"].join("|") +
        "> [--dry-run] [--json] [--local] [--harness ID] [--component ID] [--projects DIR] [--embeddings] [--force-deps] [--node PATH]\ndoctor --provider ollama|lmstudio [--add] [--profile headless|desktop]  •  notifications on|off  •  clients [install ID...|update [ID...]]  •  cleanup [--dry-run]  •  gui [--browser|--no-open]  •  gui status [--json]\nstatus [--json]  •  variant auto|js|rust  •  terminal [--projects DIR]  •  autolaunch on|off  •  autoupdate on|off  •  app install|remove\nrea [status|check|install [--version X.Y.Z] [--pin] [--auto-update on|off]|update [--force]|rollback|remove|settings [--version X.Y.Z] [--pin] [--auto-update on|off]|identify FILE] [--json]",
    );
    return;
  }
  if (action === "rea") {
    const reaActions = ["status", "check", "install", "update", "rollback", "remove", "identify", "settings"];
    if (setting !== undefined && !reaActions.includes(setting)) {
      throw new Error("Use agent-hub rea status, check, install, update, rollback, remove, settings or identify <file>.");
    }
    if (setting === "identify") {
      if (positionals.length !== 3) throw new Error("Use agent-hub rea identify <file>.");
    } else if (positionals.length > 2) {
      throw new Error("Unexpected argument.");
    }
    if (values["auto-update"] !== undefined && !["on", "off"].includes(values["auto-update"])) {
      throw new Error("Use --auto-update on or --auto-update off.");
    }
  } else if (action === "clients") {
    if (positionals.length > 1 && !["install", "update"].includes(setting)) {
      throw new Error("Use agent-hub clients, agent-hub clients install <ids> or agent-hub clients update [ids].");
    }
    if (setting === "install" && positionals.length < 3) {
      throw new Error("Specify one or more client ids.");
    }
  } else if (positionals.length > (["notifications", "variant", "gui", "autolaunch", "autoupdate", "app"].includes(action) ? 2 : 1)) {
    throw new Error("Unexpected argument.");
  }
  if (values.provider !== undefined && action !== "doctor") {
    throw new Error("--provider only works with doctor.");
  }
  if (values.add && values.provider === undefined) {
    throw new Error("Use --add with --provider ollama or --provider lmstudio.");
  }
  if (values.profile !== undefined) {
    if (values.provider === undefined) {
      throw new Error("Use --profile with --provider ollama or --provider lmstudio.");
    }
    if (!["desktop", "headless"].includes(values.profile)) {
      throw new Error("Use --profile headless or --profile desktop.");
    }
  }
  if (action === "variant" && !isRuntimeMode(setting)) {
    throw new Error("Use variant auto, js or rust.");
  }
  if (action === "gui") {
    if (setting !== undefined && setting !== "status") {
      throw new Error("Use agent-hub gui or agent-hub gui status.");
    }
    if (setting === "status") {
      const report = collectGuiStatus();
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else console.log(formatGuiStatus(report));
      return;
    }
    if (values.app) {
      // Started by the Agent Hub Manager window, which reads this process's stdout.
      const { serveApp } = await import("../src/updater/app-server.js");
      return serveApp();
    }
    if (!values["no-open"] && !values.browser) {
      const { openManagerApp } = await import("../src/updater/app.js");
      if (await openManagerApp()) return console.log("Opened Agent Hub Manager.");
    }
    const { launch } = await import("../src/updater/gui.js");
    return launch(!values["no-open"]);
  }
  if (action === "status") {
    const report = collectHubStatus();
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatHubStatus(report));
    return;
  }
  const projectsDir = values.projects && resolve(values.projects);
  if (projectsDir && !fs.statSync(projectsDir).isDirectory()) throw new Error("Expected a projects folder.");
  const nodeCommand = values.node && resolve(values.node);
  if (nodeCommand && !fs.statSync(nodeCommand).isFile()) throw new Error("Expected a Node executable.");
  if (values.version !== undefined && action !== "rea") {
    throw new Error("--version only works with agent-hub rea.");
  }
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
    clientIds: action === "clients" && setting ? positionals.slice(2) : undefined,
    clientUpdate: action === "clients" && setting === "update",
    due: values.due,
    provider: values.provider,
    profile: values.profile,
    add: values.add,
    reaAction: action === "rea" ? setting ?? "status" : undefined,
    version: values.version,
    pin: values.pin === true,
    autoUpdate: values["auto-update"],
    force: values.force === true,
    filePath: action === "rea" && setting === "identify" ? positionals[2] : undefined,
  };
  const events = await manage(options);
  printEvents(events, values.json);
  const planId = events.find(isCleanupItem)?.planId;
  if (planId && !values["dry-run"] && !values.json && isInteractive() && await confirmCleanup()) {
    printEvents(await manage({ action: "cleanup", confirmed: true, nodeCommand, planId }), false);
  }
  if (action === "doctor" && events.some((x) => ["planned", "warning"].includes(x.status)))
    process.exitCode = 2;
  if (action === "rea" && events.some((x) => x.result?.ok === false || x.failed === true))
    process.exitCode = 1;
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
