// Pure candle selection, UTC aggregation, and validation for Kronos forecasts.
// Used by the browser UI, the Node.js server, and unit tests (no DOM or Node APIs).

export const KRONOS_LOOKBACK = 400;
export const KRONOS_HORIZON = 6;
export const KRONOS_MULTI_PATHS = 20;
export const KRONOS_MODEL_ID = 'NeoQuasar/Kronos-small';
export const KRONOS_TOKENIZER_ID = 'NeoQuasar/Kronos-Tokenizer-base';

export const SUPPORTED_TFS = {
  '1m': 60,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
};

export const SUPPORTED_MARKET_HINT =
  'Supported market: Binance USDT-M Perpetual (BINANCEF:*USDT) · Timeframes: 1m, 15m, 1H, 4H, 1D';

/** Normalizes timeframe aliases ('1H' -> '1h', '1d' -> '1D', etc.) or returns null if unsupported. */
export function canonicalTfId(tf) {
  const s = String(tf ?? '').trim();
  if (s === '1m') return '1m';
  if (s === '15m') return '15m';
  if (s === '1h' || s === '1H') return '1h';
  if (s === '4h' || s === '4H') return '4h';
  if (s === '1D' || s === '1d' || s === 'D') return '1D';
  return null;
}

/** Human-readable horizon label for the 6th candle of the given timeframe. */
export function horizonLabelTa(tfId, horizon = KRONOS_HORIZON) {
  if (tfId === '1m') return `At +${horizon} min`;
  if (tfId === '15m') return `At +${horizon * 15} min`;
  if (tfId === '1h') return `At +${horizon}h`;
  if (tfId === '4h') return `At +${horizon * 4}h`;
  if (tfId === '1D') return `At +${horizon}d`;
  return `At +${horizon} bars`;
}

/** Parses full symbol 'SOURCE:TICKER' (defaults to YAHOO when no colon). */
export function parseMarketSymbol(fullSymbol) {
  const s = String(fullSymbol ?? '').trim();
  const idx = s.indexOf(':');
  if (idx < 0) return { source: 'YAHOO', ticker: s.toUpperCase(), full: s.toUpperCase() };
  const source = s.slice(0, idx).trim().toUpperCase();
  const ticker = s.slice(idx + 1).trim().toUpperCase();
  return { source, ticker, full: `${source}:${ticker}` };
}

/** Validates v1 market & timeframe scope: Binance USDT-M perpetuals on 15m, 1H, 4H, 1D. */
export function isSupportedForecastMarket(fullSymbol, tf) {
  const { source, ticker, full } = parseMarketSymbol(fullSymbol);
  const tfId = canonicalTfId(tf);
  if (source !== 'BINANCEF' || !/^[A-Z0-9]{2,20}USDT$/.test(ticker) || !tfId) {
    return { ok: false, message: SUPPORTED_MARKET_HINT };
  }
  return { ok: true, symbol: full, source, ticker, tfId, tfSec: SUPPORTED_TFS[tfId] };
}

function isValidOhlcv(b) {
  if (!b || typeof b !== 'object') return false;
  const { time, open, high, low, close, volume } = b;
  const vol = volume == null ? 0 : volume;
  return (
    Number.isFinite(time) &&
    Number.isFinite(open) && open > 0 &&
    Number.isFinite(high) && high > 0 &&
    Number.isFinite(low) && low > 0 &&
    Number.isFinite(close) && close > 0 &&
    high >= low &&
    Number.isFinite(vol) && vol >= 0
  );
}

