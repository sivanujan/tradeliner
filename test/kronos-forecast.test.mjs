import assert from 'node:assert/strict';
import http from 'node:http';
import {
  KRONOS_HORIZON,
  KRONOS_LOOKBACK,
  isSupportedForecastMarket,
  prepareForecastCandles,
  summarizeMultiPaths,
  validateForecastOutput,
} from '../public/js/kronos-candles.js';
import { KronosBridge } from '../lib/kronos-bridge.mjs';
import { ForecastController } from '../public/js/kronos-forecast.js';
import { startServer } from '../server.mjs';

function makeBars(count, { startUtc = 1700000400, step = 900, tzOffset = 0, basePrice = 50000 } = {}) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const o = basePrice + i * 2;
    const c = o + 1;
    out.push({
      time: startUtc + i * step + tzOffset,
      open: o,
      high: Math.max(o, c) + 3,
      low: Math.min(o, c) - 3,
      close: c,
      volume: 10 + (i % 5),
    });
  }
  return out;
}

function makePredictions(lastCompletedTime, tfSec, basePrice = 51000) {
  return Array.from({ length: KRONOS_HORIZON }, (_, i) => ({
    time: lastCompletedTime + (i + 1) * tfSec,
    open: basePrice + i,
    high: basePrice + i + 5,
    low: basePrice + i - 5,
    close: basePrice + i + 2,
    volume: 15,
  }));
}

console.log('1. Market & timeframe scope');
assert.equal(isSupportedForecastMarket('BINANCEF:BTCUSDT', '1m').ok, true);
assert.equal(isSupportedForecastMarket('BINANCEF:BTCUSDT', '15m').ok, true);
assert.equal(isSupportedForecastMarket('BINANCEF:ETHUSDT', '1H').ok, true);
assert.equal(isSupportedForecastMarket('BINANCEF:SOLUSDT', '4H').ok, true);
assert.equal(isSupportedForecastMarket('BINANCEF:BTCUSDT', '1D').ok, true);
assert.equal(isSupportedForecastMarket('BINANCE:BTCUSDT', '15m').ok, false, 'spot must be rejected');
assert.equal(isSupportedForecastMarket('YAHOO:AAPL', '1D').ok, false, 'stocks must be rejected');
assert.equal(isSupportedForecastMarket('BINANCEF:BTCUSDT', '5m').ok, false, '5m must be rejected');

console.log('2. Candle selection, forming-bar exclusion, tzOffset, dedupe');
{
  const step = 900;
  const tzOffset = 19800; // +05:30
  const startUtc = 1700000100; // multiple of 900
  const bars = makeBars(405, { startUtc, step, tzOffset });
  // Duplicate an existing bar
  bars.splice(10, 0, { ...bars[10] });
  const lastBarUtc = startUtc + 404 * step;
  const nowSec = lastBarUtc + 120; // last bar (404) is still forming!

  const prep = prepareForecastCandles(bars, { tf: '15m', tzOffset, nowSec });
  assert.equal(prep.ok, true);
  assert.equal(prep.candles.length, KRONOS_LOOKBACK);
  assert.equal(prep.lastCompletedTime, startUtc + 403 * step);
  assert.equal(prep.futureTimestamps.length, 6);
  assert.equal(prep.futureTimestamps[0], startUtc + 404 * step);
  assert.equal(prep.futureTimestamps[5], startUtc + 409 * step);
}

console.log('3. 15m -> 1h UTC aggregation & incomplete bucket dropping');
{
  // Align startUtc to 1h boundary (3600)
  const startUtc = Math.floor(1700000000 / 3600) * 3600;
  // 400 full 1h buckets = 1600 15m bars, plus 2 extra 15m bars forming an incomplete 1h bucket
  const bars15m = makeBars(1602, { startUtc, step: 900 });
  const nowSec = startUtc + 1602 * 900 + 100; // even if nowSec is later, last bucket only has 2 parts!
  const prep = prepareForecastCandles(bars15m, { tf: '1h', nowSec, sourceTfSec: 900 });
  assert.equal(prep.ok, true);
  assert.equal(prep.candles.length, 400);
  assert.equal(prep.droppedIncomplete, 1);
  // Check volume sum of first aggregated 1h bar: 10+11+12+13 = 46
  assert.equal(prep.candles[0].volume, 46);
  assert.equal(prep.candles[0].open, bars15m[0].open);
  assert.equal(prep.candles[0].close, bars15m[3].close);
}

