// Generated-input tests for the OpenAI-compatible server: damaged bodies must stay safe and keep it alive.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAiServer } from "./server.js";
import { damageJson, damageText, forRounds } from "../../dev/generated-input.js";

const KEY = `ahk_${"k".repeat(43)}`;
const ANSWER = "fuzz answer";
const DEFAULT_ROUNDS = 30;
const KNOWN_AGENTS = new Set(["gemini", "deepseek"]);
const ERROR_KEYS = ["code", "message", "param", "type"];
const ASK_OPTION_KEYS = ["activity", "alibaba", "cwd", "effort", "fresh", "model", "origin", "prompt", "readOnly", "signal"];

function makeConfig() {
  return {
    agents: {
      gemini: { enabled: true, provider: "gemini", title: "Gemini" },
      deepseek: {
        enabled: true,
        title: "DeepSeek",
        command: "node",
        model: "native-model",
        args: ["{mode}", "{effort}", "{model}", "{session}"],
        modeArgs: { read: ["--read"], edit: ["--edit"] },
        effortArgs: ["--effort", "{effort}"],
        efforts: ["low", "high"],
        modelArgs: ["--model", "{model}"],
        alibaba: {
          model: "ali-model",
          args: ["{mode}", "{effort}"],
          effortArgs: ["--effort", "{effort}"],
          efforts: ["low", "medium"],
        },
      },
    },
  };
}

function baseBodies() {
  return [
    () => ({ model: "gemini", messages: [{ role: "user", content: "hello fuzz" }] }),
    () => ({
      model: "gemini",
      messages: [
        { role: "system", content: "System notes." },
        { role: "user", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] },
        { role: "assistant", content: "Earlier reply." },
        { role: "developer", content: "Developer notes." },
        { role: "user", content: "Now answer." },
      ],
    }),
    () => ({
      model: "gemini",
      messages: [{ role: "user", content: "streamed" }],
      stream: true,
      stream_options: { include_usage: true },
    }),
    () => ({ model: "deepseek", messages: [{ role: "user", content: "effort" }], reasoning_effort: "low" }),
    () => ({
      model: "deepseek:alibaba",
      messages: [{ role: "user", content: "alibaba" }],
      reasoning_effort: "medium",
      stream: true,
    }),
    () => ({
      model: "deepseek/custom-model",
      messages: [{ role: "user", content: "explicit" }],
      temperature: 0.3,
      top_p: 0.9,
      seed: 7,
      stop: ["END"],
      metadata: { client: "fuzz" },
    }),
  ];
}

function parseSse(text) {
  const events = [];
  const comments = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(":")) {
        comments.push(line.slice(1).trim());
        continue;
      }
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      events.push(data === "[DONE]" ? "[DONE]" : JSON.parse(data));
    }
  }
  return { events, comments };
}

function postBody(port, bodyText, timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    const payload = Buffer.from(bodyText, "utf8");
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/v1/chat/completions",
      agent: false,
      headers: {
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
        "Content-Length": String(payload.length),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function getModels(port, timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: "/v1/models",
      agent: false,
      headers: { Authorization: `Bearer ${KEY}` },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}

async function startServer(t, { ask, limits } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-openai-fuzz-"));
  const server = createOpenAiServer({
    config: makeConfig(),
    cwd: dir,
    key: KEY,
    ask,
    now: () => 1700000000000,
    limits,
    stateDir: join(dir, "state"),
  });
  const address = await server.listen(0);
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { server, port: address.port, dir };
}

function assertDocumentedError(res, label) {
  assert.ok(res.status >= 400 && res.status < 500, `${label}: expected a 4xx status, got ${res.status}`);
  let parsed;
  try {
    parsed = JSON.parse(res.text);
  } catch (error) {
    assert.fail(`${label}: error answer is not JSON (${error.message}): ${JSON.stringify(res.text.slice(0, 160))}`);
  }
  assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), `${label}: error body must be an object`);
  assert.deepEqual(Object.keys(parsed), ["error"], `${label}: error body has only an "error" key`);
  const error = parsed.error;
  assert.ok(error && typeof error === "object" && !Array.isArray(error), `${label}: error must be an object`);
  assert.deepEqual(Object.keys(error).sort(), ERROR_KEYS, `${label}: documented error fields`);
  assert.equal(typeof error.message, "string", `${label}: error.message is text`);
  assert.ok(error.message.length > 0, `${label}: error.message is not empty`);
  assert.equal(typeof error.type, "string", `${label}: error.type is text`);
  assert.ok(error.param === null || typeof error.param === "string", `${label}: error.param is text or null`);
  assert.ok(error.code === null || typeof error.code === "string", `${label}: error.code is text or null`);
}

