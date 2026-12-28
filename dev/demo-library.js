// Made-up skills of the user and made-up numbers for the Skills and Tools pages of the demos, beside Agent Hub's real
// skills and tools. Everything is copied first, so that the demos never change a real skill.
//   node dev/demo-library.js    writes them to demo-library.json for the native window's demo, after a skill or tool changed
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { writeJsonFile } from "../src/harness-hub/protocol.js";
import { listSkillFiles, saveSkillFile } from "../src/harness-hub/skill-files.js";
import { listHubTools } from "../src/harness-hub/tool-list.js";
import { readUses } from "../src/metrics/use-counter.js";
import { makeDemoPlugins } from "./demo-plugins.js";

const HUB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const NATIVE_DEMO = join(HUB_ROOT, "rust/crates/harness-hub-ui/src/new_look/demo-library.json");
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const RELEASE_NOTES = `# Release notes

## Before you write

- Read the change log since the last version.
- Say what the reader sees first, then why it matters.
- One sentence for each change. No ticket numbers.

## Order

1. New
2. Changed
3. Fixed
4. Upgrading
`;

// [name, uses, by helpers, minutes since the last one]
const SKILL_USES = [
  ["programming-principles", 212, 140, 3], ["testing", 131, 88, 12], ["agent-hub-use", 74, 9, 55],
  ["language-notes/rust", 48, 31, 130], ["auditing", 39, 39, 300], ["debloating", 21, 20, 700], ["my-release-notes", 4, 0, 2900],
];
const TOOL_USES = [
  ["get_skills", 512, 300, 1], ["hybrid_search", 340, 290, 2], ["text_search", 118, 80, 9], ["ask_deepseek", 61, 0, 14],
  ["wait_jobs", 58, 0, 14], ["find_files", 12, 12, 4000],
];

const dayOf = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * MINUTE_MS).toISOString().slice(0, 10);

function makeUses(rows, nowMs) {
  return Object.fromEntries(rows.map(([name, total, helpers, minutesAgo]) => {
    const last = nowMs - minutesAgo * MINUTE_MS;
    const lately = Math.ceil(total / 3);
    const days = { [dayOf(last)]: lately, [dayOf(nowMs - 12 * DAY_MS)]: Math.ceil(total / 1.4) - lately };
    return [name, { chats: total - helpers, helpers, last, days }];
  }));
}

/** Puts them into the made-up hub at `stateDir`. */
export async function makeDemoLibrary(stateDir, nowMs = Date.now()) {
  const skillsRoot = join(stateDir, "made-up-skills");
  cpSync(join(HUB_ROOT, "skills"), skillsRoot, { recursive: true });
  const places = { stateDir, skillsRoot };
  const add = (name, description, text) => saveSkillFile(places, { key: "", name, description, text, revision: "" });
  await add("release-notes", "Use before writing release notes.", RELEASE_NOTES);
  await add("release-notes/german", "", "# In German\n\nSay \"du\", never \"Sie\".\n");
  writeJsonFile(join(stateDir, "local", "use-counts.json"), {
    version: 1, since: nowMs - 40 * DAY_MS, tools: makeUses(TOOL_USES, nowMs), skills: makeUses(SKILL_USES, nowMs),
  });
  // The settings that come with Agent Hub, not the ones on this computer.
  const config = loadConfig(join(HUB_ROOT, "agents.config.json"));
  return { places, listTools: () => listHubTools({ config, stateDir }) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-demo-library-"));
  try {
    const now = Date.now();
    await makeDemoPlugins(stateDir);
    const { places, listTools } = await makeDemoLibrary(stateDir, now);
    const uses = readUses(stateDir, { now: () => now });
    const answers = {
      now, text: RELEASE_NOTES,
      skills: { ...listSkillFiles(places), uses, readAt: now },
      tools: { ...await listTools(), uses, readAt: now },
    };
    writeFileSync(NATIVE_DEMO, `${JSON.stringify(answers, null, 1)}\n`);
    console.log(`Wrote ${readFileSync(NATIVE_DEMO).length} bytes`);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}