console.log('4. Insufficient history & gaps');
{
  const shortBars = makeBars(120, { startUtc: 1700000100, step: 900 });
  const prepShort = prepareForecastCandles(shortBars, { tf: '15m', nowSec: 1700000100 + 125 * 900 });
  assert.equal(prepShort.ok, false);
  assert.equal(prepShort.have, 120);
  assert.equal(prepShort.required, 400);

  const gappedBars = makeBars(405, { startUtc: 1700000100, step: 900 });
  gappedBars.splice(350, 1); // gap 55 bars from end
  const prepGap = prepareForecastCandles(gappedBars, { tf: '15m', nowSec: 1700000100 + 410 * 900 });
  assert.equal(prepGap.ok, false);
  assert.equal(prepGap.hasGap, true);
  assert.equal(prepGap.have, 54);
}

console.log('5. KronosBridge caching, deduplication, validation, and error propagation');
{
  let calls = 0;
  const bridge = new KronosBridge({
    runner: async ({ candles, futureTimestamps }) => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return {
        device: 'cpu',
        predictions: makePredictions(candles[candles.length - 1].time, futureTimestamps[1] - futureTimestamps[0]),
      };
    },
  });

  const bars = makeBars(400, { startUtc: 1700000100, step: 900 });
  const nowSec = 1700000100 + 401 * 900;

  // Concurrent identical requests -> single runner invocation
  const [r1, r2] = await Promise.all([
    bridge.forecast({ symbol: 'BINANCEF:BTCUSDT', tf: '15m', candles: bars }, { nowSec }),
    bridge.forecast({ symbol: 'BINANCEF:BTCUSDT', tf: '15m', candles: bars }, { nowSec }),
  ]);
  assert.equal(calls, 1);
  assert.equal(r1.predictions.length, 6);
  assert.equal(r2.predictions.length, 6);

  // Subsequent identical request -> served from cache
  const r3 = await bridge.forecast({ symbol: 'BINANCEF:BTCUSDT', tf: '15m', candles: bars }, { nowSec });
  assert.equal(calls, 1);
  assert.equal(r3.cached, true);

  // Different symbol -> new call
  const rEth = await bridge.forecast({ symbol: 'BINANCEF:ETHUSDT', tf: '1h', candles: makeBars(400, { startUtc: 1700000000, step: 3600 }) }, { nowSec: 1700000000 + 401 * 3600 });
  assert.equal(calls, 2);
  assert.equal(rEth.symbol, 'BINANCEF:ETHUSDT');
  assert.equal(rEth.tf, '1h');

  // Invalid output from runner -> rejected
  const badBridge = new KronosBridge({
    runner: async () => ({ device: 'cpu', predictions: [{ time: 1, open: -5, high: 1, low: 2, close: 1, volume: 0 }] }),
  });
  await assert.rejects(
    () => badBridge.forecast({ symbol: 'BINANCEF:BTCUSDT', tf: '15m', candles: bars }, { nowSec }),
    /Invalid Kronos output/
  );

  // Model load failure -> real error propagated
  const failBridge = new KronosBridge({
    runner: async () => { throw Object.assign(new Error('Model download failed: network error'), { status: 502, fix: 'Check internet' }); },
  });
  await assert.rejects(
    () => failBridge.forecast({ symbol: 'BINANCEF:BTCUSDT', tf: '15m', candles: bars }, { nowSec }),
    /Model download failed/
  );
}

