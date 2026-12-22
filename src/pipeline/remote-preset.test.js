import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { fetchPresetText } from "./remote-preset.js";
import { MAX_PORTABLE_PRESET_BYTES } from "./portable.js";
import * as pipeline from "./index.js";

const encoder = new TextEncoder();
const TOKEN = "SECRET-TOKEN-4f8a2b";

function streamResponse(chunks, { status = 200, headers = {} } = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, { status, headers });
}

function textResponse(text, options = {}) {
  return streamResponse([text], options);
}

function redirectResponse(location, status = 302) {
  return new Response(null, { status, headers: location === undefined ? {} : { location } });
}

function endlessResponse() {
  let sent = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode("{"));
        return;
      }
      return new Promise(() => {});
    },
  });
  return new Response(stream, { status: 200 });
}

function failingStreamResponse() {
  let sent = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode("{"));
        return;
      }
      throw new Error("connection reset");
    },
  });
  return new Response(stream, { status: 200 });
}

test("exports fetchPresetText through the pipeline index", () => {
  assert.equal(pipeline.fetchPresetText, fetchPresetText);
});

test("fetches https text with a strict request: manual redirects, agent-hub user agent, no cookies", async () => {
  const calls = [];
  const text = `{"version":1,"preset":"low","overrides":{}}`;
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return textResponse(text);
  };
  const result = await fetchPresetText(`https://example.com/preset.json?token=${TOKEN}`, { fetch });
  assert.equal(result, text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://example.com/preset.json?token=${TOKEN}`);
  const init = calls[0].init;
  assert.equal(init.redirect, "manual");
  assert.equal(init.credentials, undefined);
  assert.equal(init.signal instanceof AbortSignal, true);
  const headerNames = Object.keys(init.headers).map((name) => name.toLowerCase());
  assert.deepEqual(headerNames, ["user-agent"]);
  const agentHeader = Object.entries(init.headers).find(([name]) => name.toLowerCase() === "user-agent");
  assert.equal(agentHeader[1], "agent-hub");
  assert.equal(headerNames.includes("authorization"), false);
  assert.equal(headerNames.includes("cookie"), false);
});

test("decodes strict UTF-8, accepts a BOM and keeps split multi-byte characters", async () => {
  const json = `{"version":1,"preset":"low","overrides":{}}`;
  const bomText = `\uFEFF${json}`;
  const withBom = await fetchPresetText("https://example.com/bom.json", {
    fetch: async () => streamResponse([new Uint8Array([0xef, 0xbb, 0xbf]), encoder.encode(json)]),
  });
  assert.equal(withBom, json);
  assert.equal(withBom.startsWith("\uFEFF"), false);

  const split = await fetchPresetText("https://example.com/split.json", {
    fetch: async () => streamResponse([new Uint8Array([0x7b, 0x22, 0xc3]), new Uint8Array([0xa9, 0x22, 0x3a, 0x31, 0x7d])]),
  });
  assert.equal(split, '{"é":1}');

  for (const bytes of [
    new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]),
    new Uint8Array([0x7b, 0xe2, 0x82]),
  ]) {
    await assert.rejects(
      () => fetchPresetText(`https://example.com/bad.json?token=${TOKEN}`, {
        fetch: async () => streamResponse([bytes]),
      }),
      (error) => {
        assert.match(error.message, /example\.com/);
        assert.match(error.message, /UTF-8/);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  }
  assert.equal(bomText.startsWith("\uFEFF"), true);
});

