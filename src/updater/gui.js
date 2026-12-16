import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { openBrowser, managerHome, root } from "./platform.js";
import { actions } from "./manager.js";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { read, atomic } from "./transaction.js";
import { listClients, validateClientIds } from "./clients.js";
import { packageMarker } from "./source.js";

const GUI_RUN_TIMEOUT_MS = 40 * 60 * 1000;
const STEP_NAMES = {
  doctor: "Checking installation",
  check: "Checking for updates",
  update: "Updating Agent Hub",
  install: "Installing integrations",
  repair: "Repairing integrations",
  cleanup: "Checking old files",
  rollback: "Rolling back the last change",
  uninstall: "Removing integrations",
  notifications: "Saving notification preference",
  clients: "Checking agent clients",
};

function runFresh(options) {
  return new Promise((resolve, reject) => {
    const script = fileURLToPath(new URL("request.js", import.meta.url));
    const child = execFile(process.execPath, [script], { windowsHide: true, timeout: GUI_RUN_TIMEOUT_MS }, (err, out) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(out));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(options));
  });
}

function validateProjectsFolder(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.includes("\0") || value.length > 1000) {
    throw new Error("Expected a projects folder.");
  }
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const full = resolve(trimmed);
  let stat;
  try {
    stat = statSync(full);
  } catch {
    throw new Error("Expected a projects folder.");
  }
  if (!stat.isDirectory()) throw new Error("Expected a projects folder.");
  return full;
}

