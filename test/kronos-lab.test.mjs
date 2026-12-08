import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROUND_TRIP_COST,
  evaluateTestA,
  evaluateTestB,
  evaluateTestC,
  isCryptoPerpSymbol,
  spearmanRankCorrelation,
} from '../lib/kronos-lab-math.mjs';
import { KronosLabBridge } from '../lib/kronos-lab-bridge.mjs';
import { KronosLabRunner } from '../lib/kronos-lab-runner.mjs';
import { sliceWalkForwardWindow, canonicalLabTf, LAB_TFS } from '../lib/kronos-lab-data.mjs';
import { extractMetaSetups, evaluateTestD } from '../lib/kronos-lab-meta.mjs';
import { startServer } from '../server.mjs';

function makeSeries(count, { startUtc = 1699999200, step = 3600, basePrice = 100, drift = 0.5 } = {}) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const o = basePrice + i * drift;
    const c = o + drift * 0.6;
    out.push({
      time: startUtc + i * step,
      open: o,
      high: Math.max(o, c) + 1,
      low: Math.min(o, c) - 1,
      close: c,
      volume: 1000 + i,
      quoteVolume: (1000 + i) * c,
    });
  }
  return out;
}

console.log('1. TradFi exclusion');
{
  assert.equal(isCryptoPerpSymbol('BTCUSDT'), true);
  assert.equal(isCryptoPerpSymbol('1000PEPEUSDT'), true);
  assert.equal(isCryptoPerpSymbol({ symbol: 'ETHUSDT', contractType: 'PERPETUAL', quoteAsset: 'USDT', status: 'TRADING' }), true);
  assert.equal(isCryptoPerpSymbol({ symbol: 'BTCUSDT_260626', contractType: 'CURRENT_QUARTER', quoteAsset: 'USDT' }), false);
  for (const trad of ['NVDAUSDT', 'TSLAUSDT', 'SPYUSDT', 'QQQUSDT', 'XAUUSDT', 'XAGUSDT', 'CLUSDT', 'BZUSDT', 'SOXLUSDT', 'SOXSUSDT']) {
    assert.equal(isCryptoPerpSymbol(trad), false, `${trad} must be excluded`);
  }
}

console.log('2. No look-ahead window slicing');
{
  const step = 3600;
  const startUtc = 1699999200;
  const bars = makeSeries(120, { startUtc, step });
  const t = startUtc + 80 * step;
  const win = sliceWalkForwardWindow(bars, t, 50, 6, step);
  assert.ok(win);
  assert.equal(win.candles.length, 50);
  for (const c of win.candles) {
    assert.ok(c.time + step <= t, 'no candle with closeTime > t allowed in model input');
  }
  assert.equal(win.future.length, 6);
  assert.equal(win.future[0].time, t);
}

