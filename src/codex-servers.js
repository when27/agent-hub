// Takes the MCP servers, plugins and apps that the user added to Codex away from one helper. The hub can't know whether their
// tools write, so a read-only helper must not get them.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { HUB_ROOT } from "./config.js";
import { programFile } from "./executable-lookup.js";
import { runDiscoveryProbe } from "./models.js";

// Plugins and apps bring servers of their own that the settings file does not name.
const EXTRAS = ["plugins", "apps", "computer_use", "browser_use", "browser_use_external", "in_app_browser"];

/** Whether an entry of Codex starts this hub. A project can bring a server of its own under the same name. */
function isHub({ name, transport }) {
  if (name !== "agent-hub") return false;
  try {
    return realpathSync.native(transport.args[0]) === realpathSync.native(join(HUB_ROOT, "src", "server.js"));
  } catch {
    return false; // it starts something else
  }
}

const switchOff = (key) => ["-c", `${key}=false`];

/**
 * The arguments for a Codex without them, except for the hub's own server. Codex itself says which servers it has in this folder,
 * because it refuses to start with a setting for one that it does not know. The same goes for the extras. Throws when it does not say.
 */
export async function codexWithoutServers(command, { folder, env, run = runDiscoveryProbe }) {
  const problem = () => new Error("Codex did not say which MCP servers it has, so they cannot be taken away from this helper. `codex mcp list` shows what is wrong.");
  // The servers, or undefined when Codex does not start with these arguments.
  const list = async (args) => {
    const { stdout, exitCode } = await run(programFile(command, env), [...args, "mcp", "list", "--json"], { cwd: folder, env });
    if (exitCode) return undefined;
    let found;
    try {
      found = JSON.parse(stdout);
    } catch {
      throw problem(); // also when it was too slow, which says nothing about the arguments
    }
    if (!Array.isArray(found) || !found.every((server) => typeof server?.name === "string")) throw problem();
    return found;
  };
  let extras = EXTRAS.map((name) => switchOff(`features.${name}`));
  let servers = await list(extras.flat());
  if (!servers) { // an older Codex does not know all of them
    const answers = await Promise.all(extras.map(list));
    extras = extras.filter((_, index) => answers[index]);
    servers = await list(extras.flat());
  }
  if (!servers) throw problem();
  const others = servers.filter((server) => server.enabled !== false && !isHub(server)).map(({ name }) => name);
  const odd = others.find((name) => /[.=]/.test(name));
  if (odd) throw new Error(`Codex cannot switch off its MCP server "${odd}" for this helper, because of the ${odd.includes(".") ? "dot" : "="} in the name. Rename it in Codex.`);
  return [...extras.flat(), ...others.flatMap((name) => switchOff(`mcp_servers.${name}.enabled`))];
}
