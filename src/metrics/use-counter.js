// How often each tool and skill of the hub is used, for the leader boards of Harness Hub. It keeps the hub's own names of
// them, counts and dates, and never what was asked or answered. A count that can't be written must not disturb a call.
import { existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { HUB_ROOT } from "../config.js";
import { isPlainObject, retryWhileBusy, writeJsonFile } from "../harness-hub/protocol.js";
import { withMutex } from "../locks.js";
import { isTestRun } from "../updater/platform.js";

export const USE_COUNTS_MAX_BYTES = 1024 * 1024;
export const USE_COUNTS_MAX_NAMES = 300;
export const USE_COUNTS_MAX_DAYS = 30;
const VERSION = 1;

const countsFile = (stateDir) => join(stateDir, "local", "use-counts.json");
const noCounts = () => ({ since: 0, tools: new Map(), skills: new Map() });
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/** The local date `daysBack` days before a time, such as "2026-12-28". */
function dayOf(ms, daysBack = 0) {
  const date = new Date(ms);
  date.setDate(date.getDate() - daysBack);
  const twoDigits = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

/** Adds the uses of one tool or skill. Only the newest days stay. */
function addEntry(entries, name, { chats, helpers, last, days }) {
  const old = entries.get(name) ?? { chats: 0, helpers: 0, last: 0, days: {} };
  const sums = new Map(Object.entries(old.days));
  for (const [day, count] of Object.entries(days)) sums.set(day, (sums.get(day) ?? 0) + count);
  entries.set(name, {
    chats: old.chats + chats,
    helpers: old.helpers + helpers,
    last: Math.max(old.last, last),
    days: Object.fromEntries([...sums].sort().slice(-USE_COUNTS_MAX_DAYS)),
  });
}

/** Adds newer counts to older ones. What wasn't used for the longest time goes when there are too many names. */
function addCounts(counts, newer) {
  counts.since ||= newer.since;
  for (const kind of ["tools", "skills"]) {
    for (const [name, entry] of newer[kind]) addEntry(counts[kind], name, entry);
    if (counts[kind].size <= USE_COUNTS_MAX_NAMES) continue;
    const byLastUse = [...counts[kind]].sort(([, left], [, right]) => right.last - left.last);
    counts[kind] = new Map(byLastUse.slice(0, USE_COUNTS_MAX_NAMES));
  }
}

function readEntries(raw) {
  const isEntry = (entry) => isPlainObject(entry) && [entry.chats, entry.helpers, entry.last].every(isCount)
    && isPlainObject(entry.days) && Object.values(entry.days).every(isCount);
  if (!isPlainObject(raw) || !Object.values(raw).every(isEntry)) throw new Error("These are not the hub's counts.");
  return new Map(Object.entries(raw));
}

/** The saved counts, null when there are none yet, or undefined when the file isn't one that the hub wrote. */
function readCounts(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink > 1 || stat.size > USE_COUNTS_MAX_BYTES) return undefined;
  const text = retryWhileBusy(() => readFileSync(file, "utf8")); // one that stays in use is no reason to start over
  try {
    const { version, since, tools, skills } = JSON.parse(text);
    return version === VERSION && isCount(since) ? { since, tools: readEntries(tools), skills: readEntries(skills) } : undefined;
  } catch {
    return undefined;
  }
}

/** The counts for the window: `{ since, tools, skills }`, with 0 and nothing in them while there are none. */
export function readUses(stateDir, { now = Date.now } = {}) {
  let counts;
  try {
    counts = readCounts(countsFile(stateDir));
  } catch { /* in use for longer than a moment: the next look finds them */ }
  const { since, tools, skills } = counts ?? noCounts();
  const nowMs = now();
  const lastDays = Array.from({ length: USE_COUNTS_MAX_DAYS }, (_, daysBack) => dayOf(nowMs, daysBack));
  const sumOf = (days, span) => lastDays.slice(0, span).reduce((sum, day) => sum + (days[day] ?? 0), 0);
  const usesOf = (entries) => Object.fromEntries([...entries].map(([name, { chats, helpers, last, days }]) => [
    name, { total: chats + helpers, chats, helpers, week: sumOf(days, 7), month: sumOf(days, 30), last },
  ]));
  return { since, tools: usesOf(tools), skills: usesOf(skills) };
}

/** Counts in memory and adds the counts to the file at most every `flushMs`, together with other hubs. */
export function createUseCounter({ stateDir, isHelper = false, now = Date.now, flushMs = 1000 }) {
  const isOff = isTestRun() && resolve(stateDir) === HUB_ROOT; // a test never counts in the checkout that it runs in
  const file = countsFile(stateDir);
  let waiting = noCounts();
  let timer = null;
  let writing = Promise.resolve();
  let hadFolder = false;

  async function write() {
    if (waiting.since === 0) return;
    if (hadFolder && !existsSync(stateDir)) return; // deleted since, by an uninstall or a finished test: it must not come back
    const taken = waiting;
    waiting = noCounts();
    try {
      await withMutex(join(stateDir, "locks"), () => {
        const saved = readCounts(file);
        if (saved === undefined) renameSync(file, `${file}.damaged`);
        const counts = saved ?? noCounts();
        addCounts(counts, taken);
        const { since, tools, skills } = counts;
        writeJsonFile(file, { version: VERSION, since, tools: Object.fromEntries(tools), skills: Object.fromEntries(skills) });
      });
    } catch {
      addCounts(taken, waiting); // the next use tries again
      waiting = taken;
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    writing = writing.then(write);
    return writing;
  }

  function count(kind, names) {
    if (isOff || names.length === 0) return;
    hadFolder ||= existsSync(stateDir);
    const last = now();
    const use = { chats: isHelper ? 0 : 1, helpers: isHelper ? 1 : 0, last, days: { [dayOf(last)]: 1 } };
    waiting.since ||= last;
    for (const name of new Set(names)) addEntry(waiting[kind], name, use);
    // Not unref'd: a hub ends by itself once its agent has closed the connection, and the last calls still count.
    timer ??= setTimeout(() => void flush(), flushMs);
  }

  return { countTool: (name) => count("tools", [name]), countSkills: (names) => count("skills", names), flush };
}
