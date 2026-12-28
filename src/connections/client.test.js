import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { ConnectionError, sendRequest } from "./client.js";
import { damageText, forRounds } from "../../dev/generated-input.js";

const encoder = new TextEncoder();

function headerOf(init, name) {
  const lower = name.toLowerCase();
  const entry = Object.entries(init.headers ?? {}).find(([key]) => key.toLowerCase() === lower);
  return entry?.[1];
}

function fakeFetch(answer) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (typeof answer === "function") return answer(url, init, calls.length);
    return answer;
  };
  fn.calls = calls;
  return fn;
}

function textResponse(text, { status = 200, contentType = "text/plain; charset=utf-8", headers = {} } = {}) {
  return new Response(text, { status, headers: { "content-type": contentType, ...headers } });
}

function jsonResponse(value, status = 200) {
  return textResponse(JSON.stringify(value), { status, contentType: "application/json" });
}

function streamResponse(chunks, { status = 200, headers = {} } = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
  return new Response(stream, { status, headers });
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

function requestConnection(overrides = {}) {
  return {
    name: "comfy",
    url: "http://127.0.0.1:8188/api",
    allow: ["GET /**", "HEAD /**", "POST /**", "PUT /**", "PATCH /**", "DELETE /**"],
    ...overrides,
  };
}

test("sends a GET with query, static and secret headers, and returns the answer", async () => {
  const fetch = fakeFetch(() => jsonResponse({ ok: true }));
  const connection = {
    name: "comfy",
    url: "http://127.0.0.1:8188/api",
    headers: { "X-Client": "agent-hub" },
    secretHeaders: { Authorization: { env: "COMFY_KEY", prefix: "Bearer " } },
    allow: ["GET /system_stats"],
    timeoutSec: 5,
  };
  const answer = await sendRequest(connection, {
    method: "GET",
    path: "/system_stats",
    query: { q: "a b", n: 2, flag: false },
  }, { env: { COMFY_KEY: "SECRET-TOKEN-123" }, fetch });
  assert.equal(answer.status, 200);
  assert.match(answer.contentType, /application\/json/);
  assert.equal(answer.text, '{"ok":true}');
  assert.equal(answer.truncated, false);
  assert.equal(fetch.calls.length, 1);
  const sent = new URL(fetch.calls[0].url);
  assert.equal(sent.origin, "http://127.0.0.1:8188");
  assert.equal(sent.pathname, "/api/system_stats");
  assert.equal(sent.searchParams.get("q"), "a b");
  assert.equal(sent.searchParams.get("n"), "2");
  assert.equal(sent.searchParams.get("flag"), "false");
  const init = fetch.calls[0].init;
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "manual");
  assert.equal(init.signal instanceof AbortSignal, true);
  assert.equal(headerOf(init, "user-agent"), "agent-hub");
  assert.equal(headerOf(init, "x-client"), "agent-hub");
  assert.equal(headerOf(init, "authorization"), "Bearer SECRET-TOKEN-123");
  assert.equal(Object.hasOwn(init, "body"), false);
});

test("resolves paths below the connection base path and checks the finished URL", async () => {
  const cases = [
    ["http://127.0.0.1:8188/api/v1/", "/", "/api/v1"],
    ["http://127.0.0.1:8188/api/v1/", "/items/1", "/api/v1/items/1"],
    ["http://127.0.0.1:8188", "/", "/"],
    ["http://127.0.0.1:8188", "/x", "/x"],
    ["http://127.0.0.1:8188/api", "/file.json", "/api/file.json"],
    ["http://127.0.0.1:8188/api", "/a/%20b", "/api/a/%20b"],
    ["http://127.0.0.1:8188/api", "/é", "/api/%C3%A9"],
  ];
  for (const [url, path, expected] of cases) {
    const fetch = fakeFetch(() => textResponse("ok"));
    const answer = await sendRequest(
      { name: "app", url, allow: ["GET /**"] },
      { method: "GET", path },
      { fetch, env: {} },
    );
    assert.equal(answer.status, 200);
    const sent = new URL(fetch.calls[0].url);
    assert.equal(sent.origin, "http://127.0.0.1:8188", `${url} ${path}`);
    assert.equal(sent.pathname, expected, `${url} ${path}`);
    assert.equal(sent.username, "");
    assert.equal(sent.password, "");
  }
});

