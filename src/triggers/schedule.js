// Cron and "every" schedules in local time. Parsing is pure; nextRun uses calendar days, never a minute scan over years.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_EVERY_MS = 7 * DAY_MS;
const MAX_YEARS_MS = 5 * 365.2425 * DAY_MS;
const MAX_OFFSET_SAMPLES = [-48, -24, -6, 0, 6, 24, 48];

const MONTHS = Object.freeze({
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
});
const WEEKDAYS = Object.freeze({
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
});

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS },
  { name: "day of week", min: 0, max: 7, names: WEEKDAYS, weekday: true },
];

function valueOf(token, field) {
  const lower = token.toLowerCase();
  if (field.names && Object.hasOwn(field.names, lower)) return { value: field.names[lower] };
  if (!/^\d+$/.test(token)) return { error: `"${token}" is not a number or name` };
  const value = Number(token);
  if (!Number.isSafeInteger(value)) return { error: `"${token}" is not a valid number` };
  return { value };
}

function parseField(raw, field) {
  const label = field.name;
  if (typeof raw !== "string" || raw === "") return new Error(`${label}: field is empty.`);
  const values = new Set();
  for (const part of raw.split(",")) {
    if (!part) return new Error(`${label}: list has an empty item.`);
    const pieces = part.split("/");
    if (pieces.length > 2) return new Error(`${label}: "${part}" has more than one step.`);
    const base = pieces[0];
    let step = 1;
    if (pieces.length === 2) {
      if (!/^\d+$/.test(pieces[1]) || Number(pieces[1]) < 1) {
        return new Error(`${label}: step "${pieces[1]}" must be a positive whole number.`);
      }
      step = Number(pieces[1]);
    }
    let start;
    let end;
    if (base === "*") {
      start = field.min;
      end = field.max;
    } else if (base.includes("-")) {
      const range = base.split("-");
      if (range.length !== 2 || !range[0] || !range[1]) {
        return new Error(`${label}: "${base}" is not a valid range.`);
      }
      const first = valueOf(range[0], field);
      if (first.error) return new Error(`${label}: ${first.error}.`);
      const last = valueOf(range[1], field);
      if (last.error) return new Error(`${label}: ${last.error}.`);
      start = first.value;
      end = last.value;
      // "mon-sun" is a natural whole-week range even though Sunday is 0 on its own.
      if (field.weekday && last.value === 0 && first.value > 0 && range[1].toLowerCase() === "sun") end = 7;
      if (start > end) return new Error(`${label}: range "${base}" goes backwards.`);
    } else {
      const value = valueOf(base, field);
      if (value.error) return new Error(`${label}: ${value.error}.`);
      if (pieces.length === 2) {
        start = value.value;
        end = field.max;
      } else {
        start = value.value;
        end = value.value;
      }
    }
    if (start < field.min || start > field.max || end < field.min || end > field.max) {
      return new Error(`${label}: "${base}" is outside ${field.min}-${field.max}.`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(field.weekday && value === 7 ? 0 : value);
    }
  }
  if (values.size === 0) return new Error(`${label}: field matches no value.`);
  return Array.from(values).sort((a, b) => a - b);
}

function parseEvery(text) {
  const match = /^every\s+(\d+)\s*([mhd])$/i.exec(text);
  if (!match) return new Error('every: use "every Nm", "every Nh" or "every Nd" (1m to 7d).');
  const count = Number(match[1]);
  const unit = match[2].toLowerCase();
  const unitMs = unit === "m" ? MINUTE_MS : unit === "h" ? HOUR_MS : DAY_MS;
  const intervalMs = count * unitMs;
  if (!Number.isSafeInteger(count) || count < 1 || intervalMs < MINUTE_MS || intervalMs > MAX_EVERY_MS) {
    return new Error("every: interval must be between 1m and 7d.");
  }
  return { kind: "every", text, intervalMs };
}

/**
 * Parse a schedule string: five cron fields or "every Nm|Nh|Nd".
 * Returns a schedule object or an Error whose message names the bad field.
 */
export function parseSchedule(text) {
  if (typeof text !== "string") return new Error("schedule: must be text.");
  const trimmed = text.trim();
  if (!trimmed) return new Error("schedule: must not be empty.");
  if (/^every\b/i.test(trimmed)) return parseEvery(trimmed);
  const words = trimmed.split(/\s+/);
  if (words.length !== 5) {
    return new Error("schedule: needs five cron fields: minute hour day-of-month month day-of-week.");
  }
  const parsed = [];
  for (let index = 0; index < FIELDS.length; index += 1) {
    const result = parseField(words[index], FIELDS[index]);
    if (result instanceof Error) return result;
    parsed.push(result);
  }
  return {
    kind: "cron",
    text: trimmed,
    minutes: parsed[0],
    hours: parsed[1],
    daysOfMonth: parsed[2],
    months: parsed[3],
    daysOfWeek: parsed[4],
    dayOfMonthRestricted: words[2] !== "*",
    dayOfWeekRestricted: words[4] !== "*",
  };
}

function localFields(ms) {
  const date = new Date(ms);
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    millisecond: date.getMilliseconds(),
  };
}

// The offset of the local time zone at one instant, in milliseconds east of UTC.
function timeZoneOffset(ms) {
  const fields = localFields(ms);
  return Date.UTC(
    fields.year, fields.month - 1, fields.day,
    fields.hour, fields.minute, fields.second, fields.millisecond,
  ) - ms;
}

