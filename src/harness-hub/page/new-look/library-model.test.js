import test from "node:test";
import assert from "node:assert/strict";
import { agoText, boardLead, leaderBoard, matchesQuery, usedText } from "./library-model.js";

const NOW = 1_700_000_000_000;
const use = (parts) => ({ total: 0, chats: 0, helpers: 0, week: 0, month: 0, last: NOW, ...parts });

test("the leader board orders by the chosen span and puts equal counts in name order", () => {
  const uses = {
    gamma: use({ week: 5, month: 1, total: 3 }),
    beta: use({ week: 2, month: 5, total: 3 }),
    alpha: use({ week: 2, month: 7, total: 3 }),
  };
  const names = ["gamma", "beta", "alpha"];
  assert.deepEqual(leaderBoard(uses, names, "week", NOW).rows.map((row) => [row.name, row.count, row.rank]), [
    ["gamma", 5, 1],
    ["alpha", 2, 2],
    ["beta", 2, 3],
  ]);
  assert.deepEqual(leaderBoard(uses, names, "month", NOW).rows.map((row) => row.name), ["alpha", "beta", "gamma"]);
  assert.deepEqual(leaderBoard(uses, names, "total", NOW).rows.map((row) => row.name), ["alpha", "beta", "gamma"]);
});

test("the longest bar has a share of one and the others are measured against it", () => {
  const uses = {
    high: use({ week: 8 }),
    half: use({ week: 4 }),
    quarter: use({ week: 2 }),
  };
  const rows = leaderBoard(uses, ["high", "half", "quarter"], "week", NOW).rows;
  assert.deepEqual(rows.map((row) => [row.name, row.share]), [
    ["high", 1],
    ["half", 0.5],
    ["quarter", 0.25],
  ]);
});

test("a removed thing keeps its place in the board and is marked", () => {
  const uses = { kept: use({ week: 4, total: 4 }), gone: use({ week: 2, total: 2 }) };
  const { rows } = leaderBoard(uses, ["kept"], "week", NOW);
  assert.deepEqual(rows.map((row) => [row.name, row.rank, row.isGone]), [
    ["kept", 1, false],
    ["gone", 2, true],
  ]);
});

test("unused names are listed apart from the rows", () => {
  const uses = {
    used: use({ week: 3, month: 3, total: 3 }),
    "other-span": use({ month: 5, total: 5 }),
  };
  const board = leaderBoard(uses, ["used", "never", "other-span"], "week", NOW);
  assert.deepEqual(board.rows.map((row) => row.name), ["used"]);
  assert.deepEqual(board.unused, ["never", "other-span"]);
});

test("used text says not used yet, who used it and when", () => {
  assert.equal(usedText(undefined, NOW), "Not used yet");
  assert.equal(usedText(use({ total: 0 }), NOW), "Not used yet");
  assert.equal(
    usedText(use({ total: 1, chats: 1, last: NOW - 30_000 }), NOW),
    "Used 1 time (1 by chats), last just now",
  );
  assert.equal(
    usedText(use({ total: 3, helpers: 3, last: NOW - 5 * 60_000 }), NOW),
    "Used 3 times (3 by helpers), last 5 minutes ago",
  );
  assert.equal(
    usedText(use({ total: 2, chats: 1, helpers: 1, last: NOW - 2 * 3600_000 }), NOW),
    "Used 2 times (1 by chats, 1 by helpers), last 2 hours ago",
  );
});

test("time ago shows just now, minutes, hours and days with singular and plural, and a future time is just now", () => {
  const cases = [
    [NOW, "just now"],
    [NOW + 60_000, "just now"],
    [NOW - 59_999, "just now"],
    [NOW - 60_000, "1 minute ago"],
    [NOW - 2 * 60_000, "2 minutes ago"],
    [NOW - 3600_000, "1 hour ago"],
    [NOW - 2 * 3600_000, "2 hours ago"],
    [NOW - 86400_000, "1 day ago"],
    [NOW - 2 * 86400_000, "2 days ago"],
  ];
  for (const [atMs, expected] of cases) assert.equal(agoText(atMs, NOW), expected, `at ${atMs - NOW} ms`);
});

test("the board lead says when counting began, or that nothing has been counted yet", () => {
  assert.equal(
    boardLead("skill", 0, NOW),
    "Nothing is counted yet. The next skill that an agent uses shows up here.",
  );
  assert.equal(
    boardLead("tool", NOW - 2 * 86400_000, NOW),
    "How often your agents used each tool. Counting began 2 days ago.",
  );
});

test("search needs every word and ignores capitals", () => {
  assert.equal(matchesQuery("  RELEASE   notes ", ["Release Notes", "Use before shipping"]), true);
  assert.equal(matchesQuery("notes shipping", ["Release Notes", "Use before shipping"]), true);
  assert.equal(matchesQuery("release german", ["Release Notes"]), false);
  assert.equal(matchesQuery("", ["anything"]), true);
});