test("allow list defaults to GET and HEAD; an explicit list is the whole rule", async () => {
  const allowed = async (allow, method, path) => {
    const fetch = fakeFetch(() => textResponse("ok"));
    const connection = { name: "app", url: "http://127.0.0.1:8188", ...(allow === undefined ? {} : { allow }) };
    try {
      await sendRequest(connection, { method, path }, { fetch, env: {} });
      assert.equal(fetch.calls.length, 1);
      return true;
    } catch (error) {
      assert.equal(error instanceof ConnectionError, true);
      assert.equal(error.code, "not_allowed");
      assert.equal(fetch.calls.length, 0);
      return false;
    }
  };
  assert.equal(await allowed(undefined, "GET", "/anything"), true);
  assert.equal(await allowed(undefined, "HEAD", "/deep/path"), true);
  assert.equal(await allowed(undefined, "get", "/anything"), true);
  assert.equal(await allowed(undefined, "POST", "/anything"), false);
  assert.equal(await allowed(undefined, "DELETE", "/anything"), false);
  assert.equal(await allowed([], "GET", "/"), false);
  assert.equal(await allowed([], "HEAD", "/"), false);

  // Wildcards at their edges.
  assert.equal(await allowed(["GET /history/*"], "GET", "/history/1"), true);
  assert.equal(await allowed(["GET /history/*"], "GET", "/history/1/2"), false);
  assert.equal(await allowed(["GET /history/*"], "GET", "/history"), false);
  assert.equal(await allowed(["GET /history/*"], "GET", "/history/"), false);
  assert.equal(await allowed(["GET /history/*"], "GET", "/history/1/"), true);
  assert.equal(await allowed(["GET /a/**"], "GET", "/a"), true);
  assert.equal(await allowed(["GET /a/**"], "GET", "/a/"), true);
  assert.equal(await allowed(["GET /a/**"], "GET", "/a/b"), true);
  assert.equal(await allowed(["GET /a/**"], "GET", "/a/b/c"), true);
  assert.equal(await allowed(["GET /a/**"], "GET", "/ab"), false);
  assert.equal(await allowed(["GET /a/**"], "GET", "/a2/b"), false);
  assert.equal(await allowed(["GET /**"], "GET", "/"), true);
  assert.equal(await allowed(["GET /**"], "GET", "/anything/at/all"), true);
  assert.equal(await allowed(["GET /**"], "POST", "/anything"), false);
  assert.equal(await allowed(["GET /*"], "GET", "/x"), true);
  assert.equal(await allowed(["GET /*"], "GET", "/"), false);
  assert.equal(await allowed(["GET /*"], "GET", "/x/y"), false);
  assert.equal(await allowed(["GET /x/*/z"], "GET", "/x/y/z"), true);
  assert.equal(await allowed(["GET /x/*/z"], "GET", "/x/z"), false);
  assert.equal(await allowed(["GET /x/*/z"], "GET", "/x/y/w/z"), false);
  assert.equal(await allowed(["GET /a/*/**"], "GET", "/a/x"), true);
  assert.equal(await allowed(["GET /a/*/**"], "GET", "/a/x/y"), true);
  assert.equal(await allowed(["GET /a/*/**"], "GET", "/a/x/"), true);
  assert.equal(await allowed(["GET /a/*/**"], "GET", "/a"), false);
  assert.equal(await allowed(["GET /a/*/**"], "GET", "/a/"), false);
  assert.equal(await allowed(["GET /a/*/**"], "GET", "/ab/x"), false);
  assert.equal(await allowed(["POST /prompt"], "POST", "/prompt"), true);
  assert.equal(await allowed(["POST /prompt"], "POST", "/prompt/"), true);
  assert.equal(await allowed(["POST /prompt"], "POST", "/prompt/x"), false);
  assert.equal(await allowed(["POST /prompt"], "GET", "/prompt"), false);
});

