// What the Plugins page says, as plain data. The native window has the same rules in
// rust/crates/harness-hub-ui/src/new_look/plugins/model.rs, compared through rust/fixtures/plugins.json.

const HUB_LEAD = "Skills, roles, file formats and presets for all your agents. \"agent-hub plugins\" in a terminal adds one and turns it on or off.";
const NO_APPS = "Connect your agent apps in Manage Agent Hub to see their plugins here.";

/** The word for each state and the status whose symbol and colour it has. */
const STATES = Object.freeze({
  on: { word: "On", status: "done" },
  off: { word: "Off", status: "idle" },
  changed: { word: "Changed", status: "stopped" },
  broken: { word: "Broken", status: "failed" },
  installed: { word: "Installed", status: null }, // its app doesn't say whether it is on
});

function pluginRow(plugin) {
  const { id, title, version, description, state, parts, source, problem } = plugin;
  let note = "";
  if (state === "changed") note = `Its files changed, so it is off. Read it, then run "agent-hub plugins enable ${id}".`;
  if (state === "broken") note = problem;
  return { id, title, version, description, details: [...parts, source].filter(Boolean).join(" · "), note, state: STATES[state] ?? STATES.installed };
}

function onCount(plugins) {
  if (plugins.length === 0) return "";
  return `${plugins.filter(({ state }) => state === "on").length} of ${plugins.length} on`;
}

/**
 * The parts of the page: Agent Hub first, then each connected app. `openHarnesses` are the apps that are open now, or
 * null while nobody knows. Then none is called offline.
 */
export function pluginSections({ hub, apps }, openHarnesses) {
  const toSection = ({ id, title, plugins, error = "" }, lead, empty) => ({
    id, title, count: onCount(plugins), lead, offline: "", error, empty: plugins.length === 0 && !error ? empty : "", rows: plugins.map(pluginRow),
  });
  const own = toSection({ id: "hub", title: "Agent Hub", plugins: hub }, HUB_LEAD, "No plugins yet.");
  return [own, ...apps.map((app) => {
    const section = toSection(app, "", `${app.title} has no plugins.`);
    const isOffline = openHarnesses !== null && !openHarnesses.includes(app.id);
    return { ...section, offline: isOffline ? `Offline. ${app.title} isn't open, so its plugins wait until you open it.` : "" };
  })];
}

/** The line below the parts, or above them while there are none. */
export function pluginsNote({ data, isLoading, error }) {
  if (error) return `Could not list the plugins: ${error}`;
  if (!data) return isLoading ? "Asking your agent apps for their plugins…" : "";
  return data.apps.length === 0 ? NO_APPS : "";
}