/** Deduplicates by UTC timestamp and sorts ascending. */
export function dedupeAndSortUtcBars(rawBars, tzOffset = 0) {
  const byTime = new Map();
  for (const b of rawBars || []) {
    if (!b) continue;
    const utcTime = Math.round(Number(b.time) - tzOffset);
    const bar = {
      time: utcTime,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: b.volume == null ? 0 : Number(b.volume),
    };
    if (!isValidOhlcv(bar)) continue;
    byTime.set(utcTime, bar);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Aggregates 15m UTC bars into tfSec (1h, 4h, 1D) on UTC boundaries.
 * Drops incomplete buckets or buckets with internal 15m gaps.
 */
export function aggregate15mToTf(bars15mUtc, tfSec) {
  if (tfSec === 900) return { bars: bars15mUtc, droppedIncomplete: 0 };
  const expectedParts = tfSec / 900;
  if (!Number.isInteger(expectedParts) || expectedParts < 1) {
    throw new Error(`Unsupported aggregation factor for tfSec=${tfSec}`);
  }
  const buckets = new Map();
  for (const b of bars15mUtc) {
    const bucket = Math.floor(b.time / tfSec) * tfSec;
    let list = buckets.get(bucket);
    if (!list) { list = []; buckets.set(bucket, list); }
    list.push(b);
  }
  const out = [];
  let droppedIncomplete = 0;
  const sortedBuckets = [...buckets.keys()].sort((a, b) => a - b);
  for (const bucket of sortedBuckets) {
    const list = buckets.get(bucket).sort((a, b) => a.time - b.time);
    if (list.length !== expectedParts) {
      droppedIncomplete++;
      continue;
    }
    let contiguous = true;
    for (let i = 0; i < list.length; i++) {
      if (list[i].time !== bucket + i * 900) { contiguous = false; break; }
    }
    if (!contiguous) {
      droppedIncomplete++;
      continue;
    }
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const p of list) {
      if (p.high > high) high = p.high;
      if (p.low < low) low = p.low;
      volume += p.volume;
    }
    out.push({
      time: bucket,
      open: list[0].open,
      high,
      low,
      close: list[list.length - 1].close,
      volume,
    });
  }
  return { bars: out, droppedIncomplete };
}

/**
 * Prepares the last `required` (default 400) continuous, completed raw OHLCV candles in UTC.
 * Excludes any currently forming candle (where time + tfSec > nowSec).
 */
export function prepareForecastCandles(
  rawBars,
  { tf, tzOffset = 0, nowSec = Math.floor(Date.now() / 1000), required = KRONOS_LOOKBACK, sourceTfSec = null } = {}
) {
  const tfId = canonicalTfId(tf);
  if (!tfId) return { ok: false, have: 0, required, reason: SUPPORTED_MARKET_HINT };
  const tfSec = SUPPORTED_TFS[tfId];

  let utcBars = dedupeAndSortUtcBars(rawBars, tzOffset);
  let droppedIncomplete = 0;
  if (sourceTfSec === 900 && tfSec > 900) {
    const agg = aggregate15mToTf(utcBars, tfSec);
    utcBars = agg.bars;
    droppedIncomplete = agg.droppedIncomplete;
  }

  // Exclude currently forming candle
  const completed = utcBars.filter((b) => b.time + tfSec <= nowSec);
  if (!completed.length) {
    return {
      ok: false,
      have: 0,
      required,
      totalCompleted: 0,
      droppedIncomplete,
      reason: `Insufficient continuous history: 0 completed candles available, ${required} required.`,
    };
  }

  // Walk backwards from the latest completed bar to ensure continuous spacing without gaps
  let startIdx = completed.length - 1;
  while (startIdx > 0 && completed[startIdx].time - completed[startIdx - 1].time === tfSec) {
    startIdx--;
  }
  const contiguous = completed.slice(startIdx);
  if (contiguous.length < required) {
    const hasGap = contiguous.length < completed.length;
    return {
      ok: false,
      have: contiguous.length,
      required,
      totalCompleted: completed.length,
      hasGap,
      droppedIncomplete,
      reason: hasGap
        ? `Data gap detected: only ${contiguous.length} continuous completed candles available, ${required} required.`
        : `Insufficient historical data: ${contiguous.length} completed candles available, ${required} required.`,
    };
  }

  const candles = contiguous.slice(-required);
  const lastCompletedTime = candles[candles.length - 1].time;
  const futureTimestamps = Array.from({ length: KRONOS_HORIZON }, (_, i) => lastCompletedTime + (i + 1) * tfSec);

  return {
    ok: true,
    candles,
    lastCompletedTime,
    futureTimestamps,
    tfId,
    tfSec,
    droppedIncomplete,
  };
}

/** Validates predicted candles returned by Kronos. */
export function validateForecastOutput(predictions, { lastCompletedTime, tfSec, horizon = KRONOS_HORIZON }) {
  if (!Array.isArray(predictions) || predictions.length !== horizon) {
    return { ok: false, error: `Expected ${horizon} predicted candles, got ${Array.isArray(predictions) ? predictions.length : 0}` };
  }
  for (let i = 0; i < predictions.length; i++) {
    const p = predictions[i];
    const expectedTime = lastCompletedTime + (i + 1) * tfSec;
    if (!p || Number(p.time) !== expectedTime) {
      return { ok: false, error: `Invalid prediction timestamp at index ${i}: expected ${expectedTime}, got ${p?.time}` };
    }
    if (!isValidOhlcv({ ...p, time: expectedTime })) {
      return { ok: false, error: `Invalid OHLCV values in prediction at index ${i}` };
    }
  }
  return { ok: true, predictions };
}

/** Linear-interpolation quantile on a sorted ascending numeric array (p in [0, 1]). */
export function percentile(sortedValues, p) {
  if (!sortedValues.length) return NaN;
  if (sortedValues.length === 1) return sortedValues[0];
  const idx = (sortedValues.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sortedValues[lo] * (1 - frac) + sortedValues[hi] * frac;
}

/**
 * Summarizes N unaveraged forecast paths into per-step P10/P50/P90 close bands
 * and counts how many paths finish above, below, or equal to `lastClose` at step `horizon`.
 */
export function summarizeMultiPaths(paths, { lastCompletedTime, lastClose, tfSec, horizon = KRONOS_HORIZON } = {}) {
  if (!Array.isArray(paths) || !paths.length) {
    return { ok: false, error: 'No sample paths returned' };
  }
  if (!Number.isFinite(lastClose) || lastClose <= 0) {
    return { ok: false, error: 'Invalid last close price' };
  }
  for (let pIdx = 0; pIdx < paths.length; pIdx++) {
    const v = validateForecastOutput(paths[pIdx], { lastCompletedTime, tfSec, horizon });
    if (!v.ok) {
      return { ok: false, error: `Path ${pIdx + 1}: ${v.error}` };
    }
  }

  const bands = [];
  for (let i = 0; i < horizon; i++) {
    const closes = paths.map((p) => Number(p[i].close)).sort((a, b) => a - b);
    bands.push({
      time: paths[0][i].time,
      p10: percentile(closes, 0.10),
      p50: percentile(closes, 0.50),
      p90: percentile(closes, 0.90),
    });
  }

  let above = 0;
  let below = 0;
  let equal = 0;
  const lastIdx = horizon - 1;
  for (const p of paths) {
    const endClose = Number(p[lastIdx].close);
    if (endClose > lastClose) above++;
    else if (endClose < lastClose) below++;
    else equal++;
  }

  return {
    ok: true,
    bands,
    summary: {
      above,
      below,
      equal,
      total: paths.length,
      lastClose,
    },
  };
}