test("refuses every path attack against the base path and the allow list before fetching", async () => {
  const fetch = fakeFetch(() => textResponse("ok"));
  const connection = requestConnection();
  const attacks = [
    "http://evil.example/x",
    "https://evil.example/x",
    "//evil.example/x",
    "/../secret",
    "/a/../../secret",
    "/%2e%2e/secret",
    "/%2E%2E/secret",
    "/%252e%252e/secret",
    "/a%252Fsecret",
    "/a%25252fsecret",
    "/a%255csecret",
    "/a%2f..%2fsecret",
    "/a%2Fb",
    "/a%5cb",
    "/a\\b",
    "/a//b",
    "/a/\u0000b",
    "/a/\r\nb",
    "/a b",
    "/./x",
    "/a/.",
    "/.%2e/x",
    "/%2e/x",
    "/%5c",
    "/%00",
    "/%zz",
    "/a?x=1",
    "/a#frag",
    "",
    "relative",
    "api/x",
    "\\\\evil\\share",
    "/a/%2e%2e",
    "/%c0%ae",
    "/a/%E0%A4%A",
    null,
    123,
  ];
  for (const path of attacks) {
    await assert.rejects(
      () => sendRequest(connection, { method: "GET", path }, { fetch, env: {} }),
      (error) => {
        assert.equal(error instanceof ConnectionError, true, String(path));
        assert.equal(error.code, "not_allowed", String(path));
        assert.match(error.message, /comfy/);
        assert.match(error.message, /127\.0\.0\.1:8188/);
        assert.equal(error.message.includes("/secret"), false, String(path));
        return true;
      },
    );
  }
  assert.equal(fetch.calls.length, 0);
  // Ordinary dots inside a segment are fine.
  const answer = await sendRequest(connection, { method: "GET", path: "/file.json" }, { fetch, env: {} });
  assert.equal(answer.status, 200);
  assert.equal(new URL(fetch.calls[0].url).pathname, "/api/file.json");
});

test("refuses methods not in the allow-list set and invalid request parts", async () => {
  const fetch = fakeFetch(() => textResponse("ok"));
  const connection = requestConnection();
  for (const method of ["CONNECT", "TRACE", "OPTIONS", "GET\n", "", 1]) {
    await assert.rejects(
      () => sendRequest(connection, { method, path: "/x" }, { fetch, env: {} }),
      (error) => error instanceof ConnectionError && error.code === "not_allowed",
      String(method),
    );
  }
  for (const query of [null, [], "x", { a: null }, { a: [] }, { a: {} }, { a: Number.NaN }, { a: Number.POSITIVE_INFINITY }]) {
    await assert.rejects(
      () => sendRequest(connection, { method: "GET", path: "/x", query }, { fetch, env: {} }),
      (error) => error instanceof ConnectionError && error.code === "not_allowed",
      JSON.stringify(query),
    );
  }
  await assert.rejects(
    () => sendRequest(connection, { method: "GET", path: "/x", body: "x" }, { fetch, env: {} }),
    (error) => error instanceof ConnectionError && error.code === "not_allowed",
  );
  await assert.rejects(
    () => sendRequest(connection, { method: "GET", path: "/x", contentType: "text/plain\r\nX: 1" }, { fetch, env: {} }),
    (error) => error instanceof ConnectionError && error.code === "not_allowed",
  );
  assert.equal(fetch.calls.length, 0);
});

test("sends JSON and string bodies with limits and content types", async () => {
  const fetch = fakeFetch(() => textResponse("ok"));
  const connection = requestConnection({ allow: ["POST /prompt"] });
  await sendRequest(connection, { method: "POST", path: "/prompt", body: { prompt: "hi" } }, { fetch, env: {} });
  assert.equal(fetch.calls[0].init.body, '{"prompt":"hi"}');
  assert.equal(headerOf(fetch.calls[0].init, "content-type"), "application/json");

  await sendRequest(connection, { method: "POST", path: "/prompt", body: "raw text", contentType: "text/plain" }, { fetch, env: {} });
  assert.equal(fetch.calls[1].init.body, "raw text");
  assert.equal(headerOf(fetch.calls[1].init, "content-type"), "text/plain");

  await sendRequest(connection, { method: "POST", path: "/prompt", body: "raw" }, { fetch, env: {} });
  assert.equal(fetch.calls[2].init.body, "raw");
  assert.equal(headerOf(fetch.calls[2].init, "content-type"), undefined);

  await sendRequest(connection, { method: "POST", path: "/prompt", body: "x".repeat(1024 * 1024) }, { fetch, env: {} });
  assert.equal(fetch.calls.length, 4);
  await assert.rejects(
    () => sendRequest(connection, { method: "POST", path: "/prompt", body: "x".repeat(1024 * 1024 + 1) }, { fetch, env: {} }),
    (error) => error instanceof ConnectionError && error.code === "too_large" && error.message.includes("comfy") && error.message.includes("127.0.0.1:8188"),
  );
  const circular = {};
  circular.self = circular;
  await assert.rejects(
    () => sendRequest(connection, { method: "POST", path: "/prompt", body: circular }, { fetch, env: {} }),
    (error) => error instanceof ConnectionError && error.code === "not_allowed",
  );
  assert.equal(fetch.calls.length, 4);
});

