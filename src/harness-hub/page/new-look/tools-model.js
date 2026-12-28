// The rules of the Tools page, as plain data. The native window has the same ones in
// rust/crates/harness-hub-ui/src/new_look/tools/model.rs, compared through rust/fixtures/tools.json.
import { matchesQuery } from "./library-model.js";

/** The list beside the details: the hub's tools by what they are for. */
export function toolFolders({ groups, uses }, query) {
  return groups.map(({ id, title, tools }) => ({
    id,
    title,
    empty: "",
    rows: tools.filter((tool) => matchesQuery(query, [tool.name, tool.title, tool.description])).map(({ name }) => ({
      key: name, title: name, isTopic: false, count: uses.tools[name]?.total ?? 0, isUnsaved: false,
    })),
  })).filter(({ rows }) => rows.length > 0);
}

export function toolNames({ groups }) {
  return groups.flatMap(({ tools }) => tools.map(({ name }) => name));
}

export function findTool({ groups }, name) {
  return groups.flatMap(({ tools }) => tools).find((tool) => tool.name === name) ?? null;
}
