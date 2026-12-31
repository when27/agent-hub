import test from "node:test";
import assert from "node:assert/strict";
import { npmFailure } from "./platform.js";

const PREFIX = "Cannot stage pinned dependencies. ";

test("npmFailure explains common npm codes and whether retrying can help", () => {
  const network = "npm could not reach its registry. Check the internet connection and proxy settings.";
  const inUse = "A new file was in use, often by a virus scanner. Try again in a minute.";
  const general = "Check npm, registry connectivity and disk space.";
  const cases = [
    ["npm error code ENOTFOUND", { message: `${PREFIX}${network} (ENOTFOUND)`, canRetry: true }],
    ["npm ERR! code ECONNRESET", { message: `${PREFIX}${network} (ECONNRESET)`, canRetry: true }],
    ["npm error code ETIMEDOUT", { message: `${PREFIX}${network} (ETIMEDOUT)`, canRetry: true }],
    ["npm error code E503", { message: `${PREFIX}${network} (E503)`, canRetry: true }],
    ["npm error code EPERM", { message: `${PREFIX}${inUse} (EPERM)`, canRetry: true }],
    ["npm ERR! code EBUSY", { message: `${PREFIX}${inUse} (EBUSY)`, canRetry: true }],
    ["npm error code ENOSPC", { message: `${PREFIX}The disk is full. (ENOSPC)`, canRetry: false }],
    ["npm error code ERESOLVE", { message: `${PREFIX}${general} (ERESOLVE)`, canRetry: false }],
  ];
  for (const [line, expected] of cases) {
    assert.deepEqual(npmFailure(`${line}\nnpm error some detail`), expected, line);
  }
  assert.deepEqual(npmFailure("npm error something went wrong"), {
    message: `${PREFIX}${general}`,
    canRetry: false,
  });
});

test("npmFailure never passes other npm output into the message", () => {
  const output = [
    "npm ERR! code EPERM",
    "npm ERR! errno -4048",
    "npm error operation not permitted /home/user/secret-path",
    "npm error request to https://registry.secret.example failed",
    "npm error A complete log of this run can be found in:",
  ].join("\r\n");
  const result = npmFailure(output);
  assert.equal(result.canRetry, true);
  assert.ok(result.message.startsWith(PREFIX));
  for (const leaked of ["secret-path", "registry.secret.example", "npm error", "npm ERR!", "complete log"]) {
    assert.equal(result.message.includes(leaked), false, leaked);
  }
  const old = npmFailure("npm ERR! code ECONNRESET\r\nnpm ERR! errno ECONNRESET\r\n");
  assert.equal(old.canRetry, true);
  assert.match(old.message, /could not reach its registry/);
  assert.match(old.message, /\(ECONNRESET\)$/);
});