console.log('6. ForecastController: auto-update only on candle close & stale response guard');
{
  const step = 900;
  const startUtc = Math.floor((Date.now() / 1000) / step) * step - 405 * step;
  const bars = makeBars(405, { startUtc, step });
  const fakeView = {
    destroyed: false,
    state: { symbol: 'BINANCEF:BTCUSDT', tf: '15m' },
    meta: { tzOffset: 0 },
    bars,
    feed: { canLoadMore: false },
  };

  let rendered = [];
  let fetchCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('/api/forecast')) {
      fetchCount++;
      const body = JSON.parse(opts.body);
      // Simulate slow network for BTCUSDT
      await new Promise((r) => setTimeout(r, 30));
      const lastT = body.candles[body.candles.length - 1].time;
      return new Response(JSON.stringify({
        symbol: body.symbol,
        tf: body.tf,
        lastCompletedTime: lastT,
        model: 'NeoQuasar/Kronos-small',
        predictions: makePredictions(lastT, body.tf === '1h' ? 3600 : 900),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ stage: 'predicting', message: 'working' }), { status: 200 });
  };

  try {
    const ctrl = new ForecastController(fakeView, {
      onRender: (p) => { rendered = p.candles || []; },
    });

    assert.equal(ctrl.autoUpdate, false, 'autoUpdate must start OFF');
    await ctrl.run();
    assert.equal(fetchCount, 1);
    assert.equal(rendered.length, 6);

    // Tick on currently forming candle -> must NOT rerun even with autoUpdate ON
    ctrl.setAutoUpdate(true);
    bars[bars.length - 1].close += 50;
    ctrl.onCandleUpdate();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(fetchCount, 1, 'forming candle tick must not trigger rerun');

    // Stale response guard: start BTCUSDT forecast, then immediately switch to ETHUSDT 1h
    const latePromise = ctrl.run();
    fakeView.state = { symbol: 'BINANCEF:ETHUSDT', tf: '1h' };
    ctrl.resetForMarketChange();
    assert.equal(rendered.length, 0, 'old forecast cleared on symbol/tf switch');
    const lateResult = await latePromise;
    assert.equal(lateResult, null, 'late response discarded');
    assert.equal(rendered.length, 0, 'late BTC response must not render on ETH chart');
  } finally {
    globalThis.fetch = origFetch;
  }
}

