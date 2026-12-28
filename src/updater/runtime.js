import fs from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { isAlive } from "../locks.js";
import { root, managerHome } from "./platform.js";

export function fingerprint(base = root) {
  const sum = createHash("sha256");
  for (const dir of ["src", "bin", "dsh", "skills"]) {
    for (const name of fs.readdirSync(join(base, dir), { recursive: true }).sort()) {
      if (!/\.(?:js|md|txt|json|yml|html|ps1|css)$/.test(name) || name.endsWith(".test.js")) continue;
      const p = join(base, dir, name);
      if (fs.lstatSync(p).isFile()) sum.update(name).update(fs.readFileSync(p));
    }
  }
  for (const name of ["package-lock.json", "agents.config.json"])
    sum.update(fs.readFileSync(join(base, name)));
  return sum.digest("hex");
}
/** Whether a helper is running. `base` is the hub's state folder. */
export function isHelperRunning(base) {
  const folder = join(base, "run");
  return fs.existsSync(folder) && fs.readdirSync(folder).some((name) => isAlive(Number(name.match(/^(\d+)-/)?.[1])));
}
/** Whether the user wants to hear of updates and the last look was more than a day ago. */
export function isUpdateCheckDue(dir = managerHome()) {
  const readFile = (name) => fs.readFileSync(join(dir, name), "utf8");
  try {
    if (readFile("notifications") !== "on") return false;
    if (fs.existsSync(join(dir, "state.json")) && JSON.parse(readFile("state.json")).uninstalled) return false;
    if (!fs.existsSync(join(dir, "last-check"))) return true;
    return !(Date.now() - Number(readFile("last-check")) < 86400000); // also true when that is no number
  } catch {
    return false; // the settings are missing or damaged
  }
}
const SERVER_MAX_AGE_MS = 120000;
const SERVER_STALE_AGE_MS = 10 * SERVER_MAX_AGE_MS;
const SERVER_RECORD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
function isHubAlive(file) {
  try {
    return isAlive(JSON.parse(fs.readFileSync(file, "utf8")).pid);
  } catch {
    return false;
  }
}
/** Records of hubs that were killed. Not in activeServers, because reading the status changes nothing. */
function removeStaleRecords(folder) {
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return;
  }
  for (const name of names) {
    if (!SERVER_RECORD_NAME.test(name)) continue;
    const file = join(folder, name);
    try {
      const stat = fs.lstatSync(file);
      // After the computer slept, the record of a running hub looks old for up to half a minute.
      if (stat.isFile() && Date.now() - stat.mtimeMs > SERVER_STALE_AGE_MS && !isHubAlive(file)) fs.unlinkSync(file);
    } catch {} // Another hub removed it first.
  }
}
export function heartbeat(mode, dir = managerHome()) {
  try {
    const folder = join(dir, "servers");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    removeStaleRecords(folder);
    const file = join(folder, randomUUID() + ".json");
    const caller = process.env.AGENT_HUB_CALLER || "unknown";
    const info = {
      pid: process.pid,
      ppid: process.ppid,
      mode,
      caller: /^[a-z-]{1,32}$/.test(caller) ? caller : "unknown",
      started: Date.now(),
      version: fingerprint(),
    };
    fs.writeFileSync(file, JSON.stringify(info), { flag: "wx", mode: 0o600 });
    const timer = setInterval(() => {
      try {
        const now = new Date();
        fs.utimesSync(file, now, now);
      } catch {}
    }, 30000);
    timer.unref();
    process.once("exit", () => {
      try {
        fs.unlinkSync(file);
      } catch {}
    });
  } catch {} // Diagnostics must never prevent the MCP server from starting.
}
export function activeServers(dir, { now = Date.now(), isAlive: alive = isAlive, maxAgeMs = SERVER_MAX_AGE_MS } = {}) {
  const folder = join(dir, "servers");
  const live = [];
  if (fs.existsSync(folder))
    for (const f of fs.readdirSync(folder)) {
      try {
        const file = join(folder, f),
          st = fs.lstatSync(file);
        if (!st.isFile() || now - st.mtimeMs > maxAgeMs) continue;
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (alive(data.pid) && /^[a-z-]{1,32}$/.test(data.caller)) live.push(data);
      } catch {}
    }
  return live;
}
