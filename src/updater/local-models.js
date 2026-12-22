// Looks for the model servers of Ollama and LM Studio on this computer, for the doctor command.
import { readLimitedBody } from "../limited-body.js";

const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_NAME_CHARS = 120;

/** OLLAMA_HOST can move Ollama to another port. An address of another computer is never asked. */
function ollamaAddress(setting = "") {
  const match = /^(?:http:\/\/)?(localhost|0\.0\.0\.0|127(?:\.\d{1,3}){3}|\[::1\])?(?::(\d{1,5}))?\/?$/i.exec(setting.trim());
  const host = match?.[1]?.toLowerCase() ?? "127.0.0.1";
  return { host: ["localhost", "0.0.0.0"].includes(host) ? "127.0.0.1" : host, port: Number(match?.[2] ?? 11434) };
}

/** `state` is "off" when nothing answers, and "other" when another program answers on that port. */
async function askServer({ title, host, port, path, listNames }, { fetch, timeoutMs }) {
  const server = { title, port, url: `http://${host}:${port}/v1`, state: "off", models: [] };
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(`http://${host}:${port}${path}`, { redirect: "manual", signal });
  } catch {
    return server;
  }
  try {
    const names = listNames(JSON.parse(await readLimitedBody(response, MAX_ANSWER_BYTES)));
    const models = names.filter((name) => typeof name === "string")
      .map((name) => name.replace(/\p{Cc}/gu, "").trim().slice(0, MAX_NAME_CHARS)).filter(Boolean);
    return { ...server, state: "running", models };
  } catch {
    return { ...server, state: signal.aborted ? "off" : "other" };
  }
}

export function findLocalModelServers({ env = process.env, fetch = globalThis.fetch, timeoutMs = 1200 } = {}) {
  return Promise.all([
    { title: "Ollama", ...ollamaAddress(env.OLLAMA_HOST), path: "/api/tags", listNames: (answer) => answer.models.map((model) => model?.name) },
    { title: "LM Studio", host: "127.0.0.1", port: 1234, path: "/v1/models", listNames: (answer) => answer.data.map((model) => model?.id) },
  ].map((server) => askServer(server, { fetch, timeoutMs })));
}