console.log('7. Server HTTP /api/forecast & /api/forecast/status');
{
  const mockBridge = new KronosBridge({
    runner: async ({ candles, futureTimestamps }) => ({
      device: 'cpu',
      predictions: makePredictions(candles[candles.length - 1].time, futureTimestamps[1] - futureTimestamps[0]),
    }),
  });
  const { server, port } = await startServer({ port: 0, kronos: mockBridge });
  try {
    // Missing X-Wickline -> 403
    const r403 = await fetch(`http://127.0.0.1:${port}/api/forecast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r403.status, 403);

    // Valid trusted request -> 200
    const bars = makeBars(400, { startUtc: 1700000100, step: 900 });
    const r200 = await fetch(`http://127.0.0.1:${port}/api/forecast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Wickline': '1' },
      body: JSON.stringify({ symbol: 'BINANCEF:BTCUSDT', tf: '15m', candles: bars }),
    });
    assert.equal(r200.status, 200);
    const json = await r200.json();
    assert.equal(json.symbol, 'BINANCEF:BTCUSDT');
    assert.equal(json.tf, '15m');
    assert.equal(json.predictions.length, 6);

    const rStatus = await fetch(`http://127.0.0.1:${port}/api/forecast/status`, {
      headers: { 'X-Wickline': '1' },
    });
    assert.equal(rStatus.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

console.log('8. 1m 60s intervals & summarizeMultiPaths (P10 <= P50 <= P90, above/below/equal)');
{
  const step = 60;
  const startUtc = 1700000400;
  const bars1m = makeBars(405, { startUtc, step });
  const lastBarUtc = startUtc + 404 * step;
  const prep1m = prepareForecastCandles(bars1m, { tf: '1m', nowSec: lastBarUtc + 10 });
  assert.equal(prep1m.ok, true);
  assert.equal(prep1m.tfSec, 60);
  assert.equal(prep1m.candles.length, 400);
  for (let i = 1; i < prep1m.futureTimestamps.length; i++) {
    assert.equal(prep1m.futureTimestamps[i] - prep1m.futureTimestamps[i - 1], 60);
  }

  // Known 20 paths: 13 end above lastClose (50000), 6 end below, 1 ends equal
  const lastT = prep1m.lastCompletedTime;
  const lastClose = 50000;
  const knownPaths = [];
  for (let p = 0; p < 20; p++) {
    const endClose = p < 13 ? 50010 + p : p < 19 ? 49990 - p : 50000;
    knownPaths.push(Array.from({ length: 6 }, (_, i) => ({
      time: lastT + (i + 1) * 60,
      open: 50000,
      high: 50100,
      low: 49900,
      close: i === 5 ? endClose : 50000 + (p - 10),
      volume: 10,
    })));
  }
  const sum = summarizeMultiPaths(knownPaths, { lastCompletedTime: lastT, lastClose, tfSec: 60 });
  assert.equal(sum.ok, true);
  assert.equal(sum.summary.above, 13);
  assert.equal(sum.summary.below, 6);
  assert.equal(sum.summary.equal, 1);
  assert.equal(sum.summary.total, 20);
  for (const b of sum.bands) {
    assert.ok(b.p10 <= b.p50 && b.p50 <= b.p90, 'P10 <= P50 <= P90 must hold');
  }
}

console.log('9. Non-piling live queue guard & BTCUSDT 1m -> ETHUSDT 15m stale response guard');
{
  const step = 60;
  const startUtc = Math.floor((Date.now() / 1000) / step) * step - 405 * step;
  const bars = makeBars(405, { startUtc, step });
  const fakeView = {
    destroyed: false,
    state: { symbol: 'BINANCEF:BTCUSDT', tf: '1m' },
    meta: { tzOffset: 0 },
    bars,
    feed: { canLoadMore: false },
  };

  let renderedPayload = null;
  let fetchCount = 0;
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('/api/forecast')) {
      fetchCount++;
      const body = JSON.parse(opts.body);
      if (fetchCount === 1) await firstGate;
      const lastT = body.candles[body.candles.length - 1].time;
      const tfSec = body.tf === '1m' ? 60 : 900;
      return new Response(JSON.stringify({
        symbol: body.symbol,
        tf: body.tf,
        mode: body.mode,
        lastCompletedTime: lastT,
        model: 'NeoQuasar/Kronos-small',
        predictions: makePredictions(lastT, tfSec),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ stage: 'predicting', message: 'working' }), { status: 200 });
  };

  try {
    const ctrl = new ForecastController(fakeView, {
      onRender: (p) => { renderedPayload = p; },
    });

    // Start BTCUSDT 1m run (blocks on firstGate)
    const p1 = ctrl.run();
    await Promise.resolve();
    ctrl.setAutoUpdate(true);

    // While first run is in-flight, 2 new 1m candles complete -> must NOT pile up concurrent requests!
    const tNext1 = bars[bars.length - 1].time + 60;
    bars.push({ time: tNext1, open: 50000, high: 50010, low: 49990, close: 50005, volume: 10 });
    ctrl.onCandleUpdate();
    const tNext2 = tNext1 + 60;
    bars.push({ time: tNext2, open: 50005, high: 50015, low: 49995, close: 50010, volume: 10 });
    ctrl.onCandleUpdate();
    assert.equal(fetchCount, 1, 'must not pile up requests while in-flight');
    assert.equal(ctrl.pendingAutoRefresh, true);

    // Now switch to ETHUSDT 15m before firstGate resolves -> stale response must be discarded!
    fakeView.state = { symbol: 'BINANCEF:ETHUSDT', tf: '15m' };
    ctrl.resetForMarketChange();
    releaseFirst();
    const res1 = await p1;
    assert.equal(res1, null, 'BTCUSDT 1m late response discarded after switching to ETHUSDT 15m');
    assert.equal(renderedPayload.candles.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
}

console.log('all kronos forecast tests passed');
