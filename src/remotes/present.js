// Formats answers from another computer and remote lists for agents and terminals.
import { markedSections } from "../marked-sections.js";
import { DEFAULT_COMMAND } from "./command.js";

function cleanLine(value, max = 200) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** An answer from another computer: a fixed header, one sentence naming who answered, then the marked answer. */
export function remoteAnswer(name, agent, text) {
  const safeName = cleanLine(name, 60);
  const safeAgent = cleanLine(agent, 80);
  const body = typeof text === "string" ? text : String(text ?? "");
  return `[agent-hub remote ${safeName}]\n` +
    `The agent ${safeAgent} on ${safeName} gave this answer:\n\n` +
    markedSections([["remote answer", body]]);
}

function targetLine(remote) {
  if (remote.ssh) return `ssh ${remote.ssh}${remote.port ? ` port ${remote.port}` : ""}`;
  return remote.wsl ? `wsl ${remote.wsl}` : `${remote.engine ?? "docker"} ${remote.docker}`;
}

/** Terminal lines for the remotes that readRemotes found usable. */
export function formatRemotes(remotes) {
  const names = Object.keys(remotes).sort();
  if (names.length === 0) return "No remotes configured.";
  return names.flatMap((name) => {
    const remote = remotes[name];
    return [
      `${name}: ${targetLine(remote)}${remote.description ? ` — ${remote.description}` : ""}`,
      `  folder: ${remote.folder}`,
      `  command: ${remote.command ?? DEFAULT_COMMAND}`,
    ];
  }).join("\n");
}
