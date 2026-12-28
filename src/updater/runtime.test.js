import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeServers, heartbeat } from "./runtime.js";

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-runtime-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(join(dir, "servers"), { recursive: true });
  return dir;
}

test("heartbeat removes long-expired records while activeServers stays read-only", (t) => {
  const dir = fixture(t);
  const servers = join(dir, "servers");
  const stale = join(servers, "11111111-1111-1111-1111-111111111111.json");
  const fresh = join(servers, "22222222-2222-2222-2222-222222222222.json");
  const slept = join(servers, "33333333-3333-3333-3333-333333333333.json");
  const record = JSON.stringify({ pid: process.pid, ppid: process.ppid, mode: "serve", caller: "codex" });
  fs.writeFileSync(stale, "{}");
  fs.writeFileSync(slept, record);
  fs.writeFileSync(fresh, record);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  fs.utimesSync(slept, old, old);
  assert.equal(activeServers(dir).length, 1);
  assert.equal(fs.existsSync(stale), true, "activeServers does not remove expired records");
  heartbeat("serve", dir);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(slept), true, "its hub still runs");
  assert.equal(
    activeServers(dir).some((server) => server.pid === process.pid && server.mode === "serve"),
    true,
  );
});
