// Data access, UTC aggregation, trailing 30d universe selection, and strict
// no-look-ahead window slicing for Kronos Lab.

import { aggregate15mToTf, dedupeAndSortUtcBars } from '../public/js/kronos-candles.js';
import { binanceLimiter } from './binance-limiter.mjs';
import { isCryptoPerpSymbol } from './kronos-lab-math.mjs';

export const LAB_TFS = {
  '1m': 60,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
};

export function canonicalLabTf(tf) {
  const s = String(tf ?? '').trim();
  if (s === '1m') return '1m';
  if (s === '15m') return '15m';
  if (s === '30m') return '30m';
  if (s === '1h' || s === '1H') return '1h';
  if (s === '4h' || s === '4H') return '4h';
  if (s === '1D' || s === '1d' || s === 'D') return '1D';
  return null;
}

const FAPI_BASE = 'https://fapi.binance.com';
const DAY_SEC = 86400;

let cachedCryptoPerps = null;
let cachedCryptoPerpsAt = 0;

/** Fetches Binance USDT-M exchangeInfo and filters to crypto PERPETUAL symbols (no TradFi). */
export async function getCryptoPerpUniverse(researchStore = null) {
  if (cachedCryptoPerps && Date.now() - cachedCryptoPerpsAt < 6 * 3600_000) {
    return cachedCryptoPerps;
  }
  try {
    const info = await binanceLimiter.enqueue(async () => {
      const r = await fetch(`${FAPI_BASE}/fapi/v1/exchangeInfo`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`exchangeInfo HTTP ${r.status}`);
      return r.json();
    }, { priority: 'normal' });
    const list = (info?.symbols || []).filter(isCryptoPerpSymbol).map((s) => s.symbol);
    if (list.length) {
      cachedCryptoPerps = list;
      cachedCryptoPerpsAt = Date.now();
      return list;
    }
  } catch { /* fallback to researchStore manifest */ }

  if (researchStore) {
    const st = await researchStore.status();
    const syms = Object.keys(st?.manifest?.symbols || {}).filter(isCryptoPerpSymbol);
    if (syms.length) return syms;
  }
  return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT'];
}

/** Aggregates 1h UTC bars into 4h or 1D on UTC boundaries, dropping incomplete buckets. */
export function aggregate1hToTf(bars1hUtc, tfSec) {
  if (tfSec === 3600) return bars1hUtc;
  const expectedParts = tfSec / 3600;
  if (!Number.isInteger(expectedParts) || expectedParts < 1) {
    throw new Error(`Cannot aggregate 1h to tfSec=${tfSec}`);
  }
  const buckets = new Map();
  for (const b of bars1hUtc) {
    const bucket = Math.floor(b.time / tfSec) * tfSec;
    let list = buckets.get(bucket);
    if (!list) { list = []; buckets.set(bucket, list); }
    list.push(b);
  }
  const out = [];
  for (const bucket of [...buckets.keys()].sort((a, b) => a - b)) {
    const list = buckets.get(bucket).sort((a, b) => a.time - b.time);
    if (list.length !== expectedParts) continue;
    let ok = true;
    for (let i = 0; i < list.length; i++) {
      if (list[i].time !== bucket + i * 3600) { ok = false; break; }
    }
    if (!ok) continue;
    let high = -Infinity, low = Infinity, volume = 0, quoteVolume = 0;
    for (const p of list) {
      if (p.high > high) high = p.high;
      if (p.low < low) low = p.low;
      volume += p.volume;
      quoteVolume += p.quoteVolume ?? (p.volume * p.close);
    }
    out.push({
      time: bucket,
      open: list[0].open,
      high,
      low,
      close: list[list.length - 1].close,
      volume,
      quoteVolume,
    });
  }
  return out;
}

async function fetchBinanceKlinesRange(ticker, interval, fromMs, toMs, tfSec) {
  const out = [];
  let cursor = fromMs;
  const limit = 1000;
  let guard = 0;
  while (cursor <= toMs && guard++ < 30) {
    const url = `${FAPI_BASE}/fapi/v1/klines?symbol=${encodeURIComponent(ticker)}&interval=${interval}&startTime=${cursor}&endTime=${toMs}&limit=${limit}`;
    const rows = await binanceLimiter.enqueue(async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`Binance klines HTTP ${r.status}`);
      return r.json();
    }, { priority: 'normal' });
    if (!Array.isArray(rows) || !rows.length) break;
    for (const k of rows) {
      out.push({
        time: Math.floor(k[0] / 1000),
        open: +k[1],
        high: +k[2],
        low: +k[3],
        close: +k[4],
        volume: +k[5],
        quoteVolume: +k[7],
        takerBuyBase: +k[9],
      });
    }
    const lastOpenMs = rows[rows.length - 1][0];
    const nextCursor = lastOpenMs + tfSec * 1000;
    if (rows.length < limit || nextCursor <= cursor) break;
    cursor = nextCursor;
  }
  const extraByTime = new Map(out.map((x) => [x.time, x]));
  return dedupeAndSortUtcBars(out, 0).map((b) => {
    const ex = extraByTime.get(b.time);
    return {
      ...b,
      quoteVolume: ex?.quoteVolume ?? b.volume * b.close,
      takerBuyBase: ex?.takerBuyBase ?? b.volume * 0.5,
    };
  });
}

/**
 * Loads UTC OHLCV bars for `symbol` and `tf` covering [fromSec - lookback*tfSec, toSec + horizon*tfSec].
 * Uses ResearchStore (klines-1h) when possible for 1h/4h/1D, else Binance Futures REST API.
 */