function sameToken(header, expected) {
  if (typeof header !== "string") return false;
  const actualBuf = Buffer.from(header, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function doctorHint(options = {}) {
  return packageMarker(options.root ?? root)
    ? "~/.agent-hub/bin/agent-hub doctor"
    : "agent-hub doctor";
}

async function buildStatus(options = {}, progress = null) {
  const baseRoot = options.root ?? root;
  const dir = managerHome(options.home);
  let firstRun = true;
  try {
    const text = read(join(dir, "state.json"));
    if (text !== null) {
      const state = JSON.parse(text);
      firstRun = Boolean(state?.uninstalled);
    }
  } catch {
    firstRun = true;
  }
  const marker = packageMarker(baseRoot);
  const packaged = marker !== null;
  let version = typeof marker?.version === "string" && marker.version ? marker.version : "";
  if (!version) {
    try {
      const pkg = JSON.parse(readFileSync(join(baseRoot, "package.json"), "utf8"));
      version = typeof pkg.version === "string" && pkg.version ? pkg.version : "unknown";
    } catch {
      version = "unknown";
    }
  }
  let notifications = false;
  try {
    notifications = read(join(dir, "notifications")) === "on";
  } catch {
    notifications = false;
  }
  const clients = await listClients({
    home: options.home,
    env: options.env,
    platform: options.platform,
    commandExists: options.commandExists,
  });
  return {
    notifications,
    firstRun,
    packaged,
    version,
    platform: options.platform ?? process.platform,
    clients,
    progress: progress
      ? { step: progress.step, elapsedMs: Math.max(0, Date.now() - progress.started) }
      : null,
  };
}

export async function launch(open = true, run = runFresh, print = true, options = {}) {
  const key = randomBytes(32).toString("hex");
  const page = readFileSync(new URL("manager.html", import.meta.url));
  let origin,
    busy = false,
    timer,
    progress = null;
  const server = http.createServer(async (req, res) => {
    const reply = (code, body = "") => {
      res.writeHead(code);
      res.end(body);
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    if (req.headers.host !== origin.slice(7)) return reply(403);
    if (req.url === "/" && req.method === "GET") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return reply(200, page);
    }
    res.setHeader("Content-Type", "application/json");
    if (
      req.method !== "POST" ||
      req.url !== "/run" ||
      req.headers.origin !== origin ||
      !sameToken(req.headers.authorization, "Bearer " + key) ||
      req.headers["content-type"] !== "application/json"
    )
      return reply(403);
    const chunks = [];
    let totalBytes = 0;
    try {
      for await (const part of req) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
        totalBytes += buf.length;
        if (totalBytes > 2048) return reply(413);
        chunks.push(buf);
      }
    } catch {
      return reply(400);
    }
    const data = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = JSON.parse(data);
    } catch {
      return reply(400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400);
    const { action, setting, dryRun, local, embeddings, clients, projectsDir, confirmed } = body;
    if (!actions.includes(action) && action !== "status" && action !== "setup") return reply(400);
    if (action === "status") {
      try {
        return reply(200, JSON.stringify(await buildStatus(options, progress)));
      } catch {
        return reply(500, JSON.stringify({
          error: "Could not read manager status. Run " + doctorHint(options) + " for details.",
        }));
      }
    }
    let selectedIds;
    let projects;
    try {
      if (action === "setup") {
        selectedIds = clients === undefined ? [] : await validateClientIds(clients);
        projects = validateProjectsFolder(projectsDir);
      } else if (action === "clients" && clients !== undefined) {
        selectedIds = await validateClientIds(clients);
      }
    } catch (error) {
      const message = typeof error?.message === "string" &&
        ["Invalid client selection.", "Unknown client selection.", "Expected a projects folder."].includes(error.message)
        ? error.message
        : "Invalid request.";
      return reply(400, JSON.stringify({ error: message }));
    }
    if (busy) return reply(409);
    busy = true;
    try {
      timer.refresh();
      if (action === "setup") {
        const events = [];
        let failure = null;
        const collect = (result) => {
          if (Array.isArray(result)) {
            events.push(...result);
            return;
          }
          failure =
            result && typeof result.error === "string" && result.error
              ? result.error
              : "Operation stopped. Run " + doctorHint(options) + " for details.";
        };
        try {
          if (selectedIds.length) {
            progress = { step: "Installing selected agents", started: Date.now() };
            const clientEvents = await run({
              action: "clients",
              clientIds: selectedIds,
              dryRun: dryRun === true,
            });
            collect(clientEvents);
          }
          if (!failure) {
            progress = { step: "Installing Agent Hub integrations", started: Date.now() };
            const installEvents = await run({
              action: "install",
              projectsDir: projects,
              embeddings: embeddings === true,
              local: local === true,
              dryRun: dryRun === true,
            });
            collect(installEvents);
          }
        } catch {
          if (!failure) {
            failure = "Operation stopped. Run " + doctorHint(options) + " for details.";
          }
        }
        if (failure) return reply(500, JSON.stringify({ error: failure, events }));
        return reply(200, JSON.stringify(events));
      }
      progress = { step: STEP_NAMES[action] ?? "Working", started: Date.now() };
      const payload = {
        action,
        setting,
        dryRun: dryRun === true,
        local: local === true,
        embeddings: embeddings === true,
      };
      if (action === "clients" && selectedIds !== undefined) payload.clientIds = selectedIds;
      if (action === "cleanup" && confirmed === true) {
        if (typeof body.planId !== "string" || !/^[a-f0-9]{64}$/.test(body.planId)) return reply(400);
        payload.confirmed = true;
        payload.planId = body.planId;
      }
      const result = await run(payload);
      reply(200, JSON.stringify(result));
    } catch {
      reply(
        500,
        JSON.stringify({
          error: "Operation stopped. Run " + doctorHint(options) + " for details.",
        }),
      );
    } finally {
      busy = false;
      progress = null;
    }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  origin = "http://127.0.0.1:" + server.address().port;
  const url = origin + "/#" + key;
  timer = setTimeout(function idle() {
    if (busy) timer.refresh();
    else server.close();
  }, 900000);
  server.on("close", () => clearTimeout(timer));
  if (print && !open) {
    const shortcut = join(managerHome(options.home), "session-" + server.address().port + ".html");
    atomic(shortcut, '<meta name="referrer" content="no-referrer"><a href="' + url + '">Open Agent Hub</a>');
    server.on("close", () => rmSync(shortcut, {force:true}));
    console.log("Open the private local shortcut at " + shortcut);
  }
  if (open) openBrowser(url);
  return { server, url };
}
