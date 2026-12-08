// Offline unit tests for lib/pump-scanner.mjs
import assert from 'node:assert/strict';
import { atr14, detectPump, buildPlan, updateJournalEntry } from '../lib/pump-scanner.mjs';

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

const HOUR = 3600_000;
const BASE_TIME = 1700006400_000; // ms

function makeCandles(count, { basePrice = 100, baseQVol = 1000, pumpPct = 0, pumpQVolMult = 1, openLast = false } = {}) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const openTime = BASE_TIME + i * HOUR;
    const closeTime = openTime + HOUR - 1;
    let c = basePrice;
    let qv = baseQVol;
    if (i >= count - 24 && pumpPct !== 0) {
      const frac = (i - (count - 24) + 1) / 24;
      c = basePrice * (1 + (pumpPct / 100) * frac);
      qv = baseQVol * pumpQVolMult;
    }
    const o = i === 0 ? basePrice : out[i - 1].close;
    out.push({
      openTime,
      closeTime,
      open: o,
      high: Math.max(o, c) + 1,
      low: Math.min(o, c) - 1,
      close: c,
      volume: qv / c,
      quoteVolume: qv,
      isClosed: openLast && i === count - 1 ? false : true,
    });
  }
  return out;
}

console.log('detectPump');
test('fires on +25% move with 4x volume', () => {
  const candles = makeCandles(193, { pumpPct: 25, pumpQVolMult: 4 });
  const r = detectPump(candles, { nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(r.signal, true);
  assert.ok(r.ret24 >= 0.249 && r.ret24 <= 0.251);
  assert.ok(r.volRatio >= 3.99 && r.volRatio <= 4.01);
  assert.ok(r.atr > 0);
});

test('does not fire at +15% move', () => {
  const candles = makeCandles(193, { pumpPct: 15, pumpQVolMult: 4 });
  const r = detectPump(candles, { nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(r.signal, false);
  assert.equal(r.reason, 'ret24');
});

test('does not fire at +25% on 1.5x volume', () => {
  const candles = makeCandles(193, { pumpPct: 25, pumpQVolMult: 1.5 });
  const r = detectPump(candles, { nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(r.signal, false);
  assert.equal(r.reason, 'volume');
});

test('respects 72h cooldown', () => {
  const candles = makeCandles(193, { pumpPct: 25, pumpQVolMult: 4 });
  const sigTime = candles[candles.length - 1].openTime;
  const blocked = detectPump(candles, { lastFiredMs: sigTime - 10 * HOUR, nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(blocked.signal, false);
  assert.equal(blocked.reason, 'cooldown');
  const allowed = detectPump(candles, { lastFiredMs: sigTime - 72 * HOUR, nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(allowed.signal, true);
});

test('ignores the still-open candle', () => {
  // 193 closed candles (flat) + 1 still-open candle with +30% and 5x vol
  const candles = makeCandles(194, { pumpPct: 0, pumpQVolMult: 1 });
  candles[193].close = 130;
  candles[193].quoteVolume = 50000;
  candles[193].isClosed = false;
  const r = detectPump(candles, { nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(r.signal, false);
});

test('flags high funding above 0.1%', () => {
  const candles = makeCandles(193, { pumpPct: 25, pumpQVolMult: 4 });
  const r = detectPump(candles, { lastFundingRate: 0.0015, nowMs: BASE_TIME + 200 * HOUR });
  assert.equal(r.signal, true);
  assert.equal(r.highFunding, true);
});

console.log('buildPlan');
test('computes stop, target, size, and liquidation warning', () => {
  const p = buildPlan({ entry: 100, atr: 5, accountSize: 1000, riskPct: 1, leverage: 3, entryTimeMs: 0 });
  assert.equal(p.stop, 90);
  assert.equal(p.target, 115);
  assert.equal(p.expiryMs, 24 * HOUR);
  assert.equal(p.qty, 1); // risk $10 / $10 stop distance = 1 unit
  assert.equal(p.notional, 100);
  assert.ok(Math.abs(p.margin - 100 / 3) < 1e-9);
  assert.equal(p.liqWarning, false);

  // With 20x leverage, liqPrice = 100 * (1 - 0.05 + 0.005) = 95.5 > stop (90) => liqWarning true
  const pHi = buildPlan({ entry: 100, atr: 5, accountSize: 1000, riskPct: 1, leverage: 20, entryTimeMs: 0 });
  assert.equal(pHi.liqWarning, true);
  assert.equal(pHi.leverageWarning, true);
});

console.log('updateJournalEntry');
const makeEntry = (signalTime = 0) => ({
  id: 'TEST',
  symbol: 'BTCUSDT',
  signalTime,
  status: 'Open',
  plan: { entry: 100, stop: 90, target: 115 },
});

test('TP hit deducts 0.07% per side in R', () => {
  const e = updateJournalEntry(makeEntry(0), [
    { openTime: HOUR, open: 100, high: 116, low: 95, close: 115, isClosed: true },
  ]);
  assert.equal(e.outcome, 'TP');
  assert.equal(e.exitPrice, 115);
  // grossR = 15/10 = 1.5; cost = (100 + 115) * 0.0007 / 10 = 0.01505
  assert.ok(Math.abs(e.r - (1.5 - 0.01505)) < 1e-9);
});

test('SL hit', () => {
  const e = updateJournalEntry(makeEntry(0), [
    { openTime: HOUR, open: 100, high: 105, low: 89, close: 91, isClosed: true },
  ]);
  assert.equal(e.outcome, 'SL');
  assert.equal(e.exitPrice, 90);
  // grossR = -1; cost = (100 + 90) * 0.0007 / 10 = 0.0133
  assert.ok(Math.abs(e.r - (-1 - 0.0133)) < 1e-9);
});

test('stop is checked before target in the same candle', () => {
  const e = updateJournalEntry(makeEntry(0), [
    { openTime: HOUR, open: 100, high: 120, low: 88, close: 110, isClosed: true },
  ]);
  assert.equal(e.outcome, 'SL');
  assert.equal(e.exitPrice, 90);
});

test('gap past stop fills at open', () => {
  const e = updateJournalEntry(makeEntry(0), [
    { openTime: HOUR, open: 100, high: 102, low: 95, close: 96, isClosed: true },
    { openTime: 2 * HOUR, open: 85, high: 92, low: 84, close: 90, isClosed: true },
  ]);
  assert.equal(e.outcome, 'SL');
  assert.equal(e.exitPrice, 85);
});

test('24-candle time exit closes at candle 24 open', () => {
  const candles = [];
  for (let k = 1; k <= 25; k++) {
    candles.push({ openTime: k * HOUR, open: k === 25 ? 105 : 100, high: 106, low: 95, close: 101, isClosed: true });
  }
  const e = updateJournalEntry(makeEntry(0), candles);
  assert.equal(e.outcome, 'Time');
  assert.equal(e.exitPrice, 105);
  assert.ok(Math.abs(e.r - (0.5 - ((100 + 105) * 0.0007) / 10)) < 1e-9);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
if (failed) process.exit(1);