export async function loadLabCandles({
  symbol,
  tf,
  fromSec,
  toSec,
  lookback = 400,
  horizon = 6,
  researchStore = null,
  history = null,
}) {
  const ticker = String(symbol).replace(/^BINANCEF:/i, '').toUpperCase();
  const tfId = canonicalLabTf(tf);
  if (!tfId) throw new Error(`Unsupported timeframe: ${tf}`);
  const tfSec = LAB_TFS[tfId];
  const needFromSec = fromSec - (lookback + 40) * tfSec;
  const needToSec = toSec + (horizon + 2) * tfSec;

  // 1. Try ResearchStore (1h klines) for 1h, 4h, 1D
  if (researchStore && (tfId === '1h' || tfId === '4h' || tfId === '1D')) {
    try {
      const rows = await researchStore.readDataset('klines-1h', ticker, {
        from: needFromSec * 1000,
        to: needToSec * 1000,
      });
      if (rows?.length) {
        const bars1h = rows.map((r) => ({
          time: Math.floor(r.openTime / 1000),
          open: r.open,
          high: r.high,
          low: r.low,
          close: r.close,
          volume: r.baseVolume,
          quoteVolume: r.quoteVolume,
        }));
        const qvMap = new Map(bars1h.map((b) => [b.time, b.quoteVolume]));
        const clean1h = dedupeAndSortUtcBars(bars1h, 0).map((b) => ({
          ...b,
          quoteVolume: qvMap.get(b.time) ?? b.volume * b.close,
        }));
        const agg = aggregate1hToTf(clean1h, tfSec);
        if (agg.length >= lookback + horizon) return agg;
      }
    } catch { /* fallback to REST */ }
  }

  // 2. Try Wickline downloaded history for 15m/1m if available
  if (history && (tfId === '15m' || tfId === '1m')) {
    try {
      const key = `BINANCEF:${ticker}`;
      const r = await history.read?.(key, tfId, { from: needFromSec, to: needToSec });
      if (r?.bars?.length >= lookback + horizon) {
        return dedupeAndSortUtcBars(r.bars, 0);
      }
    } catch { /* fallback to REST */ }
  }

  // 3. Fallback to Binance Futures REST API
  const interval = tfId === '1D' ? '1d' : tfId;
  return fetchBinanceKlinesRange(ticker, interval, needFromSec * 1000, needToSec * 1000, tfSec);
}

export async function loadLabFunding(symbol, fromSec, toSec, researchStore = null) {
  if (!researchStore) return [];
  const ticker = String(symbol).replace(/^BINANCEF:/i, '').toUpperCase();
  try {
    return await researchStore.readDataset('funding', ticker, {
      from: fromSec * 1000,
      to: toSec * 1000,
    });
  } catch {
    return [];
  }
}

/**
 * Strict no-look-ahead window: returns the last `lookback` bars whose close time (time + tfSec) <= tSec.
 * Also returns the next `horizon` actual bars (with open time >= lastBar.time + tfSec) for evaluation.
 */
export function sliceWalkForwardWindow(bars, tSec, lookback, horizon, tfSec) {
  const hist = [];
  const future = [];
  for (const b of bars) {
    if (b.time + tfSec <= tSec) hist.push(b);
    else if (b.time >= tSec && future.length < horizon) future.push(b);
  }
  if (hist.length < lookback || future.length < horizon) return null;
  const windowBars = hist.slice(-lookback);
  // Check continuity of window and future
  for (let i = 1; i < windowBars.length; i++) {
    if (windowBars[i].time - windowBars[i - 1].time !== tfSec) return null;
  }
  const lastHistTime = windowBars[windowBars.length - 1].time;
  for (let i = 0; i < horizon; i++) {
    if (future[i].time !== lastHistTime + (i + 1) * tfSec) return null;
  }
  return { candles: windowBars, future, lastTime: lastHistTime };
}

/**
 * Computes trailing 30-day quote volume strictly using bars with closeTime <= tSec (no look-ahead).
 */
export function trailingQuoteVolumeAt(bars, tSec, tfSec, windowDays = 30) {
  const minTime = tSec - windowDays * DAY_SEC;
  let sum = 0;
  let count = 0;
  for (const b of bars) {
    if (b.time >= minTime && b.time + tfSec <= tSec) {
      sum += b.quoteVolume ?? (b.volume * b.close);
      count++;
    }
  }
  return count > 0 ? sum : 0;
}

export function selectTopNUniverseAt(barsBySymbol, tSec, tfSec, n = 30) {
  const ranked = [];
  for (const [symbol, bars] of barsBySymbol.entries()) {
    if (!isCryptoPerpSymbol(symbol)) continue;
    const vol = trailingQuoteVolumeAt(bars, tSec, tfSec, 30);
    if (vol > 0) ranked.push({ symbol, vol });
  }
  ranked.sort((a, b) => b.vol - a.vol);
  return ranked.slice(0, n).map((r) => r.symbol);
}

/** Checks if a 20-bar Donchian breakout (above EMA200 + 0.2 ATR) fires on the last bar of `windowBars`. */
export function hasDonchianBreakoutSignal(windowBars) {
  const n = windowBars.length;
  if (n < 205) return false;
  // Simple EMA200 & 14-bar ATR & 20-bar high
  let ema = windowBars[0].close;
  const k = 2 / 201;
  for (let i = 1; i < n; i++) ema = windowBars[i].close * k + ema * (1 - k);

  let hiPrev = -Infinity;
  for (let i = n - 21; i < n - 1; i++) {
    if (windowBars[i].high > hiPrev) hiPrev = windowBars[i].high;
  }
  let trSum = 0;
  for (let i = n - 14; i < n; i++) {
    const h = windowBars[i].high, l = windowBars[i].low, pc = windowBars[i - 1].close;
    trSum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  const atr = trSum / 14;
  const last = windowBars[n - 1];
  return last.close > hiPrev + 0.2 * atr && last.close > ema;
}