test("a redirect is an error that names only the hosts and never follows the location", async () => {
  for (const location of [
    "https://evil.example/steal?token=SECRET-REDIRECT-999",
    "https://user:SECRET-REDIRECT-999@evil.example/path",
    "//evil.example/path?token=SECRET-REDIRECT-999",
    "/relative/path?token=SECRET-REDIRECT-999",
  ]) {
    const fetch = fakeFetch(() => new Response(null, { status: 302, headers: { location } }));
    await assert.rejects(
      () => sendRequest({ name: "app", url: "http://127.0.0.1:8188/api", allow: ["GET /x"] }, { path: "/x" }, { fetch, env: {} }),
      (error) => {
        assert.equal(error instanceof ConnectionError, true);
        assert.equal(error.code, "redirect");
        assert.match(error.message, /app/);
        assert.match(error.message, /127\.0\.0\.1:8188/);
        assert.equal(error.message.includes("SECRET-REDIRECT-999"), false);
        assert.equal(error.message.includes("/steal"), false);
        assert.equal(error.message.includes("/relative"), false);
        assert.equal(error.message.includes("http://"), false);
        if (location.includes("evil.example")) assert.match(error.message, /evil\.example/);
        return true;
      },
      location,
    );
    assert.equal(fetch.calls.length, 1);
    assert.equal(fetch.calls[0].init.redirect, "manual");
  }
  for (const status of [301, 303, 307, 308]) {
    const fetch = fakeFetch(() => new Response(null, { status, headers: { location: "https://other.example/x" } }));
    await assert.rejects(
      () => sendRequest({ name: "app", url: "http://127.0.0.1:8188", allow: ["GET /**"] }, { path: "/x" }, { fetch, env: {} }),
      (error) => error instanceof ConnectionError && error.code === "redirect" && error.message.includes("other.example"),
      String(status),
    );
  }
});

