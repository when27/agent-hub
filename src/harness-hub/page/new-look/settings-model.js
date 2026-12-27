// What the Settings page of the new look says and offers, as plain data. The native window has the same rules in
// rust/crates/harness-hub-ui/src/new_look/settings/model.rs, compared through rust/fixtures/settings.json.
// The preset and the models are not here: they are on Presets & Pipeline, and the preset is in the top bar, too.

const ON_OFF = null;

/** Each row writes the setting `key`. With `options` it is a list, without them it is on or off. */
const SECTIONS = [
  {
    title: "Window",
    rows: [
      {
        key: "open",
        label: "Open the window",
        hint: "When Harness Hub opens by itself.",
        options: [["prompt", "When I prompt an agent"], ["helpers", "When helpers run"], ["never", "Only by hand"]],
      },
      {
        key: "reopen",
        label: "After I close it",
        hint: "Whether it stays closed for that chat.",
        options: [["new-chat", "Stay closed for that chat"], ["prompt", "Open again at my next prompt"]],
      },
      {
        key: "closeWithHarnesses",
        label: "Close it with the last agent app",
        hint: "Harness Hub closes once no agent app and no helper is running.",
        options: ON_OFF,
      },
      {
        key: "alwaysOnTop",
        label: "Always on top",
        hint: "Keeps the window above your other windows.",
        options: ON_OFF,
        needsPin: true,
      },
    ],
  },
  {
    title: "Appearance",
    rows: [
      {
        key: "theme",
        label: "Theme",
        hint: "Light, dark, or whatever your system uses.",
        options: [["system", "Same as the system"], ["light", "Light"], ["dark", "Dark"]],
      },
      {
        key: "show",
        label: "Show helpers",
        hint: "Which helpers are on the canvas. The top bar has the same choice.",
        options: [["task", "Current task"], ["active", "Running"], ["all", "All"]],
      },
      {
        key: "minimap",
        label: "Small map",
        hint: "Appears in the corner of the canvas when some cards are out of view.",
        options: ON_OFF,
      },
    ],
  },
];

export const UPDATES_TITLE = "Updates";

/** The sections with a row for each setting. Only some systems can keep a window on top (`canPin`). */
export function settingSections(canPin) {
  return SECTIONS.map(({ title, rows }) => ({
    title,
    rows: rows.filter((row) => canPin || !row.needsPin).map(({ key, label, hint, options }) => ({
      key,
      label,
      hint,
      options: options?.map(([value, text]) => ({ value, text })) ?? null,
    })),
  }));
}

const text = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * The three rows below "Updates". `busy` is "check", "update" or "restart" while the hub does that, else "".
 * `state` is the kind of news in `status`: "working", "ready", "warning", "done" or "".
 * A button is `null` when there is nothing to press, and `isOff` while it has to wait.
 */
export function updateRows({ update = null, version = "", agentApps = "", busy = "" }) {
  const installed = text(update?.currentVersion) || text(version);
  const isReady = update?.available === true;
  const newest = text(update?.latestVersion) || text(update?.latestTag).replace(/^v/, "");
  const warning = text(update?.warning);
  const [state, status] = (() => {
    if (busy === "check") return ["working", "Looking for a new version…"];
    if (busy === "update") return ["working", "Updating Harness Hub…"];
    if (isReady) return ["ready", [newest ? `Version ${newest} is ready.` : "A new version is ready.", warning].filter(Boolean).join(" ")];
    if (warning) return ["warning", warning];
    if (text(update?.message)) return ["", text(update.message)];
    if (update?.checkedAt) return ["done", "You have the newest version."];
    return ["", "Not checked yet."];
  })();
  const isOff = busy !== "";
  return {
    agentHub: {
      label: "Agent Hub",
      hint: installed
        ? `You have version ${installed}. Harness Hub looks for a new one when it opens.`
        : "Harness Hub looks for a new version when it opens.",
      state,
      status,
      update: isReady ? { text: busy === "update" ? "Updating…" : `Update${newest ? ` to ${newest}` : ""}`, isOff } : null,
      check: { text: busy === "check" ? "Checking…" : "Check for updates", isOff },
    },
    agentApps: {
      label: "Agent apps",
      hint: "Your connected agents are updated when Harness Hub opens. The manager has a switch for it.",
      status: text(agentApps) || "Not checked yet.",
    },
    restart: {
      label: "Restart Harness Hub",
      hint: "Opens the window again, with a fresh start of what runs behind it.",
      button: { text: busy === "restart" ? "Restarting…" : "Restart", isOff },
    },
  };
}
