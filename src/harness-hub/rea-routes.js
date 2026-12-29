// HTTP routes of the optional Reverse Engineer Anything (REA) integration in Harness Hub.
// Status is local-only; actions are serialized and strictly validated; identify results are summarized in a bounded ring.
import os from "node:os";
import { basename } from "node:path";
import { readRequestBody } from "../limited-body.js";
import { isPlainObject } from "./protocol.js";
import {
  REA_CLIENT_IDS, REA_CREDIT, checkReaUpdate, getReaStatus, identifyFile, installRea, removeRea, rollbackRea,
  saveReaSettings, updateRea, validateReaVersion,
} from "../rea/index.js";

const REA_BODY_LIMIT = 4 * 1024;
const REA_ACTION_NAMES = new Set(["check", "install", "update", "rollback", "remove", "settings"]);
const REA_ACTION_FIELDS = new Set(["action", "version", "pin", "autoUpdate", "clients"]);
const RECENT_LIMIT = 10;
const MAX_FILE_PATH_CHARS = 4096;

function cleanError(error, fallback) {
  const text = typeof error?.message === "string" && error.message ? error.message : fallback;
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 300);
}

export function createReaRoutes({ places, json, reply, cookieOk, origin, isExiting, rea, isBusy, now = Date.now }) {
  const recent = [];
  let actionPending = null;
  const stateDir = places?.stateDir;
  const home = os.homedir();
  const handlers = {
    getStatus: typeof rea?.getStatus === "function"
      ? rea.getStatus
      : (options) => getReaStatus({ ...options, stateDir, env: process.env, home }),
    action: typeof rea?.action === "function"
      ? rea.action
      : async (payload) => {
        const common = {
          stateDir,
          env: process.env,
          home,
          now,
          isBusy: typeof isBusy === "function" ? isBusy : undefined,
        };
        if (payload.action === "check") return checkReaUpdate(common);
        if (payload.action === "install") {
          return installRea({ ...common, version: payload.version, pin: payload.pin, autoUpdate: payload.autoUpdate, clients: payload.clients ?? [] });
        }
        if (payload.action === "update") return updateRea({ ...common, force: payload.force === true });
        if (payload.action === "rollback") return rollbackRea(common);
        if (payload.action === "remove") return removeRea({ stateDir, now, env: process.env, home });
        if (payload.action === "settings") {
          const pinnedVersion = payload.pin === true
            ? (payload.version ?? null)
            : payload.pin === false
              ? null
              : payload.version;
          return saveReaSettings({ stateDir, autoUpdate: payload.autoUpdate, pinnedVersion, now });
        }
        return { ok: false, error: "Unknown REA action." };
      },
    identify: typeof rea?.identify === "function"
      ? rea.identify
      : (payload) => identifyFile({ stateDir, ...payload, env: process.env, now }),
  };

  function remember(entry) {
    recent.push(entry);
    while (recent.length > RECENT_LIMIT) recent.shift();
  }

  function summaryOf(result, filePath) {
    const observations = Array.isArray(result?.observations) ? result.observations.length : 0;
    const evidence = Array.isArray(result?.evidence) ? result.evidence.length : 0;
    const warnings = Array.isArray(result?.warnings) ? result.warnings.length : 0;
    return {
      at: now(),
      ok: true,
      fileName: basename(typeof result?.filePath === "string" && result.filePath ? result.filePath : filePath),
      inputHash: typeof result?.inputHash === "string" ? result.inputHash : null,
      reaVersion: typeof result?.reaVersion === "string" ? result.reaVersion : null,
      fileType: typeof result?.fileType === "string" ? result.fileType : "unknown",
      cached: result?.cached === true,
      observationCount: observations,
      evidenceCount: evidence,
      warningCount: warnings,
    };
  }

  async function reaRoute(res, req, url) {
    if (req.method !== "GET" || !cookieOk(req)) return reply(res, 403);
    const refresh = url?.searchParams?.get("refresh") === "1" || url?.searchParams?.get("refresh") === "true";
    try {
      const status = await handlers.getStatus({ stateDir, refresh });
      const body = isPlainObject(status) ? status : {};
      return json(res, 200, {
        ...body,
        credit: body.credit ?? REA_CREDIT,
        recentIdentify: [...recent],
      });
    } catch {
      return json(res, 500, { error: "Could not read REA status.", credit: REA_CREDIT });
    }
  }

  async function readJsonPost(res, req) {
    if (req.method !== "POST" || !cookieOk(req) || req.headers.origin !== origin()) {
      reply(res, 403);
      return null;
    }
    const { text, tooLarge, error } = await readRequestBody(req, REA_BODY_LIMIT);
    if (error) { reply(res, 400); return null; }
    if (tooLarge) { reply(res, 413); return null; }
    let body;
    try { body = JSON.parse(text); } catch { reply(res, 400); return null; }
    if (!isPlainObject(body)) { reply(res, 400); return null; }
    return body;
  }

  async function reaActionRoute(res, req) {
    const body = await readJsonPost(res, req);
    if (!body) return;
    for (const key of Object.keys(body)) {
      if (!REA_ACTION_FIELDS.has(key)) return reply(res, 400);
    }
    if (typeof body.action !== "string" || !REA_ACTION_NAMES.has(body.action)) return reply(res, 400);
    const payload = { action: body.action };
    if (body.version !== undefined) {
      if (typeof body.version !== "string") return json(res, 400, { ok: false, error: "Enter an exact REA version such as 7.2.0." });
      if (!["install", "settings"].includes(body.action)) {
        return json(res, 400, { ok: false, error: "A REA version only works with install or settings." });
      }
      let version;
      try { version = validateReaVersion(body.version); } catch (err) {
        return json(res, 400, { ok: false, error: err.message });
      }
      payload.version = version;
    }
    if (body.pin !== undefined) {
      if (typeof body.pin !== "boolean") return json(res, 400, { ok: false, error: "Expected a pin choice." });
      payload.pin = body.pin;
    }
    if (body.autoUpdate !== undefined) {
      if (typeof body.autoUpdate !== "boolean") {
        return json(res, 400, { ok: false, error: "Expected an automatic update choice." });
      }
      payload.autoUpdate = body.autoUpdate;
    }
    if (body.clients !== undefined) {
      if (!Array.isArray(body.clients) || body.clients.length > REA_CLIENT_IDS.length
        || body.clients.some((id) => typeof id !== "string" || !REA_CLIENT_IDS.includes(id))) {
        return json(res, 400, { ok: false, error: "Unknown REA client selection." });
      }
      payload.clients = [...new Set(body.clients)];
    }
    if (payload.action === "update") payload.force = true;
    if (isExiting()) return json(res, 410, { exiting: true });
    if (actionPending) return json(res, 409, { ok: false, error: "Another REA action is running." });
    const pending = Promise.resolve()
      .then(() => handlers.action(payload))
      .finally(() => {
        if (actionPending === pending) actionPending = null;
      });
    actionPending = pending;
    try {
      const result = await pending;
      const bodyOut = isPlainObject(result) ? { ...result } : { ok: result !== false };
      bodyOut.credit = bodyOut.credit ?? REA_CREDIT;
      if (typeof bodyOut.message !== "string" || !bodyOut.message) {
        bodyOut.message = bodyOut.ok === false
          ? (typeof bodyOut.error === "string" && bodyOut.error ? bodyOut.error : "The REA action failed.")
          : "The REA action finished.";
      }
      return json(res, 200, bodyOut);
    } catch (err) {
      return json(res, 500, {
        ok: false, error: "The REA action failed.", message: "The REA action failed.", credit: REA_CREDIT,
      });
    }
  }

  async function reaIdentifyRoute(res, req) {
    const body = await readJsonPost(res, req);
    if (!body) return;
    for (const key of Object.keys(body)) {
      if (key !== "filePath") return reply(res, 400);
    }
    if (typeof body.filePath !== "string" || !body.filePath.trim() || body.filePath.includes("\0")
      || body.filePath.length > MAX_FILE_PATH_CHARS) {
      return json(res, 400, { ok: false, error: "Enter a file path." });
    }
    if (isExiting()) return json(res, 410, { exiting: true });
    try {
      const result = await handlers.identify({ filePath: body.filePath });
      if (!isPlainObject(result)) throw new Error("REA returned no identification result.");
      const out = { ...result, credit: result.credit ?? REA_CREDIT };
      remember(summaryOf(out, body.filePath));
      return json(res, 200, out);
    } catch (err) {
      const message = cleanError(err, "Could not identify the file.");
      remember({ at: now(), ok: false, fileName: basename(body.filePath), error: message });
      const status = err?.code === "REA_TIMEOUT"
        ? 504
        : err?.code === "REA_FILE_CHANGED"
          ? 409
          : ["REA_INVALID_FILE", "REA_NOT_INSTALLED", "REA_NODE_INCOMPATIBLE"].includes(err?.code)
            ? 400
            : 500;
      return json(res, status, { ok: false, error: status === 500 ? "Could not identify the file." : message, credit: REA_CREDIT });
    }
  }

  return { reaRoute, reaActionRoute, reaIdentifyRoute };
}
