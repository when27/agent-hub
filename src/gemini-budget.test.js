import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BudgetError,
  INPUT_OVERHEAD_TOKENS,
  MODEL_PRICING,
  createBudget,
} from './gemini-budget.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUDGET_MODULE_URL = pathToFileURL(path.join(THIS_DIR, 'gemini-budget.js')).href;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-budget-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-budget-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readPersistedState(dir) {
  const raw = fs.readFileSync(path.join(dir, 'gemini-budget.json'), 'utf8');
  return JSON.parse(raw);
}

function runWorkerProcess({ dir, monthlyUsd, model, inputBytes, maxOutputTokens, usage = null }) {
  return new Promise((resolve, reject) => {
    const workerCode = `
      import { createBudget } from ${JSON.stringify(BUDGET_MODULE_URL)};
      const cfg = ${JSON.stringify({ dir, monthlyUsd, model, inputBytes, maxOutputTokens, usage })};
      const budget = createBudget({
        dir: cfg.dir,
        monthlyUsd: cfg.monthlyUsd,
        now: () => new Date('2026-06-15T12:00:00.000Z'),
      });
      try {
        const settle = budget.reserve(cfg.model, cfg.inputBytes, cfg.maxOutputTokens);
        if (cfg.usage !== null) {
          settle(cfg.usage);
        }
        process.stdout.write('OK\\n');
      } catch (err) {
        process.stdout.write('ERR:' + (err?.code ?? err?.message ?? String(err)) + '\\n');
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited with ${code}: ${stderr || stdout}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

describe('createBudget', () => {
  it('validates configuration, model allowlist, arguments, and clock', () => {
    withTempDir((dir) => {
      assert.throws(() => createBudget(), { code: 'BUDGET_INVALID_CONFIG' });
      assert.throws(() => createBudget({ dir: '' }), { code: 'BUDGET_INVALID_CONFIG' });
      assert.throws(() => createBudget({ dir, monthlyUsd: -1 }), { code: 'BUDGET_INVALID_CONFIG' });
      assert.throws(() => createBudget({ dir, monthlyUsd: Number.NaN }), {
        code: 'BUDGET_INVALID_CONFIG',
      });
      assert.throws(() => createBudget({ dir, monthlyUsd: Number.POSITIVE_INFINITY }), {
        code: 'BUDGET_INVALID_CONFIG',
      });
      assert.throws(() => createBudget({ dir, now: 'not-a-fn' }), {
        code: 'BUDGET_INVALID_CONFIG',
      });

      const budget = createBudget({ dir, now: () => new Date('2026-05-01T00:00:00Z') });

      for (const badModel of [
        'gemini-2.5-flash',
        'models/gemini-3.1-flash-lite',
        'gemini-3.1-flash-lite-preview',
        'toString',
        '__proto__',
        '',
        null,
        123,
      ]) {
        assert.throws(() => budget.reserve(badModel, 100, 100), {
          code: 'BUDGET_UNSUPPORTED_MODEL',
        });
      }

      assert.throws(() => budget.reserve('gemini-3.1-flash-lite', -1, 100), {
        code: 'BUDGET_INVALID_ARGUMENT',
      });
      assert.throws(() => budget.reserve('gemini-3.1-flash-lite', 1.5, 100), {
        code: 'BUDGET_INVALID_ARGUMENT',
      });
      assert.throws(() => budget.reserve('gemini-3.1-flash-lite', 100, -5), {
        code: 'BUDGET_INVALID_ARGUMENT',
      });
      assert.throws(() => budget.reserve('gemini-3.1-flash-lite', 100, Number.NaN), {
        code: 'BUDGET_INVALID_ARGUMENT',
      });

      const badClockBudget = createBudget({ dir, now: () => new Date('invalid') });
      assert.throws(() => badClockBudget.reserve('gemini-3.1-flash-lite', 10, 10), {
        code: 'BUDGET_INVALID_CLOCK',
      });
    });
  });

  it('precharges exact integer nanodollars for both allowlisted models', () => {
    withTempDir((dir) => {
      const budget = createBudget({
        dir,
        monthlyUsd: 10,
        now: () => new Date('2026-04-10T12:00:00Z'),
      });

      // gemini-3.1-flash-lite: (2000 + 1024) * 250 + 500 * 1500 = 756_000 + 750_000 = 1_506_000 ndol
      const expected31 =
        BigInt(2000 + INPUT_OVERHEAD_TOKENS) * MODEL_PRICING['gemini-3.1-flash-lite'].inputNanoPerToken +
        500n * MODEL_PRICING['gemini-3.1-flash-lite'].outputNanoPerToken;
      assert.equal(expected31, 1_506_000n);

      const settle1 = budget.reserve('gemini-3.1-flash-lite', 2000, 500);
      assert.equal(typeof settle1, 'function');
      assert.equal(readPersistedState(dir).monthsNano['2026-04'], '1506000');

      // gemini-3.5-flash-lite: (1000 + 1024) * 300 + 400 * 2500 = 607_200 + 1_000_000 = 1_607_200 ndol
      const expected35 =
        BigInt(1000 + INPUT_OVERHEAD_TOKENS) * MODEL_PRICING['gemini-3.5-flash-lite'].inputNanoPerToken +
        400n * MODEL_PRICING['gemini-3.5-flash-lite'].outputNanoPerToken;
      assert.equal(expected35, 1_607_200n);

      budget.reserve('gemini-3.5-flash-lite', 1000, 400);
      assert.equal(
        readPersistedState(dir).monthsNano['2026-04'],
        (expected31 + expected35).toString()
      );
    });
  });

  it('enforces exact monthly ceiling without modifying ledger on rejection', () => {
    withTempDir((dir) => {
      // Exact cost of reserve('gemini-3.1-flash-lite', 0, 0) = 1024 * 250 = 256_000 ndol ($0.000256)
      const zeroBudget = createBudget({
        dir,
        monthlyUsd: 0,
        now: () => new Date('2026-03-01T00:00:00Z'),
      });
      assert.throws(() => zeroBudget.reserve('gemini-3.1-flash-lite', 0, 0), (err) => {
        assert.ok(err instanceof BudgetError);
        assert.equal(err.code, 'BUDGET_EXCEEDED');
        return true;
      });
      assert.equal(fs.existsSync(path.join(dir, 'gemini-budget.json')), false);

      // Cap allowing exactly 2 reservations of 256_000 ndol = 512_000 ndol ($0.000512)
      const exactBudget = createBudget({
        dir,
        monthlyUsd: 0.000512,
        now: () => new Date('2026-03-01T00:00:00Z'),
      });
      exactBudget.reserve('gemini-3.1-flash-lite', 0, 0);
      exactBudget.reserve('gemini-3.1-flash-lite', 0, 0);
      assert.equal(readPersistedState(dir).monthsNano['2026-03'], '512000');

      assert.throws(() => exactBudget.reserve('gemini-3.1-flash-lite', 0, 0), {
        code: 'BUDGET_EXCEEDED',
      });
      assert.equal(readPersistedState(dir).monthsNano['2026-03'], '512000');
    });
  });

  it('reconciles valid usageMetadata including thoughts, never discounts cached input, and is single-use', () => {
    withTempDir((dir) => {
      const budget = createBudget({
        dir,
        monthlyUsd: 1,
        now: () => new Date('2026-07-01T00:00:00Z'),
      });

      // Reserve (4000 + 1024)*250 + 2000*1500 = 1_256_000 + 3_000_000 = 4_256_000 ndol
      const settle = budget.reserve('gemini-3.1-flash-lite', 4000, 2000);
      assert.equal(readPersistedState(dir).monthsNano['2026-07'], '4256000');

      // Reconcile with cached input (must NOT be discounted) and thoughts (included in total - prompt):
      // input = 1000 * 250 = 250_000
      // output = (1600 - 1000) * 1500 = 600 * 1500 = 900_000 (includes 150 candidates + 450 thoughts)
      // total = 1_150_000 ndol
      settle({
        promptTokenCount: 1000,
        cachedContentTokenCount: 900,
        candidatesTokenCount: 150,
        thoughtsTokenCount: 450,
        totalTokenCount: 1600,
      });
      assert.equal(readPersistedState(dir).monthsNano['2026-07'], '1150000');

      // Second call to settle must be a no-op (no double refund).
      settle({
        promptTokenCount: 1,
        totalTokenCount: 1,
      });
      assert.equal(readPersistedState(dir).monthsNano['2026-07'], '1150000');
    });
  });

  it('never refunds missing, invalid, or inconsistent usageMetadata and keeps failed calls reserved', () => {
    withTempDir((dir) => {
      const budget = createBudget({
        dir,
        monthlyUsd: 1,
        now: () => new Date('2026-08-01T00:00:00Z'),
      });

      const invalidPayloads = [
        undefined,
        null,
        {},
        { promptTokenCount: 10 },
        { totalTokenCount: 20 },
        { promptTokenCount: -1, totalTokenCount: 10 },
        { promptTokenCount: 10.5, totalTokenCount: 20 },
        { promptTokenCount: 50, totalTokenCount: 40 },
        { promptTokenCount: '10', totalTokenCount: '20' },
        {
          // Inconsistent: totalTokenCount omits thoughtsTokenCount
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          thoughtsTokenCount: 80,
          totalTokenCount: 150,
        },
        {
          promptTokenCount: 100,
          thoughtsTokenCount: -5,
          totalTokenCount: 150,
        },
      ];

      // Each reserve('gemini-3.5-flash-lite', 0, 100) = 1024*300 + 100*2500 = 557_200 ndol
      const perReserve = 557_200n;
      let expectedTotal = 0n;

      for (const payload of invalidPayloads) {
        const settle = budget.reserve('gemini-3.5-flash-lite', 0, 100);
        expectedTotal += perReserve;
        settle(payload);
        assert.equal(readPersistedState(dir).monthsNano['2026-08'], expectedTotal.toString());
      }

      // Failed request where settle is never called remains fully reserved.
      budget.reserve('gemini-3.5-flash-lite', 0, 100);
      expectedTotal += perReserve;
      assert.equal(readPersistedState(dir).monthsNano['2026-08'], expectedTotal.toString());
    });
  });

  it('records actual spend when usageMetadata exceeds precharge and blocks subsequent calls', () => {
    withTempDir((dir) => {
      // Cap = 1_000_000 ndol ($0.001)
      const budget = createBudget({
        dir,
        monthlyUsd: 0.001,
        now: () => new Date('2026-09-01T00:00:00Z'),
      });

      // Reserve = 1024*250 + 0 = 256_000 ndol (under cap)
      const settle = budget.reserve('gemini-3.1-flash-lite', 0, 0);

      // Actual usage = 2000*250 + 1000*1500 = 500_000 + 1_500_000 = 2_000_000 ndol (over cap!)
      settle({ promptTokenCount: 2000, totalTokenCount: 3000 });
      assert.equal(readPersistedState(dir).monthsNano['2026-09'], '2000000');

      assert.throws(() => budget.reserve('gemini-3.1-flash-lite', 0, 0), {
        code: 'BUDGET_EXCEEDED',
      });
    });
  });

  it('handles UTC calendar month boundaries, rollover, and in-flight settlement across midnight UTC', () => {
    withTempDir((dir) => {
      let currentNow = new Date('2026-12-31T23:59:59.999Z');
      const budget = createBudget({
        dir,
        monthlyUsd: 0.001, // 1_000_000 ndol
        now: () => currentNow,
      });

      // Reserve 1024*250 + 400*1500 = 256_000 + 600_000 = 856_000 ndol in 2026-12
      const settleAcrossMidnight = budget.reserve('gemini-3.1-flash-lite', 0, 400);
      assert.equal(readPersistedState(dir).monthsNano['2026-12'], '856000');

      // Another reservation in 2026-12 exceeds cap
      assert.throws(() => budget.reserve('gemini-3.1-flash-lite', 0, 0), {
        code: 'BUDGET_EXCEEDED',
      });

      // Roll over 1ms into 2027-01 UTC
      currentNow = new Date('2027-01-01T00:00:00.000Z');

      // New month has full fresh cap
      budget.reserve('gemini-3.1-flash-lite', 0, 400);
      assert.equal(readPersistedState(dir).monthsNano['2027-01'], '856000');

      // Settling the December call after rollover must reconcile 2026-12 and NOT affect 2027-01
      settleAcrossMidnight({ promptTokenCount: 100, totalTokenCount: 200 });
      const state = readPersistedState(dir);
      // 100*250 + 100*1500 = 175_000 ndol
      assert.equal(state.monthsNano['2026-12'], '175000');
      assert.equal(state.monthsNano['2027-01'], '856000');
    });
  });

  it('fails closed on corrupted budget state without overwriting it', () => {
    const corruptPayloads = [
      '',
      '{not-json',
      'null',
      '[]',
      JSON.stringify({ version: 2, monthsNano: {} }),
      JSON.stringify({ version: 1, monthsNano: {}, extra: true }),
      JSON.stringify({ version: 1, monthsNano: { '2026-13': '100' } }),
      JSON.stringify({ version: 1, monthsNano: { '2026-01': '-5' } }),
      JSON.stringify({ version: 1, monthsNano: { '2026-01': 100 } }),
      JSON.stringify({ version: 1, monthsNano: { '2026-01': '12.34' } }),
    ];

    for (const payload of corruptPayloads) {
      withTempDir((dir) => {
        const statePath = path.join(dir, 'gemini-budget.json');
        fs.writeFileSync(statePath, payload, 'utf8');
        const budget = createBudget({
          dir,
          monthlyUsd: 10,
          now: () => new Date('2026-01-15T00:00:00Z'),
        });

        assert.throws(() => budget.reserve('gemini-3.1-flash-lite', 10, 10), {
          code: 'BUDGET_CORRUPTED',
        });
        assert.equal(fs.readFileSync(statePath, 'utf8'), payload);
      });
    }
  });

  it('enforces shared monthly cap safely across concurrent Node processes', async () => {
    await withTempDirAsync(async (dir) => {
      // Each reserve('gemini-3.1-flash-lite', 0, 100) = 1024*250 + 100*1500 = 406_000 ndol
      // Cap = 5 * 406_000 = 2_030_000 ndol ($0.00203) -> exactly 5 of 10 workers may succeed.
      const workers = Array.from({ length: 10 }, () =>
        runWorkerProcess({
          dir,
          monthlyUsd: 0.00203,
          model: 'gemini-3.1-flash-lite',
          inputBytes: 0,
          maxOutputTokens: 100,
        })
      );

      const results = await Promise.all(workers);
      const okCount = results.filter((r) => r === 'OK').length;
      const exceededCount = results.filter((r) => r === 'ERR:BUDGET_EXCEEDED').length;

      assert.equal(okCount, 5, `Expected 5 OK, got results: ${JSON.stringify(results)}`);
      assert.equal(exceededCount, 5, `Expected 5 BUDGET_EXCEEDED, got results: ${JSON.stringify(results)}`);
      assert.equal(readPersistedState(dir).monthsNano['2026-06'], '2030000');
    });
  });

  it('reconciles concurrent multi-process reserve+settle calls accurately', async () => {
    await withTempDirAsync(async (dir) => {
      // 8 concurrent workers each reserve and settle to exact actual cost:
      // prompt=200 (*300 = 60_000) + output=50 (*2500 = 125_000) = 185_000 ndol each
      // Total across 8 workers = 1_480_000 ndol
      const workers = Array.from({ length: 8 }, () =>
        runWorkerProcess({
          dir,
          monthlyUsd: 1,
          model: 'gemini-3.5-flash-lite',
          inputBytes: 1000,
          maxOutputTokens: 500,
          usage: {
            promptTokenCount: 200,
            cachedContentTokenCount: 100,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 30,
            totalTokenCount: 250,
          },
        })
      );

      const results = await Promise.all(workers);
      assert.deepEqual(
        results,
        Array.from({ length: 8 }, () => 'OK')
      );
      assert.equal(readPersistedState(dir).monthsNano['2026-06'], '1480000');
    });
  });
});
