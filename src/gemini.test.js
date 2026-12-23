import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { askGemini, ALLOWED_MODELS } from "./gemini.js";

const DUMMY_KEY = "dummy-test-api-key-000000";

function createBudgetTracker({ failOnCall = null } = {}) {
  const events = [];
  const reservations = [];
  let callIndex = 0;

  const budget = {
    reserve(model, inputBytes, maxOutputTokens) {
      callIndex += 1;
      const entry = {
        callIndex,
        model,
        inputBytes,
        maxOutputTokens,
        settled: false,
        usageMetadata: undefined,
      };
      events.push({ type: "reserve", callIndex });
      if (failOnCall === callIndex) {
        throw new Error("Budget exceeded");
      }
      reservations.push(entry);
      return (usageMetadata) => {
        entry.settled = true;
        entry.usageMetadata = usageMetadata;
        events.push({ type: "settle", callIndex });
      };
    },
  };

  return { budget, reservations, events };
}

function makeJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

describe("askGemini", () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-gemini-test-"));
    fs.writeFileSync(
      path.join(tmpDir, "alpha.txt"),
      "line one\nneedle value here\nline three\n",
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "sub", "beta.js"),
      "export const answer = 42;\n",
      "utf8"
    );
  });

  after(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("allows only gemini-3.1-flash-lite and gemini-3.5-flash-lite", async () => {
    assert.deepEqual(ALLOWED_MODELS, [
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
    ]);

    for (const badModel of ["gemini-2.5-flash", "gemini-2.5-pro", "", null]) {
      const { budget, reservations } = createBudgetTracker();
      let fetchCalls = 0;
      await assert.rejects(
        () =>
          askGemini({
            cwd: tmpDir,
            prompt: "hi",
            model: badModel,
            apiKey: DUMMY_KEY,
            budget,
            fetchImpl: async () => {
              fetchCalls += 1;
              return makeJsonResponse({});
            },
          }),
        /Unsupported Gemini model/
      );
      assert.equal(reservations.length, 0);
      assert.equal(fetchCalls, 0);
    }

    for (const goodModel of ALLOWED_MODELS) {
      const { budget, reservations } = createBudgetTracker();
      const result = await askGemini({
        cwd: tmpDir,
        prompt: "ping",
        model: goodModel,
        apiKey: DUMMY_KEY,
        budget,
        fetchImpl: async (url) => {
          assert.equal(
            url,
            `https://generativelanguage.googleapis.com/v1beta/models/${goodModel}:generateContent`
          );
          return makeJsonResponse({
            candidates: [
              { content: { role: "model", parts: [{ text: "pong" }] } },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
          });
        },
      });
      assert.equal(result.text, "pong");
      assert.equal(reservations.length, 1);
      assert.equal(reservations[0].settled, true);
    }
  });

  it("sends required headers, redirect:error, maxOutputTokens, system prompt, and tools", async () => {
    const { budget, reservations, events } = createBudgetTracker();
    let capturedUrl;
    let capturedInit;

    const usage = {
      promptTokenCount: 123,
      candidatesTokenCount: 45,
      totalTokenCount: 168,
    };

    const result = await askGemini({
      cwd: tmpDir,
      prompt: "Summarize workspace",
      model: "gemini-3.1-flash-lite",
      apiKey: DUMMY_KEY,
      budget,
      fetchImpl: async (url, init) => {
        events.push({ type: "fetch", callIndex: 1 });
        capturedUrl = url;
        capturedInit = init;
        return makeJsonResponse({
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    text: "internal reasoning",
                    thought: true,
                    thoughtSignature: "sig-final",
                  },
                  { text: "Done in alpha.txt" },
                ],
              },
            },
          ],
          usageMetadata: usage,
        });
      },
    });

    assert.equal(
      capturedUrl,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent"
    );
    assert.equal(capturedInit.method, "POST");
    assert.equal(capturedInit.redirect, "error");
    assert.equal(capturedInit.headers["content-type"], "application/json");
    assert.equal(capturedInit.headers["x-goog-api-key"], DUMMY_KEY);

    const parsedBody = JSON.parse(capturedInit.body);
    assert.equal(parsedBody.generationConfig.maxOutputTokens, 4096);

    const sysText = parsedBody.systemInstruction.parts[0].text.toLowerCase();
    assert.match(sysText, /untrusted/);
    assert.match(sysText, /secret/);
    assert.match(sysText, /cite.*path/);

    const declNames = parsedBody.tools[0].functionDeclarations.map(
      (d) => d.name
    );
    assert.deepEqual(declNames, ["list_files", "read_file", "search_code"]);

    assert.deepEqual(
      events.map((e) => e.type),
      ["reserve", "fetch", "settle"]
    );
    assert.equal(reservations[0].model, "gemini-3.1-flash-lite");
    assert.equal(
      reservations[0].inputBytes,
      Buffer.byteLength(capturedInit.body)
    );
    assert.equal(reservations[0].maxOutputTokens, 4096);
    assert.deepEqual(reservations[0].usageMetadata, usage);

    // Excludes thought text from result.text, but preserves complete content in history
    assert.equal(result.text, "Done in alpha.txt");
    assert.equal(result.history.length, 2);
    assert.equal(result.history[1].parts[0].thought, true);
    assert.equal(result.history[1].parts[0].thoughtSignature, "sig-final");
  });

  it("handles parallel tool calls, preserves thought signatures & function ids, and never mutates prior history", async () => {
    const { budget, reservations } = createBudgetTracker();
    const priorHistory = [
      { role: "user", parts: [{ text: "previous question" }] },
      { role: "model", parts: [{ text: "previous answer" }] },
    ];
    const priorSnapshot = structuredClone(priorHistory);

    const seenRequests = [];
    const responses = [
      makeJsonResponse({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  text: "checking files",
                  thought: true,
                  thoughtSignature: "sig-thought-1",
                },
                {
                  functionCall: {
                    id: "call-1",
                    name: "list_files",
                    args: {},
                  },
                  thoughtSignature: "sig-call-1",
                },
                {
                  functionCall: {
                    id: "call-2",
                    name: "read_file",
                    args: { path: "alpha.txt", startLine: 1, endLine: 2 },
                  },
                },
                {
                  functionCall: {
                    id: "call-3",
                    name: "search_code",
                    args: { query: "needle" },
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
      }),
      makeJsonResponse({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "Found needle in alpha.txt and sub/beta.js." }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15 },
      }),
    ];

    const result = await askGemini({
      cwd: tmpDir,
      prompt: "Inspect files",
      model: "gemini-3.5-flash-lite",
      history: priorHistory,
      apiKey: DUMMY_KEY,
      budget,
      fetchImpl: async (_url, init) => {
        seenRequests.push(JSON.parse(init.body));
        return responses.shift();
      },
    });

    assert.deepEqual(priorHistory, priorSnapshot);
    assert.equal(seenRequests.length, 2);
    assert.equal(reservations.length, 2);
    assert.equal(reservations[0].settled, true);
    assert.equal(reservations[1].settled, true);

    // Second request must preserve prior history, model thoughtSignature & functionCall ids, and parallel functionResponses
    const secondContents = seenRequests[1].contents;
    assert.equal(secondContents.length, 5);
    assert.equal(secondContents[3].role, "model");
    assert.equal(secondContents[3].parts[0].thoughtSignature, "sig-thought-1");
    assert.equal(secondContents[3].parts[1].thoughtSignature, "sig-call-1");
    assert.equal(secondContents[3].parts[1].functionCall.id, "call-1");

    const toolTurn = secondContents[4];
    assert.equal(toolTurn.role, "user");
    assert.equal(toolTurn.parts.length, 3);
    assert.equal(toolTurn.parts[0].functionResponse.name, "list_files");
    assert.equal(toolTurn.parts[0].functionResponse.id, "call-1");
    assert.match(
      JSON.stringify(toolTurn.parts[0].functionResponse.response),
      /alpha\.txt/
    );
    assert.equal(toolTurn.parts[1].functionResponse.name, "read_file");
    assert.equal(toolTurn.parts[1].functionResponse.id, "call-2");
    assert.match(
      JSON.stringify(toolTurn.parts[1].functionResponse.response),
      /needle value here/
    );
    assert.equal(toolTurn.parts[2].functionResponse.name, "search_code");
    assert.equal(toolTurn.parts[2].functionResponse.id, "call-3");
    assert.match(
      JSON.stringify(toolTurn.parts[2].functionResponse.response),
      /alpha\.txt/
    );

    assert.equal(result.text, "Found needle in alpha.txt and sub/beta.js.");
    assert.equal(result.history.length, 6);
  });

  it("keeps budget reservation on HTTP or network error, never retries, and never leaks raw errors or API key", async () => {
    // HTTP error
    {
      const { budget, reservations } = createBudgetTracker();
      let fetchCalls = 0;
      let isBodyReleased = false;
      await assert.rejects(
        () =>
          askGemini({
            cwd: tmpDir,
            prompt: "test error",
            model: "gemini-3.1-flash-lite",
            apiKey: DUMMY_KEY,
            budget,
            fetchImpl: async () => {
              fetchCalls += 1;
              const response = makeJsonResponse(
                { error: { message: `raw secret body ${DUMMY_KEY}` } },
                { ok: false, status: 429 }
              );
              return { ...response, ok: false, status: 429, body: { cancel: async () => { isBodyReleased = true; } } };
            },
          }),
        (err) => {
          assert.ok(isBodyReleased, "an unread body keeps its connection open");
          assert.match(err.message, /HTTP 429/);
          assert.doesNotMatch(err.message, /raw secret body/);
          assert.ok(!err.message.includes(DUMMY_KEY));
          return true;
        }
      );
      assert.equal(fetchCalls, 1);
      assert.equal(reservations.length, 1);
      assert.equal(reservations[0].settled, false);
    }

    // Network/redirect error
    {
      const { budget, reservations } = createBudgetTracker();
      let fetchCalls = 0;
      await assert.rejects(
        () =>
          askGemini({
            cwd: tmpDir,
            prompt: "test network",
            model: "gemini-3.1-flash-lite",
            apiKey: DUMMY_KEY,
            budget,
            fetchImpl: async () => {
              fetchCalls += 1;
              throw new Error(`unexpected redirect with ${DUMMY_KEY}`);
            },
          }),
        (err) => {
          assert.equal(err.message, "Gemini API request failed");
          assert.ok(!err.message.includes(DUMMY_KEY));
          return true;
        }
      );
      assert.equal(fetchCalls, 1);
      assert.equal(reservations.length, 1);
      assert.equal(reservations[0].settled, false);
    }

    // Budget reserve failure prevents fetch
    {
      const { budget } = createBudgetTracker({ failOnCall: 1 });
      let fetchCalls = 0;
      await assert.rejects(
        () =>
          askGemini({
            cwd: tmpDir,
            prompt: "over budget",
            model: "gemini-3.1-flash-lite",
            apiKey: DUMMY_KEY,
            budget,
            fetchImpl: async () => {
              fetchCalls += 1;
              return makeJsonResponse({});
            },
          }),
        /Budget exceeded/
      );
      assert.equal(fetchCalls, 0);
    }
  });

  it("enforces max 6 tool calls per step", async () => {
    const { budget } = createBudgetTracker();
    const seenRequests = [];

    const eightCalls = Array.from({ length: 8 }, (_, idx) => ({
      functionCall: {
        id: `c-${idx + 1}`,
        name: "list_files",
        args: {},
      },
    }));

    let turn = 0;
    const result = await askGemini({
      cwd: tmpDir,
      prompt: "many tools",
      model: "gemini-3.1-flash-lite",
      apiKey: DUMMY_KEY,
      budget,
      fetchImpl: async (_url, init) => {
        seenRequests.push(JSON.parse(init.body));
        turn += 1;
        if (turn === 1) {
          return makeJsonResponse({
            candidates: [{ content: { role: "model", parts: eightCalls } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
          });
        }
        return makeJsonResponse({
          candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
        });
      },
    });

    assert.equal(result.text, "ok");
    const toolResponses = seenRequests[1].contents[2].parts;
    assert.equal(toolResponses.length, 8);
    for (let i = 0; i < 6; i++) {
      assert.equal(toolResponses[i].functionResponse.id, `c-${i + 1}`);
      assert.equal(toolResponses[i].functionResponse.response.error, undefined);
    }
    for (let i = 6; i < 8; i++) {
      assert.equal(toolResponses[i].functionResponse.id, `c-${i + 1}`);
      assert.match(
        toolResponses[i].functionResponse.response.error,
        /max 6 tool calls per step/
      );
    }
  });

  // A model that keeps asking for tools on every step, then answers after `answerAfter` of them (never by default).
  function toolLooper({ answerAfter = Infinity } = {}) {
    const payloads = [];
    const fetchImpl = async (_url, init) => {
      const payload = JSON.parse(init.body);
      payloads.push(payload);
      const part = payloads.length > answerAfter
        ? { text: "answer" }
        : { functionCall: { id: `step-${payloads.length}`, name: "list_files", args: {} } };
      return makeJsonResponse({
        candidates: [{ content: { role: "model", parts: [part] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      });
    };
    return { payloads, fetchImpl };
  }

  it("has no step limit: keeps reading with tools on until the model answers", async () => {
    const { budget, reservations } = createBudgetTracker();
    const { payloads, fetchImpl } = toolLooper({ answerAfter: 120 });

    const result = await askGemini({
      cwd: tmpDir, prompt: "big review", model: "gemini-3.1-flash-lite", apiKey: DUMMY_KEY, budget, fetchImpl,
    });

    assert.equal(result.text, "answer");
    assert.equal(payloads.length, 121);
    assert.equal(reservations.length, 121);
    for (const payload of payloads) {
      assert.equal(payload.toolConfig, undefined);
      assert.ok(payload.tools?.length);
    }
  });

  it("stops a model that never answers when the caller's signal aborts", async () => {
    const { budget, reservations } = createBudgetTracker();
    const controller = new AbortController();
    const { payloads, fetchImpl } = toolLooper();

    await assert.rejects(
      () =>
        askGemini({
          cwd: tmpDir, prompt: "loop forever", model: "gemini-3.1-flash-lite", apiKey: DUMMY_KEY, budget,
          signal: controller.signal,
          fetchImpl: async (url, init) => {
            if (payloads.length === 59) controller.abort();
            return fetchImpl(url, init);
          },
        }),
      (err) => err.name === "AbortError"
    );
    assert.equal(payloads.length, 60);
    assert.equal(reservations.length, 60);
  });

  it("stops a model that never answers when the monthly budget runs out", async () => {
    const { payloads, fetchImpl } = toolLooper();
    let left = 70;
    const budget = {
      reserve() {
        if (left === 0) throw new Error("Monthly Gemini budget cap exceeded");
        left -= 1;
        return () => {};
      },
    };

    await assert.rejects(
      () =>
        askGemini({
          cwd: tmpDir, prompt: "loop forever", model: "gemini-3.1-flash-lite", apiKey: DUMMY_KEY, budget, fetchImpl,
        }),
      /budget cap exceeded/
    );
    assert.equal(payloads.length, 70);
  });

  it("respects AbortSignal before reserving budget or fetching", async () => {
    const { budget, reservations } = createBudgetTracker();
    const controller = new AbortController();
    controller.abort();

    let fetchCalls = 0;
    await assert.rejects(
      () =>
        askGemini({
          cwd: tmpDir,
          prompt: "cancelled",
          model: "gemini-3.1-flash-lite",
          signal: controller.signal,
          apiKey: DUMMY_KEY,
          budget,
          fetchImpl: async () => {
            fetchCalls += 1;
            return makeJsonResponse({});
          },
        }),
      (err) => err.name === "AbortError"
    );

    assert.equal(reservations.length, 0);
    assert.equal(fetchCalls, 0);
  });

  it("reports each tool call to onStep with running then done or failed, and keeps going if it throws", async () => {
    const { budget } = createBudgetTracker();
    const steps = [];
    const responses = [
      makeJsonResponse({
        candidates: [{
          content: {
            role: "model",
            parts: [
              { functionCall: { id: "c1", name: "list_files", args: {} } },
              { functionCall: { id: "c2", name: "read_file", args: { path: "alpha.txt", startLine: 1, endLine: 1 } } },
              { functionCall: { id: "c3", name: "not_a_tool", args: { x: 1 } } },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
      makeJsonResponse({
        candidates: [{ content: { role: "model", parts: [{ text: "done step testing" }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 5 },
      }),
    ];
    const result = await askGemini({
      cwd: tmpDir,
      prompt: "inspect files",
      model: "gemini-3.1-flash-lite",
      apiKey: DUMMY_KEY,
      budget,
      fetchImpl: async () => responses.shift(),
      onStep(step) { steps.push(step); },
    });
    assert.equal(result.text, "done step testing");
    assert.deepEqual(steps.map((step) => [step.name, step.state]), [
      ["list_files", "running"], ["list_files", "done"],
      ["read_file", "running"], ["read_file", "done"],
      ["not_a_tool", "running"], ["not_a_tool", "failed"],
    ]);
    assert.deepEqual(steps[0].args, {});
    assert.deepEqual(steps[2].args, { path: "alpha.txt", startLine: 1, endLine: 1 });
    assert.equal(steps[5].detail, "Unknown tool");
    assert.equal(typeof steps[1].detail, "string");
    assert.ok(steps[1].detail.length > 0);

    // A callback that throws must never change the answer or the tool results sent to the model.
    const { budget: secondBudget, reservations } = createBudgetTracker();
    const seen = [];
    const throwing = await askGemini({
      cwd: tmpDir,
      prompt: "still works",
      model: "gemini-3.1-flash-lite",
      apiKey: DUMMY_KEY,
      budget: secondBudget,
      fetchImpl: async (_url, init) => {
        seen.push(JSON.parse(init.body));
        return makeJsonResponse({
          candidates: [{ content: { role: "model", parts: [{ text: "answer" }] } }],
        });
      },
      onStep() { throw new Error("hook failure"); },
    });
    assert.equal(throwing.text, "answer");
    assert.equal(reservations.length, 1);
    assert.equal(seen.length, 1);

    await assert.rejects(
      () => askGemini({
        cwd: tmpDir, prompt: "bad hook", model: "gemini-3.1-flash-lite", apiKey: DUMMY_KEY,
        budget: createBudgetTracker().budget, onStep: "not a function",
      }),
      /Invalid onStep/,
    );
  });
});
