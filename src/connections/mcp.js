// The app_request MCP tool: one outbound HTTP call to a named connection, re-reading settings on every call.
import { z } from "zod";
import { ConnectionError, sendRequest } from "./client.js";
import { answerText } from "./present.js";
import { METHODS, validName } from "./rules.js";
import { readConnections } from "./store.js";

const MAX_DESCRIPTION_CHARS = 300;

function safeSlice(text, max) {
  let cut = text.slice(0, Math.max(0, max));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

function formatDescription(connections) {
  const prefix = "Send an HTTP request to a configured external program connection; only methods and paths in its allow list work. Connections: ";
  const entries = Object.entries(connections)
    .filter(([, connection]) => typeof connection?.url === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, connection]) => (connection.description ? `${name} (${connection.description})` : name));
  let text = prefix;
  let cut = false;
  for (let index = 0; index < entries.length; index += 1) {
    const separator = index === 0 ? "" : "; ";
    const room = MAX_DESCRIPTION_CHARS - text.length - separator.length;
    if (room <= 0) {
      cut = true;
      break;
    }
    const entry = entries[index];
    if (entry.length <= room) {
      text += separator + entry;
      continue;
    }
    if (room >= 2) text += separator + safeSlice(entry, room - 1) + "…";
    cut = true;
    break;
  }
  if (!cut && text.length > MAX_DESCRIPTION_CHARS) text = safeSlice(text, MAX_DESCRIPTION_CHARS - 1) + "…";
  return text;
}

/** The tool definition, or undefined when no request connection (one with a url) exists. */
export function appRequestTool({ stateDir, env = process.env, fetch } = {}) {
  const { connections } = readConnections(stateDir);
  const names = Object.entries(connections)
    .filter(([, connection]) => typeof connection?.url === "string")
    .map(([name]) => name)
    .sort();
  if (names.length === 0) return undefined;

  const description = formatDescription(connections);
  const inputSchema = {
    app: z.enum(names).describe("Connection name."),
    method: z.enum(METHODS).optional().describe("HTTP method; defaults to GET."),
    path: z.string().min(1).max(2000).describe("Path below the connection base path, starting with /."),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
      .describe("Query values as strings, numbers or booleans."),
    body: z.unknown().optional().describe("Request body as a JSON value or string (up to 1 MiB; not for GET or HEAD)."),
  };

  const handler = async (args, extra) => {
    try {
      const app = args?.app;
      if (typeof app !== "string" || !validName(app)) {
        return { isError: true, content: [{ type: "text", text: "app must be a saved connection name." }] };
      }
      const current = readConnections(stateDir);
      const connection = Object.hasOwn(current.connections, app) ? current.connections[app] : undefined;
      if (!connection || typeof connection.url !== "string") {
        return { isError: true, content: [{ type: "text", text: `Connection "${app}" is not configured for requests.` }] };
      }
      const method = args?.method === undefined ? "GET" : args.method;
      const path = args?.path === undefined ? "/" : args.path;
      const answer = await sendRequest(
        { ...connection, name: app },
        { method, path, query: args?.query, body: args?.body },
        { env, fetch, signal: extra?.signal },
      );
      return { content: [{ type: "text", text: answerText(app, { method, path }, answer) }] };
    } catch (error) {
      const text = error instanceof ConnectionError ? error.message : "app_request failed.";
      return { isError: true, content: [{ type: "text", text }] };
    }
  };

  return {
    name: "app_request",
    description,
    inputSchema,
    annotations: { readOnlyHint: false, openWorldHint: true },
    handler,
  };
}