test("slow and endless servers time out with safe messages, and external aborts are handled", { timeout: 5000 }, async () => {
  for (const [fetch, label] of [
    [fakeFetch(() => new Promise(() => {})), "stalled"],
    [fakeFetch(() => endlessResponse()), "endless body"],
  ]) {
    const started = performance.now();
    await assert.rejects(
      () => sendRequest(
        { name: "slow-app", url: "http://127.0.0.1:8188/api/slow-path", timeoutSec: 0.05, allow: ["GET /**"] },
        { path: "/wait" },
        { fetch, env: {} },
      ),
      (error) => {
        assert.equal(error instanceof ConnectionError, true);
        assert.equal(error.code, "timeout");
        assert.match(error.message, /slow-app/);
        assert.match(error.message, /127\.0\.0\.1:8188/);
        assert.match(error.message, /timed out/i);
        assert.equal(error.message.includes("/slow-path"), false);
        assert.equal(error.message.includes("/api/"), false);
        return true;
      },
      label,
    );
    assert.ok(performance.now() - started < 1500, `${label} must time out promptly`);
  }

  const controller = new AbortController();
  const stalled = fakeFetch(() => new Promise(() => {}));
  const pending = sendRequest(
    { name: "app", url: "http://127.0.0.1:8188", allow: ["GET /**"] },
    { path: "/x" },
    { fetch: stalled, env: {}, signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(pending, (error) => error instanceof ConnectionError && error.code === "timeout" && /cancel/i.test(error.message));
});

test("reads the answer up to the limit, cuts it, and describes binary answers without decoding", async () => {
  const connection = { name: "app", url: "http://127.0.0.1:8188", allow: ["GET /**"] };
  const oneOver = await sendRequest(connection, { path: "/x" }, {
    fetch: fakeFetch(() => textResponse("abcdefghij")),
    env: {},
    maxAnswerBytes: 9,
  });
  assert.equal(oneOver.status, 200);
  assert.equal(oneOver.text, "abcdefghi");
  assert.equal(oneOver.truncated, true);

  const exact = await sendRequest(connection, { path: "/x" }, {
    fetch: fakeFetch(() => textResponse("abcdefghi")),
    env: {},
    maxAnswerBytes: 9,
  });
  assert.equal(exact.text, "abcdefghi");
  assert.equal(exact.truncated, false);

  const split = await sendRequest(connection, { path: "/x" }, {
    fetch: fakeFetch(() => streamResponse(["abc", "def", "ghi", "jkl"])),
    env: {},
    maxAnswerBytes: 8,
  });
  assert.equal(split.text, "abcdefgh");
  assert.equal(split.truncated, true);

  const binary = await sendRequest(connection, { path: "/x" }, {
    fetch: fakeFetch(() => new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200, headers: { "content-type": "image/png" } })),
    env: {},
  });
  assert.equal(binary.truncated, false);
  assert.match(binary.text, /image\/png/);
  assert.match(binary.text, /5 bytes/);
  assert.equal(binary.text.includes("\u0001"), false);

  const binaryCut = await sendRequest(connection, { path: "/x" }, {
    fetch: fakeFetch(() => new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200, headers: { "content-type": "image/png" } })),
    env: {},
    maxAnswerBytes: 4,
  });
  assert.equal(binaryCut.truncated, true);
  assert.match(binaryCut.text, /image\/png/);
  assert.match(binaryCut.text, /4 bytes/);
  assert.match(binaryCut.text, /truncated/);

  const noBody = await sendRequest(connection, { path: "/x" }, {
    fetch: fakeFetch(() => new Response(null, { status: 204 })),
    env: {},
  });
  assert.equal(noBody.status, 204);
  assert.equal(noBody.text, "");
  assert.equal(noBody.truncated, false);
});

test("missing secrets, secret header injection and echoed secrets never leak", async () => {
  const secret = "SECRET-TOKEN-1234567890";
  const secure = {
    name: "secure-app",
    url: "https://api.example.com/v1",
    secretHeaders: { Authorization: { env: "MISSING_KEY", prefix: "Bearer " } },
    allow: ["GET /x"],
  };
  for (const env of [{}, { MISSING_KEY: "" }, { MISSING_KEY: undefined }]) {
    const fetch = fakeFetch(() => textResponse("ok"));
    await assert.rejects(
      () => sendRequest(secure, { path: "/x" }, { fetch, env }),
      (error) => {
        assert.equal(error instanceof ConnectionError, true);
        assert.equal(error.code, "missing_secret");
        assert.match(error.message, /secure-app/);
        assert.match(error.message, /api\.example\.com/);
        assert.match(error.message, /MISSING_KEY/);
        return true;
      },
    );
    assert.equal(fetch.calls.length, 0);
  }

  const injectedFetch = fakeFetch(() => textResponse("ok"));
  await assert.rejects(
    () => sendRequest(secure, { path: "/x" }, { fetch: injectedFetch, env: { MISSING_KEY: `${secret}\r\nX-Injected: 1` } }),
    (error) => {
      assert.equal(error instanceof ConnectionError, true);
      assert.equal(error.code, "not_allowed");
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes("X-Injected"), false);
      return true;
    },
  );
  assert.equal(injectedFetch.calls.length, 0);

  const echoed = await sendRequest(secure, { path: "/x" }, {
    fetch: fakeFetch(() => textResponse(`token=${secret} again ${secret}`)),
    env: { MISSING_KEY: secret },
  });
  assert.equal(echoed.text, "token=[hidden] again [hidden]");
  assert.equal(echoed.text.includes(secret), false);

  const failing = fakeFetch(() => {
    throw new Error(`boom https://api.example.com/v1/x?key=${secret} ${secret}`);
  });
  await assert.rejects(
    () => sendRequest(secure, { path: "/x" }, { fetch: failing, env: { MISSING_KEY: secret } }),
    (error) => {
      assert.equal(error instanceof ConnectionError, true);
      assert.equal(error.code, "unreachable");
      assert.match(error.message, /secure-app/);
      assert.match(error.message, /api\.example\.com/);
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes("https://"), false);
      assert.equal(error.message.includes("key="), false);
      return true;
    },
  );

  await assert.rejects(
    () => sendRequest({ name: "secure-app", url: "http://127.0.0.1:8188", allow: ["GET /**"], secretHeaders: { Authorization: { env: "MISSING_KEY" } } }, { path: "/x" }, {
      fetch: fakeFetch(() => failingStreamResponse()),
      env: { MISSING_KEY: secret },
    }),
    (error) => {
      assert.equal(error instanceof ConnectionError, true);
      assert.equal(error.code, "unreachable");
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );

  const directInjection = fakeFetch(() => textResponse("ok"));
  await assert.rejects(
    () => sendRequest({ name: "app", url: "http://127.0.0.1:8188", allow: ["GET /**"], headers: { "X-A": "a\r\nInjected: 1" } }, { path: "/x" }, { fetch: directInjection, env: {} }),
    (error) => error instanceof ConnectionError && error.code === "not_allowed" && /control characters/i.test(error.message),
  );
  await assert.rejects(
    () => sendRequest({ name: "app", url: "http://127.0.0.1:8188", allow: ["GET /**"], secretHeaders: { Authorization: { env: "K", prefix: "Bearer\r\n" } } }, { path: "/x" }, {
      fetch: directInjection,
      env: { K: secret },
    }),
    (error) => error instanceof ConnectionError && error.code === "not_allowed" && error.message.includes(secret) === false,
  );
  assert.equal(directInjection.calls.length, 0);

  await assert.rejects(
    () => sendRequest({ name: "app", url: "http://user:pass@127.0.0.1:8188", allow: ["GET /**"] }, { path: "/x" }, { fetch: directInjection, env: {} }),
    (error) => error instanceof ConnectionError && error.code === "not_allowed"
      && error.message.includes("user:pass") === false && error.message.includes("@") === false && error.message.includes("http://") === false,
  );
});

