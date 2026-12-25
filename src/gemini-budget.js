import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const INPUT_OVERHEAD_TOKENS = 1024;

// Integer nanodollars (1 USD = 1_000_000_000 nanodollars) per token.
// $0.25 / 1M tokens = 250 ndol/token; $1.50 / 1M tokens = 1500 ndol/token
// $0.30 / 1M tokens = 300 ndol/token; $2.50 / 1M tokens = 2500 ndol/token
export const MODEL_PRICING = Object.freeze({
  'gemini-3.1-flash-lite': Object.freeze({
    inputNanoPerToken: 250n,
    outputNanoPerToken: 1500n,
  }),
  'gemini-3.5-flash-lite': Object.freeze({
    inputNanoPerToken: 300n,
    outputNanoPerToken: 2500n,
  }),
});

const usd = nano => "$" + (Number(nano) / 1e9).toFixed(4);
const MAX_MONTHLY_USD = 1_000_000;
const STATE_VERSION = 1;
const STATE_FILENAME = 'gemini-budget.json';
const LOCK_FILENAME = 'gemini-budget.lock';
const MAX_STORED_MONTHS = 12;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;
const RENAME_RETRIES = 8;

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const NON_NEG_INT_STR_RE = /^(0|[1-9]\d*)$/;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export class BudgetError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'BudgetError';
    this.code = code;
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function usdToNanoFloor(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0 || usd > MAX_MONTHLY_USD) {
    throw new BudgetError(
      'BUDGET_INVALID_CONFIG',
      `monthlyUsd must be a finite number between 0 and ${MAX_MONTHLY_USD}`
    );
  }
  // Use 12 decimal places to neutralize IEEE-754 representation artifacts (e.g. 0.29)
  // while conservatively flooring any sub-nanodollar fractional remainder.
  const fixed = usd.toFixed(12);
  const dot = fixed.indexOf('.');
  const whole = fixed.slice(0, dot);
  const fracNano = fixed.slice(dot + 1, dot + 10);
  return BigInt(whole) * 1_000_000_000n + BigInt(fracNano);
}

function getUtcMonthKey(now) {
  let date;
  try {
    date = now();
  } catch (err) {
    throw new BudgetError('BUDGET_INVALID_CLOCK', 'now() threw an error', { cause: err });
  }
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new BudgetError('BUDGET_INVALID_CLOCK', 'now() must return a valid Date');
  }
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new BudgetError('BUDGET_INVALID_CLOCK', `UTC year out of range: ${year}`);
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function assertNonNegSafeInt(value, name) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new BudgetError(
      'BUDGET_INVALID_ARGUMENT',
      `${name} must be a non-negative safe integer`
    );
  }
}

function getModelPricing(model) {
  if (typeof model !== 'string' || !Object.hasOwn(MODEL_PRICING, model)) {
    throw new BudgetError(
      'BUDGET_UNSUPPORTED_MODEL',
      `Model is not in the Gemini budget allowlist: ${String(model)}`
    );
  }
  return MODEL_PRICING[model];
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseState(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BudgetError('BUDGET_CORRUPTED', 'Budget state file is empty');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new BudgetError('BUDGET_CORRUPTED', 'Budget state file contains invalid JSON', {
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new BudgetError('BUDGET_CORRUPTED', 'Budget state root must be a JSON object');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || parsed.version !== STATE_VERSION || !isPlainObject(parsed.monthsNano)) {
    throw new BudgetError('BUDGET_CORRUPTED', 'Budget state schema is invalid');
  }

  const months = new Map();
  for (const [monthKey, value] of Object.entries(parsed.monthsNano)) {
    if (!MONTH_KEY_RE.test(monthKey)) {
      throw new BudgetError('BUDGET_CORRUPTED', `Invalid month key in budget state: ${monthKey}`);
    }
    if (typeof value !== 'string' || !NON_NEG_INT_STR_RE.test(value)) {
      throw new BudgetError(
        'BUDGET_CORRUPTED',
        `Invalid nanodollar value for month ${monthKey} in budget state`
      );
    }
    months.set(monthKey, BigInt(value));
  }
  return months;
}

function readState(statePath) {
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return new Map();
    }
    throw new BudgetError('BUDGET_CORRUPTED', `Failed to read budget state file: ${err?.message}`, {
      cause: err,
    });
  }
  return parseState(raw);
}

