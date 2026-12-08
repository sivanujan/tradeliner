// Pure mathematical, statistical, portfolio simulation, and TradFi-filtering
// helpers for Kronos Lab (Tests A, B, and C). Zero I/O or DOM dependencies.

export const FEE_PER_SIDE = 0.0005;      // 0.05%
export const SLIPPAGE_PER_SIDE = 0.0002; // 0.02%
export const COST_PER_SIDE = FEE_PER_SIDE + SLIPPAGE_PER_SIDE; // 0.07%
export const ROUND_TRIP_COST = 2 * COST_PER_SIDE;              // 0.14%

export const TRADFI_TICKERS = new Set([
  'NVDA', 'TSLA', 'SPY', 'QQQ', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'GOOG', 'META',
  'NFLX', 'AMD', 'INTC', 'COIN', 'MSTR', 'PLTR', 'GME', 'AMC', 'BABA', 'TSM',
  'XAU', 'XAG', 'XAUT', 'PAXG', 'CL', 'BZ', 'WTI', 'BRENT', 'NG', 'HG',
  'SOXL', 'SOXS', 'TQQQ', 'SQQQ', 'SPX', 'NDX', 'DJI', 'RUT', 'VIX',
  'USO', 'GLD', 'SLV', 'IWM', 'DIA', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD',
  'ZC', 'ZW', 'ZS',
]);

/**
 * Keeps only crypto USDT-M PERPETUAL contracts and excludes TradFi stock/commodity/FX perps.
 * Accepts either a symbol string ('NVDAUSDT') or a Binance exchangeInfo symbol object.
 */
export function isCryptoPerpSymbol(symbolOrInfo) {
  let sym = '';
  if (typeof symbolOrInfo === 'string') {
    sym = symbolOrInfo.trim().toUpperCase();
  } else if (symbolOrInfo && typeof symbolOrInfo === 'object') {
    if (symbolOrInfo.contractType && symbolOrInfo.contractType !== 'PERPETUAL') return false;
    if (symbolOrInfo.quoteAsset && symbolOrInfo.quoteAsset !== 'USDT') return false;
    if (symbolOrInfo.status && symbolOrInfo.status !== 'TRADING') return false;
    sym = String(symbolOrInfo.symbol || '').trim().toUpperCase();
  }
  if (!/^[A-Z0-9]{2,20}USDT$/.test(sym)) return false;
  const base = sym.slice(0, -4);
  if (TRADFI_TICKERS.has(base)) return false;
  return true;
}

export function deterministicRand(seedStr) {
  let h = 2166136261 >>> 0;
  const s = String(seedStr || 'kronos-lab');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6D2B79F5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Average ranks (1..n) with tie handling. */
export function rankValues(arr) {
  const n = arr.length;
  const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1].v === indexed[i].v) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[indexed[k].i] = avgRank;
    i = j + 1;
  }
  return ranks;
}

export function pearsonCorrelation(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 2) return 0;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += x[i]; sy += y[i]; }
  const mx = sx / n, my = sy / n;
  let num = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom > 0 ? num / denom : 0;
}

export function spearmanRankCorrelation(x, y) {
  if (!x?.length || !y?.length || x.length !== y.length || x.length < 2) return 0;
  return pearsonCorrelation(rankValues(x), rankValues(y));
}

export function meanAndTStat(values) {
  const n = values.length;
  if (!n) return { mean: 0, std: 0, tStat: 0, count: 0, pctPositive: 0 };
  let sum = 0, pos = 0;
  for (const v of values) { sum += v; if (v > 0) pos++; }
  const mean = sum / n;
  if (n < 2) return { mean, std: 0, tStat: 0, count: n, pctPositive: (pos / n) * 100 };
  let sq = 0;
  for (const v of values) sq += (v - mean) ** 2;
  const std = Math.sqrt(sq / (n - 1));
  const tStat = std > 0 ? mean / (std / Math.sqrt(n)) : (mean !== 0 ? (mean > 0 ? 99 : -99) : 0);
  return { mean, std, tStat, count: n, pctPositive: (pos / n) * 100 };
}