test("fuzzed paths are refused or stay on the same origin, below the base path and inside the allow list", async () => {
  const base = "http://127.0.0.1:8188/api";
  const connection = { name: "comfy", url: base, allow: ["GET /system_stats", "GET /history/*", "POST /prompt"] };
  const seeds = ["/system_stats", "/history/1", "/prompt", "/", "/history/deep/name"];
  const count = await forRounds(150, async (random) => {
    const seed = random.pick(seeds);
    const path = random.chance(0.25) ? seed : damageText(random, seed);
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return textResponse("ok");
    };
    let failure;
    try {
      await sendRequest(connection, { method: "GET", path }, { fetch, env: {} });
    } catch (error) {
      failure = error;
    }
    if (failure) {
      assert.equal(failure instanceof ConnectionError, true, `unexpected error for ${JSON.stringify(path)}: ${failure}`);
      assert.equal(failure.code, "not_allowed", `unexpected code for ${JSON.stringify(path)}`);
      assert.equal(calls.length, 0, `refused path contacted the network: ${JSON.stringify(path)}`);
      return;
    }
    assert.equal(calls.length, 1);
    const sent = new URL(calls[0]);
    assert.equal(sent.origin, "http://127.0.0.1:8188");
    assert.equal(sent.username, "");
    assert.equal(sent.password, "");
    const pathname = decodeURIComponent(sent.pathname);
    assert.ok(pathname === "/api" || pathname.startsWith("/api/"), `escaped base path for ${JSON.stringify(path)}: ${pathname}`);
    const relative = pathname.slice("/api".length) || "/";
    assert.equal(relative.includes("\\"), false, `backslash for ${JSON.stringify(path)}`);
    assert.equal(relative.includes("//"), false, `empty segment for ${JSON.stringify(path)}`);
    assert.equal(relative.split("/").some((segment) => segment === "." || segment === ".."), false, `dot segment for ${JSON.stringify(path)}`);
    const allowed = relative === "/system_stats" || (relative.startsWith("/history/") && relative.split("/").length === 3);
    assert.equal(allowed, true, `outside allow list for ${JSON.stringify(path)}: ${pathname}`);
  });
  assert.ok(count > 0);
});