function serializeState(months, preserveMonth) {
  const sortedKeys = Array.from(months.keys()).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const kept = new Set(sortedKeys.slice(0, MAX_STORED_MONTHS));
  if (preserveMonth && months.has(preserveMonth)) {
    kept.add(preserveMonth);
  }
  const monthsNano = {};
  for (const key of Array.from(kept).sort()) {
    const val = months.get(key);
    if (typeof val !== 'bigint' || val < 0n) {
      throw new BudgetError('BUDGET_CORRUPTED', `Refusing to persist negative spend for ${key}`);
    }
    monthsNano[key] = val.toString();
  }
  return `${JSON.stringify({ version: STATE_VERSION, monthsNano }, null, 2)}\n`;
}

function atomicWriteFileSync(dir, targetPath, content) {
  const token = crypto.randomBytes(8).toString('hex');
  const tmpPath = path.join(dir, `.gemini-budget.${process.pid}.${token}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!retryable || attempt >= RENAME_RETRIES) {
          throw err;
        }
        sleepSync(5 * (attempt + 1));
      }
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    if (err instanceof BudgetError) throw err;
    throw new BudgetError('BUDGET_IO_ERROR', `Failed to persist budget state: ${err?.message}`, {
      cause: err,
    });
  }
}

function tryBreakStaleLock(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return;
  }
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs < STALE_LOCK_MS) {
    return;
  }
  const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, stalePath);
  } catch {
    return;
  }
  try {
    fs.unlinkSync(stalePath);
  } catch {
    // Best-effort cleanup of renamed stale lock.
  }
}

function withExclusiveLock(dir, lockPath, fn) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new BudgetError('BUDGET_IO_ERROR', `Failed to ensure budget directory: ${err?.message}`, {
      cause: err,
    });
  }

  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  let backoffMs = 2;
  let winPermRetries = 0;

  while (!acquired) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      fs.closeSync(fd);
      fd = undefined;
      acquired = true;
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close failure.
        }
      }
      const isWinTransient =
        process.platform === 'win32' &&
        err &&
        (err.code === 'EPERM' || err.code === 'EACCES') &&
        winPermRetries < 10;
      if (!err || (err.code !== 'EEXIST' && !isWinTransient)) {
        throw new BudgetError('BUDGET_IO_ERROR', `Failed to acquire budget lock: ${err?.message}`, {
          cause: err,
        });
      }
      if (isWinTransient) {
        winPermRetries += 1;
      } else {
        winPermRetries = 0;
      }
      if (Date.now() >= deadline) {
        throw new BudgetError(
          'BUDGET_LOCK_TIMEOUT',
          `Timed out waiting for budget lock after ${LOCK_TIMEOUT_MS}ms`
        );
      }
      if (err.code === 'EEXIST') {
        tryBreakStaleLock(lockPath);
      }
      const jitter = Math.floor(Math.random() * 4);
      sleepSync(Math.min(backoffMs + jitter, 25));
      backoffMs = Math.min(backoffMs * 2, 20);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Best-effort unlock cleanup.
    }
  }
}

/** { inputTokens, outputTokens } as BigInt, or null when the numbers are missing or contradict each other. */
export function validateUsageMetadata(usageMetadata) {
  if (usageMetadata === null || typeof usageMetadata !== 'object' || Array.isArray(usageMetadata)) {
    return null;
  }
  const { promptTokenCount, totalTokenCount, candidatesTokenCount, thoughtsTokenCount } = usageMetadata;

  if (
    typeof promptTokenCount !== 'number' ||
    !Number.isSafeInteger(promptTokenCount) ||
    promptTokenCount < 0
  ) {
    return null;
  }
  if (
    typeof totalTokenCount !== 'number' ||
    !Number.isSafeInteger(totalTokenCount) ||
    totalTokenCount < 0
  ) {
    return null;
  }
  if (totalTokenCount < promptTokenCount) {
    return null;
  }

  let knownNonPrompt = 0n;
  if (candidatesTokenCount !== undefined) {
    if (
      typeof candidatesTokenCount !== 'number' ||
      !Number.isSafeInteger(candidatesTokenCount) ||
      candidatesTokenCount < 0
    ) {
      return null;
    }
    knownNonPrompt += BigInt(candidatesTokenCount);
  }
  if (thoughtsTokenCount !== undefined) {
    if (
      typeof thoughtsTokenCount !== 'number' ||
      !Number.isSafeInteger(thoughtsTokenCount) ||
      thoughtsTokenCount < 0
    ) {
      return null;
    }
    knownNonPrompt += BigInt(thoughtsTokenCount);
  }

  const inputTokens = BigInt(promptTokenCount);
  const outputTokens = BigInt(totalTokenCount) - inputTokens;
  if (knownNonPrompt > outputTokens) {
    // Inconsistent usageMetadata (e.g. totalTokenCount omitted thoughts or candidates).
    return null;
  }

  return {
    inputTokens,
    outputTokens,
  };
}

export function createBudget({ dir, monthlyUsd = 10, now = () => new Date() } = {}) {
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new BudgetError('BUDGET_INVALID_CONFIG', 'dir must be a non-empty string');
  }
  if (typeof now !== 'function') {
    throw new BudgetError('BUDGET_INVALID_CONFIG', 'now must be a function');
  }

  const capNano = usdToNanoFloor(monthlyUsd);
  const resolvedDir = path.resolve(dir);
  const statePath = path.join(resolvedDir, STATE_FILENAME);
  const lockPath = path.join(resolvedDir, LOCK_FILENAME);

  function reserve(model, inputBytes, maxOutputTokens) {
    const pricing = getModelPricing(model);
    assertNonNegSafeInt(inputBytes, 'inputBytes');
    assertNonNegSafeInt(maxOutputTokens, 'maxOutputTokens');

    const monthKey = getUtcMonthKey(now);
    const estimatedInputTokens = BigInt(inputBytes) + BigInt(INPUT_OVERHEAD_TOKENS);
    const estimatedOutputTokens = BigInt(maxOutputTokens);
    const reservedNano =
      estimatedInputTokens * pricing.inputNanoPerToken +
      estimatedOutputTokens * pricing.outputNanoPerToken;

    withExclusiveLock(resolvedDir, lockPath, () => {
      const months = readState(statePath);
      const currentSpent = months.get(monthKey) ?? 0n;
      const nextSpent = currentSpent + reservedNano;
      if (nextSpent > capNano) {
        throw new BudgetError(
          'BUDGET_EXCEEDED',
          `Monthly Gemini budget cap exceeded for ${monthKey}: ${usd(currentSpent)} already allocated, ${usd(reservedNano)} required, ${usd(capNano)} limit. No request sent.`
        );
      }
      months.set(monthKey, nextSpent);
      atomicWriteFileSync(resolvedDir, statePath, serializeState(months, monthKey));
    });

    let settled = false;
    return function settle(usageMetadata) {
      if (settled) {
        return;
      }

      const validated = validateUsageMetadata(usageMetadata);
      if (!validated) {
        // Missing or invalid usageMetadata: keep full reservation, never refund.
        settled = true;
        return;
      }

      const actualNano =
        validated.inputTokens * pricing.inputNanoPerToken +
        validated.outputTokens * pricing.outputNanoPerToken;
      const deltaNano = actualNano - reservedNano;

      if (deltaNano === 0n) {
        settled = true;
        return;
      }

      withExclusiveLock(resolvedDir, lockPath, () => {
        const months = readState(statePath);
        if (!months.has(monthKey)) {
          throw new BudgetError(
            'BUDGET_CORRUPTED',
            `Expected month ${monthKey} missing during settlement`
          );
        }
        const currentSpent = months.get(monthKey);
        const nextSpent = currentSpent + deltaNano;
        if (nextSpent < 0n) {
          throw new BudgetError(
            'BUDGET_CORRUPTED',
            `Budget state underflow during settlement for ${monthKey}`
          );
        }
        months.set(monthKey, nextSpent);
        atomicWriteFileSync(resolvedDir, statePath, serializeState(months, monthKey));
      });

      settled = true;
    };
  }

  return { reserve };
}