console.log('3. Spearman RankIC & Test B Long-Short P&L with costs');
{
  assert.ok(Math.abs(spearmanRankCorrelation([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) - 1) < 1e-9);
  assert.ok(Math.abs(spearmanRankCorrelation([1, 2, 3, 4, 5], [50, 40, 30, 20, 10]) + 1) < 1e-9);

  // Synthetic 6 rebalances where top-ranked coins consistently outperform bottom-ranked coins
  const rebalances = [];
  for (let r = 0; r < 6; r++) {
    const coins = [];
    for (let c = 0; c < 10; c++) {
      coins.push({
        symbol: `COIN${c}USDT`,
        predRet: (c - 4.5) * 0.01,
        realRet: (c - 4.5) * 0.01, // +0.045 top, -0.045 bottom
        fundingLong: 0,
        pastRet: 0,
      });
    }
    rebalances.push({ time: 1700000000 + r * 3600, coins });
  }
  const resB = evaluateTestB(rebalances, { k: 2 });
  assert.ok(Math.abs(resB.overall.meanIc - 1) < 1e-9);
  assert.equal(resB.pass, true);
  // First rebalance: long avg = (0.045+0.035)/2 = 0.04, short avg = -(-0.045-0.035)/2 = +0.04 -> gross = 0.04
  // Initial turnover = 1.0 (0.5 long + 0.5 short) -> cost = 1.0 * 0.0007 = 0.0007; subsequent rebalances turnover = 0
  assert.ok(Math.abs(resB.overall.longShort.avgReturn - (0.04 - (0.0007 / 6))) < 1e-6);
  assert.ok(ROUND_TRIP_COST === 0.0014);
}

console.log('4. Test C calibration percentage');
{
  const recs = Array.from({ length: 10 }, (_, i) => ({
    time: 1700000000 + i * 3600,
    lastClose: 100,
    predVol: 0.02 + i * 0.005,
    predP10: 98,
    predP90: 102,
    actualRange: 0.01 + i * 0.004,
    actualAbsRet: 0.005 + i * 0.002,
    actualCloseH: i < 8 ? 100 : 105, // exactly 8/10 = 80% inside [98, 102]
    atrVol: 0.02,
    rollingVol: 0.02,
    strategyRet: i % 2 === 0 ? 0.02 : -0.01,
  }));
  const resC = evaluateTestC(recs, { quietPct: 20 });
  assert.equal(resC.overall.calibrationPct, 80);
  assert.equal(resC.overall.calibrationCount, 10);
  assert.ok(resC.overall.corrRange > 0.9);
}

console.log('5. Walk-forward runner: no look-ahead & resume from .jsonl cache');
{
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kronos-lab-test-'));
  try {
    const step = 3600;
    const startUtc = 1699999200;
    const bars = makeSeries(200, { startUtc, step, basePrice: 100, drift: 0.2 });
    let runnerCalls = 0;

    const labBridge = new KronosLabBridge({
      runner: async (req) => {
        runnerCalls++;
        const results = req.windows.map((w) => {
          const last = w.candles[w.candles.length - 1];
          // Verify strictly no candle in w.candles is >= futureTimestamps[0]
          for (const c of w.candles) assert.ok(c.time < w.futureTimestamps[0]);
          return {
            predictions: w.futureTimestamps.map((ts, idx) => ({
              time: ts,
              open: last.close + idx * 0.1,
              high: last.close + idx * 0.1 + 1,
              low: last.close + idx * 0.1 - 1,
              close: last.close + idx * 0.1 + 0.5,
              volume: 100,
            })),
          };
        });
        return { results, device: 'cpu', loadTimeMs: 5 };
      },
    });

    const labRunner = new KronosLabRunner({
      labBridge,
      labDir: tmpDir,
      loadCandlesFn: async () => bars,
      loadFundingFn: async () => [],
    });

    const run1 = await labRunner.startRun({
      test: 'A',
      model: 'Kronos-small',
      symbol: 'BTCUSDT',
      tf: '1h',
      lookback: 40,
      horizon: 4,
      paths: 1,
      fromSec: startUtc + 60 * step,
      toSec: startUtc + 120 * step,
      sampleCount: 5,
    }, { wait: true });

    assert.equal(run1.status, 'completed');
    assert.equal(run1.progress.done, 5);
    const callsAfterFirst = runnerCalls;
    assert.ok(callsAfterFirst >= 1);

    // Resume the exact same runId -> 0 new model calls (100% from .jsonl cache)
    const run2 = await labRunner.startRun({ runId: run1.runId }, { wait: true });
    assert.equal(run2.status, 'completed');
    assert.equal(run2.progress.done, 5);
    assert.equal(runnerCalls, callsAfterFirst, 'resumed run must reuse cached .jsonl forecasts');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

console.log('6. Server HTTP /api/kronos-lab/forecast-batch & /api/kronos-lab/models');
{
  const mockLab = new KronosLabBridge({
    runner: async (req) => ({
      device: 'cpu',
      loadTimeMs: 1,
      results: req.windows.map((w) => ({
        predictions: w.futureTimestamps.map((ts) => ({
          time: ts, open: 100, high: 102, low: 98, close: 101, volume: 50,
        })),
      })),
    }),
  });
  const { server, port } = await startServer({ port: 0, kronosLab: mockLab });
  try {
    const r403 = await fetch(`http://127.0.0.1:${port}/api/kronos-lab/models`);
    assert.equal(r403.status, 403);

    const rModels = await fetch(`http://127.0.0.1:${port}/api/kronos-lab/models`, {
      headers: { 'X-Wickline': '1' },
    });
    assert.equal(rModels.status, 200);
    const mj = await rModels.json();
    assert.ok(mj.models['Kronos-mini']);
    assert.ok(mj.models['Kronos-small']);
    assert.ok(mj.models['Kronos-base']);

    const candles = makeSeries(20, { startUtc: 1700000000, step: 3600 });
    const rBatch = await fetch(`http://127.0.0.1:${port}/api/kronos-lab/forecast-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Wickline': '1' },
      body: JSON.stringify({ model: 'Kronos-small', horizon: 3, windows: [{ symbol: 'BTCUSDT', tf: '1h', candles }] }),
    });
    assert.equal(rBatch.status, 200);
    const bj = await rBatch.json();
    assert.equal(bj.results.length, 1);
    assert.equal(bj.results[0].predictions.length, 3);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

console.log('7. Test D: 30m support & causal Meta-Labeling');
{
  assert.equal(canonicalLabTf('30m'), '30m');
  assert.equal(LAB_TFS['30m'], 1800);

  // Build synthetic 30m trending/wave series with clear breakouts
  const step = 1800;
  const startUtc = 1699999200;
  const bars = [];
  let p = 100;
  for (let i = 0; i < 400; i++) {
    const wave = Math.sin(i / 8) * 1.5;
    const isBreak = i % 25 === 0;
    const o = p;
    const c = o + (isBreak ? 2.5 : 0.05 + wave * 0.1);
    bars.push({
      time: startUtc + i * step,
      open: o,
      high: Math.max(o, c) + 0.8,
      low: Math.min(o, c) - 0.8,
      close: c,
      volume: isBreak ? 3000 : 1000,
      quoteVolume: (isBreak ? 3000 : 1000) * c,
      takerBuyBase: isBreak ? 2100 : 500,
    });
    p = c;
  }
  const { setups } = extractMetaSetups(bars, { btcBars: bars, tfSec: step, horizon: 12 });
  assert.ok(setups.length >= 10, `expected >= 10 setups, got ${setups.length}`);
  const resD = evaluateTestD(setups, { minTrain: 5, probThreshold: 0.5, quietPct: 15 });
  assert.ok(resD.scored.length > 0);
  assert.ok(resD.topFeatures.length > 0);
}

console.log('all kronos lab tests passed');
