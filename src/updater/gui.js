import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  isTestRun, loadReaModule, managerHome, openBrowser, reaDryRunMessage, root, runProgressSubprocess,
} from "./platform.js";
import { actions } from "./manager.js";
import { fileURLToPath } from "node:url";
import { read, atomic } from "./transaction.js";
import { listClients, validateClientIds } from "./clients.js";
import { packageMarker, installedVersion } from "./source.js";
import { isRuntimeMode } from "../runtime-mode.js";
import { runtimeModeStatus } from "./runtime-status.js";
import { startManagerPresence } from "./presence.js";
import { isOwnConnection } from "./own-connection.js";
import { appStatus, autoLaunchOn } from "./app.js";
import { autoUpdateOn } from "./auto-update.js";

const REA_CLIENT_IDS = ["dsh", "codex", "claude_code"];
const REA_VERSION = /^\d+\.\d+\.\d+$/;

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
  variant: "Saving runtime variant",
  terminal: "Opening terminal",
  autolaunch: "Saving automatic opening",
  autoupdate: "Saving automatic updates",
  rea: "Updating Reverse Engineer Anything (REA)",
};

const REA_STEP_NAMES = {
  status: "Checking Reverse Engineer Anything (REA)",
  check: "Checking for Reverse Engineer Anything (REA) updates",
  install: "Installing Reverse Engineer Anything (REA)",
  update: "Updating Reverse Engineer Anything (REA)",
  rollback: "Rolling back Reverse Engineer Anything (REA)",
  remove: "Removing Reverse Engineer Anything (REA)",
  settings: "Saving Reverse Engineer Anything (REA) settings",
};

function validateReaRequest(body) {
  const action = body.reaAction;
  if (typeof action !== "string" || !["status", "check", "install", "update", "rollback", "remove", "settings"].includes(action)) {
    return { error: "Choose a REA action." };
  }
  const version = body.version;
  if (version !== undefined) {
    if (typeof version !== "string") return { error: "Enter an exact REA version such as 7.2.0." };
    if (!["install", "settings"].includes(action)) return { error: "A REA version only works with install or settings." };
    const trimmed = version.trim();
    if (!REA_VERSION.test(trimmed)) {
      const shown = version.length > 40 ? version.slice(0, 40) : version;
      return { error: `Invalid REA version "${shown}". Use an exact X.Y.Z version such as 7.2.0.` };
    }
  }
  if (body.pin !== undefined && typeof body.pin !== "boolean") return { error: "Expected a pin choice." };
  if (body.autoUpdate !== undefined && typeof body.autoUpdate !== "boolean") {
    return { error: "Expected an automatic update choice." };
  }
  let clients;
  if (body.clients !== undefined) {
    if (!Array.isArray(body.clients) || body.clients.some((id) => typeof id !== "string" || !REA_CLIENT_IDS.includes(id))) {
      return { error: "Unknown REA client selection." };
    }
    clients = [...new Set(body.clients)];
  }
  return { payload: { reaAction: action, version, pin: body.pin === true, autoUpdate: body.autoUpdate, clients } };
}

function appStep(platform) {
  if (platform === "darwin") return "Changing the Applications folder app";
  if (platform === "linux") return "Changing the app menu entry";
  return "Changing the Start menu entry";
}

