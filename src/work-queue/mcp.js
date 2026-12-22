// MCP tool for the work queue: a chat can list shared jobs, take an open one, show, finish or release it.
import { z } from "zod";
import { isPlainObject } from "../harness-hub/protocol.js";
import { WORK_STATES } from "./store.js";
import { formatJob, formatJobs, stripControls, workPrompt } from "./present.js";

const DESCRIPTION = "Shared work queue from other programs and chats. list shows jobs; take claims the oldest open job or one by id and returns its prompt; show reads one job; finish answers the job you took; release puts it back.";

const ACTIONS = ["list", "take", "show", "finish", "release"];

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function failResult(message) {
  return { isError: true, content: [{ type: "text", text: stripControls(message) }] };
}

/** Build the `work` MCP tool description. `by` identifies the chat that takes and finishes jobs. */
export function workTool({ queue, by } = {}) {
  if (!queue || typeof queue.list !== "function") throw new TypeError("queue is required.");
  if (typeof by !== "string" || !by.trim()) throw new TypeError("by must be a non-empty chat identifier.");
  const owner = by.trim();

  const inputSchema = {
    action: z.enum(ACTIONS).describe("What to do with the shared work queue."),
    id: z.string().optional().describe("Work job id, work_ followed by 16 lowercase hex characters. Optional for take (oldest open job)."),
    state: z.enum(WORK_STATES).optional().describe("Filter list by job state."),
    limit: z.number().int().min(1).max(500).optional().describe("Maximum jobs for list (default 50)."),
    answer: z.string().optional().describe("Your answer text for finish."),
    error: z.object({ code: z.string().optional(), message: z.string() }).optional()
      .describe("Failure for finish instead of an answer."),
  };

  async function handler(args = {}) {
    if (!isPlainObject(args)) return failResult("Arguments must be an object.");
    try {
      switch (args.action) {
        case "list": {
          const jobs = await queue.list({ state: args.state, limit: args.limit });
          return textResult(formatJobs(jobs));
        }
        case "take": {
          const request = args.id === undefined ? { by: owner } : { id: args.id, by: owner };
          const job = await queue.take(request);
          if (!job) return textResult("No open work jobs.");
          return textResult(workPrompt(job));
        }
        case "show": {
          if (args.id === undefined) return failResult("show needs an id.");
          const job = await queue.get(args.id);
          if (!job) return failResult(`Work job ${String(args.id)} was not found.`);
          return textResult(formatJob(job));
        }
        case "finish": {
          if (args.id === undefined) return failResult("finish needs an id.");
          const request = { by: owner };
          if (args.answer !== undefined) request.answer = args.answer;
          if (args.error !== undefined) request.error = args.error;
          const job = await queue.finish(args.id, request);
          return textResult(formatJob(job));
        }
        case "release": {
          if (args.id === undefined) return failResult("release needs an id.");
          const job = await queue.release(args.id, { by: owner });
          return textResult(formatJob(job));
        }
        default:
          return failResult(`Unknown action ${JSON.stringify(args.action)}. Use one of: ${ACTIONS.join(", ")}.`);
      }
    } catch (err) {
      return failResult(err?.message ?? String(err));
    }
  }

  return { name: "work", description: DESCRIPTION, inputSchema, handler };
}