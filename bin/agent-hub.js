#!/usr/bin/env node
const args = process.argv.slice(2);
if (
  [
    "install",
    "update",
    "doctor",
    "cleanup",
    "repair",
    "uninstall",
    "rollback",
    "check",
    "notifications",
    "clients",
    "variant",
    "terminal",
    "autolaunch",
    "autoupdate",
    "app",
    "rea",
    "status",
    "gui",
    "--help",
  ].includes(args[0])
) {
  const { main } = await import("./updater.js");
  await main(args);
} else await import("./hub.js");