/** Runs an action in a process of its own, so that it uses the newest code. `onProgress` hears what it is doing. */
async function runFresh(options, onProgress) {
  const { status, stdout, timedOut } = await runProgressSubprocess({
    args: [fileURLToPath(new URL("request.js", import.meta.url))],
    stdinPayload: JSON.stringify({ ...options, reportProgress: true }),
    timeoutMs: GUI_RUN_TIMEOUT_MS,
    onProgress,
  });
  if (timedOut || status !== 0) throw new Error("The manager's work ended early.");
  return JSON.parse(stdout);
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

/** What runs now, for the progress line: its step and how long it has run. Null when nothing runs. */
function currentProgress(progress) {
  if (!progress) return null;
  return { step: progress.step, elapsedMs: Math.max(0, Date.now() - progress.started) };
}

async function buildStatus(options = {}, progress = null) {
  const baseRoot = options.root ?? root;
  const dir = managerHome(options.home);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const stateBase = resolve(
    options.stateBase ||
      (typeof env.AGENT_HUB_STATE_DIR === "string" && env.AGENT_HUB_STATE_DIR.trim()
        ? env.AGENT_HUB_STATE_DIR
        : baseRoot),
  );
  let firstRun = true;
  let savedState = {};
  try {
    const text = read(join(dir, "state.json"));
    if (text !== null) {
      savedState = JSON.parse(text);
      firstRun = Boolean(savedState?.uninstalled);
    }
  } catch {
    firstRun = true;
    savedState = {};
  }
  const marker = packageMarker(baseRoot);
  const packaged = marker !== null;
  const version = installedVersion(baseRoot);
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
  const runtimeMode = runtimeModeStatus({ baseRoot, stateBase, env, platform, arch });
  const projectsDir =
    typeof savedState?.projectsDir === "string" && savedState.projectsDir
      ? savedState.projectsDir
      : typeof env.AGENT_HUB_PROJECTS_DIR === "string" && env.AGENT_HUB_PROJECTS_DIR
        ? env.AGENT_HUB_PROJECTS_DIR
        : undefined;
  let rea = null;
  const reaModule = await loadReaModule();
  if (reaModule !== null) {
    try {
      rea = await reaModule.getReaStatus({
        stateDir: stateBase,
        refresh: false,
        nodeVersion: process.versions.node,
        env,
        home: options.home,
      });
    } catch {
      rea = null;
    }
  }
  return {
    notifications,
    firstRun,
    packaged,
    version,
    platform,
    projectsDir,
    autoLaunch: autoLaunchOn(dir),
    autoUpdate: autoUpdateOn(dir),
    app: appStatus({ home: options.home, root: baseRoot, platform, env }),
    runtimeMode,
    clients,
    rea,
    progress: currentProgress(progress),
  };
}

export async function launch(open = true, run = runFresh, print = true, options = {}) {
  const key = randomBytes(32).toString("hex");
  // Other accounts of this computer can see the address a browser is started with. So it gets a code that is good for
  // one use, and the page fetches the key with it.
  let openCode = open ? randomBytes(32).toString("hex") : null;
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
    if (req.url === "/raise" && req.method === "POST" && options.raise &&
        sameToken(req.headers.authorization, "Bearer " + options.raise.key)) {
      options.raise.run();
      return reply(200, '{"raised":true}');
    }
    if (req.url === "/key" && req.method === "POST" && req.headers.origin === origin &&
        openCode && sameToken(req.headers.authorization, "Bearer " + openCode)) {
      if (!(options.isOwnConnection ?? isOwnConnection)(req.socket)) return reply(403); // the code stays good for our browser
      openCode = null;
      return reply(200, JSON.stringify({ key }));
    }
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
    // "progress" is the cheap question asked every 1.5 s while an action runs; "status" reads everything.
    if (action === "progress") return reply(200, JSON.stringify({ progress: currentProgress(progress) }));
    if (!actions.includes(action) && action !== "status" && action !== "setup") return reply(400);
    if (action === "variant" && !isRuntimeMode(setting)) {
      return reply(400, JSON.stringify({ error: "Choose Auto, JavaScript or Rust for the runtime variant." }));
    }
    if (action === "status") {
      try {
        return reply(200, JSON.stringify(await buildStatus(options, progress)));
      } catch {
        return reply(500, JSON.stringify({
          error: "Could not read manager status. Run " + doctorHint(options) + " for details.",
        }));
      }
    }
    let reaRequest;
    let reaModule = null;
    if (action === "rea") {
      reaRequest = validateReaRequest(body);
      if (reaRequest.error) return reply(400, JSON.stringify({ error: reaRequest.error }));
      reaModule = await loadReaModule();
      if (reaModule === null) {
        return reply(501, JSON.stringify({ error: "REA support is not in this minimal copy." }));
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
      } else if (action === "terminal") {
        projects = validateProjectsFolder(projectsDir);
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
    // Only an update counts from 0 to 100. The others do a part of its steps.
    const showStage = ({ stage, percent }) => {
      if (progress) progress.step = action === "update" && percent !== null ? `${stage} ${percent}%` : stage;
    };
    try {
      if (action === "rea" && dryRun === true && !["status", "check"].includes(reaRequest.payload.reaAction)) {
        return reply(200, JSON.stringify([{
          id: "rea",
          message: reaDryRunMessage(reaRequest.payload.reaAction, reaRequest.payload.version),
          status: "planned",
          credit: reaModule.REA_CREDIT,
        }]));
      }
      timer?.refresh();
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
            }, showStage);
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
            }, showStage);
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
      progress = {
        step: action === "app"
          ? appStep(options.platform ?? process.platform)
          : action === "rea"
            ? REA_STEP_NAMES[reaRequest.payload.reaAction] ?? STEP_NAMES.rea
            : STEP_NAMES[action] ?? "Working",
        started: Date.now(),
      };
      const payload = {
        action,
        setting,
        dryRun: dryRun === true,
        local: local === true,
        embeddings: embeddings === true,
      };
      if (action === "rea") {
        payload.reaAction = reaRequest.payload.reaAction;
        if (reaRequest.payload.version !== undefined) payload.version = reaRequest.payload.version;
        payload.pin = reaRequest.payload.pin;
        if (reaRequest.payload.autoUpdate !== undefined) payload.autoUpdate = reaRequest.payload.autoUpdate;
        if (reaRequest.payload.clients !== undefined) payload.clients = reaRequest.payload.clients;
        if (reaRequest.payload.reaAction === "update") payload.force = true;
      }
      if (action === "clients" && selectedIds !== undefined) payload.clientIds = selectedIds;
      if (action === "terminal" && projects !== undefined) payload.projectsDir = projects;
      if (action === "cleanup" && confirmed === true) {
        if (typeof body.planId !== "string" || !/^[a-f0-9]{64}$/.test(body.planId)) return reply(400);
        payload.confirmed = true;
        payload.planId = body.planId;
      }
      const result = await run(payload, showStage);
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
  const explicitHome = options.home !== undefined && options.home !== null && options.home !== "";
  // Tests without an explicit home must not touch a real manager state directory.
  const presence =
    explicitHome || !isTestRun()
      ? startManagerPresence({
          home: options.home,
          version: installedVersion(options.root ?? root),
          intervalMs: options.heartbeatIntervalMs,
        })
      : null;
  if (presence) server.once("close", () => presence.close());
  const url = origin + "/#" + key;
  // A browser tab cannot tell when it closes; the app window can, and keeps its server until then.
  if (!options.keepOpen) timer = setTimeout(function idle() {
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
  if (open) (options.openBrowser ?? openBrowser)(`${origin}/#open=${openCode}`);
  return { server, url };
}