test("fuzzed request bodies never crash the server, leak the key or change ask options", async (t) => {
  const askCalls = [];
  let currentRound = null;
  const { port, dir } = await startServer(t, {
    ask: async (_config, agent, options) => {
      askCalls.push({ agent, options, round: currentRound });
      return ANSWER;
    },
  });

  const bases = baseBodies();
  let reached = 0;
  let unknownFieldRounds = 0;
  const statuses = new Set();

  const rounds = await forRounds(DEFAULT_ROUNDS, async (random, round) => {
    const base = structuredClone(random.pick(bases)());
    const roll = random.int(20);
    let bodyText;
    let mode;
    let sentinel = null;

    if (roll < 10) {
      // Text damage inside a string value of an otherwise valid JSON body: this often reaches deeper code.
      mode = "content-text";
      const target = random.int(3);
      if (target === 0) {
        const stringMessages = base.messages.filter((message) => typeof message.content === "string");
        const message = stringMessages[random.int(stringMessages.length)];
        message.content = damageText(random, message.content);
      } else if (target === 1) {
        base.model = damageText(random, base.model);
      } else {
        const arrayMessage = base.messages.find((message) => Array.isArray(message.content));
        if (arrayMessage) {
          const part = arrayMessage.content[random.int(arrayMessage.content.length)];
          part.text = damageText(random, part.text);
        } else {
          base.messages[0].content = damageText(random, base.messages[0].content);
        }
      }
      bodyText = JSON.stringify(base);
    } else if (roll < 14) {
      // Whole-body text damage: cuts, repeats, swaps and odd characters in the raw JSON text.
      mode = "whole-text";
      bodyText = damageText(random, JSON.stringify(base));
    } else if (roll < 18) {
      // Structural JSON damage: removed, renamed, duplicated or replaced values.
      mode = "json";
      bodyText = JSON.stringify(damageJson(random, base));
    } else {
      // A valid body plus one unknown field with a sentinel value that must never be used or echoed.
      mode = "unknown-field";
      sentinel = `fuzz-sentinel-${round}-${random.int(1_000_000_000)}`;
      bodyText = JSON.stringify({ ...base, [`unknown_${round}`]: sentinel });
      unknownFieldRounds += 1;
    }

    currentRound = { round, mode, preview: bodyText.slice(0, 160) };
    const before = askCalls.length;
    const res = await postBody(port, bodyText);
    statuses.add(res.status);
    const label = `round ${round} mode ${mode} body ${JSON.stringify(currentRound.preview)} status ${res.status}`;

    assert.notEqual(res.status, 500, `${label}: a damaged body caused a 500`);
    assert.ok(res.status === 200 || (res.status >= 400 && res.status < 500), `${label}: status must be 200 or 4xx`);
    assert.ok(!res.text.includes(KEY), `${label}: the answer contains the API key`);

    if (res.status === 200) {
      const contentType = String(res.headers["content-type"] ?? "");
      if (contentType.startsWith("text/event-stream")) {
        const { events, comments } = parseSse(res.text);
        assert.equal(events.at(-1), "[DONE]", `${label}: SSE answer ends with [DONE]`);
        const chunks = events.slice(0, -1);
        assert.ok(chunks.every((chunk) => chunk !== "[DONE]" && chunk.object === "chat.completion.chunk"), `${label}: SSE chunks`);
        const content = chunks.flatMap((chunk) => chunk.choices ?? [])
          .map((choice) => choice.delta?.content ?? "")
          .join("");
        assert.equal(content, ANSWER, `${label}: streamed answer content`);
        assert.ok(!comments.some((comment) => comment.includes(KEY)), `${label}: SSE comment leaks the key`);
      } else {
        let parsed;
        try {
          parsed = JSON.parse(res.text);
        } catch (error) {
          assert.fail(`${label}: 200 answer is not JSON (${error.message}): ${JSON.stringify(res.text.slice(0, 160))}`);
        }
        assert.equal(parsed.object, "chat.completion", `${label}: completion object`);
        assert.equal(parsed.choices?.[0]?.message?.content, ANSWER, `${label}: completion answer content`);
        assert.ok(typeof parsed.model === "string" && parsed.model.length > 0, `${label}: completion model`);
      }
    } else {
      assertDocumentedError(res, label);
    }

    const newCalls = askCalls.slice(before);
    assert.ok(newCalls.length <= 1, `${label}: ask was called more than once for one request`);
    if (newCalls.length === 1) {
      reached += 1;
      assert.equal(res.status, 200, `${label}: ask ran for a request that did not answer 200`);
      const [call] = newCalls;
      const options = call.options;
      assert.ok(KNOWN_AGENTS.has(call.agent), `${label}: unknown agent ${JSON.stringify(call.agent)}`);
      assert.equal(options.readOnly, true, `${label}: readOnly must stay true`);
      assert.equal(options.cwd, dir, `${label}: cwd must stay the configured folder`);
      assert.equal(options.fresh, true, `${label}: fresh must stay true`);
      assert.deepEqual(options.origin, { harness: "terminal" }, `${label}: origin`);
      assert.deepEqual(options.activity, {}, `${label}: activity`);
      assert.deepEqual(Object.keys(options).sort(), ASK_OPTION_KEYS, `${label}: ask option keys`);
      assert.ok(typeof options.prompt === "string", `${label}: prompt is text`);
      const seen = JSON.stringify({
        prompt: options.prompt,
        cwd: options.cwd,
        model: options.model,
        effort: options.effort,
        alibaba: options.alibaba,
        readOnly: options.readOnly,
        fresh: options.fresh,
        origin: options.origin,
        activity: options.activity,
      });
      if (sentinel) assert.ok(!seen.includes(sentinel), `${label}: an unknown field value reached ask`);
    } else if (mode === "unknown-field") {
      assert.equal(res.status, 400, `${label}: an unknown field must be refused`);
      assert.ok(!res.text.includes(sentinel), `${label}: the unknown field value was echoed`);
    } else {
      assert.ok(res.status >= 400 && res.status < 500, `${label}: a request that did not reach ask needs a 4xx answer`);
    }
  });

  // A few rounds, as when a failure is repeated, need not cover everything.
  if (rounds >= DEFAULT_ROUNDS) {
    assert.ok(reached >= rounds / 10, `only ${reached} of ${rounds} generated inputs reached ask`);
    assert.ok(unknownFieldRounds > 0, "some generated inputs carried an unknown field");
    assert.ok([...statuses].some((status) => status >= 400), `expected a refused request, saw ${[...statuses].join(", ")}`);
  }

  // The server is alive and still answers a normal request.
  const normal = await postBody(port, JSON.stringify({
    model: "gemini",
    messages: [{ role: "user", content: "still alive" }],
  }));
  assert.equal(normal.status, 200);
  assert.equal(JSON.parse(normal.text).choices[0].message.content, ANSWER);
  const models = await getModels(port);
  assert.equal(models.status, 200);
  assert.deepEqual(JSON.parse(models.text).data.map((model) => model.id), ["gemini", "deepseek", "deepseek:alibaba"]);
});