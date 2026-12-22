import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { forRounds } from "../../dev/generated-input.js";
import { cronMatches, nextRun, parseSchedule } from "./schedule.js";

const MINUTE_MS = 60 * 1000;

function withTimeZone(t, zone) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

function iso(ms) {
  return new Date(ms).toISOString();
}

test("cron table in UTC has exact hand-computed next times", (t) => {
  withTimeZone(t, "UTC");
  const cases = [
    ["0 12 * * *", "2026-01-01T11:59:59Z", "2026-01-01T12:00:00.000Z"],
    ["0 12 * * *", "2026-01-01T12:00:00Z", "2026-01-02T12:00:00.000Z"],
    ["*/15 9-10 * * mon-fri", "2026-01-02T09:07:00Z", "2026-01-02T09:15:00.000Z"],
    ["*/15 9-10 * * mon-fri", "2026-01-02T10:45:00Z", "2026-01-05T09:00:00.000Z"],
    ["0 0 1 jan *", "2026-06-15T00:00:00Z", "2027-01-01T00:00:00.000Z"],
    ["0 0 1 1-3/2 *", "2026-01-02T00:00:00Z", "2026-03-01T00:00:00.000Z"],
    ["0 0 13 * 5", "2026-02-01T00:00:00Z", "2026-02-06T00:00:00.000Z"],
    ["0 9 * * sat,sun", "2026-02-02T00:00:00Z", "2026-02-07T09:00:00.000Z"],
    ["0 0 * * 7", "2026-02-02T00:00:00Z", "2026-02-08T00:00:00.000Z"],
  ];
  for (const [text, after, expected] of cases) {
    const schedule = parseSchedule(text);
    assert.ok(!(schedule instanceof Error), `${text}: ${schedule}`);
    const actual = nextRun(schedule, Date.parse(after));
    assert.equal(iso(actual), expected, `${text} after ${after}`);
  }
});

test("leap day is found only when it exists within five years", (t) => {
  withTimeZone(t, "UTC");
  const leap = parseSchedule("0 12 29 2 *");
  assert.equal(iso(nextRun(leap, Date.parse("2026-01-01T00:00:00Z"))), "2028-02-29T12:00:00.000Z");
  assert.equal(iso(nextRun(leap, Date.parse("2028-03-01T00:00:00Z"))), "2032-02-29T12:00:00.000Z");
  const impossible = parseSchedule("0 0 30 2 *");
  const started = performance.now();
  assert.equal(nextRun(impossible, Date.parse("2026-01-01T00:00:00Z")), undefined);
  assert.ok(performance.now() - started < 1000, "an impossible date must not scan minute by minute");
  // 2097 has no leap day within five years (2100 is not a leap year).
  assert.equal(nextRun(leap, Date.parse("2097-03-01T00:00:00Z")), undefined);
});

test("spring forward runs a skipped local time once at the end of the gap", (t) => {
  withTimeZone(t, "America/New_York");
  const schedule = parseSchedule("30 2 * * *");
  // 2026-03-08 02:30 does not exist; clocks jump from 02:00 EST to 03:00 EDT at 07:00Z.
  assert.equal(iso(nextRun(schedule, Date.parse("2026-03-08T06:00:00Z"))), "2026-03-08T07:00:00.000Z");
  assert.equal(iso(nextRun(schedule, Date.parse("2026-03-08T07:00:00Z"))), "2026-03-09T06:30:00.000Z");
  const everyFifteen = parseSchedule("*/15 2 * * *");
  assert.equal(iso(nextRun(everyFifteen, Date.parse("2026-03-08T06:05:00Z"))), "2026-03-08T07:00:00.000Z");
});

test("fall back runs a repeated local time only once at its first occurrence", (t) => {
  withTimeZone(t, "America/New_York");
  const schedule = parseSchedule("30 1 * * *");
  // 2026-11-01 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
  assert.equal(iso(nextRun(schedule, Date.parse("2026-11-01T04:00:00Z"))), "2026-11-01T05:30:00.000Z");
  assert.equal(iso(nextRun(schedule, Date.parse("2026-11-01T05:30:00Z"))), "2026-11-02T06:30:00.000Z");
  const everyMinute = parseSchedule("* 1 * * *");
  // Each 01:xx wall time already ran once in the first pass, so the repeated hour is skipped entirely.
  assert.equal(iso(nextRun(everyMinute, Date.parse("2026-11-01T05:59:00Z"))), "2026-11-02T06:00:00.000Z");
});