export function binomialZScore(wins, total) {
  if (!total) return 0;
  return (wins - 0.5 * total) / Math.sqrt(0.25 * total);
}

export function profitFactor(returns) {
  let gains = 0, losses = 0;
  for (const r of returns) {
    if (r > 0) gains += r;
    else if (r < 0) losses += -r;
  }
  if (losses === 0) return gains > 0 ? 99 : 0;
  return gains / losses;
}

export function maxDrawdown(equityCurve) {
  let peak = -Infinity;
  let maxDd = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

export function summarizeTradeReturns(returns) {
  const n = returns.length;
  if (!n) return { count: 0, pf: 0, avgReturn: 0, winRate: 0, totalReturn: 0, maxDd: 0 };
  let wins = 0, sum = 0, eq = 1;
  const curve = [1];
  for (const r of returns) {
    if (r > 0) wins++;
    sum += r;
    eq *= Math.max(0.01, 1 + r);
    curve.push(eq);
  }
  return {
    count: n,
    pf: profitFactor(returns),
    avgReturn: sum / n,
    winRate: (wins / n) * 100,
    totalReturn: eq - 1,
    maxDd: maxDrawdown(curve),
  };
}

export function computeAtrSeries(bars, period = 14) {
  const n = bars.length;
  const out = new Array(n).fill(NaN);
  if (n < 2) return out;
  const tr = new Array(n).fill(0);
  tr[0] = bars[0].high - bars[0].low;
  for (let i = 1; i < n; i++) {
    const h = bars[i].high, l = bars[i].low, pc = bars[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += tr[i];
    if (i >= period) sum -= tr[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Sums funding payments in (entryTimeMs, exitTimeMs]. Long pays positive rate; short receives it. */
export function fundingAdjustment(fundingRows, entryTimeSec, exitTimeSec, side) {
  if (!fundingRows?.length || !side) return 0;
  const entryMs = entryTimeSec * 1000;
  const exitMs = exitTimeSec * 1000;
  let net = 0;
  for (const f of fundingRows) {
    const t = Number(f.fundingTime);
    if (t > entryMs && t <= exitMs) {
      net += -side * Number(f.fundingRate || 0);
    }
  }
  return net;
}

export function splitByTimeHalf(items) {
  if (!items.length) return [[], []];
  const mid = Math.floor(items.length / 2);
  return [items.slice(0, mid), items.slice(mid)];
}

/**
 * TEST A: Single-Asset Direction evaluation.
 * records: [{ time, lastClose, entryOpen, step1Close, stepHClose, predStep1Close, predStepHClose, atr, fundingNetLong, prevRet }]
 */
export function evaluateTestA(records, { kAtr = 0 } = {}) {
  const evalSlice = (recs) => {
    if (!recs.length) {
      return {
        count: 0,
        step1Acc: 0, step1Z: 0,
        stepHAcc: 0, stepHZ: 0,
        maeKronos: 0, maeNaive: 0, maeRatio: 0,
        gross: summarizeTradeReturns([]),
        net: summarizeTradeReturns([]),
        filteredNet: summarizeTradeReturns([]),
        baselines: {
          alwaysLongNet: summarizeTradeReturns([]),
          momentumNet: summarizeTradeReturns([]),
          randomNet: summarizeTradeReturns([]),
        },
      };
    }

    let s1Hit = 0, sHHit = 0, maeK = 0, maeN = 0;
    const grossRets = [], netRets = [], filteredNetRets = [];
    const alwaysLong = [], momentum = [], randRets = [];
    const rng = deterministicRand(`testA-${recs[0].time}-${recs.length}`);

    for (const r of recs) {
      const predDir1 = r.predStep1Close >= r.lastClose ? 1 : -1;
      const realDir1 = r.step1Close >= r.lastClose ? 1 : -1;
      if (predDir1 === realDir1) s1Hit++;

      const predDirH = r.predStepHClose >= r.lastClose ? 1 : -1;
      const realDirH = r.stepHClose >= r.lastClose ? 1 : -1;
      if (predDirH === realDirH) sHHit++;

      maeK += Math.abs(r.predStepHClose - r.stepHClose);
      maeN += Math.abs(r.lastClose - r.stepHClose);

      const rawMove = (r.stepHClose - r.entryOpen) / r.entryOpen;
      const fund = predDirH * (r.fundingNetLong || 0);
      const gross = predDirH * rawMove;
      const net = gross - ROUND_TRIP_COST + fund;
      grossRets.push(gross);
      netRets.push(net);

      const predAbsMove = Math.abs(r.predStepHClose - r.lastClose);
      if (kAtr <= 0 || (Number.isFinite(r.atr) && predAbsMove > kAtr * r.atr)) {
        filteredNetRets.push(net);
      }

      alwaysLong.push(rawMove - ROUND_TRIP_COST + (r.fundingNetLong || 0));
      const momDir = (r.prevRet ?? 0) >= 0 ? 1 : -1;
      momentum.push(momDir * rawMove - ROUND_TRIP_COST + momDir * (r.fundingNetLong || 0));
      const rDir = rng() >= 0.5 ? 1 : -1;
      randRets.push(rDir * rawMove - ROUND_TRIP_COST + rDir * (r.fundingNetLong || 0));
    }

    const n = recs.length;
    const maeKronos = maeK / n;
    const maeNaive = maeN / n;
    return {
      count: n,
      step1Acc: (s1Hit / n) * 100,
      step1Z: binomialZScore(s1Hit, n),
      stepHAcc: (sHHit / n) * 100,
      stepHZ: binomialZScore(sHHit, n),
      maeKronos,
      maeNaive,
      maeRatio: maeNaive > 0 ? maeKronos / maeNaive : 0,
      gross: summarizeTradeReturns(grossRets),
      net: summarizeTradeReturns(netRets),
      filteredNet: summarizeTradeReturns(filteredNetRets),
      baselines: {
        alwaysLongNet: summarizeTradeReturns(alwaysLong),
        momentumNet: summarizeTradeReturns(momentum),
        randomNet: summarizeTradeReturns(randRets),
      },
    };
  };

  const [h1, h2] = splitByTimeHalf(records);
  return {
    overall: evalSlice(records),
    firstHalf: evalSlice(h1),
    secondHalf: evalSlice(h2),
  };
}

/**
 * TEST B: Cross-Sectional Ranking evaluation.
 * rebalances: [{ time, coins: [{ symbol, predRet, realRet, fundingLong, pastRet }] }]
 */
export function evaluateTestB(rebalances, { k = 5 } = {}) {
  const evalSlice = (rebs, seedTag) => {
    if (!rebs.length) {
      return {
        count: 0,
        meanIc: 0, tStat: 0, pctPositiveIc: 0,
        icSeries: [],
        longShort: { ...summarizeTradeReturns([]), avgTurnover: 0, equityCurve: [1] },
        longOnly: summarizeTradeReturns([]),
        equalWeight: summarizeTradeReturns([]),
        baselines: {
          momentum: { meanIc: 0, tStat: 0, longShortPf: 0 },
          reversal: { meanIc: 0, tStat: 0, longShortPf: 0 },
          random: { meanIc: 0, tStat: 0, longShortPf: 0 },
        },
      };
    }

    const rng = deterministicRand(`testB-${seedTag}-${rebs[0].time}`);
    const ics = [], momIcs = [], revIcs = [], randIcs = [];
    const lsRets = [], loRets = [], eqRets = [];
    const momLsRets = [], revLsRets = [], randLsRets = [];
    const icSeries = [];
    const equityCurve = [1];
    let eq = 1;
    let prevWeights = new Map();
    let turnoverSum = 0;

    for (const reb of rebs) {
      const coins = reb.coins || [];
      if (coins.length < 2) continue;
      const effK = Math.min(k, Math.floor(coins.length / 2));
      if (effK < 1) continue;

      const preds = coins.map((c) => c.predRet);
      const reals = coins.map((c) => c.realRet);
      const ic = spearmanRankCorrelation(preds, reals);
      ics.push(ic);
      icSeries.push({ time: reb.time, ic });

      const sorted = [...coins].sort((a, b) => b.predRet - a.predRet);
      const longs = sorted.slice(0, effK);
      const shorts = sorted.slice(-effK);

      // Compute exact portfolio weights & turnover (1x gross: +0.5 long, -0.5 short -> sum |w| = 1)
      const nextWeights = new Map();
      const wSide = 0.5 / effK;
      for (const c of longs) nextWeights.set(c.symbol, (nextWeights.get(c.symbol) || 0) + wSide);
      for (const c of shorts) nextWeights.set(c.symbol, (nextWeights.get(c.symbol) || 0) - wSide);

      let turnover = 0;
      const allSyms = new Set([...prevWeights.keys(), ...nextWeights.keys()]);
      for (const s of allSyms) {
        turnover += Math.abs((nextWeights.get(s) || 0) - (prevWeights.get(s) || 0));
      }
      prevWeights = nextWeights;
      turnoverSum += turnover;

      const longRetGross = longs.reduce((a, c) => a + c.realRet + (c.fundingLong || 0), 0) / effK;
      const shortRetGross = shorts.reduce((a, c) => a - c.realRet - (c.fundingLong || 0), 0) / effK;
      // Equal 50% long + 50% short gross book (or 1x each side -> 0.5*(long+short) scaled; standard is 0.5*long + 0.5*short so 1x gross)
      const lsGross = 0.5 * (longRetGross + shortRetGross);
      const lsNet = lsGross - turnover * COST_PER_SIDE;
      lsRets.push(lsNet);
      eq *= Math.max(0.01, 1 + lsNet);
      equityCurve.push(eq);

      loRets.push(longRetGross - ROUND_TRIP_COST);
      const ew = coins.reduce((a, c) => a + c.realRet + (c.fundingLong || 0), 0) / coins.length - ROUND_TRIP_COST;
      eqRets.push(ew);

      // Baselines on the same rebalance grid
      const momScores = coins.map((c) => c.pastRet ?? 0);
      const revScores = coins.map((c) => -(c.pastRet ?? 0));
      const randScores = coins.map(() => rng());
      momIcs.push(spearmanRankCorrelation(momScores, reals));
      revIcs.push(spearmanRankCorrelation(revScores, reals));
      randIcs.push(spearmanRankCorrelation(randScores, reals));

      const lsOf = (scoreFn) => {
        const s = [...coins].sort((a, b) => scoreFn(b) - scoreFn(a));
        const l = s.slice(0, effK).reduce((a, c) => a + c.realRet + (c.fundingLong || 0), 0) / effK;
        const sh = s.slice(-effK).reduce((a, c) => a - c.realRet - (c.fundingLong || 0), 0) / effK;
        return 0.5 * (l + sh) - ROUND_TRIP_COST;
      };
      momLsRets.push(lsOf((c) => c.pastRet ?? 0));
      revLsRets.push(lsOf((c) => -(c.pastRet ?? 0)));
      const randMap = new Map(coins.map((c, idx) => [c.symbol, randScores[idx]]));
      randLsRets.push(lsOf((c) => randMap.get(c.symbol)));
    }

    const icStats = meanAndTStat(ics);
    const momStats = meanAndTStat(momIcs);
    const revStats = meanAndTStat(revIcs);
    const randStats = meanAndTStat(randIcs);

    return {
      count: ics.length,
      meanIc: icStats.mean,
      tStat: icStats.tStat,
      pctPositiveIc: icStats.pctPositive,
      icSeries,
      longShort: {
        ...summarizeTradeReturns(lsRets),
        avgTurnover: ics.length ? turnoverSum / ics.length : 0,
        equityCurve,
      },
      longOnly: summarizeTradeReturns(loRets),
      equalWeight: summarizeTradeReturns(eqRets),
      baselines: {
        momentum: { meanIc: momStats.mean, tStat: momStats.tStat, longShortPf: profitFactor(momLsRets) },
        reversal: { meanIc: revStats.mean, tStat: revStats.tStat, longShortPf: profitFactor(revLsRets) },
        random: { meanIc: randStats.mean, tStat: randStats.tStat, longShortPf: profitFactor(randLsRets) },
      },
    };
  };

  const [h1, h2] = splitByTimeHalf(rebalances);
  const overall = evalSlice(rebalances, 'all');
  const firstHalf = evalSlice(h1, 'h1');
  const secondHalf = evalSlice(h2, 'h2');

  const pass =
    firstHalf.count > 0 &&
    secondHalf.count > 0 &&
    firstHalf.meanIc > 0 &&
    firstHalf.tStat > 2 &&
    secondHalf.meanIc > 0 &&
    secondHalf.tStat > 2 &&
    firstHalf.longShort.pf > 1.2 &&
    secondHalf.longShort.pf > 1.2;

  return { overall, firstHalf, secondHalf, pass };
}

/**
 * TEST C: Volatility Forecast & Calibration evaluation.
 * records: [{ time, lastClose, predVol, predP10, predP90, actualRange, actualAbsRet, actualCloseH, atrVol, rollingVol, strategyRet }]
 */
export function evaluateTestC(records, { quietPct = 20 } = {}) {
  const evalSlice = (recs) => {
    if (!recs.length) {
      return {
        count: 0,
        corrRange: 0, corrAbsRet: 0,
        atrCorrRange: 0, rollingCorrRange: 0,
        calibrationPct: null, calibrationCount: 0,
        quietFilter: { basePf: 0, filteredPf: 0, skipped: 0, total: 0 },
        volScaled: { basePf: 0, scaledPf: 0 },
      };
    }

    const pVol = recs.map((r) => r.predVol);
    const aRange = recs.map((r) => r.actualRange);
    const aAbs = recs.map((r) => r.actualAbsRet);
    const atrV = recs.map((r) => r.atrVol ?? 0);
    const rollV = recs.map((r) => r.rollingVol ?? 0);

    let calTotal = 0, calIn = 0;
    for (const r of recs) {
      if (Number.isFinite(r.predP10) && Number.isFinite(r.predP90) && Number.isFinite(r.actualCloseH)) {
        calTotal++;
        if (r.actualCloseH >= r.predP10 && r.actualCloseH <= r.predP90) calIn++;
      }
    }

    // Quiet filter & Vol-scaled sizing on strategy returns (or Donchian/SWT signals if attached)
    const sortedVol = [...pVol].sort((a, b) => a - b);
    const qIdx = Math.min(sortedVol.length - 1, Math.max(0, Math.floor((quietPct / 100) * sortedVol.length)));
    const quietThreshold = sortedVol[qIdx];
    const medianVol = sortedVol[Math.floor(sortedVol.length / 2)] || 0.01;

    const baseRets = [];
    const quietRets = [];
    const scaledRets = [];
    let skipped = 0;

    for (const r of recs) {
      if (!Number.isFinite(r.strategyRet)) continue;
      baseRets.push(r.strategyRet);
      if (r.predVol <= quietThreshold) {
        skipped++;
      } else {
        quietRets.push(r.strategyRet);
      }
      const scale = r.predVol > 0 ? Math.min(2.0, Math.max(0.25, medianVol / r.predVol)) : 1;
      scaledRets.push(r.strategyRet * scale);
    }

    return {
      count: recs.length,
      corrRange: spearmanRankCorrelation(pVol, aRange),
      corrAbsRet: spearmanRankCorrelation(pVol, aAbs),
      atrCorrRange: spearmanRankCorrelation(atrV, aRange),
      rollingCorrRange: spearmanRankCorrelation(rollV, aRange),
      calibrationPct: calTotal > 0 ? (calIn / calTotal) * 100 : null,
      calibrationCount: calTotal,
      quietFilter: {
        basePf: profitFactor(baseRets),
        filteredPf: profitFactor(quietRets),
        skipped,
        total: baseRets.length,
      },
      volScaled: {
        basePf: profitFactor(baseRets),
        scaledPf: profitFactor(scaledRets),
      },
    };
  };

  const [h1, h2] = splitByTimeHalf(records);
  return {
    overall: evalSlice(records),
    firstHalf: evalSlice(h1),
    secondHalf: evalSlice(h2),
  };
}
