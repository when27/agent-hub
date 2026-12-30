// The hub's tools for the Tools page of Harness Hub. They come from the real registrations, made on a stand-in for the
// server that only takes notes. Those modules need npm packages, so they are loaded only when somebody asks.

const GROUPS = Object.freeze([
  { id: "search", title: "Search and read" },
  { id: "tests", title: "Tests" },
  { id: "skills", title: "Skills" },
  { id: "helpers", title: "Helpers and panels" },
  { id: "plans", title: "Presets and pipeline" },
  { id: "connections", title: "Your connections" },
]);
const TEST_TOOLS = new Set(["affected_tests", "run_tests", "replay_failure"]);
const HELPER_TOOLS = new Set(["list_agents", "list_models", "wait_jobs", "delegate_search"]);
const DESCRIPTION_MAX = 1500;
const PARAM_DESCRIPTION_MAX = 300;

function clipText(value = "", max) {
  return value.length <= max ? value : `${value.slice(0, max - 1).toWellFormed().replace(/\uFFFD$/, "")}…`;
}

function readableTitle(name) {
  const words = name.replaceAll("_", " ");
  return words[0].toUpperCase() + words.slice(1);
}

function groupOf(name) {
  if (name === "get_skills") return "skills";
  if (name === "pipeline") return "plans";
  if (TEST_TOOLS.has(name)) return "tests";
  return name.startsWith("ask_") || HELPER_TOOLS.has(name) ? "helpers" : "connections";
}

/** Everything that a full connection offers on this computer with these settings, in groups. No tool is ever run. */
export async function listHubTools({ config, stateDir }) {
  const [{ z }, { registerSkills }, { registerWorkspaceTools }, { registerAgentTools }, { delegateSearchConfig }] = await Promise.all([
    import("zod"),
    import("../skill-server.js"),
    import("../workspace-tools.js"),
    import("../agent-tools.js"),
    import("../sub-helper.js"),
  ]);
  const groups = GROUPS.map((group) => ({ ...group, tools: [] }));

  const readParams = (inputSchema) => {
    if (!inputSchema) return [];
    const schema = typeof inputSchema.safeParse === "function" ? inputSchema : z.object(inputSchema);
    const { properties = {}, required = [] } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    return Object.entries(properties).map(([name, { description }]) => ({
      name, description: clipText(description, PARAM_DESCRIPTION_MAX), isRequired: required.includes(name),
    }));
  };
  /** A stand-in for the server. Its tools go into `groupId`, or into the group that fits their name. */
  const notesFor = (groupId) => ({
    server: {},
    validateToolInput() {}, // registerWorkspaceTools wraps it
    registerTool(name, { title = readableTitle(name), description, inputSchema }) {
      groups.find(({ id }) => id === (groupId ?? groupOf(name))).tools.push({
        name, title, description: clipText(description, DESCRIPTION_MAX), params: readParams(inputSchema),
      });
    },
  });
  registerSkills(notesFor());
  registerWorkspaceTools(notesFor("search"), { kind: "full", management: true, env: {} });
  registerAgentTools(notesFor(), { config, stateDir, listOnly: true });
  notesFor().registerTool("delegate_search", delegateSearchConfig(z)); // only a helper gets this one

  for (const { tools } of groups) tools.sort((left, right) => (left.name < right.name ? -1 : 1));
  return { groups: groups.filter(({ tools }) => tools.length > 0) };
}
