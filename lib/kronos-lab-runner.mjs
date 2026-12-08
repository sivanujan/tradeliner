// Walk-forward evaluation engine for Kronos Lab (Tests A, B, and C).
// Persists every forecast to data/research/kronos-lab/<runId>.jsonl for resumability and caching.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROUND_TRIP_COST,
  computeAtrSeries,
  evaluateTestA,
  evaluateTestB,
  evaluateTestC,
  fundingAdjustment,
} from './kronos-lab-math.mjs';
import {
  LAB_TFS,
  canonicalLabTf,
  getCryptoPerpUniverse,
  hasDonchianBreakoutSignal,
  loadLabCandles,
  loadLabFunding,
  selectTopNUniverseAt,
  sliceWalkForwardWindow,
} from './kronos-lab-data.mjs';
import { evaluateTestD, extractMetaSetups } from './kronos-lab-meta.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LAB_DIR = path.join(path.dirname(HERE), 'data', 'research', 'kronos-lab');

export function forecastCacheKey({ model, lookback, horizon, paths, symbol, tf, t }) {
  return `${model}|${lookback}|${horizon}|${paths}|${symbol}|${tf}|${t}`;
}

export function sampleTestTimes(fromSec, toSec, tfSec, count, { rebalanceStep = null } = {}) {
  const step = rebalanceStep || tfSec;
  const start = Math.ceil(fromSec / tfSec) * tfSec;
  const end = Math.floor(toSec / tfSec) * tfSec;
  if (end <= start) return [];

  if (rebalanceStep) {
    const all = [];
    for (let t = start; t <= end; t += step) all.push(t);
    if (!count || count >= all.length) return all;
    if (count === 1) return [all[0]];
    const out = [];
    for (let i = 0; i < count; i++) {
      const idx = Math.round((i * (all.length - 1)) / (count - 1));
      if (!out.length || out[out.length - 1] !== all[idx]) out.push(all[idx]);
    }
    return out;
  }

  const totalSteps = Math.floor((end - start) / tfSec) + 1;
  const n = Math.min(Math.max(1, count || 50), totalSteps);
  if (n === 1) return [start];
  const out = [];
  for (let i = 0; i < n; i++) {
    const idx = Math.round((i * (totalSteps - 1)) / (n - 1));
    const t = start + idx * tfSec;
    if (!out.length || out[out.length - 1] !== t) out.push(t);
  }
  return out;
}

export class KronosLabRunner {
  constructor({
    labBridge,
    researchStore = null,
    history = null,
    labDir = DEFAULT_LAB_DIR,
    loadCandlesFn = null,
    loadFundingFn = null,
    getUniverseFn = null,
  } = {}) {
    this.labBridge = labBridge;
    this.researchStore = researchStore;
    this.history = history;
    this.labDir = labDir;
    this.loadCandlesFn = loadCandlesFn || ((args) => loadLabCandles({ ...args, researchStore: this.researchStore, history: this.history }));
    this.loadFundingFn = loadFundingFn || ((sym, fromSec, toSec) => loadLabFunding(sym, fromSec, toSec, this.researchStore));
    this.getUniverseFn = getUniverseFn || (() => getCryptoPerpUniverse(this.researchStore));
    this.runs = new Map(); // runId -> state
  }

