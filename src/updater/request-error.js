import { packageMarker } from "./source.js";

export function requestErrorMessage(error) {
  const known = [
    "Close running harnesses",
    "Agent calls in progress",
    "Interrupted update",
    "Rollback paused",
    "Another update is running",
    "The full manager requires",
    "No rollback snapshot",
    "Cannot check origin",
    "Expected the official",
    "Cannot stage pinned",
    "MCP health check failed",
    "Source changed since update",
    "Cannot safely fast-forward",
    "Rollback incomplete",
    "New release failed",
    "The Agent Hub update",
    "Cannot download the Agent Hub update",
    "Invalid YAML",
    "Invalid TOML",
    "Invalid JSON",
    "Malformed managed block",
    "Unsupported TOML layout for",
    "Unsupported YAML layout in",
    "Refusing to change unrelated settings in",
    "Expected a JSON object in",
    "Use variant auto",
    "Could not save the runtime variant",
    "Expected a valid folder for the terminal",
    "Terminal folder was not found",
    "Terminal folder is not a directory",
    "No supported terminal",
    "Opening a terminal is not supported",
    "Could not open a terminal window",
    "The manager app",
  ];
  const rawMessage = typeof error?.message === "string" ? error.message : "";
  const message = known.find((prefix) => rawMessage.startsWith(prefix));
  if (message) return rawMessage.split("\n")[0].slice(0, 200);
  const doctor = packageMarker() ? "~/.agent-hub/bin/agent-hub doctor" : "agent-hub doctor";
  return "Update failed. Run " + doctor + " for details.";
}
