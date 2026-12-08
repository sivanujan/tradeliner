// Offline unit tests for lib/research-store.mjs and lib/binance-limiter.mjs
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BinanceLimiter, BinanceRateLimitError } from '../lib/binance-limiter.mjs';
import { ResearchStore, DATASETS, mergePositioningRows, serializeCsv, parseCsv } from '../lib/research-store.mjs';

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

const HOUR = 3600_000;
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wickline-research-'));

try {
  await test('CSV round-trip and incremental append without duplicates', async () => {
    const dir = path.join(tmpDir, 'csv-test');
    const store = new ResearchStore({ dir, logFn: () => {} });

    await store.appendRows('klines-1h', 'BTCUSDT', [
      { openTime: 2 * HOUR, open: 20, high: 22, low: 19, close: 21, baseVolume: 10, quoteVolume: 200, trades: 5, takerBuyBase: 4, takerBuyQuote: 80 },
      { openTime: 1 * HOUR, open: 10, high: 12, low: 9, close: 11, baseVolume: 10, quoteVolume: 100, trades: 5, takerBuyBase: 4, takerBuyQuote: 40 },
    ]);
    // Append overlapping + new row
    await store.appendRows('klines-1h', 'BTCUSDT', [
      { openTime: 2 * HOUR, open: 20, high: 22, low: 19, close: 21, baseVolume: 10, quoteVolume: 200, trades: 5, takerBuyBase: 4, takerBuyQuote: 80 },
      { openTime: 3 * HOUR, open: 30, high: 32, low: 29, close: 31, baseVolume: 10, quoteVolume: 300, trades: 5, takerBuyBase: 4, takerBuyQuote: 120 },
    ]);

    const rows = await store.readDataset('klines-1h', 'BTCUSDT');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.openTime), [HOUR, 2 * HOUR, 3 * HOUR]);

    const rawCsv = await fs.readFile(store.csvPath('klines-1h', 'BTCUSDT'), 'utf8');
    const parsed = parseCsv(rawCsv, DATASETS['klines-1h'].columns, 'openTime');
    assert.equal(parsed.length, 3);
    assert.equal(serializeCsv(DATASETS['klines-1h'].columns, parsed), rawCsv);
  });

  await test('positioning row merge', async () => {
    const merged = mergePositioningRows({
      openInterest: [{ timestamp: 2 * HOUR, sumOpenInterest: '1000', sumOpenInterestValue: '50000' }],
      globalRatio: [{ timestamp: 1 * HOUR, longAccount: '0.6', shortAccount: '0.4', longShortRatio: '1.5' }],
      topPosRatio: [{ timestamp: 2 * HOUR, longPosition: '0.55', shortPosition: '0.45', longShortRatio: '1.22' }],
      topAcctRatio: [{ timestamp: 2 * HOUR, longAccount: '0.52', shortAccount: '0.48', longShortRatio: '1.08' }],
      takerRatio: [{ timestamp: 2 * HOUR, buySellRatio: '1.1', buyVol: '500', sellVol: '450' }],
    });
    assert.equal(merged.length, 2);
    assert.equal(merged[0].time, HOUR);
    assert.equal(merged[0].globalRatio, 1.5);
    assert.equal(merged[1].time, 2 * HOUR);
    assert.equal(merged[1].sumOpenInterest, 1000);
    assert.equal(merged[1].topPosLong, 0.55);
    assert.equal(merged[1].topAcctRatio, 1.08);
    assert.equal(merged[1].takerBuySellRatio, 1.1);
  });

  await test('weight-header throttling pauses until next minute when X-MBX-USED-WEIGHT-1M > 800', async () => {
    let now = Math.floor(1700000000_000 / 60_000) * 60_000 + 10_000; // 10s into minute
    const startNow = now;
    const sleeps = [];
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map([['x-mbx-used-weight-1m', '850']]),
      json: async () => ({ ok: 1 }),
    });
    const limiter = new BinanceLimiter({
      maxInFlight: 2,
      weightLimit: 800,
      fetchFn: mockFetch,
      nowFn: () => now,
      sleepFn: async (ms) => { sleeps.push(ms); now += ms; },
    });

    await limiter.fetchJson('https://fapi.binance.com/test1');
    assert.ok(limiter.weightPausedUntil > startNow);
    await limiter.fetchJson('https://fapi.binance.com/test2');
    assert.equal(sleeps.length, 1);
    assert.equal(sleeps[0], 50_000); // 60s - 10s
  });

  await test('418/429 stops the queue and records banUntil in manifest', async () => {
    const dir = path.join(tmpDir, 'ban-test');
    let now = 1700000000_000;
    let calls = 0;
    const mockFetch = async (url) => {
      calls++;
      if (url.includes('exchangeInfo')) {
        return {
          ok: true, status: 200, headers: new Map(),
          json: async () => ({ symbols: [
            { symbol: 'BTCUSDT', contractType: 'PERPETUAL', quoteAsset: 'USDT', status: 'TRADING' },
            { symbol: 'ETHUSDT', contractType: 'PERPETUAL', quoteAsset: 'USDT', status: 'TRADING' },
          ] }),
        };
      }
      return {
        ok: false, status: 418,
        headers: new Map([['retry-after', '120']]),
        text: async () => 'IP banned',
      };
    };

    const limiter = new BinanceLimiter({ maxInFlight: 2, fetchFn: mockFetch, nowFn: () => now });
    const store = new ResearchStore({ dir, limiter, nowFn: () => now, logFn: () => {} });

    const res = await store.runUpdate();
    assert.equal(res.halted, true);
    assert.equal(res.banUntil, now + 120_000);
    const st = await store.status();
    assert.equal(st.banUntil, now + 120_000);

    // Subsequent update while banned is refused without making any fetch calls
    const beforeCalls = calls;
    const res2 = await store.runUpdate();
    assert.equal(res2.started, false);
    assert.equal(res2.reason, 'banned');
    assert.equal(calls, beforeCalls);

    // Direct normal request while banned throws BinanceRateLimitError
    await assert.rejects(
      () => limiter.fetchJson('https://fapi.binance.com/fapi/v1/klines', { priority: 'normal' }),
      BinanceRateLimitError,
    );
  });

  await test('resume after interruption only fetches from lastTime forward', async () => {
    const dir = path.join(tmpDir, 'resume-test');
    const now = 1700000000_000;
    const klineStartTimes = [];

    const mockFetch = async (url) => {
      if (url.includes('exchangeInfo')) {
        return {
          ok: true, status: 200, headers: new Map(),
          json: async () => ({ symbols: [
            { symbol: 'BTCUSDT', contractType: 'PERPETUAL', quoteAsset: 'USDT', status: 'TRADING' },
          ] }),
        };
      }
      if (url.includes('/fapi/v1/klines')) {
        const u = new URL(url);
        const st = Number(u.searchParams.get('startTime'));
        klineStartTimes.push(st);
        return {
          ok: true, status: 200, headers: new Map(),
          json: async () => [
            [st, '100', '105', '99', '104', '10', st + HOUR - 1, '1040', 5, '5', '520'],
          ],
        };
      }
      return { ok: true, status: 200, headers: new Map(), json: async () => [] };
    };

    const limiter = new BinanceLimiter({ maxInFlight: 2, fetchFn: mockFetch, nowFn: () => now });
    const store1 = new ResearchStore({ dir, limiter, nowFn: () => now, logFn: () => {} });
    const t0 = now - 3 * HOUR;
    await store1.appendRows('klines-1h', 'BTCUSDT', [
      { openTime: t0, open: 95, high: 98, low: 94, close: 97, baseVolume: 5, quoteVolume: 485, trades: 2, takerBuyBase: 2, takerBuyQuote: 194 },
    ]);

    // New ResearchStore instance (simulating server restart) resumes from t0 + HOUR
    const store2 = new ResearchStore({ dir, limiter, nowFn: () => now, logFn: () => {} });
    await store2.runUpdate();
    assert.equal(klineStartTimes[0], t0 + HOUR);
    const rows = await store2.readDataset('klines-1h', 'BTCUSDT');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.openTime), [t0, t0 + HOUR]);
  });
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
if (failed) process.exit(1);