  _jsonlPath(runId) {
    const safe = String(runId).replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.labDir, `${safe}.jsonl`);
  }

  async _appendJsonl(runId, obj) {
    await fs.mkdir(this.labDir, { recursive: true });
    await fs.appendFile(this._jsonlPath(runId), JSON.stringify(obj) + '\n', 'utf8');
  }

  async _readRunJsonl(runId) {
    const p = this._jsonlPath(runId);
    const text = await fs.readFile(p, 'utf8');
    let meta = null;
    const cached = new Map();
    let summary = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'meta') meta = obj.config;
      else if (obj.type === 'forecast' && obj.key) cached.set(obj.key, obj.data);
      else if (obj.type === 'summary') summary = obj;
    }
    return { meta, cached, summary };
  }

  async listRuns() {
    await fs.mkdir(this.labDir, { recursive: true });
    const files = await fs.readdir(this.labDir).catch(() => []);
    const out = [];
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const runId = f.slice(0, -6);
      const mem = this.runs.get(runId);
      if (mem) {
        out.push(this._publicRunView(mem, { includeSamples: false }));
        continue;
      }
      try {
        const { meta, cached, summary } = await this._readRunJsonl(runId);
        if (!meta) continue;
        out.push({
          runId,
          config: meta,
          status: summary?.status || 'paused',
          progress: summary?.progress || { done: cached.size, total: cached.size, etaSec: 0 },
          device: summary?.device || null,
          loadTimeMs: summary?.loadTimeMs || 0,
          metrics: summary?.metrics || null,
          createdAt: meta.createdAt || null,
        });
      } catch { /* skip corrupt */ }
    }
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  async getRun(runId) {
    const mem = this.runs.get(runId);
    if (mem) return this._publicRunView(mem, { includeSamples: true });
    const { meta, cached, summary } = await this._readRunJsonl(runId);
    if (!meta) return null;
    return {
      runId,
      config: meta,
      status: summary?.status || 'paused',
      progress: summary?.progress || { done: cached.size, total: cached.size, etaSec: 0 },
      device: summary?.device || null,
      loadTimeMs: summary?.loadTimeMs || 0,
      metrics: summary?.metrics || null,
      samples: summary?.samples || [],
    };
  }

  _publicRunView(run, { includeSamples = true } = {}) {
    return {
      runId: run.runId,
      config: run.config,
      status: run.status,
      error: run.error || null,
      progress: { ...run.progress },
      device: run.device || null,
      loadTimeMs: run.loadTimeMs || 0,
      metrics: run.metrics || null,
      ...(includeSamples ? { samples: run.samples || [] } : {}),
    };
  }

  pauseRun(runId) {
    const run = this.runs.get(runId);
    if (!run) return false;
    run.pauseRequested = true;
    return true;
  }

  async startRun(rawConfig = {}, { wait = false } = {}) {
    const resumeId = rawConfig.runId ? String(rawConfig.runId).replace(/[^a-zA-Z0-9_-]/g, '') : null;
    let cached = new Map();
    let config;
    let runId;

    if (resumeId) {
      const existing = await this._readRunJsonl(resumeId).catch(() => null);
      if (existing?.meta) {
        runId = resumeId;
        config = existing.meta;
        cached = existing.cached;
      }
    }

    if (!config) {
      runId = resumeId || `lab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const tf = canonicalLabTf(rawConfig.tf || '15m') || '15m';
      const nowSec = Math.floor(Date.now() / 1000);
      const tfSec = LAB_TFS[tf];
      const defaultFrom = nowSec - Math.min(90 * 86400, 1000 * tfSec);
      config = {
        test: ['A', 'B', 'C', 'D'].includes(rawConfig.test) ? rawConfig.test : 'A',
        model: String(rawConfig.model || 'Kronos-small'),
        symbol: String(rawConfig.symbol || 'BTCUSDT').replace(/^BINANCEF:/i, '').toUpperCase(),
        tf,
        lookback: Math.max(20, Math.min(2048, Number(rawConfig.lookback) || 400)),
        horizon: Math.max(1, Math.min(48, Number(rawConfig.horizon) || 6)),
        paths: Math.max(1, Math.min(50, Number(rawConfig.paths) || 1)),
        universeN: Math.max(2, Math.min(100, Number(rawConfig.universeN) || 30)),
        k: Math.max(0, Number(rawConfig.k ?? (rawConfig.test === 'B' ? 5 : 0))),
        quietPct: Math.max(5, Math.min(80, Number(rawConfig.quietPct) || 20)),
        fromSec: Number(rawConfig.fromSec) || defaultFrom,
        toSec: Number(rawConfig.toSec) || (nowSec - 2 * tfSec),
        sampleCount: Math.max(2, Math.min(500, Number(rawConfig.sampleCount) || 40)),
        T: Number.isFinite(Number(rawConfig.T)) ? Number(rawConfig.T) : 1.0,
        topP: Number.isFinite(Number(rawConfig.topP)) ? Number(rawConfig.topP) : 0.9,
        createdAt: Date.now(),
      };
      await this._appendJsonl(runId, { type: 'meta', config });
    }

    const run = {
      runId,
      config,
      cached,
      status: 'running',
      pauseRequested: false,
      error: null,
      device: null,
      loadTimeMs: 0,
      progress: { done: 0, total: 0, etaSec: null },
      metrics: null,
      samples: [],
    };
    this.runs.set(runId, run);

    const execPromise = this._executeRun(run).catch(async (err) => {
      run.status = 'error';
      run.error = err?.message || String(err);
      await this._appendJsonl(run.runId, {
        type: 'summary',
        status: 'error',
        error: run.error,
        progress: run.progress,
        device: run.device,
        loadTimeMs: run.loadTimeMs,
        metrics: run.metrics,
      }).catch(() => {});
    });

    if (wait) await execPromise;
    return this._publicRunView(run, { includeSamples: wait });
  }

  async _executeRun(run) {
    const cfg = run.config;
    const tfSec = LAB_TFS[cfg.tf];
    const startedAt = Date.now();
    let computeDone = 0;

    const updateEta = () => {
      const rem = Math.max(0, run.progress.total - run.progress.done);
      if (computeDone > 0 && rem > 0) {
        const elapsed = (Date.now() - startedAt) / 1000;
        run.progress.etaSec = Math.round((elapsed / computeDone) * rem);
      } else {
        run.progress.etaSec = 0;
      }
    };

    const runBatchAndCache = async (tasks) => {
      // Split into uncached and cached
      const uncached = [];
      const resolved = new Map();
      for (const task of tasks) {
        const key = forecastCacheKey({
          model: cfg.model,
          lookback: cfg.lookback,
          horizon: cfg.horizon,
          paths: cfg.paths,
          symbol: task.symbol,
          tf: cfg.tf,
          t: task.t,
        });
        if (run.cached.has(key)) {
          resolved.set(key, run.cached.get(key));
          run.progress.done++;
        } else {
          uncached.push({ ...task, key });
        }
      }

      const chunkSize = cfg.paths > 1 ? 1 : 6;
      for (let i = 0; i < uncached.length; i += chunkSize) {
        if (run.pauseRequested) return { paused: true, resolved };
        const chunk = uncached.slice(i, i + chunkSize);
        const batchRes = await this.labBridge.forecastBatch({
          model: cfg.model,
          horizon: cfg.horizon,
          paths: cfg.paths,
          T: cfg.T,
          topP: cfg.topP,
          windows: chunk.map((c) => ({ symbol: c.symbol, tf: cfg.tf, candles: c.window.candles })),
        });
        run.device = batchRes.device || run.device;
        if (batchRes.loadTimeMs) run.loadTimeMs = batchRes.loadTimeMs;

        for (let j = 0; j < chunk.length; j++) {
          const item = chunk[j];
          const out = batchRes.results[j];
          const data = {
            symbol: item.symbol,
            tf: cfg.tf,
            t: item.t,
            lastTime: item.window.lastTime,
            lastClose: item.window.candles[item.window.candles.length - 1].close,
            predictions: out.predictions || null,
            bands: out.bands || null,
            summary: out.summary || null,
          };
          run.cached.set(item.key, data);
          resolved.set(item.key, data);
          await this._appendJsonl(run.runId, { type: 'forecast', key: item.key, data });
          computeDone++;
          run.progress.done++;
        }
        updateEta();
      }
      return { paused: false, resolved };
    };

    if (cfg.test === 'D') {
      // TEST D: Event-Driven Meta-Labeling + Funding + BTC-RS + Volatility (15m/30m+)
      const bars = await this.loadCandlesFn({
        symbol: cfg.symbol,
        tf: cfg.tf,
        fromSec: cfg.fromSec,
        toSec: cfg.toSec,
        lookback: Math.max(60, cfg.lookback),
        horizon: cfg.horizon,
      });
      const btcBars = cfg.symbol === 'BTCUSDT'
        ? bars
        : await this.loadCandlesFn({
            symbol: 'BTCUSDT',
            tf: cfg.tf,
            fromSec: cfg.fromSec,
            toSec: cfg.toSec,
            lookback: Math.max(60, cfg.lookback),
            horizon: cfg.horizon,
          }).catch(() => null);
      const funding = await this.loadFundingFn(cfg.symbol, cfg.fromSec - 7 * 86400, cfg.toSec);

      const { setups, liveCandidate } = extractMetaSetups(bars, {
        btcBars,
        fundingRows: funding,
        tfSec,
        horizon: Math.max(6, cfg.horizon),
      });
      run.progress = { done: setups.length, total: setups.length, etaSec: 0 };

      const probThreshold = cfg.k > 0.3 && cfg.k < 0.95 ? cfg.k : 0.52;
      const resD = evaluateTestD(setups, {
        probThreshold,
        quietPct: cfg.quietPct,
        liveCandidate,
      });

      run.metrics = {
        overall: resD.overall,
        firstHalf: resD.firstHalf,
        secondHalf: resD.secondHalf,
        pass: resD.pass,
        topFeatures: resD.topFeatures,
        liveSignal: resD.liveSignal,
      };
      run.samples = resD.scored.filter((s) => s.taken).slice(-120).map((s) => ({
        symbol: cfg.symbol,
        tf: cfg.tf,
        t: s.time,
        lastTime: s.time,
        lastClose: s.price,
        dir: s.dir,
        setupType: s.setupType,
        metaProb: s.metaProb,
        netRet: s.netRet,
        outcome: s.outcome,
        predictions: [
          { time: s.time + tfSec, open: s.entryPrice, high: Math.max(s.entryPrice, s.tp), low: Math.min(s.entryPrice, s.sl), close: s.exitPrice, volume: 0 },
        ],
      }));
      run.device = 'cpu (meta-js)';
    } else if (cfg.test === 'A' || cfg.test === 'C') {
      const bars = await this.loadCandlesFn({
        symbol: cfg.symbol,
        tf: cfg.tf,
        fromSec: cfg.fromSec,
        toSec: cfg.toSec,
        lookback: cfg.lookback,
        horizon: cfg.horizon,
      });
      const funding = await this.loadFundingFn(cfg.symbol, cfg.fromSec, cfg.toSec);
      const times = sampleTestTimes(cfg.fromSec, cfg.toSec, tfSec, cfg.sampleCount);
      const tasks = [];
      for (const t of times) {
        const w = sliceWalkForwardWindow(bars, t, cfg.lookback, cfg.horizon, tfSec);
        if (w) tasks.push({ symbol: cfg.symbol, t, window: w });
      }
      run.progress = { done: 0, total: tasks.length, etaSec: null };
      const { paused, resolved } = await runBatchAndCache(tasks);
      if (paused) {
        run.status = 'paused';
        await this._appendJsonl(run.runId, { type: 'summary', status: 'paused', progress: run.progress, device: run.device, loadTimeMs: run.loadTimeMs });
        return;
      }

      if (cfg.test === 'A') {
        const records = [];
        for (const task of tasks) {
          const fc = resolved.get(forecastCacheKey({
            model: cfg.model, lookback: cfg.lookback, horizon: cfg.horizon, paths: cfg.paths,
            symbol: task.symbol, tf: cfg.tf, t: task.t,
          }));
          if (!fc) continue;
          const atrArr = computeAtrSeries(task.window.candles, 14);
          const atr = atrArr[atrArr.length - 1];
          const lastCandle = task.window.candles[task.window.candles.length - 1];
          const prevCandle = task.window.candles[task.window.candles.length - 2];
          const fut = task.window.future;
          const pred1 = fc.bands ? fc.bands[0].p50 : fc.predictions[0].close;
          const predH = fc.bands ? fc.bands[cfg.horizon - 1].p50 : fc.predictions[cfg.horizon - 1].close;
          const fundLong = fundingAdjustment(funding, fut[0].time, fut[fut.length - 1].time + tfSec, 1);

          records.push({
            time: task.t,
            lastClose: lastCandle.close,
            entryOpen: fut[0].open,
            step1Close: fut[0].close,
            stepHClose: fut[fut.length - 1].close,
            predStep1Close: pred1,
            predStepHClose: predH,
            atr,
            fundingNetLong: fundLong,
            prevRet: prevCandle ? (lastCandle.close - prevCandle.close) / prevCandle.close : 0,
          });
          if (run.samples.length < 150) run.samples.push(fc);
        }
        run.metrics = evaluateTestA(records, { kAtr: cfg.k });
      } else {
        const records = [];
        for (const task of tasks) {
          const fc = resolved.get(forecastCacheKey({
            model: cfg.model, lookback: cfg.lookback, horizon: cfg.horizon, paths: cfg.paths,
            symbol: task.symbol, tf: cfg.tf, t: task.t,
          }));
          if (!fc) continue;
          const hist = task.window.candles;
          const lastClose = hist[hist.length - 1].close;
          const fut = task.window.future;

          let predVol, predP10 = null, predP90 = null;
          if (fc.bands) {
            const bH = fc.bands[cfg.horizon - 1];
            predP10 = bH.p10;
            predP90 = bH.p90;
            predVol = (bH.p90 - bH.p10) / lastClose;
          } else {
            let hi = -Infinity, lo = Infinity;
            for (const p of fc.predictions) { if (p.high > hi) hi = p.high; if (p.low < lo) lo = p.low; }
            predVol = (hi - lo) / lastClose;
          }

          let actHi = -Infinity, actLo = Infinity;
          for (const f of fut) { if (f.high > actHi) actHi = f.high; if (f.low < actLo) actLo = f.low; }
          const actualCloseH = fut[fut.length - 1].close;
          const actualRange = (actHi - actLo) / lastClose;
          const actualAbsRet = Math.abs(actualCloseH / lastClose - 1);

          const atrArr = computeAtrSeries(hist, 14);
          const atrVol = Number.isFinite(atrArr[atrArr.length - 1]) ? atrArr[atrArr.length - 1] / lastClose : 0;
          const recentRets = [];
          for (let rIdx = Math.max(1, hist.length - 20); rIdx < hist.length; rIdx++) {
            recentRets.push(Math.abs(hist[rIdx].close / hist[rIdx - 1].close - 1));
          }
          const rollingVol = recentRets.length ? recentRets.reduce((a, b) => a + b, 0) / recentRets.length : 0;

          // Donchian breakout signal return over next H bars (or null if no signal)
          let strategyRet = null;
          if (hasDonchianBreakoutSignal(hist)) {
            strategyRet = (actualCloseH - fut[0].open) / fut[0].open - ROUND_TRIP_COST;
          }

          records.push({
            time: task.t,
            lastClose,
            predVol,
            predP10,
            predP90,
            actualRange,
            actualAbsRet,
            actualCloseH,
            atrVol,
            rollingVol,
            strategyRet,
          });
          if (run.samples.length < 150) run.samples.push(fc);
        }
        run.metrics = evaluateTestC(records, { quietPct: cfg.quietPct });
      }
    } else {
      // TEST B: Cross-Sectional Ranking
      const allSyms = await this.getUniverseFn();
      const candidateSyms = allSyms.slice(0, Math.max(cfg.universeN + 15, 45));
      const barsBySym = new Map();
      const fundingBySym = new Map();

      for (const sym of candidateSyms) {
        if (run.pauseRequested) { run.status = 'paused'; return; }
        try {
          const bars = await this.loadCandlesFn({
            symbol: sym,
            tf: cfg.tf,
            fromSec: cfg.fromSec - 30 * 86400, // extra 30d for trailing volume
            toSec: cfg.toSec,
            lookback: cfg.lookback,
            horizon: cfg.horizon,
          });
          if (bars?.length >= cfg.lookback + cfg.horizon) {
            barsBySym.set(sym, bars);
            fundingBySym.set(sym, await this.loadFundingFn(sym, cfg.fromSec, cfg.toSec));
          }
        } catch { /* skip symbol if unavailable */ }
      }

      const times = sampleTestTimes(cfg.fromSec, cfg.toSec, tfSec, cfg.sampleCount, {
        rebalanceStep: cfg.horizon * tfSec,
      });

      const tasks = [];
      const rebMap = new Map();
      for (const t of times) {
        const topSyms = selectTopNUniverseAt(barsBySym, t, tfSec, cfg.universeN);
        const rebCoins = [];
        for (const sym of topSyms) {
          const bars = barsBySym.get(sym);
          const w = sliceWalkForwardWindow(bars, t, cfg.lookback, cfg.horizon, tfSec);
          if (!w) continue;
          tasks.push({ symbol: sym, t, window: w });
          rebCoins.push({ symbol: sym, window: w, funding: fundingBySym.get(sym) || [] });
        }
        if (rebCoins.length >= 2) rebMap.set(t, rebCoins);
      }

      run.progress = { done: 0, total: tasks.length, etaSec: null };
      const { paused, resolved } = await runBatchAndCache(tasks);
      if (paused) {
        run.status = 'paused';
        await this._appendJsonl(run.runId, { type: 'summary', status: 'paused', progress: run.progress, device: run.device, loadTimeMs: run.loadTimeMs });
        return;
      }

      const rebalances = [];
      for (const t of times) {
        const list = rebMap.get(t);
        if (!list) continue;
        const coins = [];
        for (const item of list) {
          const fc = resolved.get(forecastCacheKey({
            model: cfg.model, lookback: cfg.lookback, horizon: cfg.horizon, paths: cfg.paths,
            symbol: item.symbol, tf: cfg.tf, t,
          }));
          if (!fc) continue;
          const lastCandle = item.window.candles[item.window.candles.length - 1];
          const pastIdx = Math.max(0, item.window.candles.length - 1 - cfg.horizon);
          const pastCandle = item.window.candles[pastIdx];
          const fut = item.window.future;
          const predH = fc.bands ? fc.bands[cfg.horizon - 1].p50 : fc.predictions[cfg.horizon - 1].close;
          const realH = fut[fut.length - 1].close;
          const predRet = (predH - lastCandle.close) / lastCandle.close;
          const realRet = (realH - fut[0].open) / fut[0].open;
          const pastRet = pastCandle ? (lastCandle.close - pastCandle.close) / pastCandle.close : 0;
          const fundingLong = fundingAdjustment(item.funding, fut[0].time, fut[fut.length - 1].time + tfSec, 1);
          coins.push({ symbol: item.symbol, predRet, realRet, fundingLong, pastRet });
          if (run.samples.length < 150) run.samples.push(fc);
        }
        if (coins.length >= 2) rebalances.push({ time: t, coins });
      }
      run.metrics = evaluateTestB(rebalances, { k: cfg.k || 5 });
    }

    run.status = 'completed';
    run.progress.etaSec = 0;
    await this._appendJsonl(run.runId, {
      type: 'summary',
      status: 'completed',
      progress: run.progress,
      device: run.device,
      loadTimeMs: run.loadTimeMs,
      metrics: run.metrics,
      samples: run.samples,
    });
  }
}
