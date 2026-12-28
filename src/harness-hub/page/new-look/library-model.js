// What the Skills and the Tools page share, as plain data: how often each thing was used, and the leader board. The native
// window has the same rules in rust/crates/harness-hub-ui/src/new_look/library/model.rs, compared through
// rust/fixtures/library.json.

export const SPANS = Object.freeze([
  { value: "week", text: "7 days" },
  { value: "month", text: "30 days" },
  { value: "total", text: "All" },
]);

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function countOf(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

export function agoText(atMs, nowMs) {
  const passed = Math.max(0, nowMs - atMs);
  if (passed < MINUTE_MS) return "just now";
  if (passed < HOUR_MS) return `${countOf(Math.floor(passed / MINUTE_MS), "minute", "minutes")} ago`;
  if (passed < DAY_MS) return `${countOf(Math.floor(passed / HOUR_MS), "hour", "hours")} ago`;
  return `${countOf(Math.floor(passed / DAY_MS), "day", "days")} ago`;
}

/** Who used it: people's chats, the helpers they called, or both. */
function usedBy({ chats, helpers }) {
  return [chats > 0 && `${chats} by chats`, helpers > 0 && `${helpers} by helpers`].filter(Boolean).join(", ");
}

/** One thing's own numbers. `entry` is missing while nobody has used it. */
export function usedText(entry, nowMs) {
  if (!entry || entry.total === 0) return "Not used yet";
  return `Used ${countOf(entry.total, "time", "times")} (${usedBy(entry)}), last ${agoText(entry.last, nowMs)}`;
}

/** Things without a use stay out of `rows`: `unused` names them. Something that was removed keeps its place. */
export function leaderBoard(uses, names, span, nowMs) {
  const used = Object.entries(uses).filter(([, entry]) => entry[span] > 0)
    .sort(([nameA, a], [nameB, b]) => b[span] - a[span] || (nameA < nameB ? -1 : 1));
  const most = used.length > 0 ? used[0][1][span] : 0;
  const wasUsed = new Set(used.map(([name]) => name));
  return {
    rows: used.map(([name, entry], index) => ({
      rank: index + 1,
      name,
      count: entry[span],
      share: entry[span] / most,
      details: [span === "total" ? usedBy(entry) : "", `last ${agoText(entry.last, nowMs)}`].filter(Boolean).join(" · "),
      isGone: !names.includes(name),
    })),
    unused: names.filter((name) => !wasUsed.has(name)),
  };
}

/** What stands below the heading of the board. `what` is "skill" or "tool". */
export function boardLead(what, sinceMs, nowMs) {
  if (!sinceMs) return `Nothing is counted yet. The next ${what} that an agent uses shows up here.`;
  return `How often your agents used each ${what}. Counting began ${agoText(sinceMs, nowMs)}.`;
}

/** The rows that a folder shows. A skill with topics can hide them, just as a folder hides its rows. `folded` has ids and keys. */
export function shownRows({ id, rows }, folded) {
  if (folded.has(id)) return [];
  let isHidden = false;
  return rows.map((row, index) => ({ ...row, hasTopics: !row.isTopic && Boolean(rows[index + 1]?.isTopic) })).filter((row) => {
    if (!row.isTopic) isHidden = folded.has(row.key);
    return !row.isTopic || !isHidden;
  });
}

/** What has to be unfolded before the row `key` shows: its folder and, for a topic, its skill. */
export function placesAbove(folders, key) {
  for (const { id, rows } of folders) {
    const index = rows.findIndex((row) => row.key === key);
    if (index < 0) continue;
    const skill = rows[index].isTopic ? rows.slice(0, index).findLast((row) => !row.isTopic) : undefined;
    return skill ? [id, skill.key] : [id];
  }
  return [];
}

export function matchesQuery(query, texts) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = texts.join("\n").toLowerCase();
  return words.every((word) => all.includes(word));
}
