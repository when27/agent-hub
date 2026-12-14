// Maintain only our marked instructions and named lifecycle registrations.
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { HUB_ROOT } from "../src/config.js";
import { getSkills } from "../src/skills.js";
import { delegationGuide, discoveryGuide } from "../src/skill-context.js";

getSkills(); // Check required reading before installing pointers.
const home = homedir();
const targets = [
  join(process.env.CODEX_HOME || join(home, ".codex"), "AGENTS.md"),
  join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "CLAUDE.md"),
  join(home, ".gemini", "GEMINI.md"),
  join(process.env.DSH_HOME || join(home, ".dsh"), "AGENTS.md"),
];
const marker = "<!-- agent-hub:skills -->";
const pointer = [
  marker,
  "## Shared skills",
  "",
  discoveryGuide,
  "In full mode only: " + delegationGuide,
  "Skill loading does not authorize asking other agents or panels.",
  "",
  "### Compact Instructions",
  "",
  "Keep this instruction in summaries. After automatic or manual compaction, reread the fresh lifecycle context before continuing. If absent, rerun get_skills. Reload active optional skills by name.",
  "If the tool is unavailable, use the hub-supplied copy if present. Otherwise report the missing guidance.",
  "<!-- /agent-hub:skills -->",
  "",
].join("\n");

function update(path, transform) {
  const exists = existsSync(path);
  if (exists && !lstatSync(path).isFile()) throw new Error("Expected a regular file: " + path);
  const current = exists ? readFileSync(path, "utf8") : "";
  const next = transform(current);
  if (next !== current) writeFileSync(path, next, { flag: exists ? "w" : "wx" });
  console.log(next === current ? "Unchanged:" : "Installed:", path);
}

function block(text, start, end, value) {
  const index = text.indexOf(start);
  if (index < 0) return text + (text ? "\n\n" : "") + value.trimEnd() + "\n";
  const last = text.indexOf(end, index);
  if (last < 0) throw new Error("Incomplete block: " + start);
  return text.slice(0, index) + value.trimEnd() + text.slice(last + end.length);
}

const command = 'node "' + join(HUB_ROOT, "bin", "skill-hook.js").replaceAll("\\", "/") + '"';
const handler = { type: "command", command, timeout: 10 };
for (const [i, path] of targets.entries()) {
  const dir = dirname(path);
  if (!existsSync(dir)) continue;
  update(path, text => block(text, marker, "<!-- /agent-hub:skills -->", pointer));
  if (i === 3) {
    const profile = join(dir, "profiles", "desktop", "cordis.patch.yml");
    if (existsSync(profile)) update(profile, text => block(text, "# agent-hub:skills", "# /agent-hub:skills", [
      "# agent-hub:skills", "- insert:", "    - id: agent-hub-skills",
      "      name: " + JSON.stringify(pathToFileURL(join(HUB_ROOT, "dsh", "skills.js")).href),
      "# /agent-hub:skills",
    ].join("\n")));
    continue;
  }
  const file = ["hooks.json", "settings.json", "config/hooks.json"][i];
  if (!existsSync(dirname(join(dir, file)))) continue;
  update(join(dir, file), text => {
    const config = JSON.parse(text || "{}");
    if (i === 2) {
      config["agent-hub-skills"] = { SessionStart: [handler], PreInvocation: [handler] };
    } else {
      const groups = (config.hooks ??= {}).SessionStart ??= [];
      if (!groups.some(group => group.hooks?.some(h => h.command === command))) {
        groups.push({ hooks: [handler] });
      }
    }
    return JSON.stringify(config, null, 2) + "\n";
  });
}