test("every schedules are relative intervals", (t) => {
  withTimeZone(t, "UTC");
  const halfHour = parseSchedule("every 30m");
  assert.equal(halfHour.kind, "every");
  assert.equal(halfHour.intervalMs, 30 * MINUTE_MS);
  assert.equal(nextRun(halfHour, 1_700_000_000_000), 1_700_000_000_000 + 30 * MINUTE_MS);
  assert.equal(parseSchedule("every 7d").intervalMs, 7 * 24 * 60 * MINUTE_MS);
  assert.equal(parseSchedule("every 1m").intervalMs, MINUTE_MS);
});

test("invalid fields name the field and are rejected", () => {
  const cases = [
    ["60 * * * *", /minute/],
    ["* 24 * * *", /hour/],
    ["* * 0 * *", /day of month/],
    ["* * 32 * *", /day of month/],
    ["* * * 13 *", /month/],
    ["* * * * 8", /day of week/],
    ["*/0 * * * *", /step/],
    ["0 0 5-2 * *", /range/],
    ["1,,2 * * * *", /empty/],
    ["* * * *", /five/],
    ["nope * * * *", /minute/],
    ["every 0m", /every/],
    ["every 8d", /every/],
    ["every 1s", /every/],
    ["", /empty/],
  ];
  for (const [text, pattern] of cases) {
    const result = parseSchedule(text);
    assert.ok(result instanceof Error, `${text} should be an error`);
    assert.match(result.message, pattern, text);
  }
});

test("property: nextRun is later, matches its fields, and no earlier minute matches", async (t) => {
  withTimeZone(t, "UTC");
  const matches = (schedule, ms) => {
    const date = new Date(ms);
    if (!schedule.months.includes(date.getUTCMonth() + 1)) return false;
    if (!schedule.hours.includes(date.getUTCHours())) return false;
    if (!schedule.minutes.includes(date.getUTCMinutes())) return false;
    const dom = schedule.daysOfMonth.includes(date.getUTCDate());
    const dow = schedule.daysOfWeek.includes(date.getUTCDay());
    if (schedule.dayOfMonthRestricted && schedule.dayOfWeekRestricted) return dom || dow;
    return dom && dow;
  };
  const rounds = await forRounds(100, async (random) => {
    const minute = random.pick(["*", String(random.int(60)), `${random.int(60)},${random.int(60)}`, `*/${1 + random.int(15)}`]);
    const hour = random.pick(["*", String(random.int(24)), `${random.int(12)},${12 + random.int(12)}`]);
    const dom = random.pick([
      "*",
      `${1 + random.int(28)}`,
      `${1 + random.int(28)},${1 + random.int(28)}`,
    ]);
    const dow = random.pick([
      "*",
      String(random.int(7)),
      `${random.int(5)}-${5 + random.int(2)}`,
      "mon-fri",
    ]);
    const text = `${minute} ${hour} ${dom} * ${dow}`;
    const schedule = parseSchedule(text);
    assert.ok(!(schedule instanceof Error), text);
    const after = Date.UTC(2025 + random.int(2), random.int(12), 1 + random.int(28), random.int(24), random.int(60), random.int(60));
    const result = nextRun(schedule, after);
    assert.ok(result !== undefined, `${text} after ${new Date(after).toISOString()}`);
    assert.ok(result > after, "nextRun must be strictly later");
    assert.equal(result % MINUTE_MS, 0, "nextRun lands on a whole minute");
    assert.ok(matches(schedule, result), `result fields must match for ${text}`);
    assert.ok(cronMatches(schedule, result), `cronMatches agrees for ${text}`);
    const first = Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
    for (let candidate = first; candidate < result; candidate += MINUTE_MS) {
      assert.equal(matches(schedule, candidate), false, `earlier match for ${text} at ${new Date(candidate).toISOString()}`);
    }
  });
  assert.equal(rounds, Number(process.env.FUZZ_ROUNDS || 100));
});