// A numeric encoding of the local wall clock, so a forward clock jump is visible as a jump in this number.
function localSerial(ms) {
  const fields = localFields(ms);
  return Date.UTC(
    fields.year, fields.month - 1, fields.day,
    fields.hour, fields.minute, fields.second, fields.millisecond,
  );
}

function sameWallTime(ms, year, month, day, hour, minute) {
  const fields = localFields(ms);
  return fields.year === year && fields.month === month && fields.day === day
    && fields.hour === hour && fields.minute === minute;
}

function wallOccurrences(year, month, day, hour, minute) {
  const serial = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsets = new Set();
  for (const hours of MAX_OFFSET_SAMPLES) offsets.add(timeZoneOffset(serial + hours * HOUR_MS));
  const hits = [];
  for (const offset of offsets) {
    const instant = serial - offset;
    if (sameWallTime(instant, year, month, day, hour, minute) && !hits.includes(instant)) hits.push(instant);
  }
  hits.sort((a, b) => a - b);
  return { serial, hits };
}

// A wall time inside a forward clock jump is run once, at the moment the clock lands after the gap.
function gapEnd(serial) {
  let low = serial - 20 * HOUR_MS;
  let high = serial + 20 * HOUR_MS;
  if (localSerial(low) >= serial) low = serial - 48 * HOUR_MS;
  if (localSerial(high) < serial) high = serial + 48 * HOUR_MS;
  if (localSerial(low) >= serial || localSerial(high) < serial) {
    // An unusual zone change far from the usual range; the best remaining answer is the normalised instant.
    return new Date(Date.UTC(
      new Date(serial).getUTCFullYear(), new Date(serial).getUTCMonth(), new Date(serial).getUTCDate(),
      0, 0, 0,
    )).getTime();
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localSerial(middle) >= serial) high = middle;
    else low = middle;
  }
  return high;
}

function candidateInstant(year, month, day, hour, minute) {
  const { serial, hits } = wallOccurrences(year, month, day, hour, minute);
  // Both clock changes run a wall time at most once; a repeated time uses its earlier occurrence.
  if (hits.length > 0) return hits[0];
  return gapEnd(serial);
}

function dayMatches(schedule, month, dayOfMonth, dayOfWeek) {
  if (!schedule.months.includes(month)) return false;
  const domMatch = schedule.daysOfMonth.includes(dayOfMonth);
  const dowMatch = schedule.daysOfWeek.includes(dayOfWeek);
  // As in cron, OR applies only when both day fields are restricted.
  if (schedule.dayOfMonthRestricted && schedule.dayOfWeekRestricted) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/**
 * The next run strictly after afterMs, in milliseconds, or undefined when none occurs within five years.
 * For an "every" schedule this is simply afterMs plus the interval.
 */
export function nextRun(schedule, afterMs) {
  if (!Number.isFinite(afterMs)) throw new TypeError("afterMs must be a finite number.");
  if (typeof schedule === "string") {
    const parsed = parseSchedule(schedule);
    if (parsed instanceof Error) throw new TypeError(parsed.message);
    schedule = parsed;
  }
  if (!schedule || typeof schedule !== "object") throw new TypeError("schedule must come from parseSchedule.");
  if (schedule.kind === "every") {
    if (!Number.isSafeInteger(schedule.intervalMs) || schedule.intervalMs < MINUTE_MS) {
      throw new TypeError("schedule has an invalid every interval.");
    }
    return afterMs + schedule.intervalMs;
  }
  if (schedule.kind !== "cron") throw new TypeError("schedule must come from parseSchedule.");
  if (!(schedule.minutes instanceof Array) || !(schedule.hours instanceof Array)) {
    throw new TypeError("schedule must come from parseSchedule.");
  }

  const start = new Date(afterMs);
  if (Number.isNaN(start.getTime())) return undefined;
  const startYear = start.getFullYear();
  const startMonth = start.getMonth();
  const startDay = start.getDate();
  // One day earlier covers a fall-back change at midnight; filters below discard anything not later than afterMs.
  let calendarDay = Date.UTC(startYear, startMonth, startDay) - DAY_MS;
  const limitMs = afterMs + MAX_YEARS_MS;
  const maxDays = 5 * 366 + 5;

  for (let dayIndex = 0; dayIndex < maxDays; dayIndex += 1, calendarDay += DAY_MS) {
    const date = new Date(calendarDay);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const dayOfMonth = date.getUTCDate();
    const dayOfWeek = date.getUTCDay();
    if (!dayMatches(schedule, month, dayOfMonth, dayOfWeek)) continue;
    for (const hour of schedule.hours) {
      for (const minute of schedule.minutes) {
        const instant = candidateInstant(year, month, dayOfMonth, hour, minute);
        if (instant > afterMs) {
          if (instant <= limitMs) return instant;
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** Exposed for status text and tests: whether one instant's local wall fields match a cron schedule. */
export function cronMatches(schedule, ms) {
  if (!schedule || schedule.kind !== "cron") return false;
  const fields = localFields(ms);
  if (!schedule.months.includes(fields.month)) return false;
  if (!schedule.hours.includes(fields.hour)) return false;
  if (!schedule.minutes.includes(fields.minute)) return false;
  return dayMatches(schedule, fields.month, fields.day, new Date(ms).getDay());
}
