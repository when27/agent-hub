// The routes of the Skills page of Harness Hub: list the skills, read one, save one and remove one.
import { readRequestBody } from "../limited-body.js";
import { readUses } from "../metrics/use-counter.js";
import { isPlainObject } from "./protocol.js";
import { SKILL_TEXT_LIMIT, listSkillFiles, readSkillFile, removeSkillFile, saveSkillFile } from "./skill-files.js";

// The longest text still fits when every character of it is escaped as \uXXXX in JSON.
export const SKILLS_BODY_LIMIT = SKILL_TEXT_LIMIT * 6 + 64 * 1024;
const STATUS_OF_REFUSAL = { REFUSED: 400, CONFLICT: 409 };

export function createSkillRoutes({ places, json, reply, cookieOk, origin, isExiting, now = Date.now }) {
  const allSkills = () => ({ ...listSkillFiles(places), uses: readUses(places.stateDir, { now }), readAt: now() });

  function skillsRoute(res, req) {
    if (req.method !== "GET" || !cookieOk(req)) return reply(res, 403);
    return json(res, 200, allSkills());
  }

  function skillTextRoute(res, req, url) {
    if (req.method !== "GET" || !cookieOk(req)) return reply(res, 403);
    const file = readSkillFile(places, url.searchParams.get("key"));
    return file ? json(res, 200, file) : json(res, 404, { error: "This skill is gone." });
  }

  /** A route that changes something. Its body has a text for each of `fields`. `failed` is for errors that say nothing to the user. */
  const changeRoute = (fields, change, failed) => async (res, req) => {
    if (req.method !== "POST" || !cookieOk(req) || req.headers.origin !== origin()) return reply(res, 403);
    const { text, tooLarge } = await readRequestBody(req, SKILLS_BODY_LIMIT);
    if (tooLarge) return reply(res, 413);
    let body;
    try {
      body = JSON.parse(text);
    } catch { /* answered below */ }
    if (!isPlainObject(body) || !fields.every((field) => typeof body[field] === "string")) return reply(res, 400);
    if (isExiting()) return json(res, 410, { exiting: true });
    try {
      const { key } = await change(places, body);
      return json(res, 200, { ok: true, key, skills: allSkills() });
    } catch (err) {
      const status = STATUS_OF_REFUSAL[err.code];
      return json(res, status ?? 500, { ok: false, error: status ? err.message : failed });
    }
  };

  return {
    skillsRoute,
    skillTextRoute,
    skillsSaveRoute: changeRoute(["key", "name", "description", "text", "revision"], saveSkillFile, "The skill could not be saved."),
    skillsRemoveRoute: changeRoute(["key", "revision"], removeSkillFile, "The skill could not be removed."),
  };
}
