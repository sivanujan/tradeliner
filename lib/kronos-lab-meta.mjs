// Event-driven Meta-Labeling + Leverage/Funding + BTC Relative Strength + Volatility
// walk-forward engine for 15m/30m (and higher) Binance USDT-M perpetuals.
// Pure ES module, zero external dependencies, strict no-look-ahead.

import {
  ROUND_TRIP_COST,
  computeAtrSeries,
  fundingAdjustment,
  splitByTimeHalf,
  summarizeTradeReturns,
} from './kronos-lab-math.mjs';

export const META_FEATURE_NAMES = [
  'volRatio',
  'atrPct',
  'emaSlopeDir',
  'takerImbDir',
  'fundingCrowdingDir',
  'btcAlign',
  'relStrengthDir',
  'rsiNormDir',
  'setupTypeSweep',
];

function computeEma(values, period) {
  const out = new Array(values.length).fill(NaN);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function computeRsi(closes, period = 14) {
  const n = closes.length;
  const out = new Array(n).fill(50);
  if (n <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

function latestFundingRateAt(fundingRows, timeSec) {
  if (!fundingRows?.length) return 0;
  const ms = timeSec * 1000;
  let rate = 0;
  for (let i = 0; i < fundingRows.length; i++) {
    const t = Number(fundingRows[i].fundingTime);
    if (t <= ms) rate = Number(fundingRows[i].fundingRate || 0);
    else break;
  }
  return rate;
}

/**
 * Simulates a Triple-Barrier trade entered at bar `i + 1` open in `dir` (+1 long, -1 short).
 * TP = entry + dir * tpAtr * atr, SL = entry - dir * slAtr * atr, max hold = `horizon` bars.
 * Strictly uses only bars [i + 1 .. i + horizon].
 */
export function simulateTripleBarrier(bars, i, dir, atr, {
  tpAtr = 2.0,
  slAtr = 1.0,
  horizon = 12,
  tfSec = 900,
  fundingRows = [],
} = {}) {
  const entryIdx = i + 1;
  if (entryIdx >= bars.length || !Number.isFinite(atr) || atr <= 0) return null;
  const entry = bars[entryIdx].open;
  const tp = entry + dir * tpAtr * atr;
  const sl = entry - dir * slAtr * atr;
  const maxIdx = Math.min(bars.length - 1, entryIdx + horizon - 1);

  let exitIdx = maxIdx;
  let exitPrice = bars[maxIdx].close;
  let outcome = 'time';

  for (let k = entryIdx; k <= maxIdx; k++) {
    const b = bars[k];
    if (dir === 1) {
      if (b.low <= sl) { exitIdx = k; exitPrice = sl; outcome = 'sl'; break; }
      if (b.high >= tp) { exitIdx = k; exitPrice = tp; outcome = 'tp'; break; }
    } else {
      if (b.high >= sl) { exitIdx = k; exitPrice = sl; outcome = 'sl'; break; }
      if (b.low <= tp) { exitIdx = k; exitPrice = tp; outcome = 'tp'; break; }
    }
  }

  const grossRet = dir * ((exitPrice - entry) / entry);
  const fund = fundingAdjustment(fundingRows, bars[entryIdx].time, bars[exitIdx].time + tfSec, dir);
  const netRet = grossRet - ROUND_TRIP_COST + fund;

  return {
    entryTime: bars[entryIdx].time,
    exitTime: bars[exitIdx].time + tfSec,
    entryPrice: entry,
    exitPrice,
    tp,
    sl,
    outcome,
    grossRet,
    netRet,
    label: netRet > 0 ? 1 : 0,
  };
}

/**
 * Extracts event-driven Breakout & Liquidity Sweep setups + Crypto-Native & BTC-RS features.
 * Every feature at index `i` uses ONLY data <= `bars[i].time` (zero look-ahead).
 */
export function extractMetaSetups(bars, {
  btcBars = null,
  fundingRows = [],
  tfSec = 900,
  horizon = 12,
  tpAtr = 2.0,
  slAtr = 1.0,
} = {}) {
  const n = bars.length;
  if (n < 60) return { setups: [], liveCandidate: null };

  const closes = bars.map((b) => b.close);
  const ema20 = computeEma(closes, 20);
  const ema50 = computeEma(closes, 50);
  const atr = computeAtrSeries(bars, 14);
  const rsi = computeRsi(closes, 14);

  // Align BTC bars by timestamp for O(1) no-look-ahead lookup
  const btcByTime = new Map();
  let btcEma50 = [];
  if (btcBars?.length >= 55) {
    btcEma50 = computeEma(btcBars.map((b) => b.close), 50);
    for (let j = 0; j < btcBars.length; j++) {
      btcByTime.set(btcBars[j].time, j);
    }
  }

  const setups = [];
  let liveCandidate = null;

  for (let i = 52; i < n; i++) {
    const b = bars[i];
    const curAtr = atr[i];
    if (!Number.isFinite(curAtr) || curAtr <= 0) continue;

    // 20-bar volume average (strictly past [i-20..i-1])
    let volSum = 0;
    let hi20 = -Infinity, lo20 = Infinity;
    for (let k = i - 20; k < i; k++) {
      volSum += bars[k].volume;
      if (bars[k].high > hi20) hi20 = bars[k].high;
      if (bars[k].low < lo20) lo20 = bars[k].low;
    }
    const avgVol = volSum / 20 || 1;
    const volRatio = b.volume / avgVol;

    let hi10 = -Infinity, lo10 = Infinity;
    for (let k = i - 10; k < i; k++) {
      if (bars[k].high > hi10) hi10 = bars[k].high;
      if (bars[k].low < lo10) lo10 = bars[k].low;
    }

    // Event detection: Breakout OR Liquidity Sweep
    let dir = 0;
    let setupType = '';
    if (b.close > hi20 && volRatio >= 1.15 && b.close > ema50[i]) {
      dir = 1; setupType = 'breakout';
    } else if (b.close < lo20 && volRatio >= 1.15 && b.close < ema50[i]) {
      dir = -1; setupType = 'breakout';
    } else if (b.low < lo10 && b.close > lo10 && volRatio >= 1.1) {
      dir = 1; setupType = 'sweep';
    } else if (b.high > hi10 && b.close < hi10 && volRatio >= 1.1) {
      dir = -1; setupType = 'sweep';
    }
    if (!dir) continue;

    // Features (all strictly at bar i, zero look-ahead)
    const atrPct = curAtr / b.close;
    const emaSlopeDir = dir * ((ema20[i] - ema50[i]) / b.close) * 100;
    const takerRatio = b.volume > 0 ? ((b.takerBuyBase ?? b.volume * 0.5) / b.volume) : 0.5;
    const takerImbDir = dir * (takerRatio - 0.5) * 2;
    const fRate = latestFundingRateAt(fundingRows, b.time + tfSec);
    // Negative funding favors longs (short squeeze); positive funding crowds longs
    const fundingCrowdingDir = -dir * fRate * 1000;

    let btcAlign = 0;
    let relStrengthDir = 0;
    const altRet6 = bars[i - 6]?.close ? (b.close / bars[i - 6].close - 1) : 0;
    const bIdx = btcByTime.get(b.time);
    if (bIdx != null && bIdx >= 6) {
      const btcClose = btcBars[bIdx].close;
      const btcTrend = btcClose >= btcEma50[bIdx] ? 1 : -1;
      btcAlign = dir * btcTrend;
      const btcRet6 = btcBars[bIdx - 6]?.close ? (btcClose / btcBars[bIdx - 6].close - 1) : 0;
      relStrengthDir = dir * (altRet6 - btcRet6) * 100;
    }

    const rsiNormDir = dir * ((rsi[i] - 50) / 50);
    const features = [
      Math.min(5, volRatio),
      atrPct * 100,
      Math.max(-5, Math.min(5, emaSlopeDir)),
      takerImbDir,
      Math.max(-5, Math.min(5, fundingCrowdingDir)),
      btcAlign,
      Math.max(-5, Math.min(5, relStrengthDir)),
      rsiNormDir,
      setupType === 'sweep' ? 1 : 0,
    ];

    if (i === n - 1) {
      liveCandidate = {
        time: b.time,
        dir,
        setupType,
        price: b.close,
        atr: curAtr,
        tp: b.close + dir * tpAtr * curAtr,
        sl: b.close - dir * slAtr * curAtr,
        features,
        fundingRate: fRate,
        btcAlign,
        relStrengthDir,
      };
      continue;
    }

    if (i + horizon >= n) continue;
    const trade = simulateTripleBarrier(bars, i, dir, curAtr, {
      tpAtr, slAtr, horizon, tfSec, fundingRows,
    });
    if (!trade) continue;

    setups.push({
      index: i,
      time: b.time,
      closeTime: b.time + tfSec,
      dir,
      setupType,
      price: b.close,
      atr: curAtr,
      atrPct,
      features,
      fundingRate: fRate,
      btcAlign,
      relStrengthDir,
      ...trade,
    });
  }

  return { setups, liveCandidate };
}

/** L2-regularized logistic regression trained via gradient descent on standardized features. */
export function fitLogisticModel(trainSetups, { lr = 0.08, steps = 160, l2 = 0.05 } = {}) {
  const m = trainSetups.length;
  const d = META_FEATURE_NAMES.length;
  const mean = new Array(d).fill(0);
  const std = new Array(d).fill(1);
  for (const s of trainSetups) {
    for (let j = 0; j < d; j++) mean[j] += s.features[j];
  }
  for (let j = 0; j < d; j++) mean[j] /= m || 1;
  for (const s of trainSetups) {
    for (let j = 0; j < d; j++) std[j] += (s.features[j] - mean[j]) ** 2;
  }
  for (let j = 0; j < d; j++) std[j] = Math.sqrt(std[j] / (m || 1)) || 1;

  const X = trainSetups.map((s) => s.features.map((v, j) => (v - mean[j]) / std[j]));
  const y = trainSetups.map((s) => s.label);

  const w = new Array(d).fill(0);
  let b = 0;
  for (let step = 0; step < steps; step++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < m; i++) {
      let z = b;
      for (let j = 0; j < d; j++) z += w[j] * X[i][j];
      const p = 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
      const err = p - y[i];
      gb += err;
      for (let j = 0; j < d; j++) gw[j] += err * X[i][j];
    }
    b -= (lr * gb) / m;
    for (let j = 0; j < d; j++) {
      w[j] -= lr * (gw[j] / m + l2 * w[j]);
    }
  }

  return {
    w,
    b,
    mean,
    std,
    predictProb(features) {
      let z = b;
      for (let j = 0; j < d; j++) {
        z += w[j] * ((features[j] - mean[j]) / std[j]);
      }
      return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
    },
  };
}

/**
 * Runs strict walk-forward Meta-Labeling evaluation:
 * For each setup at time `t`, trains ONLY on past setups whose `exitTime <= t` (no look-ahead).
 * Applies quiet-volatility filter (skip bottom `quietPct`% ATR/Kronos vol) + `metaProb >= probThreshold`.
 */
export function evaluateTestD(setups, {
  minTrain = 25,
  probThreshold = 0.52,
  quietPct = 20,
  liveCandidate = null,
} = {}) {
  const scored = [];
  let lastModel = null;
  let lastTrainCount = 0;

  for (let i = 0; i < setups.length; i++) {
    const cur = setups[i];
    // Strict no-look-ahead: only past setups fully closed before cur.time
    const past = [];
    for (let j = 0; j < i; j++) {
      if (setups[j].exitTime <= cur.time) past.push(setups[j]);
    }
    if (past.length < minTrain) continue;

    // Refit every 5 new completed setups for speed while staying strictly causal
    if (!lastModel || past.length - lastTrainCount >= 5) {
      lastModel = fitLogisticModel(past);
      lastTrainCount = past.length;
    }

    // Causal quiet-volatility threshold from past setups only
    const pastVols = past.map((p) => p.kronosVol ?? p.atrPct).sort((a, b) => a - b);
    const qIdx = Math.min(pastVols.length - 1, Math.max(0, Math.floor((quietPct / 100) * pastVols.length)));
    const quietThresh = pastVols[qIdx];
    const curVol = cur.kronosVol ?? cur.atrPct;

    const metaProb = lastModel.predictProb(cur.features);
    const passQuiet = curVol > quietThresh;
    const taken = metaProb >= probThreshold && passQuiet;
    scored.push({ ...cur, metaProb, passQuiet, taken });
  }

  const evalSlice = (slice) => {
    const baseRets = slice.map((s) => s.netRet);
    const metaRets = slice.filter((s) => s.taken).map((s) => s.netRet);
    let eq = 1;
    const equityCurve = [1];
    for (const r of metaRets) {
      eq *= Math.max(0.01, 1 + r);
      equityCurve.push(eq);
    }
    return {
      base: summarizeTradeReturns(baseRets),
      meta: { ...summarizeTradeReturns(metaRets), equityCurve },
      skipped: slice.length - metaRets.length,
    };
  };

  const [h1, h2] = splitByTimeHalf(scored);
  const overall = evalSlice(scored);
  const firstHalf = evalSlice(h1);
  const secondHalf = evalSlice(h2);

  const pass =
    firstHalf.meta.count >= 5 &&
    secondHalf.meta.count >= 5 &&
    firstHalf.meta.pf > 1.2 &&
    secondHalf.meta.pf > 1.2 &&
    overall.meta.pf >= overall.base.pf;

  // Score live candidate if one is active on the newest bar
  let liveSignal = null;
  if (liveCandidate && lastModel) {
    const prob = lastModel.predictProb(liveCandidate.features);
    liveSignal = {
      ...liveCandidate,
      metaProb: prob,
      recommended: prob >= probThreshold,
    };
  }

  const topFeatures = lastModel
    ? META_FEATURE_NAMES.map((name, idx) => ({ name, weight: lastModel.w[idx] }))
      .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
      .slice(0, 5)
    : [];

  return {
    overall,
    firstHalf,
    secondHalf,
    pass,
    scored,
    topFeatures,
    liveSignal,
  };
}