test("refuses every non-https scheme, userinfo, overlong addresses and http links", async () => {
  let fetchCalls = 0;
  const fetch = async () => {
    fetchCalls += 1;
    return textResponse("{}");
  };
  const cases = [
    [`http://example.com/preset.json?token=${TOKEN}`, /https/i],
    [`ftp://example.com/preset.json?token=${TOKEN}`, /https/i],
    ["file:///tmp/preset.json", /https/i],
    ["data:application/json,{}", /https/i],
    ["javascript:alert(1)", /https/i],
    ["blob:https://example.com/preset.json", /https/i],
    ["ws://example.com/preset.json", /https/i],
    ["wss://example.com/preset.json", /https/i],
    [`https://user:${TOKEN}@example.com/preset.json?token=${TOKEN}`, /user name or password/i],
    [`https://user@example.com/preset.json?token=${TOKEN}`, /user name or password/i],
    [`https://:${TOKEN}@example.com/preset.json`, /user name or password/i],
    [`https://example.com/${"a".repeat(2000)}?token=${TOKEN}`, /too long/i],
    ["not a url", /not a valid address/i],
    ["", /not a valid address/i],
  ];
  for (const [address, pattern] of cases) {
    await assert.rejects(
      () => fetchPresetText(address, { fetch }),
      (error) => {
        assert.match(error.message, pattern, address);
        assert.equal(error.message.includes(TOKEN), false, address);
        return true;
      },
    );
  }
  assert.equal(fetchCalls, 0);

  const base = "https://example.com/";
  const tail = `?token=${TOKEN}`;
  const exact = `${base}${"a".repeat(2000 - base.length - tail.length)}${tail}`;
  assert.equal(exact.length, 2000);
  assert.equal(await fetchPresetText(exact, { fetch }), "{}");
  assert.equal(fetchCalls, 1);
  const over = `${exact}b`;
  assert.equal(over.length, 2001);
  await assert.rejects(
    () => fetchPresetText(over, { fetch }),
    (error) => {
      assert.match(error.message, /too long/i);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  assert.equal(fetchCalls, 1);
});

test("refuses localhost and private literal names and addresses before fetching", async () => {
  let fetchCalls = 0;
  const fetch = async () => {
    fetchCalls += 1;
    return textResponse("{}");
  };
  const blocked = [
    "https://localhost/preset.json",
    "https://sub.localhost/preset.json",
    "https://printer.local/preset.json",
    "https://LOCALHOST./preset.json",
    "https://127.0.0.1/preset.json",
    "https://127.1.2.3/preset.json",
    "https://10.0.0.1/preset.json",
    "https://172.16.0.1/preset.json",
    "https://172.31.255.255/preset.json",
    "https://192.168.1.1/preset.json",
    "https://192.168.255.255/preset.json",
    "https://169.254.169.254/preset.json",
    "https://169.254.255.255/preset.json",
    "https://0.0.0.0/preset.json",
    "https://0.255.255.255/preset.json",
    "https://10.255.255.255/preset.json",
    "https://100.64.0.1/preset.json",
    "https://100.127.255.255/preset.json",
    "https://127.255.255.255/preset.json",
    "https://[::1]/preset.json",
    "https://[::]/preset.json",
    "https://[fc00::1]/preset.json",
    "https://[fd12:3456:789a::1]/preset.json",
    "https://[fe80::1]/preset.json",
    "https://[febf::1]/preset.json",
    "https://local/preset.json",
    "https://localhost../preset.json",
    "https://[::ffff:127.0.0.1]/preset.json",
    "https://[::ffff:10.0.0.1]/preset.json",
    "https://[::ffff:7f00:1]/preset.json",
    "https://2130706433/preset.json",
    "https://0x7f000001/preset.json",
    "https://0177.0.0.1/preset.json",
    `https://localhost/preset.json?token=${TOKEN}`,
  ];
  for (const address of blocked) {
    await assert.rejects(
      () => fetchPresetText(address, { fetch }),
      (error) => {
        assert.match(error.message, /private network|this computer|https/i, address);
        assert.equal(error.message.includes(TOKEN), false, address);
        return true;
      },
    );
  }
  assert.equal(fetchCalls, 0);

  const allowed = [
    "https://example.com/preset.json",
    "https://raw.githubusercontent.com/owner/repo/main/preset.json",
    "https://172.15.255.255/preset.json",
    "https://172.32.0.1/preset.json",
    "https://100.63.255.255/preset.json",
    "https://100.128.0.0/preset.json",
    "https://8.8.8.8/preset.json",
    "https://[2001:4860:4860::8888]/preset.json",
    "https://[fec0::1]/preset.json",
    "https://sub.local.example.com/preset.json",
    "https://localhost.example.com/preset.json",
    "https://example.com:8443/preset.json",
  ];
  for (const address of allowed) {
    assert.equal(await fetchPresetText(address, { fetch }), "{}", address);
  }
  assert.equal(fetchCalls, allowed.length);
});

test("follows at most three redirects and checks every new address with the same rules", async () => {
  const chainCalls = [];
  const chainFetch = async (url) => {
    chainCalls.push(new URL(url).pathname);
    const step = chainCalls.length - 1;
    if (step < 3) return redirectResponse(`/step-${step + 1}`);
    return textResponse('{"version":1,"preset":"low","overrides":{}}');
  };
  const result = await fetchPresetText("https://example.com/step-0", { fetch: chainFetch });
  assert.equal(JSON.parse(result).preset, "low");
  assert.deepEqual(chainCalls, ["/step-0", "/step-1", "/step-2", "/step-3"]);

  const tooManyCalls = [];
  const tooManyFetch = async (url) => {
    tooManyCalls.push(new URL(url).pathname);
    if (tooManyCalls.length > 8) throw new Error("redirect loop guard");
    return redirectResponse(`/step-${tooManyCalls.length}`);
  };
  await assert.rejects(
    () => fetchPresetText(`https://example.com/too-many?token=${TOKEN}`, { fetch: tooManyFetch }),
    (error) => {
      assert.match(error.message, /Too many redirects/i);
      assert.match(error.message, /example\.com/);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  assert.equal(tooManyCalls.length, 4);

  for (const [location, pattern] of [
    [`https://127.0.0.1/raw.json?token=${TOKEN}`, /private network|this computer/i],
    [`https://localhost/raw.json?token=${TOKEN}`, /private network|this computer/i],
    [`http://example.com/raw.json?token=${TOKEN}`, /https/i],
    [`ftp://example.com/raw.json?token=${TOKEN}`, /https/i],
    ["data:application/json,{}", /https/i],
    [`https://[fe80::1]/raw.json?token=${TOKEN}`, /private network|this computer/i],
    [`//localhost/raw.json?token=${TOKEN}`, /private network|this computer/i],
    [`https://user:${TOKEN}@example.com/raw.json?token=${TOKEN}`, /user name or password/i],
    [`https://user@example.com/raw.json?token=${TOKEN}`, /user name or password/i],
    [`https://example.com/${"b".repeat(2000)}?token=${TOKEN}`, /too long/i],
  ]) {
    let calls = 0;
    await assert.rejects(
      () => fetchPresetText(`https://example.com/start?token=${TOKEN}`, {
        fetch: async () => {
          calls += 1;
          return redirectResponse(location);
        },
      }),
      (error) => {
        assert.match(error.message, pattern, location);
        assert.equal(error.message.includes(TOKEN), false, location);
        return true;
      },
    );
    assert.equal(calls, 1);
  }

  // Relative redirects keep the current host and fail safely when missing or malformed.
  let relativeCalls = 0;
  const relative = await fetchPresetText("https://example.com/start", {
    fetch: async (url) => {
      relativeCalls += 1;
      if (url.endsWith("/start")) return redirectResponse("/raw.json");
      return textResponse("{}");
    },
  });
  assert.equal(relative, "{}");
  assert.equal(relativeCalls, 2);

  for (const status of [301, 302, 303, 307, 308]) {
    let calls = 0;
    const value = await fetchPresetText("https://example.com/start", {
      fetch: async (url) => {
        calls += 1;
        return url.endsWith("/start") ? redirectResponse("/raw.json", status) : textResponse("{}");
      },
    });
    assert.equal(value, "{}", String(status));
    assert.equal(calls, 2, String(status));
  }

  for (const response of [redirectResponse(undefined), redirectResponse("http://[::1")]) {
    await assert.rejects(
      () => fetchPresetText("https://example.com/start", { fetch: async () => response }),
      (error) => {
        assert.match(error.message, /^Preset host example\.com answered with status 302; expected 200\.$|^Preset link is not a valid address\.$/);
        return true;
      },
    );
  }

  await assert.rejects(
    () => fetchPresetText("https://example.com/start", {
      fetch: async () => redirectResponse(`/${"c".repeat(2500)}?token=${TOKEN}`),
    }),
    (error) => {
      assert.match(error.message, /too long/i);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
});

test("rejects wrong statuses, HTML bodies and oversized bodies with host-only messages", async () => {
  for (const status of [201, 204, 404, 500]) {
    await assert.rejects(
      () => fetchPresetText(`https://example.com/preset.json?token=${TOKEN}`, {
        fetch: async () => (status === 204 ? new Response(null, { status }) : textResponse("{}", { status })),
      }),
      (error) => {
        assert.match(error.message, new RegExp(`status ${status}; expected 200`));
        assert.match(error.message, /example\.com/);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  }

  for (const html of [
    "<!DOCTYPE html><html><body>preset page</body></html>",
    "  \n <html><body>GitHub blob page</body></html>",
    "\uFEFF<script>alert(1)</script>",
  ]) {
    await assert.rejects(
      () => fetchPresetText(`https://github.com/owner/repo/blob/main/preset.json?token=${TOKEN}`, {
        fetch: async () => textResponse(html),
      }),
      (error) => {
        assert.match(error.message, /HTML page/i);
        assert.match(error.message, /raw file/i);
        assert.match(error.message, /github\.com/);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  }

  // JSON that merely contains '<' is not treated as HTML.
  const jsonWithMarkup = JSON.stringify({ version: 1, preset: null, overrides: {}, note: "<tag>" });
  assert.equal(
    await fetchPresetText("https://example.com/preset.json", { fetch: async () => textResponse(jsonWithMarkup) }),
    jsonWithMarkup,
  );

  const tooLarge = "x".repeat(MAX_PORTABLE_PRESET_BYTES + 1);
  await assert.rejects(
    () => fetchPresetText(`https://example.com/big.json?token=${TOKEN}`, {
      fetch: async () => textResponse(tooLarge, { headers: { "content-length": "10" } }),
    }),
    (error) => {
      assert.match(error.message, /too large/i);
      assert.match(error.message, new RegExp(String(MAX_PORTABLE_PRESET_BYTES)));
      assert.match(error.message, /example\.com/);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );

  const exact = "x".repeat(MAX_PORTABLE_PRESET_BYTES);
  assert.equal(
    await fetchPresetText("https://example.com/exact.json", {
      fetch: async () => streamResponse([exact.slice(0, 1000), exact.slice(1000)]),
    }),
    exact,
  );
});

test("enforces one deadline for endless bodies and stalled requests", { timeout: 5000 }, async () => {
  const started = performance.now();
  await assert.rejects(
    () => fetchPresetText(`https://example.com/endless.json?token=${TOKEN}`, {
      timeoutMs: 40,
      fetch: async () => endlessResponse(),
    }),
    (error) => {
      assert.match(error.message, /timed out after 40 ms/i);
      assert.match(error.message, /example\.com/);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  assert.ok(performance.now() - started < 2000, "the endless body must be abandoned at the deadline");

  await assert.rejects(
    () => fetchPresetText("https://example.com/stalled.json", {
      timeoutMs: 30,
      fetch: () => new Promise(() => {}),
    }),
    /timed out after 30 ms/i,
  );

  // The single deadline also covers redirects plus the body read.
  let requests = 0;
  await assert.rejects(
    () => fetchPresetText("https://example.com/slow.json", {
      timeoutMs: 60,
      fetch: async () => {
        requests += 1;
        if (requests === 1) {
          await new Promise((resolve) => setTimeout(resolve, 35));
          return redirectResponse("/slow-body.json");
        }
        return endlessResponse();
      },
    }),
    /timed out after 60 ms/i,
  );
});

test("wraps network and stream failures without leaking the address or query string", async () => {
  await assert.rejects(
    () => fetchPresetText(`https://example.com/preset.json?token=${TOKEN}`, {
      fetch: async () => {
        throw new Error(`boom https://example.com/preset.json?token=${TOKEN}`);
      },
    }),
    (error) => {
      assert.match(error.message, /Could not fetch preset from example\.com/i);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );

  await assert.rejects(
    () => fetchPresetText(`https://example.com/preset.json?token=${TOKEN}`, {
      fetch: async () => failingStreamResponse(),
    }),
    (error) => {
      assert.match(error.message, /Could not fetch preset from example\.com/i);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
});

test("rejects non-redirect statuses even when a Location header is present", async () => {
  for (const status of [201, 204, 300, 304, 404, 500]) {
    const calls = [];
    await assert.rejects(
      () => fetchPresetText(`https://example.com/preset.json?token=${TOKEN}`, {
        fetch: async (url) => {
          calls.push(url);
          return new Response(null, { status, headers: { location: "https://example.com/other.json" } });
        },
      }),
      (error) => {
        assert.match(error.message, new RegExp(`status ${status}; expected 200`));
        assert.match(error.message, /example\.com/);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
    assert.equal(calls.length, 1, String(status));
  }
});

test("follows redirects to another public https host and names only the final host in errors", async () => {
  const text = '{"version":1,"preset":"low","overrides":{}}';
  const seen = [];
  const result = await fetchPresetText(`https://start.example/one?token=${TOKEN}`, {
    fetch: async (url, init) => {
      seen.push({ url, signal: init.signal });
      if (seen.length === 1) return redirectResponse(`https://raw.example/two?token=${TOKEN}`);
      return textResponse(text);
    },
  });
  assert.equal(result, text);
  assert.deepEqual(seen.map((call) => new URL(call.url).hostname), ["start.example", "raw.example"]);
  assert.equal(
    seen.every((call) => call.signal instanceof AbortSignal && call.signal.aborted === true),
    true,
    "the request signal must be aborted after success",
  );

  let statusCalls = 0;
  await assert.rejects(
    () => fetchPresetText(`https://start.example/one?token=${TOKEN}`, {
      fetch: async (url) => {
        statusCalls += 1;
        if (statusCalls === 1) return redirectResponse(`https://raw.example/two?token=${TOKEN}`);
        return textResponse("missing", { status: 404 });
      },
    }),
    (error) => {
      assert.equal(error.message, "Preset host raw.example answered with status 404; expected 200.");
      assert.equal(error.message.includes("start.example"), false);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );

  let networkCalls = 0;
  let networkSignal;
  await assert.rejects(
    () => fetchPresetText(`https://start.example/one?token=${TOKEN}`, {
      fetch: async (url, init) => {
        networkCalls += 1;
        if (networkCalls === 1) return redirectResponse(`https://raw.example/two?token=${TOKEN}`);
        networkSignal = init.signal;
        throw new Error(`connection failed for ${url}?token=${TOKEN}`);
      },
    }),
    (error) => {
      assert.equal(error.message, "Could not fetch preset from raw.example: the connection failed.");
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
  assert.equal(networkSignal.aborted, true, "the request signal must be aborted after an error");
});

test("awaits cancelling a redirect body and wraps cancellation failures", async () => {
  const calls = [];
  let releaseCancel;
  const cancelGate = new Promise((resolve) => {
    releaseCancel = resolve;
  });
  let cancelCalled = false;
  const pending = fetchPresetText("https://example.com/start", {
    fetch: async (url) => {
      calls.push(url);
      if (calls.length === 1) {
        return {
          status: 302,
          headers: { get: (name) => (name.toLowerCase() === "location" ? "/next" : null) },
          body: {
            cancel() {
              cancelCalled = true;
              return cancelGate;
            },
          },
        };
      }
      return textResponse("{}");
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelCalled, true, "the redirect body must be cancelled");
  assert.equal(calls.length, 1, "the next request must wait for the body cancel");
  releaseCancel();
  assert.equal(await pending, "{}");
  assert.equal(calls.length, 2);

  let cancelCalls = 0;
  await assert.rejects(
    () => fetchPresetText(`https://example.com/start?token=${TOKEN}`, {
      fetch: async (url) => {
        cancelCalls += 1;
        if (cancelCalls === 1) {
          return {
            status: 302,
            headers: { get: () => "/next" },
            body: {
              async cancel() {
                throw new Error(`cancel failed for ${url}?token=${TOKEN}`);
              },
            },
          };
        }
        return textResponse("{}");
      },
    }),
    (error) => {
      assert.equal(error.message, "Could not fetch preset from example.com: the connection failed.");
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
});

test("clears the fetch deadline timer after a successful response", async (t) => {
  const created = [];
  const cleared = new Set();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });
  globalThis.setTimeout = (callback, delayMs, ...args) => {
    const handle = { callback, delayMs, args };
    created.push(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    cleared.add(handle);
  };
  const result = await fetchPresetText("https://example.com/small.json", {
    timeoutMs: 60_000,
    fetch: async () => textResponse("{}"),
  });
  assert.equal(result, "{}");
  assert.equal(created.length, 1, "the fetcher must create one deadline timer");
  assert.equal(created[0].delayMs, 60_000);
  assert.equal(cleared.has(created[0]), true, "the deadline timer must be cleared after success");
  const defaultResult = await fetchPresetText("https://example.com/default.json", {
    fetch: async () => textResponse("{}"),
  });
  assert.equal(defaultResult, "{}");
  assert.equal(created.length, 2);
  assert.equal(created[1].delayMs, 15_000, "the default timeout is 15 seconds");
  assert.equal(cleared.has(created[1]), true);
});
